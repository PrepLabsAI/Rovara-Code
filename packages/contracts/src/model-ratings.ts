// What the gateway tells Code about a model, beyond its name and price (the optional fields of OfferedAgentModel, agent-model-choice.ts). One shape for the wire; the gateway holds the facts and Code keeps no model table.
//
//   ratings        per job (plan_check, code_review, security_review, build, quick): the band (full, light, none), where it came from (source) and when (at), and the score of a measured one.
//   source         stop-gap (a typed first guess, not measured), gating-test, real-tasks, operator-removed (an operator took the rating away).
//   strengthOrder  a position, 1 the strongest, models the facts cannot tell apart sharing one.
//   lifecycle      active, or retiring with the provider's dates.
//   status         the real result of the tool-calling check: ok, waiting_for_check, or failed_check with the fixed reason word.
// Every field is optional: a gateway that sends none answers as before, and a reader that knows none of them reads the same list (the Cloud web reads only `model` and `price`).
import { z } from "zod";

export const RATING_JOBS = ["plan_check", "code_review", "security_review", "build", "quick"] as const;
export const RatingJobSchema = z.enum(RATING_JOBS);
export type RatingJob = z.infer<typeof RatingJobSchema>;
export const RATING_BANDS = ["full", "light", "none"] as const;
export const RatingBandSchema = z.enum(RATING_BANDS);
export type RatingBand = z.infer<typeof RatingBandSchema>;
export const RATING_SOURCES = ["stop-gap", "gating-test", "real-tasks", "operator-removed"] as const;
export const RatingSourceSchema = z.enum(RATING_SOURCES);
export type RatingSource = z.infer<typeof RatingSourceSchema>;

const Count = z.number().int().min(0).max(1_000_000);
export const OfferedRatingScoreSchema = z.object({ caught: Count, of: Count, wrongBlocks: Count, ofCorrect: Count }).strict();
/** One job's rating as the gateway sends it. `at` is a date (`2026-12-06`) or a time (`2026-12-06T10:00:00.000Z`). */
export const OfferedJobRatingSchema = z.object({
  band: RatingBandSchema, source: RatingSourceSchema, at: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/u), score: OfferedRatingScoreSchema.optional(),
}).strict();
export type OfferedJobRating = z.infer<typeof OfferedJobRatingSchema>;
export const OfferedRatingsSchema = z.object({
  plan_check: OfferedJobRatingSchema.optional(), code_review: OfferedJobRatingSchema.optional(), security_review: OfferedJobRatingSchema.optional(), build: OfferedJobRatingSchema.optional(), quick: OfferedJobRatingSchema.optional(),
}).strict();
export type OfferedRatings = z.infer<typeof OfferedRatingsSchema>;

const IsoTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u);
export const OfferedLifecycleSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("active") }).strict(),
  z.object({ state: z.literal("retiring"), legacyAt: IsoTime.optional(), endOfLifeAt: IsoTime.optional() }).strict(),
]);
export type OfferedLifecycle = z.infer<typeof OfferedLifecycleSchema>;

export const OfferedStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok") }).strict(),
  z.object({ state: z.literal("waiting_for_check") }).strict(),
  z.object({ state: z.literal("failed_check"), reason: z.string().regex(/^[a-z][a-z_]{0,31}$/u) }).strict(),
]);
export type OfferedStatus = z.infer<typeof OfferedStatusSchema>;

/** The words for a model's status, the same wherever one is shown (the step models card, the task). Undefined for `ok`. */
export function offeredStatusLine(status: OfferedStatus | undefined): string | undefined {
  if (status === undefined || status.state === "ok") return undefined;
  return status.state === "waiting_for_check" ? "waiting for check" : `failed check: ${status.reason}`;
}
