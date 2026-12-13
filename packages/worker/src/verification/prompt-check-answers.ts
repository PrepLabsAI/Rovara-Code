// AI behaviour checks: what the model answered, read where Rovara sees it (the model helper's side of the bridge), never from what the app or its runner reports. The metered stage's `call` returns the events of one model call
// (a head, the body in chunks, a settle); this reads the answer text out of them for the wire shape the call used, and keeps one record per call. Nothing here reads a key or a token; the request's own text is never kept (only the
// model name and whether it carried a changed item, which the exec's ledger counts).
import { createHash } from "node:crypto";
import type { EvalMeterReservation, ModelEgressEvent, ModelEgressFamily, ModelEgressFrame } from "@agentx/contracts";
import { PROMPT_CHECK_LIMITS, productFamilyOf, readModelRequest } from "@agentx/contracts";

/**
 * One model call as the bridge saw it: the model the app asked for, the text of the answer (undefined when the answer could not be read), a digest of the request's bytes (never its text: only so the old and the new side's requests can be told
 * apart, the coverage guard's second half) and whether the request carried the case's frozen input (review 1213: an answer counts only when the call that gave it was asked the approved input, so a runner cannot judge a reply to another question).
 */
export interface CapturedCall { readonly model: string | undefined; readonly answer: string | undefined; readonly ok: boolean; readonly request?: string | undefined; readonly carriesInput?: boolean | undefined }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const first = (value: unknown): unknown => (Array.isArray(value) ? (value as unknown[])[0] : undefined);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);
const joined = (parts: readonly unknown[], pick: (part: Record<string, unknown>) => string | undefined): string | undefined => {
  const texts = parts.filter(isRecord).map(pick).filter((text): text is string => text !== undefined);
  return texts.length === 0 ? undefined : texts.join("");
};

/** The answer text of an OpenAI-compatible reply: a chat completion's message, or the Responses API's `output_text` or the text parts of its message items. */
function openAiAnswer(value: Record<string, unknown>): string | undefined {
  const choice = first(value["choices"]);
  if (isRecord(choice) && isRecord(choice["message"])) {
    const content = choice["message"]["content"];
    return typeof content === "string" ? content : Array.isArray(content) ? joined(content, (part) => textOf(part["text"])) : undefined;
  }
  // The Responses API: `output_text`, or the text parts of the message items.
  if (typeof value["output_text"] === "string") return value["output_text"];
  return Array.isArray(value["output"]) ? joined(value["output"].filter(isRecord).flatMap((item) => listOf(item["content"])), (part) => (part["type"] === "output_text" ? textOf(part["text"]) : undefined)) : undefined;
}

const geminiAnswer = (value: Record<string, unknown>): string | undefined => {
  const candidate = first(value["candidates"]);
  const parts = isRecord(candidate) && isRecord(candidate["content"]) && Array.isArray(candidate["content"]["parts"]) ? candidate["content"]["parts"] : undefined;
  return parts === undefined ? undefined : joined(parts, (part) => (part["thought"] === true ? undefined : textOf(part["text"])));
};

const bedrockAnswer = (value: Record<string, unknown>): string | undefined => {
  const message = isRecord(value["output"]) ? value["output"]["message"] : undefined;
  return isRecord(message) && Array.isArray(message["content"]) ? joined(message["content"], (part) => textOf(part["text"])) : undefined;
};

/** The answer text of one complete, non-streamed JSON reply of a wire shape; undefined when it is not one that carries text. */
export function answerOfJson(wire: ModelEgressFamily, value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  switch (wire) {
    case "openai_compatible": return openAiAnswer(value);
    case "anthropic_messages": return Array.isArray(value["content"]) ? joined(value["content"], (part) => (part["type"] === "text" ? textOf(part["text"]) : undefined)) : undefined;
    case "gemini": case "vertex": return geminiAnswer(value);
    case "bedrock": return bedrockAnswer(value);
    default: return undefined;
  }
}

/** The text one server-sent event adds to the answer, for a wire shape; undefined when it adds none. */
function streamPiece(wire: ModelEgressFamily, event: Record<string, unknown>): string | undefined {
  if (wire === "openai_compatible") {
    const choice = first(event["choices"]);
    const delta = isRecord(choice) && isRecord(choice["delta"]) ? textOf(choice["delta"]["content"]) : undefined;
    if (delta !== undefined) return delta;
    return event["type"] === "response.output_text.delta" && typeof event["delta"] === "string" ? event["delta"] : undefined;
  }
  if (wire === "anthropic_messages") return event["type"] === "content_block_delta" && isRecord(event["delta"]) && typeof event["delta"]["text"] === "string" ? event["delta"]["text"] : undefined;
  return answerOfJson(wire, event);
}

/** The JSON of one `data:` line of a server-sent events body; undefined for any other line, a blank or `[DONE]` one, or one that is not a JSON object. */
function eventOfLine(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith("data:")) return undefined;
  const data = line.slice(5).trim();
  if (data === "" || data === "[DONE]") return undefined;
  let event: unknown;
  try { event = JSON.parse(data); } catch { return undefined; }
  return isRecord(event) ? event : undefined;
}

/** The text of a streamed (server-sent events) reply: the text deltas of each wire shape, joined. Bedrock's binary event stream is not read. */
export function answerOfStream(wire: ModelEgressFamily, text: string): string | undefined {
  if (wire === "bedrock") return undefined;
  const pieces: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const event = eventOfLine(line);
    const piece = event === undefined ? undefined : streamPiece(wire, event);
    if (piece !== undefined) pieces.push(piece);
  }
  return pieces.length === 0 ? undefined : pieces.join("");
}

/** The body bytes of a call's events (the chunks, in order) and its head status; undefined when the call has no head. */
function bodyOf(events: readonly ModelEgressEvent[]): { status: number; bytes: Uint8Array; sse: boolean } | undefined {
  const head = events.find((event) => event.kind === "head");
  if (head === undefined || head.kind !== "head") return undefined;
  const chunks = events.flatMap((event) => (event.kind === "chunk" ? [event.bytes] : []));
  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  const type = head.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
  return { status: head.status, bytes, sse: /event-stream/iu.test(type) };
}

/** The answer text of one call's events for a row's wire shape, cut to the most a record keeps; undefined when the call failed or its answer is not text. */
export function answerOfEvents(row: string, events: readonly ModelEgressEvent[]): string | undefined {
  const wire = productFamilyOf(row)?.wire;
  const body = wire === undefined ? undefined : bodyOf(events);
  if (wire === undefined || body === undefined || body.status < 200 || body.status >= 300) return undefined;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(body.bytes); } catch { return undefined; }
  let answer: string | undefined;
  if (body.sse) answer = answerOfStream(wire, text);
  else { try { answer = answerOfJson(wire, JSON.parse(text) as unknown); } catch { answer = answerOfStream(wire, text); } }
  return answer === undefined ? undefined : answer.slice(0, PROMPT_CHECK_LIMITS.answerChars);
}

const flat = (text: string): string => text.replace(/\s+/gu, " ").trim().toLowerCase();
/** Every string leaf of a JSON request body, joined (bounded): what the model was asked, as text. */
function requestText(bytes: Uint8Array): string | undefined {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; } catch { return undefined; }
  const found: string[] = []; let size = 0;
  const walk = (node: unknown, depth: number): void => {
    if (depth > 12 || size > 2_000_000) return;
    if (typeof node === "string") { found.push(node); size += node.length; }
    else if (Array.isArray(node)) for (const item of node) walk(item, depth + 1);
    else if (isRecord(node)) for (const item of Object.values(node)) walk(item, depth + 1);
  };
  walk(value, 0);
  return found.join("\n");
}
/** Whether a request carries the case's input (whitespace and case folded; the app may wrap it in its own template). */
export function requestCarriesInput(bytes: Uint8Array, input: string): boolean {
  const text = requestText(bytes);
  return text !== undefined && flat(text).includes(flat(input));
}
/** The digest of a request's bytes (the coverage guard compares the old and the new side's sets; the bytes themselves are never kept). */
export const requestDigestOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * The stage's metered `call`, with every call recorded in `sink` (model asked for, answer text, the request's digest and whether it carried `input`). The wrapper returns the stage's own result unchanged, so counting, holds and refusals
 * are the stage's; a call that throws is recorded as a failed one and rethrown.
 */
export function capturingCall(call: EvalMeterReservation["call"], sink: CapturedCall[], input?: string): EvalMeterReservation["call"] {
  return async (frame: ModelEgressFrame) => {
    const read = readModelRequest(frame);
    const model = read.ok ? read.view.model : undefined;
    const request = requestDigestOf(frame.body);
    const carriesInput = input === undefined ? undefined : requestCarriesInput(frame.body, input);
    const seen = { model, request, ...(carriesInput === undefined ? {} : { carriesInput }) };
    try {
      const result = await call(frame);
      sink.push({ ...seen, answer: answerOfEvents(frame.row, result.events ?? []), ok: result.class === "ok" });
      return result;
    } catch (error) {
      sink.push({ ...seen, answer: undefined, ok: false });
      throw error;
    }
  };
}

/**
 * Splits one case's calls into its runs. A plain prompt makes one call per run, so the calls and the runs line up. Otherwise the runner's own count of the calls each run made is used, only when it adds up to the calls the bridge saw;
 * anything else cannot be told apart and is `undefined` (the case is "answer unreadable", never a guess). The runner can move a call from one run to another, but it cannot add, remove or change an answer: those are the bridge's.
 */
export function callsByRun(calls: readonly CapturedCall[], runs: number, reported: readonly (number | undefined)[]): CapturedCall[][] | undefined {
  if (calls.length === runs) return calls.map((call) => [call]);
  const counts = reported.length === runs && reported.every((count) => Number.isSafeInteger(count) && (count as number) >= 1 && (count as number) <= PROMPT_CHECK_LIMITS.callsPerRun) ? (reported as number[]) : undefined;
  if (counts === undefined || counts.reduce((sum, count) => sum + count, 0) !== calls.length) return undefined;
  const out: CapturedCall[][] = [];
  let at = 0;
  for (const count of counts) { out.push(calls.slice(at, at + count)); at += count; }
  return out;
}
