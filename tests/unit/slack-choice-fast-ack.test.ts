// COLDSTART-1208 (choice buttons): a press of Quick, Full or Just answer (`agentx_workflow_path_*`) is acknowledged by the Slack Lambda's entry (empty 200) before the whole ingress is loaded, and the copy of the entry records the
// choice. This drives the entry, the real interactivity handler, the real choice store (a DynamoDB double with the real conditional write) and the start together, with the Slack calls recorded, to show what a person sees:
// the card's "Starting this on Quick" and "chose Quick" lines, the one start, the refusal of a second press and of a teammate. Typed replies (`quick`, `full`, `answer`) are Slack events, which the entry hands off at once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workflowChoiceKey, type SlackThread } from "@agentx/contracts";
import type * as SlackPerson from "../../packages/broker/src/aws/slack-person.js";
import type * as SlackWorkspaceTokens from "../../packages/broker/src/aws/slack-workspace-tokens.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const identity = vi.fn<(...args: unknown[]) => Promise<unknown>>();
vi.mock("../../packages/broker/src/aws/slack-person.js", async (importOriginal) => ({ ...(await importOriginal<typeof SlackPerson>()), slackCompanyIdentity: (...args: unknown[]) => identity(...args) }));
vi.mock("../../packages/broker/src/aws/slack-workspace-tokens.js", async (importOriginal) => ({ ...(await importOriginal<typeof SlackWorkspaceTokens>()), slackWorkspaceToken: async () => "xoxb-test" }));

const { createSlackAckHandler } = await import("../../packages/broker/src/aws/slack-ack-handler.js");
const { createSlackInteractivityHandler, workflowSlackHandlers } = await import("../../packages/broker/src/aws/slack-interactivity.js");
const { createDynamoWorkflowChoiceStore, handOffChosenWorkflow, answerChosenRequest, runHandedOffWorkflowStart, workflowChoiceRefusal } = await import("../../packages/broker/src/aws/slack-workflow-choice.js");
const { signedSlackRequest, slackEventEnvelope } = await import("../support/slack-deliveries.js");

const TEAM = "T0BSHLLUGBD";
const CHANNEL = "C0123456789";
const THREAD_TS = "1695500000.000777";
const THREAD: SlackThread = { teamId: TEAM, channelId: CHANNEL, threadTs: THREAD_TS };
const ASKER = "U0ASKER0001";
const TEAMMATE = "U0MATE00001";
const NOW = Date.parse("2026-12-09T14:00:00.000Z");
// Built at run time: a public repository refuses key-shaped strings in source.
const SIGNING = ["choice", "fast", "ack", "material"].join("-");
const QUESTION_TS = "1695500001.000002";

const payloadOf = (actionId: string, choiceId: string, user = ASKER) => ({
  type: "block_actions", team: { id: TEAM }, user: { id: user, team_id: TEAM }, channel: { id: CHANNEL }, trigger_id: "1000.abc",
  container: { channel_id: CHANNEL, message_ts: QUESTION_TS, thread_ts: THREAD_TS }, message: { ts: QUESTION_TS, thread_ts: THREAD_TS, text: "Quick or Full?" },
  actions: [{ action_id: actionId, value: JSON.stringify({ choiceId }), action_ts: "1695500002.000003" }], response_url: "https://hooks.slack.com/actions/T/1/x",
});
const requestOf = (payload: unknown) => {
  const signed = signedSlackRequest(payload, { secret: SIGNING, nowMs: NOW, form: true });
  return { version: "2.0", rawPath: "/v1/slack/interactions", headers: signed.headers, body: signed.body, isBase64Encoded: false, requestContext: signed.requestContext };
};
const copyOf = (request: unknown, ackedAt = NOW) => ({ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt });

/** Both halves of the Lambda: the entry (what Slack waits for) and the copy it invokes later, which loads the whole ingress. The choice store is the real one over a table double. */
async function world() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const db = new FakeDynamoDb();
  const store = createDynamoWorkflowChoiceStore({ documentClient: db, tableName: "threads", now: () => Date.now() });
  const saved = await store.save({ thread: THREAD, userId: ASKER, instructions: "fix the typo in the readme" });
  const choiceId = saved.choiceId;
  const ephemerals: string[] = [];
  const replaced: string[] = [];
  const updated: string[] = [];
  const started: Array<{ path: string; userId: string }> = [];
  const answered: string[] = [];
  const startEvents: Array<Record<string, unknown>> = [];
  const ephemeralTo = async (_url: string, text: string) => { ephemerals.push(text); };
  const startWorkflow = async (input: { workflowPath: string; userId: string }) => { started.push({ path: input.workflowPath, userId: input.userId }); };
  const chosenStart = (event: Parameters<typeof runHandedOffWorkflowStart>[1]) => runHandedOffWorkflowStart({
    store, startWorkflow, updateQuestion: async (input) => { updated.push(input.text); }, respondEphemeral: ephemeralTo, replaceCard: async (_url, message) => { replaced.push(message.text); },
  }, event);
  const workflow = workflowSlackHandlers({
    loadTask: async () => undefined, openView: async () => undefined, submit: async () => undefined, respondEphemeral: ephemeralTo,
    chooseWorkflowPath: (input) => handOffChosenWorkflow({
      store, handOff: async (event) => { startEvents.push(event as unknown as Record<string, unknown>); },
      replaceCard: async (message) => { replaced.push(message.text); },
    }, input),
    answerWorkflowChoice: (input) => answerChosenRequest({ store, enqueueAnswer: async (answer) => { answered.push(answer.text); }, updateQuestion: async (input) => { updated.push(input.text); } }, input),
  });
  const interactivity = createSlackInteractivityHandler({
    workspaces: { requireCompany: async () => "org_testcompany0001" } as never, companies: {} as never, now: () => Date.now(), secrets: async () => ({ signingSecret: SIGNING, botToken: "unused" }),
    handlers: [], workflow, respondEphemeral: ephemeralTo,
  });
  const fullIngress = async (event: unknown) => {
    const carried = event as { source?: string; event?: never; ackedAt: number; takenAt: number };
    if (carried.source === "agentx.slack-ack") return interactivity.takeAcked(carried.event as never, { ackedAt: carried.ackedAt, takenAt: carried.takenAt });
    return interactivity(carried as never);
  };
  const entryHandOffs: Array<Record<string, unknown>> = [];
  const loadFull = vi.fn(async () => fullIngress as never);
  const entry = createSlackAckHandler({ secrets: async () => ({ signingSecret: SIGNING }), handOff: async (event) => { entryHandOffs.push(event as unknown as Record<string, unknown>); }, loadFull, now: () => Date.now() });
  const item = () => db.get(workflowChoiceKey(THREAD).pk, "META") as Record<string, unknown> | undefined;
  return { db, store, choiceId, entry, entryHandOffs, loadFull, ephemerals, replaced, updated, started, answered, startEvents, chosenStart, item, clock: { set now(value: number) { vi.setSystemTime(value); } } };
}

beforeEach(() => { identity.mockReset(); identity.mockResolvedValue({ answer: "linked", companyId: "org_testcompany0001", personId: "person-1", via: "slack" }); });
afterEach(() => { vi.useRealTimers(); });

describe("a press of Quick or Full, from Slack's request to the started task", () => {
  it.each([["agentx_workflow_path_quick", "QUICK", "Quick"], ["agentx_workflow_path_full", "FULL", "Full"]])("%s is answered by the entry at once with nothing loaded and nothing recorded; the copy then records the choice, changes the card and starts the task once", async (actionId, path, word) => {
    const w = await world();
    const request = requestOf(payloadOf(actionId, w.choiceId));
    expect(await w.entry(request)).toEqual({ statusCode: 200, headers: {}, body: "" });
    expect(w.loadFull).not.toHaveBeenCalled();
    expect(w.entryHandOffs).toEqual([{ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: NOW }]);
    // While Slack waited nothing was written: the choice is still waiting, with no path taken.
    expect(w.item()).toMatchObject({ choiceId: w.choiceId, userId: ASKER });
    expect(w.item()?.["selectedPath"]).toBeUndefined();

    // The copy, 2 s later (a cold ingress load): the choice is taken, the card says it is starting, and the start is handed on.
    w.clock.now = NOW + 2_000;
    expect((await w.entry(copyOf(request))).statusCode).toBe(200);
    expect(w.loadFull).toHaveBeenCalledTimes(1);
    expect(w.item()).toMatchObject({ selectedPath: path });
    expect(w.replaced).toEqual([`Starting this on ${word}…`]);
    expect(w.startEvents).toHaveLength(1);
    expect(w.startEvents[0]).toMatchObject({ action: "start-chosen-workflow", userId: ASKER, workflowPath: path, choiceId: w.choiceId, messageTs: QUESTION_TS });

    // The start itself, as the next copy runs it: one task, the choice forgotten, the card updated to say who chose.
    expect(await w.chosenStart(w.startEvents[0] as never)).toBe("started");
    expect(w.started).toEqual([{ path, userId: ASKER }]);
    expect(w.item()).toBeUndefined();
    expect(w.updated).toHaveLength(1);
    expect(w.updated[0]).toContain(`<@${ASKER}> chose ${word}.`);
    // The presser is told privately, as before.
    expect(w.ephemerals).toEqual([`Starting this on ${word}.`]);
  });

  it("Just answer is acknowledged the same way; the copy sends the request to the chat agent once and the card says so", async () => {
    const w = await world();
    const request = requestOf(payloadOf("agentx_workflow_path_answer", w.choiceId));
    expect(await w.entry(request)).toEqual({ statusCode: 200, headers: {}, body: "" });
    expect(w.loadFull).not.toHaveBeenCalled();
    expect(w.answered).toEqual([]);
    await w.entry(copyOf(request));
    expect(w.answered).toEqual(["fix the typo in the readme"]);
    expect(w.updated).toEqual([`<@${ASKER}> asked for an answer. I'll reply here.`]);
    expect(w.item()).toBeUndefined();
  });

  it("is still taken when the asynchronous invoke waited longer than Slack's five minutes, and lost to the failure queue after thirty minutes", async () => {
    const w = await world();
    const request = requestOf(payloadOf("agentx_workflow_path_quick", w.choiceId));
    await w.entry(request);
    w.clock.now = NOW + 20 * 60_000;
    expect((await w.entry(copyOf(request))).statusCode).toBe(200);
    expect(w.item()).toMatchObject({ selectedPath: "QUICK" });

    const late = await world();
    const lateRequest = requestOf(payloadOf("agentx_workflow_path_quick", late.choiceId));
    late.clock.now = NOW + 30 * 60_000 + 1_000;
    await expect(late.entry(copyOf(lateRequest))).rejects.toThrow(/401/);
    expect(late.item()?.["selectedPath"]).toBeUndefined();
    expect(late.startEvents).toEqual([]);
  });

  it("falls back to the whole ingress, which answers while Slack waits, when Lambda did not take the hand-off", async () => {
    const w = await world();
    const failing = createSlackAckHandler({ secrets: async () => ({ signingSecret: SIGNING }), handOff: async () => { throw new Error("throttled"); }, loadFull: w.loadFull, now: () => Date.now() });
    const response = await failing(requestOf(payloadOf("agentx_workflow_path_quick", w.choiceId)));
    expect(response.statusCode).toBe(200);
    expect(w.loadFull).toHaveBeenCalledTimes(1);
    expect(w.item()).toMatchObject({ selectedPath: "QUICK" });
    expect(w.startEvents).toHaveLength(1);
  });
});

describe("only one choice wins", () => {
  it("a second press of the same button is told it is already starting, and the other button that the other choice was picked; one task starts", async () => {
    const w = await world();
    const first = requestOf(payloadOf("agentx_workflow_path_quick", w.choiceId));
    const second = requestOf(payloadOf("agentx_workflow_path_quick", w.choiceId));
    const other = requestOf(payloadOf("agentx_workflow_path_full", w.choiceId));
    for (const request of [first, second, other]) expect((await w.entry(request)).statusCode).toBe(200);
    expect(w.entryHandOffs).toHaveLength(3);
    await w.entry(copyOf(first));
    await w.entry(copyOf(second));
    await w.entry(copyOf(other));
    expect(w.ephemerals).toEqual(["Starting this on Quick.", workflowChoiceRefusal("starting"), workflowChoiceRefusal("other_path")]);
    expect(w.startEvents).toHaveLength(1);
    await w.chosenStart(w.startEvents[0] as never);
    expect(w.started).toEqual([{ path: "QUICK", userId: ASKER }]);
  });

  it("two copies that run at the same time still start one task, and the second press, after the first finished, hears the choice is no longer waiting", async () => {
    const w = await world();
    const a = requestOf(payloadOf("agentx_workflow_path_quick", w.choiceId));
    const b = requestOf(payloadOf("agentx_workflow_path_full", w.choiceId));
    await Promise.all([w.entry(copyOf(a)), w.entry(copyOf(b))]);
    expect(w.startEvents).toHaveLength(1);
    // The winner is told it is starting; the other press, a different button, that the other choice was picked.
    expect(w.ephemerals).toHaveLength(2);
    expect(w.ephemerals).toContain(workflowChoiceRefusal("other_path"));
    await w.chosenStart(w.startEvents[0] as never);
    await w.entry(copyOf(a));
    expect(w.started).toHaveLength(1);
    expect(w.ephemerals.at(-1)).toBe(workflowChoiceRefusal("none"));
  });
});

describe("two copies of the same press at once (Slack's double click, or Lambda's second delivery)", () => {
  it("start one task: the store's conditional write lets one copy take the choice, and the other is told it is already starting", async () => {
    const w = await world();
    const request = requestOf(payloadOf("agentx_workflow_path_quick", w.choiceId));
    await Promise.all([w.entry(copyOf(request)), w.entry(copyOf(request)), w.entry(copyOf(request))]);
    expect(w.startEvents).toHaveLength(1);
    expect(w.replaced).toEqual(["Starting this on Quick…"]);
    expect(w.ephemerals.filter((text) => text === workflowChoiceRefusal("starting"))).toHaveLength(2);
    await w.chosenStart(w.startEvents[0] as never);
    expect(w.started).toEqual([{ path: "QUICK", userId: ASKER }]);
  });
});

describe("a teammate who is not allowed", () => {
  it("is acknowledged with the rest by the entry, and refused by the copy: told privately, nothing taken, the asker's choice still waiting", async () => {
    const w = await world();
    const request = requestOf(payloadOf("agentx_workflow_path_quick", w.choiceId, TEAMMATE));
    expect((await w.entry(request)).statusCode).toBe(200);
    await w.entry(copyOf(request));
    expect(w.ephemerals).toEqual([workflowChoiceRefusal("not_requester")]);
    expect(w.item()?.["selectedPath"]).toBeUndefined();
    expect(w.startEvents).toEqual([]);
    expect(w.replaced).toEqual([]);
    // The asker can still choose.
    const own = requestOf(payloadOf("agentx_workflow_path_full", w.choiceId));
    await w.entry(copyOf(own));
    expect(w.startEvents).toHaveLength(1);
  });

  it("who has not linked their account is refused by the copy's person check, and the choice is not touched", async () => {
    const w = await world();
    identity.mockResolvedValue({ answer: "needs_confirm", companyId: "org_testcompany0001" });
    const request = requestOf(payloadOf("agentx_workflow_path_full", w.choiceId, TEAMMATE));
    await w.entry(copyOf(request));
    expect(w.item()?.["selectedPath"]).toBeUndefined();
    expect(w.startEvents).toEqual([]);
  });

  it("whose signature does not verify against the ack time is never taken", async () => {
    const w = await world();
    const request = requestOf(payloadOf("agentx_workflow_path_quick", w.choiceId));
    const changed = { ...request, body: request.body.replace("quick", "full") };
    await expect(w.entry(copyOf(changed))).rejects.toThrow(/401/);
    expect(w.item()?.["selectedPath"]).toBeUndefined();
  });
});

describe("what the entry does not take", () => {
  it("a choice button whose value names no choice, and an older card's other buttons, stay on the whole ingress", async () => {
    const w = await world();
    const noChoice = { ...payloadOf("agentx_workflow_path_quick", w.choiceId), actions: [{ action_id: "agentx_workflow_path_quick", value: "not json", action_ts: "1.2" }] };
    await w.entry(requestOf(noChoice));
    await w.entry(requestOf(payloadOf("agentx_workflow_stop", w.choiceId)));
    expect(w.entryHandOffs).toEqual([]);
    expect(w.loadFull).toHaveBeenCalledTimes(2);
  });
});

describe("a typed reply (quick, full, answer)", () => {
  it.each(["quick", "full", "answer", "<@UBOT00001> quick"])("`%s` is a Slack event: the entry hands it on and answers 200 with nothing loaded", async (text) => {
    const w = await world();
    const envelope = slackEventEnvelope("Ev0CHOICE001", TEAM, { type: "message", channel: CHANNEL, user: ASKER, ts: "1695500003.000004", thread_ts: THREAD_TS, text });
    const signed = signedSlackRequest(envelope, { secret: SIGNING, nowMs: NOW });
    const request = { version: "2.0", rawPath: "/v1/slack/events", headers: signed.headers, body: signed.body, isBase64Encoded: false, requestContext: signed.requestContext };
    expect(await w.entry(request)).toMatchObject({ statusCode: 200 });
    expect(w.loadFull).not.toHaveBeenCalled();
    expect(w.entryHandOffs).toEqual([{ source: "agentx.slack-ack", kind: "event", event: request, ackedAt: Date.now() }]);
    expect(w.item()?.["selectedPath"]).toBeUndefined();
  });
});
