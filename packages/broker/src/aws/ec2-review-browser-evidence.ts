// TE-H1 stage 3: what the dispatcher does with the browser evidence part of a review's context. It goes only to a worker that parses it (its /ping lists `task.reviewBrowserEvidence.v1`; an older worker's strict schema would
// refuse the field), and its pictures go only while the whole invocation stays under the size the invocation is stored at (a DynamoDB item is 400 KB; the pictures are already bounded at accept time, this is the backstop for the rest of the payload): past that the pictures are dropped and the pages (text) stay, so a review is never refused for them.
import { REVIEW_BROWSER_EVIDENCE_FEATURE, type WorkerInvocation } from "@agentx/contracts";

/** The invocation's size above which the pictures are dropped: the same 350 000 bytes the accept-time bound keeps the stored invocation under (a DynamoDB item is 400 KB). */
export const REVIEW_PICTURES_INVOCATION_MAX_BYTES = 350_000;

const withContext = (invocation: WorkerInvocation, context: Record<string, unknown> | undefined): WorkerInvocation => {
  if (invocation.kind !== "task") return invocation;
  const payload = { ...invocation.payload };
  if (context === undefined || Object.keys(context).length === 0) delete payload.workflowReviewContext;
  else payload.workflowReviewContext = context;
  return { ...invocation, payload };
};

/** The review context without its browser evidence, for a worker that does not parse it: it reviews as before. A context that held only that part goes. */
export function withoutReviewBrowserEvidence(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.workflowReviewContext?.browserEvidence === undefined || features.includes(REVIEW_BROWSER_EVIDENCE_FEATURE)) return invocation;
  const { browserEvidence: _browserEvidence, ...context } = invocation.payload.workflowReviewContext;
  void _browserEvidence;
  return withContext(invocation, context);
}

/** The browser evidence's pictures dropped when the invocation is too large with them; the pages stay. */
export function withoutReviewPicturesWhenLarge(invocation: WorkerInvocation): WorkerInvocation {
  if (invocation.kind !== "task") return invocation;
  const evidence = invocation.payload.workflowReviewContext?.browserEvidence;
  if (evidence?.images === undefined || Buffer.byteLength(JSON.stringify(invocation), "utf8") <= REVIEW_PICTURES_INVOCATION_MAX_BYTES) return invocation;
  const { images: _images, ...pages } = evidence;
  void _images;
  return withContext(invocation, { ...invocation.payload.workflowReviewContext, browserEvidence: pages });
}
