// GATEWAY-LIMIT-1215: a customer-paid (own Bedrock) Slack answers call billed 2,114 micros against a 2,019-micro hold (95 over, 4.7%). That latched a source stop
// on the project's whole AGENT class, every later task was refused, and the refusal read as the COMPANY's monthly limit. Built from those numbers:
// a tolerance before a stop latches (and when an old row is read), the side calls' own class, the stop's own words and log lines, the bounded expiry, and
// that a real overage still stops the source.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { denyNetwork } from "./model-gateway-no-network.js";
import { chargeReceipt } from "./model-gateway-charge-receipt-fixture.js";
import { call, caps, mint, now, requestBody, scope, setup } from "./model-gateway-fixture.js";
import { InMemoryMeter, type ReserveInput } from "../../packages/model-gateway/src/meter.js";
import { DynamoMeter, companyPartition } from "../../packages/model-gateway/src/dynamo-meter.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
import { FixedCapsSource } from "../../packages/model-gateway/src/caps.js";
import { customerSourceOverage, sourceStopTolerance } from "../../packages/model-gateway/src/charge-settlement.js";
import { CUSTOMER_SOURCE_HELD_MESSAGE, CUSTOMER_SOURCE_STOP_MESSAGE, SOURCE_STOP_EXPIRES_MS, dormantStop, stoppedBy, type RouteClass } from "../../packages/model-gateway/src/source-stop.js";
import { runOperatorClear } from "../../packages/model-gateway/src/source-stop-cli.js";
import { budgetScopeOfProxyBody } from "../../packages/model-runtime/src/budget.js";
import type { ChargeReceiptV1 } from "../../packages/model-gateway/src/charge-receipt.js";
beforeAll(denyNetwork);

/** The beta incident's figures (2026-12-15, stop 378a8275-...:1). */
const HELD = 2019, BILLED = 2114;
const BETA_STOP_ID = "378a8275-923d-4f4a-a45b-4cf465b44062:1";
const actor = "arn:aws:iam::111111111111:user/operator";
const month = new Date(now).toISOString().slice(0, 7);

function receiptFor(callId: string, held: number, billed: number, provider: "bedrock" | "openrouter" = "bedrock"): ChargeReceiptV1 {
  return chargeReceipt({ issuer: scope.iss, companyId: scope.cid, project: scope.pid, taskId: scope.tid, callId, model: { provider, modelId: "claude-haiku-5-5" }, billing: "external_provider", billableMicros: { state: "available", value: 0 }, providerCostMicros: { state: "available", value: billed }, originalReservationMicros: { state: "available", value: held }, amountMicros: { state: "available", value: billed }, status: "final", reason: "reported_cost", occurredAt: new Date(now).toISOString(), recordedAt: new Date(now).toISOString(), accountingMonth: month, accountingDay: new Date(now).toISOString().slice(0, 10) });
}

function world(durable: boolean, clock = { at: now }) {
  const tables = { meter: "meter", ledger: "ledger", markers: "markers" };
  const wire = new WireDynamo(Object.values(tables));
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "TEST", secretAccessKey: "not-real" }), transport: wire.transport });
  const meter = durable ? new DynamoMeter({ db, tables, now: () => clock.at }) : new InMemoryMeter(() => clock.at);
  const reserve = (routeClass: RouteClass, estimateMicros = HELD, pid = scope.pid) => meter.reserve({ scope: { ...scope, pid, tid: `task_${randomUUID()}` }, caps, estimateMicros, customerSource: "bedrock_byo", routeClass });
  /** One call of the class, held at `held` and billed `billed` on the company's own Bedrock. */
  const spend = async (routeClass: RouteClass, held: number, billed: number) => {
    const h = await meter.reserve({ scope, caps, estimateMicros: held, customerSource: "bedrock_byo", routeClass });
    if (!h.ok) throw new Error(`hold refused: ${JSON.stringify(h)}`);
    const r = receiptFor(h.reservation.id, held, billed);
    await meter.settleV2({ reservationId: h.reservation.id, receipt: r });
    return r;
  };
  const stop = (routeClass: RouteClass, pid = scope.pid) => meter.sourceStop(scope.iss, scope.cid, "bedrock_byo", routeClass, pid);
  return { tables, wire, db, meter, reserve, spend, stop };
}

describe("tolerance: a bill a little over its hold is estimate noise, not a stop", () => {
  it("the beta call (held 2,019, billed 2,114) is within the tolerance; one cent or five percent of the hold, whichever is larger", () => {
    expect(customerSourceOverage(receiptFor(randomUUID(), HELD, BILLED))).toBe(false);
    expect(stoppedBy(receiptFor(randomUUID(), HELD, BILLED), now, "answers", false, scope.pid)).toBeUndefined();
    expect(sourceStopTolerance(HELD)).toBe(10_000);
    expect(sourceStopTolerance(1_000_000)).toBe(50_000);
    // The edges: exactly at the tolerance is noise, one micro past it stops.
    expect(customerSourceOverage(receiptFor(randomUUID(), HELD, HELD + 10_000))).toBe(false);
    expect(customerSourceOverage(receiptFor(randomUUID(), HELD, HELD + 10_001))).toBe(true);
    expect(customerSourceOverage(receiptFor(randomUUID(), 1_000_000, 1_050_000))).toBe(false);
    expect(customerSourceOverage(receiptFor(randomUUID(), 1_000_000, 1_050_001))).toBe(true);
  });
  it("OpenRouter keeps no tolerance: its bill is the provider's own figure, so any overage still stops", () => {
    expect(customerSourceOverage(receiptFor(randomUUID(), HELD, BILLED, "openrouter"))).toBe(true);
  });
  for (const durable of [false, true]) {
    it(`the beta call settles in full, latches nothing, and the next agent call is held (${durable ? "Dynamo" : "memory"})`, async () => {
      const w = world(durable);
      await w.spend("agent", HELD, BILLED);
      expect((await w.stop("agent"))?.stopped ?? false).toBe(false);
      // The whole bill is still counted against every cap.
      expect((await w.meter.read(scope)).every((row) => row.spentMicros === BILLED)).toBe(true);
      expect((await w.reserve("agent")).ok).toBe(true);
    });
  }
});

describe("a large overage still stops the source", () => {
  for (const durable of [false, true]) {
    it(`billed 2,019 + 10,001 against a 2,019 hold latches the project's class with its own cause, and the next call is refused (${durable ? "Dynamo" : "memory"})`, async () => {
      const w = world(durable);
      const r = await w.spend("agent", HELD, HELD + 10_001);
      expect(await w.stop("agent")).toMatchObject({ stopped: true, stopId: `${r.callId}:1`, costMicros: HELD + 10_001, heldMicros: HELD, cause: "overage" });
      expect(await w.reserve("agent")).toMatchObject({ ok: false, reason: "overrun", item: "customer_source", held: false, stop: { source: "bedrock_byo", routeClass: "agent", pid: scope.pid, stopId: `${r.callId}:1`, costMicros: HELD + 10_001, heldMicros: HELD } });
      // A large call 6% over its hold (above one cent) stops too.
      const big = world(durable); await big.spend("agent", 1_000_000, 1_060_000);
      expect(await big.reserve("agent")).toMatchObject({ ok: false, reason: "overrun", item: "customer_source" });
    });
  }
});

describe("an existing stop row latched by a tiny overage stops blocking once deployed, and is not written", () => {
  const betaRow = (routeClass: RouteClass, extra: Record<string, unknown> = {}) => ({ pk: companyPartition(scope.iss, scope.cid), sk: `SOURCESTOP#bedrock_byo#${routeClass}#${scope.pid}`, source: "bedrock_byo", routeClass, pid: scope.pid, stopped: true, stopId: BETA_STOP_ID, callId: BETA_STOP_ID.slice(0, -2), stoppedAt: now - 60_000, costMicros: BILLED, heldMicros: HELD, slots: 0, ...extra });
  it("beta's row (cost 2,114, held 2,019, agent class) reads as tolerated; the agent call is held; the row keeps its stop id and flag", async () => {
    const w = world(true);
    await w.db.put(w.tables.meter, betaRow("agent"));
    expect(dormantStop(await w.stop("agent"), now)).toBe("tolerated");
    const h = await w.reserve("agent");
    expect(h.ok).toBe(true);
    // Only the slot count moved: no clear, no new stop id, no audit row invented.
    expect(await w.stop("agent")).toMatchObject({ stopped: true, stopId: BETA_STOP_ID, costMicros: BILLED, heldMicros: HELD, slots: 1 });
    if (h.ok) await w.meter.settle(h.reservation, 0);
    expect(await w.stop("agent")).toMatchObject({ stopped: true, stopId: BETA_STOP_ID, slots: 0 });
    expect(w.wire.items(w.tables.ledger).filter((row) => String(row.sk).startsWith("SOURCESTOPCLEAR#"))).toEqual([]);
    // A real overage afterwards replaces it with a live stop, which refuses.
    const r = await w.spend("agent", HELD, HELD + 50_000);
    expect(await w.stop("agent")).toMatchObject({ stopped: true, stopId: `${r.callId}:1` });
    expect(await w.reserve("agent")).toMatchObject({ ok: false, reason: "overrun", item: "customer_source" });
  });
  it("a row past the tolerance, a row with no figures, and an OpenRouter row with a tiny overage still refuse", async () => {
    for (const row of [betaRow("agent", { costMicros: HELD + 10_001 }), betaRow("agent", { costMicros: undefined, heldMicros: undefined })]) {
      const w = world(true); await w.db.put(w.tables.meter, Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)));
      expect(await w.reserve("agent")).toMatchObject({ ok: false, reason: "overrun", item: "customer_source", stop: { stopId: BETA_STOP_ID } });
    }
    const w = world(true);
    await w.db.put(w.tables.meter, { ...betaRow("agent"), sk: `SOURCESTOP#openrouter#agent#${scope.pid}`, source: "openrouter" });
    expect(dormantStop(await w.meter.sourceStop(scope.iss, scope.cid, "openrouter", "agent", scope.pid), now)).toBeUndefined();
    expect(await w.meter.reserve({ scope, caps, estimateMicros: HELD, customerSource: "openrouter", routeClass: "agent" })).toMatchObject({ ok: false, reason: "overrun", item: "customer_source_held" });
  });
  it("an old company-wide agent row latched by a tiny overage is tolerated too", async () => {
    const w = world(true);
    const { pid: _pid, ...rest } = betaRow("agent"); void _pid;
    await w.db.put(w.tables.meter, { ...rest, sk: "SOURCESTOP#bedrock_byo#agent" });
    expect((await w.reserve("agent")).ok).toBe(true);
  });
});

describe("class scoping: an answers or learning call stops only its own class", () => {
  for (const durable of [false, true]) {
    it(`a large answers overage stops answers, never the project's agent tasks (${durable ? "Dynamo" : "memory"})`, async () => {
      const w = world(durable);
      const r = await w.spend("answers", HELD, HELD + 50_000);
      expect(await w.stop("answers")).toMatchObject({ stopped: true, stopId: `${r.callId}:1`, routeClass: "answers" });
      expect((await w.stop("agent"))?.stopped ?? false).toBe(false);
      expect((await w.reserve("agent")).ok).toBe(true);
      expect(await w.reserve("answers")).toMatchObject({ ok: false, reason: "overrun", item: "customer_source", stop: { routeClass: "answers" } });
      // Learning is its own class as well.
      const l = world(durable); await l.spend("learning", HELD, HELD + 50_000);
      expect((await l.reserve("agent")).ok).toBe(true);
      expect((await l.reserve("answers")).ok).toBe(true);
      expect(await l.reserve("learning")).toMatchObject({ ok: false, item: "customer_source" });
    });
    it(`a live agent stop still refuses the side calls of that project (never looser than before) (${durable ? "Dynamo" : "memory"})`, async () => {
      const w = world(durable);
      await w.spend("agent", HELD, HELD + 50_000);
      for (const routeClass of ["answers", "learning"] as const) expect(await w.reserve(routeClass)).toMatchObject({ ok: false, item: "customer_source", stop: { routeClass: "agent" } });
      // Another project is untouched.
      expect((await w.reserve("answers", HELD, "other-project")).ok).toBe(true);
    });
  }
});

describe("recovery: a stop ends by itself after SOURCE_STOP_EXPIRES_MS, and an operator can still clear it sooner", () => {
  for (const durable of [false, true]) {
    it(`a real stop refuses until 24 hours after it latched, then the source is used again; a new overage stops it again (${durable ? "Dynamo" : "memory"})`, async () => {
      const clock = { at: now };
      const w = world(durable, clock);
      await w.spend("agent", HELD, HELD + 50_000);
      clock.at = now + SOURCE_STOP_EXPIRES_MS - 1;
      expect(await w.reserve("agent")).toMatchObject({ ok: false, item: "customer_source" });
      clock.at = now + SOURCE_STOP_EXPIRES_MS;
      expect((await w.reserve("agent")).ok).toBe(true);
      const again = await w.spend("agent", HELD, HELD + 50_000);
      expect(await w.reserve("agent")).toMatchObject({ ok: false, item: "customer_source", stop: { stopId: `${again.callId}:1`, stoppedAt: clock.at } });
    });
  }
  it("the operator clear of an answers stop: a terminal and an IAM user only, and one Ledger audit row naming who, why and which stop", async () => {
    const w = world(true);
    const r = await w.spend("answers", HELD, HELD + 50_000);
    const ports = (identity: string, interactive = true) => ({ identity: async () => identity, interactive, preview: vi.fn(), confirm: vi.fn(async () => true), meter: w.meter as DynamoMeter });
    const input = { iss: scope.iss, cid: scope.cid, source: "bedrock_byo" as const, routeClass: "answers" as const, pid: scope.pid, reason: "Invoice reviewed" };
    await expect(runOperatorClear(input, ports(actor, false))).rejects.toThrow("operator clear requires a terminal");
    await expect(runOperatorClear(input, ports("arn:aws:sts::111111111111:assumed-role/Gateway/session"))).rejects.toThrow("operator clear refused");
    expect(await w.stop("answers")).toMatchObject({ stopped: true });
    const confirmed = ports(actor);
    expect(await runOperatorClear(input, confirmed)).toBe(true);
    expect(confirmed.confirm).toHaveBeenCalledWith(`CLEAR ${scope.cid} bedrock_byo answers ${scope.pid} ${r.callId}:1`);
    expect(await w.stop("answers")).toMatchObject({ stopped: false, clearedBy: actor, clearReason: "Invoice reviewed" });
    expect(w.wire.items(w.tables.ledger).filter((row) => String(row.sk).startsWith("SOURCESTOPCLEAR#"))).toEqual([expect.objectContaining({ sk: `SOURCESTOPCLEAR#bedrock_byo#answers#${scope.pid}#${r.callId}:1`, source: "bedrock_byo", routeClass: "answers", pid: scope.pid, stopId: `${r.callId}:1`, actor, reason: "Invoice reviewed" })]);
    expect((await w.reserve("answers")).ok).toBe(true);
  });
});

describe("the agent route: the stop's own words and log lines", () => {
  const alias = "claude-haiku-4-5", id = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
  const body = { ...requestBody, model: alias, stream: false };
  function gateway(input: number) {
    const sent = vi.fn(async () => ({ status: 200, body: (async function* () { yield Buffer.from(JSON.stringify({ type: "message", content: [], usage: { input_tokens: input, output_tokens: 1 } })); })() }));
    const w = setup({ prices: { priceFor: () => ({ inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000 }) }, agentKeys: { connected: async () => false, keyFor: async () => undefined } });
    const logs: Array<Record<string, unknown>> = []; w.deps.log = (event) => logs.push(event as unknown as Record<string, unknown>);
    w.deps.caps = new FixedCapsSource({ ...caps });
    const holds: ReserveInput[] = []; const reserve = w.deps.meter.reserve.bind(w.deps.meter);
    vi.spyOn(w.deps.meter, "reserve").mockImplementation(async (value) => { holds.push(value); return reserve(value); });
    w.deps.agentAi = { sources: { sourceFor: async () => "bedrock_byo" }, byo: {
      connection: async (iss, cid) => ({ row: { iss, cid, owner: "_company", sourceId: "own", versionId: "r1" }, connection: { scheme: "assume_role", roleArn: "arn:aws:iam::111111111111:role/RovaraBedrockInvoke-fixture", region: "us-west-2", models: { [alias]: id }, allowGlobal: false } }),
      sessions: { credentials: async () => ({ ok: true as const, credentials: { accessKeyId: "fixture", secretAccessKey: "fixture", sessionToken: "fixture" } }), forget: () => undefined }, transport: () => sent,
    } };
    return { ...w, logs, holds, sent };
  }
  it("a refusal by a stop is 422 budget_exceeded with limit customer_source and its own words, never the company's limit, and logs who and which stop", async () => {
    const g = gateway(100_000);
    expect((await call(g.deps, body, mint({ mdl: [alias] }))).status).toBe(200);
    const held = g.holds[0]!.estimateMicros;
    // The latch line: issuer, project, class, the stop id, and that it latched.
    const over = g.logs.find((l) => l.event === "customer_source_over_reservation")!;
    expect(over).toMatchObject({ source: "bedrock_byo", company: scope.cid, iss: scope.iss, pid: scope.pid, routeClass: "agent", costMicros: 100_002, heldMicros: held, overageMicros: 100_002 - held, toleranceMicros: 10_000, latched: true });
    const stopId = over.stopId as string;
    const refused = await call(g.deps, body, mint({ mdl: [alias], tid: "task_2" }));
    expect(refused.status).toBe(422);
    const error = (JSON.parse(refused.text()) as { error: { type: string; message: string; limit: string } }).error;
    expect(error).toMatchObject({ type: "budget_exceeded", limit: "customer_source", message: CUSTOMER_SOURCE_STOP_MESSAGE });
    expect(error.message).not.toMatch(/Team=company|monthly/iu);
    expect(g.sent).toHaveBeenCalledTimes(1);
    expect(g.logs).toContainEqual({ event: "source_stop_refused", iss: scope.iss, cid: scope.cid, pid: scope.pid, source: "bedrock_byo", routeClass: "agent", stopClass: "agent", stopPid: scope.pid, stopId, stoppedAt: now, costMicros: 100_002, heldMicros: held, overageMicros: 100_002 - held });
    expect(g.logs).toContainEqual(expect.objectContaining({ event: "refused", code: "budget_exceeded", cap: "customer_source", route: "agent", payer: "bedrock_byo" }));
    // Code's runtime today reads an unknown limit as the generic stop ("other"), never the organisation's month; its follow-up maps customer_source to its own scope.
    expect(budgetScopeOfProxyBody(422, refused.text())).not.toBe("org");
  });
  it("a stop that waits for the operator (OpenRouter, an unexpected write) refuses with limit customer_source_held and words that promise no time", async () => {
    const g = gateway(2);
    const stop = { source: "openrouter" as const, routeClass: "agent" as const, pid: scope.pid, stopId: BETA_STOP_ID, stoppedAt: now, costMicros: HELD + 1, heldMicros: HELD, cause: "overage" as const };
    vi.spyOn(g.deps.meter, "reserve").mockResolvedValueOnce({ ok: false, reason: "overrun", item: "customer_source_held", held: false, stop });
    const refused = await call(g.deps, body, mint({ mdl: [alias] }));
    expect(refused.status).toBe(422);
    const error = (JSON.parse(refused.text()) as { error: { type: string; message: string; limit: string } }).error;
    expect(error).toMatchObject({ type: "budget_exceeded", limit: "customer_source_held", message: CUSTOMER_SOURCE_HELD_MESSAGE });
    expect(error.message).not.toMatch(/24 hours|monthly|Team=company/iu);
    expect(error.message).toMatch(/until Rovara's team clears it\. No spending limit was reached\.$/u);
    expect(budgetScopeOfProxyBody(422, refused.text())).toBe("customer_source_held");
    expect(g.logs).toContainEqual(expect.objectContaining({ event: "source_stop_refused", stopId: BETA_STOP_ID }));
    expect(g.sent).not.toHaveBeenCalled();
    // B5-HOLDS words (taken with B3): the own-Bedrock overage stop waits for an owner's or admin's Continue; it promises no time.
    expect(CUSTOMER_SOURCE_STOP_MESSAGE).toMatch(/until a company owner or admin chooses Continue/u);
  });
  it("a bill just over its hold (within the tolerance) logs the within-tolerance line, latches nothing, and the next call runs", async () => {
    const probe = gateway(2);
    expect((await call(probe.deps, body, mint({ mdl: [alias] }))).status).toBe(200);
    const held = probe.holds[0]!.estimateMicros;
    // Input billed so the call lands 5,000 micros over its hold (output is one token at 2 micros).
    const g = gateway(held + 5_000 - 2);
    expect((await call(g.deps, body, mint({ mdl: [alias] }))).status).toBe(200);
    expect(g.logs.filter((l) => l.event === "customer_source_over_reservation")).toEqual([]);
    expect(g.logs).toContainEqual(expect.objectContaining({ event: "customer_source_over_reservation_within_tolerance", overageMicros: 5_000, latched: false, iss: scope.iss, pid: scope.pid }));
    expect((await call(g.deps, body, mint({ mdl: [alias], tid: "task_2" }))).status).toBe(200);
  });
});

describe("a live stop never hides a spending limit", () => {
  for (const durable of [false, true]) {
    it(`a call that also fails on spend is refused by the limit, not the stop; a limit full only of other calls' holds still reads as the stop (${durable ? "Dynamo" : "memory"})`, async () => {
      const w = world(durable);
      // Another call's hold, open while the stop latches.
      const open = await w.meter.reserve({ scope: { ...scope, tid: `task_${randomUUID()}` }, caps, estimateMicros: 40_000, customerSource: "bedrock_byo", routeClass: "agent" });
      expect(open.ok).toBe(true);
      await w.spend("agent", HELD, HELD + 50_000);
      const spent = HELD + 50_000;
      const at = (companyMonth: number, estimateMicros: number) => w.meter.reserve({ scope: { ...scope, tid: `task_${randomUUID()}` }, caps: { ...caps, companyMonth }, estimateMicros, customerSource: "bedrock_byo", routeClass: "agent" });
      // The company's month has no room on settled spend alone: its limit is named (the stop's words say no limit was reached).
      expect(await at(spent + 1_000, 5_000)).toMatchObject({ ok: false, reason: "cap", item: "company", held: false });
      // Room on settled spend, full only of the open hold: a temporary answer never wins over the stop.
      expect(await at(spent + 45_000, 10_000)).toMatchObject({ ok: false, reason: "overrun", item: "customer_source" });
    });
  }
});

describe("a dormant stop's hold is fenced on its stop id", () => {
  it("a new stop latched between the read and the hold's write refuses the hold, and takes no slot (Dynamo)", async () => {
    const tables = { meter: "meter", ledger: "ledger", markers: "markers" };
    const wire = new WireDynamo(Object.values(tables));
    let race: (() => Promise<void>) | undefined;
    const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "TEST", secretAccessKey: "not-real" }), transport: async (request) => {
      if (race !== undefined && request.headers["x-amz-target"] === "DynamoDB_20120810.TransactWriteItems") { const run = race; race = undefined; await run(); }
      return wire.transport(request);
    } });
    const meter = new DynamoMeter({ db, tables, now: () => now });
    const row = { pk: companyPartition(scope.iss, scope.cid), sk: `SOURCESTOP#bedrock_byo#agent#${scope.pid}`, source: "bedrock_byo", routeClass: "agent", pid: scope.pid, stopped: true, stopId: BETA_STOP_ID, callId: BETA_STOP_ID.slice(0, -2), stoppedAt: now - 60_000, costMicros: BILLED, heldMicros: HELD, slots: 0 };
    await db.put(tables.meter, row);
    const NEW_STOP = `${randomUUID()}:1`;
    race = async () => { await db.put(tables.meter, { ...row, stopId: NEW_STOP, callId: NEW_STOP.slice(0, -2), stoppedAt: now, costMicros: HELD + 50_000 }); };
    expect(await meter.reserve({ scope, caps, estimateMicros: HELD, customerSource: "bedrock_byo", routeClass: "agent" })).toMatchObject({ ok: false, reason: "overrun", item: "customer_source", stop: { stopId: NEW_STOP } });
    expect(race).toBeUndefined();
    expect(await meter.sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent", scope.pid)).toMatchObject({ stopped: true, stopId: NEW_STOP, slots: 0 });
  });
});

describe("only an own-Bedrock overage stop expires: OpenRouter and unexpected-write stops wait for the operator", () => {
  const live = (source: "bedrock_byo" | "openrouter", extra: Record<string, unknown> = {}) => ({ pk: companyPartition(scope.iss, scope.cid), sk: `SOURCESTOP#${source}#agent#${scope.pid}`, source, routeClass: "agent", pid: scope.pid, stopped: true, stopId: BETA_STOP_ID, callId: BETA_STOP_ID.slice(0, -2), stoppedAt: now, costMicros: HELD + 50_000, heldMicros: HELD, slots: 0, ...extra });
  const later = now + 10 * SOURCE_STOP_EXPIRES_MS;
  it("an OpenRouter stop still refuses long after 24 hours (Dynamo and the stop reading)", async () => {
    const w = world(true, { at: later });
    await w.db.put(w.tables.meter, live("openrouter", { cause: "overage" }));
    expect(dormantStop(await w.meter.sourceStop(scope.iss, scope.cid, "openrouter", "agent", scope.pid), later)).toBeUndefined();
    expect(await w.meter.reserve({ scope, caps, estimateMicros: HELD, customerSource: "openrouter", routeClass: "agent" })).toMatchObject({ ok: false, reason: "overrun", item: "customer_source_held", stop: { stopId: BETA_STOP_ID } });
  });
  it("an unexpected-write stop still refuses long after 24 hours, whatever its source", async () => {
    for (const source of ["openrouter", "bedrock_byo"] as const) {
      const w = world(true, { at: later });
      await w.db.put(w.tables.meter, live(source, { cause: "unexpected_write", costMicros: HELD }));
      expect(dormantStop(await w.meter.sourceStop(scope.iss, scope.cid, source, "agent", scope.pid), later)).toBeUndefined();
      expect(await w.meter.reserve({ scope, caps, estimateMicros: HELD, customerSource: source, routeClass: "agent" })).toMatchObject({ ok: false, reason: "overrun", item: "customer_source_held" });
    }
  });
  it("an old company-wide row expires only when it is an own-Bedrock overage row", async () => {
    const companyWide = (source: "bedrock_byo" | "openrouter") => { const { pid: _pid, ...rest } = live(source); void _pid; return { ...rest, sk: `SOURCESTOP#${source}#agent` }; };
    const byo = world(true, { at: later }); await byo.db.put(byo.tables.meter, companyWide("bedrock_byo"));
    expect((await byo.reserve("agent")).ok).toBe(true);
    const or = world(true, { at: later }); await or.db.put(or.tables.meter, companyWide("openrouter"));
    expect(await or.meter.reserve({ scope, caps, estimateMicros: HELD, customerSource: "openrouter", routeClass: "agent" })).toMatchObject({ ok: false, item: "customer_source_held" });
  });
  it("an OpenRouter stop latched by a real call refuses after 24 hours (memory)", async () => {
    const clock = { at: now };
    const meter = new InMemoryMeter(() => clock.at);
    const h = await meter.reserve({ scope, caps, estimateMicros: HELD, customerSource: "openrouter", routeClass: "agent" });
    if (!h.ok) throw new Error("hold refused");
    await meter.settleV2({ reservationId: h.reservation.id, receipt: receiptFor(h.reservation.id, HELD, HELD + 1, "openrouter") });
    clock.at = later;
    expect(await meter.reserve({ scope, caps, estimateMicros: HELD, customerSource: "openrouter", routeClass: "agent" })).toMatchObject({ ok: false, item: "customer_source_held" });
  });
});
