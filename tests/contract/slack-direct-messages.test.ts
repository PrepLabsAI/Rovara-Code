// Direct messages to Rovara (Slack's `message.im`), in the ingress front and the broker's hand-off: a message from a person mapped to a Rovara person is handed to the core, an unmapped person is answered in words, Rovara's own
// messages and every edit, deletion or other subtype are never read, and the broker's answer (the core's outcome, or the words when no task was chosen) is said back in the direct message. Every test here fails without the change:
// before it the ingress dropped every direct message (its channel id is not a C or G one) and the broker had no such event.
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createSlackAdapterFront } from "../../packages/broker/src/aws/slack-ingress.js";
import { parseDirectMessage, DIRECT_UNKNOWN_WORDS, type SlackDirectAnswer, type SlackDirectMessage } from "../../packages/broker/src/aws/slack-direct-front.js";
import { developerIdForSlackUser } from "../../packages/broker/src/aws/admin-actions.js";
import { isSlackDirectMessageEvent } from "../../packages/broker/src/aws/slack-broker-events.js";
import { coreDirectMessage, DIRECT_MESSAGES_UNAVAILABLE_WORDS } from "../../packages/broker/src/aws/slack-core-direct-message.js";
import { THREAD_INPUT_WORDS } from "../../packages/broker/src/aws/slack-thread-input-words.js";
import type { CoreTaskEntry } from "../../packages/broker/src/aws/engine-boundary.js";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa", B = "org_bbbbbbbbbbbbbbbbbbbb";
const TEAM = "T0AAAAAAA", OTHER = "T0BBBBBBB", USER = "U0SHARED00", DM = "D0DIRECT00";
const TS = "1700000000.000001", TS2 = "1700000001.000002";
const NOW = Date.parse("2026-11-15T12:00:00.000Z"), SECRET = "direct-message-signature";
const BOT = "U0ROVARABOT";
const native = developerIdForSlackUser(USER);

function signed(payload: unknown) {
  const body = JSON.stringify(payload);
  const timestamp = String(NOW / 1000);
  return { body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}` }, requestContext: { http: { method: "POST" } } };
}

function world() {
  const store = new MemoryDocumentStore();
  const members = new Map([[native, A]]);
  const workspaces = { store, getProject: async () => ({ companyId: A }), linkUrl: (code: string) => `https://example.test/review/link/${code}`,
    requireCompany: async (team: string): Promise<string> => { if (![TEAM, OTHER].includes(team)) throw Error("private-directory-cause"); return team === TEAM ? A : B; },
    tokenForEvent: async (team: string) => ({ companyId: team === TEAM ? A : B, token: slackTokens(team).bot }) };
  return { store, members, workspaces, companies: { companyOf: async (id: string) => members.get(id) } };
}

function front(options: { answer?: SlackDirectAnswer; handOff?: (message: SlackDirectMessage) => Promise<SlackDirectAnswer>; direct?: boolean } = {}) {
  const w = world();
  const handOff = vi.fn(options.handOff ?? (async () => options.answer ?? { outcome: "captured" as const, notice: "note_saved" as const }));
  const posted: Array<{ channel: string; threadTs?: string; text: string }> = [];
  const post = vi.fn(async (input: { channel: string; threadTs?: string; text: string }) => { posted.push(input); });
  const logs: string[] = [];
  const handler = createSlackAdapterFront({ ...w, secrets: async () => ({ signingSecret: SECRET }), now: () => NOW, isRovaraThread: async () => false, handOff: async () => undefined,
    ...(options.direct === false ? {} : { direct: { handOff, post } }), log: (event) => logs.push(event) });
  let n = 0;
  const send = (event: Record<string, unknown>, extra: Record<string, unknown> = {}) => handler(signed({ type: "event_callback", event_id: `EvDIRECT${++n}`, team_id: TEAM, api_app_id: "A0ROVARA", authorizations: [{ user_id: BOT, is_bot: true }],
    event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "also log the request id", ...event }, ...extra }));
  return { ...w, handOff, post, posted, logs, send, handler, signed };
}

describe("a direct message from a person mapped to a Rovara person", () => {
  it("is handed to the broker once, with the verified fields, and a saved message is said back in the direct message", async () => {
    const h = front();
    const answer = await h.send({});
    expect(answer.statusCode).toBe(200);
    expect(h.handOff).toHaveBeenCalledOnce();
    expect(h.handOff.mock.calls[0]![0]).toMatchObject({ teamId: TEAM, channelId: DM, userId: USER, messageTs: TS, text: "also log the request id" });
    expect(h.handOff.mock.calls[0]![0]).not.toHaveProperty("threadTs");
    expect(h.posted).toEqual([{ channel: DM, text: THREAD_INPUT_WORDS.note_saved }]);
  });

  it("keeps the thread of a reply in a thread, and answers in that thread", async () => {
    const h = front();
    await h.send({ ts: TS2, thread_ts: TS });
    expect(h.handOff.mock.calls[0]![0]).toMatchObject({ messageTs: TS2, threadTs: TS });
    expect(h.posted).toEqual([{ channel: DM, threadTs: TS, text: THREAD_INPUT_WORDS.note_saved }]);
  });

  it("says the broker's words when no task was chosen (and nothing about the message)", async () => {
    const words = "You have 2 tasks running, and I can't tell which one you mean.";
    const h = front({ answer: { outcome: "words", words } });
    await h.send({ text: "secret-looking text sk-abc" });
    expect(h.posted).toEqual([{ channel: DM, text: words }]);
    expect(JSON.stringify(h.posted)).not.toContain("sk-abc");
  });

  it("says nothing for a message that was already saved, and the refusal's words for a refusal", async () => {
    const repeated = front({ answer: { outcome: "duplicate" } });
    await repeated.send({});
    expect(repeated.posted).toEqual([]);
    const refused = front({ answer: { outcome: "refused", notice: "not_allowed" } });
    await refused.send({});
    expect(refused.posted).toEqual([{ channel: DM, text: THREAD_INPUT_WORDS.not_allowed }]);
  });

  it("is handled once however many times Slack sends the event, and handled again when the broker did not take it", async () => {
    const h = front();
    const event = h.signed({ type: "event_callback", event_id: "EvSAME00001", team_id: TEAM, event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "hi" } });
    await h.handler(event);
    await h.handler(event);
    expect(h.handOff).toHaveBeenCalledOnce();
    expect(h.posted).toHaveLength(1);
    let fail = true;
    const retried = front({ handOff: async () => { if (fail) throw new Error("broker down"); return { outcome: "captured", notice: "note_saved" }; } });
    const again = retried.signed({ type: "event_callback", event_id: "EvRETRY0001", team_id: TEAM, event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "hi" } });
    expect((await retried.handler(again)).statusCode).toBe(500);
    fail = false;
    expect((await retried.handler(again)).statusCode).toBe(200);
    expect(retried.handOff).toHaveBeenCalledTimes(2);
    expect(retried.posted).toHaveLength(1);
  });
});

describe("a direct message from a Slack account no Rovara person is mapped to", () => {
  it("is answered in words (a link to sign in, or the plain sentence once a link was given), never in silence, and nothing is handed on", async () => {
    const h = front();
    h.members.clear();
    expect((await h.send({})).statusCode).toBe(200);
    expect(h.handOff).not.toHaveBeenCalled();
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]!.text).toContain("link your account: Open in Rovara");
    // The link notice is given once an interval; the next message still gets words.
    await h.send({ ts: TS2 });
    expect(h.posted).toHaveLength(2);
    expect(h.posted[1]!.text).toBe(DIRECT_UNKNOWN_WORDS);
    expect(h.handOff).not.toHaveBeenCalled();
  });

  it("is told nothing when it comes from another Slack workspace's person, and is not looked up", async () => {
    const h = front();
    await h.send({ user_team: OTHER, team: OTHER });
    expect(h.handOff).not.toHaveBeenCalled();
    expect(h.posted).toEqual([]);
  });
});

describe("Rovara's own messages and every message that is not a person typing are never read", () => {
  const ignored = async (event: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const h = front();
    expect((await h.send(event, extra)).statusCode).toBe(200);
    expect(h.handOff).not.toHaveBeenCalled();
    expect(h.posted).toEqual([]);
  };
  it("ignores the bot loop: Rovara's own bot user, its own app and any post made through an app", async () => {
    await ignored({ user: BOT });
    await ignored({ bot_id: "B0ROVARA", app_id: "A0ROVARA" });
    await ignored({ user: "U0OTHERAPP", bot_profile: { app_id: "A0ROVARA" } });
    await ignored({ app_id: "A0OTHERAPP" });
    await ignored({ bot_id: null });
    await ignored({ user: "USLACKBOT" });
  });
  it("ignores edits, deletions and every other subtype, including a file post and a bot message", async () => {
    for (const subtype of ["message_changed", "message_deleted", "bot_message", "file_share", "thread_broadcast", "channel_join", "me_message"]) await ignored({ subtype });
  });
  it("ignores an empty message, a malformed event and a message from another workspace", async () => {
    await ignored({ text: "   " });
    await ignored({ ts: "not-a-time" });
    await ignored({ user: "bad" });
    await ignored({ user_team: OTHER });
  });
  it("is refused before anything is read when the signature is wrong, missing or stale: the same check as the channel path", async () => {
    const h = front();
    const event = { type: "event_callback", event_id: "EvSIGNED1", team_id: TEAM, api_app_id: "A0ROVARA", authorizations: [{ user_id: BOT, is_bot: true }],
      event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "also log the request id" } };
    const good = h.signed(event);
    const stale = String(NOW / 1000 - 60 * 6);
    const staleSigned = { ...good, headers: { "x-slack-request-timestamp": stale, "x-slack-signature": `v0=${createHmac("sha256", SECRET).update(`v0:${stale}:${good.body}`).digest("hex")}` } };
    const forged = { ...good, headers: { ...good.headers, "x-slack-signature": `v0=${createHmac("sha256", "not-the-secret").update(`v0:${good.headers["x-slack-request-timestamp"]}:${good.body}`).digest("hex")}` } };
    const tampered = { ...good, body: good.body.replace("also log", "also drop") };
    const unsigned = { ...good, headers: {} };
    for (const request of [forged, tampered, staleSigned, unsigned]) expect((await h.handler(request as never)).statusCode).toBe(401);
    expect(h.handOff).not.toHaveBeenCalled();
    expect(h.posted).toEqual([]);
    // The same event signed right is read: nothing above claimed it (a claim would make this a repeat, never handed on).
    expect((await h.handler(good as never)).statusCode).toBe(200);
    expect(h.handOff).toHaveBeenCalledOnce();
  });
  it("ignores a direct message when the deployment has no hand-off (nothing is read, as before)", async () => {
    const h = front({ direct: false });
    expect((await h.send({})).statusCode).toBe(200);
    expect(h.handOff).not.toHaveBeenCalled();
    expect(h.posted).toEqual([]);
  });
  it("leaves a channel message to the channel path: a direct message event is not read as one", () => {
    expect(parseDirectMessage({ team_id: TEAM, event_id: "Ev1", event: { type: "message", channel: "C0SHARED00", channel_type: "channel", user: USER, ts: TS, text: "x" } })).toBeUndefined();
    expect(parseDirectMessage({ team_id: TEAM, event_id: "Ev1", event: { type: "app_mention", channel: DM, user: USER, ts: TS, text: "x" } })).toBeUndefined();
  });
});

describe("the broker's direct message event and the core's answer", () => {
  const event = { source: "agentx.slack-ingress", action: "direct-message", teamId: TEAM, channelId: DM, userId: USER, eventId: "EvBROKER001", messageTs: TS, text: "hello" };
  it("is read only from the ingress, for a direct message channel, with a person and a time", () => {
    expect(isSlackDirectMessageEvent(event)).toBe(true);
    expect(isSlackDirectMessageEvent({ ...event, threadTs: TS2 })).toBe(true);
    for (const bad of [{ channelId: "C0SHARED00" }, { source: "agentx.other" }, { requestContext: {} }, { text: "  " }, { messageTs: "x" }, { userId: "x" }, { threadTs: "x" }, { text: "x".repeat(40_001) }]) expect(isSlackDirectMessageEvent({ ...event, ...bad })).toBe(false);
  });

  const input = (extra: Record<string, unknown> = {}) => ({ teamId: TEAM, channelId: DM, userId: USER, messageTs: TS, text: "hello", companyOf: async () => A as string | undefined, caller: async () => ({ developerId: "p1", sessionId: "s", name: "Ada" }), ...extra });
  it("asks the core as the linked person, with a top-level message as its own thread and a reply in its thread", async () => {
    const calls: Array<{ inThread: boolean; thread: string }> = [];
    const entry = { directMessage: async (_caller, message) => { calls.push({ inThread: message.inThread, thread: message.conversation.thread }); return { outcome: "task", result: { outcome: "captured", notice: "note_saved" } }; } } as CoreTaskEntry;
    expect(await coreDirectMessage(entry, input())).toEqual({ outcome: "captured", notice: "note_saved" });
    await coreDirectMessage(entry, input({ threadTs: TS2, messageTs: "1700000002.000003" }));
    // Slack's thread parent carries its own time as `thread_ts`: that is not a reply.
    await coreDirectMessage(entry, input({ threadTs: TS }));
    expect(calls).toEqual([{ inThread: false, thread: TS }, { inThread: true, thread: TS2 }, { inThread: false, thread: TS }]);
  });
  it("passes the core's words on, refuses an unmapped caller or a workspace with no company, and says so when the deployment takes no direct message", async () => {
    const words = { outcome: "words", words: "Which task?" } as const;
    expect(await coreDirectMessage({ directMessage: async () => words } as unknown as CoreTaskEntry, input())).toEqual(words);
    const asked = vi.fn(async () => words);
    const entry = { directMessage: asked } as unknown as CoreTaskEntry;
    expect(await coreDirectMessage(entry, input({ caller: async () => { throw new Error("not linked"); } }))).toEqual({ outcome: "refused", notice: "not_allowed" });
    expect(await coreDirectMessage(entry, input({ companyOf: async () => undefined }))).toEqual({ outcome: "refused", notice: "not_allowed" });
    expect(await coreDirectMessage(entry, input({ companyOf: async () => { throw new Error("x"); } }))).toEqual({ outcome: "refused", notice: "not_allowed" });
    expect(asked).not.toHaveBeenCalled();
    expect(await coreDirectMessage({} as CoreTaskEntry, input())).toEqual({ outcome: "words", words: DIRECT_MESSAGES_UNAVAILABLE_WORDS });
    expect(await coreDirectMessage(undefined, input())).toEqual({ outcome: "words", words: DIRECT_MESSAGES_UNAVAILABLE_WORDS });
  });
});
