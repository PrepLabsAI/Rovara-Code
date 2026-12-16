// B5-HOLDS (owner decision 6): a customer-paid call's source stop latches only when its bill passes the call's CEILING (its text input at one token per UTF-8 byte, plus the allowances and the whole
// output cap, at the dearest rate), never on estimate noise; a stop lasts until a company owner or admin chooses Continue (audited, through the gateway's company-records route) or an operator clears it.
// The tolerance (max(1 cent, 5%)) and the 24-hour expiry of GATEWAY-LIMIT-1215 are gone. Covered here: the ceiling rule on both meters (settle and correction), a property test of the in-flight bound,
// the admin Continue (audit row, idempotent retry, conflict, settling, re-latch on a new overage, admin-only rows), and the replay of call records.
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { denyNetwork } from "./model-gateway-no-network.js";
import { chargeReceipt } from "./model-gateway-charge-receipt-fixture.js";
import { caps, now, scope } from "./model-gateway-fixture.js";
import { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import { DynamoMeter, companyPartition } from "../../packages/model-gateway/src/dynamo-meter.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
import { CUSTOMER_SOURCE_HELD_MESSAGE, CUSTOMER_SOURCE_SLOTS, CUSTOMER_SOURCE_STOP_MESSAGE, stopItemOf, type RouteClass } from "../../packages/model-gateway/src/source-stop.js";
import { answerCompanyRecords, type CompanyRecordsClaims, type CompanyRecordsHandlerOptions } from "../../packages/model-gateway/src/company-records-route.js";
import type { ChargeReceiptV1 } from "../../packages/model-gateway/src/charge-receipt.js";
import { holdRecordOf, summarizeHoldAccuracy, type HoldRecord } from "../../scripts/gateway-hold-accuracy.js";
beforeAll(denyNetwork);

const month = new Date(now).toISOString().slice(0, 7);
/** The beta incident (2026-12-15): an own-Bedrock answers call held at 2,019 micros (input counted at 3 bytes a token) that billed 2,114. */
const HELD = 2019, BILLED = 2114;

function receiptFor(callId: string, held: number, billed: number, revision = 1, taskId = scope.tid): ChargeReceiptV1 {
  return chargeReceipt({ issuer: scope.iss, companyId: scope.cid, project: scope.pid, taskId, callId, revision, replacesRevision: revision === 1 ? null : revision - 1, model: { provider: "bedrock", modelId: "claude-haiku-5-5" }, billing: "external_provider", billableMicros: { state: "available", value: 0 }, providerCostMicros: { state: "available", value: billed }, originalReservationMicros: { state: "available", value: held }, amountMicros: { state: "available", value: billed }, status: "final", reason: "reported_cost", occurredAt: new Date(now).toISOString(), recordedAt: new Date(now).toISOString(), accountingMonth: month, accountingDay: new Date(now).toISOString().slice(0, 10) });
}

function world(durable: boolean, clock = { at: now }) {
  const tables = { meter: "meter", ledger: "ledger", markers: "markers" };
  const wire = new WireDynamo(Object.values(tables));
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "TEST", secretAccessKey: "not-real" }), transport: wire.transport });
  const meter = durable ? new DynamoMeter({ db, tables, now: () => clock.at }) : new InMemoryMeter(() => clock.at);
  const hold = async (routeClass: RouteClass, held: number, ceiling?: number, pid = scope.pid) => {
    const h = await meter.reserve({ scope: { ...scope, pid }, caps, estimateMicros: held, ...(ceiling === undefined ? {} : { ceilingMicros: ceiling }), customerSource: "bedrock_byo", routeClass, fit: "spend-first" });
    if (!h.ok) throw new Error(`hold refused: ${JSON.stringify(h)}`);
    return h.reservation;
  };
  /** One call of the class held at `held` (ceiling `ceiling`) and billed `billed` on the company's own Bedrock. */
  const spend = async (routeClass: RouteClass, held: number, billed: number, ceiling?: number) => {
    const reservation = await hold(routeClass, held, ceiling);
    const r = receiptFor(reservation.id, held, billed);
    await meter.settleV2({ reservationId: reservation.id, receipt: r });
    return r;
  };
  const tryHold = (routeClass: RouteClass, pid = scope.pid) => meter.reserve({ scope: { ...scope, pid, tid: `task_${randomUUID()}` }, caps, estimateMicros: HELD, customerSource: "bedrock_byo", routeClass, fit: "spend-first" });
  const stop = (routeClass: RouteClass, pid = scope.pid) => meter.sourceStop(scope.iss, scope.cid, "bedrock_byo", routeClass, pid);
  return { tables, wire, db, meter, hold, spend, tryHold, stop };
}

describe("the ceiling decides: a bill over the fair-estimate hold but within the ceiling is recorded in full and stops nothing", () => {
  // The beta call held at the size-based estimate. Its ceiling counts the same text at one token per byte; with the hold's input share at most the whole hold, three times it bounds the ceiling here.
  const CEILING = 3 * HELD;
  for (const durable of [false, true]) {
    const kind = durable ? "Dynamo" : "memory";
    it(`the beta call (held 2,019, billed 2,114) with its ceiling latches nothing, its whole bill counts, and the next call is held (${kind})`, async () => {
      const w = world(durable);
      await w.spend("answers", HELD, BILLED, CEILING);
      expect((await w.stop("answers"))?.stopped ?? false).toBe(false);
      expect((await w.meter.read(scope)).every((row) => row.spentMicros === BILLED)).toBe(true);
      expect((await w.tryHold("answers")).ok).toBe(true);
    });
    it(`exactly at the ceiling stops nothing; one micro past it stops the class with the ceiling on the row (${kind})`, async () => {
      const at = world(durable); await at.spend("agent", HELD, CEILING, CEILING);
      expect((await at.stop("agent"))?.stopped ?? false).toBe(false);
      const past = world(durable); const r = await past.spend("agent", HELD, CEILING + 1, CEILING);
      expect(await past.stop("agent")).toMatchObject({ stopped: true, stopId: `${r.callId}:1`, heldMicros: HELD, ceilingMicros: CEILING, costMicros: CEILING + 1, cause: "overage" });
      expect(await past.tryHold("agent")).toMatchObject({ ok: false, reason: "overrun", item: "customer_source", stop: { ceilingMicros: CEILING } });
    });
    it(`a later revision of the receipt is judged against the same ceiling (${kind})`, async () => {
      const w = world(durable);
      const first = await w.spend("agent", HELD, BILLED, CEILING);
      await w.meter.applyChargeReceipt(receiptFor(first.callId, HELD, CEILING, 2));
      expect((await w.stop("agent"))?.stopped ?? false).toBe(false);
      await w.meter.applyChargeReceipt(receiptFor(first.callId, HELD, CEILING + 1, 3));
      expect(await w.stop("agent")).toMatchObject({ stopped: true, stopId: `${first.callId}:3`, ceilingMicros: CEILING });
    });
    it(`a ceiling below the hold is refused before anything is held (${kind})`, async () => {
      const w = world(durable);
      expect(await w.meter.reserve({ scope, caps, estimateMicros: HELD, ceilingMicros: HELD - 1, customerSource: "bedrock_byo", routeClass: "agent", fit: "spend-first" })).toEqual({ ok: false, reason: "busy" });
    });
  }
  it("the ceiling is kept on the hold and on the call's ledger item (Dynamo), so a correction months later reads it", async () => {
    const w = world(true);
    const r = await w.spend("agent", HELD, BILLED, CEILING);
    const pk = companyPartition(scope.iss, scope.cid);
    expect(w.wire.items(w.tables.meter).find((item) => item.pk === pk && item.sk === `HOLD#${r.callId}`)).toMatchObject({ estimateMicros: HELD, ceilingMicros: CEILING });
    expect(w.wire.items(w.tables.ledger).find((item) => item.pk === pk && item.sk === `CALL#${r.callId}`)).toMatchObject({ ceilingMicros: CEILING, settledMicros: BILLED });
  });
});

describe("property: spend passes a cap by no more than the calls in flight could cost, and a bill over its ceiling stops the source", () => {
  /** A small deterministic generator (mulberry32), so a failing seed can be replayed. */
  const rng = (seed: number) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  for (const seed of [1, 7, 42, 1215, 1216, 2026, 31337, 65_537]) {
    it(`seed ${seed}: spent <= cap - 1 + SLOTS x the largest ceiling + every overage past a ceiling; after a stop no call of the class is admitted`, async () => {
      const random = rng(seed); const cap = 200_000;
      const meter = new InMemoryMeter(() => now);
      const limits = { ...caps, companyMonth: cap };
      const open: Array<{ id: string; tid: string; held: number; ceiling: number }> = [];
      let maxCeiling = 0, overages = 0, stopped = false;
      for (let step = 0; step < 400; step++) {
        if (open.length === 0 || random() < 0.55) {
          const held = 1 + Math.floor(random() * 20_000), ceiling = held + Math.floor(random() * 40_000);
          const h = await meter.reserve({ scope: { ...scope, tid: `task_${step}` }, caps: limits, estimateMicros: held, ceilingMicros: ceiling, customerSource: "bedrock_byo", routeClass: "agent", fit: "spend-first" });
          if (h.ok) { expect(stopped).toBe(false); open.push({ id: h.reservation.id, tid: `task_${step}`, held, ceiling }); maxCeiling = Math.max(maxCeiling, ceiling); expect(open.length).toBeLessThanOrEqual(CUSTOMER_SOURCE_SLOTS); }
        } else {
          const call = open.splice(Math.floor(random() * open.length), 1)[0]!;
          // Mostly within the ceiling (any spread, even far over the estimate); about 1 in 40 past it (a wrong price, a runaway call).
          const billed = random() < 0.025 ? call.ceiling + 1 + Math.floor(random() * 2 * call.ceiling) : Math.floor(random() * (call.ceiling + 1));
          if (billed > call.ceiling) { overages += billed - call.ceiling; stopped = true; }
          await meter.settleV2({ reservationId: call.id, receipt: receiptFor(call.id, call.held, billed, 1, call.tid) });
        }
        const company = (await meter.read(scope)).find((row) => row.item === "company")!;
        expect(company.spentMicros).toBeLessThanOrEqual(cap - 1 + CUSTOMER_SOURCE_SLOTS * maxCeiling + overages);
        expect((await meter.sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent", scope.pid))?.stopped ?? false).toBe(stopped);
      }
    });
  }
});

describe("an owner's or admin's Continue past a project's stop (company-records-route `sourcestop.continue`)", () => {
  const claims = { iss: scope.iss, cid: scope.cid } as unknown as CompanyRecordsClaims;
  const ask = (meter: CompanyRecordsHandlerOptions["sourceStops"], body: Record<string, unknown>) => answerCompanyRecords({ verify: async () => claims, records: {} as CompanyRecordsHandlerOptions["records"], ...(meter === undefined ? {} : { sourceStops: meter }) },
    { method: "POST", headers: { authorization: "Bearer signed", "content-type": "application/json" }, body: (async function* () { yield Buffer.from(JSON.stringify({ company: scope.cid, ...body })); })() });
  const cont = (stopId: string, requestId = "req-continue-1", extra: Record<string, unknown> = {}) => ({ op: "sourcestop.continue", by: "member_admin_1", requestId, source: "bedrock_byo", routeClass: "agent", project: scope.pid, stopId, ...extra });
  for (const durable of [false, true]) {
    const kind = durable ? "Dynamo" : "memory";
    it(`reads the live stop, continues it once with an audit row, answers a retry the same, and a new overage stops it again (${kind})`, async () => {
      const w = world(durable);
      const r = await w.spend("agent", HELD, 3 * HELD + 1, 3 * HELD);
      const stopId = `${r.callId}:1`;
      expect(await ask(w.meter, { op: "sourcestops.read" })).toEqual({ status: 200, body: { company: scope.cid, stops: [{ source: "bedrock_byo", routeClass: "agent", project: scope.pid, stopId, stoppedAt: now, settling: false, continuable: true, cause: "overage", costMicros: 3 * HELD + 1, heldMicros: HELD, ceilingMicros: 3 * HELD }] } });
      expect(await ask(w.meter, cont(stopId))).toEqual({ status: 200, body: { company: scope.cid, outcome: "continued" } });
      expect(await w.stop("agent")).toMatchObject({ stopped: false, clearedBy: "member:member_admin_1", clearReason: "admin_continue", stopId });
      const resumed = await w.hold("agent", HELD, 3 * HELD);
      await w.meter.settleV2({ reservationId: resumed.id, receipt: receiptFor(resumed.id, HELD, HELD) });
      // The same request again (a retried click) is the same answer; another request for the same stop is a conflict.
      expect(await ask(w.meter, cont(stopId))).toEqual({ status: 200, body: { company: scope.cid, outcome: "duplicate" } });
      expect(await ask(w.meter, cont(stopId, "req-continue-2"))).toMatchObject({ status: 409, body: { error: { type: "conflict" } } });
      if (durable) {
        expect(w.wire.items(w.tables.ledger).filter((row) => String(row.sk).startsWith("SOURCESTOPCLEAR#"))).toMatchObject([{ sk: `SOURCESTOPCLEAR#bedrock_byo#agent#${scope.pid}#${stopId}`, actor: "member:member_admin_1", via: "admin_continue", requestId: "req-continue-1", stopId, stop: { costMicros: 3 * HELD + 1, heldMicros: HELD, ceilingMicros: 3 * HELD } }]);
      } else {
        expect((w.meter as InMemoryMeter).continueAudit()).toMatchObject([{ actor: "member:member_admin_1", requestId: "req-continue-1", stop: { stopId } }]);
      }
      // Re-latch: the next bill over its ceiling is a new stop, with a new id, that refuses at once.
      const again = await w.spend("agent", HELD, 3 * HELD + 1, 3 * HELD);
      expect(await w.tryHold("agent")).toMatchObject({ ok: false, reason: "overrun", item: "customer_source", stop: { stopId: `${again.callId}:1` } });
      expect(await ask(w.meter, cont(stopId, "req-continue-3"))).toMatchObject({ status: 409, body: { error: { type: "conflict" } } });
      expect(await ask(w.meter, cont(`${again.callId}:1`, "req-continue-4"))).toMatchObject({ status: 200, body: { outcome: "continued" } });
    });
    it(`a stop with calls still settling answers "settling" and clears nothing; once they settle it continues (${kind})`, async () => {
      const w = world(durable);
      const open = await w.hold("agent", HELD, 3 * HELD);
      const r = await w.spend("agent", HELD, 3 * HELD + 1, 3 * HELD);
      expect(await ask(w.meter, cont(`${r.callId}:1`))).toMatchObject({ status: 409, body: { error: { type: "settling" } } });
      expect(await w.stop("agent")).toMatchObject({ stopped: true });
      await w.meter.settleV2({ reservationId: open.id, receipt: receiptFor(open.id, HELD, HELD) });
      expect(await ask(w.meter, cont(`${r.callId}:1`))).toMatchObject({ status: 200, body: { outcome: "continued" } });
    });
  }
  it("an OpenRouter stop (the free-model stop included) and an unexpected_write stop of either source are the operator's: listed as not continuable, Continue answers held and writes nothing", async () => {
    const pk = companyPartition(scope.iss, scope.cid);
    const rows = [
      { source: "openrouter", cause: "overage", heldMicros: 0, costMicros: 1 },
      { source: "openrouter", cause: "unexpected_write", heldMicros: HELD, costMicros: HELD },
      { source: "bedrock_byo", cause: "unexpected_write", heldMicros: HELD, costMicros: HELD },
    ] as const;
    for (const durable of [true, false]) for (const row of rows) {
      const w = world(durable);
      const stopId = `held-${row.source}-${row.cause}:1`;
      if (durable) await w.db.put(w.tables.meter, { pk, sk: `SOURCESTOP#${row.source}#agent#${scope.pid}`, source: row.source, routeClass: "agent", pid: scope.pid, stopped: true, stopId, stoppedAt: now, slots: 0, cause: row.cause, costMicros: row.costMicros, heldMicros: row.heldMicros });
      else {
        // The memory meter latches an OpenRouter stop from a real call (any charge on a free model's 0 hold: review F5); its unexpected-write rows are checked on Dynamo.
        if (row.cause !== "overage") continue;
        const h = await w.meter.reserve({ scope, caps, estimateMicros: 0, customerSource: "openrouter", routeClass: "agent" });
        if (!h.ok) throw new Error("hold refused");
        const r: ChargeReceiptV1 = { ...receiptFor(h.reservation.id, 0, 1), model: { provider: "openrouter", modelId: "vendor/free-model" } };
        await w.meter.settleV2({ reservationId: h.reservation.id, receipt: r });
        expect((await w.meter.sourceStop(scope.iss, scope.cid, "openrouter", "agent", scope.pid))?.stopped).toBe(true);
        const latched = `${r.callId}:1`;
        expect(await ask(w.meter, cont(latched, "req-continue-1", { source: "openrouter" }))).toMatchObject({ status: 409, body: { error: { type: "held" } } });
        expect(await w.meter.sourceStop(scope.iss, scope.cid, "openrouter", "agent", scope.pid)).toMatchObject({ stopped: true, stopId: latched });
        expect((w.meter as InMemoryMeter).continueAudit()).toEqual([]);
        continue;
      }
      expect((await ask(w.meter, { op: "sourcestops.read" })).body).toMatchObject({ stops: [{ source: row.source, stopId, continuable: false }] });
      expect(await ask(w.meter, cont(stopId, "req-continue-1", { source: row.source }))).toMatchObject({ status: 409, body: { error: { type: "held" } } });
      expect(await w.meter.sourceStop(scope.iss, scope.cid, row.source, "agent", scope.pid)).toMatchObject({ stopped: true, stopId });
      expect(w.wire.items(w.tables.ledger).filter((item) => String(item.sk).startsWith("SOURCESTOPCLEAR#"))).toEqual([]);
      // It still refuses, in the operator-only words (never "cost more than reserved").
      const refused = await w.meter.reserve({ scope: { ...scope, tid: "task_next" }, caps, estimateMicros: HELD, customerSource: row.source, routeClass: "agent" });
      expect(refused).toMatchObject({ ok: false, reason: "overrun", item: "customer_source_held" });
    }
  });
  it("the operator-only words never say a call cost more than was reserved; the admin words do, and only they name Continue", () => {
    expect(CUSTOMER_SOURCE_HELD_MESSAGE).not.toMatch(/cost more/iu);
    expect(CUSTOMER_SOURCE_HELD_MESSAGE).toMatch(/billed in a way Rovara did not reserve for/u);
    expect(CUSTOMER_SOURCE_HELD_MESSAGE).not.toMatch(/Continue/u);
    expect(CUSTOMER_SOURCE_STOP_MESSAGE).toMatch(/cost more than the most Rovara reserved/u);
    expect(stopItemOf({ source: "bedrock_byo", pid: scope.pid, routeClass: "agent", cause: "unexpected_write" })).toBe("customer_source_held");
    expect(stopItemOf({ source: "openrouter", pid: scope.pid, routeClass: "answers", cause: "overage" })).toBe("customer_source_held");
    expect(stopItemOf({ source: "bedrock_byo", pid: scope.pid, routeClass: "agent", cause: "overage" })).toBe("customer_source");
    expect(stopItemOf({ source: "bedrock_byo", pid: scope.pid, routeClass: "agent" })).toBe("customer_source");
    expect(stopItemOf({ source: "bedrock_byo", routeClass: "agent" })).toBe("customer_source_held");
  });
  it("an old company-wide row is not an admin's to continue, and a malformed or unwired request writes nothing", async () => {
    const w = world(true);
    const pk = companyPartition(scope.iss, scope.cid);
    await w.db.put(w.tables.meter, { pk, sk: "SOURCESTOP#bedrock_byo#agent", source: "bedrock_byo", routeClass: "agent", stopped: true, stopId: "old:1", stoppedAt: now, slots: 0 });
    expect((await ask(w.meter, { op: "sourcestops.read" })).body).toEqual({ company: scope.cid, stops: [] });
    expect(await ask(w.meter, cont("old:1"))).toMatchObject({ status: 409 });
    expect(await ask(w.meter, cont("old:1", "short"))).toMatchObject({ status: 400 });
    expect(await ask(w.meter, cont("old:1", "req-continue-1", { routeClass: "legacy" }))).toMatchObject({ status: 400 });
    expect(await ask(w.meter, cont("old:1", "req-continue-1", { extra: true }))).toMatchObject({ status: 400 });
    expect(await ask(undefined, cont("old:1"))).toMatchObject({ status: 503 });
    expect(await w.meter.sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent")).toMatchObject({ stopped: true, stopId: "old:1" });
    expect(w.wire.items(w.tables.ledger).filter((row) => String(row.sk).startsWith("SOURCESTOPCLEAR#"))).toEqual([]);
  });
});

describe("replay of call records: share of bills at or under the hold, and at or under the ceiling", () => {
  it("reads Ledger CALL items: customer-paid only, the ceiling when it was kept, and summarizes per source and class", () => {
    const item = (callId: string, held: number, billed: number, extra: Record<string, unknown> = {}) => ({ sk: `CALL#${callId}`, routeClass: "answers", receipt: receiptFor(callId, held, billed), ...extra });
    const records = [
      // The beta incident: no ceiling then (the hold was the bound), so it reads as over both.
      holdRecordOf(item("beta", HELD, BILLED)),
      // The same call held today: the ceiling counts its text at a byte a token.
      holdRecordOf(item("beta-today", HELD, BILLED, { ceilingMicros: 3 * HELD })),
      holdRecordOf(item("small", 1_000, 400, { ceilingMicros: 2_000 })),
      holdRecordOf({ sk: "CALL#rovara", receipt: { ...receiptFor("rovara", 10, 5), billing: "customer" } }),
    ].filter((r): r is HoldRecord => r !== undefined);
    expect(records).toHaveLength(3);
    const { groups, total } = summarizeHoldAccuracy(records);
    expect(groups).toEqual([expect.objectContaining({ source: "bedrock_byo", routeClass: "answers", calls: 3, billAtOrUnderHold: 1, billAtOrUnderCeiling: 2 })]);
    expect(total).toMatchObject({ calls: 3, shareUnderHold: 0.3333, shareUnderCeiling: 0.6667, ratio: { max: 1.0471 } });
  });
  it("X = 100%: any record whose billed input tokens are at most its text bytes is at or under its ceiling, whatever its tokens-per-byte (1/6 to 1), output or rates", () => {
    const random = (() => { let s = 99; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    const records: HoldRecord[] = [];
    for (let i = 0; i < 2_000; i++) {
      const bytes = 1 + Math.floor(random() * 400_000), maxOutput = 1 + Math.floor(random() * 32_000), inRate = 1 + Math.floor(random() * 15), outRate = inRate * (1 + Math.floor(random() * 5));
      const tokensPerByte = 1 / 6 + random() * (1 - 1 / 6), input = Math.floor(bytes * tokensPerByte), output = Math.floor(random() * (maxOutput + 1));
      const held = Math.ceil(bytes / 3) * inRate + maxOutput * outRate, ceiling = bytes * inRate + maxOutput * outRate;
      records.push({ source: "bedrock_byo", routeClass: "agent", heldMicros: held, ceilingMicros: ceiling, billedMicros: input * inRate + output * outRate });
    }
    const { total } = summarizeHoldAccuracy(records);
    expect(total.shareUnderCeiling).toBe(1);
    // The fair estimate (3 bytes a token) is under some of these bills: that is why it can no longer latch a stop.
    expect(total.shareUnderHold).toBeLessThan(1);
  });
});
