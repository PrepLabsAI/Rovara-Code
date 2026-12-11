import { POLICY_FLAT_PRICED_MODELS } from "@preplabsai/rovara-gateway-client/rovara-ai-models";
// The models Anthropic prices at ONE rate across the whole context window (no long-context premium). Read only by price-tiers.ts (pricedFlat). The list is DERIVED from the model policy (a row whose price.status is
// flat, packages/contracts/src/release-model-register.ts, through the generated file in the shared client package): a model is one row there, never a line here.
//
// Source: Anthropic's pricing table (platform.claude.com/docs/en/about-claude/pricing, "Long context pricing"): Claude Opus 5.5 and Claude Sonnet 5.5 bill their standard
// rates across the full window; checked 2026-12-10. Neither price feed states this: the AWS offer has no `_long_ctx` row for them and LiteLLM has no `_above_<n>k_tokens`
// keys, so without this list `completePrice` invents a 2x band at 200k tokens (UNKNOWN_LONG_THRESHOLD) and a large cached call is refused as "cache_write_price_unknown".
// Claude Haiku 5.5 is NOT here: AWS states a real band for it (100k). Add a model only after Anthropic's table is checked for it; every other model keeps the derived band.
// Keyed by provider, then the identity name (`normalizedModel`: for Bedrock the id without its Region group, maker prefix, date and version).
export const FLAT_CONTEXT_PRICED_MODELS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["bedrock", new Set(POLICY_FLAT_PRICED_MODELS)],
  ["anthropic", new Set(POLICY_FLAT_PRICED_MODELS)],
]);
