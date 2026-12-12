// The catalog job: the second half of the daily price job's run (after the prices are fresh) and what an operator's run-now task runs. For each provider it names:
//
//   1. discovery: the provider's list API (free). A list that fails, or comes back empty, changes nothing: the last good catalog is kept and the run goes on with it.
//   2. Gate A: each model's exact price from the price snapshot the gateway already reads (never a guess).
//   3. Gate B: one tiny tool-calling probe per newly priced model, under the per-probe and the day's cost caps (model-catalog-probe.ts).
//   4. the new catalog is saved (compare-and-set on its version) and the operator's open requests are stamped done.
//
// Four providers: Rovara's own Bedrock (the job's role: no key, never absent), OpenAI, Anthropic and OpenRouter. The two key providers need Rovara's OWN discovery key; with none, the provider is SKIPPED
// and reported as such (`catalog_daily` status skipped, reason no_key), its catalog untouched. OpenRouter's list is public (the price job's item): it is listed and priced with no key at all, and
// probed only with Rovara's own OpenRouter key; with none its models read "not tried by Rovara". OpenRouter holds only the models Rovara has decided to try (below), never all of them.
// Every probe, on every provider, uses Rovara's own account or Rovara's own key (`ports.keys`), never a company's, and all of them share the one day's cap.
//
// It never spends on discovery, never probes an unpriced model, never lets one provider's failure stop another, and never fails the price job: every outcome is one fixed-word log line with
// counts (no provider text, no key). A seed is probed like any model: it stays offered while it waits and is held back only when its probe fails. A failed discovery names why (a reason word and a short
// fixed-shape detail, `catalog_discovery_failed`), and each run that saves ends with one operator line of what is new, failed and gone (`catalog_daily`, model-catalog-daily.ts).
import type { CredentialSource } from "./aws.js";
import { OPENAI_KEY_AGENT_MODELS, ANTHROPIC_KEY_AGENT_MODELS } from "./offered-models.js";
import { applyPrices, mergeDiscovery, modelOffered, toolVerified, withRetirements, type CatalogModel, type CatalogPrices, type CatalogSnapshot, type CatalogSource, type DiscoveredModel } from "./gateway-model-catalog.js";
import { discoverAnthropic, discoverBedrock, discoverOpenAi, discoverOpenRouter, openRouterTwins, withoutDatedTwins } from "./model-catalog-discovery.js";
import { catalogDailyLine, catalogSkippedLine, CATALOG_DAILY_EVENT, type Probing, type SkipReason } from "./model-catalog-daily.js";
import { checkAccess, type AccessPorts } from "./model-catalog-access.js";
import { anthropicMessages, anthropicModels, bedrockControl, bedrockRuntimePost, catalogFailure, CatalogCallError, openAiChat, openAiModels, openRouterChat, type JsonAnswer, type JsonFetch } from "./model-catalog-ports.js";
import { PROBE_DAILY_CAP_MICROS_DEFAULT, runProbes, type ProbeRequest, type ProbeSpend } from "./model-catalog-probe.js";
import type { CatalogRequest, OperatorRetirements } from "./model-catalog-store.js";
import type { OpenRouterCatalogEntry } from "./openrouter-catalog.js";
import { openRouterEntryPolicy, type OpenRouterPolicy } from "./openrouter-policy.js";

export interface CatalogJobConfig {
  /** The providers this install runs the catalog for (GATEWAY_CATALOG_SOURCES). */
  sources: readonly CatalogSource[];
  region: string;
  /** Rovara AI's seeds (the allow-list env): name to Bedrock id. */
  rovaraSeeds: ReadonlyMap<string, string>;
  dailyCapMicros?: number;
}
export interface CatalogJobPorts {
  stores: Readonly<Record<CatalogSource, { load(): Promise<CatalogSnapshot | undefined>; save(snapshot: CatalogSnapshot, expectedVersion: number): Promise<boolean> }>>;
  requests: { pending(): Promise<CatalogRequest[]>; done(request: CatalogRequest): Promise<void> };
  spend: ProbeSpend;
  prices: CatalogPrices;
  http: JsonFetch;
  credentials: CredentialSource;
  /**
   * Rovara's OWN discovery and probe keys, one per key provider, never a company's (no company key is reachable from here). A key provider with none is skipped; OpenRouter without one is
   * listed and priced but not probed.
   */
  keys: Partial<Record<"openai" | "anthropic" | "openrouter", () => Promise<string>>>;
  /** The operator's dated retirements (`retire`), `<source>/<name>` keys; absent or unreadable: none this run. */
  retirements?: () => Promise<OperatorRetirements>;
  /** OpenRouter's public list as the price job keeps it (no key, no extra network call), or undefined when none has been fetched. */
  openRouterList?: () => Promise<readonly OpenRouterCatalogEntry[] | undefined>;
  /** The OpenRouter model ids a company chose or ran a task on in the last 30 days: one of the two ways a model joins the OpenRouter catalog. Absent: none is known. */
  openRouterInUse?: () => Promise<ReadonlySet<string>>;
  /** Rovara's own Bedrock only: reads of what this account can call (model-catalog-access.ts). Absent: no access verdicts this run. */
  access?: AccessPorts;
  now: () => number;
  log: (line: { event: string } & Record<string, string | number | boolean>) => void;
}
export const CATALOG_LOG = Object.freeze({ run: "catalog_run", discoveryFailed: "catalog_discovery_failed", saveFailed: "catalog_save_failed", skipped: "catalog_skipped", daily: CATALOG_DAILY_EVENT, baselineBroken: "catalog_baseline_broken", accessUnread: "catalog_access_unread", nothingOffered: "catalog_nothing_offered" });

const seedsOf = (source: CatalogSource, config: CatalogJobConfig): ReadonlyMap<string, string> =>
  source === "rovara" ? config.rovaraSeeds : source === "openrouter" ? new Map() : new Map((source === "openai" ? OPENAI_KEY_AGENT_MODELS : ANTHROPIC_KEY_AGENT_MODELS).map((name) => [name, name]));
/** Why a provider cannot be run at all this run: a key provider (OpenAI, Anthropic) lists only with Rovara's own key. Undefined: it can run (Rovara's Bedrock and OpenRouter's public list need none). */
const skipReasonOf = (source: CatalogSource, ports: Pick<CatalogJobPorts, "keys">): SkipReason | undefined =>
  (source === "openai" || source === "anthropic") && ports.keys[source] === undefined ? "no_key" : undefined;
/** The OpenRouter models this run lists: only a priced model with a policy, and only the ones Rovara tries (in the catalog already, in use, an operator's probe request, or the same model another source offers). */
async function openRouterChosen(ports: CatalogJobPorts, previous: CatalogSnapshot | undefined, forced: ReadonlySet<string>, entries: readonly OpenRouterCatalogEntry[], now: number): Promise<Set<string>> {
  const chosen = new Set<string>([...(previous?.models ?? []).map((m) => m.name), ...forced]);
  try { for (const id of await (ports.openRouterInUse?.() ?? Promise.resolve(new Set<string>()))) chosen.add(id); } catch { /* No usage read this run: the other ways still apply. */ }
  const others: string[] = [];
  for (const other of ["rovara", "openai", "anthropic"] as const) {
    try { for (const m of (await ports.stores[other].load())?.models ?? []) if (modelOffered(m, undefined, now, other) && toolVerified(m)) others.push(m.name); } catch { /* That source's catalog is not read this run. */ }
  }
  for (const id of openRouterTwins(entries, others)) chosen.add(id);
  return chosen;
}

/** What the provider lists now (free). Throws when the list cannot be read. */
async function discover(source: CatalogSource, config: CatalogJobConfig, ports: CatalogJobPorts, openRouter: { entries: readonly OpenRouterCatalogEntry[]; chosen: ReadonlySet<string> } | undefined): Promise<DiscoveredModel[]> {
  if (source === "openrouter") {
    if (openRouter === undefined) throw new CatalogCallError("no_list", "openrouter list");
    return discoverOpenRouter(openRouter.entries, openRouter.chosen);
  }
  if (source === "rovara") {
    const control = bedrockControl({ region: config.region, credentials: ports.credentials, http: ports.http, now: ports.now });
    const [models, profiles] = await Promise.all([control.models(), control.profiles()]);
    return discoverBedrock(models, profiles, config.region);
  }
  const key = ports.keys[source];
  if (key === undefined) throw new CatalogCallError("no_key", "discovery key");
  const keyed = { http: ports.http, key };
  return source === "openai" ? discoverOpenAi(await openAiModels(keyed)()) : withoutDatedTwins(discoverAnthropic(await anthropicModels(keyed)()), seedsOf(source, config));
}
/** Sends one probe for a provider with Rovara's own credentials; undefined when this install holds none for it (no probe then). */
function sender(source: CatalogSource, config: CatalogJobConfig, ports: CatalogJobPorts): ((request: ProbeRequest) => Promise<JsonAnswer>) | undefined {
  if (source === "rovara") {
    const post = bedrockRuntimePost({ region: config.region, credentials: ports.credentials, http: ports.http, now: ports.now });
    return (request) => post(request.path!, request.body);
  }
  const key = ports.keys[source];
  if (key === undefined) return undefined;
  if (source === "openrouter") { const send = openRouterChat({ http: ports.http, key }); return (request) => send(request.body); }
  if (source === "openai") { const send = openAiChat({ http: ports.http, key }); return (request) => send(request.body, request.path); }
  const send = anthropicMessages({ http: ports.http, key });
  return (request) => send(request.body);
}

export interface CatalogRunCounts { discovered: number; priced: number; probed: number; passed: number; failed: number; spentMicros: number; skippedProbes: number; offered: number }
/** The provider was not run at all (no Rovara key): its catalog is as the last run left it. */
export const SKIPPED = "skipped" as const;
/** One provider's run. Returns undefined when the provider could not be run at all (nothing changed), `SKIPPED` when it has no Rovara key. */
/** OpenRouter: the public list (no key) and the models Rovara tries from it, each with a price and a policy of its own (a free or unpriced model is never tried). */
async function openRouterPlan(ports: CatalogJobPorts, previous: CatalogSnapshot | undefined, forced: ReadonlySet<string>, now: number): Promise<{ openRouter: { entries: readonly OpenRouterCatalogEntry[]; chosen: ReadonlySet<string> } | undefined; policies: Map<string, OpenRouterPolicy> }> {
  const policies = new Map<string, OpenRouterPolicy>();
  let entries: readonly OpenRouterCatalogEntry[] | undefined;
  try { entries = await ports.openRouterList?.(); } catch { entries = undefined; }
  if (entries === undefined) return { openRouter: undefined, policies };
  const priced = entries.filter((entry) => { const policy = openRouterEntryPolicy(entry); if (policy?.class !== "priced") return false; policies.set(entry.id, policy); return true; });
  return { openRouter: { entries: priced, chosen: await openRouterChosen(ports, previous, forced, priced, now) }, policies };
}

/** What the provider lists now, or the last good catalog standing when the list failed (the failure is logged in fixed words). */
async function listProvider(source: CatalogSource, config: CatalogJobConfig, ports: CatalogJobPorts, previous: CatalogSnapshot | undefined, openRouter: Parameters<typeof discover>[3], now: number): Promise<{ found: DiscoveredModel[] | undefined; merged: CatalogSnapshot | undefined }> {
  let found: DiscoveredModel[] | undefined;
  let failure: { reason: string; detail: string } | undefined;
  try { found = await discover(source, config, ports, openRouter); } catch (error) { found = undefined; failure = catalogFailure(error); }
  // An empty list is a failed list (a provider with no models is not believed): the last good catalog stands and is still priced and probed below. (An OpenRouter list that picks no model is empty on purpose.)
  if (source !== "openrouter" && found !== undefined && found.length === 0 && (previous?.models.some((m) => m.origin === "discovered" && m.goneAt === undefined) ?? false)) { found = undefined; failure = { reason: "empty_list", detail: "0 models" }; }
  if (found === undefined) ports.log({ event: CATALOG_LOG.discoveryFailed, source, reason: failure?.reason ?? "unknown", detail: failure?.detail ?? "none" });
  return { found, merged: found === undefined ? previous : mergeDiscovery(previous, source, found, seedsOf(source, config), now) };
}

/**
 * What this account can call (Rovara's own Bedrock only): a model Bedrock says it has no access to, or no quota for, is not offered and not probed (its row says which); a read that failed leaves the earlier verdict as it was and is
 * said in one fixed line.
 */
async function withAccess(source: CatalogSource, models: CatalogModel[], ports: CatalogJobPorts, now: number): Promise<CatalogModel[]> {
  if (source !== "rovara" || ports.access === undefined) return models;
  const checked = await checkAccess(models, ports.access, now);
  if (checked.unread) ports.log({ event: CATALOG_LOG.accessUnread, source, reason: "read_failed", detail: `${String(checked.read)} read` });
  return checked.models;
}

/** The operator's dated retirements; none when they cannot be read (the provider's own dates still apply). */
async function readRetirements(ports: CatalogJobPorts): Promise<OperatorRetirements> {
  try { return await (ports.retirements?.() ?? Promise.resolve({})); } catch { return {}; }
}
/** Rovara's own catalog never replaces one that offered models with one that offers none (a short or wrong list): the previous state stands. */
function offersNothingNew(source: CatalogSource, previous: CatalogSnapshot | undefined, models: readonly CatalogModel[], now: number): boolean {
  const offers = (list: readonly CatalogModel[] | undefined): boolean => list?.some((m) => modelOffered(m, undefined, now, source)) ?? false;
  return source === "rovara" && !offers(models) && offers(previous?.models);
}

export async function runCatalogSource(source: CatalogSource, config: CatalogJobConfig, ports: CatalogJobPorts, forced: ReadonlySet<string>): Promise<CatalogRunCounts | typeof SKIPPED | undefined> {
  const store = ports.stores[source];
  const previous = await store.load();
  const skip = skipReasonOf(source, ports);
  if (skip !== undefined) {
    ports.log({ event: CATALOG_LOG.skipped, source, reason: skip });
    ports.log({ event: CATALOG_LOG.daily, source, ...catalogSkippedLine(skip, previous) });
    return SKIPPED;
  }
  const now = ports.now();
  const { openRouter, policies } = source === "openrouter" ? await openRouterPlan(ports, previous, forced, now) : { openRouter: undefined, policies: new Map<string, OpenRouterPolicy>() };
  const { found, merged } = await listProvider(source, config, ports, previous, openRouter, now);
  if (merged === undefined) return undefined;
  const priced = await withAccess(source, await applyPrices(withRetirements(source, merged.models, await readRetirements(ports)), source, ports.prices, now), ports, now);
  const send = sender(source, config, ports);
  const probing: Probing = send === undefined ? "no_key" : "on";
  const probes = send === undefined ? { models: priced, ran: 0, passed: 0, failed: 0, spentMicros: 0, skipped: 0 }
    : await runProbes(priced, { source, send, spend: ports.spend, now: ports.now, dailyCapMicros: config.dailyCapMicros ?? PROBE_DAILY_CAP_MICROS_DEFAULT, forced, ...(source === "openrouter" ? { openRouterPolicy: (name: string) => policies.get(name) } : {}) });
  if (offersNothingNew(source, previous, probes.models, now)) {
    ports.log({ event: CATALOG_LOG.nothingOffered, source, reason: "kept_previous", detail: `${String(probes.models.length)} models` });
    return undefined;
  }
  const next: CatalogSnapshot = { version: (previous?.version ?? 0) + 1, source, savedAt: now, models: probes.models };
  if (!await store.save(next, previous?.version ?? 0)) { ports.log({ event: CATALOG_LOG.saveFailed, source, reason: "version_moved", detail: "compare and set" }); return undefined; }
  const daily = catalogDailyLine(previous, probes.models, now, { source, probing });
  ports.log({ event: CATALOG_LOG.daily, source, ...daily });
  // Rovara's own AI is the baseline every company can fall back on: when it has no working model the operator hears of it by name, in its own line.
  if (daily.baseline === "broken") ports.log({ event: CATALOG_LOG.baselineBroken, source, reason: "no_working_model" });
  return { discovered: found?.length ?? 0, priced: probes.models.filter((m) => m.price !== undefined).length, probed: probes.ran, passed: probes.passed, failed: probes.failed, spentMicros: probes.spentMicros, skippedProbes: probes.skipped, offered: probes.models.filter((m) => modelOffered(m, undefined, now, source)).length };
}

/** The whole job. Returns the number of providers that saved a new catalog. Never throws. */
export async function runCatalogJob(config: CatalogJobConfig, ports: CatalogJobPorts): Promise<number> {
  let requests: CatalogRequest[] = [];
  try { requests = await ports.requests.pending(); } catch { /* Requests wait for the next run. */ }
  let saved = 0;
  for (const source of config.sources) {
    const mine = requests.filter((r) => r.source === source);
    const forced = new Set(mine.filter((r) => r.kind === "probe" && r.name !== undefined).map((r) => r.name!));
    try {
      const counts = await runCatalogSource(source, config, ports, forced);
      // A skipped provider (no key) leaves its operator requests open: they are answered the first run that has a key.
      if (counts === undefined || counts === SKIPPED) continue;
      saved++;
      ports.log({ event: CATALOG_LOG.run, source, ...counts });
      for (const request of mine) await ports.requests.done(request).catch(() => undefined);
    } catch (error) { const failure = catalogFailure(error); ports.log({ event: CATALOG_LOG.saveFailed, source, reason: failure.reason, detail: failure.detail }); }
  }
  return saved;
}
