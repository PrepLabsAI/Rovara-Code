// Batch CAPACITY (beta 12-12): what the install does when EC2 has no machine to give. A quota or capacity refusal is a shortage, never a failed try: no new generation is started for a while, the run goes back in line at its
// own place, and the task says it waits for a machine.
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { MachineError, STATUS_LINES, machineLineWords, machineShortageOf, type Ec2RuntimeBinding } from "@agentx/contracts";
import { hostedMachineCapacity } from "../../packages/broker/src/core-host/machine-capacity.js";
import { createSessionStepsHandler } from "../../packages/broker/src/aws/session-steps.js";
import { SHORTAGE_HOLD_MS, SessionManager } from "../../packages/broker/src/aws/sessions.js";
import { SHORTAGE_WORDS } from "../../packages/broker/src/aws/worker-machines/session-worker-machines.js";
import { setMachineChoice } from "../../packages/broker/src/core/test-env/machine-size.js";
import { standingFactsOf, stateOf } from "../../packages/broker/src/core/task-view/index.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { DISPATCH_ATTEMPTS_MAX, DISPATCH_EXHAUSTED_ERROR } from "../../packages/broker/src/core/task-flow/dispatch.js";
import { readOperation } from "../../packages/broker/src/core/task-flow/results.js";
import { INSTALL_SLOTS_KEY, NO_MACHINE_IN_TIME, companySlotsKey, neverGotMachine, slotMarkerKey, waitRowKey } from "../../packages/broker/src/core/machine-queue/ledger.js";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { standardPicker } from "../support/machine-pick.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { COMPANY_A, createSessionMachinesWorld } from "../support/session-machines-world.js";

const PROVISIONER = "arn:aws:states:us-east-1:111122223333:stateMachine:provisioner";
const DELETER = "arn:aws:states:us-east-1:111122223333:stateMachine:deleter";
const binding: Ec2RuntimeBinding = {
  deploymentMode: "ec2-ebs", launchTemplateId: "lt-0123456789abcdef0", volumeSizeGiB: 20, volumeType: "gp3",
  subnets: [{ availabilityZone: "us-east-1a", subnetId: "subnet-0aaaaaaaaaaaaaaaa" }],
};
const VCPU_REFUSAL = "Ec2.Ec2Exception: {\"errorMessage\":\"VcpuLimitExceeded: You have requested more vCPU capacity than your current vCPU limit of 32 allows\"}";

function sessionWorld() {
  const db = new FakeDynamoDb();
  const clock = { now: Date.parse("2026-12-12T10:00:00.000Z") };
  const start = vi.fn(async ({ stateMachineArn, name }: { stateMachineArn: string; name: string; input: string }) => `${stateMachineArn.replace(":stateMachine:", ":execution:")}:${name}`);
  const sessions = new SessionManager({ documentClient: db, tableName: "state", executions: { provisionerArn: PROVISIONER, deleterArn: DELETER, start }, now: () => new Date(clock.now), chooseSubnet: (s) => s[0]!, pickMachine: standardPicker });
  return { db, sessions, start, clock, workspaceId: randomUUID() };
}

describe("an EC2 refusal is a shortage", () => {
  it("reads the quota and capacity codes from the provisioner's failure text, and nothing else", () => {
    expect(machineShortageOf(VCPU_REFUSAL)).toBe("quota");
    expect(machineShortageOf("InstanceLimitExceeded")).toBe("quota");
    expect(machineShortageOf("MaxSpotInstanceCountExceeded")).toBe("quota");
    expect(machineShortageOf("Ec2.Ec2Exception: InsufficientInstanceCapacity: we do not have capacity")).toBe("capacity");
    expect(machineShortageOf("worker boot failed: the disk did not appear")).toBeUndefined();
    expect(machineShortageOf("Unsupported: the type is not offered in this zone")).toBeUndefined();
  });

  it("records the kind and the time on the FAILED session, and starts no new generation (no new RunInstances) while the hold lasts", async () => {
    const { sessions, start, clock, workspaceId } = sessionWorld();
    await sessions.ensureSession({ workspaceId, binding });
    expect(start).toHaveBeenCalledTimes(1);
    await sessions.markFailed(workspaceId, 1, VCPU_REFUSAL);
    expect(await sessions.get(workspaceId)).toMatchObject({ state: "FAILED", failureKind: "quota", failedAt: "2026-12-12T10:00:00.000Z" });
    // The dispatch tries again every 15 seconds: each answer is the shortage, and nothing is started.
    for (let tries = 0; tries < 6; tries += 1) {
      clock.now += 15_000;
      expect(await sessions.ensureSession({ workspaceId, binding })).toMatchObject({ ready: false, generation: 1, state: "FAILED", shortage: "quota" });
    }
    expect(start).toHaveBeenCalledTimes(1);
    expect((await sessions.get(workspaceId))?.generation).toBe(1);
    // When the hold has passed, ONE new generation tries again, and the old mark is gone.
    clock.now += SHORTAGE_HOLD_MS;
    expect(await sessions.ensureSession({ workspaceId, binding })).toMatchObject({ ready: false, generation: 2, state: "PROVISIONING" });
    expect(start).toHaveBeenCalledTimes(2);
    const next = await sessions.get(workspaceId);
    expect(next?.failureKind).toBeUndefined();
    expect(next?.failedAt).toBeUndefined();
  });

  it("a capacity refusal is held the same way, and any other failure starts the next generation at once as before", async () => {
    const capacity = sessionWorld();
    await capacity.sessions.ensureSession({ workspaceId: capacity.workspaceId, binding });
    await capacity.sessions.markFailed(capacity.workspaceId, 1, "InsufficientInstanceCapacity");
    expect(await capacity.sessions.ensureSession({ workspaceId: capacity.workspaceId, binding })).toMatchObject({ shortage: "capacity" });
    const other = sessionWorld();
    await other.sessions.ensureSession({ workspaceId: other.workspaceId, binding });
    await other.sessions.markFailed(other.workspaceId, 1, "worker boot failed: the disk did not appear");
    expect(await other.sessions.ensureSession({ workspaceId: other.workspaceId, binding })).toMatchObject({ generation: 2, state: "PROVISIONING" });
  });

  it("a parked record (the legacy dispatcher's) still starts the next generation, which fails its operation as before", async () => {
    const { sessions, db, workspaceId } = sessionWorld();
    await sessions.ensureSession({ workspaceId, binding });
    await sessions.markFailed(workspaceId, 1, VCPU_REFUSAL);
    const outboxId = randomUUID();
    db.set({ pk: `OUTBOX#${outboxId}`, sk: "OUTBOX", id: outboxId, entityType: "OUTBOX", status: "QUEUED", workspaceId });
    expect(await sessions.ensureSession({ workspaceId, binding, waitingOutboxId: outboxId })).toMatchObject({ generation: 2, state: "PROVISIONING" });
  });
});

describe("a blank volume of a machine that never booted", () => {
  const settings = async () => ({ workerImage: `111122223333.dkr.ecr.us-east-1.amazonaws.com/agentx-worker-production@sha256:${"a".repeat(64)}`, modelProvider: "amazon-bedrock", modelId: "m", promptCacheRetention: "long" as const });
  const launch = async (sessions: SessionManager, workspaceId: string, generation: number, expectNewVolume: boolean): Promise<string> => {
    const handler = createSessionStepsHandler({
      sessions, workerSettings: settings, invokePublicKey: async () => `MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE${"A".repeat(88)}`, bootScript: () => "#!/bin/bash\n",
      controlPlaneUrl: "https://control.example.invalid", logGroupName: "/test/worker", ping: async () => ({ status: "Healthy" }),
    });
    const result = await handler({ action: "launchConfiguration", workspaceId, generation, volumeId: "vol-0123456789abcdef0", expectNewVolume }) as { userData: string };
    return gunzipSync(Buffer.from(result.userData, "base64")).toString("utf8");
  };

  it("may be formatted by the next generation of a session that never reached READY (generation 1 made the volume, RunInstances was refused)", async () => {
    const { sessions, workspaceId } = sessionWorld();
    await sessions.ensureSession({ workspaceId, binding });
    await sessions.markVolume(workspaceId, 1, "vol-0123456789abcdef0");
    await sessions.markFailed(workspaceId, 1, VCPU_REFUSAL);
    expect((await sessions.get(workspaceId))?.firstReadyAt).toBeUndefined();
    // The state machine's own flag is false for a generation that did not create the volume; the session says it never held a workspace.
    expect(await launch(sessions, workspaceId, 2, false)).toContain("export AGENTX_EXPECT_NEW_VOLUME='true'");
  });

  it("is still refused (never formatted) once the session was READY, whatever generation comes next, and the first READY time is kept", async () => {
    const { sessions, workspaceId, clock } = sessionWorld();
    await sessions.ensureSession({ workspaceId, binding });
    await sessions.markVolume(workspaceId, 1, "vol-0123456789abcdef0");
    await sessions.markInstance(workspaceId, 1, "i-0123456789abcdef0", "10.42.128.10");
    await sessions.markReady(workspaceId, 1);
    const first = (await sessions.get(workspaceId))?.firstReadyAt;
    expect(first).toBe("2026-12-12T10:00:00.000Z");
    expect(await launch(sessions, workspaceId, 2, false)).toContain("export AGENTX_EXPECT_NEW_VOLUME='false'");
    // The instance is lost, a second generation starts and becomes READY: the first READY time stays, the current one moves.
    clock.now += 3_600_000;
    expect(await sessions.markLost({ workspaceId, generation: 1, instanceId: "i-0123456789abcdef0" })).toBe(true);
    await sessions.ensureSession({ workspaceId, binding });
    await sessions.markInstance(workspaceId, 2, "i-0fedcba9876543210", "10.42.128.11");
    await sessions.markReady(workspaceId, 2);
    expect(await sessions.get(workspaceId)).toMatchObject({ firstReadyAt: first, readyAt: "2026-12-12T11:00:00.000Z" });
  });

  it("keeps the state machine's own flag when it created the volume (generation 1)", async () => {
    const { sessions, workspaceId } = sessionWorld();
    await sessions.ensureSession({ workspaceId, binding });
    expect(await launch(sessions, workspaceId, 1, true)).toContain("export AGENTX_EXPECT_NEW_VOLUME='true'");
  });

  it("is still refused for a session READY before the first READY time was recorded (it has only lastActivityAt)", async () => {
    const { db, sessions, workspaceId } = sessionWorld();
    await sessions.ensureSession({ workspaceId, binding });
    await sessions.markVolume(workspaceId, 1, "vol-0123456789abcdef0");
    await sessions.markInstance(workspaceId, 1, "i-0123456789abcdef0", "10.42.128.10");
    await sessions.markReady(workspaceId, 1);
    // The row as the code before this release left it: READY once, with no firstReadyAt.
    for (const item of db.items.values()) if (item["workspaceId"] === workspaceId) delete item["firstReadyAt"];
    expect(await sessions.markLost({ workspaceId, generation: 1, instanceId: "i-0123456789abcdef0" })).toBe(true);
    await sessions.ensureSession({ workspaceId, binding });
    const second = await sessions.get(workspaceId);
    expect(second).toMatchObject({ state: "PROVISIONING", generation: 2, lastActivityAt: "2026-12-12T10:00:00.000Z" });
    expect(second?.firstReadyAt).toBeUndefined();
    expect(await launch(sessions, workspaceId, 2, false)).toContain("export AGENTX_EXPECT_NEW_VOLUME='false'");
  });

  it("may be formatted again once the session's volume was released and a new one made, though the old volume was READY", async () => {
    const { sessions, workspaceId, clock } = sessionWorld();
    await sessions.ensureSession({ workspaceId, binding });
    await sessions.markVolume(workspaceId, 1, "vol-0123456789abcdef0");
    await sessions.markInstance(workspaceId, 1, "i-0123456789abcdef0", "10.42.128.10");
    await sessions.markReady(workspaceId, 1);
    // Released for an open workspace (a task parked on a person): the next start makes a new, blank volume.
    await sessions.releaseForResume(workspaceId);
    await sessions.markDeleted(workspaceId);
    await sessions.ensureSession({ workspaceId, binding });
    const second = await sessions.get(workspaceId);
    expect(second).toMatchObject({ state: "PROVISIONING", generation: 2 });
    expect(second?.firstReadyAt).toBeUndefined();
    expect(second?.lastActivityAt).toBeUndefined();
    // Generation 2 makes the new volume and EC2 refuses its machine; generation 3 does not make the volume, and may format it.
    await sessions.markVolume(workspaceId, 2, "vol-0fedcba9876543210");
    await sessions.markFailed(workspaceId, 2, VCPU_REFUSAL);
    clock.now += SHORTAGE_HOLD_MS;
    await sessions.ensureSession({ workspaceId, binding });
    expect(await launch(sessions, workspaceId, 3, false)).toContain("export AGENTX_EXPECT_NEW_VOLUME='true'");
  });
});

describe("the machine adapter and the core", () => {
  it("answers a held shortage as the port's shortage, in fixed words", async () => {
    const world = createSessionMachinesWorld();
    const workspaceId = world.workspace(COMPANY_A);
    const sessions = Object.assign(Object.create(world.sessions) as typeof world.sessions, {
      ensureSession: async () => ({ ready: false as const, generation: 1, state: "FAILED" as const, shortage: "quota" as const }),
    });
    const machines = world.machinesFor(COMPANY_A, { sessions });
    const refused = await machines.start({ machineKey: workspaceId, companyId: COMPANY_A }).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(MachineError);
    expect(refused).toMatchObject({ code: "unavailable", shortage: "quota", message: SHORTAGE_WORDS.quota });
    expect(world.executions).toHaveLength(0);
  });
});

function lineWorld(company = 5, installVcpu?: number) {
  const lines: Array<Record<string, unknown>> = [];
  const h = createHarness({
    machines: { startingChecks: 0 }, limits: { member: 50, organization: 100 },
    extra: () => ({ capacity: { limits: async () => ({ company, ...(installVcpu === undefined ? {} : { installVcpu }) }) }, log: (line: Record<string, unknown>) => { lines.push(line); } }),
  });
  return { h, lines };
}
async function begin(h: Harness, text: string) {
  const result = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: text });
  const view = await h.flow.get(h.owner, result.task.taskId);
  return { taskId: result.task.taskId, workspaceId: result.task.workspaceId, prepareId: view.operations[0]!.id };
}

describe("a task whose machine EC2 could not give", () => {
  it("goes back in line, logs one shortage event with its kind, and the task says it waits for a machine and its place", async () => {
    const { h, lines } = lineWorld();
    await h.registerProject();
    const first = await begin(h, "first");
    h.clock.advance(5);
    const second = await begin(h, "second");
    h.machines.start = async () => { throw new MachineError("unavailable", SHORTAGE_WORDS.quota, "quota"); };
    // One at a time, a few seconds apart, as the dispatch really sees them (a tie in the line is broken by operation id).
    expect(await h.flow.dispatchOnce({ maxMessages: 1 })).toMatchObject({ queued: 1, failed: 0, retried: 0 });
    h.clock.advance(5);
    expect(await h.flow.dispatchOnce({ maxMessages: 1 })).toMatchObject({ queued: 1, failed: 0, retried: 0 });
    expect(await h.store.get(waitRowKey(h.deps.companyId, first.prepareId))).toMatchObject({ reason: "AWS_CAPACITY" });
    expect(lines.filter((line) => line["event"] === "machine_queue.shortage")).toMatchObject([{ kind: "quota" }]);
    const stateOfTask = async (taskId: string) => stateOf(await standingFactsOf(h.deps, (await readTask(h.deps, taskId))!));
    const firstState = await stateOfTask(first.taskId);
    expect(firstState).toMatchObject({ pill: "waiting", status: { reason: machineLineWords(1) } });
    // The second is behind it in the same line; a task that is not in line says nothing of a machine.
    expect((await stateOfTask(second.taskId)).status.reason).toBe(machineLineWords(2));
  });
});

describe("what a machine weighs against the install's vCPU room", () => {
  const choose = (h: Harness, rowId: string) => setMachineChoice({ store: h.store, now: () => h.clock.now }, { orgId: h.deps.companyId, project: "payments", rowId });

  it("is the vCPUs of the size the project's pick gives, not a fixed two", async () => {
    const { h } = lineWorld(5, 100);
    await h.registerProject();
    await choose(h, "x86_64-8-32");
    const task = await begin(h, "big");
    expect(await h.flow.dispatchOnce()).toMatchObject({ delivered: 1 });
    expect((await h.store.get(slotMarkerKey(h.deps.companyId, task.workspaceId)))?.["vcpu"]).toBe(8);
    expect((await h.store.get(INSTALL_SLOTS_KEY))?.["vcpu"]).toBe(8);
    expect((await h.store.get(companySlotsKey(h.deps.companyId)))?.["vcpu"]).toBe(8);
  });

  it("keeps two for the default size, and a larger machine waits where a default one would still fit", async () => {
    const small = lineWorld(5, 10);
    await small.h.registerProject();
    const first = await begin(small.h, "one");
    small.h.clock.advance(5);
    const second = await begin(small.h, "two");
    expect(await small.h.flow.dispatchOnce({ maxMessages: 2 })).toMatchObject({ delivered: 2 });
    expect((await small.h.store.get(slotMarkerKey(small.h.deps.companyId, first.workspaceId)))?.["vcpu"]).toBe(2);
    expect((await small.h.store.get(INSTALL_SLOTS_KEY))?.["vcpu"]).toBe(4);
    void second;
    // The same room, 10 vCPUs: an 8 vCPU machine fits once (8 of 10), and the next 8 vCPU machine is put in line for the install's room.
    const big = lineWorld(5, 10);
    await big.h.registerProject();
    await choose(big.h, "x86_64-8-32");
    await begin(big.h, "a");
    big.h.clock.advance(5);
    const waiting = await begin(big.h, "b");
    expect(await big.h.flow.dispatchOnce({ maxMessages: 2 })).toMatchObject({ delivered: 1, queued: 1 });
    expect(await big.h.store.get(waitRowKey(big.h.deps.companyId, waiting.prepareId))).toMatchObject({ reason: "INSTALL", vcpu: 8 });
  });

  it("is never more than the install's whole cap: a machine larger than the cap runs alone, never waits its whole time", async () => {
    const { h } = lineWorld(5, 10);
    await h.registerProject();
    await choose(h, "x86_64-16-64");
    const alone = await begin(h, "alone");
    h.clock.advance(5);
    const behind = await begin(h, "behind");
    expect(await h.flow.dispatchOnce({ maxMessages: 2 })).toMatchObject({ delivered: 1, queued: 1 });
    expect((await h.store.get(slotMarkerKey(h.deps.companyId, alone.workspaceId)))?.["vcpu"]).toBe(10);
    expect((await h.store.get(INSTALL_SLOTS_KEY))?.["vcpu"]).toBe(10);
    expect(await h.store.get(waitRowKey(h.deps.companyId, behind.prepareId))).toMatchObject({ reason: "INSTALL", vcpu: 10 });
  });
});

describe("the receive budget of a dispatch", () => {
  const rounds = async (h: Harness, count: number): Promise<void> => {
    for (let round = 0; round < count; round += 1) {
      await h.flow.dispatchOnce({ maxMessages: 10 });
      h.clock.advance(16);
    }
  };
  const prepareOf = async (h: Harness, task: { workspaceId: string; prepareId: string }) => (await readOperation(h.deps, task.workspaceId, task.prepareId))!;

  it("is not spent while the machine is still being made: the message is renewed near the end of its receives, and the run is not ended", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const h = createHarness({ machines: { startingChecks: 100_000 }, limits: { member: 50, organization: 100 }, extra: () => ({ log: (line: Record<string, unknown>) => { lines.push(line); } }) });
    await h.registerProject();
    const task = await begin(h, "a cold boot");
    await rounds(h, DISPATCH_ATTEMPTS_MAX + 40);
    const operation = await prepareOf(h, task);
    expect(operation.status).not.toBe("FAILED");
    expect(operation.dispatchWaitSince).toBeDefined();
    expect(lines.filter((line) => line["event"] === "task_flow.dispatch_renewed" && line["why"] === "starting").length).toBeGreaterThanOrEqual(1);
  });

  it("is still bounded: a machine that is never made ends the run, after the boot wait and one more budget", async () => {
    const h = createHarness({ machines: { startingChecks: 100_000 }, limits: { member: 50, organization: 100 } });
    await h.registerProject();
    const task = await begin(h, "a machine that never comes");
    await rounds(h, 600);
    expect(await prepareOf(h, task)).toMatchObject({ status: "FAILED", error: DISPATCH_EXHAUSTED_ERROR });
  });

  it("re-accepts a preparation that never reached a machine once, with a new budget, then ends it", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const h = createHarness({ machines: { startingChecks: 0 }, limits: { member: 50, organization: 100 }, extra: () => ({ log: (line: Record<string, unknown>) => { lines.push(line); } }) });
    h.machines.start = async () => { throw new MachineError("unavailable", "the start did not go through"); };
    await h.registerProject();
    const task = await begin(h, "no machine");
    await rounds(h, DISPATCH_ATTEMPTS_MAX + 10);
    // Past the first budget: not ended, accepted again.
    const accepted = await prepareOf(h, task);
    expect(accepted.status).not.toBe("FAILED");
    expect(accepted.reAccepted).toBe(true);
    expect(lines.filter((line) => line["event"] === "task_flow.dispatch_renewed" && line["why"] === "re-accepted")).toHaveLength(1);
    await rounds(h, DISPATCH_ATTEMPTS_MAX + 10);
    expect(await prepareOf(h, task)).toMatchObject({ status: "FAILED", error: DISPATCH_EXHAUSTED_ERROR });
    expect(lines.filter((line) => line["event"] === "task_flow.dispatch_renewed" && line["why"] === "re-accepted")).toHaveLength(1);
  });
});

describe("the words of a preparation that never got a machine", () => {
  it("says Rovara could not get a machine, and does not blame the repository", async () => {
    const h = createHarness({ machines: { startingChecks: 0 }, limits: { member: 50, organization: 100 } });
    h.machines.start = async () => { throw new MachineError("unavailable", "the start did not go through"); };
    await h.registerProject();
    const task = await begin(h, "no machine");
    for (let round = 0; round < 2 * DISPATCH_ATTEMPTS_MAX + 20; round += 1) { await h.flow.dispatchOnce({ maxMessages: 10 }); h.clock.advance(16); }
    const state = stateOf(await standingFactsOf(h.deps, (await readTask(h.deps, task.taskId))!));
    expect(state.status).toMatchObject({ state: "failed", reason: STATUS_LINES.prepareNoMachine.reason });
    expect(STATUS_LINES.prepareNoMachine.reason).not.toMatch(/repository/iu);
    expect(neverGotMachine(NO_MACHINE_IN_TIME)).toBe(true);
    expect(neverGotMachine(DISPATCH_EXHAUSTED_ERROR)).toBe(true);
    expect(neverGotMachine("git clone failed")).toBe(false);
  });

  it("still says the repository for a preparation that failed for another reason", () => {
    const state = stateOf({ workflow: undefined, closed: false, budgetPaused: false, failedPrepare: true, needsPerson: false, planRevisionsUsed: 0, failedChecks: false });
    expect(state.status).toMatchObject({ reason: STATUS_LINES.prepareFailed.reason });
  });
});

describe("a company's own machine cap", () => {
  it("is the operator's row for that company, beside the install's row; another company and a company with no row keep the default", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const store = { get: async (key: { pk: string; sk: string }): Promise<never> => rows.get(`${key.pk}/${key.sk}`) as never };
    const A = "org_aaaaaaaaaaaaaaaaaaaa", B = "org_bbbbbbbbbbbbbbbbbbbb";
    expect(await hostedMachineCapacity(store, A).limits()).toEqual({ company: 20 });
    rows.set(`SETTINGS/MACHINE_CAPACITY#${A}`, { machines: 6 });
    rows.set("SETTINGS/MACHINE_CAPACITY", { installVcpu: 24 });
    expect(await hostedMachineCapacity(store, A).limits()).toEqual({ company: 6, installVcpu: 24 });
    expect(await hostedMachineCapacity(store, B).limits()).toEqual({ company: 20, installVcpu: 24 });
    rows.set(`SETTINGS/MACHINE_CAPACITY#${A}`, { machines: 0 });
    await expect(hostedMachineCapacity(store, A).limits()).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });
});
