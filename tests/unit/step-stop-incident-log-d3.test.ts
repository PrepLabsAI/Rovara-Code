// E2E-C alarm 3 (X8): the "ref INC-..." a stopped planning or reading step shows is a hash of its operation, so it can be found in the logs only if the line that writes the stop carries it.
import { describe, expect, it } from "vitest";
import { stepEndStopOf, stopRefOf } from "../../packages/broker/src/core/task-flow/step-stops.js";
import { BASE, finish, nextJob, taskOf, world } from "../support/design-review-flow-world.js";

const prepared = { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] };

describe("the incident ref of a stopped step is in the log", () => {
  it("writes the ref beside the operation it came from, and only for a stop that carries a ref", () => {
    const lines: Array<Record<string, unknown>> = [];
    const deps = { companyId: "org_reviewcompany0000000" as never, log: (entry: Record<string, unknown>) => { lines.push(entry); } };
    const stop = stepEndStopOf("the worker stopped", { operationId: "op-1", step: "read" }, deps);
    expect(stop).toMatchObject({ code: "PLATFORM_ERROR", incidentRef: stopRefOf("op-1") });
    expect(lines).toEqual([expect.objectContaining({ event: "task_flow.step_stopped_platform_error", step: "read", operationId: "op-1", incidentRef: stopRefOf("op-1"), companyId: "org_reviewcompany0000000" })]);
    // No deps, no line (the pure call).
    expect(stepEndStopOf("the worker stopped", { operationId: "op-2", step: "plan" }).incidentRef).toBe(stopRefOf("op-2"));
    expect(lines).toHaveLength(1);
  });

  it.each([["UNDERSTAND"], ["PLAN"]] as const)("a failed %s step logs the ref its stop shows", async (mode) => {
    const w = await world({ mode: "never" });
    const lines: Array<Record<string, unknown>> = [];
    w.h.deps.log = (entry) => { lines.push(entry); };
    await finish(w, (await nextJob(w)).operation, prepared);
    if (mode === "PLAN") {
      const understand = await nextJob(w);
      await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [] } });
    }
    const step = await nextJob(w);
    expect(step.invocation.payload).toMatchObject({ workflowMode: mode });
    await finish(w, step.operation, undefined, "FAILED", "the worker stopped");
    const stop = (await taskOf(w)).workflow.blockStop?.stop;
    expect(stop).toMatchObject({ code: "PLATFORM_ERROR", incidentRef: stopRefOf(step.operation.id) });
    expect(lines.filter((line) => line["event"] === "task_flow.step_stopped_platform_error")).toEqual([
      expect.objectContaining({ operationId: step.operation.id, incidentRef: stop!.incidentRef, step: mode === "PLAN" ? "plan" : "read" }),
    ]);
  });
});
