// Direct messages to Rovara (Slack's `message.im`), in the ingress front and the broker's hand-off: a message from a person mapped to a Rovara person is handed to the core, an unmapped person is answered in words, Rovara's own
// messages and every edit, deletion or other subtype are never read, and the broker's answer (the core's outcome, or the words when no task was chosen) is said back in the direct message. Every test here fails without the change:
// before it the ingress dropped every direct message (its channel id is not a C or G one) and the broker had no such event.
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createSlackAdapterFront } from "../../packages/broker/src/aws/slack-ingress.js";
import { parseDirectMessage, DIRECT_FAILURE_WORDS, DIRECT_UNKNOWN_WORDS, type SlackDirectAnswer, type SlackDirectMessage } from "../../packages/broker/src/aws/slack-direct-front.js";
import { developerIdForSlackUser } from "../../packages/broker/src/aws/admin-actions.js";
import { isSlackDirectMessageEvent } from "../../packages/broker/src/aws/slack-broker-events.js";
import { slackRequestWorkspace } from "../../packages/broker/src/aws/slack-person.js";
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
    // The failed first try said sorry once; the handled retry said the saved words.
    expect(retried.posted).toEqual([{ channel: DM, text: DIRECT_FAILURE_WORDS }, { channel: DM, text: THREAD_INPUT_WORDS.note_saved }]);
  });
});

describe("a direct message Rovara could not handle", () => {
  const FAILURE = "Sorry, I couldn't handle that message. Please try again in a minute.";
  function same(store: MemoryDocumentStore, nowMs: number, handOff: (message: SlackDirectMessage) => Promise<SlackDirectAnswer>) {
    const w = world();
    const posted: string[] = [];
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const spy = vi.fn(handOff);
    const handler = createSlackAdapterFront({ ...w, workspaces: { ...w.workspaces, store }, secrets: async () => ({ signingSecret: SECRET }), now: () => nowMs, isRovaraThread: async () => false, handOff: async () => undefined,
      direct: { handOff: spy, post: async (input) => { posted.push(input.text); } }, log: (event, fields) => logs.push({ event, fields }) });
    const timestamp = String(Math.floor(nowMs / 1000));
    const body = JSON.stringify({ type: "event_callback", event_id: "EvFAIL00001", team_id: TEAM, event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "words not for the log or the reply" } });
    const send = () => handler({ body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}` }, requestContext: { http: { method: "POST" } } });
    return { handOff: spy, posted, logs, send };
  }
  const down = async (): Promise<SlackDirectAnswer> => { throw new Error("broker down with private words"); };

  it("says so in the direct message, in plain words, and still answers Slack with a 500 so it retries", async () => {
    const first = same(new MemoryDocumentStore(), NOW, down);
    expect((await first.send()).statusCode).toBe(500);
    expect(first.posted).toEqual([FAILURE]);
    expect(DIRECT_FAILURE_WORDS).toBe(FAILURE);
    expect(JSON.stringify([first.posted, first.logs])).not.toContain("words not for the log");
    expect(JSON.stringify(first.logs)).not.toContain("private words");
  });

  it("never says it twice for the same event, however often Slack retries it and it fails again", async () => {
    const store = new MemoryDocumentStore();
    const posted: string[] = [];
    for (const at of [0, 60_000, 360_000]) {
      const retry = same(store, NOW + at, down);
      expect((await retry.send()).statusCode).toBe(500);
      posted.push(...retry.posted);
    }
    expect(posted).toEqual([FAILURE]);
  });

  it("says nothing while the first delivery is still with the broker (a claim pending is a 500 for Slack to retry), and nothing once the event is handled", async () => {
    const store = new MemoryDocumentStore();
    let finish!: (answer: SlackDirectAnswer) => void;
    const first = same(store, NOW, () => new Promise<SlackDirectAnswer>((resolve) => { finish = resolve; }));
    const running = first.send();
    await vi.waitFor(() => expect(first.handOff).toHaveBeenCalledOnce());
    const retry = same(store, NOW + 3_000, async () => ({ outcome: "captured", notice: "note_saved" }));
    expect((await retry.send()).statusCode).toBe(500);
    expect(retry.handOff).not.toHaveBeenCalled();
    expect(retry.posted).toEqual([]);
    finish({ outcome: "captured", notice: "note_saved" });
    expect((await running).statusCode).toBe(200);
    const repeat = same(store, NOW + 60_000, down);
    expect((await repeat.send()).statusCode).toBe(200);
    expect(repeat.posted).toEqual([]);
    expect(first.posted).toEqual([THREAD_INPUT_WORDS.note_saved]);
  });

  describe("when the person cannot be checked", () => {
    /** The same event against a shared store, where the person check fails when `checking` is false (the company lookup is down) and the hand-off is the given one. */
    function checked(store: MemoryDocumentStore, nowMs: number, checking: boolean, handOff: (message: SlackDirectMessage) => Promise<SlackDirectAnswer>) {
      const w = world();
      const posted: string[] = [];
      const spy = vi.fn(handOff);
      // The person check asks for the team's company again, inside the verified workspace's context (after the front's own first read); it is that read that fails.
      const requireCompany = async (team: string): Promise<string> => { if (!checking && slackRequestWorkspace.getStore() !== undefined) throw new Error("directory down with private words"); return await w.workspaces.requireCompany(team); };
      const handler = createSlackAdapterFront({ ...w, workspaces: { ...w.workspaces, requireCompany, store }, secrets: async () => ({ signingSecret: SECRET }), now: () => nowMs, isRovaraThread: async () => false, handOff: async () => undefined,
        direct: { handOff: spy, post: async (input) => { posted.push(input.text); } }, log: () => undefined });
      const timestamp = String(Math.floor(nowMs / 1000));
      const body = JSON.stringify({ type: "event_callback", event_id: "EvCHECK0001", team_id: TEAM, event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "words" } });
      const send = () => handler({ body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}` }, requestContext: { http: { method: "POST" } } });
      return { handOff: spy, posted, send };
    }
    const handled = async (): Promise<SlackDirectAnswer> => ({ outcome: "captured", notice: "note_saved" });

    it("says so once for the event, however often Slack delivers it again, and gives the claim back", async () => {
      const store = new MemoryDocumentStore();
      const posted: string[] = [];
      for (const at of [0, 60_000, 360_000]) {
        const retry = checked(store, NOW + at, false, handled);
        expect((await retry.send()).statusCode).toBe(200);
        posted.push(...retry.posted);
      }
      expect(posted).toEqual([FAILURE]);
      const later = checked(store, NOW + 400_000, true, handled);
      expect((await later.send()).statusCode).toBe(200);
      expect(later.handOff).toHaveBeenCalledOnce();
    });

    it("says nothing while the first delivery is still with the broker (a 500 for Slack to retry), and nothing once the event is handled", async () => {
      const store = new MemoryDocumentStore();
      let finish!: (answer: SlackDirectAnswer) => void;
      const first = checked(store, NOW, true, () => new Promise<SlackDirectAnswer>((resolve) => { finish = resolve; }));
      const running = first.send();
      await vi.waitFor(() => expect(first.handOff).toHaveBeenCalledOnce());
      const pending = checked(store, NOW + 3_000, false, handled);
      expect((await pending.send()).statusCode).toBe(500);
      expect(pending.posted).toEqual([]);
      finish({ outcome: "captured", notice: "note_saved" });
      expect((await running).statusCode).toBe(200);
      const done = checked(store, NOW + 60_000, false, handled);
      expect((await done.send()).statusCode).toBe(200);
      expect(done.posted).toEqual([]);
    });
  });

  it("writes only inside the event's own claim partition (a marker, sort key REPLY), and says nothing when the marker cannot be written", async () => {
    const inner = new MemoryDocumentStore();
    const writes: Array<{ pk: string; sk: string }> = [];
    let refuse = false;
    const store = new Proxy(inner, { get(target, field) {
      const value = (target as unknown as Record<PropertyKey, unknown>)[field];
      if (field === "put") return async (request: { item: { pk: string; sk: string } }) => {
        writes.push({ pk: request.item.pk, sk: request.item.sk });
        if (refuse && request.item.sk === "REPLY") throw new Error("the put failed: AccessDeniedException");
        return (value as (r: unknown) => Promise<unknown>).call(target, request);
      };
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    } });
    const first = same(store, NOW, down);
    await first.send();
    expect(first.posted).toEqual([FAILURE]);
    expect(writes.every(({ pk }) => pk === `ORG#${A}#CHANNEL_CLAIM#slack/DIRECT_EVENT#EvFAIL00001`)).toBe(true);
    expect(writes.some(({ sk }) => sk === "REPLY")).toBe(true);
    refuse = true;
    const other = same(new Proxy(new MemoryDocumentStore(), { get(target, field) {
      const value = (target as unknown as Record<PropertyKey, unknown>)[field];
      if (field === "put") return async (request: { item: { sk: string } }) => { if (request.item.sk === "REPLY") throw new Error("the put failed: AccessDeniedException"); return (value as (r: unknown) => Promise<unknown>).call(target, request); };
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    } }), NOW, down);
    expect((await other.send()).statusCode).toBe(500);
    expect(other.posted).toEqual([]);
    expect(other.logs.map(({ event }) => event)).toContain("direct.failure_marker_failed");
  });
});

describe("a direct message whose first delivery has not finished (Slack retries after three seconds)", () => {
  /** A front on one store at a given clock, so a retry can come later than the first delivery. */
  function at(store: MemoryDocumentStore, nowMs: number, handOff: (message: SlackDirectMessage) => Promise<SlackDirectAnswer>) {
    const w = world();
    const posted: string[] = [];
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const spy = vi.fn(handOff);
    const handler = createSlackAdapterFront({ ...w, workspaces: { ...w.workspaces, store }, secrets: async () => ({ signingSecret: SECRET }), now: () => nowMs, isRovaraThread: async () => false, handOff: async () => undefined,
      direct: { handOff: spy, post: async (input) => { posted.push(input.text); } }, log: (event, fields) => logs.push({ event, fields }) });
    const timestamp = String(Math.floor(nowMs / 1000));
    const body = JSON.stringify({ type: "event_callback", event_id: "EvSLOW00001", team_id: TEAM, event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "words not for the log" } });
    const send = () => handler({ body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}` }, requestContext: { http: { method: "POST" } } });
    return { handOff: spy, posted, logs, send };
  }

  it("answers Slack's retry with a 500 while the first is still with the broker, so a first delivery that then fails is not lost", async () => {
    const store = new MemoryDocumentStore();
    let fail!: (error: Error) => void;
    const first = at(store, NOW, () => new Promise<SlackDirectAnswer>((_resolve, reject) => { fail = reject; }));
    const running = first.send();
    await vi.waitFor(() => expect(first.handOff).toHaveBeenCalledOnce());
    const retry = at(store, NOW + 3_000, async () => ({ outcome: "captured", notice: "note_saved" }));
    // Not a repeat yet: a 200 here would end Slack's retries while the first delivery can still fail.
    expect((await retry.send()).statusCode).toBe(500);
    expect(retry.handOff).not.toHaveBeenCalled();
    expect(retry.logs.map(({ event }) => event)).toContain("direct.claim_in_flight");
    fail(new Error("broker down"));
    expect((await running).statusCode).toBe(500);
    const later = at(store, NOW + 60_000, async () => ({ outcome: "captured", notice: "note_saved" }));
    expect((await later.send()).statusCode).toBe(200);
    expect(later.handOff).toHaveBeenCalledOnce();
    expect(later.posted).toEqual([THREAD_INPUT_WORDS.note_saved]);
    expect(JSON.stringify([first.logs, retry.logs, later.logs])).not.toContain("words not for the log");
  });

  it("lets a claim lapse within a minute when the Slack Lambda stopped mid-delivery (its timeout), so Slack's next retry is handled", async () => {
    const store = new MemoryDocumentStore();
    const stopped = at(store, NOW, () => new Promise<SlackDirectAnswer>(() => undefined));
    void stopped.send();
    await vi.waitFor(() => expect(stopped.handOff).toHaveBeenCalledOnce());
    const retry = at(store, NOW + 60_000, async () => ({ outcome: "duplicate" }));
    expect((await retry.send()).statusCode).toBe(200);
    expect(retry.handOff).toHaveBeenCalledOnce();
  });

  it("keeps a handled message a repeat for every later retry (Slack's one- and five-minute retries)", async () => {
    const store = new MemoryDocumentStore();
    const first = at(store, NOW, async () => ({ outcome: "captured", notice: "note_saved" }));
    expect((await first.send()).statusCode).toBe(200);
    for (const later of [3_000, 60_000, 300_000]) {
      const retry = at(store, NOW + later, async () => ({ outcome: "captured", notice: "note_saved" }));
      expect((await retry.send()).statusCode, String(later)).toBe(200);
      expect(retry.handOff, String(later)).not.toHaveBeenCalled();
      expect(retry.posted, String(later)).toEqual([]);
    }
  });

  it("keeps an unmapped person's answered message a repeat too (said once)", async () => {
    const store = new MemoryDocumentStore();
    // An unmapped person: no member row in this world's companies.
    const unmapped = (nowMs: number) => {
      const posted: string[] = [];
      const world2 = world();
      world2.members.clear();
      const handler = createSlackAdapterFront({ ...world2, workspaces: { ...world2.workspaces, store }, secrets: async () => ({ signingSecret: SECRET }), now: () => nowMs, isRovaraThread: async () => false, handOff: async () => undefined,
        direct: { handOff: async () => ({ outcome: "captured" }), post: async (input) => { posted.push(input.text); } } });
      const timestamp = String(Math.floor(nowMs / 1000));
      const body = JSON.stringify({ type: "event_callback", event_id: "EvUNMAPPED1", team_id: TEAM, event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "hi" } });
      return { posted, send: () => handler({ body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}` }, requestContext: { http: { method: "POST" } } }) };
    };
    const once = unmapped(NOW);
    expect((await once.send()).statusCode).toBe(200);
    expect(once.posted).toHaveLength(1);
    const retry = unmapped(NOW + 60_000);
    expect((await retry.send()).statusCode).toBe(200);
    expect(retry.posted).toEqual([]);
  });
});

describe("a direct message from a Slack account no Rovara person is mapped to", () => {
  it("is answered in words (a link to sign in, or the plain sentence once a link was given), never in silence, and nothing is handed on", async () => {
    const h = front();
    h.members.clear();
    expect((await h.send({})).statusCode).toBe(200);
    expect(h.handOff).not.toHaveBeenCalled();
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]!.text).toContain("link your Slack account to your Rovara account: <https://example.test/review/link/");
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
