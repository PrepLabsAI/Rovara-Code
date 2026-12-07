// Every model a closed maker sells today, priced, whether or not a company can reach it (owner decision, 2026-12-07): the setup's proposal measures its 60% and 50% lines on the maker's FULL list and then takes the
// nearest model the company can reach (`proposeSlots` `reference`). So a company that cannot reach Fable still gets Opus + Sonnet, like everyone on Anthropic. The prices are the installed model catalog's list prices
// (the one table every price in the broker reads, `core/cost/price-table.ts`); a model the catalog does not carry yet is priced from its maker's published list. A model that cannot be priced is left out, never guessed.
import { agentModelIdentity, type ModelIdentifier, type SlotCandidate } from "@agentx/contracts";
import { listPricesPerMillion } from "@agentx/model-runtime/catalog";
import { MAKER_REFERENCE_MODELS, NOT_IN_CATALOG } from "./maker-reference-data.js";

export { MAKER_REFERENCE_MODELS };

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
