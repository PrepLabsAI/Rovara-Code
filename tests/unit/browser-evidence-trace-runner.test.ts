import { describe, expect, it } from "vitest";
import { createBrowserTraceRecorder, type BrowserTrace } from "@agentx/contracts";
import { BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS } from "../../packages/contracts/src/browser-evidence.js";
import { runBrowserEvidence, type BrowserEvidenceDriver, type BrowserEvidenceSide } from "../../packages/verifier/src/executor/browser-evidence.js";

// M10: the runner keeps a page's trace from each side, reads it whole or leaves it out (the pictures never depend on it), and holds it to the run's credential scan.

const jpegOf = (seed: string) => { const bytes = new Uint8Array(2_000); bytes.set([0xff, 0xd8, 0xff]); bytes.set(new TextEncoder().encode(seed), 3); return bytes; };
const traceOf = (feed: (recorder: ReturnType<typeof createBrowserTraceRecorder>) => void): BrowserTrace => { const recorder = createBrowserTraceRecorder(); feed(recorder); return recorder.trace(); };
const planted = traceOf((r) => { r.consoleMessage("error", "fixture: a console error on the new page"); r.request("GET", "/api/orders/1234567", 500); });
const base = { isolation: "sandbox" as const, notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS] };

const driverOf = (trace: (side: BrowserEvidenceSide) => unknown): BrowserEvidenceDriver => ({
  async startApp() { return "ready"; },
  async stopApp() { /* nothing */ },
  async capture(side, route) { return { ok: true, bytes: jpegOf(`${side}${route}`), consoleErrors: side === "after" ? 1 : 0, trace: trace(side) } as never; },
});

describe("runBrowserEvidence keeps the traces", () => {
  it("puts the before and after trace on the shown page", async () => {
    const got = await runBrowserEvidence({ ...base, routes: ["/trace"], driver: driverOf((side) => (side === "after" ? planted : traceOf(() => undefined))) });
    const row = got.routes[0];
    expect(row?.status === "shown" ? row.trace?.after : undefined).toEqual(planted);
    expect(row?.status === "shown" ? row.trace?.before.consoleErrors : undefined).toBe(0);
  });

  it("makes the text safe again here: a query string a driver left in is gone", async () => {
    const dirty = { ...planted, consoleLines: [{ level: "error", text: "see https://a.test/x?token=abcd1234", count: 1 }] };
    const got = await runBrowserEvidence({ ...base, routes: ["/trace"], driver: driverOf((side) => (side === "after" ? dirty : traceOf(() => undefined))) });
    const row = got.routes[0];
    expect(row?.status === "shown" ? row.trace?.after.consoleLines[0]?.text : undefined).toBe("see https://a.test/x");
  });

  it("leaves a trace that does not read out, and still shows the page with its pictures and count", async () => {
    const got = await runBrowserEvidence({ ...base, routes: ["/trace"], driver: driverOf(() => ({ consoleLines: "nonsense" })) });
    const row = got.routes[0];
    expect(row?.status).toBe("shown");
    expect(row).not.toHaveProperty("trace");
    expect(row?.status === "shown" ? row.consoleErrors : undefined).toEqual({ before: 0, after: 1 });
  });

  it("has no trace for a page when only one side gave one", async () => {
    const got = await runBrowserEvidence({ ...base, routes: ["/trace"], driver: driverOf((side) => (side === "after" ? planted : undefined)) });
    expect(got.routes[0]).not.toHaveProperty("trace");
  });

  it("drops a trace that holds what the run's credential scan knows, and keeps the picture", async () => {
    const leaky = traceOf((r) => { r.consoleMessage("error", "login failed for ada with hunter2-secret"); });
    const redactor = { contains: (bytes: Uint8Array) => Buffer.from(bytes).includes(Buffer.from("hunter2-secret")) };
    const got = await runBrowserEvidence({ ...base, routes: ["/trace"], redactor, driver: driverOf((side) => (side === "after" ? leaky : traceOf(() => undefined))) });
    const row = got.routes[0];
    expect(row?.status).toBe("shown");
    expect(row).not.toHaveProperty("trace");
  });
});
