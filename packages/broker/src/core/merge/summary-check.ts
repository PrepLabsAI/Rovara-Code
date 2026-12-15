// TE-B4: the one "Rovara" Check on each pull request head, kept by the tracking pass (testing plan O48).
//
// After a tracking pass has read a pull request, `syncSummaryCheck` works out the Check for the head (contracts' pure `rovaraCheckOf`) and writes it to the code host
// only when it changed. A new head gets a new run; the old head's run is left as it is. The write uses the host's own narrow Check permission: an install that has not granted it answers
// `no_permission`, and the pull request body stays the only summary (asked again after an hour). When Rovara stops following a task, `stopSummaryChecks` sets any run still in progress, and
// any failure it still holds open, to neutral once, so a required Check never hangs or blocks for good; the same happens to a pull request's open run when
// the gate is switched off. A source whose facts or proof read throws is a Rovara problem (neutral), never a failure. Everything here is best effort: a failure is logged and never fails the pass.
//
// One small record per pull request, not part of the tracking item (its digest and stored shape are untouched), in the company's own partition:
//   ORG#<co>#ROVARA_CHECK / <task>#<repo>#<n>   the head, the run id, the digest of what was last written, when the head was first seen, its status
// Without a `SummaryCheckSource` (the `summaryCheck` gate off) nothing here runs.
import { createHash } from "node:crypto";
import {
  ROVARA_PROOF_UNREAD, agentRerunOutcome, companyScoped, rovaraCheckOf, type ChangeRequestStatus, type CodeHost, type DocumentStore, type HostScope, type OrgId, type ReadBudget, type RovaraCheckFullSuite, type RovaraCheckInput, type RovaraCheckPayload, type RovaraCheckProblem, type RovaraCheckProofStanding, type RovaraCheckVerdict,
} from "@agentx/contracts";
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
  /**
   * The merge standing of the head's proof (owner 2026-12-14): what the Check's colour is made of. The host reads the proof the way the merge card and the door read it (`rovaraProofOf` over `mergeProofStateOf`), so GitHub, the card and the
   * door never disagree. Absent, or a read that fails or takes longer than `PROOF_READ_MAX_MS`: the proof is unread, and the Check is neutral ("Review needed"), never green.
   */
  proofStanding?: (input: SummaryCheckVerdictInput) => Promise<RovaraCheckProofStanding>;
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
/** The longest the proof source may take: the Check says the proof was not read after this (neutral, never green). */
export const PROOF_READ_MAX_MS = 10_000;

/** The merge standing of the head's proof from a source, or the unread standing: a source that is absent, fails or takes longer than `PROOF_READ_MAX_MS` is never read as proven. Never throws. */
export async function readProofStanding(source: SummaryCheckSource["proofStanding"], input: SummaryCheckVerdictInput): Promise<RovaraCheckProofStanding> {
  if (source === undefined) return ROVARA_PROOF_UNREAD;
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    (async () => source(input))().catch(() => ROVARA_PROOF_UNREAD),
    new Promise<RovaraCheckProofStanding>((resolve) => { timer = setTimeout(() => resolve(ROVARA_PROOF_UNREAD), PROOF_READ_MAX_MS); }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}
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
  /** When the Check was last written to the code host (absent on records written before this field): lets `readyRunsAheadOfCheck` tell a grey Check written for the ready head from one left over from before it was ready. */
  writtenAtMs?: number;
}

const SHA = /^[a-f0-9]{40}$/u;
/** A stored record of this org and task, or undefined (never one of another). */
export function summaryCheckRecordOf(stored: Record<string, unknown> | undefined, orgId: OrgId, taskId: string): SummaryCheckRecord | undefined {
  if (stored === undefined || stored["entityType"] !== SUMMARY_CHECK_ENTITY || stored["orgId"] !== orgId || stored["taskId"] !== taskId) return undefined;
  const { repositoryId, number, headSha, firstSeenAtMs, runId, digest, status, conclusion, noPermissionAtMs, writtenAtMs } = stored;
  if (typeof repositoryId !== "string" || typeof number !== "number" || !Number.isSafeInteger(number) || typeof headSha !== "string" || !SHA.test(headSha) || typeof firstSeenAtMs !== "number" || !Number.isFinite(firstSeenAtMs)) return undefined;
  return {
    orgId, taskId, repositoryId, number, headSha, firstSeenAtMs,
    ...(typeof runId === "string" && runId.length > 0 && runId.length <= 100 ? { runId } : {}),
    ...(typeof digest === "string" ? { digest } : {}),
    ...(status === "in_progress" || status === "completed" ? { status } : {}),
    ...(conclusion === "success" || conclusion === "failure" || conclusion === "neutral" ? { conclusion } : {}),
    ...(typeof noPermissionAtMs === "number" && Number.isFinite(noPermissionAtMs) ? { noPermissionAtMs } : {}),
    ...(typeof writtenAtMs === "number" && Number.isFinite(writtenAtMs) ? { writtenAtMs } : {}),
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
  store: Pick<DocumentStore, "get" | "put">;
  now(): number;
  source: SummaryCheckSource;
  log?(event: string, fields: Record<string, unknown>): void;
}

export interface SummaryCheckPass {
  task: MergeTask & { orgId: OrgId };
  pullRequest: { repositoryId: string; number: number };
  codeHost: CodeHost;
  repositoryUrl: string;
  scope: HostScope;
  budget?: ReadBudget | undefined;
  status: Pick<ChangeRequestStatus, "headRevision" | "draft" | "state">;
  ci: RovaraCheckInput["ci"];
  ciMode: RovaraCheckInput["ciMode"];
  /** The head is one Rovara pushed (a person's head was never checked by Rovara). */
  headByRovara: boolean;
  /** The pull request is ready for review as Rovara reads it, for this head, while the task waits for the merge (a head of a fix round or a sync is not ready: Rovara is still working). */
  ready: boolean;
}

/**
 * The proof part of the Check: a head Rovara is still working on is not judged yet; a pull request that is ready is judged by its merge standing (the one the merge card and the door read, `SummaryCheckSource.proofStanding`),
 * so the Check is green exactly where the card reads "Ready to merge".
 */
async function proofOf(source: SummaryCheckSource, pass: SummaryCheckPass, headSha: string): Promise<RovaraCheckInput["proof"]> {
  if (!pass.ready) return { kind: "not_judged" };
  return readProofStanding(source.proofStanding, { task: pass.task, repositoryId: pass.pullRequest.repositoryId, number: pass.pullRequest.number, headSha });
}

/** A rerun of the builder's own tests for the candidate that did not all pass: the Check says so and is never "Ready". Nothing for a rerun that passed, none, or one for an earlier candidate. */
function agentRerunFieldOf(workflow: SummaryCheckPass["task"]["workflow"]): { agentRerun?: "failed" | "partly" } {
  const verification = workflow?.verification;
  if (verification === undefined || verification.candidateDigest !== workflow?.candidate?.digest) return {};
  const outcome = agentRerunOutcome(verification);
  return outcome === "failed" || outcome === "partly" ? { agentRerun: outcome } : {};
}

/** Works out the head's Check and writes it when it changed. Best effort: never throws. */
export async function syncSummaryCheck(deps: SummaryCheckDependencies, pass: SummaryCheckPass): Promise<"written" | "unchanged" | "off" | "no_permission" | "failed"> {
  try {
    if (pass.codeHost.upsertSummaryCheck === undefined || pass.status.state !== "open") return "off";
    if (!(await deps.source.enabled(pass.task))) {
      // The gate was switched off: a run this pull request still has open (in progress, or a failure) is finished as neutral once, so the switch-off never leaves a required Check hanging.
      const open = summaryCheckRecordOf(await deps.store.get(summaryCheckKey(pass.task.orgId, pass.task.taskId, pass.pullRequest.repositoryId, pass.pullRequest.number)), pass.task.orgId, pass.task.taskId);
      if (open !== undefined && stillOpen(open)) await finishOpen(deps, { url: pass.repositoryUrl, codeHost: pass.codeHost }, pass.scope, open, pass.budget);
      return "off";
    }
    if ((await ownCheckSourceOf(pass.codeHost, pass.scope)) === undefined) return "off";
    const now = deps.now();
    const head = pass.status.headRevision;
    if (!SHA.test(head)) return "failed";
    const key = summaryCheckKey(pass.task.orgId, pass.task.taskId, pass.pullRequest.repositoryId, pass.pullRequest.number);
    const stored = summaryCheckRecordOf(await deps.store.get(key), pass.task.orgId, pass.task.taskId);
    const same = stored !== undefined && stored.headSha === head ? stored : undefined;
    if (same?.noPermissionAtMs !== undefined && now - same.noPermissionAtMs < SUMMARY_CHECK_PERMISSION_RETRY_MS) return "no_permission";
    const firstSeenAtMs = same?.firstSeenAtMs ?? now;
    // A source that cannot say what it knows is a Rovara problem: neutral, never a failure and never a guess.
    let unreadable = false;
    const facts = await (async () => deps.source.facts?.({ task: pass.task, repositoryId: pass.pullRequest.repositoryId, number: pass.pullRequest.number, headSha: head }))().catch(() => { unreadable = true; return undefined; });
    const proof = await proofOf(deps.source, pass, head);
    const problem = unreadable ? "rovara_problem" : facts?.problem ?? (pass.headByRovara ? undefined : "not_run");
    // The verdict is only words: a source that cannot give it leaves the Check as it was (never a different conclusion, never a problem of its own).
    const verdict = await readVerdict(deps.source.verdict, { task: pass.task, repositoryId: pass.pullRequest.repositoryId, number: pass.pullRequest.number, headSha: head });
    const payload = rovaraCheckOf({
      proof, ...(problem === undefined ? {} : { problem }), ...(verdict === undefined ? {} : { verdict }),
      ci: pass.ci, ciMode: pass.ciMode, fullSuite: facts?.fullSuite ?? "not_needed", firstSeenAtMs, nowMs: now, ...agentRerunFieldOf(pass.task.workflow),
    });
    const detailsUrl = httpsOnly(deps.source.detailsUrl?.(pass.task));
    const digest = digestOf(payload, detailsUrl);
    if (same?.runId !== undefined && same.digest === digest) return "unchanged";
    const written = await pass.codeHost.upsertSummaryCheck({ url: pass.repositoryUrl }, { headRevision: head, payload, ...(same?.runId === undefined ? {} : { runId: same.runId }), ...(detailsUrl === undefined ? {} : { detailsUrl }) }, pass.scope, pass.budget);
    const record: SummaryCheckRecord = {
      orgId: pass.task.orgId, taskId: pass.task.taskId, repositoryId: pass.pullRequest.repositoryId, number: pass.pullRequest.number, headSha: head, firstSeenAtMs,
      ...(written === "no_permission" ? { noPermissionAtMs: now } : { runId: written.runId, digest, status: payload.status, ...(payload.conclusion === undefined ? {} : { conclusion: payload.conclusion }), writtenAtMs: now }),
    };
    await deps.store.put({ item: plain({ ...key, entityType: SUMMARY_CHECK_ENTITY, ...record }) });
    if (written === "no_permission") {
      deps.log?.("summary_check.no_permission", { taskId: pass.task.taskId, number: pass.pullRequest.number });
      return "no_permission";
    }
    return "written";
  } catch (error) {
    deps.log?.("summary_check.failed", { taskId: pass.task.taskId, number: pass.pullRequest.number, error: errorName(error) });
    return "failed";
  }
}

export interface StopDependencies extends SummaryCheckDependencies {
  store: Pick<DocumentStore, "get" | "put" | "query">;
  repository(project: string, revision: number, repositoryId: string, orgId: OrgId): Promise<{ url: string; codeHost: CodeHost } | undefined>;
  scope(orgId: OrgId): HostScope;
}

/** A run that may still hold a required Check: in progress, or a failure. */
const stillOpen = (record: SummaryCheckRecord): boolean => record.runId !== undefined && (record.status === "in_progress" || record.conclusion === "failure");

/** Finishes one open run as neutral ("Rovara stopped following this pull request") and records it. False when the host refused the write. */
async function finishOpen(deps: SummaryCheckDependencies, home: { url: string; codeHost: CodeHost }, scope: HostScope, record: SummaryCheckRecord, budget?: ReadBudget): Promise<boolean> {
  if (home.codeHost.upsertSummaryCheck === undefined || record.runId === undefined) return false;
  const payload = rovaraCheckOf({ proof: { kind: "not_judged" }, ci: "pending", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: record.firstSeenAtMs, nowMs: deps.now(), stopped: true });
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
