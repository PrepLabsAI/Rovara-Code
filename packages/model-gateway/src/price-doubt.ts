import { unknownModelRate } from "@preplabsai/rovara-gateway-client/pricing";
import { completePrice, maxEffectivePrice } from "./price-tiers.js";
import type { RunPriceRefusedReason } from "./server.js";
import { validPrice, type ConservativeRow, type PriceKind, type PriceSource, type ResolvedPrice } from "./price.js";

/**
 * D7 (owner 2026-12-10): price doubt never refuses a call. A run-price check that fails because a price is unknown, derived, estimated, expired, changed or above the signed ceiling is LOGGED and the call is charged at the
 * conservative price (`conservativePrice`), under the task's hard stop on actual spend. What still refuses is no price doubt: the signed authorization naming another company, model, provider, source or connection (who may
 * spend, and on what), the ledger that cannot record the call (`receipts_unavailable`, `settlement_unavailable`), a request whose size cannot be bounded (`input_unbounded`, `media_unsupported`, `image_unbounded`), and a
 * route that needs a signed price and has none (`signed_price_missing`).
 *
 * An ALLOW-LIST: every reason is classified here (the record is exhaustive over `RunPriceRefusedReason`, so a new reason does not compile until someone decides), and a reason that is not on the list of price doubt refuses.
 * The reasons themselves stay the logged words of `RunPriceRefusedReason` (server.ts): add, never rename.
 */
const REASON_KIND: Record<RunPriceRefusedReason, "doubt" | "refuses"> = {
  token_expired: "doubt", tariff_snapshot_changed: "doubt", price_operator_review: "doubt", price_estimated: "doubt", price_version_changed: "doubt", rate_above_ceiling: "doubt",
  rovara_signed_price_missing: "doubt", price_usage_estimated: "doubt", price_basis_missing: "doubt", snapshot_mismatch: "doubt", snapshot_version_mismatch: "doubt", cache_write_price_unknown: "doubt",
  company_mismatch: "refuses", model_mismatch: "refuses", provider_mismatch: "refuses", source_mismatch: "refuses", connection_changed: "refuses",
  receipts_unavailable: "refuses", settlement_unavailable: "refuses", input_unbounded: "refuses", media_unsupported: "refuses", image_unbounded: "refuses", signed_price_missing: "refuses",
};
/** The reasons that are price doubt (logged, charged conservatively). */
export const PRICE_DOUBT_REASONS: ReadonlySet<string> = new Set(Object.entries(REASON_KIND).filter(([, kind]) => kind === "doubt").map(([reason]) => reason));
/** The reasons that still refuse (the complement, for the record and the tests). */
export const STILL_REFUSED_REASONS: ReadonlySet<string> = new Set(Object.entries(REASON_KIND).filter(([, kind]) => kind === "refuses").map(([reason]) => reason));
/** Whether a run-price check's reason is price doubt (logged, charged conservatively). Anything not on the allow-list refuses. */
export const isPriceDoubt = (reason: string): boolean => PRICE_DOUBT_REASONS.has(reason);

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
  if (found !== undefined && validPrice({ ...found.price, estimated: false }, Number.MAX_SAFE_INTEGER) && completePrice(found.price).operatorReview !== true) {
    // A model with no row of its own was already charged the provider's cautious maximum (x1.5, `lookupPrice`): the family's rate may be lower than that, and a doubt never charges LESS than before, so the dearer of the two per rate and band
    // is the charge. A price held for review saturated before (no usable rate), so only the found rate applies there.
    const charged = review ? found.price : maxEffectivePrice(price, found.price);
    return { price: { ...charged, estimated: true, ...(found.price.priceVersion === undefined ? {} : { priceVersion: found.price.priceVersion }) }, charge: found.basis };
  }
  if (!review) return { price };
  const rate = unknownModelRate(undefined, ceiling);
  return { price: { inputMicrosPerMTok: rate, outputMicrosPerMTok: rate, estimated: true, ...(price.priceVersion === undefined ? {} : { priceVersion: price.priceVersion }) }, charge: "flat_ceiling" };
}
