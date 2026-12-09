import { beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { denyNetwork } from "./model-gateway-no-network.js";
import { chargeReceipt } from "./model-gateway-charge-receipt-fixture.js";
import { InMemoryMeter, type ReserveInput } from "../../packages/model-gateway/src/meter.js";
import { DynamoMeter, companyPartition } from "../../packages/model-gateway/src/dynamo-meter.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
import { caps, scope, now } from "./model-gateway-fixture.js";
import { CUSTOMER_SOURCE_SLOTS, openRouterRowParts, sourceStopKey } from "../../packages/model-gateway/src/source-stop.js";
import { runOperatorClear, runOperatorPromote } from "../../packages/model-gateway/src/source-stop-cli.js";
beforeAll(denyNetwork);

// AI-STORES V3-1: every stop, slot and in-flight marker carries the project. One project's overrun or in-flight call never blocks another project.
const actor = "arn:aws:iam::111111111111:user/operator";
const WEB = "web", API = "api";
type RouteClass = "product" | "agent";
const pk = companyPartition(scope.iss, scope.cid);
function world(durable: boolean) {
  const a = { meter: "agent", ledger: "agent-ledger", markers: "agent-markers" }, p = { meter: "product", ledger: "product-ledger", markers: "product-markers" };
  const wire = new WireDynamo([...Object.values(a), ...Object.values(p)], { namespaceTables: true });
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "TEST", secretAccessKey: "not-real" }), transport: wire.transport });
  const agent = durable ? new DynamoMeter({ db, tables: a, now: () => now }) : new InMemoryMeter(() => now);
  const product = durable ? new DynamoMeter({ db, tables: p, now: () => now, combinedCompany: { meter: a.meter, markers: a.markers } }) : new InMemoryMeter(() => now, undefined, undefined, { combineCompanyWith: agent as InMemoryMeter });
  const meter = (routeClass: RouteClass) => routeClass === "product" ? product : agent;
  const tidOf = new Map<string, string>();
  const reserve = async (routeClass: RouteClass, pid: string, extra: Partial<ReserveInput> = {}) => {
    const tid = `task_${randomUUID()}`, r = await meter(routeClass).reserve({ scope: { ...scope, pid, tid }, caps: { ...caps, combinedCompanyMonth: caps.companyMonth }, estimateMicros: 10, customerSource: "bedrock_byo", routeClass, ...extra });
    if (r.ok) tidOf.set(r.reservation.id, tid); return r;
  };
  const bill = (id: string, pid: string, amount: number, revision = 1) => chargeReceipt({ issuer: scope.iss, companyId: scope.cid, project: pid, taskId: tidOf.get(id) ?? scope.tid, callId: id, revision, ...(revision > 1 ? { replacesRevision: revision - 1 } : {}), model: { provider: "bedrock", modelId: "claude-x" }, billing: "external_provider", billableMicros: { state: "available", value: 0 }, providerCostMicros: { state: "available", value: amount }, originalReservationMicros: { state: "available", value: 10 }, amountMicros: { state: "available", value: amount }, status: "final", reason: "reported_cost", occurredAt: new Date(now).toISOString(), recordedAt: new Date(now).toISOString(), accountingMonth: new Date(now).toISOString().slice(0, 7), accountingDay: new Date(now).toISOString().slice(0, 10) });
  /** A call that cost far more than its hold: the project's stop for that class. */
  async function overage(routeClass: RouteClass, pid: string, amount = 100002) {
    const h = await reserve(routeClass, pid); if (!h.ok) throw new Error(`hold refused ${JSON.stringify(h)}`);
    const receipt = bill(h.reservation.id, pid, amount); await meter(routeClass).settleV2({ reservationId: h.reservation.id, receipt }); return receipt;
  }
  const settleFree = async (routeClass: RouteClass, h: Awaited<ReturnType<typeof reserve>>) => { if (!h.ok) throw new Error("hold refused"); await meter(routeClass).settle(h.reservation, 0); };
  const rows = () => wire.items(a.meter).filter(r => String(r.sk).startsWith("SOURCESTOP#"));
  return { a, p, wire, db, agent, product, meter, reserve, bill, overage, settleFree, rows };
}
const overrun = { ok: false, reason: "overrun" }, busy = { ok: false, reason: "busy", overrunInFlight: true };

for (const durable of [false, true]) describe(`per-project stops (${durable ? "Dynamo" : "memory"})`, () => {
  for (const routeClass of ["product", "agent"] as const) {
    const other = routeClass === "product" ? "agent" : "product";
    it(`a ${routeClass} overrun stops that project's ${routeClass} calls only: not another project, not the same project's ${other} route`, async () => {
      const w = world(durable); await w.overage(routeClass, WEB);
      expect(await w.reserve(routeClass, WEB)).toMatchObject(overrun);
      const elsewhere = await w.reserve(routeClass, API); expect(elsewhere.ok).toBe(true); await w.settleFree(routeClass, elsewhere);
      const sibling = await w.reserve(other, WEB); expect(sibling.ok).toBe(true); await w.settleFree(other, sibling);
      expect(await w.meter(routeClass).sourceStop(scope.iss, scope.cid, "bedrock_byo", routeClass, WEB)).toMatchObject({ stopped: true, pid: WEB, routeClass });
      expect(await w.meter(routeClass).sourceStop(scope.iss, scope.cid, "bedrock_byo", routeClass, API)).toMatchObject({ stopped: false });
      // Nothing company-wide is written (no class-less slot, no company-wide class row).
      expect(await w.meter(routeClass).sourceStop(scope.iss, scope.cid, "bedrock_byo")).toBeUndefined();
      expect(await w.meter(routeClass).sourceStop(scope.iss, scope.cid, "bedrock_byo", routeClass)).toBeUndefined();
    });
    it(`a later revision that shows a ${routeClass} overrun latches only the project that made the call`, async () => {
      const w = world(durable), r = await w.overage(routeClass, WEB, 5);
      const before = await w.reserve(routeClass, WEB); expect(before.ok).toBe(true); await w.settleFree(routeClass, before);
      await w.meter(routeClass).applyChargeReceipt(w.bill(r.callId, WEB, 100002, 2));
      expect(await w.reserve(routeClass, WEB)).toMatchObject(overrun);
      expect((await w.reserve(routeClass, API)).ok).toBe(true);
    });
  }
  it("the in-flight slots are CUSTOMER_SOURCE_SLOTS calls at a time per project and class: another project is not told busy", async () => {
    const w = world(durable), held = [];
    for (let i = 0; i < CUSTOMER_SOURCE_SLOTS; i++) { const h = await w.reserve("agent", WEB); expect(h.ok).toBe(true); held.push(h); }
    expect(await w.reserve("agent", WEB)).toMatchObject(busy);
    const elsewhere = await w.reserve("agent", API); expect(elsewhere.ok).toBe(true);
    await w.settleFree("agent", held[0]!);
    const again = await w.reserve("agent", WEB); expect(again.ok).toBe(true);
    for (const h of [...held.slice(1), again, elsewhere]) await w.settleFree("agent", h);
    expect(await w.meter("agent").sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent", WEB)).toMatchObject({ stopped: false, slots: 0 });
    expect((await w.meter("agent").sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent", WEB))?.inFlight).toBeUndefined();
  });
  it("an overrun while other calls are in flight stops the project at once; the others finish and give their slots back, and the operator clear waits for them", async () => {
    const w = world(durable), over = await w.reserve("agent", WEB), b = await w.reserve("agent", WEB), c = await w.reserve("agent", WEB);
    if (!over.ok || !b.ok || !c.ok) throw new Error("hold");
    await w.agent.settleV2({ reservationId: over.reservation.id, receipt: w.bill(over.reservation.id, WEB, 100002) });
    // The stop is read before the free slot: the project is stopped although one of its four slots is free.
    expect(await w.reserve("agent", WEB)).toMatchObject(overrun);
    expect(await w.meter("agent").sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent", WEB)).toMatchObject({ stopped: true, slots: 2 });
    const clear = () => w.agent.clearSourceStop({ iss: scope.iss, cid: scope.cid, source: "bedrock_byo", routeClass: "agent", pid: WEB, expectedStopId: `${over.reservation.id}:1`, actor, reason: "Invoice reviewed" });
    expect(await clear()).toBe(false);
    await w.settleFree("agent", b); expect(await clear()).toBe(false);
    await w.settleFree("agent", c);
    expect(await w.meter("agent").sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent", WEB)).toMatchObject({ stopped: true, slots: 0 });
    expect(await clear()).toBe(true);
    expect((await w.reserve("agent", WEB)).ok).toBe(true);
  });
  it("the estimated-price marker is one call in flight per project, shared by both routes of that project", async () => {
    const w = world(durable), overrunArg = { deadlineSeconds: now / 1000 + 10, tokenExpiresSeconds: now / 1000 + 900 };
    const call = (m: InMemoryMeter | DynamoMeter, pid: string) => m.reserve({ scope: { ...scope, pid, tid: `task_${randomUUID()}` }, caps: { ...caps, combinedCompanyMonth: caps.companyMonth }, estimateMicros: 10, overrun: overrunArg });
    const first = await call(w.agent, WEB); expect(first.ok).toBe(true);
    expect(await call(w.agent, WEB)).toMatchObject(busy);
    expect(await call(w.product, WEB)).toMatchObject(busy);
    const elsewhere = await call(w.agent, API); expect(elsewhere.ok).toBe(true);
    if (durable) expect(w.wire.items(w.a.markers).map(r => r.sk).sort()).toEqual(["INFLIGHT#api", "INFLIGHT#web"]);
    if (first.ok) await w.agent.settle(first.reservation, 10);
    expect((await call(w.product, WEB)).ok).toBe(true);
  });
});

describe("Dynamo rows: new keys, old rows honoured, holds taken before the change", () => {
  it("writes the project key, with the project on the row, and never the company-wide rows", async () => {
    const w = world(true); await w.overage("product", WEB); await w.overage("agent", API);
    expect(w.rows().map(r => r.sk).sort()).toEqual(["SOURCESTOP#bedrock_byo#agent#api", "SOURCESTOP#bedrock_byo#product#web"]);
    expect(w.rows().find(r => r.sk === "SOURCESTOP#bedrock_byo#product#web")).toMatchObject({ pk, source: "bedrock_byo", routeClass: "product", pid: WEB, stopped: true });
    expect(sourceStopKey("openrouter", "agent", "web")).toBe("SOURCESTOP#openrouter#agent#web");
    expect(sourceStopKey("openrouter", "agent")).toBe("SOURCESTOP#openrouter#agent");
    expect(sourceStopKey("openrouter")).toBe("SOURCESTOP#openrouter");
  });
  it("the agent sentinel row carries the project and stays distinct from the product row of the same source id", () => {
    expect(openRouterRowParts("agent", "web", "src_x")).toEqual(["task", "", "openrouter", "src_x", "web", "agent"]);
    expect(openRouterRowParts("product", "web", "src_x")).toEqual(["task", "", "openrouter", "src_x", "web"]);
    expect(openRouterRowParts("agent", "api", "src_x")).not.toEqual(openRouterRowParts("agent", "web", "src_x"));
  });
  it("a latched agent sentinel row stops its own project, not another, and the old company-wide sentinel still stops every project (agent class only)", async () => {
    const w = world(true);
    const openrouterHold = (routeClass: RouteClass, pid: string) => {
      const receipt = chargeReceipt({ issuer: scope.iss, companyId: scope.cid, project: pid, taskId: "task_s", callId: randomUUID(), accountingMonth: new Date(now).toISOString().slice(0, 7), accountingDay: new Date(now).toISOString().slice(0, 10), occurredAt: new Date(now).toISOString(), recordedAt: new Date(now).toISOString(), billing: "external_provider", model: { provider: "openrouter", modelId: "vendor/model" }, source: { kind: "company_key", id: "src_x", name: "X", provider: "openrouter", connectionRevision: "r1" } });
      return w.meter(routeClass).reserve({ scope: { ...scope, pid, tid: "task_s" }, caps: { ...caps, combinedCompanyMonth: caps.companyMonth }, estimateMicros: Number((receipt.amountMicros as { value: number }).value), customerSource: "openrouter", routeClass, fit: "spend-first", charge: { receipt, kind: "chat", requestFingerprint: "a".repeat(64) } }).then(async (r) => { if (r.ok) receipts.set(r.reservation.id, receipt); return r; });
    };
    const receipts = new Map<string, ReturnType<typeof chargeReceipt>>();
    const release = async (routeClass: RouteClass, r: Awaited<ReturnType<typeof openrouterHold>>) => { if (r.ok) await w.meter(routeClass).settleV2({ reservationId: r.reservation.id, receipt: receipts.get(r.reservation.id)! }); };
    const sentinel = (parts: string[]) => ({ pk, sk: `ROW#${JSON.stringify(parts)}`, item: "task", company: scope.cid, spentMicros: 0, estimatedMicros: 0, reservedMicros: 0, committed: 0, overrun: true });
    await w.db.put(w.a.meter, sentinel(openRouterRowParts("agent", WEB, "src_x")));
    expect(await openrouterHold("agent", WEB)).toMatchObject(overrun);
    const ok = await openrouterHold("agent", API); expect(ok.ok).toBe(true); await release("agent", ok);
    const prod = await openrouterHold("product", WEB); expect(prod.ok).toBe(true); await release("product", prod);
    await w.db.put(w.a.meter, sentinel(["task", "", "openrouter", "src_x"]));
    expect(await openrouterHold("agent", API)).toMatchObject(overrun);
    const product = await openrouterHold("product", API); expect(product.ok).toBe(true);
  });
  it("old company-wide rows still stop (fail closed) every project until an operator clears them", async () => {
    for (const [sk, extra, blocked] of [
      ["SOURCESTOP#bedrock_byo", {}, ["product", "agent"]],
      ["SOURCESTOP#bedrock_byo#agent", { routeClass: "agent" }, ["agent"]],
      ["SOURCESTOP#bedrock_byo#product", { routeClass: "product" }, ["product"]],
    ] as const) {
      const w = world(true);
      await w.db.put(w.a.meter, { pk, sk, source: "bedrock_byo", ...extra, stopped: true, stopId: "old:1", stoppedAt: now });
      for (const pid of [WEB, API]) for (const routeClass of ["product", "agent"] as const) {
        const r = await w.reserve(routeClass, pid);
        if ((blocked as readonly string[]).includes(routeClass)) expect(r, `${sk} ${pid} ${routeClass}`).toMatchObject(overrun);
        else { expect(r.ok).toBe(true); await w.settleFree(routeClass, r); }
      }
    }
  });
  it("an old company-wide in-flight slot and an old company-wide marker still say busy to every project, and an expired marker does not", async () => {
    const w = world(true);
    await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo", source: "bedrock_byo", stopped: false, inFlight: "old-call" });
    expect(await w.reserve("agent", API)).toMatchObject(busy);
    const m = world(true), overrunArg = { deadlineSeconds: now / 1000 + 10, tokenExpiresSeconds: now / 1000 + 900 };
    const estimated = (pid: string) => m.agent.reserve({ scope: { ...scope, pid, tid: `task_${randomUUID()}` }, caps, estimateMicros: 10, overrun: overrunArg });
    await m.db.put(m.a.markers, { pk, sk: "INFLIGHT", owner: "old-call", expiresSeconds: now / 1000 + 30, expiresAt: now / 1000 + 30 });
    expect(await estimated(API)).toMatchObject(busy);
    await m.db.put(m.a.markers, { pk, sk: "INFLIGHT", owner: "old-call", expiresSeconds: now / 1000 - 1, expiresAt: now / 1000 - 1 });
    expect((await estimated(API)).ok).toBe(true);
  });
  it("a hold taken before the change releases the slot and the marker on the rows it took, and a latch lands on the project row", async () => {
    const w = world(true), overrunArg = { deadlineSeconds: now / 1000 + 10, tokenExpiresSeconds: now / 1000 + 900 };
    const h = await w.reserve("agent", WEB, { overrun: overrunArg }); if (!h.ok) throw new Error("hold");
    const id = h.reservation.id;
    // Rewrite what the new code wrote into what the old code would have written: class-less slot, class-less marker, hold without the project flag.
    const hold = w.wire.items(w.a.meter).find(r => r.sk === `HOLD#${id}`)!; const oldHold = Object.fromEntries(Object.entries(hold).filter(([key]) => key !== "perProject" && key !== "slotted"));
    await w.db.put(w.a.meter, oldHold as never);
    await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo", source: "bedrock_byo", stopped: false, inFlight: id });
    await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo#agent#web", source: "bedrock_byo", routeClass: "agent", pid: WEB, stopped: false, slots: 0 });
    await w.db.delete(w.a.markers, { pk, sk: "INFLIGHT#web" }, e => `${e.name("owner")} = ${e.value(id)}`);
    await w.db.put(w.a.markers, { pk, sk: "INFLIGHT", owner: id, expiresSeconds: now / 1000 + 30, expiresAt: now / 1000 + 30 });
    expect(await w.reserve("agent", API)).toMatchObject(busy);
    await w.agent.settleV2({ reservationId: id, receipt: w.bill(id, WEB, 100002) });
    expect(w.wire.items(w.a.meter).find(r => r.sk === "SOURCESTOP#bedrock_byo")?.inFlight).toBeUndefined();
    expect(w.wire.items(w.a.markers)).toEqual([]);
    expect(w.wire.items(w.a.meter).find(r => r.sk === "SOURCESTOP#bedrock_byo#agent#web")).toMatchObject({ stopped: true, pid: WEB });
    expect((await w.reserve("agent", API)).ok).toBe(true);
  });
  it("settling a new hold releases its slot and writes its latch in one update on the project row", async () => {
    const w = world(true), h = await w.reserve("product", WEB); if (!h.ok) throw new Error("hold");
    expect(w.rows()).toEqual([expect.objectContaining({ sk: "SOURCESTOP#bedrock_byo#product#web", slots: 1, stopped: false, pid: WEB })]);
    const transact = vi.spyOn(w.db, "transact");
    await w.product.settleV2({ reservationId: h.reservation.id, receipt: w.bill(h.reservation.id, WEB, 100002) });
    const keys = transact.mock.calls.flatMap(([actions]) => actions.filter(a => a.kind === "Update" && String((a as { key: { sk: string } }).key.sk).startsWith("SOURCESTOP#")).map(a => (a as { key: { sk: string } }).key.sk));
    expect(keys).toEqual(["SOURCESTOP#bedrock_byo#product#web"]);
    expect(w.rows()).toEqual([expect.objectContaining({ stopped: true, stopId: `${h.reservation.id}:1` })]);
    expect(w.rows()[0]!.inFlight).toBeUndefined(); expect(w.rows()[0]!.slots).toBe(0);
  });
  it("the operator clear of an old company-wide stop waits for a call still in flight on the old company-wide slot", async () => {
    const w = world(true), input = { iss: scope.iss, cid: scope.cid, source: "bedrock_byo" as const, routeClass: "agent" as const, expectedStopId: "old:1", actor, reason: "Invoice reviewed" };
    await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo#agent", source: "bedrock_byo", routeClass: "agent", stopped: true, stopId: "old:1", stoppedAt: now });
    await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo", source: "bedrock_byo", stopped: false, inFlight: "old-call" });
    expect(await w.agent.clearSourceStop(input)).toBe(false);
    await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo", source: "bedrock_byo", stopped: false });
    expect(await w.agent.clearSourceStop(input)).toBe(true);
  });
  it("a hold of the gateway from before the counted slots (its id on the project row) blocks the row until it settles, and settling it frees the row", async () => {
    const w = world(true), h = await w.reserve("agent", WEB); if (!h.ok) throw new Error("hold");
    const id = h.reservation.id, hold = w.wire.items(w.a.meter).find(r => r.sk === `HOLD#${id}`)!;
    // What the previous version wrote: the hold without the counted-slot flag, the project row with its one id and no count.
    await w.db.put(w.a.meter, Object.fromEntries(Object.entries(hold).filter(([key]) => key !== "slotted")) as never);
    await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo#agent#web", source: "bedrock_byo", routeClass: "agent", pid: WEB, stopped: false, inFlight: id });
    expect(await w.reserve("agent", WEB)).toMatchObject(busy);
    expect((await w.reserve("agent", API)).ok).toBe(true);
    await w.agent.settle(h.reservation, 0);
    expect(w.rows().find(r => r.sk === "SOURCESTOP#bedrock_byo#agent#web")?.inFlight).toBeUndefined();
    expect((await w.reserve("agent", WEB)).ok).toBe(true);
  });
});

describe("operator clear and promote", () => {
  for (const durable of [false, true]) it(`clear takes a project: it clears that project only, and only while that project has no call in flight (${durable})`, async () => {
    const w = world(durable), web = await w.overage("agent", WEB), api = await w.overage("agent", API);
    const clear = (pid: string | undefined, receipt: { callId: string }) => w.agent.clearSourceStop({ iss: scope.iss, cid: scope.cid, source: "bedrock_byo", routeClass: "agent", ...(pid === undefined ? {} : { pid }), expectedStopId: `${receipt.callId}:1`, actor, reason: "Invoice reviewed" });
    expect(await clear(undefined, web)).toBe(false); // no company-wide row exists
    expect(await clear(API, web)).toBe(false); // wrong stop id
    expect(await clear(WEB, web)).toBe(true);
    expect(await w.reserve("agent", API)).toMatchObject(overrun);
    const h = await w.reserve("agent", WEB); expect(h.ok).toBe(true);
    expect(await clear(API, api)).toBe(true); // web's call in flight does not block clearing api
    await w.settleFree("agent", h);
    if (durable) expect(w.wire.items(w.a.ledger).filter(r => String(r.sk).startsWith("SOURCESTOPCLEAR#")).map(r => r.pid).sort()).toEqual([API, WEB]);
  });
  it("clear without a project still clears an old company-wide row", async () => {
    const w = world(true); await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo#agent", source: "bedrock_byo", routeClass: "agent", stopped: true, stopId: "old:1", stoppedAt: now });
    await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo", source: "bedrock_byo", stopped: false });
    expect(await w.agent.clearSourceStop({ iss: scope.iss, cid: scope.cid, source: "bedrock_byo", routeClass: "agent", expectedStopId: "old:1", actor, reason: "Invoice reviewed" })).toBe(true);
    expect((await w.reserve("agent", WEB)).ok).toBe(true);
  });
  it("the CLI previews the project row key and names the project in the phrase", async () => {
    const preview = vi.fn(), confirm = vi.fn(async () => true), clearSourceStop = vi.fn(async () => true);
    const sourceStop = vi.fn(async () => ({ source: "bedrock_byo" as const, routeClass: "product" as const, pid: WEB, stopped: true, stopId: "call:1", stoppedAt: now }));
    const input = { iss: scope.iss, cid: scope.cid, source: "bedrock_byo" as const, routeClass: "product" as const, pid: WEB, reason: "Invoice reviewed" };
    expect(await runOperatorClear(input, { meter: { sourceStop, clearSourceStop }, interactive: true, identity: async () => actor, preview, confirm })).toBe(true);
    expect(sourceStop).toHaveBeenCalledWith(scope.iss, scope.cid, "bedrock_byo", "product", WEB);
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ recordKey: "SOURCESTOP#bedrock_byo#product#web" }));
    expect(confirm).toHaveBeenCalledWith(`CLEAR ${scope.cid} bedrock_byo product ${WEB} call:1`);
    expect(clearSourceStop).toHaveBeenCalledWith(expect.objectContaining({ pid: WEB, expectedStopId: "call:1" }));
    await expect(runOperatorClear({ ...input, pid: "Bad Pid" }, { meter: { sourceStop, clearSourceStop }, interactive: true, identity: async () => actor, preview, confirm })).rejects.toThrow("operator clear refused");
  });
  for (const durable of [false, true]) it(`promote copies each live project stop to the old company-wide row, so rolled-back code stops that project's source (${durable})`, async () => {
    const w = world(durable); await w.overage("product", WEB); await w.overage("agent", API);
    const ok = await w.reserve("agent", WEB); expect(ok.ok).toBe(true); await w.settleFree("agent", ok);
    expect(await w.agent.sourceStop(scope.iss, scope.cid, "bedrock_byo", "product")).toBeUndefined();
    const listed = await w.agent.projectSourceStops(scope.iss, scope.cid);
    expect(listed.filter(s => s.stopped).map(s => `${s.source}/${s.routeClass}/${s.pid}`).sort()).toEqual(["bedrock_byo/agent/api", "bedrock_byo/product/web"]);
    const events: unknown[] = [];
    const ports = { meter: w.agent, interactive: true, identity: async () => actor, preview: (v: unknown) => { events.push(v); }, confirm: async (phrase: string) => { events.push(phrase); return true; } };
    expect(await runOperatorPromote({ iss: scope.iss, cid: scope.cid, reason: "Rolling back the gateway" }, ports)).toBe(2);
    expect(events[1]).toBe(`PROMOTE ${scope.cid} 2`);
    expect(await w.agent.sourceStop(scope.iss, scope.cid, "bedrock_byo", "product")).toMatchObject({ stopped: true, promotedFrom: WEB });
    expect(await w.agent.sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent")).toMatchObject({ stopped: true, promotedFrom: API });
    // Idempotent: nothing new to copy once the old rows are stopped.
    expect(await runOperatorPromote({ iss: scope.iss, cid: scope.cid, reason: "Rolling back the gateway" }, ports)).toBe(0);
    // Not interactive, not confirmed, not an operator: nothing is written.
    await expect(runOperatorPromote({ iss: scope.iss, cid: scope.cid, reason: "x" }, { ...ports, interactive: false })).rejects.toThrow();
    await expect(runOperatorPromote({ iss: scope.iss, cid: scope.cid, reason: "x" }, { ...ports, identity: async () => "arn:aws:sts::111111111111:assumed-role/Gateway/task" })).rejects.toThrow();
    if (durable) expect(w.wire.items(w.a.ledger).filter(r => String(r.sk).startsWith("SOURCESTOPPROMOTE#")).map(r => r.pid).sort()).toEqual([API, WEB]);
  });
  it("after promote, the OLD gateway's clear transaction succeeds on the copied row (it needs the class-less row), and promote never overwrites or slots the class-less row", async () => {
    const w = world(true), receipt = await w.overage("agent", WEB);
    const ports = { meter: w.agent, interactive: true, identity: async () => actor, preview: () => undefined, confirm: async () => true };
    expect(await runOperatorPromote({ iss: scope.iss, cid: scope.cid, reason: "Rolling back" }, ports)).toBe(1);
    expect(w.wire.items(w.a.meter).find(r => r.sk === "SOURCESTOP#bedrock_byo")).toMatchObject({ source: "bedrock_byo", stopped: false });
    expect(w.wire.items(w.a.meter).find(r => r.sk === "SOURCESTOP#bedrock_byo")?.inFlight).toBeUndefined();
    // The base version's clear, as it was written (1f6529406): the class row, then the class-less row that must already exist, then the audit row.
    const oldClear = (stopId: string) => w.db.transact([
      { kind: "Update", table: w.a.meter, key: { pk, sk: "SOURCESTOP#bedrock_byo#agent" }, condition: e => `${e.name("stopped")} = ${e.value(true)} AND ${e.name("stopId")} = ${e.value(stopId)} AND attribute_not_exists(${e.name("inFlight")})`, update: e => `SET ${e.name("stopped")} = ${e.value(false)}` },
      { kind: "Update", table: w.a.meter, key: { pk, sk: "SOURCESTOP#bedrock_byo" }, condition: e => `attribute_exists(${e.name("pk")}) AND attribute_not_exists(${e.name("inFlight")})`, update: e => `SET ${e.name("source")} = ${e.value("bedrock_byo")}` },
    ], randomUUID());
    await expect(oldClear(`${receipt.callId}:1`)).resolves.toBeUndefined();
    expect(await w.agent.sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent")).toMatchObject({ stopped: false });
    // An existing class-less stop is not overwritten by a later promote.
    await w.overage("product", API);
    await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo", source: "bedrock_byo", stopped: true, stopId: "legacy:1", stoppedAt: now });
    expect(await runOperatorPromote({ iss: scope.iss, cid: scope.cid, reason: "Rolling back" }, ports)).toBeGreaterThan(0);
    expect(await w.agent.sourceStop(scope.iss, scope.cid, "bedrock_byo")).toMatchObject({ stopped: true, stopId: "legacy:1" });
  });
  it("promote does not copy a cleared project stop and never overwrites an old row that is already stopped", async () => {
    const w = world(true), receipt = await w.overage("agent", WEB);
    await w.agent.clearSourceStop({ iss: scope.iss, cid: scope.cid, source: "bedrock_byo", routeClass: "agent", pid: WEB, expectedStopId: `${receipt.callId}:1`, actor, reason: "Invoice reviewed" });
    const none = vi.fn(async () => false);
    const ports = { meter: { projectSourceStops: w.agent.projectSourceStops.bind(w.agent), promoteSourceStop: none }, interactive: true, identity: async () => actor, preview: () => undefined, confirm: async () => true };
    expect(await runOperatorPromote({ iss: scope.iss, cid: scope.cid, reason: "Rolling back" }, ports)).toBe(0);
    expect(none).not.toHaveBeenCalled();
    await w.overage("agent", API);
    await w.db.put(w.a.meter, { pk, sk: "SOURCESTOP#bedrock_byo#agent", source: "bedrock_byo", routeClass: "agent", stopped: true, stopId: "old:1", stoppedAt: now });
    expect(await runOperatorPromote({ iss: scope.iss, cid: scope.cid, reason: "Rolling back" }, { ...ports, meter: w.agent })).toBe(0);
    expect(await w.agent.sourceStop(scope.iss, scope.cid, "bedrock_byo", "agent")).toMatchObject({ stopId: "old:1" });
  });
});
