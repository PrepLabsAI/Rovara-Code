// Rung 2 of the zero-setup browser proof: how the plan's page checks join the pictures' run in the worker. The pages the assertions look at are always visited, whether a changed file picked them or not, and they are the first
// of the run's at most five pages (`BROWSER_EVIDENCE_ROUTES_MAX`); the changed pages fill what is left, and the rest are "not shown: over the route cap" as before.
import { BROWSER_EVIDENCE_NOT_SHOWN_MAX, BROWSER_EVIDENCE_ROUTES_MAX, pageAssertionRoutes, pageAssertionsOf, type BrowserEvidenceAssertionResult, type BrowserEvidenceNotShown, type BrowserEvidencePick, type PageAssertion, type PageCheck } from "@agentx/contracts";

export type PickedPages = Extract<BrowserEvidencePick, { status: "picked" }>;

/**
 * The run's pages: the assertions' pages first, then the changed pages the picker chose. With no assertions the pick is returned as it is. With them, a pick of "no changed page" (or changes that could not be read) is not a reason to
 * skip the run: the assertions' pages are still visited. A run with no recipe stays "not run".
 */
export function pagesWithPageChecks(pick: BrowserEvidencePick, assertionRoutes: readonly string[]): BrowserEvidencePick {
  if (assertionRoutes.length === 0) return pick;
  if (pick.status === "not_run" && pick.reason === "no_recipe") return pick;
  const changed: PickedPages = pick.status === "picked" ? pick : { status: "picked", routes: [], notShown: [], moreNotShown: 0 };
  const all = [...new Set([...assertionRoutes, ...changed.routes])];
  const overflow: BrowserEvidenceNotShown[] = all.slice(BROWSER_EVIDENCE_ROUTES_MAX).map((route) => ({ route, reason: "over_route_cap" as const }));
  const notShown = [...changed.notShown, ...overflow];
  return {
    status: "picked", routes: all.slice(0, BROWSER_EVIDENCE_ROUTES_MAX),
    notShown: notShown.slice(0, BROWSER_EVIDENCE_NOT_SHOWN_MAX), moreNotShown: changed.moreNotShown + Math.max(0, notShown.length - BROWSER_EVIDENCE_NOT_SHOWN_MAX),
  };
}

// ---- the worker's use of them

/**
 * The run's pages and assertions: the plan's page checks become assertions for a recipe with no sign-in only (signed-out pages), and their pages join the picked ones (`pagesWithPageChecks`). With a sign-in, or no checks, the pick is
 * returned as it is and there are no assertions.
 */
export function pageChecksRun(input: { recipe: { signIn?: unknown }; pageChecks?: readonly PageCheck[] | undefined }, pick: BrowserEvidencePick): { picked: BrowserEvidencePick; assertions: readonly PageAssertion[] } {
  const assertions: readonly PageAssertion[] = input.recipe.signIn === undefined ? pageAssertionsOf(input.pageChecks ?? []) : [];
  return { picked: pagesWithPageChecks(pick, pageAssertionRoutes(assertions)), assertions };
}

/** The executor plan's member for these assertions, or nothing. */
export const assertionsField = (assertions: readonly PageAssertion[] | undefined): { assertions?: PageAssertion[] } => (assertions === undefined || assertions.length === 0 ? {} : { assertions: [...assertions] });

/** The ids the capture program may print a verdict for. */
export const assertionIdsOf = (assertions: readonly PageAssertion[] | undefined): string[] => (assertions ?? []).map((assertion) => assertion.id);

/** A page's answer member for its assertions: the verdicts the program printed for them (one it did not print is left out and reads "not run"), or nothing. */
export function verdictsOnPage(assertions: readonly PageAssertion[] | undefined, route: string, printed: ReadonlyMap<string, BrowserEvidenceAssertionResult>): { assertions?: Array<{ id: string; result: BrowserEvidenceAssertionResult }> } {
  const rows = (assertions ?? []).filter((assertion) => assertion.route === route && printed.has(assertion.id)).map((assertion) => ({ id: assertion.id, result: printed.get(assertion.id)! }));
  return rows.length === 0 ? {} : { assertions: rows };
}

/** Whether a verdict line is one the program may print here: after the app's line, for an id that was asked for, once. */
export function takeAssertionLine(line: { id: string; result: BrowserEvidenceAssertionResult }, state: { appPrinted: boolean; ids: readonly string[] | undefined; seen: Map<string, BrowserEvidenceAssertionResult> }): boolean {
  if (!state.appPrinted || state.ids?.includes(line.id) !== true || state.seen.has(line.id)) return false;
  state.seen.set(line.id, line.result);
  return true;
}
