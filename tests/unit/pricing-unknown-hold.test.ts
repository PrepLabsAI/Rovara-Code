// PRICING-CODE-A PR5 (money): an unknown price takes the unknown-call hold (B5), and an unknown spend counts at its hold instead of blocking the company's whole day (B4).
//   B5  a second review on a model with no price used to send an estimate of $0, which holds nothing; it now sends none, so the admission holds `UNKNOWN_CALL_HOLD_MICROS`.
//   B4  a booked call with no price (or still waiting for its usage) used to add an "uncounted entry" to the day, so every start was refused until midnight; on a ledger that keeps holds it is
//       now counted on the day's load at its held amount, drawn from the task's own hold first.
import { describe, expect, it } from "vitest";
import type { AdmissionRequest, MeterEntry, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { companyDayKey } from "../../packages/broker/src/core/cost/ledger.js";
import { readDayLoad } from "../../packages/broker/src/core/cost/holds.js";
import { COMPANY_DAY_CAP_REACHED, UNKNOWN_CALL_HOLD_MICROS, createHostedAdmission, createHostedLedger, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { chargeReceipt } from "./charge-receipt-fixture.js";
import { COMPANY, GPT, OWNER, createWorld } from "../support/second-review-world.js";
import { costLine, costUsdOf, createCostLedger } from "../../packages/broker/src/core/cost/ledger.js";
import { closedSessionCostUsd } from "../../packages/broker/src/core/task-flow/close-recovery-projection.js";
import { readTaskMoney } from "../../packages/broker/src/core/cost/task-money.js";

const ORG = "org_staging0000000000001" as OrgId;
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const DAY = "2026-11-15";
const NOW = new Date(`${DAY}T10:00:00.000Z`);
const SETTINGS: HostedAdmissionSettings = { taskCapMicros: 5_000_000, companyDayCapMicros: 25_000_000 };

const meter = {
  async price() { return null; },
  async record(e: MeterEntry) {
    return e.usage.modelId === "unpriced" ? { cost: null, source: "unknown" as const } : { cost: { micros: e.usage.tokens.input, currency: "USD" }, source: "price-table" as const };
  },
};
function setup(settings: HostedAdmissionSettings = SETTINGS) {
  const store = new MemoryDocumentStore();
  const now = () => NOW;
  const ledger = createHostedLedger({ store, metering: meter, now });
  const admission = createHostedAdmission({ settings, store, ledger, now, runStopWired: true });
  const book = (entryId: string, modelId: string, micros = 0, taskId = TASK) =>
    ledger.recordUsage({ companyId: ORG, entryId, at: NOW.toISOString(), taskId, usage: { provider: "anthropic", modelId, tokens: { input: modelId === "unpriced" ? Math.max(1, micros) : micros, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  const day = async (company: string = ORG) => store.get(companyDayKey(company, DAY));
  const start = (key: string) => admission.admit({ companyId: ORG, idempotencyKey: key, action: "task.start", subject: { type: "task", id: `t-${key}` }, taskStart: { workflow: true, path: "QUICK" } } as unknown as AdmissionRequest);
  return { store, ledger, admission, book, day, start };
}

describe("B5: a second review on a model with no price holds the unknown-call hold, never $0", () => {
  async function reviewOn(price: (() => undefined) | undefined) {
    const s = setup({ ...SETTINGS, companyDayCapMicros: 3 * UNKNOWN_CALL_HOLD_MICROS });
    const requests: AdmissionRequest[] = [];
    const admission = { ...s.admission, admit: async (request: AdmissionRequest) => { requests.push(request); return s.admission.admit(request); } };
    const world = createWorld({ store: s.store, admission });
    if (price !== undefined) world.seams.price = price;
    await world.review.apply(OWNER, { action: "choose", primary: GPT });
    await world.review.apply(OWNER, { action: "mode", scope: "company", mode: "shadow" });
    const prepare = () => world.review.prepare({ task: { taskId: TASK, project: "payments", workflow: { candidate: { digest: "d".repeat(64) } } }, reviewers: ["CRITIC"] });
    return { s, requests, prepare };
  }

  it("sends no $0 estimate, and the day carries the hold", async () => {
    const { s, requests, prepare } = await reviewOn(() => undefined);
    const started = await prepare();
    const call = requests.filter((r) => r.action === "model.call");
    expect(call).toHaveLength(1);
    expect(call[0]!.estimate).toBeUndefined();
    expect(started.record?.reservationId).toBeTruthy();
    expect(await s.day(COMPANY)).toMatchObject({ loadMicros: UNKNOWN_CALL_HOLD_MICROS });
  });

  it("a priced model still holds its own estimate (unchanged)", async () => {
    const { s, requests, prepare } = await reviewOn(undefined);
    await prepare();
    const call = requests.filter((r) => r.action === "model.call");
    expect(call[0]!.estimate?.cost?.micros).toBeGreaterThan(0);
    expect((await s.day(COMPANY))!["loadMicros"]).toBe(call[0]!.estimate!.cost!.micros);
  });

  it("parallel unpriced second reviews each take the hold: the day fills, the next is refused as budget", async () => {
    const { s, prepare } = await reviewOn(() => undefined);
    const runs = await Promise.all([prepare(), prepare(), prepare(), prepare(), prepare()]);
    const admitted = runs.filter((r) => r.record?.reservationId !== undefined);
    expect(admitted).toHaveLength(3);
    expect(runs.filter((r) => r.record?.notRun?.reason === "budget")).toHaveLength(2);
    expect(await s.day(COMPANY)).toMatchObject({ loadMicros: 3 * UNKNOWN_CALL_HOLD_MICROS });
  });
});

describe("B4: a call booked with no price counts at its hold; it no longer blocks the day", () => {
  it("one unpriced call leaves the day readable; load rises by the hold; starts still go while there is room", async () => {
    const s = setup();
    await s.book("u1", "unpriced");
    expect(await readDayLoad(s.store, ORG, DAY)).toBe(UNKNOWN_CALL_HOLD_MICROS);
    expect(await s.day()).toMatchObject({ uncountedEntries: 0, heldUnknownEntries: 1, usdMicros: 0 });
    expect((await s.start("a")).allowed).toBe(true);
  });

  it("the day still fills: unpriced calls count against the cap, so a full day refuses with the day-cap words", async () => {
    const s = setup({ ...SETTINGS, companyDayCapMicros: 2 * UNKNOWN_CALL_HOLD_MICROS });
    await s.book("u1", "unpriced");
    await s.book("u2", "unpriced");
    expect(await s.admission.admit({ companyId: ORG, idempotencyKey: "ask", action: "model.call" })).toMatchObject({ allowed: false, code: "company_day_cap", message: COMPANY_DAY_CAP_REACHED });
  });

  it("parallel unpriced bookings add exactly one hold each, no more and no fewer", async () => {
    const s = setup();
    await Promise.all(Array.from({ length: 8 }, (_, i) => s.book(`p${String(i)}`, "unpriced", 0, `task-${String(i)}`)));
    expect(await s.day()).toMatchObject({ loadMicros: 8 * UNKNOWN_CALL_HOLD_MICROS, heldUnknownEntries: 8, uncountedEntries: 0 });
  });

  it("a task's own start hold covers its unpriced call: the day counts it once", async () => {
    const s = setup();
    const staged = await s.admission.stage({ companyId: ORG, idempotencyKey: `task.start:${TASK}:1`, action: "task.start", subject: { type: "task", id: TASK }, taskStart: { workflow: true, path: "QUICK" } } as unknown as AdmissionRequest);
    if (!staged.decision.allowed) throw new Error("start refused");
    await s.store.transact([...staged.items, { kind: "put", item: { pk: `TASK#${TASK}`, sk: "META" }, condition: { op: "notExists", path: ["pk"] } }]);
    const before = (await s.day())!["loadMicros"];
    await s.book("u1", "unpriced");
    expect((await s.day())!["loadMicros"]).toBe(before);
  });

  it("a marker with no tokens and no missing calls (a lost run's tail) is not a call: it is left as it was", async () => {
    const s = setup();
    await s.ledger.recordUsage({ companyId: ORG, entryId: "m1", at: NOW.toISOString(), taskId: TASK, usage: { provider: "marker", modelId: "unpriced", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }, { status: "awaiting_usage" });
    expect(await s.day()).toMatchObject({ uncountedEntries: 1 });
    expect((await s.day())!["heldUnknownEntries"] ?? 0).toBe(0);
  });

  it("another currency or a ledger without holds is unchanged: still an uncounted entry", async () => {
    const plain = new MemoryDocumentStore();
    const ledger = createCostLedger({ store: plain, metering: meter, now: () => NOW });
    await ledger.recordUsage({ companyId: ORG, entryId: "x", at: NOW.toISOString(), taskId: TASK, usage: { provider: "anthropic", modelId: "unpriced", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } });
    expect(await ledger.companyDayCost(ORG, DAY)).toMatchObject({ uncountedEntries: 1 });
  });
});

describe("B4 on the task itself: its unpriced calls count at the hold, as an estimate, instead of stopping it", () => {
  const model = (taskId: string, state: { admission: ReturnType<typeof setup>["admission"] }, key: string, estimate?: number) => state.admission.admit({ companyId: ORG, idempotencyKey: key, action: "model.call", subject: { type: "task", id: taskId }, ...(estimate === undefined ? {} : { estimate: { cost: { micros: estimate, currency: "USD" } } }) });

  it("a task with an unpriced call is still admitted and its total shows the hold as an estimate, never as final", async () => {
    const s = setup();
    await s.book("u1", "unpriced");
    const cost = await s.ledger.taskCost(ORG, TASK);
    expect(cost).toMatchObject({ micros: 0, unpricedEntries: 1, heldUnknownEntries: 1, heldUnknownMicros: UNKNOWN_CALL_HOLD_MICROS });
    expect((await model(TASK, s, "m1", 1)).allowed).toBe(true);
  });

  it("the held part counts against the task's cap: priced floor plus holds at the cap refuses with the task-limit words", async () => {
    const s = setup();
    await s.book("p", "m", 4_500_000);
    await s.book("u1", "unpriced");
    expect(await model(TASK, s, "m2", 1)).toMatchObject({ allowed: false, code: "task_cap" });
  });

  it("parallel unpriced bookings on one task add exactly one hold each to the task", async () => {
    const s = setup();
    for (let i = 0; i < 4; i++) await s.book(`seq${String(i)}`, "unpriced");
    expect(await s.ledger.taskCost(ORG, TASK)).toMatchObject({ unpricedEntries: 4, heldUnknownEntries: 4, heldUnknownMicros: 4 * UNKNOWN_CALL_HOLD_MICROS });
    expect(await model(TASK, s, "m3", 1)).toMatchObject({ allowed: true });
    await s.book("p", "m", 1_500_000);
    expect(await model(TASK, s, "m4", 1)).toMatchObject({ allowed: false, code: "task_cap" });
  });

  it("an admission staged before another unpriced call is booked does not commit on a stale read (the total changed under it)", async () => {
    const s = setup();
    await s.book("u1", "unpriced");
    const staged = await s.admission.stage({ companyId: ORG, idempotencyKey: "stale", action: "model.call", subject: { type: "task", id: TASK }, estimate: { cost: { micros: 1, currency: "USD" } } });
    expect(staged.decision.allowed).toBe(true);
    await s.book("u2", "unpriced");
    expect((await s.store.transact([...staged.items])).applied).toBe(false);
    // The same staged on a task with no held call and then a first unpriced call booked: also not committed.
    const other = "11111111-2222-4333-8444-555555555555";
    const staged2 = await s.admission.stage({ companyId: ORG, idempotencyKey: "stale2", action: "model.call", subject: { type: "task", id: other }, estimate: { cost: { micros: 1, currency: "USD" } } });
    await s.book("u3", "unpriced", 0, other);
    expect((await s.store.transact([...staged2.items])).applied).toBe(false);
  });

  it("what the task shows and what the round's cap and the reviewers' room read include the held estimate, marked as not final", async () => {
    const s = setup();
    await s.book("p", "m", 2_000_000);
    await s.book("u1", "unpriced");
    const cost = await s.ledger.taskCost(ORG, TASK);
    expect(costUsdOf(cost)).toBe(3);
    expect(costLine(cost)).toBe("$3.00 so far, 1 call not priced");
    const money = await readTaskMoney({ store: s.store, companyId: ORG, hosted: true, task: { taskId: TASK, companyId: ORG, workspaceId: "w", updatedAt: NOW.toISOString(), createdAt: NOW.toISOString() } });
    expect(money.spentMicros).toEqual({ state: "available", value: 3_000_000 });
    expect(money.finalMicros).toEqual({ state: "available", value: 0 });
    expect(money.estimatedMicros).toEqual({ state: "available", value: 3_000_000 });
    expect(money.unpricedCalls).toEqual({ state: "available", value: 1 });
    expect(money).toMatchObject({ state: "partial", finality: "provisional" });
  });

  it("the session tile has one figure: the close-recovery writer reads the same estimate as the session summary job", async () => {
    const s = setup();
    await s.book("p", "m", 2_000_000);
    await s.book("u1", "unpriced");
    expect(await closedSessionCostUsd(s.store, ORG, TASK)).toBe(costUsdOf(await s.ledger.taskCost(ORG, TASK)));
    expect(await closedSessionCostUsd(s.store, ORG, TASK)).toBe(3);
    expect(await closedSessionCostUsd(s.store, ORG, "99999999-2222-4333-8444-555555555555")).toBe(0);
  });

  it("a task with only unpriced calls shows the held estimate, never a fabricated exact zero", async () => {
    const s = setup();
    await s.book("u1", "unpriced");
    const money = await readTaskMoney({ store: s.store, companyId: ORG, hosted: true, task: { taskId: TASK, companyId: ORG, workspaceId: "w", updatedAt: NOW.toISOString(), createdAt: NOW.toISOString() } });
    expect(money.spentMicros).toEqual({ state: "available", value: UNKNOWN_CALL_HOLD_MICROS });
    expect(money.finality).toBe("provisional");
  });

  it("a marker no hold covers still leaves the task's spend unknown", async () => {
    const s = setup();
    await s.ledger.recordUsage({ companyId: ORG, entryId: "mk", at: NOW.toISOString(), taskId: TASK, usage: { provider: "marker", modelId: "unpriced", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }, { status: "awaiting_usage" });
    expect(await model(TASK, s, "m5", 1)).toMatchObject({ allowed: false, code: "spend_unknown" });
  });
});

describe("B4 on charge receipts: an unpriced receipt counts at its reservation, and a priced revision replaces it exactly", () => {
  const RCO = "org_aaaaaaaaaaaaaaaaaaaa", RDAY = "2026-01-31";
  // An estimate with no amount (legacy data): the call is unpriced, its reservation may or may not be known.
  const unpriced = (over: Record<string, unknown> = {}) => chargeReceipt({ status: "estimated", reason: "legacy_unknown", amountMicros: { state: "unavailable", reason: "legacy_data" }, ...over } as never);
  const dayOf = (s: ReturnType<typeof setup>) => s.store.get(companyDayKey(RCO, RDAY));

  it("counts at the original reservation (or the unknown-call hold when it has none), not as unknown", async () => {
    const s = setup();
    await s.ledger.applyChargeReceipt(unpriced({ callId: "c1", originalReservationMicros: { state: "available", value: 700_000 } }));
    await s.ledger.applyChargeReceipt(unpriced({ callId: "c2", originalReservationMicros: { state: "unavailable", reason: "legacy_data" } }));
    expect(await dayOf(s)).toMatchObject({ loadMicros: 700_000 + UNKNOWN_CALL_HOLD_MICROS, uncountedEntries: 0, heldUnknownEntries: 2 });
    expect(await readDayLoad(s.store, RCO, RDAY)).toBe(700_000 + UNKNOWN_CALL_HOLD_MICROS);
  });

  it("the task's total carries the held amount and takes it off when a priced revision arrives", async () => {
    const s = setup();
    const base = { callId: "t1", originalReservationMicros: { state: "available", value: 800_000 } };
    await s.ledger.applyChargeReceipt(unpriced(base));
    expect(await s.ledger.taskCost(RCO, "task_1")).toMatchObject({ micros: 0, unpricedEntries: 1, heldUnknownEntries: 1, heldUnknownMicros: 800_000 });
    await s.ledger.applyChargeReceipt(unpriced({ ...base, revision: 2, replacesRevision: 1, status: "final", reason: "reported_cost", amountMicros: { state: "available", value: 90_000 }, providerCostMicros: { state: "available", value: 90_000 } }));
    const after = await s.ledger.taskCost(RCO, "task_1");
    expect(after).toMatchObject({ micros: 90_000, unpricedEntries: 0 });
    expect(after.heldUnknownEntries).toBeUndefined();
  });

  it("parallel unpriced receipts each count once", async () => {
    const s = setup();
    await Promise.all(Array.from({ length: 3 }, (_, i) => s.ledger.applyChargeReceipt(unpriced({ callId: `p${String(i)}`, originalReservationMicros: { state: "available", value: 100_000 } }))));
    expect(await dayOf(s)).toMatchObject({ loadMicros: 300_000, heldUnknownEntries: 3, uncountedEntries: 0 });
  });

  it("a later priced revision takes the held amount off and puts the real amount on", async () => {
    const s = setup();
    const base = { callId: "c1", originalReservationMicros: { state: "available", value: 900_000 } };
    await s.ledger.applyChargeReceipt(unpriced(base));
    await s.ledger.applyChargeReceipt(unpriced({ ...base, revision: 2, replacesRevision: 1, status: "final", reason: "reported_cost", amountMicros: { state: "available", value: 120_000 }, providerCostMicros: { state: "available", value: 120_000 } }));
    expect(await dayOf(s)).toMatchObject({ loadMicros: 120_000, usdMicros: 120_000, uncountedEntries: 0, heldUnknownEntries: 0 });
  });

  it("a revision of a receipt first written before this counting (no held amount on its row) clears its uncounted entry", async () => {
    const s = setup();
    const base = { callId: "c1", originalReservationMicros: { state: "available", value: 900_000 } };
    // The ledger without holds writes the receipt as it always did: uncounted, nothing held.
    const legacy = createCostLedger({ store: s.store, metering: meter, now: () => NOW });
    await legacy.applyChargeReceipt(unpriced(base));
    expect(await dayOf(s)).toMatchObject({ uncountedEntries: 1 });
    await s.ledger.applyChargeReceipt(unpriced({ ...base, revision: 2, replacesRevision: 1, status: "final", reason: "reported_cost", amountMicros: { state: "available", value: 50_000 }, providerCostMicros: { state: "available", value: 50_000 } }));
    expect(await dayOf(s)).toMatchObject({ usdMicros: 50_000, uncountedEntries: 0 });
  });
});
