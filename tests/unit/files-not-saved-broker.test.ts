// A task stopped because the files are not what Git has saved: its own words, "Retry coding" where the checks found it (they never commit), and nothing Rovara does by itself.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WORKFLOW_BLOCK_REASONS, WORKFLOW_FILES_NOT_SAVED_MESSAGE, classifyBlockedWorkflow, returnWorkflowToImplementationAutomatically, wholeTaskSpendUsd, workflowAutomaticRetryDecision, workflowSendBackOffered, workflowStepRetryOffered } from "@agentx/contracts";
import { runParityTaskAction } from "../../packages/broker/src/core-host/parity-task-actions.js";
import { autofixRowFor, blockReasonOfFailedRun } from "../../packages/broker/src/core/build-step/results.js";
import { TASK_ACTION_ENTRIES } from "../../packages/broker/src/core/task-actions/entries.js";
import { blockedWhyOf } from "../../packages/broker/src/core/task-view/blocked-why.js";
import { workflowMessage } from "../../packages/broker/src/developer/workflow-messages.js";
import { blockedReview, seed, stateOf, taskOf, TASK_ID } from "../support/task-actions-world.js";

const stopped = (stage: "IMPLEMENT" | "VERIFY") => blockedReview({ stage, blockReason: WORKFLOW_BLOCK_REASONS.filesNotSaved, reviews: [] }, []);
const error = `Rovara found that ${WORKFLOW_FILES_NOT_SAVED_MESSAGE}. Your files are kept`;

describe("files that are not what Git has saved", () => {
  it.each(["CHECKS"] as const)("is its own reason when a %s run ends with the worker's words", (mode) => {
    expect(blockReasonOfFailedRun(mode, { status: "FAILED", error }, stopped("VERIFY"))).toBe(WORKFLOW_BLOCK_REASONS.filesNotSaved);
  });

  it.each(["IMPLEMENT", "VERIFY"] as const)("is a person's at %s: Rovara neither retries nor sends it back by itself", (stage) => {
    expect(classifyBlockedWorkflow(stopped(stage)).map((signal) => signal.class)).toEqual(["person"]);
  });

  it("asks nobody through an automatic-fix card, whose words would say a retry cannot help", async () => {
    const { h } = await seed({ workflow: stopped("VERIFY") });
    expect(autofixRowFor(h.deps, TASK_ID, stopped("VERIFY"), "2026-11-09T10:00:00.000Z")).toEqual([]);
    expect(autofixRowFor(h.deps, TASK_ID, blockedReview({ stage: "VERIFY", blockReason: WORKFLOW_BLOCK_REASONS.checkRunnerFailed }), "2026-11-09T10:00:00.000Z")).toHaveLength(1);
  });

  it("offers coding again, never another round of checks that would not commit", () => {
    expect(workflowStepRetryOffered(stopped("VERIFY"))).toBe(false);
    expect(workflowSendBackOffered(stopped("VERIFY"))).toBe(true);
    expect(workflowStepRetryOffered(stopped("IMPLEMENT"))).toBe(true);
    expect(workflowStepRetryOffered(blockedReview({ stage: "VERIFY", blockReason: WORKFLOW_BLOCK_REASONS.checkRunnerFailed }))).toBe(true);
    expect(workflowSendBackOffered(blockedReview({ stage: "VERIFY", blockReason: WORKFLOW_BLOCK_REASONS.checkRunnerFailed }))).toBe(false);
  });

  it("is never retried or sent back to coding by Rovara itself, even when asked to decide", () => {
    const workflow = stopped("VERIFY");
    const asked = { expectedRevision: workflow.revision, reason: "try again", spend: { spentUsd: wholeTaskSpendUsd(0), roundEstimateUsd: 1, capUsd: 10 }, now: "2026-11-09T10:00:00.000Z" };
    expect(() => returnWorkflowToImplementationAutomatically(workflow, asked)).toThrow("this block needs a person");
    expect(() => workflowAutomaticRetryDecision(workflow, { ...asked, stage: "VERIFY" })).toThrow("this block needs a person");
  });

  it("refuses the older checks retry and writes nothing, so nobody is sent in a circle", async () => {
    const { h, caller } = await seed({ workflow: stopped("VERIFY") });
    const before = await stateOf(h);
    await expect(runParityTaskAction(h.deps, {}, caller, TASK_ID, "workflow/retry", { requestId: randomUUID(), instructions: "Run the checks again", expectedRevision: stopped("VERIFY").revision })).rejects.toMatchObject({ code: "CONFIG_INVALID", message: expect.stringContaining("Retry coding") as string });
    expect(await stateOf(h)).toEqual(before);
  });

  it("says so on the page, with Retry coding as the move", async () => {
    const { h } = await seed({ workflow: stopped("VERIFY") });
    const task = await taskOf(h);
    const entry = TASK_ACTION_ENTRIES.find((candidate) => candidate.id === "work.send-back")!;
    expect(entry.label(task)).toBe("Retry coding");
    expect(entry.label({ ...task, workflow: blockedReview() })).toBe("Send back with instructions");
    expect(blockedWhyOf({ workflow: task.workflow!, taskId: TASK_ID })).toMatchObject({ reason: WORKFLOW_BLOCK_REASONS.filesNotSaved, next: "Retry coding, or close the task.", primary: "work.send-back" });
  });

  it("says so in Slack, with a Retry coding button and no button to run the checks", () => {
    const message = workflowMessage({ taskId: TASK_ID, workflow: stopped("VERIFY") });
    const shown = JSON.stringify(message);
    expect(shown).toContain("the files differ from what Git has saved");
    expect(shown).toContain("Retry coding");
    expect(shown).toContain("agentx_workflow_send_back");
    expect(shown).not.toContain("agentx_workflow_retry_checks");
  });
});
