// DATA, not logic: which models may BLOCK as a gatekeeper (plan check, code review, security review). Read only by `review-gate.ts`; edit the rows here and nowhere else.
//
// NOT YET MEASURED. These ratings are a first guess from vendor pages and price tiers (the provisional list of 2026-12-06, briefs/ai-settings-1206/model-capabilities-provisional.json). No model was run to make them.
// Owner decision 2026-12-06: a model that is not rated "full" for a job may not block in it. Its findings are notes. A model that is not in this list at all is "unrated" and is treated the same way.
// Only an owner may raise a model to "full" (by editing this list from a measured run, or from a short list the owner signs); until the accept screen exists nothing else can make an unrated model block.
//
// Each row is keyed by the model's canonical name (`canonicalModelName`: no region, maker prefix, date or `-v1:0`; dots become dashes), so one model offered over two routes is one row.
export type GateRatingValue = "full" | "notes only";
export type GateJob = "plan_check" | "code_review" | "security_review";

export const GATE_RATINGS_STATUS = "not yet measured" as const;
export const GATE_RATINGS_AS_OF = "2026-12-06";

/** [plan check, code review, security review]. */
type Row = readonly [GateRatingValue, GateRatingValue, GateRatingValue];
const FULL: Row = ["full", "full", "full"];
const NOTES: Row = ["notes only", "notes only", "notes only"];
const NOT_SECURITY: Row = ["full", "full", "notes only"];

export const GATE_RATING_ROWS: Record<string, Row> = {
  "claude-fable-5-2": FULL, "claude-fable-5-1": FULL, "claude-fable-5": FULL,
  "claude-opus-5-5": FULL, "claude-opus-5": FULL, "claude-opus-4-8": FULL, "claude-opus-4-7": FULL, "claude-opus-4-6": FULL,
  "claude-sonnet-5-5": FULL, "claude-sonnet-5": FULL, "claude-sonnet-4-6": NOT_SECURITY,
  "claude-haiku-5-5": NOTES,
  "gpt-6-2-astra": FULL, "gpt-6-2-sol": FULL, "gpt-6-1-sol": FULL, "gpt-6-astra": FULL, "gpt-6-sol": FULL,
  "gpt-5-6-sol": FULL, "gpt-5-6-terra": NOT_SECURITY, "gpt-5-5": FULL, "gpt-5-4": FULL,
  // The OpenAI models the pilot runs on today (gpt-5 and its point releases) must keep blocking until the measured ratings replace this list: an absent row would silently turn their review into notes.
  "gpt-5": FULL, "gpt-5-pro": FULL, "gpt-5-1": FULL, "gpt-5-2": FULL,
  "gpt-6-1-terra": NOTES,
  "glm-5": NOTES, "glm-4-7": NOTES, "kimi-k3": NOTES,
};
