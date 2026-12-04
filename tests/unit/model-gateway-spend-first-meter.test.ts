import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoMeter, HOLD_SWEEP_AGE_MS } from "../../packages/model-gateway/src/dynamo-meter.js";
import { InMemoryMeter, type Meter, type ReserveResult } from "../../packages/model-gateway/src/meter.js";
import { chargeReceipt } from "./model-gateway-charge-receipt-fixture.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
beforeAll(denyNetwork);

// The meter half of the source-class rule (OPENROUTER-LIVE PR3, 2.2): a call on the customer's own key is held at its estimate but checked only against "is any row already at or over
// its cap" (`fit: "spend-first"`), settles at what it really cost even above the cap WITHOUT the sticky overrun latch, and the next call is refused until the limit is raised. Every case
// runs on the in-memory meter and on the deployed (Dynamo) meter at the wire: the deployed one enforces the fit inside its own conditional writes, so a change that only reached the
// in-memory meter would pass here for one and answer `busy` (a 503) for the other.
const TABLES = { meter: "gw-meter", ledger: "gw-ledger", markers: "gw-markers" };
const scope = { iss: "https://install.example/v1/auth", cid: `org_${"a".repeat(20)}`, pid: "web", tid: "task_1" };
const caps = { task: 100, projectMonth: 100, companyMonth: 100 };
// LIMIT-001: the TASK's row holds a call's whole estimate even on the customer's own key (below), so the spend-first cases that are about the other rows (project, company month) give the task a roomy limit.
const ownCaps = { task: 10_000, projectMonth: 100, companyMonth: 100 };
const T0 = Date.UTC(2026, 0, 15);
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
interface World { meter: Meter & { sweepOpenHolds?(now: number, limit: number): Promise<{ swept: number; already: number; failed: number; more: boolean }> }; clock: { now: number } }
function world(kind: "memory" | "dynamo"): World {
  const clock = { now: T0 };
  if (kind === "memory") return { meter: new InMemoryMeter(() => clock.now), clock };
  const wire = new WireDynamo(Object.values(TABLES));
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "TEST", secretAccessKey: "not-real" }), transport: wire.transport });
  return { meter: new DynamoMeter({ db, tables: TABLES, now: () => clock.now }), clock };
}
const ok = (r: ReserveResult) => { if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`); return r.reservation; };
const rows = async (w: World) => w.meter.read(scope);
const sf = { fit: "spend-first" as const };
const held = { ...sf, holdTask: true as const };

describe.each(["memory", "dynamo"] as const)("spend-first holds on the %s meter", (kind) => {
  it("is admitted when its hold is bigger than the room left (a reserve-first call of the same size is refused)", async () => {
    const w = world(kind);
    expect(await w.meter.reserve({ scope, caps, estimateMicros: 150 })).toMatchObject({ ok: false, reason: "cap" });
    const held = await w.meter.reserve({ scope, caps: ownCaps, estimateMicros: 150, ...sf });
    expect(held.ok).toBe(true);
    expect((await rows(w)).every((row) => row.reservedMicros === 150 && row.committed === 150)).toBe(true); // the hold is still taken, at the estimate
  });

  it("settles above the cap in full without the sticky latch; the next call is refused with what was spent and the cap; raising the cap frees it at once", async () => {
    const w = world(kind);
    const first = ok(await w.meter.reserve({ scope, caps: ownCaps, estimateMicros: 150, ...sf }));
    await w.meter.settle(first, 130);
    expect((await rows(w)).every((row) => row.spentMicros === 130 && row.committed === 130 && row.reservedMicros === 0 && !row.overrun)).toBe(true);
    const refused = await w.meter.reserve({ scope: { ...scope, tid: "task_2" }, caps: ownCaps, estimateMicros: 10, ...sf });
    expect(refused).toMatchObject({ ok: false, reason: "cap", held: false, limit: { spentMicros: 130, capMicros: 100 } });
    // The limit was raised: no latch to clear, the next call goes through at once.
    const raised = { task: 10_000, projectMonth: 500, companyMonth: 500 };
    expect((await w.meter.reserve({ scope: { ...scope, tid: "task_2" }, caps: raised, estimateMicros: 10, ...sf })).ok).toBe(true);
  });

  it("the same overshoot reserve-first (Rovara AI) still latches the row", async () => {
    const w = world(kind);
    const first = ok(await w.meter.reserve({ scope, caps, estimateMicros: 60 }));
    await w.meter.settle(first, 130);
    expect((await rows(w)).every((row) => row.overrun)).toBe(true);
    expect(await w.meter.reserve({ scope, caps: { task: 100, projectMonth: 500, companyMonth: 500 }, estimateMicros: 1 })).toMatchObject({ ok: false, reason: "overrun" });
  });

  it("a reserve-first settle that lands on a row a spend-first call already passed does not latch it (only a settle whose own spend crosses the cap does)", async () => {
    const w = world(kind);
    const rovara = ok(await w.meter.reserve({ scope, caps, estimateMicros: 60 })); // admitted under the cap, still open
    const own = ok(await w.meter.reserve({ scope: { ...scope, tid: "task_2" }, caps: { ...caps, task: 1000 }, estimateMicros: 10, ...sf }));
    await w.meter.settle(own, 130); // the own-key call takes the shared project and company rows past 100
    await w.meter.settle(rovara, 60); // Rovara's settle lands on rows already over the cap: no latch from it
    const rows = await w.meter.read(scope);
    expect(rows.find((r) => r.item === "project")).toMatchObject({ spentMicros: 190, overrun: false });
    expect(rows.find((r) => r.item === "task")).toMatchObject({ spentMicros: 60, overrun: false });
    // and one whose own spend crosses a cap still latches
    const other = world(kind);
    await other.meter.settle(ok(await other.meter.reserve({ scope, caps, estimateMicros: 60 })), 130);
    expect((await other.meter.read(scope)).every((r) => r.overrun)).toBe(true);
  });

  it("a row exactly at its cap stops the next call; one micro under lets it through", async () => {
    const w = world(kind);
    await w.meter.settle(ok(await w.meter.reserve({ scope, caps: ownCaps, estimateMicros: 5, ...sf })), 100);
    expect(await w.meter.reserve({ scope, caps: ownCaps, estimateMicros: 5, ...sf })).toMatchObject({ ok: false, reason: "cap" });
    const other = world(kind);
    await other.meter.settle(ok(await other.meter.reserve({ scope, caps: ownCaps, estimateMicros: 5, ...sf })), 99);
    expect((await other.meter.reserve({ scope, caps: ownCaps, estimateMicros: 5, ...sf })).ok).toBe(true);
  });

  it("the task's row holds the call's whole estimate even when it is spend-first: a hold bigger than the task's room is refused, the same hold under the project and company rows is not", async () => {
    const w = world(kind);
    expect(await w.meter.reserve({ scope, caps: { task: 100, projectMonth: 10_000, companyMonth: 10_000 }, estimateMicros: 150, ...held })).toMatchObject({ ok: false, reason: "cap", held: false, limit: { capMicros: 100 } });
    expect((await w.meter.reserve({ scope, caps: { task: 150, projectMonth: 10_000, companyMonth: 10_000 }, estimateMicros: 150, ...held })).ok).toBe(true);
    expect((await rows(w)).find((row) => row.item === "task")).toMatchObject({ reservedMicros: 150, committed: 150 });
  });

  it("calls in a burst on the task's own row cannot jointly pass its cap: the second waits for the first's hold (budget held), then the room is what the first really cost", async () => {
    const w = world(kind);
    const roomy = { task: 100, projectMonth: 10_000, companyMonth: 10_000 };
    const first = ok(await w.meter.reserve({ scope, caps: roomy, estimateMicros: 60, ...held }));
    expect(await w.meter.reserve({ scope, caps: roomy, estimateMicros: 60, ...held })).toMatchObject({ ok: false, reason: "cap", held: true });
    await w.meter.settle(first, 30);
    expect((await w.meter.reserve({ scope, caps: roomy, estimateMicros: 60, ...held })).ok).toBe(true);
    const spent = (await rows(w)).find((row) => row.item === "task")!;
    expect(spent.committed).toBeLessThanOrEqual(100);
  });

  it("a $0 limit (no AI) still refuses a spend-first call", async () => {
    const w = world(kind);
    expect(await w.meter.reserve({ scope, caps: { ...caps, task: 0 }, estimateMicros: 5, ...sf })).toMatchObject({ ok: false, reason: "cap", limit: { spentMicros: 0, capMicros: 0 } });
  });

  it("a burst admitted together passes the cap by less than one call's hold; the rest wait (budget held)", async () => {
    const w = world(kind);
    const admitted = [ok(await w.meter.reserve({ scope, caps: ownCaps, estimateMicros: 60, ...sf })), ok(await w.meter.reserve({ scope, caps: ownCaps, estimateMicros: 60, ...sf }))];
    expect((await rows(w))[0]!.committed).toBe(120); // 20 over the cap of 100: less than one hold of 60
    const third = await w.meter.reserve({ scope, caps: ownCaps, estimateMicros: 60, ...sf });
    expect(third).toMatchObject({ ok: false, reason: "cap", held: true }); // only other calls' holds stop it: the caller answers 429 budget_held, not "limit passed"
    for (const reservation of admitted) await w.meter.settle(reservation, 60);
    expect((await rows(w)).every((row) => row.spentMicros === 120 && !row.overrun)).toBe(true);
  });

  it("a late upward correction of a spend-first call does not latch the row", async () => {
    const w = world(kind);
    const hold = ok(await w.meter.reserve({ scope, caps: ownCaps, estimateMicros: 150, ...sf }));
    await w.meter.settle(hold, 80, { provider: "anthropic", model: "model", kind: "chat", usage, settledAt: w.clock.now });
    const pending = await w.meter.pendingFor({ provider: "anthropic", model: "model" }, 10);
    const input = { callKey: pending.items[0]!.callKey, realMicros: 160, caps, priceVersion: 1, estimated: false, priceSource: { source: "litellm" as const, fetchedAt: w.clock.now }, runId: "late", now: w.clock.now };
    expect(await w.meter.correct(input)).toMatchObject({ status: "corrected", deltaMicros: 80 });
    expect((await rows(w)).every((row) => row.spentMicros === 160 && !row.overrun)).toBe(true);
    expect((await w.meter.reserve({ scope: { ...scope, tid: "task_2" }, caps: { task: 10_000, projectMonth: 500, companyMonth: 500 }, estimateMicros: 1, ...sf })).ok).toBe(true);
  });

  it("a late upward receipt revision of a spend-first call does not latch the row", async () => {
    const w = world(kind);
    const receipt = chargeReceipt({ callId: "11111111-1111-4111-8111-111111111111" });
    const hold = ok(await w.meter.reserve({ scope, caps: ownCaps, estimateMicros: 80, ...sf, charge: { receipt, requestFingerprint: "a".repeat(64) } }));
    await w.meter.settleV2!({ reservationId: hold.id, receipt });
    const final = { ...receipt, revision: 2, replacesRevision: 1, status: "final" as const, reason: "reported_cost" as const, amountMicros: { state: "available" as const, value: 160 }, providerCostMicros: { state: "available" as const, value: 160 }, recordedAt: new Date(w.clock.now).toISOString() };
    expect(await w.meter.applyChargeReceipt!(final)).toMatchObject({ result: "applied", deltaMicros: 80 });
    expect((await rows(w)).every((row) => row.spentMicros === 160 && !row.overrun)).toBe(true);
  });
});

describe("a restart: the sweep closes a spend-first hold the settle never reached", () => {
  it("settles it at its estimate, above the cap, without the latch and without a failed condition", async () => {
    const w = world("dynamo");
    ok(await w.meter.reserve({ scope, caps: ownCaps, estimateMicros: 150, ...sf }));
    w.clock.now += HOLD_SWEEP_AGE_MS + 60_000;
    expect(await w.meter.sweepOpenHolds!(w.clock.now, 10)).toMatchObject({ swept: 1, failed: 0 });
    expect((await rows(w)).every((row) => row.spentMicros === 150 && row.reservedMicros === 0 && !row.overrun)).toBe(true);
  });
});
