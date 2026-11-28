// Sign in with ChatGPT (#341): the model a task on the owner's plan runs on, and the worker's side (it asks for the token and never sees the refresh token).
import { beforeAll, describe, expect, it, vi } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { chatGptOwner, chatGptTaskModel } from "../../packages/broker/src/chatgpt/task-model.js";
import { CHATGPT_TOKEN_MARGIN_MS, chatGptTokenSource } from "../../packages/worker/src/chatgpt-token.js";
import { resolveTaskSessionModel } from "../../packages/worker/src/task-model.js";
import { createBroker, ensureWorkspace, loadSlackBroker, seedCompanyProject, SLACK_CHANNEL, SLACK_TEAM } from "../support/slack-broker.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

const thread = `${SLACK_TEAM}/${SLACK_CHANNEL}/1695500000.000001`;
const maya = "U0123456789";
const sam = "U0456789012";

beforeAll(loadSlackBroker);

describe("the model a ChatGPT task runs on (#341)", () => {
  it("is the best model the plan allows that Pi knows", () => {
    expect(chatGptTaskModel(["gpt-5.5", "gpt-6.1-sol", "gpt-6-luna"])).toBe("gpt-6.1-sol");
    expect(chatGptTaskModel(["gpt-5.5", "gpt-5.6-terra"])).toBe("gpt-5.6-terra");
    expect(chatGptTaskModel(["gpt-5.5", "gpt-6.1-sol"], "gpt-5.5")).toBe("gpt-5.5");
    expect(chatGptTaskModel(["gpt-5.5"], "gpt-6.1-sol")).toBe("gpt-5.5");
    // A model Pi does not know cannot run; one Pi knows but Rovara does not rank still can.
    expect(chatGptTaskModel(["gpt-unknown-9"])).toBeUndefined();
    expect(chatGptTaskModel(["gpt-unknown-9", "gpt-4.1"])).toBe("gpt-4.1");
  });

  it("is on the plan of a developer task's owner, else of whoever asked", () => {
    const slack = (userId: string) => `slack:${userId}`;
    expect(chatGptOwner("owner-dev", { teamId: SLACK_TEAM, userId: sam }, slack)).toBe("owner-dev");
    expect(chatGptOwner(undefined, { teamId: SLACK_TEAM, userId: sam }, slack)).toBe(`slack:${sam}`);
    expect(chatGptOwner(undefined, { kind: "developer", developerId: "d".repeat(64), provider: "oidc" }, slack)).toBe("d".repeat(64));
    expect(chatGptOwner(undefined, undefined, slack)).toBeUndefined();
  });
});

// #1650: a ChatGPT task of the old engine's Slack thread workspace ran on a project found by name alone. Every project belongs to a company now, so that route refuses.
describe("the old engine's Slack thread task (#341, #342)", () => {
  it("refuses: its workspace route names no company", async () => {
    // #1650: the team is its company's and the channel's binding is in the company's partition (seedCompanyProject), so the thread caller passes the Slack company check
    // and the refusal is the route's own project lookup (a team with no company is refused earlier, with the web sign-in notice).
    const { workspaces, companies } = slackCompanyFake({ teams: [SLACK_TEAM] });
    const { handler, db } = createBroker({ extra: { workspaces, companies } });
    seedCompanyProject(db);
    expect((await ensureWorkspace(handler, thread, maya)).body).toMatchObject({ error: { code: "FORBIDDEN", message: NO_COMPANY_REFUSED } });
    expect(db.find((item) => item.entityType === "OUTBOX")).toEqual([]);
  });
});

describe("the worker's side of a ChatGPT task (#341)", () => {
  it("keeps the token until shortly before it expires, and asks once for concurrent requests", async () => {
    let clock = Date.parse("2026-10-11T12:00:00.000Z");
    const expiry = (minutes: number) => new Date(clock + minutes * 60_000).toISOString();
    const fetchToken = vi.fn()
      .mockResolvedValueOnce({ accessToken: "access-1", expiresAt: expiry(60) })
      .mockResolvedValueOnce({ accessToken: "access-2", expiresAt: expiry(120) });
    const token = chatGptTokenSource(fetchToken, () => clock);
    expect(await Promise.all([token(), token(), token()])).toEqual(["access-1", "access-1", "access-1"]);
    clock += 60 * 60_000 - CHATGPT_TOKEN_MARGIN_MS - 1;
    expect(await token()).toBe("access-1");
    clock += 2;
    expect(await token()).toBe("access-2");
    expect(fetchToken).toHaveBeenCalledTimes(2);
  });

  it("refuses an answer that is not a token, without echoing it", async () => {
    const token = chatGptTokenSource(async () => ({ accessToken: "has a space", expiresAt: "2026-10-11T13:00:00.000Z" }));
    await expect(token()).rejects.toThrow(/^RUNTIME_UNAVAILABLE: the control plane answered the ChatGPT token request with something unexpected$/);
  });

  it("runs the plan's model when the token is there, and the default when it is not", async () => {
    const environment = { AGENTX_MODEL_PROVIDER: "amazon-bedrock", AGENTX_MODEL_ID: "default-model" };
    const payload = { model: { provider: "amazon-bedrock", modelId: "project-model" }, chatgpt: { model: { provider: "openai", modelId: "gpt-6.1-sol" } } };
    const onPlan = await resolveTaskSessionModel(payload, async () => "access-1", environment);
    expect(onPlan.model).toMatchObject({ provider: "openai", modelId: "gpt-6.1-sol" });
    expect(onPlan.piAdapter).toBeDefined();
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const refused = await resolveTaskSessionModel(payload, async () => { throw new Error("AUTH_REQUIRED: revoked"); }, environment);
    expect(refused.model).toMatchObject({ provider: "amazon-bedrock", modelId: "project-model" });
    expect(refused.piAdapter).toBeUndefined();
    expect(JSON.parse(String(info.mock.calls[0]?.[0]))).toMatchObject({ event: "model_fallback", reason: "chatgpt_unavailable", effective: { modelId: "project-model" } });
    info.mockRestore();
    const plain = await resolveTaskSessionModel({ model: payload.model }, undefined, environment);
    expect(plain).toEqual({ model: expect.objectContaining({ modelId: "project-model" }) as unknown });
  });
});
