import { describe, expect, it } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { estimateTask } from "../../packages/broker/src/core/cost/estimate-service.js";
import { limitAfterApproval, planEstimateOf, runEstimateOf } from "../../packages/broker/src/core/cost/estimate.js";
import { hostedTaskCapUsd, hostedTaskCeilingUsd, hostedTaskMaximumUsd, readHostedAdmissionSettings, taskCapOf, taskMaximumOf, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { shownLimitUsd } from "../../packages/broker/src/core-host/dev-routes.js";
import { planCommitTaskOps } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { taskLimitFreezeOps } from "../../packages/broker/src/core/task-flow/task-limit.js";
import { createTaskTokenDescriber } from "../../packages/broker/src/core/model-gateway/describer.js";
import { mintTaskToken, type TaskTokenDescription } from "../../packages/broker/src/core/model-gateway/token.js";
import { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import { withTaskLimit } from "../../packages/model-gateway/src/caps.js";
import { parseTaskTokenClaims, taskTokenClaimsFor } from "@agentx/contracts";
import { parseTaskClaims } from "@preplabsai/rovara-gateway-client/model-gateway-token";
import { claimVector, signingWorld } from "../support/model-gateway.js";
import { caps, scope, now } from "./model-gateway-fixture.js";
import { finish, nextJob, plannedStructured, taskOf, world, BASE } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";
import { SONNET_RATES, sonnetStages } from "../support/estimate-stages.js";
import { planSizeFrom } from "../../packages/broker/src/core/cost/token-profile.js";

const COMPANY = "org_00000000000000000000";
const settings: HostedAdmissionSettings = { taskCapMicros: 20_000_000, companyDayCapMicros: 100_000_000 };
const estimate = (typicalMicros: number, upToMicros: number) => ({ path: "FULL" as const, stages: [], typicalMicros, upToMicros, modelPriced: true, basis: { kind: "default" as const, samples: 0 } });
const taskRow = (store: MemoryDocumentStore, taskId: string, patch: Record<string, unknown>) => store.put({ item: { pk: `DEVTASK#${taskId}`, sk: "META", entityType: "DEVELOPER_TASK", companyId: COMPANY, taskId, project: "web", ...patch } });

describe("the one task limit: the ceiling, raised by an approved plan (owner decision 2026-12-06)", () => {
  it("is the ceiling ($10 by default) when the plan's up-to figure is small; twice the up-to figure when that is higher; never above the maximum or the hard ceiling", () => {
    // A small plan keeps the ceiling: the estimate no longer sets the limit.
    expect(runEstimateOf(estimate(1_000_000, 2_500_000))).toMatchObject({ lowUsd: 1, highUsd: 2.5, runLimitUsd: 10, stopAtUsd: 10 });
    expect(runEstimateOf(estimate(10_000, 20_000))).toMatchObject({ runLimitUsd: 10, stopAtUsd: 10 });
    // 2 x up to is higher than the ceiling: the limit is raised to it (and only then).
    expect(runEstimateOf(estimate(4_000_000, 10_000_000), { currentLimitUsd: 10, maximumUsd: 50 })).toMatchObject({ highUsd: 10, runLimitUsd: 20 });
    expect(runEstimateOf(estimate(4_000_000, 5_000_000), { currentLimitUsd: 10 })).toMatchObject({ runLimitUsd: 10 });
    // The install's safety net bounds it; a limit is never lowered by a plan.
    expect(runEstimateOf(estimate(4_000_000, 10_000_000), { currentLimitUsd: 10, maximumUsd: 15 })).toMatchObject({ runLimitUsd: 15 });
    expect(runEstimateOf(estimate(100_000, 200_000), { currentLimitUsd: 3 })).toMatchObject({ runLimitUsd: 3 });
    expect(runEstimateOf(estimate(1_000_000, 2_000_000), { currentLimitUsd: 3 })).toMatchObject({ runLimitUsd: 4 });
    expect(runEstimateOf(estimate(1, 900_000_000_000))).toMatchObject({ runLimitUsd: 1000 });
  });

  it("does not follow the model: a dearer or cheaper model on the same small task has the same ceiling", () => {
    const limit = (rates: { input: number; output: number; cacheRead: number; cacheWrite: number }) => runEstimateOf(estimateTask({ path: "FULL", stages: sonnetStages("claude-model-m", rates) })).runLimitUsd;
    const cheap = limit({ input: 300_000, output: 1_500_000, cacheRead: 30_000, cacheWrite: 375_000 });
    expect(limit(SONNET_RATES)).toBe(cheap);
    expect(cheap).toBe(10);
  });
});

describe("the install-wide per-task ceiling is a $50 safety net, not the working limit", () => {
  const defaults = readHostedAdmissionSettings({});
  const installSettings = (defaults as { settings: HostedAdmissionSettings }).settings;

  it("defaults to $50: a plan raises a task's limit under it, and a task with no limit of its own has the $10 ceiling", async () => {
    expect(defaults).toEqual({ settings: { taskCapMicros: 50_000_000, companyDayCapMicros: 0 } });
    const store = new MemoryDocumentStore();
    const full = estimateTask({ path: "FULL", scope: "rest", size: planSizeFrom({ files: 8, workItems: 5, checks: 3 }), stages: sonnetStages() });
    expect(await hostedTaskMaximumUsd({ companyId: COMPANY, settings: installSettings })({ companyId: COMPANY, taskId: "t-new", project: "web" })).toBe(50);
    // A Full plan is priced like any other: the ceiling covers a small one.
    expect(planEstimateOf(full, { currentLimitUsd: 10, maximumUsd: 50 })).toMatchObject({ highUsd: 4.3, runLimitUsd: 10, stopAtUsd: 10 });
    expect(limitAfterApproval({ highUsd: 10.01 }, { currentLimitUsd: 10, maximumUsd: 50 })).toEqual({ micros: 20_020_000, usd: 20.02 });
    // A task with no limit of its own is held to the ceiling, not to the safety net.
    expect(await taskMaximumOf({ store, settings: installSettings }, COMPANY, "t-new", "web")).toEqual({ micros: 10_000_000, project: false });
  });

  it("the project's own setting is the ceiling a task starts with; a plan may raise past it, the safety net still caps a huge estimate", async () => {
    expect(limitAfterApproval({ highUsd: 10.01 }, { currentLimitUsd: 4, maximumUsd: 50 })).toEqual({ micros: 20_020_000, usd: 20.02 });
    expect(limitAfterApproval({ highUsd: 1 }, { currentLimitUsd: 4, maximumUsd: 50 })).toEqual({ micros: 4_000_000, usd: 4 });
    expect(limitAfterApproval({ highUsd: 400 }, { currentLimitUsd: 10, maximumUsd: 50 })).toEqual({ micros: 50_000_000, usd: 50 });
    const store = new MemoryDocumentStore();
    await taskRow(store, "t-full", { taskLimitMicros: 20_020_000 });
    await taskRow(store, "t-none", {});
    // No limit of its own: the project's setting is the cap (and says whose it is), a project that sets none has the bootstrap, a setting above the safety net is capped by it.
    expect(await taskCapOf({ store, settings: installSettings, projectTaskCap: async () => 4_000_000 }, COMPANY, "t-none", "web")).toEqual({ micros: 4_000_000, project: true });
    expect(await taskCapOf({ store, settings: installSettings, projectTaskCap: async () => undefined }, COMPANY, "t-none", "web")).toEqual({ micros: 10_000_000, project: false });
    expect(await taskCapOf({ store, settings: installSettings, projectTaskCap: async () => 200_000_000 }, COMPANY, "t-none", "web")).toEqual({ micros: 50_000_000, project: false });
    // A limit the task has (the ceiling it started with, raised by a plan or an answer) stands whatever the project's setting is now: only the safety net lowers it.
    expect(await taskCapOf({ store, settings: installSettings }, COMPANY, "t-full", "web")).toEqual({ micros: 20_020_000, project: false });
    expect(await taskCapOf({ store, settings: installSettings, projectTaskCap: async () => 4_000_000 }, COMPANY, "t-full", "web")).toEqual({ micros: 20_020_000, project: false });
    expect(await taskCapOf({ store, settings: { ...installSettings, taskCapMicros: 15_000_000 } }, COMPANY, "t-full", "web")).toEqual({ micros: 15_000_000, project: false });
    // An operator's own setting still wins over the default.
    expect(readHostedAdmissionSettings({ ROVARA_CORE_TASK_SAFETY_CAP_USD: "8" })).toMatchObject({ settings: { taskCapMicros: 8_000_000 } });
  });

  it("the ceiling reader a queued start asks: the project's setting, else the bootstrap, never above the safety net", async () => {
    const task = { companyId: COMPANY, project: "web" };
    expect(await hostedTaskCeilingUsd({ companyId: COMPANY, settings: installSettings })(task)).toBe(10);
    expect(await hostedTaskCeilingUsd({ companyId: COMPANY, settings: installSettings, projectTaskCap: async () => 3_500_000 })(task)).toBe(3.5);
    expect(await hostedTaskCeilingUsd({ companyId: COMPANY, settings: installSettings, projectTaskCap: async () => 900_000_000 })(task)).toBe(50);
    await expect(hostedTaskCeilingUsd({ companyId: COMPANY, settings: installSettings, projectTaskCap: async () => { throw new Error("down"); } })(task)).rejects.toThrow();
    await expect(hostedTaskCeilingUsd({ companyId: COMPANY, settings: installSettings })({ companyId: "org_11111111111111111111", project: "web" })).rejects.toThrow();
  });
});

describe("the one task limit: enforced where every spend check reads it", () => {
  it("the cap of a task is the limit stored on it, under the install's safety net; a task with none (a proposal, no plan or no estimate) has the ceiling", async () => {
    const store = new MemoryDocumentStore();
    const plan = { lowUsd: 1, highUsd: 3, runLimitUsd: 6, stopAtUsd: 6, basis: "default", samples: 0 };
    await taskRow(store, "t-none", {});
    // A plan that is not approved yet shows a limit but the task is held to the ceiling it has.
    await taskRow(store, "t-proposed", { runEstimate: plan });
    await taskRow(store, "t-frozen", { runEstimate: plan, taskLimitMicros: 6_000_000 });
    await taskRow(store, "t-big", { runEstimate: plan, taskLimitMicros: 60_000_000 });
    const deps = { store, settings };
    expect(await taskCapOf(deps, COMPANY, "t-none", "web")).toEqual({ micros: 10_000_000, project: false });
    expect(await taskCapOf(deps, COMPANY, "t-proposed", "web")).toEqual({ micros: 10_000_000, project: false });
    expect(await taskCapOf(deps, COMPANY, "t-frozen", "web")).toEqual({ micros: 6_000_000, project: false });
    // A stored limit above the install's safety net never raises the cap.
    expect(await taskCapOf(deps, COMPANY, "t-big", "web")).toEqual({ micros: 20_000_000, project: false });
    expect((await taskMaximumOf(deps, COMPANY, "t-frozen", "web")).micros).toBe(20_000_000);
    // The project's own setting is the ceiling of a task that has no limit yet, and says whose it is; a task that has one keeps it.
    const withProject = { ...deps, projectTaskCap: async () => 4_000_000 };
    expect(await taskCapOf(withProject, COMPANY, "t-none", "web")).toEqual({ micros: 4_000_000, project: true });
    expect(await taskCapOf(withProject, COMPANY, "t-frozen", "web")).toEqual({ micros: 6_000_000, project: false });
    // Another company's task row never lowers this company's cap.
    await taskRow(store, "t-foreign", { companyId: "org_11111111111111111111", taskLimitMicros: 1_000_000 });
    expect((await taskCapOf(deps, COMPANY, "t-foreign", "web")).micros).toBe(10_000_000);
  });

  it("the cap the flow reads (autofix, the owner's round, the plan approval) is the stored limit; the maximum read stays above it", async () => {
    const store = new MemoryDocumentStore();
    await taskRow(store, "t1", { taskLimitMicros: 6_000_000 });
    const task = { companyId: COMPANY, taskId: "t1", project: "web" };
    expect(await hostedTaskCapUsd({ store, companyId: COMPANY, settings })(task)).toBe(6);
    expect(await hostedTaskMaximumUsd({ companyId: COMPANY, settings })(task)).toBe(20);
  });

  it("the plan shows the limit the task will have; approving freezes it on the task, in the approval's own write, and it is then the cap every check reads", async () => {
    const w = await world({ mode: "never", quote: true });
    const store = w.h.store;
    const hosted = { store, companyId: w.company, settings: { taskCapMicros: 20_000_000, companyDayCapMicros: 100_000_000 } };
    w.h.deps.taskMaximumUsd = hostedTaskMaximumUsd(hosted);
    const capOf = hostedTaskCapUsd(hosted);
    w.h.deps.taskCapUsd = (task) => capOf(task);
    const prepare = await nextJob(w);
    await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
    const understand = await nextJob(w);
    await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [], design: { needed: true, reasons: ["money"], note: "Money" } } });
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ claims: [{ id: "1", text: "x" }] }), 1));
    const planned = await taskOf(w) as unknown as { taskId: string; companyId: string; project: string; runEstimate: { highUsd: number; runLimitUsd: number; stopAtUsd: number }; taskLimitMicros?: number };
    // Quick's up-to is $1.66 on Sonnet for a one-file request: far under the ceiling, so the plan says the limit stays the $10 ceiling the task started with (the estimate does not size it), and it is held to it before and after the plan.
    expect(planned.runEstimate).toMatchObject({ highUsd: 1.66, runLimitUsd: 10, stopAtUsd: 10 });
    expect(planned.taskLimitMicros).toBe(10_000_000);
    expect(await capOf(planned)).toBe(10);
    // Approval: the freeze rides the decision's own task write.
    const approving = { stage: "PLAN_REVIEW", state: "WAITING" }, approved = { stage: "IMPLEMENT", state: "READY" };
    const ops = await taskLimitFreezeOps(w.h.deps)({ task: planned, before: approving as never, after: approved as never });
    expect((await w.h.store.transact([{ kind: "update", key: { pk: `DEVTASK#${planned.taskId}`, sk: "META" }, ops: [...ops] }])).applied).toBe(true);
    const frozen = await taskOf(w) as unknown as { runEstimate: { runLimitUsd: number; stopAtUsd: number }; taskLimitMicros: number };
    expect(frozen.taskLimitMicros).toBe(10_000_000);
    expect(frozen.runEstimate).toMatchObject({ runLimitUsd: 10, stopAtUsd: 10 });
    // The limit shown (plan tab, header) and the limit enforced (every spend check) are now one figure.
    expect(await capOf(planned)).toBe(frozen.runEstimate.runLimitUsd);
  });

  it("the task page shows the limit the plan shows: before approval the plan's, after it the frozen one, never above what the task is held to", () => {
    const task = (runLimitUsd?: number) => ({ runEstimate: runLimitUsd === undefined ? undefined : { runLimitUsd } }) as never;
    expect(shownLimitUsd(task(5.96), 20)).toBe(5.96);
    expect(shownLimitUsd(task(5.96), 5.96)).toBe(5.96);
    expect(shownLimitUsd(task(5.96), 4)).toBe(4);
    expect(shownLimitUsd(task(undefined), 20)).toBe(20);
  });

  it("a plan that skips its approval (the lighter flow moves it on to coding in its own commit) is frozen in that same write; a plan that waits for a person is not", () => {
    const task = {} as never;
    const estimateOf = { lowUsd: 0.1, highUsd: 0.3, runLimitUsd: 1, stopAtUsd: 1, basis: "default", samples: 0 } as const;
    const paths = (ops: ReadonlyArray<{ path: readonly string[] }>) => ops.map((op) => op.path[0]);
    const skipping = planCommitTaskOps(task, estimateOf, [], true);
    expect(paths(skipping)).toEqual(["runEstimate", "taskLimitMicros"]);
    expect(JSON.stringify(skipping.at(-1))).toContain("1000000");
    // It waits for a person: only the proposal is written; the approval freezes it.
    expect(paths(planCommitTaskOps(task, estimateOf, [], false))).toEqual(["runEstimate"]);
    // No estimate: nothing to freeze either way.
    expect(paths(planCommitTaskOps(task, undefined, [], true))).toEqual([]);
    // A task that skips its approval with no figure to freeze keeps the limit it has (the ceiling it started with): nothing is dropped, and nothing is written for a plan that waits for a person.
    const started = { taskLimitMicros: 10_000_000 } as never;
    expect(planCommitTaskOps(started, undefined, [], true)).toEqual([]);
    expect(paths(planCommitTaskOps(started, undefined, [], false))).toEqual([]);
    expect(paths(planCommitTaskOps(started, { ...estimateOf, runLimitUsd: 0 }, [], true))).toEqual(["runEstimate"]);
  });

  it("only an approved coding plan with an estimate freezes anything, under the maximum at that moment", async () => {
    const task = { runEstimate: { highUsd: 10 } } as never;
    const flow = { taskMaximumUsd: async () => 5 } as never;
    const freeze = taskLimitFreezeOps(flow);
    const phase = (stage: string, state: string) => ({ stage, state }) as never;
    expect(await freeze({ task, before: phase("PLAN_REVIEW", "WAITING"), after: phase("PLAN", "READY") })).toEqual([]);
    expect(await freeze({ task, before: phase("IMPLEMENT", "RUNNING"), after: phase("IMPLEMENT", "READY") })).toEqual([]);
    expect(await taskLimitFreezeOps(flow)({ task: {}, before: phase("PLAN_REVIEW", "WAITING"), after: phase("IMPLEMENT", "READY") })).toEqual([]);
    const ops = await freeze({ task, before: phase("PLAN_REVIEW", "WAITING"), after: phase("IMPLEMENT", "READY") });
    expect(JSON.stringify(ops)).toContain("5000000");
    // A maximum that cannot be read freezes under no maximum: the spend checks still hold the task to it.
    const unread = await taskLimitFreezeOps({ taskMaximumUsd: async () => { throw new Error("down"); } })({ task, before: phase("PLAN_REVIEW", "WAITING"), after: phase("IMPLEMENT", "READY") });
    expect(JSON.stringify(unread)).toContain("20000000");
  });
});

describe("an approved plan raises the task's limit to twice its up-to figure, only when that is higher (owner decision 2026-12-06)", () => {
  const phase = (stage: string, state: string) => ({ stage, state }) as never;
  const approving = { before: phase("PLAN_REVIEW", "WAITING"), after: phase("IMPLEMENT", "READY") };
  const limitWritten = (ops: ReadonlyArray<{ op: string; path: readonly string[]; value?: unknown }>) => ops.find((op) => op.path[0] === "taskLimitMicros" && op.op === "set")?.value;

  it("a plan whose up-to figure is under half the limit leaves the limit alone; one above it raises the limit to 2 x up to; the limit is never lowered", async () => {
    const freeze = taskLimitFreezeOps({ taskMaximumUsd: async () => 50, taskCapUsd: async (task) => ((task as { taskLimitMicros?: number }).taskLimitMicros ?? 10_000_000) / 1_000_000 });
    expect(limitWritten(await freeze({ task: { runEstimate: { highUsd: 3 }, taskLimitMicros: 10_000_000 }, ...approving }))).toBe(10_000_000);
    expect(limitWritten(await freeze({ task: { runEstimate: { highUsd: 5 }, taskLimitMicros: 10_000_000 }, ...approving }))).toBe(10_000_000);
    expect(limitWritten(await freeze({ task: { runEstimate: { highUsd: 8 }, taskLimitMicros: 10_000_000 }, ...approving }))).toBe(16_000_000);
    expect(limitWritten(await freeze({ task: { runEstimate: { highUsd: 21.5 }, taskLimitMicros: 10_000_000 }, ...approving }))).toBe(43_000_000);
    // A limit an earlier answer raised stays when the plan is smaller; a task with no limit of its own starts from the ceiling its cap reads.
    expect(limitWritten(await freeze({ task: { runEstimate: { highUsd: 2 }, taskLimitMicros: 15_000_000 }, ...approving }))).toBe(15_000_000);
    expect(limitWritten(await freeze({ task: { runEstimate: { highUsd: 8 } }, ...approving }))).toBe(16_000_000);
    // The plan's figures say the same number, and a plan with no estimate writes no limit at all.
    const ops = await freeze({ task: { runEstimate: { highUsd: 8 }, taskLimitMicros: 10_000_000 }, ...approving });
    expect(JSON.stringify(ops.find((op) => op.path[0] === "runEstimate"))).toContain("\"runLimitUsd\":16");
    expect(await freeze({ task: { taskLimitMicros: 10_000_000 }, ...approving })).toEqual([]);
  });

  it("the install's safety net still caps the raised limit, and the plan card shows the limit the approval will write", async () => {
    const freeze = taskLimitFreezeOps({ taskMaximumUsd: async () => 20, taskCapUsd: async () => 10 });
    expect(limitWritten(await freeze({ task: { runEstimate: { highUsd: 40 }, taskLimitMicros: 10_000_000 }, ...approving }))).toBe(20_000_000);
    const shown = runEstimateOf(estimate(5_000_000, 8_000_000), { currentLimitUsd: 10, maximumUsd: 50 });
    expect(shown.runLimitUsd).toBe(16);
    const ops = await taskLimitFreezeOps({ taskMaximumUsd: async () => 50, taskCapUsd: async () => 10 })({ task: { runEstimate: { highUsd: shown.highUsd }, taskLimitMicros: 10_000_000 }, ...approving });
    expect(limitWritten(ops)).toBe(shown.runLimitUsd * 1_000_000);
  });
});

describe("the one task limit: enforced by the gateway's task row through the task token", () => {
  const v = claimVector();
  const operation = { workspaceId: v.ws, operationId: v.op, fence: 1 };
  const description = (patch: Partial<TaskTokenDescription> = {}): TaskTokenDescription => ({ companyId: v.cid, project: v.pid, person: v.per!, payer: v.pay, taskId: v.tid, step: v.stp, origin: "app", models: v.mdl, ...patch });
  const mint = async (patch: Partial<TaskTokenDescription>) => {
    const w = signingWorld();
    const result = await mintTaskToken({ signer: w.signer, issuer: v.iss, now: () => v.iat * 1000, describer: { describe: async () => description(patch) } }, operation);
    return w.reference(result.token);
  };

  it("the token carries the task's limit in whole micro-dollars when it has one, and nothing when it has none", async () => {
    expect((await mint({ taskLimitMicros: 5_000_000 }))?.tlim).toBe(5_000_000);
    expect(await mint({})).not.toHaveProperty("tlim");
  });

  it("a malformed limit is refused by both readers of the contract", () => {
    const base = { ...v, tlim: 5_000_000 };
    expect(parseTaskTokenClaims(base)?.tlim).toBe(5_000_000);
    expect(parseTaskClaims(base)?.tlim).toBe(5_000_000);
    for (const bad of [0, -1, 1.5, "5", Number.MAX_SAFE_INTEGER + 2, null]) {
      expect(parseTaskTokenClaims({ ...v, tlim: bad }), String(bad)).toBeUndefined();
      expect(parseTaskClaims({ ...v, tlim: bad }), String(bad)).toBeUndefined();
    }
    const rest = Object.fromEntries(Object.entries(v).filter(([key]) => !["aud", "nbf", "exp"].includes(key))) as Parameters<typeof taskTokenClaimsFor>[0];
    expect(taskTokenClaimsFor({ ...rest, tlim: 0 })).toBeUndefined();
    expect(taskTokenClaimsFor({ ...rest, tlim: 5_000_000 })?.tlim).toBe(5_000_000);
  });

  it("the description reads the limit frozen at approval, only where the live gateway says it enforces it (the deploy-order guard)", async () => {
    const records = (taskLimitMicros: number | undefined) => ({ operation: { kind: "task", companyId: v.cid, requester: { personId: v.per }, programStepId: undefined, workflowMode: "PLAN" }, workspace: { projectName: v.pid }, task: { taskId: v.tid, origin: "app", ...(taskLimitMicros === undefined ? {} : { taskLimitMicros }) } }) as never;
    const flow = { modelAccess: { route: async () => ({ alias: "claude-sonnet-4-6", api: "anthropic-messages", catalog: "anthropic" }) } } as never;
    const aware = createTaskTokenDescriber(flow, undefined, { taskLimitSupported: async () => true });
    expect((await aware.describe(operation, records(5_250_000)))?.taskLimitMicros).toBe(5_250_000);
    // Before the plan is approved there is no frozen limit, and the token carries none.
    expect((await aware.describe(operation, records(undefined)))?.taskLimitMicros).toBeUndefined();
    // A gateway that does not answer yes (older, down, unasked) gets a token WITHOUT the claim it would refuse: the broker's own checks hold the task, and model access is never lost.
    for (const gateway of [undefined, { taskLimitSupported: async () => false }, {}]) {
      const description = await createTaskTokenDescriber(flow, undefined, gateway).describe(operation, records(5_250_000));
      expect(description).toBeDefined();
      expect(description!.taskLimitMicros).toBeUndefined();
    }
  });

  it("the gateway answers its health check with the capability the broker asks for", async () => {
    const { handleGateway } = await import("../../packages/model-gateway/src/server.js");
    const { setup, MemorySink } = await import("./model-gateway-fixture.js");
    const sink = new MemorySink();
    await handleGateway(setup().deps, { method: "GET", url: "/healthz", headers: {}, body: (async function* () { /* none */ })() }, sink);
    expect(sink.status).toBe(200);
    expect(JSON.parse(sink.text())).toMatchObject({ ok: true, taskLimit: true });
  });

  it("the gateway holds the task row to the LOWER of the company's per-task cap and the token's limit; a token can only lower it", () => {
    expect(withTaskLimit({ ...caps, task: 100 }, { tlim: 40 }).task).toBe(40);
    expect(withTaskLimit({ ...caps, task: 30 }, { tlim: 40 }).task).toBe(30);
    expect(withTaskLimit({ ...caps, task: 100 }, {}).task).toBe(100);
    const unchanged = { ...caps, task: 100 };
    expect(withTaskLimit(unchanged, { tlim: 500 })).toBe(unchanged);
  });

  it("parallel calls on one task cannot take it past its limit by more than the one call that fits", async () => {
    // Twelve calls of 10 reserved at once against a limit of 55: the atomic reserve lets exactly five in; none of the other seven is held.
    const meter = new InMemoryMeter(() => now);
    const limited = withTaskLimit({ ...caps, task: 1_000_000 }, { tlim: 55 });
    const results = await Promise.all(Array.from({ length: 12 }, () => meter.reserve({ scope, caps: limited, estimateMicros: 10 })));
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    const refused = results.filter((r) => !r.ok);
    expect(refused).toHaveLength(7);
    expect(refused.every((r) => !r.ok && r.reason === "cap" && r.item === "task")).toBe(true);
    const row = (await meter.read(scope)).find((x) => x.item === "task")!;
    expect(row.reservedMicros).toBe(50);
    // What is held plus what is settled never passes the limit: the next call that does not fit is refused, one that does is not.
    expect((await meter.reserve({ scope, caps: limited, estimateMicros: 6 })).ok).toBe(false);
    expect((await meter.reserve({ scope, caps: limited, estimateMicros: 5 })).ok).toBe(true);
  });
});
