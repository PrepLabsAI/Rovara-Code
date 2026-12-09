// COLDSTART-1208 (buttons): a press of a task button that opens no form is acknowledged by the Slack Lambda's entry (empty 200) before the whole ingress is loaded, and the copy of the entry runs it. This drives the entry and the
// real interactivity and task action handlers together, with the Slack and broker calls recorded, to show what a person sees: the card's line, "Approved by <@...>, building now." in the thread, the private notes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as SlackPerson from "../../packages/broker/src/aws/slack-person.js";
import type * as SlackWorkspaceTokens from "../../packages/broker/src/aws/slack-workspace-tokens.js";

const identity = vi.fn<(...args: unknown[]) => Promise<unknown>>();
vi.mock("../../packages/broker/src/aws/slack-person.js", async (importOriginal) => ({ ...(await importOriginal<typeof SlackPerson>()), slackCompanyIdentity: (...args: unknown[]) => identity(...args) }));
vi.mock("../../packages/broker/src/aws/slack-workspace-tokens.js", async (importOriginal) => ({ ...(await importOriginal<typeof SlackWorkspaceTokens>()), slackWorkspaceToken: async () => "xoxb-test" }));

const { createSlackAckHandler } = await import("../../packages/broker/src/aws/slack-ack-handler.js");
const { createSlackInteractivityHandler } = await import("../../packages/broker/src/aws/slack-interactivity.js");
const { awsTaskActionPress, runHandedOffTaskAction } = await import("../../packages/broker/src/aws/slack-task-actions.js");
const { signedSlackRequest } = await import("../support/slack-deliveries.js");

const TASK = "8b579b4b-eaa7-4bf2-87bf-6da86b97c9e6";
const DIGEST = "a".repeat(64);
const TEAM = "T0BSHLLUGBD";
const CHANNEL = "C0123456789";
const THREAD_TS = "1695500000.000777";
const NOW = Date.parse("2026-12-08T17:17:02.000Z");
// Built at run time: a public repository refuses key-shaped strings in source.
const SIGNING = ["button", "fast", "ack", "material"].join("-");

const payloadOf = (actionId: string, value: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: "block_actions", team: { id: TEAM }, user: { id: "U0OWNER0001", team_id: TEAM }, channel: { id: CHANNEL }, trigger_id: "1000.abc",
  container: { channel_id: CHANNEL, message_ts: "1695500001.000002", thread_ts: THREAD_TS }, message: { ts: "1695500001.000002", thread_ts: THREAD_TS, text: "The plan is ready." },
  actions: [{ action_id: actionId, value: JSON.stringify(value), action_ts: "1695500002.000003" }], response_url: "https://hooks.slack.com/actions/T/1/x", ...extra,
});
const requestOf = (payload: unknown) => {
  const signed = signedSlackRequest(payload, { secret: SIGNING, nowMs: NOW, form: true });
  return { version: "2.0", rawPath: "/v1/slack/interactions", headers: signed.headers, body: signed.body, isBase64Encoded: false, requestContext: signed.requestContext };
};

/** Both halves of the Lambda: the entry (what Slack waits for) and the copy it invokes later, which loads the whole ingress. One clock for both. */
function world(answer: { status: "started" } | { status: "refused"; reason: string } = { status: "started" }) {
  // The task action handler reads Date.now itself, so the one clock is the system's: only Date is faked.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const clock = { get now() { return Date.now(); }, set now(value: number) { vi.setSystemTime(value); } };
  const logged: string[] = [];
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const asked: Array<{ press: Record<string, unknown>; timeoutMs: number }> = [];
  const tookPresses: Array<{ requestStartedAt: number; takenAt: number | undefined; actionId: string }> = [];
  const ephemerals: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (String(url).startsWith("https://hooks.slack.com/")) ephemerals.push(String(body.text));
    else calls.push({ method: String(url).split("/").pop()!, body });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }));
  const company = { workspaces: {} } as never;
  const handedOff: unknown[] = [];
  const taskPress = awsTaskActionPress({
    enabled: true, token: async () => "xoxb-test", stateTable: { documentClient: { send: async () => ({}) }, tableName: "state" }, log: (event) => { logged.push(event); },
    invokeBroker: async (event, timeoutMs) => { asked.push({ press: (event as { press: Record<string, unknown> }).press, timeoutMs }); return { statusCode: 200, body: JSON.stringify({ mode: "perform", result: answer.status === "started" ? answer : { ...answer, code: "TASK_ACTION_STALE", writes: "none" } }) }; },
    handOff: async (action) => { handedOff.push(action); },
  })!;
  const interactivity = createSlackInteractivityHandler({
    workspaces: { requireCompany: async () => "org_testcompany0001" } as never, companies: {} as never, now: () => clock.now, secrets: async () => ({ signingSecret: SIGNING, botToken: "unused" }), handlers: [], taskActions: taskPress.handler, earlyTaskPress: taskPress.early,
    takeAckedPress: async (press) => { tookPresses.push({ requestStartedAt: press.requestStartedAt, takenAt: press.takenAt, actionId: press.actionId }); await runHandedOffTaskAction({ press, company, handler: taskPress.handler, log: (event) => { logged.push(event); } }); },
    log: (event) => { logged.push(event); },
  });
  const fullIngress = async (event: unknown) => {
    const carried = event as { source?: string; event?: never; ackedAt: number; takenAt: number };
    if (carried.source === "agentx.slack-ack") return interactivity.takeAcked(carried.event as never, { ackedAt: carried.ackedAt, takenAt: carried.takenAt });
    return interactivity(carried as never);
  };
  const entryHandOffs: Array<{ source: string; kind: string }> = [];
  const loadFull = vi.fn(async () => fullIngress as never);
  const entry = createSlackAckHandler({ secrets: async () => ({ signingSecret: SIGNING }), handOff: async (event) => { entryHandOffs.push(event); }, loadFull, now: () => clock.now, log: (event) => { logged.push(event); } });
  return { clock, logged, calls, asked, tookPresses, ephemerals, handedOff, entry, entryHandOffs, loadFull };
}

beforeEach(() => { identity.mockReset(); identity.mockResolvedValue({ answer: "linked", companyId: "org_testcompany0001", personId: "person-1", via: "slack" }); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("a press of Approve, from Slack's request to the thread", () => {
  it("is answered by the entry at once with nothing loaded, then the copy tells the thread who approved and the card what was done", async () => {
    const w = world();
    const request = requestOf(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4, d: DIGEST }));
    expect(await w.entry(request)).toEqual({ statusCode: 200, headers: {}, body: "" });
    expect(w.loadFull).not.toHaveBeenCalled();
    expect(w.entryHandOffs).toEqual([{ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: NOW }]);
    expect(w.asked).toEqual([]);

    // The copy: the asynchronous invoke runs 2 s later (a cold ingress load), with the same event.
    w.clock.now = NOW + 2_000;
    const copy = { source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: NOW };
    expect((await w.entry(copy)).statusCode).toBe(200);
    expect(w.loadFull).toHaveBeenCalledTimes(1);
    expect(w.tookPresses).toEqual([{ requestStartedAt: NOW, takenAt: NOW + 2_000, actionId: "rovara_task:plan.approve" }]);
    expect(w.asked.map((entry) => ({ action: entry.press.actionId, key: entry.press.requestKey, timeoutMs: entry.timeoutMs }))).toEqual([{ action: "plan.approve", key: `button:1695500001.000002:rovara_task:plan.approve:U0OWNER0001:4:${DIGEST}`, timeoutMs: 6_000 }]);
    expect(w.calls.map((call) => call.method)).toEqual(["chat.update", "chat.postMessage"]);
    expect(w.calls[1]!.body).toMatchObject({ channel: CHANNEL, thread_ts: THREAD_TS, text: "Approved by <@U0OWNER0001>, building now." });
    // The copy ran the press itself: it was not handed on a second time.
    expect(w.handedOff).toEqual([]);
  });

  it("is still taken when the asynchronous invoke waited longer than Slack's five minutes: the signature is checked against the ack time", async () => {
    const w = world();
    const request = requestOf(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4, d: DIGEST }));
    await w.entry(request);
    w.clock.now = NOW + 20 * 60_000;
    expect((await w.entry({ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: NOW })).statusCode).toBe(200);
    expect(w.calls[1]!.body).toMatchObject({ text: "Approved by <@U0OWNER0001>, building now." });
    // The press's clock for its 3 s trigger runs from the ack, and the deadline of the copy from its own start (20 minutes later it still has its whole budget).
    expect(w.tookPresses).toEqual([{ requestStartedAt: NOW, takenAt: NOW + 20 * 60_000, actionId: "rovara_task:plan.approve" }]);
    expect(w.asked[0]!.timeoutMs).toBe(6_000);
  });

  it("is lost to the failure queue, never taken, when the hand-off carries a request that does not verify: nothing is asked of the core", async () => {
    const request = requestOf(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4, d: DIGEST }));
    const cases: Array<[string, unknown, number]> = [
      ["an ack time in the future", { ackedAt: NOW + 10_000 }, NOW],
      ["an ack time more than five minutes from the signed time", { ackedAt: NOW + 301_000 }, NOW + 302_000],
      ["an ack time older than the press's response URL lives", { ackedAt: NOW }, NOW + 30 * 60_000 + 1_000],
      ["a body changed after Slack signed it", { ackedAt: NOW, event: { ...request, body: request.body.replace("plan.approve", "plan.reject") } }, NOW + 1_000],
    ];
    for (const [, overrides, at] of cases) {
      const w = world();
      w.clock.now = at;
      await expect(w.entry({ source: "agentx.slack-ack", kind: "interaction", event: request, ...(overrides as object) })).rejects.toThrow(/401/);
      expect(w.asked).toEqual([]);
      expect(w.calls).toEqual([]);
    }
  });

  it("keeps the person check of the first look: a person who is no longer linked is told how to link, and nothing is asked of the core", async () => {
    const w = world();
    identity.mockResolvedValue({ answer: "needs_confirm", companyId: "org_testcompany0001" });
    const request = requestOf(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4, d: DIGEST }));
    await w.entry({ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: NOW });
    expect(w.asked).toEqual([]);
    expect(w.ephemerals).toHaveLength(1);
  });
});

describe("what stays on the whole ingress", () => {
  it("a button that opens a form is answered by the full path while Slack waits (it needs its trigger), not handed to the copy", async () => {
    const w = world();
    const request = requestOf(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4, d: DIGEST, n: 1 }));
    await w.entry(request);
    expect(w.entryHandOffs).toEqual([]);
    expect(w.loadFull).toHaveBeenCalledTimes(1);
  });

  it("an older card's Stop keeps its own path, which answers while Slack waits (the Quick, Full and Just answer choices are handed on: slack-choice-fast-ack.test.ts)", async () => {
    const w = world();
    await w.entry(requestOf(payloadOf("agentx_workflow_stop", { taskId: TASK })));
    expect(w.entryHandOffs).toEqual([]);
    expect(w.loadFull).toHaveBeenCalledTimes(1);
  });

  it("a press the copy's stricter reading refuses (a value the registry cannot read) is run by the full path in the copy, which tells the person, and is not dropped", async () => {
    const w = world();
    const request = requestOf(payloadOf("rovara_task:plan.approve", { t: "not-a-task", r: 4 }));
    await w.entry(request);
    // The entry cannot read the registry's schema, so it hands the press on; the copy's reading refuses it and the first look's path answers it.
    expect(w.entryHandOffs).toHaveLength(1);
    await w.entry({ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: NOW });
    expect(w.tookPresses).toEqual([]);
    expect(w.asked).toEqual([]);
    expect(w.ephemerals).toHaveLength(1);
  });
});
