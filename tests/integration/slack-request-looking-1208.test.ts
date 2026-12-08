// SLACK-UX-1208: a plain @mention hears "Looking at this..." at once, while the classifier runs (it takes seconds), and that same message is edited in place (chat.update) into the card, the
// answer or the started notice. These tests run the Slack service's routing on the strict Slack double and the production choice store: the acknowledgement comes before the check ends, the card
// lands in the same message, a press on it starts exactly once, only its requester can press it, and a message that cannot be edited falls back to a new one with nothing left saying "Looking".
import { describe, expect, it } from "vitest";
import {
  ANSWER_WORDS, ROUTE_LOOKING_TEXT, WORKFLOW_PATH_FULL_ACTION, WORKFLOW_PATH_QUICK_ACTION, WORKFLOW_STOP_ACTION, routedChoiceId, workflowChoiceKey,
  type RequestRouteKind, type SlackRequestMessage, type SlackThread,
} from "../../packages/contracts/src/index.js";
import { createChoiceOffer, routeSlackRequest, type RequestRoutingDependencies, type RoutingMessageEditor } from "../../packages/slack-service/src/request-routing.js";
import { createAnswerChoices, createAnswerDoor } from "../../packages/slack-service/src/slack-answer-door.js";
import { createDynamoWorkflowChoiceStore, startChosenWorkflow, type SlackWorkflowStartInput } from "../../packages/broker/src/aws/slack-workflow-choice.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { StrictSlackWeb } from "../support/strict-slack.js";

const THREAD: SlackThread = { teamId: "T0BSHLLUGBD", channelId: "C0123456789", threadTs: "1695500000.000001" };
const REQUESTER = "U0123456789";
const TEAMMATE = "U0TEAMMATE1";
const message: SlackRequestMessage = { version: 1, eventId: "Ev0000001208", thread: THREAD, userId: REQUESTER, text: "Fix the login typo", receivedAt: "2026-12-08T12:00:00.000Z" };

function world(options: { failUpdates?: boolean } = {}) {
  const db = new FakeDynamoDb();
  const slack = new StrictSlackWeb({ briefLimit: 1_200 });
  const logs: Array<{ event: string; fields: Readonly<Record<string, string | number | boolean>> }> = [];
  const log = (event: string, fields: Readonly<Record<string, string | number | boolean>>) => { logs.push({ event, fields }); };
  const removed: string[] = [];
  const post = async (thread: SlackThread, text: string, blocks?: unknown[]) => slack.post({ channel: thread.channelId, threadTs: thread.threadTs, text, ...(blocks === undefined ? {} : { blocks }) }).ts;
  const update = async (thread: SlackThread, ts: string, text: string, blocks?: unknown[]) => {
    if (options.failUpdates === true) throw Object.assign(new Error("message_not_found"), { name: "SlackError" });
    slack.update({ channel: thread.channelId, ts, text, blocks: blocks ?? [] });
  };
  const editor: RoutingMessageEditor = { post: async (thread, text) => post(thread, text), update, remove: async (_thread, ts) => { removed.push(ts); } };
  const offer = createChoiceOffer({ documentClient: db, tableName: "threads", log, post, update });
  const notify = async (thread: SlackThread, text: string, blocks?: Array<Record<string, unknown>>) => { await post(thread, text, blocks); };
  const store = createDynamoWorkflowChoiceStore({ documentClient: db, tableName: "threads" });
  /** The adapter's path: the same dependencies with no editor. */
  const bareDeps = (over: Partial<RequestRoutingDependencies> = {}): RequestRoutingDependencies => ({ offer, notify, finish: async () => undefined, log, ...over });
  const deps = (over: Partial<RequestRoutingDependencies> = {}): RequestRoutingDependencies => bareDeps({ editor, ...over });
  return { db, slack, logs, removed, offer, notify, editor, store, deps, bareDeps, post, update, log };
}
const buttonsOf = (blocks: unknown[] | undefined): string[] => ((blocks ?? []) as Array<{ type: string; elements?: Array<{ action_id?: string }> }>)
  .filter((block) => block.type === "actions").flatMap((block) => (block.elements ?? []).map((element) => element.action_id ?? ""));
const route = (kind: RequestRouteKind) => async () => ({ kind, outcome: "ok" as const });

describe("the acknowledgement comes before the check ends", () => {
  it("posts \"Looking at this...\" in the thread while the classifier is still working, then edits it into the card", async () => {
    const w = world();
    let release: (value: { kind: RequestRouteKind; outcome: "ok" }) => void = () => undefined;
    const routed = new Promise<{ kind: RequestRouteKind; outcome: "ok" }>((resolve) => { release = resolve; });
    const finished = routeSlackRequest(message, w.deps({ route: () => routed }));
    // The classifier has not answered, and the thread already has its line.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.slack.posts.map((post) => [post.threadTs, post.text, post.blocks])).toEqual([[THREAD.threadTs, ROUTE_LOOKING_TEXT, undefined]]);
    expect(w.slack.updates).toEqual([]);
    release({ kind: "small_change", outcome: "ok" });
    await finished;
    expect(w.slack.posts).toHaveLength(1);
    expect(w.slack.updates).toHaveLength(1);
  });

  it("the check itself is not delayed by the acknowledgement: both start together", async () => {
    const w = world();
    const order: string[] = [];
    let slackSaid = false;
    const slowPost = async (thread: SlackThread, text: string) => { order.push("ack-started"); await new Promise((resolve) => setTimeout(resolve, 40)); slackSaid = true; return w.post(thread, text); };
    await routeSlackRequest(message, w.deps({ editor: { ...w.editor, post: slowPost }, route: async () => { order.push(`check-started:${String(slackSaid)}`); return { kind: "large_change", outcome: "ok" }; } }));
    expect(order).toEqual(["ack-started", "check-started:false"]);
  });

  it("says nothing extra for small talk, which needs no check", async () => {
    const w = world();
    await routeSlackRequest({ ...message, text: "hello" }, w.deps({ route: route("unclear") }));
    expect(w.slack.posts.map((post) => post.text)).toHaveLength(1);
    expect(w.slack.posts[0]!.text).not.toBe(ROUTE_LOOKING_TEXT);
    expect(w.slack.updates).toEqual([]);
  });
});

describe("the card is edited into the same message", () => {
  it("one message per request: the acknowledgement becomes the card, with its buttons and \"Only <requester> can choose.\", and the saved choice names it", async () => {
    const w = world();
    await routeSlackRequest(message, w.deps({ route: route("small_change") }));
    expect(w.slack.posts).toHaveLength(1);
    const lookingTs = w.slack.posts[0]!.ts;
    const edit = w.slack.updates[0]!;
    expect(edit.ts).toBe(lookingTs);
    expect(edit.text).toContain("so I'll do it as a quick change");
    expect(buttonsOf(edit.blocks)).toEqual([WORKFLOW_PATH_QUICK_ACTION, WORKFLOW_PATH_FULL_ACTION, "agentx_workflow_path_answer"]);
    expect(JSON.stringify(edit.blocks)).toContain(`Only <@${REQUESTER}> can choose.`);
    expect(w.db.get(workflowChoiceKey(THREAD).pk, "META")).toMatchObject({ choiceId: routedChoiceId(message.eventId), messageTs: lookingTs, suggestion: "small_change", userId: REQUESTER });
    expect(w.removed).toEqual([]);
  });

  it("a press on the edited-in card starts the request exactly once, however many times it is sent", async () => {
    const w = world();
    await routeSlackRequest(message, w.deps({ route: route("small_change") }));
    const started: SlackWorkflowStartInput[] = [];
    const edits: unknown[] = [];
    const deps = { store: w.store, startWorkflow: async (input: SlackWorkflowStartInput) => { started.push(input); }, updateQuestion: async (edit: unknown) => { edits.push(edit); } };
    const press = { thread: THREAD, userId: REQUESTER, workflowPath: "QUICK" as const, choiceId: routedChoiceId(message.eventId), messageTs: w.slack.posts[0]!.ts };
    // The card being pressed is the message that said "Looking at this...".
    expect(w.slack.timeline.map((entry) => [entry.method, entry.text === ROUTE_LOOKING_TEXT])).toEqual([["chat.postMessage", true], ["chat.update", false]]);
    const outcomes = await Promise.all([startChosenWorkflow(deps, press), startChosenWorkflow(deps, press), startChosenWorkflow(deps, press)]);
    expect(outcomes.filter((outcome) => outcome === "started")).toHaveLength(1);
    // The others find it already starting (or already started and forgotten): never a second start.
    expect(outcomes.filter((outcome) => outcome === "none" || outcome === "starting")).toHaveLength(2);
    expect(await startChosenWorkflow(deps, press)).toBe("none");
    expect(started).toEqual([{ thread: THREAD, userId: REQUESTER, workflowPath: "QUICK", requestId: routedChoiceId(message.eventId), instructions: message.text }]);
    expect(edits).toHaveLength(1);
    // The card the press edits is the very message that said "Looking at this...".
    expect(edits[0]).toMatchObject({ channel: THREAD.channelId, ts: w.slack.posts[0]!.ts });
  });

  it("a teammate's press on it is refused: nothing starts, and the requester's choice keeps waiting", async () => {
    const w = world();
    await routeSlackRequest(message, w.deps({ route: route("large_change") }));
    const started: SlackWorkflowStartInput[] = [];
    const deps = { store: w.store, startWorkflow: async (input: SlackWorkflowStartInput) => { started.push(input); } };
    const choiceId = routedChoiceId(message.eventId);
    expect(w.slack.timeline.map((entry) => entry.method)).toEqual(["chat.postMessage", "chat.update"]);
    expect(w.slack.timeline[0]!.text).toBe(ROUTE_LOOKING_TEXT);
    expect(JSON.stringify(w.slack.updates[0]!.blocks)).toContain(`Only <@${REQUESTER}> can choose.`);
    expect(await startChosenWorkflow(deps, { thread: THREAD, userId: TEAMMATE, workflowPath: "FULL", choiceId })).toBe("not_requester");
    expect(started).toEqual([]);
    expect(await w.store.pending(THREAD)).toMatchObject({ choiceId, userId: REQUESTER });
    expect(await startChosenWorkflow(deps, { thread: THREAD, userId: REQUESTER, workflowPath: "FULL", choiceId })).toBe("started");
    expect(started).toHaveLength(1);
  });

  it("a card whose check could not run is edited in too, in the plain words", async () => {
    const w = world();
    await routeSlackRequest(message, w.deps({ route: async () => ({ kind: "unclear", outcome: "timeout" }) }));
    expect(w.slack.updates[0]!.text).toContain("I couldn't check this request just now. Choose how to handle it.");
    expect(w.slack.posts).toHaveLength(1);
  });

  it("an edit Slack refuses falls back to one new card, and the old line is taken away", async () => {
    const w = world({ failUpdates: true });
    await routeSlackRequest(message, w.deps({ route: route("small_change") }));
    expect(w.slack.posts.map((post) => post.text === ROUTE_LOOKING_TEXT)).toEqual([true, false]);
    const card = w.slack.posts[1]!;
    expect(buttonsOf(card.blocks)).toContain(WORKFLOW_PATH_QUICK_ACTION);
    expect(w.removed).toEqual([w.slack.posts[0]!.ts]);
    expect(w.db.get(workflowChoiceKey(THREAD).pk, "META")).toMatchObject({ messageTs: card.ts });
    expect(w.logs.map((entry) => entry.event)).toContain("route.card_update_failed");
  });

  it("an acknowledgement that cannot be posted costs nothing: the card is posted as it always was", async () => {
    const w = world();
    const refusing: RoutingMessageEditor = { ...w.editor, post: async () => { throw new Error("slack down"); } };
    await routeSlackRequest(message, w.deps({ editor: refusing, route: route("small_change") }));
    expect(w.slack.posts).toHaveLength(1);
    expect(buttonsOf(w.slack.posts[0]!.blocks)).toContain(WORKFLOW_PATH_QUICK_ACTION);
    expect(w.slack.updates).toEqual([]);
    expect(w.removed).toEqual([]);
    expect(w.logs.map((entry) => entry.event)).toContain("route.looking_failed");
  });

  it("a redelivery after the card went out posts no second card and leaves no \"Looking\" line behind", async () => {
    const w = world();
    const deps = w.deps({ route: route("small_change") });
    await routeSlackRequest(message, deps);
    await routeSlackRequest(message, deps);
    // The second delivery's acknowledgement was posted, found the card already out, and was taken away.
    expect(w.slack.posts).toHaveLength(2);
    expect(w.slack.updates).toHaveLength(1);
    expect(w.removed).toEqual([w.slack.posts[1]!.ts]);
    expect(w.logs.filter((entry) => entry.event === "route.choice_not_saved")).toHaveLength(1);
  });

  it("the card's Slack refusal edits the requester's line into the one-line notice and leaves nothing waiting", async () => {
    const w = world();
    const refusing = createChoiceOffer({ documentClient: w.db, tableName: "threads", log: w.log, post: async () => { throw new Error("no new card"); }, update: async () => { throw new Error("no edit either"); } });
    const finished: string[] = [];
    await routeSlackRequest(message, w.deps({ offer: refusing, route: route("small_change"), finish: async (subject) => { finished.push(subject); } }));
    expect(w.db.find((item) => String(item.pk).startsWith("WORKFLOW_CHOICE#"))).toEqual([]);
    expect(w.slack.updates.map((edit) => edit.text)).toEqual([expect.stringContaining("I couldn't ask how to handle this")]);
    expect(finished).toHaveLength(1);
  });
});

describe("the other ends of a request use the same message", () => {
  it("a clear small change that starts on its own: the started notice (with Stop) is edited into the line", async () => {
    const w = world();
    await routeSlackRequest(message, w.deps({ route: route("small_change"), autoStart: async () => ({ started: true, taskId: "task-1208" }) }));
    expect(w.slack.posts).toHaveLength(1);
    expect(JSON.stringify(w.slack.updates[0]!.blocks)).toContain(WORKFLOW_STOP_ACTION);
    expect(w.removed).toEqual([]);
  });

  it("a question the answer door answers: the door gets the line and the answer is edited into it", async () => {
    const w = world();
    const door = createAnswerDoor({
      api: () => ({ askAnswer: async () => ({ status: "answered" as const, answer: { text: "Retries live in retry.ts.", sources: [], wikiPages: [], unconfirmed: [], outcome: "answered", honesty: undefined } as never }) }),
      post: w.post, update: w.update, remove: async (thread, ts) => w.editor.remove(thread, ts), choices: createAnswerChoices({ documentClient: w.db, tableName: "threads", log: w.log }), lookingDelayMs: 600_000, log: w.log,
    });
    await routeSlackRequest({ ...message, text: "What does retry.ts do?" }, w.deps({ route: route("question"), justAnswer: door }));
    expect(w.slack.posts.map((post) => post.text)).toEqual([ROUTE_LOOKING_TEXT]);
    expect(w.slack.updates).toHaveLength(1);
    expect(w.slack.updates[0]!.text).toContain("Retries live in retry.ts.");
    expect(w.removed).toEqual([]);
  });

  it("an unclear message the door declines keeps the line for the card", async () => {
    const w = world();
    const declined: Array<string | undefined> = [];
    await routeSlackRequest(message, w.deps({ route: route("unclear"), justAnswer: async (_message, options) => { declined.push(options?.looking); return "declined"; } }));
    expect(declined).toEqual([w.slack.posts[0]!.ts]);
    expect(w.slack.posts).toHaveLength(1);
    expect(w.slack.updates[0]!.text).toContain("How should I handle this?");
    expect(w.removed).toEqual([]);
  });

  it("a question nothing can answer: the fixed words go into the line", async () => {
    const w = world();
    await routeSlackRequest({ ...message, text: "What does retry.ts do?" }, w.deps({ route: route("question") }));
    expect(w.slack.posts).toHaveLength(1);
    expect(w.slack.updates.map((edit) => edit.text)).toEqual([ANSWER_WORDS.unavailable]);
  });

  it("a question handed to the chat agent leaves no line behind", async () => {
    const w = world();
    const answered: string[] = [];
    await routeSlackRequest({ ...message, text: "What does retry.ts do?" }, w.deps({ route: route("question"), answer: async (question) => { answered.push(question.text); } }));
    expect(answered).toEqual(["What does retry.ts do?"]);
    expect(w.removed).toEqual([w.slack.posts[0]!.ts]);
  });

  it("with no editor (the adapter path) nothing is said before the card, as before", async () => {
    const bare = world();
    await routeSlackRequest(message, bare.bareDeps({ route: route("small_change") }));
    expect(bare.slack.posts).toHaveLength(1);
    expect(bare.slack.posts[0]!.text).not.toBe(ROUTE_LOOKING_TEXT);
    expect(bare.slack.updates).toEqual([]);
  });
});
