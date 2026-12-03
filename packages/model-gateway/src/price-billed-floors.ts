// PRICE CHANGE (pricing review 2026-12-02, owner rule "customer pays"): rates AWS is KNOWN to bill that the gateway's price feeds state lower. The feeds are the AWS price list and LiteLLM's table; AWS's list
// does not carry every Bedrock model, and for those LiteLLM's row is what the gateway charged. A floor here is applied on top of the feed (never lowering it): the charged rate is the larger of the feed's and the
// floor's, so a feed row that is later corrected upward wins, and one that stays low cannot under-charge. Only the components named are raised; the cache and long-context rates stay as the feed states them,
// except that a long-context rate is never left below the raised base rate.
//
// zai.glm-5 on Bedrock, input: the feed said $1.00 per million input (LiteLLM's `bedrock/us-east-1/zai.glm-5` and `bedrock/us-west-2/zai.glm-5` rows; AWS's own price list has no row for the model). AWS billed $1.20 per
// million input: Cost Explorer usage cost divided by usage quantity for the Bedrock GLM-5 usage type, 2026-11-18 to 2026-12-01, the same $1.20 every day in the production account (us-east-1) and the beta account,
// with CloudWatch AWS/Bedrock token counts equal to the gateway's to the token (BEDROCK-GAP-1202). Output was $3.20 on both sides. LiteLLM's rows for the other regions of the same model say $1.20.
// Checked 2026-12-02: AWS's public Bedrock pricing page (aws.amazon.com/bedrock/pricing, N. Virginia / Ohio / Oregon group) still lists GLM 5 at $1.00 in and $3.20 out, so the BILL is 1.2 times the page on input and equal on output.
// The floor follows the bill, not the page. The page's GLM 4.7 ($0.60 / $2.20) and GLM 4.7 Flash ($0.07 / $0.40) equal what the gateway charges; no floor is added for them because no bill of those models was seen
// (a 1.2 times uplift would be $0.72 / $2.64, which is what the page lists for several Asia Pacific and South America regions). Check Cost Explorer for the model before adding one.
import { identityKey } from "./price-identity.js";
import type { Price, PriceKind } from "./price.js";
import type { EffectiveIdentity } from "./price-snapshot.js";

export interface BilledRateFloor {
  provider: string;
  model: string;
  kind: PriceKind;
  inputMicrosPerMTok?: number;
  outputMicrosPerMTok?: number;
  /** Where the figure comes from, in words (kept so a later reader can re-check it). */
  source: string;
}

export const BILLED_RATE_FLOORS: readonly BilledRateFloor[] = [
  { provider: "bedrock", model: "zai.glm-5", kind: "chat", inputMicrosPerMTok: 1_200_000, outputMicrosPerMTok: 3_200_000, source: "AWS Bedrock billed rate for zai.glm-5 (Cost Explorer cost / quantity, us-east-1 and beta, 2026-11-18 to 2026-12-01): $1.20 input, $3.20 output per million tokens" },
];

/** The identity with its input and output rates at least the billed floor's (a copy; the stored identity is never changed), and any long-context rate kept at or above the raised base. The same object when nothing is lower. */
function raiseToBilled(held: EffectiveIdentity, floor: BilledRateFloor): EffectiveIdentity {
  const raise = (price: Price): Price => {
    const input = Math.max(price.inputMicrosPerMTok, floor.inputMicrosPerMTok ?? 0); const output = Math.max(price.outputMicrosPerMTok, floor.outputMicrosPerMTok ?? 0);
    if (input === price.inputMicrosPerMTok && output === price.outputMicrosPerMTok) return price;
    const longContext = price.longContext?.map((tier) => ({ ...tier, ...(tier.inputMicrosPerMTok === undefined ? {} : { inputMicrosPerMTok: Math.max(tier.inputMicrosPerMTok, input) }), ...(tier.outputMicrosPerMTok === undefined ? {} : { outputMicrosPerMTok: Math.max(tier.outputMicrosPerMTok, output) }) }));
    return { ...price, inputMicrosPerMTok: input, outputMicrosPerMTok: output, ...(longContext === undefined ? {} : { longContext }) };
  };
  const rates = raise(held); if (rates === held) return held;
  return { ...held, ...rates, ...(held.tokenPrice === undefined ? {} : { tokenPrice: raise(held.tokenPrice) }) };
}

/** Raises, in the price book's index, each identity a floor names (a model with no feed row, or an estimate, is left alone); `onRaised` is told of each new identity so the caller can keep its per-provider maxima. */
export function applyBilledFloors(index: Map<string, EffectiveIdentity>, onRaised: (raised: EffectiveIdentity) => void): void {
  for (const floor of BILLED_RATE_FLOORS) {
    const key = identityKey(floor.provider, floor.model); const held = index.get(key);
    if (held === undefined || held.estimated || (floor.kind !== held.kind && held.kind !== undefined)) continue;
    const raised = raiseToBilled(held, floor);
    if (raised === held) continue;
    index.set(key, raised); onRaised(raised);
  }
}
