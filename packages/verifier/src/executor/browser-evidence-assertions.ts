// Rung 2 of the zero-setup browser proof: the executor's half. It evaluates the approved plan's page assertions on ONE loaded page and returns one verdict per assertion (`pass`, `fail`, or `not_run` for "could not check").
//
// What an assertion is: DATA (page-checks.ts). A locator is a role and a name, or a text; an expectation is `visible`, `hidden` or `text`. Nothing here evaluates a string as code, builds a selector from the plan's words, or
// passes a plan value to anything but Playwright's own `getByRole` / `getByText` (the role is checked against a fixed list again here). The only calls made on the page are Playwright's read-only locator calls (`count`, `isVisible`,
// `innerText`): the page's own scripts are alive while they run, as for the visit, and the assertions change nothing on it.
//
// What leaves: the verdicts only. The page's text, the matched element's text and the locator never leave this function (a verdict is not an echo). The caller prints the id and the verdict.
//
// Visible means visible: Playwright's visibility (attached, has a box, not hidden), never "present in the HTML". A page that does not answer 2xx holds nothing: a missing page (404, 410) fails every assertion (a positive assertion
// about a page that does not exist on the base code is a failed positive: the change added it), and any other answer, or no answer, is "could not check".
import type { Locator, Page } from "playwright-core";
import { PAGE_CHECK_ROLES, type PageAssertion } from "@agentx/contracts";
import type { BrowserEvidenceAssertionResult } from "@agentx/contracts";

/** How long a page may take to show what a positive assertion looks for after the load event (a client-rendered page), shared by every assertion of the page. Never more than half of what the page has left. */
export const ASSERTION_SETTLE_MS = 3_000;
const POLL_MS = 100;
/** The most elements of one locator looked at: a locator that matches more is read as far as this. */
const MATCHES_MAX = 50;
const ROLES: ReadonlySet<string> = new Set(PAGE_CHECK_ROLES);

const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });
const folded = (text: string) => text.replace(/\s+/gu, " ").trim();

/** The Playwright locator of an assertion, or undefined for a role that is not on the fixed list (never a guess). */
function locatorOf(page: Page, assertion: PageAssertion): Locator | undefined {
  const { by } = assertion;
  if ("role" in by) return ROLES.has(by.role) ? page.getByRole(by.role, { name: by.name }) : undefined;
  return page.getByText(by.text);
}

/** Whether a shown element of the locator meets the expectation: any shown element for `visible`, one whose text is exactly `equals` (spaces folded) for `text`. */
async function someShown(locator: Locator, assertion: PageAssertion, stepMs: number): Promise<boolean> {
  const count = Math.min(await locator.count(), MATCHES_MAX);
  for (let index = 0; index < count; index += 1) {
    const element = locator.nth(index);
    if (!(await element.isVisible())) continue;
    if (assertion.kind !== "text") return true;
    if (folded(await element.innerText({ timeout: stepMs })) === folded(assertion.equals ?? "")) return true;
  }
  return false;
}

/**
 * The verdicts of `assertions` on the page the caller just loaded. `status` is the page's own answer (undefined when it gave none). A positive assertion is retried until `settleMs` (shared by all of them) has passed, so a page that
 * paints after the load event is not failed early; `hidden` is read once, after that wait. A locator that throws (the page went away, a step ran out of time) is "could not check", never a failure: a failed positive on the base code is
 * what proves a change, so it is only ever said of an answer the page really gave.
 */
export async function evaluatePageAssertions(page: Page, assertions: readonly PageAssertion[], input: { status: number | undefined; settleMs: number }): Promise<Map<string, BrowserEvidenceAssertionResult>> {
  const verdicts = new Map<string, BrowserEvidenceAssertionResult>();
  if (assertions.length === 0) return verdicts;
  // A page that is not there holds nothing; a page that did not answer 2xx for another reason could not be checked.
  if (input.status === 404 || input.status === 410) { for (const assertion of assertions) verdicts.set(assertion.id, "fail"); return verdicts; }
  if (input.status === undefined || input.status < 200 || input.status > 299) { for (const assertion of assertions) verdicts.set(assertion.id, "not_run"); return verdicts; }
  const deadline = Date.now() + Math.max(0, input.settleMs);
  const stepMs = Math.max(250, Math.min(2_000, input.settleMs));
  const hold = async (assertion: PageAssertion): Promise<"pass" | "fail" | "not_run"> => {
    const locator = locatorOf(page, assertion);
    if (locator === undefined) return "not_run";
    try {
      const shown = await someShown(locator, assertion, stepMs);
      return assertion.kind === "hidden" ? (shown ? "fail" : "pass") : (shown ? "pass" : "fail");
    } catch { return "not_run"; }
  };
  // Positive assertions first, retried together until each has held or the shared wait is over.
  let waiting = assertions.filter((assertion) => assertion.kind !== "hidden");
  for (;;) {
    const next: PageAssertion[] = [];
    for (const assertion of waiting) {
      const verdict = await hold(assertion);
      if (verdict === "fail") next.push(assertion); else verdicts.set(assertion.id, verdict);
    }
    waiting = next;
    if (waiting.length === 0 || Date.now() >= deadline) break;
    await pause(POLL_MS);
  }
  for (const assertion of waiting) verdicts.set(assertion.id, "fail");
  // Negative assertions last, once, when the page has had its time to paint.
  for (const assertion of assertions) if (assertion.kind === "hidden") verdicts.set(assertion.id, await hold(assertion));
  return verdicts;
}

// ---- the driver's use of them

/** What one visit to a page carries: the assertions of that page and the verdicts as they come in. */
export type AssertionCheck = { assertions: readonly PageAssertion[]; verdicts: Map<string, BrowserEvidenceAssertionResult> };

/** The check of one page: its own assertions of those the run asks for, or undefined when it has none. */
export function assertionCheckFor(asked: readonly PageAssertion[] | undefined, route: string): AssertionCheck | undefined {
  const mine = (asked ?? []).filter((assertion) => assertion.route === route);
  return mine.length === 0 ? undefined : { assertions: mine, verdicts: new Map() };
}

/** The driver's answer with the page's verdicts, whatever became of its picture: an assertion nobody evaluated (the page did not load, the time ran out) is `not_run`. An answer for a page with no assertion is returned as it is. */
export function withVerdicts<Answer extends object>(answer: Answer, check: AssertionCheck | undefined): Answer | (Answer & { assertions: Array<{ id: string; result: BrowserEvidenceAssertionResult }> }) {
  return check === undefined ? answer : { ...answer, assertions: check.assertions.map((assertion) => ({ id: assertion.id, result: check.verdicts.get(assertion.id) ?? ("not_run" as const) })) };
}

/**
 * Evaluates the page's assertions right after it loaded, on the page as the app painted it (before any mask or freeze): read-only, bounded by a share of the page's time, only verdicts kept. A page that is not the app's own answers nothing, and an
 * evaluation that throws or runs out of time leaves its assertions `not_run`.
 */
export async function checkAfterLoad(check: AssertionCheck | undefined, page: Page, status: number | undefined, ownOrigin: boolean, leftMs: number): Promise<void> {
  if (check === undefined || !ownOrigin) return;
  const settleMs = Math.min(ASSERTION_SETTLE_MS, Math.floor(leftMs / 3));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const evaluated = await Promise.race([evaluatePageAssertions(page, check.assertions, { status, settleMs }), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("assertions ran out of time")), settleMs + 2_000); })]);
    for (const [id, verdict] of evaluated) check.verdicts.set(id, verdict);
  } catch { /* an assertion nobody evaluated is not_run */ } finally { if (timer !== undefined) clearTimeout(timer); }
}
