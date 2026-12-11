// ONE-PLAN 1211 batch (override + admin wait, re-homed onto the one notifier): the two lanes that put words on the old Slack plan card and hold message now say them through the notifier.
//   a plan that waits on a company admin names the admins in the thread and carries the view's "Remind the admins" button (no dollar figure);
//   while the plan check's problems lock Approve, the thread says where to go past the lock ("Approve anyway" needs a reason typed on the page), with the page's link;
//   a login-bypass hold says where to release it; any other task says neither.
import { describe, expect, it } from "vitest";
import {
  OVERRIDE_WORDS, WORKFLOW_BLOCK_REASONS, WorkflowSnapshotSchema, createWorkflowSnapshot, taskActionButtonId, type ChannelEvent, type ConversationRef, type JsonValue, type OrgId, type TaskView, type TaskViewCore,
} from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { FAKE_CHANNEL_CAPABILITIES, FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { bindChannelSpace, recordTaskThread } from "../../packages/broker/src/core/channel/index.js";
import { renderMessage } from "../../packages/broker/src/core/notifier/index.js";
import { hostedNotifier } from "../../packages/broker/src/aws/hosted-notifier.js";
import { sessionPageUrl } from "../../packages/broker/src/core/decisions/open-path.js";
import { taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { workflowTaskKey } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import { TEST_COMPANY } from "../support/test-owner.js";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";

const ORG = TEST_COMPANY as OrgId;
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const SESSION = taskSessionId(TASK);
const CONVERSATION: ConversationRef = { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" };
const PAGE = sessionPageUrl("https://app.example.test", SESSION)!;
const NOW = "2026-12-11T10:00:00.000Z";
const OWNER_KEY = taskOwnerKey("local-owner", TASK);
const clock = { ms: Date.parse(NOW) };

const ADMIN_WORDS = "Waiting for a company admin to approve. It's over the company's spending limit for one task.";
const ADMINS_LINE = "Admins: Ana Admin and Ben Admin.";
const adminWaitCore = {
  stage: "plan", status: "waiting", headline: ADMIN_WORDS, move: { who: "role", role: "a company admin" }, secondary: [],
  action: { id: "task.remind-admins", label: "Remind the admins", allowed: true, binding: { revision: 3 } },
  wait: { code: "PLAN_APPROVAL", role: "a company admin" },
  adminWait: { words: ADMIN_WORDS, admins: ["Ana Admin", "Ben Admin"], adminsLine: ADMINS_LINE },
} as unknown as TaskViewCore;
const planWaitCore = {
  stage: "plan", status: "needs_you", headline: "The plan is ready for your approval.", move: { who: "you" }, secondary: [],
  action: { id: "plan.request-changes", label: "Ask for changes", allowed: true }, wait: { code: "PLAN_APPROVAL" },
} as unknown as TaskViewCore;
const holdCore = { stage: "proof", status: "stopped", headline: "A sign-in bypass was added.", move: { who: "you" }, secondary: [], stop: { code: "TASK_ERROR", cause: "x", fixer: "requester", action: { id: "work.send-back", label: "Send back", allowed: true } } } as unknown as TaskViewCore;

const critique = (count: number) => ({
  status: "done", revisions: 0,
  critiques: [{ verdict: "revise", points: Array.from({ length: count }, (_, i) => ({ id: `p${String(i)}`, severity: "blocking", text: `Problem ${String(i)}: the migration drops the table.` })), model: { provider: "p", modelId: "m", company: "other" } }],
});
const planWorkflow = (problems: number) => {
  const base = createWorkflowSnapshot({ taskId: TASK, ownerId: OWNER_KEY, now: NOW, definitionVersion: "1.1.0" });
  const plan = { id: "plan-1", type: "plan", version: 1, sha256: "a".repeat(64), producer: "agentx-worker-untrusted", objectKey: `tasks/${TASK}/plan-1.md`, createdAt: NOW };
  return WorkflowSnapshotSchema.parse({ ...base, stage: "PLAN_REVIEW", state: "WAITING", revision: 4, artifacts: [plan], critique: critique(problems) });
};
const holdWorkflow = () => WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: TASK, ownerId: OWNER_KEY, now: NOW, definitionVersion: "1.1.0" }), stage: "VERIFY", state: "BLOCKED", revision: 6, blockReason: WORKFLOW_BLOCK_REASONS.loginBypassStopped });

const WORKING = { stage: "plan", status: "working", headline: "Planning the change.", move: { who: "rovara" }, secondary: [] } as unknown as TaskViewCore;
/** What the thread is told when the task moves from Working to this state (the first message is the ack; the move edits it and, where it is loud, posts a reply). */
async function said(core: TaskViewCore, workflow: unknown): Promise<string> {
  let current = WORKING;
  const store = new MemoryDocumentStore();
  const adapter = new FakeChannelAdapter({ ...FAKE_CHANNEL_CAPABILITIES });
  const calls: ChannelEvent[] = [];
  const real = adapter.deliver.bind(adapter);
  adapter.deliver = async (event) => { calls.push(event); await real(event); };
  const record = (flow: unknown) => ({ ...workflowTaskKey(TASK), taskId: TASK, orgId: ORG, companyId: ORG, project: "web", title: "Add a retry", sessionId: SESSION, developerId: "dev_1", developerName: "Dana", updatedAt: NOW, workflow: flow as JsonValue });
  await store.put({ item: record({ revision: 1 }) });
  await bindChannelSpace({ store, orgId: ORG, now: () => clock.ms }, { channel: CONVERSATION.channel, tenant: CONVERSATION.tenant, space: CONVERSATION.space }, "web");
  await recordTaskThread({ store, orgId: ORG, now: () => clock.ms }, { sessionId: SESSION, conversation: CONVERSATION, personId: "dev_1" });
  const notifier = hostedNotifier({
    companyId: ORG, store, flow: { store }, threads: { adapterFor: (_org, channel) => (channel === CONVERSATION.channel ? adapter : undefined), companyOf: () => ORG },
    origin: () => "https://app.example.test",
    ownerStanding: async () => ({ view: current, prChecks: "none", standing: {} as never, statusView: {} as never }), now: () => clock.ms, log: () => undefined,
  });
  expect(await notifier.notify(TASK)).toMatchObject({ failed: 0 });
  current = core;
  await store.put({ item: record(workflow) });
  expect(await notifier.notify(TASK)).toMatchObject({ failed: 0 });
  expect(calls.length).toBeGreaterThan(1);
  return JSON.stringify(calls.map((event) => event.data));
}

describe("a plan that waits on a company admin, told by the one notifier", () => {
  const view = { id: TASK, version: 3, project: { id: "web", name: "web" }, source: { kind: "slack", requestedBy: { id: "dev_1", name: "Dana" } }, asked: "x", title: "Add a retry", ...adminWaitCore, proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, prs: [], proofHere: "", updatedAt: NOW } as unknown as TaskView;

  it("the thread reads the one sentence, who the admins are, and a Remind the admins button; no dollar figure", () => {
    const message = renderMessage(view, { taskUrl: PAGE });
    expect(message.text).toContain(ADMIN_WORDS);
    expect(message.text).toContain(ADMINS_LINE);
    expect(JSON.stringify(message.parts)).toContain(taskActionButtonId("task.remind-admins"));
    expect(message.text).not.toContain("$");
    expect(JSON.stringify(message.parts)).not.toContain("$");
  });

  it("through the real notifier the posted message carries the same", async () => {
    const text = await said(adminWaitCore, planWorkflow(0));
    expect(text).toContain(ADMINS_LINE);
    expect(text).toContain(taskActionButtonId("task.remind-admins"));
    expect(text).not.toContain("$");
  });
});

describe("the moves that need a reason typed on the page: the thread says where", () => {
  it("a locked plan says where to go past the lock, with the page link; an unlocked plan says nothing of it", async () => {
    const locked = await said(planWaitCore, planWorkflow(2));
    expect(locked).toContain(OVERRIDE_WORDS.onPage);
    expect(locked).toContain(PAGE);
    expect(await said(planWaitCore, planWorkflow(0))).not.toContain(OVERRIDE_WORDS.onPage);
  });

  it("a login-bypass hold says where to release it; any other stop says nothing of it", async () => {
    expect(await said(holdCore, holdWorkflow())).toContain(OVERRIDE_WORDS.holdOnPage);
    const other = WorkflowSnapshotSchema.parse({ ...holdWorkflow(), blockReason: "The step stopped." });
    expect(await said(holdCore, other)).not.toContain(OVERRIDE_WORDS.holdOnPage);
  });

  it("the renderer adds the words and the link only when it is given them", () => {
    const view = { id: TASK, version: 2, project: { id: "web", name: "web" }, source: { kind: "slack", requestedBy: { id: "dev_1", name: "Dana" } }, asked: "x", title: "Add a retry", ...planWaitCore, proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, prs: [], proofHere: "", updatedAt: NOW } as unknown as TaskView;
    expect(renderMessage(view, { taskUrl: PAGE, pageWords: OVERRIDE_WORDS.onPage }).text).toContain(`${OVERRIDE_WORDS.onPage} ${PAGE}`);
    expect(renderMessage(view, { taskUrl: PAGE }).text).not.toContain(OVERRIDE_WORDS.onPage);
  });
});
