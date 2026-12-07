// A task is priced from its own plan (owner decision 2026-12-03): Full commits at Start only to planning; once the plan exists the rest is priced from its size, what planning used and the chosen models, and the limit is
// what is already spent plus the up-to figure. Quick is priced whole from its request. The project's own history replaces the static budgets after 5 tasks.
import { describe, expect, it } from "vitest";
import { RunEstimateSchema, estimateWords, parsePreviewRequestV2, quotePlanningOnly, restrictPreviewV2, parsePreviewV2, planEstimateWords, planningEstimateWords, runCostKey, startQuoteWords, type OrgId, type PlanDocument } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { calibratedProfiles } from "../../packages/broker/src/core/cost/calibration.js";
import { costPartition } from "../../packages/broker/src/core/cost/ledger.js";
import { chargeReceipt } from "./charge-receipt-fixture.js";
import { fullPlanEstimate } from "../../packages/broker/src/core/task-flow/plan-price.js";
import { estimateTask } from "../../packages/broker/src/core/cost/estimate-service.js";
import { limitAfterApproval, planEstimateOf, recordRunCost, runEstimateFromStart, startAllowanceMicros } from "../../packages/broker/src/core/cost/estimate.js";
import { planSizeOf, planningScale, priceRestOfTask, requestFilesNamed } from "../../packages/broker/src/core/cost/plan-pricing.js";
import { startEstimates } from "../../packages/broker/src/core/cost/start-estimates.js";
import { readPlanSize, taskStageTokens, type StageTokens } from "../../packages/broker/src/core/cost/stage-tokens.js";
import { defaultProfiles, planSizeFrom, startSizeOf } from "../../packages/broker/src/core/cost/token-profile.js";
import { taskLimitFreezeOps } from "../../packages/broker/src/core/task-flow/task-limit.js";
import { developerTaskView } from "../../packages/broker/src/core-host/app/task-view.js";
import { holdMicrosOf, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { taskViewOf } from "../../packages/broker/src/core/task-flow/reads.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { newRequestId } from "../support/task-flow-harness.js";
import { blockedReview, seed, taskOf as actionTaskOf } from "../support/task-actions-world.js";
import { approve, finish, nextJob, design, planned, plannedStructured, taskOf, world, BASE, REQUIREMENTS } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";
import { SONNET_RATES, pricedStage, sonnetStages } from "../support/estimate-stages.js";

const ORG = "org_00000000000000000000" as OrgId;
const settings: HostedAdmissionSettings = { taskCapMicros: 50_000_000, companyDayCapMicros: 0 };
const holdMicrosOfStart = (taskStart: { path: "FULL"; planningAllowanceMicros?: number }, cap: number): number => holdMicrosOf({ action: "task.start", taskStart: { workflow: true, ...taskStart } } as never, undefined, settings, cap);
const usd = (micros: number): number => micros / 1_000_000;
const planOf = (files: string[], extra: Partial<PlanDocument> = {}): PlanDocument => planDocument({ filesChanged: files, ...extra });
const files = (n: number): string[] => Array.from({ length: n }, (_, i) => `src/file${String(i)}.ts`);
const SMALL = planOf(["README.md"]);
const pricing = (plan: PlanDocument | undefined, extra: Partial<Parameters<typeof priceRestOfTask>[1]> = {}, store = new MemoryDocumentStore()) =>
  priceRestOfTask({ store }, { orgId: ORG, project: "web", path: "FULL", stages: sonnetStages(), plan, requestText: "Change the README", ...extra });
const quoteOf = (inputText: string | undefined, store = new MemoryDocumentStore(), stages = sonnetStages(), taskCeilingMicros?: number) =>
  startEstimates({ store }, { orgId: ORG, project: "web", request: { quoteVersion: 2, ...(inputText === undefined ? {} : { inputText }) }, asOf: "2026-12-03T12:00:00.000Z", context: { policyRevision: "1", stages, limits: [], ...(taskCeilingMicros === undefined ? {} : { taskCeilingMicros }) } });

describe("Start prices a Full task's planning alone", () => {
  it("the Full range is the planning stages' price, priced from the budgets for the chosen models; build, test and review wait for the plan", async () => {
    const quote = await quoteOf("Fix the typo in README.md");
    const full = quote.options[1];
    const expected = estimateTask({ path: "FULL", scope: "planning", size: startSizeOf(1), stages: sonnetStages() });
    expect(full.range).toEqual({ state: "available", value: { lowMicros: expected.typicalMicros, highMicros: expected.upToMicros } });
    expect(full.stages.filter((s) => !s.optional).map((s) => [s.stage, s.included])).toEqual([["plan", true], ["build", false], ["test", false], ["review", false]]);
    // The later stages carry no figure at all: a card never reads a price into them.
    for (const stage of full.stages.filter((s) => ["build", "test", "review"].includes(s.stage))) expect(stage.range).toEqual({ state: "unavailable", reason: "not_measured" });
    // The whole quote still parses (the range is the sum of the included stages).
    expect(parsePreviewV2(quote)).toBeDefined();
    // The Start words.
    expect(planningEstimateWords(usd(expected.upToMicros))).toBe(`Planning: up to about $${usd(expected.upToMicros).toFixed(2)}`);
  });

  it("the limit at Start is the task ceiling, whatever the estimate: $10 by default, the project's own figure when it has one; it is the figure the admission hold and the task start with", async () => {
    const quote = await quoteOf("Fix the typo in README.md");
    const full = quote.options[1];
    const allowance = full.planningAllowanceMicros.state === "available" ? full.planningAllowanceMicros.value : -1;
    expect(allowance).toBe(10_000_000);
    // A much bigger request (more named files) prices more planning but starts with the same limit: the estimate does not size it.
    const bigger = (await quoteOf(`Change ${files(8).join(" ")}`)).options[1];
    expect(bigger.planningAllowanceMicros).toEqual(full.planningAllowanceMicros);
    // The project's own ceiling is the limit its tasks start with.
    const lower = await quoteOf("Fix the typo in README.md", new MemoryDocumentStore(), sonnetStages(), 3_000_000);
    expect(startAllowanceMicros(lower, "FULL")).toBe(3_000_000);
    expect(startAllowanceMicros(lower, "QUICK")).toBe(3_000_000);
    expect(startAllowanceMicros(quote, "FULL")).toBe(allowance);
    // A task whose path Understand has yet to choose starts with the same ceiling.
    expect(startAllowanceMicros(quote, undefined)).toBe(allowance);
    // Admission holds exactly that amount for the start, capped by the task cap.
    expect(holdMicrosOfStart({ path: "FULL", planningAllowanceMicros: allowance }, 50_000_000)).toBe(allowance);
    expect(holdMicrosOfStart({ path: "FULL", planningAllowanceMicros: allowance }, 500_000)).toBe(500_000);
    // No allowance (or one of nothing, which is not a figure): the task's own cap is held, never a start that holds nothing and never a figure of the path's own.
    expect(holdMicrosOfStart({ path: "FULL" }, 10_000_000)).toBe(10_000_000);
    expect(holdMicrosOfStart({ path: "FULL", planningAllowanceMicros: 0 }, 10_000_000)).toBe(10_000_000);
  });

  it("the start figure is never reused as a Full plan's price: the plan is priced from its own size", async () => {
    const quote = await quoteOf(undefined);
    const comparison = { ...quote, selectedPath: "FULL" as const };
    expect(runEstimateFromStart(comparison, "FULL")).toBeUndefined();
  });
});

describe("after the plan exists: priced from the plan", () => {
  it("a one-file plan and a ten-file plan are priced differently, typical and up-to", async () => {
    const one = (await pricing(planOf(files(1)))).estimate;
    const ten = (await pricing(planOf(files(10)))).estimate;
    expect(ten.typicalMicros).toBeGreaterThan(one.typicalMicros * 2);
    expect(ten.upToMicros).toBeGreaterThan(one.upToMicros * 2);
    // Only the work after planning is in it.
    expect(one.stages.filter((s) => s.included).map((s) => s.stage)).toEqual(["build", "test", "review"]);
  });

  it("the plan's size is its changed files, its work items (else one per file) and its checks and scenarios", () => {
    expect(planSizeOf(planOf(files(4)), 1)).toEqual({ files: 4, workItems: 4, checks: 1 });
    const checks = { proposed: [1, 2, 3].map((n) => ({ id: `c${String(n)}`, label: "t", command: { cwd: "r", executable: "npm", args: ["test"], timeoutSeconds: 60 } })), proves: {} };
    expect(planSizeOf(planOf(files(2), { checks }), 1)).toEqual({ files: 2, workItems: 2, checks: 3 });
    // No structured plan: the request's named files stand for it.
    expect(planSizeOf(undefined, 3)).toEqual({ files: 3, workItems: 3, checks: 1 });
    expect(requestFilesNamed("Update src/a.ts and src/b.ts")).toBe(2);
    expect(requestFilesNamed("Fix the typo")).toBe(1);
  });

  it("what the planning stages really used scales the price: a lighter planning run than budgeted prices the rest lower, a heavier one higher, within bounds", async () => {
    const budget = defaultProfiles("FULL", startSizeOf(1));
    const tokensAt = (factor: number): StageTokens => ({
      understand: { ...budget.understand.typical, input: Math.round(budget.understand.typical.input * factor), output: Math.round(budget.understand.typical.output * factor), cacheRead: Math.round(budget.understand.typical.cacheRead * factor), cacheWrite: Math.round(budget.understand.typical.cacheWrite * factor) },
      plan: { ...budget.plan.typical, input: Math.round(budget.plan.typical.input * factor), output: Math.round(budget.plan.typical.output * factor), cacheRead: Math.round(budget.plan.typical.cacheRead * factor), cacheWrite: Math.round(budget.plan.typical.cacheWrite * factor) },
    });
    expect(planningScale("FULL", 1, tokensAt(1))).toBeCloseTo(1, 1);
    const light = await pricing(SMALL, { planningTokens: tokensAt(0.5) });
    const none = await pricing(SMALL);
    const heavy = await pricing(SMALL, { planningTokens: tokensAt(2) });
    expect(light.scale).toBeCloseTo(0.5, 1);
    expect(light.estimate.typicalMicros).toBeLessThan(none.estimate.typicalMicros);
    expect(heavy.estimate.typicalMicros).toBeGreaterThan(none.estimate.typicalMicros);
    expect(none.scale).toBeUndefined();
    // One odd run never prices the rest at nothing or at many times its budget.
    expect(planningScale("FULL", 1, tokensAt(0.001))).toBe(0.25);
    expect(planningScale("FULL", 1, tokensAt(1000))).toBe(4);
    expect(planningScale("FULL", 1, {})).toBeUndefined();
    expect(planningScale("FULL", 1, undefined)).toBeUndefined();
  });

  it("the chosen models change the price: build on a dearer model costs more, review on a cheaper one less; each stage is priced at its own model", async () => {
    const DEAR = { input: 15_000_000, output: 75_000_000, cacheRead: 1_500_000, cacheWrite: 18_750_000 };
    const CHEAP = { input: 300_000, output: 1_500_000, cacheRead: 30_000, cacheWrite: 375_000 };
    const stage = (e: Awaited<ReturnType<typeof pricing>>, name: string) => e.estimate.stages.find((s) => s.stage === name)!;
    const base = await pricing(SMALL);
    const mixed = await pricing(SMALL, { stages: { ...sonnetStages(), build: pricedStage("opus", DEAR), pull_request: pricedStage("opus", DEAR), code_review: pricedStage("haiku", CHEAP), security_review: pricedStage("haiku", CHEAP) } });
    expect(stage(mixed, "build").upToMicros).toBeGreaterThan(stage(base, "build").upToMicros * 4);
    expect(stage(mixed, "review").upToMicros).toBeLessThan(stage(base, "review").upToMicros);
    expect(stage(mixed, "build").model).toEqual({ state: "available", value: { provider: "anthropic", modelId: "opus" } });
    // The checks run on the build model's stage (they call no model of their own), so the test stage follows it; a stage not changed is priced exactly as before.
    expect(stage(mixed, "test").upToMicros).toBeGreaterThan(stage(base, "test").upToMicros);
    expect((await pricing(SMALL, { stages: { ...sonnetStages(), code_review: pricedStage("haiku", CHEAP) } })).estimate.stages.find((s) => s.stage === "build")).toEqual(stage(base, "build"));
  });

  it("a one-line README change in Full mode on Sonnet: planning plus the plan's rest stays near what such tasks really cost", async () => {
    const planning = estimateTask({ path: "FULL", scope: "planning", size: startSizeOf(1), stages: sonnetStages() });
    const rest = (await pricing(SMALL)).estimate;
    expect([usd(planning.typicalMicros), usd(planning.upToMicros)]).toEqual([0.29, 0.68]);
    expect([usd(rest.typicalMicros), usd(rest.upToMicros)]).toEqual([0.49, 1.37]);
    expect(usd(planning.typicalMicros + rest.typicalMicros)).toBeLessThan(0.82);
  });
});

describe("a Full plan's limit is the ceiling, raised to twice the up-to figure when that is higher", () => {
  const phase = (stage: string, state: string) => ({ stage, state }) as never;
  const approve = { before: phase("PLAN_REVIEW", "WAITING"), after: phase("IMPLEMENT", "READY") };
  const planned = (highUsd: number, taskLimitMicros = 10_000_000) => ({ taskId: "t1", runEstimateFromPlan: true, taskLimitMicros, runEstimate: { lowUsd: highUsd / 2, highUsd, runLimitUsd: 3, stopAtUsd: 3, basis: "default", samples: 0 } }) as never;
  const written = (ops: ReadonlyArray<{ op: string; path: readonly string[]; value?: unknown }>) => ops.find((op) => op.path[0] === "taskLimitMicros")?.value;

  it("limitAfterApproval: the limit it has, or twice the up-to figure rounded up to the cent, never above the maximum or the $50 safety net", () => {
    expect(limitAfterApproval({ highUsd: 1.07 }, { currentLimitUsd: 10 })).toEqual({ micros: 10_000_000, usd: 10 });
    expect(limitAfterApproval({ highUsd: 5.003 }, { currentLimitUsd: 10 })).toEqual({ micros: 10_010_000, usd: 10.01 });
    expect(limitAfterApproval({ highUsd: 45 }, { currentLimitUsd: 10, maximumUsd: 50 })).toEqual({ micros: 50_000_000, usd: 50 });
    expect(limitAfterApproval({ highUsd: 3 }, { currentLimitUsd: 2, maximumUsd: 3 })?.usd).toBe(3);
    expect(limitAfterApproval({ highUsd: Number.NaN }, { currentLimitUsd: 10 })).toBeUndefined();
  });

  it("approving a Full plan writes the limit from the plan's up-to figure alone: what is spent so far no longer sets it", async () => {
    const freeze = taskLimitFreezeOps({ taskMaximumUsd: async () => 50, taskCapUsd: async () => 10 });
    expect(written(await freeze({ task: planned(2.1), ...approve }))).toBe(10_000_000);
    expect(written(await freeze({ task: planned(12.5), ...approve }))).toBe(25_000_000);
    // The $50 safety net (or a lower maximum) still caps it.
    expect(written(await taskLimitFreezeOps({ taskMaximumUsd: async () => 15, taskCapUsd: async () => 10 })({ task: planned(12.5), ...approve }))).toBe(15_000_000);
    expect(written(await taskLimitFreezeOps({ taskMaximumUsd: async () => 50, taskCapUsd: async () => 10 })({ task: planned(400), ...approve }))).toBe(50_000_000);
  });

  it("a cap that cannot be read starts from the limit stored on the task; a Quick estimate follows the same rule", async () => {
    const unread = await taskLimitFreezeOps({ taskMaximumUsd: async () => 50, taskCapUsd: async () => { throw new Error("down"); } })({ task: planned(1.5, 4_000_000), ...approve });
    expect(written(unread)).toBe(4_000_000);
    const quick = { taskId: "t2", taskLimitMicros: 10_000_000, runEstimate: { lowUsd: 1, highUsd: 2.5, runLimitUsd: 10, stopAtUsd: 10, basis: "default", samples: 0 } } as never;
    expect(written(await taskLimitFreezeOps({ taskMaximumUsd: async () => 50, taskCapUsd: async () => 10 })({ task: quick, ...approve }))).toBe(10_000_000);
  });

  it("a plan with no figure writes no limit and keeps the one the task has; the legacy planning allowance marks go", async () => {
    expect(await taskLimitFreezeOps({})({ task: { taskLimitMicros: 10_000_000 }, ...approve })).toEqual([]);
    const legacy = await taskLimitFreezeOps({})({ task: { taskLimitMicros: 1_060_000, planningAllowanceMicros: 1_060_000, planningMoreRevision: 2 }, ...approve });
    expect(legacy.map((op) => [op.op, op.path[0]])).toEqual([["remove", "planningAllowanceMicros"], ["remove", "planningMoreRevision"]]);
    expect(await taskLimitFreezeOps({})({ task: {}, ...approve })).toEqual([]);
  });

  it("the plan card's words: 'This plan: usually about $Y, up to $Z'", () => {
    const estimate = planEstimateOf(estimateTask({ path: "FULL", scope: "rest", size: planSizeFrom({ files: 1, workItems: 1, checks: 1 }), stages: sonnetStages() }), { currentLimitUsd: 10, maximumUsd: 50 });
    expect(estimate).toMatchObject({ lowUsd: 0.49, highUsd: 1.37, runLimitUsd: 10, stopAtUsd: 10 });
    // The flag that the figures are the plan's own is never inside the estimate (an older build's strict estimate has no such key).
    expect(Object.keys(estimate)).not.toContain("pricedFromPlan");
    expect(planEstimateWords(estimate.lowUsd, estimate.highUsd)).toBe("This plan: usually about $0.49, up to $1.37");
    expect(planEstimateWords(1, 1)).toBe("This plan: about $1.00");
  });
});

describe("Quick mode: priced whole from its request, no plan approval", () => {
  it("the Quick range is the whole run's price from the files the request names, frozen at Start; more named files cost more", async () => {
    const one = (await quoteOf("Fix README.md")).options[0];
    const five = (await quoteOf(`Change ${files(5).join(" ")}`)).options[0];
    const whole = estimateTask({ path: "QUICK", size: startSizeOf(1), stages: sonnetStages() });
    expect(one.range).toEqual({ state: "available", value: { lowMicros: whole.typicalMicros, highMicros: whole.upToMicros } });
    expect(one.stages.filter((s) => !s.optional).every((s) => s.included)).toBe(true);
    expect(five.range.state === "available" && five.range.value.highMicros).toBeGreaterThan(one.range.state === "available" ? one.range.value.highMicros : 0);
    // Its starting limit is the ceiling, whatever the figures say.
    expect(startAllowanceMicros(await quoteOf("Fix README.md"), "QUICK")).toBe(10_000_000);
  });
});

describe("the project's own history replaces the static budgets after 5 receipt-backed tasks, scaled by plan size", () => {
  const row = (store: MemoryDocumentStore, i: number, tokens: StageTokens, planSize?: { files: number; workItems: number; checks: number }) =>
    store.put({ item: { ...runCostKey(ORG, "web", "rovara-code", "FULL", `2026-12-0${String(i)}T00:00:00.000Z`, `h${String(i)}`), entityType: "RUN_COST", endedAt: `2026-12-0${String(i)}T00:00:00.000Z`, costUsd: 1, completed: true, stageTokens: tokens, ...(planSize === undefined ? {} : { planSize }) } as never });
  const heavyBuild = (calls: number): StageTokens => ({ build: { calls, input: calls * 4000, output: calls * 1200, cacheRead: calls * 40_000, cacheWrite: calls * 4000 } });

  it("fewer than 5 tasks: the static budgets stand; with 5 the project's own tokens are priced instead", async () => {
    const store = new MemoryDocumentStore();
    for (let i = 1; i <= 4; i++) await row(store, i, heavyBuild(30), planSizeFrom({ files: 1, workItems: 1, checks: 1 }));
    expect((await pricing(SMALL, {}, store)).estimate.basis.kind).toBe("default");
    await row(store, 5, heavyBuild(30), planSizeFrom({ files: 1, workItems: 1, checks: 1 }));
    const own = await pricing(SMALL, {}, store);
    expect(own.estimate.basis).toMatchObject({ kind: "history", samples: 5 });
    // This project builds in 30 calls for a one-file plan: far above the static budget (3.5 calls).
    expect(own.estimate.stages.find((s) => s.stage === "build")!.typicalMicros).toBeGreaterThan((await pricing(SMALL)).estimate.stages.find((s) => s.stage === "build")!.typicalMicros * 4);
  });

  it("history is scaled to this plan's size: the same project's tokens for a ten-file plan are well above those for a one-file plan", async () => {
    const store = new MemoryDocumentStore();
    for (let i = 1; i <= 5; i++) await row(store, i, heavyBuild(10), planSizeFrom({ files: 2, workItems: 2, checks: 1 }));
    const one = (await pricing(planOf(files(1)), {}, store)).estimate.stages.find((s) => s.stage === "build")!.typicalMicros;
    const ten = (await pricing(planOf(files(10)), {}, store)).estimate.stages.find((s) => s.stage === "build")!.typicalMicros;
    expect(ten).toBeGreaterThan(one * 2);
    // A history with any row of no size is used as it is: never a mix of scaled and unscaled tasks.
    const mixed = new MemoryDocumentStore();
    for (let i = 1; i <= 4; i++) await row(mixed, i, heavyBuild(10), planSizeFrom({ files: 2, workItems: 2, checks: 1 }));
    await row(mixed, 5, heavyBuild(10));
    const a = (await pricing(planOf(files(1)), {}, mixed)).estimate.stages.find((s) => s.stage === "build")!.typicalMicros;
    const b = (await pricing(planOf(files(10)), {}, mixed)).estimate.stages.find((s) => s.stage === "build")!.typicalMicros;
    expect(a).toBe(b);
  });

  it("the history is the project's tokens priced at today's models: the same history costs less on a cheaper model", async () => {
    const store = new MemoryDocumentStore();
    for (let i = 1; i <= 5; i++) await row(store, i, heavyBuild(10), planSizeFrom({ files: 1, workItems: 1, checks: 1 }));
    const cal = (await calibratedProfiles({ store }, { orgId: ORG, project: "web", path: "FULL", size: planSizeFrom({ files: 1, workItems: 1, checks: 1 }) }))!;
    const cheap = { ...SONNET_RATES, input: SONNET_RATES.input / 10, output: SONNET_RATES.output / 10, cacheRead: SONNET_RATES.cacheRead / 10, cacheWrite: SONNET_RATES.cacheWrite / 10 };
    const sonnet = estimateTask({ path: "FULL", scope: "rest", stages: sonnetStages(), profiles: cal });
    const small = estimateTask({ path: "FULL", scope: "rest", stages: sonnetStages("small", cheap), profiles: cal });
    expect(small.typicalMicros).toBeLessThan(sonnet.typicalMicros / 5);
  });
});

describe("in the task flow: what planning used and the spend are read from the task", () => {
  const rowFor = (operationId: string, tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }) => ({
    pk: costPartition(ORG, "t-flow"), sk: `ENTRY#usage-charge:${operationId}:c1`,
    receipt: chargeReceipt({ companyId: ORG, taskId: "t-flow", operationId, callId: "c1", status: "final", reason: "rated_usage", usageComplete: true, amountMicros: { state: "available", value: 80 },
      price: { state: "available", value: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-02T10:00:00.000Z" } },
      usage: { state: "available", value: { input: tokens.input, output: tokens.output, cacheRead: tokens.cacheRead, cacheWrite5m: tokens.cacheWrite, cacheWrite1h: 0, cacheWriteUnknown: 0 } } } as never),
  });
  const light = { input: 600, output: 200, cacheRead: 6000, cacheWrite: 600 };

  it("a Full plan's estimate is the plan's price for the rest; its limit is the ceiling or twice its up-to figure; the planning receipts scale it", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskSpendUsd = async () => 0.4;
    const task = { ...(await taskOf(w)), taskId: "t-flow", companyId: ORG, project: "payments", workspaceId: w.workspaceId } as never;
    const plan = planOf(files(6));
    const plain = await fullPlanEstimate(w.h.deps, task, { plan, stages: sonnetStages(), limits: { currentLimitUsd: 2, maximumUsd: 50 } });
    const expected = estimateTask({ path: "FULL", scope: "rest", size: planSizeFrom({ files: 6, workItems: 6, checks: 1 }), stages: sonnetStages() });
    expect(plain).toMatchObject({ basis: "default", lowUsd: usd(expected.typicalMicros), highUsd: usd(expected.upToMicros) });
    expect(plain.runLimitUsd).toBe(limitAfterApproval({ highUsd: usd(expected.upToMicros) }, { currentLimitUsd: 2 })!.usd);
    expect(plain.stopAtUsd).toBe(plain.runLimitUsd);
    // The task's planning receipts (a light understand and plan) lower the price of what follows.
    await w.h.store.put({ item: rowFor("op-understand", light) as never });
    await w.h.store.put({ item: rowFor("op-plan", light) as never });
    const ops = [{ id: "op-understand", workflowMode: "UNDERSTAND" }, { id: "op-plan", workflowMode: "PLAN" }];
    const tokens = (await taskStageTokens({ store: w.h.store, lenient: true, operations: async () => ops }, { companyId: ORG, taskId: "t-flow", workspaceId: "ws" }))?.tokens;
    expect(tokens).toMatchObject({ understand: { calls: 1, input: 600 }, plan: { calls: 1, cacheRead: 6000 } });
    const scaled = await pricing(plan, { planningTokens: tokens });
    expect(scaled.estimate.typicalMicros).toBeLessThan(expected.typicalMicros);
    expect(scaled.scale).toBe(0.25);
  });

  it("an unreadable spend counts planning at the up-to figure the task started with, so the limit is never short", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskSpendUsd = async () => { throw new Error("down"); };
    const started = await taskOf(w) as unknown as { startComparison: Parameters<typeof runEstimateFromStart>[0] };
    const task = { ...(await taskOf(w)), startComparison: started.startComparison } as never;
    const estimate = await fullPlanEstimate(w.h.deps, task, { plan: SMALL, stages: sonnetStages(), limits: { currentLimitUsd: 10, maximumUsd: 50 } });
    const option = started.startComparison!.options.find((o) => o.path === started.startComparison!.selectedPath)!;
    const planningUp = option.range.state === "available" ? usd(option.range.value.highMicros) : 0;
    expect(estimate.runLimitUsd).toBeGreaterThanOrEqual(Math.min(50, planningUp + estimate.highUsd));
  });

  it("the flow itself prices a Full plan from the plan: the stored estimate says so, its limit is spent plus up-to, and Start's planning figure is not reused", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskSpendUsd = async () => 0.4;
    const prepare = await nextJob(w);
    await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
    const understand = await nextJob(w);
    await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "FULL", restatement: "Add refunds.", assumptions: [] } });
    const requirements = await nextJob(w);
    await finish(w, requirements.operation, planned(w, requirements.operation, "requirements", REQUIREMENTS, 1));
    await approve(w);
    const designing = await nextJob(w);
    await finish(w, designing.operation, planned(w, designing.operation, "design", design(), 1));
    await approve(w);
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planOf(files(6), { claims: [{ id: "1", text: "x" }] }), 1));
    const stored = await taskOf(w) as unknown as { workflow: { path: string }; runEstimate: { lowUsd: number; highUsd: number; runLimitUsd: number; updatedAfterPlanning?: true }; runEstimateFromPlan?: true };
    const expected = estimateTask({ path: "FULL", scope: "rest", size: planSizeFrom({ files: 6, workItems: 6, checks: 1 }), stages: sonnetStages() });
    expect(stored.workflow.path).toBe("FULL");
    expect(stored.runEstimate).toMatchObject({ lowUsd: usd(expected.typicalMicros), highUsd: usd(expected.upToMicros) });
    // Kept beside the estimate, so a mainline task view that strips only `updatedAfterPlanning` still parses it with the strict estimate schema.
    expect(stored.runEstimateFromPlan).toBe(true);
    expect(Object.keys(stored.runEstimate)).not.toContain("pricedFromPlan");
    expect(stored.runEstimate.updatedAfterPlanning).toBeUndefined();
    expect(stored.runEstimate.runLimitUsd).toBe(limitAfterApproval({ highUsd: usd(expected.upToMicros) }, undefined)!.usd);
  });

  it("the plan's size is written on the task with the plan, so the finished task's tokens are recorded against it", async () => {
    const w = await world({ mode: "never", quote: true });
    const prepare = await nextJob(w);
    await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
    const understand = await nextJob(w);
    await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [], design: { needed: true, reasons: ["money"], note: "Money" } } });
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planOf(files(6), { claims: [{ id: "1", text: "x" }] }), 1));
    const stored = await taskOf(w) as unknown as { planSize?: unknown; taskLimitMicros?: number; startComparison: Parameters<typeof startAllowanceMicros>[0] };
    expect(stored.planSize).toEqual({ files: 6, workItems: 6, checks: 1 });
    // The task started with the limit sized from its request, and the quote it kept names that figure.
    expect(stored.taskLimitMicros).toBe(startAllowanceMicros(stored.startComparison, undefined));
  });

  it("the plan size on a finished task's row feeds the project's history; a row that carries it is read back", async () => {
    const store = new MemoryDocumentStore();
    await store.put({ item: { pk: "DEVTASK#t1", sk: "META", orgId: ORG } });
    expect(await recordRunCost({ store }, { orgId: ORG, project: "web", taskId: "t1", path: "FULL", endedAt: "2026-12-02T10:00:00.000Z", costUsd: 2, completed: true, stageTokens: { build: { calls: 3, input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }, planSize: planSizeFrom({ files: 3, workItems: 2, checks: 1 }) })).toBe("recorded");
    const row = (await store.query({ pk: runCostKey(ORG, "web", "rovara-code", "FULL", "2026-12-02T10:00:00.000Z", "t1").pk })).items[0]!;
    expect(readPlanSize(row["planSize"])).toEqual({ files: 3, workItems: 2, checks: 1 });
    expect(readPlanSize({ files: 0, workItems: 1, checks: 1 })).toBeUndefined();
    expect(readPlanSize(undefined)).toBeUndefined();
  });
});

describe("members see no dollars, and older builds still parse the task", () => {
  it("a member's view of the task carries no estimate; a manager's carries it without the server-side fields, so a client from before them parses it", async () => {
    const { h } = await seed({ workflow: blockedReview({ stage: "PLAN", state: "RUNNING", blockReason: undefined }) });
    const task = { ...(await actionTaskOf(h)), runEstimate: { lowUsd: 0.4, highUsd: 1, runLimitUsd: 1.5, stopAtUsd: 1.5, basis: "default" as const, samples: 0, updatedAfterPlanning: true as const }, runEstimateFromPlan: true as const };
    const view = await taskViewOf(h.deps, task);
    const member = await developerTaskView(task, view, { get: async () => undefined } as never, undefined, undefined, false);
    expect(member["runEstimate"]).toBeUndefined();
    expect(JSON.stringify(member)).not.toMatch(/1\.5|"highUsd"|pricedFromPlan|runEstimateFromPlan/u);
    const manager = await developerTaskView(task, view, { get: async () => undefined } as never, undefined, undefined, true);
    expect(manager["runEstimate"]).toEqual({ lowUsd: 0.4, highUsd: 1, runLimitUsd: 1.5, stopAtUsd: 1.5, basis: "default", samples: 0 });
    // The strict schema of a client from before both fields parses it.
    expect(RunEstimateSchema.omit({ updatedAfterPlanning: true }).safeParse(manager["runEstimate"]).success).toBe(true);
    // The mainline task view strips only `updatedAfterPlanning` and nothing else: the plan flag is not in the estimate, so a rollback keeps parsing it.
    const mainline: Record<string, unknown> = { ...task.runEstimate };
    delete mainline["updatedAfterPlanning"];
    expect(RunEstimateSchema.strict().omit({ updatedAfterPlanning: true }).safeParse(mainline).success).toBe(true);
    expect(RunEstimateSchema.safeParse(manager["runEstimate"]).success).toBe(true);
  });

  it("a member's copy of the start quote carries no planning price, allowance or stages", async () => {
    const restricted = restrictPreviewV2(await quoteOf("Fix README.md"));
    const full = restricted.options[1] as unknown as Record<string, unknown>;
    expect(full["stages"]).toBeUndefined();
    expect(full["planningAllowanceMicros"]).toBeUndefined();
    expect(parsePreviewV2(restricted)).toBeDefined();
  });

  it("the new Start quote has the same shape an older build reads: whole_task scope, the same notices, no new field", async () => {
    const quote = await quoteOf("Fix README.md");
    for (const option of quote.options) {
      expect(option.scope).toBe("whole_task");
      expect(Object.keys(option).sort()).toEqual(["basis", "firstBindingLimit", "initialHoldMicros", "limitCoverage", "limits", "notices", "path", "planningAllowanceMicros", "range", "scope", "stages"]);
      expect(option.notices).toEqual(["path_may_escalate", "compute_excluded", "limits_partial"]);
    }
  });

  it("runEstimateFromStart keeps the start figure for Quick; its limit is the ceiling, or twice the up-to figure when that is higher", async () => {
    const quote = await quoteOf("Fix README.md");
    const estimate = runEstimateFromStart({ ...quote, selectedPath: "QUICK" }, "QUICK")!;
    expect(estimate.runLimitUsd).toBe(limitAfterApproval({ highUsd: estimate.highUsd }, undefined)!.usd);
    expect(Object.keys(estimate)).not.toContain("pricedFromPlan");
  });
});

describe("the Start quote says what its Full range covers, without breaking a client that does not know", () => {
  const request = (extra: Record<string, unknown> = {}) => ({ quoteVersion: 2 as const, inputText: "Fix README.md", ...extra });
  const quoteFor = (extra: Record<string, unknown> = {}) => startEstimates({ store: new MemoryDocumentStore() }, { orgId: ORG, project: "web", request: request(extra), asOf: "2026-12-03T12:00:00.000Z", context: { policyRevision: "1", stages: sonnetStages(), limits: [] } });

  it("a caller that asks for scope labels is told the Full range is planning only; every other caller is sent the shape it always was", async () => {
    const labelled = await quoteFor({ scopeLabels: true });
    expect(labelled.options.map((option) => option.scope)).toEqual(["whole_task", "planning"]);
    expect(parsePreviewV2(labelled)).toBeDefined();
    expect(parsePreviewRequestV2({ quoteVersion: 2, scopeLabels: true })).toBeDefined();
    expect(parsePreviewRequestV2({ quoteVersion: 2, scopeLabels: false })).toBeUndefined();
    const plain = await quoteFor();
    expect(plain.options.map((option) => option.scope)).toEqual(["whole_task", "whole_task"]);
    // The quote of a caller that did not ask is never the labelled one's, even for the same words (the digest differs).
    expect(plain.inputsDigest).not.toBe(labelled.inputsDigest);
  });

  it("a Full range is read as planning only from the label or, with no label, from the stages that wait for the plan; Quick never is", async () => {
    for (const quote of [await quoteFor(), await quoteFor({ scopeLabels: true })]) {
      expect(quotePlanningOnly(quote.options[0])).toBe(false);
      expect(quotePlanningOnly(quote.options[1])).toBe(true);
    }
    // A member's copy has no stages; the label alone says it.
    const restricted = restrictPreviewV2(await quoteFor({ scopeLabels: true }));
    expect(quotePlanningOnly(restricted.options[1])).toBe(true);
    expect(parsePreviewV2(restricted)).toBeDefined();
  });

  it("the Start words: 'Planning: up to $X' for the Full range, the whole-task words for Quick, nothing for an unknown range", async () => {
    const quote = await quoteFor();
    const full = quote.options[1].range.state === "available" ? quote.options[1].range.value : undefined;
    const quick = quote.options[0].range.state === "available" ? quote.options[0].range.value : undefined;
    expect(startQuoteWords(quote.options[1])).toBe(planningEstimateWords(full!.highMicros / 1_000_000));
    expect(startQuoteWords(quote.options[0])).toBe(estimateWords(quick!.lowMicros / 1_000_000, quick!.highMicros / 1_000_000));
    expect(startQuoteWords({ ...quote.options[1], range: { state: "unavailable", reason: "not_measured" } })).toBeUndefined();
  });
});

describe("a task that starts with the design review has it in its planning price", () => {
  it("ticking the review at Start prices it into the planning range; the limit is the same ceiling", async () => {
    const store = new MemoryDocumentStore();
    const ask = (options?: { designReview: boolean }) => startEstimates({ store }, { orgId: ORG, project: "web", request: { quoteVersion: 2, inputText: "Fix README.md", ...(options === undefined ? {} : { options }) }, asOf: "2026-12-03T12:00:00.000Z", context: { policyRevision: "1", stages: sonnetStages(), limits: [] } });
    const without = (await ask()).options[1], reviewed = (await ask({ designReview: true })).options[1];
    const allowance = (option: typeof without) => (option.planningAllowanceMicros.state === "available" ? option.planningAllowanceMicros.value : 0);
    expect(allowance(reviewed)).toBe(allowance(without));
    expect(reviewed.range.state === "available" && reviewed.range.value.highMicros).toBeGreaterThan(without.range.state === "available" ? without.range.value.highMicros : 0);
    expect(reviewed.stages.some((stage) => stage.optional && stage.included)).toBe(true);
    expect(without.stages.some((stage) => stage.optional && stage.included)).toBe(false);
  });

  it("a project whose review is always on, or a request that starts with `design first:`, starts its task with the same ceiling and no planning allowance", async () => {
    const plain = await world({ mode: "never", quote: true });
    const always = await world({ mode: "always", quote: true });
    expect((await taskOf(always)).taskLimitMicros).toBe(10_000_000);
    expect((await taskOf(plain)).taskLimitMicros).toBe(10_000_000);
    expect((await taskOf(always)).planningAllowanceMicros).toBeUndefined();
    // A request that starts with `design first:` asks for the review whatever the project's setting says.
    const first = await plain.h.flow.start(plain.h.owner, { requestId: newRequestId(), project: "payments", instructions: "design first: Retry timed-out payments", workflow: true });
    expect((await plain.h.store.get(taskKey(first.task.taskId)))!["taskLimitMicros"]).toBe(10_000_000);
    // A review that cannot be read (the setting's read throws) leaves the plain quote and the task still starts.
    const unreadable = await world({ mode: "never", quote: true });
    unreadable.h.deps.designReview!.reviewAlwaysOn = async () => { throw new Error("down"); };
    expect(await nextJob(unreadable)).toBeDefined();
  });
});
