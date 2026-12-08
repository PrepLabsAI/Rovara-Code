// BETA-ANSWERS-1208: a pending call a charge receipt owns (an estimated, derived-rate receipt waiting for its next revision) can never be changed by a price correction: `correct` answers
// "busy" for it. The runner used to ask anyway, on every maintenance pass, and logged one `price_correction_busy` line per such call (216 lines in seven minutes on beta, 54 calls on four tasks).
import { beforeAll, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { chargeReceipt } from "./model-gateway-charge-receipt-fixture.js";
import { InMemoryMeter, type CorrectionInput, type Meter } from "../../packages/model-gateway/src/meter.js";
import { DynamoMeter } from "../../packages/model-gateway/src/dynamo-meter.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { runCorrections, type CorrectionLog } from "../../packages/model-gateway/src/correction.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
import { PENDING_RETENTION_DAYS } from "../../packages/model-gateway/src/price-constants.js";
beforeAll(denyNetwork);
const tables = { meter: "meter", ledger: "ledger", markers: "markers" };
const at = Date.parse("2026-01-31T23:59:00.000Z");
const scope = { iss: "https://install.example/v1/auth", cid: `org_${"a".repeat(20)}`, pid: "web", tid: "task_1" };
const caps = { task: 100_000, projectMonth: 100_000, companyMonth: 100_000 };
const AMOUNT = 80;
const usage = { state: "available" as const, value: { input: 1032, output: 28, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0 } };
const prices = { priceFor: () => ({ inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 1_000_000, cacheReadMicrosPerMTok: 1, cacheWrite5mMicrosPerMTok: 1, cacheWrite1hMicrosPerMTok: 1, priceVersion: 9, origin: { source: "litellm" as const, fetchedAt: at } }) };

for (const adapter of ["memory", "dynamo"]) it(`${adapter}: a receipted pending call is left to its receipt: no correct attempt, no busy line, nothing skipped, and a plain estimated call is still corrected`, async () => {
  const wire = new WireDynamo(Object.values(tables));
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "TEST", secretAccessKey: "not-real" }), transport: wire.transport });
  const meter: Meter & { settleV2(input: unknown): Promise<unknown> } = (adapter === "memory" ? new InMemoryMeter(() => at) : new DynamoMeter({ db, tables, now: () => at }));
  const model = { provider: "openai", modelId: "gpt-test" };
  // One call whose money a charge receipt owns (estimated at a derived rate) ...
  const held = await meter.reserve({ scope, caps, estimateMicros: AMOUNT }); if (!held.ok) throw new Error("reserve");
  await meter.settleV2({ reservationId: held.reservation.id, receipt: chargeReceipt({ callId: held.reservation.id, model, status: "estimated", reason: "derived_rate", usage, usageComplete: true } as never) });
  // ... and one plain estimated call (no receipt) of the same model, which a price correction may still change.
  const plain = await meter.reserve({ scope: { ...scope, tid: "task_2" }, caps, estimateMicros: AMOUNT }); if (!plain.ok) throw new Error("reserve");
  await meter.settle(plain.reservation, AMOUNT, { provider: model.provider, model: model.modelId, kind: "chat", usage: { input: 1032, output: 28, cacheRead: 0, cacheWrite: 0 }, settledAt: at });
  const page = await meter.pendingFor({ provider: model.provider, model: model.modelId }, 10);
  expect(page.items).toHaveLength(2);
  for (const call of page.items) expect(call.receipted === true, call.callKey).toBe(call.callKey.includes(held.reservation.id));
  const asked: string[] = [];
  const spy: Meter = new Proxy(meter, { get(target, name): unknown {
    if (name === "correct") return (input: CorrectionInput) => { asked.push(input.callKey); return target.correct(input); };
    const value: unknown = Reflect.get(target, name, target);
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
  } });
  const logs: CorrectionLog[] = [];
  const report = await runCorrections({ meter: spy, prices, caps: { capsFor: async () => caps }, now: at + 60_000, runId: "run", log: (line) => logs.push(line) });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(plain.reservation.id);
  expect(report).toMatchObject({ corrected: 1, skipped: 0, more: false });
  expect(logs.filter((line) => line.event === "price_correction_busy")).toEqual([]);
  // Another pass: the receipted call is still pending, still not asked about, still silent.
  const again: CorrectionLog[] = [];
  expect(await runCorrections({ meter: spy, prices, caps: { capsFor: async () => caps }, now: at + 120_000, runId: "run-2", log: (line) => again.push(line) })).toMatchObject({ corrected: 0, skipped: 0, more: false });
  expect(again).toEqual([]);
  expect(asked).toHaveLength(1);
  expect((await meter.pendingFor({ provider: model.provider, model: model.modelId }, 10)).items.map((call) => call.callKey)).toEqual([expect.stringContaining(held.reservation.id)]);
  // The expiry read marks it the same way in both meters (the memory and DynamoDB adapters agree on every pending read).
  const old = await meter.pendingExpired(at + (PENDING_RETENTION_DAYS + 1) * 86_400_000, 10);
  expect(old.items.map((call) => [call.callKey.includes(held.reservation.id), call.receipted])).toEqual([[true, true]]);
});
