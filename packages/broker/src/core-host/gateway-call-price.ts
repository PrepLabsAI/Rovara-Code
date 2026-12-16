import { RunPriceSchema, type RunPrice } from "@agentx/contracts";

/** Conservative micro-dollar bound using the authorized rates and actual serialized Messages bytes. */
export function gatewayCallUsd(price: RunPrice | undefined, call: { system: string; user: string; maxOutputTokens: number; /** BV9: the most input tokens the call's pictures can cost (priced at the widest input rate, not by their bytes). */ imageTokens?: number }): number | undefined {
  const parsed = RunPriceSchema.safeParse(price);
  if (!parsed.success || !Number.isSafeInteger(call.maxOutputTokens) || call.maxOutputTokens < 1) return undefined;
  const p = parsed.data;
  const bytes = Buffer.byteLength(JSON.stringify({ model: p.model, max_tokens: call.maxOutputTokens, system: call.system, messages: [{ role: "user", content: call.user }] }));
  const images = call.imageTokens ?? 0;
  if (!Number.isSafeInteger(images) || images < 0) return undefined;
  const micros = Math.ceil((bytes + 256 + images) * Math.max(p.inputUsdPerMillion, p.cacheWriteUsdPerMillion, p.cacheReadUsdPerMillion) + call.maxOutputTokens * p.outputUsdPerMillion);
  return Number.isSafeInteger(micros) && micros > 0 ? micros / 1_000_000 : undefined;
}
