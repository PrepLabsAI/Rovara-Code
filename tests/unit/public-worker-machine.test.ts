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
function setup(publicRuns = true) {
  const world = createSessionMachinesWorld({ startedAt, publicRuns });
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

  it("starts nothing for a public company while the switch is off, in the session manager as in the boot guard", async () => {
    const { world, workspaceId, dbInput, sessions, start } = setup(false);
    await expect(start()).rejects.toThrow();
    expect(world.executions).toHaveLength(0);
    await expect(guardedBoot(dbInput, workspaceId, 1, "prepare", await sessions.get(workspaceId), false)).rejects.toThrow();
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
    expect(await guardedBoot(dbInput, workspaceId, 1, "prepare", await sessions.get(workspaceId), true)).toContain("systemd-run");

    db.set(row);
    await expect(guardedBoot(dbInput, workspaceId, 1, "prepare", await sessions.get(workspaceId), true)).rejects.toThrow();
    const sweep = { now: startedAt + 6 * 60_000, confirmedAt: () => startedAt + 372_000, session: () => sessions.get(workspaceId),
      publicRuns: true, stop: vi.fn(), warn: vi.fn(), slow: vi.fn(), abandoned: () => sessions.abandonPublicStart(identity), gone: async () => true };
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

  it("keeps today's fallback for an ordinary company: a null install limit means the release value, and none at all means no cap", async () => {
    const row = { get: async (key: { sk: string }) => key.sk === "MACHINE_CAPACITY" ? { ...key, installVcpu: null } : undefined };
    for (const id of ["org_aaaaaaaaaaaaaaaaaaaa", undefined]) {
      expect(await hostedMachineCapacity(row as never, id, { ROVARA_MACHINE_INSTALL_VCPU: "8" }).limits()).toEqual({ company: 20, installVcpu: 8 });
      expect(await hostedMachineCapacity(row as never, id, {}).limits()).toEqual({ company: 20 });
    }
    await expect(hostedMachineCapacity({ get: async (key) => key.sk === "MACHINE_CAPACITY" ? { ...key, installVcpu: "8" } : undefined }, "org_aaaaaaaaaaaaaaaaaaaa", {}).limits()).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });
});

describe("the boot guard never refuses an ordinary company", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  const ordinary = "org_aaaaaaaaaaaaaaaaaaaa";
  const ordinaryB = "org_bbbbbbbbbbbbbbbbbbbb";
  const meta = (workspaceId: string) => ({ pk: `WORKSPACE#${workspaceId}`, sk: "META" });
  const boot = (t: ReturnType<typeof setup>) => guardedBoot(t.dbInput, t.workspaceId, 1, "#!/bin/bash\nprepare", undefined, true);
  const withoutMeta = () => { const t = setup(); t.db.delete(`WORKSPACE#${t.workspaceId}`, "META"); return t; };

  it("boots an ordinary workspace whose record is missing, has no company, names two companies or has a broken pointer", async () => {
    const missing = withoutMeta();
    expect(await boot(missing)).toBe("#!/bin/bash\nprepare");
    const none = withoutMeta();
    none.db.set({ ...meta(none.workspaceId), id: none.workspaceId });
    expect(await boot(none)).toBe("#!/bin/bash\nprepare");
    const split = withoutMeta();
    split.db.set({ ...meta(split.workspaceId), id: split.workspaceId, companyId: ordinary, orgId: ordinaryB });
    expect(await boot(split)).toBe("#!/bin/bash\nprepare");
    const broken = withoutMeta();
    broken.db.set({ ...meta(broken.workspaceId), entityType: "WORKSPACE_COMPANY_POINTER", companyId: ordinary });
    expect(await boot(broken)).toBe("#!/bin/bash\nprepare");
  });
  it("boots an ordinary workspace on an install that has never had a public row, and when the record read fails once", async () => {
    const fresh = withoutMeta();
    fresh.db.delete(PUBLIC_POOL.pk, PUBLIC_POOL.sk);
    expect(await boot(fresh)).toBe("#!/bin/bash\nprepare");
    const blip = setup();
    blip.db.set({ ...meta(blip.workspaceId), id: blip.workspaceId, companyId: ordinary, orgId: ordinary });
    blip.db.injectFault({ command: "GetCommand", error: { name: "InternalServerError" } });
    expect(await boot(blip)).toBe("#!/bin/bash\nprepare");
  });
  it("still refuses a public workspace it can tell is public, whatever state its record is in", async () => {
    const lost = setup();
    lost.db.set(reservePublicMachine(lost.read(), { companyId, workspaceId: lost.workspaceId, generation: 1 }, startedAt));
    vi.spyOn(Date, "now").mockReturnValue(startedAt);
    lost.db.delete(`WORKSPACE#${lost.workspaceId}`, "META");
    await expect(boot(lost)).rejects.toThrow();
    const nameless = setup();
    nameless.db.set(reservePublicMachine(nameless.read(), { companyId, workspaceId: nameless.workspaceId, generation: 1 }, startedAt));
    nameless.db.set({ ...meta(nameless.workspaceId), id: nameless.workspaceId });
    await expect(boot(nameless)).rejects.toThrow();
    const unreadable = setup();
    unreadable.db.set(reservePublicMachine(unreadable.read(), { companyId, workspaceId: unreadable.workspaceId, generation: 1 }, startedAt));
    unreadable.db.injectFault({ command: "GetCommand", error: { name: "InternalServerError" } });
    await expect(boot(unreadable)).rejects.toThrow();
    for (const names of [{ companyId, orgId: ordinary }, { companyId: ordinary, orgId: companyId }]) {
      const mixed = withoutMeta();
      mixed.db.set({ ...meta(mixed.workspaceId), id: mixed.workspaceId, ...names });
      await expect(boot(mixed)).rejects.toThrow();
    }
  });
});
