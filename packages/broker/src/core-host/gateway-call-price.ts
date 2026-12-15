import { RunPriceSchema, type RunPrice } from "@agentx/contracts";

/** Conservative micro-dollar bound using the authorized rates and actual serialized Messages bytes. */
export function gatewayCallUsd(price: RunPrice | undefined, call: { system: string; user: string; extraTokens?: number; maxOutputTokens: number }): number | undefined {
  const parsed = RunPriceSchema.safeParse(price);
  if (!parsed.success || !Number.isSafeInteger(call.maxOutputTokens) || call.maxOutputTokens < 1) return undefined;
  const p = parsed.data;
  const bytes = Buffer.byteLength(JSON.stringify({ model: p.model, max_tokens: call.maxOutputTokens, system: call.system, messages: [{ role: "user", content: call.user }] }));
  const inputTokens = bytes + 256 + (call.extraTokens ?? 0);
  // The recording wire has no cache-write controls. Use the signed base band only when the entire
  // text and media bound fits it. Ordinary text calls retain the original pooled estimate.
  const recording = call.extraTokens !== undefined && call.extraTokens > 0;
  const rates = recording && p.baseBand && inputTokens <= p.baseBand.upToInputTokens ? p.baseBand : p;
  const inputRate = Math.max(rates.inputUsdPerMillion, rates.cacheReadUsdPerMillion, recording ? 0 : rates.cacheWriteUsdPerMillion);
  const micros = Math.ceil(inputTokens * inputRate + call.maxOutputTokens * rates.outputUsdPerMillion);
  return Number.isSafeInteger(micros) && micros > 0 ? micros / 1_000_000 : undefined;
}
