// SPEND-SPLIT: a call that names its step also adds to the company's month counters by AI source and by step, in the same transaction as its other rows. The parts add up to the company row, a retry
// counts nothing twice, a revised receipt moves every counter by the same amount, and the route that reads the month answers only what the counters hold.
import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { chargeReceipt } from "./model-gateway-charge-receipt-fixture.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoMeter } from "../../packages/model-gateway/src/dynamo-meter.js";
import { answerCompanyRecords } from "../../packages/model-gateway/src/company-records-route.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
beforeAll(denyNetwork);

const tables = { meter: "meter", ledger: "ledger", markers: "markers" };
const scope = { iss: "https://install.example/v1/auth", cid: `org_${"a".repeat(20)}`, pid: "web", tid: "task_1" };
const caps = { task: 1000, projectMonth: 1000, companyMonth: 1000 };
const NOW = Date.parse("2026-01-31T23:59:00.000Z");
const available = (value: number) => ({ state: "available" as const, value });
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

function world() {
  const wire = new WireDynamo(Object.values(tables));
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "TEST", secretAccessKey: "not-real" }), transport: wire.transport });
  return { wire, meter: new DynamoMeter({ db, tables, now: () => NOW }) };
}
/** One held and settled call: its source (kind and provider), its step and its amount. */
async function call(meter: DynamoMeter, n: number, amount: number, kind: "rovara_ai" | "company_key", provider: string, step: string | undefined) {
  const first = chargeReceipt({ callId: id(n), source: { kind, id: `src-${provider}`, name: "Source", provider, connectionRevision: "1" }, originalReservationMicros: available(amount), amountMicros: available(amount) });
  const held = await meter.reserve({ scope, caps, estimateMicros: amount, ...(step === undefined ? {} : { step }), charge: { receipt: first, requestFingerprint: "a".repeat(64) } });
  if (!held.ok) throw new Error("reserve");
  await meter.settleV2({ reservationId: held.reservation.id, receipt: first });
  return first;
}
const sum = (figures: ReadonlyArray<{ spentMicros: number }>) => figures.reduce((total, figure) => total + figure.spentMicros, 0);

describe("the month's counters by AI source and by step", () => {
  it("add up to the company row, with Rovara's AI and the company's own key in their own buckets", async () => {
    const { meter } = world();
    await call(meter, 1, 80, "rovara_ai", "anthropic", "build");
    await call(meter, 2, 50, "company_key", "anthropic", "plan");
    await call(meter, 3, 20, "company_key", "bedrock", "build");
    const split = await meter.monthSplit(scope.iss, scope.cid, "2026-01");
    expect(split.spentMicros).toBe(150);
    expect(split.sources).toEqual(expect.arrayContaining([{ name: "rovara_ai:anthropic", spentMicros: 80, estimatedMicros: 80 }, { name: "company_key:anthropic", spentMicros: 50, estimatedMicros: 50 }, { name: "company_key:bedrock", spentMicros: 20, estimatedMicros: 20 }]));
    expect(split.steps).toEqual(expect.arrayContaining([{ name: "build", spentMicros: 100, estimatedMicros: 100 }, { name: "plan", spentMicros: 50, estimatedMicros: 50 }]));
    expect([sum(split.sources), sum(split.steps)]).toEqual([split.spentMicros, split.spentMicros]);
    expect(await meter.monthSplit(scope.iss, scope.cid, "2025-12")).toEqual({ spentMicros: 0, estimatedMicros: 0, sources: [], steps: [] });
  });

  it("count a retried settle and a repeated receipt revision once, and a revision moves every counter by the same amount", async () => {
    const { meter } = world();
    const first = await call(meter, 1, 80, "rovara_ai", "anthropic", "build");
    await call(meter, 2, 40, "company_key", "anthropic", "review");
    await meter.settleV2({ reservationId: first.callId, receipt: first });
    const final = { ...first, revision: 2, replacesRevision: 1, status: "final" as const, reason: "reported_cost" as const, amountMicros: available(30), providerCostMicros: available(30) };
    expect(await meter.applyChargeReceipt(final)).toMatchObject({ result: "applied", deltaMicros: -50 });
    expect(await meter.applyChargeReceipt(final)).toMatchObject({ result: "duplicate", deltaMicros: 0 });
    expect(await meter.applyChargeReceipt(first)).toMatchObject({ result: "older" });
    const split = await meter.monthSplit(scope.iss, scope.cid, "2026-01");
    expect(split.spentMicros).toBe(70);
    expect(split.sources.map((figure) => [figure.name, figure.spentMicros])).toEqual(expect.arrayContaining([["rovara_ai:anthropic", 30], ["company_key:anthropic", 40]]));
    expect([sum(split.sources), sum(split.steps)]).toEqual([70, 70]);
    // the final revision is no estimate; the other call still is
    expect(split.sources.find((figure) => figure.name === "rovara_ai:anthropic")!.estimatedMicros).toBe(0);
  });

  it("are left alone by a call that names no step: it is in the company row only", async () => {
    const { meter } = world();
    await call(meter, 1, 60, "rovara_ai", "anthropic", "build");
    await call(meter, 2, 25, "rovara_ai", "anthropic", undefined);
    const split = await meter.monthSplit(scope.iss, scope.cid, "2026-01");
    expect(split.spentMicros).toBe(85);
    expect([sum(split.sources), sum(split.steps)]).toEqual([60, 60]);
  });

  it("keep the hold's and the ledger row's `targets` readable by an older gateway (the counters ride in their own `split` list), so a rollback still settles, revises and corrects them", async () => {
    const { meter, wire } = world();
    const OLD_ITEMS = ["task", "person", "project", "upkeep", "company"];
    const oldReads = (targets: unknown): boolean => Array.isArray(targets) && targets.length >= 3 && targets.length <= 6 && targets.every((t: { item?: unknown; sk?: unknown }) => OLD_ITEMS.includes(t.item as string) && typeof t.sk === "string" && t.sk.startsWith("ROW#"));
    const receipt = chargeReceipt({ callId: id(1), source: { kind: "rovara_ai", id: "src-anthropic", name: "Source", provider: "anthropic", connectionRevision: "1" }, originalReservationMicros: available(80), amountMicros: available(80) });
    const held = await meter.reserve({ scope, caps, estimateMicros: 80, step: "build", charge: { receipt, requestFingerprint: "a".repeat(64) } });
    if (!held.ok) throw new Error("reserve");
    const hold = wire.items(tables.meter).find((item) => typeof item.sk === "string" && item.sk.startsWith("HOLD#"))!;
    expect(oldReads(hold.targets)).toBe(true);
    expect(hold.split).toHaveLength(2);
    await meter.settleV2({ reservationId: held.reservation.id, receipt });
    const ledger = [...wire.items(tables.ledger), ...wire.items(tables.meter)].find((item) => typeof item.sk === "string" && item.sk.startsWith("CALL#"))!;
    expect(oldReads(ledger.targets)).toBe(true);
    const split = await meter.monthSplit(scope.iss, scope.cid, "2026-01");
    expect([sum(split.sources), sum(split.steps), split.spentMicros]).toEqual([80, 80, 80]);
  });

  it("never refuse a call: a step name that is not a step name refuses it before any hold", async () => {
    const { meter, wire } = world();
    const refused = await meter.reserve({ scope, caps, estimateMicros: 10, step: "Not A Step" });
    expect(refused).toEqual({ ok: false, reason: "busy" });
    expect(wire.items(tables.meter)).toEqual([]);
  });
});

describe("the spend.read answer", () => {
  const claims = { iss: scope.iss, aud: "rovara-model-gateway-company-records" as const, jti: id(9), iat: 1, nbf: 1, exp: 2, cid: scope.cid };
  const ask = async (meter: DynamoMeter | undefined, body: Record<string, unknown>) => answerCompanyRecords(
    { verify: async () => claims, records: undefined as never, ...(meter === undefined ? {} : { spend: meter }) },
    { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: (async function* () { yield Buffer.from(JSON.stringify(body)); })() });

  it("gives the month's figures for the signed company only, and refuses what is not a month", async () => {
    const { meter } = world();
    await call(meter, 1, 80, "rovara_ai", "anthropic", "build");
    const answer = await ask(meter, { company: scope.cid, op: "spend.read", month: "2026-01" });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ company: scope.cid, month: "2026-01", spentMicros: 80, sources: [{ name: "rovara_ai:anthropic", spentMicros: 80 }], steps: [{ name: "build", spentMicros: 80 }] });
    expect((await ask(meter, { company: scope.cid, op: "spend.read", month: "2026-13" })).status).toBe(400);
    expect((await ask(meter, { company: scope.cid, op: "spend.read" })).status).toBe(400);
    expect((await ask(meter, { company: `org_${"b".repeat(20)}`, op: "spend.read", month: "2026-01" })).status).toBe(404);
    expect((await ask(undefined, { company: scope.cid, op: "spend.read", month: "2026-01" })).status).toBe(503);
  });
});
