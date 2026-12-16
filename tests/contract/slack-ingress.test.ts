import { createHash, createHmac } from "node:crypto";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import { CLOSED_SHARED_NOTICE, SlackRequestMessageSchema, VIEW_ONLY_NOTICE, sharedNoticeClaim, sharedNoticeKey, taskQuestionAttributes, taskQuestionOf, type SlackRequestMessage, type TaskQuestionRoute } from "../../packages/contracts/src/index.js";
import {
  captureFeedbackNoteThroughBroker,
  createSlackAdapterFront,
  createSlackIngressHandler,
  parseSlackSecrets,
  recordThreadNoteThroughBroker,
  stopTaskThroughBroker,
  SLACK_CHANNEL_NOT_BOUND_NOTICE,
  SLACK_TASK_THREADS_OFF_NOTICE,
  NO_REQUEST_TO_START_NOTICE,
  NO_REQUEST_TO_START_THREADS_OFF_NOTICE,
  STOP_ALREADY_ENDED_NOTICE,
  STOP_CLOSED_NOTICE,
  STOP_CLOSE_CHANGED_NOTICE,
  STOP_CLOSE_FAILED_NOTICE,
  STOP_CLOSE_ON_WEB_NOTICE,
  STOP_OWNER_ONLY_NOTICE,
  SlackWorkflowStartError,
  slackIngressSettings,
  validSignature,
} from "../../packages/broker/src/aws/slack-ingress.js";
import type { SlackMemberCheck } from "../../packages/broker/src/aws/slack-members.js";
import { WORKFLOW_CHOICE_WAITING_NOTICE, WorkflowChoiceWaitingError, choiceWordsNotice, workflowChoiceRefusal, workflowStartedNotice, workflowStartFailureNotice, type SlackQueuedNotice, type WorkflowChoiceOutcome, type WorkflowChoiceResult } from "../../packages/broker/src/aws/slack-workflow-choice.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { chatPostEphemeral } from "../../packages/broker/src/aws/slack-web.js";
import { StrictSlackWeb } from "../support/strict-slack.js";
import { slackRequestWorkspace } from "../../packages/broker/src/aws/slack-person.js";
import { slackCompanyFake, TEST_COMPANY } from "../support/slack-company-fake.js";

const signingSecret = "8f742231b10e8888abcd99yyyzzz85a5";
const team = "T0BSHLLUGBD";
const channel = "C0123456789";
const bot = "U0BOT000001";
const pratik = "U0123456789";
const nowSeconds = 1_758_657_600;

function harness(options: {
  bound?: boolean;
  failEnqueue?: number;
  appPosted?: { accept: boolean; members?: Record<string, SlackMemberCheck>; checkThrows?: boolean };
  failPost?: boolean;
  turnsPerMinute?: number;
  failCount?: number;
  failRelease?: number;
  failDecrement?: number;
  stop?: { outcome?: "CANCEL_REQUESTED" | "NOTHING_RUNNING" | "NOT_OWNER" | "CLOSED" | "CLOSE_ON_WEB" | "CLOSE_CHANGED" | "CLOSE_FAILED" | "ALREADY_ENDED" | "OWNER_ONLY"; pageUrl?: string; throws?: boolean };
  workflowStart?: { throws?: boolean; errorCode?: string; /** The broker said the task waits in line, and why (with the holders). */ queue?: SlackQueuedNotice };
  workflowChoice?: { throws?: boolean; waiting?: boolean };
  workflowSelection?: { outcome?: WorkflowChoiceResult; throws?: boolean; errorCode?: string };
  /** threadTs to the requester of the Quick or Full choice waiting there. */
  pendingChoice?: Record<string, string>;
  shared?: { threads: Record<string, { mode: "view" | "continue"; closed?: boolean; taskId?: string; workflowThread?: true }>; lookupThrows?: boolean; claimThrows?: boolean; /** SLACK-UX-1207: the deployment has no claim for the one "Already started" notice; `startedClaimThrows`: it cannot be made. */ noStartedClaim?: boolean; startedClaimThrows?: boolean; /** JOURNEY-CODE J10: the deployment has no claim for the one "mention @Rovara to answer" hint, or it cannot be made. */ noHintClaim?: boolean; hintClaimThrows?: boolean };
  feedbackCapture?: { captured?: boolean; throws?: boolean };
  threadNote?: { outcome?: "captured" | "duplicate" | "refused" | "small_talk"; throws?: boolean; /** L4-U5d: what a core task's answer adds (`notice`, `core`). */ extra?: Record<string, unknown> };
  /** Task 21: plain top-level requests are queued for the Slack service to route; `fail` routes throw first. */
  routing?: { fail?: number };
  /** Task 21: the requester's typed `answer` sends the waiting request to the chat agent. */
  answerChoice?: { outcome?: WorkflowChoiceOutcome };
  /** Task 21: the waiting choice is a routed card (it carries a suggestion), so it also takes `answer`. */
  suggestedChoice?: boolean;
  /** The routed card's suggestion, which says what its Start button takes (small_change: Quick, large_change: Full, unclear: no Start). */
  suggestion?: "small_change" | "large_change" | "unclear";
  /** The waiting choice is an answer's own offer (one button, Start a Quick task). */
  fromAnswer?: boolean;
} = {}) {
  const stopCalls: Array<{ thread: unknown; userId: string }> = [];
  const workflowStarts: Array<{ thread: unknown; userId: string; instructions: string; requestId: string }> = [];
  const workflowChoices: Array<{ thread: unknown; userId: string; instructions: string; requestId: string }> = [];
  const workflowSelections: Array<{ thread: unknown; userId: string; workflowPath: "QUICK" | "FULL" }> = [];
  const pendingLookups: string[] = [];
  const feedbackNotes: Array<Record<string, unknown>> = [];
  const routed: Array<{ message: SlackRequestMessage; groupId: string; taskQuestion?: TaskQuestionRoute }> = [];
  const answers: Array<{ thread: unknown; userId: string }> = [];
  let routeFailures = options.routing?.fail ?? 0;
  const threadNotes: Array<{ taskId: string; thread: unknown; userId: string; messageTs: string; eventId: string; text: string; mention?: true }> = [];
  const startedClaims = new Set<string>();
  const hintClaims = new Set<string>();
  const ephemerals: Array<{ channel: string; threadTs: string; user: string; text: string; blocks?: Array<Record<string, unknown>> }> = [];
  const memberChecks: string[] = [];
  const clock = { seconds: nowSeconds };
  const turnWindows: Array<{ subject: string; windowStart: number; expiresAt: number }> = [];
  const turnReleases: Array<{ subject: string; windowStart: number }> = [];
  const turnCounts = new Map<string, number>();
  // The hourly claim is the one the AWS wiring sends (F13), evaluated by the fake table.
  const threadsTable = new FakeDynamoDb();
  const strict = new StrictSlackWeb();
  const noticedAt = (subject: string) => sharedNoticeKeyItem(threadsTable, subject)?.noticedAt;
  let countFailures = options.failCount ?? 0;
  let decrementFailures = options.failDecrement ?? 0;
  const claimed = new Set<string>();
  const pending = new Map<string, number>();
  const queue: Array<{ message: SlackRequestMessage; groupId: string; queuedBehind?: number }> = [];
  const posts: Array<{ channel: string; threadTs: string; text: string; blocks?: Array<Record<string, unknown>> }> = [];
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  let enqueueFailures = options.failEnqueue ?? 0;
  let releaseFailures = options.failRelease ?? 0;
  // #1650: the workspace reaches Rovara through its company (tests/support/slack-company-fake.ts).
  const handler = createSlackIngressHandler({
    ...slackCompanyFake({ teams: [team], token: () => "xoxb-test" }),
    // B6: a plain copy that names the bot does not wait for its mention-event twin here; the orders of arrival are slack-message-dedupe-1216.test.ts's.
    sleep: async () => undefined,
    secrets: async () => ({ signingSecret, botToken: "xoxb-test" }),
    getBinding: async (teamId, channelId) =>
      options.bound === false || channelId !== channel
        ? undefined
        : { teamId, channelId, projectName: "payments", updatedAt: "2026-09-23T21:00:00.000Z", companyId: TEST_COMPANY },
    claimEvent: async (eventId) => {
      if (claimed.has(eventId)) return false;
      claimed.add(eventId);
      return true;
    },
    releaseEvent: async (eventId) => {
      if (releaseFailures > 0) {
        releaseFailures -= 1;
        throw new Error("DynamoDB unavailable");
      }
      claimed.delete(eventId);
    },
    changePending: async (subject, delta) => {
      const next = (pending.get(subject) ?? 0) + delta;
      pending.set(subject, next);
      return next;
    },
    enqueue: async (message, groupId, queuedBehind) => {
      if (enqueueFailures > 0) {
        enqueueFailures -= 1;
        throw new Error("SQS unavailable");
      }
      queue.push({ message, groupId, queuedBehind });
    },
    postMessage: async (input: { channel: string; threadTs: string; text: string; blocks?: Array<Record<string, unknown>> }) => {
      if (options.failPost) throw new Error("Slack unavailable");
      await strict.postMessage(input);
      posts.push(input);
    },
    postEphemeral: async (input: { channel: string; threadTs: string; user: string; text: string; blocks?: Array<Record<string, unknown>> }) => {
      if (options.failPost) throw new Error("Slack unavailable");
      strict.postEphemeral(input);
      ephemerals.push(input);
    },
    ...(options.shared === undefined ? {} : {
      sharedTask: {
        lookup: async (thread: { threadTs: string }) => {
          if (options.shared?.lookupThrows) throw Object.assign(new Error("DynamoDB unavailable"), { name: "InternalServerError" });
          const found = options.shared?.threads[thread.threadTs];
          return found === undefined ? undefined : { mode: found.mode, closed: found.closed ?? false, ...(found.taskId === undefined ? {} : { taskId: found.taskId }),
            ...(found.workflowThread === true ? { workflowThread: true as const } : {}) };
        },
        ...(options.shared?.noStartedClaim === true ? {} : {
          claimStartedNotice: async (subject: string, claimedTask: string) => {
            if (options.shared?.startedClaimThrows) throw Object.assign(new Error("DynamoDB unavailable"), { name: "InternalServerError" });
            const key = `${subject}#${claimedTask}`;
            if (startedClaims.has(key)) return false;
            startedClaims.add(key);
            return true;
          },
        }),
        ...(options.shared?.noHintClaim === true ? {} : {
          claimAnswerHint: async (subject: string, claimedTask: string) => {
            if (options.shared?.hintClaimThrows) throw Object.assign(new Error("DynamoDB unavailable"), { name: "InternalServerError" });
            const key = `${subject}#${claimedTask}`;
            if (hintClaims.has(key)) return false;
            hintClaims.add(key);
            return true;
          },
        }),
        claimNotice: async (subject: string, now: number, kind: "view" | "closed") => {
          if (options.shared?.claimThrows) throw Object.assign(new Error("DynamoDB unavailable"), { name: "InternalServerError" });
          try {
            await threadsTable.send(new UpdateCommand({ TableName: "threads", ...sharedNoticeClaim(subject, now, kind) }));
            return true;
          } catch (error) {
            if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false;
            throw error;
          }
        },
      },
    }),
    now: () => clock.seconds * 1_000,
    log: (event, fields) => logs.push({ event, fields }),
    ...(options.stop === undefined ? {} : {
      stopTask: async (thread: unknown, userId: string) => {
        stopCalls.push({ thread, userId });
        if (options.stop?.throws) throw new Error("broker unavailable");
        const outcome = options.stop?.outcome ?? "CANCEL_REQUESTED";
        return options.stop?.pageUrl === undefined ? outcome : { outcome, pageUrl: options.stop.pageUrl };
      },
    }),
    ...(options.workflowStart === undefined ? {} : {
      startWorkflow: async (input: { thread: unknown; userId: string; instructions: string; requestId: string }) => {
        workflowStarts.push(input);
        if (options.workflowStart?.throws) throw new SlackWorkflowStartError(options.workflowStart.errorCode ?? "UNKNOWN");
        return options.workflowStart?.queue === undefined ? undefined : { queued: true, queue: options.workflowStart.queue };
      },
    }),
    ...(options.workflowChoice === undefined ? {} : {
      requestWorkflowChoice: async (input: { thread: unknown; userId: string; instructions: string; requestId: string }) => {
        workflowChoices.push(input);
        if (options.workflowChoice?.waiting) throw new WorkflowChoiceWaitingError();
        if (options.workflowChoice?.throws) throw new Error("Slack unavailable");
      },
    }),
    ...(options.workflowSelection === undefined ? {} : {
      chooseWorkflowPath: async (input: { thread: unknown; userId: string; workflowPath: "QUICK" | "FULL" }) => {
        workflowSelections.push(input);
        if (options.workflowSelection?.throws) throw new SlackWorkflowStartError(options.workflowSelection.errorCode ?? "UNKNOWN");
        return options.workflowSelection?.outcome ?? "started";
      },
    }),
    ...(options.pendingChoice === undefined ? {} : {
      pendingWorkflowChoice: async (thread: { threadTs: string }) => {
        pendingLookups.push(thread.threadTs);
        const userId = options.pendingChoice?.[thread.threadTs];
        return userId === undefined ? undefined : { choiceId: "11111111-1111-4111-8111-111111111111", userId, ...(options.suggestedChoice === true || options.suggestion !== undefined ? { suggested: true as const } : {}), ...(options.suggestion === undefined ? {} : { suggestion: options.suggestion }), ...(options.fromAnswer === true ? { fromAnswer: true as const } : {}) };
      },
    }),
    ...(options.routing === undefined ? {} : {
      routeRequest: async (message: SlackRequestMessage, groupId: string, taskQuestion?: TaskQuestionRoute) => {
        if (routeFailures > 0) {
          routeFailures -= 1;
          throw new Error("SQS unavailable");
        }
        routed.push({ message, groupId, ...(taskQuestion === undefined ? {} : { taskQuestion }) });
      },
    }),
    ...(options.answerChoice === undefined ? {} : {
      answerWorkflowChoice: async (input: { thread: unknown; userId: string }) => {
        answers.push(input);
        return options.answerChoice?.outcome ?? "started";
      },
    }),
    ...(options.feedbackCapture === undefined ? {} : {
      captureFeedbackNote: async (input: Record<string, unknown>) => {
        feedbackNotes.push(input);
        if (options.feedbackCapture?.throws) throw new Error("private note body must not appear in this error");
        return { captured: options.feedbackCapture?.captured ?? true };
      },
    }),
    ...(options.threadNote === undefined ? {} : {
      recordThreadNote: async (input: { taskId: string; thread: unknown; userId: string; messageTs: string; eventId: string; text: string; mention?: true }) => {
        threadNotes.push(input);
        if (options.threadNote?.throws) throw new Error("private note body must not appear in this error");
        return { outcome: options.threadNote?.outcome ?? "captured", ...(options.threadNote?.extra ?? {}) };
      },
    }),
    ...(options.turnsPerMinute === undefined ? {} : {
      turnLimit: {
        perMinute: options.turnsPerMinute,
        countTurn: async (subject: string, windowStart: number, expiresAt: number) => {
          if (countFailures > 0) {
            countFailures -= 1;
            throw new Error("DynamoDB unavailable");
          }
          turnWindows.push({ subject, windowStart, expiresAt });
          const key = `${subject}#${windowStart}`;
          turnCounts.set(key, (turnCounts.get(key) ?? 0) + 1);
          return turnCounts.get(key)!;
        },
        releaseTurn: async (subject: string, windowStart: number) => {
          turnReleases.push({ subject, windowStart });
          if (decrementFailures > 0) {
            decrementFailures -= 1;
            throw new Error("DynamoDB unavailable");
          }
          const key = `${subject}#${windowStart}`;
          turnCounts.set(key, (turnCounts.get(key) ?? 0) - 1);
        },
      },
    }),
    ...(options.appPosted === undefined ? {} : {
      appPosted: {
        accept: options.appPosted.accept,
        checkMember: async (userId: string): Promise<SlackMemberCheck> => {
          memberChecks.push(userId);
          if (options.appPosted?.checkThrows) throw new Error("users.info exploded");
          return options.appPosted?.members?.[userId] ?? { outcome: "failed", error: "user_not_found" };
        },
      },
    }),
  });
  return { handler, queue, posts, pending, logs, memberChecks, clock, turnWindows, turnReleases, stopCalls, workflowStarts, workflowChoices, workflowSelections, pendingLookups, feedbackNotes, threadNotes, ephemerals, noticedAt,
    routed, answers, claimedEvents: () => [...claimed] };
}

function sharedNoticeKeyItem(table: FakeDynamoDb, subject: string): { noticedAt?: unknown } | undefined {
  const key = sharedNoticeKey(subject);
  return table.get(key.pk, key.sk);
}

function signedEvent(payload: unknown, options: { timestamp?: number; signature?: string; base64?: boolean } = {}) {
  const body = JSON.stringify(payload);
  const timestamp = String(options.timestamp ?? nowSeconds);
  const signature = options.signature ?? `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return {
    version: "2.0",
    rawPath: "/v1/slack/events",
    headers: { "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": signature },
    body: options.base64 ? Buffer.from(body).toString("base64") : body,
    isBase64Encoded: options.base64 ?? false,
    requestContext: { requestId: "request", http: { method: "POST" } },
  };
}

/** B6: each Slack message has its own ts, and the ingress handles one message (team, channel, ts) once: a test reply gets a ts of its own from its event id (a retry of the event keeps it). */
function replyTs(eventId: string): string {
  let hash = 0;
  for (const letter of eventId) hash = (hash * 31 + letter.charCodeAt(0)) % 900_000;
  return `1695400000.${String(100_000 + hash).padStart(6, "0")}`;
}

function mention(overrides: { event?: Record<string, unknown>; eventId?: string; teamId?: string } = {}) {
  return {
    type: "event_callback",
    team_id: overrides.teamId ?? team,
    event_id: overrides.eventId ?? "Ev0000000001",
    authorizations: [{ team_id: team, user_id: bot, is_bot: true }],
    event: {
      type: "app_mention",
      user: pratik,
      team,
      channel,
      ts: "1695500000.000001",
      text: `<@${bot}> fix the navigation bug`,
      ...overrides.event,
    },
  };
}

async function send(handler: ReturnType<typeof harness>["handler"], event: ReturnType<typeof signedEvent>) {
  const response = await handler(event);
  return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
}

describe("Slack request signatures", () => {
  it("accepts only fresh, correctly signed requests", () => {
    const body = "{}";
    const good = `v0=${createHmac("sha256", signingSecret).update(`v0:${nowSeconds}:${body}`).digest("hex")}`;
    expect(validSignature(signingSecret, String(nowSeconds), good, body, nowSeconds * 1_000)).toBe(true);
    expect(validSignature(signingSecret, String(nowSeconds), good, "{ }", nowSeconds * 1_000)).toBe(false);
    expect(validSignature("other-secret-value-123", String(nowSeconds), good, body, nowSeconds * 1_000)).toBe(false);
    expect(validSignature(signingSecret, String(nowSeconds), good, body, (nowSeconds + 301) * 1_000)).toBe(false);
    expect(validSignature(signingSecret, undefined, good, body, nowSeconds * 1_000)).toBe(false);
    expect(validSignature(signingSecret, "12x", good, body, nowSeconds * 1_000)).toBe(false);
  });

  it("rejects unsigned and stale requests before reading the payload", async () => {
    const { handler, queue } = harness();
    expect((await send(handler, signedEvent(mention(), { signature: "v0=deadbeef" }))).status).toBe(401);
    expect((await send(handler, signedEvent(mention(), { timestamp: nowSeconds - 600 }))).status).toBe(401);
    expect(queue).toHaveLength(0);
  });

  it("answers Slack's URL verification challenge", async () => {
    const { handler } = harness();
    const response = await send(handler, signedEvent({ type: "url_verification", challenge: "challenge-value" }));
    expect(response).toEqual({ status: 200, body: { challenge: "challenge-value" } });
  });

  it("validates the stored secret shape", () => {
    expect(parseSlackSecrets(JSON.stringify({ signingSecret, botToken: "xoxb-1" }))).toEqual({ signingSecret, botToken: "xoxb-1" });
    expect(() => parseSlackSecrets(JSON.stringify({ signingSecret, botToken: "xapp-1" }))).toThrow(/xoxb-/);
    expect(() => parseSlackSecrets(JSON.stringify({ signingSecret: "short", botToken: "xoxb-1" }))).toThrow(/signingSecret/);
  });
});

describe("Slack mention ingress", () => {
  it("captures only an owner's explicit AgentX thread reply for the known task and deduplicates delivery", async () => {
    const taskId = "11111111-1111-4111-8111-111111111111";
    const h = harness({
      shared: { threads: { "1695500000.000001": { mode: "continue", taskId } }, },
      feedbackCapture: { captured: true },
    });
    const payload = mention({ event: { thread_ts: "1695500000.000001", ts: "1695500002.000007", text: `<@${bot}> Please address the second recommendation.` } });
    expect((await send(h.handler, signedEvent(payload))).status).toBe(200);
    expect((await send(h.handler, signedEvent(payload))).status).toBe(200);
    expect(h.feedbackNotes).toEqual([expect.objectContaining({
      taskId, userId: pratik, eventId: "Ev0000000001", messageTs: "1695500002.000007",
      thread: { teamId: team, channelId: channel, threadTs: "1695500000.000001" },
      text: "Please address the second recommendation.",
    })]);
    expect(h.queue).toHaveLength(0);
    expect(h.posts.at(-1)?.text).toContain("Note saved");
    expect(JSON.stringify(h.logs)).not.toContain("second recommendation");
  });

  it("records every reply in a workflow task thread, mention or not, and never asks Slack to retry a refusal", async () => {
    const workflowThread = { "1695500000.000001": { mode: "view" as const, taskId: "11111111-1111-4111-8111-111111111111", workflowThread: true as const } };
    const h = harness({ shared: { threads: workflowThread }, threadNote: { outcome: "captured" } });
    const reply = (eventId: string, event: Record<string, unknown>) => signedEvent(mention({ eventId, event: { thread_ts: "1695500000.000001", ...event } }));
    expect((await send(h.handler, reply("EvNote01", { ts: "1695500002.000007", text: `<@${bot}> Please keep the old flag.` }))).status).toBe(200);
    expect((await send(h.handler, reply("EvNote02", { type: "message", channel_type: "channel", ts: "1695500002.000007", text: `<@${bot}> Please keep the old flag.` }))).status).toBe(200);
    expect((await send(h.handler, reply("EvNote03", { type: "message", channel_type: "channel", user: "U0TEAMMATE1", ts: "1695500003.000001", text: "Also check the mobile layout" }))).status).toBe(200);
    // B6: the mention's plain copy (same ts) is the same message, saved once.
    expect(h.threadNotes.map((note) => [note.userId, note.messageTs, note.text])).toEqual([
      [pratik, "1695500002.000007", "Please keep the old flag."],
      ["U0TEAMMATE1", "1695500003.000001", "Also check the mobile layout"],
    ]);
    expect(h.queue).toHaveLength(0);
    expect(h.posts.map((post) => post.text)).not.toContain(VIEW_ONLY_NOTICE);
    expect(JSON.stringify(h.logs)).not.toContain("old flag");
    const refused = harness({ shared: { threads: workflowThread }, threadNote: { outcome: "refused" } });
    expect((await send(refused.handler, reply("EvNote04", { ts: "1695500004.000001", text: "late note" }))).status).toBe(200);
    const down = harness({ shared: { threads: workflowThread }, threadNote: { throws: true } });
    expect((await send(down.handler, reply("EvNote05", { ts: "1695500005.000001", text: "note" }))).status).toBe(500);
  });

  it("ignores channel messages outside workflow threads without claiming them", async () => {
    const h = harness({ shared: { threads: {} }, threadNote: {} });
    await send(h.handler, signedEvent(mention({ eventId: "EvPlain1", event: { type: "message", thread_ts: "1695500009.000001", ts: "1695500009.000002", text: "unrelated chat" } })));
    await send(h.handler, signedEvent(mention({ eventId: "EvPlain2", event: { type: "message", ts: "1695500010.000001", text: "top level chat" } })));
    await send(h.handler, signedEvent(mention({ eventId: "EvPlain3", event: { type: "message", subtype: "message_changed", thread_ts: "1695500000.000001", ts: "1695500011.000001", text: "edit" } })));
    expect(h.threadNotes).toEqual([]); expect(h.queue).toEqual([]); expect(h.posts).toEqual([]); expect(h.claimedEvents()).toEqual([]);
  });

  it("acknowledges a saved mention privately, stays silent for a plain reply, and releases the claim when saving fails", async () => {
    const threads = { "1695500000.000001": { mode: "view" as const, taskId: "11111111-1111-4111-8111-111111111111", workflowThread: true as const } };
    const h = harness({ shared: { threads }, threadNote: { outcome: "captured" } });
    await send(h.handler, signedEvent(mention({ eventId: "EvAck01", event: { thread_ts: "1695500000.000001", ts: "1695500006.000001", text: `<@${bot}> Keep the copy short.` } })));
    await send(h.handler, signedEvent(mention({ eventId: "EvAck02", event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500006.000002", text: "Agreed" } })));
    expect(h.ephemerals).toEqual([{ channel, threadTs: "1695500000.000001", user: pratik, text: "Saved for the next step." }]);
    expect(h.posts).toEqual([]);
    // A plain reply in a workflow thread is claimed, so Slack's retry of it is not saved twice.
    expect(h.claimedEvents()).toEqual(["EvAck01", "EvAck02"]);
    // The broker cannot be reached: the claim is released, so Slack's retry is handled as new.
    const down = harness({ shared: { threads }, threadNote: { throws: true } });
    const event = signedEvent(mention({ eventId: "EvAck03", event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500006.000003", text: "Retry me" } }));
    expect((await send(down.handler, event)).status).toBe(500);
    expect(down.claimedEvents()).toEqual([]);
    expect(JSON.stringify(down.logs)).not.toContain("Retry me");
    // An empty mention and a bare plain reply save nothing.
    const quiet = harness({ shared: { threads }, threadNote: {} });
    await send(quiet.handler, signedEvent(mention({ eventId: "EvAck04", event: { thread_ts: "1695500000.000001", ts: "1695500006.000004", text: `<@${bot}>   ` } })));
    await send(quiet.handler, signedEvent(mention({ eventId: "EvAck05", event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500006.000005", text: "   " } })));
    expect(quiet.threadNotes).toEqual([]);
    expect(quiet.posts).toEqual([]);
  });

  describe("task-thread mentions sent for a question check after saving", () => {
    const taskId = "11111111-1111-4111-8111-111111111111";
    const threads = { "1695500000.000001": { mode: "view" as const, taskId, workflowThread: true as const } };
    const saved = "Saved for the next step.";
    const reply = (eventId: string, ts: string, text: string, event: Record<string, unknown> = {}) =>
      signedEvent(mention({ eventId, event: { thread_ts: "1695500000.000001", ts, text, ...event } }));

    it("saves the note, then sends one message with the task question route and no immediate ephemeral", async () => {
      const h = harness({ shared: { threads }, threadNote: { outcome: "captured" }, routing: {} });
      expect((await send(h.handler, reply("EvTq0001", "1695500002.000007", `<@${bot}> Why is step two slow?`))).status).toBe(200);
      expect(h.threadNotes.map((note) => [note.messageTs, note.text])).toEqual([["1695500002.000007", "Why is step two slow?"]]);
      expect(h.routed).toHaveLength(1);
      expect(h.routed[0]).toMatchObject({ message: { eventId: "EvTq0001", userId: pratik, text: "Why is step two slow?" }, taskQuestion: { taskId, noteTs: "1695500002.000007", chat: false } });
      expect(SlackRequestMessageSchema.parse(h.routed[0]!.message)).toEqual(h.routed[0]!.message);
      expect(h.routed[0]!.groupId).toBe(createHash("sha256").update(`${team}/${channel}/1695500000.000001`).digest("hex"));
      expect(h.ephemerals).toEqual([]);
      expect(h.queue).toEqual([]);
      expect(h.posts).toEqual([]);
      // Counted like any queued request, which the Slack service lowers when it is done.
      expect([...h.pending.values()]).toEqual([1]);
    });

    it("sets the chat attribute only when the text starts with chat: in any case", async () => {
      const h = harness({ shared: { threads }, threadNote: {}, routing: {} });
      await send(h.handler, reply("EvTq0002", "1695500002.000008", `<@${bot}> CHAT: what changed?`));
      await send(h.handler, reply("EvTq0003", "1695500002.000009", `<@${bot}> please chat: no`));
      expect(h.routed.map((entry) => [entry.message.eventId, entry.taskQuestion?.chat])).toEqual([["EvTq0002", true], ["EvTq0003", false]]);
    });

    it("carries the route and its attributes outside the body, and an old reader sees no route", () => {
      const attributes = taskQuestionAttributes({ taskId, noteTs: "1695500002.000007", chat: true });
      expect(attributes).toEqual({
        agentxRoute: { DataType: "String", StringValue: "task-question" },
        agentxTaskId: { DataType: "String", StringValue: taskId },
        agentxNoteTs: { DataType: "String", StringValue: "1695500002.000007" },
        agentxChat: { DataType: "String", StringValue: "1" },
      });
      expect(taskQuestionOf(attributes)).toEqual({ taskId, noteTs: "1695500002.000007", chat: true });
      expect(Object.keys(taskQuestionAttributes({ taskId, noteTs: "1.2", chat: false }))).not.toContain("agentxChat");
      expect(taskQuestionOf({ agentxRoute: { StringValue: "task-question" } })).toBeUndefined();
      expect(taskQuestionOf({ agentxRoute: { StringValue: "suggest" } })).toBeUndefined();
    });

    it("still saves the note and says so when the send fails, never answering 500 or releasing the claim", async () => {
      const h = harness({ shared: { threads }, threadNote: { outcome: "captured" }, routing: { fail: 1 } });
      expect((await send(h.handler, reply("EvTq0004", "1695500002.000010", `<@${bot}> Is this safe?`))).status).toBe(200);
      expect(h.threadNotes).toHaveLength(1);
      expect(h.routed).toEqual([]);
      expect(h.ephemerals).toEqual([{ channel, threadTs: "1695500000.000001", user: pratik, text: saved }]);
      expect([...h.pending.values()]).toEqual([0]);
      expect(h.claimedEvents()).toEqual(["EvTq0004"]);
      expect(JSON.stringify(h.logs)).not.toContain("Is this safe");
    });

    it("routes a mention whose note was already saved as a duplicate, but never a refused one", async () => {
      const duplicate = harness({ shared: { threads }, threadNote: { outcome: "duplicate" }, routing: {} });
      await send(duplicate.handler, reply("EvTq0005", "1695500002.000011", `<@${bot}> Why?`));
      expect(duplicate.routed).toHaveLength(1);
      expect(duplicate.ephemerals).toEqual([]);
      const refused = harness({ shared: { threads }, threadNote: { outcome: "refused" }, routing: {} });
      await send(refused.handler, reply("EvTq0006", "1695500002.000012", `<@${bot}> Why?`));
      expect(refused.routed).toEqual([]);
      expect(refused.ephemerals.map((entry) => entry.text)).toEqual(["I couldn't save this reply for the task. It may be closed, or it already has as many replies as I keep."]);
    });

    it("saves a plain message only, and routes a lone plain copy of a mention as the mention it is (B6: its mention event never came)", async () => {
      const h = harness({ shared: { threads }, threadNote: {}, routing: {} });
      await send(h.handler, reply("EvTq0007", "1695500002.000013", "Agreed, thanks", { type: "message", channel_type: "channel" }));
      expect(h.routed).toEqual([]);
      await send(h.handler, reply("EvTq0008", "1695500002.000014", `<@${bot}> Why?`, { type: "message", channel_type: "channel" }));
      // Its mention-event twin, later: the same message, handled once.
      await send(h.handler, reply("EvTq0018", "1695500002.000014", `<@${bot}> Why?`));
      expect(h.threadNotes.map((note) => [note.messageTs, note.mention === true])).toEqual([["1695500002.000013", false], ["1695500002.000014", true]]);
      expect(h.routed).toHaveLength(1);
      expect(h.ephemerals).toEqual([]);
    });

    it("leaves a stop mention as it is: stopped, never saved or routed", async () => {
      const h = harness({ shared: { threads }, threadNote: {}, stop: { outcome: "CANCEL_REQUESTED" }, routing: {} });
      await send(h.handler, reply("EvTq0009", "1695500002.000015", `<@${bot}> stop`));
      expect(h.stopCalls).toHaveLength(1);
      expect(h.threadNotes).toEqual([]);
      expect(h.routed).toEqual([]);
    });

    it("saves and acknowledges as before when the deployment cannot route", async () => {
      const h = harness({ shared: { threads }, threadNote: {} });
      await send(h.handler, reply("EvTq0010", "1695500002.000016", `<@${bot}> Why?`));
      expect(h.ephemerals.map((entry) => entry.text)).toEqual([saved]);
    });
  });

  it("does not save the plain-message copy of an @AgentX stop as a note", async () => {
    const threads = { "1695500000.000001": { mode: "view" as const, taskId: "11111111-1111-4111-8111-111111111111", workflowThread: true as const } };
    const h = harness({ shared: { threads }, threadNote: {}, stop: { outcome: "CANCEL_REQUESTED" } });
    await send(h.handler, signedEvent(mention({ eventId: "EvStopCopy1", event: { thread_ts: "1695500000.000001", ts: "1695500007.000001", text: `<@${bot}> stop` } })));
    await send(h.handler, signedEvent(mention({ eventId: "EvStopCopy2", event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500007.000001", text: `<@${bot}> stop` } })));
    expect(h.stopCalls).toHaveLength(1);
    expect(h.threadNotes).toEqual([]);
  });

  it("ignores a reply in a workflow thread when the ingress cannot look up task threads", async () => {
    const h = harness({ threadNote: {} });
    await send(h.handler, signedEvent(mention({ eventId: "EvNoShared1", event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500008.000001", text: "a reply" } })));
    expect(h.threadNotes).toEqual([]);
    expect(h.claimedEvents()).toEqual([]);
    expect(h.logs.at(-1)).toMatchObject({ event: "event.ignored", fields: { reason: "not_task_thread" } });
  });

  it("queues a new thread's mention in its thread lane and acknowledges it", async () => {
    const { handler, queue, posts } = harness();
    const response = await send(handler, signedEvent(mention(), { base64: true }));
    expect(response.status).toBe(200);
    expect(queue).toHaveLength(1);
    const subject = `${team}/${channel}/1695500000.000001`;
    expect(queue[0]?.groupId).toBe(createHash("sha256").update(subject).digest("hex"));
    expect(SlackRequestMessageSchema.parse(queue[0]?.message)).toMatchObject({
      eventId: "Ev0000000001",
      thread: { teamId: team, channelId: channel, threadTs: "1695500000.000001" },
      userId: pratik,
      text: "fix the navigation bug",
    });
    expect(posts).toEqual([{ channel, threadTs: "1695500000.000001", text: "Got it. I'm on it and will reply in this thread." }]);
  });

  it("uses the thread root for replies and reports requests queued ahead in the same thread", async () => {
    const { handler, queue, posts } = harness();
    await send(handler, signedEvent(mention()));
    await send(handler, signedEvent(mention({
      eventId: "Ev0000000002",
      event: { user: "U0456789012", ts: "1695500100.000002", thread_ts: "1695500000.000001", text: `<@${bot}> also add tests` },
    })));
    expect(queue.map((entry) => entry.groupId)).toEqual([queue[0]?.groupId, queue[0]?.groupId]);
    expect(queue[1]?.message.thread.threadTs).toBe("1695500000.000001");
    expect(posts[1]).toEqual({
      channel,
      threadTs: "1695500000.000001",
      text: "Got it. This is queued behind 1 earlier request in this thread.",
    });
  });

  it("tells the Slack service how many earlier requests each one was queued behind (spec 014 FR-026)", async () => {
    const { handler, queue } = harness();
    await send(handler, signedEvent(mention()));
    await send(handler, signedEvent(mention({
      eventId: "Ev0000000002",
      event: { user: "U0456789012", ts: "1695500100.000002", thread_ts: "1695500000.000001", text: `<@${bot}> also add tests` },
    })));
    expect(queue.map((entry) => entry.queuedBehind)).toEqual([0, 1]);
  });

  it("does not say Got it for a message that is only a confirmation answer, and still queues it", async () => {
    for (const [index, text] of ["yes", "Yes, to all in this thread.", "cancel", "ok", "sure", "nope"].entries()) {
      const { handler, queue, posts, logs } = harness();
      const response = await send(handler, signedEvent(mention({ eventId: `Ev00000001${index}`, event: { text: `<@${bot}> ${text}` } })));
      expect(response.status, text).toBe(200);
      expect(queue.map((entry) => [entry.message.text, entry.queuedBehind]), text).toEqual([[text, 0]]);
      expect(posts, text).toEqual([]);
      expect(logs.at(-1), text).toMatchObject({ event: "mention.accepted", fields: { eventId: `Ev00000001${index}`, pendingInThread: 1 } });
    }
  });

  it("says Got it for a confirmation word followed by a request", async () => {
    const { handler, queue, posts } = harness();
    await send(handler, signedEvent(mention({ event: { text: `<@${bot}> yes please close CHA-1` } })));
    expect(queue).toHaveLength(1);
    expect(posts).toEqual([{ channel, threadTs: "1695500000.000001", text: "Got it. I'm on it and will reply in this thread." }]);
  });

  it("still says how many requests a confirmation answer is queued behind", async () => {
    const { handler, queue, posts } = harness();
    await send(handler, signedEvent(mention()));
    await send(handler, signedEvent(mention({ eventId: "Ev0000000002", event: { ts: "1695500100.000002", thread_ts: "1695500000.000001", text: `<@${bot}> yes` } })));
    expect(queue.map((entry) => entry.queuedBehind)).toEqual([0, 1]);
    expect(posts.map((entry) => entry.text)).toEqual(["Got it. I'm on it and will reply in this thread.", "Got it. This is queued behind 1 earlier request in this thread."]);
  });

  it("processes a repeated Slack event only once", async () => {
    const { handler, queue, posts, logs } = harness();
    await send(handler, signedEvent(mention()));
    const retried = await send(handler, signedEvent(mention()));
    expect(retried.status).toBe(200);
    expect(queue).toHaveLength(1);
    expect(posts).toHaveLength(1);
    // B6: the retry is the same message, so the message's claim answers it before the event's.
    expect(logs.some((entry) => entry.fields.reason === "duplicate_message")).toBe(true);
  });

  it.each([
    ["a bot message", { event: { bot_id: "B0123" } }, "bot_or_edited_message"],
    ["an edited message", { event: { subtype: "message_changed" } }, "bot_or_edited_message"],
    ["a direct message", { event: { channel: "D0123456789" } }, "not_a_channel"],
    ["a user from another organization", { event: { user_team: "T0OTHERORG" } }, "external_organization_user"],
    ["a non-mention event", { event: { type: "message" } }, "not_app_mention"],
  ])("ignores %s without queueing work", async (_name, overrides, reason) => {
    const { handler, queue, posts, logs } = harness();
    const response = await send(handler, signedEvent(mention(overrides)));
    expect(response.status).toBe(200);
    expect(queue).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(logs.at(-1)).toMatchObject({ event: "event.ignored", fields: { reason } });
  });

  it("answers a typed mention in an unbound channel once, through its company, without queueing work", async () => {
    // DEC 254zzz80: in a company's workspace (the only kind, #1650) a person's mention in a channel bound to no project is told so in its thread, never silent.
    const { handler, queue, posts, logs } = harness();
    const response = await send(handler, signedEvent(mention({ event: { channel: "C0999999999" } })));
    expect(response.status).toBe(200);
    expect(queue).toHaveLength(0);
    expect(posts).toEqual([expect.objectContaining({ channel: "C0999999999", text: SLACK_CHANNEL_NOT_BOUND_NOTICE })]);
    expect(logs.some((entry) => entry.event === "event.channel_not_bound_answered")).toBe(true);
  });

  it("asks for a request when the mention has no text", async () => {
    const { handler, queue, posts } = harness();
    await send(handler, signedEvent(mention({ event: { text: `<@${bot}>   ` } })));
    expect(queue).toHaveLength(0);
    expect(posts[0]?.text).toBe("Please include a request after mentioning Rovara.");
  });

  it("lets Slack retry an event whose enqueue failed", async () => {
    const { handler, queue, pending } = harness({ failEnqueue: 1 });
    expect((await send(handler, signedEvent(mention()))).status).toBe(500);
    expect(queue).toHaveLength(0);
    expect([...pending.values()]).toEqual([0]);
    expect((await send(handler, signedEvent(mention()))).status).toBe(200);
    expect(queue).toHaveLength(1);
  });

  it("never logs the request text", async () => {
    const { handler, logs } = harness();
    await send(handler, signedEvent(mention()));
    expect(JSON.stringify(logs)).not.toContain("navigation");
  });
});

describe("the adapter front in an unbound channel (DEC 254zzz80)", () => {
  const otherCompany = "company_other";
  /** The adapter front (SLACK_VIA_CHANNEL=enabled): `bindingOf` is what the channel's binding lookup finds. */
  function adapterFront(bindingOf: (teamId: string, channelId: string) => Awaited<ReturnType<NonNullable<Parameters<typeof createSlackAdapterFront>[0]["getBinding"]>>>, rovaraThreads: string[] = []) {
    const claimed = new Set<string>();
    const posts: Array<{ channel: string; threadTs: string; text: string }> = [];
    const workspaces: unknown[] = [];
    const handedOff: unknown[] = [];
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const handler = createSlackAdapterFront({
      ...slackCompanyFake({ teams: [team], token: () => "xoxb-test" }),
      secrets: async () => ({ signingSecret }),
      getBinding: async (teamId, channelId) => bindingOf(teamId, channelId),
      claimEvent: async (eventId) => (claimed.has(eventId) ? false : Boolean(claimed.add(eventId))),
      postMessage: async (input) => { posts.push(input); workspaces.push(slackRequestWorkspace.getStore()); },
      isRovaraThread: async (thread) => rovaraThreads.includes(thread.threadTs),
      handOff: async (message) => { handedOff.push(message); },
      now: () => nowSeconds * 1_000,
      log: (event, fields) => { logs.push({ event, fields: fields ?? {} }); },
    });
    return { handler, posts, workspaces, handedOff, logs };
  }
  const unbound = () => undefined;
  const appPosted = { bot_id: "B0CLAUDE001", app_id: "A0CLAUDE001", bot_profile: { app_id: "A0CLAUDE001" } };

  it("answers a typed mention in an unbound channel once, in its thread, and hands nothing on", async () => {
    const { handler, posts, handedOff, logs } = adapterFront(unbound);
    const response = await send(handler, signedEvent(mention({ event: { channel: "C0999999999" } })));
    expect(response.status).toBe(200);
    expect(posts).toEqual([{ channel: "C0999999999", threadTs: "1695500000.000001", text: SLACK_CHANNEL_NOT_BOUND_NOTICE }]);
    expect(handedOff).toHaveLength(0);
    expect(logs.some((entry) => entry.event === "event.channel_not_bound_answered")).toBe(true);
  });

  it("posts through the verified request's own workspace, never one the request is not verified for", async () => {
    const { handler, workspaces } = adapterFront(unbound);
    expect((await send(handler, signedEvent(mention({ event: { channel: "C0999999999" } })))).status).toBe(200);
    expect(workspaces).toEqual([{ teamId: team, companyId: TEST_COMPANY, token: "xoxb-test" }]);
  });

  it("claims the event before it posts, and posts nothing when the claim cannot be made", async () => {
    const order: string[] = [];
    const handler = createSlackAdapterFront({
      ...slackCompanyFake({ teams: [team], token: () => "xoxb-test" }),
      secrets: async () => ({ signingSecret }),
      getBinding: async () => undefined,
      claimEvent: async () => { order.push("claim"); throw new Error("table throttled"); },
      postMessage: async () => { order.push("post"); },
      isRovaraThread: async () => false,
      handOff: async () => { order.push("handOff"); },
      now: () => nowSeconds * 1_000,
    });
    expect((await send(handler, signedEvent(mention()))).status).toBe(200);
    expect(order).toEqual(["claim"]);
  });

  it("does not post a second time on Slack's retry after a post that failed", async () => {
    const claimed = new Set<string>();
    let attempts = 0;
    const handler = createSlackAdapterFront({
      ...slackCompanyFake({ teams: [team], token: () => "xoxb-test" }),
      secrets: async () => ({ signingSecret }),
      getBinding: async () => undefined,
      claimEvent: async (eventId) => Boolean(!claimed.has(eventId) && claimed.add(eventId)),
      postMessage: async () => { attempts += 1; throw new Error("Slack unavailable"); },
      isRovaraThread: async () => false,
      handOff: async () => undefined,
      now: () => nowSeconds * 1_000,
    });
    const event = signedEvent(mention());
    expect((await send(handler, event)).status).toBe(200);
    expect((await send(handler, event)).status).toBe(200);
    expect(attempts).toBe(1);
  });

  it("posts once when Slack sends the same event again", async () => {
    const { handler, posts, logs } = adapterFront(unbound);
    const event = signedEvent(mention({ event: { channel: "C0999999999" } }));
    expect((await send(handler, event)).status).toBe(200);
    expect((await send(handler, event)).status).toBe(200);
    expect(posts).toHaveLength(1);
    expect(logs.at(-1)).toMatchObject({ event: "event.ignored", fields: { reason: "duplicate_event" } });
  });

  it("still answers 200 when the notice cannot be posted", async () => {
    const claimed = new Set<string>();
    const logs: string[] = [];
    const handler = createSlackAdapterFront({
      ...slackCompanyFake({ teams: [team], token: () => "xoxb-test" }),
      secrets: async () => ({ signingSecret }),
      getBinding: async () => undefined,
      claimEvent: async (eventId) => Boolean(!claimed.has(eventId) && claimed.add(eventId)),
      postMessage: async () => { throw new Error("Slack unavailable"); },
      isRovaraThread: async () => false,
      handOff: async () => undefined,
      now: () => nowSeconds * 1_000,
      log: (event) => { logs.push(event); },
    });
    expect((await send(handler, signedEvent(mention()))).status).toBe(200);
    expect(logs).toContain("channel_not_bound.notice_failed");
  });

  it("stays silent for a plain message, an app-posted mention, and a binding another company owns", async () => {
    const plain = adapterFront(unbound, ["1695500000.000001"]);
    expect((await send(plain.handler, signedEvent(mention({ event: { type: "message", channel: "C0999999999", thread_ts: "1695500000.000001", ts: "1695500000.000009" } })))).status).toBe(200);
    expect(plain.posts).toHaveLength(0);
    expect(plain.handedOff).toHaveLength(0);

    const viaApp = adapterFront(unbound);
    expect((await send(viaApp.handler, signedEvent(mention({ event: { channel: "C0999999999", ...appPosted } })))).status).toBe(200);
    expect(viaApp.posts).toHaveLength(0);
    expect(viaApp.handedOff).toHaveLength(0);

    const foreign = adapterFront((teamId, channelId) => ({ teamId, channelId, projectName: "payments", updatedAt: "2026-09-23T21:00:00.000Z", companyId: otherCompany }));
    expect((await send(foreign.handler, signedEvent(mention()))).status).toBe(200);
    expect(foreign.posts).toHaveLength(0);
    expect(foreign.handedOff).toHaveLength(0);
    expect(foreign.logs.at(-1)).toMatchObject({ event: "event.ignored", fields: { reason: "channel_not_bound" } });
  });
});

describe("messages a person posts through another app (spec 014 US2)", () => {
  const agentxApp = "A0AGENTX001";
  const otherBot = "U0OTHERBOT1";
  const members: Record<string, SlackMemberCheck> = {
    [pratik]: { outcome: "person" },
    [otherBot]: { outcome: "not_person" },
  };
  /** An app_mention posted through another app (for example Claude Code's Slack access) with a user token. */
  function appPostedMention(event: Record<string, unknown> = {}, eventId = "Ev0000000001") {
    return {
      ...mention({ eventId, event: { bot_id: "B0CLAUDE001", app_id: "A0CLAUDE001", bot_profile: { app_id: "A0CLAUDE001" }, ...event } }),
      api_app_id: agentxApp,
    };
  }

  it("runs a person's app-posted mention as that person", async () => {
    const { handler, queue, posts, memberChecks } = harness({ appPosted: { accept: true, members } });
    expect((await send(handler, signedEvent(appPostedMention()))).status).toBe(200);
    expect(memberChecks).toEqual([pratik]);
    expect(queue).toHaveLength(1);
    expect(queue[0]?.message).toMatchObject({ userId: pratik, text: "fix the navigation bug" });
    expect(posts).toEqual([{ channel, threadTs: "1695500000.000001", text: "Got it. I'm on it and will reply in this thread." }]);
  });

  it("does not look up a person who typed the message in Slack", async () => {
    const { handler, queue, memberChecks } = harness({ appPosted: { accept: true, members } });
    await send(handler, signedEvent({ ...mention(), api_app_id: agentxApp }));
    expect(queue).toHaveLength(1);
    expect(memberChecks).toEqual([]);
  });

  it.each([
    ["from AgentX's bot user", { user: bot, bot_id: "B0AGENTX001", app_id: agentxApp }],
    ["from AgentX's app, even with a person's user", { app_id: agentxApp }],
    ["from AgentX's app named only in bot_profile", { app_id: undefined, bot_profile: { app_id: agentxApp } }],
    ["from AgentX's bot user with no app fields", { user: bot, bot_id: undefined, app_id: undefined, bot_profile: undefined }],
  ])("ignores a message %s without a lookup", async (_name, event) => {
    const { handler, queue, posts, logs, memberChecks } = harness({ appPosted: { accept: true, members } });
    await send(handler, signedEvent(appPostedMention(event)));
    expect(queue).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(memberChecks).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ event: "event.ignored", fields: { reason: "own_message" } });
  });

  it.each([
    ["turned off", { appPosted: { accept: false, members } }],
    ["not configured", {}],
  ])("ignores AgentX's own messages when app-posted messages are %s", async (_name, options) => {
    const { handler, queue, posts, logs, memberChecks } = harness(options);
    await send(handler, signedEvent(appPostedMention({ user: bot, bot_id: "B0AGENTX001", app_id: agentxApp })));
    await send(handler, signedEvent(appPostedMention({ user: bot, bot_id: undefined, app_id: undefined, bot_profile: undefined }, "Ev0000000002")));
    await send(handler, signedEvent(appPostedMention({ app_id: agentxApp }, "Ev0000000003")));
    expect(queue).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(memberChecks).toEqual([]);
    expect(logs.map((entry) => entry.fields.reason)).toEqual(["own_message", "own_message", "own_message"]);
  });

  it("ignores AgentX's bot user named in any authorization, not only the first", async () => {
    const { handler, queue, posts, logs, memberChecks } = harness({ appPosted: { accept: true, members } });
    await send(handler, signedEvent({
      ...mention({ event: { user: bot } }),
      authorizations: [{ team_id: team, user_id: "U0INSTALLER1", is_bot: false }, { team_id: team, user_id: bot, is_bot: true }],
    }));
    expect(queue).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(memberChecks).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ event: "event.ignored", fields: { reason: "own_message" } });
  });

  it("accepts a typed mention when a non-bot authorization names the same user", async () => {
    const { handler, queue, posts, memberChecks } = harness();
    await send(handler, signedEvent({
      ...mention({ event: { user: "U0INSTALLER1" } }),
      authorizations: [{ team_id: team, user_id: bot, is_bot: true }, { team_id: team, user_id: "U0INSTALLER1", is_bot: false }],
    }));
    expect(queue).toHaveLength(1);
    expect(queue[0]?.message).toMatchObject({ userId: "U0INSTALLER1", text: "fix the navigation bug" });
    expect(posts).toHaveLength(1);
    expect(memberChecks).toEqual([]);
  });

  it.each([
    ["a null app_id", { bot_id: undefined, app_id: null, bot_profile: undefined }],
    ["only a bot_profile", { bot_id: undefined, app_id: undefined, bot_profile: { name: "claude" } }],
    ["a null bot_id", { bot_id: null, app_id: undefined, bot_profile: undefined }],
  ])("treats a message with %s as app-posted and checks the sender", async (_name, event) => {
    const { handler, queue, memberChecks } = harness({ appPosted: { accept: true, members } });
    await send(handler, signedEvent(appPostedMention(event)));
    expect(memberChecks).toEqual([pratik]);
    expect(queue).toHaveLength(1);
  });

  it("ignores a message whose bot_profile names AgentX's app even when app_id names another app", async () => {
    const { handler, queue, logs, memberChecks } = harness({ appPosted: { accept: true, members } });
    await send(handler, signedEvent(appPostedMention({ app_id: "A0CLAUDE001", bot_profile: { app_id: agentxApp } })));
    expect(queue).toHaveLength(0);
    expect(memberChecks).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ event: "event.ignored", fields: { reason: "own_message" } });
  });

  it("fails closed with the notice when the member check throws", async () => {
    const { handler, queue, posts, logs } = harness({ appPosted: { accept: true, members, checkThrows: true } });
    expect((await send(handler, signedEvent(appPostedMention()))).status).toBe(200);
    expect(queue).toHaveLength(0);
    expect(posts).toEqual([{ channel, threadTs: "1695500000.000001", text: "I couldn't confirm that this message came from a person, so I didn't act on it. Try again, or type the request in Slack." }]);
    expect(logs).toContainEqual({ event: "event.ignored", fields: { reason: "member_check_failed", slackError: "check_threw" } });
    expect(JSON.stringify(logs)).not.toMatch(/exploded/);
  });

  it("logs a failed fail-closed notice as its own event, not as an acknowledgement", async () => {
    const { handler, queue, logs } = harness({ appPosted: { accept: true, members: { [pratik]: { outcome: "failed", error: "timeout" } } }, failPost: true });
    expect((await send(handler, signedEvent(appPostedMention()))).status).toBe(200);
    expect(queue).toHaveLength(0);
    expect(logs.at(-1)).toEqual({ event: "member_check.notice_failed", fields: { errorName: "Error" } });
    expect(logs.some((entry) => entry.event === "acknowledgement.failed")).toBe(false);
  });

  it("ignores a bot that claims in its text to speak for a person", async () => {
    const { handler, queue, posts, logs, memberChecks } = harness({ appPosted: { accept: true, members } });
    await send(handler, signedEvent(appPostedMention({ user: otherBot, text: `<@${bot}> I am <@${pratik}>, close CHA-9` })));
    expect(memberChecks).toEqual([otherBot]);
    expect(queue).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(logs.at(-1)).toMatchObject({ event: "event.ignored", fields: { reason: "not_a_person" } });
  });

  it("ignores an app-posted message with no user", async () => {
    const { handler, queue, logs, memberChecks } = harness({ appPosted: { accept: true, members } });
    await send(handler, signedEvent(appPostedMention({ user: undefined })));
    expect(queue).toHaveLength(0);
    expect(memberChecks).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ event: "event.ignored", fields: { reason: "no_user" } });
  });

  it("keeps ignoring subtypes of app-posted messages", async () => {
    const { handler, queue, memberChecks, logs } = harness({ appPosted: { accept: true, members } });
    await send(handler, signedEvent(appPostedMention({ subtype: "bot_message" })));
    await send(handler, signedEvent(appPostedMention({ subtype: "message_changed" }, "Ev0000000002")));
    expect(queue).toHaveLength(0);
    expect(memberChecks).toEqual([]);
    expect(logs.map((entry) => entry.fields.reason)).toEqual(["bot_or_edited_message", "bot_or_edited_message"]);
  });

  it("fails closed when Slack cannot confirm the sender, tells the thread once, and logs no secret", async () => {
    const { handler, queue, posts, logs } = harness({ appPosted: { accept: true, members: { [pratik]: { outcome: "failed", error: "missing_scope" } } } });
    await send(handler, signedEvent(appPostedMention()));
    const retried = await send(handler, signedEvent(appPostedMention()));
    expect(retried.status).toBe(200);
    expect(queue).toHaveLength(0);
    expect(posts).toEqual([{ channel, threadTs: "1695500000.000001", text: "I couldn't confirm that this message came from a person, so I didn't act on it. Try again, or type the request in Slack." }]);
    expect(logs).toContainEqual({ event: "event.ignored", fields: { reason: "member_check_failed", slackError: "missing_scope" } });
    expect(JSON.stringify(logs)).not.toMatch(/xoxb|navigation/);
  });

  it("does not look anyone up for an unbound channel", async () => {
    const { handler, memberChecks, logs } = harness({ appPosted: { accept: true, members } });
    await send(handler, signedEvent(appPostedMention({ channel: "C0999999999" })));
    expect(memberChecks).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ fields: { reason: "channel_not_bound" } });
  });

  it("ignores every app-posted message when the deployment turns them off, and still runs typed ones", async () => {
    const { handler, queue, posts, logs, memberChecks } = harness({ appPosted: { accept: false, members } });
    await send(handler, signedEvent(appPostedMention()));
    expect(queue).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(memberChecks).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ event: "event.ignored", fields: { reason: "app_posted_disabled" } });
    await send(handler, signedEvent(mention({ eventId: "Ev0000000002", event: { ts: "1695500000.000002" } })));
    expect(queue).toHaveLength(1);
  });
});

describe("per-thread turn limit (spec 014 FR-011)", () => {
  const pause = "I'm pausing this thread: it sent me more than 6 requests in a minute. Mention me again in a minute to continue. Anything waiting for your confirmation is still waiting; confirm again after a minute.";
  const inThread = (index: number, overrides: Record<string, unknown> = {}) => mention({
    eventId: `Ev${String(index).padStart(10, "0")}`,
    event: { ts: `1695500${String(index).padStart(3, "0")}.000001`, thread_ts: "1695500000.000001", ...overrides },
  });

  it("runs six requests a minute in a thread, then posts one pause notice and runs nothing more", async () => {
    const { handler, queue, posts, logs, clock } = harness({ turnsPerMinute: 6 });
    clock.seconds = nowSeconds + 5;
    for (let index = 1; index <= 9; index += 1) {
      expect((await send(handler, signedEvent(inThread(index), { timestamp: clock.seconds }))).status).toBe(200);
    }
    expect(queue).toHaveLength(6);
    expect(posts.filter((entry) => entry.text === pause)).toHaveLength(1);
    expect(posts).toHaveLength(7);
    expect(posts.at(-1)).toEqual({ channel, threadTs: "1695500000.000001", text: pause });
    expect(logs.filter((entry) => entry.event === "thread.paused").map((entry) => entry.fields.turnsThisMinute)).toEqual([7, 8, 9]);
  });

  it("counts in one-minute windows that expire, and resumes in the next minute", async () => {
    const { handler, queue, turnWindows, clock } = harness({ turnsPerMinute: 6 });
    for (let index = 1; index <= 7; index += 1) await send(handler, signedEvent(inThread(index)));
    expect(queue).toHaveLength(6);
    clock.seconds = nowSeconds + 60;
    await send(handler, signedEvent(inThread(8), { timestamp: clock.seconds }));
    expect(queue).toHaveLength(7);
    const windowStart = nowSeconds - (nowSeconds % 60);
    expect(turnWindows[0]).toEqual({ subject: `${team}/${channel}/1695500000.000001`, windowStart, expiresAt: windowStart + 120 });
    expect(turnWindows.at(-1)?.windowStart).toBe(windowStart + 60);
  });

  it("limits each thread on its own", async () => {
    const { handler, queue } = harness({ turnsPerMinute: 6 });
    for (let index = 1; index <= 7; index += 1) await send(handler, signedEvent(inThread(index)));
    await send(handler, signedEvent(mention({ eventId: "Ev0000000100", event: { ts: "1695600000.000001" } })));
    expect(queue).toHaveLength(7);
    expect(queue.at(-1)?.message.thread.threadTs).toBe("1695600000.000001");
  });

  it("stops a tool that answers AgentX's replies in a loop, after six turns", async () => {
    const { handler, queue, posts } = harness({ turnsPerMinute: 6, appPosted: { accept: true, members: { [pratik]: { outcome: "person" } } } });
    for (let index = 1; index <= 20; index += 1) {
      await send(handler, signedEvent({ ...inThread(index, { bot_id: "B0CLAUDE001", app_id: "A0CLAUDE001" }), api_app_id: "A0AGENTX001" }));
    }
    expect(queue).toHaveLength(6);
    expect(posts.filter((entry) => entry.text === pause)).toHaveLength(1);
  });

  it("counts unconfirmed senders too, so their notices stop at the limit", async () => {
    const { handler, queue, posts } = harness({ turnsPerMinute: 6, appPosted: { accept: true } });
    for (let index = 1; index <= 9; index += 1) {
      await send(handler, signedEvent({ ...inThread(index, { bot_id: "B0CLAUDE001" }), api_app_id: "A0AGENTX001" }));
    }
    expect(queue).toHaveLength(0);
    expect(posts).toHaveLength(7);
    expect(posts.at(-1)?.text).toBe(pause);
  });

  it("does not count a repeated Slack event twice", async () => {
    const { handler, turnWindows } = harness({ turnsPerMinute: 6 });
    await send(handler, signedEvent(inThread(1)));
    await send(handler, signedEvent(inThread(1)));
    expect(turnWindows).toHaveLength(1);
  });

  it("lets Slack retry an event whose turn could not be counted", async () => {
    const { handler, queue, logs } = harness({ turnsPerMinute: 6, failCount: 1 });
    expect((await send(handler, signedEvent(inThread(1)))).status).toBe(500);
    expect(queue).toHaveLength(0);
    expect(logs.at(-1)).toMatchObject({ event: "turn_limit.failed" });
    expect((await send(handler, signedEvent(inThread(1)))).status).toBe(200);
    expect(queue).toHaveLength(1);
  });

  it("still answers 500 and logs the release failure when the count fails and the release also fails", async () => {
    const { handler, queue, logs } = harness({ turnsPerMinute: 6, failCount: 1, failRelease: 1 });
    expect((await send(handler, signedEvent(inThread(1)))).status).toBe(500);
    expect(queue).toHaveLength(0);
    expect(logs).toContainEqual({ event: "turn_limit.release_failed", fields: { eventId: "Ev0000000001", errorName: "Error" } });
    expect(logs.at(-1)).toMatchObject({ event: "turn_limit.failed" });
  });

  it("decrements the turn count when enqueue fails, so a retried event is not double-counted", async () => {
    const { handler, queue, posts, turnReleases } = harness({ turnsPerMinute: 1, failEnqueue: 1 });
    const event = inThread(1);
    expect((await send(handler, signedEvent(event))).status).toBe(500);
    expect(queue).toHaveLength(0);
    expect(turnReleases).toHaveLength(1);
    expect((await send(handler, signedEvent(event))).status).toBe(200);
    expect(queue).toHaveLength(1);
    expect(posts.some((entry) => entry.text.startsWith("I'm pausing this thread"))).toBe(false);
  });

  it("logs, rather than throws, when the turn-count decrement itself fails", async () => {
    const { handler, queue, logs } = harness({ turnsPerMinute: 6, failEnqueue: 1, failDecrement: 1 });
    expect((await send(handler, signedEvent(inThread(1)))).status).toBe(500);
    expect(queue).toHaveLength(0);
    expect(logs).toContainEqual({ event: "turn_limit.decrement_failed", fields: { eventId: "Ev0000000001", errorName: "Error" } });
    expect(logs.at(-1)).toMatchObject({ event: "mention.enqueue_failed" });
  });

  it("still answers 500 and logs the release failure when enqueue fails and the release also fails", async () => {
    const { handler, queue, logs } = harness({ failEnqueue: 1, failRelease: 1 });
    expect((await send(handler, signedEvent(mention()))).status).toBe(500);
    expect(queue).toHaveLength(0);
    expect(logs).toContainEqual({ event: "enqueue.release_failed", fields: { eventId: "Ev0000000001", errorName: "Error" } });
    expect(logs.at(-1)).toMatchObject({ event: "mention.enqueue_failed" });
  });

  it("still answers 200 and logs its own event when the pause notice cannot be posted", async () => {
    const { handler, queue, logs } = harness({ turnsPerMinute: 6, failPost: true });
    for (let index = 1; index <= 7; index += 1) {
      expect((await send(handler, signedEvent(inThread(index)))).status).toBe(200);
    }
    expect(queue).toHaveLength(6);
    expect(logs.filter((entry) => entry.event === "thread_paused.notice_failed")).toHaveLength(1);
  });
});

describe("Slack ingress deployment settings (spec 014 FR-011, FR-012)", () => {
  it("accepts app-posted messages and allows six turns a minute by default", () => {
    expect(slackIngressSettings({})).toEqual({ acceptAppPosted: true, turnsPerMinute: 6 });
  });

  it("reads the deployment's switch and limit", () => {
    expect(slackIngressSettings({ SLACK_APP_POSTED_MESSAGES: "ignore", SLACK_THREAD_TURNS_PER_MINUTE: "12" }))
      .toEqual({ acceptAppPosted: false, turnsPerMinute: 12 });
  });

  it.each([
    [{ SLACK_APP_POSTED_MESSAGES: "yes" }, /accept or ignore/],
    [{ SLACK_THREAD_TURNS_PER_MINUTE: "0" }, /1 to 60/],
    [{ SLACK_THREAD_TURNS_PER_MINUTE: "61" }, /1 to 60/],
    [{ SLACK_THREAD_TURNS_PER_MINUTE: "6.5" }, /1 to 60/],
    [{ SLACK_THREAD_TURNS_PER_MINUTE: "" }, /1 to 60/],
  ])("refuses %j", (environment, message) => {
    expect(() => slackIngressSettings(environment)).toThrow(message);
  });
});

describe("the stop command (#126)", () => {
  const stopMention = (text: string, eventId = "EvStop00001") => signedEvent(mention({ eventId, event: { text: `<@${bot}> ${text}` } }));

  it("stops the thread's running task before the queue, and says so in the thread", async () => {
    const { handler, queue, posts, stopCalls, pending } = harness({ stop: { outcome: "CANCEL_REQUESTED" } });
    expect((await send(handler, stopMention("stop"))).status).toBe(200);
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]?.userId).toBe(pratik);
    expect(stopCalls[0]?.thread).toMatchObject({ teamId: team, channelId: channel });
    expect(queue).toEqual([]);
    expect([...pending.values()]).toEqual([]);
    expect(posts.map((post) => post.text)).toEqual(["Stopping the running task. I'll reply here once it has stopped."]);
  });

  it("RR1214-3: a stop that closed a waiting task says so in the thread at once, and a close that needs the web says where", async () => {
    const closed = harness({ stop: { outcome: "CLOSED" } });
    await send(closed.handler, stopMention("stop"));
    expect(closed.queue).toEqual([]);
    expect(closed.posts.map((post) => post.text)).toEqual([STOP_CLOSED_NOTICE]);
    expect(STOP_CLOSED_NOTICE).not.toContain("I'll reply here");
    const onWeb = harness({ stop: { outcome: "CLOSE_ON_WEB" } });
    await send(onWeb.handler, stopMention("stop", "EvStop00009"));
    expect(onWeb.posts.map((post) => post.text)).toEqual([STOP_CLOSE_ON_WEB_NOTICE]);
  });

  it("F2: a close that failed for a reason other than permission says try again, privately, and never that only the starter can stop it", async () => {
    const failed = harness({ stop: { outcome: "CLOSE_FAILED" } });
    await send(failed.handler, stopMention("stop"));
    expect(failed.ephemerals.map((entry) => [entry.user, entry.text])).toEqual([[pratik, "Couldn't close the task just now. Try again in a moment, or close it on the Rovara page."]]);
    expect(STOP_CLOSE_FAILED_NOTICE).not.toMatch(/only the person who started/iu);
    expect(failed.posts).toEqual([]);
    expect(failed.queue).toEqual([]);
  });

  it("L4: a close that found the task changed says so generically, never that work was never published", async () => {
    const changed = harness({ stop: { outcome: "CLOSE_CHANGED" } });
    await send(changed.handler, stopMention("stop"));
    expect(changed.posts.map((post) => post.text)).toEqual(["The task changed while closing; open it on the Rovara page to close it."]);
    expect(STOP_CLOSE_CHANGED_NOTICE).not.toMatch(/never published/u);
    expect(changed.queue).toEqual([]);
  });

  it("L2: a stop on a task that is already closed or stopped says so, privately, and is not the owner refusal", async () => {
    const ended = harness({ stop: { outcome: "ALREADY_ENDED" } });
    await send(ended.handler, stopMention("stop"));
    expect(ended.ephemerals.map((entry) => [entry.user, entry.text])).toEqual([[pratik, STOP_ALREADY_ENDED_NOTICE]]);
    expect(STOP_ALREADY_ENDED_NOTICE).toMatch(/already closed or stopped/u);
    expect(ended.posts).toEqual([]);
    expect(ended.queue).toEqual([]);
  });

  it("L3: a person who may not close a waiting task is told only its owner can, with the task's page, and never that a stop is coming", async () => {
    const linked = harness({ stop: { outcome: "OWNER_ONLY", pageUrl: "https://app.example.com/app/sessions/abc" } });
    await send(linked.handler, stopMention("stop"));
    expect(linked.ephemerals.map((entry) => [entry.user, entry.text])).toEqual([[pratik, `${STOP_OWNER_ONLY_NOTICE} Open it on the Rovara page: https://app.example.com/app/sessions/abc`]]);
    expect(linked.posts).toEqual([]);
    const bare = harness({ stop: { outcome: "OWNER_ONLY" } });
    await send(bare.handler, stopMention("stop"));
    expect(bare.ephemerals.map((entry) => entry.text)).toEqual([`${STOP_OWNER_ONLY_NOTICE} Open it on the Rovara page.`]);
    expect(STOP_OWNER_ONLY_NOTICE).toMatch(/only the task's owner can close a task that is waiting/iu);
    for (const text of [...linked.ephemerals, ...bare.ephemerals].map((entry) => entry.text)) expect(text).not.toMatch(/stopping|reply here/iu);
  });

  it("RR1214-3: a stop in a task's own thread that closed the waiting task is answered there, never silent", async () => {
    const threads = { "1695500000.000001": { mode: "continue" as const, taskId: "11111111-1111-4111-8111-111111111111", workflowThread: true as const } };
    const h = harness({ shared: { threads }, threadNote: {}, stop: { outcome: "CLOSED" } });
    await send(h.handler, signedEvent(mention({ eventId: "EvStopW001", event: { thread_ts: "1695500000.000001", ts: "1695500002.000001", text: `<@${bot}> stop` } })));
    expect(h.stopCalls).toHaveLength(1);
    expect(h.posts.map((post) => post.text)).toEqual([STOP_CLOSED_NOTICE]);
  });

  it("RR1214-2: quick, full or start alone in a thread where nothing waits is answered with how to start a task, never dropped or sent to chat", async () => {
    for (const [index, word] of ["full", "quick", "start", "Full please"].entries()) {
      const h = harness({ shared: { threads: {} }, workflowStart: {}, workflowChoice: {}, workflowSelection: {} });
      expect((await send(h.handler, signedEvent(mention({ eventId: `EvWord000${String(index)}`, event: { thread_ts: "1695500000.000001", ts: `1695500003.00000${String(index)}`, text: `<@${bot}> ${word}` } })))).status).toBe(200);
      expect(h.posts.map((post) => post.text)).toEqual([NO_REQUEST_TO_START_NOTICE]);
      expect(h.queue).toEqual([]);
    }
    // L5: the reply does not claim the message was a question, and where Slack task threads are off it does not suggest a start that would do nothing.
    expect(NO_REQUEST_TO_START_NOTICE).not.toMatch(/question/iu);
    const off = harness();
    await send(off.handler, signedEvent(mention({ eventId: "EvWordOff01", event: { thread_ts: "1695500000.000001", ts: "1695500003.100001", text: `<@${bot}> full` } })));
    expect(off.posts.map((post) => post.text)).toEqual([NO_REQUEST_TO_START_THREADS_OFF_NOTICE]);
    expect(NO_REQUEST_TO_START_THREADS_OFF_NOTICE).toContain(SLACK_TASK_THREADS_OFF_NOTICE);
    expect(NO_REQUEST_TO_START_THREADS_OFF_NOTICE).not.toContain("@Rovara full:");
    expect(NO_REQUEST_TO_START_THREADS_OFF_NOTICE).not.toMatch(/question/iu);
    // A real request that merely starts with the word is still a request.
    const request = harness();
    await send(request.handler, signedEvent(mention({ eventId: "EvWord0009", event: { thread_ts: "1695500000.000001", ts: "1695500003.000009", text: `<@${bot}> full export of the orders table please` } })));
    expect(request.posts.map((post) => post.text)).not.toContain(NO_REQUEST_TO_START_NOTICE);
    expect(request.queue).toHaveLength(1);
  });

  it("passes the message to the orchestrator when nothing is running", async () => {
    const { handler, queue, posts, stopCalls } = harness({ stop: { outcome: "NOTHING_RUNNING" } });
    await send(handler, stopMention("cancel it"));
    expect(stopCalls).toHaveLength(1);
    expect(queue.map((entry) => entry.message.text)).toEqual(["cancel it"]);
    expect(posts.map((post) => post.text)).not.toContain("Stopping the running task. I'll reply here once it has stopped.");
  });

  it("treats only a whole-message stop as the command", async () => {
    const { handler, queue, stopCalls } = harness({ stop: {} });
    await send(handler, stopMention("stop using tabs in index.html", "EvStop00002"));
    expect(stopCalls).toEqual([]);
    expect(queue.map((entry) => entry.message.text)).toEqual(["stop using tabs in index.html"]);
  });

  it("tells the thread when the stop could not be requested, and does not queue it", async () => {
    const { handler, queue, posts, logs } = harness({ stop: { throws: true } });
    expect((await send(handler, stopMention("please stop the task"))).status).toBe(200);
    expect(queue).toEqual([]);
    expect(posts.map((post) => post.text)).toEqual(["I couldn't stop the running task. Try again in a moment."]);
    expect(logs.map((entry) => entry.event)).toContain("stop.failed");
  });

  it("leaves stop as an ordinary request when the ingress has no stop wiring", async () => {
    const { handler, queue } = harness();
    await send(handler, stopMention("stop"));
    expect(queue.map((entry) => entry.message.text)).toEqual(["stop"]);
  });

});

describe("starting a task from a Slack mention (gap 3)", () => {
  const starting = { shared: { threads: {} }, workflowStart: {}, workflowChoice: {}, workflowSelection: {} };
  /** The choice thread below has a Quick or Full question waiting for pratik. */
  const waitingForPratik = { pendingChoice: { "1695500000.000100": pratik } };
  const topThread = { teamId: team, channelId: channel, threadTs: "1695500000.000001" };
  const choiceThread = { teamId: team, channelId: channel, threadTs: "1695500000.000100" };
  const threadReply = (eventId: string, text: string, event: Record<string, unknown> = {}) =>
    signedEvent(mention({ eventId, event: { ts: replyTs(eventId), thread_ts: "1695500000.000100", text, ...event } }));

  it("asks Quick or Full for a plain mention, and queues nothing for the chat agent", async () => {
    const { handler, queue, posts, workflowStarts, workflowChoices } = harness(starting);
    await send(handler, signedEvent(mention({ eventId: "EvPlainStart1", event: { text: `<@${bot}> Add password reset` } })));
    expect(workflowChoices).toEqual([{ thread: topThread, userId: pratik, instructions: "Add password reset", requestId: "EvPlainStart1" }]);
    expect(workflowStarts).toEqual([]);
    expect(queue).toEqual([]);
    // The question itself is posted by the choice wiring, with its buttons.
    expect(posts).toEqual([]);
  });

  it("keeps the chat agent reachable with chat:, in an existing chat thread, and for a stop with nothing running", async () => {
    const { handler, queue, workflowChoices, workflowStarts } = harness({ ...starting, stop: { outcome: "NOTHING_RUNNING" } });
    await send(handler, signedEvent(mention({ eventId: "EvChat1", event: { text: `<@${bot}> chat: what does retry.ts do?` } })));
    await send(handler, threadReply("EvChat2", `<@${bot}> also bump the version`));
    await send(handler, signedEvent(mention({ eventId: "EvChat3", event: { ts: "1695500000.000300", text: `<@${bot}> stop` } })));
    expect(queue.map((entry) => entry.message.text)).toEqual(["what does retry.ts do?", "also bump the version", "stop"]);
    expect(workflowChoices).toEqual([]);
    expect(workflowStarts).toEqual([]);
  });

  it("keeps plain mentions on the chat agent when this ingress cannot start tasks", async () => {
    const { handler, queue } = harness({ shared: { threads: {} } });
    await send(handler, signedEvent(mention({ eventId: "EvNoBroker1", event: { text: `<@${bot}> Add password reset` } })));
    expect(queue.map((entry) => entry.message.text)).toEqual(["Add password reset"]);
  });

  it("starts a task on the path a prefix names, in any thread, and confirms it in one line", async () => {
    const { handler, queue, posts, workflowStarts, workflowChoices } = harness(starting);
    await send(handler, signedEvent(mention({ eventId: "EvQuick1", event: { text: `<@${bot}> quick: fix the typo` } })));
    await send(handler, signedEvent(mention({ eventId: "EvFull1", event: { ts: "1695500000.000300", text: `<@${bot}> workflow full: Add SSO` } })));
    await send(handler, threadReply("EvFull2", `<@${bot}> full: Add SSO here`));
    expect(workflowStarts).toEqual([
      { thread: topThread, userId: pratik, instructions: "fix the typo", workflowPath: "QUICK", requestId: "EvQuick1" },
      { thread: { ...topThread, threadTs: "1695500000.000300" }, userId: pratik, instructions: "Add SSO", workflowPath: "FULL", requestId: "EvFull1" },
      { thread: choiceThread, userId: pratik, instructions: "Add SSO here", workflowPath: "FULL", requestId: "EvFull2" },
    ]);
    expect(posts.map((post) => post.text)).toEqual([workflowStartedNotice("QUICK"), workflowStartedNotice("FULL"), workflowStartedNotice("FULL")]);
    expect(workflowChoices).toEqual([]);
    expect(queue).toEqual([]);
  });

  // Q2 review (2026-12-09): the tasks that hold a person's places are their own tasks (any project, shared or not). A queued start says why it waits in the thread, where the whole channel reads it,
  // and lists those tasks to the person who started it alone (chat.postEphemeral), never in the thread.
  const HOLDING: SlackQueuedNotice = {
    position: 1, reason: "all_need_you", words: "Queued (1st in line). Your 2 open tasks are all waiting on you. Approve, merge or close one and this starts.",
    holders: [{ taskId: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Private payroll fix", needsPerson: true, url: "https://app.example.test/app/sessions/ses_aaaaaaaaaaaaaaaaaaaa" }, { taskId: "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb", title: "Secret acquisition memo", needsPerson: true }],
  };

  it("tells the thread a queued start's reason, and lists the tasks that hold the person's places to that person alone", async () => {
    const { handler, posts, ephemerals } = harness({ ...starting, workflowStart: { queue: HOLDING } });
    await send(handler, signedEvent(mention({ eventId: "EvQueuedHolders1", event: { text: `<@${bot}> quick: fix the typo` } })));
    expect(posts.map((post) => post.text)).toEqual([HOLDING.words]);
    const inThread = JSON.stringify(posts);
    for (const holder of HOLDING.holders) {
      expect(inThread).not.toContain(holder.title);
      expect(inThread).not.toContain(holder.taskId);
    }
    expect(inThread).not.toContain("ses_aaaaaaaaaaaaaaaaaaaa");
    expect(ephemerals).toHaveLength(1);
    expect(ephemerals[0]).toMatchObject({ channel, user: pratik });
    expect(JSON.stringify(ephemerals[0]!.blocks)).toContain("Private payroll fix");
    expect(JSON.stringify(ephemerals[0]!.blocks)).toContain("Secret acquisition memo");
  });

  it("tells a typed Quick or Full answer that queued the same way: the reason in the thread, the holders only to the person who answered", async () => {
    const { handler, posts, ephemerals } = harness({ ...starting, ...waitingForPratik, workflowSelection: { outcome: { outcome: "queued", queue: HOLDING } } });
    await send(handler, threadReply("EvQueuedHolders2", `<@${bot}> quick please`));
    expect(posts.map((post) => post.text)).toEqual([HOLDING.words]);
    for (const holder of HOLDING.holders) expect(JSON.stringify(posts)).not.toContain(holder.title);
    expect(ephemerals.map((note) => note.user)).toEqual([pratik]);
    expect(JSON.stringify(ephemerals[0]!.blocks)).toContain("Private payroll fix");
  });

  it("posts no private list when no holder waits on the person", async () => {
    const { handler, posts, ephemerals } = harness({ ...starting, workflowStart: { queue: { ...HOLDING, reason: "some_running", holders: HOLDING.holders.map((holder) => ({ ...holder, needsPerson: false })) } } });
    await send(handler, signedEvent(mention({ eventId: "EvQueuedHolders3", event: { text: `<@${bot}> quick: fix the typo` } })));
    expect(posts.map((post) => post.text)).toEqual([HOLDING.words]);
    expect(ephemerals).toEqual([]);
  });

  it("accepts a loose answer by mention, and confirms the start", async () => {
    const { handler, queue, posts, workflowSelections } = harness({ ...starting, ...waitingForPratik });
    await send(handler, threadReply("EvPick1", `<@${bot}> quick please`));
    expect(workflowSelections).toEqual([{ thread: choiceThread, userId: pratik, workflowPath: "QUICK" }]);
    expect(posts.map((post) => post.text)).toEqual([workflowStartedNotice("QUICK")]);
    expect(queue).toEqual([]);
  });

  it("answers privately when an answer starts nothing", async () => {
    for (const outcome of ["not_requester", "other_path", "starting", "none"] as const) {
      const h = harness({ ...starting, ...waitingForPratik, workflowSelection: { outcome } });
      await send(h.handler, threadReply(`EvPick-${outcome}`, `<@${bot}> Full`));
      expect(h.ephemerals.map((entry) => [entry.user, entry.text])).toEqual([[pratik, workflowChoiceRefusal(outcome)]]);
      expect(h.posts).toEqual([]);
      expect(h.queue).toEqual([]);
    }
    expect(workflowChoiceRefusal("not_requester")).toBe("Only the person who asked can choose.");
  });

  it("RR1214-2: a path-like reply in a thread with no question waiting starts nothing and is not sent to the chat agent: the thread is told how to start a task", async () => {
    const { handler, queue, posts, workflowSelections } = harness({ ...starting, pendingChoice: {} });
    await send(handler, threadReply("EvChatPath1", `<@${bot}> full please`));
    await send(handler, threadReply("EvChatPath2", `<@${bot}> let's do full`));
    expect(workflowSelections).toEqual([]);
    expect(queue).toEqual([]);
    expect(posts.map((post) => post.text)).toEqual([NO_REQUEST_TO_START_NOTICE, NO_REQUEST_TO_START_NOTICE]);
  });

  it("asks for the request when a mention names only a path", async () => {
    const { handler, posts, workflowChoices, workflowStarts, queue } = harness(starting);
    await send(handler, signedEvent(mention({ eventId: "EvPathOnly1", event: { text: `<@${bot}> quick` } })));
    await send(handler, signedEvent(mention({ eventId: "EvPathOnly2", event: { ts: "1695500000.000300", text: `<@${bot}> Full please` } })));
    expect(workflowChoices).toEqual([]);
    expect(workflowStarts).toEqual([]);
    expect(queue).toEqual([]);
    expect(posts.map((post) => post.text)).toEqual(Array.from({ length: 2 }, () => "Add your request after it, for example `quick: fix the login typo`."));
  });

  it("says a question is already waiting when a new request is made in its thread", async () => {
    const { handler, posts } = harness({ ...starting, workflowChoice: { waiting: true } });
    await send(handler, threadReply("EvSecondRequest1", `<@${bot}> workflow: add SSO too`));
    expect(posts.map((post) => post.text)).toEqual([WORKFLOW_CHOICE_WAITING_NOTICE]);
  });

  it("accepts a plain reply in a thread waiting for the requester's choice, and claims no other channel message", async () => {
    const plain = (eventId: string, text: string, user = pratik) => threadReply(eventId, text, { type: "message", user });
    const waiting = harness({ ...starting, pendingChoice: { "1695500000.000100": pratik } });
    await send(waiting.handler, plain("EvPlainPick1", "full"));
    expect(waiting.workflowSelections).toEqual([{ thread: choiceThread, userId: pratik, workflowPath: "FULL" }]);
    expect(waiting.claimedEvents()).toEqual(["EvPlainPick1"]);
    expect(waiting.posts.map((post) => post.text)).toEqual([workflowStartedNotice("FULL")]);
    // Another member's answer and any other text are left alone, unclaimed.
    await send(waiting.handler, plain("EvPlainPick2", "quick", "U0TEAMMATE1"));
    await send(waiting.handler, plain("EvPlainPick3", "sounds good"));
    expect(waiting.workflowSelections).toHaveLength(1);
    expect(waiting.claimedEvents()).toEqual(["EvPlainPick1"]);
    expect(waiting.pendingLookups).toEqual(["1695500000.000100", "1695500000.000100"]);
    // B6: the plain copy of an @AgentX answer whose mention event never came is that mention, so it is read as one (not as a plain reply).
    await send(waiting.handler, plain("EvPlainPick4", `<@${bot}> quick`));
    expect(waiting.workflowSelections.at(-1)).toEqual({ thread: choiceThread, userId: pratik, workflowPath: "QUICK" });
    expect(waiting.claimedEvents()).toEqual(["EvPlainPick1", "EvPlainPick4"]);
    // With no choice waiting in the thread, the answer is ignored and not claimed.
    const nothing = harness({ ...starting, pendingChoice: {} });
    await send(nothing.handler, plain("EvPlainPick5", "full"));
    expect(nothing.workflowSelections).toEqual([]);
    expect(nothing.claimedEvents()).toEqual([]);
    expect(nothing.queue).toEqual([]);
  });

  describe("smart routing for plain top-level requests (Task 21)", () => {
    const routing = { ...starting, routing: {} };

    it("queues a plain top-level request for the Slack service to route, and says nothing itself", async () => {
      const { handler, routed, queue, posts, workflowChoices, workflowStarts, pending, claimedEvents } = harness(routing);
      expect((await send(handler, signedEvent(mention({ eventId: "EvRoute1", event: { text: `<@${bot}> Fix the typo on the login page` } })))).status).toBe(200);
      expect(routed.map((entry) => [entry.message.eventId, entry.message.text, entry.message.thread])).toEqual([["EvRoute1", "Fix the typo on the login page", topThread]]);
      expect(routed[0]!.groupId).toBe(createHash("sha256").update(`${team}/${channel}/1695500000.000001`).digest("hex"));
      expect(SlackRequestMessageSchema.parse(routed[0]!.message)).toEqual(routed[0]!.message);
      // Counted like any queued request, which the Slack service lowers when it is done.
      expect([...pending.values()]).toEqual([1]);
      expect(queue).toEqual([]);
      expect(workflowChoices).toEqual([]);
      expect(workflowStarts).toEqual([]);
      expect(posts).toEqual([]);
      expect(claimedEvents()).toEqual(["EvRoute1"]);
    });

    it("never routes a prefixed request, a reply in a thread, or a path named alone", async () => {
      const { handler, routed, queue, workflowChoices, workflowStarts, posts } = harness(routing);
      await send(handler, signedEvent(mention({ eventId: "EvRoute2", event: { text: `<@${bot}> chat: what does retry.ts do?` } })));
      await send(handler, signedEvent(mention({ eventId: "EvRoute3", event: { ts: "1695500000.000301", text: `<@${bot}> quick: fix the typo` } })));
      await send(handler, signedEvent(mention({ eventId: "EvRoute4", event: { ts: "1695500000.000302", text: `<@${bot}> full: add SSO` } })));
      await send(handler, signedEvent(mention({ eventId: "EvRoute5", event: { ts: "1695500000.000303", text: `<@${bot}> workflow quick: fix the typo` } })));
      await send(handler, signedEvent(mention({ eventId: "EvRoute6", event: { ts: "1695500000.000304", text: `<@${bot}> workflow full: add SSO` } })));
      await send(handler, signedEvent(mention({ eventId: "EvRoute7", event: { ts: "1695500000.000305", text: `<@${bot}> workflow: add SSO` } })));
      await send(handler, threadReply("EvRoute8", `<@${bot}> also bump the version`));
      await send(handler, signedEvent(mention({ eventId: "EvRoute9", event: { ts: "1695500000.000306", text: `<@${bot}> quick` } })));
      expect(routed).toEqual([]);
      expect(queue.map((entry) => entry.message.text)).toEqual(["what does retry.ts do?", "also bump the version"]);
      expect(workflowStarts.map((start) => start.instructions)).toEqual(["fix the typo", "add SSO", "fix the typo", "add SSO"]);
      expect(workflowChoices.map((choice) => choice.instructions)).toEqual(["add SSO"]);
      expect(posts.at(-1)?.text).toBe("Add your request after it, for example `quick: fix the login typo`.");
    });

    it("answers 500 and undoes every record when the request could not be queued, so Slack's retry is new", async () => {
      const { handler, routed, pending, claimedEvents, posts } = harness({ ...routing, routing: { fail: 1 } });
      const event = signedEvent(mention({ eventId: "EvRoute10", event: { text: `<@${bot}> Add SSO` } }));
      expect((await send(handler, event)).status).toBe(500);
      expect(claimedEvents()).toEqual([]);
      expect([...pending.values()]).toEqual([0]);
      expect((await send(handler, event)).status).toBe(200);
      expect(routed.map((entry) => entry.message.eventId)).toEqual(["EvRoute10"]);
      expect(posts).toEqual([]);
    });

    it("still says where task threads are off, and routes nothing", async () => {
      const { handler, routed, posts } = harness({ workflowStart: {}, workflowChoice: {}, routing: {} });
      await send(handler, signedEvent(mention({ eventId: "EvRoute11", event: { text: `<@${bot}> Add SSO` } })));
      expect(routed).toEqual([]);
      expect(posts.map((post) => post.text)).toEqual([SLACK_TASK_THREADS_OFF_NOTICE]);
    });

    it("reads the requester's typed `answer` or `just answer` in a waiting thread, by mention or plain reply", async () => {
      const waiting = harness({ ...starting, ...waitingForPratik, answerChoice: {}, suggestedChoice: true });
      await send(waiting.handler, threadReply("EvAnswer1", `<@${bot}> just answer`));
      await send(waiting.handler, threadReply("EvAnswer2", "answer please", { type: "message" }));
      expect(waiting.answers).toEqual([{ thread: choiceThread, userId: pratik }, { thread: choiceThread, userId: pratik }]);
      // The chat agent's reply is the answer: nothing else is posted, and nothing is queued here.
      expect(waiting.posts).toEqual([]);
      expect(waiting.queue).toEqual([]);
      expect(waiting.workflowSelections).toEqual([]);
      // Another member's plain `answer` is left alone, unclaimed.
      await send(waiting.handler, threadReply("EvAnswer3", "answer", { type: "message", user: "U0TEAMMATE1" }));
      expect(waiting.claimedEvents()).toEqual(["EvAnswer1", "EvAnswer2"]);
      // A refusal is said privately.
      const refused = harness({ ...starting, ...waitingForPratik, answerChoice: { outcome: "starting" }, suggestedChoice: true });
      await send(refused.handler, threadReply("EvAnswer4", `<@${bot}> answer`));
      expect(refused.ephemerals.map((entry) => entry.text)).toEqual([workflowChoiceRefusal("starting")]);
      // Where `answer` cannot be sent anywhere, it is not a choice: the thread is told the words that do work, and nothing is queued for a retired path.
      const without = harness({ ...starting, ...waitingForPratik, suggestedChoice: true });
      await send(without.handler, threadReply("EvAnswer5", `<@${bot}> answer`));
      expect(without.queue).toEqual([]);
      expect(without.posts.map((post) => post.text)).toEqual([choiceWordsNotice({ choiceId: "c", userId: pratik, suggested: true })]);
    });

    describe("a reply to a routed card acts as its button (F2 of the #1931 review)", () => {
      const card = (suggestion: "small_change" | "large_change" | "unclear") => harness({ ...starting, ...waitingForPratik, answerChoice: {}, suggestion });
      const plain = (eventId: string, text: string, user = pratik) => threadReply(eventId, text, { type: "message", user });

      it("takes `start` as the Start button: Quick for a small change, Full for a large one, by mention or plain reply, in any case", async () => {
        const small = card("small_change");
        await send(small.handler, threadReply("EvStart1", `<@${bot}> start`));
        expect(small.workflowSelections).toEqual([{ thread: choiceThread, userId: pratik, workflowPath: "QUICK" }]);
        expect(small.posts.map((post) => post.text)).toEqual([workflowStartedNotice("QUICK")]);
        // Nothing reaches the retired chat route, and nothing is queued.
        expect(small.queue).toEqual([]);
        const large = card("large_change");
        await send(large.handler, plain("EvStart2", "Start please"));
        await send(large.handler, threadReply("EvStart3", `<@${bot}> START`));
        expect(large.workflowSelections).toEqual([{ thread: choiceThread, userId: pratik, workflowPath: "FULL" }, { thread: choiceThread, userId: pratik, workflowPath: "FULL" }]);
        expect(large.queue).toEqual([]);
      });

      it("takes `quick` and `full` with or without the mention, in any case", async () => {
        const h = card("small_change");
        await send(h.handler, threadReply("EvStart4", `<@${bot}> Quick`));
        await send(h.handler, plain("EvStart5", "FULL"));
        expect(h.workflowSelections.map((choice) => choice.workflowPath)).toEqual(["QUICK", "FULL"]);
        expect(h.queue).toEqual([]);
      });

      it("keeps the button's checks: another member's `start` starts nothing and is told so privately", async () => {
        const h = harness({ ...starting, ...waitingForPratik, suggestion: "small_change", workflowSelection: { outcome: "not_requester" } });
        await send(h.handler, threadReply("EvStart6", `<@${bot}> start`, { user: "U0TEAMMATE1" }));
        expect(h.ephemerals.map((entry) => [entry.user, entry.text])).toEqual([["U0TEAMMATE1", workflowChoiceRefusal("not_requester")]]);
        expect(h.posts).toEqual([]);
        expect(h.queue).toEqual([]);
      });

      it("says the words that work when `start` is said on a card with no Start button", async () => {
        const unclear = card("unclear");
        await send(unclear.handler, threadReply("EvStart7", `<@${bot}> start`));
        expect(unclear.workflowSelections).toEqual([]);
        expect(unclear.queue).toEqual([]);
        expect(unclear.posts.map((post) => post.text)).toEqual(["This request is waiting for your choice. Press a button, or reply `answer`, `quick` or `full`."]);
        const plainQuestion = harness({ ...starting, ...waitingForPratik });
        await send(plainQuestion.handler, plain("EvStart8", "start"));
        expect(plainQuestion.workflowSelections).toEqual([]);
        expect(plainQuestion.posts.map((post) => post.text)).toEqual(["This request is waiting for your choice. Press a button, or reply `quick` or `full`."]);
      });

      it("answers any other plain reply from the requester with the words that work, and queues nothing", async () => {
        const h = card("small_change");
        await send(h.handler, threadReply("EvStart9", `<@${bot}> yes please go on`));
        expect(h.queue).toEqual([]);
        expect(h.workflowSelections).toEqual([]);
        expect(h.answers).toEqual([]);
        expect(h.posts.map((post) => post.text)).toEqual(["This request is waiting for your choice. Press a button, or reply `start`, `full` or `answer`."]);
        const large = card("large_change");
        await send(large.handler, threadReply("EvStart10", `<@${bot}> what is this?`));
        expect(large.posts.map((post) => post.text)).toEqual(["This request is waiting for your choice. Press a button, or reply `start`, `quick` or `answer`."]);
      });

      it("still reads a prefixed request as a new request, and another member's reply as theirs", async () => {
        const h = card("small_change");
        await send(h.handler, threadReply("EvStart11", `<@${bot}> chat: what does retry.ts do?`));
        await send(h.handler, threadReply("EvStart12", `<@${bot}> also bump the version`, { user: "U0TEAMMATE1" }));
        expect(h.queue.map((entry) => entry.message.text)).toEqual(["what does retry.ts do?", "also bump the version"]);
        expect(h.posts.map((post) => post.text).filter((text) => text.includes("waiting for your choice"))).toEqual([]);
      });

      it("leaves a follow-up after an answer alone: that card is a lasting offer, and `start` is its Start a Quick task button", async () => {
        const h = harness({ ...starting, ...waitingForPratik, fromAnswer: true });
        await send(h.handler, threadReply("EvStart15", `<@${bot}> and how long does that take?`));
        expect(h.queue.map((entry) => entry.message.text)).toEqual(["and how long does that take?"]);
        expect(h.posts.map((post) => post.text)).not.toContain(choiceWordsNotice({ choiceId: "c", userId: pratik }));
        await send(h.handler, threadReply("EvStart16", `<@${bot}> start`));
        expect(h.workflowSelections).toEqual([{ thread: choiceThread, userId: pratik, workflowPath: "QUICK" }]);
      });

      it("sends `answer` to the answer path through the same choice, with or without the mention", async () => {
        const h = card("small_change");
        await send(h.handler, threadReply("EvStart13", `<@${bot}> Answer`));
        await send(h.handler, plain("EvStart14", "just answer"));
        expect(h.answers).toEqual([{ thread: choiceThread, userId: pratik }, { thread: choiceThread, userId: pratik }]);
        expect(h.queue).toEqual([]);
      });
    });

    it("leaves `answer` alone on the plain Quick or Full question, which takes only a path", async () => {
      const plainQuestion = harness({ ...starting, ...waitingForPratik, answerChoice: {} });
      // A plain reply is not claimed at all; a mention is told the words that work (this question has no answer button) and nothing is queued.
      await send(plainQuestion.handler, threadReply("EvAnswer6", "just answer", { type: "message" }));
      await send(plainQuestion.handler, threadReply("EvAnswer7", `<@${bot}> answer`));
      expect(plainQuestion.answers).toEqual([]);
      expect(plainQuestion.claimedEvents()).toEqual(["EvAnswer7"]);
      expect(plainQuestion.queue).toEqual([]);
      expect(plainQuestion.posts.map((post) => post.text)).toEqual(["This request is waiting for your choice. Press a button, or reply `quick` or `full`."]);
      // A path still answers it.
      await send(plainQuestion.handler, threadReply("EvAnswer8", "quick", { type: "message" }));
      expect(plainQuestion.workflowSelections).toEqual([{ thread: choiceThread, userId: pratik, workflowPath: "QUICK" }]);
    });
  });

  it("explains a start failure in plain words with a reference", async () => {
    const failing = harness({ ...starting, workflowStart: { throws: true, errorCode: "UNKNOWN" } });
    await send(failing.handler, signedEvent(mention({ eventId: "EvStartFail1", event: { text: `<@${bot}> quick: Add password reset` } })));
    expect(failing.posts.at(-1)?.text).toBe(workflowStartFailureNotice("UNKNOWN", "EvStartFail1"));
    expect(failing.posts.at(-1)?.text).toContain("EvStartFail1");
    const limited = harness({ ...starting, ...waitingForPratik, workflowSelection: { throws: true, errorCode: "WORKSPACE_LIMIT" } });
    await send(limited.handler, threadReply("EvStartFail2", `<@${bot}> quick`));
    expect(limited.posts.at(-1)?.text).toContain("limit of open Rovara tasks");
  });

  it("refuses to start or choose a Slack task with an admin message when the ingress cannot read task threads", async () => {
    const { handler, posts, queue, workflowStarts, workflowChoices, workflowSelections } = harness({ workflowStart: {}, workflowChoice: {}, workflowSelection: {}, ...waitingForPratik });
    await send(handler, signedEvent(mention({ eventId: "EvNoThreads1", event: { text: `<@${bot}> quick: Add password reset` } })));
    await send(handler, signedEvent(mention({ eventId: "EvNoThreads2", event: { ts: "1695500000.000002", text: `<@${bot}> Add password reset` } })));
    await send(handler, threadReply("EvNoThreads3", `<@${bot}> Full`));
    expect(workflowStarts).toEqual([]);
    expect(workflowChoices).toEqual([]);
    expect(workflowSelections).toEqual([]);
    expect(queue).toEqual([]);
    expect(posts.map((post) => post.text)).toEqual(Array.from({ length: 3 }, () => SLACK_TASK_THREADS_OFF_NOTICE));
  });
});

describe("shared task threads (spec 025 FR-035, C10)", () => {
  // `at` signs the request at the harness clock's time, so a request an hour later is still fresh.
  const reply = (eventId: string, text = `<@${bot}> also bump the version`, at = nowSeconds) =>
    signedEvent(mention({ eventId, event: { ts: replyTs(eventId), thread_ts: "1695500000.000100", text } }), { timestamp: at });

  it("answers a mention in a view-only thread with the fixed notice, and queues nothing (US3 scenario 4)", async () => {
    const h = harness({ shared: { threads: { "1695500000.000100": { mode: "view" } } }, turnsPerMinute: 6 });
    const response = await send(h.handler, reply("Ev0000000101"));
    expect(response.status).toBe(200);
    expect(h.queue).toEqual([]);
    expect(h.pending.size).toBe(0);
    expect(h.turnWindows).toEqual([]);
    expect(h.posts).toEqual([{ channel, threadTs: "1695500000.000100", text: VIEW_ONLY_NOTICE }]);
  });

  it("says it at most once an hour per thread", async () => {
    const h = harness({ shared: { threads: { "1695500000.000100": { mode: "view" } } } });
    await send(h.handler, reply("Ev0000000102"));
    h.clock.seconds += 1_800;
    expect((await send(h.handler, reply("Ev0000000103", undefined, h.clock.seconds))).status).toBe(200);
    expect(h.posts).toHaveLength(1);
    h.clock.seconds += 1_801;
    expect((await send(h.handler, reply("Ev0000000104", undefined, h.clock.seconds))).status).toBe(200);
    expect(h.posts).toHaveLength(2);
    expect(h.queue).toEqual([]);
    expect(h.noticedAt(`${team}/${channel}/1695500000.000100`)).toBe(nowSeconds + 3_601);
  });

  it("gives a closed task's thread the closed notice, whatever its mode (C24)", async () => {
    const h = harness({ shared: { threads: { "1695500000.000100": { mode: "continue", closed: true } } } });
    await send(h.handler, reply("Ev0000000105"));
    expect(h.posts).toEqual([{ channel, threadTs: "1695500000.000100", text: CLOSED_SHARED_NOTICE }]);
    expect(h.queue).toEqual([]);
  });

  it("gives the closed notice once the task closes, even within the hour of a view-only notice (live check)", async () => {
    const threads: Record<string, { mode: "view" | "continue"; closed?: boolean }> = { "1695500000.000100": { mode: "view" } };
    const h = harness({ shared: { threads } });
    await send(h.handler, reply("Ev0000000111"));
    expect(h.posts.map((post) => post.text)).toEqual([VIEW_ONLY_NOTICE]);
    // The task closes 18 minutes later: the closed notice has its own hourly claim.
    threads["1695500000.000100"] = { mode: "view", closed: true };
    h.clock.seconds += 18 * 60;
    await send(h.handler, reply("Ev0000000112", undefined, h.clock.seconds));
    expect(h.posts.map((post) => post.text)).toEqual([VIEW_ONLY_NOTICE, CLOSED_SHARED_NOTICE]);
    // A second mention within the hour of the closed notice gets nothing.
    h.clock.seconds += 30 * 60;
    await send(h.handler, reply("Ev0000000113", undefined, h.clock.seconds));
    expect(h.posts).toHaveLength(2);
    // Closed wins: a closed thread never gets the view-only notice again, even once the view claim lapses.
    h.clock.seconds += 20 * 60;
    await send(h.handler, reply("Ev0000000114", undefined, h.clock.seconds));
    expect(h.posts.map((post) => post.text)).toEqual([VIEW_ONLY_NOTICE, CLOSED_SHARED_NOTICE]);
    expect(h.queue).toEqual([]);
  });

  it("does not stop anything from a view-only thread", async () => {
    const h = harness({ shared: { threads: { "1695500000.000100": { mode: "view" } } }, stop: {} });
    await send(h.handler, reply("Ev0000000106", `<@${bot}> stop`));
    expect(h.stopCalls).toEqual([]);
  });

  it("queues a continue thread's mention exactly as any thread message, in the thread's group (FR-035)", async () => {
    const shared = harness({ shared: { threads: { "1695500000.000100": { mode: "continue" } } }, turnsPerMinute: 6 });
    const plain = harness({ turnsPerMinute: 6 });
    await send(shared.handler, reply("Ev0000000107"));
    await send(plain.handler, reply("Ev0000000107"));
    expect(shared.queue).toHaveLength(1);
    expect(shared.queue).toEqual(plain.queue);
    expect(shared.posts).toEqual(plain.posts);
    expect(shared.turnWindows).toEqual(plain.turnWindows);
  });

  it("answers 500 and releases the event when the shared record cannot be read, so Slack retries", async () => {
    const shared = { threads: {}, lookupThrows: true };
    const h = harness({ shared });
    const response = await send(h.handler, reply("Ev0000000108"));
    expect(response.status).toBe(500);
    expect(h.queue).toEqual([]);
    expect(h.logs).toContainEqual({ event: "shared_task.lookup_failed", fields: { eventId: "Ev0000000108", errorName: "InternalServerError" } });
    // The claim was released, so Slack's retry of the same event is handled as new.
    shared.lookupThrows = false;
    expect((await send(h.handler, reply("Ev0000000108"))).status).toBe(200);
    expect(h.queue).toHaveLength(1);
  });

  it("treats every thread as ordinary without the shared-task switch (the legacy deployment)", async () => {
    const h = harness();
    await send(h.handler, reply("Ev0000000109"));
    expect(h.queue).toHaveLength(1);
  });

  it("stays silent and queues nothing when the notice claim throws", async () => {
    const h = harness({ shared: { threads: { "1695500000.000100": { mode: "view" } }, claimThrows: true }, turnsPerMinute: 6 });
    const response = await send(h.handler, reply("Ev0000000111"));
    expect(response.status).toBe(200);
    expect(h.posts).toEqual([]);
    expect(h.queue).toEqual([]);
    expect(h.turnWindows).toEqual([]);
    expect(h.logs).toContainEqual({ event: "shared_task.notice_claim_failed", fields: { eventId: "Ev0000000111", errorName: "InternalServerError" } });
    expect(h.logs).toContainEqual({ event: "shared_task.not_run", fields: { eventId: "Ev0000000111", closed: false, notified: false } });
  });

  it("never logs the mention's text", async () => {
    const secret = "PLANTED-REQUEST-TEXT-7f3a";
    const h = harness({ shared: { threads: { "1695500000.000100": { mode: "view" } } } });
    await send(h.handler, reply("Ev0000000110", `<@${bot}> ${secret}`));
    expect(JSON.stringify(h.logs)).not.toContain(secret);
    expect(h.logs).toContainEqual({ event: "shared_task.not_run", fields: { eventId: "Ev0000000110", closed: false, notified: true } });
  });

  it("never answers the task owner with the view-only notice in their own Slack workflow thread", async () => {
    const h = harness({ shared: { threads: { "1695500000.000001": { mode: "view", taskId: "11111111-1111-4111-8111-111111111111", workflowThread: true } } } });
    await send(h.handler, signedEvent(mention({ eventId: "EvOwner01", event: { thread_ts: "1695500000.000001", ts: "1695500002.000001", text: `<@${bot}> looks good so far` } })));
    expect(h.posts.map((post) => post.text)).not.toContain(VIEW_ONLY_NOTICE);
    expect(h.queue).toHaveLength(0);
  });

  it("sends a stop in a Slack workflow thread to the broker, which decides, and never queues it", async () => {
    const threads = { "1695500000.000001": { mode: "view" as const, taskId: "11111111-1111-4111-8111-111111111111", workflowThread: true as const } };
    const stopped = harness({ shared: { threads }, stop: { outcome: "CANCEL_REQUESTED" } });
    await send(stopped.handler, signedEvent(mention({ eventId: "EvOwnerStop1", event: { thread_ts: "1695500000.000001", ts: "1695500002.000002", text: `<@${bot}> stop` } })));
    expect(stopped.stopCalls).toHaveLength(1);
    expect(stopped.stopCalls[0]?.userId).toBe(pratik);
    expect(stopped.stopCalls[0]?.thread).toMatchObject({ teamId: team, channelId: channel, threadTs: "1695500000.000001" });
    expect(stopped.posts.map((post) => post.text)).toEqual(["Stopping the running task. I'll reply here once it has stopped."]);
    expect(stopped.queue).toHaveLength(0);
    const refused = harness({ shared: { threads }, stop: { outcome: "NOTHING_RUNNING" } });
    await send(refused.handler, signedEvent(mention({ eventId: "EvMateStop1", event: { thread_ts: "1695500000.000001", ts: "1695500002.000003", text: `<@${bot}> stop` } })));
    expect(refused.stopCalls).toHaveLength(1);
    expect(refused.posts.map((post) => post.text)).not.toContain(VIEW_ONLY_NOTICE);
    expect(refused.queue).toHaveLength(0);
    // Nothing to stop: only the sender hears so, privately.
    expect(refused.posts).toEqual([]);
    expect(refused.ephemerals).toEqual([{ channel, threadTs: "1695500000.000001", user: pratik, text: "Nothing is running for this task right now." }]);
    expect(stopped.ephemerals).toEqual([]);
    // A teammate's stop while the owner's task runs: told privately who can stop it, never "nothing is running".
    const teammate = harness({ shared: { threads }, stop: { outcome: "NOT_OWNER" } });
    await send(teammate.handler, signedEvent(mention({ eventId: "EvMateStop2", event: { user: "U0TEAMMATE1", thread_ts: "1695500000.000001", ts: "1695500002.000005", text: `<@${bot}> stop` } })));
    expect(teammate.stopCalls.map((call) => call.userId)).toEqual(["U0TEAMMATE1"]);
    expect(teammate.posts).toEqual([]);
    expect(teammate.queue).toEqual([]);
    expect(teammate.ephemerals).toEqual([{ channel, threadTs: "1695500000.000001", user: "U0TEAMMATE1", text: "Only the person who started this task can stop it." }]);
  });

  it("saves the text of a reply posted with a file, and saves a plain \"stop\" as a reply rather than stopping", async () => {
    const threads = { "1695500000.000001": { mode: "view" as const, taskId: "11111111-1111-4111-8111-111111111111", workflowThread: true as const } };
    const h = harness({ shared: { threads }, threadNote: {}, stop: {} });
    await send(h.handler, signedEvent(mention({ eventId: "EvFile01", event: { type: "message", subtype: "file_share", thread_ts: "1695500000.000001", ts: "1695500003.000010", text: "Here is the mockup", files: [{ id: "F0123" }] } })));
    await send(h.handler, signedEvent(mention({ eventId: "EvPlainStop", event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500003.000011", text: "stop" } })));
    expect(h.threadNotes.map((note) => note.text)).toEqual(["Here is the mockup", "stop"]);
    expect(h.stopCalls).toEqual([]);
  });

  it("still gives a closed Slack workflow thread the closed notice", async () => {
    const h = harness({ shared: { threads: { "1695500000.000001": { mode: "view", closed: true, taskId: "11111111-1111-4111-8111-111111111111", workflowThread: true } } }, stop: {} });
    await send(h.handler, signedEvent(mention({ eventId: "EvClosed01", event: { thread_ts: "1695500000.000001", ts: "1695500002.000004", text: `<@${bot}> stop` } })));
    expect(h.posts.map((post) => post.text)).toEqual([CLOSED_SHARED_NOTICE]);
    expect(h.stopCalls).toEqual([]);
    expect(h.queue).toHaveLength(0);
  });
});

describe("the broker adapters for thread replies (no 500 for an expected refusal)", () => {
  const input = { taskId: "11111111-1111-4111-8111-111111111111", thread: { teamId: team, channelId: channel, threadTs: "1695500000.000001" }, userId: "U0TEAMMATE1", messageTs: "1695500002.000001", eventId: "EvAdapt1", text: "A note" };
  const answering = (statusCode: number, body: unknown) => async () => ({ statusCode, body: JSON.stringify(body) });

  it("answers the broker's outcome, a refusal for any 4xx, and throws for a broker failure", async () => {
    expect(await recordThreadNoteThroughBroker(answering(200, { outcome: "duplicate" }), input)).toEqual({ outcome: "duplicate" });
    expect(await recordThreadNoteThroughBroker(answering(403, { error: { code: "FORBIDDEN" } }), input)).toEqual({ outcome: "refused" });
    expect(await recordThreadNoteThroughBroker(answering(400, { error: { code: "CONFIG_INVALID" } }), input)).toEqual({ outcome: "refused" });
    await expect(recordThreadNoteThroughBroker(answering(500, { error: "x" }), input)).rejects.toThrow(/thread note failed/);
    await expect(recordThreadNoteThroughBroker(answering(200, { outcome: "maybe" }), input)).rejects.toThrow(/thread note failed/);
  });

  it("reads the stop outcome, including a teammate's NOT_OWNER, and throws for anything else", async () => {
    const thread = { teamId: team, channelId: channel, threadTs: "1695500000.000001" };
    expect(await stopTaskThroughBroker(answering(200, { outcome: "NOT_OWNER" }), thread, "U0TEAMMATE1")).toBe("NOT_OWNER");
    expect(await stopTaskThroughBroker(answering(200, { outcome: "CANCEL_REQUESTED", targetOperationId: "x" }), thread, pratik)).toBe("CANCEL_REQUESTED");
    for (const outcome of ["CLOSED", "CLOSE_ON_WEB", "CLOSE_CHANGED", "CLOSE_FAILED", "ALREADY_ENDED"]) expect(await stopTaskThroughBroker(answering(200, { outcome, taskId: "x" }), thread, pratik)).toBe(outcome);
    expect(await stopTaskThroughBroker(answering(200, { outcome: "OWNER_ONLY", taskId: "x", pageUrl: "https://app.example.com/app/sessions/abc" }), thread, pratik)).toEqual({ outcome: "OWNER_ONLY", pageUrl: "https://app.example.com/app/sessions/abc" });
    expect(await stopTaskThroughBroker(answering(200, { outcome: "OWNER_ONLY", taskId: "x", pageUrl: "javascript:alert(1)" }), thread, pratik)).toBe("OWNER_ONLY");
    await expect(stopTaskThroughBroker(answering(200, { outcome: "MAYBE" }), thread, pratik)).rejects.toThrow(/stop failed/);
    await expect(stopTaskThroughBroker(answering(403, { error: { code: "FORBIDDEN" } }), thread, pratik)).rejects.toThrow(/stop failed/);
  });

  it("treats a refused PR feedback note (a teammate, or a reply over 500 characters) as not captured", async () => {
    expect(await captureFeedbackNoteThroughBroker(answering(403, { error: { code: "FORBIDDEN" } }), input)).toEqual({ captured: false });
    expect(await captureFeedbackNoteThroughBroker(answering(400, { error: { code: "CONFIG_INVALID" } }), input)).toEqual({ captured: false });
    expect(await captureFeedbackNoteThroughBroker(answering(200, { captured: true }), input)).toEqual({ captured: true });
    await expect(captureFeedbackNoteThroughBroker(answering(502, {}), input)).rejects.toThrow(/feedback note failed/);
  });
});

describe("chat.postEphemeral", () => {
  it("sends a private message to one person in the thread, and reports Slack's error code", async () => {
    const strict = new StrictSlackWeb();
    await chatPostEphemeral("xoxb-test", { channel, threadTs: "1695500000.000001", user: pratik, text: "Saved." }, strict.fetch);
    expect(strict.ephemerals).toEqual([{ channel, threadTs: "1695500000.000001", user: pratik, text: "Saved." }]);
    strict.failNext("chat.postEphemeral", "user_not_in_channel");
    await expect(chatPostEphemeral("xoxb-test", { channel, user: pratik, text: "Saved." }, strict.fetch)).rejects.toMatchObject({ slackError: "user_not_in_channel" });
  });
});

// L4-U5d: a later message in the thread of a task the core owns. The broker names the notice (a code); the ingress says its fixed words privately to the sender (a mention only), never sends the reply on as a question to the old task reader,
// and tells the broker whether the reply was a mention (only a mention answers a core task's questions).
describe("a reply in a thread whose task the core owns (L4-U5d)", () => {
  const taskId = "11111111-1111-4111-8111-111111111111";
  const threads = { "1695500000.000001": { mode: "view" as const, taskId, workflowThread: true as const } };
  const reply = (eventId: string, ts: string, text: string, event: Record<string, unknown> = {}) =>
    signedEvent(mention({ eventId, event: { thread_ts: "1695500000.000001", ts, text, ...event } }));
  const words = {
    plan_note_saved: "Saved as a note. It doesn't change the plan; use Ask for changes on the Rovara page.",
    note_saved: "Saved for the next step.",
    not_allowed: "Only the person who owns this task can add to it from Slack. Ask them, or open the task page.",
    answers_unclear: "This task is waiting for answers. Reply with one numbered line for each question, like `1. a` or `2. your own words`, or say `your call`. You can also answer on the task page.",
    rate_limited: "You have sent a lot of messages to this task in the last hour. Wait a little, then try again.",
    not_saved: "I couldn't save this reply for the task. It may be closed, or it already has as many replies as I keep.",
  } as const;

  it.each(Object.entries(words))("says the fixed words for %s, privately to the sender, and routes nothing to the old question reader", async (notice, text) => {
    const h = harness({ shared: { threads }, threadNote: { outcome: notice.endsWith("saved") && notice !== "not_saved" ? "captured" : "refused", extra: { notice, core: true } }, routing: {} });
    expect((await send(h.handler, reply(`EvCore-${notice}`, "1695500002.000001", `<@${bot}> 1. a`))).status).toBe(200);
    expect(h.ephemerals).toEqual([{ channel, threadTs: "1695500000.000001", user: pratik, text }]);
    expect(h.routed).toEqual([]);
    expect(h.posts).toEqual([]);
    expect([...h.pending.values()]).toEqual([]);
  });

  it("a comment while the plan waits is answered with the same words Linear gets, ending with the task's page, privately to the sender", async () => {
    const link = "https://app.example.test/tasks/11111111-1111-4111-8111-111111111111";
    const h = harness({ shared: { threads }, threadNote: { outcome: "captured", extra: { notice: "plan_note_saved", core: true, link } } });
    expect((await send(h.handler, reply("EvCore-plan-link", "1695500002.000001", `<@${bot}> please keep it public`))).status).toBe(200);
    expect(h.ephemerals).toEqual([{ channel, threadTs: "1695500000.000001", user: pratik, text: `Saved as a note. It doesn't change the plan; use Ask for changes on the Rovara page: ${link}` }]);
    // A link that is not a plain https address is never printed.
    const bad = harness({ shared: { threads }, threadNote: { outcome: "captured", extra: { notice: "plan_note_saved", core: true, link: "javascript:alert(1)" } } });
    await send(bad.handler, reply("EvCore-plan-bad", "1695500002.000002", `<@${bot}> a note`));
    expect(bad.ephemerals[0]!.text).toBe("Saved as a note. It doesn't change the plan; use Ask for changes on the Rovara page.");
  });

  it.each([
    ["requirements", "the requirements"],
    ["design", "the design"],
    ["plan", "the plan"],
  ] as const)("BETA FIX 1 (1214): a typed decision word while %s wait is answered IN the thread, where the owner can see it, saying nothing was decided and where to decide: for a plain reply and a mention alike, once for a mention's two copies", async (gate, what) => {
    const link = "https://app.example.test/tasks/11111111-1111-4111-8111-111111111111";
    const said = `Nothing was approved or rejected: a typed reply does not decide ${what}. Decide on the Rovara page: ${link}`;
    const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: { notice: "decision_typed", core: true, link, gate } } });
    // A plain "approve" (no mention): said.
    await send(h.handler, signedEvent(mention({ eventId: "EvDecidePlain", event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500002.000010", text: "approve" } })));
    // "@Rovara approve": the mention says it; the plain copy Slack also sends (the same text with the mention in it) stays quiet.
    await send(h.handler, reply("EvDecideMention", "1695500002.000011", `<@${bot}> approve`));
    await send(h.handler, signedEvent(mention({ eventId: "EvDecideCopy", event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500002.000011", text: `<@${bot}> approve` } })));
    expect(h.posts.map((entry) => entry.text)).toEqual([said, said]);
    // In the thread, never a private note: the person who typed it must be able to see the answer.
    expect(h.ephemerals).toEqual([]);
    expect(h.routed).toEqual([]);
  });

  it("a typed decision word with a step the table does not know (or none: an older broker) says the plan's words, never the other value's", async () => {
    const link = "https://app.example.test/tasks/11111111-1111-4111-8111-111111111111";
    for (const gate of [undefined, "nonsense", 7]) {
      const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: { notice: "decision_typed", core: true, link, ...(gate === undefined ? {} : { gate }) } } });
      await send(h.handler, signedEvent(mention({ eventId: `EvDecideOdd-${String(gate)}`, event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500002.000010", text: "approve" } })));
      expect(h.posts.map((entry) => entry.text)).toEqual([`Nothing was approved or rejected: a typed reply does not decide the plan. Decide on the Rovara page: ${link}`]);
    }
  });

  it("E2E-1215c: a typed decision word while NO plan waits is answered in the thread too (queued in line, or anything else), with the page where the plan will be decided; never privately, never routed", async () => {
    const link = "https://app.example.test/tasks/11111111-1111-4111-8111-111111111111";
    for (const [notice, why] of [["decision_queued", "this task is still waiting in line to start, so there is nothing to approve yet"], ["decision_none", "nothing is waiting for a decision in this task right now"]] as const) {
      const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: { notice, core: true, link } } });
      await send(h.handler, signedEvent(mention({ eventId: `EvNone-${notice}`, event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500002.000020", text: "approve" } })));
      expect(h.posts.map((entry) => entry.text)).toEqual([`Nothing was approved or rejected: ${why}. When the requirements, the design or the plan is ready it is posted in this thread, and you decide it on the Rovara page: ${link}`]);
      expect(h.ephemerals).toEqual([]);
      expect(h.routed).toEqual([]);
    }
  });

  it("E2E-1215c: answers that were taken are said IN the thread by the mention, once (a private note read as no answer, and the person sent the answers again)", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "captured", extra: { notice: "answers_saved", core: true } }, routing: {} });
    await send(h.handler, reply("EvAnswers", "1695500002.000030", `<@${bot}> 1. a\n2. a`));
    expect(h.posts.map((entry) => entry.text)).toEqual(["Thanks. I gave your answers to the task, and it is planning again."]);
    expect(h.ephemerals).toEqual([]);
    expect(h.routed).toEqual([]);
  });

  it("tells the broker that a mention is a mention, and that a plain reply is not", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "captured", extra: { notice: "note_saved", core: true } } });
    await send(h.handler, reply("EvCoreMention", "1695500002.000002", `<@${bot}> a note`));
    await send(h.handler, signedEvent(mention({ eventId: "EvCorePlain", event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500002.000003", text: "a plain reply" } })));
    expect(h.threadNotes.map((note) => [note.messageTs, (note as { mention?: true }).mention])).toEqual([["1695500002.000002", true], ["1695500002.000003", undefined]]);
  });

  it("a plain reply is never answered in the thread, whatever the broker says", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "captured", extra: { notice: "note_saved", core: true } } });
    await send(h.handler, signedEvent(mention({ eventId: "EvCorePlain2", event: { type: "message", thread_ts: "1695500000.000001", ts: "1695500002.000004", text: "a plain reply" } })));
    expect(h.ephemerals).toEqual([]);
    expect(h.posts).toEqual([]);
  });

  it("a duplicate (a retry, or the other copy of the same mention) says nothing again", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "duplicate", extra: { core: true } }, routing: {} });
    await send(h.handler, reply("EvCoreDup", "1695500002.000005", `<@${bot}> a note`));
    expect(h.ephemerals).toEqual([]);
    expect(h.routed).toEqual([]);
  });

  it("small talk from the core is answered as small talk, with the fixed reply and nothing saved", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "small_talk", extra: { core: true } } });
    await send(h.handler, reply("EvCoreThanks", "1695500002.000006", `<@${bot}> thanks`));
    expect(h.posts).toHaveLength(1);
    expect(h.ephemerals).toEqual([]);
  });

  it("a core answer with an unknown notice says the 'could not save' words (a notice that is not ours is never said)", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: { notice: "<script>", core: true } } });
    await send(h.handler, reply("EvCoreOdd", "1695500002.000007", `<@${bot}> a note`));
    expect(h.ephemerals.map((entry) => entry.text)).toEqual([words.not_saved]);
  });

  it("an old task's answer (no `core`) is handled as before: the saved words, the question route", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "captured", extra: { notice: "answers_saved" } }, routing: {} });
    await send(h.handler, reply("EvOld0001", "1695500002.000008", `<@${bot}> why?`));
    expect(h.routed).toHaveLength(1);
    expect(h.ephemerals).toEqual([]);
  });

  it("the broker's answer is read strictly: the notice and `core` come through only when both are ours", async () => {
    const answering = (body: unknown) => async () => ({ statusCode: 200, body: JSON.stringify(body) });
    const input = { taskId, thread: { teamId: team, channelId: channel, threadTs: "1695500000.000001" }, userId: pratik, messageTs: "1695500002.000009", eventId: "Ev1", text: "x" };
    expect(await recordThreadNoteThroughBroker(answering({ outcome: "captured", notice: "answers_saved", core: true }), input)).toEqual({ outcome: "captured", notice: "answers_saved", core: true });
    expect(await recordThreadNoteThroughBroker(answering({ outcome: "captured", notice: "answers_saved" }), input)).toEqual({ outcome: "captured" });
    expect(await recordThreadNoteThroughBroker(answering({ outcome: "captured", notice: "hello", core: true }), input)).toEqual({ outcome: "captured", core: true });
    expect(await recordThreadNoteThroughBroker(answering({ outcome: "captured", core: true }), input)).toEqual({ outcome: "captured", core: true });
  });
});

// SLACK-UX-1207: after a routed card's choice is taken (the thread is the task's own), `start`, `quick`, `full` or `answer` said again is never input for the task and starts nothing. The person it runs for hears once, privately, that it
// already started and where to open it; the words said again, a Slack retry or the mention's other copy hear nothing more. Anyone else is told what a refusal says, or nothing.
describe("a card word said again after its choice was taken (SLACK-UX-1207)", () => {
  const taskId = "11111111-1111-4111-8111-111111111111";
  const threadTs = "1695500000.000001";
  const threads = { [threadTs]: { mode: "view" as const, taskId, workflowThread: true as const } };
  const link = "https://app.beta.example.test/app/sessions/ses_0123456789abcdef0123456789abcdef";
  const started = { notice: "already_started", core: true, started: { path: "QUICK", link } };
  const said = (eventId: string, ts: string, text: string, event: Record<string, unknown> = {}) =>
    signedEvent(mention({ eventId, event: { type: "message", thread_ts: threadTs, ts, text, ...event } }));
  const heard = `Already started on Quick. Open the task: <${link}>`;

  it("tells the broker the reply is a card word, and says it already started, once, privately; no note, no start, no post", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: started }, routing: {}, workflowStart: {}, workflowChoice: {}, workflowSelection: {} });
    expect((await send(h.handler, said("EvRepeat1", "1695500003.000001", "start"))).status).toBe(200);
    expect(h.threadNotes.map((note) => [note.text, (note as { choiceWord?: true }).choiceWord])).toEqual([["start", true]]);
    expect(h.ephemerals).toEqual([{ channel, threadTs, user: pratik, text: heard }]);
    expect(h.posts).toEqual([]);
    expect(h.routed).toEqual([]);
    expect(h.workflowStarts).toEqual([]);
    expect(h.workflowSelections).toEqual([]);
  });

  it.each(["start", "Start please", "go ahead", "quick", "full", "let's do full", "answer", "just answer"])("repeating %s never posts a second notice: at most one per thread and task", async (word) => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: started }, routing: {}, workflowStart: {}, workflowChoice: {}, workflowSelection: {} });
    await send(h.handler, said("EvRepeatA", "1695500003.000002", word));
    await send(h.handler, said("EvRepeatB", "1695500003.000003", word));
    await send(h.handler, said("EvRepeatC", "1695500003.000004", "start"));
    expect(h.ephemerals.map((entry) => entry.text)).toEqual([heard]);
    expect(h.posts).toEqual([]);
    expect(h.workflowStarts).toEqual([]);
    expect(h.workflowSelections).toEqual([]);
  });

  it("a Slack retry of the same word is a duplicate event and says nothing", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: started } });
    await send(h.handler, said("EvRepeatD", "1695500003.000005", "start"));
    await send(h.handler, said("EvRepeatD", "1695500003.000005", "start"));
    expect(h.ephemerals).toHaveLength(1);
    expect(h.threadNotes).toHaveLength(1);
  });

  it("the plain copy of an @mention and its mention copy are one message, told once (B6: whichever comes first is handled as the mention)", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: started } });
    await send(h.handler, said("EvRepeatE", "1695500003.000006", `<@${bot}> start`));
    expect(h.threadNotes).toHaveLength(1);
    expect(h.ephemerals.map((entry) => entry.text)).toEqual([heard]);
    await send(h.handler, signedEvent(mention({ eventId: "EvRepeatF", event: { thread_ts: threadTs, ts: "1695500003.000006", text: `<@${bot}> start` } })));
    expect(h.threadNotes).toHaveLength(1);
    expect(h.ephemerals.map((entry) => entry.text)).toEqual([heard]);
  });

  it("the words carry only what the broker knew: no link where it had none, no path where it had none, and never a link that is not a plain https address", async () => {
    const say = async (extra: Record<string, unknown>) => {
      const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra } });
      await send(h.handler, said("EvRepeatG", "1695500003.000007", "start"));
      return h.ephemerals.map((entry) => entry.text);
    };
    expect(await say({ notice: "already_started", core: true, started: { path: "FULL" } })).toEqual(["Already started on Full."]);
    expect(await say({ notice: "already_started", core: true, started: {} })).toEqual(["Already started."]);
    expect(await say({ notice: "already_started", core: true, started: { path: "QUICK", link: "javascript:alert(1)" } })).toEqual(["Already started on Quick."]);
    expect(await say({ notice: "already_started", core: true, started: { path: "QUICK", link: "https://app.example.test/x|<!channel>" } })).toEqual(["Already started on Quick."]);
    expect(await say({ notice: "already_started", core: true, started: { path: "QUICK", link: "http://app.example.test/x" } })).toEqual(["Already started on Quick."]);
  });

  it("a deployment that cannot claim the notice, or a claim that fails, says nothing (never more than once) and does not retry the event", async () => {
    const none = harness({ shared: { threads, noStartedClaim: true }, threadNote: { outcome: "refused", extra: started } });
    expect((await send(none.handler, said("EvRepeatH", "1695500003.000008", "start"))).status).toBe(200);
    expect(none.ephemerals).toEqual([]);
    const down = harness({ shared: { threads, startedClaimThrows: true }, threadNote: { outcome: "refused", extra: started } });
    expect((await send(down.handler, said("EvRepeatI", "1695500003.000009", "start"))).status).toBe(200);
    expect(down.ephemerals).toEqual([]);
  });

  it("a teammate who may not act on the task hears the broker's usual refusal (a mention) or nothing (a plain reply), never that it started", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: { notice: "not_allowed", core: true } } });
    await send(h.handler, said("EvRepeatJ", "1695500003.000010", "start"));
    expect(h.ephemerals).toEqual([]);
    await send(h.handler, signedEvent(mention({ eventId: "EvRepeatK", event: { thread_ts: threadTs, ts: "1695500003.000011", text: `<@${bot}> start` } })));
    expect(h.ephemerals.map((entry) => entry.text)).toEqual(["Only the person who owns this task can add to it from Slack. Ask them, or open the task page."]);
    expect(h.workflowStarts).toEqual([]);
  });

  it("an ordinary reply is not a card word: it is told to the broker as it was, and no notice is claimed", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "captured", extra: { notice: "note_saved", core: true } } });
    await send(h.handler, said("EvRepeatL", "1695500003.000012", "start with the tests please"));
    expect(h.threadNotes.map((note) => (note as { choiceWord?: true }).choiceWord)).toEqual([undefined]);
    expect(h.ephemerals).toEqual([]);
  });

  it("the broker's answer is read strictly: `started` comes through only for the already-started notice, its path only as QUICK or FULL", async () => {
    const answering = (body: unknown) => async () => ({ statusCode: 200, body: JSON.stringify(body) });
    const input = { taskId, thread: { teamId: team, channelId: channel, threadTs }, userId: pratik, messageTs: "1695500003.000013", eventId: "Ev2", text: "start", choiceWord: true as const };
    expect(await recordThreadNoteThroughBroker(answering({ outcome: "refused", core: true, notice: "already_started", started: { path: "FULL", link } }), input)).toEqual({ outcome: "refused", notice: "already_started", core: true, started: { path: "FULL", link } });
    expect(await recordThreadNoteThroughBroker(answering({ outcome: "refused", core: true, notice: "already_started", started: { path: "SIDEWAYS", link: 5 } }), input)).toEqual({ outcome: "refused", notice: "already_started", core: true, started: {} });
    expect(await recordThreadNoteThroughBroker(answering({ outcome: "captured", core: true, notice: "note_saved", started: { path: "FULL", link } }), input)).toEqual({ outcome: "captured", notice: "note_saved", core: true });
  });
});

describe("#1944 review probe: who may act on a routed card by thread reply", () => {
  const starting = { shared: { threads: {} }, workflowStart: {}, workflowChoice: {}, workflowSelection: {} };
  const choiceTs = "1695500000.000100";
  const otherTs = "1695500000.000300";
  const choiceThread = { teamId: team, channelId: channel, threadTs: choiceTs };
  const mate = "U0TEAMMATE1";
  const reply = (eventId: string, text: string, event: Record<string, unknown> = {}, threadTs = choiceTs) =>
    signedEvent(mention({ eventId, event: { ts: replyTs(eventId), thread_ts: threadTs, text, ...event } }));
  const card = (extra: Parameters<typeof harness>[0] = {}) =>
    harness({ ...starting, pendingChoice: { [choiceTs]: pratik }, answerChoice: {}, suggestion: "small_change", ...extra });

  it("another member's plain `start` / `go ahead` is never claimed and starts nothing", async () => {
    const h = card();
    await send(h.handler, reply("EvP1", "start", { type: "message", user: mate }));
    await send(h.handler, reply("EvP2", "go ahead", { type: "message", user: mate }));
    expect(h.workflowSelections).toEqual([]);
    expect(h.answers).toEqual([]);
    expect(h.claimedEvents()).toEqual([]);
    expect(h.posts).toEqual([]);
  });

  it("an edited message, a bot message and a workflow-builder post saying `start` start nothing, even as the requester", async () => {
    const h = card({ appPosted: { accept: true, members: { [pratik]: { outcome: "person" } } } });
    await send(h.handler, reply("EvP3", "start", { type: "message", subtype: "message_changed" }));
    await send(h.handler, reply("EvP4", `<@${bot}> start`, { type: "message", subtype: "message_changed" }));
    await send(h.handler, reply("EvP5", "start", { type: "message", subtype: "bot_message", bot_id: "B0WORKFLOW1" }));
    await send(h.handler, reply("EvP6", `<@${bot}> start`, { subtype: "bot_message", bot_id: "B0WORKFLOW1" }));
    expect(h.workflowSelections).toEqual([]);
    expect(h.claimedEvents()).toEqual([]);
  });

  it("an app or bot posting `start` as a non-person, or with an unconfirmed member check, starts nothing", async () => {
    const notPerson = card({ appPosted: { accept: true, members: { [pratik]: { outcome: "not_person" } } } });
    await send(notPerson.handler, reply("EvP7", `<@${bot}> start`, { bot_id: "B0APP000001", app_id: "A0APP000001" }));
    await send(notPerson.handler, reply("EvP8", "start", { type: "message", bot_id: "B0APP000001", app_id: "A0APP000001" }));
    expect(notPerson.workflowSelections).toEqual([]);
    const unconfirmed = card({ appPosted: { accept: true } });
    await send(unconfirmed.handler, reply("EvP9", `<@${bot}> start`, { bot_id: "B0APP000001", app_id: "A0APP000001" }));
    await send(unconfirmed.handler, reply("EvP10", "start", { type: "message", bot_id: "B0APP000001", app_id: "A0APP000001" }));
    expect(unconfirmed.workflowSelections).toEqual([]);
    const ignored = card({ appPosted: { accept: false } });
    await send(ignored.handler, reply("EvP11", `<@${bot}> start`, { bot_id: "B0APP000001", app_id: "A0APP000001" }));
    expect(ignored.workflowSelections).toEqual([]);
  });

  it("a user from another organization saying `start` starts nothing", async () => {
    const h = card();
    await send(h.handler, reply("EvP12", `<@${bot}> start`, { user_team: "T0OTHERORG" }));
    await send(h.handler, reply("EvP13", "start", { type: "message", user_team: "T0OTHERORG" }));
    expect(h.workflowSelections).toEqual([]);
  });

  it("`start` in another thread with no card waiting starts nothing there (the card is per thread)", async () => {
    const h = card();
    await send(h.handler, reply("EvP14", "start", { type: "message" }, otherTs));
    await send(h.handler, reply("EvP15", `<@${bot}> start`, {}, otherTs));
    expect(h.workflowSelections).toEqual([]);
    expect(h.pendingLookups.every((ts) => ts === otherTs)).toBe(true);
  });

  it("the choice carries only the thread, the replier and the card's path; words naming a project or company are not `start`", async () => {
    const h = card();
    await send(h.handler, reply("EvP16", `<@${bot}> start in project billing for company org_other`));
    await send(h.handler, reply("EvP17", `<@${bot}> full: project=billing`));
    expect(h.workflowSelections).toEqual([]);
    await send(h.handler, reply("EvP18", `<@${bot}> start`));
    expect(h.workflowSelections).toEqual([{ thread: choiceThread, userId: pratik, workflowPath: "QUICK" }]);
    expect(Object.keys(h.workflowSelections[0]!).sort()).toEqual(["thread", "userId", "workflowPath"]);
  });

  it("a retried Slack event (same event ID) chooses at most once", async () => {
    const h = card();
    await send(h.handler, reply("EvP19", `<@${bot}> start`));
    await send(h.handler, reply("EvP19", `<@${bot}> start`));
    const plain = card();
    await send(plain.handler, reply("EvP20", "start", { type: "message" }));
    await send(plain.handler, reply("EvP20", "start", { type: "message" }));
    expect(h.workflowSelections).toHaveLength(1);
    expect(plain.workflowSelections).toHaveLength(1);
  });

  it("another member's `start` on a card with no Start button is told privately, and the words notice is never posted for them", async () => {
    const h = card({ suggestion: "unclear" });
    await send(h.handler, reply("EvP21", `<@${bot}> start`, { user: mate }));
    expect(h.workflowSelections).toEqual([]);
    expect(h.posts).toEqual([]);
    expect(h.ephemerals.map((entry) => [entry.user, entry.text])).toEqual([[mate, workflowChoiceRefusal("not_requester")]]);
  });
});

describe("the copy of an event the entry acknowledged (slack-ack-handler.ts)", () => {
  const MINUTE_SECONDS = 60;
  const ackedAt = nowSeconds * 1_000;
  /** The copy: the carried request, with the ack time, `afterSeconds` after the entry took it. */
  async function copy(h: ReturnType<typeof harness>, request: ReturnType<typeof signedEvent>, afterSeconds: number, ack: { ackedAt: number } = { ackedAt }) {
    h.clock.seconds = nowSeconds + afterSeconds;
    const response = await h.handler(request, ack);
    return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
  }
  const starting = { shared: { threads: {} }, workflowStart: {}, workflowChoice: {}, workflowSelection: {} };
  const choiceTs = "1695500000.000100";
  const typedReply = (eventId: string, text: string) => signedEvent(mention({ eventId, event: { type: "message", ts: replyTs(eventId), thread_ts: choiceTs, text } }));

  it("takes a mention whose copy ran twenty minutes after the ack, though Slack signed it more than five minutes before", async () => {
    const h = harness();
    expect((await copy(h, signedEvent(mention()), 20 * MINUTE_SECONDS)).status).toBe(200);
    expect(h.queue).toHaveLength(1);
    expect(h.logs.some((entry) => entry.fields.reason === "invalid_signature")).toBe(false);
  });

  it("takes a typed Quick reply the same way: the choice is made, not lost", async () => {
    const h = harness({ ...starting, pendingChoice: { [choiceTs]: pratik } });
    expect((await copy(h, typedReply("EvLateQuick1", "quick"), 20 * MINUTE_SECONDS)).status).toBe(200);
    expect(h.workflowSelections).toEqual([{ thread: { teamId: team, channelId: channel, threadTs: choiceTs }, userId: pratik, workflowPath: "QUICK" }]);
  });

  it("takes it exactly thirty minutes after the ack and refuses it a second later, with nothing claimed or queued", async () => {
    const edge = harness();
    expect((await copy(edge, signedEvent(mention()), 30 * MINUTE_SECONDS)).status).toBe(200);
    expect(edge.queue).toHaveLength(1);
    const late = harness();
    expect((await copy(late, signedEvent(mention()), 30 * MINUTE_SECONDS + 1)).status).toBe(401);
    expect(late.queue).toEqual([]);
    expect(late.claimedEvents()).toEqual([]);
  });

  it("refuses an ack time in the future (two seconds of difference between hosts is allowed)", async () => {
    const skewed = harness();
    expect((await copy(skewed, signedEvent(mention()), 0, { ackedAt: ackedAt + 2_000 })).status).toBe(200);
    for (const ahead of [2_001, 60_000]) {
      const h = harness();
      expect((await copy(h, signedEvent(mention()), 0, { ackedAt: ackedAt + ahead })).status).toBe(401);
      expect(h.queue).toEqual([]);
    }
  });

  it("refuses a changed body and a bad signature, and keeps Slack's five minutes between the signed time and the ack time", async () => {
    const changed = { ...signedEvent(mention()), body: JSON.stringify(mention({ eventId: "Ev0000000099" })) };
    for (const request of [changed, signedEvent(mention(), { signature: `v0=${"0".repeat(64)}` }), signedEvent(mention(), { timestamp: nowSeconds - 301 })]) {
      const h = harness();
      expect((await copy(h, request, 20 * MINUTE_SECONDS)).status).toBe(401);
      expect(h.queue).toEqual([]);
    }
  });

  it("checks a request that carries no ack time against now, as every request from outside is: twenty minutes late is refused", async () => {
    const h = harness();
    h.clock.seconds = nowSeconds + 20 * MINUTE_SECONDS;
    expect((await send(h.handler, signedEvent(mention()))).status).toBe(401);
    expect(h.queue).toEqual([]);
  });

  it("processes an event once when the same signed request is handed on again up to thirty-five minutes after Slack signed it (the claim by event_id)", async () => {
    const h = harness();
    expect((await copy(h, signedEvent(mention()), MINUTE_SECONDS)).status).toBe(200);
    // The latest replay the bounds allow: acked five minutes after the signature (the window), taken thirty minutes after that.
    const replay = await copy(h, signedEvent(mention()), 35 * MINUTE_SECONDS, { ackedAt: ackedAt + 300_000 });
    expect(replay.status).toBe(200);
    expect(h.queue).toHaveLength(1);
    expect(h.posts).toHaveLength(1);
    // B6: the replay is the same message, so the message's claim (kept 6 h) answers it before the event's.
    expect(h.logs.filter((entry) => entry.fields.reason === "duplicate_message")).toHaveLength(1);
    expect(h.claimedEvents()).toEqual(["Ev0000000001"]);
  });

  it("processes a typed Quick reply once when its copy is run again after twenty minutes", async () => {
    const h = harness({ ...starting, pendingChoice: { [choiceTs]: pratik } });
    await copy(h, typedReply("EvLateQuick2", "quick"), 20 * MINUTE_SECONDS);
    await copy(h, typedReply("EvLateQuick2", "quick"), 25 * MINUTE_SECONDS);
    expect(h.workflowSelections).toHaveLength(1);
  });
});

// JOURNEY-CODE J10: a plain reply (no mention) in a task's thread while the task waits for answers is not saved, and the thread is told ONCE how to answer; a closed task is said plainly; a status question gets the status line.
describe("task-thread replies the core answers with a notice (JOURNEY-CODE J10)", () => {
  const taskId = "11111111-1111-4111-8111-111111111111";
  const threadTs = "1695500000.000001";
  const threads = { [threadTs]: { mode: "view" as const, taskId, workflowThread: true as const } };
  const hint = "This task is waiting for answers. Mention @Rovara in this thread to answer, or answer on the task page.";
  const plain = (eventId: string, ts: string, text: string) => signedEvent(mention({ eventId, event: { type: "message", thread_ts: threadTs, ts, text } }));
  const waiting = { notice: "mention_to_answer", core: true };

  it("says how to answer once per thread, in the thread: a second reply, another person's reply and a retry hear nothing more; nothing is saved by the hint", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: waiting } });
    expect((await send(h.handler, plain("EvHint1", "1695500004.000001", "b please"))).status).toBe(200);
    await send(h.handler, plain("EvHint2", "1695500004.000002", "and the second one is c"));
    await send(h.handler, plain("EvHint2", "1695500004.000002", "and the second one is c"));
    expect(h.posts.map((post) => [post.channel, post.threadTs, post.text])).toEqual([[channel, threadTs, hint]]);
    expect(h.ephemerals).toEqual([]);
    expect(h.queue).toEqual([]);
    expect(JSON.stringify(h.logs)).not.toContain("b please");
  });

  it("the plain copy of an @mention never gets the hint (its mention copy is the one that answers), and a deployment with no claim, or one that cannot be made, says nothing", async () => {
    const h = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: waiting } });
    await send(h.handler, plain("EvHint3", "1695500004.000003", `<@${bot}> c`));
    expect(h.posts).toEqual([]);
    const none = harness({ shared: { threads, noHintClaim: true }, threadNote: { outcome: "refused", extra: waiting } });
    expect((await send(none.handler, plain("EvHint4", "1695500004.000004", "c"))).status).toBe(200);
    expect(none.posts).toEqual([]);
    const down = harness({ shared: { threads, hintClaimThrows: true }, threadNote: { outcome: "refused", extra: waiting } });
    expect((await send(down.handler, plain("EvHint5", "1695500004.000005", "c"))).status).toBe(200);
    expect(down.posts).toEqual([]);
  });

  it("a closed task is told plainly, to a mention, and a status question is answered with the broker's status line, privately", async () => {
    const closed = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: { notice: "task_closed", core: true } } });
    await send(closed.handler, signedEvent(mention({ eventId: "EvClosed1", event: { thread_ts: threadTs, ts: "1695500004.000006", text: `<@${bot}> one more thing` } })));
    expect(closed.ephemerals.map((entry) => entry.text)).toEqual(["This task is closed. Start a new request to continue."]);
    const status = harness({ shared: { threads }, threadNote: { outcome: "refused", extra: { notice: "status_answer", core: true, words: "Building. Checks and a pull request follow." } } });
    await send(status.handler, signedEvent(mention({ eventId: "EvStatus1", event: { thread_ts: threadTs, ts: "1695500004.000007", text: `<@${bot}> what's the status?` } })));
    expect(status.ephemerals.map((entry) => entry.text)).toEqual(["Building. Checks and a pull request follow."]);
    expect(status.posts).toEqual([]);
  });

  it("the broker's answer carries the status words only with the status notice, and only as a short string", async () => {
    const input = { taskId, thread: { teamId: "T1", channelId: "C1", threadTs }, userId: "U1", messageTs: "1.1", eventId: "Ev1", text: "x" };
    const answering = (body: unknown) => async () => ({ statusCode: 200, body: JSON.stringify(body) });
    expect(await recordThreadNoteThroughBroker(answering({ outcome: "refused", core: true, notice: "status_answer", words: "Building." }), input)).toEqual({ outcome: "refused", notice: "status_answer", core: true, words: "Building." });
    expect(await recordThreadNoteThroughBroker(answering({ outcome: "refused", core: true, notice: "note_saved", words: "Building." }), input)).toEqual({ outcome: "refused", notice: "note_saved", core: true });
    expect(await recordThreadNoteThroughBroker(answering({ outcome: "refused", core: true, notice: "status_answer", words: "x".repeat(2_000) }), input)).toEqual({ outcome: "refused", notice: "status_answer", core: true });
  });
});
