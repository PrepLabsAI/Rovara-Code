// OPENROUTER-LIVE PR3: what the gateway does with OpenRouter's LIVE model list (openrouter-catalog.ts). The compiled, 24-hour reviewed tariff and its one-route pin are gone: a row of the
// list is turned into the same `OpenRouterPolicy` the hold, the rates and the request already read (`openRouterEntryPolicy`), so those functions kept their exact money math.
//
// Three price classes (owner 2026-11-29): a LISTED price (held at its dearest listed price, sent to OpenRouter as `max_price`), a FREE model (held at 1 micro, `max_price` all zero) and an
// UNKNOWN price (a router, an unreadable price: held at 1 micro, no `max_price`, settled at what OpenRouter reports). These calls run on the customer's OWN key and are checked after they
// run (server.ts, the `fit` rule); only a listed price needs a worst case to hold.
import { record, whole } from "./model-gateway-token.js";
import type { OpenRouterCatalogEntry } from "./openrouter-catalog.js";
export const OPENROUTER_PRICE_KEYS = ["prompt", "completion", "internal_reasoning", "request", "input_cache_read", "input_cache_write"] as const;
export type OpenRouterPrices = Record<typeof OPENROUTER_PRICE_KEYS[number], string>;
/** The most output tokens one OpenRouter call may ask for, whatever the model allows (owner 2026-11-29: one install constant). */
export const OPENROUTER_MAX_OUTPUT_TOKENS = 32_768;
/** The answer length assumed for a model whose list row does not say (clamped, never refused). */
export const OPENROUTER_DEFAULT_MAX_COMPLETION = 16_384;
/** Whether OpenRouter may try another provider when the first one fails. Off for the first beta proof (one constant to flip). */
export const OPENROUTER_ALLOW_FALLBACKS = false;
/**
 * Whether free and unknown-price models are offered and admitted. Off until Code counts their settled amounts itself (OPENROUTER-LIVE plan 2.7): its run limits, chain shares and
 * setup governor would otherwise count such a call at about $0. The classes are built and tested; this one constant switches them on.
 */
export const OPENROUTER_UNPRICED_ADMITTED = false;
/** Ids that OpenRouter prices differently from the plain model (a per-search charge, a batch discount mode): the hold does not cover them, so they are refused at admission. */
const REFUSED_VARIANTS: ReadonlySet<string> = new Set(["online", "batch"]);
/**
 * The models Rovara proved with real calls on the earlier reviewed list (owner run 2, 2026-11-24): the "Tested" label on the picker. Ids only: no price, no expiry, no part in
 * admission. A model not on it works the same; it only has not been proven by Rovara.
 */
export const OPENROUTER_TESTED_MODELS: ReadonlySet<string> = new Set([
  "aion-labs/aion-2.0",
  "aion-labs/aion-3.0-mini",
  "anthropic/claude-haiku-5.5",
  "deepseek/deepseek-chat-v3.1",
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-pro",
  "elorian/glimpse",
  "google/gemini-3-flash-preview",
  "google/gemini-3.1-flash-lite",
  "google/gemini-3.1-flash-lite-preview",
  "google/gemini-3.5-flash",
  "google/gemini-3.5-flash-lite",
  "google/gemini-3.6-flash",
  "google/gemini-4-hydrogen",
  "google/gemma-4-31b-it",
  "ibm-granite/granite-4.2-8b",
  "kt/midm-k-3.0-pro",
  "liquid/lfm-2.5-24b-a2b",
  "meta/muse-ember",
  "meta/muse-glimmer-30b",
  "minimax/minimax-m2.5",
  "minimax/minimax-m3",
  "minimax/minimax-m3.1-flash",
  "mistralai/mistral-large-4-0",
  "motif-technologies/motif-3",
  "nex-agi/nex-n2.5-pro",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "nvidia/nemotron-3.5-lightning",
  "nvidia/nemotron-3.5-super-vl",
  "openai/gpt-5-mini",
  "openai/gpt-5.1-codex-mini",
  "openai/gpt-5.4-mini",
  "openai/gpt-5.4-nano",
  "openai/gpt-5.6-luna",
  "openai/gpt-6-luna",
  "openai/gpt-oss-20b",
  "particle-ai/particle-1",
  "prism-ml/ternary-bonsai-2-27b",
  "qwen/qwen3.6-27b",
  "qwen/qwen3.7-flash",
  "qwen/qwen3.7-max",
  "qwen/qwen3.7-plus",
  "qwen/qwen3.8-27b",
  "qwen/qwen3.8-flash",
  "qwen/qwen3.8-omni-flash",
  "reflection/beam-1.0-501b-a23b",
  "ricursiveai/ripple-65b-preview",
  "tencent/hy3",
  "tencent/hy4",
  "tencent/hy4-flash",
  "tencent/hy4-preview",
  "thinkingmachines/inkling",
  "thinkingmachines/inkling-2-mini",
  "thinkingmachines/inkling-2-small",
  "thinkingmachines/inkling-small",
  "xiaomi/mimo-v2.5",
  "xiaomi/mimo-v2.6-flash",
  "xiaomi/mimo-v2.6-pro",
  "z-ai/glm-4.5",
  "z-ai/glm-4.5v",
  "z-ai/glm-4.6",
  "z-ai/glm-4.7",
  "z-ai/glm-5",
  "z-ai/glm-5.3-flash",
]);
export type OpenRouterClass = "priced" | "free" | "unknown";
export interface OpenRouterPolicy {
  model: string;
  /** "priced": a listed price; "free": every price zero; "unknown": no price to hold (a router or an unreadable price). */
  class: OpenRouterClass;
  /** The dearest listed price of every kind (the base and every condition); "0" for a price the list does not name, and for every kind of a free or unknown row. */
  pricing: OpenRouterPrices;
  /** The most output tokens a call may ask for: the model's own longest answer (16,384 when the list does not say), at most OPENROUTER_MAX_OUTPUT_TOKENS. */
  max_completion_tokens: number;
  /** The list row's own hash: a refresh moves a run's price authorization only when THIS model's row changed. */
  hash: string;
  /** Set when the row lists no cache-write price: the gateway never requests a write and stops the call if one is reported (server.ts, source-stop.ts). */
  cacheWriteBasis?: "never_requested_enforced";
}
/** What the gateway reads of OpenRouter's list (OpenRouterCatalogSource satisfies it). */
export interface OpenRouterRows {
  entry(id: string): OpenRouterCatalogEntry | undefined;
  entries(): readonly OpenRouterCatalogEntry[];
  /** When the list was last fetched (epoch ms), or undefined when none was ever read. */
  fetchedAt(): number | undefined;
  /** Whether free and unknown-price models are offered and admitted (OPENROUTER_UNPRICED_ADMITTED unless a test says otherwise). */
  readonly unpricedAdmitted: boolean;
}
const SCALE = 10n ** 18n;
/** USD at 18 decimal places, no binary floating arithmetic. Refuse excess precision. */
export function openRouterDecimal(value: string): bigint {
 const m = /^(\d{1,24})(?:\.(\d{1,24}))?(?:e([+-]?\d{1,2}))?$/iu.exec(value);
 if (!m) throw new Error("unbounded tariff");
 const digits = BigInt(m[1]! + (m[2] ?? ""));
 const power = 18 + Number(m[3] ?? 0) - (m[2]?.length ?? 0);
 if (Math.abs(power) > 60) throw new Error("unbounded tariff");
 if (power < 0 && digits % (10n ** BigInt(-power)) !== 0n) throw new Error("unbounded tariff");
 return power < 0 ? digits / (10n ** BigInt(-power)) : digits * 10n ** BigInt(power);
}
function decimalText(value: bigint, places: number): string {
 const s = value.toString().padStart(places + 1, "0");
 return places === 0 ? s : `${s.slice(0, -places)}.${s.slice(-places)}`.replace(/\.?0+$/u, "");
}
/** Models pricing is USD/token; provider.max_price is USD/M tokens. */
export function perMillionPrice(value: string): string { return decimalText(openRouterDecimal(value), 12); }
function wireNumber(value: string): number {
 const n = Number(value);
 // JSON's shortest number spelling must describe exactly the intended decimal.
 if (!Number.isFinite(n) || openRouterDecimal(String(n)) !== openRouterDecimal(value)) throw new Error("unrepresentable price cap");
 return n;
}
const ZERO_PRICES: OpenRouterPrices = Object.freeze({ prompt: "0", completion: "0", internal_reasoning: "0", request: "0", input_cache_read: "0", input_cache_write: "0" });
/** The variant word of an id (`vendor/model:free` gives "free"), or undefined. */
const variantOf = (id: string): string | undefined => { const at = id.indexOf(":"); return at < 0 ? undefined : id.slice(at + 1); };
/**
 * One live list row as the policy the money functions read; undefined when the row cannot be held or sent as is (no row, a refused variant, a price the money core cannot carry).
 * Everything else about the row (is it offered, is it admitted) is the caller's: see OPENROUTER_UNPRICED_ADMITTED.
 */
export function openRouterEntryPolicy(entry: OpenRouterCatalogEntry | undefined): OpenRouterPolicy | undefined {
 if (entry === undefined || entry.id.length > 128) return undefined;
 const variant = variantOf(entry.id);
 if (variant !== undefined && REFUSED_VARIANTS.has(variant)) return undefined;
 const max = Math.min(entry.maxCompletion ?? OPENROUTER_DEFAULT_MAX_COMPLETION, OPENROUTER_MAX_OUTPUT_TOKENS);
 if (!whole(max) || max < 1) return undefined;
 const base = { model: entry.id, max_completion_tokens: max, hash: entry.hash };
 if (!entry.priceKnown) return { ...base, class: "unknown", pricing: { ...ZERO_PRICES } };
 const worst = record(entry.worstCase);
 if (worst === undefined) return undefined;
 const pricing = { ...ZERO_PRICES };
 try {
  for (const key of OPENROUTER_PRICE_KEYS) {
   const value = worst[key];
   if (value === undefined) continue;
   if (typeof value !== "string") return undefined;
   const amount = openRouterDecimal(value);
   // Token rates must also fit the money core's whole micro-USD/M contract exactly (the list rounds every price up to it).
   if (key !== "request" && (amount % 1_000_000n !== 0n || amount / 1_000_000n > BigInt(Number.MAX_SAFE_INTEGER))) return undefined;
   wireNumber(key === "request" ? value : perMillionPrice(value));
   pricing[key] = value;
  }
 } catch { return undefined; }
 if (entry.isFree) return openRouterDecimal(pricing.prompt) === 0n && openRouterDecimal(pricing.completion) === 0n ? { ...base, class: "free", pricing } : undefined;
 if (openRouterDecimal(pricing.prompt) <= 0n || openRouterDecimal(pricing.completion) <= 0n) return undefined;
 // A row that lists no cache-write price is held with none: the gateway never requests a write, and a reported one stops the call (the same promise the reviewed rows carried).
 return { ...base, class: "priced", pricing, ...(openRouterDecimal(pricing.input_cache_write) === 0n ? { cacheWriteBasis: "never_requested_enforced" as const } : {}) };
}
/** The policy of a model by name, from the live list (undefined: not on it, or not holdable). */
export function openRouterPolicyOf(rows: OpenRouterRows | undefined, model: string): OpenRouterPolicy | undefined { return openRouterEntryPolicy(rows?.entry(model)); }
/** Whether this policy may be offered and admitted now (a listed price always; free and unknown only where the constant allows). */
export const openRouterAdmitted = (policy: OpenRouterPolicy | undefined, unpricedAdmitted: boolean | undefined): policy is OpenRouterPolicy => policy !== undefined && (policy.class === "priced" || unpricedAdmitted === true);
/** The policy of a model by name when it may be offered and admitted now. */
export const openRouterAdmittedPolicy = (rows: OpenRouterRows | undefined, model: string): OpenRouterPolicy | undefined => { const policy = openRouterPolicyOf(rows, model); return openRouterAdmitted(policy, rows?.unpricedAdmitted) ? policy : undefined; };
/** No explicit cache directives may reach OpenRouter, including inside messages/tools.
 * Anthropic cache_control markers are stripped by the translator before this boundary.
 */
function hasCachingHint(value: unknown): boolean {
 if (Array.isArray(value)) return value.some(hasCachingHint);
 const object = record(value);
 return object !== undefined && Object.entries(object).some(([key, v]) =>
  ["cache_control", "caching", "cache", "prompt_cache_key", "prompt_cache_retention", "prompt_caching"].includes(key) || hasCachingHint(v));
}
/**
 * The request OpenRouter gets: the caller's own fields (whitelisted), plus `provider` with no route pin: `require_parameters`, no fallback to another provider (OPENROUTER_ALLOW_FALLBACKS),
 * `data_collection: "deny"` for every paid model (a `:free` model cannot be given it), and `max_price` at the row's dearest listed price where a price is known (all zero for a free model;
 * nothing for an unknown price: nothing to say). OpenRouter then refuses to route above it, so a stale list can fail a call but cannot make it dearer than its hold. No `reasoning` object
 * is sent (the model's own default): reasoning tokens are output inside max_tokens, which the hold already covers.
 */
export function openRouterRequest(body: Record<string, unknown>, policy: OpenRouterPolicy): Record<string, unknown> | undefined {
 const allowed = ["model", "messages", "max_tokens", "stream", "temperature", "top_p", "stop", "tools", "tool_choice", "parallel_tool_calls", "stream_options", "usage"];
 // Only client function tools are supported: no provider search tools (including future variants).
 if (hasCachingHint(body) || (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(t => record(t)?.type !== "function"))) ||
     typeof body.model !== "string" || body.model !== policy.model || Object.keys(body).some(k => !allowed.includes(k)) || !whole(body.max_tokens) || body.max_tokens < 1 || body.max_tokens > policy.max_completion_tokens ||
     !Array.isArray(body.messages) || body.messages.some(v => { const m = record(v); return m === undefined || !(typeof m.content === "string" || (m.role === "assistant" && m.content === null)); })) return undefined;
 const output = openRouterDecimal(policy.pricing.completion) >= openRouterDecimal(policy.pricing.internal_reasoning) ? policy.pricing.completion : policy.pricing.internal_reasoning;
 const maxPrice = policy.class === "unknown" ? undefined : { prompt: wireNumber(perMillionPrice(policy.pricing.prompt)), completion: wireNumber(perMillionPrice(output)), request: wireNumber(policy.pricing.request) };
 return { ...body, usage: { include: true },
  provider: { allow_fallbacks: OPENROUTER_ALLOW_FALLBACKS, require_parameters: true, ...(variantOf(policy.model) === "free" ? {} : { data_collection: "deny" }), ...(maxPrice === undefined ? {} : { max_price: maxPrice }) } };
}
/** Every prompt token may be a priced cache write; cache reads never make the hold smaller.
 * An absent write fee is zero only with the no-write promise; unexpected reported writes retain the hold/debit provisionally and stop the source.
 * OpenRouter bills reasoning as output: the full combined output limit uses the dearer completion/reasoning rate even when the separate reasoning field is absent (zero).
 * No extra reasoning budget is added outside maxTokens. A free or unknown-price model has no worst case: it is held at one micro (nothing to reserve; settled at what is reported).
 */
export function openRouterHold(policy: OpenRouterPolicy, maxPromptTokens: number, maxTokens: number): number {
 if (!whole(maxPromptTokens) || !whole(maxTokens) || maxTokens < 1 || maxTokens > policy.max_completion_tokens) throw new Error("request not allowed");
 if (policy.class !== "priced") return 1;
 const p = policy.pricing; const max = (a: string, b: string) => openRouterDecimal(a) > openRouterDecimal(b) ? openRouterDecimal(a) : openRouterDecimal(b);
 const usd = BigInt(maxPromptTokens) * (max(p.prompt, p.input_cache_read) + openRouterDecimal(p.input_cache_write)) + BigInt(maxTokens) * max(p.completion, p.internal_reasoning) + openRouterDecimal(p.request);
 const micros = (usd * 1_000_000n + SCALE - 1n) / SCALE;
 if (micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("request not allowed");
 return Number(micros);
}
/** When more models could be offered than the list's cap (OFFERED_OPENROUTER_MAX), the best-known families come first, in this order (by OpenRouter id prefix); every other model ranks after them. */
export const OPENROUTER_FAMILY_PREFIXES = Object.freeze(["openai/", "anthropic/", "google/", "mistralai/", "meta-llama/", "deepseek/", "qwen/"] as const);
/** The reference prompt size of the cross-model cap order. */
export const OPENROUTER_REFERENCE_PROMPT_TOKENS = 100_000;
export function openRouterFamilyRank(model: string): number {
 const index = OPENROUTER_FAMILY_PREFIXES.findIndex(prefix => model.startsWith(prefix));
 return index === -1 ? OPENROUTER_FAMILY_PREFIXES.length : index;
}
/** The one cap order of the offered list. Pure and deterministic. Ascending by: (1) family rank, (2) the gateway hold at OPENROUTER_REFERENCE_PROMPT_TOKENS and ONE common output size (the smallest
 * ceiling among the given policies; price, not ceiling), (3) the dearer of completion / internal_reasoning price, (4) prompt price, (5) lower max_completion_tokens, (6) model by code-point order.
 * `max` is the cap; the rest are `dropped`, also in order. At or under `max` the order is NOT changed (nothing is dropped).
 */
export function openRouterCapOrder<T extends OpenRouterPolicy>(policies: readonly T[], max: number): { kept: T[]; dropped: T[] } {
 if (policies.length <= max) return { kept: [...policies], dropped: [] };
 const size = Math.min(...policies.map(p => p.max_completion_tokens));
 const dearer = (p: OpenRouterPolicy) => { const a = openRouterDecimal(p.pricing.completion); const b = openRouterDecimal(p.pricing.internal_reasoning); return a > b ? a : b; };
 const keyed = policies.map(policy => ({ policy, key: [openRouterFamilyRank(policy.model), BigInt(openRouterHold(policy, OPENROUTER_REFERENCE_PROMPT_TOKENS, size)), dearer(policy), openRouterDecimal(policy.pricing.prompt), BigInt(policy.max_completion_tokens), policy.model] as const }));
 keyed.sort((a, b) => { for (let i = 0; i < a.key.length; i++) if (a.key[i]! !== b.key[i]!) return a.key[i]! < b.key[i]! ? -1 : 1; return 0; });
 const ordered = keyed.map(k => k.policy);
 return { kept: ordered.slice(0, max), dropped: ordered.slice(max) };
}
export function openRouterRates(policy: OpenRouterPolicy) {
 const rate = (s: string) => Number(openRouterDecimal(s) / 1_000_000n);
 // A row with the no-write basis lists NO write price. If a write is ever reported anyway, its tokens are rated at the HIGHEST listed per-token price
 // (never the zero the row stores), so the settle floor max(hold, reported cost, token cost) cannot undercut the true bill.
 const noWrite = policy.cacheWriteBasis === "never_requested_enforced";
 const write = noWrite ? Math.max(rate(policy.pricing.prompt), rate(policy.pricing.completion), rate(policy.pricing.internal_reasoning), rate(policy.pricing.input_cache_read))
  : Math.max(rate(policy.pricing.prompt), rate(policy.pricing.input_cache_write));
 return { inputMicrosPerMTok: rate(policy.pricing.prompt), outputMicrosPerMTok: Math.max(rate(policy.pricing.completion), rate(policy.pricing.internal_reasoning)),
  cacheReadMicrosPerMTok: rate(policy.pricing.input_cache_read), cacheWrite5mMicrosPerMTok: write, cacheWrite1hMicrosPerMTok: write,
  estimated: false, priceVersion: 1 };
}
