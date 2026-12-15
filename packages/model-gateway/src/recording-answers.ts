// This route is specific to the signed answers purpose. No provider URLs, arbitrary files, tools or stored state.
// Reuse the Responses guard for every text/image part. Only this adapter can add audio, from fixed-rate PCM.
import { RECORDING_ANSWERS_MODEL as RECORDING_MODEL } from "@preplabsai/rovara-gateway-client/rovara-ai-models";
import { type GuardFailure, type ModelLimitsSource } from "./guard.js";
import { headersOk, jsonBody } from "./learning-openai.js";
import { guardOpenAiResponses } from "./product-openai.js";
import type { RouteCall } from "./server.js";

const invalid: GuardFailure = { ok: false, status: 400, code: "invalid_request", message: "Recording not allowed" };
const allowed = new Set(["system", "transcript", "frames", "pcm", "model", "maxTokens"]);
export { RECORDING_MODEL };
const rate = 16_000;
function wave(pcm: unknown): { url: string; tokens: number } | undefined {
  if (typeof pcm !== "string" || pcm.length > 1_920_000 || pcm.length < 216 || pcm.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(pcm, "base64");
  if (bytes.length % 2 || bytes.toString("base64") !== pcm || bytes.length > rate * 2 * 45) return undefined;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(bytes.length + 36, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(bytes.length, 40);
  // OpenAI audio understanding bills 20 input tokens/s. Round up and include extra framing headroom.
  return { url: Buffer.concat([header, bytes]).toString("base64"), tokens: Math.ceil(bytes.length / (rate * 2)) * 24 + 256 };
}

export function guardRecording(bytes: Buffer, headers: Readonly<Record<string, string | undefined>>, limits: ModelLimitsSource): RouteCall | GuardFailure {
  if (bytes.length > 2_650_000 || !headersOk(headers)) return invalid;
  const data = jsonBody(bytes);
  if (!data || Object.keys(data).some(k => !allowed.has(k)) || data.model !== RECORDING_MODEL ||
      typeof data.system !== "string" || data.system.length > 3000 || typeof data.transcript !== "string" || data.transcript.length > 12000 ||
      data.maxTokens !== 1800 || !Array.isArray(data.frames) || data.frames.length < 1 || data.frames.length > 4 ||
      data.frames.some((image: unknown) => typeof image !== "string" || image.length > 150000 || !image.startsWith("/9j/"))) return invalid;
  const audio = wave(data.pcm);
  if (audio === undefined && data.pcm !== undefined) return invalid;
  const content: unknown[] = [{ type: "input_text", text: data.transcript }];
  for (const jpeg of data.frames as string[]) content.push({ type: "input_image", image_url: "data:image/jpeg;base64," + jpeg });
  const request = { model: data.model, instructions: data.system, input: [{ role: "user", content }], store: false,
    max_output_tokens: data.maxTokens, reasoning: { effort: "low" }, text: { format: { type: "json_object" } } };
  // This path has a fixed output ceiling even before model discovery reports one. The gateway still requires an exact price and a hold.
  const checked = guardOpenAiResponses(Buffer.from(JSON.stringify(request)), headers, {
    maxOutputTokens: (provider, model) => {
      const limit = limits.maxOutputTokens(provider, model);
      return limit === undefined ? 1800 : limit;
    },
  });
  if (!checked.ok || audio === undefined) return checked;
  if (!checked.images) return invalid;
  content.push({ type: "input_audio", audio_url: "data:audio/wav;base64," + audio.url });
  return { ...checked, bytes: Buffer.from(JSON.stringify(request)), images: {
    dataBytes: checked.images.dataBytes + audio.url.length, tokens: checked.images.tokens + audio.tokens,
  } };
}
