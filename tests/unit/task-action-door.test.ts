// ONE-PLAN 1210 (Code API 1.46): the task view's ONE action door, `POST /v1/dev/tasks/{taskId}/actions/{actionId}` `{ requestId, version?, confirmed? }`. Cloud posts every button of the new task page here; without the route Approve, Merge, Retry, Keep going
// and Close answered "route not found" (501). Each rule of the door, tested through the deployed developer routes on a hosted core with a real task:
//   1. every action id is the registry's: a known id is judged (never "unknown"), an id Code does not know is 404 `unknown_action`, a link action (an `href`) is 400 `link_action` and never posted;
//   2. the same effect as the move's old route (send back, retry, retry the reviews, stop, close), and the plan decision is the old `workflow/decision` call;
//   3. nobody is widened: a caller who may not act gets the very refusal the old route gives (code, status and reason), a stranger is told "no such task", a script token is not served;
//   4. a view that moved on is 409 with the current version, told only to a person who may act, and nothing is written;
//   5. a double press (one after the other, or at once) acts once, a different request id after the move is refused;
//   6. a move with a confirm (close) waits for `confirmed`, and writes nothing until then;
//   7. the answer is the task's view as it now stands (what Cloud reads as done).
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  TASK_ACTION_IDS, WorkflowSnapshotSchema, agentXError, WorkflowDecisionRequestSchema, orgProjectCatalogKey, parseTaskView, projectRevisionKey,
  type JsonValue, type ProjectDefinition, type WorkflowSnapshot,
} from "@agentx/contracts";
import { ROUTES, TASK_ACTION_PRESS_EXAMPLE, TaskActionPressReadSchema, TaskActionPressRequestSchema, routeIdOf } from "@preplabsai/rovara-code-api";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { TASK_ACTION_DOOR_PATH, taskActionDoorAnswer } from "../../packages/broker/src/core-host/task-action-door.js";
import { webPlanHostFor } from "../../packages/broker/src/core-host/task-action-routes.js";
import { developerIdOf } from "../../packages/broker/src/core/sessions/create.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";
import { blockedReview, code, plain, report } from "../support/task-actions-world.js";

const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });
const WIRED: CoreDevWiring = { origin: () => "https://api.example", scriptTokens: { enabled: () => true }, taskActions: { roundCap: async () => undefined } };
const post = (path: string, body: unknown = {}) => ({ method: "POST", path, headers: {}, body: JSON.stringify(body) });
const get = (path: string) => ({ method: "GET", path, headers: {}, body: "" });
const wf = (extra: Record<string, unknown>): WorkflowSnapshot => WorkflowSnapshotSchema.parse({ ...blockedReview(), blockReason: undefined, ...extra });
/** The answer's JSON, as far as these tests read it. */
interface AnswerBody { error?: { code?: string; message?: string; reason?: string; writes?: string; version?: number }; view?: { id?: string; version?: number }; confirm?: string; [member: string]: unknown }
type Answer = { status: number; body: AnswerBody };

/** A hosted core with one task started by `own` (the company's owner), and `put` to place its workflow in a state. */
async function hosted() {
  const world: FakeWorld = createFakeWorld();
  await world.store.put({ item: { ...projectRevisionKey(FAKE_COMPANY, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
  await world.store.put({ item: { ...orgProjectCatalogKey(FAKE_COMPANY, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
  const access: TaskFlowDeps["access"] = {
    ...createOwnerTaskAccess(),
    ownerActing: async (principal, task) => (principal.personId === task.developerId || developerIdOf(principal) === task.developerId ? { actorId: task.ownerKey } : undefined),
  };
  const app: CoreHostApp = createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access, repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const } }),
  });
  const member = new Map<string, CompanyMembership>();
  const companyOf = vi.fn(async (caller: DeployedCaller) => member.get(caller.principal.personId + caller.principal.companyId));
  const own: DeployedCaller = { principal: testOwnerPrincipal({ companyId: FAKE_COMPANY }), client: "web", webApp: true };
  member.set(own.principal.personId + FAKE_COMPANY, { companyId: FAKE_COMPANY, role: "owner" });
  /** Another person of the company: an admin, or a plain member (neither runs the task). */
  const person = (personId: string, role: CompanyMembership["role"]): DeployedCaller => {
    const caller: DeployedCaller = { ...own, principal: { ...own.principal, personId, displayName: personId } };
    member.set(personId + FAKE_COMPANY, { companyId: FAKE_COMPANY, role });
    return caller;
  };
  const routes = createCoreDevRoutes({ app, companyOf, wiring: () => WIRED });
  const runtime = await app.runtimeFor(FAKE_COMPANY);
  const { task } = await runtime.flow.start({ principal: own.principal, client: "test", origin: "app" }, { requestId: randomUUID(), project: "payments", instructions: "Add a /health endpoint", workflow: true, workflowPath: "QUICK" });
  const put = async (workflow: WorkflowSnapshot, extra: Record<string, unknown> = {}) => {
    const record = (await world.store.get(taskKey(task.taskId))) as unknown as Record<string, unknown> & { workflow: WorkflowSnapshot };
    const next = WorkflowSnapshotSchema.parse({ ...workflow, taskId: task.taskId, ownerId: record.workflow.ownerId });
    await world.store.put({ item: { ...record, ...extra, workflow: plain(next) as unknown as JsonValue } as never });
    // The task starts with its first step in the workspace: it is over, so a move finds the workspace idle (a busy one is "try again in a moment", which the moves' own tests cover).
    const workspace = (await world.store.get(workspaceKey(FAKE_COMPANY, record["workspaceId"] as string))) as unknown as Record<string, unknown>;
    if (typeof workspace["activeOperationId"] === "string") {
      const operation = (await world.store.get(operationKey(FAKE_COMPANY, record["workspaceId"] as string, workspace["activeOperationId"]))) as unknown as Record<string, unknown>;
      await world.store.put({ item: { ...operation, status: "SUCCEEDED" } as never });
    }
    await world.store.put({ item: { ...workspace, status: "READY", activeOperationId: null } as never });
  };
  const call = async (request: ReturnType<typeof post>, caller: DeployedCaller = own): Promise<Answer> => {
    const answer = (await routes.route(request, caller))!;
    return { status: answer.statusCode, body: answer.body === "" ? {} : JSON.parse(answer.body) as AnswerBody };
  };
  const taskId = task.taskId;
  const door = (actionId: string, body: Record<string, unknown> = {}, caller?: DeployedCaller) => call(post(`/v1/dev/tasks/${taskId}/actions/${actionId}`, { requestId: randomUUID(), ...body }), caller);
  const old = (tail: string, body: Record<string, unknown>, caller?: DeployedCaller) => call(post(`/v1/dev/tasks/${taskId}/${tail}`, body), caller);
  const record = async () => (await world.store.get(taskKey(taskId))) as unknown as { workflow?: WorkflowSnapshot; closedAt?: string; workspaceId: string };
  /** What a move left behind, to compare two worlds: where the workflow is, whether the task is closed, and the operations the workspace holds. */
  const effect = async () => {
    const stored = await record();
    return { stage: stored.workflow?.stage, state: stored.workflow?.state, revision: stored.workflow?.revision, closed: stored.closedAt !== undefined, operations: (await workspaceOperations(runtime.flow.deps, stored.workspaceId)).map((operation) => `${operation.workflowMode ?? "-"}:${operation.status}`).sort() };
  };
  const audits = () => world.audit.length;
  return { world, own, person, put, call, door, old, record, effect, audits, taskId, runtime, routes };
}

const reviewsFailed = () => blockedReview({}, [report("CRITIC", "FAILED", []), report("SECURITY", "PASS", [])]);
const stoppedStep = () => wf({ stage: "PLAN", state: "BLOCKED", revision: 6, blockReason: "The step failed.", candidate: undefined, reviews: undefined, pullRequests: undefined });
const running = () => wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 });

describe("the route's row", () => {
  const row = ROUTES.find((route) => routeIdOf(route) === "tasks.action")!;
  it("is a POST under the moves' own scope with a strict request, a tolerant answer and examples that read with them", () => {
    expect([row.method, row.path, row.requires]).toEqual(["POST", "/v1/dev/tasks/{taskId}/actions/{actionId}", "tasks:act"]);
    expect(row.request!.safeParse(TASK_ACTION_PRESS_EXAMPLE.request).success).toBe(true);
    expect(row.request!.safeParse({ requestId: "not-a-uuid" }).success).toBe(false);
    expect(row.request!.safeParse({ ...TASK_ACTION_PRESS_EXAMPLE.request, extra: 1 }).success).toBe(false);
    expect(TaskActionPressRequestSchema.safeParse({ requestId: randomUUID(), version: 3, confirmed: true }).success).toBe(true);
    expect(TaskActionPressRequestSchema.safeParse({ requestId: randomUUID(), confirmed: false }).success).toBe(false);
    expect(row.response!.safeParse(TASK_ACTION_PRESS_EXAMPLE.response).success).toBe(true);
    expect(TaskActionPressReadSchema.safeParse({}).success).toBe(true);
    expect(TaskActionPressReadSchema.safeParse({ confirm: "Close this task. This cannot be undone.", aNewerMember: 1 }).success).toBe(true);
    expect(row.errors).toContainEqual({ code: "TASK_ACTION_STALE", status: 409 });
  });
  it("is the path the broker mounts", () => {
    expect(TASK_ACTION_DOOR_PATH.exec(`/v1/dev/tasks/${randomUUID()}/actions/plan.approve`)?.[2]).toBe("plan.approve");
    expect(TASK_ACTION_DOOR_PATH.test(`/v1/dev/tasks/${randomUUID()}/actions/Plan.Approve`)).toBe(false);
  });
});

describe("every action id is the registry's", () => {
  it("answers a known id with the registry's judgement (never unknown) on a task that does not offer it, and nothing is written", async () => {
    const world = await hosted();
    await world.put(running());
    const before = [await world.effect(), world.audits()];
    // A running task offers its Stop and its Close (a confirm) to its owner: every other id is not on offer.
    for (const id of TASK_ACTION_IDS.filter((entry) => entry !== "task.stop" && entry !== "task.close")) {
      const answer = await world.door(id);
      expect(answer.body.error?.reason, id).not.toBe("unknown_action");
      expect([answer.status, answer.body.error?.code, answer.body.error?.reason, answer.body.error?.writes], id).toEqual([409, "TASK_ACTION_NOT_OFFERED", "not_offered", "none"]);
    }
    expect([await world.effect(), world.audits()]).toEqual(before);
  });

  it("answers an id Code does not know 404 NOT_FOUND with the reason unknown_action, in words that are not the missing route's", async () => {
    const world = await hosted();
    await world.put(running());
    for (const id of ["plan.maybe", "keep_going", "a", "github.reconnect"]) {
      const answer = await world.door(id);
      expect([answer.status, answer.body.error?.code, answer.body.error?.reason, answer.body.error?.writes], id).toEqual([404, "NOT_FOUND", "unknown_action", "none"]);
      expect(answer.body.error?.message).not.toBe("route not found");
    }
    // A malformed id is not this route at all: the router's own unmatched answer.
    expect(await world.routes.route(post(`/v1/dev/tasks/${world.taskId}/actions/Not_An_Id`, { requestId: randomUUID() }), world.own)).toBeUndefined();
  });

  it("refuses a link action (an id the view carries with an href) 400 link_action, and an id nobody carries stays unknown", async () => {
    const door = vi.fn();
    const base = { body: { requestId: randomUUID() }, taskId: randomUUID(), door, membership: { companyId: FAKE_COMPANY, role: "owner" as const }, caller: {} as DeployedCaller, view: async () => { throw new Error("not asked"); } };
    const link = { id: "github.reconnect", label: "Reconnect GitHub", allowed: true, href: "https://example.com/connect" };
    await expect(taskActionDoorAnswer({ ...base, actionId: "github.reconnect", viewActions: async () => [{ id: "plan.approve", label: "Approve", allowed: true }, link] })).rejects.toMatchObject({ code: "CONFIG_INVALID", statusCode: 400, detail: { reason: "link_action", writes: "none" } });
    await expect(taskActionDoorAnswer({ ...base, actionId: "github.reconnect", viewActions: async () => [{ id: "github.reconnect", label: "Reconnect GitHub", allowed: true }] })).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404, detail: { reason: "unknown_action" } });
    await expect(taskActionDoorAnswer({ ...base, actionId: "github.reconnect", viewActions: async () => { throw new Error("view unreadable"); } })).rejects.toMatchObject({ code: "NOT_FOUND", detail: { reason: "unknown_action" } });
    // A person with no standing on the task hears that there is no such task, not that the id is unknown.
    await expect(taskActionDoorAnswer({ ...base, actionId: "github.reconnect", viewActions: async () => { throw agentXError("TASK_NOT_FOUND", "no task of yours"); } })).rejects.toMatchObject({ code: "TASK_NOT_FOUND", statusCode: 404 });
    expect(door).not.toHaveBeenCalled();
  });

  it("reads the body strictly: a requestId that is not a UUID, a version that is not a count and an unknown member are 400", async () => {
    const world = await hosted();
    await world.put(stoppedStep());
    for (const body of [{ requestId: "nope" }, { requestId: randomUUID(), version: -1 }, { requestId: randomUUID(), version: 1.5 }, { requestId: randomUUID(), confirmed: false }, { requestId: randomUUID(), values: { reason: "x" } }]) {
      const answer = await world.call(post(`/v1/dev/tasks/${world.taskId}/actions/step.retry`, body));
      expect([answer.status, answer.body.error?.code], JSON.stringify(body)).toEqual([400, "CONFIG_INVALID"]);
    }
    expect((await world.effect()).operations.length).toBeGreaterThan(0);
  });
});

describe("the same effect as the move's old route", () => {
  it("send back: the coding step starts again, as POST .../workflow/send-back does", async () => {
    const through = await hosted(); const direct = await hosted();
    await through.put(blockedReview()); await direct.put(blockedReview());
    const before = await through.effect();
    const viaDoor = await through.door("work.send-back", { version: 6 });
    const viaOld = await direct.old("workflow/send-back", { requestId: randomUUID(), expectedRevision: 6, instructions: "Fix the review findings." });
    expect([viaDoor.status, viaOld.status], JSON.stringify([viaDoor, viaOld])).toEqual([200, 200]);
    expect(await through.effect()).toEqual(await direct.effect());
    expect(await through.effect()).not.toEqual(before);
  });

  it("retry: the stopped step runs again, as POST .../workflow/retry does", async () => {
    const through = await hosted(); const direct = await hosted();
    await through.put(stoppedStep()); await direct.put(stoppedStep());
    const before = await through.effect();
    const viaDoor = await through.door("step.retry", { version: 6 });
    const viaOld = await direct.old("workflow/retry", { requestId: randomUUID(), expectedRevision: 6, instructions: "Retry the blocked workflow step." });
    expect([viaDoor.status, viaOld.status], JSON.stringify([viaDoor, viaOld])).toEqual([200, 200]);
    expect(await through.effect()).toEqual(await direct.effect());
    expect(await through.effect()).not.toEqual(before);
  });

  it("retry the reviews: the review runs again on the same code, as POST .../workflow/review does", async () => {
    const through = await hosted(); const direct = await hosted();
    await through.put(reviewsFailed()); await direct.put(reviewsFailed());
    const before = await through.effect();
    const viaDoor = await through.door("task.review", { version: 6 });
    const viaOld = await direct.old("workflow/review", { requestId: randomUUID(), instructions: "Retry the blocked workflow step.", expectedRevision: 6, candidateDigest: code.digest });
    expect([viaDoor.status, viaOld.status], JSON.stringify([viaDoor, viaOld])).toEqual([200, 200]);
    expect(await through.effect()).toEqual(await direct.effect());
    expect((await through.effect()).operations.length).toBeGreaterThan(before.operations.length);
  });

  it("stop: the running step is stopped, as POST .../cancel does", async () => {
    const through = await hosted(); const direct = await hosted();
    await through.put(running()); await direct.put(running());
    const viaDoor = await through.door("task.stop");
    const viaOld = await direct.old("cancel", { requestId: randomUUID() });
    expect([viaDoor.status, viaOld.status], JSON.stringify([viaDoor, viaOld])).toEqual([200, 200]);
    expect(await through.effect()).toEqual(await direct.effect());
    expect(typeof (await through.record() as { personStop?: unknown }).personStop).toBe("object");
  });

  it("close: waits for the person's yes, then closes the task, as POST .../close does", async () => {
    const through = await hosted(); const direct = await hosted();
    await through.put(stoppedStep()); await direct.put(stoppedStep());
    const held = await through.door("task.close", { version: 6 });
    expect(held.status).toBe(200);
    expect(typeof held.body["confirm"]).toBe("string");
    expect(held.body.confirm?.length).toBeGreaterThan(0);
    expect(held.body.confirm?.length).toBeLessThanOrEqual(300);
    expect(held.body["view"]).toBeUndefined();
    expect((await through.record()).closedAt).toBeUndefined();
    const closed = await through.door("task.close", { version: 6, confirmed: true });
    const viaOld = await direct.old("close", { requestId: randomUUID() });
    expect([closed.status, viaOld.status]).toEqual([200, 200]);
    expect((await through.record()).closedAt).toBeDefined();
    expect({ ...(await through.effect()), revision: 0 }).toEqual({ ...(await direct.effect()), revision: 0 });
  });

  it("a plan decision is the old workflow-decision call, made for the person with what the card showed (the approval's reason, the run limit and the checks the person accepted)", async () => {
    const decide = vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined);
    const runtime = { companyId: FAKE_COMPANY } as never;
    const deployed: DeployedCaller = { principal: testOwnerPrincipal({ companyId: FAKE_COMPANY }), client: "web", webApp: true };
    const host = webPlanHostFor({ runtime, wiring: { ...WIRED, workflowDecision: decide }, deployed })!;
    const task = { taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6" } as never;
    const requestId = randomUUID();
    const digest = "a".repeat(64);
    expect(await host.decide({ caller: { principal: deployed.principal }, task, outcome: "approve", binding: { revision: 3, digest }, requestId, selectedOptionalCheckIds: ["lint"], acknowledgedRunLimitUsd: 12, acknowledgedNotInPlan: true, trustedCheckIds: ["unit"] })).toEqual({ status: "decided" });
    const [caller, taskId, request] = decide.mock.calls[0] as unknown as [{ principal: unknown; orgId: string; webApp?: true }, string, unknown];
    expect(caller).toMatchObject({ orgId: FAKE_COMPANY, principal: { personId: deployed.principal.personId }, webApp: true });
    expect(taskId).toBe("8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6");
    expect(WorkflowDecisionRequestSchema.safeParse(request).success).toBe(true);
    expect(request).toEqual({ requestId, expectedRevision: 3, artifactDigest: digest, decision: "APPROVE", reason: "Approved on the task page.", selectedOptionalCheckIds: ["lint"], trustedCheckIds: ["unit"], acknowledgedRunLimitUsd: 12, acknowledgedNotInPlan: true });
    await host.decide({ caller: { principal: deployed.principal }, task, outcome: "request_changes", binding: { revision: 3, digest }, requestId, reason: "Rename it" });
    expect(decide.mock.calls[1]![2]).toMatchObject({ decision: "REQUEST_CHANGES", reason: "Rename it" });
    await host.decide({ caller: { principal: deployed.principal }, task, outcome: "reject", binding: { revision: 3, digest }, requestId, reason: "No" });
    expect(decide.mock.calls[2]![2]).toMatchObject({ decision: "REJECT" });
    // What the old route refuses, the press refuses: nothing is caught here.
    decide.mockRejectedValueOnce(Object.assign(new Error("no task"), { code: "TASK_NOT_FOUND" }));
    await expect(host.decide({ caller: { principal: deployed.principal }, task, outcome: "approve", binding: { revision: 3, digest }, requestId })).rejects.toThrow("no task");
    expect(await host.decide({ caller: { principal: deployed.principal }, task, outcome: "approve", binding: { revision: 3 }, requestId })).toEqual({ status: "refused", reason: "stale" });
    expect(webPlanHostFor({ runtime, wiring: WIRED, deployed })).toBeUndefined();
  });
});

describe("nobody is widened", () => {
  it("a caller who may not act is refused as the old route refuses them, and nothing is written (an admin who is not the owner: the same answer; a member who only reads: told it is not theirs, where the old route says no such task)", async () => {
    const world = await hosted();
    await world.put(blockedReview());
    const before = [await world.effect(), world.audits()];
    const [admin, member] = [world.person("an-admin", "admin"), world.person("a-member", "member")];
    const sendBack = { requestId: randomUUID(), expectedRevision: 6, instructions: "Fix the review findings." };
    const adminDoor = await world.door("work.send-back", { version: 6 }, admin);
    const adminOld = await world.old("workflow/send-back", sendBack, admin);
    expect([adminDoor.status, adminDoor.body.error?.code]).toEqual([adminOld.status, adminOld.body.error?.code]);
    expect(adminDoor.status).toBeGreaterThanOrEqual(400);
    const memberDoor = await world.door("work.send-back", { version: 6 }, member);
    expect([memberDoor.status, memberDoor.body["error"]]).toMatchObject([403, { code: "FORBIDDEN", reason: "not_yours", writes: "none" }]);
    // The Stop's old route says the same to a reader (the registry's rule is the old rule of each move).
    const stopDoor = await world.door("task.stop", {}, member);
    const stopOld = await world.old("cancel", { requestId: randomUUID() }, member);
    expect([stopDoor.status, stopDoor.body.error?.code]).toEqual([stopOld.status, stopOld.body.error?.code]);
    expect([await world.effect(), world.audits()]).toEqual(before);
  });

  it("an id nobody carries, a link and a stale version are told to a reader only as the registry tells it: no version, no sign of the task's actions", async () => {
    const world = await hosted();
    await world.put(blockedReview());
    const member = world.person("a-member", "member");
    for (const [id, body] of [["work.send-back", { version: 1 }], ["work.send-back", {}], ["plan.maybe", {}], ["github.reconnect", {}]] as const) {
      const answer = await world.door(id, body, member);
      expect(answer.status, id).toBeGreaterThanOrEqual(400);
      expect(answer.body.error?.version, id).toBeUndefined();
      expect(answer.body.error?.code, id).not.toBe("TASK_ACTION_STALE");
    }
    // A task that does not exist is no such task, whatever is sent.
    const nothing = await world.call(post(`/v1/dev/tasks/${randomUUID()}/actions/work.send-back`, { requestId: randomUUID(), version: 1 }));
    expect([nothing.status, nothing.body.error?.code]).toEqual([404, "TASK_NOT_FOUND"]);
    const unknown = await world.call(post(`/v1/dev/tasks/${randomUUID()}/actions/plan.maybe`, { requestId: randomUUID() }));
    expect([unknown.status, unknown.body.error?.code]).toEqual([404, "TASK_NOT_FOUND"]);
  });

  it("a person with no membership of the company, or whose sign-in names another company, is not signed in, as for every task route", async () => {
    const world = await hosted();
    await world.put(blockedReview());
    const started = (await world.effect()).operations.length;
    const nobody: DeployedCaller = { ...world.own, principal: { ...world.own.principal, personId: "nobody", displayName: "Nobody" } };
    const elsewhere: DeployedCaller = { ...world.own, principal: { ...world.own.principal, companyId: "org_zzzzzzzzzzzzzzzzzzzz" } };
    for (const caller of [nobody, elsewhere]) {
      const viaDoor = await world.door("work.send-back", {}, caller);
      const viaOld = await world.old("workflow/send-back", { requestId: randomUUID(), expectedRevision: 6 }, caller);
      expect([viaDoor.status, viaDoor.body.error?.code]).toEqual([viaOld.status, viaOld.body.error?.code]);
      expect(viaDoor.status).toBe(401);
    }
    expect((await world.effect()).operations.length).toBe(started);
  });

  it("a script token is not served the door, like every other move", async () => {
    const world = await hosted();
    await world.put(blockedReview());
    const started = (await world.effect()).operations.length;
    const token: DeployedCaller = { ...world.own, scriptToken: { tokenId: "tok-1" } };
    const viaDoor = await world.door("work.send-back", {}, token);
    const viaOld = await world.old("workflow/send-back", { requestId: randomUUID(), expectedRevision: 6 }, token);
    expect([viaDoor.status, viaDoor.body.error?.code]).toEqual([viaOld.status, viaOld.body.error?.code]);
    expect((await world.effect()).operations.length).toBe(started);
  });

  it("a closed task refuses the move, as the old route does", async () => {
    const world = await hosted();
    await world.put(blockedReview(), { closedAt: "2026-12-10T10:00:00.000Z" });
    const viaDoor = await world.door("work.send-back", {});
    expect([viaDoor.status, viaDoor.body.error?.code, viaDoor.body.error?.reason, viaDoor.body.error?.writes]).toEqual([409, "TASK_ACTION_NOT_OFFERED", "closed", "none"]);
  });
});

describe("a view that moved on", () => {
  it("is 409 TASK_ACTION_STALE with the current version, and nothing is written", async () => {
    const world = await hosted();
    await world.put(blockedReview());
    const before = [await world.effect(), world.audits()];
    for (const version of [0, 5, 7]) {
      const answer = await world.door("work.send-back", { version });
      expect([answer.status, answer.body.error?.code, answer.body.error?.reason, answer.body.error?.writes, answer.body.error?.version], String(version)).toEqual([409, "TASK_ACTION_STALE", "stale", "none", 6]);
    }
    // The stale view is told before "not offered": the task moved to a state that no longer offers the move.
    const moved = await world.door("step.retry", { version: 3 });
    expect([moved.status, moved.body.error?.code, moved.body.error?.version]).toEqual([409, "TASK_ACTION_STALE", 6]);
    expect([await world.effect(), world.audits()]).toEqual(before);
  });

  it("is only told to a person who may act (an admin who is not the owner hears the same refusal with or without a stale version)", async () => {
    const world = await hosted();
    await world.put(blockedReview());
    const admin = world.person("an-admin", "admin");
    const stale = await world.door("work.send-back", { version: 1 }, admin);
    const current = await world.door("work.send-back", { version: 6 }, admin);
    expect([stale.status, stale.body.error?.code]).toEqual([current.status, current.body.error?.code]);
    expect(stale.body.error?.version).toBeUndefined();
  });

  it("acts on the version the person saw, and on the current state when none is sent", async () => {
    const world = await hosted();
    await world.put(stoppedStep());
    const answer = await world.door("step.retry", { version: 6 });
    expect(answer.status, JSON.stringify(answer)).toBe(200);
    const other = await hosted();
    await other.put(stoppedStep());
    expect((await other.door("step.retry")).status).toBe(200);
  });
});

describe("a double press acts once", () => {
  it("answers the same request again with the same success and does nothing twice", async () => {
    const world = await hosted();
    await world.put(blockedReview());
    const requestId = randomUUID();
    const before = await world.effect();
    const first = await world.door("work.send-back", { requestId, version: 6 });
    const afterFirst = [await world.effect(), world.audits()];
    expect(afterFirst[0]).not.toEqual(before);
    const second = await world.door("work.send-back", { requestId, version: 6 });
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.body.view?.id).toBe(second.body.view?.id);
    expect([await world.effect(), world.audits()]).toEqual(afterFirst);
  });

  it("holds when both presses arrive at once: the same effect as one press", async () => {
    const world = await hosted(); const single = await hosted();
    await world.put(blockedReview()); await single.put(blockedReview());
    const requestId = randomUUID();
    const both = await Promise.all([world.door("work.send-back", { requestId, version: 6 }), world.door("work.send-back", { requestId, version: 6 })]);
    expect(both.map((answer) => answer.status), JSON.stringify(both)).toEqual([200, 200]);
    expect((await single.door("work.send-back", { version: 6 })).status).toBe(200);
    expect(await world.effect()).toEqual(await single.effect());
    expect(world.audits()).toBe(single.audits());
  });

  it("is the same press for the same person only: another request id after the move finds the view has moved on, and another person's same id is their own press", async () => {
    const world = await hosted();
    await world.put(blockedReview());
    const requestId = randomUUID();
    expect((await world.door("work.send-back", { requestId, version: 6 })).status).toBe(200);
    const after = [await world.effect(), world.audits()];
    const again = await world.door("work.send-back", { version: 6 });
    expect([again.status, again.body.error?.code]).toEqual([409, "TASK_ACTION_STALE"]);
    const admin = world.person("an-admin", "admin");
    const theirs = await world.door("work.send-back", { requestId, version: 6 }, admin);
    expect(theirs.status).toBeGreaterThanOrEqual(400);
    expect([await world.effect(), world.audits()]).toEqual(after);
  });

  it("forgets a press that was refused, so the person may press again", async () => {
    const world = await hosted();
    await world.put(blockedReview());
    const requestId = randomUUID();
    expect((await world.door("work.send-back", { requestId, version: 5 })).status).toBe(409);
    expect((await world.door("work.send-back", { requestId, version: 6 })).status).toBe(200);
  });
});

describe("the answer", () => {
  it("is the task's view as it now stands for this reader, which Cloud reads as done", async () => {
    const world = await hosted();
    await world.put(stoppedStep());
    const before = await world.call(get(`/v1/dev/tasks/${world.taskId}/view`));
    const answer = await world.door("step.retry", { version: 6 });
    expect(answer.status, JSON.stringify(answer)).toBe(200);
    const view = parseTaskView(answer.body["view"]);
    expect(view?.id).toBe(world.taskId);
    expect(answer.body.view?.version).toBeGreaterThanOrEqual(before.body.view?.version ?? 0);
    expect(TaskActionPressReadSchema.safeParse(answer.body).success).toBe(true);
    // The same view the view route serves now.
    const after = await world.call(get(`/v1/dev/tasks/${world.taskId}/view`));
    expect(answer.body["view"]).toEqual(after.body["view"]);
    expect(Object.keys(answer.body)).toEqual(["view"]);
  });
});
