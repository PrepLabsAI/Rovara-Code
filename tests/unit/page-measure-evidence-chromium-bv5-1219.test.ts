// BV5 in a real Chromium (skipped where none is installed; the CI linux-runtime job installs one): W6's shape (BV2's fixture: an orders table with a status badge; the base shows it in lower case on a grey badge in a table wider
// than a phone, the candidate in capitals by CSS on a green badge in a table that fits) through the whole Code path of the card:
//   1. `runBrowserEvidence` with the real driver and the plan's measure assertions: the pictures as before, and the run of both sides;
//   2. the capture program once per side, as the worker runs it (`runCapture`): the base side's first reads planted in the change's canary through the plan (`measureBase`), never shared memory;
//   3. the upload, the broker's digest binding, BV1's proof rule over the run, the card's facts lines and outline, and the pull request's line: no page text anywhere.
import { createServer } from "node:net";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS, DEFAULT_PAGE_MEASURE_POLICY, decodeBrowserEvidenceUpload, encodeBrowserEvidenceUpload, pageMeasureAssertionsOf, pageMeasureFactRows, pageMeasureProofOf, readPageMeasureRun,
  type BrowserEvidenceExecutorLine, type BrowserEvidenceExecutorPlan, type PageMeasureCheck,
} from "../../packages/contracts/src/index.js";
import { runBrowserEvidence } from "../../packages/verifier/src/executor/browser-evidence.js";
import { createChromiumEvidenceDriver, startProjectApp, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { runCapture } from "../../packages/verifier/src/executor/browser-evidence-entry.js";
import { pageMeasuresDigestOf, withPageMeasuresDigest } from "../../packages/broker/src/core/proof/page-checks-digest.js";
import { chromiumMustBeInstalledOnCi, haveChromium, skipWithoutChromium } from "../support/chromium-required.js";

chromiumMustBeInstalledOnCi();
const policy = DEFAULT_PAGE_MEASURE_POLICY;
const FIXTURE = join(process.cwd(), "tests/fixtures/page-measure-app");
const GREEN = "#16a34a";
const badge = { text: "SHIPPED", caseSensitive: true } as const;
const CHECKS: PageMeasureCheck[] = [
  { id: "pm1", proves: ["c1"], route: "/", expect: [{ kind: "visible", by: badge }, { kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: { hex: GREEN } } }, { kind: "layout", by: { role: "heading", name: "Orders" }, test: { op: "widthAtMost", px: 1270 } }] },
  { id: "pm2", proves: ["c2"], route: "/", viewport: { preset: "phone" }, expect: [{ kind: "fits", inside: [{ text: "Order 7" }] }] },
];
const CLAIMS = [{ claimId: "c1", text: "The status shows SHIPPED on a green badge" }, { claimId: "c2", text: "The orders table fits a phone" }];
const ASSERTIONS = pageMeasureAssertionsOf(CHECKS);
const PAGE_WORDS = /shipped|SHIPPED|Order 7|Fixture Customer|\$12/u;

let browser: Browser | undefined;
beforeAll(async () => { if (haveChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
});
const startSide = (side: "before" | "after", port: number) => startProjectApp({ command: `"${process.execPath}" ../../page-checks-app/server.mjs`, cwd: join(FIXTURE, side), port, readyPath: "/health", timeoutMs: 20_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
const driverFor = (port: number) => {
  const apps = new Map<string, ProjectApp>();
  return createChromiumEvidenceDriver({
    browser: browser!, origin: `http://127.0.0.1:${String(port)}`,
    app: {
      async start(side) { const started = await startSide(side, port); if (started.status === "ready") apps.set(side, started.app); return started.status; },
      async stop(side) { await apps.get(side)?.stop(); apps.delete(side); },
    },
  });
};
const REVIEWS = [
  { status: "reviewed" as const, claimId: "c1", reviewerId: "reviewer", policyId: policy.id, verdict: "agrees" as const, checkIds: ["pm1"] },
  { status: "reviewed" as const, claimId: "c2", reviewerId: "reviewer", policyId: policy.id, verdict: "agrees" as const, checkIds: ["pm2"] },
];

describe.skipIf(skipWithoutChromium)("BV5 end to end in a real Chromium: measure checks through the pictures' run to the card", () => {
  it("runBrowserEvidence keeps the pictures and the run of both sides; through the upload and the broker's binding, BV1 proves both claims and the card says what was measured", async () => {
    const captured = await runBrowserEvidence({ isolation: "sandbox", routes: ["/"], notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], driver: driverFor(await freePort()), measures: ASSERTIONS });
    expect(captured.routes[0]?.status).toBe("shown");
    const decoded = decodeBrowserEvidenceUpload(encodeBrowserEvidenceUpload(captured));
    const bound = withPageMeasuresDigest(decoded, pageMeasuresDigestOf(CHECKS));
    const run = readPageMeasureRun(bound.measureRun)!;
    expect(run.outcomes.map((row) => [row.id, row.before.result, row.after.result, row.canary])).toEqual([
      ["pm1.1", "fail", "pass", undefined], ["pm1.2", "fail", "pass", "caught"], ["pm1.3", "pass", "pass", undefined], ["pm2.1", "fail", "pass", "caught"],
    ]);
    const proof = pageMeasureProofOf({ checks: CHECKS, claims: CLAIMS, run, reviews: REVIEWS, notReviewers: ["builder"], policy });
    expect(proof.map((row) => [row.claimId, row.result])).toEqual([["c1", "proven"], ["c2", "proven"]]);
    const rows = pageMeasureFactRows({ checks: CHECKS, run, policy });
    expect(rows.find((row) => row.id === "pm1.2")?.facts).toBe('"SHIPPED" background colour: was not there, is now green (22, 163, 74). Looked at on a 1280 px screen.');
    expect(rows.find((row) => row.id === "pm2.1")?.facts).toMatch(/^Page width: was \d+ px wider than the screen, is now fits the screen\. Looked at on a 375 px screen\.$/u);
    // The heading's box is outlined on the 1280 px pictures; nothing measured at 375 px is drawn on them.
    expect(rows.find((row) => row.id === "pm1.3")?.outline?.after?.width).toBeGreaterThan(0);
    expect(rows.find((row) => row.id === "pm2.1")?.outline).toBeUndefined();
    expect(JSON.stringify(bound.measureRun)).not.toMatch(PAGE_WORDS);
  }, 180_000);

  it("the capture program, once per side as the worker runs it: the change's canary plants the base side's read sent in the plan, and only typed lines leave", async () => {
    const plan = (side: "before" | "after", port: number, measureBase?: BrowserEvidenceExecutorPlan["measureBase"]): BrowserEvidenceExecutorPlan => ({
      port, readyPath: "/health", routes: ["/"], maskSelectors: [], runMs: 90_000, pageMs: 15_000, measureSide: side,
      measures: ASSERTIONS.map((assertion) => ({ id: assertion.id, route: assertion.route, ...(assertion.viewport === undefined ? {} : { viewport: assertion.viewport }), steps: [...assertion.steps], expectation: assertion.expectation })),
      ...(measureBase === undefined ? {} : { measureBase }),
    });
    const sideLines = async (side: "before" | "after", measureBase?: BrowserEvidenceExecutorPlan["measureBase"]) => {
      const port = await freePort();
      const started = await startSide(side, port);
      expect(started.status).toBe("ready");
      try {
        const driver = createChromiumEvidenceDriver({ browser: browser!, origin: `http://127.0.0.1:${String(port)}`, app: { start: async () => "ready", stop: async () => undefined }, ...(measureBase === undefined ? {} : { measureBase: new Map(measureBase.map((entry) => [entry.id, entry.read])) }) });
        return await runCapture(plan(side, port, measureBase), { waitReady: async () => "ready", driver });
      } finally { if (started.status === "ready") await started.app.stop(); }
    };
    const measures = (lines: BrowserEvidenceExecutorLine[]) => lines.filter((line): line is Extract<BrowserEvidenceExecutorLine, { t: "measure" }> => line.t === "measure");
    const before = measures(await sideLines("before"));
    expect(before.map((line) => [line.id, line.side.result, line.canary])).toEqual([["pm1.1", "fail", undefined], ["pm1.2", "fail", undefined], ["pm1.3", "pass", undefined], ["pm2.1", "fail", undefined]]);
    const base = before.flatMap((line) => (line.side.result === "could_not_check" || line.side.reads[0] === undefined ? [] : [{ id: line.id, read: line.side.reads[0] }]));
    const after = measures(await sideLines("after", base));
    expect(after.map((line) => [line.id, line.side.result, line.canary])).toEqual([["pm1.1", "pass", undefined], ["pm1.2", "pass", "caught"], ["pm1.3", "pass", undefined], ["pm2.1", "pass", "caught"]]);
    expect(JSON.stringify([...before, ...after])).not.toMatch(PAGE_WORDS);
  }, 180_000);
});
