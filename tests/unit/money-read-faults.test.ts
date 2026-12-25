// MONEY-READ (Batch A, L2): fault injection over EVERY money read of the model gateway (`MONEY_READS`). Each read is asked the same faults: a timeout, a 5xx, a 4xx, a bad body and a slow answer. For each:
//   - it fails CLOSED with its own fixed answer (never a figure, never a default), and its own words;
//   - it is retried only where that is safe: a read that FAILED (no answer in time, a 5xx) is asked exactly once more; an answer that was received and cannot be used (a 4xx, a bad body) is asked once;
//     a request with a side effect that rides the same client (a company write, a reachable-models refresh) is never asked again;
//   - one fixed-words line says why (`money_read.failed`: the read, the kind, the reason, the status), and a read saved by its retry says so (`money_read.recovered`).
// A read added to `MONEY_READS` without a harness here fails the first test: the list and the harnesses must match.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MONEY_READS, MONEY_READ_POLICY, type MoneyReadName } from "../../packages/broker/src/core-host/gateway-read-retry.js";
import { COMPANY_TASK_CAP_READ_FAILED, companyTaskFiguresStrictReader } from "../../packages/broker/src/core-host/company-task-cap-read.js";
import { runPriceRead } from "../../packages/broker/src/core-host/run-price-http.js";
import { previewRateQuoteReader } from "../../packages/broker/src/core-host/start-estimates-rate-read.js";
import { gatewayRateQuoteReader } from "../../packages/broker/src/core-host/gateway-quote-http.js";
import { OFFERED_MODELS_READ_FAILED, offeredModelsReader } from "../../packages/broker/src/core-host/offered-models-http.js";
import { UPKEEP_CAP_READ_FAILED, upkeepCapHttpReader } from "../../packages/broker/src/core-host/upkeep-cap-http.js";
import { gatewayRunChargesReader } from "../../packages/broker/src/core-host/gateway-run-charges-http.js";
import { companyRecordsGateway } from "../../packages/broker/src/core-host/company-records-gateway.js";
import { reachableModelsReader } from "../../packages/broker/src/core-host/gateway-reachable-models-http.js";
import { createGatewaySourcePinProbe, type HealthGet } from "../../packages/broker/src/core-host/gateway-capabilities.js";
import { COMPANY_RECORDS_WORDS } from "@preplabsai/rovara-code-api";
import { claimVector, signingWorld } from "../support/model-gateway.js";
import { COMPANY_A } from "../support/session-machines-world.js";

const A = COMPANY_A;
const GATEWAY = "https://gateway.example.test";
const TRY_MS = 60;
const w = signingWorld();
const v = claimVector();
const NOW = Date.parse("2026-11-18T12:01:00.000Z");

// The client gives a second try only while more than half a try is left of the two tries' time (`readMoney`: `left`, counted from `Date.now()`), and TRY_MS is short so the suite is quick. On a loaded machine the first
// try's timer fires late, the time left drops under that half, and the retry this file asserts is not made (it failed once on CI with calls 1 for 2). So the Date stands still here (the Date only: the tries' timers run
// as ever): the time the client counts is then the tries' own, never the machine's lateness, and what is bounded by the real clock (`elapsed`, below) is measured with performance.now().
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"], now: NOW }); });
afterAll(() => { vi.useRealTimers(); });

type Fault = "timeout" | "5xx" | "4xx" | "bad_body" | "slow";
const hangsUntilAborted = (signal: AbortSignal | null | undefined): Promise<Response> => new Promise((_resolve, reject) => { signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

const price = { companyId: A, model: "company-alias", provider: "bedrock", sourceId: "operator-ai", connectionRevision: "r1", catalogModel: "zai.glm-5", snapshotHash: "a".repeat(64), snapshotVersion: 7, inputUsdPerMillion: 10, outputUsdPerMillion: 40, cacheWriteUsdPerMillion: 30, cacheReadUsdPerMillion: 2, expiresAt: NOW + 300_000 };
const quote = { state: "available", value: { version: 1, currency: "USD", unit: "micros_per_million_tokens", model: { provider: "anthropic", modelId: "claude-sonnet-4-6" }, source: { kind: "company_key", id: "key-1", name: "Company AI", provider: "anthropic", connectionRevision: "1" }, ref: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: "2026-11-18T11:00:00.000Z" }, asOf: "2026-11-18T12:00:00.000Z", expiresAt: "2026-11-18T12:05:00.000Z", region: "global", base: { input: 1, output: 2, cacheRead: 1, cacheWrite5m: 2, cacheWrite1h: 3 }, longContext: [], derived: [] } };

/**
 * One read's harness: how to ask it over a given fetch (or health get) and how to read what it answered: `figure` when it gave a reading, `closed` (with the words it carries) when it failed closed. `ok`: a valid 200 body
 * the slow fault's second try answers with (undefined: the read's valid body is long; its second try answers a 4xx instead, which still shows the retry was made and the answer is the second try's).
 */
interface Harness { ask(fetchImpl: typeof fetch, log: (entry: Record<string, unknown>) => void): Promise<unknown>; outcome(result: unknown): { figure: boolean; words?: string }; ok?: unknown; fourXX?: number }
const closedBy = (words: string) => (result: unknown) => (result instanceof Error ? { figure: false, words: result.message } : { figure: true, words }) as { figure: boolean; words?: string };
const signing = () => ({ signer: w.signer, issuer: v.iss });
const common = (fetchImpl: typeof fetch, log: (entry: Record<string, unknown>) => void) => ({ gatewayUrl: GATEWAY, fetch: fetchImpl, timeoutMs: TRY_MS, retryPauseMs: 1, log, now: () => NOW });

const HARNESSES: Record<MoneyReadName, Harness> = {
  task_cap: {
    ask: (fetchImpl, log) => companyTaskFiguresStrictReader({ ...common(fetchImpl, log), issuer: v.iss, signer: w.signer })(A, "web").catch((error: unknown) => error),
    outcome: closedBy(COMPANY_TASK_CAP_READ_FAILED), ok: { version: 1, company: A, project: "web", taskCapMicros: 2_000_000 },
  },
  run_price: {
    ask: (fetchImpl, log) => runPriceRead({ ...common(fetchImpl, log), issuer: v.iss, signer: w.signer })(A, "company-alias"),
    outcome: (result) => ("priceMiss" in (result as object) ? { figure: false, words: (result as { priceMiss: string }).priceMiss } : { figure: true }), ok: { runPrice: price },
  },
  rate_quote: {
    ask: (fetchImpl, log) => previewRateQuoteReader({ ...common(fetchImpl, log), issuer: v.iss, signer: w.signer })(A, "claude-sonnet-4-6"),
    outcome: (result) => ((result as { state?: string }).state === "read_failed" ? { figure: false, words: "read_failed" } : { figure: true }), ok: quote,
  },
  pricing_quote: {
    ask: (fetchImpl, log) => gatewayRateQuoteReader({ ...common(fetchImpl, log), signing })(A, "claude-sonnet-4-6"),
    outcome: (result) => (result === undefined ? { figure: false, words: "no quote" } : { figure: true }), ok: quote,
  },
  offered_models: {
    ask: (fetchImpl, log) => offeredModelsReader({ ...common(fetchImpl, log), issuer: v.iss, signer: w.signer }).offered(A).catch((error: unknown) => error),
    outcome: closedBy(OFFERED_MODELS_READ_FAILED),
  },
  upkeep_cap: {
    ask: (fetchImpl, log) => upkeepCapHttpReader({ ...common(fetchImpl, log), issuer: v.iss, signer: w.signer, companyId: A }).read("web").catch((error: unknown) => error),
    outcome: closedBy(UPKEEP_CAP_READ_FAILED), ok: { version: 1, company: A, project: "web", month: "2026-11", enforced: true, limitMicros: 5_000_000, spentMicros: 1_000 },
  },
  run_charges: {
    ask: (fetchImpl, log) => gatewayRunChargesReader({ ...common(fetchImpl, log), signing })(A, "task-1", "op-1"),
    outcome: (result) => (result === undefined ? { figure: false, words: "no figure" } : { figure: true }), ok: { version: 1, operationId: "op-1", seen: true, complete: true, indexedSince: "2026-11-01T00:00:00.000Z", receipts: [] }, fourXX: 403,
  },
  company_records: {
    ask: (fetchImpl, log) => companyRecordsGateway({ ...common(fetchImpl, log), signing }).read(A).catch((error: unknown) => error),
    outcome: closedBy(COMPANY_RECORDS_WORDS.unavailable), fourXX: 403,
  },
  company_spend: {
    ask: (fetchImpl, log) => companyRecordsGateway({ ...common(fetchImpl, log), signing }).spend(A, "2026-11").catch((error: unknown) => error),
    outcome: closedBy(COMPANY_RECORDS_WORDS.unavailable), ok: { company: A, month: "2026-11", spentMicros: 10, estimatedMicros: 0, sources: [], steps: [] }, fourXX: 403,
  },
  reachable_models: {
    ask: (fetchImpl, log) => reachableModelsReader({ ...common(fetchImpl, log), signing }).read(A),
    outcome: (result) => (result === undefined ? { figure: false, words: "no snapshot" } : { figure: true }), ok: { state: "none" },
  },
  gateway_capabilities: {
    // The probe asks over its own fresh-connection get: the fetch's answer is turned into the get's (`undefined` for no answer, as the real get resolves).
    ask: (fetchImpl, log) => createGatewaySourcePinProbe({ gatewayUrl: GATEWAY, asks: 1, timeoutMs: TRY_MS, pauseMs: 1, log, get: healthOver(fetchImpl) })(),
    outcome: (result) => (result === true ? { figure: true } : { figure: false, words: "not confirmed" }), ok: { sourcePin: true },
  },
};

/** A health get over a fetch: the status and body it answers, or undefined when the fetch fails or is aborted at the try's end. */
function healthOver(fetchImpl: typeof fetch): HealthGet {
  return async (url, timeoutMs) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try { const response = await fetchImpl(url, { signal: abort.signal }); return { status: response.status, body: await response.text() }; } catch { return undefined; } finally { clearTimeout(timer); }
  };
}

/** A fetch that answers each try by the fault, counting the tries. */
function faulty(fault: Fault, harness: Harness): { fetchImpl: typeof fetch; calls: () => number } {
  let calls = 0;
  const answers: Record<Fault, (call: number, signal: AbortSignal | null | undefined) => Promise<Response>> = {
    timeout: (_call, signal) => hangsUntilAborted(signal),
    "5xx": async () => json({ error: { code: "UPSTREAM_BUSY" } }, 503),
    "4xx": async () => json({ error: { code: "FORBIDDEN_SCOPE" } }, harness.fourXX ?? 400),
    bad_body: async () => new Response("this is not json {", { status: 200 }),
    slow: async (call, signal) => (call === 1 ? hangsUntilAborted(signal) : harness.ok === undefined ? json({ error: { code: "FORBIDDEN_SCOPE" } }, harness.fourXX ?? 400) : json(harness.ok)),
  };
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => { calls += 1; return answers[fault](calls, init?.signal); }) as unknown as typeof fetch;
  return { fetchImpl, calls: () => calls };
}

async function run(read: MoneyReadName, fault: Fault) {
  const harness = HARNESSES[read];
  const logs: Array<Record<string, unknown>> = [];
  const { fetchImpl, calls } = faulty(fault, harness);
  const started = performance.now();
  const result = await harness.ask(fetchImpl, (entry) => logs.push(entry));
  return { outcome: harness.outcome(result), calls: calls(), logs, elapsed: performance.now() - started, failed: logs.find((entry) => entry["event"] === "money_read.failed") };
}

describe("every money read goes through the one client and fails closed under every fault", () => {
  it("the list of money reads and the harnesses match (a new read cannot skip this test)", () => {
    expect(Object.keys(HARNESSES).sort()).toEqual([...MONEY_READS].sort());
    for (const read of MONEY_READS) expect(MONEY_READ_POLICY[read].retry, `${read} is a read with no side effect`).toBe(true);
  });

  describe.each([...MONEY_READS])("%s", (read) => {
    it("a timeout: fails closed with its own words, asked exactly once more, bounded, reason logged", async () => {
      const result = await run(read, "timeout");
      expect(result.outcome.figure).toBe(false);
      expect(result.calls).toBe(2);
      expect(result.elapsed).toBeLessThan(TRY_MS * 2 + 500);
      // (The probe's own get may give up a moment before the client does: then it is "no answer" over the network, the same failed read.)
      expect(result.failed).toMatchObject({ read, kind: "read_failed", tries: 2 });
      expect(String(result.failed?.["reason"])).toMatch(read === "gateway_capabilities" ? /^(timeout|network)$/u : /^timeout$/u);
    });
    it("a 5xx: fails closed, asked exactly once more, the status and the gateway's code logged", async () => {
      const result = await run(read, "5xx");
      expect(result.outcome.figure).toBe(false);
      expect(result.calls).toBe(2);
      expect(result.failed).toMatchObject({ read, kind: "read_failed", reason: "status", status: 503, ...(read === "gateway_capabilities" ? {} : { bodyReason: "UPSTREAM_BUSY" }) });
    });
    it("a 4xx: fails closed, never asked again (an answer, not a failed read), the status logged", async () => {
      const result = await run(read, "4xx");
      expect(result.outcome.figure).toBe(false);
      expect(result.calls).toBe(1);
      // The probe reads a 4xx health answer as a plain "no" (the gateway answered): nothing failed to be read.
      if (read !== "gateway_capabilities") expect(result.failed).toMatchObject({ read, kind: "unusable", reason: "status" });
    });
    it("a bad body: fails closed, never asked again", async () => {
      const result = await run(read, "bad_body");
      expect(result.outcome.figure).toBe(false);
      expect(result.calls).toBe(1);
      if (read !== "gateway_capabilities") expect(result.failed).toMatchObject({ read, kind: "unusable" });
    });
    it("a slow answer: the try is given up at its time and asked once more; the second try's answer is what counts", async () => {
      const result = await run(read, "slow");
      expect(result.calls).toBe(2);
      expect(result.outcome.figure).toBe(HARNESSES[read].ok !== undefined);
      if (HARNESSES[read].ok !== undefined) expect(result.logs.some((entry) => entry["event"] === "money_read.recovered" && entry["read"] === read)).toBe(true);
    });
  });

  it("the words a closed read carries are its own fixed sentence, never the gateway's text", async () => {
    for (const read of ["task_cap", "offered_models", "upkeep_cap", "company_records"] as const) {
      for (const fault of ["timeout", "5xx", "4xx", "bad_body"] as const) {
        const result = await run(read, fault);
        expect(result.outcome.words, `${read} ${fault}`).not.toContain("UPSTREAM_BUSY");
        expect(result.outcome.words, `${read} ${fault}`).not.toContain("FORBIDDEN_SCOPE");
      }
    }
    // The run price says WHY there is no price: a failed read and an unusable answer are different reasons (never one "does not know this model's price" for both).
    expect((await run("run_price", "5xx")).outcome.words).toBe("read_failed");
    expect((await run("run_price", "4xx")).outcome.words).toBe("unusable");
  });

  it("a request with a side effect that rides the same client is never asked again: a company write, a reachable-models refresh", async () => {
    let calls = 0;
    const busy = (async () => { calls += 1; return json({}, 503); }) as unknown as typeof fetch;
    const records = companyRecordsGateway({ gatewayUrl: GATEWAY, fetch: busy, timeoutMs: TRY_MS, retryPauseMs: 1, log: () => undefined, signing });
    await expect(records.writeLimits(A, { by: "person", requestId: "r1", rows: [] })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(calls).toBe(1);
    calls = 0;
    expect(await reachableModelsReader({ gatewayUrl: GATEWAY, fetch: busy, timeoutMs: TRY_MS, retryPauseMs: 1, log: () => undefined, signing }).refresh(A)).toBeUndefined();
    expect(calls).toBe(1);
  });
});
