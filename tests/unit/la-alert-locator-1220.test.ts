// Deep check 12-20 (FU), issue 7: BV-17 row 2 read "it fails on the change" on correct code. The plan's measure looked for `{ role: "alert", name: "Name is required" }`, and the change rendered `<p role="alert">Name is required</p>`.
// Under ARIA an `alert` takes its accessible name from its author only (aria-label, aria-labelledby), never from its content, so its name is "" and the element was never found: a false failure.
// The fix (`pageRoleMatchesByText`, contracts): a role locator matches an element of the role whose accessible name meets `name`, or, for a role that never takes its name from its content, an UNNAMED element of the role whose text
// meets `name` (same case rule). An element its author named is matched by that name only. Both engines read it the same way: the measure kit (axe-core, isolated world) and rung 2's Playwright locator.
// In a real Chromium (where one is installed; CI's linux runtime has one).
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromiumMustBeInstalledOnCi, haveChromium, skipWithoutChromium } from "../support/chromium-required.js";
import { PAGE_CHECK_ROLES, PAGE_ROLES_NAMED_FROM_CONTENT, pageRoleMatchesByText, type PageAssertion } from "../../packages/contracts/src/page-checks.js";
import { judgePageMeasureSide } from "../../packages/contracts/src/page-measure-judge.js";
import { DEFAULT_PAGE_MEASURE_POLICY } from "../../packages/contracts/src/page-measure-policy.js";
import { pageMeasureProofOf } from "../../packages/contracts/src/page-measure-proof.js";
import { pageMeasureAssertionsOf, type PageMeasureCheck, type PageMeasureLocator, type PageMeasureSide } from "../../packages/contracts/src/page-measures.js";
import { ASSERTION_MIN_SETTLE_MS, evaluatePageAssertions } from "../../packages/verifier/src/executor/browser-evidence-assertions.js";
import { axeCoreSource } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { installMeasureKit } from "../../packages/verifier/src/executor/page-measure-kit.js";
import { MEASURE_CONTEXT_OPTIONS, measureVisit, measureVisitsOf, openMeasureWorld } from "../../packages/verifier/src/executor/page-measure.js";

chromiumMustBeInstalledOnCi();

const policy = DEFAULT_PAGE_MEASURE_POLICY;
let browser: Browser | undefined;
let axeSource: string | undefined;
beforeAll(async () => { if (haveChromium) browser = await chromium.launch(); axeSource = await axeCoreSource(); });
afterAll(async () => { await browser?.close(); });

const doc = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Events</title></head><body><main>${body}</main></body></html>`;
/** BV-17's RSVP form: a blank submit shows the error. `correct`: as `<p role="alert">` (the PR's own code); `missing`: the change shows nothing; `labelled`: an alert its author named "Form error". */
const rsvp = (error: "correct" | "missing" | "labelled" | "status") => doc(`<h1>Spring planning day</h1><form id="f"><label>Name <input id="n"></label><button type="submit">RSVP</button></form><div id="out"></div>
<script>document.getElementById("f").addEventListener("submit", (event) => { event.preventDefault(); if (document.getElementById("n").value.trim() !== "") return;
  const out = document.getElementById("out");
  ${error === "correct" ? 'out.innerHTML = "<p role=\\"alert\\">Name is required</p>";' : error === "labelled" ? 'out.innerHTML = "<p role=\\"alert\\" aria-label=\\"Form error\\">Name is required</p>";' : error === "status" ? 'out.innerHTML = "<div role=\\"status\\"><span>Name</span> is required</div>";' : ""} });</script>`);
const BEFORE = doc('<h1>Spring planning day</h1><form><label>Name <input></label><button type="button">RSVP</button></form>');

const RSVP_STEP = [{ do: "click" as const, target: { role: "button" as const, name: "RSVP" } }];
const alertCheck = (by: PageMeasureLocator, kind: "visible" | "hidden" = "visible"): PageMeasureCheck => ({ id: "pm1", proves: ["2"], route: "/", steps: RSVP_STEP, expect: [{ kind, by }] });

/** The kit's side of one check on one page, in a real Chromium's isolated world (the executor's own visit). */
async function measuredSide(html: string, check: PageMeasureCheck): Promise<PageMeasureSide> {
  const assertions = pageMeasureAssertionsOf([check]);
  const results = new Map<string, { side: PageMeasureSide }>();
  for (const visit of measureVisitsOf(assertions, "/", policy)) {
    const context = await browser!.newContext({ viewport: { ...visit.viewport! }, ...MEASURE_CONTEXT_OPTIONS });
    try {
      await context.route("http://alert.invalid/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
      const tab = await context.newPage();
      const load = async () => { await tab.goto("http://alert.invalid/", { waitUntil: "load" }); };
      await load();
      await measureVisit({ page: tab, world: openMeasureWorld(tab, axeSource), assertions: visit.assertions, viewport: visit.viewport!, policy, canary: false, deadline: Date.now() + 20_000, results, restoreFailed: [], reload: load });
    } finally { await context.close(); }
  }
  return results.get("pm1.1")!.side;
}
const verdictOf = (check: PageMeasureCheck, side: PageMeasureSide): string => {
  const judged = judgePageMeasureSide(check.expect[0]!, side, policy);
  return judged.verdict === "could_not_check" ? `cnc:${judged.reason}` : judged.verdict;
};

describe("the role list is one list", () => {
  it("the kit (self-contained, its source is sent to the browser) carries exactly the contract's roles named from content", () => {
    const source = installMeasureKit.toString();
    const listed = /NAMED_FROM_CONTENT = new Set\(\[([^\]]*)\]\)/u.exec(source)?.[1];
    expect(listed).toBeDefined();
    expect(JSON.parse(`[${listed!}]`)).toEqual([...PAGE_ROLES_NAMED_FROM_CONTENT]);
    expect(pageRoleMatchesByText("alert") && pageRoleMatchesByText("status") && pageRoleMatchesByText("dialog") && pageRoleMatchesByText("region")).toBe(true);
    expect(PAGE_ROLES_NAMED_FROM_CONTENT.some((role) => pageRoleMatchesByText(role))).toBe(false);
    expect(pageRoleMatchesByText("not-a-role")).toBe(false);
    expect(PAGE_ROLES_NAMED_FROM_CONTENT.every((role) => (PAGE_CHECK_ROLES as readonly string[]).includes(role))).toBe(true);
  });
});

describe.skipIf(skipWithoutChromium)("issue 7: a measure check finds an alert by what it says (the kit, a real Chromium)", () => {
  const check = alertCheck({ role: "alert", name: "Name is required" });

  it("BV-17: passes on the correct change, fails on the old code and when the change shows no alert", async () => {
    expect(verdictOf(check, await measuredSide(rsvp("correct"), check))).toBe("pass");
    expect(verdictOf(check, await measuredSide(BEFORE, check))).toBe("fail");
    expect(verdictOf(check, await measuredSide(rsvp("missing"), check))).toBe("fail");
  }, 60_000);

  it("the proof rule reads the correct change as measured failing before and passing now (never 'fails on the change'); a change with no alert is Failed", async () => {
    const before = await measuredSide(BEFORE, check);
    const run = (after: PageMeasureSide) => ({ schemaVersion: "page-measure-run/v1" as const, policyId: policy.id, outcomes: [{ id: "pm1.1", viewport: { width: 1280, height: 720 }, before, after }] });
    const claims = [{ claimId: "2", text: "A blank RSVP shows the error Name is required" }];
    const judged = (after: PageMeasureSide) => pageMeasureProofOf({ checks: [check], claims, run: run(after), reviews: undefined, notReviewers: [], policy })[0]!;
    // The rule then asks the independent review (none here): the candidate and the base are both read, so the row is never Failed.
    expect(judged(await measuredSide(rsvp("correct"), check))).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    expect(judged(await measuredSide(rsvp("missing"), check))).toMatchObject({ result: "failed", reason: "candidate_failed" });
  }, 60_000);

  it("the case rules hold on the text as on a name; a role named from content is untouched; an alert its author named is found by that name only", async () => {
    const correct = rsvp("correct");
    const cases: Array<[PageMeasureLocator, string, string]> = [
      [{ role: "alert", name: "Name is required", exact: true }, correct, "pass"],
      [{ role: "alert", name: "Name is", exact: true }, correct, "fail"],
      [{ role: "alert", name: "NAME IS REQUIRED" }, correct, "pass"],
      [{ role: "alert", name: "NAME IS REQUIRED", caseSensitive: true }, correct, "fail"],
      [{ role: "status", name: "Name is required", exact: true }, rsvp("status"), "pass"],
      [{ role: "alert", name: "Form error" }, rsvp("labelled"), "pass"],
      [{ role: "alert", name: "Name is required" }, rsvp("labelled"), "fail"],
      // A button's name comes from its content (or its label): it is never matched by text its name does not hold.
      [{ role: "button", name: "RSVP" }, doc('<button aria-label="Reply">RSVP</button>'), "fail"],
      [{ role: "button", name: "Reply" }, doc('<button aria-label="Reply">RSVP</button>'), "pass"],
    ];
    for (const [by, html, answer] of cases) {
      const plain: PageMeasureCheck = { id: "pm1", proves: ["2"], route: "/", ...(html === doc('<button aria-label="Reply">RSVP</button>') ? {} : { steps: RSVP_STEP }), expect: [{ kind: "visible", by }] };
      expect(verdictOf(plain, await measuredSide(html, plain)), JSON.stringify(by)).toBe(answer);
    }
  }, 120_000);

  it("a `hidden` alert check is not vacuous any more: it fails while the alert shows", async () => {
    const hidden = alertCheck({ role: "alert", name: "Name is required" }, "hidden");
    expect(verdictOf(hidden, await measuredSide(rsvp("correct"), hidden))).toBe("fail");
    expect(verdictOf(hidden, await measuredSide(rsvp("missing"), hidden))).toBe("pass");
  }, 60_000);
});

describe.skipIf(skipWithoutChromium)("issue 7: a page check (rung 2, Playwright's locator) reads the alert the same way", () => {
  const ask = (by: PageAssertion["by"], kind: PageAssertion["kind"] = "visible"): PageAssertion => ({ id: "pc1.1", route: "/", kind, by });
  const verdictOn = async (html: string, assertion: PageAssertion): Promise<string | undefined> => {
    const page: Page = await browser!.newPage();
    try {
      await page.setContent(html);
      return (await evaluatePageAssertions(page, [assertion], { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS })).get("pc1.1");
    } finally { await page.close(); }
  };
  const shown = doc('<p role="alert">Name is required</p>');

  it("passes where the alert shows, fails where it does not; the case rules and an author's name hold", async () => {
    expect(await verdictOn(shown, ask({ role: "alert", name: "Name is required" }))).toBe("pass");
    expect(await verdictOn(doc("<p>Nothing yet</p>"), ask({ role: "alert", name: "Name is required" }))).toBe("fail");
    expect(await verdictOn(shown, ask({ role: "alert", name: "Name is required", exact: true }))).toBe("pass");
    expect(await verdictOn(shown, ask({ role: "alert", name: "Name is", exact: true }))).toBe("fail");
    expect(await verdictOn(shown, ask({ role: "alert", name: "NAME IS REQUIRED", caseSensitive: true }))).toBe("fail");
    expect(await verdictOn(shown, ask({ role: "alert", name: "name is required" }))).toBe("pass");
    expect(await verdictOn(doc('<p role="alert" aria-label="Form error">Name is required</p>'), ask({ role: "alert", name: "Name is required" }))).toBe("fail");
    expect(await verdictOn(doc('<p role="alert" aria-label="Form error">Name is required</p>'), ask({ role: "alert", name: "Form error" }))).toBe("pass");
    expect(await verdictOn(shown, { ...ask({ role: "alert", name: "Name is required" }, "text"), equals: "Name is required" })).toBe("pass");
    expect(await verdictOn(shown, ask({ role: "alert", name: "Name is required" }, "hidden"))).toBe("fail");
    expect(await verdictOn(doc('<button aria-label="Reply">RSVP</button>'), ask({ role: "button", name: "RSVP" }))).toBe("fail");
  }, 60_000);

  it("review 12-20: an alert written across lines (raw text with newlines and runs of spaces) is found under every case rule, as the kit finds it", async () => {
    const formatted = doc('<p role="alert">\n    Name   is\n    required\n  </p>');
    const plain: PageMeasureCheck = { id: "pm1", proves: ["2"], route: "/", expect: [{ kind: "visible", by: { role: "alert", name: "Name is required" } }] };
    for (const by of [{ role: "alert", name: "Name is required" }, { role: "alert", name: "Name is required", exact: true }, { role: "alert", name: "Name is required", caseSensitive: true }, { role: "alert", name: "is required", caseSensitive: true }] as const) {
      expect(await verdictOn(formatted, ask(by)), JSON.stringify(by)).toBe("pass");
      const check = { ...plain, expect: [{ kind: "visible" as const, by }] };
      expect(verdictOf(check, await measuredSide(formatted, check)), JSON.stringify(by)).toBe("pass");
    }
    for (const by of [{ role: "alert", name: "Name is", exact: true }, { role: "alert", name: "Nameis required", caseSensitive: true }] as const) {
      expect(await verdictOn(formatted, ask(by)), JSON.stringify(by)).toBe("fail");
      const check = { ...plain, expect: [{ kind: "visible" as const, by }] };
      expect(verdictOf(check, await measuredSide(formatted, check)), JSON.stringify(by)).toBe("fail");
    }
  }, 120_000);
});
