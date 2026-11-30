// Task queue, slice Q4 (first part): a task a merged pull request completed closes itself, so its open-task slot, its machine slot and its volume go back at once instead of waiting for a person's Close
// (TASK-QUEUE-DESIGN.md section 5, OPEN-TASK-LIMITS.md 2.5). The merge is recorded first and the host told; a close that fails never undoes the merge.
import { describe, expect, it } from "vitest";
import { DocumentStoreError, change, orgLimitKey } from "@agentx/contracts";
import { chargeItems } from "../../packages/broker/src/core/task-flow/limits.js";
import { chargeMarkerKey, developerCharge, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { closeLoadedTask } from "../../packages/broker/src/core/task-flow/close.js";
import { companySlotsKey, markerDocument, slotMarkerKey } from "../../packages/broker/src/core/machine-queue/ledger.js";
import { TASK_ID } from "../support/merge-world.js";
import { OWNER_ID, ORG, host } from "../support/service-host.js";

type World = Awaited<ReturnType<typeof host>>;
const count = async (w: World, key: { pk: string; sk: string }): Promise<number> => ((await w.world.store.get(key))?.["count"] as number | undefined) ?? 0;

/** The merge world's task, holding a real open-task slot. */
async function holdingSlot(): Promise<{ w: World; charge: ReturnType<typeof developerCharge> }> {
  const w = await host();
  const charge = developerCharge({ companyId: ORG, developerId: OWNER_ID });
  await w.world.store.transact(chargeItems(charge, { member: 5, organization: 20 }, TASK_ID, "2026-11-09T10:00:00.000Z"));
  await w.world.store.update({ key: taskKey(TASK_ID), ops: [change.set(["charge"], JSON.parse(JSON.stringify(charge)) as never)] });
  return { w, charge };
}
const merge = (w: World): void => {
  const pr = w.world.prs[0]!;
  expect(pr.model.merge(String(pr.number), { revision: pr.head, method: "squash" }).outcome).toBe("merged");
};

describe("a task completed by merge", () => {
  it("closes itself and gives its open-task slot back", async () => {
    const { w, charge } = await holdingSlot();
    expect(await count(w, orgLimitKey(ORG))).toBe(1);
    merge(w);
    await w.tracking.sweep();
    const task = (await readTask(w.h.deps, TASK_ID))!;
    expect(task.workflow?.stage).toBe("MERGED");
    expect(task.closedAt).toBeDefined();
    expect(task.releasedAt).toBeDefined();
    expect(await count(w, orgLimitKey(ORG))).toBe(0);
    expect(await w.world.store.get(chargeMarkerKey(charge, TASK_ID))).toBeUndefined();
  });

  it("names the system as who closed it", async () => {
    const { w } = await holdingSlot();
    merge(w);
    await w.tracking.sweep();
    expect(w.h.audit.find((event) => event.action === "task.closed")).toMatchObject({ actor: { type: "system", id: "merge-tracking" }, subject: { id: TASK_ID } });
  });

  it("a person's Close afterwards, or a merge seen twice, changes nothing", async () => {
    const { w } = await holdingSlot();
    merge(w);
    await w.tracking.sweep();
    await closeLoadedTask(w.h.deps, (await readTask(w.h.deps, TASK_ID))!, OWNER_ID);
    await w.tracking.sweep();
    expect(await count(w, orgLimitKey(ORG))).toBe(0);
    expect(w.h.audit.filter((event) => event.action === "task.closed")).toHaveLength(1);
  });

  it("gives back its machine and its machine slot too", async () => {
    const { w } = await holdingSlot();
    const workspaceId = "ws-1";
    const machine = await w.h.machines.start({ machineKey: workspaceId, companyId: ORG });
    await w.world.store.put({ item: { ...workspaceKey(ORG, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: ORG, orgId: ORG, ownerKey: "owner", projectName: "web", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1, machine: { machineId: machine.machineId, machineKey: workspaceId }, workspaceProject: "web", workspaceCreatedAt: "2026-11-09T10:00:00.000Z", createdAt: "2026-11-09T10:00:00.000Z", updatedAt: "2026-11-09T10:00:00.000Z" } });
    await w.world.store.put({ item: { pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE_COMPANY_POINTER", workspaceId, companyId: ORG } });
    w.h.deps.capacity = { limits: async () => ({ company: 5 }) };
    const marker = { workspaceId, operationId: "op", companyId: ORG, personId: OWNER_ID, vcpu: 2, state: "running" as const, grantedAt: 1, seenAt: 1, waitedSince: 1 };
    await w.world.store.transact([
      { kind: "put", item: markerDocument(marker) },
      { kind: "update", key: companySlotsKey(ORG), ops: [change.set("count", 1), change.set("vcpu", 2)] },
    ]);
    merge(w);
    await w.tracking.sweep();
    expect((await w.h.machines.health(machine.machineId)).state).toBe("terminated");
    expect(await w.world.store.get(slotMarkerKey(ORG, workspaceId))).toBeUndefined();
    expect(await count(w, companySlotsKey(ORG))).toBe(0);
  });

  it("stays open while its pull request is not merged", async () => {
    const { w } = await holdingSlot();
    await w.tracking.sweep();
    expect((await readTask(w.h.deps, TASK_ID))!.closedAt).toBeUndefined();
    expect(await count(w, orgLimitKey(ORG))).toBe(1);
  });

  it("is still merged when the close cannot be done: the person's Close remains", async () => {
    const { w } = await holdingSlot();
    // The store refuses the close's own commit (and nothing else).
    const real = w.h.deps.store;
    w.h.deps.store = new Proxy(real, { get: (target, key) => {
      const value = Reflect.get(target, key) as unknown;
      if (key !== "transact") return typeof value === "function" ? value.bind(target) as unknown : value;
      return async (items: Parameters<typeof real.transact>[0]) => {
        if (items.some((item) => item.kind === "update" && item.key.pk === taskKey(TASK_ID).pk && item.ops.some((op) => op.op === "set" && op.path[0] === "closedAt"))) throw new DocumentStoreError("unavailable", "the store is down");
        return real.transact(items);
      };
    } });
    merge(w);
    await w.tracking.sweep();
    w.h.deps.store = real;
    const task = (await readTask(w.h.deps, TASK_ID))!;
    expect(task.workflow?.stage).toBe("MERGED");
    expect(task.closedAt).toBeUndefined();
    expect(await count(w, orgLimitKey(ORG))).toBe(1);
    // The person's Close still works, and gives the slot back.
    await closeLoadedTask(w.h.deps, task, OWNER_ID);
    expect(await count(w, orgLimitKey(ORG))).toBe(0);
  });
});
