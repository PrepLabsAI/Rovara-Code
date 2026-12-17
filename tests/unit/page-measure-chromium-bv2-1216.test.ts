// BV2: the measured kinds in a real Chromium (skipped where none is installed; the CI linux-runtime job installs one). Two parts:
//   1. A truth corpus: small pages with a known answer per assertion, including the traps of section 7 and V1 (a styled hidden twin, a covered element, an `oklch()` colour, a gradient under text, a sibling's background,
//      a page that moves, an animation, overflow at a phone width, an overflow the page clips). Every verdict must equal the known answer. The whole corpus runs 5 times at once, and no verdict may flip (V4).
//   2. W6 end to end, old and new code in the same run: the fixture app's base and candidate sides through the real driver, at desktop and at phone width, with the live canary on the candidate.
import { createServer } from "node:net";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromiumMustBeInstalledOnCi, haveChromium, skipWithoutChromium } from "../support/chromium-required.js";
import { BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS } from "../../packages/contracts/src/browser-evidence.js";
import type { PageAssertion } from "../../packages/contracts/src/page-checks.js";
import { ASSERTION_MIN_SETTLE_MS, evaluatePageAssertions, type ExecutorAssertion } from "../../packages/verifier/src/executor/browser-evidence-assertions.js";
import { runBrowserEvidence } from "../../packages/verifier/src/executor/browser-evidence.js";
import { axeCoreSource, createChromiumEvidenceDriver, startProjectApp, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { MEASURE_CONTEXT_OPTIONS, PAGE_MEASURE_VIEWPORTS, type PageMeasured, type PageMeasureAssertion, type PageMeasureViewport } from "../../packages/verifier/src/executor/page-measure.js";

chromiumMustBeInstalledOnCi();

let browser: Browser | undefined;
beforeAll(async () => { if (haveChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

type Expected = "pass" | "fail" | "not_run";
type Row = { assertion: ExecutorAssertion; expected: Expected; measured?: Partial<PageMeasured> };
type Case = { name: string; html: string; viewport?: PageMeasureViewport; rows: Row[] };

/** A page with a word no reading may carry out (V6: no page text in any output). */
const SECRET = "Zebracorn";
const page = (body: string, head = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${SECRET} page</title><style>body{margin:0;padding:8px;font-family:sans-serif}${head}</style></head><body><main>${body}<p>${SECRET}</p></main></body></html>`;
let next = 0;
const id = () => { next += 1; return `pc${String(Math.floor((next - 1) / 9) + 1)}.${String(((next - 1) % 9) + 1)}`; };
const visible = (by: PageAssertion["by"]): PageAssertion => ({ id: id(), route: "/", kind: "visible", by });
const m = <T extends Omit<PageMeasureAssertion, "id" | "route">>(rest: T): PageMeasureAssertion => ({ id: id(), route: "/", ...rest } as unknown as PageMeasureAssertion);
const badge = { text: "shipped" } as const;
const GREEN = "#16a34a";

const CORPUS: Case[] = [
  {
    name: "W6: plain lower-case text", html: page('<span class="b">shipped</span>'),
    rows: [
      // Today's default (any case) is what let W6's check pass on the old code; it stays the default, and is now one explicit choice of three.
      { assertion: visible({ text: "SHIPPED" }), expected: "pass" },
      { assertion: visible({ text: "SHIPPED", caseSensitive: true }), expected: "fail" },
      { assertion: visible({ text: "SHIPPED", exact: true }), expected: "fail" },
    ],
  },
  {
    name: "W6: capitals by CSS text-transform count as rendered capitals", html: page('<span style="text-transform:uppercase">shipped</span>'),
    rows: [
      { assertion: visible({ text: "SHIPPED", caseSensitive: true }), expected: "pass" },
      { assertion: visible({ text: "SHIPPED", exact: true }), expected: "pass" },
      { assertion: m({ kind: "style", by: { text: "SHIPPED", exact: true }, property: "text-transform", is: { equalsKeyword: "uppercase" } }), expected: "pass", measured: { keyword: "uppercase" } },
    ],
  },
  {
    name: "letter case: a part versus the whole; a role's accessible name", html: page("<p>Shipped on Monday</p><button>Save Draft</button>"),
    rows: [
      { assertion: visible({ text: "Shipped", caseSensitive: true }), expected: "pass" },
      { assertion: visible({ text: "Shipped", exact: true }), expected: "fail" },
      { assertion: visible({ role: "button", name: "save draft", caseSensitive: true }), expected: "fail" },
      { assertion: visible({ role: "button", name: "Save Draft", caseSensitive: true }), expected: "pass" },
      { assertion: visible({ role: "button", name: "Save", exact: true }), expected: "fail" },
    ],
  },
  {
    name: "colour: oklch, a named colour, the wrong hue", html: page('<span style="background-color:oklch(62.7% 0.194 149.214)">shipped</span><span style="color:green">late</span><span style="background-color:#dc2626">cancelled</span>'),
    rows: [
      { assertion: m({ kind: "style", by: badge, property: "background-color", is: { colourIs: { hex: GREEN } } }), expected: "pass", measured: { canary: "caught" } },
      { assertion: m({ kind: "style", by: { text: "late" }, property: "color", is: { colourIs: { hex: "#008000" } } }), expected: "pass" },
      { assertion: m({ kind: "style", by: { text: "cancelled" }, property: "background-color", is: { colourIs: { hex: GREEN } } }), expected: "fail" },
      { assertion: m({ kind: "style", by: badge, property: "background-color", is: { colourDiffersFrom: { text: "cancelled" } } }), expected: "pass" },
    ],
  },
  {
    name: "a styled hidden twin never stands in for the visible element", html: page(`<span style="display:none;background-color:${GREEN}">shipped</span><span style="opacity:0;background-color:${GREEN}">shipped</span><span style="background-color:#e5e7eb">shipped</span>`),
    rows: [{ assertion: m({ kind: "style", by: badge, property: "background-color", is: { colourIs: { hex: GREEN } } }), expected: "fail" }],
  },
  {
    name: "a covered element is not shown: style and hit test fail", html: page(`<span style="background-color:${GREEN}">shipped</span><div style="position:fixed;inset:0;background:#fff"></div>`),
    rows: [
      { assertion: m({ kind: "style", by: badge, property: "background-color", is: { colourIs: { hex: GREEN } } }), expected: "fail" },
      { assertion: m({ kind: "layout", by: badge, relation: "notCovered" }), expected: "fail" },
    ],
  },
  {
    name: "an uncovered element passes the hit test", html: page(`<span style="background-color:${GREEN}">shipped</span>`),
    rows: [{ assertion: m({ kind: "layout", by: badge, relation: "notCovered" }), expected: "pass" }],
  },
  {
    name: "matches that disagree are could-not-check", html: page(`<span style="background-color:${GREEN}">shipped</span> <span style="background-color:#dc2626">shipped</span>`),
    rows: [{ assertion: m({ kind: "style", by: badge, property: "background-color", is: { colourIs: { hex: GREEN } } }), expected: "not_run", measured: { reason: "several_values" } }],
  },
  {
    name: "contrast: black on white, #777 on white, a gradient, a sibling's background", html: page(`<p>Plain words</p><p style="color:#777">Grey words</p><p style="background:linear-gradient(#000,#fff)">Gradient words</p>
      <div style="position:relative;padding:4px"><div style="position:absolute;inset:0;background:#000"></div><span style="position:relative;color:#fff">Stacked words</span></div>`),
    rows: [
      { assertion: m({ kind: "accessible", by: { text: "Plain words" }, check: "contrastAtLeast", ratio: 4.5 }), expected: "pass", measured: { ratio: 21 } },
      { assertion: m({ kind: "accessible", by: { text: "Grey words" }, check: "contrastAtLeast", ratio: 4.5 }), expected: "fail", measured: { ratio: 4.48 } },
      { assertion: m({ kind: "accessible", by: { text: "Gradient words" }, check: "contrastAtLeast", ratio: 4.5 }), expected: "not_run", measured: { reason: "gradient_background" } },
      { assertion: m({ kind: "accessible", by: { text: "Stacked words" }, check: "contrastAtLeast", ratio: 7 }), expected: "pass", measured: { ratio: 21 } },
    ],
  },
  {
    name: "layout: a panel on the right of a table", html: page('<div style="display:flex;gap:16px"><table aria-label="Orders" style="width:700px"><tr><td>Order 7</td></tr></table><aside aria-label="Details" style="width:300px">Details</aside></div>'),
    rows: [
      { assertion: m({ kind: "layout", by: { role: "complementary", name: "Details" }, relation: "rightOf", of: { role: "table", name: "Orders" } }), expected: "pass" },
      { assertion: m({ kind: "layout", by: { role: "complementary", name: "Details" }, relation: "leftOf", of: { role: "table", name: "Orders" } }), expected: "fail" },
      { assertion: m({ kind: "layout", by: { role: "complementary", name: "Details" }, relation: "inViewportHalf", half: "right" }), expected: "pass" },
      { assertion: m({ kind: "layout", by: { role: "complementary", name: "Details" }, relation: "alignedWith", of: { role: "table", name: "Orders" }, edge: "top" }), expected: "pass" },
      { assertion: m({ kind: "layout", by: { role: "complementary", name: "Details" }, relation: "widthAtMost", px: 300 }), expected: "pass" },
    ],
  },
  {
    name: "fits: a table wider than a phone", viewport: "phone", html: page('<table style="width:600px"><tr><td>Order 7</td><td>Last column</td></tr></table>'),
    // 8 px body padding + a 600 px table - a 375 px viewport (the scroll width stops at the overflowing box, not past it).
    rows: [{ assertion: m({ kind: "fits" }), expected: "fail", measured: { overflowPx: 233 } }],
  },
  {
    name: "fits: a table that fits a phone, with the canary caught", viewport: "phone", html: page('<table style="width:100%"><tr><td>Order 7</td><td>Last column</td></tr></table>'),
    rows: [{ assertion: m({ kind: "fits", inside: [{ text: "Last column" }] }), expected: "pass", measured: { overflowPx: 0, canary: "caught" } }],
  },
  {
    name: "fits: the canary's wide element is not shrunk by a flex body", viewport: "phone", html: page("<p>Short words</p>", "body{display:flex}"),
    rows: [{ assertion: m({ kind: "fits" }), expected: "pass", measured: { overflowPx: 0, canary: "caught" } }],
  },
  {
    name: "fits: a page that clips its overflow cuts the last column off", viewport: "phone", html: page('<div style="overflow:hidden"><table style="width:600px"><tr><td>Order 7</td><td style="width:200px">Last column</td></tr></table></div>'),
    rows: [{ assertion: m({ kind: "fits", inside: [{ text: "Last column" }] }), expected: "fail" }],
  },
  {
    name: "fits: a body with overflow-x hidden is still a scroll container: its overflow is measured and fails", viewport: "phone", html: page('<table style="width:600px"><tr><td>Order 7</td></tr></table>', "html,body{overflow-x:hidden}"),
    rows: [{ assertion: m({ kind: "fits" }), expected: "fail" }],
  },
  {
    name: "fits: a page that clips (overflow-x clip) still shows the cut in the body's scroll width: it fails", viewport: "phone",
    html: page('<table style="width:600px"><tr><td>Order 7</td></tr></table>', "html,body{overflow-x:clip}"),
    rows: [{ assertion: m({ kind: "fits" }), expected: "fail" }],
  },
  {
    name: "state: expanded, checked, disabled, focused, an open dialog", html: page(`<button aria-expanded="true">Menu</button><input type="checkbox" checked aria-label="Agree"><button disabled>Pay</button>
      <input id="q" aria-label="Search"><div role="dialog" aria-label="Edit order">Edit</div><script>document.getElementById("q").focus()</script>`),
    rows: [
      { assertion: m({ kind: "state", by: { role: "button", name: "Menu" }, state: "expanded" }), expected: "pass", measured: { state: true } },
      { assertion: m({ kind: "state", by: { role: "checkbox", name: "Agree" }, state: "checked" }), expected: "pass" },
      { assertion: m({ kind: "state", by: { role: "button", name: "Pay" }, state: "disabled" }), expected: "pass" },
      { assertion: m({ kind: "state", by: { role: "button", name: "Pay" }, state: "disabled", value: false }), expected: "fail" },
      { assertion: m({ kind: "state", by: { role: "textbox", name: "Search" }, state: "focused" }), expected: "pass" },
      { assertion: m({ kind: "state", by: { role: "button", name: "Menu" }, state: "focused" }), expected: "fail" },
      { assertion: m({ kind: "state", state: "dialogOpen" }), expected: "pass" },
    ],
  },
  {
    name: "accessible: name, role, target size", html: page('<button aria-label="Close" style="width:40px;height:40px">x</button><div role="button" tabindex="0">Go</div><button style="width:16px;height:16px;padding:0">i</button>'),
    rows: [
      { assertion: m({ kind: "accessible", by: { role: "button", name: "Close" }, check: "hasName", name: "Close" }), expected: "pass" },
      { assertion: m({ kind: "accessible", by: { role: "button", name: "Close" }, check: "hasName", name: "close" }), expected: "fail" },
      { assertion: m({ kind: "accessible", by: { text: "Go", exact: true }, check: "hasRole", role: "button" }), expected: "pass" },
      { assertion: m({ kind: "accessible", by: { text: "Go", exact: true }, check: "hasRole", role: "link" }), expected: "fail" },
      { assertion: m({ kind: "accessible", by: { role: "button", name: "Close" }, check: "targetAtLeast", px: 24 }), expected: "pass" },
      { assertion: m({ kind: "accessible", by: { role: "button", name: "i", exact: true }, check: "targetAtLeast", px: 24 }), expected: "fail" },
    ],
  },
  {
    name: "axe-core: a nameless button fails button-name; a rule with nothing to apply to proves nothing", html: page('<button style="width:30px;height:30px"></button>'),
    rows: [
      { assertion: m({ kind: "accessible", check: "axeRulePasses", rule: "button-name" }), expected: "fail" },
      { assertion: m({ kind: "accessible", check: "axeRulePasses", rule: "image-alt" }), expected: "not_run", measured: { reason: "not_measurable" } },
    ],
  },
  {
    name: "axe-core: a named button passes button-name", html: page("<button>Export</button>"),
    rows: [{ assertion: m({ kind: "accessible", by: { role: "button", name: "Export" }, check: "axeRulePasses", rule: "button-name" }), expected: "pass" }],
  },
  {
    name: "a page that keeps moving is never read: the stable-read rule", html: page('<div id="bar" style="height:10px;background:#000;width:10px">Bar</div><script>const bar=document.getElementById("bar");(function grow(){bar.style.width=(10+(performance.now()/5)%300)+"px";requestAnimationFrame(grow)})()</script>'),
    rows: [{ assertion: m({ kind: "layout", by: { text: "Bar" }, relation: "widthAtMost", px: 400 }), expected: "not_run", measured: { reason: "unstable_read" } }],
  },
  {
    name: "animations are put at their end: a 10 s fade to green reads green; an endless spinner elsewhere does not stop the read", html: page(`<span class="fade">shipped</span><span class="spin">o</span>`,
      `@keyframes fade{from{background-color:#dc2626}to{background-color:${GREEN}}}.fade{animation:fade 10s forwards}@keyframes spin{to{transform:rotate(360deg)}}.spin{display:inline-block;animation:spin 1s linear infinite}`),
    rows: [{ assertion: m({ kind: "style", by: badge, property: "background-color", is: { colourIs: { hex: GREEN } } }), expected: "pass" }],
  },
];

async function runCase(chromiumBrowser: Browser, item: Case, axeSource: string | undefined): Promise<{ verdicts: Map<string, string>; measured: Map<string, PageMeasured> }> {
  const context = await chromiumBrowser.newContext({ viewport: { ...PAGE_MEASURE_VIEWPORTS[item.viewport ?? "desktop"] }, ...MEASURE_CONTEXT_OPTIONS });
  try {
    const tab = await context.newPage();
    await tab.setContent(item.html, { waitUntil: "load" });
    const measured = new Map<string, PageMeasured>();
    const verdicts = await evaluatePageAssertions(tab, item.rows.map((row) => row.assertion), { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS, measure: { axeSource, canary: true, measured } });
    return { verdicts: new Map([...verdicts].map(([key, value]) => [key, value])), measured };
  } finally { await context.close(); }
}

async function runCorpus(axeSource: string | undefined): Promise<Array<{ verdicts: Map<string, string>; measured: Map<string, PageMeasured> }>> {
  const out = [];
  for (const item of CORPUS) out.push(await runCase(browser!, item, axeSource));
  return out;
}

describe.skipIf(skipWithoutChromium)("measured reads leave the window where the app left it (the desktop picture is taken after them)", () => {
  it("a read of an element below the fold scrolls the window to look at its centre, then puts the scroll back", async () => {
    const context = await browser!.newContext({ viewport: { ...PAGE_MEASURE_VIEWPORTS.desktop }, ...MEASURE_CONTEXT_OPTIONS });
    try {
      const tab = await context.newPage();
      await tab.setContent(page(`<div style="height:3000px"></div><span style="background-color:${GREEN}">shipped</span>`), { waitUntil: "load" });
      const row = m({ kind: "style", by: badge, property: "background-color", is: { colourIs: { hex: GREEN } } });
      const verdicts = await evaluatePageAssertions(tab, [row], { status: 200, settleMs: ASSERTION_MIN_SETTLE_MS, measure: { canary: true } });
      expect(verdicts.get(row.id)).toBe("pass");
      expect(await tab.evaluate(() => { const view = globalThis as unknown as { scrollX: number; scrollY: number }; return [view.scrollX, view.scrollY]; })).toEqual([0, 0]);
    } finally { await context.close(); }
  });
});

describe.skipIf(skipWithoutChromium)("measured page checks in a real Chromium: the truth corpus", () => {
  it("every verdict equals the known answer, five runs at once give the same verdicts (zero flips), and no reading carries page text", async () => {
    const axeSource = await axeCoreSource();
    expect(axeSource, "axe-core is a pinned dependency of the verifier").toBeDefined();
    const runs = await Promise.all([1, 2, 3, 4, 5].map(() => runCorpus(axeSource)));
    const [first] = runs;
    CORPUS.forEach((item, index) => {
      for (const row of item.rows) {
        const got = first![index]!.verdicts.get(row.assertion.id);
        expect({ case: item.name, id: row.assertion.id, kind: row.assertion.kind, verdict: got }).toEqual({ case: item.name, id: row.assertion.id, kind: row.assertion.kind, verdict: row.expected });
        if (row.measured !== undefined) expect({ case: item.name, measured: first![index]!.measured.get(row.assertion.id) }).toMatchObject({ case: item.name, measured: row.measured });
      }
    });
    // V4: no verdict changes between the five runs.
    const flips = runs.slice(1).flatMap((run, repeat) => CORPUS.flatMap((item, index) => item.rows.filter((row) => run[index]!.verdicts.get(row.assertion.id) !== first![index]!.verdicts.get(row.assertion.id))
      .map((row) => `${item.name} ${row.assertion.id} (repeat ${String(repeat + 2)})`)));
    expect(flips).toEqual([]);
    // V6: the readings are numbers and fixed enums; nothing the page says leaves.
    expect(JSON.stringify(runs.map((run) => run.map((item) => [...item.measured])))).not.toMatch(new RegExp(`${SECRET}|shipped|Shipped|Orders|Details|Close`, "u"));
  }, 300_000);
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
const driverFor = (port: number) => {
  const apps = new Map<string, ProjectApp>();
  return createChromiumEvidenceDriver({
    browser: browser!, origin: `http://127.0.0.1:${String(port)}`,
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

const W6_ASSERTIONS: ExecutorAssertion[] = [
  { id: "pc1.1", route: "/", kind: "visible", by: { text: "SHIPPED", caseSensitive: true } },
  { id: "pc2.1", route: "/", kind: "style", by: { text: "SHIPPED", caseSensitive: true }, property: "background-color", is: { colourIs: { hex: GREEN } } },
  { id: "pc3.1", route: "/", kind: "fits", viewport: "phone", inside: [{ text: "Order 7" }] },
  // A W6 check written the old way: any case. It passes on the old code too, so the proof rule refuses it ("passes without the change").
  { id: "pc4.1", route: "/", kind: "visible", by: { text: "SHIPPED" } },
];

describe.skipIf(skipWithoutChromium)("W6 end to end: base and candidate in one run, desktop and phone", () => {
  it("each measurable W6 row fails on the base code and passes on the candidate; the any-case check passes on both", async () => {
    const run = await runBrowserEvidence({ isolation: "sandbox", routes: ["/"], notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], driver: driverFor(await freePort()),
      assertions: W6_ASSERTIONS as unknown as PageAssertion[] });
    expect(run.assertions).toEqual([
      { id: "pc1.1", before: "fail", after: "pass" },
      { id: "pc2.1", before: "fail", after: "pass" },
      { id: "pc3.1", before: "fail", after: "pass" },
      { id: "pc4.1", before: "pass", after: "pass" },
    ]);
  }, 120_000);

  it("the driver keeps the base side's readings and the candidate's canary plants them: caught", async () => {
    const driver = driverFor(await freePort());
    const answers: Record<string, unknown> = {};
    for (const side of ["before", "after"] as const) {
      expect(await driver.startApp(side, { timeoutMs: 20_000 })).toBe("ready");
      try { answers[side] = await driver.capture(side, "/", { maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], timeoutMs: 30_000, assertions: W6_ASSERTIONS as unknown as PageAssertion[] }); } finally { await driver.stopApp(side); }
    }
    const rowsOf = (answer: unknown) => new Map(((answer as { assertions: Array<{ id: string; result: string; measured?: PageMeasured }> }).assertions).map((row) => [row.id, row]));
    const before = rowsOf(answers["before"]);
    const after = rowsOf(answers["after"]);
    expect(before.get("pc2.1")).toMatchObject({ result: "fail" });
    expect(before.get("pc3.1")?.result).toBe("fail");
    expect(before.get("pc3.1")?.measured?.overflowPx).toBeGreaterThan(0);
    expect(after.get("pc2.1")).toMatchObject({ result: "pass", measured: { colour: [22, 163, 74], canary: "caught" } });
    expect(after.get("pc3.1")).toMatchObject({ result: "pass", measured: { overflowPx: 0, canary: "caught" } });
    expect(JSON.stringify([...before.values(), ...after.values()])).not.toMatch(/shipped|SHIPPED|Order 7|Fixture Customer/u);
  }, 120_000);
});
