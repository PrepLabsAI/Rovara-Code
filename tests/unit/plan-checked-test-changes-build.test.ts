// Plan-checked test changes in the build step's result (`recordBuilt`): what the judgement of a finished build does to the task. The judgement itself (plan, diff, evidence pack) is the gate's own tests; here it is
// answered by hand so the wiring is what is tested: an unplanned change blocks the build as a code fault and keeps the record with its one extra turn; a judged build keeps its record; a build that cannot be judged goes on.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WORKFLOW_BLOCK_REASONS, change, sendBackProblems, unplannedTestChangeProblem, createCandidateManifest, type WorkflowTestChanges } from "@agentx/contracts";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";

const judging = vi.hoisted(() => ({ answer: undefined as undefined | { record: unknown; turn: boolean }, calls: 0 }));
vi.mock("../../packages/broker/src/core/build-step/test-change-gate.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  builtTestChanges: async () => { judging.calls++; return judging.answer; },
}));

async function fixture() {
  const h = createHarness(); await h.registerProject();
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Retry payments", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, start.task.taskId))!;
  const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
  task.workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT", state: "RUNNING", reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }],
    checkPolicy: { required: [], optional: [], proposed: [], selectedOptionalIds: [], noneReason: "No checks apply" } };
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(task.workflow))] });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const operation = { ...workspace, sk: `OPERATION#${randomUUID()}`, id: randomUUID(), entityType: "OPERATION", kind: "task", workflowMode: "IMPLEMENT", workflowRevision: task.workflow.revision,
    companyId: h.deps.companyId, workspaceId: task.workspaceId } as unknown as OperationRecord;
  const ended = { status: "SUCCEEDED" as const, outcome: { kind: "built" as const, result: { checks: { status: "not_verified", notVerifiedReason: "no_checks", source: "none", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none", checks: [] }, workflowCandidateRepositories: candidate.repositories, workflowCheckCandidateRepositories: candidate.repositories } } };
  return { ...h, task, candidate, operation, ended };
}

const record = (digest: string, more: Partial<WorkflowTestChanges> = {}): WorkflowTestChanges => ({ turnGiven: true, candidateDigest: digest, basis: "plan", ...more });

describe("recordBuilt with plan-checked test changes", () => {
  beforeEach(() => { judging.answer = undefined; judging.calls = 0; });

  it("an unplanned change before the coder's turn sends the code back to coding once, with the tests named", async () => {
    const h = await fixture();
    judging.answer = { turn: true, record: record(h.candidate.digest, { turn: [{ test: "tests/test_importer.py", change: "remove" }] }) };
    await recordBuilt(h.deps, h.task, h.operation, h.ended);
    const workflow = (await readTask(h.deps, h.task.taskId))!.workflow!;
    // The block is a code fault Rovara sends back by itself: the code is back with the coder (its one extra turn), told the tests by name.
    expect(workflow).toMatchObject({ stage: "IMPLEMENT", state: "READY" });
    expect(workflow.blockReason).toBeUndefined();
    expect(sendBackProblems(workflow).map((problem) => problem.text)).toEqual([unplannedTestChangeProblem({ test: "tests/test_importer.py", change: "remove" })]);
    expect(workflow.testChanges).toMatchObject({ turnGiven: true, turn: [{ test: "tests/test_importer.py", change: "remove" }] });
  });

  it("a judged build that needs no turn keeps its record and goes on", async () => {
    const h = await fixture();
    judging.answer = { turn: false, record: record(h.candidate.digest, { planned: [{ test: "tests/test_retry.py", change: "update", reason: "Timeouts are retried." }] }) };
    await recordBuilt(h.deps, h.task, h.operation, h.ended);
    const workflow = (await readTask(h.deps, h.task.taskId))!.workflow!;
    expect(workflow.blockReason).not.toBe(WORKFLOW_BLOCK_REASONS.unplannedTestChanges);
    expect(workflow.stage).not.toBe("IMPLEMENT");
    expect(workflow.testChanges).toMatchObject({ planned: [{ test: "tests/test_retry.py", change: "update" }], candidateDigest: h.candidate.digest });
  });

  it("a build that could not be judged goes on with no record", async () => {
    const h = await fixture();
    await recordBuilt(h.deps, h.task, h.operation, h.ended);
    expect(judging.calls).toBe(1);
    const workflow = (await readTask(h.deps, h.task.taskId))!.workflow!;
    expect(workflow.blockReason).not.toBe(WORKFLOW_BLOCK_REASONS.unplannedTestChanges);
    expect(workflow.testChanges).toBeUndefined();
  });
});
