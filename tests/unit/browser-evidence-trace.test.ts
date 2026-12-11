import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_CHECK_ID, BROWSER_EVIDENCE_FAILED_REQUESTS_UNIT, BROWSER_TRACE_LIMITS, BrowserTraceSchema, EMPTY_BROWSER_TRACE, EvidencePackV2Schema, addBrowserEvidenceToPack, browserEvidenceCheck, browserEvidenceLines,
  browserEvidenceOutcomeOfPack, browserEvidencePanelOf, browserTraceFindings, browserTraceWords, checkedBrowserEvidenceCaptured, createBrowserTraceRecorder, decodeBrowserEvidenceUpload, encodeBrowserEvidenceUpload,
  safeTracePath, safeTraceText, BrowserEvidenceExecutorLineSchema,
  type BrowserEvidenceCaptured, type BrowserEvidenceOutcome, type BrowserTrace, type EvidencePackV2,
} from "@agentx/contracts";

// M10 (PLAN.md 14.1): the app loop's traces. A page's console errors and warnings and its failed requests are kept for the before and the after visit, so a planted console error is caught.

const sha = (seed: string) => createHash("sha256").update(seed).digest("hex");
const jpegBytes = (seed: string) => Uint8Array.from([0xff, 0xd8, 0xff, ...Buffer.from(seed)]);
const shot = (seed: string) => ({ sha256: sha(seed), bytes: jpegBytes(seed) });
const ref = (seed: string) => ({ kind: "jpeg" as const, sha256: sha(seed), bytes: 10, retentionClass: "evidence-std" as const });

const recorded = (feed: (recorder: ReturnType<typeof createBrowserTraceRecorder>) => void): BrowserTrace => {
  const recorder = createBrowserTraceRecorder();
  feed(recorder);
  return recorder.trace();
};

describe("the trace recorder", () => {
  it("keeps console errors and warnings (other levels are ignored) and counts equal lines once", () => {
    const trace = recorded((r) => {
      r.consoleMessage("error", "TypeError: x is undefined"); r.consoleMessage("error", "TypeError: x is undefined"); r.consoleMessage("warning", "deprecated"); r.consoleMessage("log", "hello"); r.consoleMessage("info", "hi");
    });
    expect(trace.consoleLines).toEqual([{ level: "error", text: "TypeError: x is undefined", count: 2 }, { level: "warning", text: "deprecated", count: 1 }]);
    expect(trace.consoleErrors).toBe(2);
    expect(trace.consoleWarnings).toBe(1);
    expect(trace.truncated).toBe(false);
  });

  it("keeps a response of 400 or more and a failed request (status 0); a good response is not a trace", () => {
    const trace = recorded((r) => {
      r.request("GET", "http://127.0.0.1:3000/api/orders", 200); r.request("GET", "http://127.0.0.1:3000/api/orders", 304); r.request("POST", "http://127.0.0.1:3000/api/orders", 500);
      r.request("GET", "http://127.0.0.1:3000/missing.png", 404); r.request("GET", "http://127.0.0.1:3000/live", 0);
    });
    expect(trace.requests).toEqual([
      { method: "POST", path: "/api/orders", status: 500, count: 1 }, { method: "GET", path: "/missing.png", status: 404, count: 1 }, { method: "GET", path: "/live", status: 0, count: 1 },
    ]);
    expect(trace.failedRequests).toBe(3);
  });

  it("keeps the path only: no query, no fragment, id-like pieces become :id", () => {
    expect(safeTracePath("http://127.0.0.1:3000/api/orders/1234567?token=abcd#x")).toBe("/api/orders/:id");
    expect(safeTracePath("/api/users/3f2b1c9e-8a4d-4c6e-9b1a-0a1b2c3d4e5f/files")).toBe("/api/users/:id/files");
    expect(safeTracePath("/v2/items/a3f9c0de12ab45ef")).toBe("/v2/items/:id");
    expect(safeTracePath("not an address \u0000")).toMatch(/^\//u);
    expect(safeTracePath(42)).toBe("/");
    expect(safeTracePath(`/${"a".repeat(500)}`).length).toBeLessThanOrEqual(BROWSER_TRACE_LIMITS.path);
  });

  describe("a secret in a path is redacted (review of #2060)", () => {
    // Built at run time: no secret-shaped literal sits in the file.
    const JWT = [btoa('{"alg":"HS256","typ":"JWT"}'), btoa('{"sub":"1234567890","name":"Jane"}'), "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].map((part) => part.replace(/=+$/u, "")).join(".");
    const STRIPE = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
    it.each([
      ["a JWT (its dots stop the id match)", `/api/session/${JWT}/refresh`, JWT],
      ["an email address", "/api/users/jane.doe@example.com/profile", "jane.doe@example.com"],
      ["a session id as a path parameter", "/app/home;jsessionid=A1B2C3D4E5F6A7B8C9D0", "A1B2C3D4E5F6A7B8C9D0"],
      ["a bearer-like token piece", `/hooks/${STRIPE}/notify`, STRIPE],
      ["a short vendor token", "/callback/ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
      ["a key in an address on the app's origin", "http://127.0.0.1:3000/files/AKIAIOSFODNN7EXAMPLE/download", "AKIAIOSFODNN7EXAMPLE"],
    ])("%s", (_name, address, secret) => {
      const path = safeTracePath(address);
      expect(path).not.toContain(secret);
      expect(path.startsWith("/")).toBe(true);
      // The same path through the schema (a producer that forgot) and through the recorder is just as clean.
      const parsed = BrowserTraceSchema.parse({ consoleLines: [], requests: [{ method: "GET", path: address, status: 500, count: 1 }], consoleErrors: 0, consoleWarnings: 0, failedRequests: 1, truncated: false });
      expect(parsed.requests[0]!.path).not.toContain(secret);
      const recorder = createBrowserTraceRecorder();
      recorder.request("GET", address, 500);
      expect(JSON.stringify(recorder.trace())).not.toContain(secret);
    });
  });

  describe("a short token after a one-time-link word, and a long random piece, are redacted", () => {
    it.each([
      ["/reset/k3j9x", "k3j9x"], ["/reset/abcdefgh", "abcdefgh"], ["/auth/verify/Zx81Qp", "Zx81Qp"], ["/verify-email/tok55a", "tok55a"], ["/invitations/winter", "winter"], ["/invite/a1b2c3", "a1b2c3"],
      ["/magic-link/qwerty12", "qwerty12"], ["/magic/xyzzy", "xyzzy"], ["/api/token/abc12", "abc12"], ["/confirm/mellow", "mellow"], ["/Reset/AbC9", "AbC9"], ["/verify/email/k3j9x", "k3j9x"],
      ["/files/Xk29fLq8Zr4Tn7Wp/download", "Xk29fLq8Zr4Tn7Wp"], ["/s/9fK2mQx7Lp3VbN1c", "9fK2mQx7Lp3VbN1c"],
    ])("%s", (address, secret) => {
      expect(safeTracePath(address)).not.toContain(secret);
      expect(safeTracePath(`http://127.0.0.1:3000${address}?x=1`)).toContain(":id");
      expect(safeTraceText(`Failed to load https://app.test${address}?x=1 (404)`)).not.toContain(secret);
    });

    it("keeps the words around the token and the plain pages", () => {
      expect(safeTracePath("/reset/k3j9x/confirm")).toBe("/reset/:id/confirm");
      expect(safeTracePath("/reset/password")).toBe("/reset/password");
      expect(safeTracePath("/verify/email")).toBe("/verify/email");
      expect(safeTracePath("/invitations")).toBe("/invitations");
      expect(safeTracePath("/api/orders/pending")).toBe("/api/orders/pending");
      expect(safeTracePath("/settings/notification")).toBe("/settings/notification");
      expect(safeTracePath("/settings/notification-preferences")).toBe("/settings/notification-preferences");
      expect(safeTracePath("/assets/index-4f8a9c2b.js")).toBe("/assets/index-4f8a9c2b.js");
      expect(safeTraceText("failed https://app.test/api/orders/pending now")).toBe("failed https://app.test/api/orders/pending now");
    });

    it("the schema and the recorder apply the same rule", () => {
      const parsed = BrowserTraceSchema.parse({ consoleLines: [], requests: [{ method: "GET", path: "/reset/k3j9x", status: 404, count: 1 }], consoleErrors: 0, consoleWarnings: 0, failedRequests: 1, truncated: false });
      expect(parsed.requests[0]!.path).toBe("/reset/:id");
      const recorder = createBrowserTraceRecorder();
      recorder.request("GET", "http://127.0.0.1:3000/reset/k3j9x", 404);
      expect(recorder.trace().requests[0]!.path).toBe("/reset/:id");
    });
  });

  it("makes console text safe: one line, no control characters, no query string in an address, redacted, cut", () => {
    expect(safeTraceText("boom\n\tat x‮")).toBe("boom at x");
    expect(safeTraceText("failed https://app.test/api/orders/1?token=abcd1234&x=1 now")).toBe("failed https://app.test/api/orders/1 now");
    expect(safeTraceText("x".repeat(500))).toHaveLength(BROWSER_TRACE_LIMITS.text);
    expect(safeTraceText("key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH leaked")).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(safeTraceText(undefined)).toBe("");
  });

  it("holds each list to its limit, counts every event in the totals and says it was cut", () => {
    const trace = recorded((r) => {
      for (let n = 0; n < 20; n += 1) { r.consoleMessage("error", `error ${String(n)}`); r.request("GET", `/missing-${String(n)}`, 404); }
    });
    expect(trace.consoleLines).toHaveLength(BROWSER_TRACE_LIMITS.consoleLines);
    expect(trace.requests).toHaveLength(BROWSER_TRACE_LIMITS.requests);
    expect(trace.consoleErrors).toBe(20);
    expect(trace.failedRequests).toBe(20);
    expect(trace.truncated).toBe(true);
    expect(BrowserTraceSchema.safeParse(trace).success).toBe(true);
  });

  it("stops recording when told to (what the frozen, cut-off page does is not the change's)", () => {
    const recorder = createBrowserTraceRecorder();
    recorder.consoleMessage("error", "before the freeze");
    recorder.stop();
    recorder.consoleMessage("error", "after the freeze");
    recorder.request("GET", "/x", 0);
    expect(recorder.trace()).toMatchObject({ consoleErrors: 1, failedRequests: 0 });
  });
});

describe("the trace schema", () => {
  it("makes text and paths safe again on every read, so a producer that forgot cannot put a query string in the pack", () => {
    const read = BrowserTraceSchema.parse({ consoleLines: [{ level: "error", text: "see https://a.test/x?token=abcd1234", count: 1 }], requests: [{ method: "GET", path: "/orders/1234567?x=1", status: 500, count: 1 }], consoleErrors: 1, consoleWarnings: 0, failedRequests: 1, truncated: false });
    expect(read.consoleLines[0]?.text).toBe("see https://a.test/x");
    expect(read.requests[0]?.path).toBe("/orders/:id");
  });

  it("refuses a trace whose totals are below the lists, an unknown level, a good status and unknown keys", () => {
    const good = { consoleLines: [{ level: "error", text: "x", count: 3 }], requests: [], consoleErrors: 3, consoleWarnings: 0, failedRequests: 0, truncated: false };
    expect(BrowserTraceSchema.safeParse(good).success).toBe(true);
    expect(BrowserTraceSchema.safeParse({ ...good, consoleErrors: 2 }).success).toBe(false);
    expect(BrowserTraceSchema.safeParse({ ...good, consoleLines: [{ level: "log", text: "x", count: 1 }] }).success).toBe(false);
    expect(BrowserTraceSchema.safeParse({ ...good, requests: [{ method: "GET", path: "/", status: 200, count: 1 }], failedRequests: 1 }).success).toBe(false);
    expect(BrowserTraceSchema.safeParse({ ...good, extra: 1 }).success).toBe(false);
  });
});

const clean = EMPTY_BROWSER_TRACE;
const planted: BrowserTrace = recorded((r) => { r.consoleMessage("error", "fixture: a console error on the new page"); r.request("GET", "/api/orders/1234567", 500); r.consoleMessage("warning", "deprecated call"); });

describe("a planted console error is caught", () => {
  it("is new when the after visit has it and the before visit did not", () => {
    const found = browserTraceFindings(clean, planted);
    expect(found.newConsoleErrors).toBe(1);
    expect(found.newFailedRequests).toBe(1);
    expect(found.newConsole.map((row) => row.text)).toContain("fixture: a console error on the new page");
    expect(browserTraceWords(found)).toBe("1 new console error, 1 new failed request");
  });

  it("is not new when the base code printed it too, and a clean page has nothing new", () => {
    expect(browserTraceFindings(planted, planted)).toMatchObject({ newConsoleErrors: 0, newFailedRequests: 0 });
    expect(browserTraceWords(browserTraceFindings(planted, planted))).toBeUndefined();
    expect(browserTraceWords(browserTraceFindings(clean, clean))).toBeUndefined();
  });

  it("counts a line that happened more often only as new when its text is new", () => {
    const twice = recorded((r) => { r.consoleMessage("error", "boom"); r.consoleMessage("error", "boom"); });
    const once = recorded((r) => { r.consoleMessage("error", "boom"); });
    expect(browserTraceFindings(once, twice).newConsoleErrors).toBe(0);
  });
});

const outcome = (trace?: { before: BrowserTrace; after: BrowserTrace }): BrowserEvidenceOutcome => ({
  isolation: "sandbox", durationMs: 4_200,
  routes: [{ route: "/trace", status: "shown", before: ref("a"), after: ref("b"), consoleErrors: { before: trace?.before.consoleErrors ?? 0, after: trace?.after.consoleErrors ?? 0 }, ...(trace === undefined ? {} : { trace }) }],
  notShown: [], moreNotShown: 0,
});
const basePack = (): EvidencePackV2 => ({
  schemaVersion: 2, candidate: { digest: sha("c"), repositories: [] }, producer: { edition: "code", isolation: "sandbox" }, level: { reached: "sandbox_only", required: [] }, result: "verified",
  checks: [{ id: "unit", kind: "test", label: "Unit tests", before: "failed", after: "passed", class: "fixed", durationMs: 10 }], notTested: [],
});

describe("the evidence carries the traces", () => {
  const traced = outcome({ before: clean, after: planted });

  it("puts each page's trace and its failed request counts in the visual check, and the pack still validates", () => {
    const { check } = browserEvidenceCheck(traced);
    expect(check.kind).toBe("visual");
    expect(check.traces).toEqual([{ id: "/trace", before: clean, after: planted }]);
    expect(check.measures).toEqual([
      { name: "/trace", unit: "console errors", base: 0, head: 1, direction: "down_good" },
      { name: "/trace", unit: BROWSER_EVIDENCE_FAILED_REQUESTS_UNIT, base: 0, head: 1, direction: "down_good" },
    ]);
    expect(EvidencePackV2Schema.safeParse(addBrowserEvidenceToPack(basePack(), traced)).success).toBe(true);
  });

  it("is unchanged for a run with no traces (an older worker): no traces part, no failed request measure", () => {
    const { check } = browserEvidenceCheck(outcome());
    expect(check.traces).toBeUndefined();
    expect(check.measures).toEqual([{ name: "/trace", unit: "console errors", base: 0, head: 0, direction: "down_good" }]);
  });

  it("reads back from the pack as the outcome, with the trace and its totals as the console error counts", () => {
    const pack = addBrowserEvidenceToPack(basePack(), traced);
    const back = browserEvidenceOutcomeOfPack(pack, sha("c"));
    const row = back?.routes[0];
    expect(row?.status).toBe("shown");
    if (row?.status !== "shown") return;
    expect(row.trace).toEqual({ before: clean, after: planted });
    expect(row.consoleErrors).toEqual({ before: 0, after: 1 });
  });

  it("leaves a trace that does not read out of the outcome, never the page", () => {
    const pack = addBrowserEvidenceToPack(basePack(), traced);
    const broken = JSON.parse(JSON.stringify(pack)) as { checks: Array<{ id: string; traces?: unknown[] }> };
    broken.checks.find((check) => check.id === BROWSER_EVIDENCE_CHECK_ID)!.traces = [{ id: "/trace", before: { nonsense: true }, after: {} }];
    const row = browserEvidenceOutcomeOfPack(broken as never, sha("c"))?.routes[0];
    expect(row?.status).toBe("shown");
    expect(row).not.toHaveProperty("trace");
  });

  it("says what is new in words and counts in the pull request, never the page's own text", () => {
    const lines = browserEvidenceLines(traced, {}).join("\n");
    expect(lines).toContain("1 console error after, 1 new console error, 1 new failed request");
    expect(lines).not.toContain("fixture: a console error");
    expect(lines).not.toContain("/api/orders");
    expect(browserEvidenceLines(outcome({ before: planted, after: planted }), {}).join("\n")).not.toContain("new console error");
  });

  it("gives the task page the traces with the new findings in words", () => {
    const panel = browserEvidencePanelOf(traced);
    expect(panel?.traces).toEqual([{ route: "/trace", before: clean, after: planted, words: "1 new console error, 1 new failed request" }]);
    expect(browserEvidencePanelOf(outcome())?.traces).toBeUndefined();
  });
});

describe("the trace travels: executor line, upload and store", () => {
  const captured = (): BrowserEvidenceCaptured => ({
    isolation: "sandbox", durationMs: 100, notShown: [], moreNotShown: 0,
    routes: [{ route: "/trace", status: "shown", before: shot("a"), after: shot("b"), consoleErrors: { before: 0, after: 1 }, trace: { before: clean, after: planted } }],
  });

  it("round-trips through the single upload with the trace", () => {
    const decoded = decodeBrowserEvidenceUpload(encodeBrowserEvidenceUpload(captured()));
    const row = decoded.routes[0];
    expect(row?.status === "shown" ? row.trace : undefined).toEqual({ before: clean, after: planted });
  });

  it("refuses a captured run whose trace is out of bounds, whole", () => {
    const bad = captured();
    const row = bad.routes[0];
    if (row?.status === "shown") row.trace = { before: clean, after: { ...planted, consoleLines: Array.from({ length: 9 }, () => ({ level: "error" as const, text: "x", count: 1 })) } };
    expect(() => checkedBrowserEvidenceCaptured(bad)).toThrow();
  });

  it("the executor's shot line may carry a trace, and a bad one is no line", () => {
    const base = { t: "shot", route: "/trace", ok: true, consoleErrors: 1, jpegBase64: Buffer.from(jpegBytes("a")).toString("base64") };
    expect(BrowserEvidenceExecutorLineSchema.safeParse({ ...base, trace: planted }).success).toBe(true);
    expect(BrowserEvidenceExecutorLineSchema.safeParse(base).success).toBe(true);
    expect(BrowserEvidenceExecutorLineSchema.safeParse({ ...base, trace: { consoleLines: "no" } }).success).toBe(false);
  });
});
