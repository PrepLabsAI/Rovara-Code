// ONE-PLAN 1211: the Linear sink's COMMENT mode (a tracker ticket, written through the Tracker port): the one place a ticket is written to. It takes a notice the notifier decided (`ticket-notices.ts`) and writes it with every rule the old ticket
// updates kept and none loosened:
//   - ONLY the ticket intake started this task from (the binding is made from `originTicketOf`), with the project's own level narrowed to what the tracker and the task allow (`effectiveLevel`), fail closed;
//   - each comment is claimed once (a conditional write in the task's partition, with a lease) before it is sent and keeps its idempotency key (`ticket_update:<task>:<claim>`), so two deliveries are one comment;
//   - rate limited, none queued: at most 12 comments a task, of which the last says where the rest is ("More on the Rovara page: <link>") instead of going silent, 120 new comments an hour per company and tracker, one root edit a minute
//     (an edit of a stop, a plan waiting or the end is never held back: the last state always lands), 60 root edits a task and 240 an hour;
//   - the root comment is created once and EDITED IN PLACE (an edit notifies nobody); a reply goes under it;
//   - a refusal by the tracker is fixed words and a note for the settings page; a fault that may pass gives the claim and the counters back and throws, so the notice is owed again; nothing here fails the task.
// It never decides what to say or whether a notice is owed; it only sends, claims and counts.
import { createHash } from "node:crypto";
import {
  INDEX_EXPIRY_ATTRIBUTE, change, ticketUpdateCallsKey, when,
  type DocumentKey, type OrgId, type Tracker, type TicketUpdateMoment,
} from "@agentx/contracts";
import { noteOwnWrite } from "../intake/own-writes.js";
import { KEPT_SECONDS, claim, claimKey, countWithin, giveBack, hourOf, isFinal, refusalOf, release, settle } from "../ticket-updates/claims.js";
import { TICKET_UPDATES_PER_HOUR, TICKET_UPDATES_PER_TASK, type TicketRef, type TicketUpdatesDependencies } from "../ticket-updates/origin.js";
import { ticketUpdateText } from "../ticket-updates/moment-text.js";
import { noteWriteAccessMissing, noteWriteAccessOk } from "../ticket-updates/settings.js";
import { noteStatusAnswer } from "../ticket-updates/status-answer.js";
import { plainHttpsLink } from "../ticket-updates/text.js";
import type { Binding, Sink } from "./notifier.js";
import type { TicketNoticeBody } from "./decide.js";
import { sendTicketComment, sendTicketCommentEdit } from "./sender.js";

export const THREAD_ROOT_EDIT_GAP_MS = 60_000;
export const THREAD_ROOT_EDITS_PER_TASK = 60;
export const THREAD_ROOT_EDITS_PER_HOUR = 240;
const LEASE_MS = 60_000;
/** Of the comments a task may put on its ticket, normal ones may use all but the last: the last is the one that says more is on the Rovara page (or a question or the plan ready, which may not be left unsaid). */
const NORMAL_COMMENTS = TICKET_UPDATES_PER_TASK - 1;

const threadKey = (taskId: string): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: "TICKET_THREAD" });
const countKey = (taskId: string): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: "TICKET_UPDATE_COUNT" });
const sha = (text: string, length = 24): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, length);

interface ThreadState { commentId?: string; tracker: string; ticket: string; rootHash?: string; rootEditedAt: number; rootEdits: number; editLease?: number; noId?: boolean }

async function readState(deps: TicketUpdatesDependencies, orgId: OrgId, taskId: string): Promise<ThreadState | undefined> {
  const row = await deps.store.get(threadKey(taskId));
  if (row === undefined || row["orgId"] !== orgId || typeof row["tracker"] !== "string" || typeof row["ticket"] !== "string") return undefined;
  return {
    tracker: row["tracker"], ticket: row["ticket"], rootEditedAt: typeof row["rootEditedAt"] === "number" ? row["rootEditedAt"] : 0, rootEdits: typeof row["rootEdits"] === "number" ? row["rootEdits"] : 0,
    ...(typeof row["commentId"] === "string" ? { commentId: row["commentId"] } : {}), ...(typeof row["rootHash"] === "string" ? { rootHash: row["rootHash"] } : {}),
    ...(typeof row["editLease"] === "number" ? { editLease: row["editLease"] } : {}), ...(row["noId"] === true ? { noId: true } : {}),
  };
}

/**
 * What one write did, in fixed words (logged, and the claim's outcome). `busy` is NOT owed and NOT an error: another run holds the root's lease or is posting the root, or a quiet progress edit is inside its minute; nothing was written and
 * the next run edits with the newest words (a stop, a plan waiting or the end never waits for the minute). `rate_limited` IS owed: the sink throws it, so the place retries it after the limit passes.
 */
export type TicketWriteOutcome = "posted" | "edited" | "unchanged" | "busy" | "rate_limited" | "edit_limit" | "no_comment_id" | "thread_elsewhere" | "needs_write_access" | "not_found" | "not_connected" | "refused" | "capped" | "no_root" | "already_sent";
const fixed = (reason: string): TicketWriteOutcome => (reason === "needs_write_access" || reason === "not_found" || reason === "not_connected" ? reason : "refused");

interface Target {
  deps: TicketUpdatesDependencies;
  orgId: OrgId;
  taskId: string;
  project: string;
  ticket: TicketRef;
  tracker: Tracker;
  ref: { tracker: string; id: string; url: string };
  /** The task's page, for the line that says where the rest is. */
  page: string | undefined;
}

const note = (target: Target): Promise<void> => noteOwnWrite(target.deps, target.orgId, { system: target.ticket.tracker, ticket: target.ticket.id, touch: true }, target.deps.log);

/**
 * Takes one of the task's comments, within the limits, and sends it. A normal comment may use all but the last of the task's comments; when it may not, the last one says where the rest is, once, and the comment is not sent (it stays in
 * the root comment, which is edited in place and has no limit of its own beyond its edits). The counters are taken in one conditional update each and given back when nothing was written or the send fails.
 */
async function withinLimits(target: Target, input: { reserved: boolean; claimName: string }, write: () => Promise<TicketWriteOutcome>): Promise<TicketWriteOutcome> {
  const { deps, orgId, taskId } = target;
  const now = deps.now();
  const hour = ticketUpdateCallsKey(orgId, target.ticket.tracker, hourOf(now));
  const spent: DocumentKey[] = [];
  const refund = async (): Promise<void> => { for (const counter of spent.splice(0)) await giveBack(deps, counter).catch(() => undefined); };
  try {
    if (!(await countWithin(deps, countKey(taskId), input.reserved ? TICKET_UPDATES_PER_TASK : NORMAL_COMMENTS, Math.floor(now / 1000) + KEPT_SECONDS))) {
      deps.log?.("ticket_update.task_limit", { orgId, taskId, tracker: target.ticket.tracker, reserved: input.reserved });
      await settle(deps, taskId, input.claimName, "capped");
      if (!input.reserved) await postCapLine(target);
      return "capped";
    }
    spent.push(countKey(taskId));
    if (!(await countWithin(deps, hour, TICKET_UPDATES_PER_HOUR, Math.floor(now / 1000) + 2 * 3600))) {
      deps.log?.("ticket_update.rate_limited", { orgId, taskId, tracker: target.ticket.tracker });
      await refund();
      // Owed again: the claim is given back, so the next change tells it.
      await release(deps, taskId, input.claimName);
      return "rate_limited";
    }
    spent.push(hour);
    const outcome = await write();
    if (outcome !== "posted") await refund();
    return outcome;
  } catch (error) {
    await refund();
    await release(deps, taskId, input.claimName);
    throw error;
  }
}

/** The last of a task's comments: "More on the Rovara page: <link>". Once per task (a claim), through the same counter (the last of the twelve), and never a fault of the notice that met the limit. */
async function postCapLine(target: Target): Promise<void> {
  const { deps, taskId, orgId } = target;
  const claimed = await claim(deps, taskId, "capped");
  if (claimed !== "claimed") return;
  const now = deps.now();
  try {
    if (!(await countWithin(deps, countKey(taskId), TICKET_UPDATES_PER_TASK, Math.floor(now / 1000) + KEPT_SECONDS))) { await settle(deps, taskId, "capped", "capped"); return; }
    await note(target);
    const page = target.page === undefined ? undefined : plainHttpsLink(target.page);
    const posted = await sendTicketComment(target.tracker, target.ref, `More on the Rovara page${page === undefined ? "." : `: ${page}`}`, deps.scope, { key: `ticket_update:${taskId}:capped`, requirePrivate: true })
      .then(() => "posted", (error: unknown) => { if (isFinal(error)) return refusalOf(error); throw error; });
    if (posted !== "posted") await giveBack(deps, countKey(taskId)).catch(() => undefined);
    await settle(deps, taskId, "capped", posted);
    deps.log?.("ticket_update.cap_line", { orgId, taskId, tracker: target.ticket.tracker, outcome: posted });
  } catch (error) {
    await giveBack(deps, countKey(taskId)).catch(() => undefined);
    await release(deps, taskId, "capped");
    throw error;
  }
}

async function afterWrite(target: Target, posted: string): Promise<TicketWriteOutcome> {
  if (posted === "needs_write_access") await noteWriteAccessMissing(target.deps, target.orgId, target.ticket.tracker).catch(() => undefined);
  else if (posted === "posted") await noteWriteAccessOk(target.deps, target.orgId, target.ticket.tracker).catch(() => undefined);
  return posted === "posted" ? "posted" : fixed(posted);
}

/** One claimed, limited, flat comment (a comment of its own, a reply or the fixed comment of a moment). */
async function sendClaimed(target: Target, input: { claimName: string; reserved: boolean; text: string | ((moved: string | undefined) => string); parentId?: string | undefined; before?: () => Promise<string | undefined> }): Promise<TicketWriteOutcome> {
  const { deps, taskId } = target;
  const claimed = await claim(deps, taskId, input.claimName);
  if (claimed === "done") return "already_sent";
  if (claimed === "busy") throw new Error("ticket update in flight");
  return withinLimits(target, { reserved: input.reserved, claimName: input.claimName }, async () => {
    await note(target);
    const moved = input.before === undefined ? undefined : await input.before();
    const text = typeof input.text === "function" ? input.text(moved) : input.text;
    const posted = await sendTicketComment(target.tracker, target.ref, text, deps.scope, { key: `ticket_update:${taskId}:${input.claimName}`, requirePrivate: true, ...(input.parentId === undefined ? {} : { parentId: input.parentId }) })
      .then(() => "posted", (error: unknown) => { if (isFinal(error)) return refusalOf(error); throw error; });
    const outcome = await afterWrite(target, posted);
    await settle(deps, taskId, input.claimName, outcome === "posted" ? "posted" : posted);
    deps.log?.("ticket_update.sent", { orgId: target.orgId, taskId, tracker: target.ticket.tracker, outcome });
    return outcome;
  });
}

/** The status move of a moment: once per moment, counted against the hourly limit, noted before it is written. Answers the status it moved to, or undefined. */
async function moveStatus(target: Target, input: { moment: TicketUpdateMoment; key: string; status: string }): Promise<string | undefined> {
  const { deps, orgId, taskId, tracker } = target;
  if (tracker.setStatusByName === undefined) return undefined;
  const name = `status#${input.key}`;
  const claimed = await claim(deps, taskId, name);
  if (claimed === "busy") throw new Error("ticket update in flight");
  if (claimed === "done") return undefined;
  const now = deps.now();
  const hour = ticketUpdateCallsKey(orgId, target.ticket.tracker, hourOf(now));
  let spent = false;
  try {
    if (!(await countWithin(deps, hour, TICKET_UPDATES_PER_HOUR, Math.floor(now / 1000) + 2 * 3600))) { await settle(deps, taskId, name, "rate_limited"); return undefined; }
    spent = true;
    await note(target);
    const answer = await tracker.setStatusByName(target.ref, input.status, deps.scope).catch((error: unknown) => { if (isFinal(error)) return refusalOf(error); throw error; });
    if (answer !== "moved") { await giveBack(deps, hour).catch(() => undefined); spent = false; }
    if (answer === "needs_write_access") await noteWriteAccessMissing(deps, orgId, target.ticket.tracker).catch(() => undefined);
    else if (answer === "moved") await noteWriteAccessOk(deps, orgId, target.ticket.tracker).catch(() => undefined);
    await noteStatusAnswer({ store: deps.store, now: deps.now, log: deps.log }, { orgId, tracker: target.ticket.tracker, project: target.project, moment: input.moment, name: input.status, answer });
    await settle(deps, taskId, name, answer);
    return answer === "moved" ? input.status : undefined;
  } catch (error) {
    if (spent) await giveBack(deps, hour).catch(() => undefined);
    await release(deps, taskId, name);
    throw error;
  }
}

async function createRoot(target: Target, text: string): Promise<{ commentId: string } | TicketWriteOutcome> {
  const { deps, orgId, taskId, ticket } = target;
  const claimed = await claim(deps, taskId, "thread_root");
  if (claimed === "busy") return "busy";
  if (claimed === "done") {
    // An earlier delivery posted it (or was refused): the row it left says which.
    const state = await readState(deps, orgId, taskId);
    if (state?.commentId !== undefined) return { commentId: state.commentId };
    const seen = (await deps.store.get(claimKey(taskId, "thread_root")))?.["outcome"];
    return seen === "needs_write_access" || seen === "not_found" || seen === "not_connected" || seen === "no_comment_id" ? seen : "refused";
  }
  const now = deps.now();
  const made: { value: { commentId: string } | TicketWriteOutcome } = { value: "refused" };
  const outcome = await withinLimits(target, { reserved: false, claimName: "thread_root" }, async () => {
    await note(target);
    const posted = await sendTicketComment(target.tracker, target.ref, text, deps.scope, { key: `ticket_update:${taskId}:thread_root`, requirePrivate: true })
      .then((answer) => ({ ok: true as const, answer }), (error: unknown) => { if (isFinal(error)) return { ok: false as const, reason: refusalOf(error) }; throw error; });
    if (!posted.ok) {
      await afterWrite(target, posted.reason);
      await settle(deps, taskId, "thread_root", posted.reason);
      made.value = fixed(posted.reason);
      return fixed(posted.reason);
    }
    await noteWriteAccessOk(deps, orgId, ticket.tracker).catch(() => undefined);
    const commentId = posted.answer === undefined ? undefined : posted.answer.commentId;
    if (commentId === undefined) {
      // The tracker took the comment and gave no id: it cannot be edited, so the thread stays one comment.
      await deps.store.put({ item: { ...threadKey(taskId), entityType: "TICKET_THREAD", orgId, tracker: ticket.tracker, ticket: ticket.id, noId: true, rootEditedAt: now, rootEdits: 0, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(now / 1000) + KEPT_SECONDS } });
      await settle(deps, taskId, "thread_root", "no_comment_id");
      made.value = "no_comment_id";
      return "no_comment_id";
    }
    await deps.store.put({
      item: { ...threadKey(taskId), entityType: "TICKET_THREAD", orgId, tracker: ticket.tracker, ticket: ticket.id, commentId, rootHash: sha(text), rootEditedAt: now, rootEdits: 0, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(now / 1000) + KEPT_SECONDS },
    });
    await settle(deps, taskId, "thread_root", "posted");
    deps.log?.("ticket_thread.root_posted", { orgId, taskId, tracker: ticket.tracker });
    made.value = { commentId };
    return "posted";
  });
  return outcome === "posted" ? made.value : outcome;
}

async function editRoot(target: Target, input: { text: string; commentId: string; state: ThreadState; loud: boolean }): Promise<TicketWriteOutcome> {
  const { deps, orgId, taskId, ticket, tracker } = target;
  const hash = sha(input.text);
  // The same words again is no edit (two deliveries, or a refresh that changed nothing).
  if (input.state.rootHash === hash) return "unchanged";
  const now = deps.now();
  if (input.state.rootEdits >= THREAD_ROOT_EDITS_PER_TASK) return "edit_limit";
  // A stop, a plan waiting and the end are never held back by the minute's gap, so the last state of a task always lands; every other edit waits for it and is told by the next change.
  const gap = input.loud ? 0 : THREAD_ROOT_EDIT_GAP_MS;
  if (now - input.state.rootEditedAt < gap) return "busy";
  // One edit at a time: a lease on the thread row, so two runs that meet do not write over each other. The gap and the cap are part of the lease's own condition.
  const myLease = now + LEASE_MS;
  const leased = await deps.store.update({
    key: threadKey(taskId), ops: [change.set("editLease", myLease)],
    condition: when.and(when.present(), when.or(when.notExists("editLease"), when.lt("editLease", now)), when.lt("rootEditedAt", now - gap + 1), when.lt("rootEdits", THREAD_ROOT_EDITS_PER_TASK)),
  });
  if (!leased.applied) return "busy";
  const hour = ticketUpdateCallsKey(orgId, `${ticket.tracker}-edits`, hourOf(now));
  let spent = false;
  try {
    if (!(await countWithin(deps, hour, THREAD_ROOT_EDITS_PER_HOUR, Math.floor(now / 1000) + 2 * 3600))) {
      deps.log?.("ticket_thread.rate_limited", { orgId, taskId, tracker: ticket.tracker, what: "root_edit" });
      return "rate_limited";
    }
    spent = true;
    await note(target);
    const written = await sendTicketCommentEdit(tracker, target.ref, input.commentId, input.text, deps.scope).then(() => ({ ok: true as const }), (error: unknown) => { if (isFinal(error)) return { ok: false as const, reason: refusalOf(error) }; throw error; });
    if (!written.ok) {
      await giveBack(deps, hour).catch(() => undefined);
      spent = false;
      return afterWrite(target, written.reason);
    }
    await noteWriteAccessOk(deps, orgId, ticket.tracker).catch(() => undefined);
    await deps.store.update({ key: threadKey(taskId), ops: [change.set("rootHash", hash), change.set("rootEditedAt", now), change.add("rootEdits", 1)], condition: when.present() });
    deps.log?.("ticket_thread.root_edited", { orgId, taskId, tracker: ticket.tracker });
    return "edited";
  } catch (error) {
    if (spent) await giveBack(deps, hour).catch(() => undefined);
    throw error;
  } finally {
    await deps.store.update({ key: threadKey(taskId), ops: [change.remove("editLease")], condition: when.eq("editLease", myLease) }).catch(() => undefined);
  }
}

async function sendRoot(target: Target, text: string, loud: boolean): Promise<TicketWriteOutcome> {
  const { deps, orgId, taskId, ticket } = target;
  const state = await readState(deps, orgId, taskId);
  // A thread another ticket began is never written to from this one (the ticket a task started from does not change; a row that says otherwise is not trusted).
  if (state !== undefined && (state.tracker !== ticket.tracker || state.ticket !== ticket.id)) return "thread_elsewhere";
  if (state?.noId === true) return "no_comment_id";
  if (state?.commentId === undefined) {
    const created = await createRoot(target, text);
    return typeof created === "string" ? created : "posted";
  }
  return editRoot(target, { text, commentId: state.commentId, state, loud });
}

/** Writes one notice of a ticket. Returns what it did; throws only a fault that may pass (the notice is then owed again). */
export async function writeTicketNotice(deps: TicketUpdatesDependencies, binding: Extract<Binding, { kind: "ticket" }>, taskId: string, body: { key: string; why: "change" | "loud" } & TicketNoticeBody, page: string | undefined): Promise<TicketWriteOutcome> {
  const target: Target = { deps, orgId: binding.orgId, taskId, project: binding.project, ticket: binding.ticket, tracker: binding.tracker, ref: { tracker: binding.ticket.tracker, id: binding.ticket.id, url: binding.ticket.url }, page };
  switch (body.mode) {
    case "root": return sendRoot(target, body.text, body.why === "loud");
    case "reply": {
      const state = await readState(deps, target.orgId, taskId);
      // A reply goes under the root; a root that was not written (refused, elsewhere, no id) leaves it for the next run.
      if (state?.commentId === undefined) return "no_root";
      return sendClaimed(target, { claimName: `reply#${sha(body.key)}`, reserved: body.reserved, text: body.text, parentId: state.commentId });
    }
    case "comment": return sendClaimed(target, { claimName: body.key, reserved: false, text: body.text });
    case "moment": {
      const status = body.status;
      const text = (moved: string | undefined): string => ticketUpdateText({ moment: body.moment, title: body.words.title, pullRequests: body.words.pullRequests, status: moved, verdict: body.words.verdict, evalLine: body.words.evalLine, setupLine: body.words.setupLine });
      return sendClaimed(target, { claimName: body.key, reserved: false, text, ...(status === undefined ? {} : { before: () => moveStatus(target, { moment: body.moment, key: body.key, status }) }) });
    }
    case "status": { await moveStatus(target, { moment: body.moment, key: body.key.replace(/^status#/u, ""), status: body.status }); return "posted"; }
  }
}

/** The Linear sink in comment mode: a ticket's notices, written through its tracker. */
export function linearCommentSink(deps: TicketUpdatesDependencies): Sink {
  return {
    async send(binding, notice, meta) {
      if (binding.kind !== "ticket" || notice.target !== "ticket") throw new Error("a ticket sink takes only ticket notices");
      const outcome = await writeTicketNotice(deps, binding, meta.taskId, notice, binding.ctx?.taskUrl);
      // Over an hourly limit the notice is OWED, not done: it throws, so the place's `Seen` (and the stop it was last told of) is not moved past a comment that was never written, and it is tried again after the limit passes.
      if (outcome === "rate_limited") throw new Error("the ticket write is over its limit for now");
    },
  };
}

