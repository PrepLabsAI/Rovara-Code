// The serving process's live view of the catalogs and the operator's overlay: what is offered right now, read from memory on every call and refreshed from the prices table in the
// background. Nothing here is a copy that can drift: a refresh replaces the whole view, a failed refresh keeps the last good one (and a gateway that has never read one serves exactly
// the hard-coded seeds it always served), and the same view feeds the offered-models answer, the agent route's admission and the rate quote.
//
//   Rovara AI      seeds (the allow-list env, as before) + the catalog's offered models; the deploy's disabled list (as before) changed by the operator's hide and unhide; a seed the catalog knows and
//                  has not offered (no exact price, or a probe that FAILED for its current version) is held back. A seed still waiting for its check stays offered and usable.
//   OpenAI key     seeds (OPENAI_KEY_AGENT_MODELS, and the retiring models until their date: openAiKeySeeds) + the catalog's offered models, minus hidden and minus a seed the catalog holds back.
//   Anthropic key  seeds (ANTHROPIC_KEY_AGENT_MODELS) + the catalog's offered models, minus hidden and minus a seed the catalog holds back.
//   A retiring model (the provider's LEGACY), seed or discovered, is offered but listed after every model that is not retiring, so it is never the first name a default falls back to.
//   OpenRouter     its own live list, minus hidden.
import { catalogCheck, modelOffered, modelState, type CatalogModel, type CatalogSnapshot, type CatalogSource, type HideSource, type ProbeReason } from "./gateway-model-catalog.js";
import { overlayKey, type CatalogOverlay } from "./model-catalog-store.js";
import { mergedRatings, ratingNameOf, strengthPositions, type ModelRatings } from "./model-rating-view.js";
import type { RatingItem } from "./model-rating-store.js";
import type { OpenRouterRows } from "./openrouter-policy.js";
import type { OpenRouterCatalogEntry } from "./openrouter-catalog.js";

export interface CatalogReaders {
  catalog: Readonly<Record<CatalogSource, { load(): Promise<CatalogSnapshot | undefined> }>>;
  overlay: { overlay(): Promise<CatalogOverlay> };
  /** The stored ratings (model-rating-store.ts). Absent: the seed's stop-gap rows alone. */
  ratings?: { readAll(): Promise<RatingItem[]> };
}
/** How often the view reads the table again (a hide reaches every task within this and one request). */
export const CATALOG_VIEW_REFRESH_MS = 30_000;

/** A Map that always answers from the view's current contents (the allow-list is passed around as one object, so it must change under its holders). */
class LiveMap implements ReadonlyMap<string, string> {
  #inner: ReadonlyMap<string, string>;
  constructor(initial: ReadonlyMap<string, string>) { this.#inner = initial; }
  replace(next: ReadonlyMap<string, string>): void { this.#inner = next; }
  get size(): number { return this.#inner.size; }
  get(key: string): string | undefined { return this.#inner.get(key); }
  has(key: string): boolean { return this.#inner.has(key); }
  forEach(callback: (value: string, key: string, map: ReadonlyMap<string, string>) => void, thisArg?: unknown): void { this.#inner.forEach((value, key) => { callback.call(thisArg, value, key, this); }); }
  entries(): MapIterator<[string, string]> { return this.#inner.entries(); }
  keys(): MapIterator<string> { return this.#inner.keys(); }
  values(): MapIterator<string> { return this.#inner.values(); }
  [Symbol.iterator](): MapIterator<[string, string]> { return this.#inner[Symbol.iterator](); }
}
class LiveSet implements ReadonlySet<string> {
  #inner: ReadonlySet<string>;
  constructor(initial: ReadonlySet<string>) { this.#inner = initial; }
  replace(next: ReadonlySet<string>): void { this.#inner = next; }
  get size(): number { return this.#inner.size; }
  has(value: string): boolean { return this.#inner.has(value); }
  forEach(callback: (value: string, value2: string, set: ReadonlySet<string>) => void, thisArg?: unknown): void { this.#inner.forEach((value) => { callback.call(thisArg, value, value, this); }); }
  entries(): SetIterator<[string, string]> { return this.#inner.entries(); }
  keys(): SetIterator<string> { return this.#inner.keys(); }
  values(): SetIterator<string> { return this.#inner.values(); }
  [Symbol.iterator](): SetIterator<string> { return this.#inner[Symbol.iterator](); }
}

export type KeyCatalogSource = "openai" | "anthropic";
export class CatalogLive {
  #snapshots: Partial<Record<CatalogSource, CatalogSnapshot>> = {};
  #overlay: CatalogOverlay = { version: 0, entries: {} };
  #ratings: ReadonlyMap<string, ModelRatings> = mergedRatings([]);
  #positions: ReadonlyMap<string, number> = strengthPositions(this.#ratings);
  #maps: Array<{ seed: ReadonlyMap<string, string>; map: LiveMap }> = [];
  #sets: Array<{ seed: ReadonlySet<string>; set: LiveSet }> = [];
  #timer: { unref?(): void } | undefined;
  constructor(private readonly readers: CatalogReaders) {}

  /** The operator's decision for a model: true hidden, false explicitly shown, undefined none. */
  hidden(source: HideSource, name: string): boolean | undefined { return this.#overlay.entries[overlayKey(source, name)]?.hidden; }
  /** The catalog's models of one source that are offered now (seeds are not repeated here: they come from the constants). */
  #live(source: CatalogSource): CatalogModel[] {
    const offered = (this.#snapshots[source]?.models ?? []).filter((m) => m.origin === "discovered" && modelOffered(m, this.hidden(source, m.name)));
    return [...offered.filter((m) => m.retiring !== true), ...offered.filter((m) => m.retiring === true)];
  }
  /** Whether any catalog has been read: a gateway whose table holds none (the catalog is not switched on for it) names no model, so its offered list stays exactly as an older reader takes it. */
  loaded(): boolean { return Object.keys(this.#snapshots).length > 0; }
  /** The display name the catalog holds for a model (its own record's, stored when the model was discovered), or undefined (a seed no list has named, a model the catalog does not know). */
  displayName(source: CatalogSource, name: string): string | undefined { return this.#snapshots[source]?.models.find((m) => m.name === name)?.displayName; }
  /** Every catalog model of a source with its state, for the operator's list. */
  snapshot(source: CatalogSource): CatalogSnapshot | undefined { return this.#snapshots[source]; }

  /** The catalog's record of a model, or undefined (no catalog read, or a name it does not know). */
  #record(source: CatalogSource, name: string): CatalogModel | undefined { return this.#snapshots[source]?.models.find((m) => m.name === name); }
  /** Whether the provider lists this model as retiring now (a seed included). */
  #retiring(source: CatalogSource, name: string): boolean { return this.#record(source, name)?.retiring === true; }
  /**
   * Rovara AI's allow-list: the seeds, then each offered catalog model not already listed (by name, or by id: one model is one name); every retiring one after all that are not, so a default
   * that falls back to the first name never lands on a retiring model. With no catalog read nothing is retiring and the order is exactly the seeds' then the catalog's.
   */
  #rovaraMap(seed: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
    const names = new Set(seed.keys());
    const ids = new Set(seed.values());
    const added: Array<[string, string]> = [];
    for (const m of this.#live("rovara")) if (!names.has(m.name) && !ids.has(m.id)) { added.push([m.name, m.id]); names.add(m.name); ids.add(m.id); }
    const all: Array<[string, string]> = [...seed, ...added];
    return new Map([...all.filter(([name]) => !this.#retiring("rovara", name)), ...all.filter(([name]) => this.#retiring("rovara", name))]);
  }
  /** The live allow-list the agent route, the offered list and the rate quote share: replaced on every refresh. */
  rovaraModels(seed: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
    const map = new LiveMap(this.#rovaraMap(seed));
    this.#maps.push({ seed, map });
    return map;
  }
  /** Whether the catalog holds a seed of the source back: it knows the seed and it is not offered (no exact price, or no passed probe). No record (a gateway that never read the catalog, a seed newer than its last run) is not held back: the constants stand until a run prices and probes it. The operator's hide is read separately. */
  #seedHeld(source: CatalogSource, name: string): boolean {
    const found = this.#record(source, name);
    return found !== undefined && found.origin === "seed" && modelState(found, undefined) !== "offered";
  }
  /**
   * The model whose probe FAILED for its current version, with the probe's fixed reason word, or undefined (passed, waiting, unknown to the catalog, or no catalog read). The agent route refuses a call on
   * it with this reason named (never the generic "not served", never a silent switch to another model). The name returned is the catalog's own (it passed the catalog's name rule).
   */
  checkFailed(source: CatalogSource, name: string): { name: string; reason: ProbeReason | "unknown" } | undefined {
    const found = this.#record(source, name);
    if (found === undefined) return undefined;
    const check = catalogCheck(found);
    return check.check === "failed" ? { name: found.name, reason: check.reason } : undefined;
  }
  /** Whether the model's check passed for its current version (a suggested replacement is one that did). */
  checkPassed(source: CatalogSource, name: string): boolean {
    const found = this.#record(source, name);
    return found !== undefined && catalogCheck(found).check === "passed";
  }
  /**
   * The model's check as a fact, or undefined when the catalog does not know the model (an offered model that is not in the catalog, OpenRouter's). `waiting_for_check` is an offered model whose check has not run
   * yet (a seed); `failed_check` carries the probe's fixed reason word. A model not offered that waits says nothing (a discovered model is offered only once it passes).
   */
  status(source: CatalogSource, name: string): { state: "ok" } | { state: "waiting_for_check" } | { state: "failed_check"; reason: ProbeReason | "unknown" } | undefined {
    const found = this.#record(source, name);
    if (found === undefined) return undefined;
    const check = catalogCheck(found);
    if (check.check === "failed") return { state: "failed_check", reason: check.reason };
    if (check.check === "passed") return { state: "ok" };
    return modelState(found, undefined) === "offered" ? { state: "waiting_for_check" } : undefined;
  }
  /** The catalog's record of a model: its maker and lifecycle dates (and the rest of what discovery found). */
  modelRecord(source: CatalogSource, name: string): CatalogModel | undefined { return this.#record(source, name); }
  /** The model's ratings (the seed's stop-gap rows under the stored ones) and its place in the strength order, or undefined when nothing rates it. */
  ratingsOf(name: string): (ModelRatings & { position: number }) | undefined {
    const key = ratingNameOf(name);
    const found = this.#ratings.get(key);
    const position = this.#positions.get(key);
    return found === undefined || position === undefined ? undefined : { ...found, position };
  }
  /** Whether an operator hid this Rovara AI model (the admission refuses a new call on it whatever the company's saved order). */
  rovaraHidden(name: string): boolean { return this.hidden("rovara", name) === true; }
  /** Whether a Rovara AI model the catalog knows has no exact price now (a seed that lost it, or a discovered model not yet priced): it is not offered and a call on it is refused for want of a price. (A priced seed whose probe failed is held back by the disabled set below; one still waiting for its check is not.) */
  rovaraUnpriced(name: string): boolean {
    const found = this.#record("rovara", name);
    return found !== undefined && found.price === undefined;
  }
  /**
   * Rovara AI's disabled set: the deploy's list (as before), with the operator's unhide taken off it and the operator's hide put on, and every seed the catalog holds back put on (a price is never guessed
   * and a seed whose probe failed is not offered: an unhide does not bring either back; only a price, or a probe that passes when an operator asks again, does). A seed waiting for its check stays usable.
   */
  #disabledSet(seed: ReadonlySet<string>): ReadonlySet<string> {
    const out = new Set([...seed].filter((name) => this.hidden("rovara", name) !== false));
    for (const [key, entry] of Object.entries(this.#overlay.entries)) if (entry.hidden && key.startsWith("rovara/")) out.add(key.slice("rovara/".length));
    for (const m of this.#snapshots.rovara?.models ?? []) if (m.origin === "seed" && modelState(m, undefined) !== "offered") out.add(m.name);
    return out;
  }
  disabled(seed: ReadonlySet<string>): ReadonlySet<string> {
    const set = new LiveSet(this.#disabledSet(seed));
    this.#sets.push({ seed, set });
    return set;
  }

  /** The names an own-key source offers: its seeds and the catalog's offered models, each minus hidden, every retiring one last. One name per model id. */
  keyModelNames(source: KeyCatalogSource, seeds: readonly string[]): string[] {
    const names = [...seeds.filter((name) => this.hidden(source, name) !== true && !this.#seedHeld(source, name))];
    for (const m of this.#live(source)) if (!names.includes(m.name)) names.push(m.name);
    return [...names.filter((name) => !this.#retiring(source, name)), ...names.filter((name) => this.#retiring(source, name))];
  }
  /** Whether the agent route serves this model on that own-key source now. */
  keyModelServed(source: KeyCatalogSource, seeds: readonly string[], name: string): boolean {
    return seeds.includes(name) ? this.hidden(source, name) !== true && !this.#seedHeld(source, name) : this.#live(source).some((m) => m.name === name);
  }

  /** OpenRouter's live rows without the models an operator hid (offer and admission both read the rows through this). */
  openRouterRows<R extends OpenRouterRows>(rows: R): R {
    const isHidden = (id: string): boolean => this.hidden("openrouter", id) === true;
    return new Proxy(rows, {
      get(target, property) {
        if (property === "entry") return (id: string): OpenRouterCatalogEntry | undefined => (isHidden(id) ? undefined : target.entry(id));
        if (property === "entries") return (): readonly OpenRouterCatalogEntry[] => target.entries().filter((entry) => !isHidden(entry.id));
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  /** Reads every catalog and the overlay again. A read that fails keeps the last good one; nothing here throws. */
  async reload(): Promise<void> {
    for (const source of Object.keys(this.readers.catalog) as CatalogSource[]) {
      try {
        const loaded = await this.readers.catalog[source].load();
        const kept = this.#snapshots[source];
        if (loaded !== undefined && (kept === undefined || loaded.version >= kept.version)) this.#snapshots[source] = loaded;
      } catch { /* The last good catalog keeps serving. */ }
    }
    try {
      const overlay = await this.readers.overlay.overlay();
      if (overlay.version >= this.#overlay.version) this.#overlay = overlay;
    } catch { /* The last good overlay keeps serving. */ }
    if (this.readers.ratings !== undefined) {
      try {
        const merged = mergedRatings(await this.readers.ratings.readAll());
        this.#ratings = merged;
        this.#positions = strengthPositions(merged);
      } catch { /* The last good ratings keep serving. */ }
    }
    for (const { seed, map } of this.#maps) map.replace(this.#rovaraMap(seed));
    for (const { seed, set } of this.#sets) set.replace(this.#disabledSet(seed));
  }

  /** Refreshes on a timer until stopped (the timer never keeps the process alive). */
  start(options: { everyMs?: number; setTimer?: (fn: () => void, ms: number) => { unref?(): void }; clearTimer?: (timer: { unref?(): void }) => void } = {}): { stop(): void } {
    const set = options.setTimer ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
    const clear = options.clearTimer ?? ((timer: { unref?(): void }) => { clearInterval(timer as ReturnType<typeof setInterval>); });
    this.#timer = set(() => { void this.reload(); }, options.everyMs ?? CATALOG_VIEW_REFRESH_MS);
    this.#timer.unref?.();
    return { stop: () => { if (this.#timer !== undefined) clear(this.#timer); this.#timer = undefined; } };
  }
}
