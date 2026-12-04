// FAILURE-WORDS: a step or operation that did not finish reads in plain words ("The build step failed."), not as the engine's phrase ("implementation operation ended failed") or with its error code in
// front ("RUNTIME_UNAVAILABLE: the model call failed: unknown attempt 1; retry the step"). A task blocked before the wording changed still holds the old phrase: every reader that matched it still
// matches it, and it displays in the new words (no data migration).
import { describe, expect, it } from "vitest";
import {
  WORKFLOW_CODING_STOPPED_REASONS, blockReasonSentence, customerErrorWords, modelFailureWords, operationEndedWords, readStepEnd, rovaraWords, stepEndedWords,
} from "../../packages/contracts/src/index.js";
import { attentionOf } from "../../packages/broker/src/core-host/app/attention.js";
import { runEndedReason } from "../../packages/broker/src/core/build-step/results.js";
import { deriveTaskStatus, failureCategory } from "../../packages/broker/src/developer/task-records.js";
import { endedReply } from "../../packages/broker/src/developer/share-messages.js";
import { isFeedbackReviewFailure, plainBlockReason } from "../../packages/broker/src/developer/workflow-messages.js";
import { ORG, mergeWorld } from "../support/merge-world.js";

const MODEL_ERROR = "RUNTIME_UNAVAILABLE: the model call failed: unknown attempt 1; retry the step";

describe("the sentences", () => {
  it("name the step in Rovara's words and what happened, for every status", () => {
    expect(stepEndedWords("implementation", "failed")).toBe("The build step failed.");
    expect(stepEndedWords("implementation", "FAILED")).toBe("The build step failed.");
    expect(stepEndedWords("implementation", "cancelled")).toBe("The build step was cancelled.");
    expect(stepEndedWords("implementation", "INTERRUPTED")).toBe("The build step was stopped.");
    expect(stepEndedWords("verification retry", "TIMED_OUT")).toBe("The checks step timed out.");
    expect(stepEndedWords("independent review", "failed")).toBe("The review step failed.");
    expect(stepEndedWords("planning", "failed")).toBe("The planning step failed.");
    expect(stepEndedWords("PR feedback review", "failed")).toBe("The pull request feedback review step failed.");
  });

  it("say an operation that gave no reason without the engine's kind names", () => {
    expect(operationEndedWords("task", "FAILED")).toBe("The task failed.");
    expect(operationEndedWords("task", "INTERRUPTED")).toBe("The task was stopped.");
    expect(operationEndedWords("prepare", "FAILED")).toBe("The workspace setup failed.");
    expect(operationEndedWords("publish", "CANCELLED")).toBe("The pull request step was cancelled.");
    expect(operationEndedWords("unknown", "FAILED")).toBe("The step failed.");
  });

  it("leave an error code out of the words, and the model monitor's phrase becomes a plain sentence", () => {
    expect(modelFailureWords(MODEL_ERROR, "implementation")).toBe("The build step stopped: the AI model call didn't go through. Try the step again.");
    expect(customerErrorWords(MODEL_ERROR)).toBe("The step stopped: the AI model call didn't go through. Try the step again.");
    expect(customerErrorWords("the model call failed: key-rejected request req-1 attempt 2; check the model key and its permissions, then retry", "planning"))
      .toBe("The planning step stopped: the AI model call didn't go through. Check the model key and its permissions, then retry.");
    expect(customerErrorWords("the model did not finish: no activity after 240 s, attempt 1; retry the step", "implementation"))
      .toBe("The build step stopped: the AI model took too long to answer. Try the step again.");
    expect(customerErrorWords("RUNTIME_UNAVAILABLE: workspace compute was lost during the run")).toBe("Workspace compute was lost during the run.");
    expect(customerErrorWords("Rovara stopped while planning: MODEL_NOT_ALLOWED: The selected model is unavailable.")).toBe("Rovara stopped while planning: The selected model is unavailable.");
    // Nothing else is touched: no code and no model phrase comes back as it was.
    // A listed engine code goes, with or without an underscore; a worker's own capitalised word is its message and stays.
    expect(customerErrorWords("FORBIDDEN: only the owner may stop it")).toBe("Only the owner may stop it.");
    for (const text of ["FAILED: 3 tests broke", "ERROR: no space left on device", "the checks couldn't run", "Note: this one has a colon", "HTTP 500 from the code host", "The build step failed."]) expect(customerErrorWords(text)).toBe(text);
  });
});

describe("a task blocked before the wording changed", () => {
  const OLD = ["planning", "implementation", "verification retry", "independent review", "PR feedback review"].flatMap((step) => ["failed", "cancelled", "interrupted"].map((status) => `${step} operation ended ${status}`));

  it("reads in the new words wherever rovaraWords is read, and the new sentence reads as itself", () => {
    expect(rovaraWords("implementation operation ended failed")).toBe("The build step failed.");
    expect(rovaraWords("independent review operation ended cancelled")).toBe("The review step was cancelled.");
    expect(rovaraWords("verification retry operation ended interrupted")).toBe("The checks step was stopped.");
    for (const old of OLD) {
      const now = rovaraWords(old);
      expect(now, old).toMatch(/^The .+ step (failed|was cancelled|was stopped)\.$/u);
      expect(rovaraWords(now), "the new sentence is stable").toBe(now);
      expect(readStepEnd(old), old).toEqual(readStepEnd(now));
    }
    expect(rovaraWords("AgentX stopped the run")).toBe("Rovara stopped the run");
    expect(rovaraWords(undefined)).toBeUndefined();
    // Only the whole phrase is the engine's: a text that merely contains it is not.
    expect(rovaraWords("the implementation operation ended failed again")).toBe("the implementation operation ended failed again");
  });

  it("is shown as a sentence a person reads, old and new alike", () => {
    expect(blockReasonSentence(rovaraWords("implementation operation ended failed"))).toBe("The build step failed.");
    expect(blockReasonSentence("implementation operation ended failed")).toBe("The build step failed.");
    expect(blockReasonSentence("Rovara stopped while planning: RUNTIME_UNAVAILABLE: the model call failed: unknown attempt 1; retry the step"))
      .toBe("The planning step stopped: the AI model call didn't go through. Try the step again.");
    expect(blockReasonSentence("Rovara stopped while reading the request: RUNTIME_UNAVAILABLE: the model call failed: unknown attempt 1; retry the step"))
      .toBe("The step stopped: the AI model call didn't go through. Try the step again.");
    expect(blockReasonSentence("Rovara stopped while planning: MODEL_NOT_ALLOWED: The selected model is unavailable.")).toBe("Rovara stopped while planning: The selected model is unavailable.");
  });

  it("is still classified: the stop the owner asked for, and the run that failed, read the same stored or new", () => {
    for (const status of ["cancelled", "interrupted"] as const) {
      const old = `implementation operation ended ${status}`;
      const now = stepEndedWords("implementation", status);
      expect(plainBlockReason(old), old).toBe("Coding was stopped before it finished. Choose Retry to run it again.");
      expect(plainBlockReason(now), now).toBe(plainBlockReason(old));
      expect(WORKFLOW_CODING_STOPPED_REASONS).toContain(old);
      expect(WORKFLOW_CODING_STOPPED_REASONS).toContain(now);
    }
    expect(plainBlockReason("planning operation ended cancelled")).toBe("Planning was stopped before it finished. Choose Retry to run it again.");
    expect(plainBlockReason("The planning step was cancelled.")).toBe("Planning was stopped before it finished. Choose Retry to run it again.");
    for (const failed of ["implementation operation ended failed", "The build step failed.", "implementation operation ended timed out", "The checks step timed out."]) {
      expect(plainBlockReason(failed), failed).toBe("The run stopped unexpectedly.");
    }
    for (const reason of ["PR feedback review operation ended failed", "The pull request feedback review step failed.", "PR feedback review operation ended cancelled"]) {
      expect(isFeedbackReviewFailure(reason), reason).toBe(true);
      expect(plainBlockReason(reason), reason).toBe("I couldn't review the feedback on the pull request, so I have nothing to propose from it.");
    }
    expect(isFeedbackReviewFailure("implementation operation ended failed")).toBe(false);
  });

  it("the task page's ask shows a stored engine phrase in the new words", async () => {
    for (const [stored, shown] of [
      ["implementation operation ended failed", "The build step failed."],
      ["The build step failed.", "The build step failed."],
      ["Rovara stopped while planning: RUNTIME_UNAVAILABLE: the model call failed: unknown attempt 1; retry the step", "The planning step stopped: the AI model call didn't go through. Try the step again."],
    ] as const) {
      const world = await mergeWorld({ pullRequests: [] });
      const task = { ...(await world.task()), workflow: { stage: "IMPLEMENT", state: "BLOCKED", revision: 2, definitionVersion: "1", path: "QUICK", blockReason: stored } } as never;
      const attention = await attentionOf({ store: world.store, companyId: ORG }, task);
      expect(attention.view.ask?.lines[0], stored).toBe(shown);
    }
  });
});

describe("what the engine writes now", () => {
  it("is the sentence, for every step that stops", () => {
    expect(runEndedReason("IMPLEMENT", "FAILED")).toBe("The build step failed.");
    expect(runEndedReason("IMPLEMENT", "CANCELLED")).toBe("The build step was cancelled.");
    expect(runEndedReason("IMPLEMENT", "INTERRUPTED")).toBe("The build step was stopped.");
    expect(runEndedReason("CHECKS", "FAILED")).toBe("The checks step failed.");
    expect(runEndedReason("REVIEW", "FAILED")).toBe("The review step failed.");
    expect(runEndedReason("IMPLEMENT", "FAILED", MODEL_ERROR)).not.toMatch(/RUNTIME_UNAVAILABLE|operation ended/u);
  });

  it("puts a plain sentence on a failed task, with no code, while the category still reads the stored error", () => {
    const run = (error: string | undefined) => ({ id: "op", kind: "task", status: "FAILED", workflowMode: "IMPLEMENT", error, createdAt: "2026-12-04T10:00:00.000Z" });
    const failed = deriveTaskStatus({ workspaceStatus: "READY", operations: [run(MODEL_ERROR)] });
    expect(failed.failure).toEqual({ category: "worker_unavailable", message: "The build step stopped: the AI model call didn't go through. Try the step again." });
    expect(failureCategory("task", "FAILED", MODEL_ERROR)).toBe("worker_unavailable");
    expect(deriveTaskStatus({ workspaceStatus: "READY", operations: [run(undefined)] }).failure).toEqual({ category: "task_failed", message: "The task failed." });
    expect(deriveTaskStatus({ workspaceStatus: "READY", operations: [{ ...run(undefined), status: "INTERRUPTED" }] }).failure).toEqual({ category: "interrupted", message: "The task was stopped." });
    expect(deriveTaskStatus({ workspaceStatus: "READY", operations: [run("RUNTIME_UNAVAILABLE: workspace compute was lost")] }).failure?.message).toBe("Workspace compute was lost.");
  });
});

describe("the shared thread's last message", () => {
  const failure = (message: string, category = "task_failed") => ({ category, message });

  it("says a failed task in plain sentences: no status in capitals, no category in parentheses", () => {
    expect(endedReply({ kind: "task", status: "FAILED", failure: failure("tests failed") })).toBe("The task failed: tests failed.");
    expect(endedReply({ kind: "task", status: "INTERRUPTED", failure: failure("the worker went away", "interrupted") })).toBe("The task was stopped: the worker went away.");
    expect(endedReply({ kind: "task", status: "FAILED", failure: failure("The build step failed.") })).toBe("The build step failed.");
    expect(endedReply({ kind: "task", status: "FAILED", failure: failure("The task failed.") })).toBe("The task failed.");
    expect(endedReply({ kind: "task", status: "FAILED", failure: failure("The build step stopped: the AI model call didn't go through. Try the step again.", "worker_unavailable") }))
      .toBe("The build step stopped: the AI model call didn't go through. Try the step again.");
    expect(endedReply({ kind: "task", status: "SUCCEEDED" })).toBe("The task finished.");
    expect(endedReply({ kind: "task", status: "CANCELLED" })).toBe("The task was cancelled.");
    expect(endedReply({ kind: "publish", status: "FAILED", failure: failure("push rejected", "publication_failed") })).toBe("The pull request could not be opened: push rejected.");
    for (const text of [
      endedReply({ status: "FAILED", failure: failure("tests failed") }), endedReply({ status: "INTERRUPTED" }), endedReply({ status: "SUCCEEDED", summary: "Done." }),
      endedReply({ kind: "publish", status: "INTERRUPTED", failure: failure("stopped", "interrupted") }),
    ]) expect(text).not.toMatch(/\b(?:FAILED|INTERRUPTED|CANCELLED|SUCCEEDED)\b|\((?:[a-z_]+,\s*)?[a-z]+_[a-z]+\)|task_failed|worker_unavailable|publication_failed/u);
  });

  it("reads old stored text as the new words: an engine phrase and a leading code", () => {
    expect(endedReply({ kind: "task", status: "FAILED", failure: failure("implementation operation ended failed") })).toBe("The build step failed.");
    expect(endedReply({ kind: "task", status: "INTERRUPTED", failure: failure("independent review operation ended interrupted", "interrupted") })).toBe("The review step was stopped.");
    expect(endedReply({ kind: "task", status: "FAILED", failure: failure("RUNTIME_UNAVAILABLE: the model call failed: unknown attempt 1; retry the step", "worker_unavailable") }))
      .toBe("The step stopped: the AI model call didn't go through. Try the step again.");
    expect(endedReply({ kind: "task", status: "FAILED", failure: failure("RUNTIME_UNAVAILABLE: workspace compute was lost", "worker_unavailable") })).toBe("The task failed: Workspace compute was lost.");
  });
});
