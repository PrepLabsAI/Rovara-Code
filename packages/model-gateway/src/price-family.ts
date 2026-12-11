import { maxEffectivePrice } from "./price-tiers.js";
import { normalizedModel } from "./price-identity.js";
import type { Price, PriceKind } from "./price.js";
import type { EffectiveIdentity } from "./price-snapshot.js";

/**
 * The family a model belongs to (D7, "charge the family's highest known rate"): its price identity with every segment that carries a digit dropped, so the
 * versions, sizes and dates of one line of models fold together (a maker's `line-2-5` and `line-3` are both `line`). Undefined when nothing is left to name a
 * family by, so a model is never put in a family of everything.
 */
export function familyOf(provider: string, model: string): string | undefined {
  const parts = normalizedModel(provider, model).split("-").filter((part) => part !== "" && !/\d/u.test(part));
  return parts.length === 0 ? undefined : parts.join("-");
}

/**
 * The dearest price the family's KNOWN rows state (a row some source stated whole: not an estimate, not held for review), pooled per rate and per context band, or
 * undefined when the family has none. The model's own row counts when it is known (it is then the family's, and nothing is guessed for it).
 */
export function familyHighest(identities: Iterable<EffectiveIdentity>, provider: string, model: string, kind: PriceKind): Price | undefined {
  const family = familyOf(provider, model);
  if (family === undefined) return undefined;
  let highest: Price | undefined;
  for (const e of identities) {
    if (e.provider !== provider || e.estimated || e.operatorReview === true || e.knownTokenPrice !== true || (e.kind !== undefined && e.kind !== kind) || familyOf(e.provider, e.model) !== family) continue;
    const price = e.tokenPrice ?? e;
    highest = highest === undefined ? maxEffectivePrice(price, price) : maxEffectivePrice(highest, price);
  }
  return highest;
}
