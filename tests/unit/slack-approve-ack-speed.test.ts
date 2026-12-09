// APPROVE-SPEED-1208: on beta, pressing Approve on a plan card in Slack showed a warning sign next to the buttons (Slack's "no answer in three seconds") and a private "still confirming" note that was not in the thread.
// The first Lambda answered in 3.05 s on a cold start (2.3 s of init + 0.7 s of looking up the workspace, the company and the person) and 1.3 s on a warm one; then the core took 19.8 s, longer than the 6 s wait of the asynchronous half.
// Fixes under test: the press is handed on, and Slack answered with an empty 200, the moment the signature verifies; the thread says who approved once the core took it; a plan's facts are one task's (approve-speed-plan-facts.test.ts).
import { describe, expect, it, vi } from "vitest";
import type { ActionResult } from "@agentx/contracts";
import { createSlackInteractivityHandler } from "../../packages/broker/src/aws/slack-interactivity.js";
import { signedSlackRequest } from "../support/slack-deliveries.js";
import { awsTaskActionPress, earlyTaskHandOff, taskActionPressHandler, type TaskActionPressDeps } from "../../packages/broker/src/aws/slack-task-actions.js";

const TASK = "8b579b4b-eaa7-4bf2-87bf-6da86b97c9e6";
const DIGEST = "a".repeat(64);
const TEAM = "T0BSHLLUGBD";
const CHANNEL = "C0123456789";
const THREAD_TS = "1695500000.000777";
const NOW = Date.parse("2026-12-08T17:17:02.000Z");
// Built at run time: a public repository refuses key-shaped strings in source.
const SIGNING = ["approve", "speed", "material"].join("-");

const payloadOf = (actionId: string, value: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: "block_actions", team: { id: TEAM }, user: { id: "U0OWNER0001", team_id: TEAM }, channel: { id: CHANNEL }, trigger_id: "1000.abc",
  container: { channel_id: CHANNEL, message_ts: "1695500001.000002", thread_ts: THREAD_TS }, message: { ts: "1695500001.000002", thread_ts: THREAD_TS, text: "The plan is ready." },
  actions: [{ action_id: actionId, value: JSON.stringify(value), action_ts: "1695500002.000003" }], response_url: "https://hooks.slack.com/actions/T/1/x", ...extra,
});
const signed = (payload: unknown) => signedSlackRequest(payload, { secret: SIGNING, nowMs: NOW, form: true }) as never;

/** The Lambda's handler with every lookup the first look makes counted: the workspace's company, its token, the person. */
function lambda() {
  const lookups: string[] = [];
  const handedOn: Array<{ actionId: string; userId: string }> = [];
  const logged: string[] = [];
  const workspaces = new Proxy({}, { get: (_target, name) => { lookups.push(String(name)); return async () => { throw new Error("the workspace lookup must not run before the ack"); }; } });
  const taskPress = awsTaskActionPress({
    enabled: true, invokeBroker: async () => { throw new Error("the core is never asked while Slack waits"); }, token: async () => "xoxb-test",
    stateTable: { documentClient: { send: async () => ({}) }, tableName: "state" }, log: (event) => { logged.push(event); },
    handOff: async (action) => { handedOn.push({ actionId: action.actionId, userId: action.userId }); },
  });
  const handler = createSlackInteractivityHandler({
    workspaces: workspaces as never, companies: {} as never, now: () => NOW, secrets: async () => ({ signingSecret: SIGNING, botToken: "unused" }), handlers: [],
    taskActions: taskPress?.handler, earlyTaskPress: taskPress?.early, log: (event) => { logged.push(event); },
  });
  return { handler, lookups, handedOn, logged };
}

describe("the Slack ack of a task button that opens no form", () => {
  it("hands the press on and answers 200 with no body BEFORE the workspace, company or person is looked up", async () => {
    const w = lambda();
    const answered = await w.handler(signed(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4, d: DIGEST })));
    expect(answered).toMatchObject({ statusCode: 200, body: "" });
    expect(w.handedOn).toEqual([{ actionId: "rovara_task:plan.approve", userId: "U0OWNER0001" }]);
    expect(w.lookups).toEqual([]);
    expect(w.logged).toContain("interaction.handed_off");
  });

  it("still refuses a request Slack did not sign: nothing is handed on", async () => {
    const w = lambda();
    const forged = signed(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4, d: DIGEST })) as unknown as { headers: Record<string, string> };
    const [signatureHeader] = Object.keys(forged.headers).filter((name) => name.endsWith("signature"));
    const answered = await w.handler({ ...forged, headers: { ...forged.headers, [signatureHeader!]: `v0=${"0".repeat(64)}` } });
    expect(answered.statusCode).toBe(401);
    expect(w.handedOn).toEqual([]);
  });

  it("keeps a button that opens a form with the first look: its trigger lives seconds, so it is not handed on", async () => {
    const w = lambda();
    await w.handler(signed(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4, d: DIGEST, n: 1 })));
    expect(w.handedOn).toEqual([]);
    expect(w.lookups).toContain("requireCompany");
  });
});

describe("what is handed on early", () => {
  const log = vi.fn();
  const parse = (payload: Record<string, unknown>) => {
    const user = payload.user as { id: string; team_id: string };
    const actions = (payload.actions as Array<{ action_id: string; value: string }>).map((entry) => ({
      actionId: entry.action_id, value: entry.value, userId: user.id, userTeamId: user.team_id, workspaceTeamId: (payload.team as { id: string }).id, enterpriseId: "", userEnterpriseId: "", requestStartedAt: NOW,
      thread: { teamId: TEAM, channelId: CHANNEL, threadTs: THREAD_TS }, messageTs: "1.2", messageText: "", responseUrl: "https://hooks.slack.com/x", triggerId: "", actionTs: "1.3",
    }));
    return { actions };
  };
  const body = (payload: unknown) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();

  it("takes only one task button of the registry, from the thread's own workspace", async () => {
    const handOff = vi.fn(async () => undefined);
    const early = earlyTaskHandOff({ handOff, log });
    expect(await early(body(payloadOf("rovara_task:task.stop", { t: TASK, r: 0 })), parse)).toBe(true);
    // An older card's Stop button needs the engine stamp read first; a form button needs its trigger; another workspace's press is answered by the first look in words; two presses and other payloads are not ours.
    expect(await early(body(payloadOf("agentx_workflow_stop", { taskId: TASK })), parse)).toBe(false);
    expect(await early(body(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4, n: 1 })), parse)).toBe(false);
    expect(await early(body(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4 }, { user: { id: "U0GUEST0001", team_id: "T0OTHER0001" } })), parse)).toBe(false);
    expect(await early(body({ ...payloadOf("rovara_task:plan.approve", { t: TASK, r: 4 }), actions: [...payloadOf("a", {}).actions, ...payloadOf("b", {}).actions] }), parse)).toBe(false);
    expect(await early(body({ type: "view_submission" }), parse)).toBe(false);
    expect(await early("payload=not-json", parse)).toBe(false);
    expect(handOff).toHaveBeenCalledTimes(1);
  });

  it("falls back to the first look when the hand-over fails, and says so in the log", async () => {
    const early = earlyTaskHandOff({ handOff: async () => { throw new Error("the invoke was refused"); }, log });
    expect(await early(body(payloadOf("rovara_task:plan.approve", { t: TASK, r: 4, d: DIGEST })), parse)).toBe(false);
    expect(log).toHaveBeenCalledWith("task_action.hand_off_failed", { errorName: "Error", early: true });
  });
});

describe("the thread says who approved", () => {
  const press = {
    actionId: "rovara_task:plan.approve", value: JSON.stringify({ t: TASK, r: 4, d: DIGEST }), userId: "U0OWNER0001", userTeamId: TEAM, workspaceTeamId: TEAM, enterpriseId: "", userEnterpriseId: "", requestStartedAt: Date.now(),
    thread: { teamId: TEAM, channelId: CHANNEL, threadTs: THREAD_TS }, messageTs: "1695500001.000002", messageText: "The plan is ready.", responseUrl: "https://hooks.slack.com/x", triggerId: "T1", actionTs: "1695500002.000003",
  };
  function world(result: ActionResult, post?: TaskActionPressDeps["post"]) {
    const updated: string[] = [];
    const deps: TaskActionPressDeps = {
      ask: vi.fn(async () => ({ mode: "perform" as const, result })), isCoreTask: async () => true, openView: async () => "V0", updateView: async () => undefined, respondEphemeral: async () => undefined,
      update: async (card) => { updated.push(card.text); }, ...(post === undefined ? {} : { post }),
    };
    return { deps, updated };
  }

  it("posts 'Approved by <person>, building now.' in the task's thread once the core started the build, besides the card's own line", async () => {
    const posted: Array<{ channel: string; threadTs: string; text: string }> = [];
    const w = world({ status: "started" }, async (message) => { posted.push(message); });
    await taskActionPressHandler(w.deps).handleHandedOff(press);
    expect(posted).toEqual([{ channel: CHANNEL, threadTs: THREAD_TS, text: "Approved by <@U0OWNER0001>, building now." }]);
    expect(w.updated).toHaveLength(1);
  });

  it("says nothing in the thread for a refusal or a repeat, and a post that fails changes nothing", async () => {
    const posted: string[] = [];
    const refused = world({ status: "refused", code: "TASK_ACTION_STALE" as never, reason: "stale", writes: "none" }, async (message) => { posted.push(message.text); });
    await taskActionPressHandler(refused.deps).handleHandedOff(press);
    const replayed = world({ status: "replayed" }, async (message) => { posted.push(message.text); });
    await taskActionPressHandler(replayed.deps).handleHandedOff(press);
    expect(posted).toEqual([]);
    // Another move the core started (a retry, a stop) is not an approval: the thread is not told one was made.
    const retried = world({ status: "started" }, async (message) => { posted.push(message.text); });
    await taskActionPressHandler(retried.deps).handleHandedOff({ ...press, actionId: "rovara_task:step.retry", value: JSON.stringify({ t: TASK, r: 4 }) });
    expect(retried.updated).toHaveLength(1);
    expect(posted).toEqual([]);
    const failing = world({ status: "started" }, async () => { throw new Error("channel_not_found"); });
    await taskActionPressHandler(failing.deps).handleHandedOff(press);
    expect(failing.updated).toHaveLength(1);
  });
});

describe("the asynchronous half's deadline counts from its own start, not from the ack (COLDSTART-1208, buttons)", () => {
  const press = {
    actionId: "rovara_task:plan.approve", value: JSON.stringify({ t: TASK, r: 4, d: DIGEST }), userId: "U0OWNER0001", userTeamId: TEAM, workspaceTeamId: TEAM, enterpriseId: "", userEnterpriseId: "", requestStartedAt: NOW,
    thread: { teamId: TEAM, channelId: CHANNEL, threadTs: THREAD_TS }, messageTs: "1695500001.000002", messageText: "The plan is ready.", responseUrl: "https://hooks.slack.com/x", triggerId: "T1", actionTs: "1695500002.000003",
  };
  /** A core that fails outright (not a timeout) on every ask, so each ask's wait and the second look can be read; the clock is the test's. */
  function handlerWith(clock: { now: number }, answer: "fail" | "succeed" = "fail") {
    const waits: number[] = [];
    const told: string[] = [];
    const deps: TaskActionPressDeps = {
      now: () => clock.now, isCoreTask: async () => true, openView: async () => "V0", updateView: async () => undefined, update: async () => undefined,
      respondEphemeral: async (_url, text) => { told.push(text); },
      ask: vi.fn(async (_press, timeoutMs: number) => { waits.push(timeoutMs); if (answer === "fail") throw new Error("the broker did not take the press"); return { mode: "perform" as const, result: { status: "started" as const } }; }),
    };
    return { handler: taskActionPressHandler(deps), waits, told };
  }

  it("a copy that started when the ack was made keeps the whole budget: 6 s for the first ask, and a second look with what is left of 8.8 s less the 1.5 s to tell", async () => {
    const clock = { now: NOW };
    const w = handlerWith(clock);
    await w.handler.handleHandedOff({ ...press, takenAt: NOW });
    expect(w.waits).toEqual([6_000, 7_300]);
    expect(w.told).toHaveLength(1);
  });

  it("an ack that was minutes ago costs the copy nothing: the asynchronous wait was not the Lambda's time, so the second look is still made", async () => {
    const clock = { now: NOW + 20 * 60_000 };
    const w = handlerWith(clock);
    await w.handler.handleHandedOff({ ...press, takenAt: NOW + 20 * 60_000 });
    expect(w.waits).toEqual([6_000, 7_300]);
  });

  it("what the copy spent before the ask (loading the ingress, looking the person up) is taken from both asks, so the presser is told inside the deadline", async () => {
    const clock = { now: NOW + 5_000 };
    const w = handlerWith(clock);
    await w.handler.handleHandedOff({ ...press, takenAt: NOW }); // 5 s into the copy: 8.8 - 1.5 - 5 = 2.3 s left
    expect(w.waits).toEqual([2_300, 2_300]);
    expect(w.told).toHaveLength(1);
  });

  it("with less than the least a second look is worth left, the first ask still gets that least, there is no second look, and the presser is told Rovara is still confirming", async () => {
    const clock = { now: NOW + 6_900 };
    const w = handlerWith(clock);
    await w.handler.handleHandedOff({ ...press, takenAt: NOW }); // 8.8 - 1.5 - 6.9 = 0.4 s left
    expect(w.waits).toEqual([800]);
    expect(w.told).toHaveLength(1);
  });

  it("a press handed on by the first look has no start of the copy's and counts from its own ask, as it always did", async () => {
    const clock = { now: NOW + 600_000 };
    const w = handlerWith(clock);
    await w.handler.handleHandedOff(press);
    expect(w.waits).toEqual([6_000, 7_300]);
  });

  it("a core that answers is asked once, with the first wait", async () => {
    const clock = { now: NOW };
    const w = handlerWith(clock, "succeed");
    await w.handler.handleHandedOff({ ...press, takenAt: NOW });
    expect(w.waits).toEqual([6_000]);
  });
});
