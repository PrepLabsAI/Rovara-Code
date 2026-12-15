import type { AnswerModelTurn } from "../core/answers/ports.js";
import { RECORDING_ANSWERS_MODEL as ASTRA } from "@agentx/contracts";
export { ASTRA };
export const RECORDING_PATH = "/v1/answers/openai/recording";

type Turn = Pick<AnswerModelTurn, "system" | "transcript" | "maxOutputTokens" | "recording">;
export function requestBody(model: string, input: Turn): string {
  const clip = input.recording;
  if (model === ASTRA) {
    if (clip === undefined) throw new Error("Recording required");
    return JSON.stringify({ model, system: input.system, transcript: input.transcript, maxTokens: input.maxOutputTokens,
      frames: clip.frames.map(f => f.jpeg), ...(clip.pcm === undefined ? {} : { pcm: clip.pcm }) });
  }
  if (clip?.pcm !== undefined) throw new Error("This model accepts stills only");
  const content = clip === undefined ? input.transcript : [{ type: "text", text: input.transcript },
    ...clip.frames.map(f => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: f.jpeg } }))];
  return JSON.stringify({ model, max_tokens: Math.min(input.maxOutputTokens, 8192), system: input.system, messages: [{ role: "user", content }] });
}

export function astraBlocks(body: unknown): unknown {
  if (typeof body !== "object" || body === null) return undefined;
  const { status, output } = body as { status?: unknown; output?: unknown };
  if (status !== "completed" || !Array.isArray(output)) return undefined;
  const messages = (output as { type?: string; content?: unknown }[]).filter(m => m?.type === "message");
  if (messages.length !== 1 || !Array.isArray(messages[0]?.content)) return undefined;
  const parts = messages[0].content as { type?: string; text?: unknown }[];
  if (!parts.length || parts.some(p => p?.type !== "output_text" || typeof p.text !== "string")) return undefined;
  return parts.map(p => ({ type: "text", text: p.text }));
}
