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
//   - The card, the Check, the notice and the merge-ready stamp READ that record. None of them computes readiness on its own (`mergeAskOfStoredStanding`, `syncSummaryCheck`, `mergeNoticeHeld`, `readyAt` on the record).
//   - A notice that says the pull request is ready (or what Review is needed) waits until the Check on GitHub was confirmed to show the stored standing (the Check was read back, or seen on the next pass): no timer.
import { createHash } from "node:crypto";
import {
  companyScoped, mergeAskOfStanding, rovaraCheckOf, rovaraProofOf, type DocumentStore, type MergeHostHold, type OrgId, type ProofSummary, type RovaraCheckFullSuite, type RovaraCheckInput, type RovaraCheckProblem,
  type RovaraCheckProofStanding, type TaskView,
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
  check: Pick<RovaraCheckInput, "ci" | "ciMode" | "fullSuite"> & { problem?: RovaraCheckProblem | undefined; agentRerun?: "failed" | "partly" | undefined };
  digest: string;
}

/** The Check's input for a standing (the clocks are the caller's: they only decide when an unfinished Check gives up, never the colour). */
export function checkInputOf(standing: MergeStanding, clocks: { firstSeenAtMs: number; nowMs: number }): RovaraCheckInput {
  const { check } = standing;
  return {
    proof: standing.judged ? standing.proof : { kind: "not_judged" }, ci: check.ci, ciMode: check.ciMode, fullSuite: check.fullSuite, firstSeenAtMs: clocks.firstSeenAtMs, nowMs: clocks.nowMs,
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
function standingOf(proof: RovaraCheckProofStanding, hostHold: MergeHostHold | undefined, facts: Pick<MergeStandingFacts, "taskWaits" | "judged" | "ci" | "ciMode" | "fullSuite" | "problem" | "agentRerun">): MergeStanding {
  const check = { ci: facts.ci, ciMode: facts.ciMode, fullSuite: facts.fullSuite, ...(facts.problem === undefined ? {} : { problem: facts.problem }), ...(facts.agentRerun === undefined ? {} : { agentRerun: facts.agentRerun }) };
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

interface HeadRecordView { headSha: string; standing?: StoredMergeStanding; checkOff: boolean; noPermission: boolean; confirmed: boolean }

/** The head records of a task's pull requests, by `repositoryId#number`. */
async function headRecordsOf(store: Pick<DocumentStore, "query">, orgId: OrgId, taskId: string): Promise<Map<string, HeadRecordView>> {
  const page = await store.query({ pk: mergeStandingPk(orgId), sk: { op: "beginsWith", prefix: `${taskId}#` }, limit: 50 });
  const found = new Map<string, HeadRecordView>();
  for (const item of page.items) {
    if (item["orgId"] !== orgId || item["taskId"] !== taskId || typeof item["repositoryId"] !== "string" || typeof item["number"] !== "number" || typeof item["headSha"] !== "string") continue;
    const standing = storedStandingOf(item["standing"]);
    found.set(`${item["repositoryId"]}#${String(item["number"])}`, {
      headSha: item["headSha"], ...(standing === undefined ? {} : { standing }), checkOff: item["checkOff"] === true,
      // Confirmed: GitHub was seen showing the Check last written, and that Check was built from the standing stored now.
      noPermission: typeof item["noPermissionAtMs"] === "number", confirmed: item["confirmedDigest"] !== undefined && item["confirmedDigest"] === item["digest"] && standing !== undefined && item["shownStanding"] === standing.digest,
    });
  }
  return found;
}

/** The stored standings of the task's open pull requests at their current heads. `complete`: every open pull request has one for the head it is tracked at (a missing one is never read as ready). */
export interface TaskStandings { standings: Array<{ repositoryId: string; number: number; standing: StoredMergeStanding; checkConfirmed: boolean }>; complete: boolean; open: number }

export async function readTaskStandings(store: Pick<DocumentStore, "query">, orgId: OrgId, taskId: string): Promise<TaskStandings> {
  const items = (await readMergeTracking(store, taskId, orgId)).filter((item) => item.state === "open");
  const records = items.length === 0 ? new Map<string, HeadRecordView>() : await headRecordsOf(store, orgId, taskId);
  const standings: TaskStandings["standings"] = [];
  for (const item of items) {
    const record = records.get(`${item.repositoryId}#${String(item.number)}`);
    if (record?.standing === undefined || record.headSha !== item.headSha) continue;
    // The Check is confirmed when GitHub was seen showing the stored standing, or when there is no Check to wait for (the gate is off, or the install refused the permission). A Check that is on and was never written is not.
    standings.push({ repositoryId: item.repositoryId, number: item.number, standing: record.standing, checkConfirmed: record.checkOff || record.noPermission || record.confirmed });
  }
  return { standings, complete: items.length > 0 && standings.length === items.length, open: items.length };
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

/**
 * What the merge card (and the notice's view) shows, READ from the stored standing: the ask table's words for the stored proof, never Ready unless the stored standing is. Undefined where no standing is stored for every open
 * pull request yet: the caller then shows the live ask without its one-press Ready (`notReadyAsk`), so nothing says Ready before the sweep stored it.
 */
export function mergeAskOfStoredStanding(read: TaskStandings, pullRequestUrl?: string): ReturnType<typeof mergeAskOfStanding> | undefined {
  const task = taskStandingOf(read);
  if (task === undefined) return undefined;
  return mergeAskOfStanding(task.proof, { ready: task.ready, ...(task.hostHold === undefined ? {} : { hostHold: task.hostHold }), ...(pullRequestUrl === undefined ? {} : { pullRequestUrl }) });
}

/**
 * THE merge ask every surface a person sees Ready on shows (the task card, the notice's view, the Home and list rows): read from the stored standing; before one is stored for every open pull request (or when the read
 * failed: `stored` undefined), the live proof's words without the one-press Merge. One function, so the card and Home can never disagree.
 */
export function mergeAskForPerson<T extends { state: string; oneTap: boolean; primary: boolean; headline: string }>(stored: TaskStandings | undefined, live: T, pullRequestUrl?: string): T | ReturnType<typeof mergeAskOfStanding> {
  return (stored === undefined ? undefined : mergeAskOfStoredStanding(stored, pullRequestUrl)) ?? notReadyAsk(live);
}

/** A live ask (no standing stored yet) can never say Ready: it keeps its words but loses the one-press Merge and the primary look. */
export function notReadyAsk<T extends { state: string; oneTap: boolean; primary: boolean; headline: string }>(ask: T): T {
  return ask.state === "proven" ? { ...ask, oneTap: false, primary: false, headline: CHECKING_HEADLINE } : ask;
}
/** The card's words while the standing of a proven head is not stored yet (the sweep stores it on its next read). */
export const CHECKING_HEADLINE = "Checking: Rovara is confirming the result on GitHub. Open the task to see it.";

/**
 * Whether a notice about a pull request that waits to be merged must wait (the notifier's `holdReady`). It is told only from the stored standing, once the Check on GitHub was confirmed to show it: held while any open pull
 * request has no stored standing for its current head, or its Check is not confirmed yet. The notice is owed and said on a later pass (the sweep tells the notifier when the standing or its Check changes). A read that fails holds
 * (a notice is never said from nothing): the notifier comes back for it.
 */
export async function mergeNoticeHeld(store: Pick<DocumentStore, "query">, orgId: OrgId, taskId: string, view: Pick<TaskView, "wait">, clock?: { nowMs: number; log?(event: string, fields: Record<string, unknown>): void }): Promise<boolean> {
  if (view.wait?.code !== "READY_TO_MERGE") return false;
  try {
    const read = await readTaskStandings(store, orgId, taskId);
    if (read.open === 0) return false;
    if (!read.complete) return true;
    const unconfirmed = read.standings.filter((entry) => !entry.checkConfirmed);
    if (unconfirmed.length === 0) return false;
    // Review of #2237: a Check GitHub can never be confirmed to show (writes failing for good, a read that never sees it) must not silence the notice for good. The notice says the STORED standing (the card's), so past
    // `READY_NOTICE_CONFIRM_MAX_MS` after the newest unconfirmed standing was stored it is said, and logged.
    if (clock !== undefined && unconfirmed.every((entry) => clock.nowMs - entry.standing.at >= READY_NOTICE_CONFIRM_MAX_MS)) {
      clock.log?.("merge_standing.notice_unconfirmed", { taskId, unconfirmed: unconfirmed.length });
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

/** The longest a notice waits for GitHub to be confirmed showing a stored standing (the standing is stored: the card already says it). */
export const READY_NOTICE_CONFIRM_MAX_MS = 15 * 60_000;
