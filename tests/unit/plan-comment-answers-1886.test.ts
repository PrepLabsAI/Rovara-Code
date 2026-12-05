// Hosted doc comments (#1886): the planning step records, for every comment it showed on Request changes, exactly one outcome beside the version it writes. The wiring is `processPlanAnswer`'s.
import { describe, expect, it } from "vitest";
import { PLANNER_ANSWER_REASON_MAX_CHARS, createWorkflowSnapshot } from "@agentx/contracts";
import { COMMENT_NOT_ANSWERED_WORDS } from "../../packages/broker/src/core/plan/comment-answers.js";
import { planCommentsSentKey } from "../../packages/broker/src/core/plan/comments.js";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const IDS = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4"];

async function settle(sent: { commentIds: string[]; document: string } | undefined, block: string | undefined) {
  const h = createHarness();
  await h.registerProject();
  if (sent !== undefined) await h.store.put({ item: { ...planCommentsSentKey(TASK_ID, REQUEST_ID), entityType: "PLAN_COMMENTS_SENT", taskId: TASK_ID, requestId: REQUEST_ID, document: sent.document, version: 1, commentIds: sent.commentIds, at: new Date().toISOString() } });
  // A documentation-only change, which a file check proves (the same setup as the plan step's own tests).
  const workflow = { ...createWorkflowSnapshot({ taskId: TASK_ID, ownerId: "a".repeat(64), now: new Date().toISOString(), definitionVersion: "1.1.0", checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] } }), flow: { tier: { kinds: ["docs"] } } } as unknown as ReturnType<typeof createWorkflowSnapshot>;
  const task = { pk: `DEVTASK#${TASK_ID}`, sk: "META", taskId: TASK_ID, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w" } as unknown as TaskRecord;
  const operation = {
    pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
    kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: REQUEST_ID, payloadHash: "a".repeat(64),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dispatch: { kind: "task", projectRevision: 1, payload: { taskId: TASK_ID } },
  } as unknown as OperationRecord;
  const checks = { checks: [{ label: "README has the new line", cwd: "repo/demo", kind: "file-contains", path: "README.md", text: "The new line.", proves: ["1", "nc1"], expectOnBase: "fail" }], none_reason: null };
  const plan = planAnswer(planDocument({ claims: [{ id: "1", text: "README.md ends with the new line" }], decisions: [], notChanging: ["None"] }), { checks: checks as never });
  const content = block === undefined ? plan : `Done.\n\n\`\`\`agentx-comment-answers\n${block}\n\`\`\`\n\n${plan}`;
  return processPlanAnswer(h.deps, { put: async () => undefined }, { task, workflow, operation, answer: { content, artifact: { id: "plan-v2", createdAt: new Date().toISOString() } } });
}

describe("the planning step records one outcome for each comment it showed", () => {
  it("changed, not changed with its reason, and not answered for a comment the planner left out; an unknown ref and a repeated ref add nothing; a long reason is cut", async () => {
    const long = "x".repeat(PLANNER_ANSWER_REASON_MAX_CHARS + 50);
    const result = await settle({ commentIds: IDS.slice(0, 4), document: "plan" }, JSON.stringify([
      { comment: "c1", outcome: "done", reason: "Moved the banner." },
      { comment: "c2", outcome: "not_changed", reason: long },
      { comment: "c2", outcome: "done", reason: "A second answer for the same comment is ignored." },
      { comment: "c9", outcome: "done", reason: "No such comment was shown." },
      { comment: "c4", outcome: "approve", reason: "An outcome that is not one of ours." },
    ]));
    expect(result.kind).toBe("planned");
    if (result.kind !== "planned") return;
    expect(result.commentAnswers?.document).toBe("plan");
    expect(result.commentAnswers?.answered.map((answer) => [answer.commentId, answer.outcome])).toEqual([[IDS[0], "changed"], [IDS[1], "not_changed"], [IDS[2], "not_answered"], [IDS[3], "not_answered"]]);
    expect(result.commentAnswers?.answered[1]!.reason).toHaveLength(PLANNER_ANSWER_REASON_MAX_CHARS);
    expect(result.commentAnswers?.answered[2]!.reason).toBe(COMMENT_NOT_ANSWERED_WORDS);
  });

  it("an unreadable answers block leaves every shown comment not answered; a step shown no comments records nothing", async () => {
    const unreadable = await settle({ commentIds: IDS.slice(0, 2), document: "plan" }, "{not json");
    expect(unreadable.kind === "planned" ? unreadable.commentAnswers?.answered.map((answer) => answer.outcome) : unreadable.kind).toEqual(["not_answered", "not_answered"]);
    const none = await settle(undefined, JSON.stringify([{ comment: "c1", outcome: "done", reason: "There was nothing to answer." }]));
    expect(none.kind === "planned" ? none.commentAnswers : none.kind).toBeUndefined();
  });
});
