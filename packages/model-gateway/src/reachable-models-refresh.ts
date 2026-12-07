// Making and keeping one company's reachable-models snapshot (C-DISCOVER). It reads each source the company connected with the company's OWN key or role, attaches prices, carries over the checks already made,
// runs the tool-use and structured-output checks that are due, and stores the result with the time it was taken.
//
// Cadence (model combinations design, section 4): lists and access every day (a read older than a day refreshes), prices every day with them, the tool and shape checks every week (and again for a new model version),
// on connect, on demand (a person pressed Check again: nothing is carried over), and again for one model when a call to it was refused (403 or not found: `markDenied`). A refresh that cannot read a source keeps that
// source's last models (marked by the source's own state) unless the provider refused the key or role, in which case they are dropped (a refused key reaches nothing).
//
// The refresh has a time limit (90 s). When it fires, every adapter and check stops early, and whatever was gathered is stored with a signal of its own: a slow source costs the snapshot some freshness, never its write.
//
// Safety: credentials never leave the source adapters (they are closures over the company's key or role session); nothing here logs a model name, an id or a company's list: only counts and an error class.
import { callPriceMicros, REACHABLE_MODELS_MAX, REACHABLE_PROBE_AGAIN_AFTER_MS, REACHABLE_REFRESH_AFTER_MS, REACHABLE_VERSION, reachableMessage, reachableStale, sourceMessage,
  type ReachableModel, type ReachableSnapshot, type ReachableSource, type ReachableSourceStatus, type SourceReason } from "@preplabsai/rovara-gateway-client/reachable-models";
import { CatalogCallError } from "./model-catalog-ports.js";
import { runCompanyProbes, untilAborted, type CompanyProbeOptions } from "./reachable-models-probe.js";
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

/**
 * The checks already made, carried to the fresh rows: a row seen before with the same version and a check younger than a week keeps its tool and shape facts. Access is never carried: a model a check or a call
 * refused (the company's key cannot use it) is asked again at the next refresh (a refused call costs nothing), so a company that fixes its key sees the model open at once, not a week later. A fresh `strict` word
 * (the provider's own list) is kept unless the earlier check said the model does not fill a shape.
 */
export function carryChecks(fresh: readonly ReachableModel[], previous: readonly ReachableModel[], nowMs: number, versionOf: (m: ReachableModel) => string): ReachableModel[] {
  const before = new Map(previous.map((m) => [`${m.source}\n${m.id}`, m]));
  return fresh.map((m) => {
    const old = before.get(`${m.source}\n${m.id}`);
    if (old === undefined || old.checkedAt === undefined || old.checkedVersion !== versionOf(m) || nowMs - old.checkedAt >= REACHABLE_PROBE_AGAIN_AFTER_MS || old.checkedAt > nowMs + 60_000) return m;
    // A row the earlier run found unavailable carries nothing: its facts were never learned (the model refused the check).
    if (old.availability.state === "unavailable") return m;
    const structuredOutput = m.structuredOutput === "strict" && old.structuredOutput !== "none" ? "strict" as const : old.structuredOutput;
    return { ...m, toolUse: old.toolUse, structuredOutput, checkedAt: old.checkedAt, checkedVersion: old.checkedVersion };
  });
}

/** The snapshot's models in a stable order, at most REACHABLE_MODELS_MAX: usable ones first (dearest first, the end the proposal rule works from), then the rest by name. */
export function boundedModels(models: readonly ReachableModel[]): ReachableModel[] {
  const rank = (m: ReachableModel): number => (m.availability.state === "ready" ? 0 : m.availability.state === "unchecked" ? 1 : 2);
  const price = (m: ReachableModel): number => (m.prices === undefined ? -1 : callPriceMicros(m.prices));
  return [...models].sort((a, b) => rank(a) - rank(b) || price(b) - price(a) || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).slice(0, REACHABLE_MODELS_MAX);
}

const inFlight = new Map<string, Promise<ReachableSnapshot>>();

/** What a refresh may be asked to do: `checks: false` skips the model checks; `fresh: true` (a person pressed Check again) carries nothing over from the last snapshot but the facts of a model this run did not get to check. */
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

/**
 * One source's rows with the checks carried over and the checks that are due run. A person's press (`fresh`) carries nothing over before the checks, so a refused model is asked again; what a run cannot get to
 * check keeps its earlier facts after.
 */
async function checkSource(options: RefreshOptions, adapter: SourceAdapter, read: SourceRead, run: { previous: ReachableSnapshot | undefined; nowMs: number; checks: boolean; fresh: boolean; signal: AbortSignal; left: number }): Promise<{ rows: ReachableModel[]; ran: number; spent: number }> {
  const versionOf = (m: ReachableModel): string => adapter.probe?.versionOf?.(m) ?? m.id;
  const earlier = run.previous?.models ?? [];
  let rows = run.fresh ? read.models : carryChecks(read.models, earlier, run.nowMs, versionOf);
  let ran = 0; let spent = 0;
  if (run.checks && adapter.probe !== undefined && read.state !== "failed" && !run.signal.aborted) {
    const outcome = await runCompanyProbes(rows, { ...adapter.probe, now: () => options.now(), signal: run.signal, max: run.left });
    rows = outcome.models; ran = outcome.ran; spent = outcome.spentMicros;
  }
  if (run.fresh && read.state !== "failed") { const carried = carryChecks(rows, earlier, run.nowMs, versionOf); rows = rows.map((m, i) => (m.checkedAt === undefined ? carried[i]! : m)); }
  return { rows, ran, spent };
}

/** An error's class as a fixed-shape word (its name), never its message. */
const errorClass = (error: unknown): string => (error instanceof Error && /^[A-Za-z]{1,40}$/u.test(error.name) ? error.name : "unknown");

async function refreshOnce(options: RefreshOptions, iss: string, cid: string, checks: boolean, fresh: boolean): Promise<ReachableSnapshot> {
  const nowMs = options.now();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? REFRESH_TIMEOUT_MS);
  let stage = "read";
  let sourceCount = 0;
  try {
    // A store that cannot be read is a failed refresh (never "nothing was there": a write after it would drop the sources that could not be read this time).
    const previous = await options.store.read(iss, cid, abort.signal);
    stage = "sources";
    const adapters = await options.adapters(iss, cid);
    sourceCount = adapters.length;
    const reads = await Promise.all(adapters.map((adapter) => readSource(adapter, nowMs, abort.signal, previous)));
    stage = "checks";
    const statuses: ReachableSourceStatus[] = [];
    let models: ReachableModel[] = [];
    let ran = 0; let spent = 0;
    for (const { adapter, read } of reads) {
      const made = await checkSource(options, adapter, read, { previous, nowMs, checks, fresh, signal: abort.signal, left: Math.max(0, (options.maxChecks ?? REFRESH_CHECKS_DEFAULT) - ran) });
      models = models.concat(made.rows); ran += made.ran; spent += made.spent;
      const reason = read.reason;
      statuses.push({ source: adapter.source, state: read.state, checkedAt: nowMs, models: made.rows.length, ...(reason === undefined ? {} : { reason, message: sourceMessage(reason) }), ...(read.region === undefined ? {} : { region: read.region }) });
    }
    const snapshot: ReachableSnapshot = { v: REACHABLE_VERSION, companyId: cid, takenAt: nowMs, sources: statuses, models: boundedModels(models) };
    stage = "write";
    // The refresh's own signal may have fired by now (that is what stopped the sources and checks early); the write must not be lost to it, so it has a signal of its own.
    await options.store.write(iss, cid, snapshot, AbortSignal.timeout(REFRESH_WRITE_TIMEOUT_MS));
    // Counts only: never a model name, an id or a key. The company id is the partition, not a model list.
    options.log?.({ event: "reachable_models_refreshed", sources: statuses.length, failedSources: statuses.filter((s) => s.state === "failed").length, models: snapshot.models.length, ready: snapshot.models.filter((m) => m.availability.state === "ready").length, checks: ran, checkSpendMicros: spent, timedOut: abort.signal.aborted });
    return snapshot;
  } catch (error) {
    // A refresh that could not read or write the store: counts and the error's class only (no company id, no provider text).
    options.log?.({ event: "reachable_models_refresh_failed", stage, sources: sourceCount, errorClass: errorClass(error), timedOut: abort.signal.aborted });
    throw error;
  } finally { clearTimeout(timer); }
}

/**
 * The snapshot a reader gets: the stored one while it is under a day old, else a fresh refresh. A refresh that fails leaves the old one standing; with none stored it throws (the route answers 503), so a store that is down is
 * never read as "this company can reach nothing".
 */
export async function readReachable(options: RefreshOptions, iss: string, cid: string): Promise<{ snapshot: ReachableSnapshot; refreshed: boolean }> {
  const stored = await options.store.read(iss, cid).catch(() => undefined);
  if (stored !== undefined && !reachableStale(stored, options.now())) return { snapshot: stored, refreshed: false };
  try { return { snapshot: await refreshReachable(options, iss, cid), refreshed: true }; } catch (error) { if (stored !== undefined) return { snapshot: stored, refreshed: false }; throw error; }
}

/**
 * A call to one model was refused (403, not found, or "model not enabled"): the model is marked unavailable at once and the snapshot is made stale so the next read refreshes it. Nothing here asks the provider.
 * `recheck` (a refusal that does not say the key or model is not allowed, say a content filter): the model stays as it is and is only asked again at the next refresh. Either way the model's earlier check is forgotten,
 * so the next refresh asks the provider again (a refused call is free) instead of trusting a week-old answer. `why` is a fixed reason; no provider text is stored.
 */
export async function markDenied(options: Pick<RefreshOptions, "store" | "now" | "log">, iss: string, cid: string, source: ReachableSource, id: string, why: "key_cannot_use" | "not_switched_on" | "recheck"): Promise<boolean> {
  const stored = await options.store.read(iss, cid).catch(() => undefined);
  if (stored === undefined) return false;
  let changed = false;
  const models = stored.models.map((m) => {
    if (m.source !== source || m.id !== id) return m;
    if (why !== "recheck" && m.availability.state === "unavailable" && m.checkedAt === undefined) return m;
    changed = true;
    const rest: ReachableModel = { ...m };
    delete rest.checkedAt; delete rest.checkedVersion;
    return why === "recheck" ? rest : { ...rest, availability: { state: "unavailable" as const, reason: why, message: reachableMessage(why, { model: m.displayName ?? m.name }) } };
  });
  if (!changed) return false;
  // Stale at once: the next read refreshes the lists (the model may be open again by then).
  await options.store.write(iss, cid, { ...stored, models, takenAt: Math.min(stored.takenAt, options.now() - REACHABLE_REFRESH_AFTER_MS) });
  options.log?.({ event: "reachable_model_denied", source });
  return true;
}
