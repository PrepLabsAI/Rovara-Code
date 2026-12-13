// BETA FIX 1 (E2E on beta, 2026-12-13): three defects found by live testing.
//   1. a Linear (or Jira) comment command pressed the action door as a person id the live membership does not know (the session's HASHED name for the person), so the door answered "not available to you here";
//   2. a Slack plan message had no Approve button (the notifier's view carried no plan card) and the same words were posted twice;
//   3. after Stop on a running task the view said "Waiting for the task owner" with only Close, and Retry came only after a reload.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  OUTBOX_PENDING_INDEX, WorkflowSnapshotSchema, createWorkflowSnapshot, orgProjectCatalogKey, projectRevisionKey, taskActionButtonId,
  type ChannelEvent, type ConversationRef, type JsonValue, type MessagePart, type OrgId, type PlanCardView, type Principal, type ProjectDefinition, type TaskView, type TaskViewCore,
} from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { FAKE_CHANNEL_CAPABILITIES, FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { accountLinkOf, linkAccount, linkMayDecide } from "../../packages/broker/src/core/people/account-links.js";
import { createHostedIntake, intakeFenceKeyOf, type HostedIntakeCompany } from "../../packages/broker/src/aws/hosted-intake.js";
import { jiraAccountResolver } from "../../packages/broker/src/core/sources/jira-identity.js";
import { deployedCallerFromMembership } from "../../packages/broker/src/aws/core-engine-root.js";
import { developerIdOf, taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { bindChannelSpace, recordTaskThread } from "../../packages/broker/src/core/channel/index.js";
import { decideNotices, renderMessage, seenOf } from "../../packages/broker/src/core/notifier/index.js";
import { hostedNotifier } from "../../packages/broker/src/aws/hosted-notifier.js";
import { sessionPageUrl } from "../../packages/broker/src/core/decisions/open-path.js";
import { workflowTaskKey } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";
import { TEST_COMPANY } from "../support/test-owner.js";
import { performRegistryAction, type ActionCaller, type ActionEnv } from "../../packages/broker/src/core/task-actions/index.js";
import { taskStandingFor } from "../../packages/broker/src/core/task-view/index.js";
import { NOW, OWNER_KEY, PLAN_ARTIFACT, TASK_ID, dispatchRows, seed, taskOf } from "../support/task-actions-world.js";
import { dispatchRowItem } from "../../packages/broker/src/core/task-flow/dispatch-rows.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";

const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });
const WIRED: CoreDevWiring = { origin: () => "https://api.example", scriptTokens: { enabled: () => true }, taskActions: { roundCap: async () => undefined } };
const post = (path: string, body: unknown = {}) => ({ method: "POST", path, headers: {}, body: JSON.stringify(body) });
const get = (path: string) => ({ method: "GET", path, headers: {}, body: "" });

async function runningTask() {
  const world: FakeWorld = createFakeWorld();
  await world.store.put({ item: { ...projectRevisionKey(FAKE_COMPANY, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
  await world.store.put({ item: { ...orgProjectCatalogKey(FAKE_COMPANY, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
  const access: TaskFlowDeps["access"] = {
    ...createOwnerTaskAccess(),
    canAct: async () => true,
    ownerActing: async (principal, task) => (principal.personId === task.developerId ? { actorId: task.ownerKey } : undefined),
  };
  const app: CoreHostApp = createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access, repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const } }),
  });
  const member = new Map<string, CompanyMembership>();
  const companyOf = vi.fn(async (caller: DeployedCaller) => member.get(caller.principal.personId + caller.principal.companyId));
  const owner: DeployedCaller = { principal: testOwnerPrincipal({ companyId: FAKE_COMPANY }), client: "web", webApp: true };
  member.set(owner.principal.personId + FAKE_COMPANY, { companyId: FAKE_COMPANY, role: "member" });
  const routes = createCoreDevRoutes({ app, companyOf, wiring: () => WIRED });
  const runtime = await app.runtimeFor(FAKE_COMPANY);
  const { task } = await runtime.flow.start({ principal: owner.principal, client: "test", origin: "app" }, { requestId: randomUUID(), project: "payments", instructions: "Add a /health endpoint", workflow: true, workflowPath: "QUICK" });
  return { world, routes, owner, taskId: task.taskId };
}



describe("defect 3: after Stop on a task with a run, the view read right after lists Retry (the cancel route and the action door)", () => {
  it("the cancel route, then the view", async () => {
    const { routes, owner, taskId } = await runningTask();
    expect((await routes.route(post(`/v1/dev/tasks/${taskId}/cancel`, { requestId: randomUUID() }), owner))?.statusCode).toBe(200);
    const view = (JSON.parse((await routes.route(get(`/v1/dev/tasks/${taskId}/view`), owner))!.body) as { view: { action?: { id: string }; secondary?: Array<{ id: string }> } }).view;
    expect([view.action?.id, ...(view.secondary ?? []).map((a) => a.id)]).toContain("step.retry");
  });

  it("Stop pressed on the action door answers a view that already lists Retry", async () => {
    const { routes, owner, taskId } = await runningTask();
    const before = JSON.parse((await routes.route(get(`/v1/dev/tasks/${taskId}/view`), owner))!.body) as { version: number };
    const pressed = await routes.route(post(`/v1/dev/tasks/${taskId}/actions/task.stop`, { requestId: randomUUID(), version: before.version }), owner);
    expect(pressed?.statusCode).toBe(200);
    const door = JSON.parse(pressed!.body) as { view?: { action?: { id: string }; secondary?: Array<{ id: string }> } };
    expect([door.view?.action?.id, ...(door.view?.secondary ?? []).map((a) => a.id)]).toContain("step.retry");
  });
});

// ---- defect 1: a ticket comment presses the door as the person's own id

describe("defect 1: a comment command on a ticket reaches the door as the member the live membership knows", () => {
  const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
  const SITE = "acme.atlassian.net";
  const MAYA = "a".repeat(64);
  const ACCT = { provider: "jira", tenant: SITE, accountId: "712020:maya" };
  const T = "11111111-2222-4333-8444-555555555555";

  it("the press carries the person id (never the session's hashed name for the person), so the caller mapping finds the membership and the offers are read", async () => {
    const store = new MemoryDocumentStore({ indexes: [OUTBOX_PENDING_INDEX] });
    await linkAccount(store, { companyId: A, ...ACCT, personId: MAYA, display: "Maya", linkedAt: "2026-12-13T10:00:00.000Z", via: "self" });
    expect(linkMayDecide((await accountLinkOf(store, A, ACCT))!)).toBe(true);
    const maya = { personId: MAYA, companyId: A, displayName: "Maya", provider: "local" } as unknown as Principal;
    const principalOf = async (_org: string, personId: string) => (personId === MAYA ? maya : undefined);
    const connections = { connection: async () => ({ state: "working", tenantId: SITE }) as never };
    // What the broker maps a caller with (the live membership keyed by the PERSON id: Slack's `companySlackCaller` gives the same).
    const deployedOf = deployedCallerFromMembership(async (personId) => (personId === MAYA ? { companyId: A, role: "member" } : undefined));
    const seen: Array<{ developerId: string; resolved: boolean }> = [];
    const company: HostedIntakeCompany = { store, access: { checkStart: async () => ({ allowed: true }) }, flow: { deps: {} as never, start: (async () => ({})) as never }, identity: { getPrincipal: async (_org: OrgId, personId: string) => principalOf("", personId) }, audit: { record: async () => undefined } };
    const intake = createHostedIntake({
      connections: { connection: async () => undefined }, fenceKey: intakeFenceKeyOf("k"), now: () => Date.parse("2026-12-13T11:00:00.000Z"), log: () => undefined, companyFor: async () => company,
      accountResolvers: { jira: async (companyId, account, principals, readStore) => await jiraAccountResolver({ store: readStore, connections, principalOf: principals })(companyId, account) },
      door: () => ({
        taskActions: async (caller: { developerId: string; sessionId: string; name: string }) => {
          const resolved = (await deployedOf(caller)) !== undefined;
          seen.push({ developerId: caller.developerId, resolved });
          return resolved ? [{ id: "plan.approve", label: "Approve", risk: "routine", needsDialog: false, binding: { revision: 1 } }] : undefined;
        },
        taskAction: async (_caller: unknown, press: { mode: string }) => (press.mode === "describe"
          ? { mode: "describe", description: { status: "ok", label: "Approve", spec: { fields: [] }, binding: { revision: 1 } } } : { mode: "perform", result: { status: "done", said: "Plan approved." } }),
      }) as never,
    });
    const sessionStore = vi.spyOn(await import("../../packages/broker/src/core/sessions/bindings.js"), "sessionForSurface").mockResolvedValue({ sessionId: "ses_1", subject: { kind: "task", taskId: T } } as never);
    try {
      const answer = await intake.pressFromComment(A, { connector: "jira", tenant: SITE, accountId: "712020:maya", ticket: { id: "PAY-7", url: `https://${SITE}/browse/PAY-7`, container: "PAY" }, commentId: "10001", text: "approve" });
      expect(answer).toEqual({ outcome: "done", said: "Plan approved." });
    } finally { sessionStore.mockRestore(); }
    expect(seen[0]).toEqual({ developerId: MAYA, resolved: true });
    expect(MAYA).not.toBe(developerIdOf(maya));
  });
});

// ---- defect 2: the Slack plan message

const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const CONVERSATION: ConversationRef = { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" };
const PAGE = sessionPageUrl("https://app.example.test", taskSessionId(TASK))!;
const planCard = (over: Record<string, unknown> = {}): PlanCardView => ({
  kind: "plan", label: "Plan to approve", title: "Add a retry flag", asked: "add a retry flag", willDo: "Add the flag.", requirements: [], files: [], filesMore: 0, wontTouch: [], risk: { word: "Low", reason: "one file" },
  rows: { changes: "One file", risk: "Low: one file" }, nextStep: "After you approve, Rovara writes the code.", characters: 100, fullCharacters: 100, tooBig: false, approval: { state: "needs_you" }, ...over,
}) as unknown as PlanCardView;
const WORKING = { stage: "plan", status: "working", headline: "Planning the change.", move: { who: "rovara" }, secondary: [] } as unknown as TaskViewCore;
const PLAN_WAITS = {
  stage: "plan", status: "needs_you", headline: "The plan is ready for your approval.", move: { who: "you" }, wait: { code: "PLAN_APPROVAL" },
  action: { id: "plan.approve", label: "Approve", allowed: true, binding: { revision: 4, digest: "a".repeat(64) } },
  secondary: [{ id: "plan.request-changes", label: "Ask for changes", allowed: true, binding: { revision: 4, digest: "a".repeat(64) } }, { id: "task.close", label: "Close task", allowed: true, binding: { revision: 4 }, needsDialog: true }],
} as unknown as TaskViewCore;
const buttonsOf = (parts: readonly MessagePart[]) => parts.flatMap((part) => (part.type === "actions" ? part.actions : []));
const approveButton = (parts: readonly MessagePart[]) => buttonsOf(parts).find((button) => button.type === "button" && button.actionId === taskActionButtonId("plan.approve"));

describe("defect 2: the Slack plan message", () => {
  const viewOf = (core: TaskViewCore, over: Partial<TaskView> = {}): TaskView => ({
    id: TASK, version: 4, project: { id: "web", name: "web" }, source: { kind: "slack", requestedBy: { id: "dev_1", name: "Dana" } }, asked: "x", title: "Add a retry", ...core,
    proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, prs: [], proofHere: "", updatedAt: NOW, ...over,
  });

  it("with the plan card the message carries an Approve button; without it Approve is only a link to the page (so the notifier's view must carry the card)", () => {
    expect(approveButton(renderMessage(viewOf(PLAN_WAITS, { card: planCard() }), { taskUrl: PAGE }).parts)).toBeDefined();
    expect(approveButton(renderMessage(viewOf(PLAN_WAITS), { taskUrl: PAGE }).parts)).toBeUndefined();
  });

  it("the change into Needs you edits the status line WITHOUT the buttons and posts one reply WITH them and the mention: the same words are not said twice with the same buttons", () => {
    const working = viewOf(WORKING, { version: 3 });
    const waiting = viewOf(PLAN_WAITS, { card: planCard() });
    const notices = decideNotices({ prev: seenOf(working, 0), next: waiting, target: "slack", ctx: { taskUrl: PAGE, mention: "<@U1>" }, now: 1 });
    expect(notices.map((notice) => [notice.target === "slack" ? notice.mode : "", notice.why])).toEqual([["edit", "change"], ["post", "loud"]]);
    const [edit, reply] = notices.map((notice) => (notice.target === "slack" ? notice.message : undefined));
    expect(buttonsOf(edit!.parts)).toEqual([]);
    expect(edit!.text).not.toContain("<@U1>");
    expect(approveButton(reply!.parts)).toBeDefined();
    expect(reply!.text).toContain("<@U1>");
    // A change that is not into a loud state keeps its buttons on the edit (the one message the person presses on).
    const later = decideNotices({ prev: seenOf(waiting, 0), next: viewOf({ ...PLAN_WAITS, headline: "Still ready." }, { card: planCard(), version: 5 }), target: "slack", ctx: { taskUrl: PAGE }, now: 1 });
    expect(later).toHaveLength(1);
    expect(approveButton((later[0] as { message: { parts: MessagePart[] } }).message.parts)).toBeDefined();
  });

  it("through the real notifier the plan message in the thread carries the Approve button once the owner's standing carries the card, and exactly one new post for the change", async () => {
    const store = new MemoryDocumentStore();
    const adapter = new FakeChannelAdapter({ ...FAKE_CHANNEL_CAPABILITIES });
    const calls: ChannelEvent[] = [];
    const real = adapter.deliver.bind(adapter);
    adapter.deliver = async (event) => { calls.push(event); await real(event); };
    const ORG = TEST_COMPANY as OrgId;
    const record = (workflow: unknown) => ({ ...workflowTaskKey(TASK), taskId: TASK, orgId: ORG, companyId: ORG, project: "web", title: "Add a retry", sessionId: taskSessionId(TASK), developerId: "dev_1", developerName: "Dana", updatedAt: NOW, workflow: workflow as JsonValue });
    const waitingWorkflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: TASK, ownerId: taskOwnerKey("local-owner", TASK), now: NOW, definitionVersion: "1.1.0" }), stage: "PLAN_REVIEW", state: "WAITING", revision: 4, artifacts: [{ id: "plan-1", type: "plan", version: 1, sha256: "a".repeat(64), producer: "agentx-worker-untrusted", objectKey: `tasks/${TASK}/plan-1.md`, createdAt: NOW }] });
    await store.put({ item: record({ revision: 1 }) });
    await bindChannelSpace({ store, orgId: ORG, now: () => Date.parse(NOW) }, { channel: CONVERSATION.channel, tenant: CONVERSATION.tenant, space: CONVERSATION.space }, "web");
    await recordTaskThread({ store, orgId: ORG, now: () => Date.parse(NOW) }, { sessionId: taskSessionId(TASK), conversation: CONVERSATION, personId: "dev_1" });
    let current: { view: TaskViewCore; card?: PlanCardView } = { view: WORKING };
    const notifier = hostedNotifier({
      companyId: ORG, store, flow: { store }, threads: { adapterFor: (_org, channel) => (channel === CONVERSATION.channel ? adapter : undefined), companyOf: () => ORG },
      origin: () => "https://app.example.test", ownerStanding: async () => ({ ...current, prChecks: "none", standing: {} as never, statusView: {} as never }), now: () => Date.parse(NOW), log: () => undefined,
    });
    expect(await notifier.notify(TASK)).toMatchObject({ failed: 0 });
    calls.length = 0;
    current = { view: PLAN_WAITS, card: planCard() };
    await store.put({ item: record(waitingWorkflow) });
    expect(await notifier.notify(TASK)).toMatchObject({ failed: 0 });
    const said = JSON.stringify(calls.map((event) => event.data));
    expect(said).toContain(taskActionButtonId("plan.approve"));
    // The Approve button is on ONE message of the change (the reply), never on both.
    expect(calls.filter((event) => JSON.stringify(event.data).includes(taskActionButtonId("plan.approve")))).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });
});

// ---- defect 3: the view right after Stop

describe("defect 3: Stop on a RUNNING step that holds no run", () => {
  // The harness clock reads 2026-11-09T10:00Z: a workspace given back at 09:00 has been idle for an hour (a lost run), one given back at 10:00 a moment ago (its run's move may be on its way).
  async function stoppedWhileRunning(stage: "IMPLEMENT" | "VERIFY" | "PLAN", over: { releasedAt?: string; dueRow?: boolean } = {}) {
    const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: TASK_ID, ownerId: OWNER_KEY, now: NOW, definitionVersion: "1.1.0" }), stage, state: "RUNNING", path: "QUICK", revision: 5, artifacts: [PLAN_ARTIFACT] });
    const access = { ...createOwnerTaskAccess(), canAct: async () => true, ownerActing: async (p: { personId: string }, t: { ownerKey: string }) => (p.personId === "local-owner" ? { actorId: t.ownerKey } : undefined) };
    const world = await seed({ workflow, access, workspace: { updatedAt: over.releasedAt ?? "2026-11-09T09:00:00.000Z" } });
    if (over.dueRow === true) await world.h.store.put({ item: dispatchRowItem(world.h.deps, TASK_ID, 5, "REPLAN", "2026-11-09T10:00:00.000Z").item });
    const env: ActionEnv = { deps: world.h.deps, options: {} };
    const caller: ActionCaller = { principal: { ...world.h.owner.principal, personId: "local-owner", roles: [] }, companyRole: "member" };
    const press = await performRegistryAction(env, caller, { actionId: "task.stop", taskId: TASK_ID, binding: { revision: 0 }, requestKey: randomUUID(), via: "web" });
    const served = (await taskStandingFor(env, caller, await taskOf(world.h)))!;
    return { press, served, task: await taskOf(world.h), rows: await dispatchRows(world.h) };
  }

  it.each(["IMPLEMENT", "VERIFY"] as const)("the %s step the person stopped is blocked at once: the view lists Retry beside Close, says Retry (never 'Waiting for the task owner'), and the stop is not 'nothing was running'", async (stage) => {
    const { press, served, task } = await stoppedWhileRunning(stage);
    expect(press).toEqual({ status: "done" });
    expect(task.workflow?.state).toBe("BLOCKED");
    expect(served.view.action).toMatchObject({ id: "step.retry", allowed: true });
    expect(served.view.secondary.map((action) => action.id)).toEqual(["task.close"]);
    expect(served.view.status).toBe("needs_you");
    expect(served.view.headline).toContain("Retry it");
    expect(served.view.headline).not.toContain("Waiting for the task owner");
  });

  it("a run that gave its workspace back a moment ago keeps its own move: the Stop does not block the step (a plan written, or a pull request opened, is never dropped by a Stop pressed as the run ends)", async () => {
    const { task } = await stoppedWhileRunning("IMPLEMENT", { releasedAt: "2026-11-09T10:00:00.000Z" });
    expect(task.workflow?.state).toBe("RUNNING");
    expect(task.workflow?.revision).toBe(5);
  });

  it("a step due again from its row (the planner's automatic second run) is blocked at once, and its row is taken away in the same write", async () => {
    const { press, task, rows } = await stoppedWhileRunning("PLAN", { releasedAt: "2026-11-09T10:00:00.000Z", dueRow: true });
    expect(press).toEqual({ status: "done" });
    expect(task.workflow?.state).toBe("BLOCKED");
    expect(rows).toEqual([]);
  });
});
