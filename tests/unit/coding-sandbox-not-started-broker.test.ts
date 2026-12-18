// Lane SB2, item 5 of the lane SB review, on the broker's side: a coding run that ended with the worker's ONE fixed sandbox error reads "Rovara's sandbox could not start" with Retry, never "The build step
// failed", and is never a code failure. Rovara retries coding once by itself (an AUTO_RETRY decision), then the block's words ask the person. The mapping reads the worker's whole error, so a file name or a
// tool's output inside a longer error cannot make it.
import { describe, expect, it } from "vitest";
import {
  WORKFLOW_AGENTX_ACTOR_ID, WORKFLOW_BLOCK_REASONS, WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR, WORKFLOW_CODING_SANDBOX_NOT_STARTED_MESSAGE, WorkflowSnapshotSchema, classifyBlockedWorkflow, createWorkflowSnapshot,
  isCodingSandboxBlock, workflowBlockCode, type OrgId, type WorkflowSnapshot,
} from "@agentx/contracts";
import { CODING_SANDBOX_RETRY_LINE, runAutofix } from "../../packages/broker/src/core/build-step/autofix.js";
import { RUNTIME_UNAVAILABLE_CHECK_REASON } from "../../packages/broker/src/core/build-step/check-results.js";
import { autofixRowFor, blockReasonOfFailedRun, runEndedReason } from "../../packages/broker/src/core/build-step/results.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { fromDocument, toDocument, type TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { workflowMessage } from "../../packages/broker/src/developer/workflow-messages.js";
import { createHarness } from "../support/task-flow-harness.js";

const COMPANY: OrgId = "org_aaaaaaaaaaaaaaaaaaaa";
const TASK = "44444444-4444-4444-8444-444444444444";
const NOW = "2026-11-09T10:00:00.000Z";
const SANDBOX = WORKFLOW_BLOCK_REASONS.codingSandboxNotStarted;

const coding = (extra: Partial<WorkflowSnapshot> = {}): WorkflowSnapshot => WorkflowSnapshotSchema.parse({
  ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW }), stage: "IMPLEMENT", state: "BLOCKED", revision: 7, blockReason: SANDBOX, ...extra,
});

describe("the block reason of a coding run its sandbox kept from changing any file", () => {
  it("is the sandbox's couldn't-run sentence with Retry, never the build's failure words", () => {
    const reason = blockReasonOfFailedRun("IMPLEMENT", { status: "FAILED", error: WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR }, coding({ state: "RUNNING", blockReason: undefined } as never));
    expect(reason).toBe(SANDBOX);
    expect(runEndedReason("IMPLEMENT", "FAILED", WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR)).toBe(SANDBOX);
    expect(reason).not.toContain("build step failed");
    // The same words a check gets when the sandbox could not start, and a Retry.
    expect(reason.startsWith(RUNTIME_UNAVAILABLE_CHECK_REASON.split(",")[0]!)).toBe(true);
    expect(reason).toContain("Retry coding");
    expect(workflowBlockCode(reason)).toBe("CODING_SANDBOX_NOT_STARTED");
  });

  it("is not made by a longer error that carries the phrase (a file name or a tool's output), nor by another step's run", () => {
    const forged = [
      `OPERATION_INTERRUPTED: no file changed: the only edit call failed (last: ${WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR}, the edit returned an error)`,
      `${WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR} `,
      `UNKNOWN: ${WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR}`,
      WORKFLOW_CODING_SANDBOX_NOT_STARTED_MESSAGE,
      `OPERATION_INTERRUPTED: ${WORKFLOW_CODING_SANDBOX_NOT_STARTED_MESSAGE}`,
    ];
    for (const error of forged) {
      expect(runEndedReason("IMPLEMENT", "FAILED", error), error).toBe("The build step failed.");
    }
    expect(runEndedReason("CHECKS", "FAILED", WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR)).not.toBe(SANDBOX);
    expect(runEndedReason("REVIEW", "FAILED", WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR)).not.toBe(SANDBOX);
    // A run that did not FAIL keeps its own words.
    expect(runEndedReason("IMPLEMENT", "INTERRUPTED", WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR)).not.toBe(SANDBOX);
  });

  it("is shown whole with Retry coding, and is never read as a fault of the code", () => {
    const blocked = coding();
    const message = workflowMessage({ taskId: TASK, workflow: blocked })!;
    const text = JSON.stringify(message);
    expect(text).toContain(SANDBOX);
    expect(text).not.toContain("Coding stopped before it finished");
    expect(text).toContain("agentx_workflow_retry_implementation");
    // Nothing classifies it as a code fault (the policy for checks and reviews never sees a coding block as one).
    expect(classifyBlockedWorkflow(blocked).some((signal) => signal.class === "code")).toBe(false);
    expect(isCodingSandboxBlock(blocked)).toBe(true);
    expect(isCodingSandboxBlock(coding({ blockReason: `${SANDBOX} ` }))).toBe(false);
    expect(isCodingSandboxBlock(coding({ stage: "VERIFY" }))).toBe(false);
  });
});

async function blockedTask(input: { decisions?: WorkflowSnapshot["decisions"]; spent?: number; cap?: number; dayRoom?: boolean; reason?: string; revision?: number } = {}) {
  const revision = input.revision ?? 7;
  const h = createHarness({ companyId: COMPANY });
  Object.assign(h.deps, { autofixDayBudgetHasRoom: async () => input.dayRoom ?? true, taskSpendUsd: async () => input.spent ?? 1, taskCapUsd: async () => input.cap ?? 15 });
  const workflow = coding({ decisions: input.decisions ?? [], blockReason: input.reason ?? SANDBOX, revision });
  await h.store.put({ item: toDocument({ ...taskKey(TASK), entityType: "DEVELOPER_TASK", companyId: COMPANY, taskId: TASK, workspaceId: "ws", project: "payments", startingRevision: 1, workflow }) });
  const read = async () => fromDocument<TaskRecord>(await h.store.get(taskKey(TASK)))!;
  return { h, read, workflow, run: () => runAutofix(h.deps, { taskId: TASK, workflowRevision: revision }) };
}

describe("Rovara retries coding once by itself after its sandbox could not start, then asks", () => {
  it("writes the automatic look with the block", () => {
    const h = createHarness({ companyId: COMPANY });
    expect(autofixRowFor(h.deps, TASK, coding(), NOW)).toHaveLength(1);
    expect(autofixRowFor(h.deps, TASK, coding({ blockReason: "The build step failed." }), NOW)).toEqual([]);
  });

  it("retries coding once, recording one AUTO_RETRY decision for coding (never a send back)", async () => {
    const w = await blockedTask();
    await w.run();
    const task = await w.read();
    expect(task.workflow).toMatchObject({ stage: "IMPLEMENT", state: "READY", revision: 8 });
    expect(task.workflow?.blockReason).toBeUndefined();
    const automatic = (task.workflow?.decisions ?? []).filter((decision) => decision.actorId === WORKFLOW_AGENTX_ACTOR_ID);
    expect(automatic).toHaveLength(1);
    expect(automatic[0]).toMatchObject({ source: "AUTO_RETRY", auto: { stage: "IMPLEMENT" } });
    expect(task.autofixAsk).toBeUndefined();
    expect(CODING_SANDBOX_RETRY_LINE).toContain("Rovara's sandbox could not start");
  });

  it("does not retry a second time: the block stays, and its own words ask the person", async () => {
    const first = await blockedTask();
    await first.run();
    const used = (await first.read()).workflow!.decisions;
    // The retried run (revision 8) failed the same way: blocked again at revision 9, with the one retry recorded.
    const second = await blockedTask({ decisions: used, revision: 9 });
    await second.run();
    const task = await second.read();
    expect(task.workflow).toMatchObject({ stage: "IMPLEMENT", state: "BLOCKED", revision: 9, blockReason: SANDBOX });
    expect(task.workflow?.decisions).toEqual(used);
  });

  it("does not retry over the per-task cap or without day room", async () => {
    for (const money of [{ spent: 14.9, cap: 15 }, { dayRoom: false }]) {
      const w = await blockedTask(money);
      await w.run();
      expect((await w.read()).workflow, JSON.stringify(money)).toMatchObject({ state: "BLOCKED", revision: 7, decisions: [] });
    }
  });

  it("leaves every other coding block to the person (no automatic coding retry for the build's own failure)", async () => {
    const w = await blockedTask({ reason: "The build step failed." });
    await w.run();
    expect((await w.read()).workflow).toMatchObject({ state: "BLOCKED", revision: 7, decisions: [] });
  });
});
