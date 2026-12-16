import { NOT_LINKED_SENTENCE } from "../core/notifier/words.js";
import { answeredOrThrow, slackBindingCompany, slackBindingInCompany, slackCompanyIdentity, slackCompanyToken, slackLinkNotice, SLACK_LINK_ACCOUNT_WORDS, slackOutsiderNotice, slackRequestWorkspace, type SlackCompanyDependencies, type SlackWorkspaceAccess } from "./slack-person.js";
import { SlackWorkspaceRefused } from "./slack-workspace-binding.js";
import { asHandedOn, handOnSlackMessageOnce, routeSlackMessageOnce, slackMessageClaims, slackMessageTurnDependencies, type SlackMessageClaims } from "./slack-message-claims.js";
import { namedCompanySlackBinding } from "./slack-company-layout.js";
import { brokerNoticeInvoker, slackCompanyDependenciesFromEnvironment } from "./slack-company-wiring.js";
import { slackWorkspaceToken, type SlackWorkspaceDelivery } from "./slack-workspace-tokens.js";
import { slackWorkspaceRemovalOf, type SlackWorkspaceRemovedEvent } from "./slack-workspace-removal.js";
import { slackChannelSharedOf, type SlackChannelSharedEvent } from "./slack-channel-shared.js";
import { awsRovaraHandOffRunner, isRovaraHandOff, type RovaraHandOff } from "./slack-rovara-front.js";
import { SLACK_WEB_SIGNIN_NOTICE } from "./slack-action-classes.js";
import { alreadyStartedWords, isThreadInputNotice, threadInputWordsOf, type ThreadInputNotice } from "./slack-thread-input-words.js"; import { decisionGateOf } from "../core/notifier/plan-note-words.js";
import { answerDirectMessage, isOwnSlackMessage, parseDirectMessage, type SlackDirectAnswer, type SlackDirectDependencies, type SlackDirectMessage } from "./slack-direct-front.js";
import { createHash } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { cachedSlackSecrets, parseSlackSecrets, validSignature, validSignatureAtAck, type SlackSecrets } from "./slack-signing.js";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import {
  CLOSED_SHARED_NOTICE, routeAttributes, routedChoiceId, threadContinuationOf, SharedTaskRecordSchema, SlackChannelIdSchema, SlackMessageTimestampSchema, SlackRequestMessageSchema, SlackTeamIdSchema, SlackUserIdSchema, TASK_NOTE_SAVED_TEXT, smallTalkOf, smallTalkReply, VIEW_ONLY_NOTICE, isStopCommand, parseConfirmationReply, queuedBehindAttributes, sharedNoticeClaim, sharedTaskKey, slackRequestText, slackThreadSubject, taskQuestionAttributes, type SlackChannelBinding, type SlackRequestMessage, type SlackThread, type TaskQuestionRoute, SLACK_CHANNEL, ChannelActionSchema, InboundMessageSchema, conversationFromSlackThread, slackThreadOf, type ChannelAction, type InboundMessage, type PlanCardKind,
} from "@agentx/contracts";
import { requiredEnvironment, type HttpApiV2Event } from "./lambda.js";
import { createSlackMemberCheck, type SlackMemberCheck } from "./slack-members.js";
import {
  SLACK_CHANNEL_COMMANDS_PATH, SLACK_CHANNEL_EVENTS_PATH, createAwsSlackChannelCommandsHandler, createAwsSlackChannelEventsHandler, rovaraThreads, slackChannelForwarderFromEnvironment,
} from "./slack-adapter.js";
import { createAwsSlackInteractivityHandler } from "./slack-interactivity.js";
import { isHandedOffSlackEvent, isHandedOffSlackPress, type HandedOffSlackEvent, type HandedOffSlackPress } from "./slack-ack-presses.js";
import { isHandedOffTaskAction, type HandedOffTaskAction } from "./slack-task-actions.js";
import { sendSlackPrivateNote, sendSlackThreadMessage } from "../core/notifier/sender.js";
import { chatPostEphemeral, chatPostMessage, chatUpdate, slackWebFetch } from "./slack-web.js";
import { chatGptCommandReply, chatGptSlackCommand, isHandedOffChatGptFinish, readBrokerAnswer, type BrokerAnswer, type ChatGptSlackCommand, type HandedOffChatGptFinish } from "./slack-chatgpt.js";
import {
  SlackWorkflowStartError,
  WORKFLOW_CHOICE_WAITING_NOTICE,
  answerChosenRequest,
  WorkflowChoiceWaitingError,
  choiceWordsNotice,
  createDynamoWorkflowChoiceStore,
  isHandedOffWorkflowStart,
  offerWorkflowChoice,
  parseWorkflowChoiceReply,
  parseWorkflowPathReply,
  parseWorkflowStartRequest,
  startChosenWorkflowTold,
  startPathOf,
  startWorkflowThroughBroker,
  workflowChoiceRefusal,
  workflowStartFailureNotice,
  workflowStartedMessage,
  choiceOutcomeOf,
  choiceQueuedOf,
  type BrokerReply,
  type SlackQueued,
  type SlackQueuedNotice,
  type WorkflowChoiceResult,
  type HandedOffWorkflowStart,
  type SlackWorkflowStartInput,
  type WaitingChoice,
  type WorkflowChoice,
  type WorkflowChoiceOutcome,
  type WorkflowChoiceReply,
  type WorkflowPath,
} from "./slack-workflow-choice.js";

// Moved to slack-signing.ts (COLDSTART-1208: the Lambda's entry answers a signed event from it without loading this module); still exported here for existing callers.
export { parseSlackSecrets, validSignature, type SlackSecrets } from "./slack-signing.js";

// Moved to the shared module with gap 3; still exported here for existing callers.
export { SlackWorkflowStartError, slackWorkflowStartRequestId, startWorkflowThroughBroker } from "./slack-workflow-choice.js";

const EVENT_RETENTION_SECONDS = 14 * 24 * 60 * 60;
/**
 * How long the one "Already started" notice of a thread and task is remembered, so the words said again after it get nothing more. An hour, like the thread's other notices: the claim is made before the notice is
 * posted, so a post that fails (a Slack outage) silences the notice for this long only, and the words said again later are told again.
 */
const STARTED_NOTICE_RETENTION_SECONDS = 60 * 60;
const ANSWER_HINT_RETENTION_SECONDS = 24 * 60 * 60;

/** One keyed write that succeeds for the first caller until the key expires: true for that caller, false for any other (a repeat, a retry, the other copy of an event). */
async function claimOnce(documentClient: { send(command: unknown): Promise<unknown> }, tableName: string, pk: string, nowSeconds: number, keepSeconds: number): Promise<boolean> {
  try {
    await documentClient.send(new PutCommand({
      TableName: tableName, Item: { pk, sk: "META", expiresAt: nowSeconds + keepSeconds },
      ConditionExpression: "attribute_not_exists(pk) OR expiresAt <= :now", ExpressionAttributeValues: { ":now": nowSeconds },
    }));
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false;
    throw error;
  }
}
const SECRET_CACHE_MILLISECONDS = 5 * 60 * 1_000;

export type SlackIngressLog = (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void;

/** Guided onboarding PR 4: hands a verified app_uninstalled / tokens_revoked to the broker; throws when the broker did not take it (Slack then retries). */
export type SlackWorkspaceRemovedHandOff = (removal: SlackWorkspaceRemovedEvent) => Promise<void>;

/** Guided onboarding PR 4: the answer to a verified removal. Without a hand-off (no broker here) it is ignored, as before. */
async function answerRemoval(handOff: SlackWorkspaceRemovedHandOff | undefined, removal: SlackWorkspaceRemovedEvent, log: SlackIngressLog): Promise<HttpResponse> {
  if (handOff === undefined) return ignore(log, "workspace_removal_not_handled");
  try { await handOff(removal); }
  catch (error) {
    log("workspace.removal_failed", { reason: removal.reason, errorName: errorName(error) });
    return respond(500, { error: "removal could not be handed on" });
  }
  log("workspace.removal_handed_off", { reason: removal.reason });
  return respond(200, { ok: true });
}

/** A binding as the ingress reads it: with what its link row says about sharing (`shared`: a shared channel's link; `paused`: held until an owner or admin confirms it again), and the company it was read for. */
export type SlackBindingRead = SlackChannelBinding & { companyId?: string; shared?: true; paused?: true };

/** Shared Slack channels: hands a verified `channel_shared` to the broker, which pauses a link that was not confirmed as shared; throws when the broker did not take it (Slack then retries). */
export type SlackChannelSharedHandOff = (event: SlackChannelSharedEvent) => Promise<void>;

/** The answer to a verified `channel_shared`. Without a hand-off (no broker here) it is ignored, as before. */
async function answerChannelShared(handOff: SlackChannelSharedHandOff | undefined, event: SlackChannelSharedEvent, log: SlackIngressLog): Promise<HttpResponse> {
  if (handOff === undefined) return ignore(log, "channel_shared_not_handled");
  try { await handOff(event); }
  catch (error) {
    log("channel.shared_hand_off_failed", { errorName: errorName(error) });
    return respond(500, { error: "channel_shared could not be handed on" });
  }
  log("channel.shared_handed_off", {});
  return respond(200, { ok: true });
}

/** The events the broker alone acts on, handed to it after the signature check: a workspace removal and a channel that became shared. Undefined: the payload is neither. */
async function answerBrokerEvent(handOffs: { workspaceRemoved?: SlackWorkspaceRemovedHandOff | undefined; channelShared?: SlackChannelSharedHandOff | undefined }, payload: Record<string, unknown>, log: SlackIngressLog): Promise<HttpResponse | undefined> {
  const removal = slackWorkspaceRemovalOf(payload);
  if (removal !== undefined) return answerRemoval(handOffs.workspaceRemoved, removal, log);
  const sharing = slackChannelSharedOf(payload);
  return sharing === undefined ? undefined : answerChannelShared(handOffs.channelShared, sharing, log);
}

export interface SlackIngressDependencies extends SlackCompanyDependencies {
  secrets: () => Promise<SlackSecrets>;
  workspaceRemoved?: SlackWorkspaceRemovedHandOff;
  channelShared?: SlackChannelSharedHandOff;
  getBinding: (teamId: string, channelId: string) => Promise<SlackBindingRead | undefined>;
  claimEvent: (eventId: string, expiresAtSeconds: number) => Promise<boolean>;
  releaseEvent: (eventId: string) => Promise<void>;
  /**
   * B6: the one record per Slack message (team, channel, ts) that makes the app_mention and the plain copy of one message, and Slack's retries of either, one message routed (slack-message-claims.ts), as in the adapter front.
   * Absent: kept in this process only (a test); the deployed ingress always has the threads table's.
   */
  messageClaims?: SlackMessageClaims;
  /** How long a plain copy that may have an app_mention twin waits for it (default 1.5 s); `sleep` is the wait. For tests. */
  messageHoldMilliseconds?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  changePending: (threadSubject: string, delta: 1 | -1) => Promise<number>;
  /** `queuedBehind` is how many earlier requests in the thread this one waits behind (spec 014 FR-026). */
  enqueue: (message: SlackRequestMessage, messageGroupId: string, queuedBehind: number) => Promise<void>;
  postMessage: (input: { channel: string; threadTs: string; text: string; blocks?: Array<Record<string, unknown>> }) => Promise<void>;
  /**
   * The stop command (#126): cancels the thread's running task, which the thread's queued messages
   * would otherwise wait behind. Absent: "stop" is an ordinary request.
   */
  stopTask?: (thread: SlackThread, userId: string) => Promise<StopAnswer>;
  /**
   * Gap 3: starts a task in this exact thread on a named path (`quick: ...`, `full: ...`). Absent: every mention goes
   * to the chat agent's queue, as before tasks could start in Slack.
   */
  startWorkflow?: (input: SlackWorkflowStartInput) => Promise<{ queued: boolean; queue?: SlackQueuedNotice } | void>;
  /** Holds any other request (a plain @AgentX request, `workflow: ...`) and asks its requester Quick or Full; it never defaults. */
  requestWorkflowChoice?: (input: { thread: SlackThread; userId: string; instructions: string; requestId: string }) => Promise<void>;
  /** Starts the request waiting in the thread on the requester's chosen path. A refused start throws SlackWorkflowStartError. */
  chooseWorkflowPath?: (input: { thread: SlackThread; userId: string; workflowPath: WorkflowPath }) => Promise<WorkflowChoiceResult>;
  /** Who a Quick or Full choice waiting in the thread belongs to, so their plain `quick` or `full` reply is read. */
  pendingWorkflowChoice?: (thread: SlackThread) => Promise<WaitingChoice | undefined>;
  /**
   * Task 21: queues a plain top-level request (no `quick:`, `full:`, `workflow…:` or `chat:`) for the Slack service to
   * route after Slack has its answer: a question goes to the chat agent, a change gets a card suggesting Quick or Full.
   * Absent: such a request asks Quick or Full here (`requestWorkflowChoice`), as before.
   */
  routeRequest?: (message: SlackRequestMessage, messageGroupId: string, taskQuestion?: TaskQuestionRoute) => Promise<void>;
  /**
   * Decision 134: the broker's own record of a routed request (its thread, sender and text, from this verified Slack
   * event), keyed by its choice ID. A quick start takes the text and the requester from it, never from the Slack
   * service. Best effort: without it, a clear small change gets the card with Start.
   */
  recordIntake?: (input: SlackIntakeRecordInput) => Promise<void>;
  /**
   * Decision 147: whether a plain thread reply is addressed to AgentX without a mention: AgentX answered this person in
   * this thread, and its last answer there is under 24 hours old. Absent: plain replies outside task threads are ignored.
   */
  threadContinuation?: (thread: SlackThread, userId: string, nowSeconds: number) => Promise<{ assistant: boolean } | undefined>;
  /** Task 21: the requester's typed `answer` to a waiting choice: its request goes to the chat agent instead. Absent: `answer` is not read. */
  answerWorkflowChoice?: (input: { thread: SlackThread; userId: string }) => Promise<WorkflowChoiceOutcome>;
  /**
   * Spec 025 FR-035: shared task threads. Absent (the legacy deployment): every thread is ordinary.
   * `lookup` gives the thread's mode, or undefined for an ordinary thread, and throws when it cannot
   * tell. `claimNotice` answers true for at most one caller per thread per hour.
   */
  sharedTask?: {
    /** `workflowThread`: the thread of a task started in Slack, which its owner drives from the thread. */
    lookup: (thread: SlackThread) => Promise<{ mode: "view" | "continue"; closed: boolean; taskId?: string; workflowThread?: true } | undefined>;
    claimNotice: (threadSubject: string, nowSeconds: number, kind: "view" | "closed") => Promise<boolean>;
    /**
     * SLACK-UX-1207: true for at most one caller per thread and task, for as long as the claim is kept (an hour): the one "Already started" notice a repeated Quick, Full, Start or Answer word gets. Absent: that word is told
     * nothing (never more than once, so never without a claim); a claim that cannot be made throws.
     */
    claimStartedNotice?: (threadSubject: string, taskId: string, nowSeconds: number) => Promise<boolean>;
    /** True for at most one caller per thread and task for a day: the one "mention @Rovara to answer" hint a plain reply gets while the task waits for answers. Absent: no hint (never more than once, so never without a claim). */
    claimAnswerHint?: (threadSubject: string, taskId: string, nowSeconds: number) => Promise<boolean>;
  };
  /**
   * Captures an explicit, signed @AgentX reply only for a task the current owner can access. Used in a shared
   * thread that is not a Slack-started task's own thread; that thread's replies go to `recordThreadNote`.
   */
  captureFeedbackNote?: (input: { taskId: string; thread: SlackThread; userId: string; eventId: string; messageTs: string; text: string }) => Promise<{ captured: boolean }>;
  /**
   * Gap 2: saves any reply, mention or not and from anyone, in a Slack-started task's open thread as input for
   * the task's next step. "refused" is an expected answer (the task closed, or its note limit is reached); a
   * throw means the reply could not be saved, and Slack retries it. Absent: such replies are not read.
   */
  recordThreadNote?: (input: { taskId: string; thread: SlackThread; userId: string; messageTs: string; eventId: string; text: string; smallTalk?: true; mention?: true; choiceWord?: true }) => Promise<ThreadNoteAnswer>;
  /** A message only `user` sees in the thread (chat.postEphemeral). Absent: such acknowledgements are skipped. */
  postEphemeral?: (input: { channel: string; threadTs: string; user: string; text: string; blocks?: Array<Record<string, unknown>> }) => Promise<void>;
  /**
   * #340: `connect chatgpt`, `chatgpt status` and `disconnect chatgpt`, answered by the broker for the Slack user.
   * Handled here, like stop, so they never wait behind a running task. Absent: they are ordinary requests.
   */
  chatgpt?: (input: { command: ChatGptSlackCommand; teamId: string; userId: string }) => Promise<BrokerAnswer>;
  now?: () => number;
  log?: SlackIngressLog;
  /**
   * Messages a person posts through an app with their own token (spec 014 US2). They carry bot_id or
   * app_id and are accepted only when `accept` is true and Slack confirms `user` is a person.
   * Absent: every app-posted message is ignored, as before feature 014.
   */
  appPosted?: { accept: boolean; checkMember: (userId: string) => Promise<SlackMemberCheck> };
  /**
   * Per-thread brake (spec 014 FR-011). Absent: no limit. `countTurn` must increment atomically and
   * return the new count; the single pause notice relies on exactly one caller seeing perMinute + 1.
   * `releaseTurn` must decrement the same counter atomically; it undoes a `countTurn` whose event was
   * then released because enqueueing failed, so a Slack retry of that event is not double-counted.
   */
  turnLimit?: {
    perMinute: number;
    countTurn: (threadSubject: string, windowStartSeconds: number, expiresAtSeconds: number) => Promise<number>;
    releaseTurn: (threadSubject: string, windowStartSeconds: number) => Promise<void>;
  };
}

/** What the router needs: everything the ingress does but Slack's signing secret. */
export type SlackRouterDependencies = Omit<SlackIngressDependencies, "secrets">;

export interface HttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

/** A parsed Slack mention or thread reply. */
export interface SlackMention {
  /** An app_mention, or (gap 2) a plain message posted in a thread. */
  kind: "mention" | "message";
  eventId: string;
  thread: SlackThread;
  userId: string;
  text: string;
  messageTs: string;
  isThreadReply: boolean;
  /** The speaker's own Slack workspace as the event names it (`user_team`, else `team`); it is the thread's workspace here, or the event is not read. Absent when the event names none. */
  userTeamId?: string;
  botUserId?: string;
  /** The event carries bot_id, app_id or bot_profile: a person's own token through an app, or a bot. */
  appPosted: boolean;
}

const TURN_WINDOW_SECONDS = 60;
// A window's counter outlives the window by one more, so a late event still finds it.
const TURN_COUNTER_TTL_SECONDS = 2 * TURN_WINDOW_SECONDS;

const UNVERIFIED_MEMBER_NOTICE = "I couldn't confirm that this message came from a person, so I didn't act on it. Try again, or type the request in Slack.";
/** Gap 2: the private acknowledgements in a Slack-started task's thread. */
const THREAD_NOTE_NOT_SAVED = "I couldn't save this reply for the task. It may be closed, or it already has as many replies as I keep.";
const NOTHING_RUNNING_NOTICE = "Nothing is running for this task right now.";
const NOT_OWNER_STOP_NOTICE = "Only the person who started this task can stop it.";
/** A typed stop on a task that was waiting (nothing was running): the task was closed, the same as Close on the Rovara page. The outcome is said now: no later message is promised. */
export const STOP_CLOSED_NOTICE = "Stopped. This task was waiting for you, so nothing was running; I closed it and nothing more will run. Any pull request it opened stays on GitHub.";
export const STOP_CLOSE_ON_WEB_NOTICE = "This task has work that was never published, so closing it needs your choice about that work. Open the task on the Rovara page and press Close task there.";
/** The close met a task that changed meanwhile (more work written, a step moved on): nothing was closed. Said generically: the page shows what changed. */
export const STOP_CLOSE_CHANGED_NOTICE = "The task changed while closing; open it on the Rovara page to close it.";
/** The close of a waiting task failed for a reason that is not the person's permission (unavailable, busy, the task moved on in a race): never "not the owner". */
export const STOP_CLOSE_FAILED_NOTICE = "Couldn't close the task just now. Try again in a moment, or close it on the Rovara page.";
/** A second stop (or a retried call) on a task that is already over: said as it is, never as a refusal. */
export const STOP_ALREADY_ENDED_NOTICE = "This task is already closed or stopped, so there is nothing to stop.";
/** The task waits for a person, so nothing runs to stop, and this person is not who may close it: only its owner can. No later message is promised. */
export const STOP_OWNER_ONLY_NOTICE = "This task is waiting, so nothing is running to stop. Only the task's owner can close a task that is waiting.";
/** RR1214-2: `quick`, `full` or `start` typed alone in a thread where no choice waits (the offer is gone, or the message was never a task request): said out loud, never dropped. Neutral about why nothing waits. */
export const NO_REQUEST_TO_START_NOTICE = "There's no request waiting to start in this thread. To start a task, mention me with what you want and the path, for example `@Rovara full: add CSV export to the CLI` or `@Rovara quick: fix the login typo`.";
const PATH_WITHOUT_REQUEST_NOTICE = "Add your request after it, for example `quick: fix the login typo`.";
/**
 * Said when a Slack task would start, or a path be chosen, but this ingress cannot read task threads: a task
 * started here could not be driven from its thread, so none is started.
 */
/** DEC 254zzz80 (R2-F1): a NAMED company's typed @mention in a channel no project is connected to. Fixed words: no project, channel or company name. */
export const SLACK_CHANNEL_NOT_BOUND_NOTICE = "This channel isn't connected to a Rovara project yet, so I can't work on requests here. A project admin can connect it in Rovara.";
export const SLACK_TASK_THREADS_OFF_NOTICE = "Rovara can't run tasks from Slack threads here yet. Ask a Rovara admin to turn on Slack task threads.";
/** The start-word reply where task threads are off: nothing waits, and no `@Rovara full:` example is given because it would start nothing. */
export const NO_REQUEST_TO_START_THREADS_OFF_NOTICE = `There's no request waiting to start in this thread. ${SLACK_TASK_THREADS_OFF_NOTICE}`;

/** NOT_OWNER: a Slack-started task's own thread, where only the task's owner may stop it. */
export type StopOutcome = "CANCEL_REQUESTED" | "NOTHING_RUNNING" | "NOT_OWNER" | "CLOSED" | "CLOSE_ON_WEB" | "CLOSE_CHANGED" | "CLOSE_FAILED" | "ALREADY_ENDED" | "OWNER_ONLY";
const STOP_OUTCOMES: readonly string[] = ["CANCEL_REQUESTED", "NOTHING_RUNNING", "NOT_OWNER", "CLOSED", "CLOSE_ON_WEB", "CLOSE_CHANGED", "CLOSE_FAILED", "ALREADY_ENDED", "OWNER_ONLY"];
/** A stop's outcome with the task's page address, when the notice for it names the page (`OWNER_ONLY`). A plain outcome carries no address. */
export type StopAnswer = StopOutcome | { outcome: StopOutcome; pageUrl?: string | undefined };

/** The stop command through the broker's `stop-task` event; any other answer throws. */
export async function stopTaskThroughBroker(invoke: (event: Record<string, unknown>) => Promise<BrokerReply>, thread: SlackThread, userId: string): Promise<StopAnswer> {
  const reply = await invoke({ source: "agentx.slack-ingress", action: "stop-task", thread, userId });
  const body = asRecord(JSON.parse(reply.body ?? "{}"));
  if (reply.statusCode !== 200 || typeof body.outcome !== "string" || !STOP_OUTCOMES.includes(body.outcome)) {
    throw new Error("broker stop failed");
  }
  const outcome = body.outcome as StopOutcome;
  return typeof body.pageUrl === "string" && /^https:\/\//u.test(body.pageUrl) ? { outcome, pageUrl: body.pageUrl } : outcome;
}

type SharedThreadLookup = { mode: "view" | "continue"; closed: boolean; taskId?: string; workflowThread?: true };

/**
 * An owner's @AgentX reply in a shared thread, offered to the broker's `feedback-note` event as a PR feedback
 * note. A 4xx answer is an expected refusal; a 5xx answer, or one that cannot be read, throws so Slack retries.
 */
export async function captureFeedbackNoteThroughBroker(
  invoke: (event: Record<string, unknown>) => Promise<BrokerReply>,
  input: { taskId: string; thread: SlackThread; userId: string; eventId: string; messageTs: string; text: string },
): Promise<{ captured: boolean }> {
  const reply = await invoke({ source: "agentx.slack-ingress", action: "feedback-note", ...input });
  const status = reply.statusCode ?? 500;
  // A refusal (not the owner, too long, another thread) is expected: not captured, never a Slack retry.
  if (status >= 400 && status < 500) return { captured: false };
  const body = status === 200 ? asRecord(JSON.parse(reply.body ?? "{}")) : {};
  if (typeof body.captured !== "boolean") throw new Error("broker feedback note failed");
  return { captured: body.captured };
}

/**
 * Gap 2: records a reply in a Slack-started task's own open thread through the broker's `thread-note` event, with
 * `invoke` delivering the event and returning the broker's answer. A 4xx answer is an expected refusal; a 5xx
 * answer, or an answer that cannot be read, throws so Slack retries the reply.
 */
/** Decision 134: a routed request as the ingress received it from Slack, for the broker's intake record. */
export interface SlackIntakeRecordInput { choiceId: string; thread: SlackThread; userId: string; text: string }

/** Writes the broker's intake record of a routed request; anything but a 200 answer throws. */
export async function recordIntakeThroughBroker(invoke: (event: Record<string, unknown>) => Promise<BrokerReply>, input: SlackIntakeRecordInput): Promise<void> {
  const reply = await invoke({ source: "agentx.slack-ingress", action: "intake-record", ...input });
  if (reply.statusCode !== 200) throw new Error("broker intake record failed");
}

/** What the broker did with a task-thread reply; `small_talk` (decision 134): not saved, the reply is small talk. */
export type ThreadNoteOutcome = "captured" | "duplicate" | "refused" | "small_talk";
/** L4-U5d: for a task the core owns the broker also names the notice to say back (`notice`: a code, the words are `THREAD_INPUT_WORDS`'s) and says it is the core's (`core`). */
export interface ThreadNoteAnswer { outcome: ThreadNoteOutcome; notice?: ThreadInputNotice; core?: true; /** SLACK-UX-1207: with the notice `already_started`, the path the task runs on and its page (each only where the broker knew it). */ started?: { path?: "QUICK" | "FULL"; link?: string }; /** UX lane I: with the notice `plan_note_saved`, the task's page. */ link?: string; /** With `plan_note_saved` and `decision_typed`: the step the person is at (the requirements, the design or the plan). */ gate?: PlanCardKind; /** With the notice `status_answer`: the task's status line. */ words?: string }

export async function recordThreadNoteThroughBroker(
  invoke: (event: Record<string, unknown>) => Promise<BrokerReply>,
  input: { taskId: string; thread: SlackThread; userId: string; messageTs: string; eventId: string; text: string; smallTalk?: true; mention?: true; choiceWord?: true },
): Promise<ThreadNoteAnswer> {
  const reply = await invoke({ source: "agentx.slack-ingress", action: "thread-note", ...input });
  const status = reply.statusCode ?? 500;
  if (status >= 400 && status < 500) return { outcome: "refused" };
  if (status !== 200) throw new Error("broker thread note failed");
  const body = asRecord(JSON.parse(reply.body ?? "{}"));
  if (body.outcome !== "captured" && body.outcome !== "duplicate" && body.outcome !== "refused" && body.outcome !== "small_talk") throw new Error("broker thread note failed");
  // The core's answers also say which fixed words to use; anything that is not one of ours is not a notice.
  const started = body.notice === "already_started" ? startedOf(body.started) : undefined;
  return { outcome: body.outcome, ...(body.core === true && isThreadInputNotice(body.notice) ? { notice: body.notice, core: true as const } : body.core === true ? { core: true as const } : {}), ...(started === undefined ? {} : { started }), ...noticeDetailsOf(body) };
}

/** The notices that carry the task's page (the plan note, and the typed decision words: said with the page where the decision is made). */
const NOTICES_WITH_LINK: ReadonlySet<unknown> = new Set(["plan_note_saved", "decision_typed", "decision_none", "decision_queued"]);
/** The notices whose words name the step the person was at (the requirements, the design or the plan): `decisionGateOf` checks the value again. */
const NOTICES_WITH_GATE: ReadonlySet<unknown> = new Set(["plan_note_saved", "decision_typed"]);
/** The notices said IN the thread (never privately), by the mention's own copy: a typed decision word that decides nothing, and answers that were taken (a word or an answer that gets no visible reply reads as ignored). */
const SAID_IN_THREAD: ReadonlySet<unknown> = new Set(["decision_typed", "decision_none", "decision_queued", "answers_saved"]);

/** The words a notice carries beyond its code: the task's page for `plan_note_saved` and the decision words, the task's status line (bounded) for `status_answer`. */
function noticeDetailsOf(body: Record<string, unknown>): { link?: string; words?: string; gate?: PlanCardKind } {
  const gate = NOTICES_WITH_GATE.has(body.notice) ? decisionGateOf(body.gate) : undefined;
  return {
    ...(NOTICES_WITH_LINK.has(body.notice) && typeof body.link === "string" ? { link: body.link } : {}),
    ...(gate === undefined ? {} : { gate }),
    ...(body.notice === "status_answer" && typeof body.words === "string" && body.words.length <= 1_000 ? { words: body.words } : {}),
  };
}

/** What the broker said of a task that already started: only the path's own two words and a string for the link (`alreadyStartedWords` checks the link again before it is said). */
function startedOf(value: unknown): { path?: "QUICK" | "FULL"; link?: string } | undefined {
  const record = asRecord(value);
  return { ...(record.path === "QUICK" || record.path === "FULL" ? { path: record.path } : {}), ...(typeof record.link === "string" ? { link: record.link } : {}) };
}

/**
 * The ack time of an event the Slack Lambda's entry acknowledged, for its handed-off copy (slack-ack-handler.ts). Set only by `createAwsSlackHandler`, from a hand-off recognised without a `requestContext`, never from a request's own fields.
 */
export interface SlackEventAck { ackedAt: number }

/** Slack's signature against now, as for every request that comes from outside; for the copy of an acknowledged event, against the time the entry acknowledged it (slack-signing.ts `validSignatureAtAck`). */
function eventSignatureHolds(signingSecret: string, headers: Record<string, string | undefined>, rawBody: string, nowMilliseconds: number, ack: SlackEventAck | undefined): boolean {
  return ack === undefined
    ? validSignature(signingSecret, headers["x-slack-request-timestamp"], headers["x-slack-signature"], rawBody, nowMilliseconds)
    : validSignatureAtAck(signingSecret, headers["x-slack-request-timestamp"], headers["x-slack-signature"], rawBody, ack.ackedAt, nowMilliseconds);
}

export function createSlackIngressHandler(dependencies: SlackIngressDependencies) {
  const now = dependencies.now ?? Date.now;
  const log: SlackIngressLog = dependencies.log ?? (() => undefined);
  const route = createSlackMentionRouter(dependencies);
  const turnDependencies = slackMessageTurnDependencies(dependencies, now);
  return async (event: HttpApiV2Event, ack?: SlackEventAck): Promise<HttpResponse> => {
    const rawBody = event.body === undefined
      ? ""
      : event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
    const headers = Object.fromEntries(
      Object.entries(event.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    const secrets = await dependencies.secrets();
    if (!eventSignatureHolds(secrets.signingSecret, headers, rawBody, now(), ack)) {
      log("request.rejected", { reason: "invalid_signature" });
      return respond(401, { error: "invalid Slack signature" });
    }
    let payload: Record<string, unknown>;
    try {
      payload = asRecord(JSON.parse(rawBody));
    } catch {
      return respond(400, { error: "request body is not JSON" });
    }
    if (payload.type === "url_verification") {
      return respond(200, { challenge: typeof payload.challenge === "string" ? payload.challenge : "" });
    }
    if (payload.type !== "event_callback") return ignore(log, "not_event_callback");
    const handedOn = await answerBrokerEvent(dependencies, payload, log);
    if (handedOn !== undefined) return handedOn;

    const mention = parseMention(payload);
    if ("reason" in mention) return refusedMention(dependencies, mention, log);
    const held = await unnamedSpeakerHold(dependencies, mention, log);
    if (held !== undefined) return held;
    // B6: one Slack message is routed once, by its identity (team, channel, ts), as in the adapter front: the app_mention and the plain copy, and Slack's retries, share it. The router reads a plain copy that names
    // the bot as the mention it is (`asHandedOn`), so both copies meet the same checks and either one routed is answered as the mention.
    return routeSlackMessageOnce(turnDependencies, mention, route, (answer) => respond(answer.statusCode, answer.body), log, headers["x-slack-retry-num"]);
  };
}

/**
 * Spec 062 Phase 7c2: the built-in Slack adapter's front, with SlackViaChannel on. It checks Slack's signature, keeps
 * Slack's own filters (its own messages, malformed events, other organisations), reads a plain reply only in a thread
 * Rovara posted in, and hands the rest to the channel API as neutral messages, after Slack has its answer. Everything
 * the core decides (bindings, stops, tasks, limits) is decided there.
 */
export function createSlackAdapterFront(deps: {
  secrets: () => Promise<Pick<SlackSecrets, "signingSecret">>;
  getBinding?: SlackIngressDependencies["getBinding"];
  /** Claims an event for its one answer (the not-connected notice), so Slack's retry and the duplicate ack copy post once. Absent: that notice is not posted. */
  claimEvent?: SlackIngressDependencies["claimEvent"];
  isRovaraThread: (thread: SlackThread) => Promise<boolean>;
  /**
   * B6: the one record per Slack message (team, channel, ts) that makes the app_mention and the plain copy of one message, and Slack's retries of either, one message handed on (slack-message-claims.ts).
   * A claim that cannot be made answers 500, so Slack tries again. Absent: kept in this process only (a test); the deployed front always has the table's.
   */
  messageClaims?: SlackMessageClaims;
  /** How long a plain copy that may have an app_mention twin waits for it (default 1.5 s); `sleep` is the wait. For tests. */
  messageHoldMilliseconds?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Hands the message on; it reaches the channel API after this request is answered. Throws when it cannot. */
  handOff: (message: InboundMessage) => Promise<void>;
  now?: () => number;
  log?: SlackIngressLog;
  postEphemeral?: SlackIngressDependencies["postEphemeral"];
  /** The outsider's reply in a shared channel's thread (a plain post, seen by everyone in the channel). Absent: none is posted. */
  postMessage?: SlackIngressDependencies["postMessage"];
  workspaceRemoved?: SlackWorkspaceRemovedHandOff;
  channelShared?: SlackChannelSharedHandOff;
  /** Direct messages to Rovara (`message.im`): the broker's hand-off and the words posted back. Absent: a direct message is ignored, as before. */
  direct?: SlackDirectDependencies["direct"];
} & SlackCompanyDependencies) {
  const now = deps.now ?? Date.now;
  const log: SlackIngressLog = deps.log ?? (() => undefined);
  const turnDependencies = slackMessageTurnDependencies(deps, now);
  return async (event: HttpApiV2Event, ack?: SlackEventAck): Promise<HttpResponse> => {
    const rawBody = event.body === undefined ? "" : event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
    const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
    const secrets = await deps.secrets();
    if (!eventSignatureHolds(secrets.signingSecret, headers, rawBody, now(), ack)) {
      log("request.rejected", { reason: "invalid_signature" });
      return respond(401, { error: "invalid Slack signature" });
    }
    let payload: Record<string, unknown>;
    try {
      payload = asRecord(JSON.parse(rawBody));
    } catch {
      return respond(400, { error: "request body is not JSON" });
    }
    if (payload.type === "url_verification") return respond(200, { challenge: typeof payload.challenge === "string" ? payload.challenge : "" });
    if (payload.type !== "event_callback") return ignore(log, "not_event_callback");
    const handedOn = await answerBrokerEvent(deps, payload, log);
    if (handedOn !== undefined) return handedOn;
    // A direct message to Rovara (`message.im`) has no channel binding or Rovara thread: it is read here, by the person it is from, and the broker's core decides which task it is for.
    const directAnswer = await directMessageResponse(deps, payload, log);
    if (directAnswer !== undefined) return directAnswer;
    const mention = parseMention(payload);
    if ("reason" in mention) return refusedMention(deps, mention, log);
    const plainRefused = await plainReplyRefusal(deps, mention, log);
    if (plainRefused !== undefined) return plainRefused;
    // #1650: every workspace goes through its company; with no Slack company wiring nothing is handed on.
    if (deps.workspaces === undefined) return ignore(log, "workspace_not_connected");
    const refused = await adapterCompanyRefusal({ ...deps, workspaces: deps.workspaces }, mention, log, now);
    if (refused !== undefined) return refused;
    // After every refusal of the speaker or the channel (they are said and logged as before), one Slack message is handed on once, by its identity (team, channel, ts): the app_mention and the plain copy, and Slack's retries, share it.
    const handed = await handOnSlackMessageOnce(turnDependencies, mention, () => deps.handOff(inboundOfSlackMention(asHandedOn(mention), now())), log, headers["x-slack-retry-num"]);
    if (handed !== undefined) return respond(handed.statusCode, handed.body);
    log("adapter.handed_off", { eventId: mention.eventId, kind: mention.kind });
    return respond(200, { ok: true });
  };
}

/**
 * What the adapter's front says of a plain thread reply before anything is handed on, or undefined to hand it on (a mention always is): a plain reply is read only in a thread Rovara posted in. Slack also sends an @Rovara reply in a thread twice,
 * as an app_mention and as a plain message: the two are one message (same team, channel and ts) and only one is handed on, the app_mention when both arrive (`takeSlackMessageOnce`). The channel API gets the text with the mention taken out, so it
 * could not tell the plain copy from a plain reply, and answered the copy of `@Rovara 1. a / 2. a` with "This task is waiting for answers. Mention @Rovara ..." while the mention copy answered the questions (beta 2026-12-15).
 */
async function plainReplyRefusal(deps: { isRovaraThread: (thread: SlackThread) => Promise<boolean> }, mention: SlackMention, log: SlackIngressLog): Promise<HttpResponse | undefined> {
  if (mention.kind !== "message") return undefined;
  let ours: boolean;
  try {
    ours = await deps.isRovaraThread(mention.thread);
  } catch (error) {
    // Nothing was handed on: Slack's retry is handled as new.
    log("adapter.thread_lookup_failed", { eventId: mention.eventId, errorName: errorName(error) });
    return respond(500, { error: "thread could not be checked" });
  }
  return ours ? undefined : ignore(log, "not_rovara_thread");
}

/** A parsed Slack mention or reply as the channel API takes it: the bot's own mention removed, the rest as typed. */
export function inboundOfSlackMention(mention: SlackMention, nowMs: number): InboundMessage {
  const text = slackRequestText(mention.text, mention.botUserId);
  return InboundMessageSchema.parse({
    version: 2,
    channel: SLACK_CHANNEL,
    eventId: mention.eventId,
    conversation: conversationFromSlackThread(mention.thread),
    actor: { channel: SLACK_CHANNEL, tenant: mention.thread.teamId, userId: mention.userId },
    // An empty mention is still a request: the core answers that it needs one.
    text: text === "" ? " " : text,
    receivedAt: new Date(nowMs).toISOString(),
    ...(mention.kind === "message" ? { addressed: false } : {}),
    messageId: mention.messageTs,
    ...(mention.appPosted ? { viaApp: true } : {}),
  });
}

/** The router's mention for a message the built-in adapter handed on: its text has no bot mention left to remove. */
export function slackMentionOfInbound(message: InboundMessage): SlackMention {
  const thread = slackThreadOf(message.conversation);
  const messageTs = message.messageId ?? thread.threadTs;
  return {
    kind: message.addressed === false ? "message" : "mention",
    eventId: message.eventId,
    thread,
    userId: message.actor.userId,
    text: message.text,
    messageTs,
    isThreadReply: messageTs !== thread.threadTs,
    // No user ID is "-": a mention of someone else at the start of the text is kept, as Slack's own ingress keeps it.
    botUserId: "-",
    appPosted: message.viaApp === true,
  };
}

/**
 * Everything the ingress decides about one parsed mention or thread reply: whether it is read at all, a stop, a
 * ChatGPT command, a task thread's note, a Quick or Full answer, a new task, or a request for the chat agent. Spec 062
 * Phase 7c2: the channel API runs this same router for the built-in Slack adapter, with its own transport.
 */
export function createSlackMentionRouter(dependencies: SlackRouterDependencies): (mention: SlackMention) => Promise<HttpResponse> {
  const now = dependencies.now ?? Date.now;
  const log: SlackIngressLog = dependencies.log ?? (() => undefined);
  return async (incoming) => {
    const mention: SlackMention = incoming;
    if (mention.appPosted && !dependencies.appPosted) return ignore(log, "bot_or_edited_message");
    if (mention.appPosted && !dependencies.appPosted?.accept) return ignore(log, "app_posted_disabled");
    const { thread } = mention;
    // #1650: every workspace goes through its company; with no Slack company wiring nothing is read.
    if (dependencies.workspaces === undefined) return ignore(log, "workspace_not_connected");
    const checked = await companyChecks(dependencies.workspaces, thread.teamId, log);
    if ("ignored" in checked) return checked.ignored;
    try {
      return await slackRequestWorkspace.run(checked.workspace, () => companyRoute(mention));
    } catch (error) { return ignore(log, "company_check_failed", { errorName: errorName(error) }); }
  };
  async function companyRoute(mention: SlackMention): Promise<HttpResponse> {
    const { thread } = mention;
    const binding = await dependencies.getBinding(thread.teamId, thread.channelId);
    if (binding === undefined) return notBound(mention);
    if (!await slackBindingInCompany(dependencies, thread.teamId, binding)) return ignore(log, "channel_not_bound");
    // A link paused because its channel became shared after it was linked answers nothing, not even the not-bound notice, until an owner or admin confirms it again.
    if (binding.paused === true) return ignore(log, "channel_paused");
    return route(mention, binding);
  }
  /**
   * DEC 254zzz80 (R2-F1): a channel with no binding. A person's typed @mention is answered once in its thread (the event is claimed first, so Slack's retry is not answered
   * twice), through the verified request's own workspace token: it is never silent there. Every other case (a plain message, an app-posted mention, or a company that cannot
   * be read) is ignored.
   */
  async function notBound(mention: SlackMention, fields: Record<string, string> = {}): Promise<HttpResponse> {
    let company: string | undefined;
    if (mention.kind === "mention" && !mention.appPosted) {
      try { company = await slackBindingCompany(dependencies, mention.thread.teamId); } catch { company = undefined; }
    }
    if (company === undefined) return ignore(log, "channel_not_bound", fields);
    if (!await dependencies.claimEvent(mention.eventId, Math.floor(now() / 1_000) + EVENT_RETENTION_SECONDS)) return ignore(log, "duplicate_event", { eventId: mention.eventId });
    log("event.channel_not_bound_answered", { eventId: mention.eventId });
    await post(dependencies, log, mention.thread, SLACK_CHANNEL_NOT_BOUND_NOTICE, "channel_not_bound.notice_failed");
    return respond(200, { ok: true });
  }
  async function route(incoming: SlackMention, checkedBinding?: SlackChannelBinding): Promise<HttpResponse> {
    let mention = incoming;
    const { thread } = mention;
    const binding = checkedBinding ?? await dependencies.getBinding(thread.teamId, thread.channelId);
    if (!binding) return notBound(mention, { channelId: thread.channelId });
    // Gap 2: a plain message is read only in a Slack-started task's own open thread. Every other channel
    // message is left alone before it is claimed, checked or stored.
    let shared: SharedThreadLookup | undefined;
    let sharedLooked = false;
    // Gap 3: the requester's plain `quick` or `full` in a thread waiting for their choice is read too.
    let choiceAnswer = false;
    if (mention.kind === "message") {
      try {
        choiceAnswer = await isChoiceAnswer(dependencies, mention);
      } catch (error) {
        // Nothing was claimed yet: Slack's retry is handled as new.
        log("workflow.choice_lookup_failed", { eventId: mention.eventId, errorName: errorName(error) });
        return respond(500, { error: "thread could not be checked" });
      }
    }
    // Decision 147: a plain reply from the person AgentX answered in this thread (in the last 24 hours) is handled as a mention.
    let continued = false;
    let toAssistant = false;
    if (mention.kind === "message" && !choiceAnswer) {
      if (dependencies.sharedTask !== undefined) {
        try {
          shared = await dependencies.sharedTask.lookup(thread);
        } catch (error) {
          // Nothing was claimed yet: Slack's retry is handled as new.
          log("shared_task.lookup_failed", { eventId: mention.eventId, errorName: errorName(error) });
          return respond(500, { error: "shared thread could not be checked" });
        }
        sharedLooked = true;
      }
      const taskThread = shared?.workflowThread === true && !shared.closed && dependencies.recordThreadNote !== undefined;
      if (!taskThread) {
        // Only a person's own plain reply in a thread, never an app's post. (A plain copy of an @mention never comes here: the ingress routes it as the mention it is, B6 `routeSlackMessageOnce`.)
        if (!mention.isThreadReply || mention.appPosted || dependencies.threadContinuation === undefined) return ignore(log, "not_task_thread");
        let addressed: { assistant: boolean } | undefined;
        try {
          addressed = await dependencies.threadContinuation(thread, mention.userId, Math.floor(now() / 1_000));
        } catch (error) {
          // Nothing was claimed yet: Slack's retry is handled as new.
          log("thread_continuation.lookup_failed", { eventId: mention.eventId, errorName: errorName(error) });
          return respond(500, { error: "thread could not be checked" });
        }
        if (addressed === undefined) return ignore(log, "not_task_thread");
        continued = true;
        // Decision 148: where the chat assistant already answered, the reply is a message in its conversation, as a mention there is.
        toAssistant = addressed.assistant;
        mention = { ...mention, kind: "mention" };
        log("thread.continued", { eventId: mention.eventId });
      }
    }
    const person = answeredOrThrow(await slackCompanyIdentity(dependencies, thread.teamId, mention.userId));
    if (person.answer !== "linked") {
      await tellNotLinked(dependencies, log, thread, mention.userId, await slackLinkNotice(dependencies, thread.teamId, mention.userId));
      return respond(200, { ok: true });
    }
    const typed = slackRequestText(mention.text, mention.botUserId);
    if (/^use(?:\s|$)/i.test(typed) || chatGptSlackCommand(typed) !== undefined) {
      if (dependencies.postEphemeral !== undefined) await sendSlackPrivateNote(dependencies as { postEphemeral: NonNullable<typeof dependencies.postEphemeral> }, { channel: thread.channelId, threadTs: thread.threadTs, user: mention.userId, text: SLACK_WEB_SIGNIN_NOTICE });
      return respond(200, { ok: true });
    }
    let memberCheckError: string | undefined;
    if (mention.appPosted && dependencies.appPosted) {
      let member: SlackMemberCheck;
      try {
        member = await dependencies.appPosted.checkMember(mention.userId);
      } catch {
        // A check that throws is a check that failed: fail closed, and never log the error text.
        member = { outcome: "failed", error: "check_threw" };
      }
      if (member.outcome === "not_person") return ignore(log, "not_a_person");
      if (member.outcome === "failed") memberCheckError = member.error;
    }
    const nowSeconds = Math.floor(now() / 1_000);
    if (!await dependencies.claimEvent(mention.eventId, nowSeconds + EVENT_RETENTION_SECONDS)) {
      return ignore(log, "duplicate_event", { eventId: mention.eventId });
    }
    const subject = slackThreadSubject(thread);
    // #340: only a person's own mention connects their ChatGPT plan, and only they see the answer.
    const chatGptCommand = dependencies.chatgpt !== undefined && mention.kind === "mention" && !mention.appPosted
      ? chatGptSlackCommand(slackRequestText(mention.text, mention.botUserId)) : undefined;
    if (chatGptCommand !== undefined && dependencies.chatgpt !== undefined) {
      return chatGptCommandFromMention(dependencies, dependencies.chatgpt, log, mention, chatGptCommand);
    }
    // FR-035, C10: a view-only or closed shared thread gets one fixed notice an hour. Nothing is
    // queued or counted, so no thread workspace is ever made for it. A continue thread goes on as
    // any thread does. A record that cannot be read fails closed: Slack retries the event.
    if (dependencies.sharedTask) {
      if (!sharedLooked) {
        try {
          shared = await dependencies.sharedTask.lookup(thread);
        } catch (error) {
          await releaseQuietly(dependencies, log, mention.eventId, "shared_task.release_failed");
          log("shared_task.lookup_failed", { eventId: mention.eventId, errorName: errorName(error) });
          return respond(500, { error: "shared thread could not be checked" });
        }
      }
      const replyText = slackRequestText(mention.text, mention.botUserId);
      // A task started in Slack is driven from its own thread: a stop goes to the broker, which stops
      // only for the task's owner, and every other reply is saved as input for the task's next step.
      // Nothing said in the thread is ever queued as an ordinary request.
      if (shared?.workflowThread === true && !shared.closed && shared.taskId !== undefined) {
        return workflowThreadReply(dependencies, log, mention, shared.taskId, replyText, memberCheckError);
      }
      if (mention.isThreadReply && shared?.taskId !== undefined && dependencies.captureFeedbackNote !== undefined
        && memberCheckError === undefined && replyText.length > 0 && Buffer.byteLength(replyText, "utf8") <= 1_000) {
        try {
          const result = await dependencies.captureFeedbackNote({ taskId: shared.taskId, thread, userId: mention.userId,
            eventId: mention.eventId, messageTs: mention.messageTs, text: replyText });
          if (result.captured) {
            await post(dependencies, log, thread, "Note saved. Use the Rovara review details link above to choose what happens next.", "feedback_note.acknowledgement_failed");
            log("feedback_note.captured", { eventId: mention.eventId, taskId: shared.taskId });
            return respond(200, { ok: true });
          }
        } catch (error) {
          await releaseQuietly(dependencies, log, mention.eventId, "feedback_note.release_failed");
          log("feedback_note.capture_failed", { eventId: mention.eventId, errorName: errorName(error) });
          return respond(500, { error: "reply could not be saved" });
        }
      }
      // A closed thread gets the closed notice whoever started it; the view-only notice is never
      // posted in the thread of a task started in Slack.
      if (shared !== undefined && (shared.closed || (shared.mode === "view" && shared.workflowThread !== true))) {
        let notify = false;
        try {
          notify = await dependencies.sharedTask.claimNotice(subject, nowSeconds, shared.closed ? "closed" : "view");
        } catch (error) {
          log("shared_task.notice_claim_failed", { eventId: mention.eventId, errorName: errorName(error) });
        }
        log("shared_task.not_run", { eventId: mention.eventId, closed: shared.closed, notified: notify });
        if (notify) await post(dependencies, log, thread, shared.closed ? CLOSED_SHARED_NOTICE : VIEW_ONLY_NOTICE, "shared_task.notice_failed");
        return respond(200, { ok: true });
      }
      if (shared?.workflowThread === true) {
        // Never an ordinary coding request: the task moves on only through its owner's buttons.
        log("workflow_thread.reply_not_run", { eventId: mention.eventId });
        return respond(200, { ok: true });
      }
    }
    // Set only when a turn was actually counted, so the enqueue-failure path knows whether (and at
    // which window) to undo it.
    let countedWindowStart: number | undefined;
    if (dependencies.turnLimit) {
      const { perMinute, countTurn } = dependencies.turnLimit;
      const windowStart = nowSeconds - (nowSeconds % TURN_WINDOW_SECONDS);
      let turns: number;
      try {
        turns = await countTurn(subject, windowStart, windowStart + TURN_COUNTER_TTL_SECONDS);
      } catch {
        await releaseQuietly(dependencies, log, mention.eventId, "turn_limit.release_failed");
        log("turn_limit.failed", { eventId: mention.eventId });
        return respond(500, { error: "request could not be counted" });
      }
      countedWindowStart = windowStart;
      if (turns > perMinute) {
        log("thread.paused", { eventId: mention.eventId, turnsThisMinute: turns });
        if (turns === perMinute + 1) {
          await post(dependencies, log, thread, `I'm pausing this thread: it sent me more than ${perMinute} requests in a minute. Mention me again in a minute to continue. Anything waiting for your confirmation is still waiting; confirm again after a minute.`, "thread_paused.notice_failed");
        }
        return respond(200, { ok: true });
      }
    }
    if (memberCheckError !== undefined) {
      // Fail closed: an unconfirmed sender is never run, but the person is told rather than left in silence.
      log("event.ignored", { reason: "member_check_failed", slackError: memberCheckError });
      await post(dependencies, log, thread, UNVERIFIED_MEMBER_NOTICE, "member_check.notice_failed");
      return respond(200, { ok: true });
    }

    const text = slackRequestText(mention.text, mention.botUserId);
    if (!text) {
      await post(dependencies, log, thread, "Please include a request after mentioning Rovara.");
      log("mention.empty", { eventId: mention.eventId });
      return respond(200, { ok: true });
    }
    if (dependencies.stopTask && isStopCommand(text)) {
      let answer: StopAnswer;
      try {
        answer = await dependencies.stopTask(thread, mention.userId);
      } catch {
        log("stop.failed", { eventId: mention.eventId });
        await post(dependencies, log, thread, "I couldn't stop the running task. Try again in a moment.", "stop.notice_failed");
        return respond(200, { ok: true });
      }
      const { outcome, pageUrl } = stopAnswerParts(answer);
      log("stop.requested", { eventId: mention.eventId, outcome });
      // Nothing is running: the request goes to the orchestrator like any other.
      if (outcome !== "NOTHING_RUNNING") {
        await tellStopOutcome(dependencies, log, mention, outcome, pageUrl);
        return respond(200, { ok: true });
      }
    }
    // Gap 3: in a thread with a Quick or Full question waiting, a loose `quick` or `full` answers it (Task 21: `answer` sends it to
    // the answer service; `start` is the card's own Start button). Anywhere else (an ordinary chat thread) such a reply is an ordinary request.
    const waitingReply = await replyToWaitingChoice(dependencies, log, mention, text);
    if (waitingReply !== undefined) return waitingReply;
    // RR1214-2: a start word alone, in a thread that has nothing waiting for it, is no chat message: say how to start a task.
    const startWord = await sayHowToStart(dependencies, log, mention, text);
    if (startWord !== undefined) return startWord;
    let chatText = text;
    if (dependencies.startWorkflow) {
      const request = parseWorkflowStartRequest(text);
      // A plain request in a thread stays with the chat agent (an existing chat thread); only a prefixed one starts a
      // task there. A prefix always changes the text, so unchanged instructions mean no prefix. A stop that found
      // nothing running is the chat agent's too.
      // Decision 147: a continued reply is handled as a new request, routed like a top-level one.
      const plainThreadRequest = mention.isThreadReply && (!continued || toAssistant) && request.kind === "start" && request.instructions === text.trim();
      if (request.kind === "chat") {
        chatText = request.text;
      } else if (!plainThreadRequest && !isStopCommand(text)) {
        // Task 21: a plain top-level request (no prefix: the instructions are the whole text) is routed by the Slack
        // service, after Slack has its answer; `workflow:` still asks Quick or Full here.
        const routed = dependencies.routeRequest !== undefined && (!mention.isThreadReply || (continued && !toAssistant)) && request.path === undefined && request.instructions === text.trim();
        return startFromMention(dependencies, log, mention, request,
          routed ? () => queueRequest(dependencies, log, mention, request.instructions, countedWindowStart, now, true) : undefined);
      }
    }
    if (!chatText) {
      await post(dependencies, log, thread, "Please include a request after mentioning Rovara.");
      log("mention.empty", { eventId: mention.eventId });
      return respond(200, { ok: true });
    }
    return queueRequest(dependencies, log, mention, chatText, countedWindowStart, now, false);
  };
}

/**
 * Queues a claimed request for the Slack service, in its thread's order: for the chat agent, or (`routed`, Task 21) for
 * the service to route first. A queue that failed undoes every record of the event and answers 500, so Slack retries it.
 */
async function queueRequest(
  dependencies: SlackRouterDependencies,
  log: SlackIngressLog,
  mention: SlackMention,
  text: string,
  countedWindowStart: number | undefined,
  now: () => number,
  routed: boolean,
): Promise<HttpResponse> {
  const { thread } = mention;
  const subject = slackThreadSubject(thread);
  const message = SlackRequestMessageSchema.parse({
    version: 1,
    eventId: mention.eventId,
    thread,
    userId: mention.userId,
    text,
    receivedAt: new Date(now()).toISOString(),
  });
  const pending = await dependencies.changePending(subject, 1);
  const ahead = pending - 1;
  const groupId = createHash("sha256").update(subject).digest("hex");
  try {
    if (routed && dependencies.recordIntake !== undefined) {
      try {
        await dependencies.recordIntake({ choiceId: routedChoiceId(message.eventId), thread: message.thread, userId: message.userId, text: message.text });
      } catch (error) {
        log("intake.record_failed", { eventId: message.eventId, errorName: errorName(error) });
      }
    }
    await (routed ? dependencies.routeRequest!(message, groupId) : dependencies.enqueue(message, groupId, Math.max(ahead, 0)));
  } catch {
    // Undo all records so Slack's retry of this event is processed as new.
    await dependencies.changePending(subject, -1);
    if (dependencies.turnLimit && countedWindowStart !== undefined) {
      try {
        await dependencies.turnLimit.releaseTurn(subject, countedWindowStart);
      } catch (error) {
        // A missed decrement only means a retried event's turn is briefly over-counted; log it,
        // do not throw, and still release the claim so Slack's retry is processed as new.
        log("turn_limit.decrement_failed", { eventId: mention.eventId, errorName: errorName(error) });
      }
    }
    await releaseQuietly(dependencies, log, mention.eventId, "enqueue.release_failed");
    log("mention.enqueue_failed", { eventId: mention.eventId });
    return respond(500, { error: "request could not be queued" });
  }
  log("mention.accepted", { eventId: mention.eventId, pendingInThread: pending, ...(routed ? { routed: true } : {}) });
  // A routed request is answered by its card or its chat reply within seconds, so "Got it" would be noise.
  if (routed) return respond(200, { ok: true });
  // A message that is only a confirmation answer is answered by the confirmation itself (or the
  // turn it runs), so "Got it" would be noise. Waiting behind earlier requests is still said.
  if (ahead > 0) {
    await post(dependencies, log, thread, `Got it. This is queued behind ${ahead} earlier request${ahead === 1 ? "" : "s"} in this thread.`);
  } else if (parseConfirmationReply(text) === undefined) {
    await post(dependencies, log, thread, "Got it. I'm on it and will reply in this thread.");
  }
  return respond(200, { ok: true });
}

/**
 * What a typed stop is told, in the thread where the person can see it: a stop asked, a waiting task closed (said now, with its outcome: no later message is promised), a close that needs the web, or privately that it is not theirs to stop
 * or that nothing was running. Every outcome is said; none is left silent.
 */
async function tellStopOutcome(dependencies: SlackRouterDependencies, log: SlackIngressLog, mention: SlackMention, outcome: StopOutcome, pageUrl?: string): Promise<void> {
  const { thread } = mention;
  if (outcome === "CANCEL_REQUESTED") await post(dependencies, log, thread, "Stopping the running task. I'll reply here once it has stopped.", "stop.notice_failed");
  else if (outcome === "CLOSED") await post(dependencies, log, thread, STOP_CLOSED_NOTICE, "stop.notice_failed");
  else if (outcome === "CLOSE_ON_WEB") await post(dependencies, log, thread, STOP_CLOSE_ON_WEB_NOTICE, "stop.notice_failed");
  else if (outcome === "CLOSE_CHANGED") await post(dependencies, log, thread, STOP_CLOSE_CHANGED_NOTICE, "stop.notice_failed");
  else if (outcome === "CLOSE_FAILED") await ephemeral(dependencies, log, thread, mention.userId, STOP_CLOSE_FAILED_NOTICE);
  else if (outcome === "ALREADY_ENDED") await ephemeral(dependencies, log, thread, mention.userId, STOP_ALREADY_ENDED_NOTICE);
  else if (outcome === "OWNER_ONLY") await ephemeral(dependencies, log, thread, mention.userId, pageUrl === undefined ? `${STOP_OWNER_ONLY_NOTICE} Open it on the Rovara page.` : `${STOP_OWNER_ONLY_NOTICE} Open it on the Rovara page: ${pageUrl}`);
  else await ephemeral(dependencies, log, thread, mention.userId, outcome === "NOT_OWNER" ? NOT_OWNER_STOP_NOTICE : NOTHING_RUNNING_NOTICE);
}

/** A stop's answer as its outcome and the page address it may carry. */
const stopAnswerParts = (answer: StopAnswer): { outcome: StopOutcome; pageUrl?: string | undefined } => (typeof answer === "string" ? { outcome: answer } : answer);

/**
 * Gap 2: a claimed reply in a Slack-started task's own open thread. An @AgentX stop goes to the broker; any other
 * reply with text is saved as input for the task's next step. Expected refusals answer 200, so Slack never
 * retries them; only a save that could not be attempted answers 500, with the claim released.
 */
async function workflowThreadReply(
  dependencies: SlackRouterDependencies,
  log: SlackIngressLog,
  mention: SlackMention,
  taskId: string,
  replyText: string,
  memberCheckError: string | undefined,
): Promise<HttpResponse> {
  const { thread, eventId } = mention;
  if (memberCheckError !== undefined) {
    // Fail closed: a sender Slack could not confirm as a person adds nothing to the task.
    log("event.ignored", { reason: "member_check_failed", slackError: memberCheckError });
    return respond(200, { ok: true });
  }
  if (isStopCommand(replyText)) {
    if (mention.kind === "mention" && dependencies.stopTask) {
      let answer: StopAnswer;
      try {
        answer = await dependencies.stopTask(thread, mention.userId);
      } catch {
        log("stop.failed", { eventId });
        await post(dependencies, log, thread, "I couldn't stop the running task. Try again in a moment.", "stop.notice_failed");
        return respond(200, { ok: true });
      }
      const { outcome, pageUrl } = stopAnswerParts(answer);
      log("stop.requested", { eventId, outcome });
      await tellStopOutcome(dependencies, log, mention, outcome, pageUrl);
      return respond(200, { ok: true });
    }
  }
  if (replyText.length === 0) return ignore(log, "empty_thread_reply", { eventId });
  // Smart intake: "thanks", "great", "ok" in a task's thread is small talk, unless the task is waiting on this person (a
  // plan to approve, a question, a blocked step), when a short reply is their answer. The broker decides which, from the
  // task; small talk gets the fixed reply, with no model call, and is never saved as a task note.
  const smallTalk = smallTalkOf(replyText, { acknowledgements: true });
  if (dependencies.recordThreadNote === undefined) {
    // Never an ordinary coding request: the task moves on only through its owner's buttons.
    log("workflow_thread.reply_not_run", { eventId });
    return respond(200, { ok: true });
  }
  // SLACK-UX-1207: `start`, `quick`, `full` or `answer` in a task's own thread is a word of a card whose choice is already taken. It is never input for the task and starts nothing: the person it runs for is told once.
  const choiceWord = parseWorkflowChoiceReply(replyText) !== undefined;
  let outcome: ThreadNoteOutcome;
  let answer: ThreadNoteAnswer;
  try {
    answer = await dependencies.recordThreadNote(threadNoteInput(mention, taskId, replyText, smallTalk !== undefined, choiceWord));
    outcome = answer.outcome;
  } catch (error) {
    await releaseQuietly(dependencies, log, eventId, "thread_note.release_failed");
    log("thread_note.failed", { eventId, errorName: errorName(error) });
    return respond(500, { error: "reply could not be saved" });
  }
  if (choiceWordAlreadyStarted(choiceWord, answer)) return choiceWordAfterStart(dependencies, log, mention, taskId, answer);
  if (outcome === "small_talk" && smallTalk !== undefined) {
    log("thread_note.small_talk", { eventId, taskId, kind: smallTalk });
    // A mention is answered in the thread; a plain reply only privately, so the thread is not filled with acknowledgements.
    if (mention.kind === "mention") await post(dependencies, log, thread, smallTalkReply(smallTalk, "task"), "small_talk.reply_failed");
    else await ephemeral(dependencies, log, thread, mention.userId, smallTalkReply(smallTalk, "task"));
    return respond(200, { ok: true });
  }
  // A plain reply while the task waits for answers is not an answer: told once per thread how to answer (a plain copy of a mention is routed as the mention, B6, so it is never hinted).
  const hinted = await coreHint(dependencies, log, mention, taskId, answer);
  if (hinted !== undefined) return hinted;
  // Never the reply's text.
  log("thread_note.recorded", { eventId, taskId, outcome, kind: mention.kind });
  // BETA FIX 1: "approve" or "reject" typed in a plan's thread decides nothing in a chat (the core saved nothing): the person is told, privately, where the decision is made. Slack delivers an @mention twice (a plain copy and the
  // mention): they are one message, routed once (B6 `routeSlackMessageOnce`).
  // Only a mention asked AgentX something, so only a mention is answered, and only its sender sees it.
  if (mention.kind === "mention") {
    // L4-U5d: a task the core owns says its own fixed words, privately, and is never sent on as a question: the question reader answers from the old task records, which a core task does not have.
    if (answer.core === true) {
      await tellCoreAnswer(dependencies, log, mention, outcome, answer);
      return respond(200, { ok: true });
    }
    // The note is saved. A mention that could be a question is sent to the Slack service to decide; it answers or
    // leaves the note as an instruction, so no acknowledgement is posted here unless it could not be sent.
    if (outcome !== "refused" && await routeTaskQuestion(dependencies, log, mention, taskId, replyText)) return respond(200, { ok: true });
    await ephemeral(dependencies, log, thread, mention.userId, outcome === "refused" ? THREAD_NOTE_NOT_SAVED : TASK_NOTE_SAVED_TEXT);
  }
  return respond(200, { ok: true });
}

/**
 * The core's notices that are said and nothing more is done with the reply: a plain reply while the task waits for answers (told once per thread how to answer); BETA FIX 1: a typed "approve" or "reject", which decides nothing in a chat (with
 * a plan waiting, or with none); and answers that were taken. Each is said in the thread once: the two copies Slack sends of a mention are one message, routed once (B6). Undefined for any other answer.
 */
async function coreHint(dependencies: SlackRouterDependencies, log: SlackIngressLog, mention: SlackMention, taskId: string, answer: ThreadNoteAnswer): Promise<HttpResponse | undefined> {
  if (answer.core !== true) return undefined;
  if (answer.notice === "mention_to_answer") return await answerHint(dependencies, log, mention, taskId);
  if (!SAID_IN_THREAD.has(answer.notice) || answer.notice === undefined) return undefined;
  // Said IN the thread, where the owner who typed the word and everyone reading it can see it (a private note was invisible to the person's own check, and a typed word that gets no visible answer reads as ignored). The broker answers
  // these only to the person the task runs for, so they are never said to a stranger; the two copies of a mention are routed once (one answer). Answers that were taken are said only once (a repeat is `duplicate`, never here).
  log(`thread_note.${answer.notice}`, { eventId: mention.eventId, taskId });
  await post(dependencies, log, mention.thread, threadInputWordsOf(answer.notice, answer.link, answer.gate), `${answer.notice}.reply_failed`);
  return respond(200, { ok: true });
}

/** What a task the core owns says back, privately, to the person who mentioned it: its status line, or the fixed words of its notice (nothing for a duplicate). */
async function tellCoreAnswer(dependencies: SlackRouterDependencies, log: SlackIngressLog, mention: SlackMention, outcome: ThreadNoteOutcome, answer: ThreadNoteAnswer): Promise<void> {
  if (answer.notice === "status_answer" && answer.words !== undefined) await ephemeral(dependencies, log, mention.thread, mention.userId, answer.words);
  else if (outcome !== "duplicate") await ephemeral(dependencies, log, mention.thread, mention.userId, threadInputWordsOf(isThreadInputNotice(answer.notice) ? answer.notice : outcome === "captured" ? "note_saved" : "not_saved", answer.link, answer.gate));
}

/** SLACK-UX-1207: the reply was a card word and the broker said the core task already started (an answer it gives only to the person the task runs for). */
function choiceWordAlreadyStarted(choiceWord: boolean, answer: ThreadNoteAnswer): boolean {
  return choiceWord && answer.core === true && answer.notice === "already_started";
}

/** What a task-thread reply tells the broker: its ids and text, and only the flags that are set (small talk, an @mention, a card word). */
function threadNoteInput(mention: SlackMention, taskId: string, text: string, smallTalk: boolean, choiceWord: boolean): Parameters<NonNullable<SlackRouterDependencies["recordThreadNote"]>>[0] {
  const { thread, eventId, userId, messageTs } = mention;
  return { taskId, thread, userId, messageTs, eventId, text,
    ...(smallTalk ? { smallTalk: true as const } : {}), ...(mention.kind === "mention" ? { mention: true as const } : {}), ...(choiceWord ? { choiceWord: true as const } : {}) };
}

/**
 * A plain reply (no mention) in a task's thread while the task waits for answers: it is not saved, and the thread is told once how to answer. The claim is made before anything is posted, so a second reply, a Slack retry
 * or the mention's other copy says nothing more; a claim that cannot be made says nothing, and the event is not retried. Logs carry ids and a flag only.
 */
async function answerHint(dependencies: SlackRouterDependencies, log: SlackIngressLog, mention: SlackMention, taskId: string): Promise<HttpResponse> {
  const { thread, eventId } = mention;
  if (mention.kind !== "message") return ignore(log, "answer_hint_not_for_this_copy", { eventId });
  let notify = false;
  try {
    notify = dependencies.sharedTask?.claimAnswerHint === undefined ? false : await dependencies.sharedTask.claimAnswerHint(slackThreadSubject(thread), taskId, Math.floor((dependencies.now ?? Date.now)() / 1_000));
  } catch (error) {
    log("answer_hint.claim_failed", { eventId, errorName: errorName(error) });
  }
  log("answer_hint.checked", { eventId, taskId, notified: notify });
  if (notify) await post(dependencies, log, thread, threadInputWordsOf("mention_to_answer"), "answer_hint.notice_failed");
  return respond(200, { ok: true });
}

/**
 * SLACK-UX-1207: a word of the Quick or Full card said again in a task's thread. The broker said the task already started (and for whom: only the person it runs for hears it). One private notice per thread and task an hour: the
 * claim is made before anything is posted, so a second word, a Slack retry or the mention's other copy says nothing more. A claim that cannot be made says nothing, and the event is not retried. Logs carry ids and a flag only.
 */
async function choiceWordAfterStart(dependencies: SlackRouterDependencies, log: SlackIngressLog, mention: SlackMention, taskId: string, answer: ThreadNoteAnswer): Promise<HttpResponse> {
  const { thread, eventId } = mention;
  let notify = false;
  try {
    notify = dependencies.sharedTask?.claimStartedNotice === undefined ? false : await dependencies.sharedTask.claimStartedNotice(slackThreadSubject(thread), taskId, Math.floor((dependencies.now ?? Date.now)() / 1_000));
  } catch (error) {
    log("choice_word.notice_claim_failed", { eventId, errorName: errorName(error) });
  }
  log("choice_word.already_started", { eventId, taskId, notified: notify });
  if (notify) await ephemeral(dependencies, log, thread, mention.userId, alreadyStartedWords(answer.started));
  return respond(200, { ok: true });
}

/**
 * Sends a saved task-thread mention to the Slack service with the `task-question` route. True when it was sent; false
 * when this deployment cannot route or the send failed, so the caller says "saved". A failure is never an error answer:
 * the note is saved, and the claim stays, so Slack's retry (if any) is a duplicate.
 */
async function routeTaskQuestion(
  dependencies: SlackRouterDependencies,
  log: SlackIngressLog,
  mention: SlackMention,
  taskId: string,
  replyText: string,
): Promise<boolean> {
  if (dependencies.routeRequest === undefined) return false;
  const { thread, eventId } = mention;
  const subject = slackThreadSubject(thread);
  let counted = false;
  try {
    const message = SlackRequestMessageSchema.parse({
      version: 1, eventId, thread, userId: mention.userId, text: replyText, receivedAt: new Date((dependencies.now ?? Date.now)()).toISOString(),
    });
    await dependencies.changePending(subject, 1);
    counted = true;
    await dependencies.routeRequest(message, createHash("sha256").update(subject).digest("hex"),
      { taskId, noteTs: mention.messageTs, chat: parseWorkflowStartRequest(replyText).kind === "chat" });
  } catch (error) {
    if (counted) {
      try {
        await dependencies.changePending(subject, -1);
      } catch (undoError) {
        log("task_question.pending_undo_failed", { eventId, errorName: errorName(undoError) });
      }
    }
    log("task_question.route_failed", { eventId, taskId, errorName: errorName(error) });
    return false;
  }
  log("task_question.routed", { eventId, taskId });
  return true;
}

/** A Slack task cannot start, or its path be chosen, where task threads cannot be read: say so, and start nothing. */
async function threadsOff(dependencies: SlackRouterDependencies, log: SlackIngressLog, thread: SlackThread, eventId: string): Promise<HttpResponse> {
  log("workflow.task_threads_off", { eventId });
  await post(dependencies, log, thread, SLACK_TASK_THREADS_OFF_NOTICE, "workflow.task_threads_off_notice_failed");
  return respond(200, { ok: true });
}

/**
 * Gap 3: whether a plain message (no mention) is its sender's Quick or Full answer in a thread waiting for their
 * choice. Checked before the event is claimed, so no other channel message is claimed or stored. The plain copy of an
 * @AgentX answer never comes here: it is routed as the mention it is (B6 `routeSlackMessageOnce`).
 */
async function isChoiceAnswer(dependencies: SlackRouterDependencies, mention: SlackMention): Promise<boolean> {
  if (dependencies.pendingWorkflowChoice === undefined || dependencies.chooseWorkflowPath === undefined) return false;
  if (choiceReply(dependencies, slackRequestText(mention.text, mention.botUserId)) === undefined) return false;
  const reply = choiceReply(dependencies, slackRequestText(mention.text, mention.botUserId))!;
  const pending = await dependencies.pendingWorkflowChoice(mention.thread);
  return answers(reply, pending) && pending!.userId === mention.userId;
}

/**
 * Whether `reply` answers the choice waiting in the thread. Task 21: `answer` answers only a routed card (one that
 * carries a suggestion); the plain Quick or Full question (`workflow:`) is answered by a path alone.
 */
function answers(reply: WorkflowChoiceReply, pending: { suggested?: true } | undefined): boolean {
  return pending !== undefined && (reply !== "ANSWER" || pending.suggested === true);
}

/** A loose answer to a waiting choice: `quick` or `full`, and (Task 21) `answer` where this ingress can send it to the chat agent. */
function choiceReply(dependencies: SlackRouterDependencies, text: string): WorkflowChoiceReply | undefined {
  const reply = parseWorkflowChoiceReply(text);
  return reply === "ANSWER" && dependencies.answerWorkflowChoice === undefined ? undefined : reply;
}

/** Gap 3: a Quick or Full answer in a thread. Only the requester's answer starts the request waiting there. */
async function chooseFromThread(dependencies: SlackRouterDependencies, log: SlackIngressLog, mention: SlackMention, reply: WorkflowChoiceReply, waiting: WaitingChoice | undefined): Promise<HttpResponse> {
  const { thread, eventId } = mention;
  if (dependencies.sharedTask === undefined) return threadsOff(dependencies, log, thread, eventId);
  let workflowPath: WorkflowChoice;
  if (reply === "START") {
    const started = await startPathOfReply(dependencies, log, mention, waiting);
    if ("response" in started) return started.response;
    workflowPath = started.path;
  } else {
    workflowPath = reply;
  }
  let result: WorkflowChoiceResult;
  try {
    // Task 21: `answer` sends the waiting request to the chat agent, whose reply is the answer; nothing is posted here.
    result = workflowPath === "ANSWER"
      ? await dependencies.answerWorkflowChoice!({ thread, userId: mention.userId })
      : await dependencies.chooseWorkflowPath!({ thread, userId: mention.userId, workflowPath });
  } catch (error) {
    log("workflow.choice_failed", { eventId, errorName: errorName(error) });
    await post(dependencies, log, thread, startFailureNotice(error, eventId), "workflow.choice_failure_notice_failed");
    return respond(200, { ok: true });
  }
  const outcome = choiceOutcomeOf(result);
  log("workflow.choice", { eventId, outcome, ...(workflowPath === "ANSWER" ? { chosen: "ANSWER" } : {}) });
  if (outcome === "started" || outcome === "queued") {
    if (workflowPath !== "ANSWER") await postStarted(dependencies, log, thread, workflowPath, choiceQueuedOf(result), mention.userId);
  } else {
    await ephemeral(dependencies, log, thread, mention.userId, workflowChoiceRefusal(outcome));
  }
  return respond(200, { ok: true });
}

/**
 * A thread reply to a Quick or Full card waiting in its thread: `quick`, `full`, `answer` or `start` acts as the matching button for the person who may press it, through the same
 * choice the button uses (the saved card names the thread's request and path; nothing comes from the message). Any other unprefixed reply from that person is told the words that
 * work. Undefined: the reply is no business of a waiting card, and goes on as any other.
 */
async function replyToWaitingChoice(dependencies: SlackRouterDependencies, log: SlackIngressLog, mention: SlackMention, text: string): Promise<HttpResponse | undefined> {
  if (!mention.isThreadReply || !dependencies.chooseWorkflowPath || !dependencies.pendingWorkflowChoice) return undefined;
  const { thread } = mention;
  const pathAnswer = choiceReply(dependencies, text);
  let pending: WaitingChoice | undefined;
  try {
    // A plain message got here only as its requester's answer to a waiting choice (checked before the claim), so it never falls through.
    if (pathAnswer === undefined || mention.kind !== "message") pending = await dependencies.pendingWorkflowChoice(thread);
  } catch (error) {
    await releaseQuietly(dependencies, log, mention.eventId, "workflow.choice_release_failed");
    log("workflow.choice_lookup_failed", { eventId: mention.eventId, errorName: errorName(error) });
    return respond(500, { error: "thread could not be checked" });
  }
  if (pathAnswer !== undefined && (mention.kind === "message" || answers(pathAnswer, pending))) return chooseFromThread(dependencies, log, mention, pathAnswer, pending);
  // Any other plain reply to a waiting card from the person who may press it: say what words work, and nothing else. A prefixed request (`quick:`, `full:`, `chat:`, `workflow:`) is a new
  // request, not a reply to the card; and so is a follow-up after an answer, whose card is a lasting offer, not a question.
  if (pending === undefined || pending.userId !== mention.userId || pending.fromAnswer === true || !isPlainRequest(text)) return undefined;
  log("workflow.choice_words_said", { eventId: mention.eventId });
  await post(dependencies, log, thread, choiceWordsNotice(pending), "workflow.choice_words_notice_failed");
  return respond(200, { ok: true });
}

/**
 * `start` is the card's Start button: the path the card itself suggested (read from the saved card, never from the message). The same checks follow as for the button. A card with no
 * Start button (the plain question, or one that could not tell) is told the words that do work.
 */
async function startPathOfReply(dependencies: SlackRouterDependencies, log: SlackIngressLog, mention: SlackMention, waiting: WaitingChoice | undefined): Promise<{ path: WorkflowPath } | { response: HttpResponse }> {
  const { thread, eventId, userId } = mention;
  let pending = waiting;
  if (pending === undefined && dependencies.pendingWorkflowChoice !== undefined) {
    try { pending = await dependencies.pendingWorkflowChoice(thread); } catch (error) {
      await releaseQuietly(dependencies, log, eventId, "workflow.choice_release_failed");
      log("workflow.choice_lookup_failed", { eventId, errorName: errorName(error) });
      return { response: respond(500, { error: "thread could not be checked" }) };
    }
  }
  // An answer's own card has one button, Start a Quick task: `start` is that button.
  const path = pending === undefined ? undefined : pending.fromAnswer === true ? "QUICK" : startPathOf(pending.suggestion);
  if (path !== undefined) return { path };
  if (pending === undefined) await ephemeral(dependencies, log, thread, userId, workflowChoiceRefusal("none"));
  else if (pending.userId === userId) await post(dependencies, log, thread, choiceWordsNotice(pending), "workflow.choice_words_notice_failed");
  else await ephemeral(dependencies, log, thread, userId, workflowChoiceRefusal("not_requester"));
  return { response: respond(200, { ok: true }) };
}

/** RR1214-2: the answer to `quick`, `full` or `start` typed alone in a thread (nothing waits for it, so it starts nothing): how to start a task. Undefined for any other message. */
async function sayHowToStart(dependencies: SlackRouterDependencies, log: SlackIngressLog, mention: SlackMention, text: string): Promise<HttpResponse | undefined> {
  if (!mention.isThreadReply || !isBareStartWord(text)) return undefined;
  log("workflow.start_word_without_request", { eventId: mention.eventId });
  // Where Slack task threads are off, the `@Rovara full: ...` example would start nothing: say that instead.
  await post(dependencies, log, mention.thread, dependencies.startWorkflow === undefined ? NO_REQUEST_TO_START_THREADS_OFF_NOTICE : NO_REQUEST_TO_START_NOTICE, "workflow.choice_notice_failed");
  return respond(200, { ok: true });
}

/** `quick`, `full` or `start` (and their loose forms) as the whole message: a word of a card, not a request. */
function isBareStartWord(text: string): boolean {
  const reply = parseWorkflowChoiceReply(text);
  return reply !== undefined && reply !== "ANSWER";
}

/** Whether `text` is an unprefixed request: no `quick:`, `full:`, `workflow:` or `chat:` in front, so nothing in it asks for anything but itself. */
function isPlainRequest(text: string): boolean {
  const request = parseWorkflowStartRequest(text);
  return request.kind === "start" && request.path === undefined && request.instructions === text.trim();
}

/** Gap 3: starts a task from a mention: on the path its prefix names, or by asking Quick or Full. */
async function startFromMention(
  dependencies: SlackRouterDependencies,
  log: SlackIngressLog,
  mention: SlackMention,
  request: { path?: WorkflowPath; instructions: string },
  /** Task 21: queues a plain top-level request for the Slack service to route, instead of asking Quick or Full here. */
  route?: () => Promise<HttpResponse>,
): Promise<HttpResponse> {
  const { thread, eventId } = mention;
  if (dependencies.sharedTask === undefined) return threadsOff(dependencies, log, thread, eventId);
  if (!request.instructions) {
    await post(dependencies, log, thread, "Please include a request after mentioning Rovara.");
    log("mention.empty", { eventId });
    return respond(200, { ok: true });
  }
  // `@AgentX quick` alone names a path but no request: never a task called "quick".
  if (request.path === undefined && parseWorkflowPathReply(request.instructions) !== undefined) {
    await post(dependencies, log, thread, PATH_WITHOUT_REQUEST_NOTICE, "workflow.choice_notice_failed");
    log("mention.path_without_request", { eventId });
    return respond(200, { ok: true });
  }
  if (request.path === undefined && route !== undefined) return route();
  let queued: SlackQueued;
  try {
    if (request.path === undefined) {
      if (dependencies.requestWorkflowChoice === undefined) {
        await post(dependencies, log, thread, "Choose Quick or Full by starting your request with `quick:` or `full:`.", "workflow.choice_notice_failed");
        return respond(200, { ok: true });
      }
      await dependencies.requestWorkflowChoice({ thread, userId: mention.userId, instructions: request.instructions, requestId: eventId });
      log("workflow.choice_offered", { eventId });
      return respond(200, { ok: true });
    }
    const started = await dependencies.startWorkflow!({ thread, userId: mention.userId, instructions: request.instructions, workflowPath: request.path, requestId: eventId });
    queued = started?.queued === true ? (started.queue ?? true) : false;
  } catch (error) {
    log("workflow.start_failed", { eventId, errorName: errorName(error) });
    await post(dependencies, log, thread, startFailureNotice(error, eventId), "workflow.start_failure_notice_failed");
    return respond(200, { ok: true });
  }
  await postStarted(dependencies, log, thread, request.path, queued, mention.userId);
  return respond(200, { ok: true });
}

function startFailureNotice(error: unknown, eventId: string): string {
  if (error instanceof WorkflowChoiceWaitingError) return WORKFLOW_CHOICE_WAITING_NOTICE;
  return workflowStartFailureNotice(error instanceof SlackWorkflowStartError ? error.code : "UNKNOWN", eventId);
}

/** #340: a ChatGPT command, answered privately. Its claim stays whatever happens: the person asks again. */
async function chatGptCommandFromMention(
  dependencies: SlackRouterDependencies,
  ask: NonNullable<SlackIngressDependencies["chatgpt"]>,
  log: SlackIngressLog,
  mention: SlackMention,
  command: ChatGptSlackCommand,
): Promise<HttpResponse> {
  let answer: ReturnType<typeof readBrokerAnswer>;
  try {
    answer = readBrokerAnswer(await ask({ command, teamId: mention.thread.teamId, userId: mention.userId }));
  } catch (error) {
    log("chatgpt.command_failed", { eventId: mention.eventId, command, errorName: errorName(error) });
    answer = { ok: false, message: "I couldn't reach Rovara's ChatGPT connections just now. Try again in a moment." };
  }
  log("chatgpt.command", { eventId: mention.eventId, command, ok: answer.ok });
  const reply = chatGptCommandReply(command, answer, mention.thread.threadTs);
  await ephemeral(dependencies, log, mention.thread, mention.userId, reply.text, reply.blocks);
  return respond(200, { ok: true });
}

/**
 * ONE-PLAN 1210 (lane sources): the link notice is private (it carries the person's own link), said once while its code lives (`text` is undefined after that, which stays silent by design). When there is a notice to give and it
 * cannot reach the person (no ephemeral sender, or Slack refused it), the thread hears one short fixed sentence with no link instead of nothing: the person is never left with a mention that went nowhere.
 */
async function tellNotLinked(dependencies: { postEphemeral?: SlackIngressDependencies["postEphemeral"]; postMessage?: SlackIngressDependencies["postMessage"] }, log: SlackIngressLog, thread: SlackThread, user: string, text: string | undefined): Promise<void> {
  if (text === undefined) return;
  try {
    if (dependencies.postEphemeral !== undefined) { await sendSlackPrivateNote(dependencies as { postEphemeral: NonNullable<typeof dependencies.postEphemeral> }, { channel: thread.channelId, threadTs: thread.threadTs, user, text }); return; }
  } catch (error) {
    log("ephemeral.failed", { errorName: errorName(error) });
  }
  try {
    if (dependencies.postMessage !== undefined) await sendSlackThreadMessage(dependencies as { postMessage: NonNullable<typeof dependencies.postMessage> }, { channel: thread.channelId, threadTs: thread.threadTs, text: NOT_LINKED_SENTENCE });
  } catch (error) {
    log("link_notice.failed", { errorName: errorName(error) });
  }
}

/** A best-effort private message: a failure is logged and never makes Slack retry the event. */
async function ephemeral(dependencies: SlackRouterDependencies, log: SlackIngressLog, thread: SlackThread, user: string, text: string, blocks?: Array<Record<string, unknown>>): Promise<void> {
  if (dependencies.postEphemeral === undefined) return;
  try {
    await sendSlackPrivateNote(dependencies as { postEphemeral: NonNullable<typeof dependencies.postEphemeral> }, { channel: thread.channelId, threadTs: thread.threadTs, user, text, ...(blocks === undefined ? {} : { blocks }) });
  } catch (error) {
    log("ephemeral.failed", { errorName: errorName(error) });
  }
}

const THREAD_REPLY_SUBTYPES: ReadonlySet<string> = new Set(["thread_broadcast", "file_share"]);

/**
 * Why a Slack event is not read. `outsider`: a person's typed @mention from another workspace than the app's (the other side of a shared channel): the thread it was said in, so it can be answered once with the fixed
 * "Only <company> members can start work here" (answerOutsiderMention). Nothing else about the event is kept.
 */
export interface SlackMentionRefusal { reason: string; outsider?: { thread: SlackThread; eventId: string } }

/** The refusal of an event from another workspace's speaker; a typed mention keeps its thread so it can be answered once (answerOutsiderMention), a reply keeps nothing. */
function externalUserRefusal(kind: "mention" | "message", eventId: unknown, thread: SlackThread): SlackMentionRefusal {
  return { reason: "external_organization_user", ...(kind === "mention" && typeof eventId === "string" ? { outsider: { thread, eventId } } : {}) };
}
const userTeamField = (userTeam: unknown): { userTeamId?: string } => (typeof userTeam === "string" ? { userTeamId: userTeam } : {});

export function parseMention(payload: Record<string, unknown>): SlackMention | SlackMentionRefusal {
  const event = asRecord(payload.event);
  // Gap 2: a plain message is read only as a thread reply: posted, also sent to the channel, or posted with
  // files (only its text is read); never an edit, a deletion, or any other subtype.
  const kind = event.type === "app_mention" ? "mention" : event.type === "message" && event.thread_ts !== undefined ? "message" : undefined;
  if (kind === undefined) return { reason: "not_app_mention" };
  if (event.subtype !== undefined && !(kind === "message" && typeof event.subtype === "string" && THREAD_REPLY_SUBTYPES.has(event.subtype))) return { reason: "bot_or_edited_message" };
  const botUserId = Array.isArray(payload.authorizations)
    ? asRecord(payload.authorizations[0]).user_id
    : undefined;
  // AgentX's own bot user under any of the event's authorizations, and AgentX's app named in either app field (slack-direct-front.ts, shared with the direct messages).
  if (isOwnSlackMessage(payload, event)) return { reason: "own_message" };
  if (typeof event.user !== "string" || event.user.length === 0) return { reason: "no_user" };
  const teamId = SlackTeamIdSchema.safeParse(payload.team_id);
  const channelId = SlackChannelIdSchema.safeParse(event.channel);
  const userId = SlackUserIdSchema.safeParse(event.user);
  const ts = SlackMessageTimestampSchema.safeParse(event.thread_ts ?? event.ts);
  const messageTs = SlackMessageTimestampSchema.safeParse(event.ts);
  if (!teamId.success || !userId.success || !ts.success || !messageTs.success) return { reason: "malformed_event" };
  if (!channelId.success) return { reason: "not_a_channel" };
  const userTeam = event.user_team ?? event.team;
  if (userTeam !== undefined && userTeam !== teamId.data) return externalUserRefusal(kind, payload.event_id, { teamId: teamId.data, channelId: channelId.data, threadTs: ts.data });
  if (typeof payload.event_id !== "string" || typeof event.text !== "string") return { reason: "malformed_event" };
  return {
    kind,
    eventId: payload.event_id,
    thread: { teamId: teamId.data, channelId: channelId.data, threadTs: ts.data },
    userId: userId.data,
    text: event.text,
    messageTs: messageTs.data,
    isThreadReply: event.thread_ts !== undefined,
    ...userTeamField(userTeam),
    ...(typeof botUserId === "string" ? { botUserId } : {}),
    // Any app field present, even null, marks the event as app-posted so it gets the member check.
    appPosted: "bot_id" in event || "app_id" in event || "bot_profile" in event,
  };
}

/**
 * Tells the thread the workflow started or waits. When it waits, the tasks that hold the places of the person who started it are told to that person alone (an ephemeral message): they are the person's own tasks, and
 * the thread is read by the whole channel.
 */
async function postStarted(dependencies: SlackRouterDependencies, log: SlackIngressLog, thread: SlackThread, path: WorkflowPath, queued: SlackQueued, userId: string): Promise<void> {
  const told = workflowStartedMessage(path, queued);
  await post(dependencies, log, thread, told.text, "workflow.start_notice_failed");
  if (told.holders !== undefined) await ephemeral(dependencies, log, thread, userId, told.holders.text, told.holders.blocks);
}

async function post(
  dependencies: SlackRouterDependencies,
  log: SlackIngressLog,
  thread: SlackThread,
  text: string,
  failureEvent = "acknowledgement.failed",
) {
  try {
    await sendSlackThreadMessage(dependencies, { channel: thread.channelId, threadTs: thread.threadTs, text });
  } catch (error) {
    // The event is already claimed and handled; a failed thread post must not make Slack retry it.
    log(failureEvent, { errorName: errorName(error) });
  }
}

/**
 * Releases a claimed event, logging rather than throwing if that itself fails. The caller has
 * already decided to answer 500 (so Slack retries); a release failure must not change that
 * decision or crash the handler, only leave the claim in place until it expires (M2).
 */
async function releaseQuietly(
  dependencies: SlackRouterDependencies,
  log: SlackIngressLog,
  eventId: string,
  failureEvent: string,
): Promise<void> {
  try {
    await dependencies.releaseEvent(eventId);
  } catch (error) {
    log(failureEvent, { eventId, errorName: errorName(error) });
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** The reason a shared channel's event is not read when Slack names no workspace for its speaker. */
export const SHARED_SPEAKER_UNKNOWN = "shared_channel_speaker_unknown";

/**
 * An event that names no workspace for its speaker (neither `user_team` nor `team`; older payload shapes omit both) is read as the company's own in an unshared channel, as before. In a channel whose link row
 * is `shared` it fails closed: nobody can say the speaker is not from the other side, so nothing is read. The link row is read only for such an event. A read that fails is ignored like any company check.
 */
async function unnamedSpeakerHold(deps: SlackIngressDependencies, mention: SlackMention, log: SlackIngressLog): Promise<HttpResponse | undefined> {
  if (mention.userTeamId !== undefined || deps.workspaces === undefined) return undefined;
  // A workspace with no company is the router's to refuse, with its own reason (no token is read here).
  try { await deps.workspaces.requireCompany(mention.thread.teamId); } catch { return undefined; }
  try {
    const binding = await deps.getBinding(mention.thread.teamId, mention.thread.channelId);
    return binding?.shared === true ? ignore(log, SHARED_SPEAKER_UNKNOWN) : undefined;
  } catch (error) { return ignore(log, "company_check_failed", { errorName: errorName(error) }); }
}

/** An event that is not read: ignored with its reason, except a typed mention from the other side of a shared channel, which is answered once (answerOutsiderMention). */
function refusedMention(deps: SlackCompanyDependencies & { getBinding?: SlackIngressDependencies["getBinding"]; postMessage?: SlackIngressDependencies["postMessage"] }, refusal: SlackMentionRefusal, log: SlackIngressLog): Promise<HttpResponse> | HttpResponse {
  return refusal.outsider === undefined || deps.workspaces === undefined ? ignore(log, refusal.reason) : answerOutsiderMention({ ...deps, workspaces: deps.workspaces }, refusal.outsider, log);
}

/**
 * A typed @mention from the other side of a shared channel: the company's own channel only (the team is bound, has its token, and the channel is this company's link), the fixed words once per thread, and nothing else:
 * no task, no link code, no queue entry. The answer to Slack is always 200.
 */
async function answerOutsiderMention(deps: SlackCompanyDependencies & { workspaces: SlackWorkspaceAccess; getBinding?: SlackIngressDependencies["getBinding"]; postMessage?: SlackIngressDependencies["postMessage"] },
  outsider: { thread: SlackThread; eventId: string }, log: SlackIngressLog): Promise<HttpResponse> {
  const { thread } = outsider;
  const checked = await companyChecks(deps.workspaces, thread.teamId, log);
  if ("ignored" in checked) return checked.ignored;
  try {
    const binding = await deps.getBinding?.(thread.teamId, thread.channelId);
    if (binding === undefined || !await slackBindingInCompany(deps, thread.teamId, binding)) return ignore(log, "external_organization_user");
    if (binding.paused === true) return ignore(log, "channel_paused");
    const text = await slackOutsiderNotice(deps, thread.teamId, thread.channelId, thread.threadTs);
    if (text === undefined) return ignore(log, "external_organization_user");
    await slackRequestWorkspace.run(checked.workspace, () => deps.postMessage === undefined ? undefined : sendSlackThreadMessage(deps as { postMessage: NonNullable<typeof deps.postMessage> }, { channel: thread.channelId, threadTs: thread.threadTs, text }));
    log("event.outsider_answered", { eventId: outsider.eventId });
    return respond(200, { ok: true });
  } catch (error) { return ignore(log, "company_check_failed", { errorName: errorName(error) }); }
}

/** The workspace a handed-off item is in: its conversation's, else the actor's own. */
const conversationTeamOf = (message: InboundMessage | ChannelAction): string => (message.conversation === undefined ? message.actor.tenant : message.conversation.tenant);

/**
 * DEC 254zzz80: a person's typed @mention in a channel bound to no project is answered once in its thread (the event is claimed first, so Slack's retry and the duplicate ack copy post
 * once), through the verified request's workspace. A plain message, an app-posted mention, or a front without a claim or a post gets undefined: the caller ignores it.
 */
async function answerUnboundMention(deps: { claimEvent?: SlackIngressDependencies["claimEvent"]; postMessage?: SlackIngressDependencies["postMessage"] }, workspace: { teamId: string; companyId: string; token: string },
  mention: SlackMention, log: SlackIngressLog, now: () => number): Promise<HttpResponse | undefined> {
  const { claimEvent, postMessage } = deps;
  if (mention.kind !== "mention" || mention.appPosted || claimEvent === undefined || postMessage === undefined) return undefined;
  if (!await claimEvent(mention.eventId, Math.floor(now() / 1_000) + EVENT_RETENTION_SECONDS)) return ignore(log, "duplicate_event", { eventId: mention.eventId });
  log("event.channel_not_bound_answered", { eventId: mention.eventId });
  // The event is claimed and answered; a failed post must not make Slack retry it.
  await slackRequestWorkspace.run(workspace, () => postMessage({ channel: mention.thread.channelId, threadTs: mention.thread.threadTs, text: SLACK_CHANNEL_NOT_BOUND_NOTICE }))
    .catch((error: unknown) => log("channel_not_bound.notice_failed", { errorName: errorName(error) }));
  return respond(200, { ok: true });
}

/** The adapter front's company checks (the team's company and token, the channel's binding, the person's link): an answer when the mention goes no further, else undefined. */
async function adapterCompanyRefusal(deps: SlackCompanyDependencies & { workspaces: SlackWorkspaceAccess; getBinding?: SlackIngressDependencies["getBinding"]; postEphemeral?: SlackIngressDependencies["postEphemeral"];
  claimEvent?: SlackIngressDependencies["claimEvent"]; postMessage?: SlackIngressDependencies["postMessage"] },
  mention: SlackMention, log: SlackIngressLog, now: () => number): Promise<HttpResponse | undefined> {
  const checked = await companyChecks(deps.workspaces, mention.thread.teamId, log);
  if ("ignored" in checked) return checked.ignored;
  try {
    const binding = await deps.getBinding?.(mention.thread.teamId, mention.thread.channelId);
    if (binding === undefined) return await answerUnboundMention(deps, checked.workspace, mention, log, now) ?? ignore(log, "channel_not_bound");
    if (!await slackBindingInCompany(deps, mention.thread.teamId, binding)) return ignore(log, "channel_not_bound");
    if (binding.paused === true) return ignore(log, "channel_paused");
    if (binding.shared === true && mention.userTeamId === undefined) return ignore(log, SHARED_SPEAKER_UNKNOWN);
    const person = answeredOrThrow(await slackCompanyIdentity(deps, mention.thread.teamId, mention.userId, mention.userTeamId));
    if (person.answer === "outsider") return ignore(log, "external_organization_user");
    if (person.answer === "linked") return undefined;
    const text = await slackLinkNotice(deps, mention.thread.teamId, mention.userId);
    await slackRequestWorkspace.run(checked.workspace, () => tellNotLinked(deps, log, mention.thread, mention.userId, text));
    return respond(200, { ok: true });
  } catch (error) { return ignore(log, "company_check_failed", { errorName: errorName(error) }); }
}

/**
 * #1649: the checks every Slack event gets before anything else is read: the team is bound to a company, and that company has a bot token for it. Each refusal is logged
 * with its own reason (`workspace_not_connected`, `workspace_token_missing`), so a missing token is never reported as an unbound channel.
 */
async function companyChecks(workspaces: SlackWorkspaceDelivery, teamId: string, log: SlackIngressLog): Promise<{ workspace: { teamId: string; companyId: string; token: string } } | { ignored: HttpResponse }> {
  let companyId: string;
  try { companyId = await workspaces.requireCompany(teamId); } catch { return { ignored: ignore(log, "workspace_not_connected") }; }
  try { return { workspace: { teamId, companyId, token: await slackWorkspaceToken(workspaces, teamId) } }; } catch { return { ignored: ignore(log, "workspace_token_missing") }; }
}

/** A direct message to Rovara, answered (the signature is already checked): `undefined` when the payload is not one. Ignored, handled, or a 500 so Slack tries again. */
async function directMessageResponse(deps: SlackDirectDependencies, payload: Record<string, unknown>, log: SlackIngressLog): Promise<HttpResponse | undefined> {
  const direct = parseDirectMessage(payload);
  if (direct === undefined) return undefined;
  if ("reason" in direct) return ignore(log, direct.reason);
  const answered = await answerDirectMessage(deps, direct, log);
  if (answered.kind === "ignored") return ignore(log, answered.reason);
  return answered.kind === "failed" ? respond(500, { error: "direct message could not be handled" }) : respond(200, { ok: true });
}

function ignore(log: SlackIngressLog, reason: string, fields: Record<string, string> = {}): HttpResponse {
  log("event.ignored", { reason, ...fields });
  return respond(200, { ok: true });
}

function respond(statusCode: number, body: unknown): HttpResponse {
  return { statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function postSlackMessage(
  botToken: string,
  input: { channel: string; threadTs: string; text: string; blocks?: Array<Record<string, unknown>> },
  fetchImplementation: typeof fetch = fetch,
): Promise<{ ts?: string }> {
  const response = await slackWebFetch("chat.postMessage", botToken, {
    body: { channel: input.channel, thread_ts: input.threadTs, text: input.text, ...(input.blocks === undefined ? {} : { blocks: input.blocks }), unfurl_links: false },
  }, fetchImplementation);
  const result = asRecord(await response.json());
  if (!response.ok || result.ok !== true) {
    throw new Error(`Slack chat.postMessage failed: ${typeof result.error === "string" ? result.error : `HTTP ${response.status}`}`);
  }
  return typeof result.ts === "string" ? { ts: result.ts } : {};
}

export interface SlackIngressSettings {
  acceptAppPosted: boolean;
  turnsPerMinute: number;
}

/** Reads the deployment's Slack ingress switches (spec 014 FR-011, FR-012); a bad value stops the cold start. */
export function slackIngressSettings(environment: Readonly<Record<string, string | undefined>>): SlackIngressSettings {
  const appPosted = environment.SLACK_APP_POSTED_MESSAGES ?? "accept";
  if (appPosted !== "accept" && appPosted !== "ignore") {
    throw new Error("SLACK_APP_POSTED_MESSAGES must be accept or ignore");
  }
  const turns = environment.SLACK_THREAD_TURNS_PER_MINUTE ?? "6";
  if (!/^\d{1,2}$/u.test(turns) || Number(turns) < 1 || Number(turns) > 60) {
    throw new Error("SLACK_THREAD_TURNS_PER_MINUTE must be a whole number from 1 to 60");
  }
  return { acceptAppPosted: appPosted === "accept", turnsPerMinute: Number(turns) };
}

/**
 * Task 21: queues a waiting request its requester sent to the chat agent ("Just answer"), counted like any queued
 * request of its thread. It carries no queued-behind count, so the chat agent says when it starts.
 */
export function createAnswerQueue(input: {
  sqs: { send(command: SendMessageCommand): Promise<unknown> };
  queueUrl: string;
  changePending: (threadSubject: string, delta: 1 | -1) => Promise<number>;
  now?: () => number;
}): (answer: { thread: SlackThread; userId: string; text: string; eventId: string }) => Promise<void> {
  const now = input.now ?? Date.now;
  return async (answer) => {
    const message = SlackRequestMessageSchema.parse({ version: 1, eventId: answer.eventId, thread: answer.thread, userId: answer.userId,
      text: answer.text, receivedAt: new Date(now()).toISOString() });
    const subject = slackThreadSubject(answer.thread);
    await input.changePending(subject, 1);
    try {
      await input.sqs.send(new SendMessageCommand({ QueueUrl: input.queueUrl, MessageBody: JSON.stringify(message),
        MessageGroupId: createHash("sha256").update(subject).digest("hex"), MessageDeduplicationId: message.eventId }));
    } catch (error) {
      await input.changePending(subject, -1).catch(() => undefined);
      throw error;
    }
  };
}

/** The Slack threads table's count of a thread's queued requests, which the Slack service lowers as each one finishes. */
export function threadPendingCounter(documentClient: { send(command: UpdateCommand): Promise<{ Attributes?: Record<string, unknown> }> }, tableName: string) {
  return async (threadSubject: string, delta: 1 | -1): Promise<number> => {
    const response = await documentClient.send(new UpdateCommand({
      TableName: tableName,
      Key: { pk: `THREAD#${threadSubject}`, sk: "META" },
      UpdateExpression: "ADD pendingRequests :delta",
      ExpressionAttributeValues: { ":delta": delta },
      ReturnValues: "UPDATED_NEW",
    }));
    return Number(response.Attributes?.pendingRequests ?? 0);
  };
}

/**
 * Spec 062 Phase 7c2: how the router's words and queued requests leave. Slack's ingress posts to Slack and queues on
 * Slack's request queue; the channel API posts through the Slack adapter's commands and queues on the channel queue.
 */
export interface SlackRouterTransport {
  postMessage(input: { channel: string; threadTs: string; text: string; blocks?: Array<Record<string, unknown>> }): Promise<{ ts?: string }>;
  update(input: { channel: string; ts: string; text: string; blocks: unknown[] }): Promise<void>;
  postEphemeral(input: { channel: string; threadTs: string; user: string; text: string; blocks?: Array<Record<string, unknown>> }): Promise<void>;
  checkMember(userId: string): Promise<SlackMemberCheck>;
  enqueue(message: SlackRequestMessage, messageGroupId: string, queuedBehind: number): Promise<void>;
  route(message: SlackRequestMessage, messageGroupId: string, taskQuestion?: TaskQuestionRoute): Promise<void>;
  enqueueAnswer(answer: { thread: SlackThread; userId: string; text: string; eventId: string }): Promise<void>;
}

/** The router's AWS dependencies (Slack's threads table, the state table, the broker, the settings), over `transport`. */
export function awsSlackRouterDependencies(transport: SlackRouterTransport, company: SlackCompanyDependencies = {}): SlackRouterDependencies {
  const clientConfiguration = process.env.AWS_REGION === undefined ? {} : { region: process.env.AWS_REGION };
  const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient(clientConfiguration), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const lambda = new LambdaClient(clientConfiguration);
  const stateTableName = requiredEnvironment("STATE_TABLE_NAME");
  const threadsTableName = requiredEnvironment("SLACK_THREADS_TABLE_NAME");
  const brokerFunctionName = process.env.BROKER_FUNCTION_NAME;
  // Slack tasks (starting one, its Quick or Full choice, and its thread's notes) exist only where task threads can be
  // read, which SHARED_TASKS says. Every deployment sets it (the legacy one too, for both the Slack Lambda and the channel
  // API); a process without it (an older deployment, a test) keeps a plain mention as the chat agent's, as it always was:
  // without this, every top-level mention there was refused with the task-threads-off notice.
  const slackTasks = brokerFunctionName !== undefined && process.env.SHARED_TASKS === "enabled";
  const settings = slackIngressSettings(process.env);
  const checkMember = (userId: string) => transport.checkMember(userId);
  /** A direct broker invoke: the broker's answer, or a throw when the broker itself failed. */
  const invokeBroker = async (event: Record<string, unknown>): Promise<BrokerReply> => {
    if (brokerFunctionName === undefined) throw new Error("the broker is not configured");
    const response = await lambda.send(new InvokeCommand({
      FunctionName: brokerFunctionName,
      InvocationType: "RequestResponse",
      Payload: Buffer.from(JSON.stringify(event)),
    }));
    if (response.FunctionError !== undefined || response.Payload === undefined) throw new Error(`broker ${String(event.action)} failed`);
    return JSON.parse(Buffer.from(response.Payload).toString("utf8")) as BrokerReply;
  };
  const invokeWorkflow = (input: SlackWorkflowStartInput) => startWorkflowThroughBroker(invokeBroker, input);
  const choices = createDynamoWorkflowChoiceStore({ documentClient, tableName: threadsTableName });
  const changePending = threadPendingCounter(documentClient, threadsTableName);
  const enqueueAnswer = (answer: Parameters<SlackRouterTransport["enqueueAnswer"]>[0]) => transport.enqueueAnswer(answer);
  return {
    ...company,
    // B6: the one record per Slack message, in the threads table the router already holds.
    messageClaims: slackMessageClaims(documentClient, threadsTableName),
    appPosted: { accept: settings.acceptAppPosted, checkMember },
    turnLimit: {
      perMinute: settings.turnsPerMinute,
      async countTurn(threadSubject, windowStartSeconds, expiresAtSeconds) {
        const response = await documentClient.send(new UpdateCommand({
          TableName: threadsTableName,
          Key: { pk: `THREAD#${threadSubject}`, sk: `TURNS#${windowStartSeconds}` },
          UpdateExpression: "ADD turns :one SET expiresAt = :expiresAt",
          ExpressionAttributeValues: { ":one": 1, ":expiresAt": expiresAtSeconds },
          ReturnValues: "UPDATED_NEW",
        }));
        // A missing count fails closed: the handler answers 500 and Slack retries.
        const turns = Number(response.Attributes?.turns);
        if (!Number.isFinite(turns)) throw new Error("turn counter returned no count");
        return turns;
      },
      async releaseTurn(threadSubject, windowStartSeconds) {
        // Undoes a countTurn whose event was then released because enqueueing failed (M3). Does not
        // touch expiresAt: the row already has one from the countTurn that this undoes.
        await documentClient.send(new UpdateCommand({
          TableName: threadsTableName,
          Key: { pk: `THREAD#${threadSubject}`, sk: `TURNS#${windowStartSeconds}` },
          UpdateExpression: "ADD turns :minusOne",
          ExpressionAttributeValues: { ":minusOne": -1 },
        }));
      },
    },
    async getBinding(teamId, channelId) {
      // #1650: a company's channel bindings live only in its own partition (ORG#<company>#SLACK_BINDING#<team>); the company is the verified request's or the team's binding
      // (slackBindingCompany), never a request field. No company is a refusal, never another layout.
      return namedCompanySlackBinding(documentClient, stateTableName, await slackBindingCompany(company, teamId), teamId, channelId);
    },
    async claimEvent(eventId, expiresAtSeconds) {
      try {
        await documentClient.send(new PutCommand({
          TableName: threadsTableName,
          Item: { pk: `EVENT#${eventId}`, sk: "META", expiresAt: expiresAtSeconds },
          ConditionExpression: "attribute_not_exists(pk)",
        }));
        return true;
      } catch (error) {
        if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false;
        throw error;
      }
    },
    async releaseEvent(eventId) {
      await documentClient.send(new DeleteCommand({ TableName: threadsTableName, Key: { pk: `EVENT#${eventId}`, sk: "META" } }));
    },
    ...(!slackTasks ? {} : {
      async requestWorkflowChoice(input: { thread: SlackThread; userId: string; instructions: string; requestId: string }) {
        await offerWorkflowChoice({ store: choices, postMessage: (message) => transport.postMessage(message) }, input);
      },
      // Task 19: a typed answer also takes the question's buttons away once its task started.
      async chooseWorkflowPath(input: { thread: SlackThread; userId: string; workflowPath: WorkflowPath }) {
        return startChosenWorkflowTold({ store: choices, startWorkflow: invokeWorkflow,
          updateQuestion: (question) => transport.update(question) }, input);
      },
      async pendingWorkflowChoice(thread: SlackThread) {
        return choices.pending(thread);
      },
      // Task 21: the Slack service routes a plain top-level request; the queue mark (not the body) says so.
      async routeRequest(message: SlackRequestMessage, messageGroupId: string, taskQuestion?: TaskQuestionRoute) {
        await transport.route(message, messageGroupId, taskQuestion);
      },
      async answerWorkflowChoice(input: { thread: SlackThread; userId: string }) {
        return answerChosenRequest({ store: choices, enqueueAnswer: (answer) => enqueueAnswer(answer),
          updateQuestion: (question) => transport.update(question) }, input);
      },
    }),
    changePending,
    async enqueue(message, messageGroupId, queuedBehind) {
      await transport.enqueue(message, messageGroupId, queuedBehind);
    },
    async postMessage(input) {
      await transport.postMessage(input);
    },
    ...(process.env.SHARED_TASKS === "enabled" ? {
      sharedTask: {
        async lookup(thread: SlackThread) {
          const response = await documentClient.send(new GetCommand({ TableName: stateTableName, Key: sharedTaskKey(thread), ConsistentRead: true }));
          if (response.Item === undefined) return undefined;
          // An unreadable record throws, and the handler fails closed.
          const record = SharedTaskRecordSchema.parse(response.Item);
          return { mode: record.mode, closed: record.closedAt !== undefined, taskId: record.taskId,
            ...(record.workflowThread === true ? { workflowThread: true as const } : {}) };
        },
        async claimStartedNotice(threadSubject: string, taskId: string, nowSeconds: number) {
          return await claimOnce(documentClient, threadsTableName, `STARTED_NOTICE#${threadSubject}#${taskId}`, nowSeconds, STARTED_NOTICE_RETENTION_SECONDS);
        },
        // The same keyed write with its own key and a day's keeping: one hint per thread and task, not one per message.
        async claimAnswerHint(threadSubject: string, taskId: string, nowSeconds: number) {
          return await claimOnce(documentClient, threadsTableName, `ANSWER_HINT#${threadSubject}#${taskId}`, nowSeconds, ANSWER_HINT_RETENTION_SECONDS);
        },
        async claimNotice(threadSubject: string, nowSeconds: number, kind: "view" | "closed") {
          try {
            // The same claim the Slack service sends (F13), so one notice an hour holds across both.
            await documentClient.send(new UpdateCommand({ TableName: threadsTableName, ...sharedNoticeClaim(threadSubject, nowSeconds, kind) }));
            return true;
          } catch (error) {
            if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false;
            throw error;
          }
        },
      },
    } : {}),
    ...(brokerFunctionName === undefined ? {} : {
      // The broker holds the state table and callback key; this Lambda gets neither (#126).
      async stopTask(thread: SlackThread, userId: string) {
        return stopTaskThroughBroker(invokeBroker, thread, userId);
      },
      // Decision 147: the Slack service's record of whom AgentX answered in each thread, on the Slack threads table. Outside the
      // task-only hooks: a chat thread continues the same way where Slack tasks are off (the legacy deployment).
      async threadContinuation(thread: SlackThread, userId: string, nowSeconds: number) {
        return threadContinuationOf(async (key) => ((await documentClient.send(new GetCommand({ TableName: threadsTableName, Key: key }))) as { Item?: Record<string, unknown> }).Item,
          thread, userId, nowSeconds);
      },
      ...(!slackTasks ? {} : {
        async captureFeedbackNote(input: { taskId: string; thread: SlackThread; userId: string; eventId: string; messageTs: string; text: string }) {
          return captureFeedbackNoteThroughBroker(invokeBroker, input);
        },
        async startWorkflow(input: SlackWorkflowStartInput) {
          return invokeWorkflow(input);
        },
        async recordThreadNote(input: { taskId: string; thread: SlackThread; userId: string; messageTs: string; eventId: string; text: string; smallTalk?: true; mention?: true }) {
          return recordThreadNoteThroughBroker(invokeBroker, input);
        },
        async recordIntake(input: SlackIntakeRecordInput) {
          await recordIntakeThroughBroker(invokeBroker, input);
        },
      }),
      async chatgpt(input: { command: ChatGptSlackCommand; teamId: string; userId: string }) {
        return invokeBroker({ source: "agentx.slack-ingress", action: "chatgpt-command", ...input });
      },
    }),
    async postEphemeral(input) {
      await transport.postEphemeral(input);
    },
    log(event, fields) {
      console.log(JSON.stringify({ component: "slack-ingress", event, ...fields }));
    },
  };
}

/** Slack's own transport: the bot token for Slack, and Slack's request queue. */
export function slackDirectTransport(secrets: () => Promise<SlackSecrets>, company: SlackCompanyDependencies = {}): SlackRouterTransport {
  const clientConfiguration = process.env.AWS_REGION === undefined ? {} : { region: process.env.AWS_REGION };
  const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient(clientConfiguration), { marshallOptions: { removeUndefinedValues: true } });
  const sqs = new SQSClient(clientConfiguration);
  const queueUrl = requiredEnvironment("SLACK_REQUEST_QUEUE_URL");
  const enqueueAnswer = createAnswerQueue({ sqs, queueUrl, changePending: threadPendingCounter(documentClient, requiredEnvironment("SLACK_THREADS_TABLE_NAME")) });
  return {
    postMessage: async (input) => postSlackMessage(await slackCompanyToken(company), input),
    update: async (input) => chatUpdate(await slackCompanyToken(company), input),
    postEphemeral: async (input) => chatPostEphemeral(await slackCompanyToken(company), input),
    // A fresh checker per request: its cache of user IDs is never shared between workspaces.
    checkMember: (userId) => createSlackMemberCheck({ token: () => slackCompanyToken(company) })(userId),
    async enqueue(message, messageGroupId, queuedBehind) {
      await sqs.send(new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(message),
        MessageGroupId: messageGroupId,
        MessageDeduplicationId: message.eventId,
        MessageAttributes: queuedBehindAttributes(queuedBehind),
      }));
    },
    async route(message, messageGroupId, taskQuestion) {
      await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(message), MessageGroupId: messageGroupId,
        MessageDeduplicationId: message.eventId, MessageAttributes: taskQuestion === undefined ? routeAttributes() : taskQuestionAttributes(taskQuestion) }));
    },
    enqueueAnswer,
  };
}

/** A verified Slack event goes to the broker by a direct invoke (it already lets this Lambda invoke it): an answer 200 from the broker, or a throw (Slack then retries). */
async function invokeBroker(lambda: Pick<LambdaClient, "send">, functionName: string, payload: object, failure: string): Promise<void> {
  const response = await lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify(payload)) }));
  if (response.FunctionError !== undefined || response.Payload === undefined) throw new Error(failure);
  const reply = JSON.parse(Buffer.from(response.Payload).toString("utf8")) as BrokerReply;
  if (reply.statusCode !== 200) throw new Error(failure);
}

/** A direct message goes to the broker by the same invoke, and the broker's answer (the core's outcome, or fixed words) is read back: anything unreadable throws, and Slack tries again. */
export async function invokeBrokerForDirectAnswer(lambda: Pick<LambdaClient, "send">, functionName: string, message: SlackDirectMessage): Promise<SlackDirectAnswer> {
  const payload = { source: "agentx.slack-ingress", action: "direct-message", teamId: message.teamId, channelId: message.channelId, userId: message.userId, eventId: message.eventId, messageTs: message.messageTs,
    ...(message.threadTs === undefined ? {} : { threadTs: message.threadTs }), text: message.text };
  const response = await lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify(payload)) }));
  if (response.FunctionError !== undefined || response.Payload === undefined) throw new Error("broker direct message failed");
  const reply = JSON.parse(Buffer.from(response.Payload).toString("utf8")) as BrokerReply;
  if (reply.statusCode !== 200) throw new Error("broker direct message failed");
  const body = asRecord(JSON.parse(reply.body ?? "{}"));
  if (body.outcome !== "captured" && body.outcome !== "duplicate" && body.outcome !== "refused" && body.outcome !== "small_talk" && body.outcome !== "words") throw new Error("broker direct message failed");
  return { outcome: body.outcome, ...(isThreadInputNotice(body.notice) ? { notice: body.notice } : {}), ...(typeof body.words === "string" && body.words.length <= 4_000 ? { words: body.words } : {}) };
}

/** Direct messages to Rovara need the broker (its core decides which task they are for); without it they are ignored. The words are posted as the company's own bot. */
function brokerDirectMessages(company: SlackCompanyDependencies, lambda: Pick<LambdaClient, "send">): { direct?: SlackDirectDependencies["direct"] } {
  const functionName = brokerFunctionName();
  if (functionName === undefined || functionName === "") return {};
  return { direct: {
    handOff: (message) => invokeBrokerForDirectAnswer(lambda, functionName, message),
    post: async (input) => { await chatPostMessage(await slackCompanyToken(company), input); },
  } };
}

/** The broker's function name, read in this one place for every hand-off. */
function brokerFunctionName(): string | undefined { return process.env.BROKER_FUNCTION_NAME; }

/** The ingress's hand-offs to the broker, by a direct invoke (it already lets this Lambda invoke it); none without a broker. The one place the broker's name and region are read. */
function brokerHandOffs(onRemoved?: (teamId: string) => void, lambda: Pick<LambdaClient, "send"> = new LambdaClient(process.env.AWS_REGION === undefined ? {} : { region: process.env.AWS_REGION })): { workspaceRemoved?: SlackWorkspaceRemovedHandOff; channelShared?: SlackChannelSharedHandOff } {
  const functionName = brokerFunctionName();
  if (functionName === undefined || functionName === "") return {};
  return {
    async workspaceRemoved(removal) {
      await invokeBroker(lambda, functionName, removal, "broker removal failed");
      // L2-2 PR 18c: this process's cached token for the removed workspace goes at once (other processes' copies expire within five minutes).
      onRemoved?.(removal.teamId);
    },
    channelShared: (event) => invokeBroker(lambda, functionName, event, "broker channel_shared failed"),
  };
}

/** Guided onboarding PR 4: a verified removal goes to the broker by a direct invoke; none without a broker. */
/** Exported for tests (L2-2 PR 18c): the cache is dropped only after the broker accepted the removal. */
export function brokerWorkspaceRemoved(onRemoved?: (teamId: string) => void, lambda?: Pick<LambdaClient, "send">): { workspaceRemoved?: SlackWorkspaceRemovedHandOff } {
  const { workspaceRemoved } = brokerHandOffs(onRemoved, lambda);
  return workspaceRemoved === undefined ? {} : { workspaceRemoved };
}

/** Shared Slack channels: a verified `channel_shared` goes to the broker the same way; none without a broker. Exported for tests. */
export function brokerChannelShared(lambda?: Pick<LambdaClient, "send">): { channelShared?: SlackChannelSharedHandOff } {
  const { channelShared } = brokerHandOffs(undefined, lambda);
  return channelShared === undefined ? {} : { channelShared };
}

export function createAwsSlackIngressHandler(company: SlackCompanyDependencies = {}) {
  const secrets = cachedSlackSecrets(process.env);
  return createSlackIngressHandler({ secrets, ...awsSlackRouterDependencies(slackDirectTransport(secrets, company), company), ...brokerWorkspaceRemoved(company.onWorkspaceRemoved), ...brokerChannelShared() });
}

/** Slack's interactivity request URL path (spec 014): button presses, and 14d's Details view. */
export const SLACK_INTERACTIONS_PATH = "/v1/slack/interactions";

/** Phase 7c2: a message the adapter's front handed to an asynchronous invoke of this Lambda, for the channel API. */
interface HandedOffSlackMessage { source: "agentx.slack-adapter"; kind: "forward"; message: unknown }
function isHandedOffSlackMessage(event: unknown): event is HandedOffSlackMessage {
  const value = event as Partial<HandedOffSlackMessage> | null;
  return typeof value === "object" && value !== null && value.source === "agentx.slack-adapter" && value.kind === "forward";
}

/** The adapter's front, with its hand-off to this same Lambda and the record of Rovara's threads. */
export function createAwsSlackAdapterFront(company: SlackCompanyDependencies = {}): ReturnType<typeof createSlackAdapterFront> {
  const clientConfiguration = process.env.AWS_REGION === undefined ? {} : { region: process.env.AWS_REGION };
  const lambda = new LambdaClient(clientConfiguration);
  const threadsDocumentClient = DynamoDBDocumentClient.from(new DynamoDBClient(clientConfiguration));
  const threads = rovaraThreads(threadsDocumentClient, requiredEnvironment("SLACK_THREADS_TABLE_NAME"));
  const messageClaims = slackMessageClaims(threadsDocumentClient, requiredEnvironment("SLACK_THREADS_TABLE_NAME"));
  const functionName = requiredEnvironment("AWS_LAMBDA_FUNCTION_NAME");
  const secrets = cachedSlackSecrets(process.env);
  const routerDependencies = company.workspaces === undefined ? undefined : awsSlackRouterDependencies(slackDirectTransport(secrets, company), company);
  return createSlackAdapterFront({
    ...company,
    ...brokerWorkspaceRemoved(company.onWorkspaceRemoved),
    ...brokerChannelShared(),
    ...brokerDirectMessages(company, lambda),
    postEphemeral: async (input) => chatPostEphemeral(await slackCompanyToken(company), input),
    postMessage: async (input) => { await postSlackMessage(await slackCompanyToken(company), input); },
    secrets,
    ...(routerDependencies === undefined ? {} : { getBinding: routerDependencies.getBinding, claimEvent: routerDependencies.claimEvent }),
    isRovaraThread: (thread) => threads.has(thread.channelId, thread.threadTs),
    messageClaims,
    async handOff(message) {
      const payload: HandedOffSlackMessage = { source: "agentx.slack-adapter", kind: "forward", message };
      const response = await lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "Event", Payload: Buffer.from(JSON.stringify(payload)) }));
      if (response.StatusCode !== 202) throw Object.assign(new Error("the message was not handed over"), { name: "HandOffRefused" });
    },
    log(event, fields) {
      adapterLogLine({ event, ...fields });
    },
  });
}

/** Tells the person who pressed a button, privately in its thread, why the press did nothing. Best effort: a failure is logged, never thrown (a throw would only run the press again). */
async function tellPresser(company: SlackCompanyDependencies, message: InboundMessage | ChannelAction, text: string): Promise<void> {
  if (!("actionId" in message) || message.conversation === undefined || company.workspaces === undefined) return;
  const thread = slackThreadOf(message.conversation);
  try {
    const checked = await companyChecks(company.workspaces, thread.teamId, () => undefined);
    if ("ignored" in checked) return;
    await slackRequestWorkspace.run(checked.workspace, async () => {
      await chatPostEphemeral(await slackCompanyToken(company), { channel: thread.channelId, threadTs: thread.threadTs, user: message.actor.userId, text });
    });
  } catch (error) {
    adapterLogLine({ event: "press.refusal_notice_failed", errorName: errorName(error) }); // the shared line: the error's class name only, never its message, the token, or the text
  }
}

/** The bot token for the Slack adapter's posts, read as the ingress reads it. */
function awsBotToken(): () => Promise<string> {
  const clientConfiguration = process.env.AWS_REGION === undefined ? {} : { region: process.env.AWS_REGION };
  const secretsManager = new SecretsManagerClient(clientConfiguration);
  const secretArn = requiredEnvironment("SLACK_SECRET_ARN");
  let cached: { token: Promise<string>; loadedAt: number } | undefined;
  return () => {
    if (cached === undefined || Date.now() - cached.loadedAt > SECRET_CACHE_MILLISECONDS) {
      const token = secretsManager.send(new GetSecretValueCommand({ SecretId: secretArn })).then((response) => {
        if (!response.SecretString) throw new Error("Slack secret is empty");
        return parseSlackSecrets(response.SecretString).botToken;
      });
      cached = { token, loadedAt: Date.now() };
      token.catch(() => { cached = undefined; });
    }
    return cached.token;
  };
}

/**
 * The Events API and, since spec 014, Slack's interactivity request URL share this Lambda. Task 19: so does the
 * asynchronous start of a Quick or Full choice, which the interactivity handler hands to this same Lambda.
 */
const isHandedOffPress = (event: unknown): event is HandedOffTaskAction | HandedOffSlackPress => isHandedOffTaskAction(event) || isHandedOffSlackPress(event);

export function createAwsSlackHandler(company: SlackCompanyDependencies = {}) {
let awsHandler: ReturnType<typeof createSlackIngressHandler> | undefined;
let awsInteractivityHandler: ReturnType<typeof createAwsSlackInteractivityHandler> | undefined;
let awsChannelEventsHandler: ReturnType<typeof createAwsSlackChannelEventsHandler> | undefined;
let awsChannelCommandsHandler: ReturnType<typeof createAwsSlackChannelCommandsHandler> | undefined;
let awsAdapterBotToken: (() => Promise<string>) | undefined;
let awsAdapterFront: ReturnType<typeof createSlackAdapterFront> | undefined;
let awsForward: ((message: InboundMessage | ChannelAction) => Promise<string | undefined>) | undefined;
let awsRovara: ((handOff: RovaraHandOff) => Promise<void>) | undefined;

async function takeHandedOffPress(event: HandedOffTaskAction | HandedOffSlackPress): Promise<HttpResponse> {
  awsInteractivityHandler ??= createAwsSlackInteractivityHandler(company);
  if (isHandedOffSlackPress(event)) return awsInteractivityHandler.takeAckedPress(event.event, { ackedAt: event.ackedAt, takenAt: event.takenAt ?? Date.now() });
  await awsInteractivityHandler.takeTaskAction(event.press);
  return respond(200, { ok: true });
}

/** Slack's events: through the channel API when Slack goes that way, else the ingress's own router. `ack` is set for the copy of an event the entry acknowledged. */
function takeSlackEvent(event: HttpApiV2Event, ack?: SlackEventAck): Promise<HttpResponse> {
  // Phase 7c2: with SlackViaChannel on, Slack's events go to the channel API, which decides what they are.
  if (process.env.SLACK_VIA_CHANNEL === "enabled") {
    awsAdapterFront ??= createAwsSlackAdapterFront(company);
    return awsAdapterFront(event, ack);
  }
  awsHandler ??= createAwsSlackIngressHandler(company);
  return awsHandler(event, ack);
}

return async (event: HttpApiV2Event | HandedOffWorkflowStart | HandedOffChatGptFinish | HandedOffSlackMessage | RovaraHandOff | HandedOffTaskAction | HandedOffSlackPress | HandedOffSlackEvent): Promise<HttpResponse> => {
  // A Slack event the entry acknowledged (slack-ack-presses.ts): checked again against the ack time, then run as the event was run when the whole ingress took it directly. Only a hand-off, which API Gateway never builds
  // (no `requestContext`), carries an ack time: a request from outside has its signature checked against now.
  if (isHandedOffSlackEvent(event)) return takeSlackEvent(event.event, { ackedAt: event.ackedAt });
  // A task action press handed on after Slack had its answer: the interactivity half takes it with the longer wait. Or a task button press the Slack Lambda's entry acknowledged (slack-ack-presses.ts): checked again against the ack time, then run
  // as an early-handed press is; the entry answers 5xx and 401 by throwing, so Lambda runs it again, then the failure queue.
  if (isHandedOffPress(event)) return takeHandedOffPress(event);
  // Guided onboarding PR 5: a verified `/rovara` command or press the interactivity front handed on; the broker answers, then the person is answered privately.
  if (isRovaraHandOff(event)) {
    awsRovara ??= awsRovaraHandOffRunner();
    await awsRovara(event);
    return respond(200, { ok: true });
  }
  // Phase 7c2: a handed-off message goes to the channel API; a throw has Lambda try it again (then its failure queue).
  if (isHandedOffSlackMessage(event)) {
    awsForward ??= slackChannelForwarderFromEnvironment(new SecretsManagerClient(process.env.AWS_REGION === undefined ? {} : { region: process.env.AWS_REGION }));
    if (awsForward === undefined) throw new Error("Slack does not go through the channel API here");
    // Phase 7c3: a press is an action.
    const handed = event.message as { actionId?: unknown };
    const message = typeof handed.actionId === "string" ? ChannelActionSchema.parse(event.message) : InboundMessageSchema.parse(event.message);
    // #1650: only a person linked in the workspace's company is forwarded; with no Slack company wiring, no one is.
    try {
      // The conversation's workspace is the company's; an actor from another workspace is an outsider before anything is read for them.
      const person = answeredOrThrow(await slackCompanyIdentity(company, conversationTeamOf(message), message.actor.userId, message.actor.tenant));
      // Someone who has not linked their account is told how to link it; the web sign-in words are for an admin's press and for an outsider.
      if (person.answer !== "linked") { const words = person.answer !== "outsider" ? SLACK_LINK_ACCOUNT_WORDS : SLACK_WEB_SIGNIN_NOTICE; await tellPresser(company, message, words); return respond(200, { error: words }); }
      if (message.conversation !== undefined && message.conversation.tenant !== message.actor.tenant) { await tellPresser(company, message, SLACK_WEB_SIGNIN_NOTICE); return respond(200, { error: SLACK_WEB_SIGNIN_NOTICE }); }
    } catch (error) {
      // A refusal is final. A check that could not be made (a throttled read) is thrown, so Lambda tries the press again; it is never told to the presser as a refusal.
      if (error instanceof SlackWorkspaceRefused) return respond(200, { error: SLACK_WEB_SIGNIN_NOTICE });
      throw error;
    }
    // A press the core refused in plain words is told to the presser privately; it is never thrown, which would run the press again.
    const refusal = await awsForward(message);
    if (refusal !== undefined) await tellPresser(company, message, refusal);
    return respond(200, { ok: true });
  }
  // Spec 062 Phase 7b: the core's events for Slack, when Slack goes through the channel API.
  if (!isHandedOffWorkflowStart(event) && !isHandedOffChatGptFinish(event) && event.rawPath === SLACK_CHANNEL_EVENTS_PATH) {
    awsAdapterBotToken ??= awsBotToken();
    awsChannelEventsHandler ??= createAwsSlackChannelEventsHandler(awsAdapterBotToken, company.workspaces);
    return awsChannelEventsHandler(event);
  }
  // Phase 7c: the core's commands for Slack (posts it must know the result of, Canvases).
  if (!isHandedOffWorkflowStart(event) && !isHandedOffChatGptFinish(event) && event.rawPath === SLACK_CHANNEL_COMMANDS_PATH) {
    awsAdapterBotToken ??= awsBotToken();
    awsChannelCommandsHandler ??= createAwsSlackChannelCommandsHandler(awsAdapterBotToken, company.workspaces);
    return awsChannelCommandsHandler(event);
  }
  if (isHandedOffWorkflowStart(event) || isHandedOffChatGptFinish(event) || event.rawPath === SLACK_INTERACTIONS_PATH) {
    awsInteractivityHandler ??= createAwsSlackInteractivityHandler(company);
    return awsInteractivityHandler(event);
  }
  return takeSlackEvent(event);
};

}

/** The Slack Lambda's one JSON log line, shared by its adapter and the Slack company wiring's scopes log. */
export function adapterLogLine(entry: Record<string, unknown>): void { console.log(JSON.stringify({ component: "slack-adapter", ...entry })); }

/**
 * The Slack Lambda, for every Slack workspace through its company (slack-company-wiring.ts): the team's binding, its company's token (the install's own workspace may use the
 * install's token, slack-workspace-tokens.ts), and link checks. #1650: there is no handler without a company; a half-configured Lambda serves Slack nothing. Link notices are
 * written by the broker through the existing invoke (this Lambda has no State write).
 */
export function createAwsSlackHandlerFromEnvironment(env: NodeJS.ProcessEnv = process.env, make: (company: SlackCompanyDependencies) => ReturnType<typeof createAwsSlackHandler> = createAwsSlackHandler) {
  const clientConfiguration = env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION };
  const dynamo = new DynamoDBClient(clientConfiguration);
  const functionName = env.BROKER_FUNCTION_NAME ?? "";
  const lambda = new LambdaClient(clientConfiguration);
  const wiring = functionName === "" ? undefined : slackCompanyDependenciesFromEnvironment(env, {
    documentClient: DynamoDBDocumentClient.from(dynamo), dynamo, secrets: new SecretsManagerClient(clientConfiguration), log: adapterLogLine,
    ...brokerNoticeInvoker((payload) => lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify(payload)) }))),
  });
  if (wiring === undefined) return make({});
  return make({ workspaces: wiring.workspaces, ...(wiring.companies === undefined ? {} : { companies: wiring.companies }), onWorkspaceRemoved: (team) => wiring.forget(team) });
}

export const handler = createAwsSlackHandlerFromEnvironment();
