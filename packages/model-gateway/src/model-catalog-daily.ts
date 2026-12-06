// The catalog's daily operator line: one log line per provider per run saying what changed and what is stuck, so a failed probe is read from the log and never sits unseen in the table.
//
//   new      models in this run's catalog that the last saved one did not hold.
//   failed   models whose probe ran for their current version and did not pass (all of them, every day, with the probe's fixed reason word) until an operator re-runs the probe and it passes.
//   gone     models the provider's list stopped showing in this run.
//   waiting  priced models still waiting for a probe (a throttled provider, the day's cap, the run's limit).
//   retiring models the provider lists as retiring (still offered, never a new default).
//
// Counts, plus the names of up to DAILY_NAMES_MAX of new, failed and gone. A name here passed the catalog's own name rule (letters, digits, `.`, `_`, `:`, `-`), and a reason is one of a fixed set of
// words: no provider text, no price, no key. The operator's `list` command (model-catalog-operator.ts) shows every model.
import { probeFailed, type CatalogModel, type CatalogSnapshot } from "./gateway-model-catalog.js";
import { probeDue } from "./model-catalog-probe.js";

export const DAILY_NAMES_MAX = 8;
export const CATALOG_DAILY_EVENT = "catalog_daily";
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export interface CatalogDailyLine { new: number; failed: number; gone: number; waiting: number; retiring: number; newNames: string; failedNames: string; goneNames: string }
const names = (items: readonly string[]): string => items.filter((n) => SAFE_NAME.test(n)).slice(0, DAILY_NAMES_MAX).join(",");

/** The line for one run: `previous` is the catalog the run started from, `models` the one it saved, `now` the run's clock (a model gone in this run has `goneAt === now`). */
export function catalogDailyLine(previous: CatalogSnapshot | undefined, models: readonly CatalogModel[], now: number): CatalogDailyLine {
  const held = new Set((previous?.models ?? []).map((m) => m.name));
  const added = models.filter((m) => !held.has(m.name));
  const failed = models.filter(probeFailed);
  // Gone is news only for a model the last catalog held as listed (a seed the list never showed starts gone and is new, not gone).
  const listedBefore = new Set((previous?.models ?? []).filter((m) => m.goneAt === undefined).map((m) => m.name));
  const gone = models.filter((m) => m.goneAt === now && listedBefore.has(m.name));
  return {
    new: added.length, failed: failed.length, gone: gone.length, waiting: models.filter((m) => probeDue(m)).length, retiring: models.filter((m) => m.retiring === true && m.goneAt === undefined).length,
    newNames: names(added.map((m) => m.name)), failedNames: names(failed.map((m) => `${m.name}:${m.probe?.reason ?? "unknown"}`)), goneNames: names(gone.map((m) => m.name)),
  };
}
