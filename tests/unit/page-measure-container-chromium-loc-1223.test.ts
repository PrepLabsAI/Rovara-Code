// LOC: the container locator (`{ containerOf }`) in a real Chromium (skipped where none is installed; the CI linux-runtime job installs one), through the real measure kit in its isolated world and BV1's own judge.
//   1. BV-06's shape: two unnamed <section> panels under their headings. On the old page they are stacked and Ingredients is full width; on the change they sit side by side and the change names them (aria-labelledby).
//      The same checks measure the old panels and the new ones, and BV1's proof rule reads the order and the width Proven.
//   2. Deterministic: a heading with two shown matches is "couldn't check" (`anchor_ambiguous`), never the first; no section that the heading heads is `no_container` (a plain <div> panel inside the page's <article> is NOT
//      read as the article: that would measure the page for the panel); no shown heading is "not there" (a positive fails, `hidden` passes); a header around the heading is passed over for the section; a hidden duplicate does not
//      make a heading ambiguous; a lower heading inside the section is the section's own.
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium, haveChromium } from "../support/chromium-required.js";
import { judgePageMeasureSide } from "../../packages/contracts/src/page-measure-judge.js";
import { DEFAULT_PAGE_MEASURE_POLICY } from "../../packages/contracts/src/page-measure-policy.js";
import { pageMeasureProofOf } from "../../packages/contracts/src/page-measure-proof.js";
import { PageMeasureChecksSchema, PageMeasureRunSchema, pageMeasureAssertionsOf, type PageMeasureCheck, type PageMeasureExpectation, type PageMeasureSide } from "../../packages/contracts/src/page-measures.js";
import { axeCoreSource } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { MEASURE_CONTEXT_OPTIONS, measureVisit, measureVisitsOf, openMeasureWorld, pageMeasureRunOf, type MeasureAnswer } from "../../packages/verifier/src/executor/page-measure.js";

chromiumMustBeInstalledOnCi();

const policy = DEFAULT_PAGE_MEASURE_POLICY;
let browser: Browser | undefined;
let axeSource: string | undefined;
beforeAll(async () => { if (haveChromium) browser = await chromium.launch(); axeSource = await axeCoreSource(); });
afterAll(async () => { await browser?.close(); });

const doc = (body: string, css = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Recipe</title><style>body{margin:0;font-family:sans-serif}article{width:1280px}.panel{box-sizing:border-box;padding:8px}${css}</style></head><body><main><article><h1>Pancakes</h1>${body}</article></main></body></html>`;
const OLD = doc('<section id="ingredients" class="panel"><h2>Ingredients</h2><ul><li>Flour</li></ul></section><section id="method" class="panel"><h2>Method</h2><ol><li>Mix</li></ol></section>');
const NEW = doc(
  '<div class="row"><section id="ingredients" class="panel" aria-labelledby="ingredients-heading"><h2 id="ingredients-heading">Ingredients</h2><ul><li>Flour</li></ul></section><section id="method" class="panel" aria-labelledby="method-heading"><h2 id="method-heading">Method</h2><ol><li>Mix</li></ol></section></div>',
  ".row{display:flex;gap:16px}#ingredients{flex:0 0 35%}#method{flex:1}",
);

const method = { containerOf: { role: "heading", name: "Method", exact: true } } as const;
const ingredients = { containerOf: { role: "heading", name: "Ingredients", exact: true } } as const;
const CHECKS: PageMeasureCheck[] = [
  { id: "pm1", proves: ["1"], route: "/", expect: [{ kind: "layout", by: method, test: { op: "rightOf", of: ingredients } }] },
  { id: "pm2", proves: ["1.2"], route: "/", expect: [{ kind: "layout", by: ingredients, test: { op: "widthAtMost", px: 512 } }] },
  { id: "pm3", proves: ["1.3"], route: "/", expect: [{ kind: "layout", by: method, test: { op: "notCovered" } }, { kind: "fits", inside: [ingredients, method] }] },
];

/** One side: every visit of these checks on this page, through the real kit. */
async function measure(html: string, checks: readonly PageMeasureCheck[]): Promise<MeasureAnswer> {
  const assertions = pageMeasureAssertionsOf(checks);
  const results = new Map<string, { side: PageMeasureSide; canary?: "caught" | "not_caught" | "not_run" }>();
  for (const visit of measureVisitsOf(assertions, "/", policy)) {
    const context = await browser!.newContext({ viewport: { ...visit.viewport! }, ...MEASURE_CONTEXT_OPTIONS });
    try {
      await context.route("http://corpus.invalid/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
      const tab = await context.newPage();
      const load = async () => { await tab.goto("http://corpus.invalid/", { waitUntil: "load" }); };
      await load();
      await measureVisit({ page: tab, world: openMeasureWorld(tab, axeSource), assertions: visit.assertions, viewport: visit.viewport!, policy, canary: true, deadline: Date.now() + 20_000, results, restoreFailed: [], reload: load });
    } finally { await context.close(); }
  }
  return { measures: [...results].map(([id, entry]) => ({ id, viewport: { width: 1280, height: 720 }, side: entry.side, ...(entry.canary === undefined ? {} : { canary: entry.canary }) })) };
}
const judged = (expectation: PageMeasureExpectation, side: PageMeasureSide | undefined): string => {
  if (side === undefined) return "missing";
  const verdict = judgePageMeasureSide(expectation, side, policy);
  return verdict.verdict === "could_not_check" ? `cnc:${verdict.reason}` : verdict.verdict;
};
const sideOf = (answer: MeasureAnswer, id: string) => answer.measures.find((entry) => entry.id === id)?.side;
/** One expectation on one page: BV1's verdict word. */
async function verdictOn(html: string, expectation: PageMeasureExpectation): Promise<string> {
  const check: PageMeasureCheck = { id: "pm1", proves: ["c1"], route: "/", expect: [expectation] };
  expect(PageMeasureChecksSchema.safeParse([check]).success).toBe(true);
  return judged(expectation, sideOf(await measure(html, [check]), "pm1.1"));
}

describe.skipIf(skipWithoutChromium)("1. BV-06: unnamed panels under headings, measured on the old page and the change", () => {
  it("the same checks read the old panels (stacked, full width) and the new ones (side by side, 35%), and the proof reads the order and the width Proven", async () => {
    const before = await measure(OLD, CHECKS);
    const after = await measure(NEW, CHECKS);
    const words = (answer: MeasureAnswer) => pageMeasureAssertionsOf(CHECKS).map((assertion) => judged(assertion.expectation, sideOf(answer, assertion.id)));
    expect(words(before)).toEqual(["fail", "fail", "pass", "pass"]);
    expect(words(after)).toEqual(["pass", "pass", "pass", "pass"]);
    const run = pageMeasureRunOf({ assertions: pageMeasureAssertionsOf(CHECKS), policy, before: [before], after: [after] });
    expect(PageMeasureRunSchema.safeParse(run).success).toBe(true);
    const reviews = (["1", "1.2", "1.3"] as const).flatMap((claimId, index) => Array.from({ length: policy.review.reviewsRequired }, (_, n) => ({ claimId, checkIds: [`pm${String(index + 1)}`], status: "reviewed" as const, verdict: "agrees" as const, reviewerId: `r${String(n)}`, policyId: policy.id })));
    const proof = new Map(pageMeasureProofOf({ checks: CHECKS, claims: [{ claimId: "1", text: "Method right of Ingredients" }, { claimId: "1.2", text: "Ingredients at most 40% of the article" }, { claimId: "1.3", text: "Neither panel is covered and both fit" }], run, reviews, notReviewers: [], policy }).map((verdict) => [verdict.claimId, verdict]));
    expect(proof.get("1")).toMatchObject({ result: "proven" });
    expect(proof.get("1.2")).toMatchObject({ result: "proven" });
    expect(proof.get("1.3")).toMatchObject({ result: "checked_not_proven", reason: "passes_without_change" });
  }, 120_000);

  // Kills: the container resolved to the heading itself (a heading's box is not its panel's: the width check would pass on the old full-width panel).
  it("the box measured is the section's, not the heading's", async () => {
    expect(await verdictOn(OLD, { kind: "layout", by: ingredients, test: { op: "widthAtLeast", px: 1200 } })).toBe("pass");
    expect(await verdictOn(OLD, { kind: "layout", by: ingredients, test: { op: "heightAtLeast", px: 60 } })).toBe("pass");
  }, 60_000);
});

describe.skipIf(skipWithoutChromium)("2. one element or none, never a guess", () => {
  const visible = (by: unknown): PageMeasureExpectation => ({ kind: "visible", by: by as never });

  // Kills: an ambiguous anchor resolved to its first match.
  it("an anchor with two shown matches is couldn't check (anchor_ambiguous); the exact one resolves", async () => {
    const html = doc('<section class="panel"><h2>Method</h2></section><section class="panel"><h2>Methods used</h2></section>');
    expect(await verdictOn(html, visible({ containerOf: { role: "heading", name: "Method" } }))).toBe("cnc:anchor_ambiguous");
    expect(await verdictOn(html, { kind: "layout", by: { containerOf: { role: "heading", name: "Method" } } as never, test: { op: "widthAtMost", px: 2000 } })).toBe("cnc:anchor_ambiguous");
    expect(await verdictOn(html, visible({ containerOf: { role: "heading", name: "Method", exact: true } }))).toBe("pass");
  }, 60_000);

  // Kills: a hidden duplicate counted as a match (the one shown heading is the anchor).
  it("a hidden duplicate does not make the anchor ambiguous", async () => {
    const html = doc('<section class="panel"><h2>Method</h2></section><section class="panel" style="display:none"><h2>Method</h2></section>');
    expect(await verdictOn(html, visible(method))).toBe("pass");
      // Exposed to assistive tech but not shown (a zero-size box): not a match either, so only the shown heading counts.
    const zero = doc('<section class="panel"><h2>Method</h2></section><section style="position:absolute;width:0;height:0;overflow:hidden;padding:0"><h2 style="margin:0">Method</h2></section>');
    expect(await verdictOn(zero, visible(method))).toBe("pass");
  }, 60_000);

  // Kills: a plain <div> panel read as the <article> or <main> around it (the nearest container, but one the heading does not head: the whole page measured for the panel); and no container read as a pass.
  it("a heading that heads no container is couldn't check (no_container), never the article around it, and so is a hidden check on it", async () => {
    const html = doc('<div class="panel"><h2>Method</h2></div><div class="panel"><h2>Ingredients</h2></div>');
    expect(await verdictOn(html, visible(method))).toBe("cnc:no_container");
    expect(await verdictOn(html, { kind: "hidden", by: method })).toBe("cnc:no_container");
    expect(await verdictOn(html, { kind: "fits", inside: [method] })).toBe("cnc:no_container");
  }, 60_000);

  // Kills: a missing anchor read as couldn't check (it is "not there", as for any locator: the honest old-page answer).
  it("no shown anchor is not there: a positive fails, hidden passes", async () => {
    const html = doc('<section class="panel"><h2>Ingredients</h2></section>');
    expect(await verdictOn(html, visible(method))).toBe("fail");
    expect(await verdictOn(html, { kind: "hidden", by: method })).toBe("pass");
  }, 60_000);

  // Kills: a <header> taken as the container (a panel's heading often sits in one; the panel is what is meant).
  it("a header around the heading is passed over for the section; a landmark role counts as a container", async () => {
    const html = doc('<section class="panel" style="width:300px"><header><h2>Method</h2></header><p>Mix</p><h3>Step one</h3></section><div role="region" aria-label="Notes" style="width:200px"><h3>Tips</h3></div>');
    expect(await verdictOn(html, { kind: "layout", by: method, test: { op: "widthAtMost", px: 300 } })).toBe("pass");
    expect(await verdictOn(html, { kind: "layout", by: method, test: { op: "heightAtLeast", px: 50 } })).toBe("pass");
    expect(await verdictOn(html, { kind: "layout", by: { containerOf: { role: "heading", name: "Tips" } }, test: { op: "widthAtMost", px: 200 } })).toBe("pass");
  }, 60_000);

  // Kills: a section that two headings of the same level share read as either one's (which panel is meant is not known).
  it("a section with another heading of the same level is not this heading's: no_container", async () => {
    const html = doc('<section class="panel"><h2>Method</h2><p>Mix</p><h2>Tips</h2></section>');
    expect(await verdictOn(html, visible(method))).toBe("cnc:no_container");
    // A role="heading" with its aria-level counts as a heading of that level.
    const aria = doc('<section class="panel"><div role="heading" aria-level="3">Method</div><div role="heading" aria-level="4">Step</div></section>');
    expect(await verdictOn(aria, visible({ containerOf: { role: "heading", name: "Method", exact: true } }))).toBe("pass");
  }, 60_000);

  // Kills: the kit's fault left set after a later lookup that resolved (a stale reason on another check).
  it("the kit's fault is the last lookup's, and clears when one resolves", async () => {
    const context = await browser!.newContext({ ...MEASURE_CONTEXT_OPTIONS });
    try {
      await context.route("http://corpus.invalid/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: doc('<div><h2>Alone</h2></div><section><h2>Method</h2></section>') }));
      const tab = await context.newPage();
      await tab.goto("http://corpus.invalid/", { waitUntil: "load" });
      const world = openMeasureWorld(tab, axeSource);
      expect(await world.call("read", { by: { containerOf: { role: "heading", name: "Alone" } }, uncovered: false, opacity: true })).toEqual({ found: false });
      expect(await world.call("fault")).toBe("no_container");
      expect(await world.call("read", { by: method, uncovered: false, opacity: true })).toMatchObject({ found: true });
      expect(await world.call("fault")).toBeUndefined();
    } finally { await context.close(); }
  }, 60_000);

  // Kills (LOC review): a focus trap's dialog, named by a container locator that cannot be resolved after Escape (its heading now has two shown matches), read as "the dialog closed" (escapeClosed true, a false pass).
  it("a focus trap whose dialog locator cannot be resolved at the end is lost (couldn't check), never closed", async () => {
    const context = await browser!.newContext({ ...MEASURE_CONTEXT_OPTIONS });
    try {
      await context.route("http://corpus.invalid/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: doc('<button>Open</button><div role="dialog" aria-label="Settings"><h2>Settings</h2><button>OK</button></div>') }));
      const tab = await context.newPage();
      await tab.goto("http://corpus.invalid/", { waitUntil: "load" });
      const world = openMeasureWorld(tab, axeSource);
      const dialog = { containerOf: { role: "heading", name: "Settings", exact: true } } as const;
      expect(await world.call("trapBegin", dialog, { role: "button", name: "Open", exact: true })).toMatchObject({ found: true, dialogs: 1, openers: 1 });
      expect(await world.call("trapEnd", dialog)).toMatchObject({ dialogShown: true, lost: false });
      await tab.evaluate('document.querySelector("article").insertAdjacentHTML("beforeend", "<section><h2>Settings</h2></section>")');
      expect(await world.call("trapEnd", dialog)).toEqual({ dialogShown: false, onOpener: false, lost: true });
    } finally { await context.close(); }
  }, 60_000);
});
