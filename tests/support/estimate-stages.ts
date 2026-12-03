// The install's stages as the estimate service reads them, all on one Claude Sonnet-priced model (the reference the default token profiles are calibrated at: pricing review PR 10).
import type { EstimateStages } from "../../packages/broker/src/core/cost/estimate-service.js";

export const SONNET_RATES = { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite: 3_750_000 } as const;
const av = <T>(value: T) => ({ state: "available" as const, value });
const un = { state: "unavailable" as const, reason: "not_measured" as const };

/** One stage on a named model at the given rates (default: Sonnet's). */
export const pricedStage = (modelId = "claude-sonnet-4-6", rates: EstimateStages[string]["rates"] = SONNET_RATES, provider = "anthropic"): EstimateStages[string] => ({ model: av({ provider, modelId }), source: un, price: un, rates });

/** Every model stage on one model at one set of rates. */
export const sonnetStages = (modelId = "claude-sonnet-4-6", rates: EstimateStages[string]["rates"] = SONNET_RATES, provider = "anthropic"): EstimateStages =>
  Object.fromEntries(["understand", "plan", "plan_check", "build", "code_review", "security_review", "pull_request"].map((stage) => [stage, pricedStage(modelId, rates, provider)]));
