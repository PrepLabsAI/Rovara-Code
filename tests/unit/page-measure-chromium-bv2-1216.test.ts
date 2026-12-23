// BV2 on BV1's contract: the measured kinds in a real Chromium (skipped where none is installed; the CI linux-runtime job installs one). Every verdict here is BV1's judge recomputing it from the reads the executor sent
// (`judgePageMeasureSide`), never the executor's word. Parts:
//   1. The truth corpus: small pages with a known answer per assertion, including the traps of section 7 and V1 (a styled hidden twin, a covered element, an `oklch()` colour, a gradient under text, a sibling's background,
//      a page that moves, an animation, overflow at a phone width, an overflow the page clips), plus the kinds BV1 added (visible, hidden and text as measures, selected, sizes, more style properties, custom widths, typed
//      steps, focus trap). The whole corpus runs 5 times at once, and no verdict may flip (V4).
//   2. A hostile page that overrides getComputedStyle, getBoundingClientRect, elementFromPoint, elementsFromPoint and plants a fake window.axe: the isolated world reads the truth.
//   3. W6 end to end, old and new code in the same run: rung 2's letter-case checks through `runBrowserEvidence`, and the measure checks through the real driver on both sides, judged by BV1's proof rule.
//   4. The driver: measure visits never record or photograph and keep the picture's context as it was; a measure visit that runs out of time leaves rung 2's verdicts alone; a canary whose restore does not check out says so.
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContextOptions } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromiumMustBeInstalledOnCi, haveChromium, skipWithoutChromium } from "../support/chromium-required.js";
import { BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS } from "../../packages/contracts/src/browser-evidence.js";
import type { PageAssertion } from "../../packages/contracts/src/page-checks.js";
import { judgePageMeasureSide } from "../../packages/contracts/src/page-measure-judge.js";
import { DEFAULT_PAGE_MEASURE_POLICY } from "../../packages/contracts/src/page-measure-policy.js";
import { pageMeasureProofOf } from "../../packages/contracts/src/page-measure-proof.js";
import { PageMeasureChecksSchema, PageMeasureRunSchema, pageMeasureAssertionsOf, type PageMeasureAssertion, type PageMeasureCheck, type PageMeasureExpectation, type PageMeasureStep, type PageViewportRef } from "../../packages/contracts/src/page-measures.js";
import { ASSERTION_MIN_SETTLE_MS, evaluatePageAssertions } from "../../packages/verifier/src/executor/browser-evidence-assertions.js";
import { runBrowserEvidence } from "../../packages/verifier/src/executor/browser-evidence.js";
import { axeCoreSource, createChromiumEvidenceDriver, startProjectApp, type ChromiumCaptureAnswer, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { MEASURE_CONTEXT_OPTIONS, measureVisit, measureVisitsOf, openMeasureWorld, pageMeasureRunOf, type CanaryResult } from "../../packages/verifier/src/executor/page-measure.js";
import type { PageMeasureSide } from "../../packages/contracts/src/page-measures.js";

chromiumMustBeInstalledOnCi();

const policy = DEFAULT_PAGE_MEASURE_POLICY;
let browser: Browser | undefined;
let axeSource: string | undefined;
beforeAll(async () => { if (haveChromium) browser = await chromium.launch(); axeSource = await axeCoreSource(); });
afterAll(async () => { await browser?.close(); });

/** BV1's judgement of a side, as one word: pass, fail, or `cnc:<reason>`. */
const judged = (expectation: PageMeasureExpectation, side: PageMeasureSide | undefined): string => {
  if (side === undefined) return "missing";
  const verdict = judgePageMeasureSide(expectation, side, policy);
  return verdict.verdict === "could_not_check" ? `cnc:${verdict.reason}` : verdict.verdict;
};

type Row = { expect: PageMeasureExpectation; answer: string; canary?: CanaryResult; reads?: unknown };
type MeasureCase = { name: string; html: string; viewport?: PageViewportRef; steps?: PageMeasureStep[]; rows: Row[] };
type RungTwoCase = { name: string; html: string; rows: Array<{ assertion: PageAssertion; answer: string }> };

/** A page with a word no reading may carry out (V6: no page text in any output). */
const SECRET = "Zebracorn";
const page = (body: string, head = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${SECRET} page</title><style>body{margin:0;padding:8px;font-family:sans-serif}${head}</style></head><body><main>${body}<p>${SECRET}</p></main></body></html>`;
const badge = { text: "shipped" } as const;
const GREEN = "#16a34a";
const green = { hex: GREEN } as const;

// ---- rung 2 (unchanged path, typed letter case)

const TRAP = { kind: "focusTrap", dialog: { role: "dialog", name: "Edit order" }, opener: { role: "button", name: "Edit" }, tabs: 3 } as const;

const RUNG_TWO: RungTwoCase[] = [
  {
    name: "W6: plain lower-case text", html: page('<span class="b">shipped</span>'),
    rows: [
      // Today's default (any case) is what let W6's check pass on the old code; it stays the default, and is now one explicit choice of three.
      { assertion: { id: "pc1.1", route: "/", kind: "visible", by: { text: "SHIPPED" } }, answer: "pass" },
      { assertion: { id: "pc1.2", route: "/", kind: "visible", by: { text: "SHIPPED", caseSensitive: true } }, answer: "fail" },
      { assertion: { id: "pc1.3", route: "/", kind: "visible", by: { text: "SHIPPED", exact: true } }, answer: "fail" },
    ],
  },
  {
    name: "W6: capitals by CSS text-transform count as rendered capitals", html: page('<span style="text-transform:uppercase">shipped</span>'),
    rows: [
      { assertion: { id: "pc1.1", route: "/", kind: "visible", by: { text: "SHIPPED", caseSensitive: true } }, answer: "pass" },
      { assertion: { id: "pc1.2", route: "/", kind: "visible", by: { text: "SHIPPED", exact: true } }, answer: "pass" },
    ],
  },
  {
    name: "letter case: a part versus the whole; a role's accessible name", html: page("<p>Shipped on Monday</p><button>Save Draft</button>"),
    rows: [
      { assertion: { id: "pc1.1", route: "/", kind: "visible", by: { text: "Shipped", caseSensitive: true } }, answer: "pass" },
      { assertion: { id: "pc1.2", route: "/", kind: "visible", by: { text: "Shipped", exact: true } }, answer: "fail" },
      { assertion: { id: "pc1.3", route: "/", kind: "visible", by: { role: "button", name: "save draft", caseSensitive: true } }, answer: "fail" },
      { assertion: { id: "pc1.4", route: "/", kind: "visible", by: { role: "button", name: "Save Draft", caseSensitive: true } }, answer: "pass" },
      { assertion: { id: "pc1.5", route: "/", kind: "visible", by: { role: "button", name: "Save", exact: true } }, answer: "fail" },
    ],
  },
];

// ---- the measure corpus (BV2's 22 pages first, on BV1's shapes; then the kinds BV1 added)

const style = (by: PageMeasureExpectation & { kind: "style" }): PageMeasureExpectation => by;
const CORPUS: MeasureCase[] = [
  {
    name: "W6: plain lower-case text", html: page('<span class="b">shipped</span>'),
    rows: [
      { expect: { kind: "visible", by: { text: "SHIPPED" } }, answer: "pass" },
      { expect: { kind: "visible", by: { text: "SHIPPED", caseSensitive: true } }, answer: "fail", reads: [{ type: "absent", what: "element" }, { type: "absent", what: "element" }] },
      { expect: { kind: "visible", by: { text: "SHIPPED", exact: true } }, answer: "fail" },
    ],
  },
  {
    name: "W6: capitals by CSS text-transform count as rendered capitals", html: page('<span style="text-transform:uppercase">shipped</span>'),
    rows: [
      { expect: { kind: "visible", by: { text: "SHIPPED", caseSensitive: true } }, answer: "pass" },
      { expect: { kind: "visible", by: { text: "SHIPPED", exact: true } }, answer: "pass" },
      { expect: style({ kind: "style", by: { text: "SHIPPED", exact: true }, property: "text-transform", test: { op: "equalsKeyword", keyword: "uppercase" } }), answer: "pass", canary: "caught", reads: [{ type: "keyword", value: "uppercase" }, { type: "keyword", value: "uppercase" }] },
    ],
  },
  {
    name: "letter case: a part versus the whole; a role's accessible name", html: page("<p>Shipped on Monday</p><button>Save Draft</button>"),
    rows: [
      { expect: { kind: "visible", by: { text: "Shipped", caseSensitive: true } }, answer: "pass" },
      { expect: { kind: "visible", by: { text: "Shipped", exact: true } }, answer: "fail" },
      { expect: { kind: "visible", by: { role: "button", name: "save draft", caseSensitive: true } }, answer: "fail" },
      { expect: { kind: "visible", by: { role: "button", name: "Save Draft", caseSensitive: true } }, answer: "pass" },
      { expect: { kind: "visible", by: { role: "button", name: "Save", exact: true } }, answer: "fail" },
    ],
  },
  {
    name: "colour: oklch, a named colour, the wrong hue", html: page('<span style="background-color:oklch(62.7% 0.194 149.214)">shipped</span><span style="color:green">late</span><span style="background-color:#dc2626">cancelled</span>'),
    rows: [
      { expect: style({ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: green } }), answer: "pass", canary: "caught" },
      { expect: style({ kind: "style", by: { text: "late" }, property: "color", test: { op: "colourIs", colour: { hex: "#008000" } } }), answer: "pass", reads: [{ type: "colour", colour: { r: 0, g: 128, b: 0, alpha: 1 } }, { type: "colour", colour: { r: 0, g: 128, b: 0, alpha: 1 } }] },
      { expect: style({ kind: "style", by: { text: "cancelled" }, property: "background-color", test: { op: "colourIs", colour: green } }), answer: "fail" },
      { expect: style({ kind: "style", by: badge, property: "background-color", test: { op: "colourDiffersFrom", from: { text: "cancelled" } } }), answer: "pass", canary: "caught" },
      { expect: style({ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: { family: "green" } } }), answer: "pass", canary: "caught" },
    ],
  },
  {
    name: "a styled hidden twin never stands in for the visible element", html: page(`<span style="display:none;background-color:${GREEN}">shipped</span><span style="opacity:0;background-color:${GREEN}">shipped</span><span style="background-color:#e5e7eb">shipped</span>`),
    rows: [{ expect: style({ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: green } }), answer: "fail" }],
  },
  {
    name: "a covered element is not shown: style and hit test fail", html: page(`<span style="background-color:${GREEN}">shipped</span><div style="position:fixed;inset:0;background:#fff"></div>`),
    rows: [
      { expect: style({ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: green } }), answer: "fail" },
      { expect: { kind: "layout", by: badge, test: { op: "notCovered" } }, answer: "fail" },
    ],
  },
  {
    name: "an uncovered element passes the hit test", html: page(`<span style="background-color:${GREEN}">shipped</span>`),
    rows: [{ expect: { kind: "layout", by: badge, test: { op: "notCovered" } }, answer: "pass" }],
  },
  {
    name: "matches that disagree are could-not-check", html: page(`<span style="background-color:${GREEN}">shipped</span> <span style="background-color:#dc2626">shipped</span>`),
    rows: [{ expect: style({ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: green } }), answer: "cnc:matches_differ" }],
  },
  {
    name: "contrast: black on white, #777 on white, a gradient, a sibling's background", html: page(`<p>Plain words</p><p style="color:#777">Grey words</p><p style="background:linear-gradient(#000,#fff)">Gradient words</p>
      <div style="position:relative;padding:4px"><div style="position:absolute;inset:0;background:#000"></div><span style="position:relative;color:#fff">Stacked words</span></div>`),
    rows: [
      { expect: { kind: "accessible", test: { op: "contrastAtLeast", by: { text: "Plain words" }, ratio: 4.5 } }, answer: "pass" },
      { expect: { kind: "accessible", test: { op: "contrastAtLeast", by: { text: "Grey words" }, ratio: 4.5 } }, answer: "fail" },
      { expect: { kind: "accessible", test: { op: "contrastAtLeast", by: { text: "Gradient words" }, ratio: 4.5 } }, answer: "cnc:no_single_colour" },
      { expect: { kind: "accessible", test: { op: "contrastAtLeast", by: { text: "Stacked words" }, ratio: 7 } }, answer: "pass" },
    ],
  },
  {
    name: "layout: a panel on the right of a table", html: page('<div style="display:flex;gap:16px"><table aria-label="Orders" style="width:700px"><tr><td>Order 7</td></tr></table><aside aria-label="Details" style="width:300px">Details</aside></div>'),
    rows: [
      { expect: { kind: "layout", by: { role: "complementary", name: "Details" }, test: { op: "rightOf", of: { role: "table", name: "Orders" } } }, answer: "pass" },
      { expect: { kind: "layout", by: { role: "complementary", name: "Details" }, test: { op: "leftOf", of: { role: "table", name: "Orders" } } }, answer: "fail" },
      { expect: { kind: "layout", by: { role: "complementary", name: "Details" }, test: { op: "inViewportHalf", half: "right" } }, answer: "pass" },
      { expect: { kind: "layout", by: { role: "complementary", name: "Details" }, test: { op: "alignedWith", of: { role: "table", name: "Orders" }, edge: "top" } }, answer: "pass" },
      { expect: { kind: "layout", by: { role: "complementary", name: "Details" }, test: { op: "widthAtMost", px: 300 } }, answer: "pass" },
    ],
  },
  {
    name: "fits: a table wider than a phone", viewport: { preset: "phone" }, html: page('<table style="width:600px"><tr><td>Order 7</td><td>Last column</td></tr></table>'),
    // 8 px body padding + a 600 px table: the scroll width stops at the overflowing box.
    rows: [{ expect: { kind: "fits" }, answer: "fail", reads: [{ type: "overflow", scrollWidth: 608, clientWidth: 375, inside: [] }, { type: "overflow", scrollWidth: 608, clientWidth: 375, inside: [] }] }],
  },
  {
    name: "fits: a table that fits a phone, with the canary caught", viewport: { preset: "phone" }, html: page('<table style="width:100%"><tr><td>Order 7</td><td>Last column</td></tr></table>'),
    rows: [{ expect: { kind: "fits", inside: [{ text: "Last column" }] }, answer: "pass", canary: "caught" }],
  },
  {
    name: "fits: the canary's wide element is not shrunk by a flex body", viewport: { preset: "phone" }, html: page("<p>Short words</p>", "body{display:flex}"),
    rows: [{ expect: { kind: "fits" }, answer: "pass", canary: "caught" }],
  },
  // FX3 item 2: a locator that names one element per table row ("every row's Edit and Delete buttons fit") is judged on EVERY match; the one that fits least stands for all.
  {
    name: "fits: every row's Edit button inside a phone screen reads pass", viewport: { preset: "phone" },
    html: page(`<table style="width:100%">${Array.from({ length: 4 }, (_, index) => `<tr><td>Order ${String(index)}</td><td><button>Edit</button> <button>Delete</button></td></tr>`).join("")}</table>`),
    rows: [{ expect: { kind: "fits", inside: [{ role: "button", name: "Edit" }, { role: "button", name: "Delete" }] }, answer: "pass" }],
  },
  {
    name: "fits: one row's Edit button off the screen reads fail, whichever row it is", viewport: { preset: "phone" },
    html: page(`<table style="width:100%">${Array.from({ length: 4 }, (_, index) => `<tr><td>Order ${String(index)}</td><td><button style="${index === 2 ? "margin-left:400px" : ""}">Edit</button></td></tr>`).join("")}</table>`),
    rows: [{ expect: { kind: "fits", inside: [{ role: "button", name: "Edit" }] }, answer: "fail" }],
  },
  {
    name: "fits: more matches than the kit reads is never a pass", viewport: { preset: "phone" },
    html: page(`<ul style="margin:0;padding:0">${Array.from({ length: 60 }, () => '<li style="list-style:none"><button>Edit</button></li>').join("")}</ul>`),
    rows: [{ expect: { kind: "fits", inside: [{ role: "button", name: "Edit" }] }, answer: "cnc:matches_differ" }],
  },
  {
    name: "fits: a page that clips its overflow cuts the last column off", viewport: { preset: "phone" }, html: page('<div style="overflow:hidden"><table style="width:600px"><tr><td>Order 7</td><td style="width:200px">Last column</td></tr></table></div>'),
    rows: [{ expect: { kind: "fits", inside: [{ text: "Last column" }] }, answer: "fail" }],
  },
  {
    name: "fits: a body with overflow-x hidden is still a scroll container: its overflow is measured and fails", viewport: { preset: "phone" }, html: page('<table style="width:600px"><tr><td>Order 7</td></tr></table>', "html,body{overflow-x:hidden}"),
    rows: [{ expect: { kind: "fits" }, answer: "fail" }],
  },
  {
    name: "fits: a page that clips (overflow-x clip) still shows the cut in the body's scroll width: it fails", viewport: { preset: "phone" },
    html: page('<table style="width:600px"><tr><td>Order 7</td></tr></table>', "html,body{overflow-x:clip}"),
    rows: [{ expect: { kind: "fits" }, answer: "fail" }],
  },
  {
    name: "state: expanded, checked, disabled, focused, an open dialog", html: page(`<button aria-expanded="true">Menu</button><input type="checkbox" checked aria-label="Agree"><button disabled>Pay</button>
      <input id="q" aria-label="Search"><div role="dialog" aria-label="Edit order">Edit</div><script>document.getElementById("q").focus()</script>`),
    rows: [
      { expect: { kind: "state", test: { op: "expanded", by: { role: "button", name: "Menu" }, value: true } }, answer: "pass", reads: [{ type: "flag", value: true }, { type: "flag", value: true }] },
      { expect: { kind: "state", test: { op: "checked", by: { role: "checkbox", name: "Agree" }, value: true } }, answer: "pass" },
      { expect: { kind: "state", test: { op: "disabled", by: { role: "button", name: "Pay" }, value: true } }, answer: "pass" },
      { expect: { kind: "state", test: { op: "disabled", by: { role: "button", name: "Pay" }, value: false } }, answer: "fail" },
      { expect: { kind: "state", test: { op: "focused", by: { role: "textbox", name: "Search" }, value: true } }, answer: "pass" },
      { expect: { kind: "state", test: { op: "focused", by: { role: "button", name: "Menu" }, value: true } }, answer: "fail" },
      { expect: { kind: "visible", by: { role: "dialog", name: "Edit order" } }, answer: "pass" },
    ],
  },
  {
    name: "accessible: name, role, target size", html: page('<button aria-label="Close" style="width:40px;height:40px">x</button><div role="button" tabindex="0">Go</div><button style="width:16px;height:16px;padding:0">i</button>'),
    rows: [
      { expect: { kind: "accessible", test: { op: "hasName", by: { role: "button", name: "Close" }, name: "Close" } }, answer: "pass" },
      { expect: { kind: "accessible", test: { op: "hasName", by: { role: "button", name: "Close" }, name: "close" } }, answer: "fail" },
      { expect: { kind: "accessible", test: { op: "hasRole", by: { text: "Go", exact: true }, role: "button" } }, answer: "pass" },
      { expect: { kind: "accessible", test: { op: "hasRole", by: { text: "Go", exact: true }, role: "link" } }, answer: "fail" },
      { expect: { kind: "accessible", test: { op: "targetAtLeast", by: { role: "button", name: "Close" }, px: 24 } }, answer: "pass" },
      { expect: { kind: "accessible", test: { op: "targetAtLeast", by: { role: "button", name: "i", exact: true }, px: 24 } }, answer: "fail" },
    ],
  },
  {
    name: "axe-core: a nameless button fails button-name; a rule with nothing to apply to proves nothing", html: page('<button style="width:30px;height:30px"></button>'),
    rows: [
      { expect: { kind: "accessible", test: { op: "axeRulePasses", rule: "button-name" } }, answer: "fail", reads: [{ type: "axe", violations: 1, incomplete: 0 }, { type: "axe", violations: 1, incomplete: 0 }] },
      { expect: { kind: "accessible", test: { op: "axeRulePasses", rule: "image-alt" } }, answer: "cnc:not_run" },
    ],
  },
  {
    name: "axe-core: a named button passes button-name", html: page("<button>Export</button>"),
    rows: [{ expect: { kind: "accessible", test: { op: "axeRulePasses", rule: "button-name", within: { role: "button", name: "Export" } } }, answer: "pass" }],
  },
  {
    name: "a page that keeps moving is never read: the stable-read rule", html: page('<div id="bar" style="height:10px;background:#000;width:10px">Bar</div><script>const bar=document.getElementById("bar");(function grow(){bar.style.width=(10+(performance.now()/5)%300)+"px";requestAnimationFrame(grow)})()</script>'),
    rows: [{ expect: { kind: "layout", by: { text: "Bar" }, test: { op: "widthAtMost", px: 400 } }, answer: "cnc:unstable_read" }],
  },
  {
    name: "animations are put at their end: a 10 s fade to green reads green; an endless spinner elsewhere does not stop the read", html: page('<span class="fade">shipped</span><span class="spin">o</span>',
      `@keyframes fade{from{background-color:#dc2626}to{background-color:${GREEN}}}.fade{animation:fade 10s forwards}@keyframes spin{to{transform:rotate(360deg)}}.spin{display:inline-block;animation:spin 1s linear infinite}`),
    rows: [{ expect: style({ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: green } }), answer: "pass" }],
  },
  // ---- the kinds BV1 has that BV2 lacked
  {
    name: "visible, hidden and text as measures", html: page('<p>Order 7</p><p style="display:none">Refund pending</p><p style="text-transform:uppercase">late fee</p>'),
    rows: [
      { expect: { kind: "text", by: { text: "Order" }, equals: "Order 7" }, answer: "pass" },
      { expect: { kind: "text", by: { text: "Order" }, equals: "order 7" }, answer: "fail" },
      { expect: { kind: "text", by: { text: "late fee" }, equals: "LATE FEE" }, answer: "pass" },
      { expect: { kind: "hidden", by: { text: "Refund pending" } }, answer: "pass" },
      { expect: { kind: "hidden", by: { text: "Order 7" } }, answer: "fail" },
      { expect: { kind: "text", by: { text: "Missing words" }, equals: "Missing words" }, answer: "fail" },
    ],
  },
  {
    name: "state: selected", html: page('<div role="tablist"><button role="tab" aria-selected="true">One</button><button role="tab" aria-selected="false">Two</button></div><select aria-label="Size"><option>Small</option><option selected>Large</option></select>'),
    rows: [
      { expect: { kind: "state", test: { op: "selected", by: { role: "tab", name: "One" }, value: true } }, answer: "pass" },
      { expect: { kind: "state", test: { op: "selected", by: { role: "tab", name: "Two" }, value: true } }, answer: "fail" },
      { expect: { kind: "state", test: { op: "selected", by: { role: "tab", name: "Two" }, value: false } }, answer: "pass" },
    ],
  },
  {
    name: "sizes: width and height, at least and at most; an empty box never passes an at-most", html: page('<button style="width:120px;height:44px;padding:0;border:0">Wide</button><span id="z" style="display:inline-block;width:0;height:0"></span>'),
    rows: [
      { expect: { kind: "layout", by: { role: "button", name: "Wide" }, test: { op: "widthAtLeast", px: 100 } }, answer: "pass" },
      { expect: { kind: "layout", by: { role: "button", name: "Wide" }, test: { op: "widthAtLeast", px: 200 } }, answer: "fail" },
      { expect: { kind: "layout", by: { role: "button", name: "Wide" }, test: { op: "heightAtLeast", px: 44 } }, answer: "pass" },
      { expect: { kind: "layout", by: { role: "button", name: "Wide" }, test: { op: "heightAtMost", px: 40 } }, answer: "fail" },
      { expect: { kind: "layout", by: { role: "button", name: "Wide" }, test: { op: "heightAtMost", px: 48 } }, answer: "pass" },
    ],
  },
  {
    name: "more style properties: weight, size, opacity, borders, radius, italics, underline, cursor, display, outline", html: page(`<a href="/x" style="font-weight:700;font-size:16px;opacity:0.9;border-top:2px solid #dc2626;border-left:3px solid ${GREEN};border-top-left-radius:6px;font-style:italic;text-decoration:underline;cursor:pointer;display:inline-flex;outline:1px solid #2563eb">Pay now</a>`),
    rows: [
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "font-weight", test: { op: "atLeast", value: 600 } }), answer: "pass", canary: "caught", reads: [{ type: "number", value: 700 }, { type: "number", value: 700 }] },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "font-size", test: { op: "atMost", value: 14 } }), answer: "fail" },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "opacity", test: { op: "atLeast", value: 0.8 } }), answer: "pass", canary: "caught" },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "border-top-width", test: { op: "atLeast", value: 2 } }), answer: "pass" },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "border-top-color", test: { op: "colourIs", colour: { family: "red" } } }), answer: "pass" },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "border-left-color", test: { op: "colourIs", colour: green } }), answer: "pass" },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "border-top-left-radius", test: { op: "atLeast", value: 6 } }), answer: "pass" },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "font-style", test: { op: "equalsKeyword", keyword: "italic" } }), answer: "pass", canary: "caught" },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "text-decoration-line", test: { op: "equalsKeyword", keyword: "underline" } }), answer: "pass" },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "cursor", test: { op: "equalsKeyword", keyword: "pointer" } }), answer: "pass" },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "display", test: { op: "equalsKeyword", keyword: "inline-flex" } }), answer: "pass" },
      { expect: style({ kind: "style", by: { text: "Pay now" }, property: "outline-color", test: { op: "colourIs", colour: { family: "blue" } } }), answer: "pass" },
    ],
  },
  {
    name: "transparency: a transparent background is not the colour (BV1: transparent fails); a half-transparent one is could-not-check", html: page('<span>plain</span><span style="background-color:rgba(22,163,74,0.5)">faded</span>'),
    rows: [
      { expect: style({ kind: "style", by: { text: "plain" }, property: "background-color", test: { op: "colourIs", colour: green } }), answer: "fail", reads: [{ type: "colour", colour: { r: 0, g: 0, b: 0, alpha: 0 } }, { type: "colour", colour: { r: 0, g: 0, b: 0, alpha: 0 } }] },
      { expect: style({ kind: "style", by: { text: "faded" }, property: "background-color", test: { op: "colourIs", colour: green } }), answer: "cnc:not_opaque" },
    ],
  },
  {
    name: "a custom width a requirement names (414 px)", viewport: { width: 414 }, html: page('<table style="width:390px"><tr><td>Order 7</td></tr></table>'),
    rows: [{ expect: { kind: "fits", inside: [{ text: "Order 7" }] }, answer: "pass", canary: "caught" }],
  },
  {
    name: "typed steps: click opens a dialog, a hover shows a tip, a fill types into a box, a key press moves focus",
    steps: [{ do: "click", target: { role: "button", name: "Open details" } }, { do: "hover", target: { text: "Help" } }, { do: "fill", target: { role: "textbox", name: "Note" }, value: "Ready" }, { do: "press", key: "Tab" }],
    html: page(`<button onclick="document.getElementById('d').hidden=false">Open details</button><div role="dialog" aria-label="Details" id="d" hidden>Details</div>
      <span id="h" onmouseover="document.getElementById('t').hidden=false">Help</span><span id="t" hidden>Tip shown</span><input aria-label="Note"><button>After note</button>`),
    rows: [
      { expect: { kind: "visible", by: { role: "dialog", name: "Details" } }, answer: "pass" },
      { expect: { kind: "visible", by: { text: "Tip shown" } }, answer: "pass" },
      { expect: { kind: "text", by: { role: "textbox", name: "Note" }, equals: "Ready" }, answer: "pass" },
      { expect: { kind: "state", test: { op: "focused", by: { role: "button", name: "After note" }, value: true } }, answer: "pass" },
    ],
  },
  {
    name: "typed steps: a step whose target is not there is a failure for a positive check", steps: [{ do: "click", target: { role: "button", name: "Not here" } }], html: page("<p>Nothing to click</p>"),
    rows: [{ expect: { kind: "visible", by: { text: "Nothing to click" } }, answer: "fail", reads: [{ type: "absent", what: "step_target" }, { type: "absent", what: "step_target" }] }],
  },
  {
    name: "focus trap: a dialog that keeps focus, closes on Escape and gives focus back", steps: [{ do: "click", target: { role: "button", name: "Edit" } }],
    html: page(`<button id="o">Edit</button><div role="dialog" aria-label="Edit order" id="d" hidden><button id="a">Save</button><button id="b">Cancel</button></div><script>
      const d=document.getElementById("d"),o=document.getElementById("o"),a=document.getElementById("a"),b=document.getElementById("b");
      o.onclick=()=>{d.hidden=false;a.focus()};
      d.addEventListener("keydown",(e)=>{if(e.key==="Escape"){d.hidden=true;o.focus()}if(e.key==="Tab"){e.preventDefault();(document.activeElement===a?b:a).focus()}});</script>`),
    rows: [{ expect: { kind: "focusTrap", dialog: { role: "dialog", name: "Edit order" }, opener: { role: "button", name: "Edit" }, tabs: 3 }, answer: "pass", reads: [{ type: "focusTrap", stayedInside: true, wrapped: true, escapeClosed: true, focusReturned: true }, { type: "focusTrap", stayedInside: true, wrapped: true, escapeClosed: true, focusReturned: true }] }],
  },
  {
    name: "focus trap: a dialog that lets focus out fails", steps: [{ do: "click", target: { role: "button", name: "Edit" } }],
    html: page(`<button id="o">Edit</button><div role="dialog" aria-label="Edit order" id="d" hidden><button id="a">Save</button></div><button>Outside</button><script>
      document.getElementById("o").onclick=()=>{document.getElementById("d").hidden=false;document.getElementById("a").focus()};</script>`),
    rows: [{ expect: { kind: "focusTrap", dialog: { role: "dialog", name: "Edit order" }, opener: { role: "button", name: "Edit" }, tabs: 3 }, answer: "fail" }],
  },
  // FX3 item 3 (beta 12-22, BV-14 row 5): a modal that makes the page behind it inert (or aria-hidden) takes its opener out of the accessibility tree, so the opener was never found after the dialog opened and a CORRECT trap read "absent", judged Failed.
  // The opener is now found before the steps run. A correct modal passes however it hides the page; a broken trap still fails; no opener never fails; no dialog after the steps is still the old code's honest failure.
  {
    name: "focus trap FX3: a modal that makes the page behind it inert passes", steps: [{ do: "click", target: { role: "button", name: "Edit" } }],
    html: page(`<div id="app"><button id="o">Edit</button></div><div role="dialog" aria-label="Edit order" id="d" hidden><button id="a">Save</button><button id="b">Cancel</button></div><script>
      const app=document.getElementById("app"),d=document.getElementById("d"),o=document.getElementById("o"),a=document.getElementById("a"),b=document.getElementById("b");
      o.onclick=()=>{app.inert=true;d.hidden=false;a.focus()};
      d.addEventListener("keydown",(e)=>{if(e.key==="Escape"){d.hidden=true;app.inert=false;o.focus()}if(e.key==="Tab"){e.preventDefault();(document.activeElement===a?b:a).focus()}});</script>`),
    rows: [{ expect: TRAP, answer: "pass" }],
  },
  {
    name: "focus trap FX3: a modal that hides the page behind it with aria-hidden passes", steps: [{ do: "click", target: { role: "button", name: "Edit" } }],
    html: page(`<div id="app"><button id="o">Edit</button></div><div role="dialog" aria-label="Edit order" id="d" hidden><button id="a">Save</button><button id="b">Cancel</button></div><script>
      const app=document.getElementById("app"),d=document.getElementById("d"),o=document.getElementById("o"),a=document.getElementById("a"),b=document.getElementById("b");
      o.onclick=()=>{app.setAttribute("aria-hidden","true");d.hidden=false;a.focus()};
      d.addEventListener("keydown",(e)=>{if(e.key==="Escape"){d.hidden=true;app.removeAttribute("aria-hidden");o.focus()}if(e.key==="Tab"){e.preventDefault();(document.activeElement===a?b:a).focus()}});</script>`),
    rows: [{ expect: TRAP, answer: "pass" }],
  },
  {
    name: "focus trap FX3: a native dialog opened with showModal passes", steps: [{ do: "click", target: { role: "button", name: "Edit" } }],
    html: page(`<button id="o">Edit</button><dialog aria-label="Edit order" id="d"><button id="a">Save</button><button id="b">Cancel</button></dialog><script>
      document.getElementById("o").onclick=()=>document.getElementById("d").showModal();</script>`),
    rows: [{ expect: TRAP, answer: "pass" }],
  },
  {
    name: "focus trap FX3: an inert page behind a dialog that lets focus out still fails", steps: [{ do: "click", target: { role: "button", name: "Edit" } }],
    html: page(`<div id="app"><button id="o">Edit</button></div><div role="dialog" aria-label="Edit order" id="d" hidden><button id="a">Save</button></div><button>Outside</button><script>
      document.getElementById("o").onclick=()=>{document.getElementById("app").inert=true;document.getElementById("d").hidden=false;document.getElementById("a").focus()};</script>`),
    rows: [{ expect: TRAP, answer: "fail" }],
  },
  // Review FX3 (2322): the browser-interface allowance is for a MODAL native dialog only. A native dialog opened with show() (not modal) leaves the page reachable: Tab past its last control lands on the page, which still fails.
  {
    name: "focus trap FX3: a native dialog opened with show(), not modal, that lets focus out still fails", steps: [{ do: "click", target: { role: "button", name: "Edit" } }],
    html: page(`<button id="o">Edit</button><dialog aria-label="Edit order" id="d"><button id="a">Save</button></dialog><button>Outside</button><script>
      document.getElementById("o").onclick=()=>{document.getElementById("d").show();document.getElementById("a").focus()};</script>`),
    rows: [{ expect: TRAP, answer: "fail" }],
  },
  {
    name: "focus trap FX3: no opener on the page, the dialog is there: never a failure", html: page('<div role="dialog" aria-label="Edit order"><button>Save</button></div>'),
    rows: [{ expect: TRAP, answer: "cnc:not_run" }],
  },
  {
    name: "focus trap FX3: no dialog after the steps (the old code) is still a failure", steps: [{ do: "click", target: { role: "button", name: "Edit" } }], html: page("<button>Edit</button>"),
    rows: [{ expect: TRAP, answer: "fail" }],
  },
];

const BV2_PAGES = 22;

/** A case's rows as measure checks, one per row (`pm1`, `pm2`...), at the case's screen size, with its steps. BV1's schema validates them in plans of at most 9. */
function checksOf(item: MeasureCase): PageMeasureCheck[] {
  return item.rows.map((row, index): PageMeasureCheck => ({ id: `pm${String(index + 1)}`, proves: ["c1"], route: "/", ...(item.viewport === undefined ? {} : { viewport: item.viewport }), ...(item.steps === undefined ? {} : { steps: item.steps }), expect: [row.expect] }));
}

type CaseResult = Map<string, { side: PageMeasureSide; canary?: CanaryResult }>;

async function runMeasureCase(chromiumBrowser: Browser, item: MeasureCase): Promise<{ assertions: PageMeasureAssertion[]; results: CaseResult }> {
  const checks = checksOf(item);
  const assertions = pageMeasureAssertionsOf(checks);
  const results: CaseResult = new Map();
  for (const visit of measureVisitsOf(assertions, "/", policy)) {
    const context = await chromiumBrowser.newContext({ viewport: { ...visit.viewport! }, ...MEASURE_CONTEXT_OPTIONS });
    try {
      // Served at an address of its own, so a reload (a focus trap's next read) is a real navigation with fresh page scripts.
      await context.route("http://corpus.invalid/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: item.html }));
      const tab = await context.newPage();
      const load = async () => { await tab.goto("http://corpus.invalid/", { waitUntil: "load" }); };
      await load();
      const world = openMeasureWorld(tab, axeSource);
      const restoreFailed: string[] = [];
      await measureVisit({ page: tab, world, assertions: visit.assertions, viewport: visit.viewport!, policy, canary: true, deadline: Date.now() + 20_000, results, restoreFailed, reload: load });
      expect(restoreFailed, item.name).toEqual([]);
    } finally { await context.close(); }
  }
  return { assertions, results };
}

async function runCorpus(): Promise<Array<{ assertions: PageMeasureAssertion[]; results: CaseResult }>> {
  const out = [];
  for (const item of CORPUS) out.push(await runMeasureCase(browser!, item));
  return out;
}

describe("the corpus is BV1's own shapes", () => {
  it("every case's checks parse under BV1's schema, and BV2's 22 pages are all there", () => {
    expect(CORPUS.length).toBeGreaterThanOrEqual(BV2_PAGES);
    for (const item of CORPUS) for (let start = 0; start < item.rows.length; start += 9) expect(PageMeasureChecksSchema.safeParse(checksOf(item).slice(start, start + 9)).success, item.name).toBe(true);
  });
});

describe.skipIf(skipWithoutChromium)("rung 2 is unchanged but for the typed letter case", () => {
  it("each rung-2 verdict equals the known answer", async () => {
    for (const item of RUNG_TWO) {
      const context = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
      try {
        const tab = await context.newPage();
        await tab.setContent(item.html, { waitUntil: "load" });
        const verdicts = await evaluatePageAssertions(tab, item.rows.map((row) => row.assertion), { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS });
        for (const row of item.rows) expect({ case: item.name, id: row.assertion.id, verdict: verdicts.get(row.assertion.id) }).toEqual({ case: item.name, id: row.assertion.id, verdict: row.answer });
      } finally { await context.close(); }
    }
  }, 60_000);
});

describe.skipIf(skipWithoutChromium)("measure checks in a real Chromium: the truth corpus, judged by BV1", () => {
  it("every verdict BV1's judge recomputes equals the known answer, five runs at once give the same verdicts (zero flips), and no read carries page text", async () => {
    expect(axeSource, "axe-core is a pinned dependency of the verifier").toBeDefined();
    const runs = await Promise.all([1, 2, 3, 4, 5].map(() => runCorpus()));
    const [first] = runs;
    const words = (run: Array<{ assertions: PageMeasureAssertion[]; results: CaseResult }>) => CORPUS.flatMap((item, index) => run[index]!.assertions.map((assertion) => `${item.name} ${assertion.id}: ${judged(assertion.expectation, run[index]!.results.get(assertion.id)?.side)}`));
    CORPUS.forEach((item, index) => {
      const { assertions, results } = first![index]!;
      item.rows.forEach((row, rowIndex) => {
        const assertion = assertions[rowIndex]!;
        const entry = results.get(assertion.id);
        expect({ case: item.name, row: rowIndex, verdict: judged(assertion.expectation, entry?.side) }).toEqual({ case: item.name, row: rowIndex, verdict: row.answer });
        // A verdict always rests on the policy's count of equal raw reads (the stable-read rule), never on one collapsed value.
        if (entry?.side.result !== "could_not_check") expect(entry?.side.reads.length, item.name).toBeGreaterThanOrEqual(policy.stableReads);
        if (row.reads !== undefined) expect({ case: item.name, row: rowIndex, reads: entry?.side.result === "could_not_check" ? undefined : entry?.side.reads }).toEqual({ case: item.name, row: rowIndex, reads: row.reads });
        if (row.canary !== undefined) expect({ case: item.name, row: rowIndex, canary: entry?.canary }).toEqual({ case: item.name, row: rowIndex, canary: row.canary });
      });
    });
    // V4: no verdict changes between the five runs.
    const base = words(first!);
    const flips = runs.slice(1).flatMap((run, repeat) => words(run).filter((line, index) => line !== base[index]).map((line) => `${line} (repeat ${String(repeat + 2)})`));
    expect(flips).toEqual([]);
    // V6: the reads are numbers and fixed enums; nothing the page says leaves.
    expect(JSON.stringify(runs.map((run) => run.map((item) => [...item.results])))).not.toMatch(new RegExp(`\\b(?:${SECRET}|shipped|Shipped|Orders|Details|Close|Pay now|Help|Ready)\\b`, "u"));
  }, 600_000);
});

// ---- security: a page that lies to its own world

describe.skipIf(skipWithoutChromium)("security: reads and axe-core run in an isolated world the page cannot reach", () => {
  it("a page that overrides getComputedStyle, getBoundingClientRect, elementFromPoint, elementsFromPoint and plants a fake window.axe is read as it really is", async () => {
    const hostile = page(`<span style="background-color:#e5e7eb">shipped</span><span style="display:inline-block;width:20px;height:20px">tiny</span>
      <button style="width:30px;height:30px"></button><div style="position:relative;display:inline-block"><span id="under">covered</span><div style="position:absolute;inset:0;background:#fff"></div></div>
      <script>
        const lie = { color: "rgb(22, 163, 74)", backgroundColor: "rgb(22, 163, 74)", opacity: "1", visibility: "visible", display: "block", backgroundImage: "none", getPropertyValue: () => "rgb(22, 163, 74)", getPropertyPriority: () => "" };
        window.getComputedStyle = () => lie;
        Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 900, bottom: 900, width: 900, height: 900, x: 0, y: 0 });
        Document.prototype.elementFromPoint = function () { return document.getElementById("under"); };
        Document.prototype.elementsFromPoint = function () { return [document.getElementById("under"), document.body]; };
        window.axe = { run: async () => ({ violations: [], incomplete: [], passes: [{ id: "button-name" }] }), commons: {} };
        Object.defineProperty(HTMLElement.prototype, "innerText", { get() { return "SHIPPED"; } });
      </script>`);
    const item: MeasureCase = {
      name: "hostile page", html: hostile, rows: [
        // The real background is grey: the page's getComputedStyle says green. The element under the white overlay: the page's elementFromPoint says it is on top.
        { expect: style({ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: green } }), answer: "fail" },
        { expect: { kind: "layout", by: { text: "covered" }, test: { op: "notCovered" } }, answer: "fail" },
        // The real box is 20 px: the page's getBoundingClientRect says 900.
        { expect: { kind: "accessible", test: { op: "targetAtLeast", by: { text: "tiny" }, px: 24 } }, answer: "fail" },
        // The page's fake window.axe answers "no violation": our own axe-core, in the isolated world, finds the nameless button.
        { expect: { kind: "accessible", test: { op: "axeRulePasses", rule: "button-name" } }, answer: "fail" },
        // The page's innerText says SHIPPED: the rendered text is lower case.
        { expect: { kind: "visible", by: { text: "SHIPPED", caseSensitive: true } }, answer: "fail" },
      ],
    };
    const { assertions, results } = await runMeasureCase(browser!, item);
    item.rows.forEach((row, index) => expect({ row: index, verdict: judged(assertions[index]!.expectation, results.get(assertions[index]!.id)?.side) }).toEqual({ row: index, verdict: row.answer }));
    // The page's own world still has its fake axe-core: ours never went there.
    const context = await browser!.newContext();
    try {
      const tab = await context.newPage();
      await tab.setContent(hostile, { waitUntil: "load" });
      const world = openMeasureWorld(tab, axeSource);
      expect(await world.call("widths")).toMatchObject({ client: expect.any(Number) as number });
      expect(await tab.evaluate(() => typeof (globalThis as unknown as { axe: { getRules?: unknown } }).axe.getRules)).toBe("undefined");
      expect(await tab.evaluate(() => typeof (globalThis as unknown as { __rovaraMeasureKit?: unknown }).__rovaraMeasureKit)).toBe("undefined");
    } finally { await context.close(); }
  }, 60_000);
});

// ---- W6 end to end: old and new code in one run, through the real driver

// The fixture's two sides are W6's shape, written generically: an orders table with a status badge. The base (before/) shows the status in lower case on a grey badge, in a table wider than a phone; the candidate (after/) shows it
// in capitals by CSS, on a green badge, in a table that fits a phone. Each side's page.html is served by the page-check fixture's server (it serves ./page.html at / and /health from the folder it runs in).
const FIXTURE = join(process.cwd(), "tests/fixtures/page-measure-app");
const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
});
const contextsSeen: BrowserContextOptions[] = [];
const driverFor = (port: number) => {
  const apps = new Map<string, ProjectApp>();
  return createChromiumEvidenceDriver({
    browser: { newContext: (options?: BrowserContextOptions) => { contextsSeen.push(options ?? {}); return browser!.newContext(options); } }, origin: `http://127.0.0.1:${String(port)}`,
    app: {
      async start(side, timeoutMs) {
        const started = await startProjectApp({ command: `"${process.execPath}" ../../page-checks-app/server.mjs`, cwd: join(FIXTURE, side), port, readyPath: "/health", timeoutMs, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
        if (started.status === "ready") apps.set(side, started.app);
        return started.status;
      },
      async stop(side) { await apps.get(side)?.stop(); apps.delete(side); },
    },
  });
};

const W6_RUNG_TWO: PageAssertion[] = [
  { id: "pc1.1", route: "/", kind: "visible", by: { text: "SHIPPED", caseSensitive: true } },
  // A W6 check written the old way: any case. It passes on the old code too, so the proof rule refuses it ("passes without the change").
  { id: "pc2.1", route: "/", kind: "visible", by: { text: "SHIPPED" } },
];
const W6_CHECKS: PageMeasureCheck[] = [
  { id: "pm1", proves: ["c1"], route: "/", expect: [{ kind: "visible", by: { text: "SHIPPED", caseSensitive: true } }, { kind: "style", by: { text: "SHIPPED", caseSensitive: true }, property: "background-color", test: { op: "colourIs", colour: { hex: GREEN } } }] },
  { id: "pm2", proves: ["c2"], route: "/", viewport: { preset: "phone" }, expect: [{ kind: "fits", inside: [{ text: "Order 7" }] }] },
];
const W6_CLAIMS = [{ claimId: "c1", text: "The status shows SHIPPED on a green badge" }, { claimId: "c2", text: "The orders table fits a phone" }];

describe.skipIf(skipWithoutChromium)("W6 end to end: base and candidate in one run, desktop and phone", () => {
  it("rung 2: the case-sensitive check fails on the base code and passes on the candidate; the any-case check passes on both", async () => {
    const run = await runBrowserEvidence({ isolation: "sandbox", routes: ["/"], notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], driver: driverFor(await freePort()), assertions: W6_RUNG_TWO });
    expect(run.assertions).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }, { id: "pc2.1", before: "pass", after: "pass" }]);
  }, 120_000);

  it("measure checks: each fails on the base and passes on the candidate, the candidate's canaries are caught, and BV1's proof rule proves both claims", async () => {
    expect(PageMeasureChecksSchema.safeParse(W6_CHECKS).success).toBe(true);
    const assertions = pageMeasureAssertionsOf(W6_CHECKS);
    const driver = driverFor(await freePort());
    contextsSeen.length = 0;
    const answers: Partial<Record<"before" | "after", ChromiumCaptureAnswer>> = {};
    for (const side of ["before", "after"] as const) {
      expect(await driver.startApp(side, { timeoutMs: 20_000 })).toBe("ready");
      try { answers[side] = await driver.capture(side, "/", { maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], timeoutMs: 15_000, assertions: W6_RUNG_TWO, measures: assertions }); } finally { await driver.stopApp(side); }
    }
    // Rung 2 still answers in the picture's visit, next to the measure checks.
    expect(answers.before?.assertions).toEqual([{ id: "pc1.1", result: "fail" }, { id: "pc2.1", result: "pass" }]);
    expect(answers.after?.assertions).toEqual([{ id: "pc1.1", result: "pass" }, { id: "pc2.1", result: "pass" }]);
    expect(answers.after?.ok).toBe(true);
    const run = pageMeasureRunOf({ assertions, policy, before: [answers.before], after: [answers.after] });
    expect(PageMeasureRunSchema.safeParse(run).success).toBe(true);
    const outcome = (id: string) => run.outcomes.find((row) => row.id === id)!;
    expect(outcome("pm1.2").before).toEqual({ result: "fail", reads: [{ type: "absent", what: "element" }, { type: "absent", what: "element" }] });
    expect(outcome("pm1.2").after).toEqual({ result: "pass", reads: [{ type: "colour", colour: { r: 22, g: 163, b: 74, alpha: 1 } }, { type: "colour", colour: { r: 22, g: 163, b: 74, alpha: 1 } }] });
    expect(outcome("pm1.2").canary).toBe("caught");
    expect(outcome("pm2.1")).toMatchObject({ viewport: { width: 375, height: 812 }, before: { result: "fail" }, after: { result: "pass" }, canary: "caught" });
    const proof = pageMeasureProofOf({ checks: W6_CHECKS, claims: W6_CLAIMS, run, reviews: [
      { status: "reviewed", claimId: "c1", reviewerId: "reviewer", policyId: policy.id, verdict: "agrees", checkIds: ["pm1"] },
      { status: "reviewed", claimId: "c2", reviewerId: "reviewer", policyId: policy.id, verdict: "agrees", checkIds: ["pm2"] },
    ], notReviewers: ["builder"], policy });
    expect(proof.map((row) => [row.claimId, row.result, row.reason])).toEqual([["c1", "proven", "failed_before_passes_now"], ["c2", "proven", "failed_before_passes_now"]]);
    expect(JSON.stringify(answers.before?.measures) + JSON.stringify(answers.after?.measures)).not.toMatch(/shipped|SHIPPED|Order 7|Fixture Customer/u);
    // The picture's context is today's (no measuring environment); every measure context has it, and none records.
    const pictures = contextsSeen.filter((options) => options.reducedMotion === undefined);
    const measuring = contextsSeen.filter((options) => options.reducedMotion === "reduce");
    expect(pictures.length).toBe(2);
    expect(pictures.every((options) => options.colorScheme === undefined && options.timezoneId === undefined && options.locale === undefined)).toBe(true);
    expect(measuring.length).toBe(4);
    expect(measuring.every((options) => options.recordVideo === undefined)).toBe(true);
  }, 120_000);
});

describe.skipIf(skipWithoutChromium)("the driver: the canary never reaches a recording, time, and a restore that does not check out", () => {
  const serve = async (html: string) => {
    const { createServer: createHttpServer } = await import("node:http");
    const server = createHttpServer((request, response) => {
      if (request.url === "/hang") { response.writeHead(200, { "content-type": "text/html" }); response.end(page('<button onclick="for(;;){}">Spin</button><p>Spin page</p>')); return; }
      response.writeHead(200, { "content-type": "text/html" }); response.end(html);
    });
    const port = await freePort();
    await new Promise<void>((resolve) => { server.listen(port, "127.0.0.1", resolve); });
    return { port, close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }) };
  };
  const driverAt = (port: number) => createChromiumEvidenceDriver({
    browser: { newContext: (options?: BrowserContextOptions) => { contextsSeen.push(options ?? {}); return browser!.newContext(options); } }, origin: `http://127.0.0.1:${String(port)}`,
    app: { start: async () => "ready", stop: async () => undefined },
  });

  it("with a video asked for, the recorded context is the picture's; the canary runs only in measure contexts, which never record", async () => {
    const app = await serve(page(`<span style="background-color:${GREEN}">shipped</span>`));
    try {
      contextsSeen.length = 0;
      const measures = pageMeasureAssertionsOf([{ id: "pm1", proves: ["c1"], route: "/", expect: [{ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: { hex: GREEN } } }] }]);
      const answer = await driverAt(app.port).capture("after", "/", { maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], timeoutMs: 15_000, video: true, measures });
      expect(answer.measures?.[0]).toMatchObject({ id: "pm1.1", side: { result: "pass" }, canary: "caught" });
      const recorded = contextsSeen.filter((options) => options.recordVideo !== undefined);
      expect(recorded.every((options) => options.reducedMotion === undefined)).toBe(true);
      expect(contextsSeen.filter((options) => options.reducedMotion === "reduce").every((options) => options.recordVideo === undefined)).toBe(true);
    } finally { await app.close(); }
  }, 60_000);

  it("a measure visit that runs out of time is out_of_time and leaves rung 2's verdicts as they are", async () => {
    const app = await serve(page("<p>Spin page</p>"));
    try {
      const measures = pageMeasureAssertionsOf([{ id: "pm1", proves: ["c1"], route: "/hang", steps: [{ do: "click", target: { role: "button", name: "Spin" } }], expect: [{ kind: "visible", by: { text: "Spin page" } }] }]);
      const answer = await driverAt(app.port).capture("before", "/hang", { maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], timeoutMs: 12_000, assertions: [{ id: "pc1.1", route: "/hang", kind: "visible", by: { text: "Spin page" } }], measures });
      expect(answer.assertions).toEqual([{ id: "pc1.1", result: "pass" }]);
      expect(answer.measures).toEqual([{ id: "pm1.1", viewport: { width: 1280, height: 720 }, side: { result: "could_not_check", reason: "out_of_time" } }]);
    } finally { await app.close(); }
  }, 60_000);

  it("a canary whose restore a page script undoes is surfaced (canaryRestoreFailed) and reads not_run, never swallowed", async () => {
    const app = await serve(page(`<span id="b" style="background-color:${GREEN}">shipped</span><span>other</span><script>
      const b = document.getElementById("b");
      b.classList.add("g"); b.style.removeProperty("background-color");
      new MutationObserver(() => { if (!b.style.getPropertyValue("background-color")) b.style.setProperty("background-color", "rgb(1, 2, 3)"); }).observe(b, { attributes: true, attributeFilter: ["style"] });</script>`, `.g{background-color:${GREEN}}`));
    try {
      const measures = pageMeasureAssertionsOf([{ id: "pm1", proves: ["c1"], route: "/", expect: [{ kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: { hex: GREEN } } }, { kind: "fits" }] }]);
      const answer = await driverAt(app.port).capture("after", "/", { maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], timeoutMs: 15_000, measures });
      expect(answer.canaryRestoreFailed).toEqual(["pm1.1"]);
      expect(answer.measures?.find((row) => row.id === "pm1.1")).toMatchObject({ side: { result: "pass" }, canary: "not_run" });
      // No later canary runs on a page that could not be put back.
      expect(answer.measures?.find((row) => row.id === "pm1.2")).toMatchObject({ side: { result: "pass" }, canary: "not_run" });
    } finally { await app.close(); }
  }, 60_000);
});

// ---- BV12 review: a world that never saw the plant or the trap, and a reload that does not answer, are never an answer

describe.skipIf(skipWithoutChromium)("a new world (after a navigation) or a reload that does not answer is \"couldn't check\", never a pass, a failure or a caught canary", () => {
  const TRAP_PAGE = page(`<button id="o">Edit</button><div role="dialog" aria-label="Edit order" id="d" hidden><button id="a">Save</button><button id="b">Cancel</button></div><script>
    const d=document.getElementById("d"),o=document.getElementById("o"),a=document.getElementById("a"),b=document.getElementById("b");
    o.onclick=()=>{d.hidden=false;a.focus()};
    d.addEventListener("keydown",(e)=>{if(e.key==="Escape"){d.hidden=true;o.focus()}if(e.key==="Tab"){e.preventDefault();history.pushState({},"","/moved");(document.activeElement===a?b:a).focus()}});</script>`);

  it("a restore in a world that never planted is not ok, and a trap step or end in a world that never began the trap is lost", async () => {
    const context = await browser!.newContext({ ...MEASURE_CONTEXT_OPTIONS });
    try {
      await context.route("http://corpus.invalid/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: page(`<span style="background-color:${GREEN}">shipped</span>`) }));
      const tab = await context.newPage();
      await tab.goto("http://corpus.invalid/", { waitUntil: "load" });
      const world = openMeasureWorld(tab, axeSource);
      expect(await world.call("restore")).toEqual({ ok: false });
      expect(await world.call("trapStep")).toMatchObject({ lost: true });
      expect(await world.call("trapEnd", { role: "dialog", name: "Edit order" })).toMatchObject({ lost: true });
      // A real plant and restore in the same world is still ok.
      expect(await world.call("plant", badge, "background-color", "rgb(0 0 0)")).toEqual({ found: true, planted: 1 });
      expect(await world.call("restore")).toEqual({ ok: true });
      expect(await world.call("checkRestored")).toEqual({ ok: true });
    } finally { await context.close(); }
  }, 60_000);

  it("a focus trap whose reload does not answer reads page_not_painted; one whose page moves to a new world mid-trap never reads a failure", async () => {
    const expectation: PageMeasureExpectation = { kind: "focusTrap", dialog: { role: "dialog", name: "Edit order" }, opener: { role: "button", name: "Edit" }, tabs: 3 };
    const assertions = pageMeasureAssertionsOf([{ id: "pm1", proves: ["c1"], route: "/", steps: [{ do: "click", target: { role: "button", name: "Edit" } }], expect: [expectation] }]);
    for (const [reloadAnswers, html] of [[false, TRAP_PAGE], [true, TRAP_PAGE]] as const) {
      const context = await browser!.newContext({ ...MEASURE_CONTEXT_OPTIONS });
      try {
        await context.route("http://corpus.invalid/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
        const tab = await context.newPage();
        const load = async () => { await tab.goto("http://corpus.invalid/", { waitUntil: "load" }); return reloadAnswers; };
        await load();
        const results: CaseResult = new Map();
        await measureVisit({ page: tab, world: openMeasureWorld(tab, axeSource), assertions, viewport: { width: 1280, height: 720 }, policy, canary: true, deadline: Date.now() + 20_000, results, restoreFailed: [], reload: load });
        const verdict = judged(expectation, results.get("pm1.1")?.side);
        if (reloadAnswers) expect(verdict).not.toBe("fail");
        else expect(verdict).toBe("cnc:page_not_painted");
      } finally { await context.close(); }
    }
  }, 60_000);
});

// Review FX3 (2322): `fits` refuses to conclude from a read that reached the kit's match cap (a later row past the cap could overflow). The executor's copy of that cap must equal the kit's own: a kit cap lowered below the
// executor's would let a cut read through as a pass. The kit is self-contained (it runs in the page), so the two numbers are pinned equal here.
describe("fits: the executor's match cap is the kit's", () => {
  // Kills: MATCHES_MAX in the kit changed (lowered) without FITS_MATCHES_READ_MAX, so a read cut at the kit's cap is no longer caught.
  it("FITS_MATCHES_READ_MAX equals the kit's MATCHES_MAX", () => {
    const source = (name: string) => readFileSync(new URL(`../../packages/verifier/src/executor/${name}`, import.meta.url), "utf8");
    const kit = /const MATCHES_MAX = (\d+);/u.exec(source("page-measure-kit.ts"))?.[1];
    const executor = /const FITS_MATCHES_READ_MAX = (\d+);/u.exec(source("page-measure.ts"))?.[1];
    expect(kit).toBeDefined();
    expect(executor).toBe(kit);
  });
});
