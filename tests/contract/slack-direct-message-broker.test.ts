// The broker's own part of a direct message to Rovara (`message.im`): the ingress's `direct-message` invoke reaches the core's `directMessage` as the Slack person's linked Rovara person, and the core's answer (the saved or refused
// outcome, or fixed words when no task was chosen) is the broker's body. A person who is not linked, a workspace of no company, a deployment whose core takes no direct message and a call that did not come from the ingress reach
// the core with nothing. The core's own rule and routing are tested in tests/unit/chat-direct-message.test.ts; the ingress half in tests/contract/slack-direct-messages.test.ts.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { issueChannelLinkCode, redeemChannelLinkCode } from "../../packages/broker/src/core/channel/links.js";
import type { CoreEntryCaller, CoreTaskEntry } from "../../packages/broker/src/aws/engine-boundary.js";
import type { ChatDirectMessage, ChatDirectMessageResult } from "../../packages/broker/src/core-host/chat-direct-message.js";
import { DIRECT_MESSAGES_UNAVAILABLE_WORDS } from "../../packages/broker/src/aws/slack-core-direct-message.js";
import { createDeveloperTaskBroker } from "../support/developer-task-broker.js";
import { SLACK_TEAM, loadSlackBroker, seedCompanyProject } from "../support/slack-broker.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa";
const USER = "U0SHARED00";
const STRANGER = "U0STRANGER0";
const PERSON = "a".repeat(64);
const DM = "D0DIRECT00";

beforeAll(async () => { await loadSlackBroker(); });

async function world(options: { entry?: "none" | "no-direct"; company?: string | undefined } = {}) {
  const h = await createDeveloperTaskBroker({ register: false, channelMembers: async (r) => ({ ok: true, memberOf: r.channelIds }) });
  const store = new MemoryDocumentStore();
  seedCompanyProject(h.db, { companyId: A });
  const company = options.company ?? A;
  const workspaces = { store, getProject: async () => ({ companyId: A }), linkUrl: (code: string) => `https://example.test/review/link/${code}`,
    requireCompany: async (team: string): Promise<string> => { if (team !== SLACK_TEAM || company === "none") throw Error("private"); return company; }, tokenForEvent: vi.fn(async () => ({ companyId: A, token: "x" })) };
  const code = await issueChannelLinkCode({ store, orgId: A, now: Date.now }, { channel: "slack", tenant: SLACK_TEAM, userId: USER });
  await redeemChannelLinkCode({ store, orgId: A, now: Date.now }, PERSON, code.code);
  const calls: Array<{ caller: CoreEntryCaller; input: ChatDirectMessage }> = [];
  const answerWith: { value: ChatDirectMessageResult | Error } = { value: { outcome: "task", result: { outcome: "captured", notice: "note_saved" } } };
  const entry: CoreTaskEntry = {
    route: vi.fn(async () => undefined),
    ...(options.entry === "no-direct" ? {} : { directMessage: vi.fn(async (caller: CoreEntryCaller, input: ChatDirectMessage) => {
      calls.push({ caller, input });
      if (answerWith.value instanceof Error) throw answerWith.value;
      return answerWith.value;
    }) }),
  };
  const module = await loadSlackBroker();
  const handler = module.createAwsBrokerHandler({ ...h.brokerInput, store, workspaces, companies: { companyOf: async (id: string) => (id === PERSON ? A : undefined) },
    developer: { ...h.brokerInput.developer!, slackTeamId: "T0OTHER000", ...(options.entry === "none" ? {} : { coreTasks: entry }) } } as never);
  const direct = (extra: Record<string, unknown> = {}) => handler({
    source: "agentx.slack-ingress", action: "direct-message", teamId: SLACK_TEAM, channelId: DM, userId: USER, eventId: "EvDirect001", messageTs: "1700000001.000100", text: "Also cover the 404 case.", ...extra,
  });
  return { ...h, handler, entry, calls, answerWith, direct };
}

const bodyOf = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;

describe("the broker's direct message event", () => {
  it("asks the core as the linked person, with the verified conversation and actor, and answers with the core's outcome and notice", async () => {
    const w = await world();
    const response = await w.direct();
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ outcome: "captured", notice: "note_saved" });
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.caller).toMatchObject({ developerId: PERSON });
    expect(w.calls[0]!.input).toEqual({
      conversation: { channel: "slack", tenant: SLACK_TEAM, space: DM, thread: "1700000001.000100" }, actor: { channel: "slack", tenant: SLACK_TEAM, userId: USER },
      messageId: "1700000001.000100", text: "Also cover the 404 case.", inThread: false,
    });
  });

  it("passes a reply in a thread as that thread, and the core's words back unchanged when no task was chosen", async () => {
    const w = await world();
    w.answerWith.value = { outcome: "words", words: "You have 2 tasks running, and I can't tell which one you mean." };
    const response = await w.direct({ threadTs: "1700000000.000001" });
    expect(w.calls[0]!.input).toMatchObject({ inThread: true, conversation: { thread: "1700000000.000001" } });
    expect(bodyOf(response)).toEqual({ outcome: "words", words: "You have 2 tasks running, and I can't tell which one you mean." });
  });

  it("reaches the core with nothing for a Slack account that is not linked, or a workspace that belongs to no company, and says it is refused", async () => {
    const w = await world();
    expect(bodyOf(await w.direct({ userId: STRANGER }))).toEqual({ outcome: "refused", notice: "not_allowed" });
    const none = await world({ company: "none" });
    expect(bodyOf(await none.direct())).toEqual({ outcome: "refused", notice: "not_allowed" });
    expect(w.calls).toEqual([]);
    expect(none.calls).toEqual([]);
  });

  it("says plainly that it cannot take direct messages when the deployment's core has no such entry", async () => {
    for (const entry of ["no-direct", "none"] as const) {
      const w = await world({ entry });
      expect(bodyOf(await w.direct())).toEqual({ outcome: "words", words: DIRECT_MESSAGES_UNAVAILABLE_WORDS });
    }
  });

  it("answers a failure of the core as not saved (Slack is then asked to send it again), and takes nothing that is not from the ingress or not a direct message", async () => {
    const w = await world();
    w.answerWith.value = new Error("store down");
    const failed = await w.direct();
    expect(failed.statusCode).toBeGreaterThanOrEqual(400);
    expect(failed.body).not.toContain("store down");
    w.calls.length = 0;
    w.answerWith.value = { outcome: "task", result: { outcome: "captured", notice: "note_saved" } };
    for (const bad of [{ channelId: "C0SHARED00" }, { source: "agentx.other" }, { requestContext: { http: { method: "POST" } } }, { text: "   " }]) {
      const response = await w.direct(bad).catch(() => undefined);
      expect(response === undefined || response.statusCode !== 200 || (bodyOf(response).outcome === undefined)).toBe(true);
    }
    expect(w.calls).toEqual([]);
  });
});
