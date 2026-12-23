// FX4 item 4 (BETA-FX3-CHECK-1222, "RE: the real root cause"). FX3 fixed the id mapping, but neither hosted path gave the evidence pack to the proof, so row 4 ("the new tests run as part of npm test") still read "the test run kept no
// per-test report" on every hosted task. The pack is now loaded ONCE (`runPackOfTask`) where every read of the proof is made (`proofWithKeptTestRules`: the task view's `readProofOfTask`, the description's inputs, the verdict) and in
// the first publish. These cases run a hosted-shaped task end to end (a stored candidate, results recorded as the worker's `readiness:N` checks, a pack whose ids are `readiness:N`) and read the requirement rows the task page and the
// description are written from. FAIL CLOSED: no pack, an unreadable pack, a pack for other code, a pack whose ids do not match the recorded results, and a pack with no per-test names never read Proven.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EvidencePackSchema, WORKER_INVOCATION_FEATURES, canonicalPlanJson, change, createCandidateManifest, type EvidencePack, type OrgId, type PlanDocument } from "@agentx/contracts";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { readProofOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { WORKSPACE_DIFF_ARTIFACT, artifactRowKey, descriptionInputsOf, verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { runPackOfTask } from "../../packages/broker/src/core/build-step/run-pack.js";
import { proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument } from "../../packages/broker/src/core/task-flow/records.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { planDocument } from "../support/plan-documents.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";

const COMPANY: OrgId = "org_bbbbbbbbbbbbbbbbbbbb";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const NEW_FILE = "test/clamp-to.test.js";
const REQUIRED = { id: "required-1", label: "npm run test", kind: "test", command: { cwd: "repo/demo", executable: "npm", args: ["run", "test"], timeoutSeconds: 300 } };
const PLAN = planDocument({
  title: "clampTo", why: [{ text: "Add clampTo with tests.", author: "w" }], decisions: [],
  claims: [{ id: "1", text: "All tests pass" }, { id: "2", text: "The new tests run as part of npm test", kind: "run-inclusion" }],
  checks: { proposed: [], alsoRun: [REQUIRED], proves: { "required-1": ["1", "2"] }, expectOnBase: {} },
} as Partial<PlanDocument>);
const named = (names: string[]) => ({ total: names.length, passed: names.length, failed: 0, skipped: 0, errored: 0, newTests: [], names: names.map((name) => ({ name, status: "passed" })) });
const OLD = ["a", "b", "c"].map((n) => `test/old.test.js::${n}`);
const NEW = ["below", "above", "inside"].map((n) => `${NEW_FILE}::clampTo ${n}`);

/** A hosted task built by the worker: one required check `required-1`, recorded as the pack's `readiness:0`; the change adds `test/clamp-to.test.js`. */
async function world() {
  const h = createHarness({ companyId: COMPANY, understandFirst: false, machines: { startingChecks: 0, features: WORKER_INVOCATION_FEATURES } });
  await h.registerProject();
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add clampTo", workflow: true, workflowPath: "QUICK" });
  const task0 = (await readTask(h.deps, start.task.taskId))!;
  const planBytes = new TextEncoder().encode(canonicalPlanJson(PLAN));
  const digest = sha(planBytes);
  const at = new Date(h.clock.now).toISOString();
  const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan" as const, version: 1, sha256: digest, objectKey: "plan.json", producer: "agentx-worker-untrusted", createdAt: at, format: "structured" as const };
  const workflow = { ...task0.workflow!, definitionVersion: "1.1.0" as const, revision: task0.workflow!.revision + 1, stage: "IMPLEMENT" as const, state: "READY" as const, artifacts: [artifact],
    decisions: [{ requestId: newRequestId(), workflowRevision: 2, decision: "APPROVE" as const, artifactDigest: digest, actorId: task0.ownerKey, actorRole: "TASK_OWNER" as const, reason: "approved", at }],
    checkPolicy: { required: [{ id: REQUIRED.id, label: REQUIRED.label, kind: "test", command: REQUIRED.command }], optional: [], selectedOptionalIds: [], proposed: [] },
    reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }] };
  await h.store.update({ key: taskKey(task0.taskId), ops: [change.set("workflow", toDocument(workflow as never))] });
  const location = await workspaceKeys(h.deps, task0.workspaceId);
  await h.store.update({ key: location.workspaceKey, ops: [change.set("status", "READY"), change.set("activeOperationId", null)] });
  h.deps.artifacts = { get: async () => planBytes };
  const current = (await readTask(h.deps, task0.taskId))!;
  expect(await startImplementation(h.deps, { taskId: task0.taskId, workflowRevision: current.workflow!.revision })).toBe("STARTED");
  await h.flow.dispatchOnce({ maxMessages: 10 });
  const operation = (await workspaceOperations(h.deps, task0.workspaceId)).find((candidate) => candidate.workflowMode === "IMPLEMENT")!;
  expect((await readWorkspace(h.deps, task0.workspaceId))?.machine).toBeDefined();
  const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
  const diffBytes = new TextEncoder().encode(["## demo", "### status", `A\t${NEW_FILE}`, "M\tlib/clamp.mjs", "### diff", `diff --git a/${NEW_FILE} b/${NEW_FILE}`, "new file mode 100644", "--- /dev/null", `+++ b/${NEW_FILE}`, "@@ -0,0 +1,1 @@", "+test('x', () => {});", "diff --git a/lib/clamp.mjs b/lib/clamp.mjs", "--- a/lib/clamp.mjs", "+++ b/lib/clamp.mjs", "@@ -1,1 +1,1 @@", "-a", "+b", ""].join("\n"));
  h.deps.artifacts = { get: async (key) => (key === "diff-object" ? diffBytes : planBytes) };
  await h.store.put({ item: { ...artifactRowKey(workspaceKey(h.deps.companyId, task0.workspaceId), operation.id, WORKSPACE_DIFF_ARTIFACT), entityType: "ARTIFACT", id: "art-diff", workspaceId: task0.workspaceId, operationId: operation.id, name: WORKSPACE_DIFF_ARTIFACT, objectKey: "diff-object", sha256: sha(diffBytes), byteLength: diffBytes.byteLength, createdAt: at } });
  await h.store.update({ key: operationKey(h.deps.companyId, task0.workspaceId, operation.id), ops: [change.set("status", "SUCCEEDED")] });
  const fresh = (await workspaceOperations(h.deps, task0.workspaceId)).find((candidateOperation) => candidateOperation.id === operation.id)!;
  const checks = { status: "verified", source: "project", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none",
    checks: [{ id: "readiness:0", label: "npm run test", source: "project", before: "passed", after: "passed", class: "passing", output: " Test Files  1 passed (1)\n      Tests  6 passed (6)\n", durationMs: 5 }] };
  await recordBuilt(h.deps, (await readTask(h.deps, task0.taskId))!, fresh, { status: "SUCCEEDED", outcome: { kind: "built", result: { checks, workflowCandidateRepositories: candidate.repositories, workflowCheckCandidateRepositories: candidate.repositories } } } as never);
  const task = (await readTask(h.deps, task0.taskId))!;
  // The changed files the code host listed for this code (read back by `verifiedChangedFiles`): the new test file and the module.
  await h.store.put({ item: { ...verifiedFilesKey(location.workspaceKey, task.workflow!.candidate!.digest), entityType: "VERIFIED_FILES", candidateDigest: task.workflow!.candidate!.digest, complete: true, verifiedAt: at,
    files: [{ repository: "demo", path: NEW_FILE, added: 1, removed: 0, fileAdded: true }, { repository: "demo", path: "lib/clamp.mjs", added: 1, removed: 1 }] } });
  return { h, task, digest: task.workflow!.candidate!.digest };
}

const packOf = (digest: string, checks: Array<Record<string, unknown>>, over: Record<string, unknown> = {}): EvidencePack => EvidencePackSchema.parse({
  schemaVersion: 1, candidateDigest: digest, environment: { tier: "sandbox", envRevision: 1, services: [], data: "synthetic", accounts: [] },
  checks: checks.map((entry) => ({ checkId: "readiness:0", kind: "test", label: "npm run test", before: "passed", after: "passed", class: "passing", durationMs: 5, ...entry })),
  selection: { method: "full", selected: 6, total: 6 }, api: [], browser: [], notTested: [], ...over,
});
const GOOD = (digest: string) => packOf(digest, [{ tests: named([...OLD, ...NEW]) }]);

type World = Awaited<ReturnType<typeof world>>;
/** The rows the task page's record shows, by requirement id: the status and, for a not-proven row, its fixed reason. */
async function taskRows(w: World, deps: TaskFlowDeps = w.h.deps) {
  const read = await readProofOfTask(deps, w.task, w.task.workflow);
  expect(read.kind).toBe("read");
  return new Map((read.kind === "read" ? read.summary.requirements : []).map((requirement) => [requirement.id, requirement] as const));
}
/** The rows the description is written from: the same inputs it takes (`descriptionInputsOf`), through the table. */
async function descriptionRow(w: World, deps: TaskFlowDeps = w.h.deps) {
  const inputs = await descriptionInputsOf(deps, w.task, w.task.workflow!, w.digest);
  const files = { files: [{ repository: "demo", path: NEW_FILE, added: 1, removed: 0, fileAdded: true }, { repository: "demo", path: "lib/clamp.mjs", added: 1, removed: 1 }], complete: true } as never;
  const built = proofParts(w.task.workflow!, inputs.proof, files)!;
  const row = built.table.rows.find((candidate) => candidate.claimId === "2")!;
  return { result: row.result, reason: row.ruleVerdict?.reason };
}
const withPack = (w: World, pack: EvidencePack | undefined | (() => never)): TaskFlowDeps => ({ ...w.h.deps, evidencePackOf: async () => (typeof pack === "function" ? pack() : pack) });

describe("a hosted task's run-inclusion row reads the pack on both paths", () => {
  // Kills: the pack never reaching the proof (the beta result: "the test run kept no per-test report" with the report in the store).
  it("the task page's record and the description's rows both show the new tests running", async () => {
    const w = await world();
    const deps = withPack(w, GOOD(w.digest));
    expect(await descriptionRow(w, deps)).toMatchObject({ result: "proven", reason: "run_includes_new_tests" });
    const row = (await taskRows(w, deps)).get("2");
    expect(row?.status).toBe("proven");
  });

  // The same task with no loader (an install that keeps no evidence) or no pack kept: today's answer, honestly not proven.
  it("no loader and no pack kept both read the old not-proven answer, on both paths", async () => {
    const w = await world();
    for (const deps of [w.h.deps, withPack(w, undefined)]) {
      expect(await descriptionRow(w, deps)).toMatchObject({ reason: "run_inclusion_no_report" });
      expect((await descriptionRow(w, deps)).result).not.toBe("proven");
      expect((await taskRows(w, deps)).get("2")?.status).not.toBe("proven");
    }
  });

  // Kills: a pack read as bound to other code (a stale pack of the previous head) giving Proven.
  it("a pack for other code is never read", async () => {
    const w = await world();
    const other = createCandidateManifest([{ repositoryId: "demo", commitSha: "d".repeat(40), treeSha: "e".repeat(40), baseCommitSha: "c".repeat(40) }]);
    const deps = withPack(w, GOOD(other.digest));
    expect((await descriptionRow(w, deps)).result).not.toBe("proven");
    expect((await taskRows(w, deps)).get("2")?.status).not.toBe("proven");
    expect(await runPackOfTask(deps, w.task, w.digest)).toBeUndefined();
  });

  // Kills: a pack whose ids do not map to the recorded results read by position or by plan id (FX3 mapping, now reached on the hosted path).
  it.each([
    ["plan ids (a pack keyed required-1)", (d: string) => packOf(d, [{ checkId: "required-1", tests: named([...OLD, ...NEW]) }])],
    ["another number", (d: string) => packOf(d, [{ checkId: "readiness:1", tests: named([...OLD, ...NEW]) }])],
    ["more checks than recorded", (d: string) => packOf(d, [{ tests: named([...OLD, ...NEW]) }, { checkId: "readiness:1", kind: "lint", tests: undefined }])],
    ["a non-canonical id", (d: string) => packOf(d, [{ checkId: "readiness:00", tests: named([...OLD, ...NEW]) }])],
  ])("a pack with %s never reads Proven", async (_name, make) => {
    const w = await world();
    const deps = withPack(w, make(w.digest));
    expect(await descriptionRow(w, deps)).toMatchObject({ reason: "run_inclusion_no_report" });
    expect((await taskRows(w, deps)).get("2")?.status).not.toBe("proven");
  });

  // Kills: a pack with no per-test names (a run that kept no report) treated as showing the new tests.
  it("a pack with no per-test names, or none of the new tests, is not Proven", async () => {
    const w = await world();
    expect((await descriptionRow(w, withPack(w, packOf(w.digest, [{}])))).result).not.toBe("proven");
    expect((await descriptionRow(w, withPack(w, packOf(w.digest, [{ tests: named(OLD) }])))).result).not.toBe("proven");
    expect((await taskRows(w, withPack(w, packOf(w.digest, [{ tests: named(OLD) }])))).get("2")?.status).not.toBe("proven");
  });

  // Kills: a failing loader swallowed into a smaller proof that is then kept as final: the task view's read is all or nothing, so it is unread; the description reads no report.
  it("a pack that cannot be read is no Proven: the task page's read is unread, the description says no report", async () => {
    const w = await world();
    const broken = withPack(w, () => { throw new Error("storage"); });
    expect((await readProofOfTask(broken, w.task, w.task.workflow)).kind).toBe("unread");
    expect(await descriptionRow(w, broken)).toMatchObject({ reason: "run_inclusion_no_report" });
  });
});

describe("one loader for both paths", () => {
  const source = (path: string): string => readFileSync(new URL(`../../packages/broker/src/core/build-step/${path}`, import.meta.url), "utf8");
  it("the shared reads (task page, description, verdict) and the first publish all load the pack through run-pack.ts", () => {
    expect(source("test-review-run.ts")).toMatch(/runPackOfTask/u);
    // Review FX4: a failed load is no pack only; it never sends the shared read to its catch, which drops the kept reviews and the picture check's holds and lowerings.
    expect(source("test-review-run.ts")).toMatch(/runPackOfTask\(deps, task, digest\)\.catch\(\(\) => undefined\)/u);
    expect(source("publish.ts")).toMatch(/runPackOfTask/u);
    expect(source("publish.ts")).toMatch(/withRunPack/u);
  });
  it("the record's per-test comparison (item 2) and the run-inclusion facts read the same pack", () => {
    expect(source("requirement-proof.ts")).toMatch(/failingTestsOf\(runPackOf\(proof/u);
    expect(readFileSync(new URL("../../packages/broker/src/core/proof/proof-section.ts", import.meta.url), "utf8")).toMatch(/runPackOf\(proof, workflow\.candidate\?\.digest\)/u);
  });
});
