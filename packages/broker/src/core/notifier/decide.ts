// ONE-PLAN 1210 (PLAN.md 5.6, 7.9, 7.10 and Appendix C.7, C.11): the ONE place that decides what to post where, for the web, Slack and Linear, from a change of the task view. A pure function: the last thing a place
// was told (`Seen`) and the new view in, the notices out. Nothing here reads a store, sends a message or words a status; `render.ts` words every notice from the view.
//
// Rules (one per line of the plan):
//   Slack   the first sight of a task is the ack (one status message, posted). Every later change of the status word, the step, the headline or the primary action EDITS that one message in place. A new reply, so the
//           thread notifies, is posted only when the task ENTERS Needs you, Done or Stopped (or moves to another gate or another stop, or a pull request that waits to be merged moves between
//           Review needed and Ready to merge: two kinds of notice, each said once). A change of cost alone says nothing.
//   Linear  the first sight is a `thought` (the ack, within Linear's 10 seconds). Every change of word, step, headline or action is one typed activity (thought, action, elicitation, response, error). A task that is Working
//           and quiet for 20 minutes gets a heartbeat `thought`, because Linear marks a session stale after 30 quiet minutes and any later activity recovers it.
//   Web     one place per person (`web-people.ts`). Only the loud moments (Needs you, Done, Stopped) make a notice (inbox row, chat, email), told to the owner and co-owners (Done only if merged), the followers and commenters (Done and
//           Stopped) and the company's admins while a plan waits at the spending rule (Needs you). A note (an admin's reminder, an admin's stop) is told once.
// A view that is not newer than the last one told says nothing, so a retry or a second change event never posts twice.
import type { TaskView, TaskViewStatus, TicketUpdateMoment } from "@agentx/contracts";
import { renderAck, renderLinearAck } from "./ack.js";
import { ticketNotices } from "./ticket-notices.js";
import { statusWordOf } from "./words.js";
import { renderLinearActivity, renderMessage, renderWebLine, type LinearActivity, type RenderContext, type RenderedMessage } from "./render.js";
import type { WebNote, WebRole } from "./web-people.js";
import type { CompanyTelling } from "./web-sink.js";

export type TargetKind = "slack" | "linear" | "web" | "ticket";

/** What a place was last told of a task: enough to decide the next notice, nothing of the words. */
export interface Seen {
  version: number;
  status: TaskViewStatus;
  stage: TaskView["stage"];
  headline: string;
  /** The stop or wait code, so a change from one gate to another is loud. */
  code: string | undefined;
  /** The kind of merge ask it was last told (`mergeAskKindOf`), so Review needed to Ready to merge, or back, is a new loud notice. Absent in a `Seen` written before this field, and for a view that asks no merge: no change from the field alone. */
  ask?: MergeAskKind | undefined;
  actionId: string | undefined;
  /** The pull requests as last told (number, state and CI for each), so a pull request that opens, merges or turns red is a change even when the workflow's revision did not move. Absent in a `Seen` written before this field. */
  prs?: string | undefined;
  /** The overrides (a plan approved anyway, a hold released) a chat was told of, by request id, so each is said once. Absent in a `Seen` written before. */
  overrides?: string | undefined;
  /** Of a ticket (the Linear sink's comment mode): the stop it was last told of, so the same stop is not told twice and going on again is. */
  stop?: string | undefined;
  /** When it was told (ms), for the Linear heartbeat. */
  at: number;
}

export type Notice =
  | { target: "slack"; mode: "post" | "edit"; why: "ack" | "change" | "loud"; key: string; message: RenderedMessage; /** On the status line that points at the loud reply below it: the whole message, said instead when that reply is refused for good (a pointer is never left to point at nothing). */ whole?: RenderedMessage; /** On the status line that points at a loud reply: the KEY of that reply. The pointer is sent only once that very reply is in the thread (or held by the run that sends it), never because some other message came first. */ points?: string; /** The stop or wait code the message is about, for the log of every post. */ code?: string | undefined }
  | { target: "linear"; mode: "activity"; why: "ack" | "change" | "heartbeat"; key: string; activity: LinearActivity }
  | { target: "web"; mode: "feed"; why: "loud" | "note"; key: string; line: ReturnType<typeof renderWebLine>; /** A note (not the task's status): what it is and the name it carries. */ note?: Pick<WebNote, "kind" | "by"> }
  /** A notice that is not about a task's view (`tellPeople`): the words are the drain's own, fixed by the kind. */
  | { target: "web"; mode: "feed"; why: "company"; key: string; telling: CompanyTelling }
  | ({ target: "ticket"; why: "change" | "loud"; key: string } & TicketNoticeBody);

/** What the fixed comment of a moment is made of (`ticketUpdateText`): the title, the pull requests' links and the ready line's facts; the sink adds the status the ticket moved to, if it did. */
export interface MomentWords { title: string; pullRequests: string[]; verdict?: string | undefined; evalLine?: string | undefined; setupLine?: string | undefined }

/** What a ticket's comment is: the root edited in place, a reply under it, a comment of its own, the one fixed comment of a moment (at `status_only`, with the status move when asked) or the status move alone. */
export type TicketNoticeBody =
  | { mode: "root"; text: string }
  | { mode: "reply"; text: string; reserved: boolean }
  | { mode: "comment"; text: string }
  | { mode: "moment"; moment: TicketUpdateMoment; words: MomentWords; status?: string | undefined }
  | { mode: "status"; moment: TicketUpdateMoment; status: string };

/** Linear marks a session stale after 30 quiet minutes; a Working task says something before then. */
export const LINEAR_HEARTBEAT_MS = 20 * 60_000;

const LOUD: ReadonlySet<TaskViewStatus> = new Set(["needs_you", "done", "stopped"]);
const codeOf = (view: TaskView): string | undefined => view.stop?.code ?? view.wait?.code;

/**
 * Ready to merge and Review needed are both Needs you with the one wait code READY_TO_MERGE, told apart only by what the merge ask says. They are two KINDS of notice: `ready` (one press merges: the table's `oneTap`) and
 * `review` (everything else, a pull request that was not read yet included). A view that asks no merge has none. A change from one kind to the other is a new loud reply (a pull request that turns Ready, or stops being it, is news);
 * the same kind again, at any later version, says nothing.
 */
export type MergeAskKind = "ready" | "review";
export const mergeAskKindOf = (view: Pick<TaskView, "status" | "wait" | "mergeAsk">): MergeAskKind | undefined => (view.status === "needs_you" && view.wait?.code === "READY_TO_MERGE" ? (view.mergeAsk?.oneTap === true ? "ready" : "review") : undefined);

const prsOf = (view: Pick<TaskView, "prs">): string => view.prs.map((pr) => `${String(pr.number)}:${pr.state}:${pr.checks}`).join("|");

export const seenOf = (view: TaskView, at: number, extra: { stop?: string | undefined; overrides?: string | undefined } = {}): Seen => ({ version: view.version, status: view.status, stage: view.stage, headline: view.headline, code: codeOf(view), ...(mergeAskKindOf(view) === undefined ? {} : { ask: mergeAskKindOf(view) }), actionId: view.action?.id, prs: prsOf(view), ...(extra.stop === undefined ? {} : { stop: extra.stop }), ...(extra.overrides === undefined ? {} : { overrides: extra.overrides }), at });

/** A change a place is owed: the status word, the step, the headline, the action, the gate or stop, or a pull request. A `Seen` from before the pull request field counts as having seen what it sees now (no change from the field alone). */
const changed = (prev: Seen, next: TaskView): boolean => prev.status !== next.status || prev.stage !== next.stage || prev.headline !== next.headline || prev.actionId !== next.action?.id || prev.code !== codeOf(next) || (prev.prs !== undefined && prev.prs !== prsOf(next));
/** The merge ask moved from one kind to the other since the place was told (a `Seen` from before the field, or a view with no merge ask, is no move). */
const askKindMoved = (prev: Seen, next: TaskView): boolean => {
  const kind = mergeAskKindOf(next);
  return kind !== undefined && prev.ask !== undefined && prev.ask !== kind;
};
const entersLoud = (prev: Seen | undefined, next: TaskView): boolean => LOUD.has(next.status) && (prev === undefined || prev.status !== next.status || prev.code !== codeOf(next) || askKindMoved(prev, next));

export interface DecideInput {
  /** What this place was last told; undefined: this place has not been told of the task. */
  prev: Seen | undefined;
  next: TaskView;
  target: TargetKind;
  ctx: RenderContext;
  now: number;
  /** For the web: who the place is (the owner, a follower or an admin). */
  role?: WebRole | undefined;
}

const statusKey = (view: TaskView): string => `status:${view.id}`;
/** The kind is part of what the notice IS: "Ready to merge" and "Review needed" are two notices with two keys, so one never stands in for the other. */
const kindOf = (view: TaskView): string => `${codeOf(view) ?? ""}${mergeAskKindOf(view) === undefined ? "" : `/${mergeAskKindOf(view)!}`}`;
const loudKey = (view: TaskView): string => `reply:${view.id}:${view.status}:${kindOf(view)}:${String(view.version)}`;

function slackNotices(input: DecideInput): Notice[] {
  const { prev, next, ctx } = input;
  if (prev === undefined) {
    const first: Notice = { target: "slack", mode: "post", why: "ack", key: statusKey(next), message: renderAck(next, ctx), code: codeOf(next) };
    return entersLoud(prev, next) ? [first, { target: "slack", mode: "post", why: "loud", key: loudKey(next), message: renderMessage(next, ctx), code: codeOf(next) }] : [first];
  }
  if (!changed(prev, next)) return [];
  // BETA FIX 1: a change into Needs you, Done or Stopped edits the status message AND posts the reply that notifies. The same buttons and the same mention on both was one change said twice: the status line is edited without them, the reply carries them.
  const loud = entersLoud(prev, next);
  const edit: Notice = { target: "slack", mode: "edit", why: "change", key: statusKey(next), message: renderMessage(next, loud ? { ...ctx, actionsBelow: true, mention: undefined } : ctx), code: codeOf(next), ...(loud ? { whole: renderMessage(next, ctx), points: loudKey(next) } : {}) };
  return loud ? [edit, { target: "slack", mode: "post", why: "loud", key: loudKey(next), message: renderMessage(next, ctx), code: codeOf(next) }] : [edit];
}

function linearNotices(input: DecideInput): Notice[] {
  const { prev, next, ctx, now } = input;
  const at = (why: "ack" | "change" | "heartbeat", activity: LinearActivity, key: string): Notice => ({ target: "linear", mode: "activity", why, key, activity });
  if (prev === undefined) {
    const ack = at("ack", renderLinearAck(next, ctx), `ack:${next.id}`);
    return next.status === "queued" || next.status === "working" ? [ack] : [ack, at("change", renderLinearActivity(next, ctx), `v${String(next.version)}:${next.id}`)];
  }
  return changed(prev, next) ? [at("change", renderLinearActivity(next, ctx), `v${String(next.version)}:${next.id}`)] : heartbeat(prev, next, now);
}

/** A Working task whose session has been quiet for 20 minutes says so once per window, so Linear never marks it stale. */
function heartbeat(prev: Seen, next: TaskView, now: number): Notice[] {
  if (next.status !== "working" || now - prev.at < LINEAR_HEARTBEAT_MS) return [];
  return [{ target: "linear", mode: "activity", why: "heartbeat", key: `beat:${next.id}:${String(Math.floor(now / LINEAR_HEARTBEAT_MS))}`, activity: { type: "thought", body: `Still working: ${next.headline}` } }];
}

/** A place made for a task that has been quiet is not told of what it already stood in (a rollout, or a person added later): the first sight speaks only of a move this recent. */
const FIRST_SIGHT_MS = 3_600_000;
const toldTo = (role: WebRole | undefined, view: TaskView): boolean => (role === "follower" ? view.status !== "needs_you" : role === "owner" ? view.status !== "done" || view.outcome === "merged" : true);

/** The notes (an admin's reminder, an admin's stop) this person was not told yet, whether or not the view moved. */
function webNotes({ prev, next, ctx, role, now }: DecideInput): Notice[] {
  const told = new Set((prev?.overrides ?? "").split(",").filter((id) => id !== "" && id !== "-"));
  // A reminder to the admins is told only while the plan still waits on them; a note older than the first-sight window is not told to a place seen for the first time (the rollout, a person added later). Either is kept as seen.
  const due = (note: WebNote): boolean => (note.role !== "admin" || next.status === "needs_you") && (prev !== undefined || note.at === undefined || now - Date.parse(note.at) < FIRST_SIGHT_MS);
  return (ctx.notes ?? []).filter((note) => note.role === role && !told.has(note.id) && due(note)).map((note): Notice => ({ target: "web", mode: "feed", why: "note", key: `note:${note.id}`, line: renderWebLine(next), note }));
}

function webNotices({ prev, next, now, role }: DecideInput): Notice[] {
  const fresh = prev !== undefined || now - Date.parse(next.updatedAt) < FIRST_SIGHT_MS;
  return fresh && entersLoud(prev, next) && toldTo(role, next) ? [{ target: "web", mode: "feed", why: "loud", key: `feed:${next.id}:${next.status}:${kindOf(next)}`, line: renderWebLine(next) }] : [];
}

/**
 * The notices one place is owed for the new view. Empty when the view is older than the one it was told, or the same as it (no change of word, step, headline, action, gate, stop or pull request), except Linear's heartbeat for a quiet
 * Working task. A change at the SAME version is spoken: the workflow's revision does not rise for a queued task stopped at its re-check, a budget pause, a task closed, or a pull request's CI turning red.
 */
export function decideNotices(input: DecideInput): Notice[] {
  const { prev, next, target } = input;
  // A ticket is owed whatever its facts say is not on it yet (the task log gained an answer, a decision or a question without the view moving): the sink drops what is already there by its own claims, so this says all of it every time.
  if (target === "ticket") return ticketNotices({ prev, next, ctx: input.ctx });
  const said = target === "slack" ? overrideNotices(prev, next, input.ctx) : target === "web" ? webNotes(input) : [];
  return [...said, ...changeNotices(input)];
}

/** The lines of an override (a plan approved anyway, a hold released) the chat was not told yet, one loud message each. Their ids are in the `Seen` once told. */
export const overrideIdsOf = (ctx: RenderContext): string => ([...(ctx.overrides ?? []), ...(ctx.notes ?? [])].map((entry) => entry.id).sort().join(",") || "-");
function overrideNotices(prev: Seen | undefined, next: TaskView, ctx: RenderContext): Notice[] {
  // A `Seen` written before overrides were kept (no field at all) has told none of them AND must not now: the ones that exist are recorded as told, silently, and only a later one is said.
  if (prev !== undefined && prev.overrides === undefined) return [];
  const told = new Set((prev?.overrides ?? "").split(",").filter((id) => id !== "" && id !== "-"));
  return (ctx.overrides ?? []).filter((entry) => !told.has(entry.id)).map((entry): Notice => ({
    target: "slack", mode: "post", why: "loud", key: `override:${entry.id}`,
    message: { text: entry.line, parts: [{ type: "section", text: entry.line }], status: statusWordOf(next), headline: next.headline, actionId: undefined, shortened: 0 },
  }));
}

function changeNotices(input: DecideInput): Notice[] {
  const { prev, next, target } = input;
  if (prev !== undefined && (prev.version > next.version || (prev.version === next.version && !changed(prev, next)))) return target === "linear" ? heartbeat(prev, next, input.now) : [];
  return target === "slack" ? slackNotices(input) : target === "linear" ? linearNotices(input) : webNotices(input);
}
