import { unknownModelRate } from "@preplabsai/rovara-gateway-client/pricing";
import { completePrice } from "./price-tiers.js";
import { validPrice, type ConservativeRow, type PriceKind, type PriceSource, type ResolvedPrice } from "./price.js";

/**
 * D7 (owner 2026-12-10): price doubt never refuses a call. A run-price check that fails because a price is unknown, derived, estimated, expired, changed or above the signed ceiling is LOGGED and the call is charged at the
 * conservative price (`conservativePrice`), under the task's hard stop on actual spend. What still refuses is no price doubt: the signed authorization naming another company, model, provider, source or connection (who may
 * spend, and on what), the ledger that cannot record the call (`receipts_unavailable`, `settlement_unavailable`), and a request whose size cannot be bounded (`input_unbounded`, `media_unsupported`, `image_unbounded`).
 * A stable list: add, never rename. The reasons themselves stay the logged words of `RunPriceRefusedReason` (server.ts).
 */
export const STILL_REFUSED_REASONS: ReadonlySet<string> = new Set([
  "company_mismatch", "model_mismatch", "provider_mismatch", "source_mismatch", "connection_changed",
  "receipts_unavailable", "settlement_unavailable", "input_unbounded", "media_unsupported", "image_unbounded",
]);
/** Whether a run-price check's reason is price doubt (logged, charged conservatively) rather than a refusal that stands. */
export const isPriceDoubt = (reason: string): boolean => !STILL_REFUSED_REASONS.has(reason);

/** The first reason that still refuses, or undefined: every other reason in the list is price doubt. */
export const refusalIn = <T extends string>(reasons: readonly (T | undefined)[]): T | undefined => reasons.find((reason): reason is T => reason !== undefined && !isPriceDoubt(reason));

/** How a call whose price was in doubt is charged (logged with the reasons): the family's dearest known row, the provider's cautious maximum, the flat ceiling, or the call's own completed (derived) rates. */
export type DoubtCharge = "family_highest" | "provider_highest" | "flat_ceiling" | "completed_rates";

/**
 * The price a call is charged at when its own price is in doubt (never refused, D7). A price held for operator review (rates saturated, unreadable price) and a model nothing prices are replaced by the dearest KNOWN row of
 * the model's family (the source's `conservativeFor`), else the provider's cautious maximum, else (review only) the flat ceiling; always an estimate, so a correction follows when the model's own row is known. A price with
 * derived or uncertain rates (a band or cache-write rate the source never stated) is already completed upward by `completePrice` where it is counted (hold, settle), and stays as it is. OpenRouter models and a project's own
 * endpoint rates settle by their own rules and are never replaced.
 */
export async function conservativePrice(source: PriceSource | undefined, provider: string, model: string, kind: PriceKind, price: ResolvedPrice, ceiling: number | undefined, own: { endpoint: boolean }): Promise<{ price: ResolvedPrice; charge?: DoubtCharge }> {
  if (provider === "openrouter" || own.endpoint) return { price };
  const review = price.operatorReview === true;
  const unknown = price.estimated && price.knownTokenPrice !== true;
  if (!review && !unknown) return { price };
  let found: ConservativeRow | undefined;
  try { found = await source?.conservativeFor?.(provider, model, kind); } catch { found = undefined; }
  if (found !== undefined && validPrice({ ...found.price, estimated: false }, Number.MAX_SAFE_INTEGER) && completePrice(found.price).operatorReview !== true) return { price: { ...found.price, estimated: true }, charge: found.basis };
  if (!review) return { price };
  const rate = unknownModelRate(undefined, ceiling);
  return { price: { inputMicrosPerMTok: rate, outputMicrosPerMTok: rate, estimated: true, ...(price.priceVersion === undefined ? {} : { priceVersion: price.priceVersion }) }, charge: "flat_ceiling" };
}
