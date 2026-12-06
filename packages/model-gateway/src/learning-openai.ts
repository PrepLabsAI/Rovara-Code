// OpenAI Chat Completions: the body guard and the usage reader of the learning and answers routes (DEC 226 follow-up: the company's own
// OpenAI key, text only) and of the product route (PRODUCT-AI S2: the project's own OpenAI or OpenRouter key, with inline images).
// The transport is the one chat transport of agent-openai.ts (createChatTransport). Learning calls are reflection and judging: plain
// text in, text (or JSON text, or a function call) out. Anything else (images unless `product`, audio, files, built-in tools, a priority
// tier, several answers) is refused as a whole, so the hold's input bound (bytes, or the image bound) and output bound (one answer,
// max_completion_tokens) both hold, and the price is the model's plain text price.
import { record, whole } from "./model-gateway-token.js";
import { MAX_BODY_BYTES, PRODUCT_MODEL_UNPRICED, PRODUCT_OPENROUTER_TEXT_ONLY, tooLarge, type GuardFailure, type ModelLimitsSource } from "./guard.js";
import { inlineImageBound, MAX_INLINE_IMAGES, type InlineImageBound } from "./inline-image.js";
import { openRouterAdmittedPolicy, openRouterRequest, type OpenRouterRows } from "./openrouter-policy.js";
import { anthropicUsageOf, OPENAI_AGENT_MODEL, OPENAI_AGENT_UPSTREAM, type OpenAiAgentProvider } from "./agent-openai.js";
import type { RouteCall, UsageReader } from "./server.js";
import type { TokenUsage } from "./usage.js";

export const OPENAI_UPSTREAM_PATH = OPENAI_AGENT_UPSTREAM.openai.path;
/** For a model with no known output limit: the most a request may ask for, and what one that names none is held at. */
export const OPENAI_DEFAULT_MAX_OUTPUT_TOKENS = 32_768;
const bad = (): GuardFailure => ({ ok: false, status: 400, code: "invalid_request", message: "request not allowed" });
const FIELDS = new Set(["model", "messages", "max_tokens", "max_completion_tokens", "temperature", "top_p", "stream", "stream_options", "stop", "response_format", "seed", "frequency_penalty", "presence_penalty", "reasoning_effort", "tools", "tool_choice", "parallel_tool_calls", "n"]);
const ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);
const MESSAGE_KEYS = new Set(["role", "content", "name", "tool_calls", "tool_call_id"]);
// "none" is for the GPT-6 small models (terra, luna), which take it; gpt-6.2-sol rejects it (OpenAI model page), so Code never sends it for that model.
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high"]);
const TOOL_CHOICES = new Set(["auto", "none", "required"]);
const FORMATS = new Set(["text", "json_object", "json_schema"]);

/** A JSON request with only the headers a provider call may carry (no proxy overrides, bounded in count and size). Shared by the Chat and Responses guards. */
export function headersOk(headers: Readonly<Record<string, string | undefined>>): boolean {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(headers["content-type"] ?? "")) return false;
  if (Object.keys(headers).some((h) => h.startsWith("x-litellm-") || h === "openai-organization" || h === "openai-project" || h === "x-api-key-override")) return false;
  return Object.keys(headers).length <= 64 && Object.entries(headers).reduce((total, [name, value]) => total + name.length + (value?.length ?? 0), 0) <= 16384;
}
/** The body as a JSON object (strict UTF-8), or undefined. */
export function jsonBody(bytes: Buffer): Record<string, unknown> | undefined {
  try { return record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown); } catch { return undefined; }
}
/** What one OpenAI image part is held at when the call's real usage cannot be read: above the dearest documented per-image bill (about 25,500 tokens), for every `detail`. */
export const OPENAI_IMAGE_HOLD_TOKENS = 32_768;
const IMAGE_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/u;
/** A data-URL image part's bound, or undefined (a remote URL, another type, an unreadable or oversized image): header inspection only (inline-image.ts). */
export function dataUrlImageBound(url: unknown): InlineImageBound | undefined {
  const m = typeof url === "string" ? IMAGE_URL.exec(url) : null;
  return m === null ? undefined : inlineImageBound({ source: { type: "base64", media_type: m[1], data: m[2] } });
}
/** Shared by the Chat and Responses guards: the sum of every image's bound, refused (undefined) at the first one that cannot be bounded or past MAX_INLINE_IMAGES. */
export class ImageTally {
  count = 0; tokens = 0; dataBytes = 0;
  add(url: unknown): boolean {
    const bound = dataUrlImageBound(url);
    if (bound === undefined || ++this.count > MAX_INLINE_IMAGES) return false;
    // The image is checked by its header (inline-image.ts) but HELD at OpenAI's dearest documented per-image cost, not the Claude patch formula: OpenAI bills an image
    // at a base plus tiles that no header-derived count bounds (gpt-4o-mini: 2,833 + 5,667 per 512px tile, up to ~25,500; patch models cap lower), whatever `detail` says.
    this.tokens += OPENAI_IMAGE_HOLD_TOKENS; this.dataBytes += bound.dataBytes;
    return true;
  }
  get bound(): InlineImageBound | undefined { return this.count === 0 ? undefined : { tokens: this.tokens, dataBytes: this.dataBytes }; }
}
const textPart = (p: Record<string, unknown>): boolean => p.type === "text" && typeof p.text === "string" && Object.keys(p).every((k) => k === "type" || k === "text");
const imagePart = (p: Record<string, unknown>, images: ImageTally): boolean => {
  if (p.type !== "image_url" || Object.keys(p).some((k) => k !== "type" && k !== "image_url")) return false;
  const u = record(p.image_url);
  return u !== undefined && Object.keys(u).every((k) => k === "url" || k === "detail") && (u.detail === undefined || u.detail === "auto" || u.detail === "low" || u.detail === "high") && images.add(u.url);
};
/** Text parts; with `images` also data-URL image parts (product route). Audio, files and remote URLs are never accepted. */
const contentOk = (v: unknown, images: ImageTally | undefined): boolean => v === null || typeof v === "string" || (Array.isArray(v) && v.every((part: unknown) => { const p = record(part); return p !== undefined && (textPart(p) || (images !== undefined && imagePart(p, images))); }));
function messageOk(value: unknown, images: ImageTally | undefined): boolean {
  const m = record(value);
  if (m === undefined || !Object.keys(m).every((k) => MESSAGE_KEYS.has(k)) || typeof m.role !== "string" || !ROLES.has(m.role) || !contentOk(m.content, images)) return false;
  // An image belongs to a user turn.
  if (m.role !== "user" && Array.isArray(m.content) && m.content.some((p: unknown) => record(p)?.type === "image_url")) return false;
  if (m.name !== undefined && typeof m.name !== "string") return false;
  if (m.tool_call_id !== undefined && typeof m.tool_call_id !== "string") return false;
  if (m.tool_calls !== undefined && (!Array.isArray(m.tool_calls) || !m.tool_calls.every((call: unknown) => {
    const c = record(call); const f = record(c?.function);
    return c !== undefined && c.type === "function" && typeof c.id === "string" && f !== undefined && typeof f.name === "string" && typeof f.arguments === "string" && Object.keys(c).every((k) => ["id", "type", "function"].includes(k));
  }))) return false;
  return m.content !== null || m.tool_calls !== undefined;
}
const toolOk = (v: unknown): boolean => { const t = record(v); return t !== undefined && t.type === "function" && record(t.function) !== undefined && Object.keys(t).every((k) => k === "type" || k === "function"); };

/** The request fields other than the messages, the model and the output ceiling: each one's shape and bounds. */
function chatFieldsOk(b: Record<string, unknown>): boolean {
  if (b.n !== undefined && b.n !== 1) return false;
  for (const k of ["temperature", "top_p", "frequency_penalty", "presence_penalty"]) if (b[k] !== undefined && (typeof b[k] !== "number" || !Number.isFinite(b[k]))) return false;
  if (b.seed !== undefined && !Number.isSafeInteger(b.seed)) return false;
  if (b.reasoning_effort !== undefined && (typeof b.reasoning_effort !== "string" || !EFFORTS.has(b.reasoning_effort))) return false;
  if (b.stop !== undefined && b.stop !== null && !(typeof b.stop === "string" || (Array.isArray(b.stop) && b.stop.length <= 4 && b.stop.every((s: unknown) => typeof s === "string")))) return false;
  if (b.response_format !== undefined) { const f = record(b.response_format); if (f === undefined || typeof f.type !== "string" || !FORMATS.has(f.type)) return false; }
  if (b.tools !== undefined && (!Array.isArray(b.tools) || b.tools.length > 128 || !b.tools.every(toolOk))) return false;
  const choice = b.tool_choice;
  if (choice !== undefined && !(typeof choice === "string" ? TOOL_CHOICES.has(choice) : record(choice)?.type === "function" && record(record(choice)!.function) !== undefined)) return false;
  if (b.stream !== undefined && typeof b.stream !== "boolean") return false;
  if (b.parallel_tool_calls !== undefined && typeof b.parallel_tool_calls !== "boolean") return false;
  if (b.stream_options !== undefined) {
    const o = record(b.stream_options);
    if (b.stream !== true || o === undefined || Object.keys(o).some((k) => k !== "include_usage") || (o.include_usage !== undefined && o.include_usage !== true)) return false;
  }
  return true;
}
/**
 * What a call to guardOpenAi may vary (PRODUCT-AI S2). `provider` picks the price/limits row, the model-name rule and the upstream path
 * (default "openai": learning and answers, text only). `product` is the product route: inline data-URL images (bounded, never remote), and
 * for OpenRouter only the policy-checked request (listed priced models, usage accounting, a price cap, no fallbacks: openRouterRequest).
 */
/**
 * `endpoint` (AI-STORES V3-3): a project's own OpenAI-compatible address (LiteLLM and others), the Chat Completions body forwarded to `path`. The model
 * name is the one the admin registered (OPENAI_AGENT_MODEL shape, not OpenAI's own), the output ceiling is sent as `max_tokens` (what every gateway of
 * this kind takes), and the limits source answers for the registered models (the catalog row's limit, or the default for a typed price).
 */
export interface OpenAiGuardOptions { provider?: OpenAiAgentProvider; product?: { openRouter?: OpenRouterRows }; endpoint?: { path: string } }
/** openRouterRequest refused the body. Its policy takes string content only, so a part array or an image gets one fixed word; every other refusal keeps the generic one. */
const unsentFailure = (body: Record<string, unknown>): GuardFailure => (Array.isArray(body.messages) && body.messages.some((m) => Array.isArray(record(m)?.content)) ? { ok: false, status: 400, code: "invalid_request", message: PRODUCT_OPENROUTER_TEXT_ONLY } : bad());
/** What differs by provider (or a project's own address): the model name shape, whether the model needs a snapshot row, the output-ceiling field and the upstream path. */
function wireOf(provider: OpenAiAgentProvider, endpoint: OpenAiGuardOptions["endpoint"]): { model: RegExp; rowRequired: boolean; ceilingField: "max_tokens" | "max_completion_tokens"; path: string } {
  const ownOpenAi = provider === "openai" && endpoint === undefined;
  return { model: ownOpenAi ? /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u : OPENAI_AGENT_MODEL, rowRequired: ownOpenAi, ceilingField: ownOpenAi ? "max_completion_tokens" : "max_tokens", path: endpoint?.path ?? OPENAI_AGENT_UPSTREAM[provider].path };
}
/** The checked Chat Completions call: `POST /v1/learning/openai/chat/completions` (learning, answers) or the product route's own path; the upstream path is fixed by the provider. */
export function guardOpenAi(bytes: Buffer, headers: Readonly<Record<string, string | undefined>>, modelLimits: ModelLimitsSource, options: OpenAiGuardOptions = {}): RouteCall | GuardFailure {
  const provider = options.provider ?? "openai";
  const wire = wireOf(provider, options.endpoint);
  if (bytes.length > MAX_BODY_BYTES) return tooLarge();
  const b = headersOk(headers) ? jsonBody(bytes) : undefined;
  if (b === undefined || Object.keys(b).some((k) => !FIELDS.has(k))) return bad();
  if (typeof b.model !== "string" || !wire.model.test(b.model)) return bad();
  const images = options.product === undefined ? undefined : new ImageTally();
  if (!Array.isArray(b.messages) || b.messages.length === 0 || !b.messages.every((m) => messageOk(m, images))) return bad();
  if (!chatFieldsOk(b)) return bad();
  const streaming = b.stream === true;
  // The output ceiling: the model row's own, else the default. Reasoning tokens count inside it, so it bounds the whole answer.
  const asked = [b.max_completion_tokens, b.max_tokens].filter((v) => v !== undefined);
  if (asked.some((v) => !whole(v) || v < 1) || (asked.length === 2 && asked[0] !== asked[1])) return bad();
  let rowMax: unknown;
  try { rowMax = modelLimits.maxOutputTokens(provider, b.model); } catch { rowMax = undefined; }
  // The product route serves priced models only (no price row, no worst case to hold); learning and answers keep their default for a model with no row.
  if (options.product !== undefined && wire.rowRequired && !(whole(rowMax) && rowMax >= 1)) return { ok: false, status: 400, code: "invalid_request", message: PRODUCT_MODEL_UNPRICED };
  let limit = whole(rowMax) && rowMax >= 1 ? rowMax : OPENAI_DEFAULT_MAX_OUTPUT_TOKENS;
  // OpenRouter on the product route: the model's row of the live list (listed and priced, else refused before any hold) also bounds the answer.
  const policy = provider === "openrouter" ? openRouterAdmittedPolicy(options.product?.openRouter, b.model) : undefined;
  if (provider === "openrouter") { if (policy === undefined) return bad(); limit = Math.min(limit, policy.max_completion_tokens); }
  if (typeof asked[0] === "number" && asked[0] > limit) return bad();
  const maxTokens = typeof asked[0] === "number" ? asked[0] : limit;
  const { max_tokens: _legacy, max_completion_tokens: _ceiling, n: _one, ...rest } = b; void _legacy; void _ceiling; void _one;
  // Deeply nested tools or schemas can overflow the serializer: refuse as a whole, before any hold.
  let forwarded: Buffer;
  try {
    const body = { ...rest, [wire.ceilingField]: maxTokens, ...(streaming ? { stream_options: { include_usage: true } } : {}) };
    const sent = policy === undefined ? body : openRouterRequest(body, policy);
    if (sent === undefined) return unsentFailure(body);
    forwarded = Buffer.from(JSON.stringify(sent));
  } catch { return bad(); }
  const bound = images?.bound;
  return { ok: true, hasTools: Array.isArray(b.tools), inputBounded: true, model: b.model, maxTokens, streaming, bytes: forwarded, headers: { "content-type": "application/json" }, path: wire.path, ...(bound === undefined ? {} : { images: bound }) };
}

const MAX_EVENT = 4 * 1024 * 1024;
const MAX_STREAM = 10 * 1024 * 1024;
/**
 * Reads `usage` (the last chunk of a stream asked with include_usage, or a whole answer's) and requires the stream to end with
 * `[DONE]`. Counts only, never text. Anything malformed or incomplete makes the whole call fall back to its hold.
 */
export class OpenAiUsageCollector implements UsageReader {
  constructor(private readonly dialect: OpenAiAgentProvider = "openai") {}
  #pending = ""; #data: string[] = []; #eventBytes = 0; #total = 0;
  #failed = false; #done = false; #usage: TokenUsage | undefined;
  #decoder = new TextDecoder("utf-8", { fatal: true });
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
    // Nothing may follow [DONE].
    if (this.#done) { this.#failed = true; return; }
    if (text.trim() === "[DONE]") { this.#done = true; return; }
    try { this.#chunk(JSON.parse(text) as unknown); } catch { this.#failed = true; }
  }
  #chunk(value: unknown): void {
    const r = record(value);
    if (r === undefined || r.error !== undefined) { this.#failed = true; return; }
    if (r.usage !== undefined && r.usage !== null) {
      const usage = openAiUsage(r.usage, this.dialect);
      if (usage === undefined || (this.#usage !== undefined && usage.output < this.#usage.output)) { this.#failed = true; return; }
      // OpenRouter: a later zero or omission cannot erase a cache write already reported on this call (as the agent route's converter keeps it).
      if (this.dialect === "openrouter" && this.#usage !== undefined) { const written = Math.max(this.#usage.cacheWrite, usage.cacheWrite); usage.input = Math.max(0, usage.input + usage.cacheWrite - written); usage.cacheWrite = written; }
      this.#usage = usage;
    }
  }
  whole(value: unknown): void { this.#chunk(value); this.#done = true; }
  finish(): TokenUsage | undefined {
    try { this.#pending += this.#decoder.decode(); } catch { this.#failed = true; }
    if (this.#pending.trim() !== "" && this.#data.length === 0 && !this.#failed) { this.#data.push(this.#pending.replace(/^data: ?/u, "")); this.#frame(); }
    const complete = !this.#failed && this.#data.length === 0 && this.#done && this.#usage !== undefined;
    this.#pending = ""; this.#data = [];
    return complete ? { ...this.#usage! } : undefined;
  }
}
/** Cached prompt tokens at the cache-read rate, the rest of the prompt at input, completion (reasoning included) at output. */
export function openAiUsage(value: unknown, dialect: OpenAiAgentProvider = "openai"): TokenUsage | undefined {
  const u = record(value); if (u === undefined) return undefined;
  // OpenRouter reports a cache write too (a token count, or only a cost part): read exactly as the agent route reads it, so a write is never a plain input token.
  if (dialect === "openrouter") {
    try { const a = anthropicUsageOf(value, "openrouter"); return { input: Number(a.input_tokens), output: Number(a.output_tokens), cacheRead: Number(a.cache_read_input_tokens), cacheWrite: Number(a.cache_creation_input_tokens) }; } catch { return undefined; }
  }
  const prompt = u.prompt_tokens; const completion = u.completion_tokens;
  if (!whole(prompt) || prompt > 1_000_000_000 || !whole(completion) || completion > 1_000_000_000) return undefined;
  let cached = 0;
  if (u.prompt_tokens_details !== undefined) {
    const d = record(u.prompt_tokens_details);
    const c = d?.cached_tokens === undefined ? 0 : d?.cached_tokens;
    if (d === undefined || !whole(c) || c > prompt) return undefined;
    cached = c;
  }
  return { input: prompt - cached, output: completion, cacheRead: cached, cacheWrite: 0 };
}
