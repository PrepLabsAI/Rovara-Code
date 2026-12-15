// GATEWAY-LIMIT-1215: the words of a run the model gateway stopped because it paused the project's use of the company's OWN AI account (the gateway's `customer_source` refusal: a call there billed more than Rovara reserved for it).
// The gateway's own sentence (model-gateway source-stop.ts CUSTOMER_SOURCE_STOP_MESSAGE), then what to do. Not a spending limit: nobody raises anything; the pause ends by itself, and the task continues on Continue.
// Browser-safe: no imports.

/** The cause a person reads (the typed stop, the task page). */
export const CUSTOMER_SOURCE_STOP_CAUSE = "Your company's own AI account billed more than Rovara reserved for a call, so Rovara paused this project's use of that account for up to 24 hours. No spending limit was reached. Choose Continue to resume once the pause ends.";
/** The words a run ends with (`budgetExhaustedWords("customer_source")`). */
export const CUSTOMER_SOURCE_STOP_WORDS = `Stopped: y${CUSTOMER_SOURCE_STOP_CAUSE.slice(1)}`;
/**
 * A stop that does NOT end by itself (the gateway's `customer_source_held`: the company's OpenRouter account, or an unexpected write): only Rovara's team clears it, so no time is promised.
 * The gateway's own sentence (source-stop.ts CUSTOMER_SOURCE_HELD_MESSAGE), then what to do.
 */
export const CUSTOMER_SOURCE_HELD_CAUSE = "A call on your company's own AI account was billed in a way Rovara did not reserve for, so Rovara paused this project's use of that account until Rovara's team clears it. No spending limit was reached. Choose Continue to resume once it is cleared.";
/** The words a run ends with (`budgetExhaustedWords("customer_source_held")`). */
export const CUSTOMER_SOURCE_HELD_WORDS = `Stopped: a${CUSTOMER_SOURCE_HELD_CAUSE.slice(1)}`;
