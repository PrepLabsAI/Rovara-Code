// What the next model call can cost at most. One pure estimate, shared by the worker's governors (a setup or wiki run stops before a turn could cross its budget) and the broker's pre-call spend check
// (a task is stopped before a call that could carry it past its per-task limit). Words only elsewhere: nothing here reads or writes money.

/** The context a call is bounded at when the last call's size is not known: a first turn's size (the setup meter's own default). */
export const NEXT_CALL_FIRST_INPUT_TOKENS = 20_000;
/** What a call's bound adds to the last call's whole context (plus its output) for the turn's growth. */
export const NEXT_CALL_MARGIN_TOKENS = 1_024;
/** The most output tokens one call is bounded at: the setup agent's cap. A request that asks for fewer is bounded at what it asks. */
export const NEXT_CALL_MAX_OUTPUT_TOKENS = 8_192;

/**
 * The most the next model turn can cost, in whole cents, rounded up: the whole transcript sent as input at the model's input price, plus the output cap at its output price. Prices are dollars per
 * million tokens. A figure that is not a finite non-negative number gives NaN, which the governor reads as the whole budget.
 */
export function estimateNextTurnCents(input: { inputTokens: number; maxOutputTokens: number; inputPerMTok: number; outputPerMTok: number }): number {
  const values = [input.inputTokens, input.maxOutputTokens, input.inputPerMTok, input.outputPerMTok];
  if (values.some((value) => !Number.isFinite(value) || value < 0)) return Number.NaN;
  return Math.max(0, Math.ceil(((input.inputTokens * input.inputPerMTok + input.maxOutputTokens * input.outputPerMTok) / 1_000_000) * 100 - 1e-9));
}
