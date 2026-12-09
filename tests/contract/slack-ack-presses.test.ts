// COLDSTART-1208 (buttons): the Slack Lambda's entry acknowledges a press of a task button that opens no form before it loads the whole ingress. The list of those buttons is written out by hand in a module that imports no
// contracts, so this test pins it to the contracts' registry: a new action fails here until it is added to the list or left out on purpose.
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import * as contracts from "@agentx/contracts";
import { TASK_ACTION_IDS, WORKFLOW_PATH_ANSWER_ACTION, WORKFLOW_PATH_FULL_ACTION, WORKFLOW_PATH_QUICK_ACTION, taskActionButtonId, taskActionOfButtonId } from "@agentx/contracts";
import { createSlackAckHandler, SLACK_INTERACTIONS_PATH, type SlackAckDependencies } from "../../packages/broker/src/aws/slack-ack-handler.js";
import { isHandedOffSlackPress, isNoFormPress, NO_FORM_TASK_BUTTON_IDS, WORKFLOW_CHOICE_BUTTON_IDS, type HandedOffSlackPress } from "../../packages/broker/src/aws/slack-ack-presses.js";
import { validSignature, validSignatureAtAck } from "../../packages/broker/src/aws/slack-signing.js";
import { pressedOf } from "../../packages/broker/src/aws/slack-task-actions.js";
import { signedSlackRequest } from "../support/slack-deliveries.js";

const TASK = "8b579b4b-eaa7-4bf2-87bf-6da86b97c9e6";
const NOW_SECONDS = 1_800_000_000;
const NOW = NOW_SECONDS * 1_000;
const signingSecret = "signing-secret-of-16-or-more";

const plainValue = JSON.stringify({ t: TASK, r: 3, d: "a".repeat(64) });
const formValue = JSON.stringify({ t: TASK, r: 3, d: "a".repeat(64), n: 1 });
const bodyOf = (payload: unknown) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
const pressPayload = (actionId: string, value: string, extra: Record<string, unknown> = {}) => ({
  type: "block_actions", team: { id: "T0BSHLLUGBD" }, user: { id: "U0OWNER0001", team_id: "T0BSHLLUGBD" }, trigger_id: "1000.abc", response_url: "https://hooks.slack.com/actions/T/1/x",
  actions: [{ action_id: actionId, value, action_ts: "1.2" }], ...extra,
});

describe("the list of buttons the entry acknowledges", () => {
  const expected = TASK_ACTION_IDS.map(taskActionButtonId).filter((actionId) => taskActionOfButtonId(actionId) !== undefined && pressedOf({ actionId, value: plainValue })?.dialog === false);

  it("is exactly the registry's buttons whose press opens no form (a new action fails here until the list says so)", () => {
    expect(expected.length).toBe(TASK_ACTION_IDS.length);
    expect([...NO_FORM_TASK_BUTTON_IDS].sort()).toEqual([...expected].sort());
  });

  it("agrees with the press reading on the part of a button's value that says it opens a form: a value with n is a form for every button", () => {
    for (const actionId of NO_FORM_TASK_BUTTON_IDS) {
      expect(pressedOf({ actionId, value: formValue })?.dialog).toBe(true);
      expect(isNoFormPress(bodyOf(pressPayload(actionId, formValue)))).toBe(false);
      expect(isNoFormPress(bodyOf(pressPayload(actionId, plainValue)))).toBe(true);
    }
  });

  it("takes one press of a listed button and nothing else", () => {
    const listed = "rovara_task:plan.approve";
    expect(isNoFormPress(bodyOf(pressPayload(listed, plainValue)))).toBe(true);
    // another button, an older card's Stop, a choice button this release does not know, and a button of the registry this release does not know
    for (const other of ["agentx_workflow_stop", "agentx_workflow_path_other", "rovara_task:plan.unknown", "rovara_link:unlink", "details"]) expect(isNoFormPress(bodyOf(pressPayload(other, plainValue)))).toBe(false);
    // two presses, none, or a payload that is not a press
    expect(isNoFormPress(bodyOf(pressPayload(listed, plainValue, { actions: [pressPayload(listed, plainValue).actions[0], pressPayload(listed, plainValue).actions[0]] })))).toBe(false);
    expect(isNoFormPress(bodyOf(pressPayload(listed, plainValue, { actions: [] })))).toBe(false);
    expect(isNoFormPress(bodyOf({ type: "view_submission", view: { callback_id: "rovara_task_form" } }))).toBe(false);
    expect(isNoFormPress(bodyOf({ type: "shortcut" }))).toBe(false);
    // a payload of another type that carries one listed action (a legacy message button, a block suggestion) is not a press of a task button
    for (const type of ["interactive_message", "block_suggestion", "message_action"]) expect(isNoFormPress(bodyOf({ ...pressPayload(listed, plainValue), type }))).toBe(false);
    // a value that is not an object, not JSON, or not a string
    for (const value of ["not json", "[1]", "null", "7"]) expect(isNoFormPress(bodyOf(pressPayload(listed, value)))).toBe(false);
    expect(isNoFormPress(bodyOf({ ...pressPayload(listed, plainValue), actions: [{ action_id: listed, value: 7 }] }))).toBe(false);
    // a body that is not a form with a payload, or whose payload is not JSON
    for (const raw of ["", "payload=", "payload=%7Bnot", "command=%2Frovara&text=help", JSON.stringify(pressPayload(listed, plainValue))]) expect(isNoFormPress(raw)).toBe(false);
  });
});

describe("the list of choice buttons the entry acknowledges (Quick, Full, Just answer)", () => {
  const choiceValue = JSON.stringify({ choiceId: TASK });
  // The contracts' own constants, and every other export of theirs that is an `agentx_workflow_path_` button id: a fourth button added there fails here until the entry's list says so.
  const exported = Object.values(contracts as unknown as Record<string, unknown>).filter((value): value is string => typeof value === "string" && value.startsWith("agentx_workflow_path_"));

  it("is exactly the contracts' choice button ids, and every such id the contracts export", () => {
    expect([...WORKFLOW_CHOICE_BUTTON_IDS].sort()).toEqual([WORKFLOW_PATH_ANSWER_ACTION, WORKFLOW_PATH_FULL_ACTION, WORKFLOW_PATH_QUICK_ACTION].sort());
    expect([...WORKFLOW_CHOICE_BUTTON_IDS].sort()).toEqual([...new Set(exported)].sort());
    expect(WORKFLOW_CHOICE_BUTTON_IDS.size).toBe(3);
  });

  it("takes one press of each, whose value names its choice, and nothing else that looks like one", () => {
    for (const actionId of WORKFLOW_CHOICE_BUTTON_IDS) {
      expect(isNoFormPress(bodyOf(pressPayload(actionId, choiceValue)))).toBe(true);
      for (const value of ["not json", "[1]", "null", "7", "{}", JSON.stringify({ choiceId: 7 })]) expect(isNoFormPress(bodyOf(pressPayload(actionId, value)))).toBe(false);
      expect(isNoFormPress(bodyOf(pressPayload(actionId, choiceValue, { actions: [] })))).toBe(false);
      expect(isNoFormPress(bodyOf(pressPayload(actionId, choiceValue, { type: "interactive_message" })))).toBe(false);
      const twice = pressPayload(actionId, choiceValue).actions[0];
      expect(isNoFormPress(bodyOf(pressPayload(actionId, choiceValue, { actions: [twice, twice] })))).toBe(false);
    }
    // a task button's value is read by its own rule: `n` opens a form, a choice id does not make a task button's value pass
    expect(isNoFormPress(bodyOf(pressPayload("rovara_task:plan.approve", choiceValue)))).toBe(true);
    expect(isNoFormPress(bodyOf(pressPayload("agentx_workflow_path_quick_extra", choiceValue)))).toBe(false);
  });

  it("is acknowledged by the entry with an empty 200 and handed on with the ack time, as a task button is", async () => {
    for (const actionId of WORKFLOW_CHOICE_BUTTON_IDS) {
      const full = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
      const { handler, handedOff, loadFull } = entry(full);
      const request = pressRequest(pressPayload(actionId, choiceValue));
      expect(await handler(request)).toEqual({ statusCode: 200, headers: {}, body: "" });
      expect(handedOff).toEqual([{ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: NOW }]);
      expect(loadFull).not.toHaveBeenCalled();
    }
  });

  it("is refused by the entry, nothing handed on, when its signature does not verify", async () => {
    const full = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
    const { handler, handedOff } = entry(full);
    const request = pressRequest(pressPayload("agentx_workflow_path_quick", choiceValue), { secret: "another-signing-secret-of-16" });
    expect((await handler(request)).statusCode).toBe(401);
    expect(handedOff).toEqual([]);
    expect(full).not.toHaveBeenCalled();
  });
});

describe("the signature check made against the time the entry acknowledged the request", () => {
  const body = bodyOf(pressPayload("rovara_task:plan.approve", plainValue));
  const sign = (timestamp: number, text = body, secret = signingSecret) => `v0=${createHmac("sha256", secret).update(`v0:${String(timestamp)}:${text}`).digest("hex")}`;
  const at = (ackedAt: unknown, nowMs: number, timestamp = NOW_SECONDS, text = body, signed = sign(timestamp)) => validSignatureAtAck(signingSecret, String(timestamp), signed, text, ackedAt, nowMs);

  it("accepts a request the entry took in Slack's window, however late the copy runs (up to how long Slack keeps the press's response URL, thirty minutes)", () => {
    expect(at(NOW + 1_000, NOW + 1_000)).toBe(true);
    // the plain check refuses it by then: more than five minutes after Slack signed it
    expect(validSignature(signingSecret, String(NOW_SECONDS), sign(NOW_SECONDS), body, NOW + 20 * 60_000)).toBe(false);
    expect(at(NOW + 1_000, NOW + 20 * 60_000)).toBe(true);
    expect(at(NOW + 1_000, NOW + 1_000 + 30 * 60_000)).toBe(true);
  });

  it("refuses a hand-off older than Slack keeps the response URL (thirty minutes), well inside what Lambda keeps an event", () => {
    expect(at(NOW + 1_000, NOW + 1_000 + 30 * 60_000 + 1)).toBe(false);
    expect(at(NOW + 1_000, NOW + 1_000 + 3_600_000)).toBe(false);
    expect(at(NOW + 1_000, NOW + 1_000 + 6 * 3_600_000)).toBe(false);
  });

  it("refuses an ack time that is not within five minutes of the signed timestamp, before or after it: a request cannot be accepted outside the window Slack signed it for", () => {
    const late = NOW + 301_000;
    expect(at(late, late + 1_000)).toBe(false);
    expect(at(NOW - 301_000, NOW + 1_000)).toBe(false);
    expect(at(NOW + 299_000, NOW + 400_000)).toBe(true);
    expect(at(NOW - 299_000, NOW + 400_000)).toBe(true);
  });

  it("refuses an ack time in the future, with two seconds of clock difference between hosts allowed", () => {
    expect(at(NOW + 62_000, NOW + 60_000)).toBe(true);
    expect(at(NOW + 62_001, NOW + 60_000)).toBe(false);
    expect(at(NOW + 250_000, NOW + 60_000)).toBe(false);
  });

  it("refuses an ack time that is not a finite number", () => {
    for (const bogus of [undefined, null, "1800000000000", Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, {}]) expect(at(bogus, NOW + 1_000)).toBe(false);
  });

  it("still holds the HMAC to Slack's own timestamp and the body: another body, secret, timestamp or signature is refused whatever the ack time", () => {
    expect(at(NOW + 1_000, NOW + 2_000, NOW_SECONDS, body + " ")).toBe(false);
    expect(at(NOW + 1_000, NOW + 2_000, NOW_SECONDS, body, sign(NOW_SECONDS, body, "another-signing-secret-1234"))).toBe(false);
    expect(at(NOW + 1_000, NOW + 2_000, NOW_SECONDS, body, sign(NOW_SECONDS - 1))).toBe(false);
    expect(validSignatureAtAck(signingSecret, undefined, sign(NOW_SECONDS), body, NOW, NOW)).toBe(false);
    expect(validSignatureAtAck(signingSecret, String(NOW_SECONDS), undefined, body, NOW, NOW)).toBe(false);
    // a timestamp that is not plain digits would escape the window even with a signature over it
    for (const timestamp of ["NaN", "1.8e9", " 1800000000"]) expect(validSignatureAtAck(signingSecret, timestamp, `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`, body, NOW, NOW)).toBe(false);
  });
});

describe("the hand-off of an acknowledged press", () => {
  it("is recognised only by its own shape, and never from an API Gateway request (which carries a requestContext)", () => {
    const handed = { source: "agentx.slack-ack", kind: "interaction", event: {}, ackedAt: NOW };
    expect(isHandedOffSlackPress(handed)).toBe(true);
    expect(isHandedOffSlackPress({ ...handed, takenAt: NOW + 5 })).toBe(true);
    for (const other of [
      { ...handed, requestContext: { http: { method: "POST" } } }, { ...handed, source: "agentx.slack-adapter" }, { ...handed, kind: "event" }, { ...handed, event: undefined }, { ...handed, event: null },
      { ...handed, ackedAt: "1800000000000" }, { ...handed, ackedAt: Number.NaN }, { ...handed, ackedAt: undefined }, null, "press", undefined,
    ]) expect(isHandedOffSlackPress(other)).toBe(false);
  });
});

/** The entry with its three seams counted, and the clock a test moves. */
function entry(full: (event: never, context?: unknown) => Promise<{ statusCode: number; body?: string }> = async () => ({ statusCode: 200, body: "" }), handOff?: SlackAckDependencies["handOff"]) {
  const clock = { now: NOW };
  const handedOff: Array<Parameters<SlackAckDependencies["handOff"]>[0]> = [];
  const loadFull = vi.fn(async () => full);
  const log = vi.fn();
  const handler = createSlackAckHandler({
    secrets: async () => ({ signingSecret }), loadFull, now: () => clock.now, log,
    handOff: handOff ?? (async (event) => { handedOff.push(event); }),
  });
  return { handler, handedOff, loadFull, log, clock };
}
const interactionOf = (body: string, headers: Record<string, string>, path = SLACK_INTERACTIONS_PATH) => ({ version: "2.0", rawPath: path, headers, body, isBase64Encoded: false, requestContext: { http: { method: "POST" } } });
function pressRequest(payload: unknown, options: { secret?: string; nowMs?: number; path?: string } = {}) {
  const signed = signedSlackRequest(payload, { secret: options.secret ?? signingSecret, nowMs: options.nowMs ?? NOW, form: true });
  return interactionOf(signed.body, signed.headers, options.path);
}

describe("the entry answering a press of a task button that opens no form", () => {
  it("answers an empty 200 after handing the signed request and the ack time to an asynchronous invoke, without loading the whole ingress", async () => {
    const { handler, handedOff, loadFull, log } = entry();
    const request = pressRequest(pressPayload("rovara_task:plan.approve", plainValue));
    expect(await handler(request)).toEqual({ statusCode: 200, headers: {}, body: "" });
    expect(handedOff).toEqual([{ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: NOW }]);
    expect(loadFull).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("press.acknowledged", { handedOff: true });
  });

  it("records the time of the ack as the entry read it, which is the time the signature was checked at", async () => {
    const { handler, handedOff, clock } = entry();
    clock.now = NOW + 123_456;
    await handler(pressRequest(pressPayload("rovara_task:task.stop", JSON.stringify({ t: TASK, r: 0 }))));
    expect((handedOff[0] as HandedOffSlackPress).ackedAt).toBe(NOW + 123_456);
  });

  it("refuses a press Slack did not sign, or signed more than five minutes ago, with nothing handed on and nothing loaded", async () => {
    for (const request of [
      pressRequest(pressPayload("rovara_task:plan.approve", plainValue), { secret: "another-signing-secret-1234" }),
      pressRequest(pressPayload("rovara_task:plan.approve", plainValue), { nowMs: NOW - 301_000 }),
      { ...pressRequest(pressPayload("rovara_task:plan.approve", plainValue)), headers: {} },
      { ...pressRequest(pressPayload("rovara_task:plan.approve", plainValue)), body: bodyOf(pressPayload("rovara_task:plan.reject", plainValue)) },
    ]) {
      const { handler, handedOff, loadFull, log } = entry();
      expect((await handler(request)).statusCode).toBe(401);
      expect(handedOff).toEqual([]);
      expect(loadFull).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("request.rejected", { reason: "invalid_signature" });
    }
  });

  it("gives the press to the whole ingress, as before, when Lambda did not take the hand-off (Slack is still waiting for its answer)", async () => {
    const full = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
    const { handler, loadFull, log } = entry(full, async () => { throw new Error("the invoke was refused"); });
    const request = pressRequest(pressPayload("rovara_task:plan.approve", plainValue));
    expect(await handler(request, { awsRequestId: "r" })).toEqual({ statusCode: 200, body: "{}" });
    expect(full).toHaveBeenCalledWith(request, { awsRequestId: "r" });
    expect(loadFull).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("press.hand_off_failed", {});
  });

  it("keeps everything else on the whole ingress, unchecked by the entry: a button that opens a form, an older card's Stop, a choice button whose value names no choice, a form's submission, a command, two presses", async () => {
    const press = pressPayload("rovara_task:plan.approve", plainValue);
    for (const payload of [
      pressPayload("rovara_task:plan.approve", formValue), pressPayload("agentx_workflow_stop", JSON.stringify({ taskId: TASK })), pressPayload("agentx_workflow_path_quick", "not json"),
      pressPayload("agentx_workflow_path_full", JSON.stringify({ choiceId: 7 })), pressPayload("agentx_workflow_path_answer", "[1]"),
      { type: "view_submission", view: { callback_id: "rovara_task_form" } }, { ...press, actions: [press.actions[0], press.actions[0]] },
    ]) {
      const full = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
      const { handler, handedOff, log } = entry(full);
      // Even a request with no signature at all reaches the whole ingress, which refuses it itself: the entry checks only what it answers.
      const request = interactionOf(bodyOf(payload), {});
      await handler(request);
      expect(full).toHaveBeenCalledWith(request, undefined);
      expect(handedOff).toEqual([]);
      expect(log).not.toHaveBeenCalled();
    }
    const slashCommand = interactionOf("command=%2Frovara&text=help&team_id=T0BSHLLUGBD", {});
    const full = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
    const { handler, handedOff } = entry(full);
    await handler(slashCommand);
    expect(full).toHaveBeenCalledWith(slashCommand, undefined);
    expect(handedOff).toEqual([]);
  });

  it("does not look into a body larger than a press can be", async () => {
    const full = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
    const { handler, handedOff } = entry(full);
    const request = pressRequest({ ...pressPayload("rovara_task:plan.approve", plainValue), padding: "x".repeat(262_144) });
    await handler(request);
    expect(full).toHaveBeenCalledTimes(1);
    expect(handedOff).toEqual([]);
  });

  it("answers an interactivity request whose body is base64 encoded the same way", async () => {
    const { handler, handedOff } = entry();
    const request = pressRequest(pressPayload("rovara_task:plan.approve", plainValue));
    expect((await handler({ ...request, body: Buffer.from(request.body).toString("base64"), isBase64Encoded: true })).statusCode).toBe(200);
    expect(handedOff).toHaveLength(1);
  });
});

describe("the entry taking a handed-off press", () => {
  const request = pressRequest(pressPayload("rovara_task:plan.approve", plainValue));
  const handedOff = (extra: Record<string, unknown> = {}) => ({ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: NOW, ...extra });

  it("gives the whole ingress the carried request with its ack time, and the time the copy started (before the ingress is loaded)", async () => {
    const seen: unknown[] = [];
    const { handler, clock } = entry(async (event) => { seen.push(event); return { statusCode: 200, body: "{}" }; });
    clock.now = NOW + 7 * 60_000;
    expect(await handler(handedOff())).toEqual({ statusCode: 200, body: "{}" });
    expect(seen).toEqual([{ ...handedOff(), takenAt: NOW + 7 * 60_000 }]);
  });

  it("takes the copy's start from its own clock, never from the hand-off (a takenAt the event carries is replaced)", async () => {
    const seen: unknown[] = [];
    const { handler, clock } = entry(async (event) => { seen.push(event); return { statusCode: 200, body: "{}" }; });
    clock.now = NOW + 60_000;
    await handler(handedOff({ takenAt: NOW + 3_600_000 }));
    expect(seen).toEqual([{ ...handedOff(), takenAt: NOW + 60_000 }]);
  });

  it("throws when the ingress refuses the signature (401) or fails (5xx), so Lambda runs it again and then the failure queue and its alarm have it", async () => {
    for (const statusCode of [401, 500, 503]) {
      const { handler } = entry(async () => ({ statusCode, body: "{}" }));
      await expect(handler(handedOff())).rejects.toThrow(String(statusCode));
    }
  });

  it("is not a way around the entry's own check: a request that is not a hand-off is answered as a request (it needs its signature), whatever fields it carries", async () => {
    const { handler, handedOff: sent, loadFull } = entry();
    const forged = { ...pressRequest(pressPayload("rovara_task:plan.approve", plainValue), { secret: "another-signing-secret-1234" }), source: "agentx.slack-ack", kind: "interaction", ackedAt: NOW };
    expect((await handler(forged)).statusCode).toBe(401);
    expect(sent).toEqual([]);
    expect(loadFull).not.toHaveBeenCalled();
  });
});
