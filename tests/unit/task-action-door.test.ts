// ONE-PLAN 1210 (Code API 1.46): the task view's ONE action door, `POST /v1/dev/tasks/{taskId}/actions/{actionId}` `{ requestId, version?, confirmed? }`. Cloud posts every button of the new task page here; without the route Approve, Merge, Retry, Keep going
// and Close answered "route not found" (501). Each rule of the door, tested through the deployed developer routes on a hosted core with a real task:
//   1. every action id is the registry's: a known id is judged (never "unknown"), an id Code does not know is 404 `unknown_action`, a link action (an `href`) is 400 `link_action` and never posted;
//   2. the same effect as the move's old route (send back, retry, retry the reviews, stop, close), and the plan decision is the old `workflow/decision` call;
//   3. nobody is widened: a caller who may not act gets the very refusal the old route gives (code, status and reason), a stranger is told "no such task", a script token is not served;
//   4. a view that moved on is 409 with the current version, told only to a person who may act, and nothing is written; the plan's three decisions and the merge need the version at all (none is `needs_input`, nothing is written);
//   5. a double press (one after the other, or at once) acts once, a different request id after the move is refused;
//   6. a move with a confirm (close) waits for `confirmed`, and writes nothing until then;
//   7. the answer is the task's view as it now stands (what Cloud reads as done);
//   8. a confirm is bound: the yes carries the digest of what was shown (a merge's heads, a plan's risk and limit), and a yes to another confirm is 409 with the new one, nothing done;
//   9. the plan decision on the hosted page: the view offers Approve, the form's values (reason, limit, left-out parts) go through the door, a high risk plan needs a reason and a confirm, a member is refused.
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
import { OrgIdSchema, adminNamesPhrase, adminReminderWords } from "@agentx/contracts";
import { taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { readTaskLog } from "../../packages/broker/src/core/task-log/store.js";
import { TASK_ACTION_DOOR_PATH, taskActionDoorAnswer } from "../../packages/broker/src/core-host/task-action-door.js";
import { webPlanHostFor } from "../../packages/broker/src/core-host/task-action-routes.js";
import { developerIdOf } from "../../packages/broker/src/core/sessions/create.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";
import type * as HostedMerge from "../../packages/broker/src/core-host/hosted-merge-routes.js";
import { PLAN_ARTIFACT, blockedReview, code, plain, report } from "../support/task-actions-world.js";
import type { DecisionItem } from "../../packages/broker/src/core/decisions/project.js";

// The merge core is the merge world's own (tests/unit/slack-task-merge-real-host.test.ts runs the real one): here its three calls are set by the test, so the door's own rules (the confirm, its digest, the heads it binds) are what is tested.
interface MergeReadiness { ready: boolean; risk?: string; heads?: Array<{ repositoryId: string; number: number; headSha: string }>; proof?: { couldNotCheck: number; notProvenCount?: number; failed: number } }
const mergeCore = vi.hoisted(() => {
  const ready: MergeReadiness = { ready: true, risk: "low", heads: [{ repositoryId: "demo", number: 7, headSha: "a".repeat(40) }] };
  const pressed: Array<{ requestId: string; expectedHeads: unknown; risk: string }> = [];
  /** Runs at the start of the merge core's press: a test moves the heads here, after the door's confirm check and before the core's own. */
  const hooks: { onPress?: (() => void) | undefined } = {};
  return { ready, pressed, hooks };
});
vi.mock("../../packages/broker/src/core-host/hosted-merge-routes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof HostedMerge>()),
  hostedMergeStanding: async () => ({ may: { role: "owner" } }),
  hostedMergeReadiness: async () => mergeCore.ready,
  // The merge core refuses unless exactly the heads it was told are the heads it would merge now (merge.ts: expectedHeads).
  hostedMergePressAsPerson: async (_input: unknown, _merge: unknown, _taskId: string, _may: unknown, body: { requestId: string; expectedHeads: unknown; risk: string }) => {
    mergeCore.hooks.onPress?.();
    if (JSON.stringify(body.expectedHeads) !== JSON.stringify(mergeCore.ready.heads)) {
      const { agentXError, MERGE_NOT_READY_MESSAGES } = await import("@agentx/contracts");
      throw agentXError("MERGE_NOT_READY", MERGE_NOT_READY_MESSAGES.changedAfterConfirm);
    }
    mergeCore.pressed.push(body);
  },
}));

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
async function hosted(options: { wiring?: Partial<CoreDevWiring> } = {}) {
  const wired: CoreDevWiring = { ...WIRED, ...options.wiring };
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
  const routes = createCoreDevRoutes({ app, companyOf, wiring: () => wired });
  /** A second instance of the broker over the same store (two containers): it shares no memory with the first. */
  const another = () => createCoreDevRoutes({ app, companyOf, wiring: () => wired });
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
  const call = async (request: ReturnType<typeof post>, caller: DeployedCaller = own, on: typeof routes = routes): Promise<Answer> => {
    const answer = (await on.route(request, caller))!;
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
  return { world, own, person, put, call, door, old, record, effect, audits, taskId, runtime, routes, another };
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
      // The four moves that need the view's version (the running task's is 4) are pressed with it, so it is "not offered" that is judged.
      const answer = await world.door(id, { version: 4 });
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

  it("reads the body strictly: a requestId that is not a UUID, a version that is not a count, a confirm digest that is no digest, values that are no form and an unknown member are 400", async () => {
    const world = await hosted();
    await world.put(stoppedStep());
    for (const body of [{ requestId: "nope" }, { requestId: randomUUID(), version: -1 }, { requestId: randomUUID(), version: 1.5 }, { requestId: randomUUID(), confirmed: false }, { requestId: randomUUID(), extra: 1 }, { requestId: randomUUID(), values: "x" }, { requestId: randomUUID(), confirmDigest: "nope" }]) {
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
    // A yes without the digest of what was shown is no yes: the confirm is answered again, nothing is written.
    const noDigest = await through.door("task.close", { version: 6, confirmed: true });
    expect([noDigest.status, noDigest.body.confirm]).toEqual([200, held.body.confirm]);
    expect((await through.record()).closedAt).toBeUndefined();
    const closed = await through.door("task.close", { version: 6, confirmed: true, confirmDigest: held.body["confirmDigest"] });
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

describe("a close offered is a close allowed", () => {
  /** Every `task.close` the reader's view carries, as { allowed }. */
  const offersOf = (view: unknown): Array<{ allowed?: boolean }> => {
    const found: Array<{ allowed?: boolean }> = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value !== null && typeof value === "object") {
        if ((value as { id?: unknown }).id === "task.close") found.push(value);
        Object.values(value).forEach(walk);
      }
    };
    walk(view);
    return found;
  };

  it("a reader whose view offers the close may close, and a reader whose view does not is refused with nothing written", async () => {
    for (const reader of ["owner", "admin", "member"] as const) {
      const world = await hosted();
      await world.put(stoppedStep());
      const caller = reader === "owner" ? world.own : world.person(`a-${reader}`, reader);
      const offered = offersOf((await world.call(get(`/v1/dev/tasks/${world.taskId}/view`), caller)).body).some((offer) => offer.allowed === true);
      const held = await world.door("task.close", { version: 6 }, caller);
      const closed = held.status === 200 && held.body["confirmDigest"] !== undefined
        ? await world.door("task.close", { version: 6, confirmed: true, confirmDigest: held.body["confirmDigest"] }, caller)
        : held;
      expect([reader, offered, closed.status === 200 && (await world.record()).closedAt !== undefined]).toEqual([reader, offered, offered]);
    }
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


// ---- the plan decision on the hosted page

const digestOfPlan = PLAN_ARTIFACT.sha256;
const planWaiting = () => wf({ stage: "PLAN_REVIEW", state: "WAITING", path: "QUICK", revision: 4, candidate: undefined, verification: undefined, reviews: undefined, pullRequests: undefined, artifacts: [PLAN_ARTIFACT] });
const planItem = (taskId: string, extra: Record<string, unknown> = {}): DecisionItem => ({
  subjectId: taskId, taskId, revealMoney: true, project: "payments", title: "Add retry", createdAt: "2026-12-08T10:00:00.000Z", contentVersion: digestOfPlan, binding: { revision: 4, artifactDigest: digestOfPlan },
  openPath: `/app/tasks/${taskId}`, kind: "approve_plan", path: "quick", files: ["src/retry.ts"], claims: 1, untestedClaims: 0, ...extra,
});

/** A hosted core whose task waits on its plan: the decision source gives the card (what `extra` makes of it), and the old decision route is a recorded call. */
async function planWorld(extra: Record<string, unknown> = {}) {
  const decide = vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined);
  const holder = { taskId: "" };
  const world = await hosted({ wiring: { decisions: { sources: { list: async () => [planItem(holder.taskId, extra)], locks: async () => ({}) } }, workflowDecision: decide } as unknown as Partial<CoreDevWiring> });
  holder.taskId = world.taskId;
  await world.put(planWaiting());
  const decided = () => decide.mock.calls.map((call) => ({ caller: call[0] as { webApp?: true; principal: { personId: string } }, taskId: call[1] as string, request: call[2] as Record<string, unknown> }));
  return { ...world, decide, decided };
}

describe("the plan decision on the hosted page", () => {
  it("the task's view offers Approve (and the changes and the reject) to its owner while the plan waits, and to no one else", async () => {
    const world = await planWorld();
    const view = (await world.call(get(`/v1/dev/tasks/${world.taskId}/view`))).body;
    expect(JSON.stringify(view)).toContain("plan.approve");
    const member = (await world.call(get(`/v1/dev/tasks/${world.taskId}/view`), world.person("a-member", "member"))).body;
    expect(JSON.stringify(member)).not.toContain("plan.approve");
    // Without the install's decision wiring there is nothing to approve with, and nothing is offered.
    const bare = await hosted();
    await bare.put(planWaiting());
    expect(JSON.stringify((await bare.call(get(`/v1/dev/tasks/${bare.taskId}/view`))).body)).not.toContain("plan.approve");
  });

  it("a low risk plan is approved with one press: the old decision call, for the person, at the revision and digest the view showed", async () => {
    const world = await planWorld();
    const requestId = randomUUID();
    const answer = await world.door("plan.approve", { requestId, version: 4 });
    expect(answer.status, JSON.stringify(answer)).toBe(200);
    expect(world.decided()).toHaveLength(1);
    const [made] = world.decided();
    expect(made).toMatchObject({ taskId: world.taskId, caller: { webApp: true, principal: { personId: world.own.principal.personId } }, request: { decision: "APPROVE", expectedRevision: 4, artifactDigest: digestOfPlan } });
    expect(WorkflowDecisionRequestSchema.safeParse(made!.request).success).toBe(true);
    // The same press again is the same press: the decision is made once.
    expect((await world.door("plan.approve", { requestId, version: 4 })).status).toBe(200);
    expect(world.decided()).toHaveLength(1);
  });

  it("a high risk plan needs a line on why and a yes to a confirm that shows its risk: nothing is decided without either", async () => {
    const world = await planWorld({ accessChange: true });
    const held = await world.door("plan.approve", { version: 4 });
    expect(held.status).toBe(200);
    expect(held.body.confirm).toMatch(/high/iu);
    expect(typeof held.body["confirmDigest"]).toBe("string");
    expect(world.decided()).toHaveLength(0);
    // The yes without the reason: the form is not filled.
    const noReason = await world.door("plan.approve", { version: 4, confirmed: true, confirmDigest: held.body["confirmDigest"] });
    expect([noReason.status, noReason.body.error?.code, noReason.body.error?.reason]).toEqual([400, "TASK_ACTION_NEEDS_INPUT", "needs_input"]);
    expect(world.decided()).toHaveLength(0);
    // The reason without the yes: the confirm is answered again.
    expect((await world.door("plan.approve", { version: 4, values: { reason: "Reviewed the access change." } })).body.confirm).toBeDefined();
    expect(world.decided()).toHaveLength(0);
    const done = await world.door("plan.approve", { version: 4, confirmed: true, confirmDigest: held.body["confirmDigest"], values: { reason: "Reviewed the access change." } });
    expect(done.status, JSON.stringify(done)).toBe(200);
    expect(world.decided()).toHaveLength(1);
    expect(world.decided()[0]!.request).toMatchObject({ decision: "APPROVE", reason: "Reviewed the access change.", expectedRevision: 4, artifactDigest: digestOfPlan });
  });

  it("a plan that raises the run limit is approved only on the limit the person accepted, after a confirm that shows it", async () => {
    const world = await planWorld({ runLimit: { currentUsd: 5, proposedUsd: 12 } });
    const held = await world.door("plan.approve", { version: 4 });
    expect(held.body.confirm).toMatch(/12/u);
    const yes = { version: 4, confirmed: true, confirmDigest: held.body["confirmDigest"] };
    for (const values of [undefined, { limit_ack: "99" }]) {
      const refused = await world.door("plan.approve", { ...yes, ...(values === undefined ? {} : { values }) });
      expect([refused.status, refused.body.error?.code]).toEqual([400, "TASK_ACTION_NEEDS_INPUT"]);
    }
    expect(world.decided()).toHaveLength(0);
    expect((await world.door("plan.approve", { ...yes, values: { limit_ack: "12" } })).status).toBe(200);
    expect(world.decided()[0]!.request).toMatchObject({ decision: "APPROVE", acknowledgedRunLimitUsd: 12 });
  });

  it("a plan that leaves parts out is approved only with the person's acceptance, and the checks they chose go with it", async () => {
    const world = await planWorld({ notInPlan: ["Export to CSV"] });
    const refused = await world.door("plan.approve", { version: 4 });
    expect([refused.status, refused.body.error?.code]).toEqual([400, "TASK_ACTION_NEEDS_INPUT"]);
    expect(world.decided()).toHaveLength(0);
    expect((await world.door("plan.approve", { version: 4, values: { left_out_ack: "yes" } })).status).toBe(200);
    expect(world.decided()[0]!.request).toMatchObject({ decision: "APPROVE", acknowledgedNotInPlan: true });
  });

  it("requesting changes and rejecting need the person's reason, and go through the same call", async () => {
    const world = await planWorld();
    expect((await world.door("plan.request-changes", { version: 4 })).body.error?.code).toBe("TASK_ACTION_NEEDS_INPUT");
    expect((await world.door("plan.request-changes", { version: 4, values: { reason: "Name it differently." } })).status).toBe(200);
    expect(world.decided()[0]!.request).toMatchObject({ decision: "REQUEST_CHANGES", reason: "Name it differently." });
  });

  it("a plain member who does not run the task is refused every decision, and nothing is decided", async () => {
    const world = await planWorld({ accessChange: true });
    const who = world.person("a-member", "member");
    for (const [id, values] of [["plan.approve", { reason: "ok" }], ["plan.request-changes", { reason: "no" }], ["plan.reject", { reason: "no" }]] as const) {
      const answer = await world.door(id, { version: 4, values }, who);
      expect(answer.status, `${who.principal.personId} ${id}`).toBeGreaterThanOrEqual(400);
      expect(answer.body.confirm).toBeUndefined();
    }
    expect(world.decided()).toHaveLength(0);
  });

  it("a company admin who is not the owner may decide the plan (owner decision 2026-12-11), and the decision is made as the admin who pressed, never the asker", async () => {
    const world = await planWorld();
    const admin = world.person("an-admin", "admin");
    for (const [id, values] of [["plan.approve", { reason: "ok" }], ["plan.request-changes", { reason: "Name it differently." }], ["plan.reject", { reason: "no" }]] as const) {
      const answer = await world.door(id, { version: 4, values }, admin);
      expect(answer.status, `an-admin ${id}`).toBe(200);
    }
    expect(world.decided().map((made) => made.request["decision"])).toEqual(["APPROVE", "REQUEST_CHANGES", "REJECT"]);
    for (const made of world.decided()) expect(made.caller.principal.personId, "the decision names who pressed").toBe("an-admin");
    expect(world.decided().every((made) => made.caller.principal.personId !== world.own.principal.personId)).toBe(true);
  });

  it("a view that moved on is stale before anything is decided", async () => {
    const world = await planWorld();
    const stale = await world.door("plan.approve", { version: 3 });
    expect([stale.status, stale.body.error?.code, stale.body.error?.version]).toEqual([409, "TASK_ACTION_STALE", 4]);
    expect(world.decided()).toHaveLength(0);
  });
});

// ---- the merge through the door: the yes is to the heads that were shown

const mergeWaiting = () => WorkflowSnapshotSchema.parse({
  ...blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), blockReason: undefined,
  stage: "WAIT_FOR_MERGE", state: "WAITING", revision: 8,
  pullRequests: [{ repositoryId: "demo", number: 7, url: "https://github.com/example/demo/pull/7", headSha: "a".repeat(40), candidateDigest: code.digest, required: true, state: "OPEN" }],
});
const heads = (sha: string) => [{ repositoryId: "demo", number: 7, headSha: sha.repeat(40) }];

describe("the merge through the door", () => {
  const mergeWorld = async () => {
    mergeCore.pressed.length = 0;
    mergeCore.hooks.onPress = undefined;
    mergeCore.ready = { ready: true, risk: "low", heads: heads("a") };
    const world = await hosted({ wiring: { merge: { merge: () => ({}) } } as unknown as Partial<CoreDevWiring> });
    await world.put(mergeWaiting());
    return world;
  };

  it("holds the merge for a yes that names what was shown, then merges exactly those heads", async () => {
    const world = await mergeWorld();
    const held = await world.door("task.merge", { version: 8 });
    expect(held.status, JSON.stringify(held)).toBe(200);
    expect(held.body.confirm).toMatch(/merg/iu);
    expect(typeof held.body["confirmDigest"]).toBe("string");
    expect(mergeCore.pressed).toHaveLength(0);
    // A yes with no digest is no yes.
    expect((await world.door("task.merge", { version: 8, confirmed: true })).body["confirmDigest"]).toBe(held.body["confirmDigest"]);
    expect(mergeCore.pressed).toHaveLength(0);
    const merged = await world.door("task.merge", { version: 8, confirmed: true, confirmDigest: held.body["confirmDigest"] });
    expect(merged.status, JSON.stringify(merged)).toBe(200);
    expect(mergeCore.pressed.map(({ requestId, ...rest }) => [typeof requestId, rest])).toEqual([["string", { expectedHeads: heads("a"), risk: "low" }]]);
  });

  it("asks the merge's tick ONCE: a press that carries the card's tick gets a confirm with no form, a press without it gets the form (beta 12-13: it was asked on the card and again in the confirm)", async () => {
    const world = await mergeWorld();
    mergeCore.ready = { ready: true, risk: "low", heads: heads("a"), proof: { couldNotCheck: 2, failed: 0 } };
    const bare = await world.door("task.merge", { version: 8 });
    expect(bare.status, JSON.stringify(bare)).toBe(200);
    expect((bare.body["fields"] as Array<{ id: string }> | undefined)?.map((field) => field.id)).toEqual(["accept_unchecked"]);
    const ticked = await world.door("task.merge", { version: 8, values: { accept_unchecked: "2" } });
    expect(ticked.status, JSON.stringify(ticked)).toBe(200);
    expect(ticked.body["fields"]).toBeUndefined();
    expect(typeof ticked.body["confirmDigest"]).toBe("string");
    expect(mergeCore.pressed).toHaveLength(0);
    const merged = await world.door("task.merge", { version: 8, confirmed: true, confirmDigest: ticked.body["confirmDigest"], values: { accept_unchecked: "2" } });
    expect(merged.status, JSON.stringify(merged)).toBe(200);
    expect(mergeCore.pressed).toHaveLength(1);
  });

  it("refuses a yes to heads that moved on since: 409 with the new confirm, nothing merged, and the new yes merges the new heads", async () => {
    const world = await mergeWorld();
    const seen = (await world.door("task.merge", { version: 8 })).body;
    mergeCore.ready = { ready: true, risk: "low", heads: heads("b") };
    const stale = await world.door("task.merge", { version: 8, confirmed: true, confirmDigest: seen["confirmDigest"] });
    expect([stale.status, stale.body.error?.code, stale.body.error?.reason]).toEqual([409, "TASK_ACTION_STALE", "stale"]);
    expect(typeof stale.body.confirm).toBe("string");
    expect(stale.body["confirmDigest"]).not.toBe(seen["confirmDigest"]);
    expect(mergeCore.pressed).toHaveLength(0);
    const merged = await world.door("task.merge", { version: 8, confirmed: true, confirmDigest: stale.body["confirmDigest"] });
    expect(merged.status, JSON.stringify(merged)).toBe(200);
    expect(mergeCore.pressed.map((press) => press.expectedHeads)).toEqual([heads("b")]);
  });

  it("merges the heads that were confirmed: a push between the digest check and the merge is refused with the new confirm, never merged", async () => {
    const world = await mergeWorld();
    const seen = (await world.door("task.merge", { version: 8 })).body;
    // The heads are still the confirmed ones when the door checks the digest; they move as the merge core is reached.
    mergeCore.hooks.onPress = () => { mergeCore.ready = { ready: true, risk: "low", heads: heads("c") }; };
    const raced = await world.door("task.merge", { version: 8, confirmed: true, confirmDigest: seen["confirmDigest"] });
    expect([raced.status, raced.body.error?.code, raced.body.error?.reason]).toEqual([409, "TASK_ACTION_STALE", "stale"]);
    expect(raced.body.confirm).toContain("c".repeat(7));
    expect(raced.body["confirmDigest"]).not.toBe(seen["confirmDigest"]);
    expect(mergeCore.pressed).toHaveLength(0);
    // A yes to the new confirm merges the new heads.
    mergeCore.hooks.onPress = undefined;
    const merged = await world.door("task.merge", { version: 8, confirmed: true, confirmDigest: raced.body["confirmDigest"] });
    expect(merged.status, JSON.stringify(merged)).toBe(200);
    expect(mergeCore.pressed.map((press) => press.expectedHeads)).toEqual([heads("c")]);
  });

  it("JOURNEY-CODE (J16): a merge through the door from a client that is not the website's own is refused before anything is read, and merges nothing", async () => {
    const world = await mergeWorld();
    const cli: DeployedCaller = { ...world.own, client: "cli" };
    delete (cli as { webApp?: true }).webApp;
    const refused = await world.door("task.merge", { version: 8 }, cli);
    expect([refused.status, refused.body.error?.code, refused.body.error?.reason]).toEqual([403, "FORBIDDEN", "needs_web"]);
    expect(refused.body.error?.message).toContain("Rovara website");
    const confirmedToo = await world.door("task.merge", { version: 8, confirmed: true, confirmDigest: "a".repeat(64) }, cli);
    expect(confirmedToo.status).toBe(403);
    expect(mergeCore.pressed).toHaveLength(0);
    // The website's own client is served as before.
    expect((await world.door("task.merge", { version: 8 })).status).toBe(200);
  });

  it("refuses a risk that changed under the same heads, and a digest that was never shown", async () => {
    const world = await mergeWorld();
    const seen = (await world.door("task.merge", { version: 8 })).body;
    mergeCore.ready = { ready: true, risk: "high", heads: heads("a") };
    expect((await world.door("task.merge", { version: 8, confirmed: true, confirmDigest: seen["confirmDigest"] })).status).toBe(409);
    expect((await world.door("task.merge", { version: 8, confirmed: true, confirmDigest: "f".repeat(64) })).status).toBe(409);
    expect(mergeCore.pressed).toHaveLength(0);
  });

  it("a digest is one person's: another person's digest for the same heads does not merge", async () => {
    const world = await mergeWorld();
    const mine = (await world.door("task.merge", { version: 8 })).body;
    const other = world.person("an-admin", "admin");
    const theirs = await world.door("task.merge", { version: 8, confirmed: true, confirmDigest: mine["confirmDigest"] }, other);
    expect(theirs.status === 200 && theirs.body.view !== undefined, JSON.stringify(theirs)).toBe(false);
    expect(mergeCore.pressed).toHaveLength(0);
  });
});

// ---- the version is required where the yes is to what was shown

/** The four moves whose press must name the view's version, with the form each needs to go through (a plan's changes and its reject say why). */
const VERSIONED = [
  { id: "plan.approve", version: 4, values: undefined, kind: "plan" },
  { id: "plan.request-changes", version: 4, values: { reason: "Name it differently." }, kind: "plan" },
  { id: "plan.reject", version: 4, values: { reason: "Not what was asked." }, kind: "plan" },
  { id: "task.merge", version: 8, values: undefined, kind: "merge" },
] as const;

describe("the plan decisions and the merge need the version the person saw", () => {
  const worldOf = async (kind: "plan" | "merge") => {
    if (kind === "plan") return await planWorld();
    mergeCore.pressed.length = 0;
    mergeCore.hooks.onPress = undefined;
    mergeCore.ready = { ready: true, risk: "low", heads: heads("a") };
    const world = await hosted({ wiring: { merge: { merge: () => ({}) } } as unknown as Partial<CoreDevWiring> });
    await world.put(mergeWaiting());
    return world;
  };
  const decisions = (world: Awaited<ReturnType<typeof worldOf>>): number => ("decided" in world ? (world as { decided: () => readonly unknown[] }).decided().length : mergeCore.pressed.length);

  for (const { id, version, values, kind } of VERSIONED) {
    it(`${id}: a press with no version is refused (needs_input, nothing written) even when it carries everything else`, async () => {
      const world = await worldOf(kind);
      const before = [await world.effect(), world.audits()];
      const answer = await world.door(id, values === undefined ? {} : { values });
      expect([answer.status >= 400, answer.body.error?.code, answer.body.error?.reason, answer.body.error?.writes], JSON.stringify(answer)).toEqual([true, "TASK_ACTION_NEEDS_INPUT", "needs_input", "none"]);
      expect(answer.body.view).toBeUndefined();
      expect(answer.body.confirm).toBeUndefined();
      // A yes with no version is no yes either: it names no confirm to be held, and nothing is made.
      const yes = await world.door(id, { confirmed: true, confirmDigest: "a".repeat(64), ...(values === undefined ? {} : { values }) });
      expect([yes.body.error?.code, yes.body.error?.reason], JSON.stringify(yes)).toEqual(["TASK_ACTION_NEEDS_INPUT", "needs_input"]);
      expect(decisions(world)).toBe(0);
      expect([await world.effect(), world.audits()]).toEqual(before);
    });

    it(`${id}: a stale version is 409 with the current version, and nothing is done`, async () => {
      const world = await worldOf(kind);
      const before = [await world.effect(), world.audits()];
      const answer = await world.door(id, { version: version - 1, ...(values === undefined ? {} : { values }) });
      expect([answer.status, answer.body.error?.code, answer.body.error?.reason, answer.body.error?.writes, answer.body.error?.version], JSON.stringify(answer)).toEqual([409, "TASK_ACTION_STALE", "stale", "none", version]);
      expect(decisions(world)).toBe(0);
      expect([await world.effect(), world.audits()]).toEqual(before);
    });

    it(`${id}: the right version goes on`, async () => {
      const world = await worldOf(kind);
      const answer = await world.door(id, { version, ...(values === undefined ? {} : { values }) });
      if (kind === "merge") {
        // The merge holds for the person's yes to what was shown; the yes carries the same version and is the one that merges.
        expect([answer.status, typeof answer.body["confirmDigest"]], JSON.stringify(answer)).toEqual([200, "string"]);
        const merged = await world.door(id, { version, confirmed: true, confirmDigest: answer.body["confirmDigest"] });
        expect(merged.status, JSON.stringify(merged)).toBe(200);
        expect(mergeCore.pressed).toHaveLength(1);
      } else {
        expect(answer.status, JSON.stringify(answer)).toBe(200);
        expect(decisions(world)).toBe(1);
      }
    });
  }

  it("the other actions keep their optional version: a press with none still goes on", async () => {
    const world = await hosted();
    await world.put(stoppedStep());
    expect((await world.door("step.retry")).status).toBe(200);
  });

  it("a person who may not act is told nothing about the version: a member's press with none is refused as the registry refuses a member", async () => {
    const world = await planWorld();
    const member = world.person("a-member", "member");
    const answer = await world.door("plan.approve", {}, member);
    expect(answer.body.error?.code).not.toBe("TASK_ACTION_NEEDS_INPUT");
    expect(world.decided()).toHaveLength(0);
  });
});

// ---- two instances of the broker

describe("a double press across two instances", () => {
  it("acts once: the second instance, which remembers nothing, is answered by the engine's own idempotency or finds the task moved on", async () => {
    const world = await hosted(); const single = await hosted();
    await world.put(blockedReview()); await single.put(blockedReview());
    const second = world.another();
    const requestId = randomUUID();
    const path = `/v1/dev/tasks/${world.taskId}/actions/work.send-back`;
    const both = await Promise.all([world.call(post(path, { requestId, version: 6 })), world.call(post(path, { requestId, version: 6 }), world.own, second)]);
    expect(both.map((answer) => answer.status), JSON.stringify(both)).toContain(200);
    expect((await single.door("work.send-back", { version: 6 })).status).toBe(200);
    expect(await world.effect()).toEqual(await single.effect());
    // The audit row has the id of the press (`task.sent_back:<task>:<request>`): written twice it is one row in the store, as the real sink keeps it.
    const rows = (w: typeof world) => [...new Set(w.world.audit.map((event) => `${event.action}`))];
    expect(rows(world)).toEqual(rows(single));
    expect(new Set(world.world.audit.filter((event) => event.action === "task.sent_back").map((event) => event.eventId)).size).toBe(1);
    // A late repeat on the other instance changes nothing either.
    const after = await world.effect();
    await world.call(post(path, { requestId, version: 6 }), world.own, second);
    expect(await world.effect()).toEqual(after);
  });
});

// ---- a plan that waits on a company admin (owner decision 2026-12-11): the words, the view's field, "Remind the admins"

describe("a plan over the spending limit waits on a company admin: the asker is told, and can remind the admins", () => {
  const WORDS = "Waiting for a company admin to approve. It's over the company's spending limit for one task.";
  const admin = (personId: string, name: string) => ({ personId, noticeId: developerIdOf({ ...testOwnerPrincipal({ companyId: FAKE_COMPANY }), personId }), name });
  const ADMINS = [admin("ana-admin", "Ana Admin"), admin("ben-admin", "Ben Admin"), admin("cy-owner", "Cy Owner")];
  async function adminWorld(highUsd = 40, admins = ADMINS) {
    const world = await hosted({ wiring: { companyAdmins: async () => admins } });
    await world.put(planWaiting(), { sessionId: taskSessionId(world.taskId), runEstimate: { lowUsd: 1, highUsd, runLimitUsd: highUsd * 2, stopAtUsd: highUsd * 2, basis: "default", samples: 0 } });
    // The asker is a plain member of the company (the company's owner is only the harness's starting person).
    const asker = world.person(world.own.principal.personId, "member");
    // What the reminder leaves on the task: the asker's name, from which the one notifier tells each live admin once (`web-notices-1211.test.ts`).
    const pending = async () => [(await world.world.store.get({ pk: `DEVTASK#${world.taskId}`, sk: "META" }))?.["adminRemindedBy"]].filter((by) => by !== undefined);
    return { ...world, asker, pending };
  }
  interface ReadView { headline?: string; adminWait?: { words?: string; admins?: string[]; moreAdmins?: number; adminsLine?: string; taskLink?: string; lastRemindedAt?: string } }
  const viewOf = async (world: Pick<Awaited<ReturnType<typeof adminWorld>>, "call" | "taskId">, caller: DeployedCaller): Promise<ReadView> => ((await world.call(get(`/v1/dev/tasks/${world.taskId}/view`), caller)).body as { view?: ReadView }).view!;

  it("says the one sentence to the asker instead of Needs you, names the admins with the task link and offers Remind the admins", async () => {
    const world = await adminWorld();
    const view = await viewOf(world, world.asker);
    expect(view.headline).toBe(WORDS);
    expect(JSON.stringify(view)).not.toMatch(/needs you|needs_you/iu);
    expect(view.adminWait).toMatchObject({ words: WORDS, admins: ["Ana Admin", "Ben Admin", "Cy Owner"], adminsLine: "Admins: Ana Admin, Ben Admin and Cy Owner." });
    expect(String(view.adminWait!.taskLink)).toContain("/app/");
    expect(view.adminWait!.lastRemindedAt).toBeUndefined();
    expect(JSON.stringify(view)).toContain("task.remind-admins");
    expect(JSON.stringify(view)).not.toContain("plan.approve");
    expect(JSON.stringify(view)).not.toMatch(/\$\s?\d/u);
  });
  it("lists at most five names and counts the rest", async () => {
    const many = Array.from({ length: 8 }, (_, at) => admin(`admin-${String(at)}`, `Admin ${String(at)}`));
    const world = await adminWorld(40, many);
    const view = await viewOf(world, world.asker);
    expect(view.adminWait!.admins).toHaveLength(5);
    expect(view.adminWait!.moreAdmins).toBe(3);
    expect(view.adminWait!.adminsLine).toBe("Admins: Admin 0, Admin 1, Admin 2, Admin 3, Admin 4 and 3 more.");
  });
  it("is absent for an admin (who can approve it), for a plan under the limit and for a task that waits on nothing", async () => {
    const world = await adminWorld();
    expect((await viewOf(world, world.person("ana-admin", "admin"))).adminWait).toBeUndefined();
    const under = await adminWorld(25);
    expect((await viewOf(under, under.asker)).adminWait).toBeUndefined();
    const idle = await hosted({ wiring: { companyAdmins: async () => ADMINS } });
    await idle.put(running());
    expect((await viewOf(idle, idle.own)).adminWait).toBeUndefined();
  });
  it("is refused to a plain member who is not the asker or a co-owner, an admin and a script token; nothing is written", async () => {
    const world = await adminWorld();
    const before = [await world.effect(), world.audits(), await world.pending()];
    for (const who of [world.person("a-member", "member"), world.person("ana-admin", "admin")]) {
      const answer = await world.door("task.remind-admins", { version: 4 }, who);
      expect(answer.status, who.principal.personId).toBeGreaterThanOrEqual(400);
      expect(["not_yours", "not_offered", "not_found"], JSON.stringify(answer.body)).toContain(answer.body.error?.reason);
    }
    expect([await world.effect(), world.audits(), await world.pending()]).toEqual(before);
  });
  it("marks the task with the asker's name for the notifier, records it on the task's timeline and the audit trail, and shows when they were reminded", async () => {
    const world = await adminWorld();
    const answer = await world.door("task.remind-admins", { version: 4 }, world.asker);
    expect(answer.status, JSON.stringify(answer)).toBe(200);
    expect(await world.pending()).toHaveLength(1);
    const audit = world.world.audit.filter((event) => event.action === "task.admins_reminded");
    expect(audit).toHaveLength(1);
    const log = (await readTaskLog(world.world.store, OrgIdSchema.parse(FAKE_COMPANY), world.taskId)).filter((entry) => entry.kind === "reminder");
    expect(log).toHaveLength(1);
    const view = await viewOf(world, world.asker);
    expect(view.adminWait!.lastRemindedAt).toBe(new Date(world.world.clock.now).toISOString());
  });
  it("does it once per request id and refuses a second reminder within the hour, saying when the next is allowed", async () => {
    const world = await adminWorld();
    const requestId = randomUUID();
    expect((await world.door("task.remind-admins", { requestId, version: 4 }, world.asker)).status).toBe(200);
    expect((await world.door("task.remind-admins", { requestId, version: 4 }, world.asker)).status).toBe(200);
    expect(world.world.audit.filter((event) => event.action === "task.admins_reminded")).toHaveLength(1);
    world.world.clock.advance(30 * 60);
    const early = await world.door("task.remind-admins", { version: 4 }, world.asker);
    expect(early.status).toBe(429);
    expect(early.body.error?.message).toBe("The admins were reminded less than an hour ago. You can remind them again at 11:00 UTC.");
    expect(world.world.audit.filter((event) => event.action === "task.admins_reminded")).toHaveLength(1);
    world.world.clock.advance(31 * 60);
    expect((await world.door("task.remind-admins", { version: 4 }, world.asker)).status).toBe(200);
    expect(world.world.audit.filter((event) => event.action === "task.admins_reminded")).toHaveLength(2);
  });
  it("is not offered once the plan is decided, or when it is under the limit", async () => {
    const under = await adminWorld(25);
    expect((await under.door("task.remind-admins", { version: 4 }, under.asker)).body.error?.reason).toBe("not_offered");
    const bare = await hosted();
    await bare.put(planWaiting(), { runEstimate: { lowUsd: 1, highUsd: 40, runLimitUsd: 80, stopAtUsd: 80, basis: "default", samples: 0 } });
    // A host that cannot name the admins offers nothing to remind.
    expect((await bare.door("task.remind-admins", { version: 4 })).body.error?.reason).toBe("not_offered");
  });
  it("the notice an admin reads names the task, the asker and the reason with no dollar figure, only while they are admin and the plan waits", async () => {
    const world = await adminWorld();
    expect((await world.door("task.remind-admins", { version: 4 }, world.asker)).status).toBe(200);
    expect((await world.world.store.get({ pk: `DEVTASK#${world.taskId}`, sk: "META" }))!["adminRemindedBy"]).toBeTypeOf("string");
    expect(adminReminderWords("Pat Asker")).toBe("Pat Asker asked for your approval of a plan. It needs a company admin because it's over the company's spending limit for one task.");
    expect(adminReminderWords("Pat Asker")).not.toMatch(/\$|\d/u);
    expect(adminNamesPhrase(["A", "B", "C"])).toBe("A, B and C");
  });
});
