// B6 (Slack duplicate events): the adapter front hands on one Slack message once, by its identity (team, channel, ts), not by what its text says.
// Slack sends a thread reply that mentions the bot as an app_mention AND as a plain message (two event ids), in either order, and retries either.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { InboundMessage } from "../../packages/contracts/src/index.js";
import { createSlackAdapterFront } from "../../packages/broker/src/aws/slack-ingress.js";
import { inMemorySlackMessageClaims, slackMessageClaims, type SlackMessageClaims } from "../../packages/broker/src/aws/slack-message-claims.js";
import { slackCompanyFake, TEST_COMPANY } from "../support/slack-company-fake.js";

const NOW = Date.parse("2026-12-16T10:00:00.000Z");
const SIGNING = "slack-signing-secret";
const TEAM = "T0123456789";
const CHANNEL = "C0123456789";
const OTHER_CHANNEL = "C0999999999";
const THREAD = "1695500000.000001";
const BOT = "U0AGENTX01";
const PERSON = "U0123456789";
const binding = (channelId: string) => ({ teamId: TEAM, channelId, projectName: "web", updatedAt: "2026-11-01T00:00:00.000Z", companyId: TEST_COMPANY });

let eventNumber = 0;
/** A signed Slack Events API request; every call is a new Slack event id unless one is given (a retry repeats it). */
function slackEvent(event: Record<string, unknown>, options: { eventId?: string; retryNum?: string } = {}) {
  const body = JSON.stringify({ type: "event_callback", team_id: TEAM, api_app_id: "A0AGENTX", event_id: options.eventId ?? `Ev${(eventNumber += 1)}`, authorizations: [{ user_id: BOT, is_bot: true }], event });
  const timestamp = String(Math.floor(NOW / 1000));
  const signature = `v0=${createHmac("sha256", SIGNING).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return { rawPath: "/v1/slack/events", body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": signature, ...(options.retryNum === undefined ? {} : { "x-slack-retry-num": options.retryNum }) } };
}
const reply = (type: "message" | "app_mention", fields: Record<string, unknown> = {}) =>
  ({ type, channel: CHANNEL, user: PERSON, text: `<@${BOT}> 1. a`, ts: "1695500000.000011", thread_ts: THREAD, ...fields });

function front(options: { claims?: SlackMessageClaims; handOff?: (message: InboundMessage) => Promise<void> } = {}) {
  const handedOff: InboundMessage[] = [];
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const waits: Array<() => void> = [];
  let sleeps = 0;
  const handler = createSlackAdapterFront({
    ...slackCompanyFake({ teams: [TEAM] }),
    secrets: async () => ({ signingSecret: SIGNING }),
    getBinding: async (_team, channelId) => binding(channelId),
    isRovaraThread: async (where) => where.threadTs === THREAD,
    ...(options.claims === undefined ? {} : { messageClaims: options.claims }),
    // A plain copy's wait ends when the test says so, so the order of arrival is the test's.
    sleep: () => { sleeps += 1; return new Promise<void>((resolve) => { waits.push(resolve); }); },
    handOff: options.handOff ?? (async (message) => { handedOff.push(message); }),
    now: () => NOW,
    log: (event, fields) => { logs.push({ event, fields: fields ?? {} }); },
  });
  const endWaits = () => { for (const wake of waits.splice(0)) wake(); };
  return { handler, handedOff, logs, endWaits, sleeps: () => sleeps };
}
type Front = ReturnType<typeof front>;
const waitingPlain = async (world: Front) => { while (world.sleeps() === 0) await new Promise((resolve) => { setTimeout(resolve, 0); }); };
const summary = (handedOff: InboundMessage[]) => handedOff.map((message) => `${message.messageId}:${message.addressed === false ? "plain" : "mention"}:${message.text}`);

describe("one Slack message is handed on once, by its identity", () => {
  const ts = "1695500000.000011";
  const both = `${ts}:mention:1. a`;

  const table: Array<{ name: string; run: (world: Front) => Promise<void>; expected: string[] }> = [
    { name: "app_mention first, then its plain copy", expected: [both], run: async (world) => {
      await world.handler(slackEvent(reply("app_mention")));
      await world.handler(slackEvent(reply("message")));
      world.endWaits();
    } },
    { name: "plain copy first, then the app_mention (the plain copy waits and yields: the app_mention is preferred)", expected: [both], run: async (world) => {
      const plain = world.handler(slackEvent(reply("message")));
      await waitingPlain(world);
      await world.handler(slackEvent(reply("app_mention")));
      world.endWaits();
      expect((await plain).statusCode).toBe(200);
    } },
    { name: "only the app_mention arrives", expected: [both], run: async (world) => { await world.handler(slackEvent(reply("app_mention"))); } },
    { name: "only the plain copy arrives: handed on after its wait, as the mention it is, so nothing is lost and it is not answered as a plain reply", expected: [both], run: async (world) => {
      const plain = world.handler(slackEvent(reply("message")));
      await waitingPlain(world);
      world.endWaits();
      expect((await plain).statusCode).toBe(200);
    } },
    { name: "the app_mention comes after the plain copy's wait (a cold start of its copy): handed on once, as a mention", expected: [both], run: async (world) => {
      const plain = world.handler(slackEvent(reply("message")));
      await waitingPlain(world);
      world.endWaits();
      expect((await plain).statusCode).toBe(200);
      expect((await world.handler(slackEvent(reply("app_mention")))).statusCode).toBe(200);
    } },
    { name: "Slack retries the app_mention (same event id, X-Slack-Retry-Num)", expected: [both], run: async (world) => {
      await world.handler(slackEvent(reply("app_mention"), { eventId: "EvRetry1" }));
      await world.handler(slackEvent(reply("app_mention"), { eventId: "EvRetry1", retryNum: "1" }));
      await world.handler(slackEvent(reply("app_mention"), { eventId: "EvRetry1", retryNum: "2" }));
    } },
    { name: "Slack retries the plain copy of a message already handed on as its app_mention", expected: [both], run: async (world) => {
      await world.handler(slackEvent(reply("app_mention")));
      await world.handler(slackEvent(reply("message"), { eventId: "EvRetry2" }));
      await world.handler(slackEvent(reply("message"), { eventId: "EvRetry2", retryNum: "1" }));
      world.endWaits();
    } },
    { name: "a retry of a plain reply that does not name the bot", expected: [`${ts}:plain:looks good`], run: async (world) => {
      await world.handler(slackEvent(reply("message", { text: "looks good" }), { eventId: "EvRetry3" }));
      await world.handler(slackEvent(reply("message", { text: "looks good" }), { eventId: "EvRetry3", retryNum: "1" }));
      expect(world.sleeps()).toBe(0);
    } },
    { name: "two different messages with the same text are both handed on", expected: [both, "1695500000.000012:mention:1. a", "1695500000.000013:plain:ok", "1695500000.000014:plain:ok"], run: async (world) => {
      await world.handler(slackEvent(reply("app_mention")));
      await world.handler(slackEvent(reply("app_mention", { ts: "1695500000.000012" })));
      await world.handler(slackEvent(reply("message", { text: "ok", ts: "1695500000.000013" })));
      await world.handler(slackEvent(reply("message", { text: "ok", ts: "1695500000.000014" })));
    } },
    { name: "an edited message is not read, and does not take the message's turn", expected: [both], run: async (world) => {
      await world.handler(slackEvent({ type: "message", subtype: "message_changed", channel: CHANNEL, message: { user: PERSON, text: "edited", ts, thread_ts: THREAD } }));
      await world.handler(slackEvent(reply("app_mention")));
      await world.handler(slackEvent(reply("message", { subtype: "message_changed" })));
      world.endWaits();
    } },
    { name: "the same ts in another channel is another message", expected: [both, `${ts}:mention:1. a`], run: async (world) => {
      await world.handler(slackEvent(reply("app_mention")));
      await world.handler(slackEvent(reply("app_mention", { channel: OTHER_CHANNEL })));
    } },
    { name: "a thread broadcast keeps its handling and is handed on once", expected: [`${ts}:plain:also here`], run: async (world) => {
      const event = reply("message", { subtype: "thread_broadcast", text: "also here" });
      await world.handler(slackEvent(event, { eventId: "EvBroadcast" }));
      await world.handler(slackEvent(event, { eventId: "EvBroadcast", retryNum: "1" }));
    } },
  ];

  for (const row of table) {
    it(row.name, async () => {
      const world = front();
      await row.run(world);
      expect(summary(world.handedOff)).toEqual(row.expected);
    });
  }

  it("a plain copy whose run died during its wait is taken over after 60 s, so Lambda's retry of it is not lost", async () => {
    const claims = inMemorySlackMessageClaims();
    const key = { teamId: TEAM, channelId: CHANNEL, messageTs: ts };
    expect(await claims.claim(key, "plain", true, 1_000)).toBe("held");
    // The run died in its wait: nothing settles. Its retry within the minute is a duplicate (the wait may still be running), after it the message is taken.
    expect(await claims.claim(key, "plain", true, 1_030)).toBe("duplicate");
    expect(await claims.claim(key, "plain", true, 1_060)).toBe("held");
    expect(await claims.settle(key)).toBe(true);
    expect(await claims.claim(key, "mention", false, 1_200)).toBe("duplicate");
  });

  it("logs a repeated copy as a duplicate with the retry number, never its text", async () => {
    const world = front();
    await world.handler(slackEvent(reply("app_mention"), { eventId: "EvLog" }));
    await world.handler(slackEvent(reply("app_mention"), { eventId: "EvLog", retryNum: "1" }));
    const duplicate = world.logs.find((entry) => entry.fields.reason === "duplicate_message");
    expect(duplicate?.fields).toEqual({ reason: "duplicate_message", eventId: "EvLog", copy: "mention", retryNum: "1" });
    expect(JSON.stringify(world.logs)).not.toContain("1. a");
  });

  it("applies the speaker and thread refusals first: a refused copy claims nothing", async () => {
    const calls: string[] = [];
    const base = inMemorySlackMessageClaims();
    const claims: SlackMessageClaims = { claim: (...args) => { calls.push("claim"); return base.claim(...args); }, settle: (key) => base.settle(key), release: (...args) => base.release(...args) };
    const world = front({ claims });
    // Another workspace's speaker; a plain reply in a thread Rovara never posted in.
    await world.handler(slackEvent(reply("app_mention", { user_team: "T0OTHER0001" })));
    await world.handler(slackEvent(reply("message", { thread_ts: "1695500000.000777", ts: "1695500000.000778" })));
    expect(calls).toEqual([]);
    expect(world.handedOff).toEqual([]);
    expect(world.logs.map((entry) => entry.fields.reason)).toContain("not_rovara_thread");
  });

  it("frees the message when the hand-off fails, so Slack's retry is handled as new", async () => {
    let fail = true;
    const handedOff: InboundMessage[] = [];
    const world = front({ handOff: async (message) => { if (fail) throw new Error("lambda throttled"); handedOff.push(message); } });
    expect((await world.handler(slackEvent(reply("app_mention"), { eventId: "EvFail" }))).statusCode).toBe(500);
    fail = false;
    expect((await world.handler(slackEvent(reply("app_mention"), { eventId: "EvFail", retryNum: "1" }))).statusCode).toBe(200);
    expect(handedOff).toHaveLength(1);
  });

  it("answers 500 and hands nothing on when the claim cannot be made", async () => {
    const claims: SlackMessageClaims = { claim: async () => { throw Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" }); }, settle: async () => true, release: async () => undefined };
    const world = front({ claims });
    expect((await world.handler(slackEvent(reply("app_mention")))).statusCode).toBe(500);
    expect(world.handedOff).toEqual([]);
    expect(world.logs.map((entry) => entry.event)).toContain("adapter.message_claim_failed");
  });
});

describe("the record in the threads table", () => {
  const key = { teamId: TEAM, channelId: CHANNEL, messageTs: "1695500000.000011" };
  function table(failing: Set<string> = new Set()) {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    const documentClient = {
      async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
        sent.push({ name: command.constructor.name, input: command.input });
        if (failing.has(command.constructor.name)) throw Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });
        return {};
      },
    };
    return { claims: slackMessageClaims(documentClient, "threads"), sent };
  }

  it("is one conditional put under team, channel and ts, with nothing of the text in it", async () => {
    const { claims, sent } = table();
    expect(await claims.claim(key, "mention", false, 1_000)).toBe("won");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ name: "PutCommand", input: { TableName: "threads", Item: { pk: `SLACKMSG#${TEAM}#${CHANNEL}#1695500000.000011`, sk: "META", claimState: "mention" } } });
    expect(sent[0]?.input.ConditionExpression).toContain("attribute_not_exists(pk)");
    expect((sent[0]?.input.Item as { expiresAt: number }).expiresAt).toBeGreaterThan(1_000);
  });

  it("lets the app_mention take a waiting plain copy's message, and a plain copy take nothing", async () => {
    const taken = table(new Set(["PutCommand"]));
    expect(await taken.claims.claim(key, "mention", false, 1_000)).toBe("won");
    expect(taken.sent.map((entry) => entry.name)).toEqual(["PutCommand", "UpdateCommand"]);
    const refusedTake = table(new Set(["PutCommand", "UpdateCommand"]));
    expect(await refusedTake.claims.claim(key, "mention", false, 1_000)).toBe("duplicate");
    const plain = table(new Set(["PutCommand"]));
    expect(await plain.claims.claim(key, "plain", true, 1_000)).toBe("duplicate");
    expect(plain.sent.map((entry) => entry.name)).toEqual(["PutCommand"]);
  });

  it("a plain copy that may have a twin is held, settles only while it still has the message, and a failed hand-off frees only the copy's own record", async () => {
    const held = table();
    expect(await held.claims.claim(key, "plain", true, 1_000)).toBe("held");
    expect(held.sent[0]?.input.Item).toMatchObject({ claimState: "holding" });
    expect(await held.claims.settle(key)).toBe(true);
    expect(await table(new Set(["UpdateCommand"])).claims.settle(key)).toBe(false);
    const freed = table(new Set(["DeleteCommand"]));
    await expect(freed.claims.release(key, "plain")).resolves.toBeUndefined();
    expect(freed.sent[0]?.input.ConditionExpression).toContain(":holding");
  });

  it("throws a store failure that is not a lost race", async () => {
    const claims = slackMessageClaims({ send: async () => { throw Object.assign(new Error("slow down"), { name: "ThrottlingException" }); } }, "threads");
    await expect(claims.claim(key, "mention", false, 1_000)).rejects.toThrow("slow down");
  });
});
