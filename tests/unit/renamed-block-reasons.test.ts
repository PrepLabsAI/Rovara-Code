// A block reason stored before "AgentX" became "Rovara" in the fixed sentences is still read as that sentence (no data migration): the actions a blocked task offers, the automatic fixing's reading of it
// and the words shown for it do not change for a task that was already blocked when the rename was deployed. The same holds for the fixed sentences one side of a deploy reads from the other.
import { describe, expect, it, vi } from "vitest";
import {
  ADMIN_CHANGE_UNEXPECTED_MESSAGE, CANDIDATE_CAPTURE_REASONS, CHANNEL_PRIVACY_NOT_SET_UP, CHANNEL_PRIVACY_NOT_SET_UP_STEP, SETUP_RUN_REFUSED_MESSAGES, WORKFLOW_AUTO_IMPLEMENT_FAILED_MESSAGE,
  WORKFLOW_AUTO_PUBLISH_FAILED_MESSAGE, WORKFLOW_AUTO_PUBLISH_FAILED_WORDS, WORKFLOW_AUTO_REVIEW_FAILED_MESSAGE, blockWorkflow, WORKFLOW_BLOCK_REASONS, WORKFLOW_HISTORY_REWRITTEN_MESSAGE, WorkflowSnapshotSchema, WorkflowSnapshotViewSchema, agentXError,
  autoFixDecision, candidateCaptureBlockReason, classifyBlockedWorkflow, createCandidateManifest, createWorkflowSnapshot, isCandidateCaptureBlockReason, rovaraWords, workflowApplicationRetryOffered,
  workflowBlockCode, workflowPublicationRetryable, workflowSendBackOffered, type WorkflowSnapshot,
} from "../../packages/contracts/src/index.js";
import { plainBlockReason, workflowMessage } from "../../packages/broker/src/developer/workflow-messages.js";
import { refusalOf } from "../../packages/broker/src/core/environment/run-state.js";
import { APPLY_UNKNOWN_STEP, httpAdminClient, toolErrorFromResponse } from "../../packages/mcp/src/index.js";
import { nextFor } from "../../packages/mcp/src/tools.js";
import { attentionOf } from "../../packages/broker/src/core-host/app/attention.js";

const stored = (sentence: string) => sentence.replaceAll("Rovara", "AgentX");

const taskId = "11111111-1111-4111-8111-111111111111";
const now = "2026-10-07T12:00:00.000Z";
const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "e".repeat(40) }]);
const plan = { id: "plan-v1", type: "plan" as const, version: 1, sha256: "c".repeat(64), producer: "p", objectKey: "private/o/w/op/plan.md", createdAt: now };
const checkPolicy = { required: [{ id: "required-1", label: "npm test", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [] };

/** A blocked workflow as the broker stores it, with the given reason (the shape `tests/contract/workflow-messages.test.ts` uses). */
function blocked(stage: string, blockReason: string): WorkflowSnapshot {
  const afterPr = ["PULL_REQUEST", "WAIT_FOR_MERGE"].includes(stage);
  return WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now }), revision: 7, stage, state: "BLOCKED", blockReason, artifacts: [plan], checkPolicy,
    ...(afterPr || ["REVIEW", "VERIFY"].includes(stage) ? { candidate, verification: { candidateDigest: candidate.digest, producer: "t", environmentId: "w", recordedAt: now, results: [{ checkId: "required-1", status: "PASS" }] } } : {}),
    ...(afterPr ? { reviews: ["CRITIC", "SECURITY"].map((role) => ({ operationId: "22222222-2222-4222-8222-222222222222", candidateDigest: candidate.digest, role, provider: "t", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now })) } : {}),
    ...(stage === "WAIT_FOR_MERGE" ? { pullRequests: [{ repositoryId: "demo", number: 42, url: "https://github.com/example/demo/pull/42", headSha: "d".repeat(40), candidateDigest: candidate.digest, required: true, state: "OPEN" }] } : {}),
  });
}

/** Every stored sentence the rename changed, with the stages the broker blocks with it. */
const RENAMED: ReadonlyArray<{ reason: string; stages: readonly string[] }> = [
  ...(["checksUnconfirmed", "checkReportUnreadable", "noChecksConfigured", "checkRunnerFailed", "repositoriesIncomplete", "ruleFilesUnverified", "stepRuleFilesUnverified", "leftoverProcesses",
    "startUnrecorded", "startUnconfirmed"] as const).map((key) => ({ reason: WORKFLOW_BLOCK_REASONS[key], stages: ["PLAN", "IMPLEMENT", "VERIFY", "REVIEW", "WAIT_FOR_MERGE"] })),
  { reason: WORKFLOW_AUTO_REVIEW_FAILED_MESSAGE, stages: ["REVIEW"] },
  { reason: WORKFLOW_AUTO_IMPLEMENT_FAILED_MESSAGE, stages: ["IMPLEMENT"] },
  { reason: WORKFLOW_HISTORY_REWRITTEN_MESSAGE, stages: ["IMPLEMENT", "VERIFY", "REVIEW"] },
  // Stored in the old wording on purpose (see the constant); the new wording is read the same way.
  { reason: WORKFLOW_AUTO_PUBLISH_FAILED_WORDS, stages: ["PULL_REQUEST"] },
  ...Object.values(CANDIDATE_CAPTURE_REASONS).map((phrase) => ({ reason: candidateCaptureBlockReason(phrase), stages: ["IMPLEMENT", "VERIFY", "REVIEW"] })),
];

const budget = { enabled: true, dayBudgetHasRoom: true, baselineRequests: 0, spend: { spentUsd: 2, roundEstimateUsd: 2, capUsd: 15 } } as unknown as Parameters<typeof autoFixDecision>[2];

/** Everything a reader makes of a blocked workflow: its code, its words, the Slack copy and buttons, the actions offered and the automatic fixing's reading. */
function readings(workflow: WorkflowSnapshot) {
  const message = workflowMessage({ taskId, workflow });
  return {
    code: workflowBlockCode(workflow.blockReason),
    plain: plainBlockReason(workflow.blockReason),
    capture: isCandidateCaptureBlockReason(workflow.blockReason),
    text: message?.text,
    buttons: (message?.blocks ?? []).filter((block) => block["type"] === "actions").flatMap((block) => (block["elements"] as Array<{ action_id: string }>).map((button) => button.action_id)),
    publicationRetry: workflowPublicationRetryable(workflow),
    applicationRetry: workflowApplicationRetryOffered(workflow),
    sendBack: workflowSendBackOffered(workflow),
    classes: classifyBlockedWorkflow(workflow),
    decision: autoFixDecision(workflow, {}, budget),
  };
}

describe("block reasons stored with the old name", () => {
  it("rovaraWords turns the old name into the new one and leaves other text alone", () => {
    expect(rovaraWords("AgentX couldn't capture it")).toBe("Rovara couldn't capture it");
    expect(rovaraWords("Rovara couldn't capture it")).toBe("Rovara couldn't capture it");
    expect(rovaraWords("agentx_get_task and AGENTX_SANDBOX_IMAGE")).toBe("agentx_get_task and AGENTX_SANDBOX_IMAGE");
    expect(rovaraWords(undefined)).toBeUndefined();
  });

  it("covers every renamed stored sentence", () => {
    expect(RENAMED.length).toBeGreaterThanOrEqual(15);
    for (const { reason } of RENAMED) expect(stored(reason), reason).not.toBe(reason);
  });

  it("a stored snapshot with each old sentence reads, keeps its actions and is classified as the new sentence is", () => {
    for (const { reason, stages } of RENAMED) {
      for (const stage of stages) {
        const name = `${stage}: ${reason}`;
        const fresh = blocked(stage, reason);
        const old = blocked(stage, stored(reason));
        expect(old.blockReason, name).toBe(stored(reason));
        expect(WorkflowSnapshotViewSchema.safeParse(old).success, name).toBe(true);
        expect(readings(old), name).toEqual(readings(fresh));
      }
    }
  });

  it("the words shown for a fixed sentence are its own, not the general words", () => {
    // The automatic-coding sentence is not written any more and was never shown word for word.
    for (const { reason } of RENAMED.filter((entry) => entry.reason !== WORKFLOW_AUTO_IMPLEMENT_FAILED_MESSAGE)) expect(plainBlockReason(stored(reason)), reason).not.toBe("Something went wrong on Rovara's side.");
  });

  it("a person-only block stays a person's and is never sent back to coding on its own", () => {
    for (const reason of [WORKFLOW_HISTORY_REWRITTEN_MESSAGE, WORKFLOW_BLOCK_REASONS.leftoverProcesses, candidateCaptureBlockReason(CANDIDATE_CAPTURE_REASONS.other)]) {
      const decision = autoFixDecision(blocked("VERIFY", stored(reason)), {}, budget);
      expect(decision.action, reason).toBe("ASK");
    }
  });

  it("a reason that only looks like a fixed sentence stays the general one", () => {
    expect(isCandidateCaptureBlockReason("AgentX couldn't capture the changed code because of something else. Retry, or close the task.")).toBe(false);
    expect(workflowPublicationRetryable({ stage: "PULL_REQUEST", state: "BLOCKED", blockReason: "AgentX stopped for some other reason" })).toBe(false);
    expect(workflowBlockCode("AgentX stopped for some other reason")).toBe("WORKFLOW_BLOCKED");
  });
});

describe("fixed sentences across a deploy", () => {
  it("the broker reads a setup refusal from a worker not yet replaced", () => {
    for (const [name, sentence] of Object.entries(SETUP_RUN_REFUSED_MESSAGES)) {
      expect(refusalOf(agentXError("RUNTIME_UNAVAILABLE", stored(sentence)).message), name).toBe(name);
      expect(refusalOf(agentXError("RUNTIME_UNAVAILABLE", sentence).message), name).toBe(name);
    }
  });

  it("the MCP tools give the Slack setup step for the channel-privacy refusal in either wording", () => {
    for (const message of [CHANNEL_PRIVACY_NOT_SET_UP, stored(CHANNEL_PRIVACY_NOT_SET_UP)]) {
      const failure = toolErrorFromResponse(503, { error: { code: "SLACK_UNAVAILABLE", message } }, "npx x login");
      expect(failure.nextStep, message).toBe(CHANNEL_PRIVACY_NOT_SET_UP_STEP);
    }
  });

  it("the admin client says an apply may have taken effect for the unexpected-error answer in either wording", async () => {
    const session = async () => ({ baseUrl: "https://abc123.execute-api.us-east-1.amazonaws.com", accessToken: "admin-access-token" });
    for (const message of [ADMIN_CHANGE_UNEXPECTED_MESSAGE, stored(ADMIN_CHANGE_UNEXPECTED_MESSAGE)]) {
      const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { code: "RUNTIME_UNAVAILABLE", message } }), { status: 503, headers: { "content-type": "application/json" } }));
      const client = httpAdminClient({ session, fetch, sleep: async () => undefined });
      await expect(client.applyChange("33333333-3333-4333-8333-333333333333", { requestId: "44444444-4444-4444-8444-444444444444" } as never, "trace-1"), message)
        .rejects.toMatchObject({ code: "CONTROL_PLANE_UNAVAILABLE", nextStep: APPLY_UNKNOWN_STEP });
    }
  });
});

describe("the auto-publish block keeps its old stored wording and is shown in Rovara words", () => {
  const OLD = "AgentX couldn't open the pull request automatically. Use Retry opening the pull request to try again.";

  it("a task newly blocked when the pull request did not open stores the exact sentence older CLI and MCP builds match", () => {
    expect(WORKFLOW_AUTO_PUBLISH_FAILED_MESSAGE).toBe(OLD);
    const ready = WorkflowSnapshotSchema.parse({ ...blocked("PULL_REQUEST", OLD), state: "READY", blockReason: undefined });
    const stuck = blockWorkflow(ready, WORKFLOW_AUTO_PUBLISH_FAILED_MESSAGE, now);
    expect(stuck.stage).toBe("PULL_REQUEST");
    expect(stuck.state).toBe("BLOCKED");
    expect(stuck.blockReason).toBe(OLD);
    expect(WorkflowSnapshotViewSchema.safeParse(stuck).success).toBe(true);
    expect(workflowPublicationRetryable(stuck)).toBe(true);
  });

  it("every display of it says Rovara and never AgentX", async () => {
    const stuck = blocked("PULL_REQUEST", WORKFLOW_AUTO_PUBLISH_FAILED_MESSAGE);
    const message = workflowMessage({ taskId, workflow: stuck })!;
    const view = { taskId, title: "t", project: "demo", status: "SUCCEEDED", workflow: stuck } as unknown as Parameters<typeof nextFor>[0];
    const shown: Record<string, string> = {
      plain: plainBlockReason(stuck.blockReason),
      slack: message.text,
      mcp: nextFor(view),
      attention: ((await attentionOf({ store: {}, companyId: "org_test" } as never, { taskId, workflow: stuck } as never)).view.ask?.lines ?? []).join(" "),
    };
    for (const [where, text] of Object.entries(shown)) {
      expect(text, where).toContain("Rovara couldn't open the pull request automatically");
      expect(text, where).not.toContain("AgentX");
    }
    const buttons = message.blocks.filter((block) => block["type"] === "actions").flatMap((block) => (block["elements"] as Array<{ action_id: string }>).map((button) => button.action_id));
    expect(buttons).toContain("agentx_workflow_retry_publish");
  });
});
