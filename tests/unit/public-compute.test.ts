import { registerProject } from "../../packages/broker/src/core-host/app/projects.js";
import { startTask } from "../../packages/broker/src/core/task-flow/start.js";
import { startProjectSetupCheck } from "../../packages/broker/src/core/workspace/task-less-check.js";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type OrgId } from "@agentx/contracts";
import { createHarness, definition } from "../support/task-flow-harness.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { BINDING } from "../support/session-machines-world.js";
import { standardPicker } from "../support/machine-pick.js";
import { createHostedAdmission, createHostedLedger } from "../../packages/broker/src/core-host/hosted-modules.js";
import { hostedMachineCapacity } from "../../packages/broker/src/core-host/machine-capacity.js";
import { systemRunsGateOf } from "../../packages/broker/src/core-host/system-runs.js";
import { answerCompanyTaskCap, COMPANY_TASK_CAP_SOURCE, companyTaskReadersFromBroker } from "../../packages/broker/src/aws/company-task-cap-request.js";
import { SessionManager } from "../../packages/broker/src/aws/sessions.js";
import { guardedBoot, sweepPublicMachines } from "../../packages/broker/src/aws/public-machines.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { PUBLIC_POOL, publicProjectItems, publicStartItems, publicStartKey } from "../../packages/broker/src/core/public-compute.js";
import { publicDeadline, publicRoom, publicWarning, readPublicPool, reconcilePublicPool, reservePublicMachine, STOP_GRACE } from "../../packages/broker/src/core/public-pool.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { slotMarkerKey, releaseItems, takeItems, type SlotMarker } from "../../packages/broker/src/core/machine-queue/ledger.js";

const companyId: OrgId = "org_plg10000000000000000";
const company = (n: number) => `org_inv1${String(n).padStart(16, "0")}`;
const at = "2026-11-09T10:00:00.000Z";
const now = Date.parse(at);
const minute = 60_000;
const initial = () => readPublicPool({ ...PUBLIC_POOL, version: 1, enabled: true, revision: 0, day: at.slice(0, 10), spentMs: {}, leases: [] });
const machine = (cid = companyId) => ({ companyId: cid, workspaceId: randomUUID(), generation: 1 });
const project = { ...definition, repositories: [{ ...definition.repositories[0]!, url: "https://github.com/team/app.git" }] };

function funding(store: MemoryDocumentStore | ReturnType<typeof createHarness>["store"], hardCap?: () => Promise<number | undefined>, enabled = true) {
  const ledger = createHostedLedger({ store, metering: { async price() { return null; }, async record() { return { cost: null, source: "unknown" }; } }, now: () => new Date(now) });
  return createHostedAdmission({ store, ledger, settings: { taskCapMicros: 50_000_000, companyDayCapMicros: Number.MAX_SAFE_INTEGER }, now: () => new Date(now), runStopWired: true,
    publicRuns: enabled, ...(hardCap === undefined ? {} : { projectTaskCap: Object.assign(async () => undefined, { hardCap }) }) });
}

describe("public compute", () => {
  it("atomically pins one project and repository, permitting revisions of the same repository", async () => {
    const store = new MemoryDocumentStore();
    const race = await Promise.all([project, { ...project, name: "second" }].map((value) => store.transact(publicProjectItems(companyId, value))));
    expect(race.filter((item) => item.applied)).toHaveLength(1);
    const winner = race[0]!.applied ? project : { ...project, name: "second" };
    expect((await store.transact(publicProjectItems(companyId, winner))).applied).toBe(true);
    expect((await store.transact(publicProjectItems(companyId, { ...winner, repositories: [{ ...winner.repositories[0]!, url: "https://github.com/team/another" }] }))).applied).toBe(false);
    expect(() => publicProjectItems(companyId, { ...project, repositories: [...project.repositories, ...project.repositories] })).toThrow(/one project/);
  });

  it("accepts a first registration and its replay but reports a permanent limit on repository changes", async () => {
    const store = new MemoryDocumentStore();
    expect(await registerProject(store, companyId, project)).toMatchObject({ revision: 1, duplicate: false });
    expect(await registerProject(store, companyId, project)).toMatchObject({ revision: 1, duplicate: true });
    const other = { ...project, repositories: [{ ...project.repositories[0]!, url: "https://github.com/team/other.git" }] };
    await expect(registerProject(store, companyId, other)).rejects.toMatchObject({ code: "WORKSPACE_LIMIT" });
    await expect(registerProject(store, companyId, { ...project, name: "second" })).rejects.toMatchObject({ code: "WORKSPACE_LIMIT" });
    expect(await registerProject(store, companyId, { ...project, orchestratorInstructions: "Revised" })).toMatchObject({ revision: 2 });
  });

  it("refuses the unmetered adapter before accepting or counting a task or setup", async () => {
    const h = createHarness({ companyId });
    await h.store.put({ item: initial() });
    await h.registerProject(project);
    await h.store.transact(publicProjectItems(companyId, project));
    const request = { requestId: randomUUID(), project: project.name };
    await expect(h.flow.start(h.owner, { ...request, instructions: "Exercise the checks" })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    await expect(startProjectSetupCheck(h.deps, { ...request, startedBy: "developer" })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(await h.store.get(publicStartKey(companyId, "task", at))).toBeUndefined();
    expect(await h.store.get(publicStartKey(companyId, "setup", at))).toBeUndefined();
  });

  it("returns the same task to simultaneous queue retries taking the last daily start", async () => {
    const h = createHarness({ companyId, limits: { member: 1, organization: 12 } });
    h.deps.admission = funding(h.store, async () => undefined);
    await h.store.put({ item: initial() });
    await h.registerProject(project);
    await h.store.transact(publicProjectItems(companyId, project));
    const request = { requestId: randomUUID(), project: project.name, instructions: "Exercise the checks" };
    await h.flow.start(h.owner, { ...request, requestId: randomUUID() });
    await h.store.put({ item: { ...publicStartKey(companyId, "task", at), count: 4 } });
    const both = await Promise.all([h.flow.start(h.owner, request), h.flow.start(h.owner, request)]);
    expect(new Set(both.map((answer) => answer.task.taskId)).size).toBe(1);
    expect(both.filter((answer) => answer.duplicate)).toHaveLength(1);
    expect((await h.store.get(publicStartKey(companyId, "task", at)))?.count).toBe(5);
  });

  it("charges queue acceptance once including replays and closes the last setup place under contention", async () => {
    const h = createHarness({ companyId, limits: { member: 1, organization: 12 } });
    h.deps.admission = funding(h.store, async () => undefined);
    await h.store.put({ item: initial() });
    await h.registerProject(project);
    await h.store.transact(publicProjectItems(companyId, project));
    const request = () => ({ requestId: randomUUID(), project: project.name, instructions: "Exercise the checks" });
    const first = request();
    await h.flow.start(h.owner, first);
    for (let i = 1; i < 5; i++) expect((await h.flow.start(h.owner, request())).queued).toBeDefined();
    expect((await h.flow.start(h.owner, first)).duplicate).toBe(true);
    await expect(h.flow.start(h.owner, request())).rejects.toMatchObject({ code: "WORKSPACE_LIMIT" });
    expect((await h.store.get(publicStartKey(companyId, "task", at)))?.count).toBe(5);
    const outcomes = await Promise.all(Array.from({ length: 12 }, () => h.store.transact(publicStartItems(companyId, "setup", at))));
    expect(outcomes.filter((result) => result.applied)).toHaveLength(3);
    expect((await h.store.transact(publicStartItems(companyId, "setup", "2026-11-10T00:00:00.000Z"))).applied).toBe(true);
    await expect(h.flow.start({ ...h.owner, origin: "schedule" }, request())).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(systemRunsGateOf({ mode: "on" }, companyId).enabled()).toBe(false);
  });

  it("counts a manual wiki build as a task and refuses nightly builds", async () => {
    const h = createHarness({ companyId });
    h.deps.admission = funding(h.store, async () => undefined);
    await h.store.put({ item: initial() });
    await h.registerProject(project);
    await h.store.transact(publicProjectItems(companyId, project));
    const wikiBuild = { wire: { limits: { pages: 1, budgetCents: 100, wallClockMin: 10, pageReserveCents: 10 }, pins: [{ repo: project.repositories[0]!.name, commit: "a".repeat(40) }] }, itemsFor: () => [] };
    const ask = { requestId: randomUUID(), project: project.name, instructions: "Build the wiki" };
    await expect(startTask(h.deps, { ...h.owner, origin: "nightly" }, ask, { wikiBuild })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await startTask(h.deps, h.owner, ask, { wikiBuild });
    expect((await h.store.get(publicStartKey(companyId, "task", at)))?.count).toBe(1);
  });

  it("delivers a funded setup once and verifies its funding again on the way to the worker", async () => {
    const h = createHarness({ companyId, machines: { startingChecks: 0 }, extra: () => ({ capacity: { limits: async () => ({ company: 1, installVcpu: 8 }) } }) });
    const proof = vi.fn(async () => undefined);
    h.deps.admission = funding(h.store, proof);
    await h.store.put({ item: initial() });
    await h.registerProject(project);
    await h.store.transact(publicProjectItems(companyId, project));
    const input = { requestId: randomUUID(), project: project.name, startedBy: "developer" };
    const { workspaceId } = await startProjectSetupCheck(h.deps, input);
    expect(await startProjectSetupCheck(h.deps, input)).toEqual({ workspaceId, duplicate: true });
    expect((await h.store.get(publicStartKey(companyId, "setup", at)))?.count).toBe(1);
    expect(await h.flow.dispatchOnce()).toMatchObject({ delivered: 1 });
    expect(proof).toHaveBeenCalledWith(companyId, project.name, `workspace:${workspaceId}`);
  });

  it("waits for the previous setup host to be gone before granting another job", async () => {
    const h = createHarness({ companyId, machines: { startingChecks: 0 }, extra: () => ({ capacity: { limits: async () => ({ company: 1, installVcpu: 8 }) } }) });
    h.deps.admission = funding(h.store, async () => undefined);
    const setup = machine();
    const pool = reservePublicMachine(initial(), setup, now);
    await h.store.put({ item: pool });
    await h.registerProject(project);
    await h.store.transact(publicProjectItems(companyId, project));
    await h.flow.start(h.owner, { requestId: randomUUID(), project: project.name, instructions: "Exercise the checks" });
    expect(await h.flow.dispatchOnce()).toMatchObject({ queued: 1, delivered: 0 });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ granted: 0 });
    await h.store.put({ item: reconcilePublicPool(pool, new Set([setup.workspaceId]), now + minute) });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ granted: 1 });
    expect(await h.flow.dispatchOnce()).toMatchObject({ delivered: 1 });
  });

  it("refuses an unfunded retry before starting a worker, including after acceptance", async () => {
    const h = createHarness({ companyId, machines: { startingChecks: 0 }, extra: () => ({ capacity: { limits: async () => ({ company: 1, installVcpu: 8 }) } }) });
    let funded = true;
    h.deps.admission = funding(h.store, async () => { if (!funded) throw new Error("unknown"); return undefined; });
    await h.store.put({ item: initial() });
    await h.registerProject(project);
    await h.store.transact(publicProjectItems(companyId, project));
    await h.flow.start(h.owner, { requestId: randomUUID(), project: project.name, instructions: "Exercise the checks" });
    funded = false;
    const start = vi.spyOn(h.machines, "start");
    expect(await h.flow.dispatchOnce()).toMatchObject({ delivered: 0, failed: 1 });
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses emergency-drain overrides, keeps the pilot reserve and protects all five slots", async () => {
    const store = new MemoryDocumentStore();
    await store.put({ item: { pk: "SETTINGS", sk: "MACHINE_CAPACITY", installVcpu: 10, drain: true } });
    expect(await hostedMachineCapacity(store, companyId).limits()).toEqual({ company: 1, installVcpu: 8 });
    const marker = (cid: string): SlotMarker => ({ companyId: cid, operationId: randomUUID(), workspaceId: randomUUID(), personId: "person", vcpu: 2, state: "running", grantedAt: now, seenAt: now, waitedSince: now });
    const take = (m: SlotMarker) => store.transact(takeItems({ companyId: m.companyId, marker: m, companyCap: 20, install: undefined }, { fast: true, unlimited: true }));
    const first = marker(companyId);
    expect((await take(first)).applied).toBe(true);
    expect((await take(marker(companyId))).applied).toBe(false);
    const results = await Promise.all(Array.from({ length: 12 }, (_, n) => take(marker(company(n)))));
    expect(results.filter((result) => result.applied)).toHaveLength(4);
    expect((await store.transact(releaseItems(first))).applied).toBe(true);
    expect((await store.transact(releaseItems(first))).applied).toBe(false);
    expect((await take(marker(companyId))).applied).toBe(true);
  });

  it("refuses a missing or malformed meter, held replay after pause, automation, old helper and stale money", async () => {
    const store = new MemoryDocumentStore();
    const request = { companyId, projectName: "web", action: "model.call", idempotencyKey: "run", ownKey: true as const };
    const admission = funding(store, async () => undefined);
    expect((await admission.admit(request)).allowed).toBe(false);
    await store.put({ item: { ...initial(), revision: -1 } });
    expect((await admission.admit(request)).allowed).toBe(false);
    await store.put({ item: initial() });
    expect((await funding(store).admit(request)).allowed).toBe(false);
    expect((await funding(store, async () => undefined, false).admit(request)).allowed).toBe(false);
    expect((await admission.admit({ ...request, action: "automation.run" })).allowed).toBe(false);
    expect((await admission.admit(request)).allowed).toBe(true);
    await store.put({ item: { ...initial(), enabled: false } });
    expect((await admission.admit(request)).allowed).toBe(false);
    const reply = (body: unknown) => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify(body) })) });
    const answer = { state: "known", capMicros: null, defaultMicros: null };
    const send = vi.fn().mockResolvedValueOnce(reply(answer)).mockResolvedValueOnce(reply({ ...answer, publicFunding: true })).mockResolvedValueOnce(reply({ state: "unknown", reason: "read_failed" }));
    const readers = companyTaskReadersFromBroker({ BROKER_MODEL_ACCESS_FUNCTION_NAME: "broker", ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example.test" }, {}, () => undefined, { client: { send } as never })!;
    await expect(readers.cap(companyId, "web", "task")).rejects.toThrow();
    await expect(readers.cap(companyId, "web", "task")).resolves.toBeUndefined();
    await expect(readers.cap(companyId, "web", "task")).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("authenticates a task-less setup solely against its committed workspace and fresh gateway proof", async () => {
    const store = new MemoryDocumentStore();
    const id = randomUUID();
    const event = { source: COMPANY_TASK_CAP_SOURCE, companyId, project: "web", taskId: `workspace:${id}` };
    const deps = { store: async () => store, figures: () => async () => ({ capMicros: undefined, defaultMicros: undefined, publicFunding: true as const }) };
    expect((await answerCompanyTaskCap(event, deps)).state).toBe("unknown");
    await store.put({ item: { ...workspaceKey(companyId, id), id, companyId, orgId: companyId, projectName: "web", publicStart: "setup", activeOperationId: "check" } });
    expect(await answerCompanyTaskCap(event, deps)).toMatchObject({ state: "known", publicFunding: true });
    expect((await answerCompanyTaskCap({ ...event, project: "other" }, deps)).state).toBe("unknown");
  });
});

describe("public machine holds", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
  it("accounts for partial use, whole-day holds, 80%, midnight, missing data and stale generations", () => {
    const m = machine();
    const row = reservePublicMachine(initial(), m, now);
    expect(publicDeadline(row, m, now)).toBe(now + 55 * minute);
    expect(() => publicDeadline(row, { ...m, generation: 2 }, now)).toThrow();
    expect(() => publicDeadline(row, m, now + 55 * minute)).toThrow();
    expect(publicWarning(row, now + 47 * minute)).toBe(false);
    expect(publicWarning(row, now + 48 * minute)).toBe(true);
    expect(() => reservePublicMachine(row, machine(), now)).toThrow();
    const nextDay = now + 86_400_000;
    expect(() => reservePublicMachine(row, machine(), nextDay)).toThrow();
    const ended = reconcilePublicPool(row, new Set([m.workspaceId]), now + 7 * minute);
    expect(publicRoom(ended, companyId, now + 7 * minute)).toBe(53 * minute);
    expect(publicRoom(ended, companyId, nextDay)).toBe(60 * minute);
    const used = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [company(n), 60 * minute]));
    expect(() => reservePublicMachine({ ...ended, spentMs: used }, machine(), now)).toThrow();
    expect(() => readPublicPool({ ...ended, spentMs: { ...used, [companyId]: 1 } })).toThrow();
    expect(() => readPublicPool({ ...row, leases: [...row.leases, ...row.leases] })).toThrow();
    const nearMidnight = Date.parse("2026-11-09T23:50:00Z");
    expect(publicDeadline(reservePublicMachine(initial(), m, nearMidnight), m, nearMidnight)).toBe(nearMidnight + 5 * minute);
  });

  it("starts the stop five minutes before the end of a hold", () => {
    const m = machine();
    const row = reservePublicMachine(initial(), m, now);
    expect(row.leases[0]!.until - publicDeadline(row, m, now)).toBe(5 * minute);
  });

  describe("a slow machine stop", () => {
    const hold = () => {
      vi.stubEnv("ROVARA_PUBLIC_RUNS", "on");
      const client = new FakeDynamoDb();
      const m = machine();
      const row = reservePublicMachine(initial(), m, now);
      client.set(row);
      const pool = () => readPublicPool(client.get(PUBLIC_POOL.pk, PUBLIC_POOL.sk));
      const sweepAt = (at: number, state: "PROVISIONING" | "READY" | "STOPPING" | "DELETING" | "STOPPED" | "FAILED", gone = false) => {
        const provisioning = state === "PROVISIONING" ? { executionArn: "arn", instanceId: "i-0123456789abcdef0" } : {};
        const input = { now: at, session: async () => ({ workspaceId: m.workspaceId, generation: 1, state, ...provisioning }), stop: vi.fn(), gone: async () => gone, warn: vi.fn(), slow: vi.fn(), abandoned: vi.fn() };
        return { input, run: () => sweepPublicMachines({ documentClient: client, tableName: "state" }, input) };
      };
      return { m, until: row.leases[0]!.until, pool, sweepAt };
    };
    it("alarms and keeps the pool open while the session is stopping, then pauses after the grace period", async () => {
      const { until, pool, sweepAt } = hold();
      const before = pool().revision;
      const early = sweepAt(until - 4 * minute, "STOPPING");
      await early.run();
      expect(early.input.slow).not.toHaveBeenCalled();
      for (const state of ["STOPPING", "DELETING"] as const) {
        const late = sweepAt(until + minute, state);
        await late.run();
        expect(late.input.slow).toHaveBeenCalledTimes(1);
        expect(pool()).toMatchObject({ enabled: true, revision: before });
        expect(pool().leases).toHaveLength(1);
      }
      const stuck = sweepAt(until + STOP_GRACE + minute, "STOPPING");
      await expect(stuck.run()).rejects.toThrow();
      expect(pool()).toMatchObject({ enabled: false });
      expect(pool().leases).toHaveLength(1);
    });
    it("still pauses at once when the overdue session is not stopping, and keeps counting a machine that is still there", async () => {
      for (const state of ["READY"] as const) {
        const { until, pool, sweepAt } = hold();
        const overdue = sweepAt(until + minute, state);
        await expect(overdue.run()).rejects.toThrow();
        expect(pool()).toMatchObject({ enabled: false });
        expect(pool().leases).toHaveLength(1);
        expect(overdue.input.slow).not.toHaveBeenCalled();
      }
    });
    it.each(["PROVISIONING", "STOPPED", "FAILED"] as const)("gives a %s session whose machine is ending the same grace, never more", async (state) => {
      const { until, pool, sweepAt } = hold();
      const late = sweepAt(until + minute, state);
      await late.run();
      expect(late.input.slow).toHaveBeenCalledTimes(1);
      if (state === "PROVISIONING") expect(late.input.stop).toHaveBeenCalledTimes(1);
      expect(pool()).toMatchObject({ enabled: true });
      expect(pool().leases).toHaveLength(1);
      await expect(sweepAt(until + STOP_GRACE, state).run()).rejects.toThrow();
      expect(pool()).toMatchObject({ enabled: false });
      expect(pool().leases).toHaveLength(1);
    });
    it("one overdue machine holds new public starts, never another company's running machine", () => {
      const first = machine();
      const second = machine(company(7));
      const row = reservePublicMachine(reservePublicMachine(initial(), first, now), second, now + 20 * minute);
      const late = now + 61 * minute;
      expect(publicDeadline(row, second, late)).toBe(now + 75 * minute);
      expect(() => publicDeadline(row, first, late)).toThrow();
      expect(() => publicDeadline({ ...row, enabled: false }, second, late)).toThrow();
      expect(() => reservePublicMachine(row, machine(company(8)), late)).toThrow();
      expect(() => reservePublicMachine(row, second, late)).toThrow();
    });
    it("charges only the hold and frees it once the machine is confirmed gone; public starts stay refused while it is overdue", async () => {
      const { m, until, pool, sweepAt } = hold();
      expect(() => reservePublicMachine(pool(), machine(company(7)), until + minute)).toThrow();
      const done = sweepAt(until + 2 * minute, "STOPPED", true);
      await done.run();
      expect(done.input.slow).not.toHaveBeenCalled();
      expect(pool().leases).toHaveLength(0);
      expect(pool().spentMs[m.companyId]).toBe(until - now);
    });
  });

  describe("one failed read of the public row", () => {
    it("does not page when it succeeds the second time, and pages when the read keeps failing", async () => {
      const client = new FakeDynamoDb();
      const db = { documentClient: client, tableName: "state" };
      const sweep = { now, session: async () => undefined, stop: vi.fn(), gone: vi.fn(), warn: vi.fn(), slow: vi.fn(), abandoned: vi.fn() };
      client.injectFault({ command: "GetCommand", error: { name: "InternalServerError" } });
      await expect(sweepPublicMachines(db, sweep)).resolves.toBeUndefined();
      client.injectFault({ command: "GetCommand", error: { name: "InternalServerError" }, times: 2 });
      await expect(sweepPublicMachines(db, sweep)).rejects.toThrow();
    });
  });

  it("pauses new work and retains the full hold on uncertain recovery", async () => {
    vi.stubEnv("ROVARA_PUBLIC_RUNS", "on");
    const client = new FakeDynamoDb();
    const db = { documentClient: client, tableName: "state" };
    const sweep = { now, session: async () => undefined, stop: vi.fn(), gone: vi.fn(), warn: vi.fn(), slow: vi.fn(), abandoned: vi.fn() };
    await expect(sweepPublicMachines(db, sweep)).rejects.toThrow();
    const row = reservePublicMachine(initial(), machine(), now);
    client.set(row);
    await expect(sweepPublicMachines(db, sweep)).rejects.toThrow();
    expect(client.get(PUBLIC_POOL.pk, PUBLIC_POOL.sk)).toMatchObject({ leases: row.leases, enabled: false, revision: row.revision + 1 });
    expect(sweep.gone).not.toHaveBeenCalled();
  });

  it("commits a single hold with the session, refuses legacy retries and keeps it until confirmed gone", async () => {
    vi.stubEnv("ROVARA_PUBLIC_RUNS", "on");
    vi.useFakeTimers({ now });
    const client = new FakeDynamoDb();
    const db = { documentClient: client, tableName: "state" };
    const start = vi.fn(async () => "arn:aws:states:us-east-1:111122223333:execution:provision:test");
    const sessions = new SessionManager({ ...db, executions: { provisionerArn: "provision", deleterArn: "delete", start }, pickMachine: standardPicker });
    const { workspaceId } = machine();
    const item = { ...workspaceKey(companyId, workspaceId), id: workspaceId, companyId, orgId: companyId, projectName: "web", publicStart: "setup", activeOperationId: randomUUID() };
    client.set(initial());
    client.set(item);
    client.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE_COMPANY_POINTER", companyId });
    const input = { workspaceId, binding: BINDING, admittedPublicCompany: companyId };
    await expect(sessions.ensureSession({ workspaceId, binding: BINDING })).rejects.toThrow();
    await expect(sessions.ensureSession(input)).rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
    client.set({ ...slotMarkerKey(companyId, workspaceId), companyId, workspaceId, vcpu: 2, entityType: "MACHINE_SLOT", state: "running" });
    await sessions.ensureSession(input);
    await sessions.ensureSession(input);
    expect(start).toHaveBeenCalledTimes(1);
    const pool = () => readPublicPool(client.get(PUBLIC_POOL.pk, PUBLIC_POOL.sk));
    expect(pool().leases).toHaveLength(1);
    expect(await guardedBoot(db, workspaceId, 1, "#!/bin/bash\nprepare", await sessions.get(workspaceId))).toContain("systemd-run");
    await expect(guardedBoot(db, workspaceId, 2, "prepare", await sessions.get(workspaceId))).rejects.toThrow();
    const stop = vi.fn(async () => undefined);
    const sweep = { now: now + 4 * minute, session: async () => ({ workspaceId, generation: 1, state: "READY" as const }), stop, gone: async () => false, warn: vi.fn(), slow: vi.fn(), abandoned: vi.fn() };
    vi.stubEnv("ROVARA_PUBLIC_RUNS", "off");
    await sweepPublicMachines(db, sweep);
    expect(stop).toHaveBeenCalledTimes(1);
    await sessions.markFailed(workspaceId, 1, "did not start");
    await sweepPublicMachines(db, { ...sweep, session: () => sessions.get(workspaceId) });
    expect(pool().leases).toHaveLength(1);
    await sweepPublicMachines(db, { ...sweep, session: () => sessions.get(workspaceId), gone: async () => true });
    expect(pool().leases).toHaveLength(0);
    expect(pool().spentMs[companyId]).toBe(4 * minute);
  });
});
