// OpenAI's Responses API as a dialect of the agent route's `openai` source (company's own OpenAI key). A few OpenAI models (gpt-5-codex)
// are served on `/v1/responses` ONLY and answer 404 on Chat Completions, so agent-openai.ts sends them here. Like its Chat Completions
// sibling this module:
//   - translates the checked Anthropic request (guard.ts) into a Responses request: `instructions` (system), `input` items (messages,
//     `function_call` and `function_call_output` for tool_use and tool_result), `tools`, `tool_choice`, `max_output_tokens`. Anything with no
//     faithful form (images, documents, thinking, server tools, strict tools, structured output, top_k, stop sequences) is refused as a
//     whole (free, before any hold), never guessed in part. `store: false`: OpenAI keeps nothing of the company's conversation;
//   - carries the model's reasoning across tool turns (OpenAI, function-calling guide: "any reasoning items returned in model responses with tool calls must also be passed back with
//     tool call outputs"; with `store: false` that means the item's `encrypted_content`). A reasoning item that comes back with its encrypted content becomes an Anthropic
//     `redacted_thinking` block whose `data` is the item exactly as OpenAI sent it (JSON); a `redacted_thinking` block in the history goes back as that same item, untouched (never
//     decoded, trimmed or rebuilt, and never logged), in the same place among the assistant turn's items. A reasoning item without encrypted content cannot be replayed statelessly and is dropped;
//   - translates the streamed (or whole) answer back into Anthropic SSE (or an Anthropic message) with the usage in Anthropic's fields, so
//     the money core's UsageCollector reads it as it reads the chat path's: the same counts (input minus cached, output, cached as cache reads);
//   - is total over untrusted data: a malformed, failed or incomplete answer throws (the call is then a broken stream: charged at its hold).
// The host and path are fixed in agent-openai.ts (OPENAI_RESPONSES_PATH); this module only builds and reads bodies.
import { record, whole } from "./model-gateway-token.js";
import { MAX_RESPONSE_BYTES } from "./provider.js";
import { OPENAI_AGENT_MODEL } from "@preplabsai/rovara-gateway-client/endpoint-connection";

type Json = Record<string, unknown>;
const text = (v: unknown): v is string => typeof v === "string";
const unreadable = () => new Error("unreadable answer");

/**
 * The OpenAI models the agent route sends to the Responses API. Responses is the route for the whole GPT-6 line (`gpt-6*`, by pattern) and for the models that exist ONLY there; Chat Completions is the
 * named exception, for the older models (gpt-5, gpt-4.1, and the rest).
 * Checked 2026-12-06, https://developers.openai.com/api/docs/guides/latest-model ("Using GPT-6.2", Migration quickstart): "GPT-6.2 Astra and GPT-6.2 Sol support Chat Completions, but tool calling
 * requires Responses." Model pages (developers.openai.com/api/docs/models): gpt-6.1-terra "tool calling requires the Responses API"; gpt-6-luna takes tools on Chat Completions only with
 * `reasoning_effort: none`. The agent route is all tool calls, so every GPT-6 model goes to Responses. The Responses-only older models (gpt-5-codex, gpt-5.1-codex, gpt-5.1-codex-mini, o3-pro) list
 * Chat Completions as "Not supported".
 * The explicit set below is reviewed (naming a model here is a routing change, held by a test); `GPT_6_MODEL` catches the rest of the line.
 */
export const OPENAI_RESPONSES_ONLY_MODELS: ReadonlySet<string> = new Set(["gpt-5-codex", "gpt-5.1-codex", "gpt-5.1-codex-mini", "o3-pro", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-luna"]);
/** An OpenAI GPT-6 model by name (gpt-6, gpt-6.2-sol, gpt-6-luna): lowercase only, as OpenAI names them. */
export const GPT_6_MODEL = /^gpt-6(?:[.-][a-z0-9]+)*$/u;
/**
 * Whether the model takes no sampling controls. The GPT-6.2 guide says to omit `temperature` and `top_p` ("When migrating Chat Completions requests, omit `temperature`, `top_p`, `logprobs`, and `top_logprobs`",
 * and the same for Responses), so neither is forwarded for any GPT-6 model, on either route; the request's values are still checked, then dropped.
 */
export const omitsSampling = (model: string): boolean => GPT_6_MODEL.test(model);
/** Whether `model` is answered on the Responses API (own OpenAI key only; OpenRouter and endpoints never are). */
export const usesResponsesApi = (model: string): boolean => OPENAI_RESPONSES_ONLY_MODELS.has(model) || GPT_6_MODEL.test(model);
/** OpenAI refuses a Responses call asking for fewer output tokens than this. */
export const RESPONSES_MIN_OUTPUT_TOKENS = 16;

const MAX_EVENT = 4 * 1024 * 1024;
const MAX_TOOL_CALLS = 128;
/** The most upstream bytes one streamed answer may carry (as the chat path: twice the money core's limit on the translated output). */
export const MAX_UPSTREAM_STREAM_BYTES = 2 * MAX_RESPONSE_BYTES;

/** Anthropic text parts (a string, or text blocks; cache markers carry no meaning and are dropped). undefined: anything else. */
export function textOf(value: unknown): string | undefined {
  if (text(value)) return value;
  if (!Array.isArray(value)) return undefined;
  const parts: string[] = [];
  for (const each of value) {
    const b = record(each);
    if (b === undefined || b.type !== "text" || !text(b.text) || Object.keys(b).some((k) => !["type", "text", "cache_control"].includes(k))) return undefined;
    parts.push(b.text);
  }
  return parts.join("\n\n");
}

const KEYS_TEXT = ["type", "text", "cache_control"];
const KEYS_REDACTED = ["type", "data", "cache_control"];
/** The fields of an OpenAI reasoning item (the Responses reference's Reasoning object); anything else in a carried item is not one OpenAI sent. */
const KEYS_REASONING_ITEM = ["type", "id", "summary", "content", "encrypted_content", "status"];
/** The most bytes one carried reasoning item may take (its encrypted content is bounded by the model's output; this is the stream's per-event bound). */
const MAX_REASONING_ITEM_BYTES = 4 * 1024 * 1024;
const KEYS_USE = ["type", "id", "name", "input", "cache_control"];
const KEYS_RESULT = ["type", "tool_use_id", "content", "is_error", "cache_control"];
const hasOnly = (b: Json, keys: string[]) => Object.keys(b).every((k) => keys.includes(k));

function toolUseItem(b: Json): Json | undefined {
  if (!text(b.id) || !text(b.name) || record(b.input) === undefined || !hasOnly(b, KEYS_USE)) return undefined;
  try { return { type: "function_call", call_id: b.id, name: b.name, arguments: JSON.stringify(b.input) }; } catch { return undefined; }
}
function toolResultItem(b: Json): Json | undefined {
  if (!text(b.tool_use_id) || !hasOnly(b, KEYS_RESULT)) return undefined;
  const content = b.content === undefined ? "" : textOf(b.content);
  if (content === undefined || (b.is_error !== undefined && typeof b.is_error !== "boolean")) return undefined;
  // No error flag on a function_call_output: the words say it, as on the chat path.
  return { type: "function_call_output", call_id: b.tool_use_id, output: b.is_error === true ? `Error: ${content}` : content };
}

/**
 * An OpenAI reasoning item that can be replayed with `store: false`: type `reasoning`, a string id, non-empty encrypted content, only the fields OpenAI defines. undefined: not one.
 */
export function replayableReasoning(value: unknown): Json | undefined {
  const item = record(value);
  if (item === undefined || item.type !== "reasoning" || !text(item.id) || item.id === "" || !text(item.encrypted_content) || item.encrypted_content === "") return undefined;
  if ((item.summary !== undefined && !Array.isArray(item.summary)) || (item.content !== undefined && item.content !== null && !Array.isArray(item.content))) return undefined;
  return hasOnly(item, KEYS_REASONING_ITEM) ? item : undefined;
}
/** A reasoning item OpenAI sent, as the Anthropic block that carries it (its JSON, untouched, in `data`). undefined: no encrypted content (not replayable statelessly), so dropped. */
export function carriedReasoningBlock(value: unknown): Json | undefined {
  const item = replayableReasoning(value);
  if (item === undefined) return undefined;
  const data = JSON.stringify(item);
  return Buffer.byteLength(data, "utf8") > MAX_REASONING_ITEM_BYTES ? undefined : { type: "redacted_thinking", data };
}
/** A `redacted_thinking` block of the history back as the reasoning item it carries (parsed, checked, never changed). undefined: not a block this gateway made. */
function reasoningItemOf(b: Json): Json | undefined {
  if (!text(b.data) || b.data === "" || !hasOnly(b, KEYS_REDACTED) || Buffer.byteLength(b.data, "utf8") > MAX_REASONING_ITEM_BYTES) return undefined;
  try { return replayableReasoning(JSON.parse(b.data) as unknown); } catch { return undefined; }
}

type Block = { text: string } | { item: Json };
/**
 * One content block of a message: its text, or the Responses item for a tool_use or carried reasoning (assistant) or tool_result (user). undefined: no faithful form (images, documents,
 * readable thinking, server tool blocks, a `redacted_thinking` this gateway did not make, anything unknown).
 */
function blockOf(role: string, b: Json): Block | undefined {
  if (b.type === "text" && text(b.text) && hasOnly(b, KEYS_TEXT)) return { text: b.text };
  const assistantItem = (): Json | undefined => b.type === "tool_use" ? toolUseItem(b) : b.type === "redacted_thinking" ? reasoningItemOf(b) : undefined;
  const item = role === "assistant" ? assistantItem() : role === "user" && b.type === "tool_result" ? toolResultItem(b) : undefined;
  return item === undefined ? undefined : { item };
}

/** The text parts and the other items of a message's content blocks, in order. undefined: a block with no faithful form. */
function partsOf(role: string, content: unknown[]): { texts: string[]; extra: Json[] } | undefined {
  const texts: string[] = []; const extra: Json[] = [];
  for (const each of content) {
    const b = record(each);
    const part = b === undefined ? undefined : blockOf(role, b);
    if (part === undefined) return undefined;
    if ("text" in part) { if (part.text !== "") texts.push(part.text); } else extra.push(part.item);
  }
  return { texts, extra };
}
/** An assistant turn's items: carried reasoning first, as OpenAI answered it (reasoning, then the message, then the calls), then its text, then its calls. */
function assistantItems(parts: { texts: string[]; extra: Json[] }, message: Json[]): Json[] {
  return [...parts.extra.filter((i) => i.type === "reasoning"), ...message, ...parts.extra.filter((i) => i.type !== "reasoning")];
}

/** One Anthropic message to Responses input items (a user turn: its tool results first, then its text; an assistant turn: its text, then its calls). */
function itemsOf(m: Json): Json[] | undefined {
  const role = m.role;
  if (role !== "user" && role !== "assistant") return undefined;
  if (text(m.content)) return [{ role, content: m.content }];
  if (!Array.isArray(m.content) || m.content.length === 0) return undefined;
  const parts = partsOf(role, m.content);
  if (parts === undefined || (parts.texts.length === 0 && parts.extra.length === 0)) return undefined;
  const message = parts.texts.length === 0 ? [] : [{ role, content: parts.texts.join("\n\n") }];
  return role === "user" ? [...parts.extra, ...message] : assistantItems(parts, message);
}

const TOOL_KEYS = ["name", "description", "input_schema", "type", "cache_control", "strict", "eager_input_streaming"];
function toolOf(t: unknown): Json | undefined {
  const tool = record(t);
  if (tool === undefined || !text(tool.name) || record(tool.input_schema) === undefined || (tool.description !== undefined && !text(tool.description)) || tool.strict === true) return undefined;
  if ((tool.type !== undefined && tool.type !== null && tool.type !== "custom") || (tool.eager_input_streaming !== undefined && typeof tool.eager_input_streaming !== "boolean") || !hasOnly(tool, TOOL_KEYS)) return undefined;
  // `strict: false` is explicit: the Responses API treats a function tool as strict (every property required, no extras) unless told otherwise.
  return { type: "function", name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }), parameters: tool.input_schema, strict: false };
}
function toolsOf(tools: unknown): Json[] | undefined {
  if (tools === undefined || tools === null) return [];
  if (!Array.isArray(tools)) return undefined;
  const out: Json[] = [];
  for (const t of tools) { const c = toolOf(t); if (c === undefined) return undefined; out.push(c); }
  return out;
}

/** The Responses `tool_choice` for an Anthropic choice; undefined: no faithful form. */
function toolChoiceOf(choice: Json): string | Json | undefined {
  if (choice.type === "auto") return "auto";
  if (choice.type === "any" || choice.type === "required") return "required";
  if (choice.type === "none") return "none";
  return choice.type === "tool" && text(choice.name) ? { type: "function", name: choice.name } : undefined;
}
const choiceShapeOk = (choice: Json): boolean => hasOnly(choice, ["type", "name", "disable_parallel_tool_use"]) && (choice.disable_parallel_tool_use === undefined || typeof choice.disable_parallel_tool_use === "boolean");

/** Sets tool_choice (and parallel_tool_calls) on `out`. false: a choice with no faithful form. */
function applyChoice(body: Json, out: Json): boolean {
  const raw = body.tool_choice;
  if (raw === undefined || raw === null) return true;
  const choice = text(raw) ? { type: raw } : record(raw);
  if (choice === undefined || !choiceShapeOk(choice)) return false;
  if (out.tools === undefined && choice.type !== "none" && choice.type !== "auto") return false;
  const picked = toolChoiceOf(choice);
  if (picked === undefined) return false;
  out.tool_choice = picked;
  if (choice.disable_parallel_tool_use === true && out.tools !== undefined) out.parallel_tool_calls = false;
  return true;
}

function inputOf(body: Json): Json[] | undefined {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return undefined;
  const input: Json[] = [];
  for (const m of body.messages) {
    const message = record(m);
    if (message === undefined || !hasOnly(message, ["role", "content"])) return undefined;
    const items = itemsOf(message);
    if (items === undefined) return undefined;
    input.push(...items);
  }
  return input;
}

const ALLOWED = new Set(["model", "messages", "max_tokens", "stream", "system", "temperature", "top_p", "stop_sequences", "metadata", "tools", "tool_choice", "thinking"]);

/**
 * `temperature` and `top_p`, checked (a value that is not a finite number refuses the whole request: undefined) and then forwarded, except for a model that takes no sampling controls (omitsSampling).
 * Shared by the Chat Completions and Responses converters. `ownKey` is false for every source but a company's own OpenAI key (OpenRouter, a company's own endpoint): a model they name `gpt-6...`
 * is their model, not OpenAI's, so its sampling controls are forwarded as before.
 */
export function samplingOf(body: Json, model: string, ownKey = true): Json | undefined {
  const out: Json = {};
  for (const key of ["temperature", "top_p"]) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    if (!(ownKey && omitsSampling(model))) out[key] = value;
  }
  return out;
}
/** The request's own shape: a model name and output ceiling these sources accept, only fields with a faithful form, thinking only as disabled, stop sequences only when empty (a matched one would come back as a plain end, as on the chat path). */
function requestShapeOk(body: Json, model: string, maxTokens: number): boolean {
  if (!OPENAI_AGENT_MODEL.test(model) || !whole(maxTokens) || maxTokens < RESPONSES_MIN_OUTPUT_TOKENS) return false;
  if (Object.keys(body).some((k) => !ALLOWED.has(k)) || (body.thinking !== undefined && record(body.thinking)?.type !== "disabled")) return false;
  return body.stop_sequences === undefined || (Array.isArray(body.stop_sequences) && body.stop_sequences.length === 0);
}

/**
 * The checked Anthropic body as a Responses request for `model`, held to `maxTokens` (`max_output_tokens`, reasoning included). undefined:
 * something this source is not offered with (refused before any hold). `metadata` and cache markers are dropped (no meaning for the answer);
 * `thinking` only as disabled; stop sequences refused unless empty (a matched one would come back as a plain end, as on the chat path).
 */
export function toResponses(body: Json, model: string, maxTokens: number): Json | undefined {
  if (!requestShapeOk(body, model, maxTokens)) return undefined;
  const sampling = samplingOf(body, model);
  const system = body.system === undefined ? "" : textOf(body.system);
  const input = inputOf(body);
  const tools = toolsOf(body.tools);
  if (sampling === undefined || system === undefined || input === undefined || tools === undefined) return undefined;
  // `include`: the reasoning items' encrypted content, so they can be carried to the next tool turn with nothing stored (OpenAI returns it by default when `store` is false and still accepts this).
  const out: Json = { model, input, stream: body.stream === true, store: false, include: ["reasoning.encrypted_content"], max_output_tokens: maxTokens, ...sampling };
  if (system !== "") out.instructions = system;
  if (tools.length > 0) out.tools = tools;
  if (!applyChoice(body, out)) return undefined;
  // Tool history needs the tools it used (the provider refuses a function_call_output otherwise): refused here, free.
  if (out.tools === undefined && input.some((i) => i.type === "function_call" || i.type === "function_call_output")) return undefined;
  return out;
}

/** The marks every Responses body carries (defence in depth in the transport): input items, no chat `messages`, nothing stored. */
export function responsesBodyChecked(body: Uint8Array): boolean {
  try { const b = record(JSON.parse(Buffer.from(body).toString("utf8")) as unknown); return Array.isArray(b?.input) && b.messages === undefined && b.store === false; } catch { return false; }
}

/**
 * Responses usage in Anthropic's fields: cached input tokens (`input_tokens_details.cached_tokens`, billed reads) as cache reads, cache writes (`cache_write_tokens`, which OpenAI bills above
 * the input rate from GPT-5.6 on: prompt-caching guide) as cache writes, the rest as input; reasoning inside output (`output_tokens` counts it). Both details are parts of `input_tokens`
 * ("1,000 input tokens are ordinary input: `12000 - 4000 - 7000`", prompt-caching guide), so together they may not exceed it.
 */
export function responsesUsageOf(value: unknown): Json {
  const u = record(value);
  if (u === undefined || !whole(u.input_tokens) || !whole(u.output_tokens) || u.input_tokens > 1_000_000_000 || u.output_tokens > 1_000_000_000) throw unreadable();
  let cached = 0; let written = 0;
  const details = u.input_tokens_details;
  if (details !== undefined && details !== null) {
    const d = record(details);
    const c = d?.cached_tokens ?? 0; const w = d?.cache_write_tokens ?? 0;
    if (d === undefined || !whole(c) || !whole(w) || c + w > u.input_tokens) throw unreadable();
    cached = c; written = w;
  }
  return { input_tokens: u.input_tokens - cached - written, output_tokens: u.output_tokens, cache_read_input_tokens: cached, cache_creation_input_tokens: written };
}

const event = (type: string, data: Json): Buffer => Buffer.from(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`, "utf8");

/** The terminal events' stop reason in Anthropic's words. Anything unknown throws (never a guessed stop). */
function stopOf(type: string, response: Json | undefined, sawCall: boolean): string {
  const status = response?.status;
  if (type === "response.completed") {
    if (status !== undefined && status !== "completed") throw unreadable();
    return sawCall ? "tool_use" : "end_turn";
  }
  const reason = record(response?.incomplete_details)?.reason;
  if (reason === "max_output_tokens") return "max_tokens";
  if (reason === "content_filter") return "refusal";
  throw unreadable();
}

/** The events that carry nothing the agent reads (progress, reasoning summaries, content-part bookkeeping, the text's own end). `output_item.done` is read for reasoning items only. */
const IGNORED = /^(keepalive|response\.(created|in_progress|queued|content_part\.(added|done)|output_text\.(done|annotation\.added)|refusal\.done|reasoning[._a-z]*))$/u;
/** Never ignored: a failure, or an unknown stream of content (a `.delta` this module does not read would be an answer dropped). Anything else unknown and non-content is skipped. */
const BROKEN = /^(error|response\.(failed|cancelled))$|\.delta$|^(?!response\.)/u;

/**
 * Responses SSE to Anthropic SSE. message_start carries zero counts; the final message_delta carries the real ones (from `response.completed`
 * or `response.incomplete`), then message_stop. Text and each function call are Anthropic blocks in order (a new kind or a new call closes the
 * open block). A finished reasoning item (`output_item.done`, whose encrypted content is whole: the `added` event's may not be) is one `redacted_thinking`
 * block carrying it (carriedReasoningBlock); one without encrypted content is dropped. `response.failed`, `error`, a cancelled response and any malformed event throw. The stream must end
 * after a terminal event with usage (there is no `[DONE]`).
 */
export class ResponsesStreamToSse {
  readonly #model: string; readonly #id: string;
  #pending = ""; #data: string[] = []; #eventBytes = 0; #upstreamBytes = 0;
  #started = false; #done = false; #sawCall = false;
  #open: { kind: "text" } | { kind: "tool"; index: number } | undefined; #next = 0;
  readonly #tools = new Map<number, { block: number; args: boolean }>();
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });
  constructor(model: string, id: string) { this.#model = model; this.#id = id; }
  push(bytes: Uint8Array): Buffer {
    const out: Buffer[] = [];
    this.#upstreamBytes += bytes.byteLength;
    if (this.#upstreamBytes > MAX_UPSTREAM_STREAM_BYTES) throw unreadable();
    this.#pending += this.#decoder.decode(bytes, { stream: true });
    let at: number;
    while ((at = this.#pending.indexOf("\n")) >= 0) {
      const line = this.#pending.slice(0, at).replace(/\r$/u, ""); this.#pending = this.#pending.slice(at + 1);
      this.#eventBytes += line.length;
      if (this.#eventBytes > MAX_EVENT) throw unreadable();
      if (line === "") { this.#frame(out); this.#eventBytes = 0; }
      else if (line.startsWith("data:")) this.#data.push(line.slice(5).replace(/^ /u, ""));
      else if (!line.startsWith(":") && !/^(event|id|retry):/u.test(line)) throw unreadable();
    }
    if (this.#pending.length > MAX_EVENT) throw unreadable();
    return Buffer.concat(out);
  }
  /** The end of the upstream body: a terminal event with usage must have come. */
  finish(): Buffer {
    this.#pending += this.#decoder.decode();
    const out: Buffer[] = [];
    if (this.#pending.trim() !== "") { if (this.#pending.startsWith("data:")) this.#data.push(this.#pending.slice(5).replace(/^ /u, "")); else throw unreadable(); }
    this.#pending = "";
    this.#frame(out);
    if (!this.#done) throw unreadable();
    return Buffer.concat(out);
  }
  #start(out: Buffer[]): void {
    if (this.#started) return;
    this.#started = true;
    out.push(event("message_start", { message: { id: this.#id, type: "message", role: "assistant", model: this.#model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }));
  }
  #close(out: Buffer[]): void {
    if (this.#open === undefined) return;
    out.push(event("content_block_stop", { index: this.#next - 1 }));
    this.#open = undefined;
  }
  #frame(out: Buffer[]): void {
    if (this.#data.length === 0) return;
    const data = this.#data.join("\n"); this.#data = [];
    if (this.#done) throw unreadable();
    let ev: Json | undefined;
    try { ev = record(JSON.parse(data) as unknown); } catch { throw unreadable(); }
    if (ev === undefined || !text(ev.type)) throw unreadable();
    this.#start(out);
    this.#event(ev.type, ev, out);
  }
  #event(type: string, ev: Json, out: Buffer[]): void {
    if (type === "response.output_text.delta" || type === "response.refusal.delta") this.#text(ev.delta, out);
    else if (type === "response.output_item.added") this.#item(ev, out);
    else if (type === "response.output_item.done") this.#itemDone(ev, out);
    else if (type === "response.function_call_arguments.delta") this.#args(ev.output_index, ev.delta, out);
    else if (type === "response.function_call_arguments.done") this.#argsDone(ev, out);
    else if (type === "response.completed" || type === "response.incomplete") this.#end(type, record(ev.response), out);
    else if (!IGNORED.test(type) && BROKEN.test(type)) throw unreadable();
  }
  #text(delta: unknown, out: Buffer[]): void {
    if (!text(delta)) throw unreadable();
    if (delta === "") return;
    if (this.#open?.kind !== "text") { this.#close(out); this.#open = { kind: "text" }; out.push(event("content_block_start", { index: this.#next++, content_block: { type: "text", text: "" } })); }
    out.push(event("content_block_delta", { index: this.#next - 1, delta: { type: "text_delta", text: delta } }));
  }
  #item(ev: Json, out: Buffer[]): void {
    const item = record(ev.item); const index = ev.output_index;
    if (item === undefined || !whole(index)) throw unreadable();
    // Messages open their text block on the first delta, reasoning is dropped; any other item kind was not asked for.
    if (item.type === "message" || item.type === "reasoning") return;
    if (item.type !== "function_call" || index >= MAX_TOOL_CALLS || this.#tools.has(index)) throw unreadable();
    // A new call: it must name itself before any arguments.
    if (!text(item.call_id) || item.call_id === "" || !text(item.name) || item.name === "") throw unreadable();
    this.#close(out);
    this.#tools.set(index, { block: this.#next, args: false }); this.#open = { kind: "tool", index }; this.#sawCall = true;
    out.push(event("content_block_start", { index: this.#next++, content_block: { type: "tool_use", id: item.call_id, name: item.name, input: {} } }));
  }
  /** A finished output item: a reasoning item is carried whole (one block, opened and closed); every other kind was read as it streamed. */
  #itemDone(ev: Json, out: Buffer[]): void {
    const item = record(ev.item);
    if (item === undefined) throw unreadable();
    if (item.type !== "reasoning") return;
    const block = carriedReasoningBlock(item);
    if (block === undefined) return;
    this.#close(out);
    out.push(event("content_block_start", { index: this.#next++, content_block: block }));
    out.push(event("content_block_stop", { index: this.#next - 1 }));
  }
  #args(index: unknown, args: unknown, out: Buffer[]): void {
    const call = whole(index) ? this.#tools.get(index) : undefined;
    if (call === undefined || this.#open?.kind !== "tool" || this.#open.index !== index || !text(args)) throw unreadable();
    if (args === "") return;
    call.args = true;
    out.push(event("content_block_delta", { index: call.block, delta: { type: "input_json_delta", partial_json: args } }));
  }
  /** The finished arguments: only when no delta carried them (never twice). */
  #argsDone(ev: Json, out: Buffer[]): void {
    const call = whole(ev.output_index) ? this.#tools.get(ev.output_index) : undefined;
    if (call === undefined || !text(ev.arguments)) throw unreadable();
    if (!call.args) this.#args(ev.output_index, ev.arguments, out);
  }
  #end(type: string, response: Json | undefined, out: Buffer[]): void {
    if (response === undefined || (response.error !== undefined && response.error !== null)) throw unreadable();
    const stop = stopOf(type, response, this.#sawCall);
    const usage = responsesUsageOf(response.usage);
    this.#close(out);
    out.push(event("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage }));
    out.push(event("message_stop", {}));
    this.#done = true;
  }
}

function contentOf(item: Json): Json[] {
  if (!Array.isArray(item.content)) throw unreadable();
  const out: Json[] = [];
  for (const each of item.content) {
    const part = record(each);
    const piece = part?.type === "output_text" ? part.text : part?.type === "refusal" ? part.refusal : undefined;
    if (!text(piece)) throw unreadable();
    if (piece !== "") out.push({ type: "text", text: piece });
  }
  return out;
}
function callOf(item: Json): Json {
  if (!text(item.call_id) || !text(item.name) || !text(item.arguments)) throw unreadable();
  let input: unknown;
  try { input = item.arguments === "" ? {} : JSON.parse(item.arguments) as unknown; } catch { throw unreadable(); }
  if (record(input) === undefined) throw unreadable();
  return { type: "tool_use", id: item.call_id, name: item.name, input };
}

/** A whole Responses answer as an Anthropic message. Anything unreadable throws. */
export function fromResponse(answer: unknown, model: string, id: string): Json {
  const a = record(answer);
  if (a === undefined || (a.error !== undefined && a.error !== null) || !Array.isArray(a.output) || a.output.length > MAX_TOOL_CALLS) throw unreadable();
  const content: Json[] = []; let sawCall = false;
  for (const each of a.output) {
    const item = record(each);
    if (item?.type === "reasoning") { const carried = carriedReasoningBlock(item); if (carried !== undefined) content.push(carried); continue; }
    if (item?.type === "message") content.push(...contentOf(item));
    else if (item?.type === "function_call") { content.push(callOf(item)); sawCall = true; }
    else throw unreadable();
  }
  const stop = stopOf(a.status === "incomplete" ? "response.incomplete" : "response.completed", a, sawCall);
  return { id, type: "message", role: "assistant", model, content, stop_reason: stop, stop_sequence: null, usage: responsesUsageOf(a.usage) };
}
