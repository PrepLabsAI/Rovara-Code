import { openRouterPolicyOf, type OpenRouterRows } from "./openrouter-policy.js";
import type { RunPrice, TaskClaims } from "./model-gateway-token.js";
import type { ResolvedPrice } from "./price.js";
import { completePrice } from "./price-tiers.js";
import type { ChargeSource } from "./charge-producer.js";

/** Why a signed run price does not fit the admitted account and tariff: a fixed word per check (logged on a refusal; never sent to the client). */
export type RunPriceDenial = "company_mismatch" | "model_mismatch" | "token_expired" | "provider_mismatch" | "source_mismatch" | "connection_changed" | "tariff_snapshot_changed" | "price_operator_review" | "price_estimated" | "price_version_changed" | "rate_above_ceiling";

/** The first check that fails, or undefined when the admitted account and effective tariff fit the signed authorization. */
export function runPriceDenial(claims: TaskClaims, provider: string, model: string, source: ChargeSource | undefined, price: ResolvedPrice, now: number, rows?: OpenRouterRows, unpriced = false): RunPriceDenial | undefined {
  return runPriceDenials(claims, provider, model, source, price, now, rows, unpriced)[0];
}

/**
 * Every check that fails, in the order `runPriceDenial` tries them (D7: a price check is only logged, so one that fails must not hide a later one that still refuses: the account and source checks). Empty when the
 * admitted account and effective tariff fit the signed authorization.
 */
export function runPriceDenials(claims: TaskClaims, provider: string, model: string, source: ChargeSource | undefined, price: ResolvedPrice, now: number, rows?: OpenRouterRows, unpriced = false): RunPriceDenial[] {
  const grant: RunPrice | undefined = claims.runPrice;
  if (grant === undefined) return []; // Existing laptop and ordinary task tokens.
  return [...accountDenials(claims, grant, provider, model, source, now), ...tariffDenials(grant, provider, model, price, rows, unpriced)];
}

const failed = (checks: ReadonlyArray<readonly [boolean, RunPriceDenial]>): RunPriceDenial[] => checks.filter(([fails]) => fails).map(([, reason]) => reason);

/** Who may spend, on what: the signed authorization names this company, model, provider, source and connection. */
function accountDenials(claims: TaskClaims, grant: RunPrice, provider: string, model: string, source: ChargeSource | undefined, now: number): RunPriceDenial[] {
  return failed([
    [grant.companyId !== claims.cid, "company_mismatch"],
    [claims.mdl.length !== 1 || grant.model !== claims.mdl[0] || grant.catalogModel !== model, "model_mismatch"],
    [grant.expiresAt <= now, "token_expired"],
    [grant.provider !== provider || source?.source.provider !== provider, "provider_mismatch"],
    [source === undefined || grant.sourceId !== source.source.id, "source_mismatch"],
    [source !== undefined && grant.connectionRevision !== source.source.connectionRevision, "connection_changed"],
  ]);
}

/** What it costs: the tariff row and the effective rates against the signed ceilings. */
function tariffDenials(grant: RunPrice, provider: string, model: string, price: ResolvedPrice, rows: OpenRouterRows | undefined, unpriced: boolean): RunPriceDenial[] {
  const completed = completePrice(price);
  return failed([
    // The model's own row of the live list: a daily refresh interrupts a run only when THIS model's row changed.
    [provider === "openrouter" && openRouterPolicyOf(rows, model)?.hash !== grant.snapshotHash, "tariff_snapshot_changed"],
    [price.operatorReview === true, "price_operator_review"],
    // A free or unknown-price OpenRouter model is an estimate by nature: it has no price to hold and settles at what OpenRouter reports (`unpriced`).
    [price.estimated && !price.knownTokenPrice && !unpriced, "price_estimated"],
    [price.priceVersion !== grant.snapshotVersion, "price_version_changed"],
    [aboveCeiling(grant, completed) || aboveBand(grant, completed), "rate_above_ceiling"],
  ]);
}

const tiersOf = (completed: ReturnType<typeof completePrice>) => [completed, ...(completed.longContext ?? []).map((tier) => ({ ...completed, ...tier }))];

/** Some band of the effective price is dearer than the signed ceilings. */
function aboveCeiling(grant: RunPrice, completed: ReturnType<typeof completePrice>): boolean {
  return !tiersOf(completed).every((r) =>
    r.inputMicrosPerMTok / 1_000_000 <= grant.inputUsdPerMillion && r.outputMicrosPerMTok / 1_000_000 <= grant.outputUsdPerMillion &&
    r.cacheReadMicrosPerMTok! / 1_000_000 <= grant.cacheReadUsdPerMillion &&
    Math.max(r.cacheWrite5mMicrosPerMTok!, r.cacheWrite1hMicrosPerMTok!) / 1_000_000 <= grant.cacheWriteUsdPerMillion);
}

/** PRICE-BANDS: a signed base band is what the run counts its spend at below its threshold, so the real base rates must not be above it, and no long-context band may start below its limit (a call between would be charged the long rates and counted at the base). */
function aboveBand(grant: RunPrice, completed: ReturnType<typeof completePrice>): boolean {
  const band = grant.baseBand;
  if (band === undefined) return false;
  const lowest = Math.min(Infinity, ...(completed.longContext ?? []).map((tier) => tier.aboveTokens));
  return completed.inputMicrosPerMTok / 1_000_000 > band.inputUsdPerMillion || completed.outputMicrosPerMTok / 1_000_000 > band.outputUsdPerMillion
    || completed.cacheReadMicrosPerMTok! / 1_000_000 > band.cacheReadUsdPerMillion
    || Math.max(completed.cacheWrite5mMicrosPerMTok!, completed.cacheWrite1hMicrosPerMTok!) / 1_000_000 > band.cacheWriteUsdPerMillion
    || lowest < band.upToInputTokens;
}

/** The admitted account and effective tariff must fit the signed authorization. */
export function runPriceAllows(claims: TaskClaims, provider: string, model: string, source: ChargeSource | undefined, price: ResolvedPrice, now: number, rows?: OpenRouterRows, unpriced = false): boolean {
  return runPriceDenial(claims, provider, model, source, price, now, rows, unpriced) === undefined;
}
