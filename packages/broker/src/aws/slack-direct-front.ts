// Direct messages to Rovara (Slack's `message.im`), in the ingress front. A direct message is read only when it is a plain message typed by a person who is a linked member of the workspace's company; everything else is ignored here,
// before anything is stored or handed on: Rovara's own messages (the bot loop), an edit, a deletion, a file post and every other subtype, a post made through an app, a message from another workspace's person, a message with no text.
// A person the company does not know is told so in words (never left in silence); one that is linked goes to the broker, whose core decides which task it is for (core-host/chat-direct-message.ts) and says in words when it cannot.
// Each event is claimed once (a retry of the same event says nothing twice), and the claim is given back when the broker did not take it, so Slack's retry is handled. A retry while the first is still being handled is a 500 (the first may
// yet fail), and a claim never marked done (the Lambda stopped) lapses in seconds, so no message is lost to a claim. A workspace that has not approved `im:history` never sends one of
// these events, so nothing here is needed for a workspace that has not re-approved Rovara.
import { OrgIdSchema, SlackMessageTimestampSchema, SlackTeamIdSchema, SlackUserIdSchema, orgScoped, when } from "@agentx/contracts";
import { slackCompanyPerson, slackLinkNotice, slackRequestWorkspace, type SlackCompanyDependencies } from "./slack-person.js";
import { slackWorkspaceToken } from "./slack-workspace-tokens.js";
import { THREAD_INPUT_WORDS, isThreadInputNotice, type ThreadInputNotice } from "./slack-thread-input-words.js";

/** A direct message as the front reads it, checked. `threadTs` is set only for a reply in a thread. */
export interface SlackDirectMessage {
  eventId: string;
  teamId: string;
  channelId: string;
  userId: string;
  messageTs: string;
  threadTs?: string;
  text: string;
  /** The speaker's own workspace as the event names it (`user_team`, else `team`). */
  userTeamId?: string;
}

/** What the broker answered for a direct message: the outcome and notice a thread reply gets, or fixed words to say. */
export interface SlackDirectAnswer { outcome: "captured" | "duplicate" | "refused" | "small_talk" | "words"; notice?: ThreadInputNotice; words?: string }

export interface SlackDirectDependencies extends SlackCompanyDependencies {
  direct?: {
    /** Hands the message on to the broker (it reads the core's answer); throws when the broker did not take it, so Slack tries again. */
    handOff(message: SlackDirectMessage): Promise<SlackDirectAnswer>;
    /** Says words in the direct message (a thread's reply when `threadTs` is given), with the verified request's workspace token. */
    post(input: { channel: string; threadTs?: string; text: string }): Promise<void>;
  } | undefined;
}

export type SlackDirectResult = { kind: "ignored"; reason: string } | { kind: "handled" } | { kind: "failed" };

/** What a person the company does not know is told, when no link code can be given (the link notice is claimed once a code's life): where to link, the Account page, never "sign in with Slack". */
export const DIRECT_UNKNOWN_WORDS = "I don't know yet which Rovara person you are, so I haven't passed that on. Open Account in Rovara to link your Slack account, or use the link I sent you a moment ago, then message me again.";
/** What a person is told when Rovara could not handle their message (the broker did not take it, or the person could not be checked): plain, no cause, nothing of their message. */
export const DIRECT_FAILURE_WORDS = "Sorry, I couldn't handle that message. Please try again in a minute.";
const CLAIM_SECONDS = 14 * 24 * 60 * 60;
/**
 * How long a claim holds while its event is still being handled (the Slack Lambda times out after 10 seconds). Past it, a claim that was never marked done (the Lambda stopped mid-delivery) lapses, so Slack's
 * next retry (one minute, then five) is handled; the broker saves a message once by its own id, so a delivery that did land is not saved twice.
 */
const PENDING_SECONDS = 30;

/**
 * What a failure says about itself, for the log and nothing else: the error's class name, a document store's own code, and the AWS error's name when the store's message carries it (`the put failed: AccessDeniedException`).
 * Never the message's text beyond that one name, a token or anything from the direct message.
 */
export function failureFields(error: unknown): Record<string, string> {
  const code = typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
  const aws = error instanceof Error ? /^the [A-Za-z]{1,20} failed: ([A-Za-z]{3,60})$/u.exec(error.message)?.[1] : undefined;
  return { errorName: error instanceof Error ? error.name : "unknown", ...(code === undefined ? {} : { errorCode: code.slice(0, 60) }), ...(aws === undefined ? {} : { awsError: aws }) };
}

const asRecord = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/**
 * Whether the event is Rovara's own message: its bot user under any of the event's authorizations (only a bot authorization counts: a user-token installation's can name a person), or its app named in either app field.
 * The one check `parseMention` and `parseDirectMessage` share, so Rovara never reads what it said itself.
 */
export function isOwnSlackMessage(payload: Record<string, unknown>, event: Record<string, unknown>): boolean {
  const ownBotUsers = new Set(
    (Array.isArray(payload.authorizations) ? payload.authorizations : [])
      .filter((authorization) => asRecord(authorization).is_bot === true)
      .map((authorization) => asRecord(authorization).user_id)
      .filter((userId): userId is string => typeof userId === "string" && userId.length > 0),
  );
  const ownBotUser = typeof event.user === "string" && ownBotUsers.has(event.user);
  const ownApp = typeof payload.api_app_id === "string" && (event.app_id === payload.api_app_id || asRecord(event.bot_profile).app_id === payload.api_app_id);
  return ownBotUser || ownApp;
}

const DM_CHANNEL = /^D[A-Z0-9]{2,31}$/u;
const EVENT_ID = /^[A-Za-z0-9._-]{1,128}$/u;

/** Why a direct message event is not a person typing (undefined when it is): a subtype (an edit, a deletion, a file post, a bot post and every other subtype), Rovara's own message, or any post made through an app. */
function notAPersonTyping(payload: Record<string, unknown>, event: Record<string, unknown>): string | undefined {
  if (event.subtype !== undefined) return "bot_or_edited_message";
  if (isOwnSlackMessage(payload, event)) return "own_message";
  // Any app field, even null, is a post made through an app, never a person typing here.
  if ("bot_id" in event || "app_id" in event || "bot_profile" in event) return "bot_message";
  return undefined;
}

/** The ids a direct message event must carry, checked (the speaker is no Slackbot, the channel is a direct message, the speaker is of this workspace), or the reason it is not read. */
function directIdentifiers(payload: Record<string, unknown>, event: Record<string, unknown>, channel: string): { teamId: string; userId: string; messageTs: string; threadTs?: string; userTeam?: string } | { reason: string } {
  const teamId = SlackTeamIdSchema.safeParse(payload.team_id);
  const userId = SlackUserIdSchema.safeParse(event.user);
  const messageTs = SlackMessageTimestampSchema.safeParse(event.ts);
  const threadTs = event.thread_ts === undefined ? undefined : SlackMessageTimestampSchema.safeParse(event.thread_ts);
  if (!teamId.success || !userId.success || !messageTs.success || (threadTs !== undefined && !threadTs.success)) return { reason: "malformed_event" };
  if (userId.data === "USLACKBOT") return { reason: "bot_message" };
  if (!DM_CHANNEL.test(channel)) return { reason: "not_a_direct_message" };
  const userTeam = event.user_team ?? event.team;
  if (userTeam !== undefined && userTeam !== teamId.data) return { reason: "external_organization_user" };
  return { teamId: teamId.data, userId: userId.data, messageTs: messageTs.data, ...(threadTs?.success === true ? { threadTs: threadTs.data } : {}), ...(typeof userTeam === "string" ? { userTeam } : {}) };
}

/** `undefined`: not a direct message event (the caller reads it as any other event). A `reason`: a direct message that is not read. */
export function parseDirectMessage(payload: Record<string, unknown>): SlackDirectMessage | { reason: string } | undefined {
  const event = asRecord(payload.event);
  const channel = typeof event.channel === "string" ? event.channel : "";
  if (event.type !== "message" || !(event.channel_type === "im" || DM_CHANNEL.test(channel))) return undefined;
  const notPerson = notAPersonTyping(payload, event);
  if (notPerson !== undefined) return { reason: notPerson };
  const ids = directIdentifiers(payload, event, channel);
  if ("reason" in ids) return ids;
  const { teamId, userId, messageTs, threadTs, userTeam } = ids;
  if (typeof payload.event_id !== "string" || !EVENT_ID.test(payload.event_id) || typeof event.text !== "string") return { reason: "malformed_event" };
  if (event.text.trim() === "") return { reason: "empty_message" };
  return {
    eventId: payload.event_id, teamId, channelId: channel, userId, messageTs, text: event.text,
    ...(threadTs === undefined ? {} : { threadTs }),
    ...(typeof userTeam === "string" ? { userTeamId: userTeam } : {}),
  };
}

/** The words the broker's answer says back in the direct message; none for a saved, repeated or ignored one beyond the notice a save has. */
function wordsOf(answer: SlackDirectAnswer): string | undefined {
  if (answer.outcome === "words") return answer.words;
  if (answer.outcome === "duplicate" || answer.outcome === "small_talk") return undefined;
  return THREAD_INPUT_WORDS[isThreadInputNotice(answer.notice) ? answer.notice : answer.outcome === "captured" ? "note_saved" : "not_saved"];
}

type DirectClaim = { key: { pk: string; sk: string }; state: "first" | "done" | "in_flight" };

/**
 * Claims the event for this company once. `first`: this request handles it (the claim holds `PENDING_SECONDS` until it is marked done). `done`: an earlier request handled it (a repeat). `in_flight`: an earlier request
 * is still handling it, and may yet fail: Slack must try again later, never be told it was handled. Only PutItem: a taken claim is told done from in flight by a put that applies only to a done claim (written back as done).
 * A read or write that fails throws (Slack tries again).
 */
async function claim(store: NonNullable<SlackCompanyDependencies["workspaces"]>["store"], partition: string, nowSeconds: number): Promise<DirectClaim> {
  const key = { pk: partition, sk: "CLAIM" };
  const first = await store.put({ item: { ...key, state: "pending", expiresAt: nowSeconds + PENDING_SECONDS }, condition: when.or(when.absent(), when.lte("expiresAt", nowSeconds)) });
  if (first.applied) return { key, state: "first" };
  const repeat = await store.put({ item: { ...key, state: "done", expiresAt: nowSeconds + CLAIM_SECONDS }, condition: when.eq("state", "done") });
  return { key, state: repeat.applied ? "done" : "in_flight" };
}

/** Marks a handled event's claim done, so every later retry is a repeat. A failure is logged only: the pending claim lapses, and a later retry is handed on again (the broker saves a message once). */
async function markDone(store: NonNullable<SlackCompanyDependencies["workspaces"]>["store"], claimed: DirectClaim, eventId: string, nowSeconds: number, log: (event: string, fields: Record<string, string | number | boolean>) => void): Promise<void> {
  await store.put({ item: { ...claimed.key, state: "done", expiresAt: nowSeconds + CLAIM_SECONDS } }).catch((error: unknown) => log("direct.claim_done_failed", { eventId, ...failureFields(error) }));
}

/**
 * The one failure reply of an event. A marker on the event's own claim partition (`CHANNEL_CLAIM#slack/DIRECT_EVENT#<id>`, sort key `REPLY`: the only partition the ingress role may write) is put only when absent, so Slack's retries of
 * the same event (and a repeated delivery) never say it twice; a marker that cannot be written says nothing (never a second reply). Said for a final failure only: an event still being handled (the claim is in flight)
 * is a 500 for Slack to retry and is never answered. Logs the event id only, never the message or the words.
 */
async function sayFailureOnce(store: NonNullable<SlackCompanyDependencies["workspaces"]>["store"], partition: string, eventId: string, nowSeconds: number, say: (text: string) => Promise<void>, log: (event: string, fields: Record<string, string | number | boolean>) => void): Promise<void> {
  try {
    const key = { pk: partition, sk: "REPLY" };
    const marked = await store.put({ item: { ...key, state: "replied", expiresAt: nowSeconds + CLAIM_SECONDS }, condition: when.or(when.absent(), when.lte("expiresAt", nowSeconds)) });
    if (!marked.applied) return;
  } catch (error) { log("direct.failure_marker_failed", { eventId, ...failureFields(error) }); return; }
  await say(DIRECT_FAILURE_WORDS);
  log("direct.failure_answered", { eventId });
}

/** The claim's answer before anything is said or handed on: undefined to go on (this request has the event), else what Slack gets. */
async function claimOrAnswer(store: NonNullable<SlackCompanyDependencies["workspaces"]>["store"], partition: string, eventId: string, nowSeconds: number, log: (event: string, fields: Record<string, string | number | boolean>) => void): Promise<{ claimed: DirectClaim } | { result: SlackDirectResult }> {
  let claimed: DirectClaim;
  try { claimed = await claim(store, partition, nowSeconds); } catch (error) { log("direct.claim_failed", { eventId, ...failureFields(error) }); return { result: { kind: "failed" } }; }
  if (claimed.state === "done") return { result: { kind: "ignored", reason: "duplicate_event" } };
  if (claimed.state === "in_flight") { log("direct.claim_in_flight", { eventId }); return { result: { kind: "failed" } }; }
  return { claimed };
}

/**
 * The person could not be checked, so Slack is told it was handled (no retry) and the person is told once. The event's claim is taken first, so an event that is still being handled (a claim in flight: a 500 for Slack to
 * retry, nothing said) or was already handled (nothing said) is never answered with a failure; only the request that owns the event says it, and gives the claim back so a later delivery is handled as new.
 */
async function companyCheckFailed(store: NonNullable<SlackCompanyDependencies["workspaces"]>["store"], partition: string, eventId: string, nowSeconds: number, say: (text: string) => Promise<void>, log: (event: string, fields: Record<string, string | number | boolean>) => void): Promise<SlackDirectResult> {
  const taken = await claimOrAnswer(store, partition, eventId, nowSeconds, log);
  if ("result" in taken) return taken.result;
  await sayFailureOnce(store, partition, eventId, nowSeconds, say, log);
  await store.delete({ key: taken.claimed.key }).catch((deleteError: unknown) => log("direct.claim_release_failed", { eventId, ...failureFields(deleteError) }));
  return { kind: "ignored", reason: "company_check_failed" };
}

/** One direct message: the company's workspace, the person, then the broker's core. Never throws what Slack should not retry; a failure before the message was taken is `failed`, and the claim is given back. */
export async function answerDirectMessage(deps: SlackDirectDependencies, message: SlackDirectMessage, log: (event: string, fields: Record<string, string | number | boolean>) => void): Promise<SlackDirectResult> {
  if (deps.workspaces === undefined || deps.direct === undefined) return { kind: "ignored", reason: "direct_messages_not_handled" };
  const { direct } = deps;
  const workspaces = deps.workspaces;
  let companyId: string;
  let partition: string;
  let token: string;
  // The event's one partition (its claim and, beside it, the failure-reply marker): the only key family the ingress role may write.
  try { companyId = await workspaces.requireCompany(message.teamId); partition = orgScoped(OrgIdSchema.parse(companyId), `CHANNEL_CLAIM#slack/DIRECT_EVENT#${message.eventId}`); } catch (error) { log("direct.workspace_check_failed", failureFields(error)); return { kind: "ignored", reason: "workspace_not_connected" }; }
  try { token = await slackWorkspaceToken(workspaces, message.teamId); } catch (error) { log("direct.token_read_failed", failureFields(error)); return { kind: "ignored", reason: "workspace_token_missing" }; }
  const nowSeconds = Math.floor((deps.now ?? Date.now)() / 1_000);
  const thread = message.threadTs !== undefined && message.threadTs !== message.messageTs ? { threadTs: message.threadTs } : {};
  const say = async (text: string): Promise<void> => {
    try { await direct.post({ channel: message.channelId, ...thread, text }); } catch (error) { log("direct.words_failed", failureFields(error)); }
  };
  return await slackRequestWorkspace.run({ teamId: message.teamId, companyId, token }, async (): Promise<SlackDirectResult> => {
    let person: Awaited<ReturnType<typeof slackCompanyPerson>>;
    try { person = await slackCompanyPerson(deps, message.teamId, message.userId, message.userTeamId); } catch (error) { log("direct.company_check_failed", { eventId: message.eventId, ...failureFields(error) }); return await companyCheckFailed(workspaces.store, partition, message.eventId, nowSeconds, say, log); }
    // Nothing is looked up for, or said to, a person of another workspace.
    if (person.kind === "outsider") return { kind: "ignored", reason: "external_organization_user" };
    const taken = await claimOrAnswer(workspaces.store, partition, message.eventId, nowSeconds, log);
    if ("result" in taken) return taken.result;
    const { claimed } = taken;
    if (person.kind !== "linked") {
      // Words, never silence: the link to sign in when one can be given, else the plain sentence.
      let notice: string | undefined;
      try { notice = await slackLinkNotice(deps, message.teamId, message.userId); } catch (error) { log("direct.link_notice_failed", { eventId: message.eventId, ...failureFields(error) }); notice = undefined; }
      await say(notice === undefined ? DIRECT_UNKNOWN_WORDS : `I don't know yet which Rovara person you are, so I haven't passed that on. ${notice}`);
      await markDone(workspaces.store, claimed, message.eventId, nowSeconds, log);
      log("direct.unmapped_answered", { eventId: message.eventId });
      return { kind: "handled" };
    }
    let answer: SlackDirectAnswer;
    try { answer = await direct.handOff(message); } catch (error) {
      // The broker did not take it: the claim goes back so Slack's retry is handled as new.
      await workspaces.store.delete({ key: claimed.key }).catch((deleteError: unknown) => log("direct.claim_release_failed", { eventId: message.eventId, ...failureFields(deleteError) }));
      log("direct.hand_off_failed", { eventId: message.eventId, ...failureFields(error) });
      // The message was not taken: say so once for the event (Slack's retries are handled as new and never repeat it).
      await sayFailureOnce(workspaces.store, partition, message.eventId, nowSeconds, say, log);
      return { kind: "failed" };
    }
    await markDone(workspaces.store, claimed, message.eventId, nowSeconds, log);
    const words = wordsOf(answer);
    if (words !== undefined) await say(words);
    log("direct.handed_off", { eventId: message.eventId, outcome: answer.outcome });
    return { kind: "handled" };
  });
}
