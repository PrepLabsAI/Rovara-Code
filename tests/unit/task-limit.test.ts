import { describe, expect, it } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { estimateTask } from "../../packages/broker/src/core/cost/estimate-service.js";
import { frozenTaskLimit, planEstimateOf, runEstimateOf } from "../../packages/broker/src/core/cost/estimate.js";
import { hostedTaskCapUsd, hostedTaskMaximumUsd, readHostedAdmissionSettings, taskCapOf, taskMaximumOf, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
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

describe("the one task limit: derived from the estimate", () => {
  it("is twice the up-to figure, never below the floor, never above the maximum or the hard ceiling", () => {
    expect(runEstimateOf(estimate(1_000_000, 2_500_000))).toMatchObject({ lowUsd: 1, highUsd: 2.5, runLimitUsd: 5, stopAtUsd: 5 });
    expect(runEstimateOf(estimate(10_000, 20_000))).toMatchObject({ runLimitUsd: 1, stopAtUsd: 1 });
    // The company's and the project's per-task maximum bound it (the install's flat setting is only the upper bound).
    expect(runEstimateOf(estimate(4_000_000, 10_000_000), 5)).toMatchObject({ highUsd: 10, runLimitUsd: 5, stopAtUsd: 5 });
    expect(runEstimateOf(estimate(4_000_000, 10_000_000), 50)).toMatchObject({ runLimitUsd: 20 });
    expect(runEstimateOf(estimate(4_000_000, 10_000_000), 0.4)).toMatchObject({ runLimitUsd: 0.4 });
    expect(runEstimateOf(estimate(1, 900_000_000_000))).toMatchObject({ runLimitUsd: 1000 });
  });

  it("follows the model: a dearer model on the same task gets a larger limit, a cheaper one a smaller", () => {
    const limit = (rates: { input: number; output: number; cacheRead: number; cacheWrite: number }) => runEstimateOf(estimateTask({ path: "FULL", stages: sonnetStages("m", rates) })).runLimitUsd;
    const cheap = limit({ input: 300_000, output: 1_500_000, cacheRead: 30_000, cacheWrite: 375_000 });
    const sonnet = limit(SONNET_RATES);
    const dear = limit({ input: 6_000_000, output: 30_000_000, cacheRead: 600_000, cacheWrite: 7_500_000 });
    expect(cheap).toBeLessThan(sonnet);
    expect(sonnet).toBeLessThan(dear);
  });
});

describe("the install-wide per-task ceiling is a $50 safety net, not the working limit", () => {
  const defaults = readHostedAdmissionSettings({});

  it("defaults to $50, so a Full task's limit follows its estimate instead of being cut to $5", async () => {
    expect(defaults).toEqual({ settings: { taskCapMicros: 50_000_000, companyDayCapMicros: 0 } });
    const store = new MemoryDocumentStore();
    // A Full plan's limit is what is spent plus its up-to figure for the rest; a Quick task's is still twice its up-to figure. Both sit well under the ceiling.
    const full = estimateTask({ path: "FULL", scope: "rest", size: planSizeFrom({ files: 10, workItems: 6, checks: 4 }), stages: sonnetStages() });
    const maximumUsd = (await taskMaximumOf({ store, settings: (defaults as { settings: HostedAdmissionSettings }).settings }, COMPANY, "t-new", "web")).micros / 1_000_000;
    expect(maximumUsd).toBe(50);
    expect(planEstimateOf(full, { spentUsd: 0.8, maximumUsd })).toMatchObject({ highUsd: 4.17, runLimitUsd: 4.97, stopAtUsd: 4.97, pricedFromPlan: true });
    expect(frozenTaskLimit({ highUsd: 10.01 }, maximumUsd)).toEqual({ micros: 20_020_000, usd: 20.02 });
  });

  it("a company or project maximum below it still caps the limit, and the ceiling itself still caps a huge estimate", async () => {
    expect(runEstimateOf(estimate(5_000_000, 10_010_000), 4)).toMatchObject({ highUsd: 10.01, runLimitUsd: 4 });
    expect(frozenTaskLimit({ highUsd: 10.01 }, 4)).toEqual({ micros: 4_000_000, usd: 4 });
    expect(frozenTaskLimit({ highUsd: 400 }, 50)).toEqual({ micros: 50_000_000, usd: 50 });
    // Through the cap every check reads: a project's own maximum lowers a frozen limit that is above it.
    const store = new MemoryDocumentStore();
    await taskRow(store, "t-full", { taskLimitMicros: 20_020_000 });
    const settings50 = (defaults as { settings: HostedAdmissionSettings }).settings;
    expect(await taskCapOf({ store, settings: settings50 }, COMPANY, "t-full", "web")).toEqual({ micros: 20_020_000, project: false });
    expect(await taskCapOf({ store, settings: settings50, projectTaskCap: async () => 4_000_000 }, COMPANY, "t-full", "web")).toEqual({ micros: 4_000_000, project: true });
    // An operator's own setting still wins over the default.
    expect(readHostedAdmissionSettings({ ROVARA_CORE_TASK_SAFETY_CAP_USD: "8" })).toMatchObject({ settings: { taskCapMicros: 8_000_000 } });
  });
});

describe("the one task limit: enforced where every spend check reads it", () => {
  it("the cap of a task is the limit frozen on it, under the maximum; an unapproved plan (a proposal), no plan or no estimate means the maximum", async () => {
    const store = new MemoryDocumentStore();
    const plan = { lowUsd: 1, highUsd: 3, runLimitUsd: 6, stopAtUsd: 6, basis: "default", samples: 0 };
    await taskRow(store, "t-none", {});
    // A plan that is not approved yet shows a limit but is held to the maximum.
    await taskRow(store, "t-proposed", { runEstimate: plan });
    await taskRow(store, "t-frozen", { runEstimate: plan, taskLimitMicros: 6_000_000 });
    await taskRow(store, "t-big", { runEstimate: plan, taskLimitMicros: 60_000_000 });
    const deps = { store, settings };
    expect(await taskCapOf(deps, COMPANY, "t-none", "web")).toEqual({ micros: 20_000_000, project: false });
    expect(await taskCapOf(deps, COMPANY, "t-proposed", "web")).toEqual({ micros: 20_000_000, project: false });
    expect(await taskCapOf(deps, COMPANY, "t-frozen", "web")).toEqual({ micros: 6_000_000, project: false });
    // A frozen limit above the maximum never raises the cap.
    expect(await taskCapOf(deps, COMPANY, "t-big", "web")).toEqual({ micros: 20_000_000, project: false });
    expect((await taskMaximumOf(deps, COMPANY, "t-frozen", "web")).micros).toBe(20_000_000);
    // The project's own maximum still lowers it, and says whose it is.
    const withProject = { ...deps, projectTaskCap: async () => 4_000_000 };
    expect(await taskCapOf(withProject, COMPANY, "t-frozen", "web")).toEqual({ micros: 4_000_000, project: true });
    // Another company's task row never lowers this company's cap.
    await taskRow(store, "t-foreign", { companyId: "org_11111111111111111111", taskLimitMicros: 1_000_000 });
    expect((await taskCapOf(deps, COMPANY, "t-foreign", "web")).micros).toBe(20_000_000);
  });

  it("the cap the flow reads (autofix, the owner's round, the plan approval) is the stored limit; the maximum read stays above it", async () => {
    const store = new MemoryDocumentStore();
    await taskRow(store, "t1", { taskLimitMicros: 6_000_000 });
    const task = { companyId: COMPANY, taskId: "t1", project: "web" };
    expect(await hostedTaskCapUsd({ store, companyId: COMPANY, settings })(task)).toBe(6);
    expect(await hostedTaskMaximumUsd({ store, companyId: COMPANY, settings })(task)).toBe(20);
  });

  it("the plan shows the limit the task will have; approving freezes it on the task, in the approval's own write, and it is then the cap every check reads", async () => {
    const w = await world({ mode: "never", quote: true });
    const store = w.h.store;
    const hosted = { store, companyId: w.company, settings: { taskCapMicros: 20_000_000, companyDayCapMicros: 100_000_000 } };
    w.h.deps.taskMaximumUsd = hostedTaskMaximumUsd(hosted);
    const capOf = hostedTaskCapUsd(hosted);
    const prepare = await nextJob(w);
    await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
    const understand = await nextJob(w);
    await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [], design: { needed: true, reasons: ["money"], note: "Money" } } });
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ claims: [{ id: "1", text: "x" }] }), 1));
    const planned = await taskOf(w) as unknown as { taskId: string; companyId: string; project: string; runEstimate: { highUsd: number; runLimitUsd: number; stopAtUsd: number }; taskLimitMicros?: number };
    // Quick's up-to is $1.26 on Sonnet for a one-file request: the plan says its limit will be twice that, $2.52. The task started with that same limit (sized at Start from its request), so it is held to it before and after the plan.
    expect(planned.runEstimate).toMatchObject({ highUsd: 1.26, runLimitUsd: 2.52, stopAtUsd: 2.52 });
    expect(planned.taskLimitMicros).toBe(2_520_000);
    expect(await capOf(planned)).toBe(2.52);
    // Approval: the freeze rides the decision's own task write.
    const approving = { stage: "PLAN_REVIEW", state: "WAITING" }, approved = { stage: "IMPLEMENT", state: "READY" };
    const ops = await taskLimitFreezeOps(w.h.deps)({ task: planned, before: approving as never, after: approved as never });
    expect((await w.h.store.transact([{ kind: "update", key: { pk: `DEVTASK#${planned.taskId}`, sk: "META" }, ops: [...ops] }])).applied).toBe(true);
    const frozen = await taskOf(w) as unknown as { runEstimate: { runLimitUsd: number; stopAtUsd: number }; taskLimitMicros: number };
    expect(frozen.taskLimitMicros).toBe(2_520_000);
    expect(frozen.runEstimate).toMatchObject({ runLimitUsd: 2.52, stopAtUsd: 2.52 });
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
    // A task that started with a planning allowance and skips its approval with no figure to freeze drops that allowance (coding is held to its maximum, never to the planning figure); waiting for a person keeps it.
    const started = { taskLimitMicros: 1_060_000 } as never;
    const dropped = planCommitTaskOps(started, undefined, [], true);
    expect(dropped.map((op) => [op.op, op.path[0]])).toEqual([["remove", "taskLimitMicros"]]);
    expect(paths(planCommitTaskOps(started, undefined, [], false))).toEqual([]);
    expect(paths(planCommitTaskOps(started, { ...estimateOf, runLimitUsd: 0 }, [], true))).toEqual(["runEstimate", "taskLimitMicros"]);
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
