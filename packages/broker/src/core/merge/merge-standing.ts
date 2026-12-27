// Batch A L1 (DEEP-CHECK-1215 cluster A): the ONE merge standing of a pull request head.
//
// Before this, "ready" was worked out in four places that could disagree: the stored `readyAt`, the merge card (computed live on every page read), the "Rovara" Check (computed at pass time, with its own copy of
// the growth rule) and the Slack/Linear/web notice (the view plus a 10-minute hold). Beta 2026-12-15 (NC2) showed the cost: the card said Ready while the Check on GitHub said neutral, and nothing ever repaired it.
//
// Now:
//   - `computeMergeStanding` is the one function that decides. It takes every fact that decides the colour (the task waits, the pull requests read ready, a grown change's reviews, the proof, the repository's CI, the code
//     host's own hold, a Rovara problem, the full suite, a failed rerun) and answers `{ proof, ready }`. `ready` IS "the Check is green": it is read off the same table (`rovaraCheckOf`), so the two can never differ.
//   - The merge sweep computes it once per pull request per pass (`readStandingFacts` reads the facts once, with the task record the row already holds) and stores it on the head's record (`MergeStandingRecord`, the
//     `ROVARA_CHECK` partition, in the store the pass's bookkeeping uses). A proof that cannot be read is no answer: the stored standing stays as it was (owner decision 3).
//   - The card, the Check, the notice and the merge-ready stamp READ that record. None of them computes readiness on its own (`personMergeView`, `syncSummaryCheck`, `mergeNoticeHeld`, `readyAt` on the record).
//   - A notice that says the pull request is ready (or what Review is needed) waits until the Check on GitHub was confirmed to show the stored standing (the Check was read back, or seen on the next pass): no timer.
import { createHash } from "node:crypto";
import {
  MERGE_ASK_TABLE, companyScoped, mergeAskOfStanding, mergePendingWordsOf, rovaraCheckOf, rovaraProofOf, type DocumentStore, type MergeHostHold, type OrgId, type ProofSummary, type RovaraCheckFullSuite, type RovaraCheckInput, type RovaraCheckProblem,
  type MergeTrackingItem, type RovaraCheckProofStanding, type TaskView,
} from "@agentx/contracts";
import { readMergeTracking } from "./store.js";

/** The proof as the standing takes it: the task's proof record, none at all, a count still waiting on the code host's file list, or a read that failed (no answer: nothing is stored from it). */
export type MergeStandingProof = { kind: "summary"; summary: ProofSummary } | { kind: "no_record" } | { kind: "count_held" } | { kind: "unread" };

/** Every fact the standing of one pull request head is made of. */
export interface MergeStandingFacts {
  /** The task waits for its merge (WAIT_FOR_MERGE, WAITING) and is neither closed nor released. */
  taskWaits: boolean;
  /** Every pull request of the task reads ready by the one reading (`readyToMerge`: open, not a draft, CI, reviews, no conflict, Rovara's head). */
  pullRequestsReady: boolean;
  /** A change that grew still owes the higher level's reviews on its heads. */
  growthOwed: boolean;
  proof: MergeStandingProof;
  /** The repository has no CI at all, for the proof's own rule (`mergeNoCiOf`). */
  noCi: boolean;
  /** What the code host's own merge rules hold, if anything. */
  hostHold?: MergeHostHold | undefined;
  /** Rovara has judged this head (it marked the pull request ready for review and the task waits): a head Rovara is still working on is not judged (the Check says it is checking). */
  judged: boolean;
  ci: RovaraCheckInput["ci"];
  /** Why `ci` is `none` when it is "nothing ran on this pull request" and not "no CI on this repository" (the tracking item's `ciNoneReason`). */
  noCiReason?: RovaraCheckInput["noCiReason"];
  ciMode: RovaraCheckInput["ciMode"];
  problem?: RovaraCheckProblem | undefined;
  fullSuite: RovaraCheckFullSuite;
  agentRerun?: "failed" | "partly" | undefined;
}

/** The standing of one head: the proof as every reader shows it, and whether it is Ready to merge (the Check is green exactly then). */
export interface MergeStanding {
  proof: RovaraCheckProofStanding;
  judged: boolean;
  ready: boolean;
  hostHold?: MergeHostHold | undefined;
  /** What the Check says beyond the proof (the same facts, kept so the Check is a projection of the record alone). */
  check: Pick<RovaraCheckInput, "ci" | "noCiReason" | "ciMode" | "fullSuite"> & { problem?: RovaraCheckProblem | undefined; agentRerun?: "failed" | "partly" | undefined };
  digest: string;
}

/** The Check's input for a standing (the clocks are the caller's: they only decide when an unfinished Check gives up, never the colour). */
export function checkInputOf(standing: MergeStanding, clocks: { firstSeenAtMs: number; nowMs: number }): RovaraCheckInput {
  const { check } = standing;
  return {
    proof: standing.judged ? standing.proof : { kind: "not_judged" }, ci: check.ci, ...(check.noCiReason === undefined ? {} : { noCiReason: check.noCiReason }), ciMode: check.ciMode, fullSuite: check.fullSuite, firstSeenAtMs: clocks.firstSeenAtMs, nowMs: clocks.nowMs,
    ...(check.problem === undefined ? {} : { problem: check.problem }), ...(check.agentRerun === undefined ? {} : { agentRerun: check.agentRerun }),
  };
}

const digestOfStanding = (standing: Omit<MergeStanding, "digest">): string => createHash("sha256").update(JSON.stringify([standing.proof, standing.judged, standing.ready, standing.hostHold ?? null, standing.check])).digest("hex");

/**
 * THE one computation. Undefined when the proof could not be read: that is no answer, and nobody may store, show or write one from it. `ready` is read off the Check's own table with the same input, so "Ready" and "the Check
 * is green" are one fact by construction.
 */
export function computeMergeStanding(facts: MergeStandingFacts): MergeStanding | undefined {
  // A proof whose count still waits on the code host's list of changed files is not read yet either: no answer, never "has not finished reading the proof" written as a result.
  if (facts.proof.kind === "unread" || facts.proof.kind === "count_held") return undefined;
  const notReady = !facts.taskWaits || !facts.pullRequestsReady || facts.growthOwed;
  const proof = rovaraProofOf(facts.proof.kind === "summary" ? facts.proof.summary : undefined, { noCi: facts.noCi, noRecord: facts.proof.kind === "no_record", hostHold: facts.hostHold !== undefined, notReady });
  return standingOf(proof, facts.hostHold, facts);
}

/** The standing of a proof standing with the rest of the facts: `ready` read off the Check's own table. */
function standingOf(proof: RovaraCheckProofStanding, hostHold: MergeHostHold | undefined, facts: Pick<MergeStandingFacts, "taskWaits" | "judged" | "ci" | "noCiReason" | "ciMode" | "fullSuite" | "problem" | "agentRerun">): MergeStanding {
  const check = { ci: facts.ci, ...(facts.noCiReason === undefined ? {} : { noCiReason: facts.noCiReason }), ciMode: facts.ciMode, fullSuite: facts.fullSuite, ...(facts.problem === undefined ? {} : { problem: facts.problem }), ...(facts.agentRerun === undefined ? {} : { agentRerun: facts.agentRerun }) };
  const judged = facts.judged && facts.taskWaits;
  const draft = { proof, judged, ready: false, ...(hostHold === undefined ? {} : { hostHold }), check };
  const ready = judged && rovaraCheckOf(checkInputOf({ ...draft, digest: "" }, { firstSeenAtMs: 0, nowMs: 0 })).conclusion === "success";
  const standing = { ...draft, ready };
  return { ...standing, digest: digestOfStanding(standing) };
}

/** The facts of a pass whose proof could not be read: everything else it read. `taskFactsRead` false: the task-wide facts (the pull requests ready, a grown change, no CI, the host's hold) could not be read either. */
export type UnreadProofFacts = Omit<MergeStandingFacts, "proof" | "noCi"> & { taskFactsRead: boolean };

/**
 * Review of #2237: a proof that cannot be read is no answer about the PROOF, but the pass read everything else. A stored READY standing of the same head is withdrawn when what this pass did read says it can no longer
 * be Ready (the task stopped waiting, CI no longer passing, a Rovara problem, a full suite, a failed rerun, the pull requests no longer ready, a grown change owing reviews, the code host's hold): the last proof read is kept,
 * the rest is this pass's. Without it a Ready (and a green Check) outlived a failing CI for as long as the proof could not be read. It never makes a standing Ready: undefined when nothing changes.
 */
export function demotedStanding(prior: MergeStanding, facts: UnreadProofFacts): MergeStanding | undefined {
  if (!prior.ready) return undefined;
  const notReady = !facts.taskWaits || (facts.taskFactsRead && (!facts.pullRequestsReady || facts.growthOwed));
  const hostHold = facts.taskFactsRead ? facts.hostHold : prior.hostHold;
  const held = hostHold !== undefined && prior.proof.state !== "checking" && prior.proof.state !== "failed";
  const proof: RovaraCheckProofStanding = { ...prior.proof, ...(held ? { state: "host_blocked" as const } : {}), ...(notReady ? { notReady: true as const } : {}) };
  const standing = standingOf(proof, hostHold, facts);
  return standing.ready ? undefined : standing;
}

/** The same standing for a task that no longer waits (closed, stopped, moved on): not judged, never ready. */
export function withdrawnStanding(standing: MergeStanding): MergeStanding {
  const { digest: _old, ...rest } = standing;
  void _old;
  const withdrawn = { ...rest, judged: false, ready: false };
  return { ...withdrawn, digest: digestOfStanding(withdrawn) };
}

// ---- the stored record

export const MERGE_STANDING_ENTITY = "ROVARA_CHECK";

/** What the record keeps of the standing (the record itself is the head's `SummaryCheckRecord`: one record per pull request, its head, the standing and the Check that shows it). */
export interface StoredMergeStanding extends MergeStanding {
  /** When this standing was computed. */
  at: number;
  /** When the head first read Ready (kept while it stays ready on the same head; absent while it is not ready). The one merge-ready stamp. */
  readyAt?: number;
}

const STATES = new Set(["proven", "partly", "none", "could_not_check", "failed", "checking", "host_blocked"]);
/** A stored standing, or undefined for anything that does not fit (never read as ready). */
export function storedStandingOf(value: unknown): StoredMergeStanding | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const proof = raw["proof"] as Record<string, unknown> | undefined;
  const check = raw["check"] as Record<string, unknown> | undefined;
  if (proof?.["kind"] !== "standing" || typeof proof["state"] !== "string" || !STATES.has(proof["state"]) || check === undefined || typeof raw["digest"] !== "string" || typeof raw["at"] !== "number") return undefined;
  if (typeof raw["ready"] !== "boolean" || typeof raw["judged"] !== "boolean") return undefined;
  return {
    proof: proof as unknown as RovaraCheckProofStanding, judged: raw["judged"], ready: raw["ready"], digest: raw["digest"], at: raw["at"], check: check as unknown as MergeStanding["check"],
    ...(typeof raw["hostHold"] === "string" ? { hostHold: raw["hostHold"] as MergeHostHold } : {}),
    ...(typeof raw["readyAt"] === "number" ? { readyAt: raw["readyAt"] } : {}),
  };
}

/** The next stored standing from a new computation: the merge-ready stamp is kept while the same head stays ready, set when it first reads ready, and dropped when it is not. */
export function nextStoredStanding(computed: MergeStanding, prior: StoredMergeStanding | undefined, sameHead: boolean, now: number): StoredMergeStanding {
  const keep = sameHead && prior?.ready === true ? prior.readyAt : undefined;
  return { ...computed, at: now, ...(computed.ready ? { readyAt: keep ?? now } : {}) };
}

/** The pull request's record key (the same as the Check's). */
export const mergeStandingPk = (orgId: OrgId): string => companyScoped(orgId, MERGE_STANDING_ENTITY);

interface HeadRecordView { headSha: string; standing?: StoredMergeStanding; checkOff: boolean; noPermission: boolean; confirmed: boolean; firstSeenAtMs?: number }

/** The head records of a task's pull requests, by `repositoryId#number`. */
async function headRecordsOf(store: Pick<DocumentStore, "query">, orgId: OrgId, taskId: string): Promise<Map<string, HeadRecordView>> {
  const page = await store.query({ pk: mergeStandingPk(orgId), sk: { op: "beginsWith", prefix: `${taskId}#` }, limit: 50 });
  const found = new Map<string, HeadRecordView>();
  for (const item of page.items) {
    if (item["orgId"] !== orgId || item["taskId"] !== taskId || typeof item["repositoryId"] !== "string" || typeof item["number"] !== "number" || typeof item["headSha"] !== "string") continue;
    const standing = storedStandingOf(item["standing"]);
    found.set(`${item["repositoryId"]}#${String(item["number"])}`, {
      headSha: item["headSha"], ...(standing === undefined ? {} : { standing }), checkOff: item["checkOff"] === true, ...(typeof item["firstSeenAtMs"] === "number" ? { firstSeenAtMs: item["firstSeenAtMs"] } : {}),
      // Confirmed: GitHub was seen showing the Check last written, and that Check was built from the standing stored now.
      noPermission: typeof item["noPermissionAtMs"] === "number", confirmed: item["confirmedDigest"] !== undefined && item["confirmedDigest"] === item["digest"] && standing !== undefined && item["shownStanding"] === standing.digest,
    });
  }
  return found;
}

/** The stored standings of the task's open pull requests at their current heads. `complete`: every open pull request has one for the head it is tracked at (a missing one is never read as ready). */
export interface TaskStandings { standings: Array<{ repositoryId: string; number: number; standing: StoredMergeStanding; checkConfirmed: boolean; /** When Rovara first saw this head (the Check's clock): absent on a record written before. */ firstSeenAtMs?: number }>; complete: boolean; open: number; /** When the earliest open pull request was marked ready, else first seen, else last observed (ms): when the task began to wait for its merge, as far as the records say. */ since?: number }

export async function readTaskStandings(store: Pick<DocumentStore, "query">, orgId: OrgId, taskId: string, /** The task's merge tracking when the caller has already read it (the standing's facts read it once): not read again. */ tracked?: readonly MergeTrackingItem[]): Promise<TaskStandings> {
  const items = (tracked ?? await readMergeTracking(store, taskId, orgId)).filter((item) => item.state === "open");
  const records = items.length === 0 ? new Map<string, HeadRecordView>() : await headRecordsOf(store, orgId, taskId);
  const standings: TaskStandings["standings"] = [];
  for (const item of items) {
    const record = records.get(`${item.repositoryId}#${String(item.number)}`);
    if (record?.standing === undefined || record.headSha !== item.headSha) continue;
    // The Check is confirmed when GitHub was seen showing the stored standing, or when there is no Check to wait for (the gate is off, or the install refused the permission). A Check that is on and was never written is not.
    standings.push({ repositoryId: item.repositoryId, number: item.number, standing: record.standing, checkConfirmed: record.checkOff || record.noPermission || record.confirmed, ...(record.firstSeenAtMs === undefined ? {} : { firstSeenAtMs: record.firstSeenAtMs }) });
  }
  // When the task began to wait, as far as the records say: the pull request's ready stamp, else when Rovara first saw its head (the Check's record), else when the tracking row was last observed. Every open pull request has at least
  // the last, so the notice's hold can always be dated and always expires.
  const stamps = items.map((item) => {
    const first = records.get(`${item.repositoryId}#${String(item.number)}`)?.firstSeenAtMs;
    return item.readyAt !== undefined ? Date.parse(item.readyAt) : first ?? Date.parse(item.observedAt);
  }).filter((at) => !Number.isNaN(at));
  return { standings, complete: items.length > 0 && standings.length === items.length, open: items.length, ...(stamps.length === 0 ? {} : { since: Math.min(...stamps) }) };
}

/** The task's standing as one: ready only when every open pull request's stored standing is ready. The proof is the task's (one proof record per task), so the first one's proof stands for all. */
export function taskStandingOf(read: TaskStandings): { proof: RovaraCheckProofStanding; ready: boolean; hostHold?: MergeHostHold } | undefined {
  if (!read.complete || read.standings.length === 0) return undefined;
  const ready = read.standings.every((entry) => entry.standing.ready);
  const held = read.standings.find((entry) => entry.standing.hostHold !== undefined)?.standing.hostHold;
  // The worst proof shown is the one a not-ready pull request has (they share the task's proof; only `notReady` and the host's hold differ).
  const shown = read.standings.find((entry) => !entry.standing.ready)?.standing ?? read.standings[0]!.standing;
  return { proof: shown.proof, ready, ...(held === undefined ? {} : { hostHold: held }) };
}

/** The words and the buttons of a merge ask (`mergeAskOfStanding`'s answer): what `withMergeAsk` takes. */
export type PersonMergeAsk = ReturnType<typeof mergeAskOfStanding> & { /** The card keeps its Merge (quiet, never one press): Rovara is still checking and a person may merge on purpose (`withMergeAsk`). */ keepMerge?: true | undefined };

/** The class of a merge view: Rovara is still checking (the Check is in progress), Ready to merge (the Check is green), or Review needed (the Check is finished and not green). */
export type PersonMergeKind = "checking" | "ready" | "review";

/** What a person is shown of a pull request that waits to be merged. `final` is "the Check on GitHub is finished"; `kind` is the Check's own class. */
export interface PersonMergeView { ask: PersonMergeAsk; final: boolean; kind: PersonMergeKind }

/** The card's words while Rovara has not judged the head (or no standing is stored yet): never a result, never one press. */
export const CHECKING_HEADLINE = "Checking: Rovara is still checking this pull request. Open the task to see it.";
export const CHECKING_ASK = "Checking this pull request";
const CHECKING_VIEW: PersonMergeView = {
  ask: { state: "checking", ask: CHECKING_ASK, oneTap: false, openLabel: "Open the task", headline: CHECKING_HEADLINE, primary: false, mergeLabel: "Merge", keepMerge: true },
  final: false, kind: "checking",
};

/** The card's words once the Check gave up (it was in progress past its time, `ROVARA_CHECK_STALE_MS`, and GitHub shows it finished as neutral "could not finish"): honest, final, never Ready. */
export const COULD_NOT_FINISH_HEADLINE = "Review needed: Rovara couldn't finish checking this pull request. Open the task to see what it has so far.";

/**
 * E2E-C W9: every head judged and the task's proof waiting on a test review (the standing "checking": its Check is in progress, never final): the table's own "checking" words. The quiet Merge stays drawn, as on every
 * "Checking" card (owner, Batch C: `keepMerge`), never the one-press Ready merge. The merge core refuses a press while a review is pending (owner 2026-12-13: the proof is not final, on every route), so the button says why
 * (`whyNot`: the core's own refusal words) rather than refusing in silence; it is pressable again once the review lands or is ended (`TEST_REVIEW_GIVE_UP_MS`). Undefined otherwise (a head not judged yet reads `CHECKING_VIEW`).
 */
function reviewPendingView(stored: TaskStandings): PersonMergeView | undefined {
  if (!stored.standings.every((entry) => entry.standing.judged)) return undefined;
  const task = taskStandingOf(stored);
  if (task?.proof.state !== "checking") return undefined;
  return { ask: { ...mergeAskOfStanding(task.proof, { ready: false }), keepMerge: true, whyNot: mergePendingWordsOf(task.proof.counts ?? {}) }, final: false, kind: "checking" };
}

/**
 * THE one projection of a pull request's merge state for a person (Batch C, C1): the task card, the Home and list rows, the notice's view, and (through the same `checkInputOf` and `rovaraCheckOf`) the "Rovara" Check on
 * GitHub all say what this says. It reads the stored standings only (`readTaskStandings`; undefined: the read failed), never a proof worked out at read time:
 *   - no standing stored for every open pull request, or any head's Check still in progress (not judged yet, the full suite running, still inside its time): "Checking", never final, never one press;
 *   - every head's Check finished: the stored standing's words, and Ready (one press, primary) exactly where every Check is green.
 * `final` is "every Check is completed"; `kind` is the Check's class. `options.nowMs` is the clock the Check's "could not finish in time" rule reads (default: now).
 */
export function personMergeView(stored: TaskStandings | undefined, options: { pullRequestUrl?: string | undefined; /** The task's pull requests as its record holds them (`workflow.pullRequests`): the held one's address is taken from here, with no read. */ pullRequests?: ReadonlyArray<{ repositoryId: string; number: number; url?: string | undefined }> | undefined; nowMs?: number | undefined } = {}): PersonMergeView {
  if (stored === undefined || !stored.complete || stored.standings.length === 0) return CHECKING_VIEW;
  const nowMs = options.nowMs ?? Date.now();
  const checks = stored.standings.map((entry) => rovaraCheckOf(checkInputOf(entry.standing, { firstSeenAtMs: entry.firstSeenAtMs ?? entry.standing.at, nowMs })));
  if (checks.some((check) => check.status !== "completed")) return reviewPendingView(stored) ?? CHECKING_VIEW;
  const task = taskStandingOf(stored);
  if (task === undefined) return CHECKING_VIEW;
  // Checking always ends: a head whose Check would still be running (in progress at the moment it was first seen) and which GitHub now shows finished as neutral ("could not finish in time") is a finished review, said as the
  // Check says it. Its stored proof words (an unjudged "0 of 2") are not a result.
  const gaveUp = stored.standings.some((entry) => rovaraCheckOf(checkInputOf(entry.standing, { firstSeenAtMs: nowMs, nowMs })).status === "in_progress");
  if (gaveUp) {
    const row = MERGE_ASK_TABLE.could_not_check;
    return { ask: { state: "could_not_check", ask: row.ask, oneTap: false, openLabel: row.openLabel, headline: COULD_NOT_FINISH_HEADLINE, primary: false, mergeLabel: row.mergeLabel }, final: true, kind: "review" };
  }
  const ready = task.ready && checks.every((check) => check.conclusion === "success");
  // The address the host's reason names: the held pull request's own (the stored standing says which one holds, the same one `taskStandingOf` takes the reason from; the task's record says its address). Where the record is given, only
  // that address: a link read elsewhere may name another held pull request than the one whose reason is said. Without the record, the one given.
  const held = stored.standings.find((entry) => entry.standing.hostHold !== undefined);
  const url = held === undefined ? undefined : options.pullRequests !== undefined ? options.pullRequests.find((pullRequest) => pullRequest.repositoryId === held.repositoryId && pullRequest.number === held.number)?.url : options.pullRequestUrl;
  const ask = mergeAskOfStanding(task.proof, { ready, ...(task.hostHold === undefined ? {} : { hostHold: task.hostHold }), ...(url === undefined ? {} : { pullRequestUrl: url }) });
  return { ask, final: true, kind: ready ? "ready" : "review" };
}

/**
 * Whether a notice about a pull request that waits to be merged must wait (the notifier's `holdReady`). It is told only from the stored standing, once the Check on GitHub was confirmed to show it and is finished: held
 * while any open pull request has no stored standing for its current head, its Check is still in progress (`personMergeView` says "Checking"), or its Check is not confirmed yet. The notice is owed and said on a later pass
 * (the sweep tells the notifier when the standing or its Check changes). A read that fails holds (a notice is never said from nothing): the notifier comes back for it.
 * Time cap (Batch C, C1): no hold lasts longer than `READY_NOTICE_CONFIRM_MAX_MS`. A hold that cannot be lifted (a head the sweep never stored a standing for, a Check GitHub never shows, a store that keeps failing) must not
 * silence the notice for good: past the cap, counted from when the task began to wait (`view.wait.since`, else the pull request's ready stamp), or, for a standing that holds, from when it was stored, it is said as the
 * view reads then ("Checking" where nothing is stored), and logged as `merge_standing.notice_hold_expired` with the reason.
 */
export async function mergeNoticeHeld(store: Pick<DocumentStore, "query">, orgId: OrgId, taskId: string, view: Pick<TaskView, "wait">, clock?: { nowMs: number; log?(event: string, fields: Record<string, unknown>): void }): Promise<boolean> {
  if (view.wait?.code !== "READY_TO_MERGE") return false;
  const expired = (reason: string, since: number | undefined): boolean => {
    if (clock === undefined || since === undefined || clock.nowMs - since < READY_NOTICE_CONFIRM_MAX_MS) return false;
    clock.log?.("merge_standing.notice_hold_expired", { taskId, reason });
    return true;
  };
  const waitSince = ((): number | undefined => { const at = view.wait?.since === undefined ? Number.NaN : Date.parse(view.wait.since); return Number.isNaN(at) ? undefined : at; })();
  try {
    const read = await readTaskStandings(store, orgId, taskId);
    if (read.open === 0) return false;
    if (!read.complete) return !expired("no_standing", waitSince ?? read.since);
    const nowMs = clock?.nowMs ?? Date.now();
    const holding = read.standings.filter((entry) => !entry.checkConfirmed || rovaraCheckOf(checkInputOf(entry.standing, { firstSeenAtMs: entry.firstSeenAtMs ?? entry.standing.at, nowMs })).status !== "completed");
    if (holding.length === 0) return false;
    // The notice says the STORED standing (the card's): past the cap after the newest holding standing was stored, it is said.
    const newest = Math.max(...holding.map((entry) => entry.standing.at));
    return !expired("unconfirmed_or_checking", newest);
  } catch {
    return !expired("read_failed", waitSince);
  }
}

/** The longest a notice waits for GitHub to be confirmed showing a stored standing (the standing is stored: the card already says it). */
export const READY_NOTICE_CONFIRM_MAX_MS = 15 * 60_000;
