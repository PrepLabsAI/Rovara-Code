import { DeleteCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { SlackMention } from "./slack-ingress.js";

/**
 * B6 (Slack duplicate events): one Slack message is handled once, by its identity (team, channel, ts), never by what its text says.
 *
 * Slack sends a thread reply that mentions the bot twice: as an `app_mention` and as a plain `message`. The two events have different
 * `event_id`s and arrive in either order, and Slack's own retries (X-Slack-Retry-Num) repeat one of them. All of them share the message's
 * team, channel and ts, so one short-lived record under that key, written with a conditional put in the threads table the ingress already
 * uses, says who has the message:
 * - `mention`: the app_mention copy has it (it is the copy that is preferred);
 * - `plain`: the plain copy has it and is being handed on;
 * - `holding`: the plain copy came first and is waiting a moment for its app_mention twin; whichever settles first keeps the message.
 *
 * A plain copy alone (the twin never comes) is handed on after the wait, so nothing is lost; two different messages with the same text
 * have two keys and are both handled.
 */

export type SlackMessageCopy = "mention" | "plain";
export type SlackMessageClaim = "won" | "held" | "duplicate";

export interface SlackMessageKey { teamId: string; channelId: string; messageTs: string }

export interface SlackMessageClaims {
  /** One conditional write per copy. `held`: a plain copy that may have an app_mention twin has the message for now; the caller waits, then settles. */
  claim(key: SlackMessageKey, copy: SlackMessageCopy, hold: boolean, nowSeconds: number): Promise<SlackMessageClaim>;
  /** The plain copy's end of its wait: true when it still has the message (no app_mention took it), false when the app_mention did. */
  settle(key: SlackMessageKey): Promise<boolean>;
  /** Frees the message after a hand-off that failed, so Slack's retry is handled as new. Only the copy that has the message frees it. */
  release(key: SlackMessageKey, copy: SlackMessageCopy): Promise<void>;
}

/** How long a message's record is kept: past Slack's own retries (three, within about ten minutes) and the entry's own retries of a handed-on event. */
export const SLACK_MESSAGE_CLAIM_SECONDS = 6 * 60 * 60;
/** How long a plain copy waits for its app_mention twin. Slack sends the two within a moment of each other. */
export const SLACK_MESSAGE_HOLD_MILLISECONDS = 1_500;
/**
 * A plain copy's wait that is older than this was cut off (its run died): the next copy of the message may take it. Above the Slack Lambda's 10 s timeout (infra/lib/control-plane.ts SlackIngress), so a wait
 * that is still running is never taken, and below Lambda's first retry of a failed asynchronous invoke (about a minute), so that retry of a dead wait finds the message free.
 */
export const STALE_HOLD_SECONDS = 30;

const isConditionFailure = (error: unknown): boolean => error instanceof Error && error.name === "ConditionalCheckFailedException";

/** The message's one record. The key holds only Slack's own ids. */
const recordKey = (key: SlackMessageKey) => ({ pk: `SLACKMSG#${key.teamId}#${key.channelId}#${key.messageTs}`, sk: "META" });

export function slackMessageClaims(documentClient: { send(command: unknown): Promise<unknown> }, tableName: string): SlackMessageClaims {
  const names = { "#s": "claimState" };
  return {
    async claim(key, copy, hold, nowSeconds) {
      const state = copy === "mention" ? "mention" : hold ? "holding" : "plain";
      try {
        await documentClient.send(new PutCommand({
          TableName: tableName,
          Item: { ...recordKey(key), claimState: state, heldAt: nowSeconds, expiresAt: nowSeconds + SLACK_MESSAGE_CLAIM_SECONDS },
          ConditionExpression: "attribute_not_exists(pk) OR expiresAt <= :now OR (#s = :holding AND heldAt <= :stale)",
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: { ":now": nowSeconds, ":holding": "holding", ":stale": nowSeconds - STALE_HOLD_SECONDS },
        }));
        return state === "holding" ? "held" : "won";
      } catch (error) {
        if (!isConditionFailure(error)) throw error;
      }
      if (copy !== "mention") return "duplicate";
      // The app_mention is preferred: it takes the message from a plain copy that is still waiting for it, and from nothing else.
      try {
        await documentClient.send(new UpdateCommand({
          TableName: tableName, Key: recordKey(key), UpdateExpression: "SET #s = :mention",
          ConditionExpression: "#s = :holding AND expiresAt > :now", ExpressionAttributeNames: names,
          ExpressionAttributeValues: { ":mention": "mention", ":holding": "holding", ":now": nowSeconds },
        }));
        return "won";
      } catch (error) {
        if (isConditionFailure(error)) return "duplicate";
        throw error;
      }
    },
    async settle(key) {
      try {
        await documentClient.send(new UpdateCommand({
          TableName: tableName, Key: recordKey(key), UpdateExpression: "SET #s = :plain",
          ConditionExpression: "#s = :holding", ExpressionAttributeNames: names, ExpressionAttributeValues: { ":plain": "plain", ":holding": "holding" },
        }));
        return true;
      } catch (error) {
        if (isConditionFailure(error)) return false;
        throw error;
      }
    },
    async release(key, copy) {
      try {
        await documentClient.send(new DeleteCommand({
          TableName: tableName, Key: recordKey(key), ExpressionAttributeNames: names,
          ...(copy === "mention"
            ? { ConditionExpression: "#s = :mine", ExpressionAttributeValues: { ":mine": "mention" } }
            : { ConditionExpression: "#s = :plain OR #s = :holding", ExpressionAttributeValues: { ":plain": "plain", ":holding": "holding" } }),
        }));
      } catch (error) {
        if (!isConditionFailure(error)) throw error;
      }
    },
  };
}

/**
 * The same claims kept in this process: for a front built without a table (a test, or a local run). It holds the same rules as the table, but only within one process, so the deployed Slack Lambda always
 * gets the table's (`createAwsSlackAdapterFront`).
 */
export function inMemorySlackMessageClaims(): SlackMessageClaims {
  const records = new Map<string, { state: "mention" | "plain" | "holding"; heldAt: number; expiresAt: number }>();
  const idOf = (key: SlackMessageKey) => `${key.teamId}#${key.channelId}#${key.messageTs}`;
  return {
    async claim(key, copy, hold, nowSeconds) {
      const id = idOf(key);
      const existing = records.get(id);
      const free = existing === undefined || existing.expiresAt <= nowSeconds || (existing.state === "holding" && existing.heldAt <= nowSeconds - STALE_HOLD_SECONDS);
      const state = copy === "mention" ? "mention" : hold ? "holding" : "plain";
      if (free) {
        records.set(id, { state, heldAt: nowSeconds, expiresAt: nowSeconds + SLACK_MESSAGE_CLAIM_SECONDS });
        return state === "holding" ? "held" : "won";
      }
      if (copy === "mention" && existing.state === "holding") { existing.state = "mention"; return "won"; }
      return "duplicate";
    },
    async settle(key) {
      const existing = records.get(idOf(key));
      if (existing?.state !== "holding") return false;
      existing.state = "plain";
      return true;
    },
    async release(key, copy) {
      const existing = records.get(idOf(key));
      if (existing !== undefined && (copy === "mention" ? existing.state === "mention" : existing.state !== "mention")) records.delete(idOf(key));
    },
  };
}

/**
 * Only whether a plain copy waits for a twin before it is handed on, never whether it is dropped: a plain reply that names the bot may be the copy of an app_mention, so it gives
 * that one a moment to arrive first. A reply that does not name the bot has no twin and goes on at once. A miss costs a wait or none, and the message is still handled once.
 * A plain copy that names the bot and is handed on (its twin never came, or came after the wait) is handed on as what it is, a mention (`asHandedOn`).
 */
export function mayHaveMentionTwin(mention: SlackMention): boolean {
  return mention.kind === "message" && mention.botUserId !== undefined && mention.text.includes(`<@${mention.botUserId}>`);
}

/**
 * The message as it is handed on: a plain copy that names the bot is the same message as its app_mention, so it is handed on as one (addressed, the bot's mention taken out). Handed on as a
 * plain reply, the channel API could not tell it from one and answered `@Rovara 1. a` with "Mention @Rovara to answer" (beta 2026-12-15); that happens whenever the app_mention twin is later than
 * the wait (a cold start of its copy) or never comes.
 */
export function asHandedOn(mention: SlackMention): SlackMention {
  return mayHaveMentionTwin(mention) ? { ...mention, kind: "mention" } : mention;
}

export interface SlackMessageTurnDependencies {
  claims: SlackMessageClaims;
  sleep: (milliseconds: number) => Promise<void>;
  holdMilliseconds: number;
  nowSeconds: () => number;
}

export type SlackMessageTurn =
  | { take: true; copy: SlackMessageCopy; key: SlackMessageKey }
  | { take: false; copy: SlackMessageCopy };

/**
 * Whether this copy of the message is the one to hand on. A claim that cannot be made throws (nothing is handed on, and Slack's retry is handled as new); a wait that ends in
 * a failed settle frees the message first.
 */
export async function takeSlackMessageOnce(dependencies: SlackMessageTurnDependencies, mention: SlackMention): Promise<SlackMessageTurn> {
  const copy: SlackMessageCopy = mention.kind === "mention" ? "mention" : "plain";
  const key: SlackMessageKey = { teamId: mention.thread.teamId, channelId: mention.thread.channelId, messageTs: mention.messageTs };
  const claim = await dependencies.claims.claim(key, copy, mayHaveMentionTwin(mention), dependencies.nowSeconds());
  if (claim === "duplicate") return { take: false, copy };
  if (claim === "won") return { take: true, copy, key };
  try {
    await dependencies.sleep(dependencies.holdMilliseconds);
    return await dependencies.claims.settle(key) ? { take: true, copy, key } : { take: false, copy };
  } catch (error) {
    await dependencies.claims.release(key, copy).catch(() => undefined);
    throw error;
  }
}

type SlackAnswer = { statusCode: number; body: unknown };

/** This copy's turn, or the answer to give Slack when it has none: a duplicate (200), or a claim that could not be made (500, nothing taken, so the retry is handled as new). */
async function turnOrAnswer(
  dependencies: SlackMessageTurnDependencies, mention: SlackMention, log: (event: string, fields: Record<string, string>) => void, retryNum?: string,
): Promise<{ turn: SlackMessageTurn & { take: true } } | { answer: SlackAnswer }> {
  let turn: SlackMessageTurn;
  try {
    turn = await takeSlackMessageOnce(dependencies, mention);
  } catch (error) {
    log("adapter.message_claim_failed", { eventId: mention.eventId, errorName: error instanceof Error ? error.name : "Error" });
    return { answer: { statusCode: 500, body: { error: "message could not be claimed" } } };
  }
  if (!turn.take) {
    log("event.ignored", { reason: "duplicate_message", eventId: mention.eventId, copy: turn.copy, ...(retryNum === undefined ? {} : { retryNum }) });
    return { answer: { statusCode: 200, body: { ok: true } } };
  }
  return { turn };
}

/**
 * Hands the message on if this copy is the one to hand on. Returns the answer to give Slack when the message was not handed on here (a duplicate: 200; a claim or hand-off that failed: 500, with the message freed so Slack's
 * retry is handled as new), or undefined when it was handed on and the caller answers. `retryNum` is Slack's X-Slack-Retry-Num, for the log only.
 */
export async function handOnSlackMessageOnce(
  dependencies: SlackMessageTurnDependencies, mention: SlackMention, handOff: () => Promise<void>,
  log: (event: string, fields: Record<string, string>) => void, retryNum?: string,
): Promise<SlackAnswer | undefined> {
  const taken = await turnOrAnswer(dependencies, mention, log, retryNum);
  if ("answer" in taken) return taken.answer;
  try {
    await handOff();
  } catch (error) {
    await dependencies.claims.release(taken.turn.key, taken.turn.copy).catch(() => undefined);
    log("adapter.hand_off_failed", { eventId: mention.eventId, errorName: error instanceof Error ? error.name : "Error" });
    return { statusCode: 500, body: { error: "request could not be handed on" } };
  }
  return undefined;
}

/**
 * The ingress's own router (SlackViaChannel off): routes a message that names the bot (an app_mention, or a plain copy that may be its twin) if this copy is the one to route, with the same claim as the adapter front. The router reads it as `asHandedOn` makes it, so both copies of a
 * message are the same mention to every check the router makes. An answer of 5xx (the router's "Slack, try again"), or a throw, frees the message, so the retry is routed as new.
 */
export async function routeSlackMessageOnce<Answer extends { statusCode: number }>(
  dependencies: SlackMessageTurnDependencies, mention: SlackMention, route: (mention: SlackMention) => Promise<Answer>, answerOf: (answer: SlackAnswer) => Answer,
  log: (event: string, fields: Record<string, string>) => void, retryNum?: string,
): Promise<Answer> {
  // A plain reply that does not name the bot has no twin: it is routed as before, and a retry of it is the router's own claim by event id (`claimEvent`), so no record is written for every thread reply.
  if (mention.kind === "message" && !mayHaveMentionTwin(mention)) return route(mention);
  const taken = await turnOrAnswer(dependencies, mention, log, retryNum);
  if ("answer" in taken) return answerOf(taken.answer);
  const free = () => dependencies.claims.release(taken.turn.key, taken.turn.copy).catch(() => undefined);
  let answer: Answer;
  try {
    answer = await route(asHandedOn(mention));
  } catch (error) {
    await free();
    throw error;
  }
  if (answer.statusCode >= 500) await free();
  return answer;
}

const sleepFor = (milliseconds: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, milliseconds); });

/** What a front needs to take each message once: its claims (the table's, or this process's when it has none), the wait for a twin (1.5 s unless it says otherwise), and the clock. */
export function slackMessageTurnDependencies(
  options: { messageClaims?: SlackMessageClaims; messageHoldMilliseconds?: number; sleep?: (milliseconds: number) => Promise<void> }, nowMilliseconds: () => number,
): SlackMessageTurnDependencies {
  return {
    claims: options.messageClaims ?? inMemorySlackMessageClaims(), sleep: options.sleep ?? sleepFor,
    holdMilliseconds: options.messageHoldMilliseconds ?? SLACK_MESSAGE_HOLD_MILLISECONDS, nowSeconds: () => Math.floor(nowMilliseconds() / 1_000),
  };
}
