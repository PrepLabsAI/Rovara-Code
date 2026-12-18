// TE-B4: the one "Rovara" Check on each pull request head, kept by the tracking pass (testing plan O48).
//
// Batch A L1: the Check is a projection of the head's stored merge standing (`merge-standing.ts`, computed once by the pass). After a tracking pass has read a pull request, `syncSummaryCheck` stores the standing on
// the head's record and writes the Check when GitHub does not show it (compared with what GitHub showed, and read back after a write) or its words changed. A new head gets a new run, and the old head's run, if it is still in progress, is finished as
// neutral ("A newer commit replaced this one") before the record is replaced, once (`supersedeOpenRun`): the record is one per pull request, so the old run's id would otherwise be lost and its yellow dot would stay on that commit for good. It is
// never a merge decision (a neutral run on a commit that is no longer the head), and a failed finish is logged and not retried. The write uses the host's own narrow Check permission: an install that has not granted it answers
// `no_permission`, and the pull request body stays the only summary (asked again after an hour). When Rovara stops following a task, `stopSummaryChecks` sets any run still in progress, and
// any failure it still holds open, to neutral once, so a required Check never hangs or blocks for good; the same happens to a pull request's open run when
// the gate is switched off. A standing whose facts could not be read is no answer: the Check stays as it was (owner decision 3). Everything here is best effort: a failure is logged and never fails the pass.
//
// One small record per pull request, not part of the tracking item (its digest and stored shape are untouched), in the company's own partition:
//   ORG#<co>#ROVARA_CHECK / <task>#<repo>#<n>   the head, its merge standing, the run id, the digest of what was last written, what GitHub was confirmed to show, when the head was first seen, its status
// Without a `SummaryCheckSource` (the `summaryCheck` gate off) the standing is still stored (the card and the notice read it); no Check is written.
import { createHash } from "node:crypto";
import {
  ROVARA_CHECK_NAME, companyScoped, rovaraCheckOf, when, type ChangeRequestStatus, type CodeHost, type DocumentStore, type HostScope, type OrgId, type ReadBudget, type RovaraCheckFullSuite, type RovaraCheckPayload, type RovaraCheckProblem, type RovaraCheckVerdict,
} from "@agentx/contracts";
import { changeRequestRef } from "./host-port.js";
import { checkInputOf, nextStoredStanding, storedStandingOf, withdrawnStanding, type MergeStanding, type StoredMergeStanding } from "./merge-standing.js";
import { plain } from "./store.js";
import type { MergeTask } from "./seams.js";

/** What the verdict source is asked: the task and the pull request head the Check is being written for. */
export interface SummaryCheckVerdictInput { task: MergeTask; repositoryId: string; number: number; headSha: string }

/** What the host supplies so the Check can be kept. Absent: no Check (gate `summaryCheck` off). */
export interface SummaryCheckSource {
  /** The `summaryCheck` gate for the task's company and project. False: no Check is written for it. */
  enabled(task: MergeTask): Promise<boolean> | boolean;
  /** What the evidence says for the head beyond the proof: a Rovara problem, checks that did not run, the full suite after the draft. Undefined: nothing more is known. */
  facts?(input: { task: MergeTask; repositoryId: string; number: number; headSha: string }): Promise<{ problem?: RovaraCheckProblem | undefined; fullSuite?: RovaraCheckFullSuite | undefined } | undefined>;
  /**
   * L4-C B4: the verdict of the head's code, rendered by the host from the same `prVerdictOf` object the pull request's description is written from (`resultKind`, the heading, and the body's lines: the six lines and the list
   * of things to check, already inert). The Check then says the same words as the description. Undefined, or a read that fails: the Check is what it was. It never changes the conclusion.
   */
  verdict?: (input: SummaryCheckVerdictInput) => Promise<RovaraCheckVerdict | undefined>;
  /** The name of a person as Rovara shows it (the override's actor). Undefined: "a person". */
  personName?(orgId: OrgId, personId: string): Promise<string | undefined>;
  /** Where the Check's "Details" opens: the task's signed-in page. Only an https address is used. */
  detailsUrl?(task: MergeTask): string | undefined;
}

/** The longest the verdict source may take: the Check is written without it after this. */
export const VERDICT_READ_MAX_MS = 2_000;
export const SUMMARY_CHECK_ENTITY = "ROVARA_CHECK";

/** The verdict from a source, or undefined: a source that is absent, fails or takes longer than `VERDICT_READ_MAX_MS` says nothing (words never make the Check, or a message, wait). Never throws. */
export async function readVerdict(source: SummaryCheckSource["verdict"], input: SummaryCheckVerdictInput): Promise<RovaraCheckVerdict | undefined> {
  if (source === undefined) return undefined;
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    (async () => source(input))().catch(() => undefined),
    new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), VERDICT_READ_MAX_MS); }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}
/** The longest the facts of a head's standing may take to read (the proof record above all): after this the standing is unread, and nothing is stored or written from it (owner decision 3). */
export const PROOF_READ_MAX_MS = 10_000;

/** How long after a refused write (no Check permission) the write is tried again. */
export const SUMMARY_CHECK_PERMISSION_RETRY_MS = 3_600_000;
/** The most pull requests one stop pass looks at. */
const STOP_MAX = 50;

const part = (value: string, what: string): string => {
  if (value.length === 0 || value.length > 200 || /[#\p{Cc}]/u.test(value)) throw new Error(`${what} is not a usable key part`);
  return value;
};
export const summaryCheckKey = (orgId: OrgId, taskId: string, repositoryId: string, number: number): { pk: string; sk: string } =>
  ({ pk: companyScoped(orgId, SUMMARY_CHECK_ENTITY), sk: `${part(taskId, "a task id")}#${part(repositoryId, "a repository id")}#${String(number)}` });

export interface SummaryCheckRecord {
  orgId: OrgId;
  taskId: string;
  repositoryId: string;
  number: number;
  headSha: string;
  firstSeenAtMs: number;
  runId?: string;
  digest?: string;
  status?: RovaraCheckPayload["status"];
  conclusion?: RovaraCheckPayload["conclusion"];
  noPermissionAtMs?: number;
  /** When the Check was last written to the code host. */
  writtenAtMs?: number;
  /** Batch A L1: the head's merge standing (the one the card, the Check, the notice and the merge-ready stamp read). */
  standing?: StoredMergeStanding;
  /** The digest of the Check GitHub was confirmed to show (read back after the write, or seen by a later pass). Equal to `digest`: GitHub shows the Check last written. */
  confirmedDigest?: string;
  /** The digest of the stored standing the Check last written was built from. Equal to `standing.digest` (and `confirmedDigest` to `digest`): GitHub shows the stored standing. */
  shownStanding?: string;
  /** No Check is kept for this head (the gate is off, or the host cannot tell its own Check): the notice has no Check to wait for. */
  checkOff?: boolean;
  /** The record's version: every write is compare-and-set on it. */
  version?: number;
}

const SHA = /^[a-f0-9]{40}$/u;
/** A stored record of this org and task, or undefined (never one of another). */
export function summaryCheckRecordOf(stored: Record<string, unknown> | undefined, orgId: OrgId, taskId: string): SummaryCheckRecord | undefined {
  if (stored === undefined || stored["entityType"] !== SUMMARY_CHECK_ENTITY || stored["orgId"] !== orgId || stored["taskId"] !== taskId) return undefined;
  const { repositoryId, number, headSha, firstSeenAtMs } = stored;
  if (typeof repositoryId !== "string" || typeof number !== "number" || !Number.isSafeInteger(number) || typeof headSha !== "string" || !SHA.test(headSha) || typeof firstSeenAtMs !== "number" || !Number.isFinite(firstSeenAtMs)) return undefined;
  return { orgId, taskId, repositoryId, number, headSha, firstSeenAtMs, ...checkFieldsOf(stored), ...standingFieldsOf(stored) };
}

/** The Check's fields of a stored record: only those that fit. */
function checkFieldsOf(stored: Record<string, unknown>): Pick<SummaryCheckRecord, "runId" | "digest" | "status" | "conclusion" | "noPermissionAtMs" | "writtenAtMs"> {
  const { runId, digest, status, conclusion, noPermissionAtMs, writtenAtMs } = stored;
  const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  return {
    ...(typeof runId === "string" && runId.length > 0 && runId.length <= 100 ? { runId } : {}),
    ...(typeof digest === "string" ? { digest } : {}),
    ...(status === "in_progress" || status === "completed" ? { status } : {}),
    ...(conclusion === "success" || conclusion === "failure" || conclusion === "neutral" ? { conclusion } : {}),
    ...(finite(noPermissionAtMs) ? { noPermissionAtMs } : {}),
    ...(finite(writtenAtMs) ? { writtenAtMs } : {}),
  };
}

/** Batch A L1: the standing's fields of a stored record (the standing, what GitHub was confirmed to show, the version, whether a Check is kept): only those that fit. */
function standingFieldsOf(stored: Record<string, unknown>): Pick<SummaryCheckRecord, "standing" | "confirmedDigest" | "shownStanding" | "version" | "checkOff"> {
  const { confirmedDigest, shownStanding, version, checkOff } = stored;
  const standing = storedStandingOf(stored["standing"]);
  return {
    ...(standing === undefined ? {} : { standing }), ...(typeof confirmedDigest === "string" ? { confirmedDigest } : {}), ...(typeof shownStanding === "string" ? { shownStanding } : {}),
    ...(typeof version === "number" && Number.isSafeInteger(version) ? { version } : {}), ...(checkOff === true ? { checkOff: true } : {}),
  };
}

const httpsOnly = (url: string | undefined): string | undefined => {
  if (url === undefined || url.length > 2_000) return undefined;
  try {
    return new URL(url).protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
};
const digestOf = (payload: RovaraCheckPayload, detailsUrl: string | undefined): string => createHash("sha256").update(JSON.stringify([payload, detailsUrl ?? null])).digest("hex");
const errorName = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

/** The source word of Rovara's own checks on this host, or undefined (no such method, or it failed: then nothing is dropped and nothing posted). */
export async function ownCheckSourceOf(codeHost: CodeHost, scope: HostScope): Promise<string | undefined> {
  if (codeHost.summaryCheckSource === undefined) return undefined;
  try {
    const source = await codeHost.summaryCheckSource(scope);
    return typeof source === "string" && source.length > 0 && source.length <= 200 ? source : undefined;
  } catch {
    return undefined;
  }
}

export interface SummaryCheckDependencies {
  /** The store of the head's record: the pass's bookkeeping store (the one a spent pass allowance does not refuse, `paidStore`), never a store that can drop the write quietly. */
  store: Pick<DocumentStore, "get" | "put">;
  now(): number;
  source: SummaryCheckSource;
  log?(event: string, fields: Record<string, unknown>): void;
  /** A fresh read, made only before a READY standing is stored: whether the task still waits for its merge (not closed, not stopped, not moved on). Absent: the standing's own `taskWaits` stands. */
  stillWaits?(): Promise<boolean>;
}

/** What GitHub showed for Rovara's own Check on this head when the pass read the pull request (`undefined`: not known; `null`: no Check of Rovara's on the head). */
export type ObservedCheck = { status: RovaraCheckPayload["status"]; conclusion?: RovaraCheckPayload["conclusion"] } | null | undefined;

export interface SummaryCheckPass {
  task: MergeTask & { orgId: OrgId };
  pullRequest: { repositoryId: string; number: number };
  codeHost: CodeHost;
  repositoryUrl: string;
  scope: HostScope;
  budget?: ReadBudget | undefined;
  status: Pick<ChangeRequestStatus, "headRevision" | "draft" | "state">;
  /** The head's merge standing as the pass computed it (`computeMergeStanding`); undefined when its facts could not be read (no answer: the stored standing and the Check stay as they were). */
  standing: MergeStanding | undefined;
  /**
   * Where `standing` is undefined (the proof could not be read): the stored READY standing of this head withdrawn by what the pass did read (`demotedStanding`), or undefined when it can still be Ready. Never makes one Ready.
   */
  demote?: ((prior: MergeStanding) => MergeStanding | undefined) | undefined;
  /** Rovara's own Check on this head as GitHub showed it at the start of the pass: what the stored intent is compared with, so a Check that drifted (a write that did not land, a hand edit) is repaired. */
  observed?: ObservedCheck;
}

/** The own Check of Rovara on a status's head, as GitHub shows it (`null`: none; `undefined`: its source is not known). */
export function observedOwnCheck(status: Pick<ChangeRequestStatus, "checks" | "checksUnavailable">, ownSource: string | undefined): ObservedCheck {
  // Checks that could not be read are not known: never "no Check of Rovara's on the head" (that would rewrite the Check every pass and never confirm it).
  if (ownSource === undefined || status.checksUnavailable === true) return undefined;
  const ours = status.checks.find((check) => check.name === ROVARA_CHECK_NAME && check.source === ownSource);
  if (ours === undefined) return null;
  return ours.state === "completed" ? { status: "completed", ...(ours.conclusion === "success" || ours.conclusion === "failure" || ours.conclusion === "neutral" ? { conclusion: ours.conclusion } : {}) } : { status: "in_progress" };
}

/** Whether GitHub shows what the payload says (its status and its colour: what a person and a branch rule see). */
const shows = (observed: ObservedCheck, payload: Pick<RovaraCheckPayload, "status" | "conclusion">): boolean =>
  observed !== undefined && observed !== null && observed.status === payload.status && (payload.status !== "completed" || observed.conclusion === payload.conclusion);

const fieldsOf = (pass: SummaryCheckPass, head: string) => ({ taskId: pass.task.taskId, number: pass.pullRequest.number, repositoryId: pass.pullRequest.repositoryId, headSha: head });

/** The stored record written back, compare-and-set on its version (a record from before `version` is replaced only while it still has none). True when it applied. Logged when refused or failed, never thrown. */
async function putRecord(deps: SummaryCheckDependencies, key: { pk: string; sk: string }, record: SummaryCheckRecord, priorVersion: number | undefined, fields: Record<string, unknown>): Promise<boolean> {
  try {
    const written = await deps.store.put({ item: plain({ ...key, entityType: SUMMARY_CHECK_ENTITY, ...record, version: (priorVersion ?? 0) + 1 }), condition: priorVersion === undefined ? when.notExists("version") : when.eq("version", priorVersion) });
    if (written.applied === false) deps.log?.("merge_standing.record_conflict", fields);
    return written.applied !== false;
  } catch (error) {
    // A refused write (the store said no): the next pass compares GitHub with what it computes again and writes the record then.
    deps.log?.("merge_standing.record_refused", { ...fields, error: errorName(error) });
    return false;
  }
}

/**
 * The standing this pass answers: the computed one, or, where the proof could not be read, the stored Ready of this head withdrawn by what the pass did read (review of #2237: a Ready outlived a failing CI while the
 * proof stayed unread). Undefined: no answer, the stored standing stays.
 */
function answeredStanding(deps: SummaryCheckDependencies, pass: SummaryCheckPass, prior: StoredMergeStanding | undefined, head: string): MergeStanding | undefined {
  if (pass.standing !== undefined) return pass.standing;
  deps.log?.("merge_standing.unread", fieldsOf(pass, head));
  const demoted = prior === undefined ? undefined : pass.demote?.(prior);
  if (demoted !== undefined) deps.log?.("merge_standing.demoted", fieldsOf(pass, head));
  return demoted;
}

/**
 * The head's standing stored on its record, when it changed. A READY standing is stored only after a fresh read says the task still waits (a task closed seconds ago is never stored ready). Returns the standing as stored
 * (the prior one when this pass computed none, or the write did not apply).
 */
async function storeStanding(deps: SummaryCheckDependencies, pass: SummaryCheckPass, record: { key: { pk: string; sk: string }; stored: SummaryCheckRecord | undefined; head: string; now: number; checkOff: boolean }): Promise<{ standing: StoredMergeStanding | undefined; record: SummaryCheckRecord | undefined; /** The standing was computed and its record write did not apply (a store error or a lost race): nothing is written to GitHub from it. */ refused?: true }> {
  const { key, stored, head, now, checkOff } = record;
  const same = stored?.headSha === head ? stored : undefined;
  const answered = answeredStanding(deps, pass, same?.standing, head);
  if (answered === undefined) return { standing: same?.standing, record: stored };
  let computed = answered;
  if (computed.ready && deps.stillWaits !== undefined && !(await deps.stillWaits().catch(() => false))) {
    // The task moved on (closed, stopped, a new round) between the pass's read and now: nothing ready is stored from the old read.
    deps.log?.("merge_standing.moved_on", fieldsOf(pass, head));
    computed = withdrawnStanding(computed);
  }
  if (same?.standing?.digest === computed.digest && (same.checkOff === true) === checkOff) return { standing: same.standing, record: stored };
  const standing = nextStoredStanding(computed, same?.standing, same !== undefined, now);
  const base: SummaryCheckRecord = same !== undefined
    ? { ...same, standing }
    : { orgId: pass.task.orgId, taskId: pass.task.taskId, repositoryId: pass.pullRequest.repositoryId, number: pass.pullRequest.number, headSha: head, firstSeenAtMs: now, standing };
  const { checkOff: _was, ...rest } = base;
  void _was;
  const next: SummaryCheckRecord = checkOff ? { ...rest, checkOff: true } : rest;
  const applied = await putRecord(deps, key, next, stored?.version, fieldsOf(pass, head));
  deps.log?.("merge_standing.stored", { ...fieldsOf(pass, head), state: standing.proof.state, ready: standing.ready, applied });
  // Batch C C1 (controller note from C2): a standing that could not be stored is never shown on GitHub (no mixed state: the Check on GitHub would say what no record says). The next pass computes and stores it again.
  return applied ? { standing, record: { ...next, version: (stored?.version ?? 0) + 1 } } : { standing: same?.standing, record: stored, refused: true };
}

/**
 * Batch A L1: stores the head's merge standing (`computeMergeStanding`, computed by the pass) and keeps the "Rovara" Check showing it. The Check is a projection of the stored standing, never computed here. It is
 * written when GitHub does not show it (the Check GitHub showed at the start of the pass, `observed`, is compared, not only the record: a write that did not land, or a hand edit, is repaired) or when its words changed, then read
 * back; the record says GitHub was confirmed (`confirmedDigest`) only once a read showed it. A standing that could not be read leaves the Check as it was, or, where this head has none yet, writes "Rovara is checking"
 * (in progress), never a finished "has not finished reading the proof" (owner decision 3). Best effort: never throws; every outcome is logged with the task, the pull request and the head.
 */
export async function syncSummaryCheck(deps: SummaryCheckDependencies, pass: SummaryCheckPass): Promise<"written" | "unchanged" | "off" | "no_permission" | "failed"> {
  try {
    if (pass.status.state !== "open") return "off";
    const head = pass.status.headRevision;
    if (!SHA.test(head)) return "failed";
    const now = deps.now();
    const key = summaryCheckKey(pass.task.orgId, pass.task.taskId, pass.pullRequest.repositoryId, pass.pullRequest.number);
    // Whether a Check is kept for this head at all: the notice waits for GitHub only where there is a Check to wait for (`checkOff` on the record says there is none).
    const enabled = pass.codeHost.upsertSummaryCheck !== undefined && (await deps.source.enabled(pass.task));
    const checkOn = enabled && (await ownCheckSourceOf(pass.codeHost, pass.scope)) !== undefined;
    const stored = await supersedeOpenRun(deps, pass, summaryCheckRecordOf(await deps.store.get(key), pass.task.orgId, pass.task.taskId), head);
    const kept = await storeStanding(deps, pass, { key, stored, head, now, checkOff: !checkOn });
    if (kept.refused === true) {
      deps.log?.("summary_check.failed", { taskId: pass.task.taskId, number: pass.pullRequest.number, headSha: head, error: "standing_not_stored" });
      return "failed";
    }
    if (pass.codeHost.upsertSummaryCheck === undefined) return "off";
    if (!enabled) {
      // The gate was switched off: a run this pull request still has open (in progress, or a failure) is finished as neutral once, so the switch-off never leaves a required Check hanging.
      if (kept.record !== undefined && stillOpen(kept.record)) await finishOpen(deps, { url: pass.repositoryUrl, codeHost: pass.codeHost }, pass.scope, kept.record, pass.budget);
      return "off";
    }
    if (!checkOn) return "off";
    return await projectCheck(deps, pass, { key, record: kept.record, standing: kept.standing, head, now });
  } catch (error) {
    deps.log?.("summary_check.failed", { taskId: pass.task.taskId, number: pass.pullRequest.number, headSha: pass.status.headRevision, error: errorName(error) });
    return "failed";
  }
}

/**
 * A new head replaces the pull request's one record, and with it the id of the old head's run. So before that, a run of the old head still in progress is finished as neutral, once ("A newer commit replaced this one"; it is no merge decision: the
 * branch rule reads only the head). The finished state is recorded first, so a pass that comes again before the record is replaced does not finish it twice. Best effort: a refused or failed write is logged and the pass goes on (the run is not
 * finished then, as before). Returns the record as it now stands.
 */
async function supersedeOpenRun(deps: SummaryCheckDependencies, pass: SummaryCheckPass, stored: SummaryCheckRecord | undefined, head: string): Promise<SummaryCheckRecord | undefined> {
  if (stored === undefined || stored.headSha === head || stored.status !== "in_progress" || stored.runId === undefined || pass.codeHost.upsertSummaryCheck === undefined) return stored;
  const fields = { ...fieldsOf(pass, head), supersededHeadSha: stored.headSha };
  try {
    if (!(await finishOpen(deps, { url: pass.repositoryUrl, codeHost: pass.codeHost }, pass.scope, stored, pass.budget, true))) {
      deps.log?.("summary_check.supersede_refused", fields);
      return stored;
    }
    deps.log?.("summary_check.superseded", fields);
    return { ...stored, status: "completed", conclusion: "neutral" };
  } catch (error) {
    deps.log?.("summary_check.supersede_failed", { ...fields, error: errorName(error) });
    return stored;
  }
}

/** The Check for the stored standing, written when GitHub does not show it or its words changed, then read back. */
type ProjectAt = { key: { pk: string; sk: string }; record: SummaryCheckRecord | undefined; standing: StoredMergeStanding | undefined; head: string; now: number };
type Intent = { payload: RovaraCheckPayload; digest: string; detailsUrl: string | undefined; firstSeenAtMs: number };

async function projectCheck(deps: SummaryCheckDependencies, pass: SummaryCheckPass, at: ProjectAt): Promise<"written" | "unchanged" | "no_permission" | "failed"> {
  const { key, head, now } = at;
  const same = at.record?.headSha === head ? at.record : undefined;
  const fields = fieldsOf(pass, head);
  if (same?.noPermissionAtMs !== undefined && now - same.noPermissionAtMs < SUMMARY_CHECK_PERMISSION_RETRY_MS) return "no_permission";
  // No standing for this head (its first read failed): a Check already on the head is left as it is; a head with none says Rovara is checking.
  if (at.standing === undefined && (same?.runId !== undefined || (pass.observed !== undefined && pass.observed !== null))) {
    deps.log?.("summary_check.left_unread", fields);
    return "unchanged";
  }
  const intent = await intentOf(deps, pass, at, same?.firstSeenAtMs ?? now);
  const drifted = pass.observed !== undefined && same?.runId !== undefined && !shows(pass.observed, intent.payload);
  if (same?.runId !== undefined && same.digest === intent.digest && !drifted) {
    // GitHub shows the stored intent: confirmed from the read the pass already made (no request of its own).
    if ((same.confirmedDigest !== intent.digest || same.shownStanding !== at.standing?.digest) && shows(pass.observed, intent.payload)) await putRecord(deps, key, { ...same, confirmedDigest: intent.digest, ...shownOf(at.standing) }, same.version, fields);
    return "unchanged";
  }
  if (drifted) deps.log?.("summary_check.drift_repaired", { ...fields, sawStatus: pass.observed?.status, sawConclusion: pass.observed?.conclusion ?? null, wantStatus: intent.payload.status, wantConclusion: intent.payload.conclusion ?? null });
  return await writeCheck(deps, pass, at, same, intent);
}

const shownOf = (standing: StoredMergeStanding | undefined): { shownStanding?: string } => (standing === undefined ? {} : { shownStanding: standing.digest });

/** The Check the stored standing makes (with the description's words), its digest and its link. */
async function intentOf(deps: SummaryCheckDependencies, pass: SummaryCheckPass, at: ProjectAt, firstSeenAtMs: number): Promise<Intent> {
  const verdict = at.standing === undefined ? undefined : await readVerdict(deps.source.verdict, { task: pass.task, repositoryId: pass.pullRequest.repositoryId, number: pass.pullRequest.number, headSha: at.head });
  const input = at.standing === undefined
    ? { proof: { kind: "not_judged" as const }, ci: "pending" as const, ciMode: "their_ci_fix" as const, fullSuite: "not_needed" as const, firstSeenAtMs, nowMs: at.now }
    : checkInputOf(at.standing, { firstSeenAtMs, nowMs: at.now });
  const payload = rovaraCheckOf({ ...input, ...(verdict === undefined ? {} : { verdict }) });
  const detailsUrl = httpsOnly(deps.source.detailsUrl?.(pass.task));
  return { payload, digest: digestOf(payload, detailsUrl), detailsUrl, firstSeenAtMs };
}

/** Writes the Check, reads it back, and records what GitHub was confirmed to show. */
async function writeCheck(deps: SummaryCheckDependencies, pass: SummaryCheckPass, at: ProjectAt, same: SummaryCheckRecord | undefined, intent: Intent): Promise<"written" | "no_permission"> {
  const { key, head, now } = at;
  const fields = fieldsOf(pass, head);
  const { payload, digest, detailsUrl } = intent;
  const written = await pass.codeHost.upsertSummaryCheck!({ url: pass.repositoryUrl }, { headRevision: head, payload, ...(same?.runId === undefined ? {} : { runId: same.runId }), ...(detailsUrl === undefined ? {} : { detailsUrl }) }, pass.scope, pass.budget);
  const { confirmedDigest: _confirmed, shownStanding: _shown, noPermissionAtMs: _refused, ...base } = same ?? { orgId: pass.task.orgId, taskId: pass.task.taskId, repositoryId: pass.pullRequest.repositoryId, number: pass.pullRequest.number, headSha: head, firstSeenAtMs: intent.firstSeenAtMs };
  void _confirmed; void _shown; void _refused;
  if (written === "no_permission") {
    await putRecord(deps, key, { ...base, noPermissionAtMs: now }, at.record?.version, fields);
    deps.log?.("summary_check.no_permission", fields);
    return "no_permission";
  }
  // Read back: GitHub's own answer, never the write's, says the Check shows the standing. A read that cannot be made now is made by the next pass (its status read), and the notice waits for it.
  const confirmed = await readBack(pass, head, payload);
  const record: SummaryCheckRecord = { ...base, runId: written.runId, digest, status: payload.status, ...(payload.conclusion === undefined ? {} : { conclusion: payload.conclusion }), writtenAtMs: now, ...(confirmed ? { confirmedDigest: digest } : {}), ...shownOf(at.standing) };
  const saved = await putRecord(deps, key, record, at.record?.version, fields);
  deps.log?.("summary_check.written", { ...fields, status: payload.status, conclusion: payload.conclusion ?? null, confirmed, saved });
  return "written";
}

/** Reads the head's checks again and says whether Rovara's own Check shows the payload. False when it cannot be read now (the next pass's read decides). */
async function readBack(pass: SummaryCheckPass, head: string, payload: RovaraCheckPayload): Promise<boolean> {
  try {
    const source = await ownCheckSourceOf(pass.codeHost, pass.scope);
    const status = await pass.codeHost.changeRequestStatus(changeRequestRef(pass.repositoryUrl, pass.pullRequest.number), pass.scope, pass.budget);
    return status.headRevision === head && shows(observedOwnCheck(status, source), payload);
  } catch {
    return false;
  }
}

export interface StopDependencies extends SummaryCheckDependencies {
  store: Pick<DocumentStore, "get" | "put" | "query">;
  repository(project: string, revision: number, repositoryId: string, orgId: OrgId): Promise<{ url: string; codeHost: CodeHost } | undefined>;
  scope(orgId: OrgId): HostScope;
}

/** A run that may still hold a required Check: in progress, or a failure. */
const stillOpen = (record: SummaryCheckRecord): boolean => record.runId !== undefined && (record.status === "in_progress" || record.conclusion === "failure");

/** Finishes one open run as neutral ("Rovara stopped following this pull request", or with `superseded`, "A newer commit replaced this one") and records it. False when the host refused the write. */
async function finishOpen(deps: SummaryCheckDependencies, home: { url: string; codeHost: CodeHost }, scope: HostScope, record: SummaryCheckRecord, budget?: ReadBudget, superseded = false): Promise<boolean> {
  if (home.codeHost.upsertSummaryCheck === undefined || record.runId === undefined) return false;
  const payload = rovaraCheckOf({ proof: { kind: "not_judged" }, ci: "pending", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: record.firstSeenAtMs, nowMs: deps.now(), ...(superseded ? { superseded: true } : { stopped: true }) });
  const written = await home.codeHost.upsertSummaryCheck({ url: home.url }, { headRevision: record.headSha, payload, runId: record.runId }, scope, budget);
  if (written === "no_permission") return false;
  await deps.store.put({ item: plain({ ...summaryCheckKey(record.orgId, record.taskId, record.repositoryId, record.number), entityType: SUMMARY_CHECK_ENTITY, ...record, digest: digestOf(payload, undefined), status: payload.status, conclusion: payload.conclusion, writtenAtMs: deps.now() }) });
  return true;
}

/** Rovara stopped following the task: every run of it still in progress, and every failure it still holds open, is set to neutral, once. Best effort: never throws. Returns how many were finished. */
export async function stopSummaryChecks(deps: StopDependencies, task: MergeTask & { orgId: OrgId }): Promise<number> {
  let finished = 0;
  try {
    const page = await deps.store.query({ pk: companyScoped(task.orgId, SUMMARY_CHECK_ENTITY), sk: { op: "beginsWith", prefix: `${part(task.taskId, "a task id")}#` }, limit: STOP_MAX });
    for (const item of page.items) {
      const record = summaryCheckRecordOf(item, task.orgId, task.taskId);
      if (record === undefined || !stillOpen(record)) continue;
      try {
        const home = await deps.repository(task.project, task.startingRevision, record.repositoryId, task.orgId);
        if (home === undefined) continue;
        if (await finishOpen(deps, home, deps.scope(task.orgId), record)) finished += 1;
      } catch (error) {
        deps.log?.("summary_check.stop_failed", { taskId: task.taskId, number: record.number, error: errorName(error) });
      }
    }
  } catch (error) {
    deps.log?.("summary_check.stop_failed", { taskId: task.taskId, error: errorName(error) });
  }
  return finished;
}
