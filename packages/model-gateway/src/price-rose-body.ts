// PRICING-REVIEW-1202 PR2: a run refused because the model's rate is now above the rate the run was signed at (a mid-run price rise) says so in the same 409 body, as `error.reason`. Additive: status, code and words are
// unchanged, and an older reader ignores the key. The same word is `RUN_PRICE_ROSE_REASON` in @agentx/contracts (this package imports none; a test keeps the two equal).
export const PRICE_ROSE_REASON = "price_rose";

/** The refusal body with `error.reason: "price_rose"` when `rose`; any body without an `error` object is returned as it is. */
export const withPriceRose = (body: Readonly<Record<string, unknown>>, rose: boolean): Readonly<Record<string, unknown>> => {
  const error = body["error"];
  return !rose || error === null || typeof error !== "object" ? body : { ...body, error: { ...error, reason: PRICE_ROSE_REASON } };
};
