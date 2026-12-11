// R3-2: the signed-in run's driver, in the executor's Chromium. It owns the browser contexts and the app process; `runSignedInCheck` (signed-in-check.ts) owns the order and the guards.
//
// One browser context per role and side, made fresh: nothing is shared between roles or sides. Every context passes through the egress guard (only the app's own origin is loaded), tracing is never started and no
// picture or video is taken, so the keystrokes of a sign-in are in no file. The three session paths (RUNG3-SPIKE-1210.md section 1):
//   a  the seeded account of the role signs in through the app's own form, found by the labels the recipe names (never a test id).
//   b  the app's own sign-up (R3-4 supplies `signUp`); without it the path reads as "unavailable", which the check reports as "couldn't check".
//   c  a cookie Rovara minted with the run's signing secret (R3-3 supplies `minter`, one per stack); without it the path is "unavailable".
// Every cookie and storage value the sign-in leaves is returned as an issued value, for the register to be told before the session is used. A failure of any step is "failed" with no message: the page's text and what was typed
// never become an error.
import type { Browser, BrowserContext, Page } from "playwright-core";
import type { E2EExecutorAccount, SessionPath, SignedInAssertionResult, SignedInPageAssertion, SignedInRecipe, SignedInRole } from "@agentx/contracts";
import type { BridgeContext, PreparedStandIn } from "../hosted-auth/standin-contract.js";
import { createEgressGuard, type EgressGuard } from "./signed-in-egress.js";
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
}>;

type Session = Readonly<{ context: BrowserContext; recipe: SignedInRecipe }>;
const STEP_MS = 5_000;
const SETTLE_MS = 600;
const VISIBLE_MS = 3_000;
const LOGIN_PATH = /(?:^|\/)(?:log-?in|sign-?in|signin|sign-?up|auth)(?:\/|$)/iu;
const fold = (text: string) => text.replace(/\s+/gu, " ").trim();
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

/** The expectation itself, on a page that loaded: `visible`, `hidden`, or `text` equal to the plan's text (spaces folded). */
async function expectationOf(page: Page, assertion: SignedInPageAssertion): Promise<SignedInAssertionResult> {
  const target = ("name" in assertion.by ? page.getByRole(assertion.by.role as Parameters<Page["getByRole"]>[0], { name: assertion.by.name }) : page.getByText(assertion.by.text)).first();
  if (assertion.kind === "hidden") {
    await page.waitForTimeout(SETTLE_MS);
    return (await target.isVisible()) ? "fail" : "pass";
  }
  const shown = await target.waitFor({ state: "visible", timeout: VISIBLE_MS }).then(() => true, () => false);
  if (!shown) return "fail";
  if (assertion.kind === "visible") return "pass";
  return fold(await target.innerText({ timeout: STEP_MS })) === fold(assertion.equals ?? "") ? "pass" : "fail";
}

export function createChromiumSignedInDriver(input: SignedInChromiumInput): SignedInDriver<Session> {
  let origin = new URL(input.origin).origin;
  const guard = input.guard ?? createEgressGuard(() => origin);
  let contactCounted = 0;
  const accountOf = (profileId: string) => input.accounts.find((account) => account.profileId === profileId);

  const newContext = async (): Promise<BrowserContext> => {
    const context = await input.browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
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
    return { status: "ok", session: { context, recipe }, issued: [minted] };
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
    return { status: "ok", session: { context, recipe }, issued };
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
    return { status: "ok", session: { context, recipe }, issued };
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
        if (path === "c") return input.hosted !== undefined ? await hostedSession(context, recipe, role) : await mintedSession(context, recipe, role, account);
        return await pageSession(context, { side, path, recipe, role, account });
      } catch {
        // No message: what the page showed and what was typed never become an error.
        const issued = context === undefined ? [] : await issuedBy(context).catch(() => []);
        await context?.close().catch(() => undefined);
        return { status: "failed", issued };
      }
    },

    async evaluate(session: Session, assertion: SignedInPageAssertion): Promise<SignedInAssertionResult> {
      let page: Page | undefined;
      try {
        page = await session.context.newPage();
        const response = await page.goto(new URL(assertion.route, origin).href, { waitUntil: "load", timeout: STEP_MS });
        const shown = pageVerdict(page, response, assertion, origin);
        return shown ?? (await expectationOf(page, assertion));
      } catch { return "not_run"; } finally { await page?.close().catch(() => undefined); }
    },

    async closeSession(session: Session): Promise<void> { await session.context.close().catch(() => undefined); },
  });
}
