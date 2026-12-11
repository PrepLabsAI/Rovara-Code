// Rung 2 of the zero-setup browser proof: the executor's book of page assertions for one run. It holds what was asked (the approved plan's assertions, on pages of the run), takes the verdicts a driver gives for a page and keeps only
// those that were asked for on that page, once per side, of the three fixed kinds, and gives the run's rows (a verdict nobody gave is `not_run`, "could not check") or the capture program's verdict lines. Never keeps a driver's own words.
import { BROWSER_EVIDENCE_ASSERTIONS_MAX, BROWSER_EVIDENCE_ASSERTION_RESULTS, type BrowserEvidenceAssertionResult, type BrowserEvidenceAssertionRow, type PageAssertion } from "@agentx/contracts";

export type LedgerSide = "before" | "after";

export interface AssertionLedger {
  /** Whether the plan asks anything of this page. */
  asks(route: string): boolean;
  /** The option a capture call carries for this page: the whole list (the driver picks its page's own), or nothing. */
  optionsFor(route: string): { assertions?: readonly PageAssertion[] };
  /** Takes what a driver answered for this page on this side. Anything but a verdict that was asked for is left out. */
  keep(side: LedgerSide, route: string, answer: unknown): void;
  /** The run's rows, or nothing when no assertion was asked. */
  rows(): { assertions?: BrowserEvidenceAssertionRow[] };
  /** The capture program's lines for the candidate's side: one per assertion, in the plan's order. */
  lines(side: LedgerSide): Array<{ t: "assertion"; id: string; result: BrowserEvidenceAssertionResult }>;
}

/** Throws when the assertions are more than the most, an id is used twice, or one is on a page that is not in the run. */
export function createAssertionLedger(assertions: readonly PageAssertion[] | undefined, routes: readonly string[], invalid: string): AssertionLedger {
  const asked: readonly PageAssertion[] = assertions ?? [];
  const ids = new Set(asked.map((assertion) => assertion.id));
  if (asked.length > BROWSER_EVIDENCE_ASSERTIONS_MAX || ids.size !== asked.length || asked.some((assertion) => !routes.includes(assertion.route))) throw new Error(invalid);
  const pages = new Set(asked.map((assertion) => assertion.route));
  const verdicts: Record<LedgerSide, Map<string, BrowserEvidenceAssertionResult>> = { before: new Map(), after: new Map() };
  const resultOf = (side: LedgerSide, id: string): BrowserEvidenceAssertionResult => verdicts[side].get(id) ?? "not_run";
  return {
    asks: (route) => pages.has(route),
    optionsFor: (route) => (pages.has(route) ? { assertions: asked } : {}),
    keep(side, route, answer) {
      const given: unknown = typeof answer === "object" && answer !== null ? (answer as { assertions?: unknown }).assertions : undefined;
      if (!Array.isArray(given)) return;
      const wanted = new Set(asked.filter((assertion) => assertion.route === route).map((assertion) => assertion.id));
      for (const row of given as unknown[]) {
        const { id, result } = (typeof row === "object" && row !== null ? row : {}) as { id?: unknown; result?: unknown };
        if (typeof id === "string" && wanted.has(id) && !verdicts[side].has(id) && (BROWSER_EVIDENCE_ASSERTION_RESULTS as readonly unknown[]).includes(result)) verdicts[side].set(id, result as BrowserEvidenceAssertionResult);
      }
    },
    rows: () => (asked.length === 0 ? {} : { assertions: asked.map((assertion) => ({ id: assertion.id, before: resultOf("before", assertion.id), after: resultOf("after", assertion.id) })) }),
    lines: (side) => asked.map((assertion) => ({ t: "assertion" as const, id: assertion.id, result: resultOf(side, assertion.id) })),
  };
}
