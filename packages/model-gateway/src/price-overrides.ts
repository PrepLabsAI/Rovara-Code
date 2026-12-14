import { RECORDING_ANSWERS_MODEL } from "@preplabsai/rovara-gateway-client/rovara-ai-models";
import { record } from "./model-gateway-token.js";
import { priceDate } from "./price-classify.js";
import { DAY_MS, MAX_OVERRIDES, OVERRIDE_MAX_DAYS } from "./price-constants.js";
import { validEntry, type PriceEntry } from "./price-snapshot.js";
/**
 * No operator-entered prices; reviewed, expiring gaps only. A row applies only while the price feeds (LiteLLM, the AWS list) carry no row for the model: once a feed does, the row is redundant and the feed wins.
 * OpenAI's GPT-6 models for a company's own OpenAI key (2026-12-06), from OpenAI's official pricing page https://developers.openai.com/api/docs/pricing (standard tier, per million tokens, requests up to 272K input tokens):
 *   gpt-6.2-sol   $2.00 in / $10.00 out (cached input $0.10)     gpt-6.2-astra   $8.00 / $40.00 (cached $0.40)     gpt-6.1-terra   $1.00 / $5.00 (cached $0.05)     gpt-6-luna   $0.10 / $0.50 (cached $0.01)
 * OpenAI doubles input and cache rates above 272K input tokens and charges 1.5 times the output rate for the whole request (the pricing page); the feeds' rows carry those tiers, a gap row does not, so renew
 * or drop each row once a feed has the model (the redundant count in the price health says so).
 * Exception, OpenAI's GPT-6 models on their US Bedrock inference profiles (PROFILE_PRICED_BEDROCK_IDS, price-index.ts): the US profile costs 10% more than the Global one, so a feed row can be the cheaper Global
 * rate by mistake. Their rows below are FLOORS, never gap rows: the price is the dearer of the feed's exact-id row and the row here, on every rate (input, output, cache read, the one 30-minute cache write), and they
 * price nothing when the feed has no exact-id row. From the AWS Marketplace offers read 2026-12-07 (US profile, standard tier, per million tokens), equal to the broker's GATEWAY_OFFERED_EXTRA_PRICES (catalog.ts):
 *   us.openai.gpt-6.1-terra  $1.10 in / $5.50 out / cache read $0.055 / cache write $1.375     us.openai.gpt-6.2-sol  $2.20 / $11.00 / $0.11 / $2.75     us.openai.gpt-6-luna  $0.11 / $0.55 / $0.011 / $0.1375
 * (cache read is 5% of input for Terra and Sol and 10% for Luna, and the one cache write is 1.25 times input, as the pages state for each.)
 */
export const PRICE_OVERRIDES: readonly unknown[] = [
  { provider: "openai", model: "gpt-6.2-sol", kind: "chat", verifiedOn: "2026-12-06", expiresOn: "2027-03-04", reason: "OpenAI pricing page 2026-12-06: gpt-6.2-sol $2 in / $10 out per million (https://developers.openai.com/api/docs/pricing); gap until a price feed carries it", rates: { inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 10_000_000 } },
  { provider: "openai", model: RECORDING_ANSWERS_MODEL, kind: "chat", verifiedOn: "2026-12-13", expiresOn: "2027-03-04", reason: `OpenAI pricing page 2026-12-13: ${RECORDING_ANSWERS_MODEL} $8 in / $40 out per million (https://developers.openai.com/api/docs/pricing); gap until a price feed carries it`, rates: { inputMicrosPerMTok: 8_000_000, outputMicrosPerMTok: 40_000_000 } },
  { provider: "openai", model: "gpt-6.2-astra", kind: "chat", verifiedOn: "2026-12-07", expiresOn: "2027-03-04", reason: "OpenAI pricing page 2026-12-07: gpt-6.2-astra $8 in / $40 out per million (https://developers.openai.com/api/docs/pricing); gap until a price feed carries it", rates: { inputMicrosPerMTok: 8_000_000, outputMicrosPerMTok: 40_000_000 } },
  { provider: "openai", model: "gpt-6.1-terra", kind: "chat", verifiedOn: "2026-12-06", expiresOn: "2027-03-04", reason: "OpenAI pricing page 2026-12-06: gpt-6.1-terra $1 in / $5 out per million (https://developers.openai.com/api/docs/pricing); gap until a price feed carries it", rates: { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 5_000_000 } },
  { provider: "openai", model: "gpt-6-luna", kind: "chat", verifiedOn: "2026-12-06", expiresOn: "2027-03-04", reason: "OpenAI pricing page 2026-12-06: gpt-6-luna $0.10 in / $0.50 out per million (https://developers.openai.com/api/docs/pricing); gap until a price feed carries it", rates: { inputMicrosPerMTok: 100_000, outputMicrosPerMTok: 500_000 } },
  ...([
    ["us.openai.gpt-6.1-terra", "GPT 6.1 Terra", 1_100_000, 5_500_000, 55_000, 1_375_000],
    ["us.openai.gpt-6.2-sol", "GPT 6.2 Sol", 2_200_000, 11_000_000, 110_000, 2_750_000],
    ["us.openai.gpt-6-luna", "GPT 6 Luna", 110_000, 550_000, 11_000, 137_500],
  ] as const).map(([model, name, input, output, cacheRead, cacheWrite]) => ({
    provider: "bedrock", model, kind: "chat", verifiedOn: "2026-12-07", expiresOn: "2027-03-04",
    reason: `AWS Marketplace offer 2026-12-07: ${name} on the US inference profile, standard tier, per million tokens; a floor under the feed's exact-id row (the US profile is 10% dearer than Global), not a gap row`,
    rates: { inputMicrosPerMTok: input, outputMicrosPerMTok: output, cacheReadMicrosPerMTok: cacheRead, cacheWrite5mMicrosPerMTok: cacheWrite },
  })),
];
export function validOverrides(value: unknown, now: number): Array<PriceEntry & { verifiedAt: number; expiresAt: number }> {
  if (!Array.isArray(value) || value.length > MAX_OVERRIDES || !Number.isSafeInteger(now) || now < 0) return [];
  const entries: Array<PriceEntry & { verifiedAt: number; expiresAt: number }> = [];
  for (const candidate of value as unknown[]) {
    const v = record(candidate); if (v === undefined) continue;
    const verified = priceDate(v.verifiedOn); const expires = priceDate(v.expiresOn); const rates = record(v.rates);
    if (verified === undefined || expires === undefined || verified > now || expires <= now || expires <= verified || expires - verified > OVERRIDE_MAX_DAYS * DAY_MS || typeof v.reason !== "string" || v.reason.length === 0 || v.reason.length > 512 || rates === undefined) continue;
    // Cache rates are carried only when the row states them (a gap row states input and output alone); validEntry checks every one.
    const cache = Object.fromEntries(["cacheReadMicrosPerMTok", "cacheWrite5mMicrosPerMTok", "cacheWrite1hMicrosPerMTok", "cacheWriteMicrosPerMTok"].filter((k) => rates[k] !== undefined).map((k) => [k, rates[k]]));
    const e = { provider: v.provider, model: v.model, kind: v.kind, inputMicrosPerMTok: rates.inputMicrosPerMTok, outputMicrosPerMTok: rates.outputMicrosPerMTok, ...cache };
    if (validEntry(e)) entries.push({ ...e, verifiedAt: verified, expiresAt: expires });
  }
  return entries;
}
