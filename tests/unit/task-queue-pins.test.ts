// Task queue, slice Q0: pins of what a person gets today, before the queue is built (TASK-QUEUE-DESIGN.md sections 2.2 and 8).
// Each test names a behaviour the queue slices rely on or must not break. Those that Q4 changes on purpose are marked, and Q4 turns them over.
import { describe, expect, it } from "vitest";
import { MachineError, change, orgLimitKey } from "@agentx/contracts";
import { chargeItems } from "../../packages/broker/src/core/task-flow/limits.js";
import { chargeMarkerKey, developerCharge, taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { readOperation, recordOperationResult } from "../../packages/broker/src/core/task-flow/results.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { DISPATCH_EXHAUSTED_ERROR } from "../../packages/broker/src/core/task-flow/dispatch.js";
import { TASK_ID } from "../support/merge-world.js";
import { OWNER_ID, ORG, host } from "../support/service-host.js";
import { COMPANY, createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { seedPlain, TASK_ID as SEEDED_TASK, WORKSPACE_ID } from "../support/task-actions-world.js";

const count = async (store: Harness["store"], key: { pk: string; sk: string }): Promise<number> => ((await store.get(key))?.["count"] as number | undefined) ?? 0;
const memberCounter = (developerId: string) => ({ pk: `DEVELOPER_LIMIT#${developerId}`, sk: "MEMBER" });

async function started(h: Harness) {
  await h.registerProject();
  const result = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a retry flag" });
  const view = await h.flow.get(h.owner, result.task.taskId);
  return { taskId: result.task.taskId, workspaceId: result.task.workspaceId, prepareId: view.operations[0]!.id };
}

describe("open-task slots today", () => {
  it("a start takes one slot of the company and one of the person", async () => {
    const h = createHarness();
    await started(h);
    expect(await count(h.store, orgLimitKey(COMPANY))).toBe(1);
    expect(await count(h.store, memberCounter("local-owner"))).toBe(1);
  });

  // The preparation that fails gives the slot back (the core's answer to issue #213 for a workspace that failed to start): the person is not left holding a task that never ran.
  it("a start whose preparation failed gives its slot back, once", async () => {
    const h = createHarness();
    const { taskId, workspaceId, prepareId } = await started(h);
    const prepare = (await readOperation(h.deps, workspaceId, prepareId))!;
    await recordOperationResult(h.deps, { workspaceId, operationId: prepareId, fence: prepare.fence, status: "FAILED", error: "the repository could not be cloned" });
    expect(await count(h.store, orgLimitKey(COMPANY))).toBe(0);
    expect(await count(h.store, memberCounter("local-owner"))).toBe(0);
    expect((await readTask(h.deps, taskId))!.releasedAt).toBeDefined();
    // A repeat of the same result changes nothing.
    await recordOperationResult(h.deps, { workspaceId, operationId: prepareId, fence: prepare.fence, status: "FAILED", error: "the repository could not be cloned" });
    expect(await count(h.store, orgLimitKey(COMPANY))).toBe(0);
  });

  // The parked states hold the slot but no machine and no running work: the queue counts machines, not these.
  it("a task whose run failed keeps its slot and holds no running work", async () => {
    const { h } = await seedPlain({ first: "FAILED" });
    const task = (await readTask(h.deps, SEEDED_TASK))!;
    await h.store.transact(chargeItems(task.charge, { member: 5, organization: 20 }, SEEDED_TASK, "2026-11-10T10:00:00.000Z"));
    expect(await count(h.store, orgLimitKey(COMPANY))).toBe(1);
    const workspace = (await readWorkspace(h.deps, WORKSPACE_ID))!;
    expect(workspace.activeOperationId).toBeNull();
    expect(workspace.machine).toBeUndefined();
    expect(await h.store.get(chargeMarkerKey(task.charge, SEEDED_TASK))).toBeDefined();
  });

  // Q4 turns this over: a merged task closes itself and gives its slot back (tests/unit/task-queue-close-on-merge.test.ts). Until then only a person's Close frees it (OPEN-TASK-LIMITS.md 1.3).
  it("a task completed by merge keeps its slot until a person closes it", async () => {
    const w = await host();
    const charge = developerCharge({ companyId: ORG, developerId: OWNER_ID });
    await w.world.store.transact(chargeItems(charge, { member: 5, organization: 20 }, TASK_ID, "2026-11-09T10:00:00.000Z"));
    await w.world.store.update({ key: taskKey(TASK_ID), ops: [change.set(["charge"], JSON.parse(JSON.stringify(charge)) as never)] });
    const pr = w.world.prs[0]!;
    expect(pr.model.merge(String(pr.number), { revision: pr.head, method: "squash" }).outcome).toBe("merged");
    await w.tracking.sweep();
    const task = (await readTask(w.h.deps, TASK_ID))!;
    expect(task.workflow?.stage).toBe("MERGED");
    expect(task.closedAt).toBeUndefined();
    expect(await count(w.world.store, orgLimitKey(ORG))).toBe(1);
    expect(await w.world.store.get(chargeMarkerKey(charge, TASK_ID))).toBeDefined();
  });
});

describe("machines today", () => {
  const dispatchTasks = async (h: Harness, tasks: number) => {
    await h.registerProject();
    const workspaces: string[] = [];
    for (let index = 0; index < tasks; index += 1) workspaces.push((await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: `Task ${index}` })).task.workspaceId);
    return { report: await h.flow.dispatchOnce({ maxMessages: tasks }), workspaces };
  };

  it("nothing limits the machines running at once: every start gets its machine", async () => {
    const h = createHarness({ machines: { startingChecks: 0 }, limits: { member: 10, organization: 20 } });
    const { report, workspaces } = await dispatchTasks(h, 3);
    expect(report).toMatchObject({ delivered: 3, retried: 0 });
    for (const id of workspaces) expect((await readWorkspace(h.deps, id))!.machine).toBeDefined();
  });

  // A machine that cannot be had (the shape of an EC2 capacity or quota error) is tried until the receive budget is spent, then the step fails with words that hide the cause (design section 2.2).
  it("a machine that can never be started ends the step as 'did not become ready in time'", async () => {
    const h = createHarness({ machines: { startingChecks: 0 } });
    const { workspaceId, prepareId } = await started(h);
    h.machines.start = async () => { throw new MachineError("unavailable", "the install has no capacity for another machine"); };
    for (let pass = 0; pass < 60; pass += 1) {
      await h.flow.dispatchOnce();
      if ((await readOperation(h.deps, workspaceId, prepareId))!.status === "FAILED") break;
      h.clock.advance(70);
    }
    expect(await readOperation(h.deps, workspaceId, prepareId)).toMatchObject({ status: "FAILED", error: DISPATCH_EXHAUSTED_ERROR });
  });
});
