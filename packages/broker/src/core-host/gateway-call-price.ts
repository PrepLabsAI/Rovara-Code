import { RunPriceSchema, type RunPrice } from "@agentx/contracts";

/** BV9: a picture sent inline with a call, as the price reads it: its media type (in the body) and the most input tokens it can cost (`visionPictureTokens`, the gateway's own header bound). Its base64 data is not priced by its bytes. */
export interface PricedPicture { mediaType: string; tokens: number }

/**
 * Conservative micro-dollar bound using the authorized rates and actual serialized Messages bytes. With pictures (BV9) the body is priced as the gateway prices it (model-gateway server.ts `inputBytes`): the body's bytes less
 * each picture's base64 data, plus each picture's token bound. The image blocks' own JSON (type, source, media type) is counted, so a call with pictures is never priced under what the gateway holds for it.
 */
export function gatewayCallUsd(price: RunPrice | undefined, call: { system: string; user: string; maxOutputTokens: number; images?: readonly PricedPicture[] | undefined; /** OP 1228: the `output_config` the request carries (a reply format): its bytes are in the body the gateway holds, so they are in the price. */ outputConfig?: unknown }): number | undefined {
  const parsed = RunPriceSchema.safeParse(price);
  if (!parsed.success || !Number.isSafeInteger(call.maxOutputTokens) || call.maxOutputTokens < 1) return undefined;
  const p = parsed.data;
  const images = call.images ?? [];
  if (images.some((image) => !Number.isSafeInteger(image.tokens) || image.tokens < 0)) return undefined;
  const content = images.length === 0 ? call.user : [...images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: "" } })), { type: "text", text: call.user }];
  const bytes = Buffer.byteLength(JSON.stringify({ model: p.model, max_tokens: call.maxOutputTokens, system: call.system, messages: [{ role: "user", content }], ...(call.outputConfig === undefined ? {} : { output_config: call.outputConfig }) }));
  const imageTokens = images.reduce((sum, image) => sum + image.tokens, 0);
  const micros = Math.ceil((bytes + 256 + imageTokens) * Math.max(p.inputUsdPerMillion, p.cacheWriteUsdPerMillion, p.cacheReadUsdPerMillion) + call.maxOutputTokens * p.outputUsdPerMillion);
  return Number.isSafeInteger(micros) && micros > 0 ? micros / 1_000_000 : undefined;
}
