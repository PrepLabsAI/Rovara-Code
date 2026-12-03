import { describe, expect, it } from "vitest";
import { ESTIMATE_INSTALL_HISTORY_SIZE, ESTIMATE_INSTALL_MIN_SAMPLES, ESTIMATE_MIN_SAMPLES, TASK_LIMIT_FLOOR_USD, WORKFLOW_DISPATCH_DUE_INDEX, runCostKey, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { calibratedProfiles } from "../../packages/broker/src/core/cost/calibration.js";
import { estimateTask } from "../../packages/broker/src/core/cost/estimate-service.js";
import { frozenTaskLimit, recordRunCost, runEstimateOf } from "../../packages/broker/src/core/cost/estimate.js";
import { startEstimates } from "../../packages/broker/src/core/cost/start-estimates.js";
import { installSamplePartition, type StageTokens } from "../../packages/broker/src/core/cost/stage-tokens.js";
import { SONNET_RATES, sonnetStages } from "../support/estimate-stages.js";

// The install-wide fallback tier of calibration: project history, then the install's own receipt-backed tokens for the path (every project and company), then the defaults.
const ME = "org_00000000000000000001" as OrgId;
const OTHER = "org_00000000000000000002" as OrgId;
const THIRD = "org_00000000000000000003" as OrgId;
const INDEX = { name: WORKFLOW_DISPATCH_DUE_INDEX.name, partitionAttribute: WORKFLOW_DISPATCH_DUE_INDEX.partitionKey, sortAttribute: WORKFLOW_DISPATCH_DUE_INDEX.sortKey };
const newStore = () => new MemoryDocumentStore({ indexes: [INDEX] });
const mkTokens = (calls: number): StageTokens => ({ build: { calls, input: calls * 1000, output: calls * 500, cacheRead: calls * 20_000, cacheWrite: calls * 2000 }, plan: { calls: 1, input: 1000, output: 800, cacheRead: 10_000, cacheWrite: 1000 } });
const day = (i: number): string => `2026-11-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`;

/** A closed task as `recordRunCost` leaves it: a RUN_COST row, with the install-sample index attributes when it calibrates. */
async function closed(store: MemoryDocumentStore, input: { org?: OrgId; project?: string; i: number; calls?: number; path?: "QUICK" | "FULL"; agentId?: string; costUsd?: number; completed?: boolean; tokens?: boolean }): Promise<void> {
  const org = input.org ?? ME, project = input.project ?? "web", path = input.path ?? "QUICK", endedAt = day(input.i), taskId = `t${input.i}-${org.slice(-1)}-${project}`;
  const agentId = input.agentId ?? "rovara-code";
  const calibrates = input.completed !== false && input.tokens !== false;
  await store.put({ item: {
    ...runCostKey(org, project, agentId, path, endedAt, taskId), entityType: "RUN_COST", orgId: org, project, agentId, path, taskId, endedAt, costUsd: input.costUsd ?? 1,
    ...(calibrates ? { completed: true, stageTokens: mkTokens(input.calls ?? 2), [INDEX.partitionAttribute]: installSamplePartition(path), [INDEX.sortAttribute]: `${endedAt}#${taskId}` } : {}),
  } as never });
}
/** `n` completed tasks spread over other companies and projects (never the asking project). */
async function installTasks(store: MemoryDocumentStore, n: number, callsOf: (i: number) => number = () => 2, path: "QUICK" | "FULL" = "QUICK"): Promise<void> {
  for (let i = 1; i <= n; i++) await closed(store, { org: i % 2 === 0 ? OTHER : THIRD, project: `project-${i % 3}`, i, calls: callsOf(i), path });
}
const ask = { orgId: ME, project: "brand-new", path: "QUICK" as const };

describe("tier selection: project history, then install history, then the defaults", () => {
  it("a new project on an install with enough history gets the install's profile; with none it gets the defaults", async () => {
    const empty = newStore();
    expect(await calibratedProfiles({ store: empty }, ask)).toBeUndefined();
    const store = newStore();
    await installTasks(store, ESTIMATE_INSTALL_MIN_SAMPLES);
    const got = await calibratedProfiles({ store }, ask);
    expect(got?.basis).toEqual({ kind: "install", samples: ESTIMATE_INSTALL_MIN_SAMPLES });
    expect(got?.set.build.typical.calls).toBe(2);
  });

  it("the project's own history wins as soon as it has enough, however much the install has", async () => {
    const store = newStore();
    await installTasks(store, 30, () => 50);
    for (let i = 1; i < ESTIMATE_MIN_SAMPLES; i++) await closed(store, { project: "web", i, calls: 3 });
    // Four own tasks are not enough: the install's tier answers.
    expect((await calibratedProfiles({ store }, { ...ask, project: "web" }))?.basis.kind).toBe("install");
    await closed(store, { project: "web", i: 20, calls: 3 });
    const own = await calibratedProfiles({ store }, { ...ask, project: "web" });
    expect(own?.basis).toMatchObject({ kind: "history", samples: ESTIMATE_MIN_SAMPLES });
    expect(own?.set.build.upTo.calls).toBe(3);
  });

  it("each path reads its own install history", async () => {
    const store = newStore();
    await installTasks(store, 12, () => 2, "FULL");
    expect(await calibratedProfiles({ store }, ask)).toBeUndefined();
    expect((await calibratedProfiles({ store }, { ...ask, path: "FULL" }))?.basis.kind).toBe("install");
  });

  it("an install tier that cannot be read, or a store with no index, is the defaults and never an error", async () => {
    const store = newStore();
    await installTasks(store, 12);
    const failing = { query: store.query.bind(store), queryIndex: async () => { throw new Error("down"); } };
    expect(await calibratedProfiles({ store: failing }, ask)).toBeUndefined();
    expect(await calibratedProfiles({ store: { query: store.query.bind(store) } }, ask)).toBeUndefined();
    expect(await calibratedProfiles({ store: new MemoryDocumentStore() }, ask)).toBeUndefined();
  });
});

describe("minimum sample sizes", () => {
  it("the install tier needs ten receipt-backed tasks on the path: nine is the defaults, ten is the install", async () => {
    expect(ESTIMATE_INSTALL_MIN_SAMPLES).toBe(10);
    const store = newStore();
    await installTasks(store, 9);
    expect(await calibratedProfiles({ store }, ask)).toBeUndefined();
    await closed(store, { org: OTHER, i: 10 });
    expect((await calibratedProfiles({ store }, ask))?.basis).toMatchObject({ kind: "install", samples: 10 });
  });

  it("cancelled tasks, tasks without receipt tokens, other agents, and other paths never count toward the ten", async () => {
    const store = newStore();
    await installTasks(store, 6);
    await closed(store, { org: OTHER, i: 7, completed: false });
    await closed(store, { org: OTHER, i: 8, tokens: false });
    await closed(store, { org: OTHER, i: 9, agentId: "agent_other" });
    await closed(store, { org: OTHER, i: 10, path: "FULL" });
    expect(await calibratedProfiles({ store }, ask)).toBeUndefined();
    // A row planted in the install index that is not this path's Rovara Code RUN_COST row is ignored too.
    await store.put({ item: { pk: "ORG#x#NOTHING", sk: "1", [INDEX.partitionAttribute]: installSamplePartition("QUICK"), [INDEX.sortAttribute]: "2026-11-30T00:00:00.000Z", completed: true, stageTokens: mkTokens(2) } as never });
    expect(await calibratedProfiles({ store }, ask)).toBeUndefined();
  });

  it("only the newest fifty install tasks count", async () => {
    const store = newStore();
    // Oldest ten are huge; the newest fifty are small. Distinct, increasing times.
    for (let i = 0; i < ESTIMATE_INSTALL_HISTORY_SIZE + 10; i++) await store.put({ item: { ...runCostKey(OTHER, "p", "rovara-code", "QUICK", `2026-10-01T00:${String(i).padStart(2, "0")}:00.000Z`, `h${i}`), entityType: "RUN_COST", agentId: "rovara-code", path: "QUICK", endedAt: `2026-10-01T00:${String(i).padStart(2, "0")}:00.000Z`, completed: true, stageTokens: mkTokens(i < 10 ? 500 : 2), [INDEX.partitionAttribute]: installSamplePartition("QUICK"), [INDEX.sortAttribute]: `2026-10-01T00:${String(i).padStart(2, "0")}:00.000Z#h${i}` } as never });
    const got = (await calibratedProfiles({ store }, ask))!;
    expect(got.basis.samples).toBe(ESTIMATE_INSTALL_HISTORY_SIZE);
    expect(got.set.build.upTo.calls).toBe(2);
  });
});

describe("median and 90th-percentile math (same as the project's)", () => {
  it("typical is the median task and up to the 90th-percentile task by nearest rank, each a real task's own tokens, across companies", async () => {
    const store = newStore();
    // 10 tasks of 2..20 build calls spread over two companies and three projects: median = 5th (10 calls), p90 = 9th (18 calls).
    await installTasks(store, 10, (i) => i * 2);
    const got = (await calibratedProfiles({ store }, ask))!;
    expect(got.set.build.typical.calls).toBe(10);
    expect(got.set.build.upTo.calls).toBe(18);
    expect(got.set.build.typical).toMatchObject({ input: 10_000, output: 5000, cacheRead: 200_000, cacheWrite: 20_000 });
    expect(got.set.security_review.upTo.calls).toBe(0);
  });

  it("the profile is priced at today's models: the same install tokens cost less on a cheaper model", async () => {
    const store = newStore();
    await installTasks(store, 10, () => 10);
    const profiles = (await calibratedProfiles({ store }, ask))!;
    const sonnet = estimateTask({ path: "QUICK", stages: sonnetStages(), profiles });
    const cheap = estimateTask({ path: "QUICK", stages: sonnetStages("small", { input: SONNET_RATES.input / 10, output: SONNET_RATES.output / 10, cacheRead: SONNET_RATES.cacheRead / 10, cacheWrite: SONNET_RATES.cacheWrite / 10 }), profiles });
    expect(sonnet.basis.kind).toBe("install");
    expect(cheap.typicalMicros).toBeLessThan(sonnet.typicalMicros / 5);
    expect(sonnet.upToMicros).toBeGreaterThanOrEqual(sonnet.typicalMicros);
  });
});

describe("no other company's data in the result", () => {
  it("the profiles and the basis carry token counts and a sample count only: no org, project, task, cost or time", async () => {
    const store = newStore();
    for (let i = 1; i <= 12; i++) await closed(store, { org: i % 2 === 0 ? OTHER : THIRD, project: `secret-project-${i}`, i, calls: 3, costUsd: 123.456 + i });
    const got = (await calibratedProfiles({ store }, ask))!;
    expect(Object.keys(got).sort()).toEqual(["basis", "set"]);
    expect(Object.keys(got.basis).sort()).toEqual(["kind", "samples"]);
    const text = JSON.stringify(got);
    for (const secret of [OTHER, THIRD, "secret-project", "123.4", "costUsd", "taskId", "t1-", "2026-11"]) expect(text).not.toContain(secret);
    for (const stage of Object.values(got.set)) for (const profile of [stage.typical, stage.upTo]) expect(Object.keys(profile).sort()).toEqual(["cacheRead", "cacheWrite", "calls", "input", "output"]);
  });

  it("the Start quote on the install tier names no other company, project or task, says blended at medium confidence at most, and shows no time", async () => {
    const store = newStore();
    for (let i = 1; i <= 25; i++) await closed(store, { org: OTHER, project: "secret-project", i, calls: 4, costUsd: 777.77 });
    const quote = await startEstimates({ store }, { orgId: ME, project: "brand-new", request: { quoteVersion: 2 }, asOf: "2026-12-02T12:00:00.000Z", context: { policyRevision: "1", stages: sonnetStages(), limits: [] } });
    expect(quote.options[0].basis).toMatchObject({ kind: "blended", samples: 25, effectiveSamples: 25, confidence: "medium", defaultVersion: { state: "unavailable" }, newestSampleAt: { state: "unavailable" } });
    expect(quote.options[1].basis.kind).toBe("default");
    const text = JSON.stringify(quote);
    for (const secret of [OTHER, "secret-project", "777.77", "t1-"]) expect(text).not.toContain(secret);
  });
});

describe("a closed task joins the install's samples only when it calibrates", () => {
  const base = { orgId: OTHER, project: "p", taskId: "t1", path: "QUICK" as const, endedAt: "2026-12-02T10:00:00.000Z", costUsd: 2 };
  const withTask = async (): Promise<MemoryDocumentStore> => { const s = newStore(); await s.put({ item: { pk: "DEVTASK#t1", sk: "META", orgId: OTHER } }); return s; };
  const samples = (s: MemoryDocumentStore) => s.queryIndex({ index: INDEX.name, partition: installSamplePartition("QUICK") });

  it("a completed Rovara Code task is in its path's sample partition; a cancelled one, an agent's, and one with no tokens are not", async () => {
    const done = await withTask();
    expect(await recordRunCost({ store: done }, { ...base, completed: true, stageTokens: mkTokens(3) })).toBe("recorded");
    expect((await samples(done)).items).toHaveLength(1);
    const cancelled = await withTask();
    await recordRunCost({ store: cancelled }, { ...base, stageTokens: mkTokens(3) });
    expect((await samples(cancelled)).items).toHaveLength(0);
    const agent = await withTask();
    await recordRunCost({ store: agent }, { ...base, agentId: "agent_other", completed: true, stageTokens: mkTokens(3) });
    expect((await samples(agent)).items).toHaveLength(0);
    const plain = await withTask();
    await recordRunCost({ store: plain }, base);
    expect((await samples(plain)).items).toHaveLength(0);
  });
});

describe("the limit follows the shown estimate, frozen at approval, under the safety net", () => {
  it("the plan's up-to figure, its limit (twice up to, floor one dollar) and the figure frozen at approval all come from the install profile", async () => {
    const store = newStore();
    await installTasks(store, 12, () => 20);
    const estimate = estimateTask({ path: "QUICK", stages: sonnetStages(), profiles: await calibratedProfiles({ store }, ask) });
    expect(estimate.basis.kind).toBe("install");
    const run = runEstimateOf(estimate);
    expect(run.basis).toBe("history");
    expect(run.samples).toBe(12);
    // Headroom is untouched: the limit is twice the up-to figure (to the cent), never under the floor.
    expect(run.runLimitUsd).toBe(Math.max(TASK_LIMIT_FLOOR_USD, Math.ceil(run.highUsd * 2 * 100) / 100));
    expect(run.runLimitUsd).toBeGreaterThanOrEqual(run.highUsd * 2);
    expect(run.stopAtUsd).toBe(run.runLimitUsd);
    // What approval freezes is computed from the shown figure alone.
    expect(frozenTaskLimit({ highUsd: run.highUsd }, undefined)?.usd).toBe(run.runLimitUsd);
  });

  it("the $50 per-task safety net still caps a limit that an install-tier estimate would raise past it", async () => {
    const store = newStore();
    await installTasks(store, 12, () => 5000);
    const estimate = estimateTask({ path: "QUICK", stages: sonnetStages(), profiles: await calibratedProfiles({ store }, ask) });
    expect(estimate.upToMicros / 1_000_000).toBeGreaterThan(25);
    const run = runEstimateOf(estimate, 50);
    expect(run.runLimitUsd).toBe(50);
    expect(run.stopAtUsd).toBe(50);
    expect(frozenTaskLimit({ highUsd: run.highUsd }, 50)).toEqual({ micros: 50_000_000, usd: 50 });
  });
});
