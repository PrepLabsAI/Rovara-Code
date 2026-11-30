// OpenAI's Responses API on the product route (PRODUCT-AI design v2 section 2.3, owner D4): the project's own OpenAI key, called by the
// customer's app tests the way newer OpenAI SDK code calls it. It shares the product route's rules, the one chat transport and the
// openai price rows; it adds only this guard (what a body may carry) and this usage reader (usage.input_tokens / output_tokens, in a whole
// answer or in the streamed `response.completed` event).
// Allowed: text and inline-image input parts (bounded like Chat's, inline-image.ts), custom function tools, `stream`, a priced model.
// Refused as a whole, in fixed words, before any hold: state kept at OpenAI (`store: true`, `previous_response_id`, `conversation`, a
// stored `prompt`), `background`, hosted tools (web search, file search, code interpreter, computer use, image generation, MCP: they bill outside
// token prices, so no hold can bound them), audio and file parts, remote image URLs, `include`, a priority service tier, an unpriced model. The
// forwarded body always says `store: false` (the API's default is to keep the response), so no response is kept at OpenAI for the app.
import { record, whole } from "./model-gateway-token.js";
import { MAX_BODY_BYTES, PRODUCT_MODEL_UNPRICED, tooLarge, type GuardFailure, type ModelLimitsSource } from "./guard.js";
import { headersOk, ImageTally, jsonBody } from "./learning-openai.js";
import { OPENAI_RESPONSES_PATH } from "./agent-openai.js";
import type { RouteCall, UsageReader } from "./server.js";
import type { TokenUsage } from "./usage.js";

export const PRODUCT_RESPONSES_REFUSED = "This request can't be used for product AI calls: stored or background responses, hosted tools, audio, files and remote images are not available.";
const bad = (message = "request not allowed"): GuardFailure => ({ ok: false, status: 400, code: "invalid_request", message });
const FIELDS = new Set(["model", "input", "instructions", "max_output_tokens", "temperature", "top_p", "stream", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "text", "store", "background"]);
const ROLES = new Set(["system", "developer", "user", "assistant"]);
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
const SUMMARIES = new Set(["auto", "concise", "detailed"]);
const FORMATS = new Set(["text", "json_object", "json_schema"]);
const VERBOSITY = new Set(["low", "medium", "high"]);
const TOOL_CHOICES = new Set(["auto", "none", "required"]);
const MAX_ITEMS = 10_000;
const only = (r: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(r).every((k) => keys.includes(k));

function contentOk(role: string, content: unknown, images: ImageTally): boolean {
  if (typeof content === "string") return true;
  if (!Array.isArray(content) || content.length === 0 || content.length > MAX_ITEMS) return false;
  return content.every((part: unknown) => {
    const p = record(part);
    if (p === undefined) return false;
    if (p.type === "input_text" || p.type === "output_text") return typeof p.text === "string" && only(p, p.type === "output_text" ? ["type", "text", "annotations", "logprobs"] : ["type", "text"]) && (p.annotations === undefined || (Array.isArray(p.annotations) && p.annotations.length === 0)) && (p.logprobs === undefined || (Array.isArray(p.logprobs) && p.logprobs.length === 0));
    if (p.type === "input_image") return role === "user" && only(p, ["type", "image_url", "detail"]) && (p.detail === undefined || p.detail === "auto" || p.detail === "low" || p.detail === "high") && images.add(p.image_url);
    return false;
  });
}
function itemOk(value: unknown, images: ImageTally): boolean {
  const i = record(value);
  if (i === undefined) return false;
  if (i.type === "function_call") return only(i, ["type", "id", "call_id", "name", "arguments", "status"]) && typeof i.call_id === "string" && typeof i.name === "string" && typeof i.arguments === "string" && (i.id === undefined || typeof i.id === "string") && (i.status === undefined || typeof i.status === "string");
  if (i.type === "function_call_output") return only(i, ["type", "call_id", "output", "id"]) && typeof i.call_id === "string" && typeof i.output === "string" && (i.id === undefined || typeof i.id === "string");
  // A plain message item: `type` is optional (the SDKs send `{role, content}`).
  return (i.type === undefined || i.type === "message") && only(i, ["type", "role", "content", "id", "status"]) && typeof i.role === "string" && ROLES.has(i.role) && contentOk(i.role, i.content, images);
}
const toolOk = (v: unknown): boolean => {
  const t = record(v);
  return t !== undefined && t.type === "function" && only(t, ["type", "name", "description", "parameters", "strict"]) && typeof t.name === "string" && (t.description === undefined || typeof t.description === "string")
    && (t.parameters === undefined || t.parameters === null || record(t.parameters) !== undefined) && (t.strict === undefined || t.strict === null || typeof t.strict === "boolean");
};

/** State kept at OpenAI, and the input items. Undefined when allowed. */
function inputRefusal(b: Record<string, unknown>, images: ImageTally): GuardFailure | undefined {
  // State kept at OpenAI is refused (the stored default is switched off below, not refused: an absent `store` is the SDK's normal call).
  if (b.store !== undefined && b.store !== false) return bad(PRODUCT_RESPONSES_REFUSED);
  if (b.background !== undefined && b.background !== false) return bad(PRODUCT_RESPONSES_REFUSED);
  if (typeof b.input === "string") { /* text only */ }
  else if (!Array.isArray(b.input) || b.input.length === 0 || b.input.length > MAX_ITEMS || !b.input.every((item) => itemOk(item, images))) return bad(PRODUCT_RESPONSES_REFUSED);
  return undefined;
}
/** Tools and tool choice: custom function tools only (hosted tools bill outside token prices). Undefined when allowed. */
function toolsRefusal(b: Record<string, unknown>): GuardFailure | undefined {
  if (b.tools !== undefined && (!Array.isArray(b.tools) || b.tools.length > 128 || !b.tools.every(toolOk))) return bad(PRODUCT_RESPONSES_REFUSED);
  const choice = b.tool_choice;
  if (choice !== undefined && !(typeof choice === "string" ? TOOL_CHOICES.has(choice) : record(choice)?.type === "function" && only(record(choice)!, ["type", "name"]) && typeof record(choice)!.name === "string")) return bad(PRODUCT_RESPONSES_REFUSED);
  return undefined;
}
/** The plain settings (instructions, sampling, stream, reasoning, text format). False when any is out of shape. */
function settingsOk(b: Record<string, unknown>): boolean {
  if (b.instructions !== undefined && typeof b.instructions !== "string") return false;
  for (const k of ["temperature", "top_p"]) if (b[k] !== undefined && (typeof b[k] !== "number" || !Number.isFinite(b[k]))) return false;
  if (b.stream !== undefined && typeof b.stream !== "boolean") return false;
  if (b.parallel_tool_calls !== undefined && typeof b.parallel_tool_calls !== "boolean") return false;
  return reasoningAndTextOk(b);
}
/** The reasoning and text-format settings. */
function reasoningAndTextOk(b: Record<string, unknown>): boolean {
  if (b.reasoning !== undefined) { const r = record(b.reasoning); if (r === undefined || !only(r, ["effort", "summary"]) || (r.effort !== undefined && (typeof r.effort !== "string" || !EFFORTS.has(r.effort))) || (r.summary !== undefined && (typeof r.summary !== "string" || !SUMMARIES.has(r.summary)))) return false; }
  return textFormatOk(b);
}
/** The text format and verbosity. */
function textFormatOk(b: Record<string, unknown>): boolean {
  if (b.text !== undefined) {
    const t = record(b.text);
    const f = record(t?.format);
    if (t === undefined || !only(t, ["format", "verbosity"]) || (t.verbosity !== undefined && (typeof t.verbosity !== "string" || !VERBOSITY.has(t.verbosity))) || (t.format !== undefined && (f === undefined || typeof f.type !== "string" || !FORMATS.has(f.type)))) return false;
  }
  return true;
}
/** Every request field but the model and the output ceiling: undefined when all are allowed shapes, else the fixed refusal. */
function fieldsRefusal(b: Record<string, unknown>, images: ImageTally): GuardFailure | undefined {
  return inputRefusal(b, images) ?? toolsRefusal(b) ?? (settingsOk(b) ? undefined : bad());
}
/** The output ceiling: the model's own price row bounds the hold (no row, no price, no worst case); an asked value above it is refused. */
function outputBound(b: Record<string, unknown> & { model: string }, modelLimits: ModelLimitsSource): number | GuardFailure {
  const asked = b.max_output_tokens;
  if (asked !== undefined && (!whole(asked) || asked < 1)) return bad();
  let rowMax: unknown;
  try { rowMax = modelLimits.maxOutputTokens("openai", b.model); } catch { rowMax = undefined; }
  if (!whole(rowMax) || rowMax < 1) return bad(PRODUCT_MODEL_UNPRICED);
  if (typeof asked === "number" && asked > rowMax) return bad();
  return typeof asked === "number" ? asked : rowMax;
}
/** `POST /v1/product/openai/v1/responses`: the checked call. The upstream path is fixed; `store` is forced false. */
export function guardOpenAiResponses(bytes: Buffer, headers: Readonly<Record<string, string | undefined>>, modelLimits: ModelLimitsSource): RouteCall | GuardFailure {
  if (bytes.length > MAX_BODY_BYTES) return tooLarge();
  const b = headersOk(headers) ? jsonBody(bytes) : undefined;
  if (b === undefined) return bad();
  if (Object.keys(b).some((k) => !FIELDS.has(k))) return bad(PRODUCT_RESPONSES_REFUSED);
  if (typeof b.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u.test(b.model)) return bad();
  const images = new ImageTally();
  const refusal = fieldsRefusal(b, images);
  if (refusal !== undefined) return refusal;
  const maxTokens = outputBound(b as Record<string, unknown> & { model: string }, modelLimits);
  if (typeof maxTokens !== "number") return maxTokens;
  const { background: _background, ...rest } = b; void _background;
  let forwarded: Buffer;
  try { forwarded = Buffer.from(JSON.stringify({ ...rest, store: false, max_output_tokens: maxTokens })); } catch { return bad(); }
  const bound = images.bound;
  return { ok: true, hasTools: Array.isArray(b.tools), inputBounded: true, model: b.model, maxTokens, streaming: b.stream === true, bytes: forwarded, headers: { "content-type": "application/json" }, path: OPENAI_RESPONSES_PATH, ...(bound === undefined ? {} : { images: bound }) };
}

const MAX_EVENT = 4 * 1024 * 1024;
const MAX_STREAM = 10 * 1024 * 1024;
/** Usage of a Responses answer: cached input tokens at the cache-read rate, the rest of the input at input, output (reasoning included) at output. */
export function responsesUsage(value: unknown): TokenUsage | undefined {
  const u = record(value); if (u === undefined) return undefined;
  const input = u.input_tokens; const output = u.output_tokens;
  if (!whole(input) || input > 1_000_000_000 || !whole(output) || output > 1_000_000_000) return undefined;
  let cached = 0;
  if (u.input_tokens_details !== undefined && u.input_tokens_details !== null) {
    const d = record(u.input_tokens_details);
    const c = d?.cached_tokens === undefined ? 0 : d.cached_tokens;
    if (d === undefined || !whole(c) || c > input) return undefined;
    cached = c;
  }
  return { input: input - cached, output, cacheRead: cached, cacheWrite: 0 };
}
/**
 * Reads the usage of the answer's final `response` object: the streamed `response.completed` or `response.incomplete` event, or a whole answer.
 * Counts only, never text. A `response.failed`, an `error` event, a second terminal event, anything after the terminal one, a stream that never
 * reaches one, or anything unreadable makes the whole call fall back to its hold.
 */
export class OpenAiResponsesUsageCollector implements UsageReader {
  #pending = ""; #data: string[] = []; #eventBytes = 0; #total = 0;
  #failed = false; #done = false; #usage: TokenUsage | undefined;
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });
  push(bytes: Uint8Array): void {
    if (this.#failed) return;
    this.#total += bytes.length;
    if (this.#total > MAX_STREAM) { this.#failed = true; return; }
    try {
      this.#pending += this.#decoder.decode(bytes, { stream: true });
      let at: number;
      while ((at = this.#pending.indexOf("\n")) >= 0) {
        const line = this.#pending.slice(0, at).replace(/\r$/u, ""); this.#pending = this.#pending.slice(at + 1);
        this.#eventBytes += line.length; if (this.#eventBytes > MAX_EVENT) { this.#failed = true; break; }
        if (line === "") { this.#frame(); this.#eventBytes = 0; }
        else if (line.startsWith("data:")) this.#data.push(line.slice(5).replace(/^ /u, ""));
        else if (!line.startsWith(":") && !/^(event|id|retry):/u.test(line)) this.#failed = true;
      }
      if (this.#pending.length > MAX_EVENT) this.#failed = true;
    } catch { this.#failed = true; }
    if (this.#failed) { this.#pending = ""; this.#data = []; }
  }
  #frame(): void {
    if (this.#data.length === 0) return;
    const text = this.#data.join("\n");
    this.#data = [];
    // Nothing may follow the final response event.
    if (this.#done) { this.#failed = true; return; }
    let event: Record<string, unknown> | undefined;
    try { event = record(JSON.parse(text) as unknown); } catch { this.#failed = true; return; }
    if (event === undefined || typeof event.type !== "string") { this.#failed = true; return; }
    if (event.type === "response.completed" || event.type === "response.incomplete") this.#final(record(event.response));
    else if (event.type === "response.failed" || event.type === "error") this.#failed = true;
  }
  #final(response: Record<string, unknown> | undefined): void {
    const usage = response === undefined ? undefined : responsesUsage(response.usage);
    if (usage === undefined) { this.#failed = true; return; }
    this.#usage = usage; this.#done = true;
  }
  whole(value: unknown): void {
    const r = record(value);
    if (r === undefined || (r.status !== "completed" && r.status !== "incomplete") || (r.error !== undefined && r.error !== null)) { this.#failed = true; return; }
    this.#final(r);
  }
  finish(): TokenUsage | undefined {
    try { this.#pending += this.#decoder.decode(); } catch { this.#failed = true; }
    if (this.#pending.trim() !== "" && this.#data.length === 0 && !this.#failed) { this.#data.push(this.#pending.replace(/^data: ?/u, "")); this.#frame(); }
    const complete = !this.#failed && this.#data.length === 0 && this.#done && this.#usage !== undefined;
    this.#pending = ""; this.#data = [];
    return complete ? { ...this.#usage! } : undefined;
  }
}
