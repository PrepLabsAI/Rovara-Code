// PRICE CHANGE (pricing review 2026-12-02, owner rule "customer pays"): rates AWS is KNOWN to bill that the gateway's price feeds state lower. The feeds are the AWS price list and LiteLLM's table; AWS's list
// does not carry every Bedrock model, and for those LiteLLM's row is what the gateway charged. A floor here is applied on top of the feed (never lowering it): the charged rate is the larger of the feed's and the
// floor's, so a feed row that is later corrected upward wins, and one that stays low cannot under-charge. Only the components named are raised; the cache and long-context rates stay as the feed states them,
// except that a long-context rate is never left below the raised base rate.
//
// zai.glm-5 on Bedrock, input: the feed said $1.00 per million input (LiteLLM's `bedrock/us-east-1/zai.glm-5` and `bedrock/us-west-2/zai.glm-5` rows; AWS's own price list has no row for the model). AWS billed $1.20 per
// million input: Cost Explorer usage cost divided by usage quantity for the Bedrock GLM-5 usage type, 2026-11-18 to 2026-12-01, the same $1.20 every day in the production account (us-east-1) and the beta account,
// with CloudWatch AWS/Bedrock token counts equal to the gateway's to the token (BEDROCK-GAP-1202). Output was $3.20 on both sides. LiteLLM's rows for the other regions of the same model say $1.20.
import type { PriceKind } from "./price.js";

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
