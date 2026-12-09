// COLDSTART-1208: createAwsSlackAckHandler's own wiring, the part the contract test of the entry does not reach: the asynchronous invoke of this same Lambda (its name, its type, its payload) and the check that Lambda took it (202).
import { beforeEach, describe, expect, it, vi } from "vitest";

const lambdaSend = vi.fn<(command: { input: Record<string, unknown> }) => Promise<{ StatusCode?: number | undefined }>>();
const full = vi.fn<(event: unknown, context?: unknown) => Promise<{ statusCode: number; body: string }>>(async () => ({ statusCode: 200, body: "{}" }));
vi.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: class { send(command: { input: Record<string, unknown> }) { return lambdaSend(command); } },
  InvokeCommand: class { constructor(public input: Record<string, unknown>) {} },
}));
vi.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: class { async send() { return { SecretString: JSON.stringify({ signingSecret: "signing-secret-of-16-or-more", botToken: ["xoxb", "1"].join("-") }) }; } },
  GetSecretValueCommand: class { constructor(public input: unknown) {} },
}));
vi.mock("../../packages/broker/src/aws/slack-ingress.js", () => ({ handler: (event: unknown, context?: unknown) => full(event, context) }));

const { createAwsSlackAckHandler } = await import("../../packages/broker/src/aws/slack-ack-handler.js");
const { signedSlackRequest, slackEventEnvelope, slackMentionEvent } = await import("../support/slack-deliveries.js");

const ENV = { AWS_REGION: "us-east-1", AWS_LAMBDA_FUNCTION_NAME: "slack-ingress-fn", SLACK_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:111122223333:secret:slack" };
const secret = "signing-secret-of-16-or-more";
const request = (payload: unknown, path: string, form = false) => ({ version: "2.0", rawPath: path, ...signedSlackRequest(payload, { secret, nowMs: Math.floor(Date.now() / 1000) * 1000, form }), isBase64Encoded: false });
const mention = slackEventEnvelope("Ev1", "T1", slackMentionEvent({ channel: "C1", user: "U1", ts: "1.1", text: "<@UBOT> hello" }));
const press = { type: "block_actions", team: { id: "T1" }, user: { id: "U1", team_id: "T1" }, actions: [{ action_id: "rovara_task:plan.approve", value: JSON.stringify({ t: "8b579b4b-eaa7-4bf2-87bf-6da86b97c9e6", r: 1 }) }] };

beforeEach(() => { lambdaSend.mockReset(); full.mockClear(); });

describe("the entry's asynchronous hand-off to this same Lambda", () => {
  it("invokes the function by its own name with InvocationType Event, carrying the request, and answers 200 when Lambda took it (202)", async () => {
    lambdaSend.mockResolvedValue({ StatusCode: 202 });
    const event = request(mention, "/v1/slack/events");
    expect((await createAwsSlackAckHandler(ENV)(event)).statusCode).toBe(200);
    expect(lambdaSend).toHaveBeenCalledTimes(1);
    const input = lambdaSend.mock.calls[0]![0].input;
    expect(input).toMatchObject({ FunctionName: "slack-ingress-fn", InvocationType: "Event" });
    expect(JSON.parse((input.Payload as Buffer).toString("utf8"))).toEqual({ source: "agentx.slack-ack", kind: "event", event, ackedAt: expect.any(Number) as number });
  });

  it("throws when Lambda answers anything but 202 for an event, so API Gateway answers 5xx and Slack retries it", async () => {
    for (const StatusCode of [200, 204, 500, undefined]) {
      lambdaSend.mockResolvedValue({ StatusCode });
      await expect(createAwsSlackAckHandler(ENV)(request(mention, "/v1/slack/events"))).rejects.toMatchObject({ name: "HandOffRefused", message: "the Slack event was not handed over" });
    }
  });

  it("throws when the function's own name is not known, and when the invoke itself fails", async () => {
    await expect(createAwsSlackAckHandler({ ...ENV, AWS_LAMBDA_FUNCTION_NAME: undefined })(request(mention, "/v1/slack/events"))).rejects.toThrow("AWS_LAMBDA_FUNCTION_NAME is not set");
    lambdaSend.mockRejectedValue(new Error("TooManyRequestsException"));
    await expect(createAwsSlackAckHandler(ENV)(request(mention, "/v1/slack/events"))).rejects.toThrow("TooManyRequestsException");
    expect(full).not.toHaveBeenCalled();
  });

  it("carries a press with the time of its ack, and answers it an empty 200 when Lambda took it (202)", async () => {
    lambdaSend.mockResolvedValue({ StatusCode: 202 });
    const event = request(press, "/v1/slack/interactions", true);
    const before = Date.now();
    expect(await createAwsSlackAckHandler(ENV)(event)).toEqual({ statusCode: 200, headers: {}, body: "" });
    const payload = JSON.parse((lambdaSend.mock.calls[0]![0].input.Payload as Buffer).toString("utf8")) as { source: string; kind: string; event: unknown; ackedAt: number };
    expect(payload).toMatchObject({ source: "agentx.slack-ack", kind: "interaction", event });
    expect(payload.ackedAt).toBeGreaterThanOrEqual(before);
    expect(payload.ackedAt).toBeLessThanOrEqual(Date.now());
    expect(full).not.toHaveBeenCalled();
  });

  it("gives a press to the whole ingress, which answers it while Slack waits, when Lambda did not take the hand-off (not 202, or the invoke failed): Slack never retries a press, so it is not dropped", async () => {
    const event = request(press, "/v1/slack/interactions", true);
    for (const outcome of [{ StatusCode: 200 }, new Error("TooManyRequestsException")]) {
      full.mockClear();
      if (outcome instanceof Error) lambdaSend.mockRejectedValue(outcome); else lambdaSend.mockResolvedValue(outcome);
      expect((await createAwsSlackAckHandler(ENV)(event)).statusCode).toBe(200);
      expect(full).toHaveBeenCalledTimes(1);
      expect(full.mock.calls[0]![0]).toBe(event);
    }
  });
});
