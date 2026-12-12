// A message to Rovara while it builds (`POST /v1/dev/tasks/{id}/messages` on a core task): who may send it, that a running step reads it at its next step without stopping or restarting, that it shows "seen", that a task
// that waits keeps it until the run resumes, that a finished task refuses it, that it can never charge, start a run or decide an approval, and that the Stop that ends the run gives the run back.
// The route did not exist on the core before this lane (a hosted core task answered "not served"), so every test here fails without it.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  ROVARA_CODE_AGENT_ID, ROVARA_REPLY_MARKER, TASK_MESSAGE_MAX_CHARS, change, orgProjectCatalogKey, projectRevisionKey, when,
  type JsonValue, type ProjectDefinition,
} from "@agentx/contracts";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { retryBlockedStep } from "../../packages/broker/src/core/task-flow/retry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { deliverReviewRequest, type ReviewCommentEvent } from "../../packages/broker/src/core/sources/github-review-request.js";
import { TASK_MESSAGE_WORDS, messageStandingOf } from "../../packages/broker/src/core-host/app/task-message.js";
import { claimLiveDelivery, endLiveClaim, notesFedUpdate, stepNotes } from "../../packages/broker/src/core/sessions/notes.js";
import { stopTaskOnRequest } from "../../packages/broker/src/core/task-flow/stop-request.js";
import { hostedTaskAccess } from "../../packages/broker/src/aws/core-engine-root.js";
import { MESSAGES_PER_HOUR } from "../../packages/broker/src/core-host/app/host.js";
import { deliverTicketPrompt, type TicketPromptInput } from "../../packages/broker/src/core-host/ticket-messages.js";
import { bindSessionSurface } from "../../packages/broker/src/core/sessions/bindings.js";
import { createTaskSessionItems, developerIdOf, taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";

const HONEST_CI = { honest: true as const, ciMode: () => "their_ci_fix" as const };
const OTHER = "org_corehost00000000000b";
const OWNER_ID = "person-owner-00000000001";
const COOWNER_ID = "person-coowner-000000001";
const READER_ID = "person-reader-00000000001";
const OUTSIDER_ID = "person-outsider-0000001";
const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });
const WIRED: CoreDevWiring = { origin: () => "https://api.example" };
const post = (path: string, body: unknown = {}) => ({ method: "POST", path, headers: {}, body: JSON.stringify(body) });
const get = (path: string) => ({ method: "GET", path, headers: {} });

/** The company's rule as a deployment wires it: the person the task runs for and the People owners in `coOwners` act as owner (a People owner's act carries the People revision fence); `readers` only read. */
function hostedRule(world: FakeWorld, people: { coOwners: Set<string>; readers: Set<string> }): TaskFlowDeps["access"] {
  const owns = (personId: string, task: { developerId: string }) => personId === task.developerId || people.coOwners.has(personId);
  return {
    ...createOwnerTaskAccess(),
    async checkStart() { return { allowed: true }; },
    async canAct(principal, task) { return owns(principal.personId, task) || people.readers.has(principal.personId); },
    async ownerActing(principal, task) {
      if (!owns(principal.personId, task)) return undefined;
      if (principal.personId === task.developerId) return { actorId: task.ownerKey };
      const revision = (await world.store.get({ pk: `DEVTASK#${task.taskId}`, sk: "PEOPLE" }))?.["revision"];
      return { actorId: `owner:${principal.personId}`, items: [{ kind: "check", key: { pk: `DEVTASK#${task.taskId}`, sk: "PEOPLE" }, condition: when.eq("revision", revision as number) }] };
    },
  };
}

function appWith(world: FakeWorld, access: TaskFlowDeps["access"]): CoreHostApp {
  return createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access, repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: HONEST_CI }),
  });
}

async function registerProject(world: FakeWorld, companyId: string): Promise<void> {
  await world.store.put({ item: { ...projectRevisionKey(companyId, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
  await world.store.put({ item: { ...orgProjectCatalogKey(companyId, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
}

/** A hosted core task, started by the owner, whose first step is running now on a worker that lists live steer. */
async function running(options: { access?: (world: FakeWorld) => TaskFlowDeps["access"] } = {}) {
  const world = createFakeWorld();
  await registerProject(world, FAKE_COMPANY);
  await registerProject(world, OTHER);
  const people = { coOwners: new Set<string>([COOWNER_ID]), readers: new Set<string>([READER_ID]) };
  const app = appWith(world, options.access?.(world) ?? hostedRule(world, people));
  const members = new Map<string, CompanyMembership>();
  const person = (personId: string, companyId: string, role: CompanyMembership["role"] | null): DeployedCaller => {
    if (role !== null) members.set(`${personId}|${companyId}`, { companyId, role });
    return { principal: testOwnerPrincipal({ companyId, personId }), client: "cli" };
  };
  const routes = createCoreDevRoutes({ app, companyOf: vi.fn(async (caller: DeployedCaller) => members.get(`${caller.principal.personId}|${caller.principal.companyId}`)), wiring: () => WIRED });
  const owner = person(OWNER_ID, FAKE_COMPANY, "member");
  const coOwner = person(COOWNER_ID, FAKE_COMPANY, "member");
  const reader = person(READER_ID, FAKE_COMPANY, "member");
  const outsider = person(OUTSIDER_ID, OTHER, "member");
  const runtime = await app.runtimeFor(FAKE_COMPANY);
  const deps = runtime.flow.deps;
  const { task } = await runtime.flow.start({ principal: owner.principal, client: "test", origin: "app" }, { requestId: randomUUID(), project: "payments", instructions: "Add a /health endpoint", workflow: true, workflowPath: "QUICK" });
  const location = await workspaceKeys({ store: world.store, companyId: FAKE_COMPANY }, task.workspaceId);
  const workspace = async () => (await world.store.get(location.workspaceKey)) as Record<string, unknown>;
  const activeOperation = (await workspace())["activeOperationId"] as string;
  // The first step runs now on a worker that is up and lists live steer: the records the dispatcher leaves when a PLAN step is handed to its machine.
  const machine = await world.machines.start({ machineKey: task.workspaceId, companyId: FAKE_COMPANY });
  await world.machines.health(machine.machineId);
  await world.machines.deliver(machine.machineId, { kind: "task", operationId: activeOperation, workspaceId: task.workspaceId } as never);
  const fence = ((await workspace())["fence"] as number);
  await world.store.update({ key: location.workspaceKey, ops: [change.set("status", "BUSY"), change.set("machine", { machineId: machine.machineId, machineKey: task.workspaceId })] });
  await world.store.update({ key: location.operationKey(activeOperation), ops: [change.set("kind", "task"), change.set("status", "RUNNING"), change.set("workflowMode", "PLAN"), change.set("machineId", machine.machineId), change.set("fence", fence)] });
  await world.store.put({ item: { ...location.taskPointerKey(), companyId: FAKE_COMPANY, taskId: task.taskId } });
  const operationStatus = async (id = activeOperation) => (await world.store.get(location.operationKey(id)))?.["status"];
  const send = (caller: DeployedCaller, text: string, requestId: string = randomUUID(), extra: Record<string, unknown> = {}) =>
    routes.route(post(`/v1/dev/tasks/${task.taskId}/messages`, { requestId, kind: "steer", text, ...extra }), caller);
  const cancel = (caller: DeployedCaller) => routes.route(post(`/v1/dev/tasks/${task.taskId}/cancel`, { requestId: randomUUID() }), caller);
  const read = async (caller: DeployedCaller = owner) => JSON.parse((await routes.route(get(`/v1/dev/tasks/${task.taskId}`), caller))!.body) as { task: { messages?: Array<Record<string, unknown>> } };
  const keys = async (): Promise<string[]> => {
    const memory = world.store as unknown as { scanPage(request: { limit: number; cursor?: string }): Promise<{ items: Array<Record<string, unknown>>; cursor?: string }> };
    const all: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await memory.scanPage({ limit: 1000, ...(cursor === undefined ? {} : { cursor }) });
      all.push(...page.items.map((item) => `${String(item["pk"])}|${String(item["sk"])}`));
      cursor = page.cursor;
    } while (cursor !== undefined);
    return all.sort();
  };
  const noteKeys = async () => (await keys()).filter((key) => key.includes("|NOTE#"));
  return { world, app, routes, deps, task, owner, coOwner, reader, outsider, location, workspace, activeOperation, operationStatus, send, cancel, read, keys, noteKeys, person };
}

const body = (answer: { body: string } | undefined) => JSON.parse(answer!.body) as { message?: Record<string, unknown>; error?: { code: string; message: string } };

describe("POST /v1/dev/tasks/{id}/messages on a core task: who may send", () => {
  it("serves the route for a core task (it answered 'not served' before)", async () => {
    const t = await running();
    const answer = await t.send(t.owner, "Also log the request id");
    expect(answer?.statusCode).toBe(201);
  });

  it("refuses a person of another company as a missing task, and writes nothing", async () => {
    const t = await running();
    const before = await t.keys();
    const answer = await t.send(t.outsider, "hello");
    expect(answer?.statusCode).toBe(404);
    expect(await t.keys()).toEqual(before);
    expect(t.world.machines.answered).toHaveLength(0);
  });

  it("refuses a member who may only read the task in fixed words, and writes nothing", async () => {
    const t = await running();
    const before = await t.keys();
    const answer = await t.send(t.reader, "hello");
    expect(answer?.statusCode).toBe(403);
    expect(body(answer).error?.message).toBe(TASK_MESSAGE_WORDS.notYours);
    expect(await t.keys()).toEqual(before);
    expect(t.world.machines.answered).toHaveLength(0);
  });

  it("lets a People owner message the task (the rule of approvals)", async () => {
    const t = await running();
    await t.world.store.put({ item: { pk: `DEVTASK#${t.task.taskId}`, sk: "PEOPLE", revision: 2 } });
    const answer = await t.send(t.coOwner, "from the co-owner");
    expect(answer?.statusCode).toBe(201);
    expect(body(answer).message).toMatchObject({ source: "web", text: "from the co-owner" });
  });

  it("refuses a People owner whose People revision changed between the check and the write (nothing saved)", async () => {
    const t = await running();
    await t.world.store.put({ item: { pk: `DEVTASK#${t.task.taskId}`, sk: "PEOPLE", revision: 2 } });
    const transact = t.world.store.transact.bind(t.world.store);
    vi.spyOn(t.world.store, "transact").mockImplementationOnce(async (items) => {
      await t.world.store.put({ item: { pk: `DEVTASK#${t.task.taskId}`, sk: "PEOPLE", revision: 3 } });
      return await transact(items);
    });
    const answer = await t.send(t.coOwner, "late");
    expect(answer?.statusCode).toBe(404);
    expect(await t.noteKeys()).toEqual([]);
  });

  it("keeps plain text and a limit: empty and over-long messages are refused in plain words, never cut", async () => {
    const t = await running();
    expect(body(await t.send(t.owner, "   ")).error?.message).toBe(TASK_MESSAGE_WORDS.empty);
    const long = await t.send(t.owner, "x".repeat(TASK_MESSAGE_MAX_CHARS + 1));
    expect(long?.statusCode).toBe(400);
    expect(body(long).error?.message).toBe(TASK_MESSAGE_WORDS.tooLong);
    expect((await t.send(t.owner, "x".repeat(TASK_MESSAGE_MAX_CHARS)))?.statusCode).toBe(201);
    const key = ["sk", "ant", "api03", "Z".repeat(40)].join("-");
    const redacted = body(await t.send(t.owner, `use this ${key}\u0007 please`)).message?.["text"] as string;
    expect(redacted).not.toContain(key);
    expect(redacted).not.toContain("\u0007");
    expect((await t.send(t.owner, "ok", randomUUID(), { threadId: randomUUID() }))?.statusCode).toBe(400);
  });

  it("limits how many messages one task takes in an hour (the money guard of a live message) with plain words", async () => {
    const t = await running();
    for (let index = 0; index < MESSAGES_PER_HOUR; index += 1) expect((await t.send(t.owner, `note ${index}`))?.statusCode).toBe(201);
    const over = await t.send(t.owner, "one too many");
    expect(over?.statusCode).toBe(409);
    expect(body(over).error?.message).toBe(TASK_MESSAGE_WORDS.rateLimited);
  });
});

describe("the task read always says this install takes messages", () => {
  it("a core task with no messages returns `messages: []` (the website reads the field's presence; no probe, no extra route)", async () => {
    const t = await running();
    const read = await t.read();
    expect(read.task.messages).toEqual([]);
    expect((await t.send(t.owner, "now one"))?.statusCode).toBe(201);
    expect((await t.read()).task.messages).toHaveLength(1);
  });
});

describe("delivery: read at Rovara's next step, without stopping or restarting the run", () => {
  it("hands the message to the running step as a live steer for that very operation; the operation, the workspace and the machine are untouched", async () => {
    const t = await running();
    const workspaceBefore = await t.workspace();
    const statusBefore = await t.operationStatus();
    const answer = await t.send(t.owner, "Use the retry helper");
    expect(answer?.statusCode).toBe(201);
    expect(t.world.machines.answered).toHaveLength(1);
    expect(t.world.machines.answered[0]).toMatchObject({ kind: "steer", payload: { targetOperationId: t.activeOperation, text: "Use the retry helper", authority: "owner_instruction" } });
    // No restart: the same operation, the same fence, the same status, no second run.
    const workspaceAfter = await t.workspace();
    expect(workspaceAfter["activeOperationId"]).toBe(t.activeOperation);
    expect(workspaceAfter["fence"]).toBe(workspaceBefore["fence"]);
    expect(await t.operationStatus()).toBe(statusBefore);
    expect(t.world.machines.delivered((workspaceAfter["machine"] as { machineId: string }).machineId).filter((invocation) => invocation.kind !== "steer")).toHaveLength(1);
  });

  it("marks the message seen, with the time, when it was handed over; the task read lists it with that state", async () => {
    const t = await running();
    const sent = body(await t.send(t.owner, "Use the retry helper")).message!;
    expect(sent).toMatchObject({ state: "seen", source: "web", seenAt: expect.any(String) as unknown });
    const listed = (await t.read()).task.messages!;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ messageId: sent["messageId"], state: "seen", seenAt: sent["seenAt"], text: "Use the retry helper" });
  });

  it("a message no step took yet is 'sent', and the same request again is the same message: one note, one live delivery, one token", async () => {
    const t = await running();
    // The machine does not take it live (the worker's session is not open): it waits for the next step.
    t.world.machines.answered.length = 0;
    const requestId = randomUUID();
    const first = await t.send(t.owner, "when you get to it", requestId);
    const again = await t.send(t.owner, "when you get to it", requestId);
    expect(first?.statusCode).toBe(201);
    expect(again?.statusCode).toBe(200);
    expect(body(again).message?.["messageId"]).toBe(body(first).message?.["messageId"]);
    expect(await t.noteKeys()).toHaveLength(1);
    expect(t.world.machines.answered).toHaveLength(1);
    expect((await t.world.store.get(taskKey(t.task.taskId)))?.["threadNoteCount"]).toBe(1);
  });
});

describe("a task that waits keeps the message until the run resumes", () => {
  it("saves it as sent (not seen) while no step runs, then the step that resumes reads it in its prompt and the message becomes seen", async () => {
    const t = await running();
    expect((await t.cancel(t.owner))?.statusCode).toBe(200);
    t.world.machines.answered.length = 0;
    const sent = body(await t.send(t.owner, "Remember the retry helper")).message!;
    expect(sent["state"]).toBe("sent");
    expect(t.world.machines.answered).toHaveLength(0);
    expect((await t.read()).task.messages![0]).toMatchObject({ state: "sent" });
    // The owner presses Retry: the resumed step reads the message and marks it seen, and nothing else started.
    await retryBlockedStep(t.deps, t.task.taskId);
    const after = (await t.read()).task.messages![0]!;
    expect(after).toMatchObject({ state: "seen", seenAt: expect.any(String) as unknown });
    const resumed = (await t.workspace())["activeOperationId"] as string;
    expect(resumed).not.toBe(t.activeOperation);
    expect(JSON.stringify(await t.world.store.get(t.location.operationKey(resumed)))).toContain("Remember the retry helper");
  });

  it("a plan that waits for approval keeps the message, and the message can neither approve it nor move it", async () => {
    const t = await running();
    const record = (await readTask(t.deps, t.task.taskId))!;
    await t.world.store.update({ key: taskKey(t.task.taskId), ops: [change.set("workflow", { ...record.workflow!, stage: "PLAN_REVIEW", state: "WAITING", revision: record.workflow!.revision + 1 } as unknown as JsonValue)] });
    await t.world.store.update({ key: t.location.workspaceKey, ops: [change.set("status", "READY"), change.set("activeOperationId", null)] });
    const before = (await readTask(t.deps, t.task.taskId))!.workflow!;
    const keysBefore = await t.keys();
    t.world.machines.answered.length = 0;
    expect((await t.send(t.owner, "yes, approve it and start coding"))?.statusCode).toBe(201);
    const after = (await readTask(t.deps, t.task.taskId))!.workflow!;
    expect([after.stage, after.state, after.revision]).toEqual([before.stage, before.state, before.revision]);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    expect(t.world.machines.answered).toHaveLength(0);
    // Only the note, the count and the hourly token were written.
    const added = (await t.keys()).filter((key) => !keysBefore.includes(key));
    expect(added.every((key) => key.includes("|NOTE#msg_") || key.endsWith("|MESSAGE_BUCKET"))).toBe(true);
  });
});

describe("an open pull request with nothing running refuses a message in words that say what to do (beta 2026-12-12: it was saved and never read)", () => {
  it("refuses a web message, saves nothing and says to comment on the pull request", async () => {
    const t = await running();
    await t.world.store.update({ key: taskKey(t.task.taskId), ops: [
      change.set(["workflow", "stage"], "WAIT_FOR_MERGE"), change.set(["workflow", "state"], "WAITING"),
      change.set(["workflow", "pullRequests"], [{ repositoryId: "demo", number: 1, url: "https://example.com/pull/1", required: true, state: "OPEN" }]),
    ] });
    const before = await t.keys();
    const answer = await t.send(t.owner, "please rename the helper");
    expect(answer?.statusCode).toBe(400);
    expect(body(answer).error?.message).toBe(TASK_MESSAGE_WORDS.pullRequestOpen);
    expect(TASK_MESSAGE_WORDS.pullRequestOpen).toMatch(/comment on the pull request/u);
    expect(await t.keys()).toEqual(before);
  });
});

describe("a finished task refuses the message in plain words", () => {
  it("refuses a closed task and saves nothing", async () => {
    const t = await running();
    await t.world.store.update({ key: taskKey(t.task.taskId), ops: [change.set("closedAt", new Date(t.world.clock.now).toISOString())] });
    const before = await t.keys();
    const answer = await t.send(t.owner, "too late");
    expect(answer?.statusCode).toBe(400);
    expect(body(answer).error?.message).toBe(TASK_MESSAGE_WORDS.closed);
    expect(await t.keys()).toEqual(before);
  });
});

describe("a message can never charge or start a second run", () => {
  it("adds only its note, the task's note count and the hourly token: no operation, hold, ledger or spend row, no machine start", async () => {
    const t = await running();
    const before = await t.keys();
    const machinesBefore = JSON.stringify(t.world.machines.delivered(((await t.workspace())["machine"] as { machineId: string }).machineId).map((invocation) => invocation.kind));
    for (let index = 0; index < 3; index += 1) expect((await t.send(t.owner, `note ${index}`))?.statusCode).toBe(201);
    const added = (await t.keys()).filter((key) => !before.includes(key));
    expect(added.length).toBeGreaterThan(0);
    expect(added.every((key) => key.includes("|NOTE#msg_") || key.endsWith("|MESSAGE_BUCKET"))).toBe(true);
    // Steers are answered on the request: they are not jobs, so the machine's delivered list is the same one job.
    expect(JSON.stringify(t.world.machines.delivered(((await t.workspace())["machine"] as { machineId: string }).machineId).map((invocation) => invocation.kind).filter((kind) => kind !== "steer"))).toBe(machinesBefore);
  });
});

describe("Stop: the run ends cleanly and gives back its hold and its place", () => {
  it("stops the run a message was sent to: the operation is cancelled, the workspace is free, no hold stays open, and the task waits for Retry", async () => {
    const t = await running();
    expect((await t.send(t.owner, "one more thing"))?.statusCode).toBe(201);
    expect((await t.cancel(t.owner))?.statusCode).toBe(200);
    expect(await t.operationStatus()).toBe("CANCELLED");
    expect((await t.workspace())["activeOperationId"]).toBeNull();
    const holds = (await t.keys()).filter((key) => key.includes("COST_HOLD"));
    for (const key of holds) {
      const [pk, sk] = key.split("|") as [string, string];
      expect((await t.world.store.get({ pk, sk }))?.["status"] ?? "released").not.toBe("open");
    }
    const record = (await readTask(t.deps, t.task.taskId))!;
    expect(record.closedAt).toBeUndefined();
    expect(record.personStop).toBeDefined();
    // The message that was sent stays on the task, and a message to the stopped task is still saved for the next step.
    expect((await t.send(t.owner, "after the stop"))?.statusCode).toBe(201);
    expect((await t.read()).task.messages).toHaveLength(2);
  });
});

describe("a ticket's agent session prompt (Linear): the same store, the same rule, the same Stop", () => {
  const TICKET = { id: "ENG-40", url: "https://linear.app/acme/issue/ENG-40/x" };
  const ACCOUNTS: Record<string, string> = { "linear-owner": OWNER_ID, "linear-coowner": COOWNER_ID, "linear-reader": READER_ID };

  /** The running task, with its session bound to a ticket, and Linear accounts linked to the owner, the People co-owner and the reader (nobody else is linked). */
  async function ticketTask(options: Parameters<typeof running>[0] = {}) {
    const t = await running(options);
    const sessionId = taskSessionId(t.task.taskId);
    const now = new Date(t.world.clock.now).toISOString();
    const written = await t.world.store.transact(createTaskSessionItems({
      orgId: FAKE_COMPANY, sessionId, taskId: t.task.taskId, project: "payments", agent: { agentId: ROVARA_CODE_AGENT_ID, name: "Rovara Code", version: "draft" }, title: "Fix the login", owner: t.owner.principal, origin: "app",
      payer: { kind: "member", developerId: developerIdOf(t.owner.principal) }, now,
    }));
    expect(written.applied).toBe(true);
    expect(await bindSessionSurface({ store: t.world.store, now: () => t.world.clock.now }, { orgId: FAKE_COMPANY, sessionId, binding: { kind: "tracker_item", system: "linear", id: TICKET.id, url: TICKET.url } })).toBe("bound");
    const callers = new Map([[OWNER_ID, t.owner], [COOWNER_ID, t.coOwner], [READER_ID, t.reader]]);
    const deps = { flow: t.deps, store: t.world.store, personOf: async (account: { accountId: string }) => { const id = ACCOUNTS[account.accountId]; return id === undefined ? undefined : callers.get(id)?.principal; } };
    const prompt = (accountId: string, activityId: string, text = "Also log the request id", extra: Partial<TicketPromptInput> = {}) =>
      deliverTicketPrompt(deps, { account: { provider: "linear", tenant: "workspace-1", accountId }, ticket: TICKET, sessionId: "linear-session-1", activityId, text, stop: false, ...extra });
    return { t, prompt, deps };
  }

  it("a linked owner's prompt is the task's message from Linear: one note, recorded as Linear's, handed to the running step live and seen", async () => {
    const { t, prompt } = await ticketTask();
    t.world.machines.answered.length = 0;
    expect(await prompt("linear-owner", "activity-1")).toEqual({ outcome: "saved" });
    const [message] = (await t.read()).task.messages ?? [];
    expect(message).toMatchObject({ source: "linear", state: "seen", text: "Also log the request id" });
    expect(t.world.machines.answered).toHaveLength(1);
    expect(await t.operationStatus()).toBe("RUNNING");
  });

  it("while the plan waits for review the outcome says so (UX lane I), so the ticket's session can say the note does not change the plan; a running task says nothing of the kind", async () => {
    const { t, prompt } = await ticketTask();
    expect(await prompt("linear-owner", "activity-plan-0")).toEqual({ outcome: "saved" });
    const record = (await t.read()).task;
    const workflow = { ...((record as unknown as { workflow: Record<string, unknown> }).workflow), stage: "PLAN_REVIEW", state: "WAITING" };
    await t.world.store.update({ key: taskKey(t.task.taskId), ops: [change.set("workflow", JSON.parse(JSON.stringify(workflow)) as never)] });
    const answer = await prompt("linear-owner", "activity-plan-1");
    expect(answer).toMatchObject({ outcome: "saved", planWaits: { sessionId: expect.any(String) as string } });
  });

  it("is told seen once, by Linear's own activity id: a redelivery is the same message (one note, one live delivery, one token)", async () => {
    const { t, prompt } = await ticketTask();
    const seen: string[] = [];
    t.deps.onNotesSeen = async (_taskId, notes) => { seen.push(...notes.map((note) => `${note.channel}:${note.replyRef}`)); };
    expect(await prompt("linear-owner", "activity-2")).toEqual({ outcome: "saved" });
    t.world.machines.answered.length = 0;
    const keysAfterFirst = await t.keys();
    expect(await prompt("linear-owner", "activity-2")).toEqual({ outcome: "repeated" });
    expect(await t.keys()).toEqual(keysAfterFirst);
    expect(t.world.machines.answered).toHaveLength(0);
    expect(seen).toEqual(["linear:linear-session-1"]);
    expect((await t.read()).task.messages).toHaveLength(1);
  });

  it("a People co-owner is an owner too; a reader, an unlinked account and an account of nobody here deliver nothing and write nothing", async () => {
    const { t, prompt } = await ticketTask();
    await t.world.store.put({ item: { pk: `DEVTASK#${t.task.taskId}`, sk: "PEOPLE", revision: 2 } });
    expect(await prompt("linear-coowner", "activity-3")).toEqual({ outcome: "saved" });
    const before = await t.keys();
    expect(await prompt("linear-reader", "activity-4")).toEqual({ outcome: "not_yours" });
    expect(await prompt("linear-reader", "activity-5", "stop", { stop: true })).toEqual({ outcome: "not_yours" });
    expect(await prompt("linear-nobody", "activity-6")).toEqual({ outcome: "not_linked" });
    expect(await t.keys()).toEqual(before);
    expect(await t.operationStatus()).toBe("RUNNING");
  });

  it("an owner's message is refused in plain words when the task has finished, and a ticket with no task takes none", async () => {
    const { t, prompt, deps } = await ticketTask();
    await t.world.store.update({ key: taskKey(t.task.taskId), ops: [change.set("closedAt", new Date(t.world.clock.now).toISOString())] });
    const before = await t.keys();
    expect(await prompt("linear-owner", "activity-7")).toEqual({ outcome: "refused", words: TASK_MESSAGE_WORDS.closed });
    expect(await t.keys()).toEqual(before);
    expect(await deliverTicketPrompt(deps, { account: { provider: "linear", tenant: "workspace-1", accountId: "linear-owner" }, ticket: { id: "ENG-99", url: "https://linear.app/acme/issue/ENG-99/x" }, sessionId: "s", activityId: "activity-8", text: "hi", stop: false })).toEqual({ outcome: "no_task" });
  });

  it("Linear's stop signal is the existing Stop: the run is cancelled, the workspace is free, no hold stays open, the task waits for Retry; a repeat stops nothing more", async () => {
    const { t, prompt } = await ticketTask();
    expect(await prompt("linear-owner", "activity-9", "", { stop: true })).toEqual({ outcome: "stopped" });
    expect(await t.operationStatus()).toBe("CANCELLED");
    expect((await t.workspace())["activeOperationId"]).toBeNull();
    for (const key of (await t.keys()).filter((entry) => entry.includes("COST_HOLD"))) {
      const [pk, sk] = key.split("|") as [string, string];
      expect((await t.world.store.get({ pk, sk }))?.["status"] ?? "released").not.toBe("open");
    }
    const record = (await readTask(t.deps, t.task.taskId))!;
    expect(record.closedAt).toBeUndefined();
    expect(record.personStop).toBeDefined();
    const keys = await t.keys();
    expect(await prompt("linear-owner", "activity-9", "", { stop: true })).toEqual({ outcome: "stopped" });
    expect(await t.keys()).toEqual(keys);
  });

  it("a company admin who is not the task's owner may stop it from Linear, exactly as on the website (the live role is read); a plain member may not", async () => {
    const { t, deps } = await ticketTask();
    const ADMIN_ID = "person-admin-0000000001";
    const admin = t.person(ADMIN_ID, FAKE_COMPANY, "admin");
    const roles = new Map<string, "admin" | "member">([[ADMIN_ID, "admin"], [READER_ID, "member"]]);
    const withRoles = { ...deps, personOf: async (account: { accountId: string }) => (account.accountId === "linear-admin" ? admin.principal : await deps.personOf(account)),
      membershipOf: async (personId: string) => { const role = roles.get(personId); return role === undefined ? undefined : { companyId: FAKE_COMPANY, role }; } };
    const stop = (accountId: string, activityId: string) =>
      deliverTicketPrompt(withRoles, { account: { provider: "linear", tenant: "workspace-1", accountId }, ticket: TICKET, sessionId: "linear-session-1", activityId, text: "", stop: true });
    // Without its role the admin is nobody to this task (the gap this closes); the reader is a member, not an admin.
    expect(await stop("linear-reader", "activity-a1")).toEqual({ outcome: "not_yours" });
    // A role in another company is no role here.
    const elsewhere = await deliverTicketPrompt({ ...withRoles, membershipOf: async () => ({ companyId: OTHER, role: "admin" as const }) }, { account: { provider: "linear", tenant: "workspace-1", accountId: "linear-admin" }, ticket: TICKET, sessionId: "linear-session-1", activityId: "activity-a0", text: "", stop: true });
    expect(elsewhere).toEqual({ outcome: "not_yours" });
    expect(await t.operationStatus()).toBe("RUNNING");
    expect(await stop("linear-admin", "activity-a2")).toEqual({ outcome: "stopped" });
    expect(await t.operationStatus()).toBe("CANCELLED");
  });

  it("an erased person whose Linear link still resolves is refused on the company's live rule: no message, no Stop, nothing written", async () => {
    const erased = new Set<string>();
    const { t, prompt } = await ticketTask({
      access: (world) => hostedTaskAccess({
        companyId: FAKE_COMPANY, projectGrant: async () => true, storage: async () => world.store,
        membershipOf: async (personId) => (erased.has(personId) ? undefined : { companyId: FAKE_COMPANY, role: "member" }),
      }),
    });
    expect(await prompt("linear-owner", "activity-e1")).toEqual({ outcome: "saved" });
    erased.add(OWNER_ID);
    const before = await t.keys();
    t.world.machines.answered.length = 0;
    expect(await prompt("linear-owner", "activity-e2")).toEqual({ outcome: "not_yours" });
    expect(await prompt("linear-owner", "activity-e3", "", { stop: true })).toEqual({ outcome: "not_yours" });
    expect(await t.keys()).toEqual(before);
    expect(t.world.machines.answered).toHaveLength(0);
    expect(await t.operationStatus()).toBe("RUNNING");
  });

  it("a message never decides an approval or starts a run: only its note, count and token are written", async () => {
    const { t, prompt } = await ticketTask();
    const before = await t.keys();
    const workflow = JSON.stringify((await readTask(t.deps, t.task.taskId))!.workflow);
    expect(await prompt("linear-owner", "activity-10", "yes, approve it and start coding")).toEqual({ outcome: "saved" });
    expect(JSON.stringify((await readTask(t.deps, t.task.taskId))!.workflow)).toBe(workflow);
    expect((await t.keys()).filter((key) => !before.includes(key)).every((key) => key.includes("|NOTE#msg_") || key.endsWith("|MESSAGE_BUCKET"))).toBe(true);
  });
});

// ---- Opus review (2026-12-04): each message reaches the agent exactly once, a held answer is delivered once and never lost, only what reached the agent is "Seen", and an erased person is refused.

const noteRow = async (t: Awaited<ReturnType<typeof running>>, messageId: string) => (await t.world.store.get({ pk: `DEVTASK#${t.task.taskId}`, sk: `NOTE#${messageId}` }))!;
/** The worker answers every live steer with `outcome` (a Get ready run's `held`, a full one's `full`); a job is delivered as before. */
function steerAnswers(t: Awaited<ReturnType<typeof running>>, outcome: string): void {
  const deliver = t.world.machines.deliver.bind(t.world.machines);
  vi.spyOn(t.world.machines, "deliver").mockImplementation(async (machineId, invocation) => {
    if (invocation.kind !== "steer") return await deliver(machineId, invocation);
    t.world.machines.answered.push(structuredClone(invocation));
    return { duplicate: false, answer: { accepted: true, outcome } };
  });
}

describe("exactly once: a step's prompt and a live delivery never both get one message", () => {
  it("a message a step already took into its prompt (the task's mark passed it) is never also given live to that step", async () => {
    const t = await running();
    const transact = t.world.store.transact.bind(t.world.store);
    let taken = false;
    vi.spyOn(t.world.store, "transact").mockImplementation(async (items) => {
      const result = await transact(items);
      const saved = items.find((item) => item.kind === "put" && String(item.item["sk"]).startsWith("NOTE#msg_"));
      // The message's save just committed: a step starts with it in its prompt before the live delivery is tried (its transaction moves the task's mark past the note).
      if (!taken && result.applied && saved?.kind === "put") {
        taken = true;
        await t.world.store.update({ key: taskKey(t.task.taskId), ops: [change.set("threadNotesFedThrough", saved.item["receivedAt"] as string)] });
      }
      return result;
    });
    t.world.machines.answered.length = 0;
    const sent = body(await t.send(t.owner, "Use the retry helper")).message!;
    expect(t.world.machines.answered.filter((invocation) => invocation.kind === "steer")).toHaveLength(0);
    expect(sent["state"]).toBe("sent");
    const row = await noteRow(t, sent["messageId"] as string);
    expect(row["liveDeliveredAt"]).toBeUndefined();
    expect(row["liveClaim"]).toBeUndefined();
  });

  it("a live claim made after a step read the notes fails that step's commit; read again, the step leaves the claimed message to the live delivery, and takes it once the claim is given back", async () => {
    const t = await running();
    expect((await t.cancel(t.owner))?.statusCode).toBe(200);
    const sent = body(await t.send(t.owner, "Keep the old endpoint")).message!;
    const messageId = sent["messageId"] as string;
    const receivedAt = (await noteRow(t, messageId))["receivedAt"] as string;
    const nowMs = t.world.clock.now;
    const read = await stepNotes(t.world.store, (await readTask(t.deps, t.task.taskId))!, randomUUID(), { nowMs });
    expect(read.shownMessageIds).toEqual([messageId]);
    // The live delivery claims the message between the step's read and its commit.
    const claim = await claimLiveDelivery(t.world.store, t.task.taskId, { messageId, receivedAt }, nowMs);
    expect(claim).toBeDefined();
    // A second claim of the same message (a racing copy) gets nothing.
    expect(await claimLiveDelivery(t.world.store, t.task.taskId, { messageId, receivedAt }, nowMs)).toBeUndefined();
    const stale = notesFedUpdate(read);
    expect((await t.world.store.update({ key: taskKey(t.task.taskId), ops: stale.ops, condition: stale.condition })).applied).toBe(false);
    // Read again: the claimed message is not in the prompt, and the mark stays before it.
    const again = await stepNotes(t.world.store, (await readTask(t.deps, t.task.taskId))!, randomUUID(), { nowMs });
    expect(again.shownMessageIds).toEqual([]);
    expect(again.suffix).toBe("");
    expect(again.fedThrough).toBeUndefined();
    // The delivery was not taken: the claim is given back and the next step's prompt takes the message.
    expect(await endLiveClaim(t.world.store, t.task.taskId, messageId, claim!)).toBe(true);
    const third = await stepNotes(t.world.store, (await readTask(t.deps, t.task.taskId))!, randomUUID(), { nowMs });
    expect(third.shownMessageIds).toEqual([messageId]);
    const fed = notesFedUpdate(third);
    expect((await t.world.store.update({ key: taskKey(t.task.taskId), ops: fed.ops, condition: fed.condition })).applied).toBe(true);
    // Once a step has it, no live delivery can claim it.
    expect(await claimLiveDelivery(t.world.store, t.task.taskId, { messageId, receivedAt }, nowMs)).toBeUndefined();
  });
});

describe("a held or full live answer: delivered once, never lost", () => {
  it("held (kept for the very next AI prompt) is a delivery: the message is seen and given live, and no later step takes it as a new message", async () => {
    const t = await running();
    steerAnswers(t, "held");
    const sent = body(await t.send(t.owner, "Keep the old name")).message!;
    expect(sent).toMatchObject({ state: "seen", seenAt: expect.any(String) as unknown });
    const row = await noteRow(t, sent["messageId"] as string);
    expect(row["liveDeliveredAt"]).toBeDefined();
    expect(row["liveClaim"]).toBeUndefined();
    // The next step shows it only as already given to the running step, never as a fresh message.
    const next = await stepNotes(t.world.store, (await readTask(t.deps, t.task.taskId))!, randomUUID(), { nowMs: t.world.clock.now });
    expect(next.suffix).toContain('live_delivered="already given to the running step');
    expect((await t.read()).task.messages![0]).toMatchObject({ state: "seen" });
  });

  it("full (the run dropped it whole) is no delivery: the claim is given back, the message stays sent, and the next step's prompt takes it as a new message", async () => {
    const t = await running();
    steerAnswers(t, "full");
    const sent = body(await t.send(t.owner, "Keep the old name")).message!;
    expect(sent["state"]).toBe("sent");
    const row = await noteRow(t, sent["messageId"] as string);
    expect(row["liveDeliveredAt"]).toBeUndefined();
    expect(row["seenAt"]).toBeUndefined();
    expect(row["liveClaim"]).toBeUndefined();
    const next = await stepNotes(t.world.store, (await readTask(t.deps, t.task.taskId))!, randomUUID(), { nowMs: t.world.clock.now });
    expect(next.shownMessageIds).toEqual([sent["messageId"]]);
    expect(next.suffix).not.toContain("live_delivered");
  });
});

describe("Seen means it reached the agent: messages the prompt had no room for wait, and say so", () => {
  it("a step whose 8 KB section is full takes the oldest messages whole, marks only those seen, and leaves the rest sent with plain words for the next step", async () => {
    const t = await running();
    expect((await t.cancel(t.owner))?.statusCode).toBe(200);
    const ids: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const sent = body(await t.send(t.owner, `message ${index}: ${"x".repeat(1_880)}`)).message!;
      ids.push(sent["messageId"] as string);
      t.world.clock.now += 1_000;
    }
    await retryBlockedStep(t.deps, t.task.taskId);
    const resumed = (await t.workspace())["activeOperationId"] as string;
    const prompt = JSON.stringify(await t.world.store.get(t.location.operationKey(resumed)));
    const listed = (await t.read()).task.messages!;
    const seen = listed.filter((message) => message["state"] === "seen").map((message) => message["messageId"]);
    const waiting = listed.filter((message) => message["state"] === "sent");
    expect(seen.length).toBeGreaterThan(0);
    expect(waiting.length).toBeGreaterThan(0);
    // The oldest are the ones taken, in order; every seen message is in the prompt, and no waiting one is.
    expect(seen).toEqual(ids.slice(0, seen.length));
    for (let index = 0; index < 6; index += 1) expect(prompt.includes(`message ${index}:`)).toBe(index < seen.length);
    for (const message of waiting) expect(message["detail"]).toBe(TASK_MESSAGE_WORDS.waiting);
    // The task's mark stays before the waiting messages, so the next step reads them.
    const task = (await readTask(t.deps, t.task.taskId))!;
    const next = await stepNotes(t.world.store, task, randomUUID(), { nowMs: t.world.clock.now });
    expect(next.shownMessageIds).toEqual(ids.slice(seen.length, seen.length + next.shownMessageIds!.length));
    expect(next.shownMessageIds!.length).toBeGreaterThan(0);
  });
});

describe("an erased person is refused: a message or a Stop from them does nothing", () => {
  it("refuses a message and a Stop from the task's own person once they are erased (removed from the company), on the company's live rule, and writes nothing", async () => {
    const erased = new Set<string>();
    const t = await running({
      access: (world) => hostedTaskAccess({
        companyId: FAKE_COMPANY, projectGrant: async () => true,
        membershipOf: async (personId) => (erased.has(personId) ? undefined : { companyId: FAKE_COMPANY, role: "member" }),
        storage: async () => world.store,
      }),
    });
    // Before the erase, they may (the control).
    expect((await t.send(t.owner, "before"))?.statusCode).toBe(201);
    erased.add(OWNER_ID);
    const before = await t.keys();
    t.world.machines.answered.length = 0;
    expect((await t.send(t.owner, "after the erase"))?.statusCode).toBe(404);
    expect((await t.cancel(t.owner))?.statusCode).toBe(404);
    // The same rule from any surface (Slack and Linear call these directly): no standing, and the stop is refused as a missing task.
    const task = await readTask(t.deps, t.task.taskId);
    expect(await messageStandingOf(t.deps, { principal: t.owner.principal }, task)).toBeUndefined();
    await expect(stopTaskOnRequest(t.deps, { principal: t.owner.principal }, t.task.taskId, () => ({ requestId: randomUUID() }))).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
    expect(await t.keys()).toEqual(before);
    expect(t.world.machines.answered).toHaveLength(0);
    expect(await t.operationStatus()).toBe("RUNNING");
  });
});

describe("canMessage on the task read: the same answer as the message route, for every kind of caller", () => {
  const PEOPLE_OWNER = "person-people-owner-0001";
  const COMMENTER = "person-commenter-000001";
  const VIEWER = "person-viewer-0000000001";
  const CHANNEL_MEMBER = "person-channel-member-01";
  const STORED_SHARE = "person-stored-share-0001";
  const ADMIN = "person-admin-not-owner01";
  const ERASED = "person-erased-0000000001";
  const STRANGER = "person-stranger-00000001";

  /** The company's rule with every kind of caller: owners act (the task's person and People owners); People commenters and viewers, a channel share's member, a stored share's viewer and the company admin only read. */
  function everyCallerRule(world: FakeWorld): TaskFlowDeps["access"] {
    const owners = new Set([PEOPLE_OWNER]);
    const readers = new Set([COMMENTER, VIEWER, CHANNEL_MEMBER, STORED_SHARE, ADMIN]);
    const owns = (personId: string, task: { developerId: string }) => personId !== ERASED && (personId === task.developerId || owners.has(personId));
    return {
      ...createOwnerTaskAccess(),
      async checkStart(principal) { return principal.personId === ERASED ? { allowed: false, code: "FORBIDDEN", message: "not a member" } : { allowed: true }; },
      async canAct(principal, task) { return owns(principal.personId, task); },
      async canRead(principal, task) { return owns(principal.personId, task) || readers.has(principal.personId); },
      async ownerActing(principal, task) {
        if (!owns(principal.personId, task)) return undefined;
        if (principal.personId === task.developerId) return { actorId: task.ownerKey };
        const revision = (await world.store.get({ pk: `DEVTASK#${task.taskId}`, sk: "PEOPLE" }))?.["revision"];
        return { actorId: `owner:${principal.personId}`, items: [{ kind: "check", key: { pk: `DEVTASK#${task.taskId}`, sk: "PEOPLE" }, condition: when.eq("revision", revision as number) }] };
      },
    };
  }

  const TABLE: ReadonlyArray<[string, string, CompanyMembership["role"] | null, boolean]> = [
    ["owner", OWNER_ID, "member", true],
    ["People owner", PEOPLE_OWNER, "member", true],
    ["People commenter", COMMENTER, "member", false],
    ["People viewer", VIEWER, "member", false],
    ["channel-share member", CHANNEL_MEMBER, "member", false],
    ["stored-share viewer", STORED_SHARE, "member", false],
    ["company admin who is not the owner", ADMIN, "admin", false],
    ["erased person (removed: no membership)", ERASED, null, false],
    ["stranger (another company)", STRANGER, "member", false],
  ];

  it.each(TABLE)("%s: canMessage and POST agree", async (_label, personId, role, expected) => {
    const t = await running({ access: everyCallerRule });
    await t.world.store.put({ item: { pk: `DEVTASK#${t.task.taskId}`, sk: "PEOPLE", revision: 2 } });
    const caller = personId === OWNER_ID ? t.owner : t.person(personId, personId === STRANGER ? OTHER : FAKE_COMPANY, role);
    const read = await t.routes.route(get(`/v1/dev/tasks/${t.task.taskId}`), caller);
    const canMessage = read?.statusCode === 200 ? (JSON.parse(read.body) as { task: { canMessage?: boolean } }).task.canMessage : undefined;
    const posted = await t.send(caller, "a note");
    const allowed = posted?.statusCode === 201;
    expect(allowed).toBe(expected);
    // Whoever can read the task is told exactly what POST does; whoever cannot read it is told nothing, and POST refuses them too.
    if (read?.statusCode === 200) expect(canMessage).toBe(allowed);
    else expect(allowed).toBe(false);
  });

  it("is true only while the task is open and building: the owner of a finished task reads false and POST refuses", async () => {
    const t = await running({ access: everyCallerRule });
    expect((await t.read()).task).toMatchObject({ canMessage: true });
    await t.world.store.update({ key: taskKey(t.task.taskId), ops: [change.set("closedAt", new Date(t.world.clock.now).toISOString())] });
    expect(((await t.read()).task as { canMessage?: boolean }).canMessage).toBe(false);
    expect((await t.send(t.owner, "too late"))?.statusCode).toBe(400);
  });
});

// ONE-PLAN 1210 (lane sources): a person's review comment on Rovara's pull request is a request on the task, through the one message path.
describe("a GitHub review comment on Rovara's pull request is a request on the task", () => {
  const GITHUB_OWNER = "gh-owner";
  const event = (overrides: Partial<ReviewCommentEvent> = {}, taskId = ""): ReviewCommentEvent => ({
    taskId, repositoryUrl: "https://github.com/example/demo", number: 7, kind: "review_comment", commentId: "555", body: "Please rename this helper",
    author: { login: "maya", id: GITHUB_OWNER, type: "User" }, path: "src/a.ts", line: 12, ...overrides,
  });
  async function review(options: { permission?: string | undefined } = {}) {
    const t = await running();
    const accounts = new Map<string, { principal: ReturnType<typeof testOwnerPrincipal> }>([
      [GITHUB_OWNER, t.owner], ["gh-reader", t.reader], ["gh-other", t.outsider],
    ].map(([id, caller]) => [id as string, { principal: (caller as { principal: ReturnType<typeof testOwnerPrincipal> }).principal }]));
    const permissions: Array<[string, string]> = [];
    const deps = {
      flow: t.deps,
      permissionOf: async (url: string, login: string) => { permissions.push([url, login]); return "permission" in options ? options.permission : "write"; },
      personOf: async (account: { accountId: string; provider: string; tenant: string }) => account.provider === "github" ? accounts.get(account.accountId)?.principal : undefined,
      taskUrl: (taskId: string) => `https://app.example/tasks/${taskId}`,
    };
    const deliver = (overrides: Partial<ReviewCommentEvent> = {}) => deliverReviewRequest(deps, event(overrides, t.task.taskId));
    return { t, deliver, permissions };
  }
  const SAID_LIMIT = (reply: string | undefined) => { if (reply !== undefined) { expect(reply.length).toBeLessThanOrEqual(200); expect(reply).not.toMatch(/[\p{Cc}@]/u); } };

  it("a linked owner with write access: the comment is saved as the task's message (shown as a web message), and one fixed reply with the task link is the answer", async () => {
    const { t, deliver, permissions } = await review();
    const result = await deliver();
    expect(result.outcome).toBe("requested");
    expect(result.reply).toContain("I'll work it into this task's next step.");
    expect(result.reply).toContain(`https://app.example/tasks/${t.task.taskId}`);
    SAID_LIMIT(result.reply);
    expect(permissions).toEqual([["https://github.com/example/demo", "maya"]]);
    expect(await t.noteKeys()).toHaveLength(1);
    const read = await t.read();
    expect(read.task.messages).toEqual([expect.objectContaining({ source: "web", text: "GitHub review comment on src/a.ts:12: Please rename this helper" })]);
  });

  it("the same comment again is the same message: nothing more is saved or said", async () => {
    const { t, deliver } = await review();
    expect((await deliver()).outcome).toBe("requested");
    const again = await deliver();
    expect(again).toEqual({ outcome: "repeated" });
    expect(await t.noteKeys()).toHaveLength(1);
  });

  it("a person without write access (or whose access cannot be read) is not acted on and not answered: nothing saved", async () => {
    for (const permission of ["read", "none", undefined]) {
      const { t, deliver } = await review({ permission });
      expect(await deliver(), String(permission)).toEqual({ outcome: "no_write_access" });
      expect(await t.noteKeys()).toEqual([]);
    }
  });

  it("a bot, an app, and Rovara's own reply are never a request, and the host is not even asked about them", async () => {
    const { t, deliver, permissions } = await review();
    expect(await deliver({ author: { login: "dependabot[bot]", id: GITHUB_OWNER, type: "Bot" } })).toEqual({ outcome: "not_a_person" });
    expect(await deliver({ body: `Got your comment.\n\n${ROVARA_REPLY_MARKER}` })).toEqual({ outcome: "not_a_person" });
    expect(permissions).toEqual([]);
    expect(await t.noteKeys()).toEqual([]);
  });

  it("a writer who is not linked to a Rovara member is told once, in fixed words, how to link; one linked in another company is the same", async () => {
    const { t, deliver } = await review();
    const unlinked = await deliver({ author: { login: "zed", id: "gh-nobody", type: "User" } });
    expect(unlinked.outcome).toBe("not_linked");
    expect(unlinked.reply).toContain("Link your GitHub account in Rovara");
    SAID_LIMIT(unlinked.reply);
    expect((await deliver({ author: { login: "otto", id: "gh-other", type: "User" } })).outcome).toBe("not_linked");
    expect(await t.noteKeys()).toEqual([]);
  });

  it("a linked member who only READS the task is told it is the owner's to ask for, and nothing is saved", async () => {
    const { t, deliver } = await review();
    const result = await deliver({ author: { login: "rae", id: "gh-reader", type: "User" } });
    expect(result.outcome).toBe("not_yours");
    expect(result.reply).toContain("Only the person this task runs for");
    SAID_LIMIT(result.reply);
    expect(await t.noteKeys()).toEqual([]);
  });

  it("an empty comment is nothing, and a finished task answers in its own fixed words (never a silent drop)", async () => {
    const { t, deliver } = await review();
    expect(await deliver({ body: "   " })).toEqual({ outcome: "empty" });
    await t.world.store.update({ key: taskKey(t.task.taskId), ops: [change.set("closedAt", new Date(t.world.clock.now).toISOString())] });
    const closed = await deliver({ commentId: "556" });
    expect(closed.outcome).toBe("refused");
    expect(closed.reply).toBe(TASK_MESSAGE_WORDS.closed);
  });
});

