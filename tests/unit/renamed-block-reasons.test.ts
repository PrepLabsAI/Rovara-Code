// A block reason stored before "AgentX" became "Rovara" in the fixed sentences is still read as that sentence (no data migration): the actions a blocked task offers, the automatic fixing's reading of it
// and the words shown for it do not change for a task that was already blocked when the rename was deployed.
import { describe, expect, it } from "vitest";
import {
  CANDIDATE_CAPTURE_REASONS, WORKFLOW_AUTO_PUBLISH_FAILED_MESSAGE, WORKFLOW_BLOCK_REASONS, WORKFLOW_HISTORY_REWRITTEN_MESSAGE, candidateCaptureBlockReason,
  isCandidateCaptureBlockReason, rovaraWords, workflowPublicationRetryable,
} from "../../packages/contracts/src/index.js";
import { plainBlockReason } from "../../packages/broker/src/developer/workflow-messages.js";

const stored = (sentence: string) => sentence.replaceAll("Rovara", "AgentX");

describe("block reasons stored with the old name", () => {
  it("rovaraWords turns the old name into the new one and leaves other text alone", () => {
    expect(rovaraWords("AgentX couldn't capture it")).toBe("Rovara couldn't capture it");
    expect(rovaraWords("Rovara couldn't capture it")).toBe("Rovara couldn't capture it");
    expect(rovaraWords(undefined)).toBeUndefined();
  });

  it("a stored snapshot sentence is the sentence it was", () => {
    const sentences = [WORKFLOW_HISTORY_REWRITTEN_MESSAGE, WORKFLOW_AUTO_PUBLISH_FAILED_MESSAGE, WORKFLOW_BLOCK_REASONS.leftoverProcesses, WORKFLOW_BLOCK_REASONS.ruleFilesUnverified];
    for (const sentence of sentences) {
      expect(stored(sentence), sentence).not.toBe(sentence);
      expect(rovaraWords(stored(sentence)), sentence).toBe(sentence);
      expect(plainBlockReason(stored(sentence)), sentence).toBe(plainBlockReason(sentence));
      expect(plainBlockReason(sentence), sentence).not.toBe("Something went wrong on Rovara's side.");
    }
  });

  it("a worker's snapshot failure stored with the old name is still a snapshot failure", () => {
    for (const phrase of Object.values(CANDIDATE_CAPTURE_REASONS)) {
      const reason = candidateCaptureBlockReason(phrase);
      expect(isCandidateCaptureBlockReason(stored(reason)), reason).toBe(true);
      expect(plainBlockReason(stored(reason)), reason).toBe(plainBlockReason(reason));
    }
    expect(isCandidateCaptureBlockReason("AgentX couldn't capture the changed code because of something else. Retry, or close the task.")).toBe(false);
  });

  it("the owner may still retry opening the pull request after the old-named publication block", () => {
    expect(workflowPublicationRetryable({ stage: "PULL_REQUEST", state: "BLOCKED", blockReason: stored(WORKFLOW_AUTO_PUBLISH_FAILED_MESSAGE) })).toBe(true);
    expect(workflowPublicationRetryable({ stage: "PULL_REQUEST", state: "BLOCKED", blockReason: "AgentX stopped for some other reason" })).toBe(false);
  });
});
