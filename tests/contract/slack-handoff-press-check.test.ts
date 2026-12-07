// The handed-off press (a message or button the Slack adapter's front passed to the Slack Lambda for the channel API): who may be forwarded, what an unlinked presser is told, and that a check that
// could not be made is thrown (Lambda runs it again) and never told to the presser as a refusal.
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKFLOW_PATH_QUICK_ACTION } from "../../packages/contracts/src/index.js";
import type * as SlackAdapter from "../../packages/broker/src/aws/slack-adapter.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

const TEAM = "T0BSHLLUGBD";
const forwarded: unknown[] = [];
vi.mock("../../packages/broker/src/aws/slack-adapter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackAdapter>()),
  slackChannelForwarderFromEnvironment: () => async (message: unknown) => { forwarded.push(message); return undefined; },
}));

const press = {
  version: 1, channel: "slack", eventId: "Ev0HANDOFF01", actionId: WORKFLOW_PATH_QUICK_ACTION, value: "{}", receivedAt: "2026-12-07T10:00:00.000Z",
  conversation: { channel: "slack", tenant: TEAM, space: "C0123456789", thread: "1695500000.000001" },
  actor: { channel: "slack", tenant: TEAM, userId: "U0123456789" },
};
const event = (message: unknown = press) => ({ source: "agentx.slack-adapter" as const, kind: "forward" as const, message });
const throttled = () => Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });

async function handler(company: ReturnType<typeof slackCompanyFake>) {
  const { createAwsSlackHandler } = await import("../../packages/broker/src/aws/slack-ingress.js");
  return createAwsSlackHandler(company) as (event: unknown) => Promise<{ statusCode: number; body?: string }>;
}

afterEach(() => { forwarded.length = 0; vi.unstubAllGlobals(); });

describe("a handed-off press", () => {
  it("is forwarded for a linked member, and an unlinked presser is told how to link, not that it needs a web sign-in", async () => {
    const posts: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      posts.push(Object.fromEntries(new URLSearchParams(typeof init?.body === "string" ? init.body : "")));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    const linked = await (await handler(slackCompanyFake({ teams: [TEAM], token: () => "xoxb-test" })))(event());
    expect(linked.statusCode).toBe(200);
    expect(forwarded).toHaveLength(1);
    forwarded.length = 0;
    const unlinked = await (await handler(slackCompanyFake({ teams: [TEAM], members: [], token: () => "xoxb-test" })))(event());
    expect(unlinked.statusCode).toBe(200);
    const answer = JSON.parse(unlinked.body ?? "{}") as { error?: string };
    expect(answer.error).toMatch(/link your Slack account/);
    expect(answer.error).not.toMatch(/web sign-in/);
    expect(forwarded).toEqual([]);
  });

  it("throws when the person check cannot be made, so Lambda runs it again, and answers a refused workspace as before", async () => {
    const company = slackCompanyFake({ teams: [TEAM], token: () => "xoxb-test" });
    company.companies.companyOf = async () => { throw throttled(); };
    await expect((await handler(company))(event())).rejects.toThrow(/Rate exceeded/);
    expect(forwarded).toEqual([]);
    const refused = await (await handler(slackCompanyFake({ teams: ["T0OTHERTEAM"], token: () => "xoxb-test" })))(event());
    expect(refused.statusCode).toBe(200);
    expect(JSON.parse(refused.body ?? "{}")).toEqual({ error: "That needs a web sign-in. Open it in Rovara." });
    expect(forwarded).toEqual([]);
  });
});
