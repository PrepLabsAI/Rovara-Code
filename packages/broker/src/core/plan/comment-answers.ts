// Hosted doc comments: what the planner says of each comment it was shown on Request changes, read from its answer and recorded beside the version it writes (`PLANREPLIES#<artifactId>`, never inside the
// document, so the digest an approval binds does not move). The comments the step showed are the step's own record (`PLANSENT#<requestId>`, `plan/comments.ts`): an answer is read against exactly those,
// by their refs (c1, c2 and so on). Every comment shown gets an entry: a comment the planner left out reads "not_answered", in fixed words, never an invented outcome.
import { PLANNER_ANSWER_REASON_MAX_CHARS, parseCommentAnswers, plainPageRefs, type DocumentKey, type DocumentStore, type PlanDocument, type PlannerAnswersRecord } from "@agentx/contracts";
import { planCommentsSentKey } from "./comments.js";

/** What a comment reads when the planner's new version says nothing about it. */
export const COMMENT_NOT_ANSWERED_WORDS = "Rovara's new version does not say how it handled this comment.";

/** Where a version's answers are kept. */
export const plannerAnswersKey = (taskId: string, artifactId: string): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: `PLANREPLIES#${artifactId}` });

export type CommentAnswers = Omit<PlannerAnswersRecord, "taskId" | "at" | "artifactId">;

/**
 * The answers of one planning run, or undefined when the step was shown no comments (nothing is recorded then). `content` is the planner's saved answer, `plan` the document it wrote (a decision label in a
 * reason is made plain against it).
 */
export async function commentAnswersField(
  store: Pick<DocumentStore, "get">, input: { taskId: string; requestId: string; content: string; plan: PlanDocument; version: number },
): Promise<{ commentAnswers?: CommentAnswers }> {
  const commentAnswers = await commentAnswersOf(store, input);
  return commentAnswers === undefined ? {} : { commentAnswers };
}

export async function commentAnswersOf(
  store: Pick<DocumentStore, "get">, input: { taskId: string; requestId: string; content: string; plan: PlanDocument; version: number },
): Promise<CommentAnswers | undefined> {
  const sent = await store.get(planCommentsSentKey(input.taskId, input.requestId));
  const ids = Array.isArray(sent?.["commentIds"]) ? (sent["commentIds"] as unknown[]).filter((id): id is string => typeof id === "string") : [];
  const document = sent?.["document"];
  if (sent === undefined || ids.length === 0 || (document !== "requirements" && document !== "design" && document !== "plan")) return undefined;
  const decisions = new Map(input.plan.decisions.map((decision) => [decision.id, decision.question]));
  const refs = new Set(ids.map((_, index) => `c${index + 1}`));
  const answered = new Map(parseCommentAnswers(input.content, refs).map((answer) => [answer.ref, answer]));
  return {
    document, version: input.version,
    answered: ids.map((commentId, index) => {
      const answer = answered.get(`c${index + 1}`);
      return answer === undefined
        ? { commentId, outcome: "not_answered" as const, reason: COMMENT_NOT_ANSWERED_WORDS }
        : { commentId, outcome: answer.outcome === "done" ? "changed" as const : "not_changed" as const, reason: plainPageRefs(answer.reason, { decisions }).slice(0, PLANNER_ANSWER_REASON_MAX_CHARS) };
    }),
  };
}
