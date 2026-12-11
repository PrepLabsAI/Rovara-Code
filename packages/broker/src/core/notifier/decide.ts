// ONE-PLAN 1210 (PLAN.md 5.6, 7.9, 7.10 and Appendix C.7, C.11): the ONE place that decides what to post where, for the web, Slack and Linear, from a change of the task view. A pure function: the last thing a place
// was told (`Seen`) and the new view in, the notices out. Nothing here reads a store, sends a message or words a status; `render.ts` words every notice from the view.
//
// Rules (one per line of the plan):
//   Slack   the first sight of a task is the ack (one status message, posted). Every later change of the status word, the step, the headline or the primary action EDITS that one message in place. A new reply, so the
//           thread notifies, is posted only when the task ENTERS Needs you, Done or Stopped (or moves to another gate or another stop). A change of cost alone says nothing.
//   Linear  the first sight is a `thought` (the ack, within Linear's 10 seconds). Every change of word, step, headline or action is one typed activity (thought, action, elicitation, response, error). A task that is Working
//           and quiet for 20 minutes gets a heartbeat `thought`, because Linear marks a session stale after 30 quiet minutes and any later activity recovers it.
//   Web     only the loud moments (Needs you, Done, Stopped) make a notice (Today's badge and the notification row); progress is the page's own live read.
// A view that is not newer than the last one told says nothing, so a retry or a second change event never posts twice.
import type { TaskView, TaskViewStatus, TicketUpdateMoment } from "@agentx/contracts";
import { renderAck, renderLinearAck } from "./ack.js";
import { ticketNotices } from "./ticket-notices.js";
import { statusWordOf } from "./words.js";
import { renderLinearActivity, renderMessage, renderWebLine, type LinearActivity, type RenderContext, type RenderedMessage } from "./render.js";

export type TargetKind = "slack" | "linear" | "web" | "ticket";

/** What a place was last told of a task: enough to decide the next notice, nothing of the words. */
export interface Seen {
  version: number;
  status: TaskViewStatus;
  stage: TaskView["stage"];
  headline: string;
  /** The stop or wait code, so a change from one gate to another is loud. */
  code: string | undefined;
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
  | { target: "slack"; mode: "post" | "edit"; why: "ack" | "change" | "loud"; key: string; message: RenderedMessage }
  | { target: "linear"; mode: "activity"; why: "ack" | "change" | "heartbeat"; key: string; activity: LinearActivity }
  | { target: "web"; mode: "feed"; why: "loud"; key: string; line: ReturnType<typeof renderWebLine> }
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

const prsOf = (view: Pick<TaskView, "prs">): string => view.prs.map((pr) => `${String(pr.number)}:${pr.state}:${pr.checks}`).join("|");

export const seenOf = (view: TaskView, at: number, extra: { stop?: string | undefined; overrides?: string | undefined } = {}): Seen => ({ version: view.version, status: view.status, stage: view.stage, headline: view.headline, code: codeOf(view), actionId: view.action?.id, prs: prsOf(view), ...(extra.stop === undefined ? {} : { stop: extra.stop }), ...(extra.overrides === undefined ? {} : { overrides: extra.overrides }), at });

/** A change a place is owed: the status word, the step, the headline, the action, the gate or stop, or a pull request. A `Seen` from before the pull request field counts as having seen what it sees now (no change from the field alone). */
const changed = (prev: Seen, next: TaskView): boolean => prev.status !== next.status || prev.stage !== next.stage || prev.headline !== next.headline || prev.actionId !== next.action?.id || prev.code !== codeOf(next) || (prev.prs !== undefined && prev.prs !== prsOf(next));
const entersLoud = (prev: Seen | undefined, next: TaskView): boolean => LOUD.has(next.status) && (prev === undefined || prev.status !== next.status || prev.code !== codeOf(next));

export interface DecideInput {
  /** What this place was last told; undefined: this place has not been told of the task. */
  prev: Seen | undefined;
  next: TaskView;
  target: TargetKind;
  ctx: RenderContext;
  now: number;
}

const statusKey = (view: TaskView): string => `status:${view.id}`;
const loudKey = (view: TaskView): string => `reply:${view.id}:${view.status}:${codeOf(view) ?? ""}:${String(view.version)}`;

function slackNotices(input: DecideInput): Notice[] {
  const { prev, next, ctx } = input;
  if (prev === undefined) {
    const first: Notice = { target: "slack", mode: "post", why: "ack", key: statusKey(next), message: renderAck(next, ctx) };
    return entersLoud(prev, next) ? [first, { target: "slack", mode: "post", why: "loud", key: loudKey(next), message: renderMessage(next, ctx) }] : [first];
  }
  if (!changed(prev, next)) return [];
  const edit: Notice = { target: "slack", mode: "edit", why: "change", key: statusKey(next), message: renderMessage(next, ctx) };
  return entersLoud(prev, next) ? [edit, { target: "slack", mode: "post", why: "loud", key: loudKey(next), message: renderMessage(next, ctx) }] : [edit];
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

function webNotices(input: DecideInput): Notice[] {
  const { prev, next } = input;
  return entersLoud(prev, next) ? [{ target: "web", mode: "feed", why: "loud", key: `feed:${next.id}:${next.status}:${codeOf(next) ?? ""}`, line: renderWebLine(next) }] : [];
}

/**
 * The notices one place is owed for the new view. Empty when the view is older than the one it was told, or the same as it (no change of word, step, headline, action, gate, stop or pull request), except Linear's heartbeat for a quiet
 * Working task. A change at the SAME version is spoken: the workflow's revision does not rise for a queued task stopped at its re-check, a budget pause, a task closed, or a pull request's CI turning red.
 */
export function decideNotices(input: DecideInput): Notice[] {
  const { prev, next, target } = input;
  // A ticket is owed whatever its facts say is not on it yet (the task log gained an answer, a decision or a question without the view moving): the sink drops what is already there by its own claims, so this says all of it every time.
  if (target === "ticket") return ticketNotices({ prev, next, ctx: input.ctx });
  const said = target === "slack" ? overrideNotices(prev, next, input.ctx) : [];
  return [...said, ...changeNotices(input)];
}

/** The lines of an override (a plan approved anyway, a hold released) the chat was not told yet, one loud message each. Their ids are in the `Seen` once told. */
export const overrideIdsOf = (ctx: RenderContext): string => ((ctx.overrides ?? []).map((entry) => entry.id).sort().join(",") || "-");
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
