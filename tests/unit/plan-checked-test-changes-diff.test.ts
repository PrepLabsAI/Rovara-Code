// Plan-checked test changes: a diff Rovara cannot read in full never lets a test change pass quietly, and a test taken out of a file that also gains lines reads as a removal.
//   1. An oversized (cut, missing, digest-failing) worker diff is "not read in full": the build is put to the code reviewer for every existing test it touched, with no coder turn for that line, never skipped.
//   2. The request the reviewer sees is the person's own request text, not the plan's rewording.
//   3. Test definitions the diff takes out and does not put back are removals, with no test ids from the report.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type ObjectStorage, type WorkflowSnapshot } from "@agentx/contracts";
import { WORKSPACE_DIFF_ARTIFACT, artifactRowKey, reportedDiffRead } from "../../packages/broker/src/core/build-step/changed-files.js";
import { judgeBuiltTestChanges, testChangeQuestionFor, type TestChangeFacts } from "../../packages/broker/src/core/build-step/test-change-gate.js";
import { UNREAD_TESTS, decideTestChanges, observedTestChanges, reviewerQuestion } from "../../packages/broker/src/core/proof/test-change-check.js";
import { parseChangedFiles } from "../../packages/broker/src/core/proof/changed-files.js";
import { operationKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const NOW = "2026-12-03T10:00:00.000Z";
const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const code = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const sha = (value: Uint8Array | string): string => createHash("sha256").update(value).digest("hex");

// ---- 1. a diff that cannot be read in full

/** A worker diff saved for a finished run, on the task flow's fakes; `get` answers as the object store does (nothing for an object bigger than the cap). */
async function savedDiff(body: string, options: { sha256?: string; skipRow?: boolean; olderSmallDiff?: boolean } = {}) {
  const h = createHarness(); await h.registerProject();
  const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Retry payments", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, started.task.taskId))!;
  const bytes = new TextEncoder().encode(body);
  const objects = new Map<string, Uint8Array>([["diff-object", bytes]]);
  const blobs: Pick<ObjectStorage, "get"> = { async get(key, maxBytes) { const found = objects.get(key); return found === undefined || found.byteLength > maxBytes ? undefined : found; } };
  h.deps.artifacts = blobs;
  const workspace = workspaceKey(h.deps.companyId, task.workspaceId);
  await h.store.put({ item: { ...operationKey(h.deps.companyId, task.workspaceId, "op-1"), entityType: "OPERATION", id: "op-1", workspaceId: task.workspaceId, kind: "task", workflowMode: "IMPLEMENT", status: "SUCCEEDED", createdAt: NOW, companyId: h.deps.companyId, dispatch: { kind: "task", payload: {} } } });
  if (options.skipRow !== true) await h.store.put({ item: { ...artifactRowKey(workspace, "op-1", WORKSPACE_DIFF_ARTIFACT), entityType: "ARTIFACT", id: "art-1", workspaceId: task.workspaceId, operationId: "op-1", name: WORKSPACE_DIFF_ARTIFACT, objectKey: "diff-object", sha256: options.sha256 ?? sha(bytes), byteLength: bytes.byteLength, createdAt: NOW } });
  if (options.olderSmallDiff === true) {
    // An earlier finished run whose own small diff is readable: it must never stand in for the newest run's unreadable one.
    const small = new TextEncoder().encode("## demo\n### status\n### diff\n");
    objects.set("old-diff", small);
    await h.store.put({ item: { ...operationKey(h.deps.companyId, task.workspaceId, "op-0"), entityType: "OPERATION", id: "op-0", workspaceId: task.workspaceId, kind: "task", workflowMode: "IMPLEMENT", status: "SUCCEEDED", createdAt: "2026-12-03T09:00:00.000Z", companyId: h.deps.companyId, dispatch: { kind: "task", payload: {} } } });
    await h.store.put({ item: { ...artifactRowKey(workspace, "op-0", WORKSPACE_DIFF_ARTIFACT), entityType: "ARTIFACT", id: "art-0", workspaceId: task.workspaceId, operationId: "op-0", name: WORKSPACE_DIFF_ARTIFACT, objectKey: "old-diff", sha256: sha(small), byteLength: small.byteLength, createdAt: NOW } });
  }
  return { h, task };
}
const diffOf = (path: string, lines: string[]): string => ["## demo", "### status", "### diff", `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -1,5 +1,5 @@`, ...lines, ""].join("\n");

describe("a worker diff Rovara cannot read in full", () => {
  it("reads a small diff as complete, with its files", async () => {
    const { h, task } = await savedDiff(diffOf("tests/test_a.py", ["-assert 1", "+assert 2"]));
    expect(await reportedDiffRead(h.deps, task.workspaceId)).toMatchObject({ complete: true, files: [{ path: "tests/test_a.py" }] });
  });

  it("an oversized diff (past the read cap) is not read in full, never an empty list", async () => {
    const { h, task } = await savedDiff(diffOf("tests/test_a.py", ["-assert 1", "+assert 2", ...Array.from({ length: 12_000 }, (_, index) => `+# padding line ${String(index)} that makes the saved diff bigger than the read cap of the host`)]));
    expect(await reportedDiffRead(h.deps, task.workspaceId)).toEqual({ files: [], complete: false });
  });

  it("an oversized newest diff is never replaced by an older run's readable one", async () => {
    const { h, task } = await savedDiff(diffOf("tests/test_a.py", ["+x", ...Array.from({ length: 12_000 }, (_, index) => `+# padding line ${String(index)} that makes the saved diff bigger than the read cap of the host`)]), { olderSmallDiff: true });
    expect(await reportedDiffRead(h.deps, task.workspaceId)).toEqual({ files: [], complete: false });
  });

  it("a diff that fails its digest, or that was never saved, is not read in full either", async () => {
    const wrong = await savedDiff(diffOf("tests/test_a.py", ["-a", "+b"]), { sha256: "0".repeat(64) });
    expect(await reportedDiffRead(wrong.h.deps, wrong.task.workspaceId)).toEqual({ files: [], complete: false });
    const none = await savedDiff("", { skipRow: true });
    expect(await reportedDiffRead(none.h.deps, none.task.workspaceId)).toEqual({ files: [], complete: false });
  });

  it("a newest coding run whose diff was never saved is not replaced by an older run's readable one", async () => {
    const { h, task } = await savedDiff("", { skipRow: true, olderSmallDiff: true });
    expect(await reportedDiffRead(h.deps, task.workspaceId)).toEqual({ files: [], complete: false });
  });

  it("a host with no artifact reader cannot read diffs at all: undefined (the gate logs it)", async () => {
    const { h, task } = await savedDiff("x");
    delete h.deps.artifacts;
    expect(await reportedDiffRead(h.deps, task.workspaceId)).toBeUndefined();
  });

  it("observes the one change that stands for every touched test, added to whatever could be listed", () => {
    expect(observedTestChanges([], [], false)).toEqual([{ test: UNREAD_TESTS, change: "update" }]);
    expect(observedTestChanges([{ repository: "demo", path: "tests/a.py", added: 1, removed: 1 }], ["tests/b.py::t"], false)).toEqual([
      { test: "tests/a.py", change: "update" }, { test: "tests/b.py::t", change: "remove" }, { test: UNREAD_TESTS, change: "update" },
    ]);
    expect(observedTestChanges([], [], true)).toEqual([]);
  });

  it("goes straight to the reviewer (no coder turn: nothing to name to him), even when the plan lists changes", () => {
    const step = decideTestChanges({ basis: "plan", expected: [{ test: "tests/test_a.py", change: "update", reason: "r" }], observed: [{ test: UNREAD_TESTS, change: "update" }] });
    expect(step).toMatchObject({ step: "review", asked: [{ test: UNREAD_TESTS, change: "update" }], mustBlock: [] });
    // Real unplanned changes seen in the same diff still get the one turn, without the unread line in it.
    const mixed = decideTestChanges({ basis: "plan", expected: [], observed: [{ test: "tests/gone.py", change: "remove" }, { test: UNREAD_TESTS, change: "update" }] });
    expect(mixed).toMatchObject({ step: "builder_turn", turn: [{ test: "tests/gone.py", change: "remove" }] });
  });

  it("tells the reviewer plainly that the diff was not read, and that yes means every change follows", () => {
    const question = reviewerQuestion({ basis: "plan", asked: [{ test: UNREAD_TESTS, change: "update" }] });
    expect(question).toContain("could not read the whole diff");
    expect(question).toContain("answer yes only if every change it makes to existing tests follows from the request");
    expect(question).toContain(JSON.stringify(UNREAD_TESTS));
    expect(reviewerQuestion({ basis: "plan", asked: [{ test: "tests/a.py", change: "remove" }] })).not.toContain("could not read the whole diff");
  });

  const wf = (): WorkflowSnapshot => WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }) });
  const deps = { companyId: TEST_COMPANY, log: () => undefined } as unknown as TaskFlowDeps;
  const task = { taskId, requestText: "Retry timed out payments." } as unknown as TaskRecord;
  const facts = (read: Awaited<ReturnType<TestChangeFacts["files"]>>, plan: Awaited<ReturnType<TestChangeFacts["plan"]>> = { sha256: "a".repeat(64) }): TestChangeFacts => ({ plan: async () => plan, files: async () => read, pack: async () => undefined });

  it("the gate puts an unreadable diff to the reviewer instead of skipping the check", async () => {
    const judged = await judgeBuiltTestChanges(deps, task, wf(), code.digest, {}, facts({ files: [], complete: false }));
    expect(judged?.step).toMatchObject({ step: "review", asked: [{ test: UNREAD_TESTS }] });
    expect(judged?.record).toMatchObject({ asked: [{ test: UNREAD_TESTS }], candidateDigest: code.digest });
  });

  it("the gate puts every change to the reviewer when the plan cannot be read, and still never skips", async () => {
    const judged = await judgeBuiltTestChanges(deps, task, wf(), code.digest, {}, { ...facts({ files: [{ repository: "demo", path: "tests/test_a.py", added: 1, removed: 1 }], complete: true }), plan: async () => undefined });
    expect(judged?.basis).toBe("request");
    expect(judged?.step.step).toBe("builder_turn");
  });

  describe("a reviewer's yes is for the code it read", () => {
    const edited = { files: [{ repository: "demo", path: "tests/test_a.py", added: 1, removed: 1 }], complete: true } as const;
    const accepted = [{ test: "tests/test_a.py", change: "update" as const, why: "the request changes it" }];
    const keptFor = (digest: string, more: Record<string, unknown> = {}): WorkflowSnapshot => WorkflowSnapshotSchema.parse({ ...wf(), testChanges: { turnGiven: true, candidateDigest: digest, basis: "request", accepted, ...more } });
    const newer = createCandidateManifest([{ repositoryId: "demo", commitSha: "2".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "e".repeat(40) }]);

    it("the same code keeps it: the change is not asked about again", async () => {
      const judged = await judgeBuiltTestChanges(deps, task, keptFor(code.digest), code.digest, {}, facts(edited));
      expect(judged?.step.step).toBe("clear");
      expect(judged?.record?.accepted).toEqual(accepted);
    });

    it("new code does not inherit it: the same test change is asked about again, and the extra turn given stays given", async () => {
      const judged = await judgeBuiltTestChanges(deps, task, keptFor(code.digest), newer.digest, {}, facts(edited));
      expect(judged?.step).toMatchObject({ step: "review", asked: [{ test: "tests/test_a.py", change: "update" }] });
      expect(judged?.record).toMatchObject({ turnGiven: true, candidateDigest: newer.digest, asked: [{ test: "tests/test_a.py" }] });
      expect(judged?.record?.accepted).toBeUndefined();
    });

    it("the test-strengthening round keeps it: it may only add tests to what a reviewer already accepted", async () => {
      const strengthening = WorkflowSnapshotSchema.parse({ ...keptFor(code.digest), fixSource: "tests" });
      const judged = await judgeBuiltTestChanges(deps, task, strengthening, newer.digest, {}, facts(edited));
      expect(judged?.step.step).toBe("clear");
      expect(judged?.record?.accepted).toEqual(accepted);
    });
  });

  it("a host with no diff reader leaves the build unjudged, logged", async () => {
    expect(await judgeBuiltTestChanges(deps, task, wf(), code.digest, {}, facts(undefined))).toBeUndefined();
  });

  // ---- 2. the person's own words

  it("the reviewer is shown the person's own request text, not the plan's first line", () => {
    const open = WorkflowSnapshotSchema.parse({ ...wf(), stage: "REVIEW", state: "RUNNING", candidate: code, testChanges: { turnGiven: true, candidateDigest: code.digest, basis: "request", asked: [{ test: "tests/a.py", change: "remove" }] } });
    const question = testChangeQuestionFor({ requestText: "Retry timed out payments." }, open);
    expect(question).toContain(JSON.stringify("Retry timed out payments."));
    expect(question).toContain("compared with the request");
    expect(testChangeQuestionFor({ requestText: undefined } as never, open)).not.toContain("The request (untrusted");
    expect(testChangeQuestionFor({ requestText: "x" }, wf())).toBe("");
  });
});

// ---- 3. a test taken out of a file that also gains lines

describe("a removal inside a file that also gains lines", () => {
  const diff = (path: string, lines: string[]) => parseChangedFiles(diffOf(path, lines));
  const observed = (path: string, lines: string[], ids: string[] = []) => observedTestChanges(diff(path, lines).files, ids);

  it("reads a removed test definition (not put back) as a removal, with no test ids", () => {
    expect(observed("tests/test_a.py", ["-def test_old():", "-    assert f() == 1", "+def test_new_one():", "+    assert f() == 2", "+    assert g() == 3", "+    assert h() == 4"])).toEqual([
      { test: "tests/test_a.py", change: "update" }, { test: "tests/test_a.py::test_old", change: "remove" },
    ]);
  });

  it("a test whose own line only changes (same name) stays an update", () => {
    expect(observed("tests/test_a.py", ["-def test_a(x):", "+def test_a(x, y):", "+    assert x == y", "+    assert y"])).toEqual([{ test: "tests/test_a.py", change: "update" }]);
  });

  it("reads the common frameworks' definitions generically", () => {
    const names = (path: string, line: string) => observed(path, [line, "+x = 1", "+y = 2", "+z = 3"]).filter((entry) => entry.change === "remove").map((entry) => entry.test);
    expect(names("web/a.test.ts", '-  it("retries a timeout", () => {')).toEqual(["web/a.test.ts::retries a timeout"]);
    expect(names("web/a.test.ts", "-test('keeps cents', async () => {")).toEqual(["web/a.test.ts::keeps cents"]);
    expect(names("pkg/a_test.go", "-func TestRetry(t *testing.T) {")).toEqual(["pkg/a_test.go::TestRetry"]);
    expect(names("src/test/RetryTest.java", "-    public void testRetries() {")).toEqual(["src/test/RetryTest.java::testRetries"]);
    expect(names("src/test/RetryTests.cs", "-    [Fact]")).toEqual(["src/test/RetryTests.cs::a test the diff marks but does not name"]);
    expect(names("tests/test_a.py", "-    async def test_async_one():")).toEqual(["tests/test_a.py::test_async_one"]);
  });

  it("a test that only moves inside the file (removed and added again) is not a removal", () => {
    expect(observed("tests/test_a.py", ["-def test_a():", "-    assert 1", "+def test_a():", "+    assert 2", "+    assert 3", "+    assert 4"])).toEqual([{ test: "tests/test_a.py", change: "update" }]);
  });

  it("a test id the report already names is not listed twice", () => {
    // The report names it in another form (without the folder): still the same test, so one entry.
    const found = observed("tests/test_a.py", ["-def test_old():", "+x = 1", "+y = 2", "+z = 3"], ["test_a.py::test_old"]);
    expect(found.filter((entry) => entry.change === "remove")).toEqual([{ test: "test_a.py::test_old", change: "remove" }]);
  });

  it("is ignored outside test files, and a plan entry for the removed test covers it (an update entry does not)", () => {
    expect(observed("src/app.py", ["-def test_helper():", "+x = 1", "+y = 2", "+z = 3"])).toEqual([]);
    const removed = observed("tests/test_a.py", ["-def test_old():", "+x = 1", "+y = 2", "+z = 3"]);
    const planned = decideTestChanges({ basis: "plan", expected: [{ test: "tests/test_a.py::test_old", change: "remove", reason: "The old path is gone." }], observed: removed });
    expect(planned.step).toBe("clear");
    const updateOnly = decideTestChanges({ basis: "plan", expected: [{ test: "tests/test_a.py", change: "update", reason: "Expectations change." }], observed: removed });
    expect(updateOnly).toMatchObject({ step: "builder_turn", turn: [{ test: "tests/test_a.py::test_old", change: "remove" }] });
  });
});
