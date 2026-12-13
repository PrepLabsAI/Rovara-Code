// S1: the hosted press side of the task action registry. A card in a core task's thread carries buttons named `rovara_task:<action>`; this is what the interactivity Lambda does with a press, AFTER it verified Slack's signature and that the
// clicking account is a linked member of the workspace's company (`slack-interactivity.ts`, `slack-action-classes.ts`: the prefix is the member class, fine-grained rights are Code's). It decides NOTHING:
//   - a button that needs no form is a request to the core at once (`core-task-action`, in process on the broker side); the core judges it for whoever pressed (the linked person, who they are to the task, what is offered now, the
//     revision and digest the card named, the confirm digest) and the answer here is only words: done (the card gets one line, "Done in Slack: ..."), already done, or a REFUSAL, shown ONLY to the presser (ephemeral), never in the channel;
//   - a button that opens a form (its value says so: layout only) opens a loading view at once (a trigger is good for seconds), asks the core to DESCRIBE the move for the presser first (a refusal instead of a form, so a public card leaks
//     no finding text, close preview or money to someone who may not act), then shows the form the core's spec describes, with the confirm above its fields when the move has one;
//   - a submitted form is described again with what was entered: when the move now needs its confirm, the form is shown again with the confirm and what was typed (the digest of what it showed rides in the form); a submit that carries
//     the matching digest is the press. The core refuses a missing or wrong digest before any write, whatever this file does.
// Nothing here compares a message or checks a role. The Stop button of an older card (`agentx_workflow_stop`) is taken here only for a task the core owns (the old path refuses a core task); a task of the old workflow keeps its old path.
import { WORKFLOW_STOP_ACTION, ACTION_WORDS, SLACK_CHANNEL, SlackThreadSchema, SlackUserIdSchema, TaskActionValueSchema, taskActionOfButtonId, type ActionOffer, type ActionResult, type ActionValues, type TaskActionId } from "@agentx/contracts";
import {
  TASK_ACTION_EXPIRED_WORDS, TASK_ACTION_FORM, TASK_ACTION_MAYBE_TAKEN_WORDS, TASK_ACTION_REPLAYED_WORDS, TASK_ACTION_UNCONFIRMED_WORDS, escapeText, loadingTaskModal, messageTaskModal, taskActionDoneLine, taskActionModal, taskActionRefusalWords, taskFormContextOf, valuesOfSubmission, type TaskFormContext,
} from "../plugins/channel/slack/index.js";
import type { TaskActionAnswer, TaskActionInput } from "../core-host/task-action-routes.js";
import type { SlackActionHandler, SlackBlockAction } from "./slack-interactivity.js";
import { slackWebFetch } from "./slack-web.js";
import { isCoreTask } from "./engine-boundary.js";
import { answeredOrThrow, slackCompanyIdentity, slackLinkNotice, slackRequestWorkspace, type SlackCompanyDependencies } from "./slack-person.js";
import { slackWorkspaceToken } from "./slack-workspace-tokens.js";
import { SlackWorkspaceRefused } from "./slack-workspace-binding.js";
import { sendSlackEdit, sendSlackPost } from "../core/notifier/sender.js";

/** What the press asks of the broker: the same shape the core takes, plus the answer's `notLinked` (the account is linked to nobody). */
export type TaskActionAsk = (press: TaskActionInput, timeoutMs: number) => Promise<TaskActionAnswer | { notLinked: true }>;

export interface TaskActionPressDeps {
  ask: TaskActionAsk;
  /** Whether the core owns this task (an older card's Stop button is taken here only then). */
  isCoreTask(taskId: string): Promise<boolean>;
  /** Opens a view for a press's trigger; answers the view's id (to update it once the core has described the move). */
  openView(triggerId: string, view: Record<string, unknown>, timeoutMs?: number): Promise<string | undefined>;
  updateView(viewId: string, view: Record<string, unknown>): Promise<void>;
  /** Says something to the presser only (Slack's response_url), with the buttons of what they may do next when there are any. */
  respondEphemeral(responseUrl: string, text: string, blocks?: unknown[]): Promise<void>;
  /** Replaces the card's message in place (Slack's `chat.update`, with the company's own token). */
  update(input: { channel: string; ts: string; text: string; blocks: unknown[] }): Promise<void>;
  /** Says something in the task's thread, for everyone (Slack's `chat.postMessage` with the company's own token). Best effort: a post that fails changes nothing about the move. */
  post?(input: { channel: string; threadTs: string; text: string }): Promise<void>;
  /** The notice an unlinked account is shown (its link instructions); absent: the plain words. */
  linkNotice?(thread: SlackBlockAction["thread"], userId: string): Promise<string | undefined>;
  /**
   * Hands a press that opens no form to this Lambda's own asynchronous half, so Slack has its answer at once and the core gets a longer wait (`handleHandedOff`). Absent, or a hand-over that failed: the press is taken while Slack waits.
   * Only the press is handed over; who pressed was checked first, and the core judges it again.
   */
  handOff?: ((action: SlackBlockAction) => Promise<void>) | undefined;
  now?: () => number;
  log?: (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void;
}

const SECTION_MAX = 3_000;
/** Slack lets a view open for three seconds after a press; the core gets most of them. */
const TRIGGER_MS = 2_700;
/** What a describe or a form's first look says when the core did not answer: nothing was written, so pressing again is true advice. A PERFORM that did not answer says `TASK_ACTION_UNCONFIRMED_WORDS` instead (it may have been taken). */
const NOT_TAKEN_WORDS = "I couldn't take that. Press the button again.";
const errorName = (error: unknown): string => (error instanceof Error ? error.name : "unknown");
/** The wait a press gets while Slack waits for its answer (three seconds), and in the asynchronous half, inside the ingress Lambda's own ten. */
const INLINE_ASK_MS = 2_800;
const HANDED_OFF_ASK_MS = 6_000;
const HANDED_OFF_DEADLINE_MS = 8_800;
/** Kept back from the deadline to tell the presser, and the least a second look at the core is worth. */
const TELL_RESERVE_MS = 1_500;
const MIN_SECOND_LOOK_MS = 800;
/** An abort or a timeout says the core was slow, not that it did nothing: it may have finished. */
const waitedOut = (error: unknown): boolean => error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
/** Refusals that a press repeated a moment after an unanswered one most likely owes to that first press having been taken. */
const MAYBE_TAKEN_REASONS: ReadonlySet<string> = new Set(["not_offered", "stale", "busy", "closed"]);

/** One Slack press, handed to this Lambda's own asynchronous half after Slack has its answer (the same way a Quick or Full start is). */
export interface HandedOffTaskAction { source: "agentx.slack-interactivity"; action: "take-task-action"; press: SlackBlockAction }

export function isHandedOffTaskAction(event: unknown): event is HandedOffTaskAction {
  if (!event || typeof event !== "object") return false;
  const value = event as Record<string, unknown>;
  if (value.source !== "agentx.slack-interactivity" || value.action !== "take-task-action" || value.requestContext !== undefined) return false;
  const press = value.press as Record<string, unknown> | null | undefined;
  return typeof press === "object" && press !== null && SlackThreadSchema.safeParse(press.thread).success && SlackUserIdSchema.safeParse(press.userId).success
    && typeof press.actionId === "string" && typeof press.value === "string" && typeof press.userTeamId === "string" && typeof press.workspaceTeamId === "string"
    && typeof press.messageTs === "string" && typeof press.messageText === "string" && typeof press.requestStartedAt === "number"
    && typeof press.responseUrl === "string" && press.responseUrl.startsWith("https://hooks.slack.com/") && typeof press.triggerId === "string";
}

/**
 * The ack, first. A press of a button that opens no form (Approve, Stop, Retry, ...) is handed on the moment Slack's signature is verified: before the workspace, the company and the person are looked up (those reads were ~0.7 s on
 * a cold Lambda and ~1.3 s on a warm one, which with the cold start itself is over Slack's three seconds: the warning sign next to the buttons). Nothing is decided by this: the asynchronous half looks the person up exactly as
 * the first look did (`runHandedOffTaskAction`: linked in the workspace's company, told how to link when not), and the core judges the press again. A press that opens a form, an older card's Stop button, a malformed press and
 * a hand-over that failed all stay with the first look. Answers true when the press was handed on (Slack is then answered with an empty 200).
 */
export function earlyTaskHandOff(input: { handOff: (action: SlackBlockAction) => Promise<void>; log: NonNullable<TaskActionPressDeps["log"]> }): (rawBody: string, parse: EarlyParse) => Promise<boolean> {
  return async (rawBody, parse) => {
    const action = earlyPressOf(rawBody, parse);
    if (action === undefined) return false;
    try { await input.handOff(action); } catch (error) { input.log("task_action.hand_off_failed", { errorName: errorName(error), early: true }); return false; }
    input.log("interaction.handed_off", { actionId: action.actionId.slice(0, 64), early: true });
    return true;
  };
}

type EarlyParse = (payload: Record<string, unknown>) => { actions: SlackBlockAction[] } | { reason: string };

/**
 * The one press an interactivity body holds when it is a press `earlyTaskHandOff` takes: one task button of the registry that opens no form, from the thread's own workspace; undefined for anything else. Shared by the first look's
 * hand-over and by the copy of an acknowledged press (slack-ack-presses.ts), which runs the same press with the same checks.
 */
export function earlyPressOf(rawBody: string, parse: EarlyParse): SlackBlockAction | undefined {
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || (parsed as Record<string, unknown>).type !== "block_actions") return undefined;
    payload = parsed as Record<string, unknown>;
  } catch { return undefined; }
  const parsed = parse(payload);
  if ("reason" in parsed || parsed.actions.length !== 1) return undefined;
  const action = parsed.actions[0]!;
  const pressed = taskActionOfButtonId(action.actionId) === undefined ? undefined : pressedOf(action);
  if (pressed === undefined || pressed.dialog) return undefined;
  // A press from another workspace is answered by the first look, in its own words.
  if (action.userTeamId !== action.thread.teamId || (action.workspaceTeamId !== "" && action.workspaceTeamId !== action.thread.teamId)) return undefined;
  return action;
}

/**
 * The asynchronous half of a handed-on press: the person is checked again (linked in the workspace's company), then the press runs with the longer wait, answering the presser privately through its response URL. Never throws: a press that
 * could not be taken says Rovara is still confirming (the person must not press again), because nothing is known about it.
 */
export async function runHandedOffTaskAction(input: {
  press: SlackBlockAction; company: SlackCompanyDependencies; handler: { handleHandedOff(action: SlackBlockAction): Promise<void> } | undefined;
  log: NonNullable<TaskActionPressDeps["log"]>;
}): Promise<void> {
  const { press, company, handler, log } = input;
  try {
    if (company.workspaces === undefined || handler === undefined) return;
    const team = press.workspaceTeamId === "" ? press.thread.teamId : press.workspaceTeamId;
    const person = answeredOrThrow(await slackCompanyIdentity(company, team, press.userId, press.userTeamId));
    if (person.answer !== "linked") {
      // The press was handed on before the person was looked up (`earlyTaskHandOff`), so the answer the first look would have given is given here: an account not linked yet is told how, an outsider is told nothing.
      if (person.answer === "needs_confirm" || person.answer === "not_member") await respondEphemeralBlocks(press.responseUrl, (await slackLinkNotice(company, team, press.userId).catch(() => undefined)) ?? taskActionRefusalWords("not_linked")).catch(() => undefined);
      return;
    }
    const token = await slackWorkspaceToken(company.workspaces, team);
    await slackRequestWorkspace.run({ teamId: team, companyId: person.companyId, token }, () => handler.handleHandedOff(press));
  } catch (error) {
    log("interaction.failed", { actionId: press.actionId.slice(0, 64), errorName: errorName(error), handedOff: true });
    // A workspace that is no company's (never bound, or disconnected) is refused for good, and the first look said nothing to it: nothing was taken, so "still confirming" would be untrue.
    if (error instanceof SlackWorkspaceRefused) return;
    await respondEphemeralBlocks(press.responseUrl, TASK_ACTION_UNCONFIRMED_WORDS).catch(() => undefined);
  }
}

/**
 * A Stop names no revision (its card never goes stale, `stopWhen`), so the card alone would make every later Stop on it a repeat of the first, which the engine answers as replayed and stops nothing (a task stopped while nothing ran, then
 * started again). Its press keeps Slack's click time: a second click is a second stop, which is harmless. Every retry of ONE click (the second look, Lambda's own retry, the inline fallback) carries the same click time, so it stays one request.
 */
const neverStale = (pressed: Pick<Pressed, "id" | "revision" | "digest">): boolean => pressed.id === "task.stop";

/**
 * What makes a button press THIS press: the card, the button, the person and what the card named (revision and digest). Not the click's time, so a second click on the same card (pressed again while the first is still being taken,
 * or told to press again by an older release) is the same request as the first and the engine answers it once.
 */
export const pressKeyOf = (action: Pick<SlackBlockAction, "messageTs" | "actionId" | "userId" | "actionTs">, pressed: Pick<Pressed, "id" | "revision" | "digest">): string =>
  `button:${action.messageTs}:${action.actionId}:${action.userId}:${String(pressed.revision)}:${pressed.digest ?? ""}${neverStale(pressed) ? `:${action.actionTs ?? ""}` : ""}`;

interface Pressed { id: TaskActionId; taskId: string; revision: number; digest?: string | undefined; dialog: boolean }

/** The action a button names and what it was shown, from its id and value; undefined for a button this release does not know (answered as expired). */
export function pressedOf(action: Pick<SlackBlockAction, "actionId" | "value">): Pressed | undefined {
  if (action.actionId === WORKFLOW_STOP_ACTION) {
    // The Stop button of the card a request that started on its own was given: its value is the task alone; a stop is the same whatever step runs.
    try {
      const taskId = (JSON.parse(action.value) as { taskId?: unknown }).taskId;
      return typeof taskId === "string" && /^[0-9a-f-]{36}$/u.test(taskId) ? { id: "task.stop", taskId, revision: 0, dialog: false } : undefined;
    } catch { return undefined; }
  }
  const id = taskActionOfButtonId(action.actionId);
  if (id === undefined) return undefined;
  try {
    const value = TaskActionValueSchema.parse(JSON.parse(action.value));
    return { id, taskId: value.t, revision: value.r, digest: value.d, dialog: value.n === 1 };
  } catch { return undefined; }
}

const presserOf = (action: SlackBlockAction) => ({
  conversation: { channel: SLACK_CHANNEL, tenant: action.thread.teamId, space: action.thread.channelId, thread: action.thread.threadTs },
  actor: { channel: SLACK_CHANNEL, tenant: action.userTeamId, userId: action.userId },
});

/** The card once the move was taken: its own words, no buttons, one line that says what was done. */
function decidedCard(text: string, done: string): { text: string; blocks: unknown[] } {
  const body = [...text].slice(0, SECTION_MAX).join("");
  return { text: `${body}\n${done}`, blocks: [{ type: "section", text: { type: "mrkdwn", text: body === "" ? escapeText(done) : body } }, { type: "context", elements: [{ type: "mrkdwn", text: escapeText(done) }] }] };
}

/** The ephemeral buttons of what the person may do next (the People view offers taking over): each is a button of the same registry, judged again at its press. */
function nextBlocks(next: readonly ActionOffer[], taskId: string, said: string): unknown[] {
  const elements = next.slice(0, 5).map((offer) => ({
    type: "button", action_id: `rovara_task:${offer.id}`, text: { type: "plain_text", text: offer.label.slice(0, 70) },
    value: JSON.stringify({ t: taskId, r: offer.binding.revision, ...(offer.binding.digest === undefined ? {} : { d: offer.binding.digest }), ...(offer.needsDialog ? { n: 1 } : {}) }),
  }));
  return [{ type: "section", text: { type: "mrkdwn", text: escapeText(said).slice(0, SECTION_MAX) } }, ...(elements.length === 0 ? [] : [{ type: "actions", elements }])];
}

export function taskActionPressHandler(deps: TaskActionPressDeps): SlackActionHandler & { claims(action: SlackBlockAction): Promise<boolean>; handleHandedOff(action: SlackBlockAction): Promise<void> } {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const tell = async (responseUrl: string, text: string, blocks?: unknown[]): Promise<void> => {
    try { await deps.respondEphemeral(responseUrl, text, blocks); } catch (error) { log("task_action.respond_failed", { errorName: errorName(error) }); }
  };
  const remaining = (action: SlackBlockAction): number => Math.max(500, TRIGGER_MS - (now() - action.requestStartedAt));

  /** The task's thread says who approved and what happens next (nothing when this deployment has no way to post). */
  const approvedPost = (action: SlackBlockAction): Promise<unknown> | undefined => approvedByPost(deps, { channel: action.thread.channelId, threadTs: action.thread.threadTs, userId: action.userId });

  /** What a result becomes: the card's line, or private words. Never anything in the channel for a refusal. */
  async function settle(action: SlackBlockAction, id: TaskActionId, taskId: string, result: ActionResult | { notLinked: true }, afterUnknown = false): Promise<void> {
    if ("notLinked" in result) { await tell(action.responseUrl, (await deps.linkNotice?.(action.thread, action.userId).catch(() => undefined)) ?? taskActionRefusalWords("not_linked")); return; }
    // The first look at this press never answered, so "not offered" or "out of date" may be the press itself having been taken: say that, never "the task moved on" as if it were someone else's doing.
    if (result.status === "refused") { await tell(action.responseUrl, afterUnknown && result.writes === "none" && MAYBE_TAKEN_REASONS.has(result.reason) ? TASK_ACTION_MAYBE_TAKEN_WORDS : (result.said ?? taskActionRefusalWords(result.reason, result.writes, id))); return; }
    if (result.status === "replayed") { await tell(action.responseUrl, TASK_ACTION_REPLAYED_WORDS); return; }
    if (result.said !== undefined) { const next = result.status === "done" ? result.next : undefined; await tell(action.responseUrl, result.said, next === undefined ? undefined : nextBlocks(next, taskId, result.said)); return; }
    const decided = { channel: action.thread.channelId, ts: action.messageTs, ...decidedCard(action.messageText, taskActionDoneLine(id)) };
    await Promise.all([
      sendSlackEdit(deps, decided).catch((error: unknown) => log("task_action.card_update_failed", { errorName: errorName(error) })),
      // The task's thread says who approved and what happens next (the presser got nothing but a card line before, and, when the core was slow, a warning that said "still confirming").
      id === "plan.approve" && result.status === "started" ? approvedPost(action) : undefined,
    ]);
  }

  /** The press as a button, for the person to press again when the core wants a form the card did not say it needed and the trigger of the first press is gone (the new button carries one). */
  async function offerForm(action: SlackBlockAction, pressed: Pressed): Promise<void> {
    const label = ACTION_WORDS[pressed.id].label;
    const said = "That needs one more step first. Press this button to open it.";
    const value = JSON.stringify({ t: pressed.taskId, r: pressed.revision, ...(pressed.digest === undefined ? {} : { d: pressed.digest }), n: 1 });
    await tell(action.responseUrl, said, [{ type: "section", text: { type: "mrkdwn", text: escapeText(said) } }, { type: "actions", elements: [{ type: "button", action_id: `rovara_task:${pressed.id}`, text: { type: "plain_text", text: label.slice(0, 70) }, value }] }]);
  }

  /**
   * Asks the core to make the move. Nothing here knows whether a slow or failed call was taken, so then the person is NEVER told to press again: the same press is asked once more when time allows (the same request key, so the engine takes
   * it at most once), else they are told Rovara is still confirming (and the task's own thread update says it once it is known). Undefined: the person was told.
   */
  async function askPress(action: SlackBlockAction, press: TaskActionInput, handedOff: boolean): Promise<{ answer: Awaited<ReturnType<TaskActionAsk>>; afterUnknown: boolean } | undefined> {
    // The deadline is the Lambda's: it counts from this invocation's own start (`takenAt`, set for a press the entry acknowledged, whose copy loaded the ingress and looked the person up first), never from `requestStartedAt` (the ack, earlier
    // by however long the asynchronous invoke waited, which the Lambda's ten seconds did not count). A press handed on by the first look has no `takenAt` and counts from here, as before.
    const startedAt = action.takenAt ?? now();
    const left = (): number => HANDED_OFF_DEADLINE_MS - TELL_RESERVE_MS - (now() - startedAt);
    try {
      return { answer: await deps.ask(press, handedOff ? Math.min(HANDED_OFF_ASK_MS, Math.max(MIN_SECOND_LOOK_MS, left())) : INLINE_ASK_MS), afterUnknown: false };
    } catch (error) {
      log("task_action.outcome_unknown", { errorName: errorName(error), handedOff });
      const timeLeft = left();
      // A core that was waited out is busy, not gone, and asking again at once only adds to it; a call that failed outright is asked once more, when there is time.
      if (!handedOff || waitedOut(error) || timeLeft < MIN_SECOND_LOOK_MS) { await tell(action.responseUrl, TASK_ACTION_UNCONFIRMED_WORDS); return undefined; }
      try { return { answer: await deps.ask(press, timeLeft), afterUnknown: true }; } catch (again) {
        log("task_action.outcome_unknown", { errorName: errorName(again), handedOff, second: true });
        await tell(action.responseUrl, TASK_ACTION_UNCONFIRMED_WORDS);
        return undefined;
      }
    }
  }

  /** The press is the move. */
  async function direct(action: SlackBlockAction, pressed: Pressed, handedOff: boolean): Promise<void> {
    const asked = await askPress(action, {
      mode: "perform", actionId: pressed.id, taskId: pressed.taskId, binding: { revision: pressed.revision, ...(pressed.digest === undefined ? {} : { digest: pressed.digest }) },
      requestKey: pressKeyOf(action, pressed), ...presserOf(action),
    }, handedOff);
    if (asked === undefined) return;
    const { answer, afterUnknown } = asked;
    if ("notLinked" in answer) { await settle(action, pressed.id, pressed.taskId, answer, afterUnknown); return; }
    if (answer.mode !== "perform") { await tell(action.responseUrl, TASK_ACTION_UNCONFIRMED_WORDS); return; }
    // The core wants a form or a confirm the card did not say it needed (the press is described, not made). While the trigger lives the form opens; once it is gone (the press was handed on) the person gets a button that opens it.
    if (answer.result.status === "refused" && answer.result.reason === "needs_input") {
      if (action.triggerId !== "" && now() - action.requestStartedAt < TRIGGER_MS - 500) { await dialog(action, pressed); return; }
      if (handedOff) { await offerForm(action, pressed); return; }
    }
    log("task_action.answered", { action: pressed.id, status: answer.result.status, handedOff, ...(answer.result.status === "refused" ? { reason: answer.result.reason, writes: answer.result.writes } : {}) });
    await settle(action, pressed.id, pressed.taskId, answer.result, afterUnknown);
  }

  async function dialog(action: SlackBlockAction, pressed: Pressed): Promise<void> {
    const label = ACTION_WORDS[pressed.id].label;
    let viewId: string | undefined;
    try { viewId = await deps.openView(action.triggerId, loadingTaskModal(label), remaining(action)); } catch (error) {
      log("task_action.open_failed", { errorName: errorName(error) });
      await tell(action.responseUrl, TASK_ACTION_EXPIRED_WORDS);
      return;
    }
    const show = async (view: Record<string, unknown>): Promise<void> => { if (viewId !== undefined) await deps.updateView(viewId, view).catch((error: unknown) => log("task_action.update_failed", { errorName: errorName(error) })); };
    let answer: TaskActionAnswer | { notLinked: true };
    try {
      answer = await deps.ask({ mode: "describe", actionId: pressed.id, taskId: pressed.taskId, binding: { revision: pressed.revision, ...(pressed.digest === undefined ? {} : { digest: pressed.digest }) }, ...presserOf(action) }, 2_800);
    } catch (error) {
      log("task_action.describe_failed", { errorName: errorName(error) });
      await show(messageTaskModal(label, NOT_TAKEN_WORDS));
      return;
    }
    if ("notLinked" in answer) { await show(messageTaskModal(label, (await deps.linkNotice?.(action.thread, action.userId).catch(() => undefined)) ?? taskActionRefusalWords("not_linked"))); return; }
    if (answer.mode !== "describe") { await show(messageTaskModal(label, NOT_TAKEN_WORDS)); return; }
    const description = answer.description;
    // A refusal is answered INSTEAD of a form: someone who may not act sees no finding, no close preview, no figure.
    if (description.status === "refused") { await show(messageTaskModal(label, description.said ?? taskActionRefusalWords(description.reason, "none", pressed.id))); return; }
    const context: TaskFormContext = {
      a: pressed.id, t: pressed.taskId, r: pressed.revision, ...(pressed.digest === undefined ? {} : { d: pressed.digest }), ...(description.confirmDigest === undefined ? {} : { c: description.confirmDigest }),
      s: action.thread.teamId, h: action.thread.channelId, ts: action.thread.threadTs, u: action.userId, w: action.userTeamId, m: action.messageTs, x: action.messageText,
    };
    await show(taskActionModal({ label: description.label, title: description.title, spec: description.spec, confirm: description.confirm, context }));
  }

  return {
    matches: (actionId) => taskActionOfButtonId(actionId) !== undefined,
    async claims(action) {
      if (taskActionOfButtonId(action.actionId) !== undefined) return true;
      if (action.actionId !== WORKFLOW_STOP_ACTION) return false;
      const pressed = pressedOf(action);
      // A stamp that cannot be read is claimed too: the older path would refuse a core task with "Only the task owner can stop this task", which is not true; `handle` says the real reason.
      return pressed !== undefined && await deps.isCoreTask(pressed.taskId).catch(() => true);
    },
    handle: (action) => take(action, false),
    handleHandedOff: (action) => take(action, true),
  };

  /** One press, checked as ever; then a form is opened while Slack waits, and any other press is handed on (or, with nowhere to hand it, taken at once). */
  async function take(action: SlackBlockAction, handedOff: boolean): Promise<void> {
    const pressed = pressedOf(action);
    if (pressed === undefined) { await tell(action.responseUrl, TASK_ACTION_EXPIRED_WORDS); return; }
    // The person's own workspace is the thread's (a guest from a shared channel, or a click through another workspace, gets nothing); the core checks it again.
    if (action.userTeamId !== action.thread.teamId || (action.workspaceTeamId !== "" && action.workspaceTeamId !== action.thread.teamId)) { log("task_action.other_workspace", {}); await tell(action.responseUrl, taskActionRefusalWords("not_found")); return; }
    // An older Stop card whose task's engine could not be read: nothing was done, and the person is told so (a stable reason), not that they are not the owner.
    if (action.actionId === WORKFLOW_STOP_ACTION && !(await deps.isCoreTask(pressed.taskId).catch(() => false))) { await tell(action.responseUrl, taskActionRefusalWords("unavailable")); return; }
    if (!handedOff && pressed.dialog && action.triggerId !== "") { await dialog(action, pressed); return; }
    if (!handedOff && deps.handOff !== undefined) {
      try { await deps.handOff(action); log("interaction.handed_off", { actionId: action.actionId.slice(0, 64) }); return; } catch (error) { log("task_action.hand_off_failed", { errorName: errorName(error) }); }
    }
    await direct(action, pressed, handedOff);
  }
}

/** What a form submission is judged as: the form's own context, the person who sent it, what was entered, and who the core is told is pressing. */
interface Submitted { context: TaskFormContext; label: string; values: ActionValues; presser: ReturnType<typeof presserOf2>; binding: { revision: number; digest?: string } }
const presserOf2 = (context: TaskFormContext) => ({ conversation: { channel: SLACK_CHANNEL, tenant: context.s, space: context.h, thread: context.ts }, actor: { channel: SLACK_CHANNEL, tenant: context.w, userId: context.u } });
type View = Record<string, unknown>;
const refusedView = (label: string, text: string): View => ({ response_action: "update", view: messageTaskModal(label, text) });

/** The form shown again: with the confirm (and what was typed), and a note above it. */
function formAgain(sent: Submitted, note: string, shown: { title?: string | undefined; confirmDigest?: string | undefined; confirm?: Parameters<typeof taskActionModal>[0]["confirm"]; spec?: Parameters<typeof taskActionModal>[0]["spec"] }): View {
  return { response_action: "update", view: taskActionModal({ label: sent.label, title: shown.title, spec: shown.spec ?? { fields: [] }, confirm: shown.confirm, context: { ...sent.context, ...(shown.confirmDigest === undefined ? {} : { c: shown.confirmDigest }) }, values: sent.values, note }) };
}

/** What the core would show for what was entered (a move that needs its confirm now shows it first), then the move itself when the confirm that was shown is the one carried. */
async function submitForm(deps: TaskActionPressDeps, sent: Submitted, viewId: string): Promise<View> {
  const { context } = sent;
  const described = await deps.ask({ mode: "describe", actionId: context.a, taskId: context.t, binding: sent.binding, values: sent.values, ...sent.presser }, 2_000);
  if ("notLinked" in described) return refusedView(sent.label, taskActionRefusalWords("not_linked"));
  if (described.mode !== "describe") return refusedView(sent.label, NOT_TAKEN_WORDS);
  const description = described.description;
  if (description.status === "refused") return refusedView(sent.label, description.said ?? taskActionRefusalWords(description.reason, "none", context.a));
  if (description.confirm !== undefined && description.confirmDigest !== context.c) return formAgain(sent, "Review this, then press the button again to go ahead.", description);
  const requestKey = `view:${viewId}:${context.a}:${String(context.r)}:${context.d ?? ""}`;
  // From here the move may be made: a call that fails or is waited out says nothing about it, so the person is never told to press again (the form is answered within Slack's three seconds, so it cannot wait longer).
  let done: Awaited<ReturnType<TaskActionAsk>>;
  try {
    done = await deps.ask({ mode: "perform", actionId: context.a, taskId: context.t, binding: sent.binding, values: sent.values, ...(context.c === undefined ? {} : { confirmDigest: context.c }), requestKey, ...sent.presser }, 2_600);
  } catch (error) {
    (deps.log ?? (() => undefined))("task_action.outcome_unknown", { errorName: errorName(error), handedOff: false, form: true });
    return refusedView(sent.label, TASK_ACTION_UNCONFIRMED_WORDS);
  }
  if ("notLinked" in done) return refusedView(sent.label, taskActionRefusalWords("not_linked"));
  if (done.mode !== "perform") return refusedView(sent.label, TASK_ACTION_UNCONFIRMED_WORDS);
  return await settleSubmitted(deps, sent, done.result, { ...description, confirmDigest: context.c });
}

/** UX lane I: every way of approving a plan says the same thing in the thread: "Approved by <name>, building now." (a button press, and a form's submission after its box or its confirm). Nothing when this deployment has no way to post. */
function approvedByPost(deps: Pick<TaskActionPressDeps, "post" | "log">, where: { channel: string; threadTs: string; userId: string }): Promise<unknown> | undefined {
  return deps.post === undefined ? undefined : sendSlackPost({ post: deps.post }, { channel: where.channel, threadTs: where.threadTs, text: `Approved by <@${where.userId}>, building now.` }).catch((error: unknown) => (deps.log ?? (() => undefined))("task_action.thread_post_failed", { errorName: errorName(error) }));
}

/** What a performed submission becomes: the form closes (the card gets its one line), or it is shown again, or it says why not. */
async function settleSubmitted(deps: TaskActionPressDeps, sent: Submitted, result: ActionResult, shown: Parameters<typeof formAgain>[2]): Promise<View> {
  const { context } = sent;
  const log = deps.log ?? (() => undefined);
  log("task_action.answered", { action: context.a, status: result.status, ...(result.status === "refused" ? { reason: result.reason, writes: result.writes } : {}) });
  if (result.status === "refused") return result.reason === "needs_input" ? formAgain(sent, "Fill in what is needed, then press the button again.", shown) : refusedView(sent.label, taskActionRefusalWords(result.reason, result.writes, context.a));
  if (result.status === "replayed") return { response_action: "clear" };
  if (result.said !== undefined) return refusedView(sent.label, result.said);
  try { await sendSlackEdit(deps, { channel: context.h, ts: context.m, ...decidedCard(context.x ?? "", taskActionDoneLine(context.a)) }); } catch (error) { log("task_action.card_update_failed", { errorName: errorName(error) }); }
  if (context.a === "plan.approve" && result.status === "started") await approvedByPost(deps, { channel: context.h, threadTs: context.ts, userId: context.u });
  return { response_action: "clear" };
}

/**
 * The form's submission (`view_submission` of `TASK_ACTION_FORM`): undefined for any other form. The answer is Slack's own: the form closes, or is shown again (with the confirm, or a note). Only the person who opened the form, from the
 * workspace they opened it in, may send what is in it.
 */
export function taskActionSubmission(deps: TaskActionPressDeps): (payload: Record<string, unknown>) => Promise<Record<string, unknown> | undefined> {
  const log = deps.log ?? (() => undefined);
  const asRecord = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});
  return async (payload) => {
    const view = asRecord(payload.view);
    if (view.callback_id !== TASK_ACTION_FORM) return undefined;
    const context = taskFormContextOf(view);
    const user = asRecord(payload.user);
    if (context === undefined || user.id !== context.u || user.team_id !== context.w || context.s !== context.w) { log("task_action.form_refused", {}); return { response_action: "clear" }; }
    const sent: Submitted = { context, label: ACTION_WORDS[context.a].label, values: valuesOfSubmission(view), presser: presserOf2(context), binding: { revision: context.r, ...(context.d === undefined ? {} : { digest: context.d }) } };
    try {
      return await submitForm(deps, sent, typeof view.id === "string" ? view.id : "");
    } catch (error) {
      log("task_action.failed", { errorName: errorName(error) });
      return refusedView(sent.label, NOT_TAKEN_WORDS);
    }
  };
}

/**
 * The press side's seams over the interactivity Lambda's own parts: the broker invoke (the route of `slack-core-task-action.ts`), Slack's Web API with THIS company's token (`views.open` for the form, `views.update` once the core has
 * described the move, `chat.update` for the card), and the private answer. Company mode only (the caller passes nothing otherwise). Kept here, and called on one line, so the interactivity file's line numbers (the company inventory's reviewed sites) do not move.
 */
export function taskActionDepsFrom(input: {
  invokeBroker(event: Record<string, unknown>, timeoutMs: number): Promise<{ statusCode?: number | undefined; body?: string | undefined }>;
  api(method: "views.open" | "views.update" | "chat.update" | "chat.postMessage", body: unknown, timeoutMs?: number): Promise<unknown>;
  respondEphemeral(responseUrl: string, text: string, blocks?: unknown[]): Promise<void>;
  isCoreTask(taskId: string): Promise<boolean>;
  linkNotice?: TaskActionPressDeps["linkNotice"];
  handOff?: TaskActionPressDeps["handOff"];
  log: NonNullable<TaskActionPressDeps["log"]>;
}): TaskActionPressDeps {
  return {
    async ask(press, timeoutMs) {
      const answer = await input.invokeBroker({ source: "agentx.slack-ingress", action: "core-task-action", press }, timeoutMs);
      if (answer.statusCode !== 200) throw new Error("the broker did not take the press");
      const body = JSON.parse(answer.body ?? "") as { mode?: unknown; notLinked?: unknown } | null;
      if (body?.notLinked === true) return { notLinked: true };
      if (body?.mode === "describe" || body?.mode === "perform") return body as TaskActionAnswer;
      throw new Error("the broker's answer could not be read");
    },
    isCoreTask: (taskId) => input.isCoreTask(taskId),
    openView: async (triggerId, view, timeoutMs) => {
      const opened = await input.api("views.open", { trigger_id: triggerId, view }, timeoutMs) as { view?: { id?: unknown } } | undefined;
      return typeof opened?.view?.id === "string" ? opened.view.id : undefined;
    },
    updateView: async (viewId, view) => { await input.api("views.update", { view_id: viewId, view }); },
    respondEphemeral: (url, text, blocks) => input.respondEphemeral(url, text, blocks),
    update: async (update) => { await input.api("chat.update", update); },
    post: async (message) => { await input.api("chat.postMessage", { channel: message.channel, thread_ts: message.threadTs, text: message.text }); },
    ...(input.linkNotice === undefined ? {} : { linkNotice: input.linkNotice }),
    ...(input.handOff === undefined ? {} : { handOff: input.handOff }),
    log: input.log,
  };
}

/** Slack's Web API with the answer's body (`views.open` answers the view's id), for the form's two steps. Fails on a refusal as `slackApi` does. */
export async function slackApiResult(token: string, method: string, body: unknown, fetchImplementation: typeof fetch = fetch, timeoutMs = 2_000): Promise<unknown> {
  const response = await slackWebFetch(method, token, { body, signal: AbortSignal.timeout(timeoutMs), redirect: "error" }, fetchImplementation);
  const result = await response.json() as Record<string, unknown>;
  if (!response.ok || result["ok"] !== true) throw new Error(`Slack ${method} failed: ${typeof result["error"] === "string" ? result["error"] : `HTTP ${String(response.status)}`}`);
  return result;
}

/** A press's answer to the presser alone, with the buttons of what they may do next when there are any (Slack's response_url). */
export async function respondEphemeralBlocks(responseUrl: string, text: string, blocks?: unknown[], fetchImplementation: typeof fetch = fetch): Promise<void> {
  const response = await fetchImplementation(responseUrl, {
    method: "POST", signal: AbortSignal.timeout(2_000), redirect: "error", headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text, ...(blocks === undefined ? {} : { blocks }) }),
  });
  if (!response.ok) throw new Error(`Slack response_url failed: HTTP ${String(response.status)}`);
}

/** The registry's handler when it claims this press, else nothing (the older handlers take it). A claim that fails is no claim. */
export async function registryHandlerFor(handler: { claims(action: SlackBlockAction): Promise<boolean>; handle(action: SlackBlockAction): Promise<void> } | undefined, action: SlackBlockAction): Promise<{ matches: () => boolean; handle: (value: SlackBlockAction) => Promise<void> } | undefined> {
  if (handler === undefined || !(await handler.claims(action).catch(() => false))) return undefined;
  return { matches: () => true, handle: (value) => handler.handle(value) };
}

/** The registry's form submission and the plan card's own (`corePlan`, when the host has one) as one: the first that takes the form answers it; nothing when neither exists. */
export function firstSubmission<Plan>(registry: ((payload: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>) | undefined, plan: Plan | undefined, planSubmission: (plan: Plan) => (payload: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>): ((payload: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>) | undefined {
  const present = [registry, plan === undefined ? undefined : planSubmission(plan)].filter((handler): handler is NonNullable<typeof handler> => handler !== undefined);
  if (present.length === 0) return undefined;
  return async (payload) => {
    for (const handler of present) { const taken = await handler(payload); if (taken !== undefined) return taken; }
    return undefined;
  };
}

/**
 * The interactivity Lambda's registry press side, in company mode only (`enabled`): the handler and the form's submission over the broker invoke, Slack's Web API with THIS company's token, and the state table's engine stamp (an older card's
 * Stop button is taken only for a task the core owns). One line at the call site, so the interactivity file's reviewed sites do not move.
 */
export function awsTaskActionPress(input: {
  enabled: boolean;
  invokeBroker(event: Record<string, unknown>, timeoutMs: number): Promise<{ statusCode?: number | undefined; body?: string | undefined }>;
  token(): Promise<string>;
  /** The state table, whose engine stamp says whether the core owns a task (an older card's Stop button is taken only then). */
  stateTable: { documentClient: { send(command: unknown): Promise<unknown> }; tableName: string | undefined };
  handOff?: TaskActionPressDeps["handOff"];
  log: NonNullable<TaskActionPressDeps["log"]>;
}): { handler: ReturnType<typeof taskActionPressHandler>; submission: ReturnType<typeof taskActionSubmission>; early: ReturnType<typeof earlyTaskHandOff> | undefined } | undefined {
  if (!input.enabled) return undefined;
  const deps = taskActionDepsFrom({
    invokeBroker: (event, timeoutMs) => input.invokeBroker(event, timeoutMs), api: async (method, body, timeoutMs) => slackApiResult(await input.token(), method, body, fetch, timeoutMs),
    respondEphemeral: (url, text, blocks) => respondEphemeralBlocks(url, text, blocks), log: input.log, ...(input.handOff === undefined ? {} : { handOff: input.handOff }),
    isCoreTask: async (taskId) => input.stateTable.tableName !== undefined && await isCoreTask({ documentClient: input.stateTable.documentClient, tableName: input.stateTable.tableName }, taskId),
  });
  return { handler: taskActionPressHandler(deps), submission: taskActionSubmission(deps), early: input.handOff === undefined ? undefined : earlyTaskHandOff({ handOff: input.handOff, log: input.log }) };
}
