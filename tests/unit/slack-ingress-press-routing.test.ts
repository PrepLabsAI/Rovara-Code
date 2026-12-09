// COLDSTART-1208 (buttons): the whole ingress takes the two kinds of handed-off press by their own halves: a press the first look handed on (`take-task-action`) and a press the entry acknowledged (`agentx.slack-ack`, kind interaction).
import { describe, expect, it, vi } from "vitest";
import type * as SlackInteractivity from "../../packages/broker/src/aws/slack-interactivity.js";

const takeTaskAction = vi.fn<(press: unknown) => Promise<undefined>>(async () => undefined);
const takeAckedPress = vi.fn<(event: unknown, ack: unknown) => Promise<{ statusCode: number; body: string }>>(async () => ({ statusCode: 200, body: "acked" }));
const created = vi.fn();
vi.mock("../../packages/broker/src/aws/slack-interactivity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackInteractivity>()),
  createAwsSlackInteractivityHandler: (...args: unknown[]) => { created(...args); return Object.assign(async () => ({ statusCode: 200, body: "full" }), { takeTaskAction, takeAckedPress }); },
}));

const { createAwsSlackHandler } = await import("../../packages/broker/src/aws/slack-ingress.js");

const request = { version: "2.0", rawPath: "/v1/slack/interactions", headers: {}, body: "payload=%7B%7D", isBase64Encoded: false };

describe("the whole ingress taking a handed-off press", () => {
  it("runs a press the entry acknowledged with its ack time and the copy's start, and answers what the interactivity half answers (401 and 5xx reach the entry, which throws)", async () => {
    const handler = createAwsSlackHandler({});
    const answered = await handler({ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: 1_000, takenAt: 4_000 } as never);
    expect(answered).toEqual({ statusCode: 200, body: "acked" });
    expect(takeAckedPress).toHaveBeenCalledWith(request, { ackedAt: 1_000, takenAt: 4_000 });
    expect(takeTaskAction).not.toHaveBeenCalled();
  });

  it("starts the copy's clock itself when the entry did not set it", async () => {
    takeAckedPress.mockClear();
    const before = Date.now();
    await createAwsSlackHandler({})({ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: 1_000 } as never);
    const ack = takeAckedPress.mock.calls[0]![1] as { ackedAt: number; takenAt: number };
    expect(ack.ackedAt).toBe(1_000);
    expect(ack.takenAt).toBeGreaterThanOrEqual(before);
  });

  it("still takes a press the first look handed on, as before, and answers 200", async () => {
    takeAckedPress.mockClear();
    const press = {
      actionId: "rovara_task:plan.approve", value: JSON.stringify({ t: "8b579b4b-eaa7-4bf2-87bf-6da86b97c9e6", r: 4 }), userId: "U0OWNER0001", userTeamId: "T0BSHLLUGBD", workspaceTeamId: "T0BSHLLUGBD", enterpriseId: "", userEnterpriseId: "",
      requestStartedAt: 0, thread: { teamId: "T0BSHLLUGBD", channelId: "C0123456789", threadTs: "1695500000.000777" }, messageTs: "1695500001.000002", messageText: "", responseUrl: "https://hooks.slack.com/x", triggerId: "T1", actionTs: "1695500002.000003",
    };
    const answered = await createAwsSlackHandler({})({ source: "agentx.slack-interactivity", action: "take-task-action", press } as never);
    expect(answered).toMatchObject({ statusCode: 200 });
    expect(takeTaskAction).toHaveBeenCalledWith(press);
    expect(takeAckedPress).not.toHaveBeenCalled();
  });
});
