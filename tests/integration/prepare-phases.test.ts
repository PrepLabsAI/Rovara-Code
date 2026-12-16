// START (S1): a task's own best-effort preparation in two phases. The clone phase leaves the workspace readable with its install pending; the install phase runs the project's setup steps and readiness commands
// on that clone and ends exactly where one pass would. A step that edits or runs a check is refused while the install is pending (the broker orders the install first; this is the worker's own check).
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setupNetworkBlockOf, type ProjectDefinition } from "@agentx/contracts";
import { describe, expect, it } from "vitest";
import { INSTALL_PENDING_STEP_MODES, assertInstalled, assertStepMayRun } from "../../packages/worker/src/install-pending.js";
import { prepareWorkspace, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";

const run = promisify(execFile);
const ok = { exitCode: 0, stdout: "", stderr: "" };

async function fixture(name: string, commands: { setup?: ProjectDefinition["setup"]; readiness?: ProjectDefinition["readiness"] }) {
  const directory = await mkdtemp(join(tmpdir(), `agentx-phases-${name}-`));
  await run("git", ["init", "--quiet", "--initial-branch=main", directory]);
  await writeFile(join(directory, "README.md"), `# ${name}\n`);
  await run("git", ["-C", directory, "add", "README.md"]);
  await run("git", ["-C", directory, "-c", "user.name=AgentX", "-c", "user.email=agentx@example.test", "commit", "--quiet", "-m", "fixture"]);
  const project: ProjectDefinition = {
    name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate all code changes to the remote worker.", ...commands,
    repositories: [{ name, url: `http://127.0.0.1/${name}.git`, path: `repo/${name}`, defaultBranch: "main", credentialRef: `${name}-readwrite` }],
  };
  let clones = 0;
  const materializer: RepositoryMaterializer = async (_repository, destination) => { clones += 1; await run("git", ["clone", "--quiet", directory, destination]); };
  return { project, materializer, clones: () => clones, root: () => mkdtemp(join(tmpdir(), "agentx-phases-root-")) };
}
const command = (name: string, executable: string) => ({ cwd: `repo/${name}`, executable, args: [], timeoutSeconds: 30 });
const stored = async (root: string) => JSON.parse(await readFile(join(root, ".agentx/preparation-manifest.json"), "utf8")) as Record<string, unknown>;

describe("the two-phase preparation (START)", () => {
  const withCommands = (name: string) => ({ setup: [command(name, "install"), command(name, "build")], readiness: [command(name, "test-all")] });

  it("the clone phase clones, runs nothing, and leaves the manifest complete with the install pending", async () => {
    const f = await fixture("phase-clone", withCommands("phase-clone"));
    const root = await f.root();
    const ran: string[] = [];
    const manifest = await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "clone", commandRunner: async (c) => { ran.push(c.executable); return ok; } });
    expect(ran, "no setup step and no readiness command runs in the clone phase").toEqual([]);
    expect(manifest).toMatchObject({ complete: true, installPending: true, completedSetupSteps: [] });
    expect(manifest.setupOutcome, "the outcome belongs to the install phase").toBeUndefined();
    expect(manifest.repositories.map((r) => r.name)).toEqual(["phase-clone"]);
    expect(await stored(root)).toMatchObject({ complete: true, installPending: true });
    expect(await readFile(join(root, "repo/phase-clone/README.md"), "utf8")).toContain("# phase-clone");
  });

  it("the install phase finishes the same manifest without cloning again, and ends where one pass ends", async () => {
    const f = await fixture("phase-install", withCommands("phase-install"));
    const ranTwo: string[] = [];
    const rootTwo = await f.root();
    await prepareWorkspace({ rootPath: rootTwo, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "clone", commandRunner: async () => ok });
    const split = await prepareWorkspace({ rootPath: rootTwo, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "install", commandRunner: async (c) => { ranTwo.push(c.executable); return ok; } });
    expect(f.clones(), "the install phase finds the repository already cloned").toBe(1);

    const ranOne: string[] = [];
    const rootOne = await f.root();
    const single = await prepareWorkspace({ rootPath: rootOne, project: f.project, materializer: f.materializer, bestEffort: {}, commandRunner: async (c) => { ranOne.push(c.executable); return ok; } });

    expect(ranTwo).toEqual(["install", "build", "test-all"]);
    expect(ranTwo).toEqual(ranOne);
    expect(split.installPending).toBeUndefined();
    expect(split).toMatchObject({ complete: true, setupOutcome: { setup: "ok" }, completedSetupSteps: single.completedSetupSteps, readinessCommandKeys: single.readinessCommandKeys });
    expect(await stored(rootTwo)).not.toHaveProperty("installPending");
  });

  it("a failed install step ends the install phase complete, with the outcome, and no longer pending", async () => {
    const f = await fixture("phase-fail", withCommands("phase-fail"));
    const root = await f.root();
    await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "clone" });
    const manifest = await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "install", commandRunner: async (c) => (c.executable === "install" ? { exitCode: 1, stdout: "", stderr: "404" } : ok) });
    expect(manifest).toMatchObject({ complete: true, setupOutcome: { setup: "failed", readinessSkipped: true } });
    expect(manifest.installPending).toBeUndefined();
  });

  // HO-03: a restore that could not reach its package registry installed nothing. The install stays pending (no step that edits or checks may run on the workspace), and the next install phase runs the setup again.
  const UNREACHABLE_TAIL = "Demo.Tests.csproj : error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json.\n  Name or service not known (api.nuget.org:443)";
  it("an install whose registry could not be reached leaves the install pending and reports the outcome, and the next install phase runs the setup again", async () => {
    const f = await fixture("phase-net", { setup: [command("phase-net", "dotnet-restore"), command("phase-net", "build")], readiness: [command("phase-net", "test-all")] });
    const root = await f.root();
    await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "clone" });
    const ran: string[] = [];
    let blocked = true;
    const runner = async (c: { executable: string }) => { ran.push(c.executable); return c.executable === "dotnet-restore" && blocked ? { exitCode: 1, stdout: "", stderr: UNREACHABLE_TAIL } : ok; };
    const first = await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "install", commandRunner: runner });
    expect(first).toMatchObject({ complete: true, installPending: true, setupOutcome: { setup: "failed", readinessSkipped: true } });
    expect(await stored(root)).toMatchObject({ installPending: true });
    expect(setupNetworkBlockOf(first.setupOutcome)).toEqual({ registry: "NuGet", host: "api.nuget.org" });
    expect(() => assertStepMayRun(first, "IMPLEMENT"), "no coding on a workspace that installed nothing").toThrow(/install has not run/u);
    expect(() => assertStepMayRun(first, "PLAN")).not.toThrow();
    // The host is allowed; the install phase runs again and finishes, rather than reusing the manifest as already prepared.
    blocked = false;
    ran.length = 0;
    const second = await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "install", commandRunner: runner });
    expect(ran).toEqual(["dotnet-restore", "build", "test-all"]);
    expect(second).toMatchObject({ complete: true, setupOutcome: { setup: "ok" } });
    expect(second.installPending).toBeUndefined();
    expect(f.clones()).toBe(1);
  });

  it("a one-pass preparation is never left pending, even when its install could not reach the registry", async () => {
    const f = await fixture("phase-net-one", withCommands("phase-net-one"));
    const root = await f.root();
    const manifest = await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, commandRunner: async (c) => (c.executable === "install" ? { exitCode: 1, stdout: "", stderr: UNREACHABLE_TAIL } : ok) });
    // One pass has no install phase to ask again: it ends complete and not pending, as it always did, and the outcome still says what failed.
    expect(manifest).toMatchObject({ complete: true, setupOutcome: { setup: "failed" } });
    expect(manifest.installPending).toBeUndefined();
  });

  it("the clone phase run again changes nothing, and a one-pass preparation finishes a pending install", async () => {
    const f = await fixture("phase-again", withCommands("phase-again"));
    const root = await f.root();
    const ran: string[] = [];
    const runner = async (c: { executable: string }) => { ran.push(c.executable); return ok; };
    await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "clone" });
    const again = await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "clone", commandRunner: runner });
    expect(again).toMatchObject({ complete: true, installPending: true });
    expect(ran).toEqual([]);
    const finished = await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, commandRunner: runner });
    expect(ran).toEqual(["install", "build", "test-all"]);
    expect(finished).toMatchObject({ complete: true, setupOutcome: { setup: "ok" } });
    expect(finished.installPending).toBeUndefined();
    expect(f.clones()).toBe(1);
  });

  it("the clone phase fetches no registry token and writes no registry config; the install phase asks for it", async () => {
    const f = await fixture("phase-registry", withCommands("phase-registry"));
    const root = await f.root();
    const asked: string[] = [];
    const registries = [{ name: "internal-npm", kind: "codeartifact", format: "npm", url: "https://acme-111122223333.d.codeartifact.us-east-1.amazonaws.com/npm/internal/" }] as never;
    const provider = async (registry: string) => { asked.push(registry); return { token: "tk".repeat(20) }; };
    await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "clone", registries, registryCredentialProvider: provider });
    expect(asked, "the clone phase asks for nothing").toEqual([]);
    await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "install", registries, registryCredentialProvider: provider, commandRunner: async () => ok });
    expect(asked, "the install phase does").toEqual(["internal-npm"]);
  });

  it("the clone phase on a workspace that is already installed (a one-pass preparation ran) does not mark it pending, and the install phase after it runs nothing", async () => {
    const f = await fixture("phase-installed", withCommands("phase-installed"));
    const root = await f.root();
    const ran: string[] = [];
    const runner = async (c: { executable: string }) => { ran.push(c.executable); return ok; };
    await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, commandRunner: runner });
    expect(ran).toEqual(["install", "build", "test-all"]);
    const cloned = await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "clone", commandRunner: runner });
    expect(cloned.installPending, "already installed").toBeUndefined();
    await prepareWorkspace({ rootPath: root, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "install", commandRunner: runner });
    expect(ran, "nothing ran again").toEqual(["install", "build", "test-all"]);
    // A strict one-pass workspace (no setupOutcome) is installed too.
    const strictRoot = await f.root();
    await prepareWorkspace({ rootPath: strictRoot, project: f.project, materializer: f.materializer, commandRunner: runner });
    const strictClone = await prepareWorkspace({ rootPath: strictRoot, project: f.project, materializer: f.materializer, bestEffort: {}, phase: "clone", commandRunner: runner });
    expect(strictClone.installPending).toBeUndefined();
  });

  it("is refused for a strict preparation, a read-only one and a saved environment", async () => {
    const f = await fixture("phase-refuse", {});
    for (const extra of [{}, { bestEffort: {}, readOnly: true }]) {
      await expect(prepareWorkspace({ rootPath: await f.root(), project: f.project, materializer: f.materializer, phase: "clone", ...extra })).rejects.toThrow("split preparation is for a task's own best-effort start");
    }
    await expect(prepareWorkspace({ rootPath: await f.root(), project: f.project, materializer: f.materializer, bestEffort: {}, phase: "clone", savedEnv: { digest: `sha256:${"a".repeat(64)}`, root: "/nowhere" } as never })).rejects.toThrow("split preparation is for a task's own best-effort start");
  });

  it("while the install is pending only the reading steps run; any other step is refused with WORKSPACE_NOT_READY", () => {
    expect([...INSTALL_PENDING_STEP_MODES].sort()).toEqual(["FEEDBACK_REVIEW", "PLAN", "PLAN_CRITIQUE", "REVIEW", "UNDERSTAND"]);
    expect(() => assertInstalled({ installPending: true }, "this step")).toThrow(/install has not run/u);
    expect(() => assertInstalled({}, "this step")).not.toThrow();
    for (const mode of ["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "REVIEW", "FEEDBACK_REVIEW"]) expect(() => assertStepMayRun({ installPending: true }, mode)).not.toThrow();
    for (const mode of [undefined, "IMPLEMENT", "CHECKS", "SETUP_AGENT"]) expect(() => assertStepMayRun({ installPending: true }, mode)).toThrow(/install has not run/u);
    expect(() => assertStepMayRun({}, "IMPLEMENT")).not.toThrow();
  });
});
