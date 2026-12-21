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
//
// A failure is only said of a page that really had its time and really showed something. Too little time left for the wait (`ASSERTION_MIN_SETTLE_MS`), a wait that ran out, a page that crashed, and a blank page (an empty body, no content at all)
// are "could not check": on the base code a failed positive is what proves a change, so a page that never got to paint is never a witness.
//
// Signed out only: a SIGNED-OUT visit that ended on another page than the one asked for, and that other page is a login page (a login-like path, or a password field in its place), has not shown the page. What it lacks says nothing about
// the change, so a failed positive (and a passed negative) there is `needs_sign_in`, "could not check: the page needs sign-in", on whichever side it happens, and never "it fails on the change". A pass stays a pass. A redirect to any other
// page (a dashboard, the home page) is an answer like any other. A password field on the page asked for itself is never a wall (a settings page, a login page). A signed-in visit is never read for a wall at all: it has no `signedOutPath`.
//
// W6 (BV2): a locator may carry a letter-case rule (`caseSensitive`, `exact`; page-checks.ts). A text locator with one is Playwright's any-case match held to that rule on each element's RENDERED text, so CSS `text-transform` counts.
// The measured kinds of BV1 (`pageMeasures`) are not evaluated here: they run in their own visits (page-measure.ts), so their time can never cost these verdicts.
import type { Locator, Page } from "playwright-core";
import { PAGE_CHECK_ROLES, pageRoleMatchesByText, type PageAssertion } from "@agentx/contracts";
import type { BrowserEvidenceAssertionResult } from "@agentx/contracts";

/** How long a page may take to show what a positive assertion looks for after the load event (a client-rendered page), shared by every assertion of the page. Never more than a third of what the page has left. */
export const ASSERTION_SETTLE_MS = 3_000;
/** The least wait that makes a failure meaningful. With less than this available (a page that loaded near its deadline) nothing is concluded from the page: every verdict that waiting could have changed is "could not check". */
export const ASSERTION_MIN_SETTLE_MS = 1_500;
const POLL_MS = 100;
/** The most elements of one locator looked at: a locator that matches more is read as far as this. */
const MATCHES_MAX = 50;
const ROLES: ReadonlySet<string> = new Set(PAGE_CHECK_ROLES);

const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });
const folded = (text: string) => text.replace(/\s+/gu, " ").trim();
/** What counts as content besides text: a page of nothing but one of these is not blank. */
const CONTENT_ELEMENTS = "img, canvas, svg, video, audio, iframe, input, button, select, textarea, a[href], [role]";

/** Whether the page has nothing a person could read or use (also read by the measure visits, page-measure.ts): no text in the body and no element of `CONTENT_ELEMENTS`. A page that cannot be read at all is read as blank (it is not one that showed anything). */
export async function pageIsBlank(page: Page, stepMs: number): Promise<boolean> {
  try {
    if (page.isClosed()) return true;
    const text = folded(await page.locator("body").innerText({ timeout: stepMs }));
    if (text !== "") return false;
    return (await page.locator(`body ${CONTENT_ELEMENTS.split(", ").join(", body ")}`).count()) === 0;
  } catch { return true; }
}

/** The paths a login page is usually served at (the landing page of a redirect that is a sign-in wall). */
const LOGIN_PATH = /(^|\/)(log-?in|sign-?in|sign-?up|register|auth|sso|session)(\/|$)/iu;
const pathOf = (url: string): string => { const path = new URL(url, "http://page.invalid").pathname.toLowerCase(); return path.length > 1 ? path.replace(/\/+$/u, "") : path; };

/**
 * Whether a signed-out visit ended on a login page in the place of the page asked for: it ended at another path than `requestedPath` (a redirect, by the server or by the app's own script after the load) AND that page is login-like,
 * by its path or by a visible password field. Ending on the path asked for is never a wall (a password field there is the page's own); nor is a redirect to a page that is not a login page. A page that cannot be read is not a wall
 * (the blank-page and crash rules withhold what they must; a failure there stays a failure of a page that answered).
 */
export async function showsSignInWall(page: Page, requestedPath: string, stepMs: number): Promise<boolean> {
  try {
    const landed = pathOf(page.url());
    if (landed === pathOf(requestedPath) || LOGIN_PATH.test(pathOf(requestedPath))) return false;
    if (LOGIN_PATH.test(landed)) return true;
    const passwords = page.locator('input[type="password"]');
    const count = Math.min(await passwords.count(), MATCHES_MAX);
    for (let index = 0; index < count; index += 1) if (await passwords.nth(index).isVisible({ timeout: stepMs })) return true;
    return false;
  } catch { return false; }
}

/** The path a visit asked for when it is SIGNED OUT (the only visit read for a sign-in wall), and nothing for a signed-in one. */
export const signedOutPathOf = (signIn: unknown, url: Pick<URL, "pathname">): string | undefined => (signIn === undefined ? url.pathname : undefined);

const escapeForPattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** An element with no accessible name at all (Playwright tests a name pattern against the computed name, "" included). */
const UNNAMED = /^$/u;

/** A role locator on the fixed list: by its accessible name, and (issue 7) an unnamed element of a role not named from content by its text, under the same case rule. */
function roleLocatorOf(page: Page, by: Extract<PageAssertion["by"], { role: string }>): Locator {
  const exact = by.exact === true;
  const caseSensitive = exact || by.caseSensitive === true;
  const name = exact ? by.name : caseSensitive ? new RegExp(escapeForPattern(folded(by.name)), "u") : by.name;
  const named = page.getByRole(by.role, { name, ...(exact ? { exact: true } : {}) });
  if (!pageRoleMatchesByText(by.role)) return named;
  // Playwright tests a `hasText` PATTERN on the element's raw text (not whitespace-folded, unlike a string), so each space of the folded name matches any run of whitespace and `exact` allows it at both ends: markup such as
  // `<p role="alert">\n  Name is required\n</p>` reads as the kit reads it (folded text).
  const spaced = escapeForPattern(folded(by.name)).replace(/ /gu, "\\s+");
  const hasText = exact ? new RegExp(`^\\s*${spaced}\\s*$`, "u") : caseSensitive ? new RegExp(spaced, "u") : by.name;
  return named.or(page.getByRole(by.role, { name: UNNAMED }).filter({ hasText }));
}

/**
 * The Playwright locator of a rung-2 locator, and, for a text locator with a letter-case rule, the test each match's RENDERED text must also meet (the any-case match is a superset: letter case is all `text-transform` changes).
 * Undefined for a role off the fixed list (never a guess). A role's name is the accessible name: Playwright's `exact` is whole and case-sensitive; a pattern with no flags is a case-sensitive part. Issue 7: for a role that never takes
 * its name from its content (`pageRoleMatchesByText`), an UNNAMED element of the role whose text meets the name under the same case rule matches too (Playwright's `hasText`: a string is a part in any case on the folded text, a pattern is
 * tested on the raw text, so its spaces match any whitespace), so `<p role="alert">Name is required</p>` is found; an element its author named is matched by that name only.
 */
export function pageLocatorOf(page: Page, by: PageAssertion["by"]): { locator: Locator; rendered?: (innerText: string) => boolean } | undefined {
  const exact = by.exact === true;
  const caseSensitive = exact || by.caseSensitive === true;
  if ("role" in by) return ROLES.has(by.role) ? { locator: roleLocatorOf(page, by) } : undefined;
  if (!caseSensitive) return { locator: page.getByText(by.text) };
  const wanted = folded(by.text);
  return { locator: page.getByText(by.text), rendered: (innerText) => (exact ? folded(innerText) === wanted : folded(innerText).includes(wanted)) };
}

/** Whether a shown element of the locator meets the expectation: any shown element for `visible`, one whose text is exactly `equals` (spaces folded) for `text`. A letter-case rule holds each match to its rendered text. */
async function someShown(found: { locator: Locator; rendered?: (innerText: string) => boolean }, assertion: PageAssertion, stepMs: number): Promise<boolean> {
  const { locator, rendered } = found;
  const count = Math.min(await locator.count(), MATCHES_MAX);
  for (let index = 0; index < count; index += 1) {
    const element = locator.nth(index);
    if (!(await element.isVisible())) continue;
    if (rendered !== undefined && !rendered(await element.innerText({ timeout: stepMs }))) continue;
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
export async function evaluatePageAssertions(page: Page, assertions: readonly PageAssertion[], input: { status: number | undefined; settleMs: number; crashed?: (() => boolean) | undefined; /** Set only for a SIGNED-OUT visit: the path it asked for. A visit that ends on a login page instead of this path met a sign-in wall. A signed-in visit leaves it unset and is never read for a wall. */ signedOutPath?: string | undefined }): Promise<Map<string, BrowserEvidenceAssertionResult>> {
  const verdicts = new Map<string, BrowserEvidenceAssertionResult>();
  if (assertions.length === 0) return verdicts;
  const unanswered = verdictWithoutLooking(input.status, input.settleMs);
  if (unanswered !== undefined) { for (const assertion of assertions) verdicts.set(assertion.id, unanswered); return verdicts; }
  const stepMs = Math.max(250, Math.min(2_000, input.settleMs));
  const hold = async (assertion: PageAssertion): Promise<"pass" | "fail" | "not_run"> => {
    const locator = pageLocatorOf(page, assertion.by);
    if (locator === undefined) return "not_run";
    try {
      const shown = await someShown(locator, assertion, stepMs);
      return assertion.kind === "hidden" ? (shown ? "fail" : "pass") : (shown ? "pass" : "fail");
    } catch { return "not_run"; }
  };
  // Positive assertions first, retried together until each has held or the shared wait is over.
  await settlePositives(assertions.filter((assertion) => assertion.kind !== "hidden"), hold, verdicts, Date.now() + Math.max(0, input.settleMs));
  // Negative assertions last, once, when the page has had its time to paint.
  for (const assertion of assertions) if (assertion.kind === "hidden") verdicts.set(assertion.id, await hold(assertion));
  await withholdFalseAbsence(page, assertions, verdicts, input.crashed, stepMs, input.signedOutPath);
  return verdicts;
}

/**
 * What the page could not show is never a failure: a page that crashed or shows nothing at all has not answered anything (its "failed" and the "hidden" it passes by being empty are "could not check"), and a page that is a sign-in wall in the
 * place of the page asked for says "the page needs sign-in". A pass stays a pass.
 */
async function withholdFalseAbsence(page: Page, assertions: readonly PageAssertion[], verdicts: Map<string, BrowserEvidenceAssertionResult>, crashed: (() => boolean) | undefined, stepMs: number, signedOutPath: string | undefined): Promise<void> {
  const falseAbsence = (assertion: PageAssertion): boolean => verdicts.get(assertion.id) === "fail" || (assertion.kind === "hidden" && verdicts.get(assertion.id) === "pass");
  if (!assertions.some(falseAbsence)) return;
  const withhold = (reason: "not_run" | "needs_sign_in"): void => { for (const assertion of assertions) if (falseAbsence(assertion)) verdicts.set(assertion.id, reason); };
  if ((crashed?.() ?? false) || (await pageIsBlank(page, stepMs))) withhold("not_run");
  else if (signedOutPath !== undefined && await showsSignInWall(page, signedOutPath, stepMs)) withhold("needs_sign_in");
}

/**
 * The verdict every assertion gets without the page being looked at, or undefined when it is. A page that is not there holds nothing (`fail`); a page that did not answer 2xx for another reason could not be checked; and a wait shorter
 * than the minimum is a truncated wait (the page may simply not have painted yet), so nothing it shows or lacks is a verdict.
 */
function verdictWithoutLooking(status: number | undefined, settleMs: number): BrowserEvidenceAssertionResult | undefined {
  if (status === 404 || status === 410) return "fail";
  if (status === undefined || status < 200 || status > 299) return "not_run";
  return settleMs < ASSERTION_MIN_SETTLE_MS ? "not_run" : undefined;
}

/** Retries the positive assertions together until each has held or the shared wait is over; one that never held fails. */
async function settlePositives(positives: readonly PageAssertion[], hold: (assertion: PageAssertion) => Promise<"pass" | "fail" | "not_run">, verdicts: Map<string, BrowserEvidenceAssertionResult>, deadline: number): Promise<void> {
  let waiting = positives;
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
export async function checkAfterLoad(check: AssertionCheck | undefined, page: Page, status: number | undefined, ownOrigin: boolean, leftMs: number, crashed?: () => boolean, signedOutPath?: string): Promise<void> {
  if (check === undefined || !ownOrigin) return;
  const settleMs = Math.min(ASSERTION_SETTLE_MS, Math.floor(leftMs / 3));
  // Not enough time left for the page to paint what it will paint: nothing is concluded (the assertions stay `not_run`), except that a page that does not exist is still not there.
  if (settleMs < ASSERTION_MIN_SETTLE_MS && status !== 404 && status !== 410) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const evaluated = await Promise.race([evaluatePageAssertions(page, check.assertions, { status, settleMs, crashed, signedOutPath }), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("assertions ran out of time")), Math.min(settleMs + 2_000, Math.max(1, leftMs))); })]);
    for (const [id, verdict] of evaluated) check.verdicts.set(id, verdict);
  } catch { /* an assertion nobody evaluated is not_run */ } finally { if (timer !== undefined) clearTimeout(timer); }
}
