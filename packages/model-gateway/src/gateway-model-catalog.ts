// The live model catalog (one per provider): every model a provider's list API shows moves through four states, and only the last is offered.
//
//   discovered     seen in the provider's list API (discovery spends nothing).
//   priced         an exact price from a trusted source the gateway already reads (the price snapshot: LiteLLM, the AWS Price List, an operator override). Never a guess:
//                  an estimate, an operator-review row or no row leaves the model at `discovered`.
//   tool_verified  one tiny automatic tool-calling probe passed for THIS version of the model (model-catalog-probe.ts).
//   offered        priced, tool-verified and not hidden by an operator: agents may use it.
//
// `hidden` is an operator overlay that wins at every state (model-catalog-overlay.ts); `failed` is a model whose probe ran and did not pass (it is never offered until an operator
// re-runs the probe and it passes). A SEED model is one the gateway already offered before the catalog existed (the hard-coded lists: Rovara AI's allow-list, the OpenAI and
// Anthropic key lists). It is recorded for the operator's view and is probed like any model, but its probe works the other way round: a discovered model is offered only once its probe
// passes, while a seed (offered before the catalog existed, and saved by companies as their step models) stays offered while it waits for its check and is held back only when its probe
// for its current version actually FAILED (`catalogCheck`: waiting, passed or failed, sent on the offered list as the model's `status`: `waiting_for_check` or `failed_check` with the reason). A discovered model needs an exact
// price (money is never guessed there); a Rovara AI seed with none is still offered and charged conservatively (price-doubt.ts, owner D7). A seed of the key providers that later leaves the provider's list stays offered (it may still be served by name);
// a Rovara AI seed that Bedrock's list no longer shows is `missing`, and so is a discovered model that is gone: neither is offered.
//
// RETIRING: a provider's own lifecycle word for a model it still serves but is phasing out (Bedrock's LEGACY). Such a model goes through the same gates and stays offered while the provider
// lists it, but it is never a new default: the live view places it after every other model (model-catalog-view.ts) and the first name of a list is what a default falls back to.
//
// LIFECYCLE DATES are data, never typed lists: a provider's own list gives them where it has them (Bedrock `modelLifecycle` legacy and end-of-life times, OpenRouter's `expiration_date`),
// else an operator enters one dated retirement from the vendor's page (`retirement`, one audited row). A model whose list stops showing it for two runs in a row is treated as retiring now.
// `retirementOf` reads them all as one fact; a model past its date is `retired` and never offered.
//
// One record list per provider (`rovara` is Rovara's own Bedrock account, `openai` and `anthropic` are the providers' lists read with Rovara's own discovery key, `openrouter` holds only the
// OpenRouter models Rovara has decided to try: one in use, or the same model as one another source offers; OpenRouter keeps its full live list as its own item, openrouter-catalog.ts).
// A provider with no Rovara key is skipped and reported as such (model-catalog-daily.ts); its catalog stays as the last run left it.
import { POLICY_DEFAULT_MODELS } from "@preplabsai/rovara-gateway-client/rovara-ai-models";
import { record, whole } from "./model-gateway-token.js";
import { MODEL_DISPLAY_NAME_MAX, gatewayDisplayName } from "./model-display-name.js";

export const CATALOG_SOURCES = ["rovara", "openai", "anthropic", "openrouter"] as const;
export type CatalogSource = typeof CATALOG_SOURCES[number];
export const isCatalogSource = (value: unknown): value is CatalogSource => (CATALOG_SOURCES as readonly unknown[]).includes(value);
/** The sources an operator may hide a model on: every catalog source (OpenRouter's whole live list is hideable by id too). */
export const HIDE_SOURCES = CATALOG_SOURCES;
export type HideSource = typeof HIDE_SOURCES[number];
export const isHideSource = (value: unknown): value is HideSource => (HIDE_SOURCES as readonly unknown[]).includes(value);

export const CATALOG_STATES = ["discovered", "priced", "tool_verified", "offered"] as const;
export type CatalogState = typeof CATALOG_STATES[number] | "hidden" | "failed" | "retired" | "missing" | "unavailable";

/** The most models one provider's catalog holds (Bedrock lists a few hundred; OpenAI about a hundred and fifty after the family filter). */
export const CATALOG_MODELS_MAX = 1024;
/** The price a model was admitted on: the snapshot's own row (never a guess), with where it came from. */
export interface CatalogPrice { inputMicrosPerMTok: number; outputMicrosPerMTok: number; origin: "litellm" | "aws" | "override"; fetchedAt: number; pricedAt: number }
export type ReasoningSeen = "none" | "text" | "redacted";
/** One probe: one tiny request with one tool declared. `version` is the model version it ran for (a new version is probed again, the same version never is, unless an operator asks). */
export interface CatalogProbe {
  version: string; at: number; passed: boolean; by: "auto" | "operator" | "manual";
  /** A fixed reason word when it did not pass (never provider text). */
  reason?: ProbeReason;
  inputTokens: number; outputTokens: number; costMicros: number; reasoning: ReasoningSeen;
}
/** Why a model the list shows cannot be called from this account: Bedrock says the account has no access to it, or its quota is zero (model-catalog-access.ts). Fixed words, never provider text. */
export const ACCESS_REASONS = ["no_access", "no_quota"] as const;
export type AccessReason = typeof ACCESS_REASONS[number];
/** What the catalog records when a model's access or quota is missing; absent when it is fine or was not read. */
export interface CatalogAccess { state: AccessReason; at: number }
export const PROBE_REASONS = ["no_tool_call", "wrong_tool", "refused", "provider_error", "unreadable", "over_cost_cap", "stopped_early"] as const;
export type ProbeReason = typeof PROBE_REASONS[number];

export interface CatalogModel {
  /** The agent model name Rovara offers it as (the id for Bedrock non-Claude and the key sources; `claude-...` for a Bedrock Claude profile). */
  name: string;
  /** The id the provider is called with (a Bedrock model or `us.` profile id; the OpenAI or Anthropic model id). */
  id: string;
  /** The provider's own version stamp of this model when it lists one (OpenAI `created`, Anthropic `created_at`), else the id: a change means a new version to probe. */
  version: string;
  /** The name people read for the model: the provider's own (Bedrock `modelName`, a profile's `inferenceProfileName`, Anthropic `display_name`) when discovery had one, else the prettified id. Display only; `name` and `id` stay the keys. A seed no list has named has none (the offered list prettifies its id). */
  displayName?: string;
  origin: "seed" | "discovered";
  /** True while the provider lists the model as retiring (Bedrock LEGACY). Still offered, never a new default. Absent: not retiring. */
  retiring?: true;
  /** The provider's own word for who makes the model (Bedrock `providerName`; the key providers' own name), as its list gives it. Absent: the list gave none. */
  maker?: string;
  /** The day (ms, UTC) the provider moved the model to legacy, when its list says so (Bedrock `legacyTime`). */
  legacyAt?: number;
  /** The first moment (ms, UTC) the provider no longer serves the model, when its list says so (Bedrock `endOfLifeTime`, OpenRouter `expiration_date`). */
  endOfLifeAt?: number;
  /** A dated retirement an operator entered from the vendor's own page, for a provider whose list gives no date. The provider's own date wins when both exist. */
  retirement?: OperatorRetirement;
  /** In how many runs in a row a successful list did not show the model (absent: it is listed). Two or more: treated as retiring now. */
  goneRuns?: number;
  discoveredAt: number; seenAt: number;
  /** Set when the latest list no longer shows the model. A discovered model that is gone is no longer offered; a seed stays. */
  goneAt?: number;
  price?: CatalogPrice | undefined;
  probe?: CatalogProbe | undefined;
  /** Set when Bedrock says this account cannot call the model (no access, or a zero quota): never offered, and the row says which. Absent: no problem is known. */
  access?: CatalogAccess | undefined;
}
/** An operator's dated retirement: the day, the provider's own named replacement and the page it came from (an address, for the audit), with who entered it. */
export interface OperatorRetirement { on: number; replacement?: string; page: string; actor: string; at: number }
export interface CatalogSnapshot { version: number; source: CatalogSource; savedAt: number; models: CatalogModel[] }

/** The provider's model as discovery reports it, before any state. */
export interface DiscoveredModel {
  name: string; id: string; version: string; /** The provider lists it as retiring (Bedrock LEGACY). */ retiring?: true; /** The provider's own name for it, already checked (see `discoveredDisplayName`); absent: the id is prettified. */ displayName?: string;
  /** The provider's own maker word, and its lifecycle dates (ms, UTC), when the list gives them. */
  maker?: string; legacyAt?: number; endOfLifeAt?: number;
}

/** The maker word as a list gives it, or undefined when it is not a usable one (empty, control characters, too long). */
export const makerOf = (value: unknown): string | undefined => (typeof value === "string" && text(value.trim(), 64) ? value.trim() : undefined);

/** The display name stored for a discovered model: the provider's own name when it is a usable one, else the prettified id. */
export const discoveredDisplayName = (id: string, providerName: unknown): string => gatewayDisplayName(id, typeof providerName === "string" ? providerName : undefined);

const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length >= 1 && value.length <= max && ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const micros = (value: unknown): value is number => whole(value) && value >= 1 && value <= 1_000_000_000_000;

export function validCatalogPrice(value: unknown): value is CatalogPrice {
  const p = record(value);
  return p !== undefined && micros(p.inputMicrosPerMTok) && micros(p.outputMicrosPerMTok) && (p.origin === "litellm" || p.origin === "aws" || p.origin === "override") && whole(p.fetchedAt) && whole(p.pricedAt);
}
const URL_TEXT = /^https:\/\/[A-Za-z0-9.-]{1,200}\/[\u0021-\u007e]{0,300}$/u;
export function validOperatorRetirement(value: unknown): value is OperatorRetirement {
  const r = record(value);
  return r !== undefined && whole(r.on) && (r.replacement === undefined || (typeof r.replacement === "string" && NAME.test(r.replacement))) && typeof r.page === "string" && URL_TEXT.test(r.page) && typeof r.actor === "string" && r.actor.length >= 1 && r.actor.length <= 300 && whole(r.at);
}
export function validCatalogAccess(value: unknown): value is CatalogAccess {
  const a = record(value);
  return a !== undefined && (ACCESS_REASONS as readonly unknown[]).includes(a.state) && whole(a.at);
}
export function validCatalogProbe(value: unknown): value is CatalogProbe {
  const p = record(value);
  return p !== undefined && text(p.version, 256) && whole(p.at) && typeof p.passed === "boolean" && (p.by === "auto" || p.by === "operator" || p.by === "manual")
    && (p.reason === undefined || (PROBE_REASONS as readonly unknown[]).includes(p.reason)) && whole(p.inputTokens) && whole(p.outputTokens) && whole(p.costMicros)
    && (p.reasoning === "none" || p.reasoning === "text" || p.reasoning === "redacted");
}
/** The optional lifecycle fields of a model (all absent for one the provider says nothing about), and its maker word. */
function validLifecycle(m: Record<string, unknown>): boolean {
  return (m.maker === undefined || text(m.maker, 64)) && (m.retiring === undefined || m.retiring === true) && (m.legacyAt === undefined || whole(m.legacyAt)) && (m.endOfLifeAt === undefined || whole(m.endOfLifeAt))
    && (m.retirement === undefined || validOperatorRetirement(m.retirement)) && (m.goneRuns === undefined || whole(m.goneRuns)) && (m.goneAt === undefined || whole(m.goneAt));
}
export function validCatalogModel(value: unknown): value is CatalogModel {
  const m = record(value);
  return m !== undefined && typeof m.name === "string" && NAME.test(m.name) && text(m.id, 256) && text(m.version, 256) && (m.displayName === undefined || text(m.displayName, MODEL_DISPLAY_NAME_MAX)) && (m.origin === "seed" || m.origin === "discovered")
    && validLifecycle(m) && whole(m.discoveredAt) && whole(m.seenAt) && (m.price === undefined || validCatalogPrice(m.price)) && (m.probe === undefined || validCatalogProbe(m.probe)) && (m.access === undefined || validCatalogAccess(m.access));
}
export function validCatalogSnapshot(value: unknown): value is CatalogSnapshot {
  const s = record(value);
  if (s === undefined || !whole(s.version) || s.version < 1 || !isCatalogSource(s.source) || !whole(s.savedAt) || !Array.isArray(s.models) || s.models.length > CATALOG_MODELS_MAX) return false;
  const names = new Set<string>();
  return s.models.every((m: unknown) => { if (!validCatalogModel(m) || names.has(m.name)) return false; names.add(m.name); return true; });
}

/** Whether the model's probe is the passing one for its CURRENT version. */
export const toolVerified = (model: CatalogModel): boolean => model.probe?.passed === true && model.probe.version === model.version;
/** Whether the model's probe for its current version ran and did not pass. */
export const probeFailed = (model: CatalogModel): boolean => model.probe !== undefined && !model.probe.passed && model.probe.version === model.version;

/** A model a successful list stopped showing this many runs in a row is treated as retiring now. */
export const VANISHED_RUNS = 2;
/** One retirement as a fact: the first moment the provider no longer serves the model (`on`, ms UTC; absent for a model that is retiring with no date), where it came from, and the replacement a provider or operator named. */
export interface Retirement { on?: number; source: "provider" | "operator" | "vanished" | "legacy"; replacement?: string }
/**
 * Whether and when the model is retiring, from data only: the provider's own end-of-life date first, then an operator's dated row from the vendor's page, then the provider's legacy word (no date), then a
 * list that stopped showing it for VANISHED_RUNS runs (treated as retiring now). Undefined: not retiring.
 */
export function retirementOf(model: CatalogModel): Retirement | undefined {
  if (model.endOfLifeAt !== undefined) return { on: model.endOfLifeAt, source: "provider", ...(model.retirement?.replacement === undefined ? {} : { replacement: model.retirement.replacement }) };
  if (model.retirement !== undefined) return { on: model.retirement.on, source: "operator", ...(model.retirement.replacement === undefined ? {} : { replacement: model.retirement.replacement }) };
  if (model.retiring === true) return { source: "legacy" };
  if (model.goneAt !== undefined && (model.goneRuns ?? 0) >= VANISHED_RUNS) return { source: "vanished" };
  return undefined;
}
/** Whether the model is retiring in any way (dated or not): offered while the provider serves it, but never a new default. */
export const isRetiring = (model: CatalogModel): boolean => retirementOf(model) !== undefined;
/** Whether the provider no longer serves the model at `now` (its dated retirement has passed). */
export function shutDown(model: CatalogModel, now: number): boolean { const on = retirementOf(model)?.on; return on !== undefined && now >= on; }
/** The models with the operator's dated retirements applied (`<source>/<name>` keys): an entry sets `retirement`, no entry takes a stale one off. The provider's own dates are never touched. */
export function withRetirements(source: CatalogSource, models: readonly CatalogModel[], entries: Readonly<Record<string, OperatorRetirement>>): CatalogModel[] {
  return models.map((m) => {
    const entry = entries[`${source}/${m.name}`];
    if (entry === undefined) { if (m.retirement === undefined) return m; const { retirement: _gone, ...rest } = m; return rest; } // eslint-disable-line @typescript-eslint/no-unused-vars -- dropped on purpose
    return { ...m, retirement: entry };
  });
}
/** `YYYY-MM-DD` of a retirement moment (UTC). */
export const retirementDay = (on: number): string => new Date(on).toISOString().slice(0, 10);

/**
 * The model's state. `hidden` is the operator overlay's answer for it (true: hidden, false: explicitly shown, undefined: no overlay). A model past its dated retirement (`now` given) is `retired` and never
 * offered, whatever else holds. On Rovara's own Bedrock (`source` rovara) a seed the list no longer shows is `missing` and a model Bedrock says the account cannot call (no access, no quota) is `unavailable`: neither is offered.
 * No price: a discovered model is never offered, and a Rovara AI seed is (a price in doubt is charged conservatively, price-doubt.ts); a probe that failed for the current
 * version: never offered. A discovered model is offered only with a passed probe for its current version while still listed. A seed is offered while it waits for its check (no probe yet for its
 * current version, a throttled provider, the day's cap): a company's saved step model never stops working because a check has not run yet (catalogCheck says it is waiting).
 */
export function modelState(model: CatalogModel, hidden: boolean | undefined, now?: number, source?: CatalogSource): CatalogState {
  if (hidden === true) return "hidden";
  if (now !== undefined && shutDown(model, now)) return "retired";
  // Rovara's own Bedrock list is the truth for what exists: a seed the list no longer shows is missing, not offered (it was only ever offered "by name"). Another provider's seeds stay offered (a saved choice keeps working).
  // A model the policy names as a step's default is never missing for that reason: a list that came back short (a first run, a partial answer) must not leave a step with no default.
  if (source === "rovara" && model.origin === "seed" && model.goneAt !== undefined && !POLICY_DEFAULT_MODELS.includes(model.name)) return "missing";
  if (model.access !== undefined) return "unavailable";
  if (probeFailed(model)) return "failed";
  // A seed with no exact price on Rovara's own Bedrock is still offered: a price in doubt never refuses a call (price-doubt.ts, D7); the gateway charges the conservative price and logs the doubt. A discovered model with no price is not offered.
  if (model.price === undefined) return model.origin === "seed" && source === "rovara" ? "offered" : "discovered";
  if (model.origin === "seed") return "offered";
  if (!toolVerified(model)) return "priced";
  return model.goneAt === undefined ? "offered" : "tool_verified";
}
/** The model's tool-calling check as people read it: passed for its current version, failed for it (with the probe's fixed reason word), or still waiting for one. */
export type CatalogCheck = { check: "passed" } | { check: "waiting" } | { check: "failed"; reason: ProbeReason | AccessReason | "unknown" };
export function catalogCheck(model: CatalogModel): CatalogCheck {
  if (model.access !== undefined) return { check: "failed", reason: model.access.state };
  if (probeFailed(model)) return { check: "failed", reason: model.probe?.reason ?? "unknown" };
  return toolVerified(model) ? { check: "passed" } : { check: "waiting" };
}
export const modelOffered = (model: CatalogModel, hidden: boolean | undefined, now?: number, source?: CatalogSource): boolean => modelState(model, hidden, now, source) === "offered";

/** One listed model merged over what the catalog already held (price and probe kept, a seed stays a seed, never gone while listed). */
function mergeFound(old: CatalogModel | undefined, f: DiscoveredModel, seeds: ReadonlyMap<string, string>, now: number): CatalogModel {
  const origin: CatalogModel["origin"] = old?.origin === "seed" || seeds.has(f.name) ? "seed" : "discovered";
  const rest: CatalogModel = { ...(old ?? { name: f.name, id: f.id, version: f.version, origin, discoveredAt: now, seenAt: now }), name: f.name, id: f.id, version: f.version, origin, seenAt: now };
  delete rest.goneAt;
  // The latest list's word on retiring wins: a model the provider stops calling legacy (or never did) is not retiring.
  if (f.retiring === true) rest.retiring = true; else delete rest.retiring;
  if (f.legacyAt !== undefined) rest.legacyAt = f.legacyAt; else delete rest.legacyAt;
  if (f.endOfLifeAt !== undefined) rest.endOfLifeAt = f.endOfLifeAt; else delete rest.endOfLifeAt;
  delete rest.goneRuns;
  // The latest list's name wins (a provider may fix a name); a list that gives none keeps the one held.
  if (f.displayName !== undefined) rest.displayName = f.displayName;
  // The maker and the lifecycle dates follow the latest list the same way (a date the list stops giving is dropped: it was the provider's to withdraw).
  if (f.maker !== undefined) rest.maker = f.maker;
  if (f.legacyAt !== undefined) rest.legacyAt = f.legacyAt; else delete rest.legacyAt;
  if (f.endOfLifeAt !== undefined) rest.endOfLifeAt = f.endOfLifeAt; else delete rest.endOfLifeAt;
  return rest;
}
/**
 * The catalog after one discovery. A model in `found` is kept (its price and probe survive; a new version of it drops the old probe's standing, not its record), a new one is added
 * at `discovered` (or as a seed when its name is one of `seeds`), and a model the list no longer shows is marked gone, never deleted (its history stays). Every seed is recorded, listed or not.
 */
/**
 * What the successful list does not show: a model marked gone (once) and counted, so a list that stops showing it for VANISHED_RUNS runs reads as retiring now; every seed recorded, listed or not. A seed that is another name
 * for a listed model (the dated name of a Claude profile the list shows under its undated name: one Bedrock id) is listed, not gone.
 */
function keepUnlisted(out: Map<string, CatalogModel>, prior: ReadonlyMap<string, CatalogModel>, found: readonly DiscoveredModel[], seeds: ReadonlyMap<string, string>, now: number): void {
  const listedIds = new Set(found.map((f) => f.id));
  for (const [name, old] of prior) {
    if (out.has(name)) continue;
    if (old.origin === "seed" && listedIds.has(old.id)) { const { goneAt: _goneAt, goneRuns: _goneRuns, ...alive } = old; out.set(name, { ...alive, seenAt: now }); continue; } // eslint-disable-line @typescript-eslint/no-unused-vars -- dropped on purpose
    out.set(name, { ...old, ...(old.goneAt === undefined ? { goneAt: now } : {}), goneRuns: (old.goneRuns ?? 0) + 1 });
  }
  for (const [name, id] of seeds) if (!out.has(name)) out.set(name, { name, id, version: id, origin: "seed", discoveredAt: now, seenAt: now, ...(listedIds.has(id) ? {} : { goneAt: now }) });
}
export function mergeDiscovery(previous: CatalogSnapshot | undefined, source: CatalogSource, found: readonly DiscoveredModel[], seeds: ReadonlyMap<string, string>, now: number): CatalogSnapshot {
  const prior = new Map((previous?.models ?? []).map((m) => [m.name, m]));
  const out = new Map<string, CatalogModel>();
  for (const f of found) out.set(f.name, mergeFound(prior.get(f.name), f, seeds, now));
  keepUnlisted(out, prior, found, seeds, now);
  return { version: (previous?.version ?? 0) + 1, source, savedAt: now, models: [...out.values()].slice(0, CATALOG_MODELS_MAX) };
}

/** Where a model is priced: the price snapshot's provider word and row name for it. */
export const priceRowOf = (source: CatalogSource, model: Pick<CatalogModel, "name" | "id">): [string, string] => source === "rovara" ? ["bedrock", model.id] : [source, model.name];

/** The price source a catalog may read: the gateway's own PriceSource, `priceFor` only (an exact row; undefined for an estimate). */
export interface CatalogPrices { priceFor(provider: string, model: string): unknown }

/**
 * Gate A: a model is priced only from an exact, non-estimated, non-review row of the price snapshot. A model whose price disappears or turns into a review row loses it (and so its
 * offer) at the next run. Returns the models with their price fields refreshed.
 */
export async function applyPrices(models: readonly CatalogModel[], source: CatalogSource, prices: CatalogPrices, now: number): Promise<CatalogModel[]> {
  const out: CatalogModel[] = [];
  for (const model of models) {
    const [provider, row] = priceRowOf(source, model);
    const price = priceOnly(await prices.priceFor(provider, row), model.price, now);
    const rest: CatalogModel = { ...model };
    delete rest.price;
    out.push(price === undefined ? rest : { ...rest, price });
  }
  return out;
}
function priceOnly(found: unknown, previous: CatalogPrice | undefined, now: number): CatalogPrice | undefined {
  const p = record(found);
  const origin = record(p?.origin);
  if (p === undefined || p.estimated === true || p.operatorReview === true || !micros(p.inputMicrosPerMTok) || !micros(p.outputMicrosPerMTok)) return undefined;
  if (origin === undefined || (origin.source !== "litellm" && origin.source !== "aws" && origin.source !== "override") || !whole(origin.fetchedAt)) return undefined;
  const same = previous !== undefined && previous.inputMicrosPerMTok === p.inputMicrosPerMTok && previous.outputMicrosPerMTok === p.outputMicrosPerMTok && previous.origin === origin.source;
  return { inputMicrosPerMTok: p.inputMicrosPerMTok, outputMicrosPerMTok: p.outputMicrosPerMTok, origin: origin.source, fetchedAt: origin.fetchedAt, pricedAt: same ? previous.pricedAt : now };
}
