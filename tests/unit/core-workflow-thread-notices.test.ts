import { randomUUID } from "node:crypto";
import { orgChannelBindingKey } from "@agentx/contracts";
import { linkSpace } from "../support/channel-link-seed.js";
import { describe, expect, it } from "vitest";
import { SLACK_CHANNEL, createWorkflowSnapshot, type ChannelAdapter, type ChannelEvent, type StoredDocument, type WorkflowSnapshot } from "@agentx/contracts";
import { hostedSlackThreads } from "../../packages/broker/src/aws/slack-thread-channel.js";
import { workflowThreadRefresh } from "../../packages/broker/src/core/channel/workflow-notices.js";
import { recordTaskThread } from "../../packages/broker/src/core/channel/threads.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { workflowMessage } from "../../packages/broker/src/developer/workflow-messages.js";
import { createFakeWorld, FAKE_COMPANY } from "../support/core-host-fakes.js";

async function world(milestones?: boolean | (() => boolean), taskActions?: { buttons?: number; capability?: boolean; offered?: { plan?: boolean; merge?: boolean; people?: boolean } }) {
  const fake = createFakeWorld();
  const taskId = randomUUID();
  const sessionId = taskSessionId(taskId);
  const events: ChannelEvent[] = [];
  let member = true;
  let company: string = FAKE_COMPANY;
  let fails = false;
  const adapter: ChannelAdapter = { capabilities: { threads: true, buttons: taskActions?.buttons ?? 5, edits: true, maxTextLength: 40000, proactive: true, ...(taskActions?.capability === true ? { taskActions: true } : {}) }, projects: [], stepUp: [],
    async deliver(event) { if (fails) throw new Error("offline"); events.push(event); } };
  const workflow = { ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: new Date(fake.clock.now).toISOString(), definitionVersion: "1.1.0" }), stage: "IMPLEMENT", state: "RUNNING", revision: 5 } as WorkflowSnapshot;
  const put = async (value: WorkflowSnapshot) => fake.store.put({ item: JSON.parse(JSON.stringify({ ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: FAKE_COMPANY, orgId: FAKE_COMPANY, sessionId, workflow: value })) as StoredDocument });
  await put(workflow);
  await recordTaskThread({ store: fake.store, orgId: FAKE_COMPANY, now: () => fake.clock.now }, { sessionId, personId: "dev-a", actor: { channel: SLACK_CHANNEL, tenant: "T0123456789", userId: "U0123456789" }, conversation: { channel: SLACK_CHANNEL, tenant: "T0123456789", space: "C0123456789", thread: "1700000000.000001" } });
  await linkSpace(fake.store, FAKE_COMPANY, { channel: SLACK_CHANNEL, tenant: "T0123456789", space: "C0123456789" });
  const threads = hostedSlackThreads({ workspaces: { requireCompany: async () => FAKE_COMPANY, tokenForCompany: async () => undefined } });
  const refresh = workflowThreadRefresh({ messageOf: (message) => threads.messageOf!(message), store: fake.store, companyId: FAKE_COMPANY, now: () => fake.clock.now, ...(milestones === undefined ? {} : { milestones }), ...(taskActions?.offered === undefined ? {} : { taskActions: taskActions.offered }),
    taskUrl: () => "https://app.example/app/sessions/" + sessionId, registry: { get: (() => adapter) as never }, companyOf: async () => company, isMember: async () => member });
  return { fake, workflow, put, events, refresh: () => refresh(FAKE_COMPANY, sessionId, taskId), member: (value: boolean) => { member = value; }, company: (value: string) => { company = value; }, fails: (value: boolean) => { fails = value; } };
}

describe("core workflow thread notices", () => {
  it("ports the existing workflow words into the task's recorded thread, once", async () => {
    const w = await world();
    await w.refresh(); await w.refresh();
    expect(w.events).toHaveLength(1);
    expect(w.events[0]).toMatchObject({ type: "message", conversation: { thread: "1700000000.000001" } });
    const event = w.events[0]!;
    if (event.type !== "message") throw new Error("not a workflow notice");
    expect(event.data.text).toContain(workflowMessage({ taskId: "irrelevant", workflow: w.workflow })!.text);
  });
  it("sends no workflow milestone line while the host's milestone switch is off, and sends it once the switch is on (R8)", async () => {
    let on = false;
    const w = await world(() => on);
    await w.refresh(); await w.refresh();
    expect(w.events).toEqual([]);
    on = true;
    await w.refresh();
    expect(w.events).toHaveLength(1);
    const literal = await world(false);
    await literal.refresh();
    expect(literal.events).toEqual([]);
  });
  it("refuses foreign tenants and removed members without consuming the notice", async () => {
    const w = await world();
    w.company("org_bbbbbbbbbbbbbbbbbbbb"); await w.refresh();
    w.company(FAKE_COMPANY); w.member(false); await w.refresh();
    expect(w.events).toEqual([]);
    w.member(true); await w.refresh(); expect(w.events).toHaveLength(1);
  });
  it("retries a failed delivery even when the session summary has not changed", async () => {
    const w = await world(); w.fails(true);
    await expect(w.refresh()).rejects.toThrow("offline");
    w.fails(false); await w.refresh(); expect(w.events).toHaveLength(1);
  });
  it("leaves the existing four moments to their own handler", async () => {
    const w = await world();
    for (const [stage, state] of [["PLAN_REVIEW", "WAITING"], ["WAIT_FOR_MERGE", "WAITING"], ["MERGED", "COMPLETE"], ["CLOSED", "COMPLETE"]] as const) {
      await w.put({ ...w.workflow, stage, state }); await w.refresh();
    }
    expect(w.events).toEqual([]);
  });
});

it.each(["IMPLEMENT", "VERIFY", "REVIEW", "PULL_REQUEST"] as const)("review3: %s notices omit retired controls that refuse core owners and retain the task page", async (stage) => {
  const w = await world();
  const workflow = { ...w.workflow, stage, state: "BLOCKED" as const };
  // Negative control: these are actionable legacy cards, rather than an already buttonless moment.
  expect(workflowMessage({ taskId: "irrelevant", workflow })!.blocks.some((block) => block["type"] === "actions")).toBe(true);
  await w.put(workflow);
  await w.refresh();
  expect(w.events).toHaveLength(1);
  const event = w.events[0]!;
  expect(event.type).toBe("message");
  if (event.type !== "message") throw new Error("not a workflow notice");
  expect(event.data.actions ?? []).toEqual([]);
  expect((event.data.parts ?? []).filter((part) => part.type === "actions")).toEqual([]);
  expect(event.data.text).toContain("https://app.example/app/sessions/");
  expect((event.data.parts ?? []).some((part) => part.type === "section" && part.text.includes("https://app.example/app/sessions/"))).toBe(true);
});

// PLAN-FILE-EXTENSIONS review (Opus): a task blocked before the reason became a sentence still holds the old lower-case
// words; its notice still says why the plan couldn't be read (the stored category), not only that it couldn't.
it.each(["The plan couldn't be read.", "the plan couldn't be read"])("an unreadable plan blocked with the reason %j still names the stored category", async (blockReason) => {
  const w = await world();
  const workflow = { ...w.workflow, stage: "PLAN" as const, state: "BLOCKED" as const, blockReason };
  const sessionId = taskSessionId(workflow.taskId);
  await w.fake.store.put({ item: JSON.parse(JSON.stringify({ ...taskKey(workflow.taskId), entityType: "DEVELOPER_TASK", taskId: workflow.taskId, companyId: FAKE_COMPANY, orgId: FAKE_COMPANY, sessionId, workflow,
    planUnreadable: { workflowRevision: workflow.revision, errors: ["The plan must say which files change."], category: "claims-shape" } })) as StoredDocument });
  await w.refresh();
  expect(w.events).toHaveLength(1);
  const event = w.events[0]!;
  if (event.type !== "message") throw new Error("not a workflow notice");
  expect(event.data.text).toContain("the claims or decisions did not match the required format");
});

// S1: where the thread's adapter takes the registry's presses (and the host serves the registry), the notice carries what the task offers now as buttons; public, so a button holds only the task, the revision and a layout hint.
describe("task action buttons on a workflow notice (S1)", () => {
  const buttonsOf = (event: ChannelEvent): Array<{ type: string; actionId?: string; label: string; value?: string; style?: string; url?: string }> => {
    if (event.type !== "message") throw new Error("not a notice");
    return (event.data.parts ?? []).flatMap((part) => (part.type === "actions" ? part.actions : [])) as never;
  };
  const blocked = async (stage: "IMPLEMENT" | "VERIFY" | "PULL_REQUEST", options: Parameters<typeof world>[1]) => {
    const w = await world(undefined, options);
    await w.put({ ...w.workflow, stage, state: "BLOCKED" as const, blockReason: "the step stopped" });
    await w.refresh();
    return w;
  };

  it("offers the retry for the step that stopped, with a link to the task last, and a value that carries no label, right or price", async () => {
    const w = await blocked("IMPLEMENT", { capability: true, buttons: 10, offered: { plan: true, merge: true, people: true } });
    const buttons = buttonsOf(w.events[0]!);
    expect(buttons.map((button) => button.actionId)).toEqual(expect.arrayContaining(["rovara_task:step.retry", "rovara_task:task.close", "rovara_task:people.view"]));
    expect(buttons.at(-1)).toMatchObject({ type: "link", label: "Open the task" });
    const retry = buttons.find((button) => button.actionId === "rovara_task:step.retry")!;
    expect(retry.label).toBe("Retry coding");
    // A retry of coding needs no form: one press. (Only the task and the revision it was shown.)
    expect(Object.keys(JSON.parse(retry.value!) as object).sort()).toEqual(["r", "t"]);
    const close = buttons.find((button) => button.actionId === "rovara_task:task.close")!;
    expect(close).toMatchObject({ style: "danger" });
    expect(JSON.parse(close.value!)).toMatchObject({ n: 1 });
    expect(buttons.some((button) => button.actionId === "rovara_task:people.take-ownership")).toBe(false);
  });

  it("offers nothing the adapter did not declare and the host does not serve, and keeps to the adapter's button count with the link still there", async () => {
    const laptop = await blocked("IMPLEMENT", { capability: false, offered: { plan: true, merge: true, people: true } });
    expect(buttonsOf(laptop.events[0]!)).toEqual([]);
    const unwired = await blocked("IMPLEMENT", { capability: true });
    expect(buttonsOf(unwired.events[0]!)).toEqual([]);
    const small = await blocked("IMPLEMENT", { capability: true, buttons: 2, offered: { plan: true, merge: true, people: true } });
    const few = buttonsOf(small.events[0]!);
    expect(few).toHaveLength(2);
    expect(few.at(-1)).toMatchObject({ type: "link" });
  });

  it("offers the checks choice for blocked checks and the retry of the pull request for a blocked publication", async () => {
    const verify = await blocked("VERIFY", { capability: true, buttons: 10, offered: { people: false } });
    expect(buttonsOf(verify.events[0]!).find((button) => button.actionId === "rovara_task:step.retry")?.label).toBe("Choose checks and retry");
    const publish = await blocked("PULL_REQUEST", { capability: true, buttons: 10, offered: { people: false } });
    expect(buttonsOf(publish.events[0]!).some((button) => button.actionId === "rovara_task:step.retry")).toBe(true);
  });
  it("sends nothing into a thread whose channel link is paused or removed, and sends again once it serves", async () => {
    const w = await world();
    const ref = { channel: SLACK_CHANNEL, tenant: "T0123456789", space: "C0123456789" };
    await linkSpace(w.fake.store, FAKE_COMPANY, ref, { pausedAt: "2026-12-03T12:00:00.000Z", pausedReason: "became_shared" });
    await w.refresh();
    expect(w.events).toEqual([]);
    await w.fake.store.delete({ key: orgChannelBindingKey(FAKE_COMPANY, ref) });
    await w.refresh();
    expect(w.events).toEqual([]);
    await linkSpace(w.fake.store, FAKE_COMPANY, ref);
    await w.refresh();
    expect(w.events).toHaveLength(1);
  });
});

// One post per step per task (DUPPOST-1209): the plan self-check's automatic revision and the review's start each move the workflow on by revisions that say the same words; the thread hears them once.
describe("one post per step, however many revisions it took (DUPPOST-1209)", () => {
  const texts = (events: ChannelEvent[]): string[] => events.map((event) => (event.type === "message" ? event.data.text : ""));
  const setup = async () => {
    const w = await world();
    const sessionId = taskSessionId(w.workflow.taskId);
    const putTask = async (workflow: WorkflowSnapshot, planSelfCheck?: Record<string, unknown>) => w.fake.store.put({ item: JSON.parse(JSON.stringify({ ...taskKey(workflow.taskId), entityType: "DEVELOPER_TASK", taskId: workflow.taskId, companyId: FAKE_COMPANY, orgId: FAKE_COMPANY, sessionId, workflow,
      ...(planSelfCheck === undefined ? {} : { planSelfCheck }) })) as StoredDocument });
    const at = (stage: string, state: string, revision: number) => ({ ...w.workflow, stage, state, revision }) as WorkflowSnapshot;
    return { ...w, putTask, at };
  };
  const spent = (runRevision?: number) => ({ artifactType: "plan", version: 1, used: 1, ...(runRevision === undefined ? {} : { runRevision }) });

  it("says 'working on the plan' once when the self-check sends the plan back and the planner starts again (the beta duplicate: revisions 4, 5 and 6)", async () => {
    const w = await setup();
    await w.putTask(w.at("PLAN", "RUNNING", 4)); await w.refresh();
    expect(texts(w.events)).toHaveLength(1);
    expect(texts(w.events)[0]).toContain("Working on the coding plan");
    // The revision asked for (5) and its start (6): the same run.
    await w.putTask(w.at("PLAN", "RUNNING", 5), spent(4)); await w.refresh();
    await w.putTask(w.at("PLAN", "RUNNING", 6), spent(4)); await w.refresh();
    expect(w.events).toHaveLength(1);
  });
  it("two senders racing on the same step produce one post", async () => {
    const w = await setup();
    await w.putTask(w.at("PLAN", "RUNNING", 4)); await w.refresh();
    await w.putTask(w.at("PLAN", "RUNNING", 6), spent(4));
    await Promise.allSettled([w.refresh(), w.refresh(), w.refresh()]);
    await w.refresh();
    expect(w.events).toHaveLength(1);
    const racing = await setup();
    await racing.putTask(racing.at("REVIEW", "RUNNING", 14));
    await Promise.allSettled([racing.refresh(), racing.refresh()]);
    await racing.refresh();
    expect(racing.events).toHaveLength(1);
  });
  it("a later real step still posts, and a planning run of a new document version is not the earlier run", async () => {
    const w = await setup();
    await w.putTask(w.at("PLAN", "RUNNING", 4)); await w.refresh();
    await w.putTask(w.at("PLAN", "RUNNING", 6), spent(4)); await w.refresh();
    await w.putTask(w.at("IMPLEMENT", "RUNNING", 8), spent(4)); await w.refresh();
    expect(w.events).toHaveLength(2);
    expect(texts(w.events)[1]).not.toContain("Working on the coding plan");
    // The owner asks for changes: the next version's planning run (one plan stored, budget of the first version) is said again.
    const second = { ...w.at("PLAN", "RUNNING", 12), artifacts: [{ type: "plan", id: "a1", version: 1, createdAt: "2026-12-08T22:59:55.741Z", objectKey: "k", sha256: "a".repeat(64), format: "structured" }] } as unknown as WorkflowSnapshot;
    await w.putTask(second, spent(4)); await w.refresh();
    expect(w.events).toHaveLength(3);
  });
  it("a retry of planning after the run stopped is said again, though the same document version's budget is spent", async () => {
    const w = await setup();
    await w.putTask(w.at("PLAN", "RUNNING", 4)); await w.refresh();
    await w.putTask(w.at("PLAN", "RUNNING", 6), spent(4)); await w.refresh();
    expect(w.events).toHaveLength(1);
    // The planner stopped (7) and the owner chose Retry planning (8): the same version, the budget still spent, but a new run.
    await w.putTask({ ...w.at("PLAN", "BLOCKED", 7), blockReason: "the planner stopped" }, spent(4)); await w.refresh();
    await w.putTask(w.at("PLAN", "RUNNING", 8), spent(4)); await w.refresh();
    expect(w.events).toHaveLength(3);
    expect(texts(w.events)[2]).toContain("Working on the coding plan");
  });
  it("a record from before the run's revision was kept still keys by the revisions spent", async () => {
    const w = await setup();
    await w.putTask(w.at("PLAN", "RUNNING", 4)); await w.refresh();
    await w.putTask(w.at("PLAN", "RUNNING", 5), spent()); await w.refresh();
    expect(w.events).toHaveLength(1);
  });
  it("a post that failed is tried again by the next sender, once", async () => {
    const w = await setup();
    await w.putTask(w.at("PLAN", "RUNNING", 4)); w.fails(true);
    await expect(w.refresh()).rejects.toThrow("offline");
    w.fails(false);
    await w.putTask(w.at("PLAN", "RUNNING", 6), spent(4));
    await w.refresh(); await w.refresh();
    expect(w.events).toHaveLength(1);
  });
  it("says the checks passed and the reviews are running once, not twice two seconds apart (the beta duplicate: revisions 13 and 14)", async () => {
    const w = await setup();
    await w.putTask(w.at("REVIEW", "WAITING", 13)); await w.refresh();
    await w.putTask(w.at("REVIEW", "RUNNING", 14)); await w.refresh();
    expect(w.events).toHaveLength(1);
    expect(texts(w.events)[0]).toContain("Code and security reviews are running on the checked code.");
    expect(texts(w.events)[0]).not.toContain("Starting the code and security reviews");
    // A review that stopped is a later step with its own post, and the owner's Retry running again is said.
    await w.putTask({ ...w.at("REVIEW", "BLOCKED", 15), blockReason: "the reviews stopped" }); await w.refresh();
    await w.putTask(w.at("REVIEW", "RUNNING", 16)); await w.refresh();
    expect(w.events).toHaveLength(3);
  });
});
