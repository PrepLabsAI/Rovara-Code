// The catalog job: the second half of the daily price job's run (after the prices are fresh) and what an operator's run-now task runs. For each provider it names:
//
//   1. discovery: the provider's list API (free). A list that fails, or comes back empty, changes nothing: the last good catalog is kept and the run goes on with it.
//   2. Gate A: each model's exact price from the price snapshot the gateway already reads (never a guess).
//   3. Gate B: one tiny tool-calling probe per newly priced model, under the per-probe and the day's cost caps (model-catalog-probe.ts).
//   4. the new catalog is saved (compare-and-set on its version) and the operator's open requests are stamped done.
//
// It never spends on discovery, never probes a seed or an unpriced model, never lets one provider's failure stop another, and never fails the price job: every outcome is one fixed-word
// log line with counts (no model names, no provider text, no key).
import type { CredentialSource } from "./aws.js";
import { openAiKeySeeds, ANTHROPIC_KEY_AGENT_MODELS } from "./offered-models.js";
import { applyPrices, mergeDiscovery, type CatalogPrices, type CatalogSnapshot, type CatalogSource, type DiscoveredModel } from "./gateway-model-catalog.js";
import { discoverAnthropic, discoverBedrock, discoverOpenAi, withoutDatedTwins } from "./model-catalog-discovery.js";
import { anthropicMessages, anthropicModels, bedrockControl, bedrockRuntimePost, openAiChat, openAiModels, type JsonAnswer, type JsonFetch } from "./model-catalog-ports.js";
import { PROBE_DAILY_CAP_MICROS_DEFAULT, runProbes, type ProbeRequest, type ProbeSpend } from "./model-catalog-probe.js";
import type { CatalogRequest } from "./model-catalog-store.js";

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
  /** Rovara's own discovery and probe keys; a provider without one is not run. */
  keys: Partial<Record<"openai" | "anthropic", () => Promise<string>>>;
  now: () => number;
  log: (line: { event: string } & Record<string, string | number | boolean>) => void;
}
export const CATALOG_LOG = Object.freeze({ run: "catalog_run", discoveryFailed: "catalog_discovery_failed", saveFailed: "catalog_save_failed", skipped: "catalog_skipped" });

const seedsOf = (source: CatalogSource, config: CatalogJobConfig): ReadonlyMap<string, string> =>
  source === "rovara" ? config.rovaraSeeds : new Map((source === "openai" ? openAiKeySeeds() : ANTHROPIC_KEY_AGENT_MODELS).map((name) => [name, name]));

/** What the provider lists now (free). Throws when the list cannot be read. */
async function discover(source: CatalogSource, config: CatalogJobConfig, ports: CatalogJobPorts): Promise<DiscoveredModel[]> {
  if (source === "rovara") {
    const control = bedrockControl({ region: config.region, credentials: ports.credentials, http: ports.http, now: ports.now });
    const [models, profiles] = await Promise.all([control.models(), control.profiles()]);
    return discoverBedrock(models, profiles, config.region);
  }
  const key = ports.keys[source];
  if (key === undefined) throw new Error("no discovery key");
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
  if (source === "openai") { const send = openAiChat({ http: ports.http, key }); return (request) => send(request.body, request.path); }
  const send = anthropicMessages({ http: ports.http, key });
  return (request) => send(request.body);
}

export interface CatalogRunCounts { discovered: number; priced: number; probed: number; passed: number; failed: number; spentMicros: number; skippedProbes: number; offered: number }
/** One provider's run. Returns undefined when the provider could not be run at all (nothing changed). */
export async function runCatalogSource(source: CatalogSource, config: CatalogJobConfig, ports: CatalogJobPorts, forced: ReadonlySet<string>): Promise<CatalogRunCounts | undefined> {
  const store = ports.stores[source];
  const previous = await store.load();
  let found: DiscoveredModel[] | undefined;
  try { found = await discover(source, config, ports); } catch { found = undefined; }
  // An empty list is a failed list (a provider with no models is not believed): the last good catalog stands and is still priced and probed below.
  if (found !== undefined && found.length === 0 && (previous?.models.some((m) => m.origin === "discovered" && m.goneAt === undefined) ?? false)) found = undefined;
  if (found === undefined) ports.log({ event: CATALOG_LOG.discoveryFailed, source });
  const now = ports.now();
  const merged = found === undefined ? previous : mergeDiscovery(previous, source, found, seedsOf(source, config), now);
  if (merged === undefined) return undefined;
  const priced = await applyPrices(merged.models, source, ports.prices, now);
  const send = sender(source, config, ports);
  const probes = send === undefined ? { models: priced, ran: 0, passed: 0, failed: 0, spentMicros: 0, skipped: 0 }
    : await runProbes(priced, { source, send, spend: ports.spend, now: ports.now, dailyCapMicros: config.dailyCapMicros ?? PROBE_DAILY_CAP_MICROS_DEFAULT, forced });
  const next: CatalogSnapshot = { version: (previous?.version ?? 0) + 1, source, savedAt: now, models: probes.models };
  if (!await store.save(next, previous?.version ?? 0)) { ports.log({ event: CATALOG_LOG.saveFailed, source }); return undefined; }
  return { discovered: found?.length ?? 0, priced: probes.models.filter((m) => m.price !== undefined).length, probed: probes.ran, passed: probes.passed, failed: probes.failed, spentMicros: probes.spentMicros, skippedProbes: probes.skipped, offered: probes.models.filter((m) => m.origin === "seed" || (m.probe?.passed === true && m.price !== undefined && m.goneAt === undefined)).length };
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
      if (counts === undefined) continue;
      saved++;
      ports.log({ event: CATALOG_LOG.run, source, ...counts });
      for (const request of mine) await ports.requests.done(request).catch(() => undefined);
    } catch { ports.log({ event: CATALOG_LOG.saveFailed, source }); }
  }
  return saved;
}
