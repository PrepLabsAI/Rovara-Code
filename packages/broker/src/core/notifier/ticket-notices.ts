// ONE-PLAN 1211: the Linear sink's COMMENT mode, decided. What a ticket is owed for a change of its task's view, from the view and the ticket's facts (`ticket-facts.ts`): a pure function, like the rest of `decide.ts`. It keeps what the old ticket-update
// sender did and the words it used:
//   - the project's level: `status_only` writes one fixed comment per moment (the title, the moment, the pull request); above it ONE root comment is edited in place and replies are written when a person must act or a decision was made (the
//     words are `ticket-updates/thread-render.ts`'s, drawn from the task log), "full" by default;
//   - a plan is "Approve on the Rovara page: <link>" (a ticket cannot approve), nothing carries a dollar figure, the proof line is the level and the method only;
//   - the status move per moment, once, when the project asks for it;
//   - a comment of its own for a stop (the words table's sentence, never a secret or a figure), for going on again, for a queued task and for one stopped at the re-check, and the setup warning.
// A ticket with an agent session follows the session's activities instead (`quiet`): it gets only the status moves. Nothing here sends, claims or counts: the sink does (`ticket-sink.ts`), which also holds the limits.
import { createHash } from "node:crypto";
import type { TaskLogEntry, TaskView, TicketUpdateMoment } from "@agentx/contracts";
import { QUEUED_WORDS_OF, isTicketQueuedWords, queueStoppedSharedWords, queueTicketText } from "../ticket-updates/queue-words.js";
import { ticketStopIdOf, ticketStopOf, ticketStopText } from "../ticket-updates/stop-notice.js";
import { inertTicketLine, inertTicketTitle, plainHttpsLink } from "../ticket-updates/text.js";
import { renderReplies, renderRoot, visibleEntries } from "../ticket-updates/thread-render.js";
import type { MomentWords, Notice, Seen } from "./decide.js";
import type { TicketFacts } from "./ticket-facts.js";
import { answerLines, proofLine } from "./render.js";
import { RESUMED_SENTENCE, saidHeadlineOf, statusWordOf } from "./words.js";

type TicketNotice = Extract<Notice, { target: "ticket" }>;
const sha = (text: string, length = 24): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, length);

/** The moment of the ticket's own words the view is at, or undefined (a queued task, an answered question). */
export function momentOfView(view: TaskView): TicketUpdateMoment | undefined {
  if (view.status === "done") return view.outcome === "merged" ? "merged" : view.outcome === "closed" ? "closed" : undefined;
  if (view.status === "queued") return undefined;
  if (view.wait?.code === "PLAN_APPROVAL" || view.card !== undefined) return "plan_ready";
  if (view.prs.length > 0 && view.stage === "pull_request") return "pr_opened";
  return "started";
}

/**
 * Every moment the view says, oldest first. A pull request that opened and merged between two runs (or whose notice was retried after the merge) still gets its own "pull request opened" comment, with its link, BEFORE the merged one:
 * the moment is said whenever the view holds a pull request, keyed by the set of requests, so it is said once.
 */
export function momentsOfView(view: TaskView): TicketUpdateMoment[] {
  const main = momentOfView(view);
  return view.status !== "queued" && view.prs.length > 0 && main !== "pr_opened" ? ["pr_opened", ...(main === undefined ? [] : [main])] : main === undefined ? [] : [main];
}

/** The claim name of a moment: once per moment, per set of pull requests for the pull request, per plan revision for the plan. */
export function momentKeyOf(moment: TicketUpdateMoment, view: TaskView): string {
  if (moment === "pr_opened") return `pr_opened#${sha(view.prs.map((pr) => `${pr.repo}#${String(pr.number)}`).join(","))}`;
  if (moment === "plan_ready") return `plan_ready#v${String(view.version)}`;
  return moment;
}

const LOUD = new Set(["needs_you", "done", "stopped"]);

/** The task log's entries with the pull requests the view says now (the view is the newer word: a request that opened since the log was written, or was never written to it, is on the ticket all the same). The key is the log entry's own, so the same set is one reply. */
function withViewPullRequests(entries: readonly TaskLogEntry[], view: TaskView): TaskLogEntry[] {
  const urls = view.prs.flatMap((pr) => plainHttpsLink(pr.url) ?? []);
  if (urls.length === 0) return [...entries];
  const key = `pr:${sha(view.prs.map((pr) => `${pr.repo}#${String(pr.number)}`).join(","), 12)}`;
  return [...entries.filter((entry) => entry.kind !== "pr"), { key, at: new Date(view.updatedAt).toISOString(), kind: "pr", urls }];
}

interface Draft {
  prev: Seen | undefined;
  next: TaskView;
  facts: TicketFacts;
  why: "change" | "loud";
  page: string | undefined;
  /** The moments the view says, each with its claim name and the status the project moves the ticket to for it. */
  moments: Array<{ moment: TicketUpdateMoment; key: string; status: string | undefined }>;
}

const own = (draft: Draft, key: string, text: string): TicketNotice => ({ target: "ticket", mode: "comment", why: draft.why, key, text });

/** The status moves of the moments, when the project moves statuses and names one for each. */
function statusMoves(draft: Draft): TicketNotice[] {
  return draft.moments.flatMap(({ moment, key, status }): TicketNotice[] => (draft.facts.changeStatus && status !== undefined ? [{ target: "ticket", mode: "status", why: draft.why, key: `status#${key}`, moment, status }] : []));
}

/** A task that waits in its person's queue, or was stopped at the re-check instead: its own sentence, one comment, no status move. */
function queueNotices(draft: Draft): TicketNotice[] {
  const { next, facts, page } = draft;
  const out: TicketNotice[] = [];
  if (next.status === "queued") out.push(own(draft, "started#queue_queued", queueTicketText({ kind: "queued", text: isTicketQueuedWords(next.headline) ? next.headline : QUEUED_WORDS_OF(next.headline) }, facts.title, page)));
  if (facts.queueStopped !== undefined) out.push(own(draft, "started#queue_stopped", queueTicketText({ kind: "stopped", text: queueStoppedSharedWords(facts.queueStopped) }, facts.title, page)));
  return out;
}

/** The fixed comment of each moment at `status_only`, with the status move folded into it when the project asks. */
function momentNotices(draft: Draft): TicketNotice[] {
  const { next, facts } = draft;
  return draft.moments.map(({ moment, key, status }): TicketNotice => {
    const words: MomentWords = {
      title: facts.title, pullRequests: moment === "pr_opened" ? next.prs.map((pr) => pr.url) : [],
      ...(facts.ready?.verdict === undefined ? {} : { verdict: facts.ready.verdict }), ...(facts.ready?.evalLine === undefined ? {} : { evalLine: facts.ready.evalLine }),
      ...(moment === "pr_opened" && facts.trustLine !== undefined ? { setupLine: facts.trustLine } : {}),
    };
    return { target: "ticket", mode: "moment", why: draft.why, key, moment, words, ...(facts.changeStatus && status !== undefined ? { status } : {}) };
  });
}

/** The thread above `status_only`: the root edited in place (its state is the view's), and a reply for each thing a person must act on or that was decided. */
function threadNotices(draft: Draft): TicketNotice[] {
  const { next, facts, page } = draft;
  const proof = next.prs.length > 0 ? proofLine(next) : undefined;
  const entries = visibleEntries(facts.level, withViewPullRequests(facts.entries, next), facts.since);
  const root: TicketNotice = {
    target: "ticket", mode: "root", why: draft.why, key: "thread_root",
    text: renderRoot({ title: facts.title, level: facts.level, entries, taskUrl: page, proof, state: { words: `${statusWordOf(next)}: ${saidHeadlineOf(next)}`, at: next.updatedAt }, ...(next.card === undefined ? {} : { card: next.card }) }),
  };
  const planReady = next.wait?.code === "PLAN_APPROVAL" || next.card !== undefined ? { key: `plan_ready#v${String(next.version)}`, at: next.updatedAt, ...(next.card === undefined ? {} : { card: next.card }), ...(next.adminWait === undefined ? {} : { adminWait: true }) } : undefined;
  const replies = renderReplies({ title: facts.title, level: facts.level, entries, taskUrl: page, proof, planReady }).filter((reply) => facts.since === undefined || reply.at >= facts.since);
  return [...statusMoves(draft), root, ...replies.map((draft2): TicketNotice => ({ target: "ticket", mode: "reply", why: draft.why, key: draft2.key, text: draft2.text, reserved: draft2.reserved }))];
}

/**
 * E-5: a question-only task's answer on the ticket: one comment of its own, whatever the level (a thread's state line alone says "Done" and the answer is the point). Once per task (the key). A session that follows the task
 * (`quiet`) gets it as the response activity (`renderLinearActivity`), not here.
 */
function answerNotices(draft: Draft): TicketNotice[] {
  const { next, facts, page } = draft;
  const lines = next.outcome === "answered" ? answerLines(next, { cut: 0 }, 3_800) : undefined;
  if (lines === undefined) return [];
  const link = page === undefined ? [] : [`Full detail: ${page}`];
  return [own(draft, "answered", [`Rovara answered "${inertTicketTitle(facts.title)}":`, ...lines.flatMap((block) => block.split("\n").map((line) => inertTicketLine(line, 2_000))), ...link].join("\n"))];
}

/** A stop, and going on again: one comment each per stop, whatever the level; and the setup warning. */
function stopNotices(draft: Draft): TicketNotice[] {
  const { prev, next, facts, page } = draft;
  const stopId = ticketStopIdOf(facts.workflow);
  const stop = ticketStopOf(facts.workflow);
  const out: TicketNotice[] = [];
  if (stop !== undefined && stopId !== undefined && prev?.stop !== stopId) out.push(own(draft, `stopped#${sha(`${stopId}:${String(prev?.version ?? 0)}`)}`, ticketStopText(stop, page)));
  else if (stopId === undefined && prev?.stop !== undefined && (facts.workflow?.state === "RUNNING" || facts.workflow?.state === "READY") && next.status !== "done") out.push(own(draft, `resumed#${sha(`${prev.stop}:${String(prev.version)}`)}`, RESUMED_SENTENCE));
  if (facts.setupWarning !== undefined) out.push(own(draft, facts.setupWarning.key, facts.setupWarning.text));
  return out;
}

export function ticketNotices(input: { prev: Seen | undefined; next: TaskView; ctx: { ticket?: TicketFacts | undefined; taskUrl?: string | undefined } }): TicketNotice[] {
  const { prev, next } = input;
  const facts = input.ctx.ticket;
  if (facts === undefined) return [];
  const draft: Draft = {
    prev, next, facts, why: LOUD.has(next.status) ? "loud" : "change", page: input.ctx.taskUrl === undefined ? undefined : plainHttpsLink(input.ctx.taskUrl),
    moments: momentsOfView(next).map((moment) => ({ moment, key: momentKeyOf(moment, next), status: facts.statuses[moment] })),
  };
  // Off, or a session already tells the words: only the status move.
  if (!facts.comments || facts.quiet) return statusMoves(draft);
  return [...queueNotices(draft), ...answerNotices(draft), ...(facts.level === "status_only" ? momentNotices(draft) : threadNotices(draft)), ...stopNotices(draft)];
}
