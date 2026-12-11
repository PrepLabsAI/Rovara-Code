// Rung 2 of the zero-setup browser proof, in a real Chromium (skipped where none is installed; the CI linux-runtime job installs one). The fixture app has a base side with no "Export CSV" button and a candidate with it. The plan's page
// checks are data; the executor's verdicts go through the proof rule (`pageCheckProofOf`) exactly as the broker will read them.
import { createServer } from "node:net";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { chromiumMustBeInstalledOnCi, haveChromium, skipWithoutChromium } from "../support/chromium-required.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS } from "../../packages/contracts/src/browser-evidence.js";
import { pageAssertionsOf, pageCheckProofOf, type PageCheck } from "../../packages/contracts/src/page-checks.js";
import { ASSERTION_MIN_SETTLE_MS, checkAfterLoad, evaluatePageAssertions } from "../../packages/verifier/src/executor/browser-evidence-assertions.js";
import { runBrowserEvidence } from "../../packages/verifier/src/executor/browser-evidence.js";
import { createChromiumEvidenceDriver, startProjectApp, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";

chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/page-checks-app");
const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
});
const command = `"${process.execPath}" ../server.mjs`;

let browser: Browser | undefined;
beforeAll(async () => { if (haveChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

const driverFor = (port: number) => {
  const apps = new Map<string, ProjectApp>();
  return createChromiumEvidenceDriver({
    browser: browser!, origin: `http://127.0.0.1:${port}`,
    app: {
      async start(side, timeoutMs) {
        const started = await startProjectApp({ command, cwd: join(FIXTURE, side), port, readyPath: "/health", timeoutMs, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
        if (started.status === "ready") apps.set(side, started.app);
        return started.status;
      },
      async stop(side) { await apps.get(side)?.stop(); apps.delete(side); },
    },
  });
};

const CLAIMS = [{ claimId: "1", text: 'The orders page has an "Export CSV" button' }, { claimId: "2", text: "There is a reports page that links back to the orders" }];
const exportButton = { kind: "visible", by: { role: "button", name: "Export CSV" } } as const;

/** The run of the fixture app with these checks, and the rule's verdicts on its results. */
async function runChecks(checks: PageCheck[], claims = CLAIMS) {
  const assertions = pageAssertionsOf(checks);
  const routes = [...new Set(assertions.map((assertion) => assertion.route))];
  const run = await runBrowserEvidence({ isolation: "sandbox", routes, notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], driver: driverFor(await freePort()), assertions });
  return { run, verdicts: pageCheckProofOf({ checks, claims, results: run.assertions }) };
}

describe.skipIf(skipWithoutChromium)("page checks in a real Chromium", () => {
  it("a button the change adds fails on the base code and passes on the candidate, and that proves the requirement", async () => {
    const { run, verdicts } = await runChecks([{ id: "pc1", proves: ["1"], route: "/", expect: [exportButton] }]);
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }]);
    expect(verdicts).toEqual([{ claimId: "1", result: "proven", reason: "failed_before_passes_now", checkIds: ["pc1"] }]);
  }, 120_000);

  it("takes no page text out: the run's result holds only ids and verdicts", async () => {
    const { run } = await runChecks([{ id: "pc1", proves: ["1"], route: "/", expect: [exportButton, { kind: "text", by: { role: "heading", name: "Orders" }, equals: "Orders" }] }]);
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }, { id: "pc1.2", before: "pass", after: "pass" }]);
    expect(JSON.stringify(run.assertions)).not.toMatch(/Export|Orders|orders this week/u);
  }, 120_000);

  it("a negative-only check never proves: 'Archive is not shown' holds on the base code too", async () => {
    const { run, verdicts } = await runChecks([{ id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "hidden", by: { role: "button", name: "Archive" } }] }]);
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "pass", after: "pass" }]);
    expect(verdicts[0]).toMatchObject({ claimId: "1", result: "checked_not_proven", reason: "negative_only" });
  }, 120_000);

  it("a negative beside a positive that fails on the base code is only an addition: the positive carries the proof", async () => {
    const { verdicts } = await runChecks([{ id: "pc1", proves: ["1"], route: "/", expect: [exportButton, { kind: "hidden", by: { role: "button", name: "Archive" } }] }]);
    expect(verdicts[0]).toMatchObject({ result: "proven", reason: "failed_before_passes_now" });
  }, 120_000);

  it("a check that fails on the candidate too is the requirement's failure, not a proof", async () => {
    // Neither side has a "Download all" button.
    const { run, verdicts } = await runChecks([{ id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: { role: "button", name: "Download all" } }] }]);
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "fail", after: "fail" }]);
    expect(verdicts[0]).toMatchObject({ result: "failed", reason: "candidate_failed" });
  }, 120_000);

  it("a wrong element does not prove: the check fails before and passes now, but names another element than the requirement", async () => {
    // "Export CSV" is added by the change; the requirement is about the Archive button, which is on both sides.
    const { verdicts } = await runChecks([{ id: "pc1", proves: ["3"], route: "/", expect: [exportButton] }], [{ claimId: "3", text: "The Archive button is kept" }]);
    expect(verdicts[0]).toMatchObject({ result: "checked_not_proven", reason: "does_not_name_requirement" });
  }, 120_000);

  it("a check that passes on both sides is not proof: it passes without the change", async () => {
    const { run, verdicts } = await runChecks([{ id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: { text: "Settings" } }] }]);
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "pass", after: "pass" }]);
    expect(verdicts[0]).toMatchObject({ result: "checked_not_proven" });
  }, 120_000);

  it("a page the change adds is a failed positive on the base code (it answers 404 there)", async () => {
    const { run, verdicts } = await runChecks([{ id: "pc1", proves: ["2"], route: "/reports", expect: [{ kind: "visible", by: { role: "link", name: "Back to orders" } }] }], [{ claimId: "2", text: "The reports page has a Back to orders link" }]);
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }]);
    expect(verdicts).toEqual([{ claimId: "2", result: "proven", reason: "failed_before_passes_now", checkIds: ["pc1"] }]);
    // The picture of that page was taken on the candidate only, so the pair is "not run", and the verdicts still stand.
    expect(run.routes[0]).toMatchObject({ route: "/reports", status: "not_run" });
  }, 120_000);

  it("waits for a button the page paints after the load event, on the candidate, and still fails on the base code", async () => {
    const { run } = await runChecks([{ id: "pc1", proves: ["1"], route: "/late", expect: [exportButton] }]);
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }]);
  }, 120_000);

  it("a text expectation needs the exact text of a shown element", async () => {
    const { run } = await runChecks([{ id: "pc1", proves: ["1"], route: "/", expect: [
      { kind: "text", by: { text: "orders this week" }, equals: "3 orders this week" },
      { kind: "text", by: { text: "orders this week" }, equals: "3 orders" },
    ] }]);
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "pass", after: "pass" }, { id: "pc1.2", before: "fail", after: "fail" }]);
  }, 120_000);

  it("no assertions asked: the result has no assertion rows, as it never had", async () => {
    const run = await runBrowserEvidence({ isolation: "sandbox", routes: ["/"], notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], driver: driverFor(await freePort()) });
    expect(run).not.toHaveProperty("assertions");
    expect(run.routes[0]?.status).toBe("shown");
  }, 120_000);

  it("an app that does not start is 'could not check' on both sides, never a pass or a fail", async () => {
    const checks: PageCheck[] = [{ id: "pc1", proves: ["1"], route: "/", expect: [exportButton] }];
    const assertions = pageAssertionsOf(checks);
    const broken = createChromiumEvidenceDriver({ browser: browser!, origin: `http://127.0.0.1:${await freePort()}`, app: { start: () => Promise.resolve("app_did_not_start" as const), stop: () => Promise.resolve() } });
    const run = await runBrowserEvidence({ isolation: "sandbox", routes: ["/"], notShown: [], moreNotShown: 0, maskSelectors: [], driver: broken, assertions });
    expect(run.notRun).toBe("app_did_not_start");
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "not_run", after: "not_run" }]);
    expect(pageCheckProofOf({ checks, claims: CLAIMS, results: run.assertions })[0]).toMatchObject({ result: "could_not_check" });
  }, 120_000);

  it("a blank page that answers 200 is 'could not check' on both sides, a failed positive and a passed negative alike", async () => {
    const checks: PageCheck[] = [{ id: "pc1", proves: ["1"], route: "/blank", expect: [exportButton, { kind: "hidden", by: { role: "button", name: "Archive" } }] }];
    const { run, verdicts } = await runChecks(checks);
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "not_run", after: "not_run" }, { id: "pc1.2", before: "not_run", after: "not_run" }]);
    expect(verdicts[0]).toMatchObject({ claimId: "1", result: "could_not_check" });
  }, 120_000);

  // 3.7 (12-11): a SIGNED-OUT visit sent to the login page shows the login page on BOTH sides. The failed positive there is not "it fails on the change": it is "could not check: the page needs sign-in". Only that: a password field on the page asked
  // for, a redirect to a page that is not a login page, and any signed-in visit keep their failures.
  describe("a page that needs sign-in", () => {
    it("a redirect to the login page is 'needs sign-in' on both sides, for a positive and for a negative alike", async () => {
      const checks: PageCheck[] = [{ id: "pc1", proves: ["1"], route: "/members", expect: [exportButton, { kind: "hidden", by: { role: "button", name: "Archive" } }] }];
      const { run, verdicts } = await runChecks(checks);
      expect(run.assertions).toEqual([{ id: "pc1.1", before: "needs_sign_in", after: "needs_sign_in" }, { id: "pc1.2", before: "needs_sign_in", after: "needs_sign_in" }]);
      expect(verdicts[0]).toMatchObject({ claimId: "1", result: "could_not_check", reason: "needs_sign_in" });
    }, 120_000);

    it("a same-origin redirect to a page that is not a login page (a dashboard) keeps its failure: the page answered", async () => {
      const { run, verdicts } = await runChecks([{ id: "pc1", proves: ["1"], route: "/moved", expect: [{ kind: "visible", by: { role: "button", name: "Download all" } }] }]);
      expect(run.assertions).toEqual([{ id: "pc1.1", before: "fail", after: "fail" }]);
      expect(verdicts[0]).toMatchObject({ result: "failed", reason: "candidate_failed" });
    }, 120_000);

    it("a password field on the page asked for itself is never a wall: the page's own failure stays a failure", async () => {
      const { run, verdicts } = await runChecks([{ id: "pc1", proves: ["1"], route: "/gated", expect: [exportButton] }]);
      expect(run.assertions).toEqual([{ id: "pc1.1", before: "fail", after: "fail" }]);
      expect(verdicts[0]).toMatchObject({ result: "failed", reason: "candidate_failed" });
    }, 120_000);

    it("a login page asked for by name keeps its verdicts: its own form is expected there", async () => {
      const { run } = await runChecks([{ id: "pc1", proves: ["1"], route: "/login", expect: [{ kind: "visible", by: { role: "button", name: "Log in" } }, exportButton] }]);
      expect(run.assertions).toEqual([{ id: "pc1.1", before: "pass", after: "pass" }, { id: "pc1.2", before: "fail", after: "fail" }]);
    }, 120_000);

    it("the rule applies to a signed-out visit only: with no signed-out path a password field and a redirect change nothing", async () => {
      const context = await browser!.newContext();
      try {
        const page = await context.newPage();
        const asked = pageAssertionsOf([{ id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: { text: "Continue" } }, exportButton] }]);
        const settings = '<h1>Settings</h1><input type="password"><button>Continue</button>';
        // A settings page with a password field (signed in, or any page that is the one asked for): its real failure is a failure, whatever the field.
        await page.setContent(settings);
        expect([...await evaluatePageAssertions(page, asked, { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS })]).toEqual([["pc1.1", "pass"], ["pc1.2", "fail"]]);
        // The same page where the visit is signed out but asked for another path: about:blank is not a login page by path, and the field makes it one.
        expect([...await evaluatePageAssertions(page, asked, { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS, signedOutPath: "/orders" })].map(([, verdict]) => verdict)).toEqual(["pass", "needs_sign_in"]);
        // Landed elsewhere on a page with no password field and no login path: a failure.
        await page.setContent("<h1>Dashboard</h1><button>Continue</button>");
        expect([...await evaluatePageAssertions(page, asked, { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS, signedOutPath: "/orders" })].map(([, verdict]) => verdict)).toEqual(["pass", "fail"]);
      } finally { await context.close(); }
    }, 120_000);

    it("the driver reads no wall for a signed-in visit: checkAfterLoad without a signed-out path leaves a real failure on a page with a password field", async () => {
      const context = await browser!.newContext();
      try {
        const page = await context.newPage();
        await page.setContent('<h1>Settings</h1><input type="password">');
        const make = () => ({ assertions: pageAssertionsOf([{ id: "pc1", proves: ["1"], route: "/settings", expect: [exportButton] }]), verdicts: new Map<string, "pass" | "fail" | "not_run" | "needs_sign_in">() });
        const signedIn = make();
        await checkAfterLoad(signedIn, page, 200, true, 3 * ASSERTION_MIN_SETTLE_MS);
        expect(signedIn.verdicts.get("pc1.1")).toBe("fail");
        const signedOut = make();
        await checkAfterLoad(signedOut, page, 200, true, 3 * ASSERTION_MIN_SETTLE_MS, undefined, "/settings");
        // Landed at about:blank, not the path asked for, with a password field: a signed-out visit that met a login form.
        expect(signedOut.verdicts.get("pc1.1")).toBe("needs_sign_in");
      } finally { await context.close(); }
    }, 120_000);
  });

  describe("a page that loads near its deadline", () => {
    /** The late page (it paints its button 600 ms after the load event) opened on the candidate's app, and the verdict `checkAfterLoad` gives with `leftMs` left. */
    async function verdictWith(leftMs: number, route = "/late") {
      const port = await freePort();
      const started = await startProjectApp({ command, cwd: join(FIXTURE, "after"), port, readyPath: "/health", timeoutMs: 30_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
      if (started.status !== "ready") throw new Error("the fixture app did not start");
      const context = await browser!.newContext();
      try {
        const page = await context.newPage();
        const response = await page.goto(`http://127.0.0.1:${port}${route}`, { waitUntil: "load" });
        const check = { assertions: pageAssertionsOf([{ id: "pc1", proves: ["1"], route, expect: [exportButton] }]), verdicts: new Map<string, "pass" | "fail" | "not_run">() };
        await checkAfterLoad(check, page, response?.status(), true, leftMs);
        // As `withVerdicts` reads it: an assertion nobody evaluated is "not_run".
        return check.verdicts.get("pc1.1") ?? "not_run";
      } finally { await context.close(); await started.app.stop(); }
    }

    it("is 'could not check', never a failure: too little time is left to wait for what the page paints", async () => {
      // A third of 1.5 s is 0.5 s: less than the page needs (0.6 s) and less than the minimum wait.
      expect(await verdictWith(1_500)).toBe("not_run");
      expect(await verdictWith(3 * ASSERTION_MIN_SETTLE_MS - 3)).toBe("not_run");
    }, 120_000);

    it("with the minimum wait available, a page that paints in time passes", async () => {
      expect(await verdictWith(3 * ASSERTION_MIN_SETTLE_MS)).toBe("pass");
    }, 120_000);

    it("a wait the caller cut short is 'could not check' for every verdict, and a missing page is still missing", async () => {
      const context = await browser!.newContext();
      try {
        const page = await context.newPage();
        await page.setContent("<h1>Orders</h1>");
        const asked = pageAssertionsOf([{ id: "pc1", proves: ["1"], route: "/", expect: [exportButton, { kind: "hidden", by: { role: "button", name: "Archive" } }] }]);
        expect([...await evaluatePageAssertions(page, asked, { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS - 1 })]).toEqual([["pc1.1", "not_run"], ["pc1.2", "not_run"]]);
        expect([...await evaluatePageAssertions(page, asked, { status: 404, settleMs: 0 })].map(([, verdict]) => verdict)).toEqual(["fail", "fail"]);
      } finally { await context.close(); }
    }, 120_000);
  });

  it("a page that crashed, or whose body is empty, never fails a positive; a page with content does", async () => {
    const context = await browser!.newContext();
    try {
      const page = await context.newPage();
      const asked = pageAssertionsOf([{ id: "pc1", proves: ["1"], route: "/", expect: [exportButton] }]);
      await page.setContent("<h1>Orders</h1>");
      expect([...await evaluatePageAssertions(page, asked, { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS })]).toEqual([["pc1.1", "fail"]]);
      expect([...await evaluatePageAssertions(page, asked, { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS, crashed: () => true })]).toEqual([["pc1.1", "not_run"]]);
      await page.setContent("<html><body></body></html>");
      expect([...await evaluatePageAssertions(page, asked, { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS })]).toEqual([["pc1.1", "not_run"]]);
      // A page with nothing but an image is not blank.
      await page.setContent('<body><img alt="logo" width="10" height="10" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></body>');
      expect([...await evaluatePageAssertions(page, asked, { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS })]).toEqual([["pc1.1", "fail"]]);
    } finally { await context.close(); }
  }, 120_000);
});
