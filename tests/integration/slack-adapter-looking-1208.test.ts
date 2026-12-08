// SLACK-ADAPTER-ACK-1208: the hosted path (Slack through the channel API and the built-in Slack adapter, which beta and prod run) says "Looking at this..." at once and edits that same message into
// the card, the answer or the notice. Live beta (2026-12-08, event Ev0CQLAFGNJ0) showed nothing for about 11 seconds: the adapter path had no editor, so its only post was the card itself.
// These tests run the real wiring (slack-adapter-routing.ts, the adapter client, the adapter's commands handler) on the strict Slack double, so every post and edit below is a signed
// post_message or update_message command that reached chat.postMessage or chat.update, and they run Slack's own delivery in front of it: a retried delivery never posts twice.
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  ANSWER_WORDS, ROUTE_LOOKING_TEXT, SLACK_ANSWER_WORDS, WORKFLOW_PATH_FULL_ACTION, WORKFLOW_PATH_QUICK_ACTION, builtInAdapterRecord, generateWebhookSecret, routedChoiceId, workflowChoiceKey,
  type ChannelQueueItem, type RequestRouteKind, type SlackRequestMessage, type SlackThread,
} from "../../packages/contracts/src/index.js";
import { createChannelIngressHandler } from "../../packages/broker/src/aws/channel-ingress.js";
import { createSlackChannelCommandsHandler, createSlackChannelForwarder } from "../../packages/broker/src/aws/slack-adapter.js";
import { slackChannelSurface, slackChannelTransport } from "../../packages/broker/src/aws/slack-channel-router.js";
import { createSlackAdapterFront, createSlackMentionRouter } from "../../packages/broker/src/aws/slack-ingress.js";
import type { SlackNoticeChannel } from "../../packages/broker/src/aws/slack-notice-channel.js";
import { createDynamoWorkflowChoiceStore, startChosenWorkflow, type SlackWorkflowStartInput } from "../../packages/broker/src/aws/slack-workflow-choice.js";
import { answerSlackRequest, routeSlackRequest } from "../../packages/slack-service/src/request-routing.js";
import { createSlackAdapterClient } from "../../packages/slack-service/src/slack-adapter-client.js";
import { ROUTE_LOOKING_DONE_TEXT, adapterAnswerDoor, adapterRoutingDependencies } from "../../packages/slack-service/src/slack-adapter-routing.js";
import { slackChannelRequests } from "../../packages/slack-service/src/slack-channel.js";
import { createAnswerChoices } from "../../packages/slack-service/src/slack-answer-door.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { slackCompanyFake, TEST_COMPANY } from "../support/slack-company-fake.js";
import { signedSlackRequest, slackEventEnvelope, slackMentionEvent } from "../support/slack-deliveries.js";
import { StrictSlackWeb } from "../support/strict-slack.js";

const NOW = Date.parse("2026-12-08T08:41:00.000Z");
const SECRET = generateWebhookSecret();
const SIGNING = "slack-signing-secret";
const TEAM = "T0BSHLLUGBD";
const CHANNEL = "C0123456789";
const THREAD_TS = "1695500000.000001";
const THREAD: SlackThread = { teamId: TEAM, channelId: CHANNEL, threadTs: THREAD_TS };
const REQUESTER = "U0123456789";
const TEAMMATE = "U0TEAMMATE1";
const BOT = "U0AGENTX01";
const message: SlackRequestMessage = { version: 1, eventId: "Ev0CQLAFGNJ0", thread: THREAD, userId: REQUESTER, text: "Fix the login typo", receivedAt: new Date(NOW).toISOString() };

/** The strict Slack double behind the adapter's real commands handler, and the service's real adapter client in front of it. */
function world() {
  const db = new FakeDynamoDb();
  const slack = new StrictSlackWeb({ briefLimit: 1_200 });
  const logs: string[] = [];
  const log = (event: string) => { logs.push(event); };
  const commandKinds: string[] = [];
  const commands = createSlackChannelCommandsHandler({ secret: async () => SECRET, botToken: async () => "xoxb", markThread: async () => undefined, fetch: slack.fetch, now: () => NOW });
  const client = createSlackAdapterClient({
    commandsUrl: "https://api.example.com/v1/slack/channel-commands", secret: async () => SECRET, now: () => NOW,
    fetch: async (_url, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      commandKinds.push((JSON.parse(body) as { kind: string }).kind);
      const response = await commands({ rawPath: "/v1/slack/channel-commands", body, headers: init?.headers as Record<string, string>, requestContext: { http: { method: "POST" } } });
      return new Response(response.body, { status: response.statusCode, headers: response.headers });
    },
  });
  const choices = createAnswerChoices({ documentClient: db, tableName: "threads", log });
  const wiring = (api: Parameters<typeof adapterRoutingDependencies>[0]["api"] = () => ({})) => adapterRoutingDependencies({ client, documentClient: db, tableName: "threads", api, choices, log });
  const deps = (route: (text: string) => Promise<{ kind: RequestRouteKind; outcome: "ok" | "timeout" }>, over: Record<string, unknown> = {}) =>
    ({ ...wiring(), route, finish: async () => undefined, log, ...over });
  const store = createDynamoWorkflowChoiceStore({ documentClient: db, tableName: "threads" });
  /** What each message of the thread shows now: the text of its last post or edit, and the buttons it carries. */
  const shown = () => {
    const last = new Map<string, { text: string; buttons: string[] }>();
    for (const entry of slack.timeline) {
      const blocks = (entry.blocks ?? []) as Array<{ type: string; elements?: Array<{ action_id?: string }> }>;
      last.set(entry.ts, { text: entry.text, buttons: blocks.filter((block) => block.type === "actions").flatMap((block) => (block.elements ?? []).map((element) => element.action_id ?? "")) });
    }
    return [...last.entries()].map(([ts, value]) => ({ ts, ...value }));
  };
  return { db, slack, logs, log, commandKinds, client, wiring, deps, store, shown };
}
/** Matchers typed as the values they stand for, so a whole-message comparison reads as one object. */
const matcher = (value: unknown): unknown => value;
const containing = (text: string): string => matcher(expect.stringContaining(text)) as string;
const withButton = (action: string): string[] => matcher(expect.arrayContaining([action])) as string[];
const route = (kind: RequestRouteKind) => async () => ({ kind, outcome: "ok" as const });
const gated = () => {
  let release: (value: { kind: RequestRouteKind; outcome: "ok" }) => void = () => undefined;
  const result = new Promise<{ kind: RequestRouteKind; outcome: "ok" }>((resolve) => { release = resolve; });
  return { route: () => result, release };
};

describe("the adapter path says \"Looking at this...\" before the check ends", () => {
  it("posts the line through the adapter while the classifier is still working, then edits that same message into the card", async () => {
    const w = world();
    const classifier = gated();
    const finished = routeSlackRequest(message, w.deps(classifier.route));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The classifier has not answered, and the thread already has its line, through the adapter's post_message.
    expect(w.slack.timeline.map((entry) => [entry.method, entry.text])).toEqual([["chat.postMessage", ROUTE_LOOKING_TEXT]]);
    expect(w.commandKinds).toEqual(["post_message"]);
    classifier.release({ kind: "small_change", outcome: "ok" });
    await finished;
    const lookingTs = w.slack.posts[0]!.ts;
    expect(w.slack.posts).toHaveLength(1);
    expect(w.slack.updates.map((edit) => edit.ts)).toEqual([lookingTs]);
    expect(w.commandKinds).toEqual(["post_message", "update_message"]);
    // One card: the line is now the card, with its buttons, and the saved choice names it.
    expect(w.shown()).toEqual([{ ts: lookingTs, text: containing("so I'll do it as a quick change"), buttons: [WORKFLOW_PATH_QUICK_ACTION, WORKFLOW_PATH_FULL_ACTION, "agentx_workflow_path_answer"] }]);
    expect(w.db.get(workflowChoiceKey(THREAD).pk, "META")).toMatchObject({ choiceId: routedChoiceId(message.eventId), messageTs: lookingTs, userId: REQUESTER, suggestion: "small_change" });
  });

  it("starts the classifier and the post together: the line does not wait for the check, and the check does not wait for the line", async () => {
    const w = world();
    const order: string[] = [];
    const client = { ...w.client, post: async (thread: SlackThread, text: string, blocks?: unknown[]) => { order.push("post-started"); await new Promise((resolve) => setTimeout(resolve, 40)); return w.client.post(thread, text, blocks); } };
    const wiring = adapterRoutingDependencies({ client, documentClient: w.db, tableName: "threads", api: () => ({}), choices: createAnswerChoices({ documentClient: w.db, tableName: "threads", log: w.log }), log: w.log });
    await routeSlackRequest(message, { ...wiring, route: async () => { order.push("check-started"); return { kind: "large_change", outcome: "ok" }; }, finish: async () => undefined, log: w.log });
    expect(order).toEqual(["post-started", "check-started"]);
  });

  it("says nothing extra for small talk, which needs no check", async () => {
    const w = world();
    await routeSlackRequest({ ...message, text: "hello" }, w.deps(route("unclear")));
    expect(w.slack.posts).toHaveLength(1);
    expect(w.slack.posts[0]!.text).not.toBe(ROUTE_LOOKING_TEXT);
    expect(w.slack.updates).toEqual([]);
  });

  it("a line the adapter could not post costs nothing: the card is posted new, as before", async () => {
    const w = world();
    w.slack.failNext("chat.postMessage", "channel_not_found");
    await routeSlackRequest(message, w.deps(route("small_change")));
    expect(w.slack.posts).toHaveLength(1);
    expect(w.shown()[0]!.buttons).toContain(WORKFLOW_PATH_QUICK_ACTION);
    expect(w.slack.updates).toEqual([]);
    expect(w.logs).toContain("route.looking_failed");
  });
});

describe("one card, a press on it, and a teammate's press", () => {
  it("a press on the edited-in card starts exactly once, however many times it is sent", async () => {
    const w = world();
    await routeSlackRequest(message, w.deps(route("small_change")));
    const lookingTs = w.slack.posts[0]!.ts;
    const started: SlackWorkflowStartInput[] = [];
    const deps = { store: w.store, startWorkflow: async (input: SlackWorkflowStartInput) => { started.push(input); } };
    const press = { thread: THREAD, userId: REQUESTER, workflowPath: "QUICK" as const, choiceId: routedChoiceId(message.eventId), messageTs: lookingTs };
    const outcomes = await Promise.all([startChosenWorkflow(deps, press), startChosenWorkflow(deps, press), startChosenWorkflow(deps, press)]);
    expect(outcomes.filter((outcome) => outcome === "started")).toHaveLength(1);
    expect(await startChosenWorkflow(deps, press)).toBe("none");
    expect(started).toEqual([{ thread: THREAD, userId: REQUESTER, workflowPath: "QUICK", requestId: routedChoiceId(message.eventId), instructions: message.text }]);
  });

  it("a teammate's press on it is refused: nothing starts, and the requester's choice keeps waiting", async () => {
    const w = world();
    await routeSlackRequest(message, w.deps(route("large_change")));
    const started: SlackWorkflowStartInput[] = [];
    const deps = { store: w.store, startWorkflow: async (input: SlackWorkflowStartInput) => { started.push(input); } };
    const choiceId = routedChoiceId(message.eventId);
    expect(JSON.stringify(w.slack.updates[0]!.blocks)).toContain(`Only <@${REQUESTER}> can choose.`);
    expect(await startChosenWorkflow(deps, { thread: THREAD, userId: TEAMMATE, workflowPath: "FULL", choiceId, messageTs: w.slack.posts[0]!.ts })).toBe("not_requester");
    expect(started).toEqual([]);
    expect(await w.store.pending(THREAD)).toMatchObject({ choiceId, userId: REQUESTER });
    expect(await startChosenWorkflow(deps, { thread: THREAD, userId: REQUESTER, workflowPath: "FULL", choiceId })).toBe("started");
    expect(started).toHaveLength(1);
  });
});

describe("an edit that fails, and a redelivered request", () => {
  it("an edit the adapter refuses posts one new card, edits the old line into the fixed notice, and the saved choice names the card", async () => {
    const w = world();
    w.slack.failNext("chat.update", "message_not_found");
    await routeSlackRequest(message, w.deps(route("small_change")));
    const [line, card] = [w.slack.posts[0]!, w.slack.posts[1]!];
    expect(line.text).toBe(ROUTE_LOOKING_TEXT);
    expect(card.blocks).toBeDefined();
    // Nothing is left saying "Looking at this...", and only the card has buttons.
    expect(w.shown()).toEqual([
      { ts: line.ts, text: ROUTE_LOOKING_DONE_TEXT, buttons: [] },
      { ts: card.ts, text: containing("so I'll do it as a quick change"), buttons: withButton(WORKFLOW_PATH_QUICK_ACTION) },
    ]);
    expect(w.db.get(workflowChoiceKey(THREAD).pk, "META")).toMatchObject({ messageTs: card.ts });
    expect(w.logs).toContain("route.card_update_failed");
  });

  it("an edit Slack applied but answered with an error leaves one message with live buttons: the fixed notice replaces the card's blocks on the other", async () => {
    const w = world();
    const applyThenFail = vi.spyOn(w.client, "update").mockImplementationOnce(async (thread, ts, text, blocks) => {
      slackUpdate(w, thread, ts, text, blocks);
      throw new Error("timed out");
    });
    await routeSlackRequest(message, w.deps(route("small_change")));
    expect(applyThenFail).toHaveBeenCalled();
    expect(w.shown().filter((entry) => entry.buttons.includes(WORKFLOW_PATH_QUICK_ACTION))).toHaveLength(1);
    expect(w.shown().filter((entry) => entry.text === ROUTE_LOOKING_TEXT)).toEqual([]);
    // chat.update keeps the blocks it is not given (the strict double does not model that), so the edit into the fixed notice must carry its own blocks to take the card's buttons away.
    expect(w.slack.updates.at(-1)).toMatchObject({ ts: w.slack.posts[0]!.ts, text: ROUTE_LOOKING_DONE_TEXT, blocks: [{ type: "section", text: { type: "mrkdwn", text: ROUTE_LOOKING_DONE_TEXT } }] });
  });

  it("a request delivered again after its card went out posts no second card, and the second line is edited into the fixed notice", async () => {
    const w = world();
    const deps = w.deps(route("small_change"));
    await routeSlackRequest(message, deps);
    await routeSlackRequest(message, deps);
    expect(w.slack.posts).toHaveLength(2);
    expect(w.shown().filter((entry) => entry.buttons.includes(WORKFLOW_PATH_QUICK_ACTION))).toHaveLength(1);
    expect(w.shown().map((entry) => entry.text).filter((text) => text === ROUTE_LOOKING_TEXT)).toEqual([]);
    expect(w.shown()[1]).toMatchObject({ text: ROUTE_LOOKING_DONE_TEXT, buttons: [] });
    expect(w.logs.filter((event) => event === "route.choice_not_saved")).toHaveLength(1);
    expect(w.db.get(workflowChoiceKey(THREAD).pk, "META")).toMatchObject({ messageTs: w.slack.posts[0]!.ts });
  });
});

describe("the other ends of a request use the same message", () => {
  const ANSWERED = { status: "answered" as const, answer: { text: "Retries live in retry.ts.", sources: [], wikiPages: [], unconfirmed: [], outcome: "answered", honesty: undefined } as never };

  it("a question the answer door answers: the answer is edited into the line", async () => {
    const w = world();
    await routeSlackRequest({ ...message, text: "What does retry.ts do?" }, { ...w.wiring(() => ({ askAnswer: async () => ANSWERED })), route: route("question"), finish: async () => undefined, log: w.log });
    expect(w.slack.posts.map((post) => post.text)).toEqual([ROUTE_LOOKING_TEXT]);
    expect(w.shown()).toEqual([{ ts: w.slack.posts[0]!.ts, text: containing("Retries live in retry.ts."), buttons: [] }]);
    expect(w.commandKinds).toEqual(["post_message", "update_message"]);
  });

  it("a question nothing can answer: the fixed words go into the line", async () => {
    const w = world();
    const { editor, offer, notify } = w.wiring();
    await routeSlackRequest({ ...message, text: "What does retry.ts do?" }, { editor, offer, notify, route: route("question"), finish: async () => undefined, log: w.log });
    expect(w.shown()).toEqual([{ ts: w.slack.posts[0]!.ts, text: ANSWER_WORDS.unavailable, buttons: [] }]);
  });

  it("a question handed on to the chat agent leaves no \"Looking\" line behind", async () => {
    const w = world();
    const answered: string[] = [];
    await routeSlackRequest({ ...message, text: "What does retry.ts do?" }, { ...w.wiring(() => ({ askAnswer: async () => ({ status: "declined" as const, reason: "not_available" as const }) })), route: route("question"),
      answer: async (question: SlackRequestMessage) => { answered.push(question.text); }, finish: async () => undefined, log: w.log });
    expect(answered).toEqual(["What does retry.ts do?"]);
    expect(w.shown()).toEqual([{ ts: w.slack.posts[0]!.ts, text: ROUTE_LOOKING_DONE_TEXT, buttons: [] }]);
  });

  it("the card's failure is said in the line, in the plain words, and leaves nothing waiting", async () => {
    const w = world();
    const base = w.wiring();
    const offer = vi.fn(async () => { throw new Error("no card"); });
    await routeSlackRequest(message, { ...base, offer, route: route("small_change"), finish: async () => undefined, log: w.log });
    expect(w.shown()).toEqual([{ ts: w.slack.posts[0]!.ts, text: containing("I couldn't ask how to handle this"), buttons: [] }]);
  });
});

/** The edit as the strict double takes it (an edit that was applied before the call failed). */
function slackUpdate(w: ReturnType<typeof world>, thread: SlackThread, ts: string, text: string, blocks?: unknown[]): void {
  w.slack.update({ channel: thread.channelId, ts, text, blocks: blocks ?? [] });
}

describe("the adapter's client", () => {
  it("sends an edit as an update_message command for the thread's workspace and channel, with the card's blocks when the adapter can read them", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const client = createSlackAdapterClient({
      commandsUrl: "https://api.example.com/v1/slack/channel-commands", secret: async () => SECRET, now: () => NOW,
      fetch: async (_url, init) => { seen.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>); return new Response("{}", { status: 500 }); },
    });
    await expect(client.update(THREAD, "1695500000.000009", "Done.")).rejects.toThrow();
    expect(seen[0]).toMatchObject({ kind: "update_message", tenant: TEAM, space: CHANNEL, messageId: "1695500000.000009", message: { text: "Done." } });
  });
});

describe("Slack's own retry of a delivery never makes a second line", () => {
  const conversation = { channel: "slack", tenant: TEAM, space: CHANNEL, thread: THREAD_TS };
  const company = slackCompanyFake({ teams: [TEAM] });
  const binding = { teamId: TEAM, channelId: CHANNEL, projectName: "web", updatedAt: "2026-11-01T00:00:00.000Z", companyId: TEST_COMPANY };

  /** Slack's delivery in front of the whole hosted path: the adapter's front, its hand-off to the channel API (claimed once per event), the router's queue, and the orchestrator's routing on the adapter. */
  function hosted() {
    const w = world();
    const queued: ChannelQueueItem[] = [];
    const claims = new Set<string>();
    const notices: SlackNoticeChannel = { post: async () => ({ ts: "1700000000.000300" }), update: vi.fn(), postEphemeral: vi.fn(), createPlanCanvas: vi.fn(), deleteCanvas: vi.fn() };
    const transport = slackChannelTransport({
      notices, user: async () => ({ userId: REQUESTER, bot: false, deleted: false }), enqueue: async (item) => { queued.push(item); },
      changePending: async () => 0, projectName: () => "web", now: () => NOW,
    });
    const mentionRouter = createSlackMentionRouter({
      ...company, getBinding: async () => binding,
      claimEvent: async (id) => { if (claims.has(id)) return false; claims.add(id); return true; }, releaseEvent: async () => undefined,
      changePending: async () => 0, enqueue: (queuedMessage, groupId, behind) => transport.enqueue(queuedMessage, groupId, behind),
      // The deployment starts tasks from Slack, so a plain top-level request is the classifier's (the router marks it `suggest`).
      startWorkflow: async () => undefined,
      sharedTask: { lookup: async () => undefined, claimNotice: async () => true },
      routeRequest: (routedMessage, groupId, taskQuestion) => transport.route(routedMessage, groupId, taskQuestion),
      postMessage: async (input) => { await transport.postMessage(input); }, now: () => NOW,
    });
    const builtIn = builtInAdapterRecord({ channel: "slack", callbackUrl: "https://api.example.com/v1/slack/channel-events", secretName: "agentx/test/channel-adapter/slack" });
    const ingressClaims = new Set<string>();
    const ingress = createChannelIngressHandler({
      getAdapter: async (channel) => (channel === "slack" ? builtIn : undefined), getSecret: async () => SECRET,
      getBinding: async (ref) => ({ ...ref, projectName: "web", updatedAt: "2026-11-01T00:00:00.000Z" }),
      linkedDeveloper: vi.fn(), issueLinkCode: vi.fn(), linkUrl: (code) => code,
      claim: async (key) => { if (ingressClaims.has(key)) return false; ingressClaims.add(key); return true; }, release: async (key) => { ingressClaims.delete(key); },
      enqueue: vi.fn(), sendEvent: vi.fn(), surfaces: { slack: slackChannelSurface(mentionRouter, new AsyncLocalStorage()) }, now: () => NOW, log: () => undefined,
    });
    const forward = createSlackChannelForwarder({
      channelApiUrl: "https://api.example.com", secret: async () => SECRET, now: () => NOW,
      fetch: async (url, init) => {
        const path = new URL(url instanceof Request ? url.url : url.toString()).pathname;
        const response = await ingress({ rawPath: path, body: typeof init?.body === "string" ? init.body : "", headers: init?.headers as Record<string, string>, requestContext: { http: { method: "POST" } } });
        return new Response(response.body, { status: response.statusCode });
      },
    });
    const front = createSlackAdapterFront({
      ...company, secrets: async () => ({ signingSecret: SIGNING }), getBinding: async () => binding, isRovaraThread: async () => false,
      handOff: async (inbound) => { await forward(inbound); }, now: () => NOW,
    });
    /** One Slack delivery of the mention; `retryNum` marks it as Slack's retry of a delivery that was not answered in time. */
    const deliver = (retryNum?: number) => {
      const request = signedSlackRequest(slackEventEnvelope("Ev0CQLAFGNJ0", TEAM, slackMentionEvent({ channel: CHANNEL, user: REQUESTER, ts: THREAD_TS, text: `<@${BOT}> fix the login typo` }),
        { api_app_id: "A0AGENTX", authorizations: [{ user_id: BOT, is_bot: true }] }), { secret: SIGNING, nowMs: NOW });
      const headers = retryNum === undefined ? request.headers : { ...request.headers, "x-slack-retry-num": String(retryNum), "x-slack-retry-reason": "http_timeout" };
      return front({ rawPath: "/v1/slack/events", body: request.body, headers, requestContext: request.requestContext });
    };
    // The orchestrator's side: what was queued, run as main.ts runs it on the adapter.
    const orchestrate = async (classifier: (text: string) => Promise<{ kind: RequestRouteKind; outcome: "ok" }>) => {
      const handle = slackChannelRequests({
        processor: { api: () => ({}) as never, threads: { load: async () => undefined, saveConversation: vi.fn(), saveSettingsRevision: vi.fn(), close: vi.fn(), finish: vi.fn() }, runTurn: async () => "Done.", log: () => undefined } as never,
        send: async () => undefined,
        routed: ({ message: routedMessage }) => routeSlackRequest(routedMessage, { ...w.wiring(), route: classifier, finish: async () => undefined, log: w.log }),
        log: () => undefined, now: () => NOW,
      });
      for (const item of queued) await handle(item, { finalAttempt: false });
    };
    return { ...w, queued, deliver, orchestrate, conversation };
  }

  it("the original delivery and Slack's retry of it queue one request, so the thread gets one line, which becomes one card", async () => {
    const h = hosted();
    expect((await h.deliver()).statusCode).toBe(200);
    // Slack did not hear back in 3 seconds (a cold start), so it sent the same event again.
    expect((await h.deliver(1)).statusCode).toBe(200);
    expect(h.queued).toHaveLength(1);
    expect(h.queued[0]).toMatchObject({ kind: "message", routing: { kind: "suggest" }, message: { eventId: "Ev0CQLAFGNJ0", conversation: h.conversation } });
    await h.orchestrate(route("small_change"));
    expect(h.slack.posts).toHaveLength(1);
    expect(h.slack.posts[0]!.text).toBe(ROUTE_LOOKING_TEXT);
    expect(h.slack.updates.map((edit) => edit.ts)).toEqual([h.slack.posts[0]!.ts]);
    expect(h.shown()).toEqual([{ ts: h.slack.posts[0]!.ts, text: containing("so I'll do it as a quick change"), buttons: withButton(WORKFLOW_PATH_QUICK_ACTION) }]);
  });
});

describe("main.ts wires the adapter path to the editor", () => {
  it("builds the routed request's dependencies and both answer doors from slack-adapter-routing.ts, and no door that can only post", () => {
    const source = readFileSync(new URL("../../packages/slack-service/src/main.ts", import.meta.url), "utf8");
    expect(source).toContain("adapterRoutingDependencies({ client: slackAdapter");
    expect(source).toContain("adapterAnswerDoor({ client: slackAdapter");
    expect(source).not.toMatch(/createAnswerDoor\(\{ api: threadApi, post: \(thread, text, blocks\) => slackAdapter\.post/u);
  });
});

describe("the \"Just answer\" door on the adapter (review probes)", () => {
  const answer = (text: string, extra: Record<string, unknown> = {}) => ({ status: "answered" as const, answer: { text, sources: [], wikiPages: [], unconfirmed: [], outcome: "answered", honesty: undefined, ...extra } as never });

  it("a slow answer shows one \"Looking...\" line after the delay, and the answer is edited into that same line", async () => {
    const w = world();
    const door = adapterAnswerDoor({ client: w.client, api: () => ({ askAnswer: async () => { await new Promise((resolve) => setTimeout(resolve, 1_700)); return answer("Retries live in retry.ts."); } }), choices: createAnswerChoices({ documentClient: w.db, tableName: "threads", log: w.log }), log: w.log });
    await answerSlackRequest({ ...message, text: "What does retry.ts do?" }, { justAnswer: door, notify: async (thread, text) => { await w.client.post(thread, text); }, finish: async () => undefined, log: w.log });
    expect(w.slack.posts.map((post) => post.text)).toEqual([SLACK_ANSWER_WORDS.looking]);
    expect(w.shown()).toEqual([{ ts: w.slack.posts[0]!.ts, text: containing("Retries live in retry.ts."), buttons: [] }]);
    expect(w.commandKinds).toEqual(["post_message", "update_message"]);
  });

  it("a quick answer posts no \"Looking...\" line at all", async () => {
    const w = world();
    const door = adapterAnswerDoor({ client: w.client, api: () => ({ askAnswer: async () => answer("Retries live in retry.ts.") }), choices: createAnswerChoices({ documentClient: w.db, tableName: "threads", log: w.log }), log: w.log });
    await answerSlackRequest({ ...message, text: "What does retry.ts do?" }, { justAnswer: door, notify: async (thread, text) => { await w.client.post(thread, text); }, finish: async () => undefined, log: w.log });
    expect(w.slack.posts.map((post) => post.text)).toEqual([containing("Retries live in retry.ts.")]);
    expect(w.slack.updates).toEqual([]);
  });

  it("a routed answer with its one button keeps the button through the adapter, and the saved choice names the line", async () => {
    const w = world();
    const withAction = { ...answer("Retries live in retry.ts.", { action: { kind: "quick_task", label: ANSWER_WORDS.taskButton, title: "Fix retries" } }), attach: "framed answer" };
    await routeSlackRequest({ ...message, text: "What does retry.ts do?" }, { ...w.wiring(() => ({ askAnswer: async () => withAction })), route: route("question"), finish: async () => undefined, log: w.log });
    const lineTs = w.slack.posts[0]!.ts;
    expect(w.slack.posts).toHaveLength(1);
    expect(w.shown()).toEqual([{ ts: lineTs, text: containing("Retries live in retry.ts."), buttons: [WORKFLOW_PATH_QUICK_ACTION] }]);
    expect(w.db.get(workflowChoiceKey(THREAD).pk, "META")).toMatchObject({ choiceId: routedChoiceId(message.eventId), messageTs: lineTs, userId: REQUESTER });
  });
});
