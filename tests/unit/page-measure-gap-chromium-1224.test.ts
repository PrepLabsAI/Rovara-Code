// GAP: a distance between two elements (`gapAtLeast`, `gapAtMost`) in a real Chromium (skipped where none is installed; CI installs one), through the real measure kit in its isolated world, the executor's own reads and BV1's judge.
// What makes the space is varied (a flex gap, margins, padding of wrappers, absolute position, a transform) and what is measured stays the space between the two drawn panels.
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium, haveChromium } from "../support/chromium-required.js";
import { judgePageMeasureSide } from "../../packages/contracts/src/page-measure-judge.js";
import { pageMeasureFactsLine } from "../../packages/contracts/src/page-measure-facts.js";
import { DEFAULT_PAGE_MEASURE_POLICY } from "../../packages/contracts/src/page-measure-policy.js";
import { pageMeasureProofOf } from "../../packages/contracts/src/page-measure-proof.js";
import { PageMeasureChecksSchema, PageMeasureRunSchema, pageMeasureAssertionsOf, type PageGapTest, type PageMeasureCheck, type PageMeasureExpectation, type PageMeasureSide, type PageViewportRef } from "../../packages/contracts/src/page-measures.js";
import { axeCoreSource } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { MEASURE_CONTEXT_OPTIONS, measureVisit, measureVisitsOf, openMeasureWorld, pageMeasureRunOf, type MeasureAnswer } from "../../packages/verifier/src/executor/page-measure.js";

chromiumMustBeInstalledOnCi();

const policy = DEFAULT_PAGE_MEASURE_POLICY;
let browser: Browser | undefined;
let axeSource: string | undefined;
beforeAll(async () => { if (haveChromium) browser = await chromium.launch(); axeSource = await axeCoreSource(); });
afterAll(async () => { await browser?.close(); });

const method = { containerOf: { role: "heading", name: "Method", exact: true } } as const;
const ingredients = { containerOf: { role: "heading", name: "Ingredients", exact: true } } as const;
const gap = (test: Partial<PageGapTest> = {}): PageMeasureExpectation => ({ kind: "layout", by: method, test: { op: "gapAtLeast", side: "rightOf", of: ingredients, px: 16, ...test } });

const INGREDIENTS = '<section id="ingredients" class="panel"><h2>Ingredients</h2><p>Flour</p></section>';
const METHOD = '<section id="method" class="panel"><h2>Method</h2><p>Mix</p></section>';
const page = (css: string, body = `<div class="row">${INGREDIENTS}${METHOD}</div>`) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Recipe</title><style>body{margin:0;font-family:sans-serif}.panel{box-sizing:border-box;padding:24px;border:1px solid #888}${css}</style></head><body><main><h1>Pancakes</h1>${body}</main></body></html>`;
/** Two level panels with `space` px of flex gap. */
const row = (space: number | string) => page(`.row{display:flex;gap:${typeof space === "number" ? `${String(space)}px` : space}}.panel{flex:0 0 300px}`);

/** One side: every visit of these checks on this page, through the real kit. */
async function measure(html: string, checks: readonly PageMeasureCheck[]): Promise<MeasureAnswer> {
  const measures: MeasureAnswer["measures"] = [];
  for (const visit of measureVisitsOf(pageMeasureAssertionsOf(checks), "/", policy)) {
    const viewport = visit.viewport!;
    const results = new Map<string, { side: PageMeasureSide }>();
    const context = await browser!.newContext({ viewport: { ...viewport }, ...MEASURE_CONTEXT_OPTIONS });
    try {
      await context.route("http://corpus.invalid/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
      const tab = await context.newPage();
      const load = async () => { await tab.goto("http://corpus.invalid/", { waitUntil: "load" }); };
      await load();
      await measureVisit({ page: tab, world: openMeasureWorld(tab, axeSource), assertions: visit.assertions, viewport, policy, canary: true, deadline: Date.now() + 20_000, results, restoreFailed: [], reload: load });
    } finally { await context.close(); }
    for (const [id, entry] of results) measures.push({ id, viewport, side: entry.side });
  }
  return { measures };
}
/** The verdict word of each expectation on one page, read in one visit. */
async function verdictsOn(html: string, expect_: PageMeasureExpectation[], viewport?: PageViewportRef): Promise<string[]> {
  const check: PageMeasureCheck = { id: "pm1", proves: ["c1"], route: "/", ...(viewport === undefined ? {} : { viewport }), expect: expect_ };
  expect(PageMeasureChecksSchema.safeParse([check]).success).toBe(true);
  const { measures } = await measure(html, [check]);
  return expect_.map((expectation, index) => {
    const side = measures.find((entry) => entry.id === `pm1.${String(index + 1)}`)!.side;
    const judged = judgePageMeasureSide(expectation, side, policy);
    // What the executor reported is what the judge recomputes: the two never part.
    expect(judged.verdict).toBe(side.result);
    return judged.verdict === "could_not_check" ? judged.reason : judged.verdict;
  });
}
const verdictOn = async (html: string, expectation: PageMeasureExpectation = gap(), viewport?: PageViewportRef) => (await verdictsOn(html, [expectation], viewport))[0];

describe.skipIf(skipWithoutChromium)("BV-06: at least 16 px between the panels", () => {
  const CHECKS: PageMeasureCheck[] = [{ id: "pm1", proves: ["1"], route: "/", expect: [gap()] }];
  const OLD = page("", `${INGREDIENTS}${METHOD}`);
  const proofOf = async (html: string) => {
    const assertions = pageMeasureAssertionsOf(CHECKS);
    const run = PageMeasureRunSchema.parse(pageMeasureRunOf({ assertions, policy, before: [await measure(OLD, CHECKS)], after: [await measure(html, CHECKS)] }));
    const reviews = [{ claimId: "1", checkIds: ["pm1"], status: "reviewed" as const, verdict: "agrees" as const, reviewerId: "r1", policyId: policy.id }];
    return { verdict: pageMeasureProofOf({ checks: CHECKS, claims: [{ claimId: "1", text: "At least 16 px between the panels" }], run, reviews, notReviewers: [], policy })[0], facts: pageMeasureFactsLine(CHECKS[0]!.expect[0]!, run.outcomes[0]!, policy) };
  };

  it("stacked before and 16 px apart now is Proven, 15 px is Failed, 15.5 px is Couldn't check, and the line gives the distance", async () => {
    const met = await proofOf(row(16));
    expect(met.verdict).toMatchObject({ result: "proven" });
    expect(met.facts).toContain("(needs at least 16 px): was none, it is not to its right, is now 16 px.");
    const short = await proofOf(row(15));
    expect(short.verdict).toMatchObject({ result: "failed" });
    expect(short.facts).toContain("is now 15 px.");
    expect((await proofOf(row(15.5))).verdict).toMatchObject({ result: "could_not_check", reason: "candidate_unreadable", detail: "gap_near_edge" });
  }, 120_000);
});

describe.skipIf(skipWithoutChromium)("the space that is on the screen, whatever makes it", () => {
  it("0 px and an overlap fail; an exact distance is both ops", async () => {
    const exact = [gap(), gap({ op: "gapAtMost" })];
    expect(await verdictsOn(row(0), exact)).toEqual(["fail", "pass"]);
    expect(await verdictsOn(row(16), exact)).toEqual(["pass", "pass"]);
    expect(await verdictsOn(row(20), exact)).toEqual(["pass", "fail"]);
    expect(await verdictsOn(page(".row{display:flex}.panel{flex:0 0 300px}#method{margin-left:-40px}"), exact)).toEqual(["fail", "fail"]);
  }, 120_000);

  // Kills: CSS text read in place of the boxes (none of these has a `gap`), or a wrapper measured for the panel.
  it("margins, wrapper padding, an absolute place and a transform all read as space", async () => {
    const wrapped = `<div class="row"><div class="cell">${INGREDIENTS}</div><div class="cell">${METHOD}</div></div>`;
    for (const [css, body] of [
      [".row{display:flex}.panel{flex:0 0 300px}#ingredients{margin-right:10px}#method{margin-left:6px}", undefined],
      [".row{display:flex}.cell{flex:0 0 320px;box-sizing:border-box;padding:0 8px}", wrapped],
      [".row{display:flex}.cell{flex:0 0 320px;box-sizing:border-box}#ingredients{margin-right:8px}.cell+.cell{padding-left:8px}", wrapped],
      [".row{position:relative}.panel{position:absolute;top:0;width:300px}#method{left:316px}", undefined],
      [".row{display:flex}.panel{flex:0 0 300px}#method{transform:translateX(16px)}", undefined],
    ] as const) expect(await verdictsOn(page(css, body), [gap(), gap({ px: 17 })]), css).toEqual(["pass", "fail"]);
    // A declared gap that the layout does not give (the panels are pulled back together) is not there.
    expect(await verdictOn(page(".row{display:flex;gap:16px}.panel{flex:0 0 300px}#method{margin-left:-16px}"))).toBe("fail");
  }, 120_000);

  it("columns at fractional positions still read their whole gap", async () => {
    expect(await verdictOn(page(".row{display:grid;grid-template-columns:repeat(2,1fr);gap:16px;width:777px;margin-left:3.3px}"))).toBe("pass");
  }, 60_000);

  it("a page scrolled by its own script reads the same", async () => {
    expect(await verdictOn(page(".row{display:flex;gap:16px;margin-top:1500px;width:2400px}.panel{flex:0 0 300px}", `<div class="row">${INGREDIENTS}${METHOD}</div><script>scrollTo(200, 1200)</script>`))).toBe("pass");
  }, 60_000);
});

describe.skipIf(skipWithoutChromium)("where the two are not side by side", () => {
  const responsive = page(".row{display:flex;gap:16px}.panel{flex:1}@media (max-width:600px){.row{flex-direction:column}}");
  it("stacked at 375 px: right of fails, below reads the space", async () => {
    const phone = { preset: "phone" };
    expect(await verdictsOn(responsive, [gap(), gap({ side: "below" }), gap({ side: "below", px: 17 })], phone)).toEqual(["fail", "pass", "fail"]);
    expect(await verdictsOn(responsive, [gap(), gap({ side: "below" })])).toEqual(["pass", "fail"]);
  }, 120_000);

  it("diagonal neighbours are couldn't check", async () => {
    expect(await verdictOn(page(".row{position:relative}.panel{position:absolute;width:300px;height:200px}#method{left:320px;top:240px}"))).toBe("gap_not_facing");
  }, 60_000);

  it("a hidden panel is not there, one with no area or under an overlay is no pass, and several that differ are couldn't check", async () => {
    expect(await verdictOn(page(".row{display:flex;gap:16px}.panel{flex:0 0 300px}#method{display:none}"))).toBe("fail");
    expect(await verdictOn(page(".row{display:flex;gap:16px}.panel{flex:0 0 300px}#ingredients{visibility:hidden}"))).toBe("fail");
    expect(await verdictOn(page(".row{display:flex;gap:16px}.panel{flex:0 0 300px}#method{opacity:0}"))).toBe("fail");
    expect(await verdictOn(page(".row{display:flex;gap:16px}#ingredients{flex:0 0 300px}#method{flex:0 0 0;width:0;padding:0;border:0;overflow:hidden}"))).not.toBe("pass");
    expect(await verdictOn(page(".row{display:flex;gap:16px}.panel{flex:0 0 300px}.over{position:fixed;inset:0;background:#fff}", `<div class="row">${INGREDIENTS}${METHOD}</div><div class="over"></div>`))).not.toBe("pass");
    const cards = page(".row{display:flex;align-items:start}.card{width:100px;height:100px}.card+.card{margin-left:4px}", '<div class="row"><div class="card">Start</div><div class="card">Item</div><div class="card" style="margin-left:40px">Item</div></div>');
    // The first Item is 4 px from Start and the second far more: they disagree, so neither stands for the other.
    expect(await verdictOn(cards, { kind: "layout", by: { text: "Item" }, test: { op: "gapAtLeast", side: "rightOf", of: { text: "Start" }, px: 16 } })).toBe("matches_differ");
    expect(await verdictOn(cards, { kind: "layout", by: { text: "Start" }, test: { op: "gapAtLeast", side: "leftOf", of: { text: "Item" }, px: 16 } })).toBe("matches_differ");
  }, 120_000);
});
