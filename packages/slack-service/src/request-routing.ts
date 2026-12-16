// Task 21: a plain top-level @AgentX request, which the Slack ingress queued with the routing mark once Slack had its
// answer. Small talk gets a fixed reply first (smart intake, no model). Otherwise the classifier model sorts it: a question is answered by the answer service (#1668: on the Slack queue there is no
// chat agent behind it, so a decline is said in the thread); anything
// else gets a card suggesting Quick or Full (or, unclear, offering all three), and nothing starts until its requester
// presses a button there, which the Slack ingress Lambda answers.
import { DeleteCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  ANSWER_WORDS,
  quickAutoStartedMessage,
  ROUTE_LOOKING_TEXT,
  routedChoiceId,
  slackThreadSubject,
  smallTalkOf,
  smallTalkReply,
  suggestionCardMessage,
  UNCHECKED_OF_REFUSAL,
  workflowChoiceKey,
  workflowChoicePut,
  workflowChoiceQuestionUpdate,
  type QuickAutoStartResult,
  type RequestSuggestion,
  type SlackRequestMessage,
  type SlackThread,
} from "@agentx/contracts";
import type { RequestRoute, RequestRouter } from "@agentx/orchestrator/request-router";
import { errorFields } from "./error-fields.js";
import type { ServiceLog } from "./processor.js";

/** Said when the card could not be posted, so the requester is not left in silence. */
export const ROUTE_CARD_FAILED_TEXT = "I couldn't ask how to handle this. Mention me again, or start with `quick:`, `full:` or `chat:`.";

export interface ChoiceOffer {
  thread: SlackThread;
  userId: string;
  instructions: string;
  choiceId: string;
  suggestion: RequestSuggestion;
  /** SLACK-UX-1208: the "Looking at this..." message already in the thread. The card is edited into it (one message per request); absent: the card is posted new. */
  lookingTs?: string;
}

/**
 * SLACK-UX-1208: the one message the thread shows while a request is checked. `post` puts "Looking at this..." in the thread (answers its timestamp); `update` edits it in place (chat.update) into the card, the
 * answer or the notice; `remove` takes it away when nothing is said in its place. Only where Slack's own messages can be edited (the Slack queue): the adapter's path posts no such line.
 */
export interface RoutingMessageEditor {
  post(thread: SlackThread, text: string): Promise<string | undefined>;
  update(thread: SlackThread, ts: string, text: string, blocks?: Array<Record<string, unknown>>): Promise<void>;
  remove(thread: SlackThread, ts: string): Promise<void>;
}

export interface RequestRoutingDependencies {
  /** The classifier model's router. Absent (the classifier is not available here): every request gets the three-choice card. */
  route?: RequestRouter;
  /** Saves the request for its requester's choice and posts its card. Answers `usedLooking: true` when it edited the `lookingTs` message into the card; otherwise that message is still there and is removed. */
  offer(input: ChoiceOffer): Promise<void | { usedLooking: boolean }>;
  /** SLACK-UX-1208: the editable "Looking at this..." message, posted at once while the classifier runs. Absent (the adapter cannot edit a message): nothing is said until the card or answer. */
  editor?: RoutingMessageEditor;
  /** Posts in the thread: the small-talk reply, the auto-started notice (with its Stop button), or the card-failed notice. */
  notify(thread: SlackThread, text: string, blocks?: Array<Record<string, unknown>>): Promise<void>;
  /**
   * Decision 134: asks the broker to start Quick on a request the classifier read as a clear small change. The broker
   * checks the text itself and starts it as the requester's Start press would; `started: false` (or a throw) means the
   * card with Start is posted instead. Absent: every change gets the card.
   */
  autoStart?(input: { message: SlackRequestMessage; requestId: string }): Promise<QuickAutoStartResult>;
  /** Decision 147: records that AgentX answered this request's sender in its thread (small talk, a card, a start, or a chat answer); never throws. */
  answered?(message: SlackRequestMessage): Promise<void>;
  /**
   * Answers a question the answer service declined, as the chat agent does any chat request (the channel adapters' path). Absent (the Slack queue, #1668): nothing else answers, so the answer
   * service's decline is said in the thread, and a question it could not be asked hears the fixed "couldn't answer" words.
   */
  answer?(message: SlackRequestMessage): Promise<void>;
  /**
   * Lead 4 J2 (DEC 254z, 254zza): the smart Just answer. Tried first for a question and for an unclear message the classifier read cleanly. `handled`: the answer (or its fixed refusal) is in the thread,
   * and nothing else is done for this request. `declined`: nothing was said, and the request goes the way it always did (the chat agent for a question, the card for an unclear message). Absent: every
   * request goes the way it always did. Never throws.
   */
  justAnswer?(message: SlackRequestMessage, options?: { final?: boolean; looking?: string }): Promise<"handled" | "declined">;
  /** Tells the thread's queued-request count that this request is done (the chat agent's path does so itself). */
  finish(subject: string): Promise<void>;
  log: ServiceLog;
  now?: () => number;
}

/**
 * Routes one queued request. Logs one `route.classified` line (kind, outcome, latency; never the text or the model's
 * reason), keyed by the choice ID its card would carry, so the requester's later choice can be joined to it.
 */
export async function routeSlackRequest(message: SlackRequestMessage, deps: RequestRoutingDependencies): Promise<void> {
  await routeOnce(message, deps);
  await deps.answered?.(message);
}

async function routeOnce(message: SlackRequestMessage, deps: RequestRoutingDependencies): Promise<void> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  // Smart intake: small talk ("hello", "thanks", "what can you do?") gets its fixed reply at once: no model call, no
  // spend, no card. It works when the classifier is down too.
  const smallTalk = smallTalkOf(message.text);
  if (smallTalk !== undefined) {
    deps.log("route.small_talk", { eventId: message.eventId, kind: smallTalk });
    await deps.notify(message.thread, smallTalkReply(smallTalk))
      .catch((error: unknown) => deps.log("route.small_talk_reply_failed", { eventId: message.eventId, errorName: errorName(error) }));
    await finishQuietly(message, deps);
    return;
  }
  // SLACK-UX-1208: the thread hears "Looking at this..." at once, while the classifier runs (it takes seconds): both start together, so the ack adds no wait.
  const acknowledging = acknowledge(message, deps);
  const route = await classify(message.text, deps);
  const looking: Looking = { ts: await acknowledging };
  try {
    await routeClassified(message, route, looking, startedAt, deps);
  } finally {
    // Whatever was not edited into something is taken away: nothing is left saying "Looking at this..." for a request already dealt with.
    await dropLooking(message, looking, deps);
  }
}

/** The "Looking at this..." message; `ts` is undefined when none is there (no editor, the post failed, or it was used). */
interface Looking { ts: string | undefined }

/** Posts "Looking at this..." and answers its timestamp, or undefined. Never throws. */
async function acknowledge(message: SlackRequestMessage, deps: RequestRoutingDependencies): Promise<string | undefined> {
  if (deps.editor === undefined) return undefined;
  try {
    return await deps.editor.post(message.thread, ROUTE_LOOKING_TEXT);
  } catch (error) {
    deps.log("route.looking_failed", { eventId: message.eventId, errorName: errorName(error) });
    return undefined;
  }
}

/** Removes the "Looking at this..." message if it is still there. Never throws. */
async function dropLooking(message: SlackRequestMessage, looking: Looking, deps: RequestRoutingDependencies): Promise<void> {
  const ts = looking.ts;
  looking.ts = undefined;
  if (ts === undefined || deps.editor === undefined) return;
  await deps.editor.remove(message.thread, ts)
    .catch((error: unknown) => deps.log("route.looking_not_removed", { eventId: message.eventId, errorName: errorName(error) }));
}

/** Says `text` in the thread: edits the "Looking at this..." message into it where there is one (one new message only if the edit fails), else posts it. Never throws. */
async function say(message: SlackRequestMessage, looking: Looking, deps: RequestRoutingDependencies, failedEvent: string, text: string, blocks?: Array<Record<string, unknown>>): Promise<void> {
  const ts = looking.ts;
  if (ts !== undefined && deps.editor !== undefined) {
    try {
      await deps.editor.update(message.thread, ts, text, blocks);
      looking.ts = undefined;
      return;
    } catch (error) {
      deps.log("route.looking_update_failed", { eventId: message.eventId, errorName: errorName(error) });
    }
  }
  await deps.notify(message.thread, text, blocks)
    .catch((error: unknown) => deps.log(failedEvent, { eventId: message.eventId, errorName: errorName(error) }));
}

async function routeClassified(message: SlackRequestMessage, route: RequestRoute, looking: Looking, startedAt: number, deps: RequestRoutingDependencies): Promise<void> {
  const now = deps.now ?? Date.now;
  const choiceId = routedChoiceId(message.eventId);
  deps.log("route.classified", { eventId: message.eventId, choiceId, kind: route.kind, outcome: route.outcome, ...(route.invalidReason === undefined ? {} : { invalidReason: route.invalidReason }), ...(route.wrapped === true ? { wrapped: true } : {}), ...(route.provider === undefined ? {} : { provider: route.provider }), ...(route.refusal === undefined ? {} : { refusal: route.refusal }), latencyMs: Math.max(0, now() - startedAt) });
  // A question is always done by answeredFirst.
  if (await answeredFirst(message, route, choiceId, looking, deps) || route.kind === "question") return;
  if (await autoStarted(message, route, choiceId, looking, deps)) return;
  try {
    const offered = await deps.offer({ thread: message.thread, userId: message.userId, instructions: message.text, choiceId, suggestion: suggestionOf(route),
      ...(looking.ts === undefined ? {} : { lookingTs: looking.ts }) });
    if (offered !== undefined && offered.usedLooking) looking.ts = undefined;
  } catch (error) {
    // Never retried: a redelivery would only come after the queue's 15-minute visibility timeout. The requester is told
    // at once, and the request counts as done, as the chat agent's path does with a request it could not run.
    deps.log("route.offer_failed", { eventId: message.eventId, choiceId, ...errorFields(error) });
    await say(message, looking, deps, "route.card_failed_notice_failed", ROUTE_CARD_FAILED_TEXT);
  }
  await finishQuietly(message, deps);
}

const UNCHECKED_OF_PROVIDER = { refused: "unchecked_refused", busy: "unchecked_busy" } as const;
/** What the card suggests: the path the classifier read, or (it could not run) "unchecked", saying the gateway's own typed refusal when it gave one (the same words the chat says), never a guess at the kind. */
function suggestionOf(route: RequestRoute): RequestSuggestion {
  // A question is answered before any card is offered, so the kind here is a change or unclear.
  if (route.kind !== "unclear" || route.outcome === "ok") return route.kind as RequestSuggestion;
  // The gateway's typed refusal is named first (an admin's fix, a pause, a used-up allowance or limit: `UNCHECKED_OF_REFUSAL`, one row per kind); then (SLACK-UX-1208) the AI provider's own refusal or busy answer; any other fault is the plain words.
  if (route.refusal !== undefined) return UNCHECKED_OF_REFUSAL[route.refusal];
  return route.provider === undefined ? "unchecked" : UNCHECKED_OF_PROVIDER[route.provider];
}

/** The classifier's route; no classifier is `unavailable`, and one that threw is `invalid`. */
async function classify(text: string, deps: RequestRoutingDependencies): Promise<RequestRoute> {
  if (deps.route === undefined) return { kind: "unclear", outcome: "unavailable" };
  try {
    return await deps.route(text);
  } catch {
    return { kind: "unclear", outcome: "invalid", invalidReason: "call_failed" };
  }
}

/**
 * One try of the Just answer door. SLACK-UX-1208: the "Looking at this..." message goes to the door, which edits the answer into it; a door that declines (not final) leaves it for the card. A door that throws
 * is a decline.
 */
async function askDoor(message: SlackRequestMessage, deps: RequestRoutingDependencies, input: { final: boolean; looking: string | undefined }): Promise<"handled" | "declined"> {
  const options = { ...(input.final ? { final: true } : {}), ...(input.looking === undefined ? {} : { looking: input.looking }) };
  try {
    return Object.keys(options).length === 0 ? await deps.justAnswer!(message) : await deps.justAnswer!(message, options);
  } catch (error) {
    deps.log("route.just_answer_failed", { eventId: message.eventId, ...errorFields(error) });
    return "declined";
  }
}

/**
 * Answer first (DEC 254z): a question, or an unclear message the classifier read cleanly, is answered by the answer service. A classifier that failed (unavailable, invalid, timeout) still gets the
 * card. A question is always done here: answered, given to the chat agent where there is one, or (#1668, the Slack queue: nothing behind it) its decline said by the door and anything else said in the
 * fixed "couldn't answer" words. True when the request is done.
 */
async function answeredFirst(message: SlackRequestMessage, route: RequestRoute, choiceId: string, looking: Looking, deps: RequestRoutingDependencies): Promise<boolean> {
  if (deps.justAnswer !== undefined && (route.kind === "question" || (route.kind === "unclear" && route.outcome === "ok"))) {
    const outcome = await askDoor(message, deps, { final: route.kind === "question" && deps.answer === undefined, looking: looking.ts });
    deps.log("route.just_answer", { eventId: message.eventId, choiceId, outcome });
    if (outcome === "handled") {
      // The door edited the answer into the message, or took it away: nothing is left of it.
      looking.ts = undefined;
      await finishQuietly(message, deps);
      return true;
    }
  }
  if (route.kind !== "question") return false;
  if (deps.answer !== undefined) {
    await dropLooking(message, looking, deps);
    await deps.answer(message);
    return true;
  }
  await say(message, looking, deps, "answer.unanswered_notice_failed", ANSWER_WORDS.unavailable);
  await finishQuietly(message, deps);
  return true;
}

/**
 * Decision 134: only a usable "small change" answer is tried on its own; unclear, large, or any classifier failure never is. Nor is a small change read from a `wrapped` reply (prose or other objects around the
 * route): the model may be quoting an object from the message, so that request gets the card with Start. True when Quick started and the thread was told.
 */
async function autoStarted(message: SlackRequestMessage, route: RequestRoute, choiceId: string, looking: Looking, deps: RequestRoutingDependencies): Promise<boolean> {
  if (route.kind !== "small_change" || route.outcome !== "ok" || route.wrapped === true || deps.autoStart === undefined) return false;
  let result: QuickAutoStartResult | undefined;
  try {
    result = await deps.autoStart({ message, requestId: choiceId });
  } catch (error) {
    deps.log("route.auto_start_failed", { eventId: message.eventId, choiceId, ...errorFields(error) });
  }
  if (result?.started === true) {
    deps.log("route.auto_started", { eventId: message.eventId, choiceId, taskId: result.taskId });
    const started = quickAutoStartedMessage({ requesterId: message.userId, taskId: result.taskId });
    await say(message, looking, deps, "route.auto_started_notice_failed", started.text, started.blocks);
    await finishQuietly(message, deps);
    return true;
  }
  if (result !== undefined) deps.log("route.auto_start_skipped", { eventId: message.eventId, choiceId, reason: result.reason, ...(result.code === undefined ? {} : { code: result.code }) });
  return false;
}

/**
 * #1668: a request the person asked to have answered, which the Slack ingress queues with no routing mark: "Just answer" (the card's button or a typed `answer`), a `chat:` request, or a plain reply in
 * a thread. Only the answer service answers these. The chat agent no longer runs on the Slack queue: every control-plane route it used finds a project by name alone, in the old no-company layout, and
 * is refused. Whatever happens, the thread hears something and the request is done, so nothing is left for SQS to redeliver into the same failure.
 */
export async function answerSlackRequest(
  message: SlackRequestMessage,
  deps: Pick<RequestRoutingDependencies, "justAnswer" | "notify" | "answered" | "finish" | "log">,
): Promise<void> {
  let outcome: "handled" | "declined" = "declined";
  if (deps.justAnswer !== undefined) {
    try {
      outcome = await deps.justAnswer(message, { final: true });
    } catch (error) {
      deps.log("answer.request_failed", { eventId: message.eventId, ...errorFields(error) });
    }
  }
  deps.log("answer.request", { eventId: message.eventId, outcome });
  if (outcome !== "handled") await notifyUnanswered(message, deps);
  await finishQuietly(message, deps);
  await deps.answered?.(message);
}

/** The fixed words for a request that could not be answered at all. Never throws. */
async function notifyUnanswered(message: SlackRequestMessage, deps: Pick<RequestRoutingDependencies, "notify" | "log">): Promise<void> {
  await deps.notify(message.thread, ANSWER_WORDS.unavailable)
    .catch((error: unknown) => deps.log("answer.unanswered_notice_failed", { eventId: message.eventId, ...errorFields(error) }));
}

async function finishQuietly(message: SlackRequestMessage, deps: Pick<RequestRoutingDependencies, "finish" | "log">): Promise<void> {
  try {
    await deps.finish(slackThreadSubject(message.thread));
  } catch (error) {
    // The reply or card is posted; a count left one high only says "queued behind" once too often.
    deps.log("route.finish_failed", { eventId: message.eventId, errorName: errorName(error) });
  }
}

/**
 * The card's offer on the Slack threads table, as the Slack ingress saves a Quick or Full choice: the same item, so its
 * buttons and typed answers work the same. A redelivered request saves the same choice again (until it is answered),
 * but posts no second card once the first one went out. A card that could not be posted leaves nothing waiting and
 * throws, so the router tells the requester.
 */
export function createChoiceOffer(deps: {
  documentClient: { send(command: unknown): Promise<unknown> };
  tableName: string;
  /** Posts in the thread and answers the message's timestamp. */
  post(thread: SlackThread, text: string, blocks?: unknown[]): Promise<string | undefined>;
  /** SLACK-UX-1208: edits the "Looking at this..." message (chat.update) into the card. Absent: the card is always posted new. */
  update?(thread: SlackThread, ts: string, text: string, blocks?: unknown[]): Promise<void>;
  log: ServiceLog;
  now?: () => number;
}): (input: ChoiceOffer) => Promise<{ usedLooking: boolean }> {
  const now = deps.now ?? Date.now;
  return async (input) => {
    try {
      // Lead 4 J2: an answer's unpressed choice does not keep a later card out of the thread (the card's request is newer).
      const put = workflowChoicePut({ ...input, nowMs: now() });
      await deps.documentClient.send(new PutCommand({ TableName: deps.tableName, Item: put.Item, ConditionExpression: `${put.ConditionExpression} OR (fromAnswer = :answer AND attribute_not_exists(selectedPath))`,
        ExpressionAttributeValues: { ...put.ExpressionAttributeValues, ":answer": true } }));
    } catch (error) {
      if (!(error instanceof Error && error.name === "ConditionalCheckFailedException")) throw error;
      // This choice was answered already, or another one waits in the thread: nothing more to ask.
      deps.log("route.choice_not_saved", { choiceId: input.choiceId });
      return { usedLooking: false };
    }
    const card = suggestionCardMessage({ choiceId: input.choiceId, requesterId: input.userId, suggestion: input.suggestion });
    let ts: string | undefined;
    let usedLooking = false;
    try {
      // The card goes into the "Looking at this..." message when there is one: the buttons appear where the requester is already looking, and the thread holds one message for the request. If the edit fails a new card is posted.
      if (input.lookingTs !== undefined && deps.update !== undefined) {
        try {
          await deps.update(input.thread, input.lookingTs, card.text, card.blocks);
          ts = input.lookingTs;
          usedLooking = true;
        } catch (updateError) {
          deps.log("route.card_update_failed", { choiceId: input.choiceId, errorName: errorName(updateError) });
        }
      }
      if (!usedLooking) ts = await deps.post(input.thread, card.text, card.blocks);
    } catch (error) {
      deps.log("route.card_failed", { choiceId: input.choiceId, errorName: errorName(error) });
      await deps.documentClient.send(new DeleteCommand({ TableName: deps.tableName, Key: workflowChoiceKey(input.thread),
        ConditionExpression: "choiceId = :choiceId", ExpressionAttributeValues: { ":choiceId": input.choiceId } }))
        .catch((deleteError: unknown) => deps.log("route.choice_discard_failed", { choiceId: input.choiceId, errorName: errorName(deleteError) }));
      throw error;
    }
    if (ts === undefined) return { usedLooking };
    try {
      await deps.documentClient.send(new UpdateCommand({ TableName: deps.tableName, ...workflowChoiceQuestionUpdate(input.thread, input.choiceId, ts) }));
    } catch (error) {
      // The card is asked; only its buttons stay after a typed answer.
      deps.log("route.card_unrecorded", { choiceId: input.choiceId, errorName: errorName(error) });
    }
    return { usedLooking };
  };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
