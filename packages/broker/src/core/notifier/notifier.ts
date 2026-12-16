// ONE-PLAN 1210 (PLAN.md 5.6): the ONE notifier. `notify(taskId)` reads the task's view once, and for each place that follows the task (a Slack thread, a Linear session, a person's web notices) asks `decideNotices` what it is
// owed and sends it through that place's sink. It replaces four text systems with one decision (the old ones keep running until each is moved onto this; see the lane's report).
//
// Rules this file keeps:
//   - At least once, made safe by stable keys: every notice has a key made from the task, the place and the view version, and a sink that can (Slack's message `key`, Linear's activity id) drops a repeat. A place's `Seen` is
//     written only after every notice for it went out, so a failed send is owed again at the next change.
//   - It never throws to the change that caused it, and no failure is silent: a failed send is a counted, logged `notifier.sink_failed`, and a text cut to fit is a counted `notifier.text_shortened` (P2).
//   - A task with no view (not readable now) says nothing and writes nothing.
//   - One place failing does not stop the others: a Linear outage never holds back the Slack thread.
import { channelEventId, type ChannelAdapter, type ConversationRef, type OrgId, type TaskView, type Tracker } from "@agentx/contracts";
import { createHash } from "node:crypto";
import { decideNotices, mergeAskKindOf, overrideIdsOf, seenOf, type Notice, type Seen, type TargetKind } from "./decide.js";
import type { RenderContext } from "./render.js";
import { sendChatEvent } from "./sender.js";
import type { WebNote, WebRole } from "./web-people.js";
import type { CompanyTelling, Told } from "./web-sink.js";
import type { TicketRef } from "../ticket-updates/origin.js";
import { isFinal } from "../ticket-updates/claims.js";
import { ticketStopIdOf } from "../ticket-updates/stop-notice.js";

/** A place that follows a task. `ref` is its stable name (the thread, the session, the person), the key its `Seen` is stored under. */
export type Binding =
  | { kind: "slack"; ref: string; conversation: ConversationRef; ctx?: RenderContext | undefined }
  /** CONNECTORS F2: a thread on ANY chat source's adapter (`conversation.channel` names it). It is worded, trimmed and sent exactly as a Slack thread is (`styleOf`); only the adapter differs. */
  | { kind: "chat"; ref: string; connector: string; conversation: ConversationRef; ctx?: RenderContext | undefined }
  | { kind: "linear"; ref: string; sessionId: string; ctx?: RenderContext | undefined }
  /** A person following the task on the web (`web-people.ts`): their inbox, the chat they chose and their email. `personId` is the id the queue's rows and the inbox use. */
  | { kind: "web"; ref: string; personId: string; sessionId: string; role: WebRole; ctx?: RenderContext | undefined }
  /** The ticket a task started from, written to in comment mode (the Linear sink): what the project's level, tracker and settings allow was decided when the binding was made (`follow-ticket.ts`). */
  | { kind: "ticket"; ref: string; ticket: TicketRef; tracker: Tracker; orgId: OrgId; project: string; ctx?: RenderContext | undefined };

/**
 * The render style of a place: the word `decideNotices`, the words table and the sinks know it by. A chat thread of any source is the `slack` style (the style is named after the first chat tool; the words are one table, `words.ts`),
 * so a new chat source gets Rovara's status words and layout with no change here. `linear` is the agent-session style, `ticket` the comment-on-a-ticket style (over the Tracker port, so any ticket source), `web` a person's notices.
 */
export const styleOf = (binding: Binding): TargetKind => (binding.kind === "chat" ? "slack" : binding.kind);

export interface Sink {
  /** Sends one notice to one binding. `eventId` is stable for the same notice, so a sink that can drops a repeat. Throws when the send failed. */
  send(binding: Binding, notice: Notice, meta: { eventId: string; taskId: string }): Promise<void>;
}

/** What a place's failed delivery keeps so it is retried with a growing wait and not for ever: the view version it failed for, how many times, and the earliest next try (ms). */
export interface Retry { version: number; attempts: number; nextAt: number }

export interface SeenStore {
  read(taskId: string, binding: Binding): Promise<Seen | undefined>;
  write(taskId: string, binding: Binding, seen: Seen): Promise<void>;
  /** The place's retry state, and its write (undefined clears it). Absent: a failed delivery is simply owed again at the next run, as before. */
  readRetry?(taskId: string, binding: Binding): Promise<Retry | undefined>;
  writeRetry?(taskId: string, binding: Binding, retry: Retry | undefined): Promise<void>;
  /** Takes one loud notice (by its key) for a place: true for the one run that may send it, false when another run took it already. Absent: no claim is made (one run at a time, as before). A failed send gives it back (`release`). */
  claim?(taskId: string, binding: Binding, noticeKey: string): Promise<boolean>;
  release?(taskId: string, binding: Binding, noticeKey: string): Promise<void>;
}

export interface NotifierPorts {
  /** The task's view for the notifier's own reader (the person-facing one: the task's owner), or undefined when it cannot be read now. */
  viewOf(taskId: string): Promise<TaskView | undefined>;
  bindings(taskId: string): Promise<Binding[]>;
  /** For a task that waits on a move needing a reason typed on the page (past the plan check, release of a hold): the one sentence a chat adds, with the page's link. Undefined: nothing to add. */
  pageWords?(taskId: string, view: TaskView): Promise<string | undefined>;
  /** The overrides recorded for a task (a plan approved anyway, a hold released): one line each, with a stable id. The chat says each once. */
  overrides?(taskId: string): Promise<Array<{ id: string; line: string }>>;
  /** The notes kept on a task for a person on the web: the asker's reminder to the admins, an admin's stop of the owner's task. Each is told once. */
  notes?(taskId: string): Promise<WebNote[]>;
  /**
   * What a message needs that only the host can read, asked once per place per run: for a chat message about a plan, where the plan can be read (the Slack Canvas made for it, or its page; `documentUrl`); for a ticket, its facts (the level, the task
   * log, the stop). Asked for a chat place only when a message is about to be sent. Throws when it could not be had now, so the notice is owed again (a Canvas attempt that cannot be repeated answers the page instead).
   */
  enrich?(view: TaskView, binding: Binding): Promise<Partial<RenderContext> | undefined>;
  /**
   * Whether a view that says a pull request is ready to merge would run ahead of what the code host shows for it now (the stored merge standing, or its "Rovara" Check on GitHub, not confirmed yet: `mergeNoticeHeld`). True: nobody is told this view yet, and the task is owed, so
   * the notices pass comes back for it. Absent, or a read that fails: nothing is held.
   */
  holdReady?(taskId: string, view: TaskView): Promise<boolean>;
  seen: SeenStore;
  sinks: Partial<Record<TargetKind, Sink>>;
  now: () => number;
  log: (event: string, fields: Record<string, unknown>) => void;
}

/**
 * `failed`: places whose delivery failed in this run. `owed`: places still owed something after this run (failed, or waiting out a backoff): whoever runs the notifier again later is to come back for them. `dropped`: places given up on
 * (the attempts ran out) and settled, so nothing is owed for them any more.
 */
export interface NotifyResult { sent: number; failed: number; skipped: number; owed?: number; dropped?: number }

/** How many failed runs for one view a place gets, and the wait before the next one (a minute, doubling, at most an hour): about three hours in all, then the notice is dropped and logged. */
export const RETRY_ATTEMPTS_MAX = 8;
export const retryWaitMs = (attempts: number): number => Math.min(60_000 * 2 ** (attempts - 1), 3_600_000);

const PERMANENT_SLACK_CODES: ReadonlySet<string> = new Set(["channel_not_found", "is_archived", "not_in_channel", "account_inactive", "invalid_auth", "token_revoked", "token_expired", "message_not_found", "thread_not_found", "cant_update_message", "restricted_action", "no_permission", "missing_scope"]);
/** A refusal that will not pass by itself: the tracker's own "no" (a deleted Linear session, a refused token), a 4xx answer other than "slow down", or the chat tool's code for an archived or gone channel. A fault that may pass is not one. */
export function isPermanentRefusal(error: unknown): boolean {
  if (isFinal(error)) return true;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && PERMANENT_SLACK_CODES.has(code);
}

/** Stable for the same notice (a retry makes the same id) and different for an edit of the same message (same key, new words), so a sink that drops repeats never drops the edit. */
const eventIdOf = (taskId: string, binding: Binding, notice: Notice): string => {
  // A chat post is the same message whatever its words became between two runs (its key names the task, state and version): its id leaves the words out, so a second run posting it is dropped as a repeat; an edit keeps them.
  const body = notice.target === "slack" ? (notice.mode === "post" ? null : notice.message) : notice.target === "linear" ? notice.activity : notice.target === "ticket" ? notice : notice.why === "company" ? notice.telling : notice.line;
  return `evt_${createHash("sha256").update(JSON.stringify(["notifier", taskId, binding.kind, binding.ref, notice.key, notice.mode, body]), "utf8").digest("base64url").slice(0, 32)}`;
};

/** What a run reads once for every place: the sentence for a move that needs the page, and the overrides recorded. */
interface Said { pageWords?: string | undefined; overrides: Array<{ id: string; line: string }>; notes: WebNote[] }

/** How many times one run re-reads the view after its sends and tells what moved meanwhile. Two is enough for any burst of changes; a later change is told by its own run. */
const FOLLOW_UPS = 2;

/** An admin follows only the wait on their approval: for them the task "needs you" while it stands and is otherwise working. */
const webViewOf = (view: TaskView, binding: Binding): TaskView => (binding.kind === "web" && binding.role === "admin" ? { ...view, status: view.adminWait === undefined && view.wait?.code !== "PLAN_APPROVAL" ? "working" : "needs_you" } : view);

/** The notices a place is owed, with what the host must read first: a ticket's facts always, a chat place's document only for a message about a plan that is about to be sent. Undefined when the host could not be read now (the notice is then owed again). */
async function decideWithHost(ports: NotifierPorts, view: TaskView, binding: Binding, prev: Seen | undefined, said: Said): Promise<{ notices: Notice[]; ctx: RenderContext } | undefined> {
  let ctx: RenderContext = { ...binding.ctx, ...(binding.kind === "web" ? { notes: said.notes.filter((note) => note.role === binding.role) } : styleOf(binding) !== "slack" ? {} : { ...(said.pageWords === undefined ? {} : { pageWords: said.pageWords }), overrides: said.overrides }) };
  const askHost = async (): Promise<boolean> => {
    if (ports.enrich === undefined) return true;
    try {
      ctx = { ...ctx, ...(await ports.enrich(view, binding)) };
      return true;
    } catch (error) {
      ports.log("notifier.enrich_failed", { task: view.id, target: binding.kind, error: error instanceof Error ? error.name : "unknown" });
      return false;
    }
  };
  const decide = (): Notice[] => decideNotices({ prev, next: view, target: styleOf(binding), ctx, now: ports.now(), role: binding.kind === "web" ? binding.role : undefined });
  if (binding.kind === "ticket" && !(await askHost())) return undefined;
  let notices = decide();
  if (styleOf(binding) === "slack" && notices.length > 0 && (view.card !== undefined || view.wait?.code === "QUESTION")) {
    if (!(await askHost())) return undefined;
    notices = decide();
  }
  return { notices, ctx };
}

/** One notice through the sink: sent, refused for good (an archived channel, a deleted Linear session: logged, never sent again) or failed (a fault that may pass: logged, owed again). */
async function sendOne(ports: NotifierPorts, view: TaskView, binding: Binding, sink: Sink, notice: Notice): Promise<"sent" | "refused" | "failed"> {
  if (notice.target === "slack" && notice.message.shortened > 0) ports.log("notifier.text_shortened", { task: view.id, target: binding.kind, count: notice.message.shortened });
  try {
    await sink.send(binding, notice, { eventId: eventIdOf(view.id, binding, notice), taskId: view.id });
    // Every chat post and edit is logged with its code and key, so a message in a thread can always be traced to the state that wrote it (which wait made "Needs you" was not logged: beta 2026-12-16).
    if (notice.target === "slack") ports.log("notifier.slack_sent", { task: view.id, mode: notice.mode, why: notice.why, key: notice.key, ...(notice.code === undefined ? {} : { code: notice.code }), ...(notice.points === undefined ? {} : { points: notice.points }) });
    return "sent";
  } catch (error) {
    const refused = isPermanentRefusal(error);
    ports.log(refused ? "notifier.sink_refused" : "notifier.sink_failed", { task: view.id, target: binding.kind, why: notice.why, error: error instanceof Error ? error.name : "unknown" });
    return refused ? "refused" : "failed";
  }
}

/**
 * The status line that points at the loud reply of the same change is sent AFTER that reply, never before: a reply that cannot be sent (a store fault at its claim, a Slack refusal, a lost run) must not leave the thread with "see the message
 * below" and nothing below it, and a run that fails before the reply leaves the pointer unsent, so the retry says both (beta 2026-12-15: "Needs you: see the message below." with nothing below).
 */
const isPointer = (notice: Notice): boolean => notice.target === "slack" && notice.mode === "edit" && notice.whole !== undefined;
const isLoudPost = (notice: Notice): boolean => notice.target === "slack" && notice.mode === "post" && notice.why === "loud";
function pointerLast(notices: readonly Notice[]): Notice[] {
  if (!notices.some(isPointer) || !notices.some(isLoudPost)) return [...notices];
  return [...notices.filter((notice) => !isPointer(notice)), ...notices.filter(isPointer)];
}

/** Takes the loud notice for this run; false (logged) when another run took it already. */
async function takeLoud(ports: NotifierPorts, view: TaskView, binding: Binding, notice: Notice): Promise<boolean> {
  if (await ports.seen.claim!(view.id, binding, notice.key)) return true;
  ports.log("notifier.notice_already_taken", { task: view.id, target: binding.kind, why: notice.why });
  return false;
}

/** A loud reply that was refused for good: it will never be in the thread. */
const refusedLoud = (outcome: string, notice: Notice): boolean => outcome === "refused" && isLoudPost(notice);

/** A pointer's whole message, for a reply that is not in the thread; any other notice as it is. */
const saidWhole = (notice: Notice): Notice => (notice.target === "slack" && notice.whole !== undefined ? { ...notice, message: notice.whole } : notice);

/** What is sent for a notice: a pointer says "see the message below" only for the reply its own `points` names that is in the thread; otherwise it says the whole message itself. */
function asSent(notice: Notice, inThread: ReadonlySet<string>): Notice {
  const pointsAtReply = !isPointer(notice) || (notice.target === "slack" && notice.points !== undefined && inThread.has(notice.points));
  return pointsAtReply ? notice : saidWhole(notice);
}

/** A loud reply this run claimed and could not send is given back, so the retry sends it. */
async function giveBackLoud(ports: NotifierPorts, view: TaskView, binding: Binding, notice: Notice, claimed: boolean): Promise<void> {
  if (claimed) await ports.seen.release?.(view.id, binding, notice.key).catch(() => undefined);
}

/**
 * Sends one place's notices in order. A refusal that will not pass is settled and the rest still go; a fault that may pass stops the run, counted, with the `Seen` left as it was.
 * `held`: the loud reply was taken by another run, which sends it and then the pointer to it: this run sends neither, and writes nothing as told (a pointer sent here would stand in the thread with the reply not yet there, or never, when the
 * other run's send fails: beta 2026-12-15, "Stopped: see the message below." seconds after the start and the real message minutes later).
 */
async function sendNotices(ports: NotifierPorts, view: TaskView, binding: Binding, sink: Sink, notices: readonly Notice[]): Promise<{ sent: number; failed: boolean; held?: true }> {
  let sent = 0;
  // The loud replies (by key) that are in the thread: sent now, or taken by another run that sends them. A pointer says "see the message below" only for the reply its own `points` names; a reply refused for good is not in the thread, and the
  // status line then says the whole message itself. A message of any other writer (the workflow-choice notice, an answer) is never one of these.
  const inThread = new Set<string>();
  let held = false;
  for (const notice of pointerLast(notices)) {
    const gate = await gateNotice(ports, view, binding, notice, held);
    held = gate.held;
    if (gate.held && isLoudPost(notice)) inThread.add(notice.key);
    if (!gate.go) continue;
    const outcome = await sendOne(ports, view, binding, sink, asSent(notice, inThread));
    if (outcome === "failed") {
      await giveBackLoud(ports, view, binding, notice, gate.claimed);
      return { sent, failed: true };
    }
    if (isLoudPost(notice) && !refusedLoud(outcome, notice)) inThread.add(notice.key);
    sent += outcome === "sent" ? 1 : 0;
  }
  return held ? { sent, failed: false, held: true } : { sent, failed: false };
}

/**
 * Whether this run sends a notice. A loud post (the reply that notifies) is said once per task, place and state: a run that finds another already took it says nothing (`held`), and one whose send fails gives it back so the retry can
 * send it (`claimed`). The pointer of a reply that is not this run's to send is the owner's to send, after that reply.
 */
async function gateNotice(ports: NotifierPorts, view: TaskView, binding: Binding, notice: Notice, held: boolean): Promise<{ go: boolean; held: boolean; claimed: boolean }> {
  const claimed = isLoudPost(notice) && ports.seen.claim !== undefined;
  if (claimed && !(await takeLoud(ports, view, binding, notice))) return { go: false, held: true, claimed };
  return { go: !(held && isPointer(notice)), held, claimed };
}

/** Writes what a place was told: after a notice, and for a person on the web at every new version too (they are told only of a move INTO Needs you, Done or Stopped, so what they were last in is what the next move is judged against). */
async function keepSeen(ports: NotifierPorts, view: TaskView, binding: Binding, prev: Seen | undefined, ctx: RenderContext, told: boolean): Promise<Seen> {
  const seen = seenOf(view, ports.now(), { stop: binding.kind === "ticket" ? ticketStopIdOf(ctx.ticket?.workflow) : undefined, overrides: styleOf(binding) === "slack" || binding.kind === "web" ? overrideIdsOf(ctx) : undefined });
  if (told || (binding.kind === "web" && prev?.version !== view.version)) await ports.seen.write(view.id, binding, seen);
  return seen;
}

/** Sends the notices a place is owed for `view`, then writes what it was told. Fails (counted) at the first send that fails, with the `Seen` left as it was. */
async function sendOwed(ports: NotifierPorts, task: TaskView, binding: Binding, sink: Sink, prev: Seen | undefined, said: Said): Promise<{ sent: number; failed: boolean; seen?: Seen; held?: true }> {
  const view = webViewOf(task, binding);
  const decided = await decideWithHost(ports, view, binding, prev, said);
  if (decided === undefined) return { sent: 0, failed: true };
  const { notices, ctx } = decided;
  const done = await sendNotices(ports, view, binding, sink, notices);
  if (done.failed) return done;
  // The run that holds the reply writes what the place was told, once it has sent it; this one leaves the `Seen` as it was, so a reply that fails there is owed again and sent.
  // It stays owed (`held`), so the notices pass comes back: a holder that died before its send leaves a claim that goes stale (NOTICE_CLAIM_STALE_MS), and the next run then takes it and sends the reply and the pointer.
  if (done.held === true) return { sent: done.sent, failed: false, held: true };
  // A chat's Seen written before overrides were kept has none: it is rewritten once with the overrides that exist now, as told (see `overrideNotices`), even when nothing else is owed.
  // The same for the kind of merge ask (`Seen.ask`): a place told before it was kept learns, at its first pass with nothing owed, what kind the view it stands in is, so the NEXT move between Review needed and Ready to merge is a move (a
  // `Seen` without a kind can never say one: that is what keeps a deploy from repeating a notice, and it must not also make the first Ready after the deploy silent).
  const baseline = styleOf(binding) === "slack" && prev !== undefined && (prev.overrides === undefined || (prev.ask === undefined && mergeAskKindOf(view) !== undefined));
  const seen = await keepSeen(ports, view, binding, prev, ctx, notices.length > 0 || baseline);
  return { sent: done.sent, failed: false, seen };
}

/**
 * One place's notices. Two runs for one task can overlap (a change event and the sweep), and the older run's edit can land AFTER the newer run's, leaving stale words on the one status message while the `Seen` says it is current (the write
 * of the older `Seen` is refused). So after its sends a run reads the view again; when the task moved meanwhile it tells the place what changed since the view IT sent (not since the stored `Seen`, which the newer run may have written),
 * which puts the newest words back last. A notice repeated this way has the same stable id as the newer run's, so a sink that drops repeats drops it.
 */
async function deliverBinding(ports: NotifierPorts, view: TaskView, binding: Binding, said: Said): Promise<Pick<NotifyResult, "sent" | "failed"> & { held?: true }> {
  const sink = ports.sinks[styleOf(binding)];
  if (sink === undefined) return { sent: 0, failed: 0 };
  const first = await sendOwed(ports, view, binding, sink, await ports.seen.read(view.id, binding), said);
  let sent = first.sent;
  if (first.failed) return { sent, failed: 1 };
  if (first.held === true) return { sent, failed: 0, held: true };
  let lastSeen = first.seen ?? seenOf(view, ports.now());
  // A ticket does not need it: its root is edited under a lease and compared by its words, so a late older edit cannot leave stale text. A person's notice is not an edit in place either.
  for (let round = 0; round < FOLLOW_UPS && sent > 0 && binding.kind !== "ticket" && binding.kind !== "web"; round += 1) {
    const latest = await ports.viewOf(view.id);
    if (latest === undefined) break;
    const next = await sendOwed(ports, latest, binding, sink, lastSeen, said);
    sent += next.sent;
    if (next.failed) return { sent, failed: 1 };
    if (next.held === true) return { sent, failed: 0, held: true };
    if (next.sent === 0) break;
    lastSeen = next.seen ?? seenOf(latest, ports.now());
  }
  return { sent, failed: 0 };
}

/**
 * One place, with its retry state: a place that failed for this view waits out a growing backoff before it is tried again, and after `RETRY_ATTEMPTS_MAX` failed runs the notice is dropped (logged) and the place settled, so a permanent
 * trouble does not re-send for ever. A new view (the task moved) is tried at once. A delivery that goes through clears the state.
 */
async function notifyBinding(ports: NotifierPorts, view: TaskView, binding: Binding, said: Said): Promise<{ sent: number; failed: number; owed: number; dropped: number }> {
  const retry = await ports.seen.readRetry?.(view.id, binding);
  const same = retry !== undefined && retry.version === view.version;
  if (same && ports.now() < retry.nextAt) return { sent: 0, failed: 0, owed: 1, dropped: 0 };
  const done = await deliverBinding(ports, view, binding, said);
  if (done.failed === 0) {
    if (retry !== undefined) await ports.seen.writeRetry?.(view.id, binding, undefined);
    // A reply another run holds is still owed here (no failure, no backoff): the notices pass asks again until the holder has told the place, or its claim went stale and a later run sends it.
    return { sent: done.sent, failed: 0, owed: done.held === true ? 1 : 0, dropped: 0 };
  }
  const attempts = (same ? retry.attempts : 0) + 1;
  if (ports.seen.writeRetry === undefined) return { ...done, owed: 1, dropped: 0 };
  if (attempts >= RETRY_ATTEMPTS_MAX) {
    ports.log("notifier.gave_up", { task: view.id, target: binding.kind, attempts });
    await ports.seen.write(view.id, binding, seenOf(view, ports.now()));
    await ports.seen.writeRetry(view.id, binding, undefined);
    return { sent: done.sent, failed: 0, owed: 0, dropped: 1 };
  }
  await ports.seen.writeRetry(view.id, binding, { version: view.version, attempts, nextAt: ports.now() + retryWaitMs(attempts) });
  return { ...done, owed: 1, dropped: 0 };
}

/** What a run reads once for every place: the task's view, who follows it, the page words and the overrides. Undefined view: nothing to tell. Throws when it could not be read now. */
async function readRun(ports: NotifierPorts, taskId: string): Promise<{ view: TaskView; bindings: Binding[]; said: Said } | undefined> {
  const view = await ports.viewOf(taskId);
  if (view === undefined) return undefined;
  const bindings = await ports.bindings(taskId);
  const said: Said = bindings.length === 0 ? { overrides: [], notes: [] } : { pageWords: await ports.pageWords?.(taskId, view), overrides: (await ports.overrides?.(taskId)) ?? [], notes: (await ports.notes?.(taskId)) ?? [] };
  return { view, bindings, said };
}

/** A view that says the pull request is ready to merge, while the code host does not say so yet: held (logged), and owed. A hold that cannot be read holds nothing. */
async function readyHeld(ports: NotifierPorts, taskId: string, view: TaskView): Promise<boolean> {
  if (view.wait?.code !== "READY_TO_MERGE" || ports.holdReady === undefined) return false;
  const held = await ports.holdReady(taskId, view).catch(() => false);
  if (held) ports.log("notifier.ready_held", { task: taskId });
  return held;
}

export function createNotifier(ports: NotifierPorts): { notify(taskId: string): Promise<NotifyResult> } {
  return {
    async notify(taskId) {
      const total = { sent: 0, failed: 0, skipped: 0, owed: 0, dropped: 0 };
      let run: Awaited<ReturnType<typeof readRun>>;
      try {
        run = await readRun(ports, taskId);
      } catch (error) {
        ports.log("notifier.read_failed", { task: taskId, error: error instanceof Error ? error.name : "unknown" });
        return { ...total, failed: 1, owed: 1 };
      }
      if (run === undefined) return { ...total, skipped: 1 };
      if (await readyHeld(ports, taskId, run.view)) return { ...total, owed: 1 };
      for (const binding of run.bindings) {
        try {
          const done = await notifyBinding(ports, run.view, binding, run.said);
          total.sent += done.sent;
          total.failed += done.failed;
          total.owed += done.owed;
          total.dropped += done.dropped;
        } catch (error) {
          ports.log("notifier.binding_failed", { task: taskId, target: binding.kind, error: error instanceof Error ? error.name : "unknown" });
          total.failed += 1;
          total.owed += 1;
        }
      }
      return total;
    },
  };
}

/**
 * Tells people a notice that is not about a task's view (an admin's knowledge or model notice, upkeep paused, setup broken, a stale wait's reminder), through the web sink: each person is a company-scoped `web` binding of their own, the
 * subject (not a task) is what the row is keyed by, and what is told is the telling's kind, in the drain's fixed words. A send that fails is a counted, logged `notifier.sink_failed` and the rest are still told; the caller decides what a
 * failure owes (its own marker given back, so the notice is tried again). Never throws.
 */
export async function tellPeople(ports: Pick<NotifierPorts, "sinks" | "log">, telling: CompanyTelling, people: readonly string[]): Promise<Told> {
  const sink = ports.sinks.web;
  const told: Told = { told: 0, failed: 0 };
  for (const personId of new Set(people)) {
    const binding: Binding = { kind: "web", ref: personId, personId, sessionId: telling.subjectId, role: "admin" };
    const notice: Notice = { target: "web", mode: "feed", why: "company", key: `company:${telling.kind}:${telling.subjectId}`, telling };
    try {
      if (sink === undefined) throw new Error("no web sink");
      await sink.send(binding, notice, { eventId: eventIdOf(telling.subjectId, binding, notice), taskId: telling.subjectId });
      told.told += 1;
    } catch (error) {
      ports.log("notifier.sink_failed", { subject: telling.subjectId, target: "web", why: notice.why, kind: telling.kind, error: error instanceof Error ? error.name : "unknown" });
      told.failed += 1;
    }
  }
  return told;
}

/**
 * A chat sink over a channel adapter (`deliver(ChannelEvent)`): a `post` and an `edit` are both a `message` event; an edit reuses the status message's `key`, which the adapter replaces in place where it can. The event id is
 * the notice's own, stable across retries, so the adapter drops a repeat.
 */
export function channelMessageSink(adapter: Pick<ChannelAdapter, "deliver">, channel: string, now: () => number): Sink {
  return {
    async send(binding, notice, meta) {
      if ((binding.kind !== "slack" && binding.kind !== "chat") || notice.target !== "slack") throw new Error("a chat sink takes only chat notices");
      const id = /^evt_[A-Za-z0-9_-]{16,64}$/u.test(meta.eventId) ? meta.eventId : channelEventId();
      await sendChatEvent(adapter, {
        version: 1, id, channel, conversation: binding.conversation, createdAt: new Date(now()).toISOString(), type: "message",
        data: { text: notice.message.text, key: notice.key.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, 128), parts: notice.message.parts },
      });
    },
  };
}
