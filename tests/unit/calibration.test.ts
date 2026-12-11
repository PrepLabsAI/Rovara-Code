import { describe, expect, it } from "vitest";
import { runCostKey, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { calibratedProfiles } from "../../packages/broker/src/core/cost/calibration.js";
import { estimateTask } from "../../packages/broker/src/core/cost/estimate-service.js";
import { recordRunCost } from "../../packages/broker/src/core/cost/estimate.js";
import { startEstimates } from "../../packages/broker/src/core/cost/start-estimates.js";
import { calibrationFields, taskStageTokens, type StageTokens } from "../../packages/broker/src/core/cost/stage-tokens.js";
import { costPartition } from "../../packages/broker/src/core/cost/ledger.js";
import { chargeReceipt } from "./charge-receipt-fixture.js";
import { finish, nextJob, plannedStructured, taskOf, world, BASE } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";
import { SONNET_RATES, sonnetStages } from "../support/estimate-stages.js";

const ORG = "org_00000000000000000000" as OrgId;
const mkTokens = (calls: number): StageTokens => ({ build: { calls, input: calls * 1000, output: calls * 500, cacheRead: calls * 20_000, cacheWrite: calls * 2000 }, plan: { calls: 1, input: 1000, output: 800, cacheRead: 10_000, cacheWrite: 1000 } });
const put = (store: MemoryDocumentStore, i: number, extra: Record<string, unknown>, path = "QUICK") =>
  store.put({ item: { ...runCostKey(ORG, "web", "rovara-code", path, `2026-12-0${(i % 9) + 1}T00:00:00.000Z`, `t${i}`), entityType: "RUN_COST", endedAt: `2026-12-0${(i % 9) + 1}T00:00:00.000Z`, costUsd: 1, ...extra } });
const input = { orgId: ORG, project: "web", path: "QUICK" as const };

describe("calibration from completed, receipt-backed tasks", () => {
  it("fewer than five completed tasks with tokens leaves the defaults; cancelled tasks and rows without tokens never count", async () => {
    const store = new MemoryDocumentStore();
    for (const i of [1, 2, 3, 4]) await put(store, i, { completed: true, stageTokens: mkTokens(i) });
    await put(store, 5, { stageTokens: mkTokens(9) });
    await put(store, 6, { completed: true });
    await put(store, 7, { completed: false, stageTokens: mkTokens(9) });
    expect(await calibratedProfiles({ store }, input)).toBeUndefined();
    await put(store, 8, { completed: true, stageTokens: mkTokens(5) });
    const got = await calibratedProfiles({ store }, input);
    expect(got?.basis).toMatchObject({ kind: "history", samples: 5 });
  });

  it("the typical profile is the median task and up to the 90th-percentile task, stage by stage, each a real task's own tokens", async () => {
    const store = new MemoryDocumentStore();
    for (const i of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) await put(store, i, { completed: true, stageTokens: mkTokens(i * 2) });
    const got = (await calibratedProfiles({ store }, input))!;
    expect(got.basis.samples).toBe(10);
    // 10 tasks of 2..20 build calls: the median by nearest rank is the 5th (10 calls), the 90th percentile the 9th (18 calls).
    expect(got.set.build.typical.calls).toBe(10);
    expect(got.set.build.upTo.calls).toBe(18);
    expect(got.set.build.typical).toMatchObject({ input: 10_000, output: 5000 });
    // A stage no task called stays empty.
    expect(got.set.security_review.upTo.calls).toBe(0);
  });

  it("only the newest twenty count, and another path's or project's tasks never do", async () => {
    const store = new MemoryDocumentStore();
    for (let i = 0; i < 25; i++) await store.put({ item: { ...runCostKey(ORG, "web", "rovara-code", "QUICK", `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`, `t${i}`), entityType: "RUN_COST", endedAt: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`, completed: true, stageTokens: mkTokens(i < 5 ? 100 : 2) } as never });
    await put(store, 40, { completed: true, stageTokens: mkTokens(500) }, "FULL");
    const got = (await calibratedProfiles({ store }, input))!;
    expect(got.basis.samples).toBe(20);
    // The five oldest (100 calls) fell out of the window.
    expect(got.set.build.upTo.calls).toBe(2);
    expect(await calibratedProfiles({ store }, { ...input, project: "other" })).toBeUndefined();
  });

  it("an unreadable history is the defaults, never an error", async () => {
    expect(await calibratedProfiles({ store: { query: async () => { throw new Error("down"); } } }, input)).toBeUndefined();
  });

  it("history prices at the CURRENT model: the same tokens cost less on a cheaper model", async () => {
    const store = new MemoryDocumentStore();
    for (const i of [1, 2, 3, 4, 5]) await put(store, i, { completed: true, stageTokens: mkTokens(10) });
    const cal = (await calibratedProfiles({ store }, input))!;
    const sonnet = estimateTask({ path: "QUICK", stages: sonnetStages(), profiles: cal });
    const cheap = estimateTask({ path: "QUICK", stages: sonnetStages("claude-haiku-4-5", { input: SONNET_RATES.input / 10, output: SONNET_RATES.output / 10, cacheRead: SONNET_RATES.cacheRead / 10, cacheWrite: SONNET_RATES.cacheWrite / 10 }), profiles: cal });
    expect(sonnet.basis.kind).toBe("history");
    expect(cheap.typicalMicros).toBeLessThan(sonnet.typicalMicros / 5);
    expect(sonnet.typicalMicros).not.toBe(estimateTask({ path: "QUICK", stages: sonnetStages() }).typicalMicros);
  });

  it("the start box says it is calibrated: basis history, how many tasks, medium then high confidence", async () => {
    const store = new MemoryDocumentStore();
    const ask = () => startEstimates({ store }, { orgId: ORG, project: "web", request: { quoteVersion: 2 }, asOf: "2026-12-02T12:00:00.000Z", context: { policyRevision: "1", stages: sonnetStages(), limits: [] } });
    expect((await ask()).options[0].basis).toMatchObject({ kind: "default", samples: 0, confidence: "low" });
    for (let i = 1; i <= 5; i++) await put(store, i, { completed: true, stageTokens: mkTokens(4) });
    expect((await ask()).options[0].basis).toMatchObject({ kind: "history", samples: 5, effectiveSamples: 5, confidence: "medium", defaultVersion: { state: "unavailable" } });
    expect((await ask()).options[1].basis.kind).toBe("default");
    for (let i = 6; i <= 20; i++) await put(store, i, { completed: true, stageTokens: mkTokens(4) });
    expect((await ask()).options[0].basis).toMatchObject({ samples: 20, confidence: "high" });
  });
});

describe("recording what a finished task used", () => {
  const base = { orgId: ORG, project: "web", taskId: "t1", path: "QUICK" as const, endedAt: "2026-12-02T10:00:00.000Z", costUsd: 2 };
  const task = (store: MemoryDocumentStore) => store.put({ item: { pk: "DEVTASK#t1", sk: "META", orgId: ORG } });

  it("a completed task's receipt tokens are kept on its row; a cancelled one's are not", async () => {
    const store = new MemoryDocumentStore();
    await task(store);
    expect(await recordRunCost({ store }, { ...base, completed: true, stageTokens: mkTokens(3) })).toBe("recorded");
    const row = (await store.query({ pk: runCostKey(ORG, "web", "rovara-code", "QUICK", base.endedAt, "t1").pk })).items[0]!;
    expect(row["completed"]).toBe(true);
    expect(row["stageTokens"]).toMatchObject({ build: { calls: 3 } });
    const other = new MemoryDocumentStore();
    await other.put({ item: { pk: "DEVTASK#t1", sk: "META", orgId: ORG } });
    await recordRunCost({ store: other }, { ...base, stageTokens: mkTokens(3) });
    const cancelled = (await other.query({ pk: runCostKey(ORG, "web", "rovara-code", "QUICK", base.endedAt, "t1").pk })).items[0]!;
    expect(cancelled["completed"]).toBeUndefined();
    expect(cancelled["stageTokens"]).toBeUndefined();
  });
});

describe("the tokens of a task from its gateway receipts", () => {
  const receiptRow = (n: number, operationId: string, patch: Record<string, unknown> = {}, usage = { input: 100, output: 50, cacheRead: 1000, cacheWrite5m: 10, cacheWrite1h: 5, cacheWriteUnknown: 1 }) => ({
    pk: costPartition(ORG, "t1"), sk: `ENTRY#usage-charge:${operationId}:c${n}`,
    receipt: chargeReceipt({ companyId: ORG, taskId: "t1", operationId, callId: `c${n}`, status: "final", reason: "rated_usage", usageComplete: true, amountMicros: { state: "available", value: 80 },
      price: { state: "available", value: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-02T10:00:00.000Z" } }, usage: { state: "available", value: usage }, ...patch } as never),
  });
  const modes = async () => [{ id: "op-plan", workflowMode: "PLAN" }, { id: "op-build", workflowMode: "IMPLEMENT" }, { id: "op-odd", workflowMode: undefined }];
  const read = (rows: unknown[]) => { const store = new MemoryDocumentStore(); return Promise.all((rows as Array<Record<string, unknown>>).map((item) => store.put({ item: item as never }))).then(() => taskStageTokens({ store, operations: modes }, { companyId: ORG, taskId: "t1", workspaceId: "ws" })); };

  it("sums final receipts by the step that made the call, counting every cache write as written", async () => {
    const got = await read([receiptRow(1, "op-plan"), receiptRow(2, "op-build"), receiptRow(3, "op-build")]);
    expect(got?.complete).toBe(true);
    expect(got?.tokens).toEqual({ plan: { calls: 1, input: 100, output: 50, cacheRead: 1000, cacheWrite: 16 }, build: { calls: 2, input: 200, output: 100, cacheRead: 2000, cacheWrite: 32 } });
  });

  it("a call still waiting for its usage, an estimated one, an unknown step or an unreadable receipt makes the task unusable for calibration, never counted short", async () => {
    for (const bad of [receiptRow(2, "op-build", { status: "awaiting_usage", reason: "missing_usage", usageComplete: false, usage: { state: "unavailable", reason: "not_measured" } }), receiptRow(2, "op-build", { status: "estimated", reason: "derived_rate" }), receiptRow(2, "op-odd"), { ...receiptRow(2, "op-build"), receipt: { nonsense: true } }]) {
      expect((await read([receiptRow(1, "op-plan"), bad]))?.complete).toBe(false);
    }
  });

  it("a call confirmed never sent is not a call; a task with no receipts has nothing to read", async () => {
    const got = await read([receiptRow(1, "op-plan"), receiptRow(2, "op-build", { reason: "confirmed_not_sent", amountMicros: { state: "available", value: 0 } }, { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0 })]);
    expect(got).toMatchObject({ complete: true, tokens: { plan: { calls: 1 } } });
    expect(got?.tokens.build).toBeUndefined();
    expect(await read([])).toBeUndefined();
  });
});

describe("what a close leaves for calibration, and the plan that reads it", () => {
  const store = (rows: Array<Record<string, unknown>>) => { const s = new MemoryDocumentStore(); return Promise.all(rows.map((item) => s.put({ item: item as never }))).then(() => s); };
  const row = { pk: costPartition(ORG, "t1"), sk: "ENTRY#usage-charge:op-build:c1", receipt: chargeReceipt({ companyId: ORG, taskId: "t1", operationId: "op-build", callId: "c1", status: "final", reason: "rated_usage", usageComplete: true, amountMicros: { state: "available", value: 80 }, price: { state: "available", value: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-02T10:00:00.000Z" } }, usage: { state: "available", value: { input: 1, output: 2, cacheRead: 3, cacheWrite5m: 4, cacheWrite1h: 0, cacheWriteUnknown: 0 } } } as never) };
  const operations = async () => [{ id: "op-build", workflowMode: "IMPLEMENT" }];

  it("only a merged task with every receipt final leaves tokens; a cancelled or unfinished one leaves nothing", async () => {
    const s = await store([row]);
    const task = { companyId: ORG, taskId: "t1", workspaceId: "ws" };
    expect(await calibrationFields({ store: s, operations }, { ...task, workflow: { stage: "MERGED" } })).toEqual({ completed: true, stageTokens: { build: { calls: 1, input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } } });
    expect(await calibrationFields({ store: s, operations }, { ...task, workflow: { stage: "IMPLEMENT" } })).toEqual({});
    expect(await calibrationFields({ store: s, operations }, task)).toEqual({});
    expect(await calibrationFields({ store: s, operations: async () => { throw new Error("down"); } }, { ...task, workflow: { stage: "MERGED" } })).toEqual({});
  });

  it("history that arrives after Start does not move the plan: the plan says the figure the task started with (and the limit follows it)", async () => {
    const w = await world({ mode: "never", quote: true });
    for (let i = 1; i <= 5; i++) await w.h.store.put({ item: { ...runCostKey(w.company, "payments", "rovara-code", "QUICK", `2026-12-0${i}T00:00:00.000Z`, `h${i}`), entityType: "RUN_COST", endedAt: `2026-12-0${i}T00:00:00.000Z`, completed: true, stageTokens: mkTokens(3) } as never });
    const prepare = await nextJob(w);
    await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
    const understand = await nextJob(w);
    await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [], design: { needed: true, reasons: ["money"], note: "Money" } } });
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ claims: [{ id: "1", text: "x" }] }), 1));
    const stored = await taskOf(w) as unknown as { runEstimate: { lowUsd: number; highUsd: number; basis: string; samples: number }; startComparison: { options: Array<{ path: string; basis: { kind: string; samples: number }; range: { value: { lowMicros: number; highMicros: number } } }> } };
    const started = stored.startComparison.options.find((option) => option.path === "QUICK")!;
    expect(started.basis).toMatchObject({ kind: "default", samples: 0 });
    expect(stored.runEstimate).toMatchObject({ basis: "default", samples: 0, lowUsd: started.range.value.lowMicros / 1e6, highUsd: started.range.value.highMicros / 1e6 });
    expect((stored.runEstimate as { updatedAfterPlanning?: true }).updatedAfterPlanning).toBeUndefined();
    // A project's own history is read when a task starts (startEstimates), and by the plan only when it has to price afresh.
    expect((await calibratedProfiles({ store: w.h.store }, { orgId: w.company, project: "payments", path: "QUICK" }))?.basis).toMatchObject({ kind: "history", samples: 5 });
  });
});
