// DATA, not logic: the stop-gap ratings Code ships, the same rows as the gateway's seed (packages/model-gateway/src/model-rating-seed.ts; a contract test holds the two equal). Read only by rating-book.ts, as the answer for a model
// the gateway sent NO ratings for (an older gateway still deployed during a release, a gateway that is down or slow, a company whose list came by another path, a broker that has not read a list yet). Without it such a model would be
// "unrated" and the prod pilot's checkers (gpt-5 and its point releases, gpt-6.2-sol) would silently drop to notes only. A rating the gateway DID send (the store: gating test, real tasks, an operator's removal) always wins over a row here.
//
// NOT MEASURED. These ratings are a first guess from vendor pages and price tiers (the provisional list of 2026-12-06). Owner decision 2026-12-06: a model that is not rated "full" for a job may not block in it; a model that is not listed is unrated and treated the same way.
// Each row is keyed by the model's canonical name (`canonicalModelName`). `order` is the typed strength tier of a model nobody has scored (0 strongest), the stand-in for the gateway's strength order where the gateway sent none.
import type { RatingBand, RatingJob } from "./model-ratings.js";

/** The date the stop-gap rows were written. */
export const STOP_GAP_AS_OF = "2026-12-06";

type Bands = Readonly<Partial<Record<RatingJob, RatingBand>>>;
export interface StopGapRow { order: number; jobs: Bands }

const FULL: Bands = { plan_check: "full", code_review: "full", security_review: "full" };
const NOT_SECURITY: Bands = { plan_check: "full", code_review: "full", security_review: "light" };
const NOTES: Bands = { plan_check: "light", code_review: "light", security_review: "light" };

export const STOP_GAP_ROWS: Readonly<Record<string, StopGapRow>> = Object.freeze({
  "claude-fable-5-2": { order: 0, jobs: FULL }, "claude-fable-5-1": { order: 0, jobs: FULL }, "claude-fable-5": { order: 0, jobs: FULL },
  "claude-opus-5-5": { order: 0, jobs: FULL }, "claude-opus-5": { order: 0, jobs: FULL }, "claude-opus-4-8": { order: 0, jobs: FULL }, "claude-opus-4-7": { order: 0, jobs: FULL }, "claude-opus-4-6": { order: 0, jobs: FULL },
  "claude-sonnet-5-5": { order: 1, jobs: FULL }, "claude-sonnet-5": { order: 1, jobs: FULL }, "claude-sonnet-4-6": { order: 1, jobs: NOT_SECURITY },
  "claude-haiku-5-5": { order: 2, jobs: NOTES }, "claude-haiku-4-5": { order: 2, jobs: NOTES },
  "gpt-6-2-astra": { order: 0, jobs: FULL }, "gpt-6-2-sol": { order: 0, jobs: FULL }, "gpt-6-1-sol": { order: 0, jobs: FULL }, "gpt-6-astra": { order: 0, jobs: FULL }, "gpt-6-sol": { order: 0, jobs: FULL },
  "gpt-5-6-sol": { order: 0, jobs: FULL }, "gpt-5-6-terra": { order: 1, jobs: NOT_SECURITY }, "gpt-5-5": { order: 0, jobs: FULL }, "gpt-5-4": { order: 0, jobs: FULL },
  // The OpenAI models the pilot runs on today (gpt-5 and its point releases) keep blocking until measured ratings replace these rows: an absent row would silently turn their review into notes.
  "gpt-5": { order: 0, jobs: FULL }, "gpt-5-pro": { order: 0, jobs: FULL }, "gpt-5-1": { order: 0, jobs: FULL }, "gpt-5-2": { order: 0, jobs: FULL },
  "gpt-6-1-terra": { order: 2, jobs: NOTES }, "gpt-6-luna": { order: 2, jobs: NOTES },
  "glm-5": { order: 2, jobs: NOTES }, "glm-4-7": { order: 2, jobs: NOTES }, "kimi-k3": { order: 2, jobs: NOTES }, "kimi-k3-1": { order: 2, jobs: NOTES },
});
