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
// BV2: the measured kinds (`style`, `layout`, `fits`, `state`, `accessible`; page-measure.ts) run here too, after the positive assertions have settled and before the negative ones, under the same "what the page could not show is
// never a failure" rule. Each assertion may name a viewport; the caller visits a page once per viewport its assertions name (`assertionCheckFor`).
import type { Page } from "playwright-core";
import type { PageAssertion } from "@agentx/contracts";
import type { BrowserEvidenceAssertionResult } from "@agentx/contracts";
import { evaluateMeasures, isPageMeasure, measureLocatorOf, viewportOf, type FamilyOf, type PageMeasureAssertion, type PageMeasured, type PageMeasureViewport } from "./page-measure.js";

/** An assertion the executor evaluates: one of today's three kinds, or a measured kind. */
export type ExecutorAssertion = PageAssertion | PageMeasureAssertion;
type LegacyAssertion = Exclude<ExecutorAssertion, PageMeasureAssertion>;

/** How long a page may take to show what a positive assertion looks for after the load event (a client-rendered page), shared by every assertion of the page. Never more than a third of what the page has left. */
export const ASSERTION_SETTLE_MS = 3_000;
/** The least wait that makes a failure meaningful. With less than this available (a page that loaded near its deadline) nothing is concluded from the page: every verdict that waiting could have changed is "could not check". */
export const ASSERTION_MIN_SETTLE_MS = 1_500;
const POLL_MS = 100;
/** The extra time a page with measured kinds has past its settle: the stable reads (two per measure), the font wait and the canary. */
const MEASURES_EXTRA_MS = 4_000;
/** The most elements of one locator looked at: a locator that matches more is read as far as this. */
const MATCHES_MAX = 50;

const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });
const folded = (text: string) => text.replace(/\s+/gu, " ").trim();
/** What counts as content besides text: a page of nothing but one of these is not blank. */
const CONTENT_ELEMENTS = "img, canvas, svg, video, audio, iframe, input, button, select, textarea, a[href], [role]";

/** Whether the page has nothing a person could read or use: no text in the body and no element of `CONTENT_ELEMENTS`. A page that cannot be read at all is read as blank (it is not one that showed anything). */
async function pageIsBlank(page: Page, stepMs: number): Promise<boolean> {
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
async function showsSignInWall(page: Page, requestedPath: string, stepMs: number): Promise<boolean> {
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

/**
 * Whether a shown element of the locator meets the expectation: any shown element for `visible`, one whose text is exactly `equals` (spaces folded) for `text`. A locator with a letter-case rule (`caseSensitive`, `exact`) is the
 * any-case match held to that rule on each element's RENDERED text (`measureLocatorOf`); a role off the fixed list is never a guess (undefined).
 */
async function someShown(page: Page, assertion: LegacyAssertion, stepMs: number): Promise<boolean | undefined> {
  const found = measureLocatorOf(page, assertion.by);
  if (found === undefined) return undefined;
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
export async function evaluatePageAssertions(page: Page, assertions: readonly ExecutorAssertion[], input: { status: number | undefined; settleMs: number; crashed?: (() => boolean) | undefined; /** Set only for a SIGNED-OUT visit: the path it asked for. A visit that ends on a login page instead of this path met a sign-in wall. A signed-in visit leaves it unset and is never read for a wall. */ signedOutPath?: string | undefined; measure?: MeasureContext | undefined }): Promise<Map<string, BrowserEvidenceAssertionResult>> {
  const verdicts = new Map<string, BrowserEvidenceAssertionResult>();
  if (assertions.length === 0) return verdicts;
  const unanswered = verdictWithoutLooking(input.status, input.settleMs);
  if (unanswered !== undefined) { for (const assertion of assertions) verdicts.set(assertion.id, unanswered); return verdicts; }
  const stepMs = Math.max(250, Math.min(2_000, input.settleMs));
  const hold = async (assertion: LegacyAssertion): Promise<"pass" | "fail" | "not_run"> => {
    try {
      const shown = await someShown(page, assertion, stepMs);
      if (shown === undefined) return "not_run";
      return assertion.kind === "hidden" ? (shown ? "fail" : "pass") : (shown ? "pass" : "fail");
    } catch { return "not_run"; }
  };
  const deadline = Date.now() + Math.max(0, input.settleMs);
  const legacy = assertions.filter((assertion): assertion is LegacyAssertion => !isPageMeasure(assertion));
  // Positive assertions first, retried together until each has held or the shared wait is over.
  await settlePositives(legacy.filter((assertion) => assertion.kind !== "hidden"), hold, verdicts, deadline);
  // The measured kinds next, on the same shared wait: each one's verdict, and its reading (numbers and fixed enums only) for the caller.
  const measures = assertions.filter(isPageMeasure);
  if (measures.length > 0) {
    try {
      const measured = await evaluateMeasures(page, measures, { deadline, stepMs, familyOf: input.measure?.familyOf, axeSource: input.measure?.axeSource, canary: input.measure?.canary, baseMeasured: input.measure?.baseMeasured });
      for (const [id, verdict] of measured) { verdicts.set(id, verdict.result); input.measure?.measured?.set(id, verdict.measured); }
    } catch { for (const measure of measures) verdicts.set(measure.id, "not_run"); }
  }
  // Negative assertions last, once, when the page has had its time to paint.
  for (const assertion of legacy) if (assertion.kind === "hidden") verdicts.set(assertion.id, await hold(assertion));
  await withholdFalseAbsence(page, assertions, verdicts, input.crashed, stepMs, input.signedOutPath);
  return verdicts;
}

/**
 * What the page could not show is never a failure: a page that crashed or shows nothing at all has not answered anything (its "failed" and the "hidden" it passes by being empty are "could not check"), and a page that is a sign-in wall in the
 * place of the page asked for says "the page needs sign-in". A pass stays a pass.
 */
async function withholdFalseAbsence(page: Page, assertions: readonly ExecutorAssertion[], verdicts: Map<string, BrowserEvidenceAssertionResult>, crashed: (() => boolean) | undefined, stepMs: number, signedOutPath: string | undefined): Promise<void> {
  const falseAbsence = (assertion: ExecutorAssertion): boolean => verdicts.get(assertion.id) === "fail" || (assertion.kind === "hidden" && verdicts.get(assertion.id) === "pass");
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
async function settlePositives(positives: readonly LegacyAssertion[], hold: (assertion: LegacyAssertion) => Promise<"pass" | "fail" | "not_run">, verdicts: Map<string, BrowserEvidenceAssertionResult>, deadline: number): Promise<void> {
  let waiting = positives;
  for (;;) {
    const next: LegacyAssertion[] = [];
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

/** What the measured kinds need beyond the page: BV1's hue-family table, axe-core's source, the canary switch with the base side's readings, and where the readings go. */
export interface MeasureContext {
  familyOf?: FamilyOf | undefined;
  axeSource?: string | undefined;
  canary?: boolean | undefined;
  baseMeasured?: ReadonlyMap<string, PageMeasured> | undefined;
  measured?: Map<string, PageMeasured> | undefined;
}

/** What one visit to a page carries: the assertions of that page and the verdicts as they come in, and the readings of its measured kinds. */
export type AssertionCheck = { assertions: readonly ExecutorAssertion[]; verdicts: Map<string, BrowserEvidenceAssertionResult>; measured?: Map<string, PageMeasured> };

/** The check of one page (at one viewport, when one is given): its own assertions of those the run asks for, or undefined when it has none. */
export function assertionCheckFor(asked: readonly ExecutorAssertion[] | undefined, route: string, viewport?: PageMeasureViewport): AssertionCheck | undefined {
  const mine = (asked ?? []).filter((assertion) => assertion.route === route && (viewport === undefined || viewportOf(assertion) === viewport));
  return mine.length === 0 ? undefined : { assertions: mine, verdicts: new Map(), measured: new Map() };
}

/** The viewports the assertions of one page name, desktop first when it is among them. */
export function assertionViewportsFor(asked: readonly ExecutorAssertion[] | undefined, route: string): PageMeasureViewport[] {
  const named = new Set((asked ?? []).filter((assertion) => assertion.route === route).map(viewportOf));
  return (["desktop", "tablet", "phone"] as const).filter((viewport) => named.has(viewport));
}

/** Copies the verdicts and readings of a page's per-viewport checks into the page's whole check; each reading also goes to `alsoMeasured` (the base side's book, for the canary) when it is given. */
export function mergeAssertionChecks(into: AssertionCheck | undefined, parts: ReadonlyArray<AssertionCheck | undefined>, alsoMeasured?: Map<string, PageMeasured>): void {
  if (into === undefined) return;
  for (const part of parts) {
    for (const [id, verdict] of part?.verdicts ?? []) into.verdicts.set(id, verdict);
    for (const [id, measured] of part?.measured ?? []) { into.measured?.set(id, measured); alsoMeasured?.set(id, measured); }
  }
}

/**
 * The driver's answer with the page's verdicts, whatever became of its picture: an assertion nobody evaluated (the page did not load, the time ran out) is `not_run`. An answer for a page with no assertion is returned as it is.
 * A measured kind's reading rides beside its verdict (`measured`: numbers and fixed enums only).
 */
export function withVerdicts<Answer extends object>(answer: Answer, check: AssertionCheck | undefined): Answer | (Answer & { assertions: Array<{ id: string; result: BrowserEvidenceAssertionResult; measured?: PageMeasured }> }) {
  return check === undefined ? answer : { ...answer, assertions: check.assertions.map((assertion) => {
    const measured = check.measured?.get(assertion.id);
    return { id: assertion.id, result: check.verdicts.get(assertion.id) ?? ("not_run" as const), ...(measured === undefined ? {} : { measured }) };
  }) };
}

/**
 * Evaluates the page's assertions right after it loaded, on the page as the app painted it (before any mask or freeze): read-only, bounded by a share of the page's time, only verdicts kept. A page that is not the app's own answers nothing, and an
 * evaluation that throws or runs out of time leaves its assertions `not_run`.
 */
export async function checkAfterLoad(check: AssertionCheck | undefined, page: Page, status: number | undefined, ownOrigin: boolean, leftMs: number, crashed?: () => boolean, signedOutPath?: string, measure?: Omit<MeasureContext, "measured">): Promise<void> {
  if (check === undefined || !ownOrigin) return;
  const settleMs = Math.min(ASSERTION_SETTLE_MS, Math.floor(leftMs / 3));
  // Not enough time left for the page to paint what it will paint: nothing is concluded (the assertions stay `not_run`), except that a page that does not exist is still not there.
  if (settleMs < ASSERTION_MIN_SETTLE_MS && status !== 404 && status !== 410) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const evaluated = await Promise.race([evaluatePageAssertions(page, check.assertions, { status, settleMs, crashed, signedOutPath, measure: { ...measure, measured: check.measured } }), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("assertions ran out of time")), Math.min(settleMs + 2_000 + (check.assertions.some(isPageMeasure) ? MEASURES_EXTRA_MS : 0), Math.max(1, leftMs))); })]);
    for (const [id, verdict] of evaluated) check.verdicts.set(id, verdict);
  } catch { /* an assertion nobody evaluated is not_run */ } finally { if (timer !== undefined) clearTimeout(timer); }
}
