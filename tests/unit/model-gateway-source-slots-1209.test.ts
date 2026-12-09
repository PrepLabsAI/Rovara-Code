import { beforeAll, describe, expect, it, vi } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoMeter, HOLD_SWEEP_AGE_MS, companyPartition } from "../../packages/model-gateway/src/dynamo-meter.js";
import { InMemoryMeter, type ReserveInput, type ReserveResult } from "../../packages/model-gateway/src/meter.js";
import { CUSTOMER_SOURCE_SLOTS } from "../../packages/model-gateway/src/source-stop.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
beforeAll(denyNetwork);

// BYO-SLOTS-1209: a company's own provider account may have CUSTOMER_SOURCE_SLOTS (4) calls in flight per company, source, route class and project (it was one). Every call still takes its own hold, so the
// rows' `committed` carries every in-flight reservation and a new call is admitted only while every row is under its cap. Every case runs on the in-memory meter and on the deployed (Dynamo) meter at the wire.
const TABLES = { meter: "gw-meter", ledger: "gw-ledger", markers: "gw-markers" };
const scope = { iss: "https://install.example/v1/auth", cid: `org_${"a".repeat(20)}`, pid: "web", tid: "task_1" };
const roomy = { task: 1_000_000, projectMonth: 1_000_000, companyMonth: 1_000_000 };
const T0 = Date.UTC(2026, 0, 15);
const sf = { fit: "spend-first" as const };
type Meter = InMemoryMeter | DynamoMeter;
interface World { meter: Meter; clock: { now: number }; fresh: () => Meter; wire?: WireDynamo; db?: Dynamo }
function world(kind: "memory" | "dynamo"): World {
  const clock = { now: T0 };
  if (kind === "memory") { const meter = new InMemoryMeter(() => clock.now); return { meter, clock, fresh: () => meter }; }
  const wire = new WireDynamo(Object.values(TABLES));
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "TEST", secretAccessKey: "not-real" }), transport: wire.transport });
  const make = () => new DynamoMeter({ db, tables: TABLES, now: () => clock.now });
  return { meter: make(), clock, fresh: make, wire, db };
}
let n = 0;
const call = (m: Meter, extra: Partial<ReserveInput> = {}, pid = "web"): Promise<ReserveResult> =>
  m.reserve({ scope: { ...scope, pid, tid: `task_${String(n++)}` }, caps: roomy, estimateMicros: 10, customerSource: "bedrock_byo", routeClass: "agent", ...sf, ...extra });
const ok = (r: ReserveResult) => { if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`); return r.reservation; };
const slots = async (m: Meter, pid = "web", source: "bedrock_byo" | "openrouter" = "bedrock_byo") => (await m.sourceStop(scope.iss, scope.cid, source, "agent", pid))?.slots;
// The project and company rows are the ones every call of the project shares (each call has its own task row).
const shared = (row: { item: string }) => row.item === "project" || row.item === "company";
const busy = { ok: false, reason: "busy", overrunInFlight: true };

describe.each(["memory", "dynamo"] as const)("customer-source slots on the %s meter", (kind) => {
  for (const source of ["bedrock_byo", "openrouter"] as const) it(`admits ${String(CUSTOMER_SOURCE_SLOTS)} calls at once and refuses the next one busy (${source})`, async () => {
    const w = world(kind), held = [];
    for (let i = 0; i < CUSTOMER_SOURCE_SLOTS; i++) held.push(ok(await call(w.meter, { customerSource: source })));
    expect(await slots(w.meter, "web", source)).toBe(CUSTOMER_SOURCE_SLOTS);
    expect(await call(w.meter, { customerSource: source })).toMatchObject(busy);
    // Another project, another route class and another source each have their own slots.
    expect((await call(w.meter, { customerSource: source }, "api")).ok).toBe(true);
    expect((await call(w.meter, { customerSource: source, routeClass: "product" })).ok).toBe(true);
    expect((await call(w.meter, { customerSource: source === "bedrock_byo" ? "openrouter" : "bedrock_byo" })).ok).toBe(true);
    await w.meter.settle(held[0]!, 0);
    expect((await call(w.meter, { customerSource: source })).ok).toBe(true);
  });

  it("the limit is four: four calls are admitted and the fifth is refused (the number, not the constant)", async () => {
    const w = world(kind);
    expect(CUSTOMER_SOURCE_SLOTS).toBe(4);
    for (const i of [1, 2, 3, 4]) expect((await call(w.meter)).ok, `call ${String(i)}`).toBe(true);
    expect(await call(w.meter)).toMatchObject(busy);
    expect(await slots(w.meter)).toBe(4);
  });

  // The conditional write is the guard against a race: a call that read the row before the other four took their slots must still be refused when it writes.
  it.runIf(kind === "dynamo")("the write itself refuses a fifth call and a call beside an older gateway's id, even when the call read the row stale", async () => {
    const w = world(kind), meter = w.meter as DynamoMeter;
    for (let i = 0; i < CUSTOMER_SOURCE_SLOTS; i++) ok(await call(meter));
    const read = vi.spyOn(meter, "sourceStop").mockResolvedValue(undefined);
    expect(await call(meter)).toMatchObject({ ok: false, reason: "busy" });
    read.mockRestore();
    expect(await slots(meter)).toBe(CUSTOMER_SOURCE_SLOTS);
    // An older gateway's call (its id on the project row) holds the row: a stale read cannot take a slot beside it.
    const old = world(kind), oldMeter = old.meter as DynamoMeter, db = old.db!;
    await db.put(TABLES.meter, { pk: companyPartition(scope.iss, scope.cid), sk: "SOURCESTOP#bedrock_byo#agent#web", source: "bedrock_byo", routeClass: "agent", pid: "web", stopped: false, inFlight: "older-call" });
    const stale = vi.spyOn(oldMeter, "sourceStop").mockResolvedValue(undefined);
    expect(await call(oldMeter)).toMatchObject({ ok: false, reason: "busy" });
    stale.mockRestore();
    expect(await slots(oldMeter)).toBeUndefined();
  });

  it("races for the slots: six calls at once admit exactly four, and the count is four", async () => {
    const w = world(kind);
    const results = await Promise.all(Array.from({ length: CUSTOMER_SOURCE_SLOTS + 2 }, () => call(w.meter)));
    expect(results.filter(r => r.ok)).toHaveLength(CUSTOMER_SOURCE_SLOTS);
    expect(results.filter(r => !r.ok).every(r => !r.ok && r.reason === "busy")).toBe(true);
    expect(await slots(w.meter)).toBe(CUSTOMER_SOURCE_SLOTS);
    // The project's rows carry every admitted hold and no more.
    expect((await w.meter.read({ ...scope })).filter(shared).every(row => row.reservedMicros === 10 * CUSTOMER_SOURCE_SLOTS && row.committed === 10 * CUSTOMER_SOURCE_SLOTS)).toBe(true);
  });

  it("gives a slot back on settle, once, even when the same settle is repeated", async () => {
    const w = world(kind), held = [];
    for (let i = 0; i < CUSTOMER_SOURCE_SLOTS; i++) held.push(ok(await call(w.meter)));
    await w.meter.settle(held[0]!, 4); await w.meter.settle(held[0]!, 4);
    expect(await slots(w.meter)).toBe(CUSTOMER_SOURCE_SLOTS - 1);
    expect((await call(w.meter)).ok).toBe(true);
    expect(await call(w.meter)).toMatchObject(busy);
  });

  it("gives a slot back when the call failed and was settled at its hold, and when it was settled at $0", async () => {
    const w = world(kind), held = [];
    for (let i = 0; i < CUSTOMER_SOURCE_SLOTS; i++) held.push(ok(await call(w.meter)));
    await w.meter.settle(held[0]!, 10); // failed after the provider charged its whole hold
    await w.meter.settle(held[1]!, 0); // failed before the provider saw it
    expect(await slots(w.meter)).toBe(CUSTOMER_SOURCE_SLOTS - 2);
    expect((await call(w.meter)).ok).toBe(true); expect((await call(w.meter)).ok).toBe(true);
    expect(await call(w.meter)).toMatchObject(busy);
  });

  // The in-memory meter has no dead-hold sweep (its open holds live as long as the process); only the deployed meter does.
  it.runIf(kind === "dynamo")("recovers every slot of calls that never settled: the open-hold sweep closes them after the sweep age", async () => {
    const w = world(kind);
    for (let i = 0; i < CUSTOMER_SOURCE_SLOTS; i++) ok(await call(w.meter));
    expect(await call(w.meter)).toMatchObject(busy);
    // Not yet: a call may still be running.
    expect(await w.meter.sweepOpenHolds(w.clock.now + HOLD_SWEEP_AGE_MS - 60_000, 10)).toMatchObject({ swept: 0 });
    expect(await call(w.meter)).toMatchObject(busy);
    w.clock.now += HOLD_SWEEP_AGE_MS + 60_000;
    expect(await w.meter.sweepOpenHolds(w.clock.now, 10)).toMatchObject({ swept: CUSTOMER_SOURCE_SLOTS, failed: 0 });
    expect(await slots(w.meter)).toBe(0);
    for (let i = 0; i < CUSTOMER_SOURCE_SLOTS; i++) expect((await call(w.meter)).ok).toBe(true);
    expect(await call(w.meter)).toMatchObject(busy);
  });

  it.runIf(kind === "dynamo")("recovers one crashed call's slot while three live calls keep theirs", async () => {
    const w = world(kind), crashed = ok(await call(w.meter));
    w.clock.now += HOLD_SWEEP_AGE_MS + 60_000;
    const live = []; for (let i = 0; i < CUSTOMER_SOURCE_SLOTS - 1; i++) live.push(ok(await call(w.meter)));
    expect(await call(w.meter)).toMatchObject(busy);
    expect(await w.meter.sweepOpenHolds(w.clock.now, 10)).toMatchObject({ swept: 1, failed: 0 });
    expect(await slots(w.meter)).toBe(CUSTOMER_SOURCE_SLOTS - 1);
    expect((await call(w.meter)).ok).toBe(true);
    await w.meter.settle(crashed, 0); // the late settle of the swept call changes nothing
    expect(await slots(w.meter)).toBe(CUSTOMER_SOURCE_SLOTS);
    for (const h of live) await w.meter.settle(h, 0);
  });

  it("holds across a month rollover and a restart of the gateway", async () => {
    const w = world(kind);
    for (let i = 0; i < CUSTOMER_SOURCE_SLOTS; i++) ok(await call(w.meter));
    w.clock.now = Date.UTC(2026, 1, 1, 0, 0, 5);
    expect(await call(w.fresh())).toMatchObject({ ok: false, reason: "busy" });
  });

  it("keeps every budget check: concurrent calls near the cap are admitted only while every row is under it, and the rows hold every admitted hold", async () => {
    const w = world(kind), caps = { task: 1_000_000, projectMonth: 100, companyMonth: 100 };
    // Each call holds 40 of a 100 cap. A call is admitted while the row (settled spend plus every other call's hold) is under the cap, so the third is the last: 120 held.
    const results = await Promise.all(Array.from({ length: CUSTOMER_SOURCE_SLOTS }, () => call(w.meter, { caps, estimateMicros: 40 })));
    expect(results.filter(r => r.ok)).toHaveLength(3);
    for (const refused of results.filter(r => !r.ok)) expect(["cap", "busy"]).toContain(refused.ok ? "" : refused.reason);
    const rows = (await w.meter.read(scope)).filter(shared);
    expect(rows.every(row => row.committed === 120 && row.reservedMicros === 120)).toBe(true);
    // The most a row can hold is its cap less one micro (the fit of a call on the customer's own account) plus one call's hold: the same as with one slot.
    expect(120).toBeLessThanOrEqual(100 - 1 + 40);
    expect(await call(w.meter, { caps, estimateMicros: 40 })).toMatchObject({ ok: false, reason: "cap" });
  });

  it("still holds a reserve-first call's whole hold under the cap with other calls in flight", async () => {
    const w = world(kind), caps = { task: 1_000_000, projectMonth: 100, companyMonth: 100 };
    const results = await Promise.all(Array.from({ length: CUSTOMER_SOURCE_SLOTS }, () => call(w.meter, { caps, estimateMicros: 40, fit: "reserve" })));
    expect(results.filter(r => r.ok)).toHaveLength(2);
    expect((await w.meter.read(scope)).filter(shared).every(row => row.committed === 80)).toBe(true);
  });

  it("a call without a customer source (Rovara-paid) takes no slot, writes no source row and is not limited by the count", async () => {
    const w = world(kind);
    const results = await Promise.all(Array.from({ length: CUSTOMER_SOURCE_SLOTS + 3 }, () => w.meter.reserve({ scope: { ...scope, tid: `task_${String(n++)}` }, caps: roomy, estimateMicros: 10 })));
    expect(results.every(r => r.ok)).toBe(true);
    expect(await w.meter.sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent", "web")).toBeUndefined();
    if (w.wire !== undefined) expect(w.wire.items(TABLES.meter).filter(row => String(row.sk).startsWith("SOURCESTOP#"))).toEqual([]);
  });

  it("an estimated-price (overrun-capable) call still has the project's one marker: a second one is busy even with slots free", async () => {
    const w = world(kind), overrun = { deadlineSeconds: w.clock.now / 1000 + 10, tokenExpiresSeconds: w.clock.now / 1000 + 900 };
    const first = ok(await call(w.meter, { overrun }));
    expect(await call(w.meter, { overrun })).toMatchObject(busy);
    expect((await call(w.meter)).ok).toBe(true); // an ordinary customer call still takes a free slot
    expect(await slots(w.meter)).toBe(2);
    await w.meter.settle(first, 0);
    expect((await call(w.meter, { overrun })).ok).toBe(true);
  });
});

describe("operator clear waits for every call in flight (review of BYO-SLOTS-1209)", () => {
  const actor = "arn:aws:iam::111111111111:user/operator";
  const input = { iss: scope.iss, cid: scope.cid, source: "bedrock_byo" as const, routeClass: "agent" as const, pid: "web", reason: "Invoice reviewed" };
  it("the clear write itself refuses a project stop that still has an older gateway's call (its id) on the row", async () => {
    const w = world("dynamo"), key = { pk: companyPartition(scope.iss, scope.cid), sk: "SOURCESTOP#bedrock_byo#agent#web" };
    const stop = { ...key, source: "bedrock_byo", routeClass: "agent", pid: "web", stopped: true, stopId: "over:1", stoppedAt: T0 };
    await w.db!.put(TABLES.meter, { ...stop, inFlight: "older-call" });
    const clear = () => (w.meter as DynamoMeter).clearSourceStop({ ...input, expectedStopId: "over:1", actor });
    expect(await clear()).toBe(false);
    await w.db!.put(TABLES.meter, { ...stop, slots: 0 });
    expect(await clear()).toBe(true);
  });
  it("the operator CLI shows no preview and clears nothing while any counted slot is held", async () => {
    const { runOperatorClear } = await import("../../packages/model-gateway/src/source-stop-cli.js");
    const row = { source: "bedrock_byo" as const, routeClass: "agent" as const, pid: "web", stopped: true, stopId: "over:1", stoppedAt: T0 };
    const sourceStop = vi.fn(async () => ({ ...row, slots: 1 })), clearSourceStop = vi.fn(async () => true), preview = vi.fn(), confirm = vi.fn(async () => true);
    const ports = { meter: { sourceStop, clearSourceStop }, identity: async () => actor, interactive: true, preview, confirm };
    expect(await runOperatorClear(input, ports)).toBe(false);
    expect(preview).not.toHaveBeenCalled(); expect(clearSourceStop).not.toHaveBeenCalled();
    sourceStop.mockResolvedValue({ ...row, slots: 0 });
    expect(await runOperatorClear(input, ports)).toBe(true);
    expect(clearSourceStop).toHaveBeenCalledOnce();
  });
});
