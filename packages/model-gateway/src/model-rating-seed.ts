// DATA, not logic: the first ratings the gateway holds, source "stop-gap". Read only by model-rating-view.ts (as the floor under the stored ratings); edit the rows here and nowhere else.
//
// NOT MEASURED. These ratings are a first guess from vendor pages and price tiers (the provisional list of 2026-12-06). No model was run to make them. Owner decision 2026-12-06: a model that is not
// rated "full" for a job may not block in it, and a model that is not listed at all is unrated and is treated the same way. A stored rating (the gating test, real tasks, or an operator's removal)
// replaces the row for its job; nothing but those three writes a rating (model-rating-store.ts), and none of them writes the stop-gap source.
//
// Each row is keyed by the model's rating name (the canonical name: no region, maker prefix, date or `-v1:0`; dots become dashes), so one model offered over two routes is one row.
// `order` is the typed strength tier of a model nobody has scored (0 strongest): it only breaks a tie between models the bands cannot tell apart, and goes when scores replace it.
// "light" is what the earlier table called "notes only": the model may point things out but may not block.
import type { RatingBand, RatingJob } from "./model-rating-store.js";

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
