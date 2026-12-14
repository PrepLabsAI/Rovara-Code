// CLEAN-PROOF-2 items 3 and 4. Real git and real files; a fake Docker that records every call (tests/support/fake-services-docker.ts); the sealed round's own ports are stubbed as in worker-company-image-wire.test.ts.
//   4b  a working sandbox with a MODEL BLOCK no longer refuses every round: it is stopped and restarted with the same block, and the round's container blocks the same model names without joining the helper;
//   4a  the GENERAL FAKES of a clean round join the round's own container, not the working sandbox (which is gone);
//   3   a task with TEST SERVICES gets the same clean round: a fresh checkout, trusted dependencies, the agent stopped, and the services started fresh for the round and connected to the clean round's check sandbox.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskDependencyPlanSchema, type CheckEntry, type ProjectCommand, type ServiceCatalog, type TaskDependencyPlan } from "@agentx/contracts";
import { withDetachedWorking } from "../../packages/worker/src/check-sandbox.js";
import { generalFakesPlanFor, withGeneralFakesRound, type HostedFakesLauncher, type StartedHostedFakes } from "../../packages/worker/src/general-fakes-round.js";
import { planModelHostBlock } from "../../packages/worker/src/model-helper-block.js";
import { createProofRound, type ProofRepository, type ProofRound, type ProofRoundOptions } from "../../packages/worker/src/proof-round.js";
import { proofRoundFor, stageProof } from "../../packages/worker/src/proof-round-wiring.js";
import { forgetWorkerStartSweeps } from "../../packages/worker/src/service-runner.js";
import { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import { startTestServicesRun, withTestServices, type SealedRoundPorts, type SealedRoundSetup, type TestServicesConfig, type TestServicesRun } from "../../packages/worker/src/test-services-run.js";
import { CheckNotRunError, runChecks, type CheckPlan, type CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { fakeServicesDocker } from "../support/fake-services-docker.js";

const git = promisify(execFile);
const IMAGE = `registry.example.test/agentx/worker@sha256:${"b".repeat(64)}`;
const DIGEST = "a".repeat(64);
const REGISTRY = "123456789012.dkr.ecr.us-west-2.amazonaws.com";
const OPERATION = "44444444-4444-4444-8444-444444444444";
const SIGNAL = new AbortController().signal;
const command = (executable: string, args: string[], cwd = "."): never => ({ cwd, executable, args, timeoutSeconds: 60 }) as never;

let base: string;
let workspace: string;
let toolStore: string;
beforeEach(async () => {
  forgetWorkerStartSweeps();
  base = await realpath(await mkdtemp(join(tmpdir(), "agentx-cleanproof2-")));
  workspace = join(base, "workspace");
  toolStore = join(base, "tools");
  await mkdir(workspace, { recursive: true });
  await mkdir(toolStore, { recursive: true });
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const put = async (path: string, text: string, root = workspace): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
const gitIn = async (cwd: string, ...args: string[]): Promise<string> => (await git("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })).stdout.trim();

/** A repository with a base commit and a candidate commit (src/x.ts changes from 1 to 2). `withPackage`: an npm project with a lockfile, so a round has dependencies to install. */
async function makeRepository(root: string, withPackage: boolean): Promise<{ base: string; candidate: string; candidateTree: string }> {
  await gitIn(root, "init", "-q");
  await put("README.md", "readme\n", root);
  await put("app/keep.txt", "the services' commands run in this folder\n", root);
  if (withPackage) { await put("package.json", '{"name":"app","scripts":{"test":"vitest run"}}', root); await put("package-lock.json", '{"lockfileVersion":3}', root); }
  await put("src/x.ts", "export const x = 1;\n", root);
  await put(".gitignore", "node_modules/\ntarget/\nbuild/\n.agentx-*\n", root);
  await gitIn(root, "add", "-A");
  await gitIn(root, "commit", "-q", "-m", "base");
  const baseSha = await gitIn(root, "rev-parse", "HEAD");
  await put("src/x.ts", "export const x = 2;\n", root);
  await gitIn(root, "add", "-A");
  await gitIn(root, "commit", "-q", "-m", "candidate");
  return { base: baseSha, candidate: await gitIn(root, "rev-parse", "HEAD"), candidateTree: await gitIn(root, "rev-parse", "HEAD^{tree}") };
}

const nameOf = (args: readonly string[]): string => args[args.indexOf("--name") + 1]!;
const checkSandboxRuns = (calls: readonly string[][]): string[][] => calls.filter((call) => call[0] === "run" && call.includes("--name") && nameOf(call).endsWith("-check"));
const runsNamed = (calls: readonly string[][], part: string): string[][] => calls.filter((call) => call[0] === "run" && call.includes("--name") && nameOf(call).includes(part));

// ---- 4b: the model block

describe("a working sandbox with a model block no longer refuses the round (4b)", () => {
  const block = planModelHostBlock({ hasModelRow: true, helperIp: "172.30.5.9" });
  const environment = { AGENTX_SANDBOX_IMAGE: IMAGE, AGENTX_TOOL_STORE: "", AGENTX_WORKER_PROCESS_SCOPE: "container" } as NodeJS.ProcessEnv;
  const addHosts = (args: readonly string[]): string[] => args.flatMap((arg, at) => (args[at - 1] === "--add-host" ? [arg] : []));

  function agentWith(fake: ReturnType<typeof fakeServicesDocker>, events: string[]) {
    return new TaskSandbox({
      rootPath: workspace, taskId: "agent", docker: fake.docker, image: IMAGE, environment: { ...environment, AGENTX_TOOL_STORE: toolStore }, log: () => undefined,
      modelBlock: { block, attach: async (container) => { events.push(`attach ${container}`); }, teardown: async () => { events.push("teardown"); } },
    });
  }

  it("stopAllProcesses kills and removes its container and says so (true); the next start gives the SAME block's names and joins the helper's network again, and the helper is not taken down", async () => {
    await makeRepository(workspace, false);
    const fake = fakeServicesDocker();
    const events: string[] = [];
    const agent = agentWith(fake, events);
    await agent.start();
    expect(await agent.stopAllProcesses()).toBe(true);
    expect(fake.calls.some((call) => call[0] === "kill" && call.includes(agent.name))).toBe(true);
    expect(fake.containers.has(agent.name)).toBe(false);
    expect(events).toEqual([`attach ${agent.name}`]);
    await agent.start();
    expect(events).toEqual([`attach ${agent.name}`, `attach ${agent.name}`]);
    const [first, second] = runsNamed(fake.calls, agent.name);
    expect(addHosts(first!).length).toBeGreaterThan(5);
    expect(addHosts(second!)).toEqual(addHosts(first!));
    expect(events).not.toContain("teardown");
  });

  it("the round runs: its container blocks the same model names, is NOT on the helper's network (no attach), owns no helper (no teardown), and the agent is stopped first", async () => {
    await makeRepository(workspace, false);
    const fake = fakeServicesDocker();
    const events: string[] = [];
    const agent = agentWith(fake, events);
    await agent.start();
    const commits = await gitIn(workspace, "rev-parse", "HEAD");
    const tree = await gitIn(workspace, "rev-parse", "HEAD^{tree}");
    const round = proofRoundFor({
      injectedRunners: undefined, taskShell: { kind: "sandbox", docker: fake.docker, image: IMAGE, environment: { ...environment, AGENTX_TOOL_STORE: toolStore } }, sandbox: agent, devcontainer: false, bashOperations: true, localShell: false, testServices: false,
      rootPath: workspace, operationId: "op", repositories: [{ repositoryId: "app", directory: workspace, baseCommitSha: commits }], candidate: [{ repositoryId: "app", commitSha: commits, treeSha: tree, baseCommitSha: commits }], progress: () => undefined, sharedFolders: { base, runtimeRoot: base },
    })!;
    const result = await round.runners.runProjectCommand(command("echo", ["hi"]), SIGNAL);
    expect(result.exitCode).toBe(0);
    const roundRuns = runsNamed(fake.calls, "-round-");
    expect(roundRuns).toHaveLength(1);
    expect(addHosts(roundRuns[0]!)).toEqual(addHosts(runsNamed(fake.calls, agent.name)[0]!));
    // The agent was killed before the round's container started; only the agent's own start joined the helper.
    expect(fake.calls.findIndex((call) => call[0] === "kill" && call.includes(agent.name))).toBeLessThan(fake.calls.findIndex((call) => call[0] === "run" && call.includes("--name") && nameOf(call).includes("-round-")));
    expect(events).toEqual([`attach ${agent.name}`]);
    await round.close();
    expect(events).not.toContain("teardown");
  });
});

// ---- 4a: the general fakes of a clean round

describe("the general fakes of a clean round are connected to the round's container (4a)", () => {
  it("the runners name the container the next command runs in, and the hosted launcher is asked to join THAT container", async () => {
    const commits = await makeRepository(workspace, false);
    const fake = fakeServicesDocker();
    const environment = { AGENTX_SANDBOX_IMAGE: IMAGE, AGENTX_TOOL_STORE: toolStore, AGENTX_WORKER_PROCESS_SCOPE: "container" } as NodeJS.ProcessEnv;
    const agent = new TaskSandbox({ rootPath: workspace, taskId: "agent", docker: fake.docker, image: IMAGE, environment, log: () => undefined });
    await agent.start();
    const round = proofRoundFor({
      injectedRunners: undefined, taskShell: { kind: "sandbox", docker: fake.docker, image: IMAGE, environment }, sandbox: agent, devcontainer: false, bashOperations: true, localShell: false, testServices: false,
      rootPath: workspace, operationId: "op", repositories: [{ repositoryId: "app", directory: workspace, baseCommitSha: commits.base }], candidate: [{ repositoryId: "app", commitSha: commits.candidate, treeSha: commits.candidateTree, baseCommitSha: commits.base }], progress: () => undefined, sharedFolders: { base, runtimeRoot: base },
    })!;
    const started: Array<string | undefined> = [];
    const hosted: HostedFakesLauncher = {
      async start(input) {
        started.push(input.sandboxName);
        const helper: StartedHostedFakes = { environment: Object.fromEntries(input.variables.map((variable) => [variable, "http://172.30.5.16:8080/s/0"])), async drain() { return undefined; }, async stop() { /* nothing */ } };
        return helper;
      },
    };
    await put("repo/openapi.json", JSON.stringify({ openapi: "3.0.3", info: { title: "pets", version: "1" }, paths: { "/pets": { get: { responses: { "200": { description: "ok" } } } } } }));
    const plan = generalFakesPlanFor({ services: [{ variable: "PETS_API_URL" }] }, { localShell: false, rootPath: workspace, repositoryPaths: [join(workspace, "repo")], onResult: () => undefined, hosted })!;
    const runners = withGeneralFakesRound(plan, round.runners);
    const seen: Array<Record<string, string> | undefined> = [];
    const spy: CheckRunners = { ...runners, runProjectCommand: (cmd, signal, session) => { seen.push(cmd.env); return runners.runProjectCommand(cmd, signal, session); } };
    await spy.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const roundName = nameOf(runsNamed(fake.calls, "-round-")[0]!);
    expect(started).toEqual([roundName]);
    expect(started[0]).not.toBe(agent.name);
    expect(await round.runners.sandboxName!()).toBe(roundName);
    await round.close();
  });

  it("a round that cannot be made says why, not 'could not start its fakes'", async () => {
    await makeRepository(workspace, false);
    const failing: CheckRunners = { async runProjectCommand() { throw new Error("x"); }, async runAgentCommand() { throw new Error("x"); }, async sandboxName() { throw new CheckNotRunError("Rovara did not run this check on a clean copy of the code: installing the npm packages failed"); } };
    const hosted: HostedFakesLauncher = { async start() { throw new Error("must not start"); } };
    const plan = generalFakesPlanFor({ services: [{ variable: "PETS_API_URL" }] }, { localShell: false, rootPath: workspace, repositoryPaths: [join(workspace, "repo")], onResult: () => undefined, hosted })!;
    await expect(withGeneralFakesRound(plan, failing).runProjectCommand(command("npm", ["test"]), SIGNAL)).rejects.toThrow("installing the npm packages failed");
  });
});

// ---- 3: test services

const MIGRATE: ProjectCommand = { cwd: "app", executable: "npm", args: ["run", "migrate"], timeoutSeconds: 60 };
const TEST_COMMAND: ProjectCommand = { cwd: "app", executable: "npm", args: ["test"], timeoutSeconds: 60 };
const catalog: ServiceCatalog = (() => {
  const copy = structuredClone(JSON.parse(readFileSync(new URL("../fixtures/service-catalog/catalog.json", import.meta.url), "utf8")) as ServiceCatalog);
  for (const entry of copy.entries) if (entry.id === "postgres@16") entry.image.digest = DIGEST;
  return copy;
})();
const dependency = (): TaskDependencyPlan => TaskDependencyPlanSchema.parse({
  id: "postgres", name: "Postgres", kind: "database", family: "postgres", backing: "local", catalogId: "postgres@16", repository: "svc/postgres", digest: DIGEST,
  config: { database: "app", user: "app" }, aliases: ["postgres"], connect: [{ name: "DATABASE_URL", template: "postgres://{user}:{password}@{host}:{port}/{db}" }], seeds: [{ command: MIGRATE }], reset: "fresh_per_round",
});

interface SealedState { setups: SealedRoundSetup[]; roots: Array<{ rootPath: string; files: string; agentExists: boolean; srcX: string }>; executed: Array<{ command: ProjectCommand; rootPath: string }> }
const checkPlan: CheckPlan = { source: "project", readiness: [TEST_COMMAND], projectBefore: ["passed"] };

async function services(options: { withPackage?: boolean; prefetchFails?: boolean } = {}) {
  const commits = await makeRepository(workspace, options.withPackage === true);
  const fake = fakeServicesDocker();
  const runParent = join(base, "runs");
  await mkdir(runParent, { recursive: true });
  const state: SealedState = { setups: [], roots: [], executed: [] };
  const sandbox = new TaskSandbox({ rootPath: workspace, taskId: OPERATION, docker: fake.docker, image: IMAGE, environment: { AGENTX_TOOL_STORE: toolStore, AGENTX_WORKER_PROCESS_SCOPE: "container" }, log: () => undefined });
  await sandbox.start();
  const sealed: SealedRoundPorts = {
    withSealedCheckRound(setup, round) {
      state.setups.push(setup);
      return withDetachedWorking(setup.docker, setup.plan, async (start) => {
        await start();
        state.roots.push({ rootPath: setup.rootPath, files: setup.plan.rootPath, agentExists: fake.containers.has(sandbox.name), srcX: await readFile(join(setup.rootPath, "src", "x.ts"), "utf8").catch(() => "") });
        const runners: CheckRunners = {
          async runProjectCommand(cmd) { state.executed.push({ command: cmd, rootPath: setup.rootPath }); return { exitCode: 0, timedOut: false, stdout: "ok", stderr: "" }; },
          runAgentCommand: () => Promise.resolve({ exitCode: 0, timedOut: false, output: "" }),
        };
        return round(runners);
      }, { returnTo: setup.workingPhaseNetwork ?? "none", pauseWorking: true });
    },
    buildServiceUsageRecord(input) {
      return Promise.resolve({ schemaVersion: 1, dependencies: input.planned.map((id) => ({ id, started: true, healthy: true, startMs: 0, resetCount: 0 })), unknownCalls: { domains: [], otherCount: 0 } });
    },
  };
  const config: TestServicesConfig = {
    docker: fake.docker, registry: REGISTRY, catalogEnv: "staging", edition: "public", probeImage: IMAGE, guardImage: IMAGE, maxMemMiB: 3072, runDirectoryParent: runParent,
    catalog: () => Promise.resolve(catalog), sealedRound: sealed, sleep: () => Promise.resolve(), log: () => undefined,
  };
  const run: TestServicesRun = await startTestServicesRun(config, { dependencies: [dependency()], hasDevcontainer: false, operationId: OPERATION, rootPath: workspace, repositoryPaths: [workspace], sandbox, workingPhase: false });
  const made: Array<{ root: string; purpose: string }> = [];
  const repository: ProofRepository = { repositoryId: "app", directory: workspace, path: ".", baseCommit: commits.base, candidateCommit: commits.candidate, candidateTree: commits.candidateTree };
  const options_: ProofRoundOptions = {
    rootPath: workspace, repositories: [repository], agentSandbox: sandbox, image: IMAGE, dependencyRoot: join(toolStore, "deps-root"), sealed: true,
    scratch: async (prefix) => mkdtemp(join(base, prefix)),
    newSandbox: (rootPath, purpose) => { made.push({ root: rootPath, purpose }); return new TaskSandbox({ rootPath, taskId: purpose, docker: fake.docker, image: IMAGE, environment: { AGENTX_TOOL_STORE: toolStore, AGENTX_WORKER_PROCESS_SCOPE: "container" }, log: () => undefined }); },
    prefetchFor: () => ({
      async run() {
        if (options.prefetchFails === true) return { ok: false, reason: "installing the npm packages in a clean container failed (exit 1): E404" };
        const data = await mkdtemp(join(base, "prefetch-"));
        await put(join(".agentx-cache", "npm/_cacache/content-v2/sha512/bb"), "trusted tarball", data);
        return { ok: true, root: data, cleanup: async () => { await rm(data, { recursive: true, force: true }); } };
      },
    }),
  };
  const proof: ProofRound = createProofRound(options_);
  const roots = { sealedRoot: () => proof.sealedRoot(), reportRoot: () => proof.runners.reportRoot!(), originalCode: proof.runners.originalCode!, markEntries: (entries: readonly CheckEntry[]) => proof.runners.markEntries!(entries) };
  // As the stage does: the runners are made once the clean roots are in place (`useCleanRoots` first), so a test makes them when it needs them.
  const go = (extra: Partial<Parameters<typeof runChecks>[2]> = {}) => runChecks(checkPlan, withTestServices(run, proof.runners), { budgetMs: 60_000, signal: SIGNAL, ...extra });
  return { fake, state, sandbox, run, proof, roots, get runners() { return withTestServices(run, proof.runners); }, made, commits, go, close: async () => { await proof.close(); await run.dispose(); await sandbox.dispose(); } };
}

describe("a task with test services gets a clean round (3)", () => {
  it("the sealed check sandbox mounts a FRESH CHECKOUT with TRUSTED dependencies, never the workspace: planted node_modules and target/ are not in it, the committed files and the store's data are", async () => {
    const h = await services({ withPackage: true });
    await put("node_modules/dep/index.js", "TAMPERED", workspace);
    await put("target/debug/app", "stale binary", workspace);
    await put("src/uncommitted.ts", "agent scratch\n", workspace);
    h.run.useCleanRoots(h.roots);
    const round = await h.go();
    expect(round.entries.map((entry) => entry.after)).toEqual(["passed"]);
    const [seen] = h.state.roots;
    expect(seen!.rootPath).not.toBe(workspace);
    expect(seen!.rootPath.startsWith(workspace)).toBe(false);
    // The check sandbox is planned over that folder alone.
    expect(seen!.files).toBe(seen!.rootPath);
    const runArgs = checkSandboxRuns(h.fake.calls)[0]!;
    expect(runArgs.join(" ")).toContain(`${seen!.rootPath}:${seen!.rootPath}`);
    expect(runArgs.join(" ")).not.toContain(`${workspace}:`);
    expect(await readFile(join(seen!.rootPath, "src", "x.ts"), "utf8")).toBe("export const x = 2;\n");
    for (const planted of ["node_modules", "target", "src/uncommitted.ts"]) await expect(stat(join(seen!.rootPath, planted))).rejects.toThrow();
    expect(await readFile(join(seen!.rootPath, ".agentx-cache/npm/_cacache/content-v2/sha512/bb"), "utf8")).toBe("trusted tarball");
    // The seeds and the check both ran in the clean folder.
    expect(h.state.executed.map((entry) => entry.rootPath)).toEqual([seen!.rootPath, seen!.rootPath]);
    expect(h.state.executed.map((entry) => entry.command.args.join(" "))).toEqual(["run migrate", "test"]);
    // No label: it was a clean round.
    expect(round.entries[0]!.proofNote).toBeUndefined();
    await h.close();
  });

  it("the agent is stopped first (its container killed and removed by name) and an empty one is there for the sealed round to freeze; the services start fresh for the round, after the clean folder exists", async () => {
    const h = await services();
    h.run.useCleanRoots(h.roots);
    const agent = h.sandbox.name;
    await h.go();
    const killed = h.fake.calls.findIndex((call) => call[0] === "kill" && call.includes(agent));
    const removed = h.fake.calls.findIndex((call, at) => at > killed && call[0] === "rm" && call.includes(agent));
    const helperStarted = h.fake.calls.findIndex((call) => call[0] === "run" && call.includes("--name") && /-h[0-9a-f]{10}$/u.test(nameOf(call)));
    const checkStarted = h.fake.calls.findIndex((call) => call[0] === "run" && call.includes("--name") && nameOf(call).endsWith("-check"));
    expect(killed).toBeGreaterThanOrEqual(0);
    expect(removed).toBeGreaterThan(killed);
    expect(helperStarted).toBeGreaterThan(removed);
    expect(checkStarted).toBeGreaterThan(helperStarted);
    // The sealed round found the agent's sandbox there (a new, empty container) to detach and freeze, and paused it.
    expect(h.state.roots[0]!.agentExists).toBe(true);
    expect(h.fake.calls.some((call) => call[0] === "pause" && call.includes(agent))).toBe(true);
    // The container that installed the dependencies is not kept: only the check sandbox runs the checks.
    expect(h.made.map((entry) => entry.purpose)).toEqual(["install"]);
    await h.close();
  });

  it("the original code is checked in its OWN clean checkout (the base commit's files), by a second round with fresh services, never by swapping the workspace's files", async () => {
    const h = await services();
    h.run.useCleanRoots(h.roots);
    await h.go();
    const original = h.runners.originalCode!([{ directory: workspace, commit: h.commits.base, overlay: [] }]);
    let duringOriginal: string | undefined;
    await original.run(async () => { await h.go(); duringOriginal = h.runners.reportRoot!(); });
    expect(h.state.roots).toHaveLength(2);
    expect(h.state.roots[0]!.srcX).toBe("export const x = 2;\n");
    expect(h.state.roots[1]!.srcX).toBe("export const x = 1;\n");
    expect(h.state.roots[1]!.rootPath).not.toBe(h.state.roots[0]!.rootPath);
    expect(await readFile(join(workspace, "src", "x.ts"), "utf8")).toBe("export const x = 2;\n");
    expect(h.state.setups).toHaveLength(2);
    // The checks' reports are read from the original code's folder only while its phase runs; after it, from the candidate's again (a reader after the phase, the evidence, must never take the original code's reports for the change's).
    expect(duringOriginal).toBe(h.state.roots[1]!.rootPath);
    expect(h.runners.reportRoot!()).toBe(h.state.roots[0]!.rootPath);
    await h.close();
  });

  it("when the clean copy cannot be made the check does not run (it says why), the services are never started and the workspace is not used instead", async () => {
    const h = await services({ withPackage: true, prefetchFails: true });
    h.run.useCleanRoots(h.roots);
    const round = await h.go();
    expect(round.entries.map((entry) => entry.after)).toEqual(["not_run"]);
    expect(round.entries[0]!.output).toBe("Rovara did not run this check on a clean copy of the code: installing the npm packages in a clean container failed (exit 1): E404");
    expect(h.state.setups).toEqual([]);
    expect(h.fake.calls.some((call) => call[0] === "run" && call.includes("--name") && /-h[0-9a-f]{10}$/u.test(nameOf(call)))).toBe(false);
    await h.close();
  });

  it("without a clean round (the worker cannot make one) the round still runs, and every result that ran says it was not on a clean copy; with one, no result carries the note", async () => {
    const h = await services();
    h.run.markNotClean("this worker has no task sandbox image to make a clean copy with");
    const round = await h.go();
    expect(h.state.roots[0]!.rootPath).toBe(workspace);
    expect(round.entries[0]).toMatchObject({ after: "passed", proofNote: "not run on a clean copy of the code: this worker has no task sandbox image to make a clean copy with" });
    await h.close();
  });

  it("the stage wires it: a stage with test services and a sandbox gets clean roots; one that cannot make a round gets the reason", async () => {
    await makeRepository(workspace, false);
    const fake = fakeServicesDocker();
    const environment = { AGENTX_SANDBOX_IMAGE: IMAGE, AGENTX_TOOL_STORE: toolStore, AGENTX_WORKER_PROCESS_SCOPE: "container" } as NodeJS.ProcessEnv;
    const sandbox = new TaskSandbox({ rootPath: workspace, taskId: "op", docker: fake.docker, image: IMAGE, environment, log: () => undefined });
    const input = {
      injectedRunners: undefined, taskShell: { kind: "sandbox" as const, docker: fake.docker, image: IMAGE, environment }, sandbox, devcontainer: false, bashOperations: true, localShell: false, testServices: true,
      rootPath: workspace, operationId: "op", repositories: [{ repositoryId: "app", directory: workspace, baseCommitSha: "1".repeat(40) }], candidate: [{ repositoryId: "app", commitSha: "2".repeat(40), treeSha: "3".repeat(40), baseCommitSha: "1".repeat(40) }], progress: () => undefined,
      fallback: () => { throw new Error("not used"); }, say: async () => undefined,
    };
    const clean = stageProof(input);
    expect(clean.services).toHaveProperty("roots");
    await clean.close();
    const without = stageProof({ ...input, taskShell: { kind: "sandbox" as const, docker: fake.docker, environment: { AGENTX_TOOL_STORE: toolStore } }, fallback: () => ({}) as CheckRunners });
    expect(without.services).toEqual({ notClean: "this worker has no task sandbox image to make a clean copy with" });
    expect(stageProof({ ...input, testServices: false, fallback: () => ({}) as CheckRunners }).services).toBeUndefined();
  });
});

// ---- Review fixes: the folder a hosted worker's round mounts, the label on every fallback, the pictures of a clean round

describe("a hosted worker's round mounts a folder the host's Docker sees (the real defaultCopyRoot rule)", () => {
  const hosted = { AGENTX_SANDBOX_IMAGE: IMAGE, AGENTX_WORKER_PROCESS_SCOPE: "container" } as NodeJS.ProcessEnv;
  async function roundWith(sharedFolders: { base: string; runtimeRoot: string }) {
    const commits = await makeRepository(workspace, false);
    const fake = fakeServicesDocker();
    const environment = { ...hosted, AGENTX_TOOL_STORE: toolStore };
    const agent = new TaskSandbox({ rootPath: workspace, taskId: "agent", docker: fake.docker, image: IMAGE, environment, log: () => undefined });
    await agent.start();
    const round = proofRoundFor({
      injectedRunners: undefined, taskShell: { kind: "sandbox", docker: fake.docker, image: IMAGE, environment }, sandbox: agent, devcontainer: false, bashOperations: true, localShell: false, testServices: false,
      rootPath: workspace, operationId: "op", repositories: [{ repositoryId: "app", directory: workspace, baseCommitSha: commits.base }], candidate: [{ repositoryId: "app", commitSha: commits.candidate, treeSha: commits.candidateTree, baseCommitSha: commits.base }], progress: () => undefined, sharedFolders,
    })!;
    return { round, fake };
  }

  it("the round's folder is made inside the folder the worker and Docker share, and that is the path the round's container binds (never the worker container's own /tmp)", async () => {
    const runtimeRoot = join(base, "agentx-runtime");
    await mkdir(join(runtimeRoot, "tmp"), { recursive: true });
    const { round, fake } = await roundWith({ base: join(runtimeRoot, "tmp"), runtimeRoot });
    await round.runners.runProjectCommand(command("echo", ["hi"]), SIGNAL);
    const roundRun = runsNamed(fake.calls, "-round-")[0]!;
    const binds = roundRun.flatMap((arg, at) => (roundRun[at - 1] === "--volume" ? [arg] : [])).filter((bind) => !bind.endsWith(":ro"));
    // The checkout, and (P2) the folder the runners' reports are written to: both made the same way, in the shared folder, each bound at its own path.
    expect(binds).toHaveLength(2);
    const [from, to] = binds[0]!.split(":");
    expect(from).toBe(to);
    expect(from!.startsWith(`${join(runtimeRoot, "tmp")}/proof-`)).toBe(true);
    const [reportsFrom, reportsTo] = binds[1]!.split(":");
    expect(reportsFrom).toBe(reportsTo);
    expect(reportsFrom!.startsWith(`${join(runtimeRoot, "tmp")}/reports-`)).toBe(true);
    expect(reportsFrom!.endsWith("/r")).toBe(true);
    await round.close();
  });

  it("with no such folder (the temporary directory is the worker container's own), the round is not made: couldn't run with the reason, and no round container starts", async () => {
    const runtimeRoot = join(base, "agentx-runtime");
    await mkdir(join(base, "worker-tmp"), { recursive: true });
    const { round, fake } = await roundWith({ base: join(base, "worker-tmp"), runtimeRoot });
    const refusal = round.runners.runProjectCommand(command("echo", ["hi"]), SIGNAL);
    await expect(refusal).rejects.toBeInstanceOf(CheckNotRunError);
    await expect(refusal).rejects.toThrow("Rovara did not run this check on a clean copy of the code: no folder the worker and Docker share");
    expect(runsNamed(fake.calls, "-round-")).toEqual([]);
    await round.close();
  });
});

describe("every fallback without a clean round says so on each result that ran", () => {
  const entry = (after: CheckEntry["after"]): CheckEntry => ({ id: "readiness:0", label: "npm test", source: "project", before: "passed", after, class: "passing", output: "", durationMs: 1 });
  const input = {
    injectedRunners: undefined, taskShell: { kind: "sandbox" as const, image: IMAGE, environment: {} as NodeJS.ProcessEnv }, sandbox: undefined, devcontainer: false, bashOperations: true, localShell: false, testServices: false,
    rootPath: workspace, operationId: "op", repositories: [], candidate: [], progress: () => undefined, say: async () => undefined,
  };
  const plain = (): CheckRunners => ({ runProjectCommand: async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }) }) as unknown as CheckRunners;

  it("a dev container, the local shell, no sandbox: the results that ran carry the not-clean note with the reason; one that did not run carries none", async () => {
    for (const [over, reason] of [[{ devcontainer: true, sandbox: {} as TaskSandbox }, "this project's checks run in its dev container"], [{ localShell: true }, "this worker ran the task's commands outside a task sandbox"], [{}, "this worker ran the task's commands outside a task sandbox"]] as const) {
      const proof = stageProof({ ...input, ...over, fallback: plain });
      const marked = proof.runners.markEntries!([entry("passed"), entry("failed"), entry("not_run")]);
      expect(marked.map((item) => item.proofNote)).toEqual([`not run on a clean copy of the code: ${reason}`, `not run on a clean copy of the code: ${reason}`, undefined]);
      const round = await runChecks({ source: "project", readiness: [command("npm", ["test"])], projectBefore: ["passed"] }, proof.runners, { budgetMs: 10_000, signal: SIGNAL });
      expect(round.entries[0]).toMatchObject({ after: "passed", proofNote: `not run on a clean copy of the code: ${reason}` });
    }
  });

  it("runners a test injected are left as they are (a seam the worker never sets)", () => {
    const injected = plain();
    expect(stageProof({ ...input, injectedRunners: injected, fallback: () => injected }).runners).toBe(injected);
  });
});

describe("the pictures of a clean round follow the round (browser evidence)", () => {
  it("the capture joins the round's container for each side, the 'before' is the round's own original code (never the workspace swapped in place), and the signed-in runner (one container for both sides) is not given the round", async () => {
    const { saveStageBrowserEvidence } = await import("../../packages/worker/src/browser-evidence-stage.js");
    const calls: string[] = [];
    let seen: Parameters<NonNullable<Parameters<typeof saveStageBrowserEvidence>[0]["dependencies"]["collectBrowserEvidence"]>>[0] | undefined;
    const runners = {
      kind: "sandbox" as const, runProjectCommand: async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      sandboxName: async () => "agentx-task-op-round-1",
      originalCode: () => ({ run: async <T>(work: () => Promise<T>): Promise<T> => { calls.push("round original"); return work(); } }),
    };
    await saveStageBrowserEvidence({
      recipe: { start: { command: "npm", args: ["start"] }, port: 3000, routes: ["/"] } as never, signedIn: { units: [] } as never, repositories: [{ repositoryId: "app", directory: workspace }], candidate: [], rootPath: workspace, runners, sandboxName: "agentx-task-op",
      dependencies: { signedInUnitRunner: async () => { throw new Error("not given"); }, collectBrowserEvidence: async (work) => { seen = work; throw new Error("stop here"); } },
      discardReports: async () => { calls.push("discard"); }, docker: undefined, signal: SIGNAL, budgetMs: 10_000, progress: async () => undefined,
    });
    expect(seen).toBeDefined();
    expect(await seen!.sandboxNameNow!()).toBe("agentx-task-op-round-1");
    await seen!.originalCode([{ directory: workspace, commit: "1".repeat(40) }]).run(async () => undefined);
    expect(calls).toEqual(["discard", "round original"]);
    expect(seen!.signedInRunner).toBeUndefined();
    expect(seen!.signedInRunnerFor).toBeUndefined();
  });
});
