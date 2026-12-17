// Hotfix H2 safety tightening (security review of PR #2261): when no clean proof round can be made, the checks and the comparison with the original code run in the work tree, where files the candidate leaves out (the
// environment-folders rule) still are. A coder-made environment folder could hold code that makes a test fail on the original code and pass now while the pushed code does not hold it. So a comparison made in the work tree, with
// an environment folder the CODER made, is read as not proven with the typed reason `hidden_environment_in_work_tree` (work-tree-proof-guard.ts). A folder setup made (the HO-12 `.venv` the coder installed more into) and a work
// tree with no environment folder keep today's reading; a comparison on a clean proof round is never touched. Real Git.
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { TestProofSchema, TestProofWriteSchema, type ProjectCommand, type TestProof } from "@agentx/contracts";
import { recordInstallBaseline } from "../../packages/worker/src/install-baseline-record.js";
import { HIDDEN_ENVIRONMENT_SENTENCE, coderEnvironmentRootsIn, guardedWorkTreeProof, hasCoderEnvironment, purgeRegenerableCaches, withheldForHiddenEnvironment, withoutBytecodeWrites } from "../../packages/worker/src/work-tree-proof-guard.js";
import { notComparedReason } from "../../packages/broker/src/core/proof/weakening-flags.js";
import { access } from "node:fs/promises";
import { stageProof } from "../../packages/worker/src/proof-round-wiring.js";
import { newTestsComparison } from "../../packages/worker/src/verification/build-test-proof-run.js";
import { newTestsRecord } from "../../packages/worker/src/verification/build-test-proof.js";
import { runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { reportingRunner, withoutReports } from "../support/fails-without-change-fixture.js";
import { passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const execFile = promisify(execFileCallback);
const cleanup: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function put(directory: string, path: string, text: string): Promise<void> { await mkdir(join(directory, path, ".."), { recursive: true }); await writeFile(join(directory, path), text); }
async function workspace(): Promise<{ root: string; directory: string; baseCommitSha: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-work-tree-guard-")));
  cleanup.push(root);
  const directory = join(root, "repo", "app");
  await mkdir(directory, { recursive: true });
  await execFile("git", ["init", "--quiet", directory]);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  await put(directory, "pyproject.toml", "[project]\nname = \"app\"\n");
  await put(directory, "src/app/__init__.py", "\n");
  await git(directory, "add", "-A");
  await git(directory, "commit", "--quiet", "-m", "baseline");
  await mkdir(join(root, ".agentx"), { recursive: true });
  const baseCommitSha = await git(directory, "rev-parse", "HEAD");
  await writeFile(join(root, ".agentx/preparation-manifest.json"), JSON.stringify({ schemaVersion: 2, repositories: [{ name: "app", path: "repo/app", resolvedCommit: baseCommitSha }] }));
  return { root, directory, baseCommitSha };
}
async function venv(directory: string, folder: string, files = 3): Promise<void> {
  await put(directory, `${folder}/pyvenv.cfg`, "home = /usr/bin\nversion = 3.12.0\n");
  for (let at = 0; at < files; at += 1) await put(directory, `${folder}/lib/python3.12/site-packages/p${String(at)}/__init__.py`, "x = 1\n");
}
const realChange = (directory: string) => put(directory, "src/app/__init__.py", "def f():\n    return 1\n");

/** A comparison that proved the change: what the guard may take away. */
const PROVED: TestProof = TestProofWriteSchema.parse({
  schemaVersion: 1, proofRules: 4, candidateDigest: "b".repeat(64), status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10,
  items: [
    { checkId: "readiness:0", label: "pytest", granularity: "test", test: "tests/test_app.py::test_f", verdict: "proves_change", reason: "failed_on_old" },
    { checkId: "readiness:0", label: "pytest", granularity: "test", test: "tests/test_app.py::test_g", verdict: "does_not_prove", reason: "passed_on_old" },
    { checkId: "readiness:1", label: "ruff", granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" },
  ],
  controlRuns: [{ checkId: "readiness:0", command: "check", after: "passed", exitCode: 0, tests: "read", keptPassed: ["tests/test_app.py::test_g"], keptPassedCount: 1, controlPassedCount: 1, headPassedCount: 2, controlFailed: [], controlFailedCount: 0, regressedCount: 0 }],
  readOnHeadBuild: ["readiness:0"],
});

describe("which environment folders the coder made", () => {
  it("a .venv the coder made (no setup record under it) is the coder's; the real change alone is none", async () => {
    const { root, directory, baseCommitSha } = await workspace();
    await realChange(directory);
    expect(await coderEnvironmentRootsIn(root, { directory, baseCommitSha })).toEqual([]);
    await venv(directory, "tools/env");
    await put(directory, "node_modules/left-pad/index.js", "module.exports = 1;\n");
    expect(await coderEnvironmentRootsIn(root, { directory, baseCommitSha })).toEqual(["node_modules", "tools/env"]);
  });

  it("HO-12: setup's .venv, which the coder installed more into, is setup's (its record holds files under it)", async () => {
    const { root, directory, baseCommitSha } = await workspace();
    await venv(directory, ".venv");
    await recordInstallBaseline(root, ["repo/app"]);
    await venv(directory, ".venv", 40);
    await realChange(directory);
    expect(await coderEnvironmentRootsIn(root, { directory, baseCommitSha })).toEqual([]);
    expect(await hasCoderEnvironment(root, [{ directory, baseCommitSha }])).toBe(false);
  });

  it("a folder the base tracks is the repository's code, not an environment folder", async () => {
    const { root, directory } = await workspace();
    await put(directory, "vendor/node_modules/a.js", "1\n");
    await git(directory, "add", "-A");
    await git(directory, "commit", "--quiet", "-m", "vendored");
    await put(directory, "vendor/node_modules/b.js", "2\n");
    expect(await coderEnvironmentRootsIn(root, { directory, baseCommitSha: await git(directory, "rev-parse", "HEAD") })).toEqual([]);
  });

  it("fails closed: a folder Git cannot read counts as holding one", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-work-tree-guard-")));
    cleanup.push(root);
    expect(await hasCoderEnvironment(root, [{ directory: join(root, "missing") }])).toBe(true);
  });
});

describe("the CHECKS stage's fallback: a comparison in the work tree", () => {
  const measured = (proof: TestProof) => { let calls = 0; const told: boolean[] = []; return { calls: () => calls, told, measure: async (withheld: boolean) => { calls += 1; told.push(withheld); return proof; } }; };

  it("fallback plus a dropped coder-made folder is not Proven: every measured item reads not_checked with the typed reason, and no keep reading is left", async () => {
    const { root, directory, baseCommitSha } = await workspace();
    await realChange(directory);
    await venv(directory, "env");
    const said: string[] = [];
    const run = measured(PROVED);
    const kept = await guardedWorkTreeProof({ clean: false, rootPath: root, repositories: [{ directory, baseCommitSha }], say: async (message) => { said.push(message); }, measure: run.measure });
    expect(run.calls()).toBe(1);
    // The comparison is told it will be withheld, so it posts no "N fail there and pass now" line of its own: only the guard's sentence is said.
    expect(run.told).toEqual([true]);
    expect(kept).toMatchObject({ status: "not_checked", note: "hidden_environment_in_work_tree" });
    expect(kept!.items.map((item) => [item.verdict, item.reason])).toEqual([
      ["not_checked", "hidden_environment_in_work_tree"], ["not_checked", "hidden_environment_in_work_tree"], ["not_applicable", "not_a_test_check"],
    ]);
    expect(kept!.items.some((item) => item.verdict === "proves_change" || item.verdict === "does_not_prove")).toBe(false);
    expect(kept!.controlRuns).toBeUndefined();
    expect(kept!.readOnHeadBuild).toBeUndefined();
    expect(said).toEqual([HIDDEN_ENVIRONMENT_SENTENCE]);
    // The worker may write it and every broker reads it (a reader that did not know the reason would drop the whole proof: never a Proven either).
    expect(TestProofWriteSchema.parse(kept)).toEqual(kept);
    expect(TestProofSchema.parse(kept).items[0]).toMatchObject({ verdict: "not_checked", reason: "hidden_environment_in_work_tree" });
    expect(newTestsRecord(kept!, "not_needed")?.outcome).toBe("not_checked");
    // The reviewer's flags say why, not "the original code was not run".
    expect(notComparedReason(kept, kept!.candidateDigest)).toBe("the result was withheld: the checks ran in the task's own workspace, and folders the agent created there were not part of the change");
  });

  it("fallback with no dropped folder behaves as before: the proof is unchanged and nothing is said", async () => {
    const { root, directory, baseCommitSha } = await workspace();
    await realChange(directory);
    const said: string[] = [];
    const kept = await guardedWorkTreeProof({ clean: false, rootPath: root, repositories: [{ directory, baseCommitSha }], say: async (message) => { said.push(message); }, measure: measured(PROVED).measure });
    expect(kept).toBe(PROVED);
    expect(said).toEqual([]);
  });

  it("fallback with setup's .venv (HO-12 shape) behaves as before", async () => {
    const { root, directory, baseCommitSha } = await workspace();
    await venv(directory, ".venv");
    await recordInstallBaseline(root, ["repo/app"]);
    await venv(directory, ".venv", 40);
    await realChange(directory);
    expect(await guardedWorkTreeProof({ clean: false, rootPath: root, repositories: [{ directory, baseCommitSha }], measure: measured(PROVED).measure })).toBe(PROVED);
  });

  it("a clean proof round is never touched, whatever the work tree holds", async () => {
    const { root, directory, baseCommitSha } = await workspace();
    await venv(directory, "env");
    expect(await guardedWorkTreeProof({ clean: true, rootPath: root, repositories: [{ directory, baseCommitSha }], measure: measured(PROVED).measure })).toBe(PROVED);
  });

  it("a withheld comparison with nothing measured says nothing", async () => {
    const { root, directory, baseCommitSha } = await workspace();
    await venv(directory, "env");
    const none = TestProofWriteSchema.parse({ ...PROVED, status: "no_changed_tests", note: "no_changed_tests", items: [], controlRuns: undefined, readOnHeadBuild: undefined });
    const said: string[] = [];
    expect(await guardedWorkTreeProof({ clean: false, rootPath: root, repositories: [{ directory, baseCommitSha }], say: async (message) => { said.push(message); }, measure: async () => none })).toBe(none);
    expect(said).toEqual([]);
  });

  it("no comparison is still no comparison", async () => {
    const { root, directory, baseCommitSha } = await workspace();
    await venv(directory, "env");
    expect(await guardedWorkTreeProof({ clean: false, rootPath: root, repositories: [{ directory, baseCommitSha }], measure: async () => undefined })).toBeUndefined();
  });

  it("withholding never invents a measurement: a proof with no changed tests is left alone", () => {
    const none = TestProofWriteSchema.parse({ ...PROVED, status: "no_changed_tests", note: "no_changed_tests", items: [], controlRuns: undefined, readOnHeadBuild: undefined });
    expect(withheldForHiddenEnvironment(none)).toBe(none);
  });

  it("the stage says whether it made a proof round: runners it was given are the fallback", () => {
    const proof = stageProof({
      injectedRunners: { kind: "local" } as never, taskShell: undefined, sandbox: undefined, devcontainer: false, bashOperations: false, localShell: true, testServices: false, rootPath: "/w", operationId: "op",
      repositories: [], candidate: [], progress: () => undefined, fallback: () => ({ kind: "local" }) as never, say: async () => undefined,
    });
    expect(proof.clean).toBe(false);
  });
});

describe("the build's comparison in the agent's sandbox (the clean re-run fell back)", () => {
  const TEST_COMMAND: ProjectCommand = { cwd: ".", executable: "pytest", args: [], timeoutSeconds: 60 };
  const START = { "src/feature.txt": "return wrong\n", "tests/old.spec.txt": 'test a: src/feature.txt has "return"\n' };
  const CANDIDATE = { "src/feature.txt": "return right\n", "tests/new.spec.txt": 'test feature: src/feature.txt has "right"\n' };
  async function compareWith(hiddenEnvironment: (() => Promise<boolean>) | undefined) {
    const made = await repositoryWithCandidate(START, CANDIDATE);
    cleanup.push(made.directory);
    const notes: string[] = [];
    const compare = newTestsComparison({
      repositories: () => Promise.resolve({ repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }], candidateDigest: "a".repeat(64) }),
      runners: withoutReports(reportingRunner(made.directory, {})), rootPath: made.directory, cleanNotMade: { note: "No clean re-run: test.", onNote: (message) => notes.push(message) },
      ...(hiddenEnvironment === undefined ? {} : { hiddenEnvironment }), runProof: runTestProof,
    });
    const result = await compare({ plan: { source: "project", readiness: [TEST_COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "test")], budgetMs: 600_000, signal: new AbortController().signal });
    return { result, notes };
  }

  it("with no coder-made folder the comparison proves the change as before", async () => {
    const { result, notes } = await compareWith(async () => false);
    expect(result?.kind).toBe("compared");
    expect(result?.kind === "compared" && result.proof.items.some((item) => item.verdict === "proves_change")).toBe(true);
    expect(notes).not.toContain(HIDDEN_ENVIRONMENT_SENTENCE);
  });

  it("with a coder-made folder the same comparison is not proven, with the typed reason, and the timeline says why", async () => {
    const { result, notes } = await compareWith(async () => true);
    expect(result?.kind).toBe("compared");
    const proof = result?.kind === "compared" ? result.proof : undefined;
    expect(proof).toMatchObject({ status: "not_checked", note: "hidden_environment_in_work_tree" });
    expect(proof!.items.length).toBeGreaterThan(0);
    expect(proof!.items.every((item) => item.verdict === "not_applicable" || (item.verdict === "not_checked" && item.reason === "hidden_environment_in_work_tree"))).toBe(true);
    expect(notes).toContain(HIDDEN_ENVIRONMENT_SENTENCE);
  });
});

describe("regenerable caches: a Python test run in the work tree is not a coder-made folder, and a planted .pyc or cache entry never stays", () => {
  const exists = (path: string) => access(path).then(() => true, () => false);
  const fallbackStage = (directory: string, baseCommitSha: string, calls: Array<Record<string, string> | undefined> = []) => stageProof({
    injectedRunners: undefined, taskShell: { kind: "local" } as never, sandbox: undefined, devcontainer: false, bashOperations: false, localShell: true, testServices: false, rootPath: directory, operationId: "op",
    repositories: [{ repositoryId: "app", directory, baseCommitSha }], candidate: [], progress: () => undefined, say: async () => undefined,
    fallback: () => ({ runProjectCommand: async (command: { env?: Record<string, string> }) => { calls.push(command.env); return { exitCode: 0, timedOut: false, stdout: "", stderr: "" }; } }) as never,
  });

  it("a Python repository with no .gitignore, after the coder ran pytest: the fallback deletes its __pycache__ before the checks, and the comparison is NOT withheld", async () => {
    const { root, directory, baseCommitSha } = await workspace();
    await realChange(directory);
    // What `pytest` leaves in a repository that ignores nothing.
    await put(directory, "src/app/__pycache__/__init__.cpython-312.pyc", "bytecode");
    await put(directory, "tests/__pycache__/test_app.cpython-312-pytest-8.3.4.pyc", "bytecode");
    await put(directory, ".pytest_cache/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55\n");
    await put(directory, ".pytest_cache/v/cache/nodeids", "[]");
    expect(await hasCoderEnvironment(root, [{ directory, baseCommitSha }])).toBe(true);
    const stage = fallbackStage(directory, baseCommitSha);
    expect(stage.clean).toBe(false);
    await stage.beforeChecks();
    expect(await exists(join(directory, "src/app/__pycache__"))).toBe(false);
    expect(await exists(join(directory, "tests/__pycache__"))).toBe(false);
    expect(await exists(join(directory, "src/app/__init__.py"))).toBe(true);
    // pytest's own cache (a signed CACHEDIR.TAG: regenerable by the standard) goes too.
    expect(await exists(join(directory, ".pytest_cache"))).toBe(false);
    expect(await coderEnvironmentRootsIn(root, { directory, baseCommitSha })).toEqual([]);
    // Rovara's own fallback pytest run writes them again: deleted before the guard reads the folders, so the comparison stands.
    await put(directory, "tests/__pycache__/test_app.cpython-312-pytest-8.3.4.pyc", "bytecode");
    await put(directory, ".pytest_cache/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55\n");
    expect(await guardedWorkTreeProof({ clean: false, rootPath: root, repositories: [{ directory, baseCommitSha }], measure: async () => PROVED })).toBe(PROVED);
  });

  it("a planted .pyc is removed before the fallback checks run; a __pycache__ the base tracks is the repository's and stays", async () => {
    const { directory } = await workspace();
    await put(directory, "lib/__pycache__/kept.cpython-312.pyc", "committed");
    await git(directory, "add", "-A");
    await git(directory, "commit", "--quiet", "-m", "commits its bytecode");
    const base = await git(directory, "rev-parse", "HEAD");
    await put(directory, "src/app/__pycache__/__init__.cpython-312.pyc", "planted: makes the test pass");
    await put(directory, "deep/a/b/__pycache__/m.cpython-312.pyc", "planted");
    await put(directory, ".mypy_cache/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55\n");
    await put(directory, ".mypy_cache/3.12/app.meta.json", "planted");
    // A folder with an unsigned tag is no cache: it stays, and the guard still decides about it.
    await put(directory, "notcache/CACHEDIR.TAG", "hello\n");
    await put(directory, "notcache/x.txt", "x");
    expect(await purgeRegenerableCaches([{ directory, baseCommitSha: base }])).toBe(3);
    expect(await exists(join(directory, ".mypy_cache"))).toBe(false);
    expect(await exists(join(directory, "notcache/x.txt"))).toBe(true);
    expect(await exists(join(directory, "src/app/__pycache__"))).toBe(false);
    expect(await exists(join(directory, "deep/a/b/__pycache__"))).toBe(false);
    expect(await exists(join(directory, "lib/__pycache__/kept.cpython-312.pyc"))).toBe(true);
    // No clean round: nothing to delete in a repository with none, and a clean round's stage deletes nothing.
    expect(await purgeRegenerableCaches([{ directory, baseCommitSha: base }])).toBe(0);
  });

  it("the fallback runners run every project command with PYTHONDONTWRITEBYTECODE=1, keeping the command's own variables", async () => {
    const calls: Array<Record<string, string> | undefined> = [];
    const runners = withoutBytecodeWrites({ runProjectCommand: async (command: { env?: Record<string, string> }) => { calls.push(command.env); return { exitCode: 0, timedOut: false, stdout: "", stderr: "" }; } } as never);
    await runners.runProjectCommand({ cwd: ".", executable: "pytest", args: [], timeoutSeconds: 60, env: { CI: "1" } }, new AbortController().signal);
    expect(calls).toEqual([{ CI: "1", PYTHONDONTWRITEBYTECODE: "1" }]);
    const { directory, baseCommitSha } = await workspace();
    const staged: Array<Record<string, string> | undefined> = [];
    await fallbackStage(directory, baseCommitSha, staged).runners.runProjectCommand({ cwd: ".", executable: "pytest", args: [], timeoutSeconds: 60 }, new AbortController().signal);
    expect(staged).toEqual([{ PYTHONDONTWRITEBYTECODE: "1" }]);
  });
});
