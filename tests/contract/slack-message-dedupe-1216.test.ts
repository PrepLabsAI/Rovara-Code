// B6 (Slack duplicate events): one Slack message is handled once, by its identity (team, channel, ts), not by what its text says, on both paths: the adapter front (SlackViaChannel on) hands it on once, and the
// ingress's own router (SlackViaChannel off, the default) routes it once. Slack sends a thread reply that mentions the bot as a mention event AND as a plain message (two event ids), in either order, and retries either.
import { describe, expect, it } from "vitest";
import type { InboundMessage } from "../../packages/contracts/src/index.js";
import { createSlackAdapterFront, createSlackIngressHandler } from "../../packages/broker/src/aws/slack-ingress.js";
import { inMemorySlackMessageClaims, slackMessageClaims, STALE_HOLD_SECONDS, type SlackMessageClaims } from "../../packages/broker/src/aws/slack-message-claims.js";
import { slackEventEnvelope, slackMentionEvent, signedSlackRequest } from "../support/slack-deliveries.js";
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
/** A signed Slack Events API request (the shared builders of tests/support/slack-deliveries.ts); every call is a new Slack event id unless one is given (a retry repeats it). */
function slackEvent(event: Record<string, unknown>, options: { eventId?: string; retryNum?: string } = {}) {
  const request = signedSlackRequest(slackEventEnvelope(options.eventId ?? `Ev${(eventNumber += 1)}`, TEAM, event, { api_app_id: "A0AGENTX", authorizations: [{ user_id: BOT, is_bot: true }] }), { secret: SIGNING, nowMs: NOW });
  return { rawPath: "/v1/slack/events", body: request.body, headers: { ...request.headers, ...(options.retryNum === undefined ? {} : { "x-slack-retry-num": options.retryNum }) } };
}
interface ReplyFields { channel?: string; text?: string; ts?: string; thread_ts?: string; subtype?: string; user_team?: string }
/** One reply in the thread: a "mention" copy (the mention event) or the "message" copy (a plain message event) of the same Slack message. */
function reply(copy: "message" | "mention", fields: ReplyFields = {}): Record<string, unknown> {
  const { channel = CHANNEL, text = `<@${BOT}> 1. a`, ts = "1695500000.000011", thread_ts = THREAD, ...extra } = fields;
  return copy === "mention"
    ? slackMentionEvent({ channel, user: PERSON, ts, threadTs: thread_ts, text, extra })
    : { type: "message", channel, user: PERSON, text, ts, thread_ts, ...extra };
}

type Path = "adapter front" | "router";
interface WorldOptions { claims?: SlackMessageClaims; failHandOffs?: number; clock?: { now: number } }

/**
 * One of the two paths, with what it handled written the same way: `ts:mention|plain:text`. The front: what it handed on (a plain copy is `addressed: false`). The router: the task-thread notes it saved for the task
 * (THREAD is a Rovara task's thread), with the note's mention flag. `failHandOffs`: that many hand-offs (front) or note saves (router) fail first.
 */
function world(path: Path, options: WorldOptions = {}) {
  const handled: string[] = [];
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const waits: Array<() => void> = [];
  let sleeps = 0;
  let failures = options.failHandOffs ?? 0;
  // Each world has its own claims unless it is given some (a second Lambda run of the same table).
  const claims = options.claims ?? inMemorySlackMessageClaims();
  const shared = {
    ...slackCompanyFake({ teams: [TEAM] }),
    getBinding: async (_team: string, channelId: string) => binding(channelId),
    messageClaims: claims,
    // A plain copy's wait ends when the test says so, so the order of arrival is the test's.
    sleep: () => { sleeps += 1; return new Promise<void>((resolve) => { waits.push(resolve); }); },
    now: () => options.clock?.now ?? NOW,
    log: (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields: fields ?? {} }); },
  };
  const fail = () => { if (failures > 0) { failures -= 1; throw new Error("lambda throttled"); } };
  let handler: (event: ReturnType<typeof slackEvent>) => Promise<{ statusCode: number }>;
  if (path === "adapter front") {
    handler = createSlackAdapterFront({
      ...shared,
      secrets: async () => ({ signingSecret: SIGNING }),
      isRovaraThread: async (where) => where.threadTs === THREAD,
      handOff: async (message: InboundMessage) => { fail(); handled.push(`${message.messageId}:${message.addressed === false ? "plain" : "mention"}:${message.text}`); },
    });
  } else {
    const claimed = new Set<string>();
    handler = createSlackIngressHandler({
      ...shared,
      secrets: async () => ({ signingSecret: SIGNING, botToken: "xoxb-test" }),
      claimEvent: async (eventId) => { if (claimed.has(eventId)) return false; claimed.add(eventId); return true; },
      releaseEvent: async (eventId) => { claimed.delete(eventId); },
      changePending: async () => 1,
      enqueue: async () => { throw new Error("a task-thread reply is never queued"); },
      postMessage: async () => undefined,
      sharedTask: {
        lookup: async (where) => (where.threadTs === THREAD ? { mode: "continue", closed: false, taskId: "task_b6", workflowThread: true } : undefined),
        claimNotice: async () => false,
      },
      recordThreadNote: async (input) => { fail(); handled.push(`${input.messageTs}:${input.mention === true ? "mention" : "plain"}:${input.text}`); return { outcome: "captured", core: true }; },
    });
  }
  const endWaits = () => { for (const wake of waits.splice(0)) wake(); };
  return { handler, handled, logs, endWaits, sleeps: () => sleeps, claims };
}
type Front = ReturnType<typeof world>;
const waitingPlain = async (world: Front) => { while (world.sleeps() === 0) await new Promise((resolve) => { setTimeout(resolve, 0); }); };

describe.each<Path>(["adapter front", "router"])("one Slack message is handled once, by its identity: %s", (path) => {
  const ts = "1695500000.000011";
  const both = `${ts}:mention:1. a`;
  const worldOf = (options: WorldOptions = {}) => world(path, options);

  const table: Array<{ name: string; run: (world: Front) => Promise<void>; expected: string[] }> = [
    { name: "mention first, then its plain copy", expected: [both], run: async (world) => {
      await world.handler(slackEvent(reply("mention")));
      await world.handler(slackEvent(reply("message")));
      world.endWaits();
    } },
    { name: "plain copy first, then the mention (the plain copy waits and yields: the mention is preferred)", expected: [both], run: async (world) => {
      const plain = world.handler(slackEvent(reply("message")));
      await waitingPlain(world);
      await world.handler(slackEvent(reply("mention")));
      world.endWaits();
      expect((await plain).statusCode).toBe(200);
    } },
    { name: "only the mention arrives", expected: [both], run: async (world) => { await world.handler(slackEvent(reply("mention"))); } },
    { name: "only the plain copy arrives: handed on after its wait, as the mention it is, so nothing is lost and it is not answered as a plain reply", expected: [both], run: async (world) => {
      const plain = world.handler(slackEvent(reply("message")));
      await waitingPlain(world);
      world.endWaits();
      expect((await plain).statusCode).toBe(200);
    } },
    { name: "the mention comes after the plain copy's wait (a cold start of its copy): handed on once, as a mention", expected: [both], run: async (world) => {
      const plain = world.handler(slackEvent(reply("message")));
      await waitingPlain(world);
      world.endWaits();
      expect((await plain).statusCode).toBe(200);
      expect((await world.handler(slackEvent(reply("mention")))).statusCode).toBe(200);
    } },
    { name: "Slack retries the mention (same event id, X-Slack-Retry-Num)", expected: [both], run: async (world) => {
      await world.handler(slackEvent(reply("mention"), { eventId: "EvRetry1" }));
      await world.handler(slackEvent(reply("mention"), { eventId: "EvRetry1", retryNum: "1" }));
      await world.handler(slackEvent(reply("mention"), { eventId: "EvRetry1", retryNum: "2" }));
    } },
    { name: "Slack retries the plain copy of a message already handed on as its mention", expected: [both], run: async (world) => {
      await world.handler(slackEvent(reply("mention")));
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
      await world.handler(slackEvent(reply("mention")));
      await world.handler(slackEvent(reply("mention", { ts: "1695500000.000012" })));
      await world.handler(slackEvent(reply("message", { text: "ok", ts: "1695500000.000013" })));
      await world.handler(slackEvent(reply("message", { text: "ok", ts: "1695500000.000014" })));
    } },
    { name: "an edited message is not read, and does not take the message's turn", expected: [both], run: async (world) => {
      await world.handler(slackEvent({ type: "message", subtype: "message_changed", channel: CHANNEL, message: { user: PERSON, text: "edited", ts, thread_ts: THREAD } }));
      await world.handler(slackEvent(reply("mention")));
      await world.handler(slackEvent(reply("message", { subtype: "message_changed" })));
      world.endWaits();
    } },
    { name: "the same ts in another channel is another message", expected: [both, `${ts}:mention:1. a`], run: async (world) => {
      await world.handler(slackEvent(reply("mention")));
      await world.handler(slackEvent(reply("mention", { channel: OTHER_CHANNEL })));
    } },
    { name: "a thread broadcast keeps its handling and is handed on once", expected: [`${ts}:plain:also here`], run: async (world) => {
      const event = reply("message", { subtype: "thread_broadcast", text: "also here" });
      await world.handler(slackEvent(event, { eventId: "EvBroadcast" }));
      await world.handler(slackEvent(event, { eventId: "EvBroadcast", retryNum: "1" }));
    } },
  ];

  for (const row of table) {
    it(row.name, async () => {
      const world = worldOf();
      await row.run(world);
      expect(world.handled).toEqual(row.expected);
    });
  }

  it("a plain copy whose run died during its wait is taken over after 30 s, so Lambda's retry of it is handled, once", async () => {
    const clock = { now: NOW };
    const dead = worldOf({ clock });
    // The run dies in its wait: its sleep never ends, nothing settles.
    void dead.handler(slackEvent(reply("message"), { eventId: "EvDead" }));
    await waitingPlain(dead);
    const retry = world(path, { clock, claims: dead.claims });
    // Lambda's retry inside 30 s is a duplicate (the wait may still be running) ...
    clock.now = NOW + 29_000;
    expect((await retry.handler(slackEvent(reply("message"), { eventId: "EvDead" }))).statusCode).toBe(200);
    expect(retry.sleeps()).toBe(0);
    // ... and from 30 s it takes the message over.
    clock.now = NOW + 30_000;
    const taken = retry.handler(slackEvent(reply("message"), { eventId: "EvDead" }));
    await waitingPlain(retry);
    retry.endWaits();
    expect((await taken).statusCode).toBe(200);
    expect([...dead.handled, ...retry.handled]).toEqual([both]);
  });

  it("logs a repeated copy as a duplicate with the retry number, never its text", async () => {
    const world = worldOf();
    await world.handler(slackEvent(reply("mention"), { eventId: "EvLog" }));
    await world.handler(slackEvent(reply("mention"), { eventId: "EvLog", retryNum: "1" }));
    const duplicate = world.logs.find((entry) => entry.fields.reason === "duplicate_message");
    expect(duplicate?.fields).toEqual({ reason: "duplicate_message", eventId: "EvLog", copy: "mention", retryNum: "1" });
    expect(JSON.stringify(world.logs)).not.toContain("1. a");
  });

  it("applies the speaker refusal first: a refused copy claims nothing", async () => {
    const calls: string[] = [];
    const base = inMemorySlackMessageClaims();
    const claims: SlackMessageClaims = { claim: (...args) => { calls.push("claim"); return base.claim(...args); }, settle: (key) => base.settle(key), release: (...args) => base.release(...args) };
    const world = worldOf({ claims });
    // Another workspace's speaker, as either copy.
    await world.handler(slackEvent(reply("mention", { user_team: "T0OTHER0001" })));
    await world.handler(slackEvent(reply("message", { user_team: "T0OTHER0001" })));
    expect(calls).toEqual([]);
    expect(world.handled).toEqual([]);
    expect(world.logs.map((entry) => entry.fields.reason)).toContain("external_organization_user");
  });

  it("frees the message when the hand-off fails, so the retry is handled as new", async () => {
    const world = worldOf({ failHandOffs: 1 });
    expect((await world.handler(slackEvent(reply("mention"), { eventId: "EvFail" }))).statusCode).toBe(500);
    expect((await world.handler(slackEvent(reply("mention"), { eventId: "EvFail", retryNum: "1" }))).statusCode).toBe(200);
    expect(world.handled).toEqual([both]);
  });

  it("answers 500 and handles nothing when the claim cannot be made", async () => {
    const claims: SlackMessageClaims = { claim: async () => { throw Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" }); }, settle: async () => true, release: async () => undefined };
    const world = worldOf({ claims });
    expect((await world.handler(slackEvent(reply("mention")))).statusCode).toBe(500);
    expect(world.handled).toEqual([]);
    expect(world.logs.map((entry) => entry.event)).toContain("adapter.message_claim_failed");
  });
});

describe("the adapter front's thread refusal", () => {
  it("comes first: a plain reply in a thread Rovara never posted in claims nothing", async () => {
    const calls: string[] = [];
    const base = inMemorySlackMessageClaims();
    const claims: SlackMessageClaims = { claim: (...args) => { calls.push("claim"); return base.claim(...args); }, settle: (key) => base.settle(key), release: (...args) => base.release(...args) };
    const front = world("adapter front", { claims });
    await front.handler(slackEvent(reply("message", { thread_ts: "1695500000.000777", ts: "1695500000.000778" })));
    expect(calls).toEqual([]);
    expect(front.logs.map((entry) => entry.fields.reason)).toContain("not_rovara_thread");
  });
});

describe("the router's text checks are gone", () => {
  it("a plain copy that names the bot in a thread that is not a task's is routed as the mention it is (it was dropped by its text, and lost when it came alone)", async () => {
    const queued: string[] = [];
    const logs: string[] = [];
    const claimed = new Set<string>();
    const handler = createSlackIngressHandler({
      ...slackCompanyFake({ teams: [TEAM] }),
      secrets: async () => ({ signingSecret: SIGNING, botToken: "xoxb-test" }),
      getBinding: async (_team, channelId) => binding(channelId),
      claimEvent: async (eventId) => { if (claimed.has(eventId)) return false; claimed.add(eventId); return true; },
      releaseEvent: async (eventId) => { claimed.delete(eventId); },
      changePending: async () => 1,
      enqueue: async (message) => { queued.push(JSON.stringify(message)); },
      postMessage: async () => undefined,
      sleep: async () => undefined,
      now: () => NOW,
      log: (event, fields) => { logs.push(`${event}:${JSON.stringify(fields ?? {})}`); },
    });
    expect((await handler(slackEvent(reply("message", { thread_ts: "1695500000.000777", ts: "1695500000.000778", text: `<@${BOT}> fix the login page` }), { eventId: "Ev0B6PLAIN0001" }))).statusCode).toBe(200);
    expect((await handler(slackEvent(reply("mention", { thread_ts: "1695500000.000777", ts: "1695500000.000778", text: `<@${BOT}> fix the login page` }), { eventId: "Ev0B6MENTION01" }))).statusCode).toBe(200);
    expect(queued, logs.join("\n")).toHaveLength(1);
    expect(queued[0]).toContain("fix the login page");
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

  it("lets the mention take a waiting plain copy's message, and a plain copy take nothing", async () => {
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

  it("lets a wait older than 30 s be taken over (above the Slack Lambda's 10 s timeout), and nothing younger", async () => {
    const { claims, sent } = table();
    await claims.claim(key, "plain", true, 1_000);
    expect(sent[0]?.input.ConditionExpression).toContain("heldAt <= :stale");
    expect(sent[0]?.input.ExpressionAttributeValues).toMatchObject({ ":stale": 970 });
    expect(STALE_HOLD_SECONDS).toBe(30);
    const memory = inMemorySlackMessageClaims();
    expect(await memory.claim(key, "plain", true, 1_000)).toBe("held");
    expect(await memory.claim(key, "plain", true, 1_029)).toBe("duplicate");
    expect(await memory.claim(key, "mention", false, 1_030)).toBe("won");
  });

  it("throws a store failure that is not a lost race", async () => {
    const claims = slackMessageClaims({ send: async () => { throw Object.assign(new Error("slow down"), { name: "ThrottlingException" }); } }, "threads");
    await expect(claims.claim(key, "mention", false, 1_000)).rejects.toThrow("slow down");
  });
});
