// A Slack event the Slack Lambda's entry acknowledged (slack-ack-handler.ts) is run by an asynchronous copy of the Lambda, after Slack had its 200 and will not send the event again. The copy checks Slack's signature against the time
// the entry acknowledged the event (slack-signing.ts `validSignatureAtAck`), as a button press's copy does, so a copy that waited longer than Slack's five minutes is not lost. A request that comes from outside has its signature checked
// against now, whatever fields it carries. The ingress's own half of this (the router, and an event claimed once by its Slack event_id) is in slack-ingress.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as LibDynamoDb from "@aws-sdk/lib-dynamodb";
import type * as SlackSigning from "../../packages/broker/src/aws/slack-signing.js";
import { createSlackAckHandler, SLACK_EVENTS_PATH } from "../../packages/broker/src/aws/slack-ack-handler.js";
import { createSlackAdapterFront, type SlackEventAck } from "../../packages/broker/src/aws/slack-ingress.js";
import { signedSlackRequest, slackEventEnvelope, slackMentionEvent } from "../support/slack-deliveries.js";
import { slackCompanyFake, TEST_COMPANY } from "../support/slack-company-fake.js";

const TEAM = "T0AAAAAAA", CHANNEL = "C0SHARED00", USER = "U0SHARED00", TS = "1700000000.000001";
const SECRET = "event-ack-time-signing-secret";
const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const MINUTE = 60_000;

// The copy runs the real createAwsSlackHandler; its Slack secret is the test's.
// No table is read: the channel is not bound, so an event the signature lets through is answered 200 and ignored (`channel_not_bound` in the log; a 401 and `request.rejected` are the signature's).
vi.mock("@aws-sdk/lib-dynamodb", async (importOriginal) => {
  const original = await importOriginal<typeof LibDynamoDb>();
  return { ...original, DynamoDBDocumentClient: { ...original.DynamoDBDocumentClient, from: () => ({ send: async () => ({}) }) } };
});
vi.mock("../../packages/broker/src/aws/slack-signing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackSigning>()),
  cachedSlackSecrets: () => async () => ({ signingSecret: SECRET, botToken: "xoxb-test" }),
}));

const mention = slackEventEnvelope("Ev0ACKTIME01", TEAM, slackMentionEvent({ channel: CHANNEL, user: USER, ts: TS, text: "hello" }));
/** The request as API Gateway delivers it: the headers and the body the shared builder signed at `signedAt`, and the requestContext API Gateway always adds. */
const delivered = (payload: unknown = mention, signedAt = NOW) => {
  const { requestContext, ...signed } = signedSlackRequest(payload, { secret: SECRET, nowMs: signedAt });
  return { version: "2.0", rawPath: SLACK_EVENTS_PATH, ...signed, requestContext: { ...requestContext, requestId: "request" }, isBase64Encoded: false };
};
const handedOff = (request: unknown, ackedAt = NOW) => ({ source: "agentx.slack-ack", kind: "event", event: request, ackedAt });

describe("the adapter's front taking the copy of an acknowledged event", () => {
  function front() {
    const handOff = vi.fn(async () => undefined);
    const log = vi.fn();
    const clock = { ms: NOW };
    const handler = createSlackAdapterFront({ ...slackCompanyFake({ teams: [TEAM], token: () => "xoxb-test" }), secrets: async () => ({ signingSecret: SECRET }), now: () => clock.ms,
      getBinding: async (teamId: string, channelId: string) => ({ teamId, channelId, projectName: "payments", updatedAt: new Date(NOW).toISOString(), companyId: TEST_COMPANY }), isRovaraThread: async () => true, handOff, log });
    return { handler, handOff, log, clock };
  }
  const ackedAt = (ack: SlackEventAck["ackedAt"]): SlackEventAck => ({ ackedAt: ack });

  it("takes an event whose copy ran twenty minutes after the entry acknowledged it", async () => {
    const { handler, handOff, clock } = front();
    clock.ms = NOW + 20 * MINUTE;
    expect((await handler(delivered(), ackedAt(NOW))).statusCode).toBe(200);
    expect(handOff).toHaveBeenCalledTimes(1);
  });

  it("takes it up to thirty minutes after the ack, and refuses it a second later", async () => {
    const edge = front();
    edge.clock.ms = NOW + 30 * MINUTE;
    expect((await edge.handler(delivered(), ackedAt(NOW))).statusCode).toBe(200);
    expect(edge.handOff).toHaveBeenCalledTimes(1);
    const late = front();
    late.clock.ms = NOW + 30 * MINUTE + 1_000;
    expect((await late.handler(delivered(), ackedAt(NOW))).statusCode).toBe(401);
    expect(late.handOff).not.toHaveBeenCalled();
    expect(late.log).toHaveBeenCalledWith("request.rejected", { reason: "invalid_signature" });
  });

  it("refuses an ack time in the future (two seconds of clock difference between hosts is allowed)", async () => {
    const skewed = front();
    expect((await skewed.handler(delivered(), ackedAt(NOW + 2_000))).statusCode).toBe(200);
    expect(skewed.handOff).toHaveBeenCalledTimes(1);
    const { handler, handOff } = front();
    expect((await handler(delivered(), ackedAt(NOW + 2_001))).statusCode).toBe(401);
    expect(handOff).not.toHaveBeenCalled();
  });

  it("refuses a changed body, a signature by another secret, and an ack time that is not a finite number", async () => {
    for (const request of [
      { ...delivered(), body: JSON.stringify({ ...mention, event_id: "Ev0ACKTIME02" }) },
      { ...delivered(), body: Buffer.from(JSON.stringify(mention)).toString("base64"), isBase64Encoded: true, headers: { ...delivered().headers, "x-slack-signature": `v0=${"0".repeat(64)}` } },
      { ...delivered(), headers: {} },
    ]) {
      const { handler, handOff, clock } = front();
      clock.ms = NOW + 20 * MINUTE;
      expect((await handler(request, ackedAt(NOW))).statusCode).toBe(401);
      expect(handOff).not.toHaveBeenCalled();
    }
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "1" as unknown as number, undefined as unknown as number]) {
      const { handler, handOff } = front();
      expect((await handler(delivered(), { ackedAt: bad })).statusCode).toBe(401);
      expect(handOff).not.toHaveBeenCalled();
    }
  });

  it("keeps Slack's own five minutes between the signed time and the ack time: a request signed before the window of the ack is refused", async () => {
    const ok = front();
    ok.clock.ms = NOW + 20 * MINUTE;
    expect((await ok.handler(delivered(mention, NOW), ackedAt(NOW + 300_000))).statusCode).toBe(200);
    const stale = front();
    stale.clock.ms = NOW + 20 * MINUTE;
    expect((await stale.handler(delivered(mention, NOW), ackedAt(NOW + 301_000))).statusCode).toBe(401);
    expect(stale.handOff).not.toHaveBeenCalled();
  });

  it("checks a request without an ack time against now, as before: twenty minutes late is refused", async () => {
    const { handler, handOff, clock } = front();
    clock.ms = NOW + 20 * MINUTE;
    expect((await handler(delivered())).statusCode).toBe(401);
    expect(handOff).not.toHaveBeenCalled();
    clock.ms = NOW + 4 * MINUTE;
    expect((await handler(delivered())).statusCode).toBe(200);
  });
});

describe("the whole Slack Lambda: the entry, then its copy", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks(); });
  /** What the whole Slack Lambda logged, as JSON lines. */
  const logged = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => String(call[0]));

  /** The Slack Lambda's entry at `nowMs` (the whole ingress it loads reads Date.now, which is set to it too). */
  async function lambda(nowMs: number, handOff: (event: unknown) => Promise<void>) {
    vi.useFakeTimers({ now: nowMs, toFake: ["Date"] });
    vi.stubEnv("SLACK_VIA_CHANNEL", "enabled");
    vi.stubEnv("SLACK_THREADS_TABLE_NAME", "threads");
    vi.stubEnv("STATE_TABLE_NAME", "state");
    vi.stubEnv("SLACK_REQUEST_QUEUE_URL", "https://sqs.us-east-1.amazonaws.com/000000000000/slack-requests");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "slack-ingress");
    vi.stubEnv("AWS_REGION", "us-east-1");
    const { createAwsSlackHandler } = await import("../../packages/broker/src/aws/slack-ingress.js");
    const full = createAwsSlackHandler(slackCompanyFake({ teams: [TEAM], token: () => "xoxb-test" })) as unknown as (event: never, context?: unknown) => Promise<{ statusCode: number; body?: string }>;
    return createSlackAckHandler({ secrets: async () => ({ signingSecret: SECRET }), handOff, loadFull: async () => full, now: () => nowMs });
  }

  it("runs an event whose copy was taken twenty minutes after the entry acknowledged it, and throws (the failure queue) once the ack is older than thirty", async () => {
    const taken: unknown[] = [];
    const entry = await lambda(NOW, async (event) => { taken.push(event); });
    expect((await entry(delivered())).statusCode).toBe(200);
    expect(taken).toEqual([handedOff(delivered())]);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    // Twenty minutes later the copy runs it: Slack's signature, long past its five minutes, holds against the ack time, and the event is read (this channel is not bound).
    expect((await (await lambda(NOW + 20 * MINUTE, async () => undefined))(taken[0])).statusCode).toBe(200);
    expect(logged(log).join("\n")).toContain("channel_not_bound");
    expect(logged(log).join("\n")).not.toContain("request.rejected");
    log.mockClear();
    // More than thirty minutes later it is lost, loudly.
    await expect((await lambda(NOW + 30 * MINUTE + 1_000, async () => undefined))(taken[0])).rejects.toThrow(/401/);
    expect(logged(log).join("\n")).toContain("request.rejected");
    expect(logged(log).join("\n")).not.toContain("channel_not_bound");
  });

  it("answers a typed mention in an unbound channel through the Lambda's own wiring: the copy claims the event from the table before it posts", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect((await (await lambda(NOW, async () => undefined))(handedOff(delivered()) as never)).statusCode).toBe(200);
    expect(logged(log).join("\n")).toContain("event.channel_not_bound_answered");
  });

  it("never reads an ack time from a request that comes from outside: a request with a requestContext that carries an ackedAt is checked against now", async () => {
    const forged = { ...delivered(), source: "agentx.slack-ack", kind: "event", event: delivered(), ackedAt: NOW };
    expect(forged.requestContext).toBeDefined();
    // straight to the whole ingress (as the entry gives a request that is not for its two paths)
    const { createAwsSlackHandler } = await import("../../packages/broker/src/aws/slack-ingress.js");
    vi.stubEnv("SLACK_VIA_CHANNEL", "enabled");
    vi.stubEnv("SLACK_THREADS_TABLE_NAME", "threads");
    vi.stubEnv("STATE_TABLE_NAME", "state");
    vi.stubEnv("SLACK_REQUEST_QUEUE_URL", "https://sqs.us-east-1.amazonaws.com/000000000000/slack-requests");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "slack-ingress");
    const full = createAwsSlackHandler(slackCompanyFake({ teams: [TEAM], token: () => "xoxb-test" })) as unknown as (event: never) => Promise<{ statusCode: number; body?: string }>;
    // twenty minutes late, Slack's own signature is far outside its window: the forged ack time must not widen it
    vi.useFakeTimers({ now: NOW + 20 * MINUTE, toFake: ["Date"] });
    expect((await full(forged as never)).statusCode).toBe(401);
    expect((await full({ ...delivered(), ackedAt: NOW } as never)).statusCode).toBe(401);
  });
});
