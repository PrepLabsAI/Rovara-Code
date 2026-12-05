// A direct message to Rovara (Slack's `message.im`), as the core judges it (`core-host/chat-direct-message.ts`): a message must say which task it is about, and Rovara never guesses.
//   - a reply in the thread of a task's card sent in the direct message goes to that task (the same input a channel thread reply is);
//   - a message at the top goes to the person's only running task, when there is exactly one; with none or several nothing is saved and fixed words ask which task (up to five titles named, made inert);
//   - the same owner rule and the same delivery path (`postTaskMessage`) as every message to a task; the message is recorded with its source and where its "Seen" reaction goes.
// Every test fails without the change: the core had no direct message at all.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { orgProjectCatalogKey, projectRevisionKey, type JsonValue, type ProjectDefinition } from "@agentx/contracts";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { recordTaskThread } from "../../packages/broker/src/core/channel/threads.js";
import { taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { readTaskMessages } from "../../packages/broker/src/core-host/app/task-message.js";
import { addChatDirectMessage, DIRECT_LIST_MAX, DIRECT_MESSAGE_WORDS, manyRunningWords, type ChatDirectMessage } from "../../packages/broker/src/core-host/chat-direct-message.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { createCoreHostApp } from "../../packages/broker/src/core-host/index.js";
import type { DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";

const HONEST_CI = { honest: true as const, ciMode: () => "their_ci_fix" as const };
const TEAM = "T0AAAAAAA", DM = "D0DIRECT00", OTHER_DM = "D0OTHERDM0", USER = "U0OWNER0001";
const CARD_TS = "1700000000.000001", MESSAGE_TS = "1700000005.000002", REPLY_TS = "1700000006.000003";
const OWNER_ID = "person-owner-00000000001";
const OTHER_ID = "person-other-00000000001";
const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });

async function setup() {
  /** When set, no one's access to a task stands any more (read live by the owner rule). */
  const gone = { value: false, tasks: new Set<string>() };
  const world: FakeWorld = createFakeWorld();
  await world.store.put({ item: { ...projectRevisionKey(FAKE_COMPANY, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
  await world.store.put({ item: { ...orgProjectCatalogKey(FAKE_COMPANY, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
  const access: TaskFlowDeps["access"] = {
    ...createOwnerTaskAccess(),
    async checkStart() { return { allowed: true }; },
    async canAct(principal, task) { return principal.personId === task.developerId; },
    async ownerActing(principal, task) { return !gone.value && !gone.tasks.has(task.taskId) && principal.personId === task.developerId ? { actorId: task.ownerKey } : undefined; },
  };
  const app = createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access, repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: HONEST_CI }),
  });
  const runtime = await app.runtimeFor(FAKE_COMPANY);
  const person = (personId: string): DeployedCaller => ({ principal: testOwnerPrincipal({ companyId: FAKE_COMPANY, personId }), client: "test" });
  const owner = person(OWNER_ID);
  const other = person(OTHER_ID);
  const deps = {
    chatThreads: { companyOf: async ({ channel, tenant }: { channel: string; tenant: string }) => (channel === "slack" && tenant === TEAM ? FAKE_COMPANY : undefined) },
    runtimeFor: async () => runtime, now: () => world.clock.now,
  };
  const startTask = async (caller: DeployedCaller, instructions: string) => {
    const { task } = await runtime.flow.start({ principal: caller.principal, client: "test", origin: "app" }, { requestId: randomUUID(), project: "payments", instructions, workflow: true, workflowPath: "QUICK" });
    return task;
  };
  const message = (extra: Partial<ChatDirectMessage> = {}): ChatDirectMessage => ({
    conversation: { channel: "slack", tenant: TEAM, space: DM, thread: MESSAGE_TS }, actor: { channel: "slack", tenant: TEAM, userId: USER }, messageId: MESSAGE_TS, text: "also log the request id", inThread: false, ...extra,
  });
  const notes = async (taskId: string) => (await readTaskMessages(world.store, { taskId })).map((view) => view.text);
  const rememberCard = async (taskId: string, space = DM, thread = CARD_TS) => {
    const task = (await readTask(runtime.flow.deps, taskId))!;
    await recordTaskThread({ store: world.store, orgId: FAKE_COMPANY, now: () => world.clock.now }, {
      sessionId: typeof task.sessionId === "string" ? task.sessionId : taskSessionId(task.taskId), conversation: { channel: "slack", tenant: TEAM, space, thread }, personId: OWNER_ID, actor: { channel: "slack", tenant: TEAM, userId: USER },
    });
  };
  return { world, runtime, gone, owner, other, deps, startTask, message, notes, rememberCard };
}

describe("a message at the top of the direct message", () => {
  it("goes to the person's only running task, through the one delivery path, recorded with its source and where its Seen reaction goes", async () => {
    const t = await setup();
    const task = await t.startTask(t.owner, "Add a /health endpoint");
    const answer = await addChatDirectMessage(t.deps, t.owner, t.message());
    expect(answer).toEqual({ outcome: "task", result: { outcome: "captured", notice: "note_saved" } });
    expect(await t.notes(task.taskId)).toEqual(["also log the request id"]);
    const [note] = await t.world.store.query({ pk: `DEVTASK#${task.taskId}`, sk: { op: "beginsWith", prefix: "NOTE#msg_" } }).then((page) => page.items);
    expect(note).toMatchObject({ channel: "slack", replyRef: `${TEAM}:${DM}:${MESSAGE_TS}` });
    // The same Slack message again is the same message: nothing more is saved, and it is answered as already saved.
    expect(await addChatDirectMessage(t.deps, t.owner, t.message())).toEqual({ outcome: "task", result: { outcome: "duplicate" } });
    expect(await t.notes(task.taskId)).toHaveLength(1);
  });

  it("with no running task saves nothing and says so in fixed words", async () => {
    const t = await setup();
    const answer = await addChatDirectMessage(t.deps, t.owner, t.message());
    expect(answer).toEqual({ outcome: "words", words: DIRECT_MESSAGE_WORDS.none });
    expect(JSON.stringify(answer)).not.toContain("request id");
    // Another person's running task is not this person's.
    const theirs = await t.startTask(t.other, "Their task");
    expect(await addChatDirectMessage(t.deps, t.owner, t.message())).toEqual({ outcome: "words", words: DIRECT_MESSAGE_WORDS.none });
    expect(await t.notes(theirs.taskId)).toEqual([]);
  });

  it("with several running tasks never guesses: nothing is saved, and the words ask which task and name up to five", async () => {
    const t = await setup();
    const tasks = [];
    for (let at = 0; at < DIRECT_LIST_MAX + 2; at += 1) tasks.push(await t.startTask(t.owner, `Task number ${at}`));
    const running = (await Promise.all(tasks.map((task) => readTask(t.runtime.flow.deps, task.taskId)))).filter((task) => task?.workflow?.state === "RUNNING" || task?.workflow?.state === "READY");
    const answer = await addChatDirectMessage(t.deps, t.owner, t.message());
    expect(answer.outcome).toBe("words");
    const words = (answer as { words: string }).words;
    expect(words).toContain(`You have ${running.length} tasks running`);
    expect(words.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(Math.min(running.length, DIRECT_LIST_MAX));
    if (running.length > DIRECT_LIST_MAX) expect(words).toContain(`and ${running.length - DIRECT_LIST_MAX} more`);
    for (const task of tasks) expect(await t.notes(task.taskId)).toEqual([]);
  });

  it("makes the titles it names inert, so nobody is pinged and nothing becomes a link", () => {
    const words = manyRunningWords(["<!channel> see <https://evil.example|click> @here `x`", "Second", "Third"]);
    expect(words).not.toMatch(/[<>@`]/u);
    expect(words).not.toContain("://");
    expect(words).toContain("You have 3 tasks running");
    expect(manyRunningWords(Array.from({ length: 9 }, (_, at) => `T${at}`)).split("\n").filter((line) => line.startsWith("- "))).toHaveLength(DIRECT_LIST_MAX);
  });

  it("refuses a person whose access to the task is gone, saving nothing (the owner rule, read live)", async () => {
    const t = await setup();
    const task = await t.startTask(t.owner, "Add a /health endpoint");
    t.gone.value = true;
    expect(await addChatDirectMessage(t.deps, t.owner, t.message())).toEqual({ outcome: "task", result: { outcome: "refused", notice: "not_allowed" } });
    expect(await t.notes(task.taskId)).toEqual([]);
  });
});

describe("the tasks a message names, and the one it goes to, are only ones the person may message", () => {
  it("with several running tasks names only those the person may message, never one they may not", async () => {
    const t = await setup();
    const kept = await t.startTask(t.owner, "Kept task");
    const lost = await t.startTask(t.owner, "Lost task");
    const third = await t.startTask(t.owner, "Third task");
    t.gone.tasks.add(lost.taskId);
    const answer = await addChatDirectMessage(t.deps, t.owner, t.message());
    expect(answer.outcome).toBe("words");
    const words = (answer as { words: string }).words;
    expect(words).toContain("You have 2 tasks running");
    expect(words).toContain("Kept task");
    expect(words).toContain("Third task");
    expect(words).not.toContain("Lost task");
    for (const task of [kept, lost, third]) expect(await t.notes(task.taskId)).toEqual([]);
    // The same in a thread that is no task's card.
    const inThread = await addChatDirectMessage(t.deps, t.owner, t.message({ conversation: { channel: "slack", tenant: TEAM, space: DM, thread: CARD_TS }, messageId: REPLY_TS, inThread: true }));
    expect((inThread as { words: string }).words).not.toContain("Lost task");
  });

  it("with several running tasks and one the person may message, asks which task: it is never chosen for them", async () => {
    const t = await setup();
    const kept = await t.startTask(t.owner, "Kept task");
    const lost = await t.startTask(t.owner, "Lost task");
    t.gone.tasks.add(lost.taskId);
    const answer = await addChatDirectMessage(t.deps, t.owner, t.message());
    expect(answer.outcome).toBe("words");
    expect((answer as { words: string }).words).toContain("Kept task");
    expect((answer as { words: string }).words).not.toContain("Lost task");
    expect(await t.notes(kept.taskId)).toEqual([]);
  });

  it("with several running tasks and none the person may message gives the refusal and saves nothing", async () => {
    const t = await setup();
    const first = await t.startTask(t.owner, "First task");
    const second = await t.startTask(t.owner, "Second task");
    t.gone.tasks.add(first.taskId);
    t.gone.tasks.add(second.taskId);
    expect(await addChatDirectMessage(t.deps, t.owner, t.message())).toEqual({ outcome: "task", result: { outcome: "refused", notice: "not_allowed" } });
    expect(await t.notes(first.taskId)).toEqual([]);
    expect(await t.notes(second.taskId)).toEqual([]);
  });

  it("names a single task in plain words, not as a count of one", () => {
    const words = manyRunningWords(["Only one"]);
    expect(words).not.toContain("1 tasks");
    expect(words).toContain("- Only one");
  });
});

describe("a reply in a thread of the direct message", () => {
  it("in the thread of a task's card goes to that task, even when the person has several running", async () => {
    const t = await setup();
    const first = await t.startTask(t.owner, "First task");
    const second = await t.startTask(t.owner, "Second task");
    await t.rememberCard(second.taskId);
    const answer = await addChatDirectMessage(t.deps, t.owner, t.message({ conversation: { channel: "slack", tenant: TEAM, space: DM, thread: CARD_TS }, messageId: REPLY_TS, inThread: true }));
    expect(answer).toEqual({ outcome: "task", result: { outcome: "captured", notice: "note_saved" } });
    expect(await t.notes(second.taskId)).toEqual(["also log the request id"]);
    expect(await t.notes(first.taskId)).toEqual([]);
  });

  it("in a thread that is no task's card names no task and saves nothing", async () => {
    const t = await setup();
    const task = await t.startTask(t.owner, "Only task");
    await t.rememberCard(task.taskId, DM, CARD_TS);
    // Another thread, and another direct message: neither is the card's.
    for (const conversation of [{ space: DM, thread: "1700000009.000009" }, { space: OTHER_DM, thread: CARD_TS }]) {
      const answer = await addChatDirectMessage(t.deps, t.owner, t.message({ conversation: { channel: "slack", tenant: TEAM, ...conversation }, messageId: REPLY_TS, inThread: true }));
      expect(answer).toEqual({ outcome: "words", words: DIRECT_MESSAGE_WORDS.which });
    }
    expect(await t.notes(task.taskId)).toEqual([]);
  });

  it("is refused for a task another person owns, even in the card's own thread", async () => {
    const t = await setup();
    const task = await t.startTask(t.owner, "Owner's task");
    await t.rememberCard(task.taskId);
    const answer = await addChatDirectMessage(t.deps, t.other, t.message({ conversation: { channel: "slack", tenant: TEAM, space: DM, thread: CARD_TS }, messageId: REPLY_TS, inThread: true }));
    expect(answer).toEqual({ outcome: "words", words: DIRECT_MESSAGE_WORDS.which });
    expect(await t.notes(task.taskId)).toEqual([]);
  });
});

describe("what is not a direct message with Rovara", () => {
  it("is refused when the conversation is a channel, or the workspace is another company's, and nothing is read", async () => {
    const t = await setup();
    const task = await t.startTask(t.owner, "Only task");
    const channel = await addChatDirectMessage(t.deps, t.owner, t.message({ conversation: { channel: "slack", tenant: TEAM, space: "C0SHARED00", thread: MESSAGE_TS } }));
    expect(channel).toEqual({ outcome: "words", words: DIRECT_MESSAGE_WORDS.notDirect });
    const foreign = await addChatDirectMessage(t.deps, t.owner, t.message({ conversation: { channel: "slack", tenant: "T0BBBBBBB", space: DM, thread: MESSAGE_TS }, actor: { channel: "slack", tenant: "T0BBBBBBB", userId: USER } }));
    expect(foreign).toEqual({ outcome: "task", result: { outcome: "refused", notice: "not_allowed" } });
    const mismatch = await addChatDirectMessage(t.deps, t.owner, t.message({ actor: { channel: "slack", tenant: "T0BBBBBBB", userId: USER } }));
    expect(mismatch).toEqual({ outcome: "task", result: { outcome: "refused", notice: "not_allowed" } });
    expect(await t.notes(task.taskId)).toEqual([]);
    expect(await readTask(t.runtime.flow.deps, task.taskId).then((found) => found?.threadNoteCount ?? 0)).toBe(0);
  });
});
