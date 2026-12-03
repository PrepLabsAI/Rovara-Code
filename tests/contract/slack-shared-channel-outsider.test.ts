// A shared Slack channel (Slack Connect, org-shared) may be linked to a project by a company owner or admin (slack-channel-link.ts). People of the OTHER company can then read Rovara's replies there, but
// only people of the company's own bound workspace may start, answer or approve anything. Slack names the speaker's own workspace on every event (`user_team`) and press (`user.team_id`); an account of
// another workspace is an outsider: it resolves to nobody, runs nothing, spends nothing, and is told only the fixed "Only <company> members can start work here", once per thread.
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ChannelActionSchema, type ActorRef, type ConversationRef, type InboundMessage, type OrgId } from "@agentx/contracts";
import { isSlackOutsider, createSlackPersonResolver, slackOutsiderNotice, slackOutsiderWords, slackCompanyPerson } from "../../packages/broker/src/aws/slack-person.js";
import { createSlackAdapterFront, createSlackIngressHandler, parseMention } from "../../packages/broker/src/aws/slack-ingress.js";
import { createSlackInteractivityHandler } from "../../packages/broker/src/aws/slack-interactivity.js";
import { slackCompanyActionSurface } from "../../packages/broker/src/aws/slack-channel-presses.js";
import { slackCorePress } from "../../packages/broker/src/aws/slack-core-decision.js";
import { answerSlackTaskAction } from "../../packages/broker/src/aws/slack-core-task-action.js";
import { CORE_APPROVE_ACTION, corePlanPressHandler } from "../../packages/broker/src/aws/slack-core-plan-press.js";
import { taskActionPressHandler } from "../../packages/broker/src/aws/slack-task-actions.js";
import { channelActionOfPress } from "../../packages/broker/src/aws/slack-press-routing.js";
import { decideFromChat } from "../../packages/broker/src/core-host/chat-decision.js";
import { slackChannelBindingKeyFor } from "../../packages/broker/src/aws/slack-company-layout.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { bindChannelSpace, createChannelSink, issueChannelLinkCode, redeemChannelLinkCode, type ChannelWork } from "../../packages/broker/src/core/channel/index.js";
import { decisionOf, changesPressOf, changesSubmissionOf, messageOf } from "../../packages/broker/src/plugins/channel/slack/events.js";
import { developerIdForSlackUser } from "../../packages/broker/src/aws/admin-actions.js";
import { slackCompanyFake, TEST_COMPANY } from "../support/slack-company-fake.js";

const TEAM = "T0COMPANY1", OTHER = "T0PARTNER01", CHANNEL = "C0SHARED001", BOT = "U0BOT000001";
const INSIDER = "U0INSIDER01", OUTSIDER = "U0OUTSIDE01";
const SECRET = "test-signing-secret";
const NOW_SECONDS = 1_758_657_600;
const THREAD = "1695500000.000001";
const WORDS_NO_NAME = "Only company members can start work here.";

// ---- the resolver ----------------------------------------------------------------------------------------------------------------------------------------------------

describe("the outsider rule", () => {
  it("an account is the company's own only when Slack names its workspace and it is the conversation's", () => {
    expect(isSlackOutsider(TEAM, TEAM)).toBe(false);
    expect(isSlackOutsider(OTHER, TEAM)).toBe(true);
    expect(isSlackOutsider(undefined, TEAM)).toBe(true);
    expect(isSlackOutsider("", TEAM)).toBe(true);
    expect(isSlackOutsider(TEAM, undefined)).toBe(true);
  });

  it("the resolver gives an account of another workspace no person, reads no link or membership for it, and never trusts the channel's team for the speaker", async () => {
    const fake = slackCompanyFake({ teams: [TEAM], members: [INSIDER, OUTSIDER] });
    const companyOf = vi.spyOn(fake.companies, "companyOf");
    const get = vi.spyOn(fake.store, "get");
    const resolve = createSlackPersonResolver({ workspaces: fake.workspaces, store: fake.store, companies: fake.companies });
    // Even an account that is a native member of the company (the same user id) is an outsider when Slack says its workspace is another.
    expect(await resolve({ teamId: TEAM, userId: OUTSIDER, userTeamId: OTHER })).toEqual({ kind: "outsider", companyId: TEST_COMPANY });
    expect(companyOf).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(await resolve({ teamId: TEAM, userId: INSIDER, userTeamId: TEAM })).toMatchObject({ kind: "linked", personId: developerIdForSlackUser(INSIDER), via: "signin" });
    // Callers that do not have the speaker's workspace resolve as before.
    expect(await resolve({ teamId: TEAM, userId: INSIDER })).toMatchObject({ kind: "linked" });
    expect(await slackCompanyPerson({ workspaces: fake.workspaces, companies: fake.companies }, TEAM, OUTSIDER, OTHER)).toMatchObject({ kind: "outsider" });
    // An unbound workspace is refused first, outsider or not.
    await expect(resolve({ teamId: "T0NOBODY01", userId: INSIDER, userTeamId: OTHER })).rejects.toThrow();
  });
});

// ---- Slack's events and presses name the speaker's own workspace ---------------------------------------------------------------------------------------------------------

const mentionPayload = (event: Record<string, unknown> = {}, eventId = "Ev0000000001") => ({
  type: "event_callback", team_id: TEAM, event_id: eventId, authorizations: [{ team_id: TEAM, user_id: BOT, is_bot: true }],
  event: { type: "app_mention", user: OUTSIDER, team: TEAM, user_team: OTHER, channel: CHANNEL, ts: THREAD, text: `<@${BOT}> fix the navigation bug`, ...event },
});

describe("what Slack says about the speaker's workspace", () => {
  it("parseMention refuses an event whose user_team is another workspace and hands on only the thread of a typed mention", () => {
    expect(parseMention(mentionPayload())).toEqual({ reason: "external_organization_user", outsider: { thread: { teamId: TEAM, channelId: CHANNEL, threadTs: THREAD }, eventId: "Ev0000000001" } });
    // The speaker's workspace comes from user_team, not from the (channel's) team field.
    expect(parseMention(mentionPayload({ team: OTHER, user_team: TEAM }))).toMatchObject({ kind: "mention", userTeamId: TEAM });
    expect(parseMention(mentionPayload({ team: TEAM, user_team: OTHER }))).toMatchObject({ reason: "external_organization_user" });
    // A thread reply is never answered (only a mention is).
    expect(parseMention(mentionPayload({ type: "message", thread_ts: "1695500000.000002" }))).toEqual({ reason: "external_organization_user" });
    expect(parseMention(mentionPayload({ user_team: TEAM }))).toMatchObject({ kind: "mention", userId: OUTSIDER, userTeamId: TEAM });
  });

  it("the channel plugin's events carry the speaker's own workspace as the actor's tenant, and a message without it is dropped", () => {
    const now = () => new Date("2026-12-03T12:00:00.000Z");
    const message = messageOf(mentionPayload(), { userId: BOT }, now);
    expect(message).toMatchObject({ conversation: { tenant: TEAM, space: CHANNEL }, actor: { tenant: OTHER, userId: OUTSIDER } });
    const logs: Array<Record<string, unknown>> = [];
    expect(messageOf(mentionPayload({ user_team: undefined }), { userId: BOT }, now, (entry) => logs.push(entry))).toBeUndefined();
    expect(logs).toEqual([{ event: "slack.speaker_workspace_unknown" }]);
    const digest = "a".repeat(64), request = "11111111-1111-4111-8111-111111111111";
    const press = (action: string, userTeam: string | undefined, id = "APPROVE") => ({
      type: "block_actions", trigger_id: "1.2.3", user: { id: OUTSIDER, ...(userTeam === undefined ? {} : { team_id: userTeam }) }, team: { id: TEAM }, channel: { id: CHANNEL }, message: { ts: THREAD, thread_ts: THREAD },
      actions: [{ action_id: action, value: JSON.stringify({ r: request, v: 1, d: digest, o: id }) }],
    });
    expect(decisionOf(press("rovara_decide_APPROVE", OTHER), now)).toMatchObject({ conversation: { tenant: TEAM }, actor: { tenant: OTHER } });
    expect(decisionOf(press("rovara_decide_APPROVE", undefined), now)).toBeUndefined();
    expect(changesPressOf(press("rovara_decide_REQUEST_CHANGES", OTHER, "REQUEST_CHANGES"))?.context).toMatchObject({ t: TEAM, w: OTHER });
    expect(changesPressOf(press("rovara_decide_REQUEST_CHANGES", undefined, "REQUEST_CHANGES"))).toBeUndefined();
    // The box is sent only by the person who opened it, from the workspace they opened it in.
    const box = (team: string | undefined) => ({
      type: "view_submission", user: { id: OUTSIDER, ...(team === undefined ? {} : { team_id: team }) },
      view: { id: "V0BOX", callback_id: "rovara_changes", private_metadata: JSON.stringify({ r: request, v: 1, d: digest, t: TEAM, s: CHANNEL, h: THREAD, u: OUTSIDER, w: OTHER }),
        state: { values: { rovara_changes_reason: { text: { value: "make it blue" } } } } },
    });
    expect(changesSubmissionOf(box(OTHER), { userId: BOT }, now)).toMatchObject({ status: "ok", decision: { actor: { tenant: OTHER }, conversation: { tenant: TEAM } } });
    expect(changesSubmissionOf(box(TEAM), { userId: BOT }, now)).toMatchObject({ status: "refused", why: "other_person" });
    expect(changesSubmissionOf(box(undefined), { userId: BOT }, now)).toMatchObject({ status: "refused", why: "other_person" });
  });
});

// ---- the outsider's mention: one polite reply per thread, nothing else ------------------------------------------------------------------------------------------------------

function signed(payload: unknown) {
  const body = JSON.stringify(payload);
  const timestamp = String(NOW_SECONDS);
  return { version: "2.0", rawPath: "/v1/slack/events", headers: { "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}` },
    body, isBase64Encoded: false, requestContext: { requestId: "r", http: { method: "POST" } } } as never;
}

function company(options: { linked?: boolean; teamName?: string } = {}) {
  const fake = slackCompanyFake({ teams: [TEAM], members: [INSIDER] });
  if (options.linked !== false) void fake.store.put({ item: { ...slackChannelBindingKeyFor(TEST_COMPANY, TEAM, CHANNEL), entityType: "SLACK_BINDING", teamId: TEAM, channelId: CHANNEL, projectName: "payments", updatedAt: "2026-12-03T12:00:00.000Z", companyId: TEST_COMPANY, shared: true } });
  if (options.teamName !== undefined) void fake.store.put({ item: { pk: `ORG#${TEST_COMPANY}#SLACK_INSTALL`, sk: "WORKSPACE", entityType: "SLACK_COMPANY_WORKSPACE", teamId: TEAM, teamName: options.teamName } });
  const posts: Array<{ channel: string; threadTs: string; text: string }> = [];
  const ephemerals: unknown[] = [];
  const handedOff: InboundMessage[] = [];
  const queued: unknown[] = [];
  const binding = async (teamId: string, channelId: string) => (channelId === CHANNEL ? { teamId, channelId, projectName: "payments", updatedAt: "2026-12-03T12:00:00.000Z", companyId: TEST_COMPANY } : undefined);
  const base = { workspaces: fake.workspaces, companies: fake.companies, secrets: async () => ({ signingSecret: SECRET, botToken: "xoxb-test" }), getBinding: binding, now: () => NOW_SECONDS * 1_000,
    postMessage: async (input: { channel: string; threadTs: string; text: string }) => { posts.push(input); }, postEphemeral: async (input: unknown) => { ephemerals.push(input); } };
  const legacy = createSlackIngressHandler({ ...base, claimEvent: async () => true, releaseEvent: async () => undefined, changePending: async () => 1, enqueue: async (message: unknown) => { queued.push(message); } });
  const front = createSlackAdapterFront({ ...base, isRovaraThread: async () => true, handOff: async (message) => { handedOff.push(message); } });
  return { fake, posts, ephemerals, handedOff, queued, legacy, front };
}

describe.each([["the ingress", "legacy"], ["the adapter front", "front"]] as const)("an outsider's @mention in a linked shared channel (%s)", (_name, which) => {
  const run = (w: ReturnType<typeof company>, payload: unknown) => w[which](signed(payload));

  it("is told once per thread, in the thread, that only the company's members can start work: nothing is queued, handed on, linked or spent", async () => {
    const w = company();
    expect((await run(w, mentionPayload())).statusCode).toBe(200);
    expect(w.posts).toEqual([{ channel: CHANNEL, threadTs: THREAD, text: WORDS_NO_NAME }]);
    // The same thread again (another event): nothing more is said.
    await run(w, mentionPayload({ ts: "1695500000.000009", thread_ts: THREAD }, "Ev0000000002"));
    expect(w.posts).toHaveLength(1);
    // Another thread is answered once as well.
    await run(w, mentionPayload({ ts: "1695500100.000001" }, "Ev0000000003"));
    expect(w.posts.map((post) => post.threadTs)).toEqual([THREAD, "1695500100.000001"]);
    // No task, no queue entry, no link code, no private notice.
    expect(w.queued).toEqual([]); expect(w.handedOff).toEqual([]); expect(w.ephemerals).toEqual([]);
    expect(w.fake.store.size).toBe(3);
  });

  it("says the workspace's name when the install recorded one", async () => {
    const w = company({ teamName: "Acme" });
    await run(w, mentionPayload());
    expect(w.posts.map((post) => post.text)).toEqual(["Only Acme members can start work here."]);
    expect(slackOutsiderWords("Acme")).toBe("Only Acme members can start work here.");
  });

  it("says nothing in a channel the company has not linked, nor for a thread reply, and still starts nothing", async () => {
    const unlinked = company({ linked: false });
    await run(unlinked, mentionPayload());
    expect(unlinked.posts).toEqual([]);
    const reply = company();
    await run(reply, mentionPayload({ type: "message", thread_ts: "1695500000.000002", ts: "1695500000.000003" }));
    expect(reply.posts).toEqual([]);
    expect(reply.queued).toEqual([]); expect(reply.handedOff).toEqual([]);
  });

  it("an insider's mention is not answered with the outsider's words", async () => {
    const w = company();
    await run(w, mentionPayload({ user: INSIDER, user_team: TEAM }));
    expect(w.posts.map((post) => post.text)).not.toContain(WORDS_NO_NAME);
  });
});

describe("the outsider notice", () => {
  it("is claimed once per thread in the company's own partition and written nowhere else", async () => {
    const w = company();
    expect(await slackOutsiderNotice({ workspaces: w.fake.workspaces, now: () => NOW_SECONDS * 1_000 }, TEAM, CHANNEL, THREAD)).toBe(WORDS_NO_NAME);
    expect(await slackOutsiderNotice({ workspaces: w.fake.workspaces, now: () => NOW_SECONDS * 1_000 }, TEAM, CHANNEL, THREAD)).toBeUndefined();
    expect(w.fake.store.size).toBe(2);
    expect(await w.fake.store.get({ pk: `ORG#${TEST_COMPANY}#CHANNEL_CLAIM#slack/OUTSIDER_NOTICE#${TEAM}/${CHANNEL}/${THREAD}`, sk: "CLAIM" })).toMatchObject({ expiresAt: NOW_SECONDS + 30 * 24 * 3_600 });
    await expect(slackOutsiderNotice({ workspaces: w.fake.workspaces }, "bad", CHANNEL, THREAD)).rejects.toThrow();
    await expect(slackOutsiderNotice({ workspaces: w.fake.workspaces }, TEAM, CHANNEL, "x")).rejects.toThrow();
  });
});

// ---- every press path -------------------------------------------------------------------------------------------------------------------------------------------------

const THREAD_REF = { teamId: TEAM, channelId: CHANNEL, threadTs: THREAD };
const CONVERSATION: ConversationRef = { channel: "slack", tenant: TEAM, space: CHANNEL, thread: THREAD };
const OUTSIDE_ACTOR: ActorRef = { channel: "slack", tenant: OTHER, userId: OUTSIDER };
const DIGEST = "a".repeat(64), REQUEST = "11111111-1111-4111-8111-111111111111", TASK = "22222222-2222-4222-8222-222222222222";
const blockAction = (actionId: string, value: string, over: Record<string, unknown> = {}) => ({
  actionId, value, userId: OUTSIDER, userTeamId: OTHER, workspaceTeamId: TEAM, enterpriseId: "", userEnterpriseId: "", requestStartedAt: 1, thread: THREAD_REF, messageTs: THREAD, messageText: "",
  responseUrl: "https://hooks.slack.com/actions/T1/2/x", triggerId: "1.2.3", actionTs: "1.2", ...over,
});

describe("an outsider's press counts on no path", () => {
  it("interactivity: nothing the press names is handled, answered or linked", async () => {
    const fake = slackCompanyFake({ teams: [TEAM], members: [INSIDER, OUTSIDER] });
    const handled: unknown[] = []; const told: string[] = [];
    const handler = createSlackInteractivityHandler({ ...fake, secrets: async () => ({ signingSecret: SECRET, botToken: "xoxb-test" }), now: () => NOW_SECONDS * 1_000, respondEphemeral: async (_url, text) => { told.push(text); },
      handlers: [{ matches: () => true, handle: async (action) => { handled.push(action); } }] });
    const press = (userId: string, userTeam: string | undefined) => {
      const payload = { type: "block_actions", team: { id: TEAM }, user: { id: userId, ...(userTeam === undefined ? {} : { team_id: userTeam }) }, channel: { id: CHANNEL }, container: { channel_id: CHANNEL, message_ts: THREAD },
        message: { ts: THREAD, thread_ts: THREAD }, response_url: "https://hooks.slack.com/actions/T1/2/x", trigger_id: "1.2.3", actions: [{ action_id: "agentx_workflow_approve", value: "{}", type: "button" }] };
      const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
      const timestamp = String(NOW_SECONDS);
      return handler({ rawPath: "/v1/slack/interactions", body, isBase64Encoded: false, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}` } });
    };
    // The same user id is a native member of the company, so only the workspace check stops the outsider.
    expect((await press(OUTSIDER, OTHER)).statusCode).toBe(200);
    expect((await press(OUTSIDER, undefined)).statusCode).toBe(200);
    expect(handled).toEqual([]); expect(told).toEqual([]);
    expect(fake.store.size).toBe(0);
    await press(INSIDER, TEAM);
    expect(handled).toHaveLength(1);
  });

  it("the channel API's press surface (slack-channel-presses.ts) refuses an actor of another workspace before any person is read", async () => {
    const fake = slackCompanyFake({ teams: [TEAM], members: [INSIDER, OUTSIDER] });
    const next = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
    const surface = slackCompanyActionSurface({ workspaces: fake.workspaces, companies: fake.companies }, next);
    const action = ChannelActionSchema.parse({ version: 1, channel: "slack", eventId: "1.2:x", conversation: CONVERSATION, actor: OUTSIDE_ACTOR, actionId: "agentx_workflow_approve", value: "{}", receivedAt: "2026-12-03T12:00:00.000Z" });
    expect(JSON.parse((await surface(action, { projectName: "payments" }))?.body ?? "{}")).toHaveProperty("error");
    expect(next).not.toHaveBeenCalled();
    const insider = ChannelActionSchema.parse({ ...action, actor: { ...OUTSIDE_ACTOR, tenant: TEAM, userId: INSIDER } });
    await surface(insider, { projectName: "payments" });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("press routing hands no press of another workspace to the core", () => {
    for (const actionId of ["agentx_workflow_retry_plan", "agentx_workflow_send_back"]) {
      expect(channelActionOfPress(blockAction(actionId, "{}") as never)).toBeUndefined();
      expect(channelActionOfPress(blockAction(actionId, "{}", { userTeamId: TEAM, workspaceTeamId: OTHER }) as never)).toBeUndefined();
      expect(channelActionOfPress(blockAction(actionId, "{}", { userTeamId: "", workspaceTeamId: TEAM }) as never)).toBeUndefined();
      expect(channelActionOfPress(blockAction(actionId, "{}", { userTeamId: TEAM }) as never)).toBeDefined();
    }
  });

  it("the plan card's Approve and Request changes (slack-core-plan-press.ts): the broker is never asked, no box opens, the person is told it is not theirs to press", async () => {
    const deps = { ask: vi.fn(), openView: vi.fn(), respondEphemeral: vi.fn(async () => undefined), update: vi.fn() };
    const handler = corePlanPressHandler(deps);
    const value = JSON.stringify({ r: REQUEST, v: 1, d: DIGEST, o: "APPROVE" });
    await handler.handle(blockAction(CORE_APPROVE_ACTION, value));
    await handler.handle(blockAction("rovara_decide_REQUEST_CHANGES", JSON.stringify({ r: REQUEST, v: 1, d: DIGEST, o: "REQUEST_CHANGES" })));
    await handler.handle(blockAction(CORE_APPROVE_ACTION, value, { userTeamId: TEAM, workspaceTeamId: OTHER }));
    expect(deps.ask).not.toHaveBeenCalled(); expect(deps.openView).not.toHaveBeenCalled(); expect(deps.update).not.toHaveBeenCalled();
    expect(deps.respondEphemeral).toHaveBeenCalledTimes(3);
  });

  it("task action buttons (slack-task-actions.ts): the core is never asked", async () => {
    const deps = { ask: vi.fn(), isCoreTask: vi.fn(async () => true), openView: vi.fn(), updateView: vi.fn(), respondEphemeral: vi.fn(async () => undefined), update: vi.fn() };
    const handler = taskActionPressHandler(deps);
    const value = JSON.stringify({ t: TASK, r: 1, d: DIGEST });
    await handler.handle(blockAction("rovara_task:task.stop", value));
    await handler.handle(blockAction("rovara_task:task.stop", JSON.stringify({ t: TASK, r: 1, d: DIGEST, n: 1 })));
    await handler.handle(blockAction("agentx_workflow_stop", JSON.stringify({ taskId: TASK }), { userTeamId: TEAM, workspaceTeamId: OTHER }));
    expect(deps.ask).not.toHaveBeenCalled(); expect(deps.openView).not.toHaveBeenCalled(); expect(deps.update).not.toHaveBeenCalled();
    expect(deps.respondEphemeral).toHaveBeenCalledTimes(3);
  });

  it("the broker's task action and plan press routes (slack-core-task-action.ts, slack-core-decision.ts) refuse an actor of another workspace before any person is resolved", async () => {
    const callerOf = vi.fn(async () => ({ developerId: "d", sessionId: "s", name: "n" }));
    const taskAction = vi.fn(); const chatDecision = vi.fn();
    const entry = { taskAction, chatDecision } as never;
    const answer = await answerSlackTaskAction(entry, { source: "agentx.slack-ingress", action: "core-task-action",
      press: { mode: "perform", actionId: "task.stop", taskId: TASK, binding: { revision: 1 }, conversation: CONVERSATION, actor: OUTSIDE_ACTOR, requestKey: "k" } }, callerOf);
    expect(JSON.parse(answer.body)).toMatchObject({ mode: "perform", result: { status: "refused" } });
    const press = { conversation: CONVERSATION, actor: OUTSIDE_ACTOR, eventId: "e1", requestId: REQUEST, expectedRevision: 1, artifactDigest: DIGEST, decision: "APPROVE" as const, reason: "x" };
    expect(await slackCorePress(entry, { source: "agentx.slack-ingress", action: "core-plan-press", press }, { caller: callerOf })).toEqual({ status: "refused", reason: "not_allowed" });
    expect(taskAction).not.toHaveBeenCalled(); expect(chatDecision).not.toHaveBeenCalled(); expect(callerOf).not.toHaveBeenCalled();
  });

  it("the core's chat decision (chat-decision.ts) refuses it before reading the company, the person or the card", async () => {
    const touched = vi.fn(() => { throw new Error("must not be read"); });
    const deps = { now: () => NOW_SECONDS * 1_000, chatThreads: new Proxy({}, { get: touched }), companyFor: touched } as never;
    const result = await decideFromChat(deps, { principal: { companyId: TEST_COMPANY, personId: "p" } } as never,
      { eventId: "e1", conversation: CONVERSATION, actor: OUTSIDE_ACTOR, requestId: REQUEST, expectedRevision: 1, artifactDigest: DIGEST, decision: "APPROVE", reason: "x" } as never);
    expect(result).toEqual({ outcome: "refused", reason: "not_allowed" });
    expect(touched).not.toHaveBeenCalled();
  });
});

// ---- the core's sink (decisions, messages, the Request changes box) ---------------------------------------------------------------------------------------------------------

describe("the core's sink: an outsider in a bound space", () => {
  const ORG = TEST_COMPANY as OrgId;
  async function sinkWorld(companyName?: (org: OrgId) => Promise<string | undefined>) {
    const store = new MemoryDocumentStore();
    const adapter = new FakeChannelAdapter();
    Object.assign(adapter, { projects: ["payments"] });
    const ran = { messages: 0, decisions: 0 };
    const work: ChannelWork = { async message() { ran.messages += 1; }, async decide() { ran.decisions += 1; return { status: "decided" }; } };
    const sink = createChannelSink({ channel: "slack", adapter, store, orgId: ORG, now: () => Date.parse("2026-12-03T12:00:00.000Z"), work, linkWords: (code) => `Link with ${code}.`, ...(companyName === undefined ? {} : { companyName }) });
    const deps = { store, orgId: ORG, now: () => Date.parse("2026-12-03T12:00:00.000Z") };
    await bindChannelSpace(deps, { channel: "slack", tenant: TEAM, space: CHANNEL }, "payments");
    // The outsider's account is linked too (as the same Slack user id could be), so only the workspace check stops it.
    await redeemChannelLinkCode(deps, "a".repeat(64), (await issueChannelLinkCode(deps, OUTSIDE_ACTOR)).code);
    return { sink, adapter, ran, store, deps };
  }
  const message = (eventId: string, thread = THREAD): InboundMessage => ({ version: 2, channel: "slack", eventId, conversation: { ...CONVERSATION, thread }, actor: OUTSIDE_ACTOR, text: "fix it", receivedAt: "2026-12-03T12:00:00.000Z" });
  const said = (adapter: FakeChannelAdapter) => adapter.delivered.filter((event) => event.type === "progress").map((event) => (event.data as { text: string }).text);

  it("a message runs nothing and is answered once per thread, for everyone in the space to see", async () => {
    const w = await sinkWorld();
    await w.sink.message(message("m1")); await w.sink.message(message("m2"));
    expect(w.ran.messages).toBe(0);
    expect(said(w.adapter)).toEqual([WORDS_NO_NAME]);
    expect(w.adapter.delivered.some((event) => (event.data as { onlyTo?: string }).onlyTo !== undefined)).toBe(false);
    await w.sink.message(message("m3", "1695500200.000001"));
    expect(said(w.adapter)).toHaveLength(2);
    const named = await sinkWorld(async () => "Acme");
    await named.sink.message(message("m4"));
    expect(said(named.adapter)).toEqual(["Only Acme members can start work here."]);
  });

  it("an unbound space is not answered, and a decision from an outsider is dropped without a word", async () => {
    const w = await sinkWorld();
    await w.sink.message({ ...message("m1"), conversation: { ...CONVERSATION, space: "C0OTHER0001" } });
    expect(w.adapter.delivered).toEqual([]);
    await w.sink.decision({ version: 1, channel: "slack", eventId: "d1", conversation: CONVERSATION, actor: OUTSIDE_ACTOR, requestId: REQUEST, expectedRevision: 1, artifactDigest: DIGEST, decision: "APPROVE", reason: "Pressed in chat.", receivedAt: "2026-12-03T12:00:00.000Z" });
    expect(w.ran.decisions).toBe(0);
    expect(w.adapter.delivered).toEqual([]);
  });
});
