// R3-2: the signed-in run's driver, in the executor's Chromium. It owns the browser contexts and the app process; `runSignedInCheck` (signed-in-check.ts) owns the order and the guards.
//
// One browser context per role and side, made fresh: nothing is shared between roles or sides. Every context passes through the egress guard (only the app's own origin is loaded), tracing is never started and no
// picture or video is taken, so the keystrokes of a sign-in are in no file. The three session paths (RUNG3-SPIKE-1210.md section 1):
//   a  the seeded account of the role signs in through the app's own form, found by the labels the recipe names (never a test id).
//   b  the app's own sign-up (R3-4 supplies `signUp`); without it the path reads as "unavailable", which the check reports as "couldn't check".
//   c  a cookie Rovara minted with the run's signing secret (R3-3 supplies `minter`, one per stack); without it the path is "unavailable".
// A sign-in counts only when the app shows a SIGNED-IN marker afterwards (signed-in-marker.ts: the recipe's own marker, or a sign-out control at "/"): leaving the form's path is not a sign-in. Assertions are read by rung 2's own guards
// (`checkAfterLoad`): the settle, the blank or crashed page as "could not check", the time cap; a role's assertions on one route are read together on one page.
// Every cookie and storage value the sign-in leaves is returned as an issued value, for the register to be told before the session is used. A failure of any step is "failed" with no message: the page's text and what was typed
// never become an error.
// MEASURE CHECKS after the sign-in (BV6, `signed-in-measure.ts`): `measure` reads a role's signed-in measure assertions in visits of their OWN, after the role's page checks: one fresh context per page, screen size and list of
// steps, made from the session's own cookies and storage (so the sign-in is never repeated and its keystrokes are in no measure), with BV2's fixed measuring environment and the same origin rule, never recorded and never
// photographed. The typed steps (click, fill, press, hover, focus) run there, signed in, then BV2's reads (`measureVisit`), the change's live canary and the focus traps. A page that took the person to a sign-in path is
// "needs sign-in" (the session did not hold), a missing page (404, 410) is `absent`, and a crash, a blank page or any other answer is "couldn't check": never a failure.
import type { Browser, BrowserContext, Page } from "playwright-core";
import { isBrowserEvidenceRoute, pageViewportSizeOf, type E2EExecutorAccount, type PageMeasureAssertion, type PageMeasurePolicy, type PageMeasuredValue, type SessionPath, type SignedInAssertionResult, type SignedInPageAssertion, type SignedInRecipe, type SignedInRole } from "@agentx/contracts";
import type { BridgeContext, PreparedStandIn } from "../hosted-auth/standin-contract.js";
import { checkAfterLoad, pageIsBlank, type AssertionCheck } from "./browser-evidence-assertions.js";
import { MEASURE_CONTEXT_OPTIONS, absentPageSide, isPendingMeasure, measureVisit, measureVisitsOf, openMeasureWorld, withholdMeasures, type CanaryResult, type MeasureSideAnswer, type MeasureVisitPlan } from "./page-measure.js";
import { createEgressGuard, type EgressGuard } from "./signed-in-egress.js";
import { signedInMarkerShown } from "./signed-in-marker.js";
import type { SignedInDriver, SignedInSideName, SignedInSignInResult } from "./signed-in-check.js";
import type { SignedInIssuedValue } from "./signed-in-secrets.js";

/** The cookie Rovara makes for a role on path `c`. One helper per stack (R3-3) is written into the sandbox's test folder at run time and deleted; here it is a function the caller supplies. */
export type SignedInMinter = (input: { recipe: SignedInRecipe; role: SignedInRole; account: Pick<E2EExecutorAccount, "email" | "password">; signingSecret: string | undefined }) => Promise<{ name: string; value: string }>;
/** Path `b`: signs the account up through the app's own form on this page (R3-4). True when the app accepted it. */
export type SignedInSignUp = (input: { page: Page; origin: string; recipe: SignedInRecipe; role: SignedInRole; account: Pick<E2EExecutorAccount, "email" | "password"> }) => Promise<boolean>;

/**
 * Path `a`, the repo's own test login (R3-5, signed-in-repo-login.ts): signs the role in on this page or context by what the repository already has (its Playwright setup project, its seed). `refused` is a login the run will not use
 * (it reads a CI secret, or names a URL that is not the local app), and `failed` one that did not work: both read as "couldn't check". `issued` lists values the login held that must be registered (a seed's own password).
 */
export type SignedInRepoLogin = (input: { side: SignedInSideName; context: BrowserContext; page: Page; origin: string; recipe: SignedInRecipe; role: SignedInRole }) => Promise<Readonly<{ status: "ok" | "failed" | "refused"; issued?: readonly SignedInIssuedValue[] }>>;

export type SignedInChromiumInput = Readonly<{
  browser: Browser;
  /** The app's own origin: `http://app:4317` on the e2e host's run network, loopback in a test. */
  origin: string;
  /** The app's origin as it is once started, for an app that listens on a port the OS chose (`startProjectAppOnFreePort`). Read after every `app.start`; `origin` is then only the first guess. */
  originOf?: () => string;
  app: Readonly<{ start(side: SignedInSideName, env: Readonly<Record<string, string>>): Promise<"ready" | "app_did_not_start" | "time_limit">; stop(side: SignedInSideName): Promise<void>; egressAttempts?(side: SignedInSideName): number }>;
  accounts: readonly E2EExecutorAccount[];
  signingSecret?: string | undefined;
  minter?: SignedInMinter;
  signUp?: SignedInSignUp;
  /**
   * An app that signs in through a hosted provider (R3-9, R3-10): Rovara's stand-in for it, already started on the run's internal network. The browser then loads the app's origin and the provider's named
   * origins (answered from the stand-in by the bridge, never over the network), and nothing else. Path `c` signs in with the stand-in's own session (`mintSignIn`), never with `minter`. Without it: as before.
   */
  hosted?: Pick<PreparedStandIn, "browserBridge" | "mintSignIn" | "observations">;
  /** Path a through the repo's own login (R3-5). Without it, path a signs the run's accounts in through the recipe's form. */
  repoLogin?: SignedInRepoLogin;
  /** Test seam: the guard. Defaults to the one for `origin`. */
  guard?: EgressGuard;
  /** BV6: the pinned axe-core's source for measure checks (the step program reads it from the image). Without it a role locator or an axe rule of a measure check is "couldn't check", never a pass. */
  axeSource?: () => Promise<string | undefined>;
}>;

/** `read` holds the verdicts of a page already read for this session, by assertion id: the assertions of one role on one route are read together, once. */
type Session = Readonly<{ context: BrowserContext; recipe: SignedInRecipe; read: Map<string, SignedInAssertionResult> }>;
const STEP_MS = 5_000;
/** The time one assertion's page has for its settle and its reading, as rung 2's `checkAfterLoad` takes it (it settles for a third of it, at most 3 s, and refuses to conclude from less than 1.5 s). */
const EVALUATE_BUDGET_MS = 12_000;
/** A hidden assertion also lets the page go quiet (bounded) before it is read: a "does not see it" is a witness only of a page that has finished painting. */
const QUIET_MS = 2_000;
const LOGIN_PATH = /(?:^|\/)(?:log-?in|sign-?in|signin|sign-?up|auth)(?:\/|$)/iu;
const originOf = (url: string): string | undefined => { try { return new URL(url).origin; } catch { return undefined; } };

type PageResponse = Awaited<ReturnType<Page["goto"]>>;

/** What the page's own answer settles, or undefined when the expectation has to be looked at: off the app, taken to a sign-in page (the session did not hold: "couldn't check", never an absent element), a missing page, an error. */
function pageVerdict(page: Page, response: PageResponse, assertion: SignedInPageAssertion, origin: string): SignedInAssertionResult | undefined {
  if (response === null || originOf(page.url()) !== origin) return "not_run";
  const here = new URL(page.url()).pathname;
  if (here !== assertion.route && LOGIN_PATH.test(here) && !LOGIN_PATH.test(assertion.route)) return "not_run";
  const status = response.status();
  if (status === 404 || status === 410) return assertion.kind === "hidden" ? "pass" : "fail";
  return status >= 400 ? "not_run" : undefined;
}

/**
 * The expectations themselves, on a page that loaded, by rung 2's own evaluation (`checkAfterLoad`, browser-evidence-assertions.ts): the positive assertions are retried together until the shared settle has passed; a settle shorter than
 * the minimum concludes nothing; a page that crashed or shows nothing at all is "could not check" (a failed positive and a passed "hidden" are both false absences there); the whole evaluation is capped in time; and a "hidden" is read
 * AFTER the positives of the same page have had their time, never after a fixed pause. A "hidden" alone on its page also lets the page go quiet (bounded) first. An assertion nobody evaluated is `not_run`.
 */
async function expectationsOf(page: Page, assertions: readonly SignedInPageAssertion[], status: number, crashed: () => boolean): Promise<Map<string, SignedInAssertionResult>> {
  if (assertions.every((assertion) => assertion.kind === "hidden")) await page.waitForLoadState("networkidle", { timeout: QUIET_MS }).catch(() => undefined);
  const check: AssertionCheck = { assertions, verdicts: new Map() };
  await checkAfterLoad(check, page, status, true, EVALUATE_BUDGET_MS, crashed);
  // No signed-out path is given here, so the shared evaluation never answers `needs_sign_in`; were it to, it is "could not check" (`not_run`), which is all this driver's result type holds.
  const settled = (id: string): SignedInAssertionResult => { const verdict = check.verdicts.get(id); return verdict === undefined || verdict === "needs_sign_in" ? "not_run" : verdict; };
  return new Map(assertions.map((assertion) => [assertion.id, settled(assertion.id)]));
}

/** What `measure` is given: the role's measure assertions (one id each), whether this is the change's side (its canary runs), the base side's first reads (what the canary plants first), the end of the step's time, the policy. */
export type SignedInMeasureOptions = Readonly<{ canary: boolean; base: ReadonlyMap<string, PageMeasuredValue>; deadline: number; policy: PageMeasurePolicy }>;
/** The signed-in driver, and its reader of measure checks after the sign-in. */
export type ChromiumSignedInDriver = SignedInDriver<Session> & Readonly<{ measure(session: Session, assertions: readonly PageMeasureAssertion[], options: SignedInMeasureOptions): Promise<MeasureSideAnswer[]> }>;
type MeasureBook = Map<string, { side: MeasureSideAnswer["side"]; canary?: CanaryResult }>;
const MEASURE_CLOSE_MS = 5_000;

/** The work, or undefined once `ms` have passed (the work is left to end on its own; its context is closed by the caller). */
async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), Math.max(1, ms)); })]); } finally { clearTimeout(timer); }
}

/** What every measure assertion of a visit reads when the page's answer settles it: off the app or no answer, taken to a sign-in path (the session did not hold), a missing page, an error. Undefined: the page is there to read. */
function measurePageSide(page: Page, response: PageResponse, route: string, origin: string, policy: PageMeasurePolicy): ((assertion: PageMeasureAssertion) => MeasureSideAnswer["side"]) | undefined {
  if (response === null || originOf(page.url()) !== origin) return () => ({ result: "could_not_check", reason: "page_not_painted" });
  const here = new URL(page.url()).pathname;
  if (here !== route && LOGIN_PATH.test(here) && !LOGIN_PATH.test(route)) return () => ({ result: "could_not_check", reason: "needs_sign_in" });
  const status = response.status();
  if (status === 404 || status === 410) return (assertion) => absentPageSide(assertion.expectation, policy);
  return status >= 400 ? () => ({ result: "could_not_check", reason: "page_not_painted" }) : undefined;
}

export function createChromiumSignedInDriver(input: SignedInChromiumInput): ChromiumSignedInDriver {
  let origin = new URL(input.origin).origin;
  const guard = input.guard ?? createEgressGuard(() => origin);
  let contactCounted = 0;
  const accountOf = (profileId: string) => input.accounts.find((account) => account.profileId === profileId);

  const newContext = async (options: Parameters<Browser["newContext"]>[0] = {}): Promise<BrowserContext> => {
    const context = await input.browser.newContext({ ...options, serviceWorkers: "block", acceptDownloads: false });
    // Only the app's own origin is loaded (and, for a hosted provider, its named origins, answered by the stand-in). Anything else is refused and counted; a refused request never carries the context's cookies anywhere.
    if (input.hosted !== undefined) await input.hosted.browserBridge.install(context as unknown as BridgeContext, origin);
    else await context.route("**/*", (routed) => (guard.allows(routed.request().url()) ? routed.continue() : routed.abort("blockedbyclient")));
    return context;
  };

  /** The values the context holds after a sign-in, as the register classifies them. */
  async function issuedBy(context: BrowserContext): Promise<SignedInIssuedValue[]> {
    const state = await context.storageState();
    return [
      ...state.cookies.map((cookie): SignedInIssuedValue => ({ kind: "cookie", name: cookie.name, value: cookie.value, httpOnly: cookie.httpOnly, minted: false })),
      ...state.origins.flatMap((item) => item.localStorage.map((entry): SignedInIssuedValue => ({ kind: "storage", name: entry.name, value: entry.value }))),
    ];
  }

  /** Path `c` with the app's own session library: the minter's cookie, told to the register in the issued list before the first page is opened with it. */
  async function mintedSession(context: BrowserContext, recipe: SignedInRecipe, role: SignedInRole, account: E2EExecutorAccount): Promise<SignedInSignInResult<Session>> {
    const cookie = await input.minter!({ recipe, role, account, signingSecret: input.signingSecret });
    const minted: SignedInIssuedValue = { kind: "cookie", name: cookie.name, value: cookie.value, httpOnly: true, minted: true };
    await context.addCookies([{ name: cookie.name, value: cookie.value, url: origin, httpOnly: true, sameSite: "Lax" }]);
    return { status: "ok", session: { context, recipe, read: new Map() }, issued: [minted] };
  }

  /** Paths `a` (the repo's own login, else the form) and `b` (sign-up, then the form), on one page that is closed once the context holds the session. */
  async function pageSession(context: BrowserContext, run: { side: SignedInSideName; path: SessionPath; recipe: SignedInRecipe; role: SignedInRole; account: E2EExecutorAccount }): Promise<SignedInSignInResult<Session>> {
    const { side, path, recipe, role, account } = run;
    const page = await context.newPage();
    let extra: readonly SignedInIssuedValue[] = [];
    if (path === "a" && input.repoLogin !== undefined) {
      const done = await input.repoLogin({ side, context, page, origin, recipe, role });
      if (done.status !== "ok") {
        await context.close().catch(() => undefined);
        // `refused` is a login Rovara will not use: "unavailable", which the check reports as "couldn't check".
        return { status: done.status === "refused" ? "unavailable" : "failed", issued: done.issued ?? [] };
      }
      extra = done.issued ?? [];
    } else {
      const signedUp = path !== "b" || await input.signUp!({ page, origin, recipe, role, account });
      if (!signedUp || !(await formSignIn(page, recipe, account))) { await context.close().catch(() => undefined); return { status: "failed" }; }
    }
    const issued = [...extra, ...await issuedBy(context)];
    await page.close().catch(() => undefined);
    return { status: "ok", session: { context, recipe, read: new Map() }, issued };
  }

  /** Path `c` for a hosted provider: the session the stand-in made for the role, set in the context before any page is opened. Null from the stand-in is "unavailable": it cannot mint for this role. */
  async function hostedSession(context: BrowserContext, recipe: SignedInRecipe, role: SignedInRole): Promise<SignedInSignInResult<Session>> {
    const minted = input.hosted!.mintSignIn(role.roleRef);
    if (minted === null) { await context.close().catch(() => undefined); return { status: "unavailable" }; }
    const issued: SignedInIssuedValue[] = [
      ...minted.cookies.map((cookie): SignedInIssuedValue => ({ kind: "cookie", name: cookie.name, value: cookie.value, httpOnly: cookie.httpOnly, minted: true })),
      ...minted.localStorage.map((entry): SignedInIssuedValue => ({ kind: "storage", name: entry.name, value: entry.value })),
    ];
    await context.addCookies(minted.cookies.map((cookie) => ({ name: cookie.name, value: cookie.value, url: origin, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite })));
    if (minted.localStorage.length > 0) {
      await context.addInitScript(`(() => { if (location.origin === ${JSON.stringify(origin)}) { for (const entry of ${JSON.stringify(minted.localStorage)}) localStorage.setItem(entry.name, entry.value); } })();`);
    }
    return { status: "ok", session: { context, recipe, read: new Map() }, issued };
  }

  /** Fills the app's own form by label and role, presses its button, and waits to be taken off the form. */
  async function formSignIn(page: Page, recipe: SignedInRecipe, account: Pick<E2EExecutorAccount, "email" | "password">): Promise<boolean> {
    const form = recipe.form;
    if (form === undefined) return false;
    const response = await page.goto(new URL(form.path, origin).href, { waitUntil: "load", timeout: STEP_MS });
    if (response === null || response.status() >= 400 || originOf(page.url()) !== origin) return false;
    await page.getByLabel(form.emailLabel).first().fill(account.email, { timeout: STEP_MS });
    await page.getByLabel(form.passwordLabel).first().fill(account.password, { timeout: STEP_MS });
    await page.getByRole("button", { name: form.submitName }).first().click({ timeout: STEP_MS });
    // A bad password leaves the person on the form: the sign-in worked only if the page moved off it.
    await page.waitForURL((url) => url.origin === origin && url.pathname !== form.path, { timeout: STEP_MS });
    return true;
  }

  /**
   * A sign-in is a sign-in only when the app shows the new session's person a signed-in marker (`signed-in-marker.ts`), on every path: a form that moved the person off the sign-in path, a minted cookie the app may have refused and a
   * stand-in session may all leave a person who is in fact signed out, and a signed-out "member" passes every "does not see it" assertion. Not shown: the sign-in did not work ("couldn't check"); the values it issued stay told.
   */
  async function confirmed(done: SignedInSignInResult<Session>, recipe: SignedInRecipe): Promise<SignedInSignInResult<Session>> {
    if (done.status !== "ok") return done;
    const page = await done.session.context.newPage();
    const shown = await signedInMarkerShown(page, origin, recipe.signedInMarker).finally(() => page.close().catch(() => undefined));
    if (shown) return done;
    await done.session.context.close().catch(() => undefined);
    return { status: "failed", issued: done.issued };
  }

  return Object.freeze({
    async startApp(side: SignedInSideName, env: Readonly<Record<string, string>>) {
      const started = await input.app.start(side, env);
      if (started === "ready" && input.originOf !== undefined) origin = new URL(input.originOf()).origin;
      return started;
    },
    stopApp: (side: SignedInSideName) => input.app.stop(side),
    // The app's own connections out (counted by the host's network), and every contact with a real provider's address the stand-in saw since the last side was counted.
    egressAttempts(side: SignedInSideName): number {
      const contact = input.hosted?.observations().providerContact.length ?? 0;
      const fresh = Math.max(0, contact - contactCounted);
      contactCounted = Math.max(contactCounted, contact);
      return (input.app.egressAttempts?.(side) ?? 0) + fresh;
    },
    blockedBrowserRequests: () => guard.blocked() + (input.hosted?.browserBridge.blockedProviderHosts().length ?? 0),

    async signIn({ side, path, recipe, roleProfileId }: { side: SignedInSideName; path: SessionPath; recipe: SignedInRecipe; roleProfileId: string }): Promise<SignedInSignInResult<Session>> {
      const role = recipe.roles.find((item) => item.profileId === roleProfileId);
      const account = accountOf(roleProfileId);
      if (role === undefined || account === undefined) return { status: "failed" };
      if (path === "c" && input.minter === undefined && input.hosted === undefined) return { status: "unavailable" };
      if (path === "b" && input.signUp === undefined) return { status: "unavailable" };
      let context: BrowserContext | undefined;
      try {
        context = await newContext();
        if (path === "c") return await confirmed(input.hosted !== undefined ? await hostedSession(context, recipe, role) : await mintedSession(context, recipe, role, account), recipe);
        return await confirmed(await pageSession(context, { side, path, recipe, role, account }), recipe);
      } catch {
        // No message: what the page showed and what was typed never become an error.
        const issued = context === undefined ? [] : await issuedBy(context).catch(() => []);
        await context?.close().catch(() => undefined);
        return { status: "failed", issued };
      }
    },

    async evaluate(session: Session, assertion: SignedInPageAssertion, group: readonly SignedInPageAssertion[] = []): Promise<SignedInAssertionResult> {
      const known = session.read.get(assertion.id);
      if (known !== undefined) return known;
      // The role's assertions of this route are read on ONE page, so that its "hidden" is read after its positive has had the page's time to paint.
      const mine = [assertion, ...group.filter((other) => other.id !== assertion.id && other.route === assertion.route)];
      let page: Page | undefined;
      try {
        page = await session.context.newPage();
        let crashed = false;
        page.on("crash", () => { crashed = true; });
        const response = await page.goto(new URL(assertion.route, origin).href, { waitUntil: "load", timeout: STEP_MS });
        const verdicts = new Map<string, SignedInAssertionResult>();
        const toLook: SignedInPageAssertion[] = [];
        for (const item of mine) { const answered = pageVerdict(page, response, item, origin); if (answered === undefined) toLook.push(item); else verdicts.set(item.id, answered); }
        if (toLook.length > 0) for (const [id, verdict] of await expectationsOf(page, toLook, response!.status(), () => crashed)) verdicts.set(id, verdict);
        for (const [id, verdict] of verdicts) session.read.set(id, verdict);
        return verdicts.get(assertion.id) ?? "not_run";
      } catch { return "not_run"; } finally { await page?.close().catch(() => undefined); }
    },

    async closeSession(session: Session): Promise<void> { await session.context.close().catch(() => undefined); },

    async measure(session: Session, assertions: readonly PageMeasureAssertion[], options: SignedInMeasureOptions): Promise<MeasureSideAnswer[]> {
      const book: MeasureBook = new Map();
      const visits = [...new Set(assertions.map((assertion) => assertion.route))].flatMap((route) => measureVisitsOf(assertions, route, options.policy));
      for (const [index, visit] of visits.entries()) {
        if (visit.viewport === undefined) { for (const assertion of visit.assertions) book.set(assertion.id, { side: { result: "could_not_check", reason: "not_run" } }); continue; }
        const share = Math.floor((options.deadline - Date.now()) / (visits.length - index));
        if (share > 0) await measureVisitSignedIn(session, visit, share, options, book);
      }
      const fallback = pageViewportSizeOf(undefined, options.policy)!;
      // A check no visit got to (its time ran out first) is "couldn't check", never a failure.
      return visits.flatMap((visit) => visit.assertions.map((assertion) => {
        const entry = book.get(assertion.id);
        const side = entry === undefined || isPendingMeasure(entry.side) ? { result: "could_not_check" as const, reason: "out_of_time" as const } : entry.side;
        return { id: assertion.id, viewport: visit.viewport ?? fallback, side, ...(entry?.canary === undefined ? {} : { canary: entry.canary }) };
      }));
    },
  });

  /** One signed-in measure visit: a fresh context from the session's cookies and storage at the visit's screen size, the page loaded, the steps and reads (`measureVisit`), then what the page could not show withheld. */
  async function measureVisitSignedIn(session: Session, visit: MeasureVisitPlan, timeoutMs: number, options: SignedInMeasureOptions, book: MeasureBook): Promise<void> {
    const setAll = (sideOf: (assertion: PageMeasureAssertion) => MeasureSideAnswer["side"]) => { for (const assertion of visit.assertions) book.set(assertion.id, { side: sideOf(assertion) }); };
    if (!isBrowserEvidenceRoute(visit.route) || new URL(visit.route, origin).origin !== origin || visit.viewport === undefined) { setAll(() => ({ result: "could_not_check", reason: "page_not_painted" })); return; }
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const left = () => Math.max(1, deadline - Date.now());
    let context: BrowserContext | undefined;
    try {
      const storageState = await session.context.storageState();
      context = await newContext({ viewport: { ...visit.viewport }, ...MEASURE_CONTEXT_OPTIONS, storageState });
      const page = await context.newPage();
      let crashed = false;
      page.on("crash", () => { crashed = true; });
      const load = async () => page.goto(new URL(visit.route, origin).href, { waitUntil: "load", timeout: Math.min(STEP_MS, left()) });
      const settled = measurePageSide(page, await load(), visit.route, origin, options.policy);
      if (settled !== undefined) { setAll(settled); return; }
      const world = openMeasureWorld(page, await input.axeSource?.());
      // The visit writes into its own book; what it had when its time ran out is copied once, so nothing it does after the cut-off reaches the answer.
      const mine: MeasureBook = new Map();
      await within(measureVisit({ page, world, assertions: visit.assertions, viewport: visit.viewport, policy: options.policy, canary: options.canary, base: options.base, deadline, results: mine, restoreFailed: [],
        // A focus trap's reload that does not answer as the first load did (an error, another origin, a sign-in wall, a missing page) is "couldn't check" for that read, never a measured failure (BV12 review's rule).
        reload: async () => measurePageSide(page, await load(), visit.route, origin, options.policy) === undefined }).catch(() => undefined), left());
      for (const [id, entry] of mine) book.set(id, entry);
      const here = originOf(page.url()) === origin ? new URL(page.url()).pathname : undefined;
      if (crashed || here === undefined || await pageIsBlank(page, Math.min(2_000, left()))) withholdMeasures(book, visit.assertions, "page_not_painted");
      else if (here !== visit.route && LOGIN_PATH.test(here) && !LOGIN_PATH.test(visit.route)) withholdMeasures(book, visit.assertions, "needs_sign_in");
      // The session must still hold AFTER the visit (its steps, a fresh context made from the session): a person signed out on the same path, or sent anywhere but a sign-in path, passes every "does not see it" for free
      // and fails every positive for a reason that is not the change. The run's own signed-in marker decides, as at the sign-in; not shown (or no time to look) is "couldn't check".
      else if (await within(context.newPage().then((fresh) => signedInMarkerShown(fresh, origin, session.recipe.signedInMarker)).catch(() => false), left()) !== true) withholdMeasures(book, visit.assertions, "needs_sign_in");
    } catch { /* what no read reached stays out_of_time */ } finally {
      if (context !== undefined) await within(context.close(), MEASURE_CLOSE_MS).catch(() => undefined);
    }
  }
}
