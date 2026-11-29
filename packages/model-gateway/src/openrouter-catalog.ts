// OPENROUTER-LIVE PR2: OpenRouter's public model list (GET https://openrouter.ai/api/v1/models, no key), kept by the daily price job as its own item of the prices table.
// Nothing reads it for a price yet (PR3 does). It is deliberately NOT a third source inside the price snapshot: the shared price core's drift and shrink checks run over
// every identity, and a bad OpenRouter feed must never reach the Anthropic, OpenAI or Bedrock prices.
//
// Rules (owner 2026-11-29): the last good list is served until a new one is fetched (no age ever expires it); an unreadable price is "price unknown", never an invented
// number; a price is kept as OpenRouter's decimal string (USD per token) rounded UP to the whole micro-dollar per million tokens, so the money core's exact decimal math reads it as is.
import { createHash } from "node:crypto";
import { record, whole } from "./model-gateway-token.js";
import { DynamoChunkedItem } from "./dynamo-prices.js";
import type { Dynamo } from "./dynamo.js";
import { MAX_ENTRIES_PER_SOURCE, DRIFT_FACTOR, PRICE_MAX, SHRINK_FLOOR } from "./price-constants.js";
import { OFFERED_MODEL_NAME } from "./offered-models.js";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
/** The prices a row may carry: USD per token, except `request` (USD per call). The tariff's own six keys (openrouter-policy.ts OPENROUTER_PRICE_KEYS). */
export const OPENROUTER_LIST_PRICE_KEYS = ["prompt", "completion", "internal_reasoning", "request", "input_cache_read", "input_cache_write"] as const;
export type OpenRouterListPriceKey = typeof OPENROUTER_LIST_PRICE_KEYS[number];
export type OpenRouterListPrices = Partial<Record<OpenRouterListPriceKey, string>>;
/** The fewest usable models a list must hold to be believed (OpenRouter lists hundreds). */
export const MIN_OPENROUTER_MODELS = 50;
export const OPENROUTER_MAX_BYTES = 16_000_000;

export interface OpenRouterCatalogEntry {
  id: string;
  canonicalSlug?: string;
  name: string;
  /** False for a router (price -1), a missing price or an unreadable one: no price is stored then, never a guess. */
  priceKnown: boolean;
  /** Prompt and completion both exactly zero. */
  isFree: boolean;
  /** The listed (default) prices. Only when priceKnown. */
  pricing?: OpenRouterListPrices;
  /** Each price's dearest value over the listed one and every condition of `overrides` (a long prompt, a time of day); the one-hour cache write counts as a cache write. Only when priceKnown. */
  worstCase?: OpenRouterListPrices;
  contextLength: number;
  /** The model's own longest answer (top_provider.max_completion_tokens); null when OpenRouter does not say. */
  maxCompletion: number | null;
  supportsReasoning: boolean;
  /** The model's last day (YYYY-MM-DD), or null. */
  expirationDate: string | null;
  /** Set when the last run saw a price 100 times away from this one and kept this one for a run: the hash of that unconfirmed price. */
  heldPriceHash?: string;
  /** SHA-256 of the row without `hash` and `heldPriceHash`: a daily refresh only moves a run's price authorization when THIS model's row changed. */
  hash: string;
}
export interface OpenRouterCatalogSnapshot { version: number; fetchedAt: number; count: number; entries: OpenRouterCatalogEntry[] }

const SCALE = 10n ** 18n;
const STEP = 10n ** 6n; // twelve decimals of USD per token = a whole micro-dollar per million tokens
const TOKEN_PRICE_MAX = BigInt(PRICE_MAX) * 10n ** 6n; // USD per token x 1e18 that equals PRICE_MAX micro-dollars per million tokens
const REQUEST_PRICE_MAX = 1_000n * SCALE;
/** USD (decimal text) rounded UP to the step, at 18 places; undefined when it is not a plain non-negative decimal. */
function parseUsd(value: unknown): bigint | undefined {
  if (typeof value !== "string") return undefined;
  const m = /^(\d{1,12})(?:\.(\d{1,40}))?$/u.exec(value);
  if (m === null) return undefined;
  const fraction = m[2] ?? "";
  const exact = BigInt(m[1]!) * SCALE + BigInt(fraction.slice(0, 18).padEnd(18, "0"));
  const total = exact + (/[1-9]/u.test(fraction.slice(18)) ? 1n : 0n);
  return ((total + STEP - 1n) / STEP) * STEP;
}
function usdText(value: bigint): string {
  const digits = value.toString().padStart(19, "0");
  return `${digits.slice(0, -18)}.${digits.slice(-18)}`.replace(/\.?0+$/u, "");
}

type PriceKey = OpenRouterListPriceKey | "input_cache_write_1h";
type Amounts = Partial<Record<PriceKey, bigint>>;
const USED_KEYS: readonly PriceKey[] = [...OPENROUTER_LIST_PRICE_KEYS, "input_cache_write_1h"];
const limitOf = (key: PriceKey): bigint => key === "request" ? REQUEST_PRICE_MAX : TOKEN_PRICE_MAX;
/**
 * One price table (the listed prices, or one condition's) as exact numbers rounded up. "unknown": a router (-1), a missing prompt or completion (`both`), or a price in a field the hold uses that
 * is unreadable or negative. "too-dear": a price beyond what the money core holds ($1,000 per million tokens): the model is not kept at all. Fields the hold never uses (images, search, audio) are ignored.
 */
function readPrices(table: Record<string, unknown>, both: boolean): Amounts | "unknown" | "too-dear" {
  const out: Amounts = {}; let unknown = false;
  for (const key of USED_KEYS) {
    if (!Object.hasOwn(table, key)) continue;
    const raw = table[key];
    const amount = parseUsd(raw);
    if (amount === undefined) { unknown = true; continue; }
    if (amount > limitOf(key)) return "too-dear";
    out[key] = amount;
  }
  if (unknown || (both && (out.prompt === undefined || out.completion === undefined))) return "unknown";
  return out;
}
const dearer = (a: bigint | undefined, b: bigint | undefined): bigint | undefined => a === undefined ? b : b === undefined ? a : a > b ? a : b;
/** The six prices as text; for the dearest-case row the one-hour cache write counts as a cache write. */
function textOf(amounts: Amounts, dearest: boolean): OpenRouterListPrices {
  const out: OpenRouterListPrices = {};
  for (const key of OPENROUTER_LIST_PRICE_KEYS) {
    const amount = key === "input_cache_write" && dearest ? dearer(amounts.input_cache_write, amounts.input_cache_write_1h) : amounts[key];
    if (amount !== undefined) out[key] = usdText(amount);
  }
  return out;
}

type Row = Omit<OpenRouterCatalogEntry, "hash" | "heldPriceHash">;
const seal = (row: Row, heldPriceHash?: string): OpenRouterCatalogEntry => ({ ...row, ...(heldPriceHash === undefined ? {} : { heldPriceHash }), hash: createHash("sha256").update(JSON.stringify(row)).digest("hex") });
const priceHash = (row: Row): string => createHash("sha256").update(JSON.stringify([row.priceKnown, row.pricing, row.worstCase])).digest("hex");

/** One of OpenRouter's rows as a catalog row, or undefined when an agent cannot use it (no text answer, no tool calls, expired, a name Rovara cannot offer, a price beyond the money core). */
function rowOf(raw: unknown, now: number): Row | undefined {
  const r = record(raw);
  if (r === undefined || typeof r.id !== "string" || !OFFERED_MODEL_NAME.test(r.id) || !r.id.includes("/")) return undefined;
  const outputs = record(r.architecture)?.output_modalities;
  const supported = r.supported_parameters;
  if (!Array.isArray(outputs) || !outputs.includes("text") || !Array.isArray(supported) || !supported.includes("tools")) return undefined;
  let expirationDate: string | null = null;
  if (r.expiration_date !== null && r.expiration_date !== undefined) {
    // The model's last day is the date itself, to the end of that UTC day.
    if (typeof r.expiration_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(r.expiration_date) || Number.isNaN(Date.parse(r.expiration_date)) || Date.parse(r.expiration_date) + 86_400_000 <= now) return undefined;
    expirationDate = r.expiration_date;
  }
  const top = record(r.top_provider);
  const window = whole(r.context_length) && r.context_length >= 1 ? r.context_length : whole(top?.context_length) && top.context_length >= 1 ? top.context_length : undefined;
  if (window === undefined) return undefined;
  const longest = top?.max_completion_tokens;
  const slug = typeof r.canonical_slug === "string" && /^[~A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(r.canonical_slug) ? r.canonical_slug : undefined;
  const table = record(r.pricing);
  const listed = table === undefined ? "unknown" : readPrices(table, true);
  if (listed === "too-dear") return undefined;
  let pricing: OpenRouterListPrices | undefined; let worstCase: OpenRouterListPrices | undefined;
  if (listed !== "unknown") {
    const worst: Amounts = { ...listed }; let unreadable = false;
    for (const condition of Array.isArray(table?.overrides) ? table.overrides as unknown[] : []) {
      const o = record(condition);
      const amounts = o === undefined ? "unknown" : readPrices(o, false);
      if (amounts === "too-dear") return undefined;
      if (amounts === "unknown") { unreadable = true; continue; }
      for (const key of USED_KEYS) { const best = dearer(worst[key], amounts[key]); if (best !== undefined) worst[key] = best; }
    }
    if (!unreadable) { pricing = textOf(listed, false); worstCase = textOf(worst, true); }
  }
  return {
    id: r.id, ...(slug === undefined ? {} : { canonicalSlug: slug }),
    name: typeof r.name === "string" ? [...r.name].filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127).join("").slice(0, 200) : r.id,
    priceKnown: pricing !== undefined, isFree: pricing !== undefined && pricing.prompt === "0" && pricing.completion === "0",
    ...(pricing === undefined || worstCase === undefined ? {} : { pricing, worstCase }),
    contextLength: window, maxCompletion: whole(longest) && longest >= 1 && longest <= 10_000_000 ? longest : null,
    supportsReasoning: supported.includes("reasoning"), expirationDate,
  };
}

/** A prompt or completion price that moved 100 times or more, or between zero and not zero. */
function drifted(next: OpenRouterListPrices | undefined, last: OpenRouterListPrices | undefined): boolean {
  if (next === undefined || last === undefined) return false;
  for (const key of ["prompt", "completion"] as const) {
    const a = parseUsd(next[key]) ?? 0n; const b = parseUsd(last[key]) ?? 0n;
    if (a === b) continue;
    if (a === 0n || b === 0n || a * BigInt(DRIFT_FACTOR) <= b || b * BigInt(DRIFT_FACTOR) <= a) return true;
  }
  return false;
}

export type OpenRouterListResult = { ok: true; entries: OpenRouterCatalogEntry[]; skipped: number; held: number } | { ok: false; reason: string };
/**
 * OpenRouter's `data` rows (or the whole answer) as the catalog rows to store, checked against the last good list: fewer than 50 usable models, or a fifth of the last list gone, is not
 * believed (nothing replaces the last good list); a model whose price moved 100 times keeps its last price for one run and takes the new one when the next run says the same.
 */
export function catalogFromModels(data: unknown, now: number, options: { previous?: readonly OpenRouterCatalogEntry[]; minModels?: number } = {}): OpenRouterListResult {
  const answer = record(data);
  const rows = Array.isArray(data) ? data : answer !== undefined && Array.isArray(answer.data) ? answer.data as unknown[] : undefined;
  if (rows === undefined || rows.length > MAX_ENTRIES_PER_SOURCE || !whole(now)) return { ok: false, reason: "invalid source" };
  const previous = new Map((options.previous ?? []).map((entry) => [entry.id, entry]));
  const byId = new Map<string, OpenRouterCatalogEntry>(); let skipped = 0; let held = 0;
  for (const raw of rows) {
    const row = rowOf(raw, now);
    if (row === undefined || byId.has(row.id)) { skipped++; continue; }
    const last = previous.get(row.id);
    if (last !== undefined && drifted(row.pricing, last.pricing)) {
      const candidate = priceHash(row);
      if (last.heldPriceHash !== candidate) {
        held++;
        byId.set(row.id, seal({
          id: row.id, ...(row.canonicalSlug === undefined ? {} : { canonicalSlug: row.canonicalSlug }), name: row.name, priceKnown: last.priceKnown, isFree: last.isFree,
          ...(last.pricing === undefined ? {} : { pricing: last.pricing }), ...(last.worstCase === undefined ? {} : { worstCase: last.worstCase }),
          contextLength: row.contextLength, maxCompletion: row.maxCompletion, supportsReasoning: row.supportsReasoning, expirationDate: row.expirationDate,
        }, candidate));
        continue;
      }
    }
    byId.set(row.id, seal(row));
  }
  const min = options.minModels ?? MIN_OPENROUTER_MODELS;
  if (byId.size < min) return { ok: false, reason: "too few models" };
  if (byId.size < previous.size * SHRINK_FLOOR) return { ok: false, reason: "list shrank" };
  return { ok: true, entries: [...byId.values()].sort((a, b) => a.id < b.id ? -1 : 1), skipped, held };
}

const PRICE_TEXT = (value: unknown): boolean => typeof value === "string" && parseUsd(value) !== undefined && usdText(parseUsd(value)!) === value;
const validPrices = (value: unknown): value is OpenRouterListPrices => {
  const v = record(value);
  return v !== undefined && Object.entries(v).every(([key, amount]) => OPENROUTER_LIST_PRICE_KEYS.some((k) => k === key) && PRICE_TEXT(amount));
};
function validEntry(value: unknown): value is OpenRouterCatalogEntry {
  const e = record(value);
  if (e === undefined || typeof e.id !== "string" || !OFFERED_MODEL_NAME.test(e.id) || typeof e.name !== "string" || e.name.length > 200 || typeof e.priceKnown !== "boolean" || typeof e.isFree !== "boolean") return false;
  if (!whole(e.contextLength) || e.contextLength < 1 || !(e.maxCompletion === null || (whole(e.maxCompletion) && e.maxCompletion >= 1)) || typeof e.supportsReasoning !== "boolean") return false;
  if (!(e.expirationDate === null || (typeof e.expirationDate === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(e.expirationDate))) || typeof e.hash !== "string" || !/^[0-9a-f]{64}$/u.test(e.hash)) return false;
  if (e.heldPriceHash !== undefined && (typeof e.heldPriceHash !== "string" || !/^[0-9a-f]{64}$/u.test(e.heldPriceHash))) return false;
  if (e.canonicalSlug !== undefined && typeof e.canonicalSlug !== "string") return false;
  if (e.priceKnown) return validPrices(e.pricing) && validPrices(e.worstCase) && typeof e.pricing.prompt === "string" && typeof e.pricing.completion === "string";
  return e.pricing === undefined && e.worstCase === undefined && !e.isFree;
}
export function validCatalog(value: unknown): value is OpenRouterCatalogSnapshot {
  const v = record(value);
  if (v === undefined || !whole(v.version) || v.version < 1 || !whole(v.fetchedAt) || !Array.isArray(v.entries) || v.entries.length > MAX_ENTRIES_PER_SOURCE || v.count !== v.entries.length) return false;
  const ids = new Set<string>();
  for (const entry of v.entries as unknown[]) {
    if (!validEntry(entry) || ids.has(entry.id)) return false;
    ids.add(entry.id);
  }
  return true;
}

export interface OpenRouterCatalogStore { load(): Promise<OpenRouterCatalogSnapshot | undefined>; save(snapshot: OpenRouterCatalogSnapshot, expectedVersion: number): Promise<boolean> }
/** The list in the prices table under its own keys (OPENROUTER#HEAD, OPENROUTER#SLOT#s#i); the price snapshot's own head and slots are untouched. */
export class DynamoOpenRouterCatalogStore extends DynamoChunkedItem<OpenRouterCatalogSnapshot> implements OpenRouterCatalogStore {
  constructor(db: Dynamo, table: string) { super(db, table, "OPENROUTER#", validCatalog); }
}

/**
 * One refresh: fetch against the last good list, and move the stored list forward (compare-and-set on its version) only with a believed one. Any failure, from the fetch or the
 * save, leaves the last good list serving.
 */
export async function refreshOpenRouterCatalog(input: { store: OpenRouterCatalogStore; fetch: (previous: OpenRouterCatalogSnapshot | undefined) => Promise<OpenRouterListResult>; now: number }): Promise<{ ok: boolean; count: number }> {
  try {
    const prior = await input.store.load();
    if (prior !== undefined && !validCatalog(prior)) return { ok: false, count: 0 };
    const result = await input.fetch(prior);
    if (!result.ok || input.now < (prior?.fetchedAt ?? 0)) return { ok: false, count: 0 };
    const next: OpenRouterCatalogSnapshot = { version: (prior?.version ?? 0) + 1, fetchedAt: input.now, count: result.entries.length, entries: result.entries };
    if (!validCatalog(next) || !await input.store.save(next, prior?.version ?? 0)) return { ok: false, count: 0 };
    return { ok: true, count: next.count };
  } catch { return { ok: false, count: 0 }; }
}

/**
 * The gateway's in-memory copy of the list. Loaded at start and every maintenance pass; a read that fails, is damaged, or is older than the copy it has keeps the copy. NO age ever
 * expires it (owner 2026-11-29: serve the last good list until a new one is fetched; an alarm says when the daily fetch has been failing for a day).
 */
export class OpenRouterCatalogSource {
  #snapshot: OpenRouterCatalogSnapshot | undefined;
  #byId = new Map<string, OpenRouterCatalogEntry>();
  constructor(private readonly store: Pick<OpenRouterCatalogStore, "load">, private readonly options: { now?: () => number } = {}) {}
  async reload(): Promise<void> {
    let loaded: OpenRouterCatalogSnapshot | undefined;
    try { loaded = await this.store.load(); } catch { return; }
    if (loaded === undefined || !validCatalog(loaded)) return;
    if (this.#snapshot !== undefined && loaded.version < this.#snapshot.version) return;
    this.#snapshot = loaded;
    this.#byId = new Map(loaded.entries.map((entry) => [entry.id, entry]));
  }
  entry(id: string): OpenRouterCatalogEntry | undefined { return this.#byId.get(id); }
  entries(): readonly OpenRouterCatalogEntry[] { return this.#snapshot?.entries ?? []; }
  health(): { fetchedAt?: number; ageMs?: number; count: number } {
    if (this.#snapshot === undefined) return { count: 0 };
    return { fetchedAt: this.#snapshot.fetchedAt, ageMs: Math.max(0, (this.options.now ?? Date.now)() - this.#snapshot.fetchedAt), count: this.#snapshot.count };
  }
}
