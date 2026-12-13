// Cost per build, MEASURED (batch WIKI-CODE; owner decision 2026-12-13: keep the existing caps, show the estimate in settings, replace placeholders with measured numbers plus headroom).
//
// What is measured: every finished build's record already says what it spent (`spentCents`), how many pages it wrote and (new) its dearest page (`maxPageCents`). From the project's finished builds:
//   - the figure PER PAGE is the median of spent / pages written (a build that wrote fewer than 3 pages measures nothing);
//   - the next build's CAP is that figure x the pages it plans x 1.5 (headroom), never below $5 and never above the hard maximum; its PAGE RESERVE is the dearest page seen x 1.5, within the reserve's own bounds.
// With nothing measured the placeholder limits stand (`WIKI_BUILD_LIMITS_DEFAULT`) and the estimate says "not measured yet" instead of giving a dollar figure that is a guess. A project's own limit setting or a company lock
// (anything lower than the placeholder) always wins: measured numbers only replace the placeholder, never loosen a limit a person or the company set.
import { WIKI_BUILD_LIMITS_DEFAULT, WIKI_BUILD_LIMITS_MAX, WIKI_PAGE_RESERVE_MIN_CENTS, type WikiBuildLimits, type WikiBuildRecord, type WikiEstimate } from "@agentx/contracts";

/** Extra room over the measured figure. */
export const WIKI_COST_HEADROOM = 1.5;
/** The lowest cap a measured build gets: a small project still needs room for the planning step and a few pages. */
export const WIKI_MEASURED_CAP_FLOOR_CENTS = 500;
/** A build that wrote fewer pages than this says nothing about cost per page. */
export const WIKI_MEASURE_MIN_PAGES = 3;

export interface WikiMeasured { builds: number; perPageCents: number; maxPageCents?: number | undefined }

/** What the project's finished builds say about cost, or undefined when none measures anything. Pure. */
export function measuredOf(records: readonly WikiBuildRecord[]): WikiMeasured | undefined {
  const perPage = records
    .filter((record) => record.state === "done" && record.spentCents !== undefined && record.spentCents > 0 && record.counts.pagesWritten >= WIKI_MEASURE_MIN_PAGES)
    .map((record) => ({ cents: record.spentCents! / record.counts.pagesWritten, max: record.maxPageCents }));
  if (perPage.length === 0) return undefined;
  const sorted = perPage.map((entry) => entry.cents).sort((a, b) => a - b);
  const median = sorted.length % 2 === 1 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  const maxes = perPage.flatMap((entry) => (entry.max === undefined ? [] : [entry.max]));
  return { builds: perPage.length, perPageCents: Math.max(1, Math.ceil(median)), ...(maxes.length === 0 ? {} : { maxPageCents: Math.max(...maxes) }) };
}

/** Which of the two measured limits a person (the project's setting) or the company (its lock) named. A named limit is never replaced by a measured one, even when it equals the placeholder. */
export type WikiNamedLimits = { budgetCents: boolean; pageReserveCents: boolean };
export function namedWikiLimits(...sources: unknown[]): WikiNamedLimits {
  const named = (field: string): boolean => sources.some((source) => typeof source === "object" && source !== null && !Array.isArray(source) && (source as Record<string, unknown>)[field] !== undefined);
  return { budgetCents: named("budgetCents"), pageReserveCents: named("pageReserveCents") };
}

/**
 * The limits a build starts with: the effective limits, with the placeholder budget and page reserve replaced by measured ones. Only when the limits are still the placeholders and nobody named them (`named`: a value the
 * project's setting or the company's lock gives stays, even one equal to the placeholder).
 */
export function limitsWithMeasured(base: WikiBuildLimits, measured: WikiMeasured | undefined, plannedPages: number, named: WikiNamedLimits = { budgetCents: false, pageReserveCents: false }): WikiBuildLimits {
  if (measured === undefined) return base;
  const budget = Math.min(WIKI_BUILD_LIMITS_MAX.budgetCents, Math.max(WIKI_MEASURED_CAP_FLOOR_CENTS, Math.ceil(measured.perPageCents * Math.max(1, plannedPages) * WIKI_COST_HEADROOM)));
  const reserve = measured.maxPageCents === undefined ? base.pageReserveCents : Math.min(WIKI_BUILD_LIMITS_MAX.pageReserveCents, Math.max(WIKI_PAGE_RESERVE_MIN_CENTS, Math.ceil(measured.maxPageCents * WIKI_COST_HEADROOM)));
  return {
    ...base,
    budgetCents: !named.budgetCents && base.budgetCents === WIKI_BUILD_LIMITS_DEFAULT.budgetCents ? budget : base.budgetCents,
    pageReserveCents: !named.pageReserveCents && base.pageReserveCents === WIKI_BUILD_LIMITS_DEFAULT.pageReserveCents ? reserve : base.pageReserveCents,
  };
}

const dollars = (cents: number): string => `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;

/** The settings drawer's estimate: one size (the full wiki), the measured figure when there is one, and the cap the build runs under. Fixed words and numbers only. Pure. */
export function wikiEstimateOf(input: { measured: WikiMeasured | undefined; pages: number; limits: WikiBuildLimits }): WikiEstimate {
  const capCents = limitsWithMeasured(input.limits, input.measured, input.pages).budgetCents;
  const cap = `Capped at ${dollars(capCents)}.`;
  if (input.measured === undefined) return { basis: "not_measured", builds: 0, pages: input.pages, capCents, line: `Cost not measured yet: no finished build to measure from. ${cap}` };
  const estimateCents = Math.min(capCents, input.measured.perPageCents * input.pages);
  return {
    basis: "measured", builds: input.measured.builds, perPageCents: input.measured.perPageCents, pages: input.pages, estimateCents, capCents,
    line: `About ${String(input.pages)} pages, about ${dollars(estimateCents)} (measured on ${String(input.measured.builds)} earlier ${input.measured.builds === 1 ? "build" : "builds"}). ${cap}`,
  };
}
