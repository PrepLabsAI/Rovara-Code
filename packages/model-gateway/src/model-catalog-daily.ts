// The catalog's daily operator line: one log line per provider per run saying what changed and what is stuck, so a failed probe is read from the log and never sits unseen in the table.
//
//   new      models in this run's catalog that the last saved one did not hold.
//   failed   models whose probe ran for their current version and did not pass (all of them, every day, with the probe's fixed reason word) until an operator re-runs the probe and it passes.
//   gone     models the provider's list stopped showing in this run.
//   waiting  priced models still waiting for a probe (a throttled provider, the day's cap, the run's limit).
//   retiring models that are retiring (a provider's legacy word, a dated end of life, or a list that stopped showing them for two runs): still offered, never a new default.
//   retired  models past their dated retirement: no longer offered.
//   probing  `on`, or `no_key` when this provider has no Rovara key (listed where the list is public, nothing probed: its models read "not tried by Rovara").
//
// A provider with no Rovara key is SKIPPED, in plain words: `catalogSkippedLine` (status "skipped", reason `no_key`), one line a run, and its catalog is left exactly as the last run saved it.
// The Rovara AI (Bedrock) line also carries the BASELINE (`baseline` ok or broken): Rovara's own AI always has at least one offered model whose tool-calling check passed. `broken` is the
// operator's alarm line (`catalog_baseline_broken`, model-catalog-job.ts): a company on Rovara's AI would have nothing to run on.
//
// Counts, plus the names of up to DAILY_NAMES_MAX of new, failed, gone and retiring. A name here passed the catalog's own name rule (letters, digits, `.`, `_`, `:`, `-`), and a reason is one of a fixed set of
// words: no provider text, no price, no key. The operator's `list` command (model-catalog-operator.ts) shows every model.
import { isRetiring, modelOffered, probeFailed, retirementDay, retirementOf, shutDown, toolVerified, type CatalogModel, type CatalogSnapshot, type CatalogSource } from "./gateway-model-catalog.js";
import { probeDue } from "./model-catalog-probe.js";

export const DAILY_NAMES_MAX = 8;
export const CATALOG_DAILY_EVENT = "catalog_daily";
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
/** Why a provider was skipped, or why its probes were (fixed words). */
export type SkipReason = "no_key";
export type Probing = "on" | "no_key";

export interface CatalogDailyLine {
  status: "ran"; probing: Probing; new: number; failed: number; gone: number; waiting: number; retiring: number; retired: number; newNames: string; failedNames: string; goneNames: string;
  /** Up to DAILY_NAMES_MAX retiring models with their day where one is known (`name:2026-12-11`, or `name:undated`). */
  retiringNames: string; baseline?: "ok" | "broken";
  /** Models Bedrock says this account cannot call (no access, or no quota): how many, and up to DAILY_NAMES_MAX as `name:no_access` or `name:no_quota`. Present only when there is one. */
  unavailable?: number; unavailableNames?: string;
}
export interface CatalogSkippedLine { status: "skipped"; reason: SkipReason; models: number }
const names = (items: readonly string[]): string => items.filter((n) => SAFE_NAME.test(n)).slice(0, DAILY_NAMES_MAX).join(",");

/**
 * Rovara's AI always works: it holds at least one model that is offered, retiring-free and tool-verified for its current version. False means a company on Rovara's AI could run nothing (the line says
 * `broken`). Measured ratings (which checks have a measured model) join this when the rating store lands; this is the part the catalog itself can know.
 */
export function baselineOk(models: readonly CatalogModel[], now: number, source?: CatalogSource): boolean {
  return models.some((m) => modelOffered(m, undefined, now, source) && toolVerified(m) && !isRetiring(m));
}

/** The line for one run: `previous` is the catalog the run started from, `models` the one it saved, `now` the run's clock (a model gone in this run has `goneAt === now`). */
export function catalogDailyLine(previous: CatalogSnapshot | undefined, models: readonly CatalogModel[], now: number, options: { source?: CatalogSource; probing?: Probing } = {}): CatalogDailyLine {
  const held = new Set((previous?.models ?? []).map((m) => m.name));
  const added = models.filter((m) => !held.has(m.name));
  const failed = models.filter(probeFailed);
  const unavailable = models.filter((m) => m.access !== undefined);
  // Gone is news only for a model the last catalog held as listed (a seed the list never showed starts gone and is new, not gone).
  const listedBefore = new Set((previous?.models ?? []).filter((m) => m.goneAt === undefined).map((m) => m.name));
  const gone = models.filter((m) => m.goneAt === now && listedBefore.has(m.name));
  const retiring = models.filter((m) => isRetiring(m) && !shutDown(m, now) && (m.goneAt === undefined || m.origin === "seed"));
  const dated = (m: CatalogModel): string => { const on = retirementOf(m)?.on; return `${m.name}:${on === undefined ? "undated" : retirementDay(on)}`; };
  return {
    status: "ran", probing: options.probing ?? "on",
    new: added.length, failed: failed.length, gone: gone.length, waiting: models.filter((m) => probeDue(m, undefined, now)).length, retiring: retiring.length, retired: models.filter((m) => shutDown(m, now)).length,
    newNames: names(added.map((m) => m.name)), failedNames: names(failed.map((m) => `${m.name}:${m.probe?.reason ?? "unknown"}`)), goneNames: names(gone.map((m) => m.name)), retiringNames: names(retiring.map(dated)),
    ...(unavailable.length === 0 ? {} : { unavailable: unavailable.length, unavailableNames: names(unavailable.map((m) => `${m.name}:${m.access?.state ?? "unknown"}`)) }),
    ...(options.source === "rovara" ? { baseline: baselineOk(models, now, options.source) ? "ok" as const : "broken" as const } : {}),
  };
}

/** The line for a provider this install holds no key for: skipped, and the catalog it had is untouched. */
export const catalogSkippedLine = (reason: SkipReason, previous: CatalogSnapshot | undefined): CatalogSkippedLine => ({ status: "skipped", reason, models: previous?.models.length ?? 0 });
