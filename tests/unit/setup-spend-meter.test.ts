// Money, what is left of the old setup run's spend tests (setup-spend-pricing.test.ts and worker-setup-fixes.test.ts F3) after SETUP-AGENT-REMOVAL: the kept units Get ready runs on, tested directly.
//   SetupSpendMeter           the run's own count: every token class at its own rate, the next-turn reserve a worst case, a call that BEGAN and failed with no usage counted at the reserve, one that never began counted at nothing,
//                             a turn with neither usage nor cost unreadable (fail closed).
//   createSetupUsageReporter  the booking: the larger of the session's and the run's count, once, nothing for a session that spent nothing; booked through the broker's usage path an event sent again books nothing more.
//   writerUsagePayload        the stand-in writer's own report.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createHostedLedger, createHostedMetering } from "../../packages/broker/src/core-host/hosted-modules.js";
import { createUsageBooking } from "../../packages/broker/src/core-host/usage-booking.js";
import { readTaskMoney } from "../../packages/broker/src/core/cost/task-money.js";
import { taskPointerKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { SetupSpendMeter, createSetupUsageReporter, writerUsagePayload } from "../../packages/worker/src/run-spend.js";
import type { ModelPrice } from "../../packages/worker/src/model-price.js";
import type { PiSessionHandle } from "../../packages/worker/src/pi-session.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";

/** The gateway's run price for an Anthropic-class model: input 3, output 15, cache read 0.3, the 1 hour write bound 6 (a 5 minute write is 3.75). */
const GATEWAY: ModelPrice = { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 6 };
const PROD_TURN = { input: 2_000, cacheRead: 90_000, cacheWrite: 4_000, output: 1_000 };
const PROD_SETTLE_USD = (2_000 * 3 + 1_000 * 15 + 90_000 * 0.3 + 4_000 * 3.75) / 1_000_000;
const BARE: ModelPrice = { inputPerMTok: 10, outputPerMTok: 50 };

type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
/** One assistant message ending, as Pi emits it: `empty` is a call that failed before any reply streamed (no content, no stream). */
const end = (turn: { usage?: Usage; stopReason?: string; errorMessage?: string; empty?: boolean } = {}) => ({
  type: "message_end",
  message: { role: "assistant", stopReason: turn.stopReason ?? "stop", ...(turn.errorMessage === undefined ? {} : { errorMessage: turn.errorMessage }), content: turn.empty === true ? [] : [{ type: "text", text: "ok" }], ...(turn.usage === undefined ? {} : { usage: turn.usage }) },
});
const meterOf = (price: ModelPrice, ...turns: Array<Parameters<typeof end>[0]>) => { const meter = new SetupSpendMeter(price); for (const turn of turns) meter.observe(end(turn)); return meter; };

describe("the run's own count", () => {
  it("a cache-heavy run (the prod shape) is counted at the gateway's price, never below it, not 4x to 9x above it", () => {
    const meter = meterOf(GATEWAY, ...Array.from({ length: 12 }, () => ({ usage: PROD_TURN })));
    expect(meter.spentUsd).toBeGreaterThanOrEqual(12 * PROD_SETTLE_USD);
    expect(meter.spentUsd).toBeLessThan(12 * PROD_SETTLE_USD * 1.2);
    expect(meter.bookedUsd).toBe(meter.ownUsd);
    expect(meter.turns).toBe(12);
  });

  it("a model with no cache rates is never under-counted: 100K cache-read tokens at $10 are $1.00 and 100K written are $2.00", () => {
    expect(meterOf(BARE, { usage: { cacheRead: 100_000 } }).ownUsd).toBeCloseTo(1, 6);
    expect(meterOf(BARE, { usage: { cacheWrite: 100_000 } }).ownUsd).toBeCloseTo(2, 6);
    expect(meterOf({ inputPerMTok: 3, outputPerMTok: 15 }, { usage: { input: 10_000, output: 1_000 } }).ownUsd).toBeCloseTo(0.045, 6);
  });

  it("the next-turn reserve stays a worst case: a cold cache writes the whole context again, so a full-context write turn always fits inside it", () => {
    const meter = meterOf(GATEWAY, { usage: { cacheRead: 100_000, output: 100 } });
    const reserve = meter.reserveCents();
    // (100,000 + 100 + the margin) at the dearest input rate (the write rate, 6) plus the full output cap at 15: about 77 cents.
    expect(reserve).toBeGreaterThanOrEqual(72);
    expect(reserve).toBeLessThanOrEqual(74);
    // The turn's own 3.2 cents plus the reserve is what a budget of 77 stops at and 78 holds.
    expect(meter.ownUsd * 100 + reserve).toBeGreaterThan(76);
    expect(meter.ownUsd * 100 + reserve).toBeLessThan(78);
    const fullWriteTurn = (100_000 + 100) * 6 / 1_000_000;
    expect(fullWriteTurn * 100).toBeLessThan(reserve);
  });

  it("a call that BEGAN streaming and failed with NO usage counts the whole reserve as spent, for the governor only (the broker books it as a missing-usage call)", () => {
    // The first turn's reserve: (20,000 + 0 + 1,024) x $20 + 8,192 x $50 = 83.0 cents, so at least 84.
    for (const turn of [{ stopReason: "error", errorMessage: "the provider dropped the stream" }, { stopReason: "aborted" }]) {
      const meter = meterOf(BARE, turn);
      expect(meter.spentUsd * 100, JSON.stringify(turn)).toBeGreaterThanOrEqual(83);
      expect(meter.bookedUsd).toBe(0);
      expect(meter.sawTokens).toBe(true);
    }
  });

  it("a call that never began (a 429, an overload, `fetch failed`, a gateway refusal) counts nothing, however often it is retried, and is known spend of 0", () => {
    for (const errorMessage of ["429 {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\"}}", "529 overloaded_error", "503 service unavailable", "fetch failed"]) {
      const meter = meterOf(BARE, ...Array.from({ length: 3 }, () => ({ stopReason: "error", errorMessage, empty: true })));
      expect(meter.spentUsd, errorMessage).toBe(0);
      expect(meter.sawTokens, errorMessage).toBe(true);
    }
    // The same stream drop, three times, is three settled calls: it is only the never-began ones that count nothing.
    expect(meterOf(BARE, ...Array.from({ length: 3 }, () => ({ stopReason: "error", errorMessage: "the provider dropped the stream" }))).spentUsd * 100).toBeGreaterThan(83);
  });

  it("a turn of cache reads only, with a cache read rate of 0 and no output, is known spend of 0, not an unreadable one", () => {
    const meter = meterOf({ inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0, cacheWritePerMTok: 3.75 }, { usage: { cacheRead: 50_000 } });
    expect(meter.ownUsd).toBeLessThan(0.0001);
    expect(meter.sawTokens).toBe(true);
  });

  it("a turn with neither usage nor cost is still unreadable spend (the fail-closed path: the governor reads it as the budget used up)", () => {
    const meter = meterOf(GATEWAY, {});
    expect(meter.sawTokens).toBe(false);
    expect(meter.ownUsd).toBe(0);
  });
});

describe("the usage the run reports", () => {
  function session(options: { cost: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } }) {
    const listeners: Array<(event: unknown) => void> = [];
    const handle = {
      conversationId: "c", sessionFile: "f", getModel: () => ({ provider: "p", modelId: "m" }),
      getSessionStats: () => ({ cost: options.cost, tokens: { ...options.tokens, total: options.tokens.input + options.tokens.output + options.tokens.cacheRead + options.tokens.cacheWrite } }) as never,
      subscribe: (l: (event: unknown) => void) => { listeners.push(l); return () => undefined; }, dispose: () => undefined, prompt: async () => undefined, abort: async () => undefined,
    } as unknown as PiSessionHandle;
    return { handle, emit: (event: unknown) => { for (const l of listeners) l(event); } };
  }

  it("sends the last report once, with the larger of the session's cost and the run's own count, and not again", async () => {
    const reports: Array<Record<string, unknown>> = [];
    const meter = meterOf(GATEWAY, ...Array.from({ length: 4 }, () => ({ usage: PROD_TURN })));
    const reporter = createSetupUsageReporter({ report: async (payload) => { reports.push(payload); }, cacheRetention: undefined, ownUsd: () => meter.bookedUsd });
    const s = session({ cost: 0, tokens: { input: 8_000, output: 4_000, cacheRead: 360_000, cacheWrite: 16_000 } });
    reporter.open(s.handle);
    await reporter.finish(s.handle, { cancelled: false, failed: false });
    await reporter.finish(s.handle, { cancelled: false, failed: false });
    const final = reports.filter((payload) => payload["costUsd"] !== undefined);
    expect(final.length).toBeGreaterThan(0);
    expect(Math.max(...final.map((payload) => payload["costUsd"] as number))).toBeCloseTo(meter.bookedUsd, 6);
    const count = reports.length;
    await reporter.finish(s.handle, { cancelled: false, failed: false });
    expect(reports).toHaveLength(count);
  });

  it("a session that spent nothing reports nothing (an empty report would be charged a floor), and with no sink nothing is sent", async () => {
    const reports: Array<Record<string, unknown>> = [];
    const reporter = createSetupUsageReporter({ report: async (payload) => { reports.push(payload); }, cacheRetention: undefined, ownUsd: () => 0 });
    const s = session({ cost: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    reporter.open(s.handle);
    await reporter.finish(s.handle, { cancelled: false, failed: false });
    expect(reports).toEqual([]);
    const silent = createSetupUsageReporter({ report: undefined, cacheRetention: undefined, ownUsd: () => 5 });
    await expect(silent.finish(s.handle, { cancelled: false, failed: true })).resolves.toBeUndefined();
  });

  it("the stand-in writer is its own report, with the cents the cap counted for it; a writer that spent nothing reports nothing", () => {
    const stats = { tokens: { input: 100, output: 100, cacheRead: 0, cacheWrite: 50_000, total: 50_200 }, cost: 0 };
    const payload = writerUsagePayload({ stats, model: { provider: "p", modelId: "m" }, spendCents: 31 }, undefined, "SUCCEEDED");
    expect(payload).toMatchObject({ provider: "p", modelId: "m", tokens: { cacheWrite: 50_000 } });
    expect((payload as { costUsd: number }).costUsd).toBeGreaterThanOrEqual(0.31);
    const empty = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
    expect(writerUsagePayload({ stats: empty, model: { provider: "p", modelId: "m" }, spendCents: 0 }, undefined, "SUCCEEDED")).toBeUndefined();
    expect(writerUsagePayload({ stats: empty, model: { provider: "p", modelId: "m" }, spendCents: 12 }, undefined, "SUCCEEDED")).toMatchObject({ costUsd: 0.12 });
  });
});

describe("booking the reported spend through the broker's usage path", () => {
  const ORG = COMPANY_A_ID as OrgId;
  const NOW = new Date("2026-11-23T10:00:00.000Z");
  /** A catalog table that prices the model cheaper than the run's own count: the larger figure must win. */
  const CHEAP = { inputMicrosPerMillionTokens: 100_000, outputMicrosPerMillionTokens: 100_000 };
  const metering = createHostedMetering({ find: () => ({ price: CHEAP, currency: "USD", origin: "catalog" }), findCap: () => ({ price: CHEAP, currency: "USD", origin: "catalog" }) });

  it("a finished session's report books a dollar figure not below the run's own count, and an event sent again books nothing more", async () => {
    const reports: Array<Record<string, unknown>> = [];
    const meter = meterOf(GATEWAY, ...Array.from({ length: 12 }, () => ({ usage: PROD_TURN })));
    const reporter = createSetupUsageReporter({ report: async (payload) => { reports.push(payload); }, cacheRetention: undefined, ownUsd: () => meter.bookedUsd });
    const listeners: Array<(event: unknown) => void> = [];
    const tokens = { input: 24_000, output: 12_000, cacheRead: 1_080_000, cacheWrite: 48_000, total: 1_164_000 };
    const handle = { conversationId: "c", sessionFile: "f", getModel: () => ({ provider: "p", modelId: "m" }), getSessionStats: () => ({ cost: 0, tokens }) as never, subscribe: (l: (event: unknown) => void) => { listeners.push(l); return () => undefined; }, dispose: () => undefined, prompt: async () => undefined, abort: async () => undefined } as unknown as PiSessionHandle;
    reporter.open(handle);
    await reporter.finish(handle, { cancelled: false, failed: false });
    expect(reports.length).toBeGreaterThan(0);

    const booked = async (resend: number) => {
      const store = new MemoryDocumentStore();
      const booking = createUsageBooking({ store, metering, now: () => NOW });
      const taskId = randomUUID();
      const operation = { id: "11111111-1111-4111-8111-111111111111", workspaceId: randomUUID(), companyId: ORG };
      await store.put({ item: { ...taskPointerKey(operation.companyId, operation.workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId } });
      // The worker's batcher stamps each event once and sends the same event again when a batch is retried.
      const events = reports.map((payload, index) => ({ type: "usage", timestamp: new Date(NOW.getTime() + index).toISOString(), payload }));
      for (let i = 0; i < resend; i += 1) await booking.bookOperationEvents(operation, events);
      const task = { taskId, companyId: ORG, workspaceId: operation.workspaceId, status: "CLOSED", updatedAt: NOW.toISOString(), createdAt: NOW.toISOString() };
      return { money: await readTaskMoney({ store, companyId: ORG, task, hosted: true }), ledger: createHostedLedger({ store, metering, now: () => NOW }) };
    };
    const once = await booked(1);
    const twice = await booked(2);
    expect(once.money.spentMicros.state).toBe("available");
    const spent = once.money.spentMicros.state === "available" ? once.money.spentMicros.value : 0;
    expect(spent).toBeGreaterThanOrEqual(Math.floor(12 * PROD_SETTLE_USD * 1_000_000));
    expect(twice.money.spentMicros).toEqual(once.money.spentMicros);
  });
});
