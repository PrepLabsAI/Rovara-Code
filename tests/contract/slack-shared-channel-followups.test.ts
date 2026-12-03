// Shared Slack channels, follow-ups to the first change (slack-shared-channel-outsider.test.ts, slack-channel-link.test.ts):
//   1. an event that names no workspace for its speaker fails closed, but only in a channel whose link row is `shared`;
//   2. a channel that becomes shared after it was linked (Slack's `channel_shared`) is handed to the broker, which pauses the link; a paused link answers nothing anywhere;
//   3. the outsider's reply names the Rovara company when its name can be read, else the Slack workspace, else "company".
import { createHmac } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { InboundMessage, OrgId } from "@agentx/contracts";
import { createSlackAdapterFront, createSlackIngressHandler, brokerChannelShared, SHARED_SPEAKER_UNKNOWN } from "../../packages/broker/src/aws/slack-ingress.js";
import { isSlackChannelSharedEvent, slackChannelSharedOf, SlackChannelSharedEventSchema } from "../../packages/broker/src/aws/slack-channel-shared.js";
import { answerSlackOutsiderNotice } from "../../packages/broker/src/aws/slack-company-wiring.js";
import { slackOutsiderNotice, slackOutsiderWords } from "../../packages/broker/src/aws/slack-person.js";
import { companyRecordName } from "../../packages/broker/src/aws/company-details-routes.js";
import { namedCompanySlackBinding, slackChannelBindingKeyFor } from "../../packages/broker/src/aws/slack-company-layout.js";
import { companySlackSpaceBinding } from "../../packages/broker/src/aws/channel-api-lambda.js";
import { readChannelBinding } from "../../packages/broker/src/core/channel/bindings.js";
import { getSlackBinding } from "../../packages/broker/src/aws/broker-primitives.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import type { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { createBroker, loadSlackBroker, seedCompanyProject, SLACK_CHANNEL, SLACK_TEAM, TEST_COMPANY as BROKER_COMPANY } from "../support/slack-broker.js";
import { slackCompanyFake, TEST_COMPANY } from "../support/slack-company-fake.js";
import { eventsOf } from "../support/staged-events.js";

const TEAM = "T0COMPANY1", OTHER = "T0PARTNER01", CHANNEL = "C0SHARED001", BOT = "U0BOT000001", INSIDER = "U0INSIDER01", OUTSIDER = "U0OUTSIDE01";
const SECRET = "test-signing-secret";
const NOW_SECONDS = 1_758_657_600;
const THREAD = "1695500000.000001";
const AT = "2026-12-03T12:00:00.000Z";

const signed = (payload: unknown, secret = SECRET) => {
  const body = JSON.stringify(payload);
  const timestamp = String(NOW_SECONDS);
  return { version: "2.0", rawPath: "/v1/slack/events", headers: { "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}` },
    body, isBase64Encoded: false, requestContext: { requestId: "r", http: { method: "POST" } } } as never;
};

/** A mention with the speaker's workspace left out (neither `user_team` nor `team`), as older payload shapes and goldens have it. */
const mention = (event: Record<string, unknown> = {}, eventId = "Ev0000000001") => ({
  type: "event_callback", team_id: TEAM, event_id: eventId, authorizations: [{ team_id: TEAM, user_id: BOT, is_bot: true }],
  event: { type: "app_mention", user: INSIDER, channel: CHANNEL, ts: THREAD, text: `<@${BOT}> fix the navigation bug`, ...event },
});

type Marks = { shared?: true; paused?: true };
function company(marks: Marks = {}, options: { teamName?: string; companyName?: (companyId: string) => Promise<string | undefined> } = {}) {
  const fake = slackCompanyFake({ teams: [TEAM], members: [INSIDER] });
  void fake.store.put({ item: { ...slackChannelBindingKeyFor(TEST_COMPANY, TEAM, CHANNEL), entityType: "SLACK_BINDING", teamId: TEAM, channelId: CHANNEL, projectName: "payments", updatedAt: AT, companyId: TEST_COMPANY } });
  if (options.teamName !== undefined) void fake.store.put({ item: { pk: `ORG#${TEST_COMPANY}#SLACK_INSTALL`, sk: "WORKSPACE", entityType: "SLACK_COMPANY_WORKSPACE", teamId: TEAM, teamName: options.teamName } });
  const posts: Array<{ channel: string; threadTs: string; text: string }> = [];
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const handedOff: InboundMessage[] = [];
  const queued: unknown[] = [];
  const binds: string[] = [];
  const binding = async (teamId: string, channelId: string) => { binds.push(channelId); return channelId === CHANNEL ? { teamId, channelId, projectName: "payments", updatedAt: AT, companyId: TEST_COMPANY as OrgId, ...marks } : undefined; };
  const base = { workspaces: fake.workspaces, companies: fake.companies, secrets: async () => ({ signingSecret: SECRET, botToken: "xoxb-test" }), getBinding: binding, now: () => NOW_SECONDS * 1_000,
    log: (event: string, fields: Record<string, unknown>) => { logs.push({ event, fields }); }, ...(options.companyName === undefined ? {} : { companyName: options.companyName }),
    postMessage: async (input: { channel: string; threadTs: string; text: string }) => { posts.push(input); }, postEphemeral: async () => undefined };
  const legacy = createSlackIngressHandler({ ...base, claimEvent: async () => true, releaseEvent: async () => undefined, changePending: async () => 1, enqueue: async (message: unknown) => { queued.push(message); } });
  const front = createSlackAdapterFront({ ...base, isRovaraThread: async () => true, handOff: async (message: InboundMessage) => { handedOff.push(message); } });
  const reasons = () => logs.filter((line) => line.event === "event.ignored").map((line) => line.fields.reason);
  return { fake, posts, logs, handedOff, queued, binds, legacy, front, reasons };
}
type World = ReturnType<typeof company>;
const both = [["the ingress", "legacy"], ["the adapter front", "front"]] as const;

// ---- 1. an unnamed speaker: closed in a shared channel only ----------------------------------------------------------------------------------------------------------------

describe.each(both)("a speaker whose workspace the event does not name (%s)", (_name, which) => {
  const run = (w: World, payload: unknown) => w[which](signed(payload));

  it("is not read in a channel whose link row is shared: nothing is handed on, queued or posted", async () => {
    const w = company({ shared: true });
    expect((await run(w, mention())).statusCode).toBe(200);
    expect(w.reasons()).toContain(SHARED_SPEAKER_UNKNOWN);
    expect(w.handedOff).toEqual([]); expect(w.queued).toEqual([]); expect(w.posts).toEqual([]);
    // A thread reply from such a speaker is closed too.
    const w2 = company({ shared: true });
    await run(w2, mention({ type: "message", thread_ts: "1695500000.000002", ts: "1695500000.000003" }));
    expect(w2.reasons()).toContain(SHARED_SPEAKER_UNKNOWN);
    expect(w2.handedOff).toEqual([]);
  });

  it("is read as before in an unshared channel (older payload shapes and goldens omit the field)", async () => {
    const w = company();
    await run(w, mention());
    expect(w.reasons()).not.toContain(SHARED_SPEAKER_UNKNOWN);
    if (which === "front") expect(w.handedOff).toHaveLength(1);
    else expect(w.binds.length).toBeGreaterThan(0);
  });

  it("a speaker the event does name is read in a shared channel", async () => {
    const w = company({ shared: true });
    await run(w, mention({ user_team: TEAM }));
    expect(w.reasons()).not.toContain(SHARED_SPEAKER_UNKNOWN);
    if (which === "front") expect(w.handedOff).toHaveLength(1);
  });

  it("reads the link row for such an event only (a named speaker costs no extra read)", async () => {
    const named = company({ shared: true });
    await run(named, mention({ user_team: TEAM }));
    const unnamed = company({ shared: true });
    await run(unnamed, mention());
    expect(unnamed.binds.length).toBeGreaterThan(0);
    if (which === "legacy") expect(unnamed.binds.length).toBeGreaterThan(named.binds.length - 1);
  });
});

// ---- 2. channel_shared: the ingress hands it on ----------------------------------------------------------------------------------------------------------------------

const sharedEvent = (over: Record<string, unknown> = {}, eventOver: Record<string, unknown> = {}) => ({
  type: "event_callback", team_id: TEAM, event_id: "Ev0000000042", event_time: NOW_SECONDS, api_app_id: "A0APP", event: { type: "channel_shared", connected_team_id: OTHER, channel: CHANNEL, event_ts: "1.2", ...eventOver }, ...over,
});

describe("Slack's channel_shared", () => {
  it("is read from a verified event: the workspace and the channel, nothing else", () => {
    expect(slackChannelSharedOf(sharedEvent())).toEqual({ source: "agentx.slack-channel-shared", teamId: TEAM, channelId: CHANNEL });
    expect(slackChannelSharedOf(sharedEvent({}, { type: "channel_unshared" }))).toBeUndefined();
    expect(slackChannelSharedOf(sharedEvent({}, { type: "app_mention" }))).toBeUndefined();
    expect(slackChannelSharedOf(sharedEvent({}, { channel: "nope" }))).toBeUndefined();
    expect(slackChannelSharedOf(sharedEvent({}, { channel: undefined }))).toBeUndefined();
    expect(slackChannelSharedOf(sharedEvent({ team_id: "E0GRID000" }))).toBeUndefined();
    expect(slackChannelSharedOf(sharedEvent({ team_id: undefined }))).toBeUndefined();
    expect(slackChannelSharedOf({ type: "event_callback", event: null })).toBeUndefined();
    expect(isSlackChannelSharedEvent({ source: "agentx.slack-channel-shared" })).toBe(true);
    expect(isSlackChannelSharedEvent({ source: "agentx.slack-channel-shared", requestContext: {} })).toBe(false);
    expect(isSlackChannelSharedEvent({ source: "other" })).toBe(false);
    expect(SlackChannelSharedEventSchema.safeParse({ source: "agentx.slack-channel-shared", teamId: TEAM, channelId: CHANNEL, extra: 1 }).success).toBe(false);
  });

  it.each([
    ["the ingress", (handOff: (event: unknown) => Promise<void>) => createSlackIngressHandler({ secrets: async () => ({ signingSecret: SECRET, botToken: "x" }), channelShared: handOff, now: () => NOW_SECONDS * 1_000 } as never)],
    ["the adapter front", (handOff: (event: unknown) => Promise<void>) => createSlackAdapterFront({ secrets: async () => ({ signingSecret: SECRET }), isRovaraThread: async () => false, handOff: async () => undefined, channelShared: handOff, now: () => NOW_SECONDS * 1_000 })],
  ])("%s hands a signed channel_shared to the broker, retries on a failure and ignores an unsigned one", async (_name, make) => {
    const handed: unknown[] = [];
    const handler = make(async (event) => { handed.push(event); });
    expect((await handler(signed(sharedEvent()))).statusCode).toBe(200);
    expect((await handler(signed(sharedEvent({}, { type: "channel_unshared" })))).statusCode).toBe(200);
    expect((await handler(signed(sharedEvent(), "wrong-secret"))).statusCode).toBe(401);
    expect(handed).toEqual([{ source: "agentx.slack-channel-shared", teamId: TEAM, channelId: CHANNEL }]);
    const failing = make(async () => { throw new Error("broker down"); });
    expect((await failing(signed(sharedEvent()))).statusCode).toBe(500);
  });

  it("is ignored where no broker is wired", async () => {
    const logs: string[] = [];
    const handler = createSlackIngressHandler({ secrets: async () => ({ signingSecret: SECRET, botToken: "x" }), now: () => NOW_SECONDS * 1_000, log: (event: string, fields: Record<string, unknown>) => { logs.push(`${event} ${String(fields.reason)}`); } } as never);
    expect((await handler(signed(sharedEvent()))).statusCode).toBe(200);
    expect(logs).toEqual(["event.ignored channel_shared_not_handled"]);
  });

  it("goes to the broker by a direct invoke, only where the broker is known, and a refusal throws", async () => {
    const event = { source: "agentx.slack-channel-shared", teamId: TEAM, channelId: CHANNEL } as const;
    vi.stubEnv("BROKER_FUNCTION_NAME", "");
    expect(brokerChannelShared({ send: async () => ({}) })).toEqual({});
    vi.stubEnv("BROKER_FUNCTION_NAME", "broker");
    const reply = (statusCode: number) => ({ Payload: Buffer.from(JSON.stringify({ statusCode, body: "{}" })) });
    const sent: Array<{ FunctionName?: string; Payload?: Uint8Array }> = [];
    await brokerChannelShared({ send: async (command) => { sent.push((command as { input: { FunctionName?: string; Payload?: Uint8Array } }).input); return reply(200); } }).channelShared!(event);
    expect(sent[0]!.FunctionName).toBe("broker");
    expect(JSON.parse(Buffer.from(sent[0]!.Payload!).toString("utf8"))).toEqual(event);
    await expect(brokerChannelShared({ send: async () => reply(500) }).channelShared!(event)).rejects.toThrow();
    await expect(brokerChannelShared({ send: async () => ({ FunctionError: "Unhandled", Payload: Buffer.from("{}") }) }).channelShared!(event)).rejects.toThrow();
    vi.unstubAllEnvs();
  });
});

// ---- 2. the broker's half, through the broker's own handler -------------------------------------------------------------------------------------------------------

describe("the broker pauses a link that becomes shared", () => {
  beforeAll(async () => { await loadSlackBroker(); });
  const seed = (db: FakeDynamoDb, link: Record<string, unknown> = {}) => {
    db.set({ pk: `SLACK_TEAM#${TEAM}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: TEAM, companyId: BROKER_COMPANY, boundAt: AT, boundBy: "operator" });
    db.set({ ...slackChannelBindingKeyFor(BROKER_COMPANY, TEAM, CHANNEL), entityType: "SLACK_BINDING", teamId: TEAM, channelId: CHANNEL, projectName: "payments", updatedAt: AT, updatedBy: "p".repeat(64), companyId: BROKER_COMPANY, ...link });
  };
  const key = slackChannelBindingKeyFor(BROKER_COMPANY, TEAM, CHANNEL);
  const event = { source: "agentx.slack-channel-shared", teamId: TEAM, channelId: CHANNEL };

  it("an unconfirmed link is paused through the broker's own event handler, with an audit event; the same event again changes nothing", async () => {
    const h = createBroker();
    seed(h.db);
    const answer = await h.handler(event);
    expect(answer.statusCode).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({ outcome: "paused" });
    expect(h.db.get(key.pk, key.sk)).toMatchObject({ projectName: "payments", shared: true, pausedReason: "became_shared", pausedAt: expect.any(String) as unknown });
    const audits = eventsOf(h.db).filter((row) => row.action === "slack.channel_paused");
    expect(audits).toEqual([expect.objectContaining({ company: BROKER_COMPANY, actor: { type: "system", id: "slack" }, scope: { project: "payments" } })]);
    expect(audits[0]!.changes).toEqual(expect.arrayContaining([{ key: "channel_id", after: CHANNEL }, { key: "team_id", after: TEAM }, { key: "reason", after: "became_shared" }]));
    expect(JSON.parse((await h.handler(event)).body)).toMatchObject({ outcome: "already_paused" });
    expect(eventsOf(h.db).filter((row) => row.action === "slack.channel_paused")).toHaveLength(1);
  });

  it("a link already confirmed as shared, a channel that is not linked and a workspace no company holds change nothing", async () => {
    const h = createBroker();
    seed(h.db, { shared: true, confirmedBy: "a".repeat(64), confirmedAt: AT });
    expect(JSON.parse((await h.handler(event)).body)).toMatchObject({ outcome: "confirmed" });
    expect(h.db.get(key.pk, key.sk)).not.toHaveProperty("pausedAt");
    expect(JSON.parse((await h.handler({ ...event, channelId: "C0NOTLINKED" })).body)).toMatchObject({ outcome: "not_linked" });
    expect(JSON.parse((await h.handler({ ...event, teamId: "T0NOBODY01" })).body)).toMatchObject({ outcome: "not_ours" });
    expect(eventsOf(h.db).filter((row) => row.action === "slack.channel_paused")).toEqual([]);
  });

  it("a link marked shared without a confirm that reads is paused too (fail closed)", async () => {
    const h = createBroker();
    seed(h.db, { shared: true });
    expect(JSON.parse((await h.handler(event)).body)).toMatchObject({ outcome: "paused" });
  });

  it("a malformed or foreign request is refused, and a failed write answers 500 so Slack retries", async () => {
    const h = createBroker();
    seed(h.db);
    expect((await h.handler({ ...event, extra: 1 })).statusCode).toBe(400);
    expect((await h.handler({ ...event, channelId: "bad" })).statusCode).toBe(400);
    expect((await h.handler({ ...event, requestContext: {} })).statusCode).not.toBe(200);
    // A row that does not read is an error, not a pause.
    h.db.set({ ...key, entityType: "SLACK_BINDING", teamId: TEAM, channelId: CHANNEL, projectName: 7, updatedAt: AT });
    expect((await h.handler(event)).statusCode).toBe(500);
    expect(eventsOf(h.db).filter((row) => row.action === "slack.channel_paused")).toEqual([]);
  });

  it("a paused link answers nothing: no binding for the core or the channel API, and the ingress holds it (no notice, no outsider words)", async () => {
    const h = createBroker();
    seed(h.db);
    await h.handler(event);
    const row = () => h.db.get(key.pk, key.sk)!;
    expect(await namedCompanySlackBinding(h.db, "state", BROKER_COMPANY as OrgId, TEAM, CHANNEL)).toMatchObject({ projectName: "payments", paused: true, shared: true });
    expect(await companySlackSpaceBinding({ workspaces: slackCompanyFake({ teams: { [TEAM]: BROKER_COMPANY } }).workspaces })!({ channel: "slack", tenant: TEAM, space: CHANNEL }, { documentClient: h.db, tableName: "state" })).toBeUndefined();
    // The core's own reader holds it too.
    const store = new MemoryDocumentStore();
    await store.put({ item: { pk: `ORG#${TEST_COMPANY}#SLACK_BINDING#${TEAM}`, sk: `CHANNEL#${CHANNEL}`, teamId: TEAM, channelId: CHANNEL, projectName: "payments", updatedAt: AT, pausedAt: AT } });
    expect(await readChannelBinding({ store, orgId: TEST_COMPANY }, { channel: "slack", tenant: TEAM, space: CHANNEL })).toBeUndefined();
    await store.put({ item: { pk: `ORG#${TEST_COMPANY}#SLACK_BINDING#${TEAM}`, sk: `CHANNEL#${CHANNEL}`, teamId: TEAM, channelId: CHANNEL, projectName: "payments", updatedAt: AT } });
    expect(await readChannelBinding({ store, orgId: TEST_COMPANY }, { channel: "slack", tenant: TEAM, space: CHANNEL })).toMatchObject({ projectName: "payments" });
    expect(row().pausedAt).toBeDefined();
  });
});

describe("the broker's thread reads treat a paused link as not bound (task sharing and thread work never reach a paused channel)", () => {
  beforeAll(async () => { await loadSlackBroker(); });
  const read = (h: ReturnType<typeof createBroker>, options?: { includePaused?: true }) => getSlackBinding({ documentClient: h.db, tableName: "state", workspaces: slackCompanyFake({ teams: { [SLACK_TEAM]: BROKER_COMPANY } }).workspaces } as never, SLACK_TEAM, SLACK_CHANNEL, options);

  it("getSlackBinding answers nothing for a paused link, unless the caller (an unbind) asks for paused links too", async () => {
    const h = createBroker();
    seedCompanyProject(h.db, { companyId: BROKER_COMPANY });
    h.db.set({ pk: `SLACK_TEAM#${SLACK_TEAM}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: SLACK_TEAM, companyId: BROKER_COMPANY, boundAt: AT, boundBy: "operator" });
    expect(await read(h)).toMatchObject({ projectName: "payments" });
    await h.handler({ source: "agentx.slack-channel-shared", teamId: SLACK_TEAM, channelId: SLACK_CHANNEL });
    const key = slackChannelBindingKeyFor(BROKER_COMPANY, SLACK_TEAM, SLACK_CHANNEL);
    expect(h.db.get(key.pk, key.sk)).toHaveProperty("pausedAt");
    expect(await read(h)).toBeUndefined();
    expect(await read(h, { includePaused: true })).toMatchObject({ projectName: "payments", paused: true });
  });
});

describe.each(both)("a paused link in the ingress (%s)", (_name, which) => {
  it("answers nothing to a member, a thread reply or an outsider: not even the not-bound notice or the outsider words", async () => {
    const w = company({ shared: true, paused: true });
    for (const payload of [mention({ user_team: TEAM }), mention({ user_team: TEAM, type: "message", thread_ts: "1695500000.000002", ts: "1695500000.000003" }, "Ev0000000002"), mention({ user: OUTSIDER, user_team: OTHER }, "Ev0000000003")]) {
      expect((await w[which](signed(payload))).statusCode).toBe(200);
    }
    expect(w.reasons().filter((reason) => reason === "channel_paused").length).toBeGreaterThanOrEqual(2);
    expect(w.posts).toEqual([]); expect(w.handedOff).toEqual([]); expect(w.queued).toEqual([]);
  });

  it("an unpaused shared link serves a named member as before", async () => {
    const w = company({ shared: true });
    await w[which](signed(mention({ user_team: TEAM })));
    expect(w.reasons()).not.toContain("channel_paused");
    if (which === "front") expect(w.handedOff).toHaveLength(1);
  });
});

// ---- 3. the outsider's reply names the company ----------------------------------------------------------------------------------------------------------------------------

describe("the outsider's reply names the Rovara company", () => {
  const notice = (w: World, deps: Record<string, unknown> = {}) => slackOutsiderNotice({ workspaces: w.fake.workspaces, now: () => NOW_SECONDS * 1_000, ...deps }, TEAM, CHANNEL, THREAD);

  it("the company's display name comes first, then the Slack workspace's name, then \"company\"", async () => {
    expect(await notice(company({}, { teamName: "Slack Workspace" }), { companyName: async () => "Acme Payments" })).toBe("Only Acme Payments members can start work here.");
    expect(await notice(company({}, { teamName: "Slack Workspace" }), { companyName: async () => undefined })).toBe("Only Slack Workspace members can start work here.");
    expect(await notice(company({}, { teamName: "Slack Workspace" }), { companyName: async () => { throw new Error("unreadable"); } })).toBe("Only Slack Workspace members can start work here.");
    expect(await notice(company({}, { teamName: "Slack Workspace" }), { companyName: async () => "" })).toBe("Only Slack Workspace members can start work here.");
    expect(await notice(company({}, { teamName: "Slack Workspace" }), { companyName: async () => "x".repeat(81) })).toBe("Only Slack Workspace members can start work here.");
    expect(await notice(company({}, { teamName: "Slack Workspace" }))).toBe("Only Slack Workspace members can start work here.");
    expect(await notice(company())).toBe("Only company members can start work here.");
  });

  it("is asked for the company the channel's team is bound to, and only after the thread's claim is won", async () => {
    const w = company();
    const asked: string[] = [];
    const companyName = async (id: string) => { asked.push(id); return "Acme Payments"; };
    expect(await notice(w, { companyName })).toContain("Acme Payments");
    expect(await notice(w, { companyName })).toBeUndefined();
    expect(asked).toEqual([TEST_COMPANY]);
  });

  it("escapes what Slack would read as markup", () => {
    expect(slackOutsiderWords("<!channel> & <@U1>")).toBe("Only &lt;!channel&gt; &amp; &lt;@U1&gt; members can start work here.");
    expect(slackOutsiderWords("Acme")).toBe("Only Acme members can start work here.");
    expect(slackOutsiderWords(undefined)).toBe("Only company members can start work here.");
  });

  it("the broker's half passes the reader on, and the ingress posts the company's name in the thread", async () => {
    const w = company();
    expect(await answerSlackOutsiderNotice({ workspaces: w.fake.workspaces, companyName: async () => "Acme Payments" }, { source: "agentx.slack-outsider-notice", teamId: TEAM, channelId: CHANNEL, threadTs: THREAD })).toEqual({ text: "Only Acme Payments members can start work here." });
    for (const which of ["legacy", "front"] as const) {
      const posting = company({}, { companyName: async () => "Acme Payments", teamName: "Slack Workspace" });
      await posting[which](signed({ ...mention({ user: OUTSIDER, user_team: OTHER }) }));
      expect(posting.posts.map((post) => post.text)).toEqual(["Only Acme Payments members can start work here."]);
    }
  });

  it("the broker's own handler reads the company record for the reply, and falls back to the workspace's name without one", async () => {
    await loadSlackBroker();
    const ask = async (withRecord: boolean) => {
      const fake = slackCompanyFake({ teams: [TEAM] });
      void fake.store.put({ item: { ...slackChannelBindingKeyFor(TEST_COMPANY, TEAM, CHANNEL), entityType: "SLACK_BINDING", teamId: TEAM, channelId: CHANNEL, projectName: "payments", updatedAt: AT, companyId: TEST_COMPANY } });
      void fake.store.put({ item: { pk: `ORG#${TEST_COMPANY}#SLACK_INSTALL`, sk: "WORKSPACE", entityType: "SLACK_COMPANY_WORKSPACE", teamId: TEAM, teamName: "Slack Workspace" } });
      const h = createBroker({ extra: { workspaces: fake.workspaces, developer: { signInTableName: "SignIn" } } });
      if (withRecord) h.db.set({ pk: `ORG#${TEST_COMPANY}#COMPANY`, sk: "META", entityType: "COMPANY", companyId: TEST_COMPANY, name: "Acme Payments", status: "active", createdAt: AT, createdBy: "operator" });
      return JSON.parse((await h.handler({ source: "agentx.slack-outsider-notice", teamId: TEAM, channelId: CHANNEL, threadTs: THREAD })).body) as { text?: string };
    };
    expect(await ask(true)).toMatchObject({ text: "Only Acme Payments members can start work here." });
    expect(await ask(false)).toMatchObject({ text: "Only Slack Workspace members can start work here." });
  });

  it("the company record's name is read from the sign-in table, or nothing when there is none or it does not read", async () => {
    const record = { pk: `ORG#${TEST_COMPANY}#COMPANY`, sk: "META", entityType: "COMPANY", companyId: TEST_COMPANY, name: "Acme Payments", status: "active", createdAt: AT, createdBy: "operator" };
    const reader = (item: unknown) => ({ documentClient: { send: async () => ({ Item: item }) }, signInTableName: "SignIn" });
    expect(await companyRecordName(reader(record), TEST_COMPANY)).toBe("Acme Payments");
    expect(await companyRecordName(reader(undefined), TEST_COMPANY)).toBeNull();
    await expect(companyRecordName(reader({ ...record, companyId: "org_bbbbbbbbbbbbbbbbbbbb" }), TEST_COMPANY)).rejects.toThrow();
    await expect(companyRecordName(reader({ ...record, name: "" }), TEST_COMPANY)).rejects.toThrow();
  });
});
