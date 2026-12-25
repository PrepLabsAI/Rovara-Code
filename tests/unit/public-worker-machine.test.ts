import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type OrgId, workspaceSessionKey } from "@agentx/contracts";
import { createSessionMachinesWorld, invocationFor, TABLE } from "../support/session-machines-world.js";
import { PUBLIC_POOL } from "../../packages/broker/src/core/public-compute.js";
import { readPublicPool, reservePublicMachine } from "../../packages/broker/src/core/public-pool.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { slotMarkerKey } from "../../packages/broker/src/core/machine-queue/ledger.js";
import { guardedBoot, sweepPublicMachines } from "../../packages/broker/src/aws/public-machines.js";
import { hostedMachineCapacity } from "../../packages/broker/src/core-host/machine-capacity.js";

const companyId: OrgId = "org_inv10000000000000001";
const startedAt = Date.parse("2026-12-01T04:00:00Z");
function setup() {
  vi.stubEnv("ROVARA_PUBLIC_RUNS", "on");
  const world = createSessionMachinesWorld({ startedAt });
  const { db, sessions } = world;
  const workspaceId = randomUUID();
  const activeOperationId = randomUUID();
  const dbInput = { tableName: TABLE, documentClient: db };
  db.set({ ...PUBLIC_POOL, enabled: true, revision: 0, version: 1, day: "2026-12-01", spentMs: {}, leases: [] });
  db.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE_COMPANY_POINTER", companyId });
  db.set({ ...workspaceKey(companyId, workspaceId), id: workspaceId, orgId: companyId, companyId, publicStart: "task", activeOperationId });
  const slot = { ...slotMarkerKey(companyId, workspaceId), companyId, workspaceId, vcpu: 2, entityType: "MACHINE_SLOT", state: "running" };
  db.set(slot);
  const machine = world.machinesFor(companyId);
  const start = () => machine.start({ companyId, machineKey: workspaceId });
  const read = () => readPublicPool(db.get(PUBLIC_POOL.pk, PUBLIC_POOL.sk));
  return { world, machine, db, sessions, dbInput, workspaceId, activeOperationId, slot, start, read };
}

describe("public worker lifecycle", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  it("rechecks the lease after signing and never posts a paused invocation", async () => {
    const { world, machine, db, workspaceId, activeOperationId, start, read } = setup();
    const { machineId } = await start();
    await world.settle();
    await machine.deliver(machineId, invocationFor(workspaceId, activeOperationId));
    expect(world.posts).toHaveLength(1);
    const racing = world.machinesFor(companyId, { sign: async (message) => {
      db.set({ ...read(), revision: 2, enabled: false });
      return world.sign(message);
    } });
    await expect(racing.deliver(machineId, invocationFor(workspaceId, activeOperationId))).rejects.toMatchObject({ code: "rejected" });
    expect(world.posts).toHaveLength(1);
    await expect(start()).rejects.toThrow();
    expect(world.executions).toHaveLength(1);
  });

  it("does not wake an inactive workspace on a retry", async () => {
    const { db, world, workspaceId, start } = setup();
    await start();
    await world.settle();
    const key = workspaceKey(companyId, workspaceId);
    db.set({ ...db.get(key.pk, key.sk)!, activeOperationId: null });
    await expect(start()).rejects.toThrow();
    expect(world.executions).toHaveLength(1);
  });

  it("rejects inconsistent machine slots before provisioning", async () => {
    const { world, db, slot, start, read } = setup();
    for (const bad of [{ vcpu: 1 }, { workspaceId: randomUUID() }, { state: "granted" }]) {
      db.set({ ...slot, ...bad });
      await expect(start()).rejects.toThrow();
      expect(read().leases).toHaveLength(0);
    }
    expect(world.executions).toHaveLength(0);
  });

  it("cannot abandon a recorded launch and cannot boot an unrecorded launch", async () => {
    const { db, sessions, dbInput, workspaceId, read } = setup();
    vi.spyOn(Date, "now").mockReturnValue(startedAt);
    const generation = 1;
    const identity = { companyId, workspaceId, generation };
    db.set(reservePublicMachine(read(), identity, startedAt));
    const row = { ...workspaceSessionKey(workspaceId), workspaceId, generation, state: "PROVISIONING", availabilityZone: "us-west-2a", subnetId: "subnet-0aaaaaaaaaaaaaaaa" };
    db.set({ ...row, executionArn: "arn:aws:states:us-east-1:111122223333:execution:provision:test" });
    await sessions.abandonPublicStart(identity);
    expect(await guardedBoot(dbInput, workspaceId, 1, "prepare", await sessions.get(workspaceId))).toContain("systemd-run");

    db.set(row);
    await expect(guardedBoot(dbInput, workspaceId, 1, "prepare", await sessions.get(workspaceId))).rejects.toThrow();
    const sweep = { now: startedAt + 6 * 60_000, confirmedAt: () => startedAt + 372_000, session: () => sessions.get(workspaceId),
      stop: vi.fn(), warn: vi.fn(), abandoned: () => sessions.abandonPublicStart(identity), gone: async () => true };
    await sweepPublicMachines(dbInput, sweep);
    expect((await sessions.get(workspaceId))?.state).toBe("FAILED");
    expect(read().leases).toHaveLength(1);
    await sweepPublicMachines(dbInput, sweep);
    expect(read().spentMs[companyId]).toBe(372_000);
  });

  it("refuses an explicit null install limit even with a valid release default", async () => {
    const capacity = hostedMachineCapacity({ get: async (key) => key.sk === "MACHINE_CAPACITY" ? { ...key, installVcpu: null } : undefined }, companyId, { ROVARA_MACHINE_INSTALL_VCPU: "8" });
    await expect(capacity.limits()).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });
});
