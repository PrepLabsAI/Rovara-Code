// Owner, 2026-12-06 (beta proof run L2 and L6): Rovara never refuses or blocks a task because of setup; it plans, builds and tests its own work. Six fixes, each tested with the shape of the beta task it came from.
//   1. Detected install is reliable: a code host that cannot answer does not mean "install nothing", and the pull request says what was installed or why nothing was.
//   2. A working test check is never dropped for a critic's remark.
//   3. A proposed test-suite check that fails the same way on the unchanged code reads "already failing"; one the plan said should fail first never does.
//   4. Rovara's own text check does not block correct work for a quote style, and when it fails it is the change's to fix, never "the original code also fails".
//   5. A requirement that only a passing file-reading check covers says why it is not proven.
//   6. Tests added to the test file the plan lists are not "existing tests the plan did not mention".
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PREPARE_BEST_EFFORT_FEATURE, WORKER_INVOCATION_FEATURES, WorkflowDecisionRecordSchema, WorkflowSnapshotSchema, WORKFLOW_AGENTX_ACTOR_ID, autoFixDecision, builtinFileCheckCommand, builtinFileCheckOf, createCandidateManifest, createWorkflowSnapshot,
  formatCommandLine, planQualityFinding, projectMetaKey, wholeTaskSpendUsd, workflowCheckResultCleared, type AutoFixBudget, type CheckEntry, type WorkflowSnapshot,
} from "@agentx/contracts";
import { FakeCodeHost } from "../../packages/broker/src/plugins/fake/code-host.js";
import { FakeHostModel } from "../../packages/broker/src/plugins/fake/model.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { excusableProposedIds, isTestSuiteRun, verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { DETECTED_INSTALL_WORDS, ENABLE_PACKAGE_MANAGER_LINE, ENABLE_PACKAGE_MANAGER_SHOWN, guardedInstallLine, installFilesDigest, withDetectedInstall } from "../../packages/broker/src/core/environment/detected-install.js";
import { detectedInstallLine, type EnvironmentUse } from "../../packages/broker/src/core/environment/derive.js";
import { lastGoodScanOf, scanRepositoryOf, type ScanRepositoryHandle } from "../../packages/broker/src/core/environment/scan.js";
import { prepareLinesOf } from "../../packages/broker/src/core/prepare/outcome.js";
import { droppedCheckSentence, flaggedOwnCheckIds } from "../../packages/broker/src/developer/plan-self-check.js";
import { passesBeforeAsItShouldNot } from "../../packages/broker/src/core/plan/process.js";
import { requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { failedOnBase } from "../support/recorded-base-runs.js";
import { requirementsOf } from "../../packages/broker/src/core/proof/pull-request-layout.js";
import { judgeBuiltTestChanges, type TestChangeFacts } from "../../packages/broker/src/core/build-step/test-change-gate.js";
import { observedTestChanges } from "../../packages/broker/src/core/proof/test-change-check.js";
import { changedFilesFromHostFiles, parseChangedFiles } from "../../packages/broker/src/core/proof/changed-files.js";
import type { ChangedFileEntry } from "../../packages/broker/src/core/proof/verification-report.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { createHarness, definition, newRequestId } from "../support/task-flow-harness.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const HOST_URL = "https://examplehost.test/acme/app";
const PNPM_MONOREPO: Record<string, string> = { "README.md": "readme", "package.json": "{\"private\":true}", "pnpm-lock.yaml": "lock", "pnpm-workspace.yaml": "packages:\n  - packages/*\n", "packages/a/package.json": "{\"name\":\"a\"}" };
/** The setup steps a pnpm repository gets, and what its pull request says ran (the package manager line is shown by what it does). */
const PNPM_STEPS = [ENABLE_PACKAGE_MANAGER_LINE, "pnpm install --frozen-lockfile"];
const PNPM_LINES = [ENABLE_PACKAGE_MANAGER_SHOWN, "pnpm install --frozen-lockfile"];

/** The same host, but it cannot name the base commit (the beta case: the code host's quota was spent at that second). */
const hostWithout = (host: FakeCodeHost, what: "baseBranchHead", times = Infinity): FakeCodeHost => {
  let failures = 0;
  return Object.assign(Object.create(host) as FakeCodeHost, { [what]: async (...args: Parameters<FakeCodeHost["baseBranchHead"]>) => { failures += 1; if (failures <= times) throw new Error("code host budget exhausted"); return host.baseBranchHead(...args); } });
};

async function world(files: Record<string, string> = PNPM_MONOREPO) {
  const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features: WORKER_INVOCATION_FEATURES } });
  expect(WORKER_INVOCATION_FEATURES).toContain(PREPARE_BEST_EFFORT_FEATURE);
  await h.registerProject({ ...definition, name: "payments", repositories: [{ ...definition.repositories[0]!, url: HOST_URL, host: { kind: "fake" } }] });
  await h.store.put({ item: { ...projectMetaKey(h.deps.companyId, "payments"), entityType: "PROJECT_META" } });
  const model = new FakeHostModel({ url: HOST_URL, id: "1", fullName: "acme/app", initialFiles: files });
  const host = new FakeCodeHost(model);
  const useHost = (value: FakeCodeHost) => { const registry = createAdapterRegistry(); registry.register("code-host", "fake", value); h.deps.codeHosts = registry; };
  useHost(host);
  const start = () => h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add isNonEmptyString and a unit test, run pnpm tests", workflow: true, workflowPath: "QUICK" });
  const prepareJob = async (taskId: string, workspaceId: string) => {
    const workspace = (await readWorkspace(h.deps, workspaceId))!;
    const operation = (await workspaceOperations(h.deps, workspaceId)).find((entry) => entry.kind === "prepare")!;
    const job = h.machines.delivered(workspace.machine!.machineId).find((entry) => entry.operationId === operation.id) as { payload?: { project?: { setup?: Array<{ executable: string; args: string[]; cwd: string }> } } } | undefined;
    return { job, workspace, operation, taskId };
  };
  return { h, host, model, useHost, start, prepareJob };
}

const pinsFor = (repo: string): EnvironmentUse => ({ pins: [{ repo, state: "not_set_up" }], setup: [], checks: [], readiness: [] });
const handleOf = (host: FakeCodeHost, name = "demo"): ScanRepositoryHandle => ({ name, defaultBranch: "main", repository: { url: HOST_URL }, scope: { orgId: TEST_COMPANY }, host });

describe("1. detected install is reliable when the code host cannot answer (L2: the good scan was ignored and nothing was installed)", () => {
  it("L2 shape: a good scan is remembered, then the host cannot name the base commit: the next task still installs from that scan, and its pull request says what ran and from where", async () => {
    const w = await world();
    const first = await w.start();
    await w.h.flow.dispatchOnce({ maxMessages: 10 });
    const warm = await w.prepareJob(first.task.taskId, first.task.workspaceId);
    expect((warm.job?.payload?.project?.setup ?? []).map((step) => formatCommandLine(step as never))).toEqual(PNPM_STEPS);
    // The next task starts while the host is healthy; the host then fails (its budget is spent) just as the preparation is sent.
    const second = await w.start();
    w.useHost(hostWithout(w.host, "baseBranchHead"));
    await w.h.flow.dispatchOnce({ maxMessages: 10 });
    const sent = await w.prepareJob(second.task.taskId, second.task.workspaceId);
    // The host cannot name the base commit, so nothing on the host confirms the last read: the install runs behind the checkout's own lockfile guard (the corepack line is harmless and runs as it is).
    const guarded = (sent.job?.payload?.project?.setup ?? []).map((step) => formatCommandLine(step as never));
    // The guard is a step of its own, first, so the install step is shown as the install line itself (a step's shown command is cut at 120 characters).
    expect(guarded[0]).toMatch(/^: Rovara checks the lockfiles are the ones of its last read; \{ command -v git .*? >&2; exit 1; \}; \[ "\$\(git ls-files -s \| awk .* = "[a-f0-9]{64}" \] \|\| \{ echo "Rovara did not run this install: [^"]*" >&2; exit 1; \}$/u);
    expect(guarded.slice(1)).toEqual(PNPM_STEPS);
    // The end of the preparation keeps what was installed on the task, and the pull request's Test setup line says it.
    await w.h.flow.recordResult({ workspaceId: second.task.workspaceId, operationId: sent.operation.id, fence: sent.workspace.fence, status: "SUCCEEDED", outcome: { kind: "prepared", setup: { setup: "ok", readinessSkipped: true } } });
    const task = (await readTask(w.h.deps, second.task.taskId))!;
    expect(task.detectedInstall).toEqual([expect.objectContaining({ repo: "demo", installed: PNPM_LINES })]);
    const lines = prepareLinesOf(task);
    expect(lines.join("\n")).toContain(`detected its install from the repository's files and ran: ${ENABLE_PACKAGE_MANAGER_SHOWN}; pnpm install --frozen-lockfile`);
    expect(lines.join("\n")).toContain("last good read");
    expect(lines.join("\n")).toContain("it runs only if the checkout's lockfiles and manifests are the same as at that read");
    expect(lines.join("\n")).not.toContain("nothing was installed there before this work started");
  });

  it("the scan is asked once more before giving up: a host that fails once and then answers gives the live scan, with no fallback words", async () => {
    const w = await world();
    const logged: Array<Record<string, unknown>> = [];
    const flaky = hostWithout(w.host, "baseBranchHead", 1);
    const used = await withDetectedInstall({ store: w.h.store, companyId: w.h.deps.companyId, codeHosts: (() => { const registry = createAdapterRegistry(); registry.register("code-host", "fake", flaky); return registry; })(), log: (entry) => logged.push(entry) }, "payments",
      { repositories: [{ ...definition.repositories[0]!, url: HOST_URL, host: { kind: "fake" } }] }, pinsFor("demo"));
    expect(used.setup.map((step) => formatCommandLine(step))).toEqual(PNPM_STEPS);
    expect(used.detected).toEqual([{ repo: "demo", installed: PNPM_LINES }]);
    expect(logged.map((entry) => entry["event"])).toContain("detected_install.scan_unavailable_retry");
  });

  const registryOf = (host: FakeCodeHost) => { const registry = createAdapterRegistry(); registry.register("code-host", "fake", host); return registry; };
  const projectOf = { repositories: [{ ...definition.repositories[0]!, url: HOST_URL, host: { kind: "fake" } }] };

  it("same base commit, or a lockfile that did not change: the last good scan stands; a changed lockfile or no earlier read installs nothing and says why", async () => {
    const w = await world();
    const deps = { store: w.h.store, orgId: w.h.deps.companyId, project: "payments", now: () => Date.now() };
    await scanRepositoryOf(deps, handleOf(w.host));
    expect((await lastGoodScanOf(deps, handleOf(w.host)))?.scan.install.map((line) => line.text)).toEqual(["pnpm install --frozen-lockfile"]);
    const base = { store: w.h.store, companyId: w.h.deps.companyId };
    // The host answers the commit but cannot list the tree (so the scan is unavailable): the base is unchanged, so the last good scan stands.
    const treeDown = Object.assign(Object.create(w.host) as FakeCodeHost, { repositoryTree: async () => { throw new Error("tree unavailable"); } });
    // The host that answers the tree only after the two scan tries failed (the install lines are then confirmed against the lockfiles' tree at both commits).
    const treeBackAfterScans = () => { let calls = 0; return Object.assign(Object.create(w.host) as FakeCodeHost, { repositoryTree: async (...args: Parameters<NonNullable<FakeCodeHost["repositoryTree"]>>) => { calls += 1; if (calls <= 2) throw new Error("tree unavailable"); return w.host.repositoryTree(...args); } }); };
    const same = await withDetectedInstall({ ...base, codeHosts: registryOf(treeDown) }, "payments", projectOf, pinsFor("demo"));
    expect(same.detected?.[0]?.installed).toEqual(PNPM_LINES);
    // The base moved and the lockfile is the same: still stands.
    w.model.commit("main", { "README.md": "readme two" });
    const movedSameLock = await withDetectedInstall({ ...base, codeHosts: registryOf(treeBackAfterScans()) }, "payments", projectOf, pinsFor("demo"));
    expect(movedSameLock.detected?.[0]?.installed).toEqual(PNPM_LINES);
    expect(movedSameLock.detected?.[0]?.why).toContain("last good read");
    // The base moved and the host cannot list the tree or the files' content ids either: the lockfiles cannot be confirmed, so nothing is installed.
    const blind = Object.assign(Object.create(treeDown) as FakeCodeHost, { setupFileVersions: async () => { throw new Error("tree unavailable"); } });
    const unconfirmed = await withDetectedInstall({ ...base, codeHosts: registryOf(blind) }, "payments", projectOf, pinsFor("demo"));
    expect(unconfirmed.setup).toEqual([]);
    // With the content ids (one tree read), the same move is confirmed without reading the lockfiles themselves.
    const byIds = await withDetectedInstall({ ...base, codeHosts: registryOf(treeDown) }, "payments", projectOf, pinsFor("demo"));
    expect(byIds.detected?.[0]?.installed).toEqual(PNPM_LINES);
    // A lockfile of ANOTHER package manager appeared (the install line would now be the wrong one): nothing is installed, though the lockfile the lines came from is unchanged.
    w.model.commit("main", { "yarn.lock": "a new lock" });
    const movedOtherLock = await withDetectedInstall({ ...base, codeHosts: registryOf(treeBackAfterScans()) }, "payments", projectOf, pinsFor("demo"));
    expect(movedOtherLock.setup).toEqual([]);
    expect(movedOtherLock.detected).toEqual([{ repo: "demo", installed: [], why: DETECTED_INSTALL_WORDS.baseMoved }]);
    // The base moved and the lockfile changed: nothing is installed, and the row says why.
    w.model.commit("main", { "pnpm-lock.yaml": "a different lock" });
    const movedNewLock = await withDetectedInstall({ ...base, codeHosts: registryOf(treeBackAfterScans()) }, "payments", projectOf, pinsFor("demo"));
    expect(movedNewLock.setup).toEqual([]);
    expect(movedNewLock.detected).toEqual([{ repo: "demo", installed: [], why: DETECTED_INSTALL_WORDS.baseMoved }]);
  });

  it("no earlier read and a host that cannot answer: nothing is installed and the pull request line says why; a repository with nothing to install says that", async () => {
    const w = await world();
    const none = await withDetectedInstall({ store: w.h.store, companyId: w.h.deps.companyId, codeHosts: (() => { const registry = createAdapterRegistry(); registry.register("code-host", "fake", hostWithout(w.host, "baseBranchHead")); return registry; })() }, "payments", projectOf, pinsFor("demo"));
    expect(none.detected).toEqual([{ repo: "demo", installed: [], why: DETECTED_INSTALL_WORDS.unreadable }]);
    const bare = await world({ "README.md": "readme" });
    const nothing = await withDetectedInstall({ store: bare.h.store, companyId: bare.h.deps.companyId, codeHosts: bare.h.deps.codeHosts }, "payments", projectOf, pinsFor("demo"));
    expect(nothing.detected).toEqual([{ repo: "demo", installed: [], why: DETECTED_INSTALL_WORDS.nothingToInstall }]);
    expect(detectedInstallLine(nothing.detected![0]!)).toBe(`No setup is saved for demo, and Rovara installed nothing there before this work started: ${DETECTED_INSTALL_WORDS.nothingToInstall}.`);
    // No code host at all: still a row, so the pull request never says "nothing was installed" without a reason.
    const noHost = await withDetectedInstall({ store: bare.h.store, companyId: bare.h.deps.companyId }, "payments", projectOf, pinsFor("demo"));
    expect(noHost.detected).toEqual([{ repo: "demo", installed: [], why: DETECTED_INSTALL_WORDS.noHost }]);
    // A repository that has a saved setup is left alone (no row, no step).
    const saved = await withDetectedInstall({ store: bare.h.store, companyId: bare.h.deps.companyId }, "payments", projectOf, { pins: [{ repo: "demo", state: "set_up", revision: 1 }], setup: [], checks: [], readiness: [] });
    expect(saved.detected).toBeUndefined();
  });

  it("the Test setup line keeps the old sentence only for repositories whose install was not detected", () => {
    const pins = [{ repo: "api", state: "not_set_up" as const }, { repo: "web", state: "not_set_up" as const }];
    const lines = prepareLinesOf({ environmentPin: pins, detectedInstall: [{ repo: "api", installed: ["npm ci"] }] });
    expect(lines).toEqual([
      "No setup is saved for api, so Rovara detected its install from the repository's files and ran: npm ci.",
      "No setup is saved for web, so nothing was installed there before this work started.",
    ]);
  });
});

describe("2 and 3. a working check is kept, and a proposed test-suite check that failed the same way before is already failing", () => {
  const entry = (patch: Partial<CheckEntry>): CheckEntry => ({ id: "readiness:0", label: "Tests", source: "project", before: "unknown", after: "failed", class: "failing_no_before", output: "", durationMs: 1, exitCode: 1, ...patch });
  const pnpmTest = { id: "proposed-1", command: { executable: "pnpm", args: ["--filter", "@acme/core", "test"], cwd: "repo/demo" } };
  const pytest = { id: "proposed-2", command: { executable: "uv", args: ["run", "pytest"], cwd: "repo/demo" } };
  const textCheck = { id: "proposed-3", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: "repo/demo", path: "app/calc.py", text: "No-setup check" }) } };

  it("reads a run of the project's test suite from its command (the L2 and L6 commands), and nothing else", () => {
    expect(isTestSuiteRun(pnpmTest)).toBe(true);
    expect(isTestSuiteRun(pytest)).toBe(true);
    expect(isTestSuiteRun({ command: { executable: "bash", args: ["-lc", "cd packages/a && pnpm run test"] } })).toBe(true);
    expect(isTestSuiteRun({ command: { executable: "npm", args: ["test"] } })).toBe(true);
    expect(isTestSuiteRun({ kind: "test", command: { executable: "make", args: ["verify"] } })).toBe(true);
    expect(isTestSuiteRun(textCheck)).toBe(false);
    expect(isTestSuiteRun({ command: { executable: "pnpm", args: ["install", "--frozen-lockfile"] } })).toBe(false);
    expect(isTestSuiteRun({ command: { executable: "grep", args: ["-q", "test", "README.md"] } })).toBe(false);
  });

  it("L6: the proposed `uv run pytest` that failed the same way on the unchanged code is already failing (cleared); L2: so is `pnpm --filter ... test`", () => {
    const proposed = [pnpmTest, pytest];
    const selected = proposed.map((check) => ({ id: check.id, command: check.command }));
    const excusable = excusableProposedIds(proposed, undefined);
    expect([...excusable]).toEqual(["proposed-1", "proposed-2"]);
    const results = verificationResultsOf(selected, [entry({ id: "readiness:0", before: "failed", class: "already_failing", output: "FAIL a" }), entry({ id: "readiness:1", before: "failed", class: "already_failing", output: "FAILED test_x" })], new Set(proposed.map((check) => check.id)), excusable);
    expect(results.map((result) => ({ status: result.status, alreadyFailing: result.alreadyFailing }))).toEqual([{ status: "FAILED", alreadyFailing: true }, { status: "FAILED", alreadyFailing: true }]);
    expect(results.every(workflowCheckResultCleared)).toBe(true);
  });

  it("a regression stays a failure: a suite that passed on the unchanged code and fails now, or one whose failure lines the original code did not have, is blocked (the worker's class `regression`)", () => {
    const selected = [{ id: pytest.id, command: pytest.command }];
    const [result] = verificationResultsOf(selected, [entry({ before: "passed", class: "regression", output: "FAILED test_new" })], new Set([pytest.id]), excusableProposedIds([pytest], undefined));
    expect(result).toMatchObject({ checkId: pytest.id, status: "FAILED" });
    expect(workflowCheckResultCleared(result!)).toBe(false);
  });

  it("a proposed check the plan said should fail now is never excused, whatever its command; one it said should pass now is, whatever its command", () => {
    expect([...excusableProposedIds([pnpmTest, pytest], { "proposed-1": "fail" })]).toEqual(["proposed-2"]);
    expect([...excusableProposedIds([textCheck], { "proposed-3": "pass" })]).toEqual(["proposed-3"]);
    expect([...excusableProposedIds([textCheck], { "proposed-3": "fail" })]).toEqual([]);
    expect([...excusableProposedIds([textCheck], undefined)]).toEqual([]);
    const selected = [{ id: pytest.id, command: pytest.command }];
    const [unexcused] = verificationResultsOf(selected, [entry({ before: "failed", class: "already_failing", output: "FAILED test_x" })], new Set([pytest.id]), excusableProposedIds([pytest], { "proposed-2": "fail" }));
    expect(unexcused).toEqual({ checkId: pytest.id, status: "FAILED" });
  });
});

describe("4. Rovara's own text check does not block correct work for a quote style, and its failure is the change's to fix", () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
  const runCheck = async (kind: "file-contains" | "file-not-contains", file: string | undefined, text: string, content?: string, link = false): Promise<number> => {
    const dir = await mkdtemp(join(tmpdir(), "text-check-"));
    dirs.push(dir);
    if (content !== undefined && !link) await writeFile(join(dir, file ?? "f.txt"), content);
    if (link) { await writeFile(join(dir, "real.txt"), content ?? ""); await symlink(join(dir, "real.txt"), join(dir, file ?? "f.txt")); }
    const command = builtinFileCheckCommand({ kind, cwd: ".", path: file ?? "f.txt", text });
    return spawnSync(command.executable, command.args, { cwd: dir }).status ?? -1;
  };

  it("L2: the check `import { isNonEmptyString } from '../src/index.js'` passes against double quotes, and a real difference still fails", async () => {
    const wanted = "import { isNonEmptyString } from '../src/index.js'";
    expect(await runCheck("file-contains", "core.test.js", wanted, 'import { isNonEmptyString } from "../src/index.js";\n')).toBe(0);
    expect(await runCheck("file-contains", "core.test.js", wanted, "import { isNonEmptyString } from '../src/index.js';\n")).toBe(0);
    expect(await runCheck("file-contains", "core.test.js", wanted, 'import { isEmpty } from "../src/index.js";\n')).not.toBe(0);
    // Whitespace and case still matter: only the quote character is read as the same.
    expect(await runCheck("file-contains", "core.test.js", wanted, 'import {isNonEmptyString} from "../src/index.js";\n')).not.toBe(0);
  });

  it("a text that has a double quote itself, a leading dash and a percent sign is looked for literally; a missing file, a directory and a symbolic link fail", async () => {
    expect(await runCheck("file-contains", "f.ts", '--x "100%" ok', "a --x '100%' ok b\n")).toBe(0);
    expect(await runCheck("file-contains", "f.ts", "needle", "needle\n")).toBe(0);
    expect(await runCheck("file-contains", undefined, "needle", undefined)).not.toBe(0);
    expect(await runCheck("file-contains", undefined, "needle", "needle\n", true)).not.toBe(0);
    // The not-contains kind stays exact: a different quote style is a different text, and a missing file never passes.
    expect(await runCheck("file-not-contains", undefined, "say \"hi\"", "say 'hi'\n")).toBe(0);
    expect(await runCheck("file-not-contains", undefined, "say \"hi\"", 'say "hi"\n')).not.toBe(0);
    expect(await runCheck("file-not-contains", undefined, "needle", undefined)).not.toBe(0);
  });

  it("quote style is read as the same only in JavaScript, TypeScript and Python files; JSON, shell, markdown and the like stay exact", async () => {
    for (const file of ["a.js", "a.ts", "a.tsx", "a.mjs", "a.py"]) {
      expect(await runCheck("file-contains", file, 'say "hi"', "say 'hi'\n"), file).toBe(0);
    }
    for (const file of ["a.json", "a.sh", "a.md", "a.yaml", "a.sql", "a.txt", "Makefile"]) {
      expect(await runCheck("file-contains", file, 'say "hi"', "say 'hi'\n"), file).not.toBe(0);
      expect(await runCheck("file-contains", file, 'say "hi"', 'say "hi"\n'), file).toBe(0);
    }
    // A text with no quote is the plain exact script everywhere, and both scripts read as the built-in kind.
    const plain = builtinFileCheckCommand({ kind: "file-contains", cwd: ".", path: "a.ts", text: "needle" });
    const quoted = builtinFileCheckCommand({ kind: "file-contains", cwd: ".", path: "a.ts", text: "'needle'" });
    expect(plain.args[1]).not.toBe(quoted.args[1]);
    expect(builtinFileCheckOf(quoted)).toEqual({ kind: "file-contains", text: "'needle'", path: "a.ts" });
  });

  it("a check stored with the earlier script (it tested only the file for a symbolic link, not the folders above it) is no longer Rovara's own file check; the current one is", () => {
    const earlier = { executable: "sh", args: ["-c", 'test ! -L "$2" && grep -qF -e "$1" -- "$2"', "sh", "text", "a.txt"] };
    expect(builtinFileCheckOf(earlier)).toBeUndefined();
    expect(builtinFileCheckOf(builtinFileCheckCommand({ kind: "file-contains", cwd: ".", path: "a.txt", text: "text" }))).toEqual({ kind: "file-contains", text: "text", path: "a.txt" });
  });

  it("a check that should fail now but passed on the unchanged code tests nothing new and is left out; a test-suite run, and a check that failed as predicted, stay", () => {
    const text = builtinFileCheckCommand({ kind: "file-contains", cwd: "repo/demo", path: "app/calc.py", text: "x" });
    const proposed = [
      { id: "proposed-1", label: "text", command: { ...text, timeoutSeconds: 30 } },
      { id: "proposed-2", label: "suite", command: { cwd: "repo/demo", executable: "uv", args: ["run", "pytest"], timeoutSeconds: 60 } },
      { id: "proposed-3", label: "text 2", command: { ...text, timeoutSeconds: 30 } },
      { id: "proposed-4", label: "text 3", command: { ...text, timeoutSeconds: 30 } },
    ];
    const plan = { checks: { proposed, expectOnBase: { "proposed-1": "fail", "proposed-2": "fail", "proposed-3": "fail", "proposed-4": "pass" } } } as never;
    const tried = [{ checkId: "proposed-1", class: "passed" }, { checkId: "proposed-2", class: "passed" }, { checkId: "proposed-3", class: "failed" }, { checkId: "proposed-4", class: "passed" }] as never;
    expect(passesBeforeAsItShouldNot(plan, tried)).toEqual(["proposed-1"]);
    expect(passesBeforeAsItShouldNot(plan, [])).toEqual([]);
  });

  it("flagging: lint and a broken dry run drop a check, a check that works but did the other thing on the unchanged code does not", () => {
    const plan = { checks: { proposed: [{ id: "proposed-1" }, { id: "proposed-2" }, { id: "proposed-3" }] } } as never;
    const findings = [planQualityFinding({ code: "check-command-lint", checkIds: ["proposed-1"], lint: "grep-absence" }), planQualityFinding({ code: "check-broken-on-base", checkIds: ["proposed-2"] }), planQualityFinding({ code: "check-base-mismatch", checkIds: ["proposed-3"] })];
    expect(flaggedOwnCheckIds(plan, findings)).toEqual(["proposed-1", "proposed-2"]);
  });

  const ownerId = "a".repeat(64);
  const candidate = createCandidateManifest([{ repositoryId: "app", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
  const budget = (): AutoFixBudget => ({ enabled: true, dayBudgetHasRoom: true, baselineRequests: 0, spend: { spentUsd: wholeTaskSpendUsd(2), roundEstimateUsd: 2, capUsd: 15 } });
  const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const approval = WorkflowDecisionRecordSchema.parse({ requestId: uuid(1), workflowRevision: 2, decision: "APPROVE", actorId: ownerId, actorRole: "TASK_OWNER", reason: "approved", artifactDigest: "b".repeat(64), at: "2026-12-06T12:00:00.000Z" });
  const blocked = (ids: string[]): WorkflowSnapshot => WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId, now: "2026-12-06T12:00:00.000Z" }), revision: 7, stage: "VERIFY", state: "BLOCKED", candidate, decisions: [approval],
    verification: { candidateDigest: candidate.digest, producer: "worker", environmentId: "env", recordedAt: "2026-12-06T12:00:00.000Z", results: ids.map((checkId) => ({ checkId, status: "FAILED" })) },
  });

  it("a proposed text check the plan said should fail now, and that still fails, is sent back to the coder (it failed on the unchanged code as predicted: not 'the original code also fails')", () => {
    // Before: the dry run saw it fail on the unchanged code, so the policy asked a person.
    expect(autoFixDecision(blocked(["proposed-1"]), { checkOriginal: { "proposed-1": "failed" } }, budget())).toMatchObject({ action: "ASK", reason: "original-code-also-fails" });
    // The plan said it should fail first: failing now is the code's.
    expect(autoFixDecision(blocked(["proposed-1"]), { checkOriginal: { "proposed-1": "failed" }, mustFailBefore: ["proposed-1"] }, budget())).toEqual({ action: "SEND_BACK", codes: ["check-failed"] });
    expect(autoFixDecision(blocked(["proposed-1"]), { mustFailBefore: ["proposed-1"] }, budget())).toEqual({ action: "SEND_BACK", codes: ["check-failed"] });
    // Only the named check changes.
    expect(autoFixDecision(blocked(["proposed-2"]), { checkOriginal: { "proposed-2": "failed" }, mustFailBefore: ["proposed-1"] }, budget())).toMatchObject({ action: "ASK", reason: "original-code-also-fails" });
    void WORKFLOW_AGENTX_ACTOR_ID;
  });
});

describe("5. a requirement about the text of a file is proven by a passing check that reads it; a requirement about behaviour still needs a run (L6)", () => {
  const candidate = createCandidateManifest([{ repositoryId: "calc", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
  const textCheck = { id: "proposed-1", label: 'app/calc.py contains "No-setup check L6 1206."', command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: "repo/calc", path: "app/calc.py", text: "No-setup check L6 1206." }), timeoutSeconds: 30 } };
  const planOf = (claim: string, checks = [textCheck]) => ({ schemaVersion: 1, title: "t", why: [], claims: [{ id: "1", text: claim }], notChanging: [], risks: [], decisions: [], checks: { proposed: checks, proves: { [checks[0]!.id]: ["1"] }, expectOnBase: { [checks[0]!.id]: "fail" } } }) as never;
  const files = { files: [{ repository: "calc", path: "app/calc.py", added: 1, removed: 0 }], complete: true };
  const workflowOf = (checks = [textCheck], status: "PASS" | "FAILED" = "PASS") => WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: "2026-12-06T12:00:00.000Z", definitionVersion: "1.1.0" }), stage: "VERIFY", state: "RUNNING", candidate,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: checks, selectedProposedIds: checks.map((check) => check.id) },
    verification: { candidateDigest: candidate.digest, producer: "worker", environmentId: "env", recordedAt: "2026-12-06T12:00:00.000Z", results: checks.map((check) => ({ checkId: check.id, status })) },
  });
  const summaryOf = (plan: never, workflow = workflowOf()) => requirementSummaryOf(proofParts(workflow, { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) }, files));

  it("L6: 'A comment ... is at the top of app/calc.py' with a passing check that reads app/calc.py is proven, by reading the file", () => {
    const plan = planOf("A comment 'No-setup check L6 1206.' is at the top of app/calc.py");
    const parts = proofParts(workflowOf(), { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) }, files);
    expect(parts?.table.rows[0]).toMatchObject({ result: "proven", basis: "file_content" });
    expect(requirementSummaryOf(parts)?.results).toEqual([expect.objectContaining({ id: "1", result: "proven", basis: "file_content" })]);
    expect(requirementSummaryOf(parts)?.results[0]).not.toHaveProperty("reason");
    // The same words for a docstring and a documentation line, in any file.
    expect(summaryOf(planOf("The docstring of app/calc.py says it adds numbers"))?.results[0]).toMatchObject({ basis: "file_content" });
    expect(summaryOf(planOf("A documentation line in app/calc.py names the unit"))?.results[0]).toMatchObject({ basis: "file_content" });
  });

  it("a failing check never proves it, a check that reads another file never proves it, and a requirement about behaviour is not tested, with the table's plain reason", () => {
    expect(summaryOf(planOf("A comment 'x' is at the top of app/calc.py"), workflowOf([textCheck], "FAILED"))?.results[0]).toMatchObject({ result: "failed" });
    const other = { ...textCheck, command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: "repo/calc", path: "app/other.py", text: "x" }), timeoutSeconds: 30 } };
    expect(summaryOf(planOf("A comment 'x' is at the top of app/calc.py", [other]), workflowOf([other]))?.results[0]).toMatchObject({ result: "not_tested", reason: "its checks only read files; nothing ran the code" });
    // A feature about comments is behaviour: no file named, or words that do not say comment, docstring or documentation line.
    expect(summaryOf(planOf("Users can add a comment to a post"))?.results[0]).toMatchObject({ result: "not_tested", reason: "its checks only read files; nothing ran the code" });
    expect(summaryOf(planOf("add() in app/calc.py returns the sum"))?.results[0]).toMatchObject({ result: "not_tested", reason: "its checks only read files; nothing ran the code" });
    // A requirement that names a comment AND a file but says what the code does is behaviour: reading the file never proves it.
    expect(summaryOf(planOf("Users can post a comment through app/calc.py"))?.results[0]).toMatchObject({ result: "not_tested" });
    expect(summaryOf(planOf("app/calc.py returns 404 when a comment is missing"))?.results[0]).toMatchObject({ result: "not_tested" });
    // A requirement whose only check could not run is not proven for that reason (never "not tested"); the verdict reads it from the row.
    const couldNot = WorkflowSnapshotSchema.parse({ ...workflowOf(), verification: { candidateDigest: candidate.digest, producer: "worker", environmentId: "env", recordedAt: "2026-12-06T12:00:00.000Z", results: [{ checkId: "proposed-1", status: "FAILED", programNotFound: true }] } });
    expect(requirementsOf(proofParts(couldNot, { plan: planOf("add() in app/calc.py returns the sum"), planOnly: true }, files))).toEqual([expect.objectContaining({ result: "not_tested", checkCouldNotRun: true })]);
    // A requirement nothing names says that instead.
    const nothing = requirementSummaryOf(proofParts(workflowOf(), { plan: { ...(planOf("A comment is in app/calc.py") as object), checks: { proposed: [], proves: {} } } as never, planOnly: true }, files));
    expect(nothing?.results[0]).toMatchObject({ result: "not_tested", reason: "no check or scenario names it" });
  });
});

describe("6. tests added to the test file the plan lists are not 'existing tests the plan did not mention' (L2)", () => {
  const file = (path: string, more: Partial<ChangedFileEntry> = {}): ChangedFileEntry => ({ repository: "demo", path, ...more });
  const PLANNED = ["packages/core/src/index.js", "packages/core/test/core.test.js"];

  it("L2: a test added to the planned test file, with its import line widened (one line out, seven in), is not a change to an existing test", () => {
    const edited = file("packages/core/test/core.test.js", { added: 7, removed: 1, removedOnlyImports: true });
    expect(observedTestChanges([edited], [], true, PLANNED)).toEqual([]);
    expect(observedTestChanges([edited], [], true, ["core.test.js"])).toEqual([]);
    // The plan did not list the file: it is an update, as before.
    expect(observedTestChanges([edited], [], true, ["packages/core/src/index.js"])).toEqual([{ test: "packages/core/test/core.test.js", change: "update" }]);
    expect(observedTestChanges([edited], [], true)).toEqual([{ test: "packages/core/test/core.test.js", change: "update" }]);
  });

  it("anything that takes a test away still counts, even in a listed file: a removed test definition, a skip, a deletion, a rename, or more lines out than in", () => {
    const planned = (more: Partial<ChangedFileEntry>) => observedTestChanges([file("packages/core/test/core.test.js", more)], [], true, PLANNED);
    expect(planned({ added: 3, removed: 1, testNamesRemoved: ["old test"] })).toEqual([{ test: "packages/core/test/core.test.js", change: "update" }, { test: "packages/core/test/core.test.js::old test", change: "remove" }]);
    expect(planned({ added: 3, removed: 1, testsSkipped: true })).toEqual([{ test: "packages/core/test/core.test.js", change: "skip" }]);
    expect(planned({ added: 0, removed: 20, testsRemoved: true })).toEqual([{ test: "packages/core/test/core.test.js", change: "remove" }]);
    expect(planned({ added: 1, removed: 5 })).toEqual([{ test: "packages/core/test/core.test.js", change: "update" }]);
    expect(observedTestChanges([file("packages/core/test/new-name.test.js", { added: 3, removed: 0, renamedFrom: "packages/core/test/core.test.js" })], [], true, PLANNED)).toEqual([{ test: "packages/core/test/core.test.js", change: "update" }]);
  });

  it("a removed line that is not an import (an assertion, a helper's body) is an update of existing tests, however many lines are added; so is a file whose patch was not read", () => {
    const parsedOf = (removedLine: string) => parseChangedFiles([
      "## demo", "### diff", "diff --git a/packages/core/test/core.test.js b/packages/core/test/core.test.js", "--- a/packages/core/test/core.test.js", "+++ b/packages/core/test/core.test.js", "@@ -1,3 +1,9 @@",
      removedLine, "+import { isNonEmptyString, trim } from \"../src/index.js\";", "+", "+it(\"trims\", () => {", "+  expect(trim(\" a \")).toBe(\"a\");", "+});", "+// more", "+// more",
    ].join("\n")).files;
    // The widened import: the only line out is an import, so the new test is a new test.
    const widened = parsedOf("-import { isNonEmptyString } from \"../src/index.js\";");
    expect(widened[0]).toMatchObject({ removed: 1, removedOnlyImports: true });
    expect(observedTestChanges(widened, [], true, PLANNED)).toEqual([]);
    // An assertion taken out of an existing test while a new test is added: an update, though seven lines came in for one out.
    const weakened = parsedOf("-  expect(isNonEmptyString(\"\")).toBe(false);");
    expect(weakened[0]?.removedOnlyImports).toBeUndefined();
    expect(observedTestChanges(weakened, [], true, PLANNED)).toEqual([{ test: "packages/core/test/core.test.js", change: "update" }]);
    // A host file whose patch was not given: the removed lines are not known to be imports.
    const unread = changedFilesFromHostFiles("demo", [{ path: "packages/core/test/core.test.js", status: "modified", additions: 7, deletions: 1 }], true).files;
    expect(observedTestChanges(unread, [], true, PLANNED)).toEqual([{ test: "packages/core/test/core.test.js", change: "update" }]);
  });

  it("the build step reads the plan's files list: clear with the file listed, an extra builder turn without it (and a request with no approved plan lists nothing)", async () => {
    const deps = { companyId: TEST_COMPANY, log: () => undefined } as unknown as TaskFlowDeps;
    const task = { taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6" } as unknown as TaskRecord;
    const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: task.taskId, ownerId: "a".repeat(64), now: "2026-12-06T12:00:00.000Z", definitionVersion: "1.1.0" }) });
    const factsOf = (plannedFiles: string[]): TestChangeFacts => ({
      plan: async () => ({ sha256: "a".repeat(64), plannedFiles }),
      files: async () => ({ files: [file("packages/core/test/core.test.js", { added: 7, removed: 1, removedOnlyImports: true })], complete: true }),
      pack: async () => undefined,
    });
    const digest = "c".repeat(64);
    expect((await judgeBuiltTestChanges(deps, task, workflow, digest, {}, factsOf(PLANNED)))?.step.step).toBe("clear");
    expect((await judgeBuiltTestChanges(deps, task, workflow, digest, {}, factsOf([])))?.step.step).toBe("builder_turn");
  });
});

describe("Opus review: the unknown base commit is confirmed by the checkout itself, and a dropped check's note gives its true reason", () => {
  const git = (cwd: string, ...args: string[]) => { const run = spawnSync("git", args, { cwd, encoding: "utf8" }); expect(run.status, run.stderr).toBe(0); return run.stdout.trim(); };
  let dir: string | undefined;
  afterEach(async () => { if (dir !== undefined) await rm(dir, { recursive: true, force: true }); dir = undefined; });

  it("the guard runs the install only when the checkout's lockfiles and manifests are the ones the last good read recorded", async () => {
    dir = await mkdtemp(join(tmpdir(), "rv-guard-"));
    git(dir, "init", "-q");
    await writeFile(join(dir, "package.json"), "{\"private\":true}\n");
    await writeFile(join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    await writeFile(join(dir, "README.md"), "readme\n");
    git(dir, "add", ".");
    // What the host's tree read gives: each install-deciding file with its git content id.
    const recorded = ["package.json", "pnpm-lock.yaml"].map((path) => ({ path, id: git(dir!, "hash-object", path) }));
    const run = (line: string) => spawnSync("bash", ["-c", line], { cwd: dir, encoding: "utf8" });
    const ok = run(guardedInstallLine("echo installed", installFilesDigest(recorded)));
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout.trim()).toBe("installed");
    // A file that does not decide the install changes nothing.
    await writeFile(join(dir, "README.md"), "readme two\n");
    git(dir, "add", ".");
    expect(run(guardedInstallLine("echo installed", installFilesDigest(recorded))).status).toBe(0);
    // The lockfile changed: nothing runs, and it says why.
    await writeFile(join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\npackages: {}\n");
    git(dir, "add", ".");
    const changed = run(guardedInstallLine("echo installed", installFilesDigest(recorded)));
    expect(changed.status).toBe(1);
    expect(changed.stdout).toBe("");
    expect(changed.stderr).toContain("Rovara did not run this install");
    // A lockfile of another package manager appeared (same pnpm lockfile as recorded): nothing runs.
    await writeFile(join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    await writeFile(join(dir, "yarn.lock"), "# yarn\n");
    git(dir, "add", ".");
    expect(run(guardedInstallLine("echo installed", installFilesDigest(recorded))).status).toBe(1);
    // A nested manifest counts too.
    await rm(join(dir, "yarn.lock"));
    git(dir, "add", "-A");
    expect(run(guardedInstallLine("echo installed", installFilesDigest(recorded))).status).toBe(0);
    await writeFile(join(dir, "pkg-a.json"), "{}\n");
    await (await import("node:fs/promises")).mkdir(join(dir, "packages", "a"), { recursive: true });
    await writeFile(join(dir, "packages", "a", "package.json"), "{}\n");
    git(dir, "add", ".");
    expect(run(guardedInstallLine("echo installed", installFilesDigest(recorded))).status).toBe(1);
    expect(() => guardedInstallLine("echo x", "not-a-digest")).toThrow();
  });

  it("a last good read that recorded no lockfile list, with a host that cannot name the base commit, installs nothing and says why", async () => {
    const w = await world();
    // A host that cannot list content ids: the last good row is written without them.
    const noIds = Object.assign(Object.create(w.host) as FakeCodeHost, { setupFileVersions: undefined });
    const deps = { store: w.h.store, orgId: w.h.deps.companyId, project: "payments", now: () => Date.now() };
    await scanRepositoryOf(deps, handleOf(noIds));
    const last = await lastGoodScanOf(deps, handleOf(noIds));
    expect(last?.installFiles).toBeUndefined();
    const registry = createAdapterRegistry();
    registry.register("code-host", "fake", hostWithout(noIds, "baseBranchHead"));
    const used = await withDetectedInstall({ store: w.h.store, companyId: w.h.deps.companyId, codeHosts: registry }, "payments", { repositories: [{ ...definition.repositories[0]!, url: HOST_URL, host: { kind: "fake" } }] }, pinsFor("demo"));
    expect(used.setup).toEqual([]);
    expect(used.detected).toEqual([{ repo: "demo", installed: [], why: DETECTED_INSTALL_WORDS.baseUnknown }]);
  });

  it("the note for a dropped check gives the true reason, never 'could not be made to work'", () => {
    expect(droppedCheckSentence("README names it", false, "passes-before")).toBe("Rovara removed its own check \"README names it\": it passed on the unchanged code, so it can't show this change works.");
    expect(droppedCheckSentence("Tests", true, "broken")).toBe("Rovara removed its own check \"Tests\": it could not run on the unchanged code. Part of the plan is now checked less than planned.");
    expect(droppedCheckSentence("Tests", false, "lint")).not.toContain("could not be made to work");
  });
});
