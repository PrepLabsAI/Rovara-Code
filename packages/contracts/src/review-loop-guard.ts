// The review loop guard (one-plan 1210, section 9.5). The real overrun was 813 background reviewer calls on one task ($14.96 against a $1 estimate): nothing counted how often Rovara asked for the same review by itself.
// The count is kept on the workflow beside the candidate it is for. A review Rovara starts on its own (after the checks passed, or as an automatic retry) is allowed at most twice for the same change and at most
// `REVIEW_AUTOMATIC_PER_TASK_MAX` times for the task; the request after that is a typed stop whose action is "Retry the review". A person's own start (the Retry button, a review they ask for) is their decision: it always runs, and it starts the count again.
// Pure and browser-safe: the broker reads the record, asks here, and writes what comes back.
import { z } from "zod";
import { stopOf } from "./typed-stop-words.js";
import type { TypedStop } from "./typed-stop.js";

/** The most times Rovara reviews the same change (the same candidate) on its own: the review, and one retry. A third request is a stop. */
export const REVIEW_SAME_CHANGE_MAX = 2;
/** The most reviews Rovara starts on its own for one task, however many times the code changed, before a person is asked. */
export const REVIEW_AUTOMATIC_PER_TASK_MAX = 8;

/** The count: the candidate it is for, the reviews started on it, and the automatic reviews started for the task since a person last started one. */
export const ReviewStartsSchema = z.object({
  candidateDigest: z.string().min(1).max(100),
  sameChange: z.number().int().min(0).max(1000),
  total: z.number().int().min(0).max(10_000),
}).strict();
export type ReviewStarts = z.infer<typeof ReviewStartsSchema>;

export type ReviewStartDecision = { allowed: true; starts: ReviewStarts } | { allowed: false; starts: ReviewStarts; stop: TypedStop };

/**
 * Whether a review of `candidateDigest` may start now, and the count after it. `automatic` is a review Rovara starts by itself; a person's start (`automatic: false`) always runs and starts the count again at one.
 * A refusal leaves the count as it was and carries the stop: REVIEW_COULD_NOT_RUN with the reason `LOOP_CAP` and the number of reviews already run, whose action is "Retry the review".
 */
export function reviewStartDecision(previous: ReviewStarts | undefined, candidateDigest: string, automatic: boolean): ReviewStartDecision {
  if (!automatic) return { allowed: true, starts: { candidateDigest, sameChange: 1, total: 1 } };
  const sameChange = previous?.candidateDigest === candidateDigest ? previous.sameChange : 0;
  const total = previous?.total ?? 0;
  const kept: ReviewStarts = { candidateDigest, sameChange, total };
  if (sameChange >= REVIEW_SAME_CHANGE_MAX || total >= REVIEW_AUTOMATIC_PER_TASK_MAX) {
    return { allowed: false, starts: kept, stop: stopOf("REVIEW_COULD_NOT_RUN", { reason: "LOOP_CAP", calls: sameChange >= REVIEW_SAME_CHANGE_MAX ? sameChange : total }, { attempts: sameChange >= REVIEW_SAME_CHANGE_MAX ? sameChange : total }) };
  }
  return { allowed: true, starts: { candidateDigest, sameChange: sameChange + 1, total: total + 1 } };
}
