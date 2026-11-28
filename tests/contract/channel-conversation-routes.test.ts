// Spec 062 Phase 4: the orchestrator acts for an adapter conversation on the service routes. The broker checks the adapter, binding, link and developer on every call.
// #1650: an adapter's projects and its space bindings were named by project name alone, which no company holds, so the admin adapter and binding routes refuse with no
// company, and so does a conversation's workspace (tests/contract/slack-lazy-workspace.test.ts refuses the Slack thread's); #1662 deletes these routes. What is left
// here is the conversation headers' own checks, which refuse before any project is read.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { conversationSubject } from "@agentx/contracts";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { SLACK_TEAM, call, createBroker, loadSlackBroker, orchestratorPrincipal, seedCompanyProject, type Handler } from "../support/slack-broker.js";

const admin = { subject: "admin-subject", admin: true };
const conversation = { channel: "whatsapp", tenant: "+14155550100", space: "group=AbC-12_x", thread: "main" };
const actor = { channel: "whatsapp", tenant: "+14155550100", userId: "+919876544821" };
const subject = conversationSubject(conversation);
const adapter = { callbackUrl: "https://adapter.example.com/rovara", capabilities: { threads: false, buttons: 3, edits: false, maxTextLength: 4096, proactive: false } };

beforeAll(async () => { await loadSlackBroker(); });

function setup() {
  const harness = createBroker({
    extra: {
      channelAdapters: { secretPrefix: "agentx/test/", secrets: { put: vi.fn(async () => undefined) } },
      developer: {
        issuer: "https://rovara.example.com", env: "test", methods: { slack: true, oidc: true }, slackTeamId: SLACK_TEAM, signInTableName: "signin",
        channelMembers: async () => ({ ok: true as const, memberOf: [] }),
      },
    },
  });
  seedCompanyProject(harness.db);
  const as = (method: string, path: string, body?: unknown) => call(harness.handler, { method, path, user: admin, ...(body === undefined ? {} : { body }) });
  return { ...harness, as };
}

const ensure = (handler: Handler, headers: Record<string, string>, principal = orchestratorPrincipal) =>
  call(handler, { method: "POST", path: "/v1/service/threads/workspace", service: { principal }, headers, body: { requestId: randomUUID(), lazyPreparation: true } });

describe("an adapter's projects and space bindings with no company (#1650)", () => {
  it("refuses registering an adapter for a project by name alone", async () => {
    const { as, db } = setup();
    const before = structuredClone([...db.items]);
    const answer = await as("PUT", "/v1/admin/channels/whatsapp", { ...adapter, projects: ["payments"] });
    expect(answer.status).toBe(403);
    expect(answer.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    expect([...db.items]).toEqual(before);
  });
});

describe("an adapter conversation is refused (fail closed)", () => {
  it("for a Slack subject or a missing actor in the conversation headers", async () => {
    const { handler } = setup();
    expect((await ensure(handler, { "x-agentx-conversation": `${SLACK_TEAM}/C0123456789/1695500000.000001`, "x-agentx-actor": "U0123456789" })).status).toBe(400);
    expect((await ensure(handler, { "x-agentx-conversation": subject })).status).toBe(400);
  });

  it("for a call naming both a Slack thread and a conversation", async () => {
    const { handler } = setup();
    expect((await ensure(handler, { "x-agentx-conversation": subject, "x-agentx-actor": actor.userId, "x-agentx-slack-thread": `${SLACK_TEAM}/C0123456789/1695500000.000001` })).status).toBe(400);
  });

  it("for a caller that is not the orchestrator role", async () => {
    const { handler } = setup();
    expect((await ensure(handler, { "x-agentx-conversation": subject, "x-agentx-actor": actor.userId }, "arn:aws:sts::111122223333:assumed-role/Other/x")).status).toBe(403);
  });

  it("when the deployment has no channel adapters", async () => {
    const harness = createBroker();
    expect((await ensure(harness.handler, { "x-agentx-conversation": subject, "x-agentx-actor": actor.userId })).status).toBe(404);
  });
});
