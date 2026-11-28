// #1668: every Slack request queue entry point on a company install goes to the company's own services, and the thread always hears something.
// On 0.5.20 a "Just answer" press reached the chat agent, whose first control-plane call (the thread workspace, which finds a project by name alone) was refused 403. SQS redelivered the message into
// the same refusal, the log said only `errorName: "Error"`, and the thread heard nothing. Here the control plane's client refuses every old route exactly as 0.5.20's broker does; the test fails if
// any entry point touches one.
import { describe, expect, it } from "vitest";
import type { SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  ANSWER_WORDS, SLACK_ANSWER_WORDS, TASK_NOTE_SAVED_TEXT, routeOf, taskQuestionAttributes, taskQuestionOf,
  type RequestRouteKind, type RequestRouteOutcome, type SlackAnswerResult, type SlackRequestMessage,
} from "@agentx/contracts";
import { createAnswerQueue } from "../../packages/broker/src/aws/slack-ingress.js";
import { answerRequestEventId } from "../../packages/broker/src/aws/slack-workflow-choice.js";
import { ServiceRequestError } from "../../packages/slack-service/src/error-fields.js";
import { createAnswerDoor } from "../../packages/slack-service/src/slack-answer-door.js";
import { processGroup, type QueueMessage } from "../../packages/slack-service/src/slack-consumer.js";
import { slackQueueHandler } from "../../packages/slack-service/src/slack-queue.js";

const THREAD = { teamId: "T0COMPANY01", channelId: "C0DDIA00001", threadTs: "1700000000.000100" };
const USER = "U0OWNER0001";
const CHOICE = "3d3cdeb7-1e2d-5041-8773-4378e80f4c63";
const NO_COMPANY = "This request names no company, so it cannot reach a project: every project belongs to a company now. Use the project from its company.";
const ANSWER: SlackAnswerResult = {
  status: "answered",
  answer: { threadId: "T0COMPANY01.C0DDIA00001.1700000000.000100", outcome: "answered", text: "Chapter 5 covers replication.", unconfirmed: [], sources: [], wikiPages: [] },
};

function install(options: { route?: { kind: RequestRouteKind; outcome: RequestRouteOutcome }; answer?: () => Promise<SlackAnswerResult> } = {}) {
  const posted: string[] = [];
  const privately: string[] = [];
  const oldRoutes: string[] = [];
  const asked: string[] = [];
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  let finished = 0;
  // The Slack thread's control-plane client as 0.5.20's broker answers it: the answer service and the Quick start are served; every other route (the chat agent's) is refused.
  const api = () => new Proxy({
    askAnswer: async (input: { question: string }) => { asked.push(input.question); return options.answer === undefined ? ANSWER : options.answer(); },
    startQuickFromIntake: async () => ({ started: false as const, reason: "start_refused" as const }),
  }, {
    get(target, property) {
      if (property in target) return target[property as keyof typeof target];
      if (typeof property === "string" && property !== "then") oldRoutes.push(property);
      return async () => { throw new ServiceRequestError(`thread workspace request failed: FORBIDDEN ${NO_COMPANY}`, 403, "FORBIDDEN"); };
    },
  });
  const log = (event: string, fields: Record<string, unknown>) => { logs.push({ event, fields: { ...fields } }); };
  const door = createAnswerDoor({
    api,
    post: async (_thread, text) => { posted.push(text); return "1700000001.000100"; },
    choices: { save: async () => "saved", attachMessage: async () => undefined, discard: async () => undefined },
    log,
  });
  const handler = slackQueueHandler({
    routing: () => ({
      ...(options.route === undefined ? {} : { route: async () => options.route! }),
      offer: async () => { posted.push("<card>"); },
      notify: async (_thread, text) => { posted.push(text); },
      justAnswer: door,
      autoStart: async () => api().startQuickFromIntake(),
      finish: async () => { finished += 1; },
      log,
    }),
    postPrivate: async (_thread, _userId, text) => { privately.push(text); },
  });
  const deleted: string[] = [];
  const queue = { receive: async () => [], delete: async (handle: string) => { deleted.push(handle); }, extendVisibility: async () => undefined };
  // The queue runner exactly as the Slack service runs it, one message at a time.
  const run = (message: SlackRequestMessage, attributes: Pick<QueueMessage, "route" | "taskQuestion"> = {}) => processGroup(queue, handler,
    [{ body: JSON.stringify(message), receiptHandle: `rh-${message.eventId}`, groupId: "g", receiveCount: 1, ...attributes }],
    { maxReceiveCount: 5, visibilitySeconds: 900, heartbeatMilliseconds: 60_000 }, log);
  return { run, posted, privately, oldRoutes, asked, logs, deleted, finished: () => finished };
}

const request = (text: string, eventId = "Ev0CMNB4F02J"): SlackRequestMessage => ({ version: 1, eventId, thread: THREAD, userId: USER, text, receivedAt: "2026-11-28T22:00:38.000Z" });

/** What the Slack ingress puts on the queue for "Just answer" (the card's button or a typed `answer`), read back the way the Slack service reads it. */
async function justAnswerAsQueued(): Promise<{ message: SlackRequestMessage; attributes: Pick<QueueMessage, "route" | "taskQuestion"> }> {
  const sent: SendMessageCommand[] = [];
  await createAnswerQueue({ sqs: { send: async (command) => { sent.push(command); } }, queueUrl: "https://sqs.invalid/q.fifo", changePending: async () => 1, now: () => Date.parse("2026-11-28T22:00:38.000Z") })(
    { thread: THREAD, userId: USER, text: "what can you do?", eventId: answerRequestEventId(CHOICE) });
  const input = sent[0]!.input;
  const route = routeOf(input.MessageAttributes);
  const taskQuestion = taskQuestionOf(input.MessageAttributes);
  return { message: JSON.parse(input.MessageBody!) as SlackRequestMessage, attributes: { ...(route === undefined ? {} : { route }), ...(taskQuestion === undefined ? {} : { taskQuestion }) } };
}

describe("Slack request queue on a company install (#1668)", () => {
  it("\"Just answer\", as the ingress queues it, is answered by the answer service in the thread and never reaches the chat agent", async () => {
    const world = install();
    const queued = await justAnswerAsQueued();
    await world.run(queued.message, queued.attributes);
    expect(world.asked).toEqual(["what can you do?"]);
    expect(world.posted).toEqual(["Chapter 5 covers replication."]);
    expect(world.oldRoutes).toEqual([]);
    // Done: deleted from the queue (no redelivery) and counted as finished.
    expect(world.deleted).toEqual([`rh-${queued.message.eventId}`]);
    expect(world.finished()).toBe(1);
  });

  it.each(["chat: summarise chapter 5", "and what about leader election?"])("an unrouted request (%j: a `chat:` request or a plain reply in a thread) goes to the answer service too", async (text) => {
    const world = install();
    await world.run(request(text));
    expect(world.asked).toHaveLength(1);
    expect(world.posted).toEqual(["Chapter 5 covers replication."]);
    expect(world.oldRoutes).toEqual([]);
  });

  it("a routed question is answered, and a routed request the classifier could not read gets the card (the first mention on 0.5.20)", async () => {
    const question = install({ route: { kind: "question", outcome: "ok" } });
    await question.run(request("what does chapter 5 cover?"), { route: "suggest" });
    expect(question.posted).toEqual(["Chapter 5 covers replication."]);
    const timeout = install({ route: { kind: "unclear", outcome: "timeout" } });
    await timeout.run(request("what can you do with the ddia notes"), { route: "suggest" });
    expect(timeout.posted).toEqual(["<card>"]);
    expect([...question.oldRoutes, ...timeout.oldRoutes]).toEqual([]);
  });

  it.each([
    ["no_role", SLACK_ANSWER_WORDS.noRole], ["not_available", SLACK_ANSWER_WORDS.notAvailable], ["bad_question", SLACK_ANSWER_WORDS.badQuestion],
  ] as const)("a decline (%s) is said in the thread, for a routed question and for \"Just answer\" alike", async (reason, words) => {
    for (const attributes of [{ route: "suggest" as const }, {}]) {
      const world = install({ route: { kind: "question", outcome: "ok" }, answer: async () => ({ status: "declined", reason }) });
      await world.run(request("what does chapter 5 cover?"), attributes);
      expect(world.posted).toEqual([words]);
      expect(world.oldRoutes).toEqual([]);
      expect(world.finished()).toBe(1);
    }
  });

  it("an answer service that fails is said in fixed words, the request is done (no redelivery into the same failure), and the log names the refusal", async () => {
    const world = install({ answer: async () => { throw new ServiceRequestError(`answer request failed: FORBIDDEN ${NO_COMPANY}`, 403, "FORBIDDEN"); } });
    const queued = await justAnswerAsQueued();
    await world.run(queued.message, queued.attributes);
    expect(world.posted).toEqual([ANSWER_WORDS.unavailable]);
    expect(world.deleted).toHaveLength(1);
    expect(world.logs.find((line) => line.event === "answer.failed")?.fields).toEqual({ eventId: queued.message.eventId, errorName: "ServiceRequestError", status: 403, errorCode: "FORBIDDEN" });
    expect(JSON.stringify(world.logs)).not.toContain("names no company");
  });

  it("a task-thread question (only an old-engine task sends one) is not run: its sender is told privately the note is saved", async () => {
    const world = install();
    const attributes = taskQuestionOf(taskQuestionAttributes({ taskId: "4b6c3a1e-0000-4000-8000-000000000001", noteTs: "1700000002.000100", chat: false }))!;
    await world.run(request("is this done yet?"), { taskQuestion: attributes });
    expect(world.privately).toEqual([TASK_NOTE_SAVED_TEXT]);
    expect(world.posted).toEqual([]);
    expect(world.asked).toEqual([]);
    expect(world.oldRoutes).toEqual([]);
    expect(world.finished()).toBe(1);
  });
});

describe("a message that still fails is named in the log (#1668)", () => {
  it("message.retry_scheduled carries the control plane's status and error code, never its message", async () => {
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    await processGroup({ receive: async () => [], delete: async () => undefined, extendVisibility: async () => undefined },
      async () => { throw new ServiceRequestError(`thread workspace request failed: FORBIDDEN ${NO_COMPANY}`, 403, "FORBIDDEN"); },
      [{ body: JSON.stringify(request("hi there")), receiptHandle: "rh", groupId: "g", receiveCount: 1 }],
      { maxReceiveCount: 5, visibilitySeconds: 900, heartbeatMilliseconds: 60_000 }, (event, fields) => { logs.push({ event, fields: { ...fields } }); });
    expect(logs).toEqual([{ event: "message.retry_scheduled", fields: { receiveCount: 1, errorName: "ServiceRequestError", status: 403, errorCode: "FORBIDDEN" } }]);
  });
});
