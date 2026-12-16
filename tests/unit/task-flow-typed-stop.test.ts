// W-STOP (b): the typed stop of an operation's end. The worker's `stop: { limit }` is read tolerantly from the result body, kept on the operation as `stopLimit` (beside `stopReason`) and handed to the handlers of the end;
// a run the broker itself stopped for money carries the stop of that cap; and the error's WORDS are never read back as a stop.
import { describe, expect, it } from "vitest";
import { type JsonValue, type ProjectDefinition } from "@agentx/contracts";
import { stopOfBody, stopOfEnd, recordedStopOf } from "../../packages/broker/src/core/task-flow/typed-stop.js";
import { spendStopOf } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { operationKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createHarness, definition, newRequestId } from "../support/task-flow-harness.js";

describe("the typed stop as a pure reading", () => {
  it("is read tolerantly from a result body, and a body with no stop has none", () => {
    expect(stopOfBody({ status: "FAILED", stop: { limit: "org" } })).toEqual({ stop: { limit: "org" } });
    expect(stopOfBody({ stop: { limit: "from-the-future" } })).toEqual({ stop: { limit: "other" } });
    for (const body of [{}, { stop: "org" }, { stop: { limit: 3 } }, { stop: null }]) expect(stopOfBody(body)).toEqual({});
  });

  it("an operation ends with the worker's stop, else the cap the broker stopped it at, else none (B3: spend that could not be read is no limit, but its own stop reason)", () => {
    expect(stopOfEnd({ limit: "org" }, { stopReason: "task_cap" })).toEqual({ limit: "org" });
    expect(stopOfEnd(undefined, { stopReason: "task_cap" })).toEqual({ limit: "task" });
    expect(stopOfEnd(undefined, { stopReason: "project_task_cap" })).toEqual({ limit: "project_task" });
    expect(stopOfEnd(undefined, { stopReason: "company_day_cap" })).toEqual({ limit: "company_day" });
    expect(stopOfEnd(undefined, { stopReason: "spend_unknown" })).toEqual({ limit: "spend_unknown" });
    expect(stopOfEnd(undefined, { stopReason: "spend_read_failed" })).toEqual({ limit: "spend_read_failed" });
    expect(stopOfEnd(undefined, { stopReason: "install_paused" })).toEqual({ limit: "install_paused" });
    expect(stopOfEnd(undefined, {})).toBeUndefined();
    expect(spendStopOf("spend_unknown")).toEqual({ limit: "spend_unknown" });
  });

  it("keeps the figure by which a call on the customer's own key passed the limit, and reads it back with the limit", () => {
    expect(stopOfBody({ stop: { limit: "task", overMicros: 4_200_000 } })).toEqual({ stop: { limit: "task", overMicros: 4_200_000 } });
    expect(stopOfBody({ stop: { limit: "task", overMicros: -3 } })).toEqual({ stop: { limit: "task" } });
    expect(recordedStopOf({ stopLimit: "task", stopOverMicros: 4_200_000 })).toEqual({ stop: { limit: "task", overMicros: 4_200_000 } });
    expect(recordedStopOf({ stopOverMicros: 4_200_000 })).toEqual({});
  });

  it("is read back from what was recorded, never from words", () => {
    expect(recordedStopOf({ stopLimit: "member" })).toEqual({ stop: { limit: "member" } });
    expect(recordedStopOf({})).toEqual({});
  });
});

describe("the stop on a recorded result", () => {
  const project: ProjectDefinition = { ...definition, name: "payments" };
  async function world() {
    const h = createHarness({ understandFirst: false, machines: { startingChecks: 0 } });
    await h.registerProject(project);
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Change a thing", workflow: true, workflowPath: "QUICK" });
    await h.flow.dispatchOnce({ maxMessages: 10 });
    const workspace = (await readWorkspace(h.deps, started.task.workspaceId))!;
    const operation = (await workspaceOperations(h.deps, started.task.workspaceId)).find((entry) => entry.kind === "prepare")!;
    return { h, workspace, operation, workspaceId: started.task.workspaceId };
  }
  const stored = async (w: Awaited<ReturnType<typeof world>>) => (await w.h.store.get(operationKey(w.h.deps.companyId, w.workspaceId, w.operation.id)))!;

  it("keeps the worker's stop on the operation as stopLimit, beside the words it also keeps", async () => {
    const w = await world();
    await w.h.flow.recordResult({ workspaceId: w.workspaceId, operationId: w.operation.id, fence: w.workspace.fence, status: "FAILED", error: "the company's month is used up", stop: { limit: "org" } });
    expect(await stored(w)).toMatchObject({ status: "FAILED", error: "the company's month is used up", stopLimit: "org" });
  });

  it("keeps the over-limit figure beside the limit", async () => {
    const w = await world();
    await w.h.flow.recordResult({ workspaceId: w.workspaceId, operationId: w.operation.id, fence: w.workspace.fence, status: "FAILED", error: "this task went $4.20 over its limit", stop: { limit: "task", overMicros: 4_200_000 } });
    expect(await stored(w)).toMatchObject({ status: "FAILED", stopLimit: "task", stopOverMicros: 4_200_000 });
  });

  it("keeps what the task spent and its limit beside the limit, only for the task's own limits (PRICING-REVIEW-1202 PR2)", async () => {
    expect(stopOfBody({ stop: { limit: "task", spentMicros: 4_980_000, limitMicros: 5_000_000 } })).toEqual({ stop: { limit: "task", spentMicros: 4_980_000, limitMicros: 5_000_000 } });
    expect(stopOfBody({ stop: { limit: "org", spentMicros: 4_980_000, limitMicros: 5_000_000 } })).toEqual({ stop: { limit: "org" } });
    expect(recordedStopOf({ stopLimit: "project_task", stopSpentMicros: 2_000_000, stopLimitMicros: 2_000_000 })).toEqual({ stop: { limit: "project_task", spentMicros: 2_000_000, limitMicros: 2_000_000 } });
    const w = await world();
    await w.h.flow.recordResult({ workspaceId: w.workspaceId, operationId: w.operation.id, fence: w.workspace.fence, status: "FAILED", error: "this task reached its limit", stop: { limit: "task", spentMicros: 4_980_000, limitMicros: 5_000_000 } });
    expect(await stored(w)).toMatchObject({ status: "FAILED", stopLimit: "task", stopSpentMicros: 4_980_000, stopLimitMicros: 5_000_000 });
  });

  it("a failure with no stop records none, whatever its words say", async () => {
    const w = await world();
    await w.h.flow.recordResult({ workspaceId: w.workspaceId, operationId: w.operation.id, fence: w.workspace.fence, status: "FAILED", error: "Stopped: the AI budget for this task ran out. Raise the budget and choose Continue to resume." });
    expect(await stored(w)).not.toHaveProperty("stopLimit");
  });

  it("a run the broker stopped for the project's per-task limit carries that stop even when its worker said nothing", async () => {
    const w = await world();
    await w.h.store.update({ key: operationKey(w.h.deps.companyId, w.workspaceId, w.operation.id), ops: [{ op: "set", path: ["status"], value: "CANCEL_REQUESTED" as unknown as JsonValue }, { op: "set", path: ["stopReason"], value: "project_task_cap" as unknown as JsonValue }] });
    await w.h.flow.recordResult({ workspaceId: w.workspaceId, operationId: w.operation.id, fence: w.workspace.fence, status: "CANCELLED" });
    expect(await stored(w)).toMatchObject({ status: "CANCELLED", stopLimit: "project_task" });
  });
});
