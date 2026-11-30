// SESSION-2 (S2-2): a person's message to a RUNNING Get ready run, through the real sessions control and the real host (not a unit of the route choice alone). What a person relies on:
//  - a project administrator's message reaches the run (live, or kept whole for the next fix and said so), is framed as an instruction, and leaves no note and no note count;
//  - everyone else is refused in fixed words BEFORE anything is spent or sent: a member who was only shared the session, a company admin who did not start the run, a run that has ended or is still preparing;
//  - a worker that cannot take it (an old one, or one that is not taking messages) is told to the person at once, not left "queued";
//  - a task with a workflow behaves exactly as before.
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, LIVE_STEER_FEATURE, RUN_MESSAGE_WORDS, WorkerInvocationSchema, agentSessionKey, sessionQueuedSteersKey, type OrgId, type Principal } from "@agentx/contracts";
import { createSessionControl, createTaskSessionItems, developerIdOf, readSessionEvents, taskSessionId, type SessionControlHost } from "../../packages/broker/src/core/sessions/index.js";
import { heldUnusedOf, settleUnusedMessages } from "../../packages/broker/src/core/environment/session-held.js";
import type { SessionCompanyRole, SessionMembers, SessionProjectRole } from "../../packages/broker/src/core/sessions/access.js";
import { PLAIN_TASK_REASON, SESSION_ENDED_REASON, messageKey, routeOfTask } from "../../packages/broker/src/core/sessions/steer.js";
import { createSessionControlHost } from "../../packages/broker/src/core-host/app/host.js";
import { workspacePartition } from "../../packages/broker/src/core/task-flow/keys.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { FakeWorkerMachines } from "../../packages/broker/src/ports/fake-worker-machines.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createNoopAuditSink } from "../../packages/broker/src/ports/policy-defaults.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const ORG = IMPLICIT_COMPANY_ID as OrgId;
const OWNER = testOwnerPrincipal({ companyId: ORG });
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const SESSION = taskSessionId(TASK);
const WORKSPACE = "6f0d1c1e-1b9e-4c64-8f4a-0d7f6a9c3b11";
const OPERATION = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const clock = { ms: Date.parse("2026-11-10T10:05:00.000Z") };
const REQ = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const person = (id: string): Principal => ({ companyId: ORG, personId: id, displayName: id, roles: [], provider: "oidc" });
const ADMIN2 = person("second-admin");
const SHARED = person("shared-member");
const COMPANY_ADMIN = person("company-admin");
const SIGNING_KEY = Buffer.alloc(32, 7);

/** Each person's company role and project grant on the project `web`. The starter is the install's owner. */
const TABLE: Record<string, { role: SessionCompanyRole; grant?: SessionProjectRole }> = {
  "second-admin": { role: "member", grant: "maintainer" }, "shared-member": { role: "member" }, "company-admin": { role: "admin" },
};
const members: SessionMembers = {
  companyRole: (who) => (who.developerId === developerIdOf(OWNER) ? "owner" : Object.entries(TABLE).find(([id]) => developerIdOf(person(id)) === who.developerId)?.[1].role),
  projectGrant: (who, project) => (who.developerId === developerIdOf(OWNER) ? "maintainer" : project === "web" ? Object.entries(TABLE).find(([id]) => developerIdOf(person(id)) === who.developerId)?.[1].grant : undefined),
};

interface Options { answer?: Record<string, unknown>; features?: readonly string[]; workspaceStatus?: string; closed?: boolean; workflow?: boolean; purpose?: string }

async function world(options: Options = {}) {
  const machines = new FakeWorkerMachines({ startingChecks: 0, features: options.features ?? [LIVE_STEER_FEATURE], answer: () => options.answer ?? { accepted: true, outcome: "steered" } });
  const handle = await machines.start({ machineKey: WORKSPACE, companyId: "org_x" });
  await machines.health(handle.machineId);
  await machines.deliver(handle.machineId, { kind: "task", operationId: OPERATION, workspaceId: WORKSPACE } as never);
  const store = new MemoryDocumentStore();
  await store.put({ item: { pk: `DEVTASK#${TASK}`, sk: "META", entityType: "DEVELOPER_TASK", taskId: TASK, companyId: ORG, workspaceId: WORKSPACE, sessionId: SESSION, conversationId: "c", project: "web",
    ...(options.workflow === true ? { workflow: { revision: 2, stage: "IMPLEMENT", state: "RUNNING" } } : { purpose: options.purpose ?? "setup_agent", environmentRun: { reason: "first", repos: [{ repo: "api", commit: "a".repeat(40), startedFrom: "scan" }] } }),
    ...(options.closed === true ? { closedAt: "2026-11-10T10:00:00.000Z" } : {}) } });
  await store.put({ item: { pk: workspacePartition(ORG, WORKSPACE), companyId: ORG, sk: "META", id: WORKSPACE, status: options.workspaceStatus ?? "BUSY", activeOperationId: OPERATION, fence: 2, projectRevision: 1, machine: { machineId: handle.machineId, machineKey: WORKSPACE } } });
  await store.put({ item: { pk: workspacePartition(ORG, WORKSPACE), companyId: ORG, sk: `OPERATION#${OPERATION}`, id: OPERATION, kind: "task", status: "RUNNING", fence: 2, workflowMode: options.workflow === true ? "IMPLEMENT" : "SETUP_AGENT", machineId: handle.machineId } });
  await store.put({ item: { pk: workspacePartition(ORG, WORKSPACE), companyId: ORG, sk: "DEVELOPER_TASK", taskId: TASK } });
  await store.transact(createTaskSessionItems({
    orgId: ORG, sessionId: SESSION, taskId: TASK, project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Get web ready", owner: OWNER, origin: "app",
    payer: { kind: "member", developerId: developerIdOf(OWNER) } as never, now: new Date(clock.ms).toISOString(),
  } as never));
  // The member who was only shared the session holds `use` on it.
  await store.put({ item: { ...agentSessionKey(ORG, SESSION, "SHARE#0"), sharedBy: { developerId: developerIdOf(OWNER), name: "Owner" }, sharedAt: "2026-11-10T10:00:00.000Z", principal: { kind: "member", developerId: developerIdOf(SHARED) }, level: "use" } });
  const flow = { store, companyId: ORG, machines, callbackSigningKey: SIGNING_KEY, now: () => new Date(clock.ms), sleep: async () => undefined } as unknown as TaskFlowDeps;
  const host: SessionControlHost = createSessionControlHost(flow);
  const control = createSessionControl({ store, audit: createNoopAuditSink(), host, members, now: () => new Date(clock.ms), log: () => undefined });
  const told = (who: Principal, n: number, text = "use pnpm for this one") => control.tell(who, ORG, SESSION, { requestId: REQ(n), text });
  const message = async (result: Awaited<ReturnType<typeof told>>) => (await store.get(messageKey({ orgId: ORG, sessionId: SESSION }, (result as { message: { messageId: string } }).message.messageId)));
  const sent = () => machines.answered.map((entry) => WorkerInvocationSchema.parse(entry) as unknown as { payload: { step: string; authority: string; text: string } });
  return { store, machines, told, message, sent, queued: async () => (await store.get(sessionQueuedSteersKey(ORG, SESSION)))?.["count"] ?? 0, bucket: () => store.get({ pk: `DEVTASK#${TASK}`, sk: "MESSAGE_BUCKET" }), task: () => store.get({ pk: `DEVTASK#${TASK}`, sk: "META" }) };
}

describe("a message from a project administrator to a running Get ready run", () => {
  it("reaches the run as an instruction of the setup step, is delivered, and leaves no note and no note count", async () => {
    const w = await world();
    const told = await w.told(OWNER, 1);
    expect(told).toMatchObject({ status: "done", message: { delivery: { state: "delivered" } } });
    expect((await w.message(told))?.["delivery"]).not.toHaveProperty("reason");
    expect(w.sent()).toHaveLength(1);
    expect(w.sent()[0]!.payload).toMatchObject({ step: "SETUP", authority: "owner_instruction", text: "use pnpm for this one" });
    expect((await w.task())?.["threadNoteCount"]).toBeUndefined();
    expect(await w.store.get({ pk: `DEVTASK#${TASK}`, sk: `NOTE#${(told as { message: { messageId: string } }).message.messageId}` })).toBeUndefined();
    expect(await w.queued()).toBe(0);
  });

  it("is an instruction from a second project administrator too, not information to be ignored", async () => {
    const w = await world();
    expect(await w.told(ADMIN2, 2)).toMatchObject({ status: "done", message: { delivery: { state: "delivered" } } });
    expect(w.sent()[0]!.payload.authority).toBe("owner_instruction");
  });

  it("is delivered with the fixed reason `kept for the next fix` when the run held it for its next AI prompt", async () => {
    const w = await world({ answer: { accepted: true, outcome: "held" } });
    const told = await w.told(OWNER, 3);
    expect(told).toMatchObject({ status: "done", message: { delivery: { state: "delivered", reason: RUN_MESSAGE_WORDS.heldForFix } } });
    expect(await w.queued()).toBe(0);
  });

  it("is answered in session words that read right: the event says what happened to the message and nothing about its text", async () => {
    const w = await world({ answer: { accepted: true, outcome: "held" } });
    await w.told(OWNER, 7, "secret words here");
    const said = (await readSessionEvents(w.store, ORG, SESSION)).events.map((event) => event.text);
    expect(said).toContain("Rovara Code got Owner's message (kept for the next fix).".replace("Owner", OWNER.displayName));
    expect(JSON.stringify(said)).not.toContain("secret words");
  });

  it("says in its own words when the worker did not answer in time: it may still have been taken, so look before sending again", async () => {
    const w = await world({ answer: { accepted: true, outcome: "not_ready" } });
    expect(await w.told(OWNER, 8)).toMatchObject({ message: { delivery: { state: "not_delivered", reason: RUN_MESSAGE_WORDS.unconfirmed } } });
  });

  it("is refused in fixed words, not left queued, when the run already holds all the messages it keeps", async () => {
    const w = await world({ answer: { accepted: true, outcome: "full" } });
    expect(await w.told(OWNER, 4)).toMatchObject({ status: "done", message: { delivery: { state: "not_delivered", reason: RUN_MESSAGE_WORDS.full } } });
    expect(await w.queued()).toBe(0);
  });

  it("is redacted before it reaches the worker: a token-shaped string never leaves the broker", async () => {
    const w = await world();
    const token = `gh${"p"}_${"0123456789abcdef".repeat(2)}0123`;
    await w.told(OWNER, 5, `try this ${token} please`);
    expect(JSON.stringify(w.sent())).not.toContain(token);
  });
});

describe("who may message a run, and when", () => {
  it("refuses a member who was only shared the session, before a token is taken or anything is sent", async () => {
    const w = await world();
    const told = await w.told(SHARED, 10);
    expect(told).toMatchObject({ status: "done", message: { delivery: { state: "not_delivered", reason: RUN_MESSAGE_WORDS.manage } } });
    expect(w.sent()).toHaveLength(0);
    expect(await w.bucket()).toBeUndefined();
    expect(await w.queued()).toBe(0);
  });

  it("refuses a company admin who did not start the run with the session level words, and sends nothing", async () => {
    const w = await world();
    const told = await w.told(COMPANY_ADMIN, 11);
    expect(told).toMatchObject({ status: "refused", reason: "forbidden" });
    expect(w.sent()).toHaveLength(0);
    expect(await w.bucket()).toBeUndefined();
  });

  it("answers the ended words for a run that has ended, and sends nothing", async () => {
    const w = await world({ closed: true });
    const told = await w.told(OWNER, 12);
    expect(told).toMatchObject({ status: "done", message: { delivery: { state: "not_delivered", reason: SESSION_ENDED_REASON } } });
    expect(w.sent()).toHaveLength(0);
  });

  it("tells the person to send it again in a moment while the repositories are still being copied, taking no token", async () => {
    const w = await world({ workspaceStatus: "PREPARING" });
    expect(await w.told(OWNER, 13)).toMatchObject({ message: { delivery: { state: "not_delivered", reason: RUN_MESSAGE_WORDS.preparing } } });
    expect(await w.bucket()).toBeUndefined();
  });

  it("tells the person at once when the worker is too old or is not taking messages, instead of leaving the message queued", async () => {
    const old = await world({ features: [] });
    expect(await old.told(OWNER, 14)).toMatchObject({ message: { delivery: { state: "not_delivered", reason: RUN_MESSAGE_WORDS.notTaking } } });
    expect(await old.queued()).toBe(0);
    const notTaking = await world({ answer: { accepted: true, outcome: "not_running" } });
    expect(await notTaking.told(OWNER, 15)).toMatchObject({ message: { delivery: { state: "not_delivered", reason: RUN_MESSAGE_WORDS.notTaking } } });
  });

  it("takes at most the hourly number of messages", async () => {
    const w = await world();
    for (let n = 20; n < 40; n += 1) expect(await w.told(OWNER, n)).toMatchObject({ message: { delivery: { state: "delivered" } } });
    expect(await w.told(OWNER, 40)).toMatchObject({ message: { delivery: { state: "not_delivered" } } });
  });
});

describe("tasks that are not Get ready runs", () => {
  it("a task with a workflow still keeps the message as a note and counts it (the route choice is not the run's)", async () => {
    const w = await world({ workflow: true, answer: { accepted: true, outcome: "not_running" } });
    const told = await w.told(OWNER, 50);
    expect(told).toMatchObject({ status: "done", message: { delivery: { state: "queued" } } });
    expect((await w.task())?.["threadNoteCount"]).toBe(1);
  });

  it("chooses the run's route only for an open setup task with a Get ready descriptor", () => {
    const ses = { sessionId: SESSION };
    expect(routeOfTask(ses, { purpose: "setup_agent", environmentRun: { reason: "first", repos: [] } } as never)).toEqual({ kind: "run" });
    expect(routeOfTask(ses, { purpose: "setup_agent" } as never)).toEqual({ kind: "not_delivered", reason: PLAIN_TASK_REASON });
    expect(routeOfTask(ses, { environmentRun: { reason: "first", repos: [] } } as never)).toEqual({ kind: "not_delivered", reason: PLAIN_TASK_REASON });
    expect(routeOfTask(ses, { workflow: { stage: "IMPLEMENT" } } as never)).toEqual({ kind: "note" });
    expect(routeOfTask(ses, { purpose: "setup_agent", environmentRun: { reason: "first", repos: [] }, closedAt: "x" } as never)).toEqual({ kind: "ended" });
    expect(routeOfTask(ses, undefined)).toEqual({ kind: "ended" });
  });
});

describe("a message that was kept for the next fix and then not needed", () => {
  const settle = (w: Awaited<ReturnType<typeof world>>, unused: number) => settleUnusedMessages({ store: w.store, now: () => new Date(clock.ms) }, { companyId: ORG, sessionId: SESSION }, unused);
  const observation = async (w: Awaited<ReturnType<typeof world>>, told: Awaited<ReturnType<Awaited<ReturnType<typeof world>>["told"]>>) => (await w.message(told))?.["deliveryObservation"];

  it("is marked not used at the end of the run, with one fixed line in the session; a message the AI did use is left alone", async () => {
    const w = await world({ answer: { accepted: true, outcome: "held" } });
    const first = await w.told(OWNER, 60, "first, used");
    clock.ms += 60_000;
    const second = await w.told(OWNER, 61, "second, left over");
    expect(await settle(w, 1)).toBe(1);
    expect([await observation(w, first), await observation(w, second)]).toEqual([undefined, { state: "not_used" }]);
    const lines = (await readSessionEvents(w.store, ORG, SESSION)).events.filter((event) => event.text === RUN_MESSAGE_WORDS.unusedLine);
    expect(lines).toHaveLength(1);
    // The end is settled once: a repeat marks nothing more and writes no second line.
    expect(await settle(w, 1)).toBe(0);
    expect((await readSessionEvents(w.store, ORG, SESSION)).events.filter((event) => event.text === RUN_MESSAGE_WORDS.unusedLine)).toHaveLength(1);
  });

  it("marks nothing for a run that sends no count, and never touches a message that went live", async () => {
    const live = await world();
    await live.told(OWNER, 62);
    expect(await settle(live, 3)).toBe(0);
    const held = await world({ answer: { accepted: true, outcome: "held" } });
    const told = await held.told(OWNER, 63);
    expect(await settle(held, 0)).toBe(0);
    expect(await observation(held, told)).toBeUndefined();
  });

  it("reads the worker's count only as a small whole number", () => {
    expect([heldUnusedOf({ environmentRunSummary: { heldUnused: 2 } }), heldUnusedOf({ environmentRunSummary: { heldUnused: -1 } }), heldUnusedOf({ environmentRunSummary: { heldUnused: "2" } }), heldUnusedOf({ environmentRunSummary: { heldUnused: 99 } }), heldUnusedOf(undefined)]).toEqual([2, 0, 0, 0, 0]);
  });
});
