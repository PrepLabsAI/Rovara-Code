// Every model a closed maker sells today, priced, whether or not a company can reach it (owner decision, 2026-12-07): the setup's proposal measures its 60% and 50% lines on the maker's FULL list and then takes the
// nearest model the company can reach (`proposeSlots` `reference`). So a company that cannot reach Fable still gets Opus + Sonnet, like everyone on Anthropic. The prices are the installed model catalog's list prices
// (the one table every price in the broker reads, `core/cost/price-table.ts`); a model the catalog does not carry yet is priced from its maker's published list. A model that cannot be priced is left out, never guessed.
import { agentModelIdentity, type ModelIdentifier, type SlotCandidate } from "@agentx/contracts";
import { listPricesPerMillion } from "@agentx/model-runtime/catalog";

/**
 * The models each closed maker sells now, dearest first (the gateway's own seeds: offered-models.ts ANTHROPIC_KEY_AGENT_MODELS and OPENAI_KEY_AGENT_MODELS). Not a rule about names: the proposal reads the prices of these
 * and nothing else about them. A maker's new model is one more row here (a test holds every row priced).
 */
export const MAKER_REFERENCE_MODELS: readonly string[] = Object.freeze([
  "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
  "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna",
]);

/** Published list prices (USD per million tokens) of models the installed catalog does not list yet: OpenAI's pricing page, 2026-12-07 (Sol $2 in / $10 out, Astra $8 / $40); cache prices at the catalog's own ratios for the same family. */
const NOT_IN_CATALOG: Readonly<Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>> = Object.freeze({
  "gpt-6.2-sol": Object.freeze({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }),
  "gpt-6.2-astra": Object.freeze({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }),
});

/** A model's list price, all four rates: the installed catalog's, else the maker's published list for a model the catalog does not carry yet. */
export function referencePriceOf(model: ModelIdentifier): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
  return listPricesPerMillion(model) ?? NOT_IN_CATALOG[model.modelId];
}

/** The maker reference list: each model with its list price. */
export function makerReference(priceOf: typeof referencePriceOf = referencePriceOf): SlotCandidate[] {
  const found: SlotCandidate[] = [];
  for (const name of MAKER_REFERENCE_MODELS) {
    const model = agentModelIdentity(name);
    const price = priceOf(model);
    if (price !== undefined) found.push({ model, priceUsdPerMillion: price });
  }
  return found;
}
