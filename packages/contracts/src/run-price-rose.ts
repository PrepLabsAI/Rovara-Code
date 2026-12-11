// PRICING-REVIEW-1202 PR2: a run whose signed price ceiling is below the model's price now (a mid-run price rise) says so. The gateway sends the same 409 `run_price_authorization_required` as for any
// price or source change, and adds `error.reason: "price_rose"` (additive; an older reader ignores it and shows the general sentence). No imports: browser-safe.

/** The gateway's `error.reason` for a run refused because the model's rate is now above the rate the run was authorized at. */
export const RUN_PRICE_ROSE_REASON = "price_rose";
/** The plain words of that stop, for the step's error and its block reason. A STOP like the general price refusal: the step waits for the person's Retry, which authorizes the new price. */
export const RUN_PRICE_ROSE_MESSAGE = "The AI price for this model went up while the task was running. Start the step again to approve the new price.";
/** The plain words of the general price refusal (the run's signed price grant no longer fits the call): a STOP, never a retry; Start the step again mints a fresh authorization. */
export const RUN_PRICE_REFUSED_MESSAGE = "The AI price authorization changed. Start the step again to re-authorize.";
/** The stable token the model-call note carries for it (letters only, so it passes the failure-signal allow-list). */
export const RUN_PRICE_ROSE_SIGNAL = "RunPriceRose";
