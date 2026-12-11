// Making and keeping one company's reachable-models snapshot (C-DISCOVER). It reads each source the company connected with the company's OWN key or role, attaches prices, carries over the checks already made,
// runs the tool-use and structured-output checks that are due, and stores the result with the time it was taken.
//
// Cadence (model combinations design, section 4): lists and access every day (a read older than a day refreshes), prices every day with them, the tool and shape checks every week (and again for a new model version),
// on connect, on demand (a person pressed Check again: only what is unavailable, unchecked (a 400, no answer) or a new version is asked again; a fact under a week old stands), and again for one model when a call to it
// was refused (403 or not found: `markDenied`). A refresh that cannot read a source keeps that source's last models (marked by the source's own state) unless the provider refused the key or role, in which case they are
// dropped (a refused key reaches nothing). A model a check refused is asked again after a day, not at every refresh.
//
// The checks are paid from the company's own account, so they are capped three ways: at most `maxChecks` requests a refresh (every request sent counts, whatever came back), at most 36 requests or $2.00 a company a UTC
// day (a persisted budget the checks reserve against before each send, `store.reserveCheck`), and none while the last refresh's failure is under ten minutes old (the failure marker). A day used up leaves the models
// unchecked with the words "Rovara checks models again tomorrow." and no error.
//
// The refresh has a time limit (90 s). When it fires, every adapter and check stops early, and whatever was gathered is stored with a signal of its own: a slow source costs the snapshot some freshness, never its write.
// A snapshot that holds a failed source, or whose checks were cut short, is read as current for an hour (not a day). The write is conditional on the stored `takenAt` it was made from, so a notice that a model was refused
// (`markDenied`) can never be overwritten by a refresh that began before it.
//
// Safety: credentials never leave the source adapters (they are closures over the company's key or role session); nothing here logs a model name, an id or a company's list: only counts and an error class.
import { callPriceMicros, parseReachableModel, parseReachableSnapshot, REACHABLE_CHECKS_TOMORROW, REACHABLE_MODELS_MAX, REACHABLE_PROBE_AGAIN_AFTER_MS, REACHABLE_REFRESH_AFTER_MS, REACHABLE_RETRY_AFTER_MS, REACHABLE_VERSION, reachableMessage, reachableStale, sourceMessage,
  type ReachableModel, type ReachableSnapshot, type ReachableSource, type ReachableSourceStatus, type SourceReason } from "@preplabsai/rovara-gateway-client/reachable-models";
import { CatalogCallError } from "./model-catalog-ports.js";
import { PROBE_REFUSED_AGAIN_AFTER_MS, runCompanyProbes, untilAborted, type CompanyProbeOptions, type ProbeGate } from "./reachable-models-probe.js";
import type { ReachableStore } from "./reachable-models-store.js";

/** What one source says now: its rows (priced) and its own state. */
export interface SourceRead { models: ReachableModel[]; state: ReachableSourceStatus["state"]; reason?: SourceReason; region?: string }
/** One connected source: how to read it and how to check one of its models, both with the company's own credential. */
export interface SourceAdapter {
  source: ReachableSource;
  read(nowMs: number, signal: AbortSignal): Promise<SourceRead>;
  /** The check of one model (absent: this source's models are never checked here). */
  probe?: Pick<CompanyProbeOptions, "request" | "send" | "versionOf" | "refusedReason">;
}
export interface RefreshOptions {
  store: ReachableStore;
  /** The adapters of the sources this company has connected now (never another company's), read fresh each time. */
  adapters(iss: string, cid: string): Promise<SourceAdapter[]>;
  now(): number;
  /** Counts only. */
  log?(event: { event: string } & Record<string, string | number | boolean>): void;
  /** The most model checks one refresh makes (default 12). */
  maxChecks?: number;
  /** A whole refresh stops after this long (default 90 s). */
  timeoutMs?: number;
}
export const REFRESH_CHECKS_DEFAULT = 12;
export const REFRESH_TIMEOUT_MS = 90_000;
/** The final write has its own limit, apart from the refresh's (a refresh that ran out of time still stores what it gathered). */
export const REFRESH_WRITE_TIMEOUT_MS = 15_000;
/** After a refresh failed, no other starts for this long (a reader gets the stored snapshot): a down store or provider is never paid for at every read. */
export const REFRESH_BACKOFF_MS = 10 * 60_000;
/** A write that finds the stored snapshot changed since it read (a notice, another refresh) is made again from what is there, at most this many times. */
const WRITE_ATTEMPTS = 3;

/** A source that could not be read, with the fixed reason an adapter knows (a key the provider refused, a role AWS refused). `denied`: the credential reaches nothing, so the last list is dropped. */
export class SourceFailure extends Error {
  constructor(readonly reason: SourceReason, readonly denied: boolean) { super(`source failed: ${reason}`); this.name = "SourceFailure"; }
}
/** What a thrown value says of the source: an adapter's own word, else a refused credential (401 and 403 from the list), else "did not answer" (a failure to read the key store or the connection, a timeout, a stop). */
export function sourceFailureOf(error: unknown, denied: SourceReason): { reason: SourceReason; denied: boolean } {
  if (error instanceof SourceFailure) return { reason: error.reason, denied: error.denied };
  if (error instanceof CatalogCallError && (error.reason === "access_denied" || error.reason === "no_key")) return { reason: denied, denied: true };
  return { reason: "list_unavailable", denied: false };
}

const rowKey = (m: Pick<ReachableModel, "source" | "id">): string => `${m.source}\n${m.id}`;

/**
 * The checks already made, carried to the fresh rows: a row seen before with the same version keeps its tool and shape facts WHATEVER their age (`checkDue` alone says when a check is due, so a check that cannot be
 * made, a throttle or a provider that is down, leaves the old facts standing instead of hiding the model). A fresh `strict` word (the provider's own list) is kept unless the earlier check said the model does not fill a
 * shape. Access is carried in two cases. A model a check refused stays unavailable for a day (so refused models do not use the run's checks at every refresh), and is asked again at once when a person pressed Check
 * again (`again`), as is a row whose check taught nothing (a 400, no usable answer). A model a check made `ready` (its check passed, the same version) stays `ready` when the fresh row only says `unchecked`, which is
 * what a source that does not list access (a key that cannot list models, a role made before the lists) always says: otherwise the next daily refresh would hide the model until its check is a week old. A model a call refused (`markDenied`) has no check time and is asked again at the next refresh.
 */
export function carryChecks(fresh: readonly ReachableModel[], previous: readonly ReachableModel[], nowMs: number, versionOf: (m: ReachableModel) => string, again = false): ReachableModel[] {
  const before = new Map(previous.map((m) => [rowKey(m), m]));
  return fresh.map((m) => {
    const old = before.get(rowKey(m));
    if (old === undefined || old.checkedAt === undefined || old.checkedVersion !== versionOf(m)) return m;
    const facts = { toolUse: old.toolUse, checkedAt: old.checkedAt, checkedVersion: old.checkedVersion };
    if (old.availability.state === "unavailable") {
      // The source itself says it now, a person pressed again, or a day has passed: the fresh row stands and the check is asked again.
      if (again || m.availability.state === "unavailable" || nowMs - old.checkedAt >= PROBE_REFUSED_AGAIN_AFTER_MS || old.checkedAt > nowMs + 60_000) return m;
      return { ...m, ...facts, availability: old.availability, structuredOutput: old.structuredOutput };
    }
    if (again && old.toolUse === "unchecked") return m;
    const access = old.availability.state === "ready" && old.toolUse === "passed" && m.availability.state === "unchecked" ? { availability: old.availability } : {};
    return { ...m, ...facts, ...access, structuredOutput: m.structuredOutput === "strict" && old.structuredOutput !== "none" ? "strict" as const : old.structuredOutput };
  });
}

/** The snapshot's models in a stable order, at most REACHABLE_MODELS_MAX: usable ones first (dearest first, the end the proposal rule works from), then the rest by name. */
export function boundedModels(models: readonly ReachableModel[]): ReachableModel[] {
  const rank = (m: ReachableModel): number => (m.availability.state === "ready" ? 0 : m.availability.state === "unchecked" ? 1 : 2);
  const price = (m: ReachableModel): number => (m.prices === undefined ? -1 : callPriceMicros(m.prices, m));
  return [...models].sort((a, b) => rank(a) - rank(b) || price(b) - price(a) || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).slice(0, REACHABLE_MODELS_MAX);
}

const inFlight = new Map<string, Promise<ReachableSnapshot>>();

/** What a refresh may be asked to do: `checks: false` skips the model checks; `fresh: true` (a person pressed Check again) asks again only what is unavailable, unchecked or a new version: a pass or fail under a week old stands. */
export interface RefreshInput { checks?: boolean; fresh?: boolean }

/**
 * One refresh: read, price, carry checks, check what is due, store. Concurrent refreshes of one company share one run. A refresh with no source connected stores an empty snapshot (so a company that disconnected its
 * last source sees none, not a stale list). Never throws for a source's failure; throws only when the store cannot be read or written (and logs that, with its class only).
 */
export function refreshReachable(options: RefreshOptions, iss: string, cid: string, input: RefreshInput = {}): Promise<ReachableSnapshot> {
  const key = JSON.stringify([iss, cid]);
  const running = inFlight.get(key);
  if (running !== undefined) return running;
  const run = refreshOnce(options, iss, cid, input.checks !== false, input.fresh === true).finally(() => { inFlight.delete(key); });
  inFlight.set(key, run);
  return run;
}

/** One source read, or what a failed read leaves: a provider that refused the key or role reaches nothing; one that merely did not answer (or a refresh that ran out of time) keeps its last list. */
async function readSource(adapter: SourceAdapter, nowMs: number, signal: AbortSignal, previous: ReachableSnapshot | undefined): Promise<{ adapter: SourceAdapter; read: SourceRead }> {
  try { return { adapter, read: await untilAborted(adapter.read(nowMs, signal), signal) }; } catch (error) {
    const { reason, denied } = sourceFailureOf(error, adapter.source === "bedrock" ? "role_refused" : "key_refused");
    const kept = denied ? [] : (previous?.models ?? []).filter((m) => m.source === adapter.source);
    return { adapter, read: { models: kept, state: "failed", reason } };
  }
}

/** What one source's checks left: its rows, the requests sent, their cost, and whether the day's budget ran out or could not be read. */
interface SourceChecked { rows: ReachableModel[]; ran: number; spent: number; budgetOut: boolean; gateDown: boolean }
interface CheckRun { previous: ReachableSnapshot | undefined; nowMs: number; checks: boolean; fresh: boolean; signal: AbortSignal; left: number; gate: ProbeGate }

/** One source's rows with the checks carried over and the checks that are due run. A person's press (`fresh`) asks again what is unavailable, unchecked or a new version; what a run cannot get to check keeps its earlier facts. */
async function checkSource(options: RefreshOptions, adapter: SourceAdapter, read: SourceRead, run: CheckRun): Promise<SourceChecked> {
  const versionOf = (m: ReachableModel): string => adapter.probe?.versionOf?.(m) ?? m.id;
  let rows = carryChecks(read.models, run.previous?.models ?? [], run.nowMs, versionOf, run.fresh);
  if (!run.checks || adapter.probe === undefined || read.state === "failed" || run.signal.aborted) return { rows, ran: 0, spent: 0, budgetOut: false, gateDown: false };
  const outcome = await runCompanyProbes(rows, { ...adapter.probe, now: () => options.now(), signal: run.signal, max: run.left, gate: run.gate });
  rows = outcome.models;
  return { rows, ran: outcome.ran, spent: outcome.spentMicros, budgetOut: outcome.budgetOut, gateDown: outcome.gateDown };
}

/** An error's class as a fixed-shape word (its name), never its message. */
const errorClass = (error: unknown): string => (error instanceof Error && /^[A-Za-z]{1,40}$/u.test(error.name) ? error.name : "unknown");

/** The company's day budget as the checks see it: reserved at a check's worst case before it is sent, settled to its cost after (the same shape as the catalog's ProbeSpend), both on the persisted record. */
function dayGate(options: RefreshOptions, iss: string, cid: string, signal: AbortSignal): ProbeGate {
  return {
    reserve: (micros) => options.store.reserveCheck(iss, cid, micros, options.now(), signal),
    settle: (reservation, delta) => options.store.settleCheck(reservation, delta, AbortSignal.timeout(REFRESH_WRITE_TIMEOUT_MS)),
  };
}

/** The rows that read back (the wire's strict reading), at most REACHABLE_MODELS_MAX; a row that does not is dropped, never allowed to make the whole snapshot unreadable. */
function readableRows(models: readonly ReachableModel[]): { rows: ReachableModel[]; dropped: number } {
  const rows = boundedModels(models).flatMap((m) => { const parsed = parseReachableModel(m); return parsed === undefined ? [] : [parsed]; });
  return { rows, dropped: models.length - rows.length };
}

/** A row another writer changed between this refresh's read and its write (a refused call's notice) wins over this refresh's row for the same model. */
function withNotices(ours: readonly ReachableModel[], before: readonly ReachableModel[], current: readonly ReachableModel[]): ReachableModel[] {
  const was = new Map(before.map((m) => [rowKey(m), JSON.stringify(m)]));
  const changed = new Map(current.filter((m) => was.has(rowKey(m)) && was.get(rowKey(m)) !== JSON.stringify(m)).map((m) => [rowKey(m), m]));
  return ours.map((m) => changed.get(rowKey(m)) ?? m);
}

/**
 * Stores the snapshot, conditional on the `takenAt` it was made from. A write that finds the item changed reads it again: a snapshot taken later than this one already stands (it is the answer); else the notices
 * written meanwhile are kept over this refresh's rows and the write is made again (at most WRITE_ATTEMPTS, all inside one write limit).
 */
async function writeSnapshot(options: RefreshOptions, iss: string, cid: string, snapshot: ReachableSnapshot, from: { snapshot: ReachableSnapshot | undefined; stamp: number | null | undefined }): Promise<ReachableSnapshot> {
  const signal = AbortSignal.timeout(REFRESH_WRITE_TIMEOUT_MS);
  let mine = snapshot; let stamp = from.stamp; let basis = from.snapshot;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    if (await options.store.write(iss, cid, mine, signal, { stamp })) return mine;
    const now = await options.store.load(iss, cid, signal);
    if (now.snapshot !== undefined && now.snapshot.takenAt >= mine.takenAt) return now.snapshot;
    mine = { ...mine, models: withNotices(mine.models, basis?.models ?? [], now.snapshot?.models ?? []) };
    stamp = now.stamp; basis = now.snapshot;
  }
  throw new Error("snapshot changed");
}

interface Gathered { statuses: ReachableSourceStatus[]; models: ReachableModel[]; ran: number; spent: number; budgetOut: boolean; gateDown: boolean }
/** Every source's rows and statuses, with the checks run source by source under the refresh's cap. */
async function gather(options: RefreshOptions, reads: ReadonlyArray<{ adapter: SourceAdapter; read: SourceRead }>, run: Omit<CheckRun, "left">, nowMs: number): Promise<Gathered> {
  const out: Gathered = { statuses: [], models: [], ran: 0, spent: 0, budgetOut: false, gateDown: false };
  for (const { adapter, read } of reads) {
    const made = await checkSource(options, adapter, read, { ...run, left: Math.max(0, (options.maxChecks ?? REFRESH_CHECKS_DEFAULT) - out.ran) });
    out.models = out.models.concat(made.rows); out.ran += made.ran; out.spent += made.spent;
    out.budgetOut ||= made.budgetOut; out.gateDown ||= made.gateDown;
    const reason = read.reason;
    out.statuses.push({ source: adapter.source, state: read.state, checkedAt: nowMs, models: made.rows.length, ...(reason === undefined ? {} : { reason, message: sourceMessage(reason) }), ...(read.region === undefined ? {} : { region: read.region }) });
  }
  return out;
}

/** The snapshot of a gathering: readable rows only, the shorter staleness when a source failed or the checks were cut short, and the day-used-up words when the budget ran out. */
function snapshotOf(cid: string, nowMs: number, gathered: Gathered, cutShort: boolean): { snapshot: ReachableSnapshot; dropped: number } {
  const { rows, dropped } = readableRows(gathered.models);
  const retrySoon = cutShort || gathered.gateDown || gathered.statuses.some((s) => s.state === "failed");
  const made: ReachableSnapshot = { v: REACHABLE_VERSION, companyId: cid, takenAt: nowMs, sources: gathered.statuses, models: rows,
    ...(retrySoon ? { staleAfterMs: REACHABLE_RETRY_AFTER_MS } : {}), ...(gathered.budgetOut ? { notice: REACHABLE_CHECKS_TOMORROW } : {}) };
  const checked = parseReachableSnapshot(made);
  if (checked === undefined) throw new Error("snapshot unreadable");
  return { snapshot: checked, dropped };
}

async function refreshOnce(options: RefreshOptions, iss: string, cid: string, checks: boolean, fresh: boolean): Promise<ReachableSnapshot> {
  const nowMs = options.now();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? REFRESH_TIMEOUT_MS);
  let stage = "read";
  let sourceCount = 0;
  try {
    // A store that cannot be read is a failed refresh (never "nothing was there": a write after it would drop the sources that could not be read this time).
    const loaded = await options.store.load(iss, cid, abort.signal);
    const previous = loaded.snapshot;
    stage = "sources";
    const adapters = await options.adapters(iss, cid);
    sourceCount = adapters.length;
    const reads = await Promise.all(adapters.map((adapter) => readSource(adapter, nowMs, abort.signal, previous)));
    stage = "checks";
    const gathered = await gather(options, reads, { previous, nowMs, checks, fresh, signal: abort.signal, gate: dayGate(options, iss, cid, abort.signal) }, nowMs);
    const made = snapshotOf(cid, nowMs, gathered, abort.signal.aborted);
    stage = "write";
    // The refresh's own signal may have fired by now (that is what stopped the sources and checks early); the write must not be lost to it, so it has a signal of its own.
    const snapshot = await writeSnapshot(options, iss, cid, made.snapshot, loaded);
    // Counts only: never a model name, an id or a key. The company id is the partition, not a model list.
    options.log?.({ event: "reachable_models_refreshed", sources: gathered.statuses.length, failedSources: gathered.statuses.filter((s) => s.state === "failed").length, models: snapshot.models.length, ready: snapshot.models.filter((m) => m.availability.state === "ready").length, checks: gathered.ran, checkSpendMicros: gathered.spent, droppedRows: made.dropped, budgetOut: gathered.budgetOut, timedOut: abort.signal.aborted });
    return snapshot;
  } catch (error) {
    // A refresh that could not read or write the store: counts and the error's class only (no company id, no provider text). The failure is noted on the company's record so the next ten minutes do not run it again.
    options.log?.({ event: "reachable_models_refresh_failed", stage, sources: sourceCount, errorClass: errorClass(error), timedOut: abort.signal.aborted });
    await options.store.markFailed(iss, cid, options.now(), AbortSignal.timeout(REFRESH_WRITE_TIMEOUT_MS)).catch(() => undefined);
    throw error;
  } finally { clearTimeout(timer); }
}

/** Whether the last refresh failed less than REFRESH_BACKOFF_MS ago (the marker is on the company's record, so it holds across serving tasks). A marker that cannot be read is no marker. */
export async function refreshBackedOff(options: Pick<RefreshOptions, "store" | "now">, iss: string, cid: string): Promise<boolean> {
  const at = await options.store.failedAt(iss, cid).catch(() => undefined);
  if (at === undefined) return false;
  const age = options.now() - at;
  return age >= 0 ? age < REFRESH_BACKOFF_MS : -age <= 60_000;
}

/**
 * The snapshot a reader gets: the stored one while it is under a day old, else a fresh refresh. A refresh that fails leaves the old one standing; with none stored it throws (the route answers 503), so a store that is down is
 * never read as "this company can reach nothing".
 */
export async function readReachable(options: RefreshOptions, iss: string, cid: string): Promise<{ snapshot: ReachableSnapshot; refreshed: boolean }> {
  const stored = await options.store.read(iss, cid).catch(() => undefined);
  if (stored !== undefined && !reachableStale(stored, options.now())) return { snapshot: stored, refreshed: false };
  // The last refresh failed a moment ago: the stored snapshot stands (never a second paid run on its heels); with none stored the read fails as it did.
  if (await refreshBackedOff(options, iss, cid)) { if (stored !== undefined) return { snapshot: stored, refreshed: false }; throw new Error("refresh failed recently"); }
  try { return { snapshot: await refreshReachable(options, iss, cid), refreshed: true }; } catch (error) { if (stored !== undefined) return { snapshot: stored, refreshed: false }; throw error; }
}

/**
 * A call to one model was refused (403, not found, or "model not enabled"): the model is marked unavailable at once and the snapshot is made stale so the next read refreshes it. Nothing here asks the provider.
 * `recheck` (a refusal that does not say the key or model is not allowed, say a content filter): the model stays as it is, its facts stand, and its check time is moved to an already-expired one so the next refresh
 * asks the provider again; an old answer is only replaced by a new one, never lost to the asking. Otherwise (the key cannot use it) the model's check time is forgotten, so the next refresh asks again (a refused call
 * is free) instead of trusting a week-old answer. `why` is a fixed reason; no provider text is stored. The write is conditional on the `takenAt` it read, and made again from what is there when a refresh got in first.
 */
export async function markDenied(options: Pick<RefreshOptions, "store" | "now" | "log">, iss: string, cid: string, source: ReachableSource, id: string, why: "key_cannot_use" | "not_switched_on" | "recheck"): Promise<boolean> {
  const signal = AbortSignal.timeout(REFRESH_WRITE_TIMEOUT_MS);
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const loaded = await options.store.load(iss, cid, signal).catch(() => undefined);
    if (loaded?.snapshot === undefined) return false;
    const stored = loaded.snapshot;
    const models = stored.models.map((m) => (m.source === source && m.id === id ? denied(m, why, options.now()) : m));
    if (models.every((m, at) => m === stored.models[at])) return false;
    // Stale at once (the next read refreshes the lists: the model may be open again by then), and a `takenAt` of its own so a write made from the snapshot before this one is refused.
    const takenAt = Math.max(0, Math.min(stored.takenAt - 1, options.now() - REACHABLE_REFRESH_AFTER_MS));
    if (await options.store.write(iss, cid, { ...stored, models, takenAt }, signal, { stamp: loaded.stamp })) { options.log?.({ event: "reachable_model_denied", source }); return true; }
  }
  return false;
}

/** One row after a refused call (see markDenied): the row as it stands is returned when nothing changes. */
function denied(m: ReachableModel, why: "key_cannot_use" | "not_switched_on" | "recheck", nowMs: number): ReachableModel {
  if (why === "recheck") return { ...m, ...(m.checkedAt === undefined ? {} : { checkedAt: nowMs - REACHABLE_PROBE_AGAIN_AFTER_MS }) };
  if (m.availability.state === "unavailable" && m.checkedAt === undefined) return m;
  const rest: ReachableModel = { ...m };
  delete rest.checkedAt; delete rest.checkedVersion;
  return { ...rest, availability: { state: "unavailable" as const, reason: why, message: reachableMessage(why, { model: m.displayName ?? m.name }) } };
}
