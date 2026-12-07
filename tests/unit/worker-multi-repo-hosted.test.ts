// C-MULTIREPO: multi-repository checks on the hosted task sandbox. The supplier takes the runner's kind: "sandbox" runs in MR1's check root exactly as "local" does, with the same fallbacks.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EvidenceRawSchema, MULTI_REPO_FALLBACK_NOTES } from "@agentx/contracts";
import { isolatedGitEnvironment } from "../../packages/worker/src/git.js";
import * as partCopies from "../../packages/worker/src/parallel-parts-git.js";
import { createRepositoryCheckSupplier } from "../../packages/worker/src/multi-repo-supplier.js";
import { createCheckRunners, runChecks, type CheckPlan, type CheckRunners } from "../../packages/worker/src/verification/checks.js";

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Codex", "-c", "user.email=noreply@openai.com", ...args], { cwd, env: isolatedGitEnvironment(cwd), encoding: "utf8" }).trim();
const put = async (root: string, path: string, text: string, mode?: number) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); if (mode !== undefined) await chmod(join(root, path), mode); };
const [, , , , , , WIRING, COPY] = MULTI_REPO_FALLBACK_NOTES;
const LOCAL_ONLY_NOTE = "tested separately: multi-repository checks run only on the local runner for now";

async function workspace(repos: Record<string, Record<string, string>>) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "mr-hosted-")));
  roots.push(root);
  const repositories: { repositoryId: string; path: string; baseCommit: string }[] = [];
  for (const [name, files] of Object.entries(repos)) {
    const directory = join(root, name); await mkdir(directory, { recursive: true });
    git(directory, "init", "-q");
    for (const [path, text] of Object.entries(files)) await put(directory, path, text);
    git(directory, "add", "-A"); git(directory, "commit", "-qm", "base");
    repositories.push({ repositoryId: name, path: name, baseCommit: git(directory, "rev-parse", "HEAD") });
  }
  return { root, repositories };
}
async function nodeWorkspace() {
  const w = await workspace({
    app: { ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ name: "app", dependencies: { lib: "file:../lib" } }), "test.js": "console.log(require('lib')());\n" },
    lib: { ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ name: "lib", main: "index.js" }), "index.js": "module.exports = () => 'from-lib';\n" },
  });
  await symlink("../../lib", (await mkdir(join(w.root, "app/node_modules"), { recursive: true }), join(w.root, "app/node_modules/lib")));
  return w;
}
const nodePlan: CheckPlan = { source: "project", readiness: [{ executable: process.execPath, args: ["test.js"], cwd: "app", timeoutSeconds: 20 }] };
async function pythonWorkspace() {
  return workspace({
    app: { "pyproject.toml": '[project]\nname = "app"\ndependencies = ["libpkg"]\n', "src/apppkg/__init__.py": "VALUE = 'app'\n" },
    lib: { "pyproject.toml": '[project]\nname = "libpkg"\n', "src/libpkg/__init__.py": "VALUE = 'lib'\n" },
  });
}
const pythonPlan: CheckPlan = { source: "project", readiness: [{ executable: "python3", args: ["-c", "import libpkg; print(libpkg.VALUE)"], cwd: "app", timeoutSeconds: 20 }] };

/** A hosted runner as the supplier sees it: the real command execution under a runner kind, recording where each command was asked to run (its cwd, relative to the workspace, as the sandbox resolves it). */
function hosted(root: string, kind: CheckRunners["kind"], options: { pip?: "copy" | "fail" } = {}) {
  const real = createCheckRunners({ rootPath: root, local: true });
  const cwds: string[] = [];
  const runners: CheckRunners = { ...real, ...(kind === undefined ? {} : { kind }), async runProjectCommand(command, signal, session) {
    cwds.push(command.cwd);
    if (options.pip !== undefined && command.executable === "python3" && command.args.slice(0, 3).join(" ") === "-m pip install") {
      if (options.pip === "fail") return { exitCode: 1, timedOut: false, stdout: "", stderr: "ModuleNotFoundError: No module named 'setuptools'" };
      const cwd = join(root, command.cwd);
      await cp(join(resolve(cwd, command.args.at(-1)!), "src/libpkg"), join(resolve(cwd, command.args[command.args.indexOf("--target") + 1]!), "libpkg"), { recursive: true });
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    }
    return real.runProjectCommand(command, signal, session);
  } };
  if (kind === undefined) delete runners.kind;
  return { runners, cwds };
}
const options = () => ({ signal: new AbortController().signal, budgetMs: 60_000 });
const checkRoots = async (root: string) => (await readdir(root)).filter((name) => name.startsWith(".agentx-check-"));
const evidenceOf = (supplier: ReturnType<typeof createRepositoryCheckSupplier>, kind: CheckRunners["kind"]) => supplier.evidence({ kind, signal: new AbortController().signal, budgetMs: 0 });

describe("C-MULTIREPO: the hosted task sandbox runs the cross-repository checks", () => {
  it("a sandbox round runs in MR1's check root, passes as the local runner does, and records the edge with no note", async () => {
    const w = await nodeWorkspace();
    const today = await runChecks(nodePlan, createCheckRunners({ rootPath: w.root, local: true }), options());
    const { runners, cwds } = hosted(w.root, "sandbox");
    const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
    const scoped = supplier.scope(runners);
    const round = await runChecks(nodePlan, scoped, options());
    expect(round.entries.map((entry) => [entry.after, entry.output])).toEqual(today.entries.map((entry) => [entry.after, entry.output]));
    expect(round.entries.map((entry) => entry.after)).toEqual(["passed"]);
    // The sandbox was asked to run the check in the worker's check root (a folder of the workspace it mounts), not in the repository.
    expect(cwds).toHaveLength(1);
    expect(cwds[0]).toMatch(/^\.agentx-check-[^/]+\/app$/u);
    expect(scoped.reportRoot?.()).toBeDefined();
    expect(supplier.notes()).toEqual([]);
    expect(await evidenceOf(supplier, "sandbox")).toEqual({ edges: [{ consumer: "app", provider: "lib", language: "node", source: "both" }], notes: [] });
    expect(await checkRoots(w.root)).toEqual([]);
  });

  it("a sandbox round that cannot be wired falls back to each repository on its own and says why", async () => {
    const w = await pythonWorkspace();
    const { runners, cwds } = hosted(w.root, "sandbox", { pip: "fail" });
    const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
    await runChecks(pythonPlan, supplier.scope(runners), options());
    // The wiring setup ran in the check root and failed; the checks then ran in the repository itself.
    expect(cwds[0]).toMatch(/^\.agentx-check-[^/]+\/app$/u);
    expect(cwds.at(-1)).toBe("app");
    const evidence = await evidenceOf(supplier, "sandbox");
    expect(evidence?.notes).toEqual([WIRING]);
    expect(supplier.notes()).toEqual([WIRING]);
    expect(EvidenceRawSchema.shape.repositoryEdges.parse(evidence)).toEqual(evidence);
    expect(await checkRoots(w.root)).toEqual([]);
  });

  it("a sandbox round whose copy is refused falls back with the fixed words, never the cause", async () => {
    const w = await nodeWorkspace();
    vi.spyOn(partCopies, "createPartWorkingCopy").mockRejectedValue(new Error(`private ${w.root} cause`));
    const { runners, cwds } = hosted(w.root, "sandbox");
    const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
    const round = await runChecks(nodePlan, supplier.scope(runners), options());
    expect(round.entries.map((entry) => entry.after)).toEqual(["passed"]);
    expect(cwds).toEqual(["app"]);
    const evidence = await evidenceOf(supplier, "sandbox");
    expect(evidence?.notes).toEqual([COPY]);
    expect(JSON.stringify(evidence)).not.toContain("private");
  });

  it("the other hosted runners (dev container, sealed test-services round) and a runner of no kind keep today's per-repository path, with the note", async () => {
    for (const kind of ["devcontainer", "sealed", undefined] as const) {
      const w = await nodeWorkspace();
      const { runners, cwds } = hosted(w.root, kind);
      const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
      const scoped = supplier.scope(runners);
      expect(scoped).toBe(runners);
      expect(supplier.notes()).toEqual([LOCAL_ONLY_NOTE]);
      await runChecks(nodePlan, scoped, options());
      expect(cwds).toEqual(["app"]);
      expect(await evidenceOf(supplier, kind)).toBeUndefined();
    }
  });

  it("nightly stays single-repository on the sandbox: the exact runners and no note", async () => {
    const w = await nodeWorkspace();
    const { runners } = hosted(w.root, "sandbox");
    const supplier = createRepositoryCheckSupplier({ live: true, nightly: true, rootPath: w.root, repositories: w.repositories });
    expect(supplier.scope(runners)).toBe(runners);
    expect(supplier.notes()).toEqual([]);
  });

  it("a link planted in the check root by a program the sandbox left running is never followed by the worker's own writes", async () => {
    const w = await workspace({
      "svc/app": { ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ name: "app", dependencies: { lib: "file:../../lib" } }), "test.js": "console.log(require('lib')());\n" },
      lib: { ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ name: "lib", main: "index.js" }), "index.js": "module.exports = () => 'from-lib';\n" },
    });
    await mkdir(join(w.root, ".agentx"));
    const real = partCopies.createPartWorkingCopy;
    let planted = false;
    vi.spyOn(partCopies, "createPartWorkingCopy").mockImplementation(async (input) => {
      const copy = await real(input);
      // After the first copy is made and before the worker moves it into the check root: a folder of the root becomes a link into the worker's state.
      if (!planted) { planted = true; const [root] = await checkRoots(w.root); await symlink(join(w.root, ".agentx"), join(w.root, root!, "svc")); }
      return copy;
    });
    const { runners } = hosted(w.root, "sandbox");
    const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
    const plan: CheckPlan = { source: "project", readiness: [{ executable: process.execPath, args: ["test.js"], cwd: "svc/app", timeoutSeconds: 20 }] };
    await runChecks(plan, supplier.scope(runners), options());
    expect(planted).toBe(true);
    expect(await readdir(join(w.root, ".agentx"))).not.toContain("app");
    expect((await evidenceOf(supplier, "sandbox"))?.notes).toEqual([COPY]);
  });
});
