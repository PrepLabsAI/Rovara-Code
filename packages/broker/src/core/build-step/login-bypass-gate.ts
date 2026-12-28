// N4 (zero-setup browser proof): a login bypass never lands in a customer's pull request. The judge is contracts/src/login-bypass.ts (a deterministic scan of the diff the coding run reported, which the changed-files reader
// already holds per file: `ChangedFileEntry.loginBypass`). This file is the build step's use of it, in the way `test-change-gate.ts` uses the test-change rules: a finished build whose change ADDS a way to skip sign-in outside
// the tests is blocked as a code fault with the fixed words (`WORKFLOW_BLOCK_REASONS.loginBypassAdded`), and the automatic send back that follows is the coder's ONE turn to remove it, inside the same send-back, spend and day
// limits as any other code fault. The same bypass in other code (the turn is used) is the final stop (`loginBypassStopped`): nothing is opened or updated, and a person decides. A build with no bypass drops the record.
// Applies to every build, a fix round for an open pull request included: a push to a pull request is judged like its opening. The worker judges the commit it pushes again (worker/src/login-bypass-guard.ts), from Git
// and not from this report, so a diff that could not be read here (`complete` is false) is still caught before anything leaves the machine. A diff that cannot be read here (cut short with no file shown, missing, failing its digest, or a read that threw) is HELD for a person (`loginBypassUnchecked`): it fails closed, never a pass. Only a host with no diff reader wired at all (no artifact store: no deployment, only a bare test host) leaves the change to that second look, logged.
import { WORKFLOW_BLOCK_REASONS, WorkflowSnapshotSchema, LOGIN_BYPASS_FINDINGS_MAX, loginBypassAnswerSaysNone, type LoginBypassFinding, type WorkflowLoginBypass, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import type { ChangedFileEntry } from "../proof/verification-report.js";
import { reportedDiffRead } from "./changed-files.js";
import { noteHeldHead, releasedHoldOf } from "../task-flow/overrides.js";

export interface BuiltLoginBypass {
  /** What the workflow keeps: a record to write, `null` to drop the one it holds (a clean build), undefined to leave it as it is. */
  record: WorkflowLoginBypass | null | undefined;
  /** Why the build is blocked: the coder's one turn (`added`), the final stop (`stopped`), or the diff could not be read, so it is held for a person (`unchecked`). Absent: nothing is blocked. */
  block?: "added" | "stopped" | "unchecked";
}

/** The findings the files of a diff carry, in the diff's order, at most the record holds. */
export function loginBypassFindingsOf(files: readonly ChangedFileEntry[]): LoginBypassFinding[] {
  return files.flatMap((file) => (file.loginBypass ?? []).map((kind) => ({ path: file.path, kind }))).slice(0, LOGIN_BYPASS_FINDINGS_MAX);
}

/**
 * The decision for one finished build, from what the diff holds and what the task kept. Pure.
 * - nothing found: the record is dropped (a bypass that is gone is gone);
 * - found, and the task kept nothing, or kept it for these very same bytes of code (a rerun of the checks): the coder's one turn;
 * - found again in other code than the one the turn was given for, or already stopped: the final stop.
 */
export function decideLoginBypass(kept: WorkflowLoginBypass | undefined, candidateDigest: string, findings: readonly LoginBypassFinding[]): BuiltLoginBypass {
  if (findings.length === 0) return { record: kept === undefined ? undefined : null };
  const files = findings.slice(0, LOGIN_BYPASS_FINDINGS_MAX);
  const stopped = kept !== undefined && (kept.turnGiven || kept.candidateDigest !== candidateDigest);
  return { record: { candidateDigest, files, turnGiven: stopped }, block: stopped ? "stopped" : "added" };
}

/**
 * Judges the change a finished build holds. Fails CLOSED: a diff that could not be read (or whose read threw) is `block: "unchecked"`, held for a person, never a pass; a diff cut short that still shows files is judged by those files,
 * and held when they show nothing. Undefined only when this host has no diff reader wired at all (logged): the worker's own check of the commit it pushes is then the guard.
 * `read` is a seam for tests; the build step reads the task's own diff.
 */
export async function builtLoginBypass(
  deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string,
  read: () => Promise<LoginBypassRead | undefined> = () => reportedDiffRead(deps, task.workspaceId),
): Promise<BuiltLoginBypass | undefined> {
  try {
    const raw = await read();
    if (raw === undefined) { log(deps, { event: "build_step.login_bypass_unjudged", taskId: task.taskId, why: "no_diff_reader" }); return undefined; }
    const diff = judgedRead(raw);
    const found = diff.findings;
    // Owner decision 2026-12-11: a person who may approve the plan released the hold for THIS code, with a reason and their name (`hold-release.ts`). The release passes exactly the findings that person saw (the same file and kind) on this very
    // code, and a change that could not be read only when the release was for a change that could not be read; anything else the diff holds is judged as it always was.
    const released = found.length === 0 && diff.complete ? undefined : await releasedHoldOf(deps.store, task.taskId, candidateDigest).catch(() => undefined); // an unreadable release is no release: the hold stands
    const findings = released === undefined ? found : found.filter((finding) => !(released.files ?? []).some((seen) => seen.path === finding.path && seen.kind === finding.kind));
    if (releasePasses(released, found.length, findings.length, diff.complete)) {
      log(deps, { event: "build_step.login_bypass_released", taskId: task.taskId, findings: found.length });
      // The hold is gone for these findings; the record of them is dropped like a clean build's (other code is judged afresh).
      return { record: workflow.loginBypass === undefined ? undefined : null };
    }
    if (findings.length === 0 && !diff.complete) return await unchecked(deps, task, candidateDigest, "diff_unreadable");
    return decideLoginBypass(workflow.loginBypass, candidateDigest, findings);
  } catch (error) {
    return await unchecked(deps, task, candidateDigest, error instanceof Error ? error.name : "unknown");
  }
}

/** What the gate reads of a diff: its listed files and whether the read is whole; a reader that scanned the whole text also says whether the TEXT is whole and what the scan found over every path. */
export interface LoginBypassRead { files: readonly ChangedFileEntry[]; complete: boolean; textComplete?: boolean | undefined; loginBypass?: readonly LoginBypassFinding[] | undefined }

/**
 * HO-12 (alarm 2): the findings and the completeness the gate judges by. With the text scanned whole (`textComplete`), a list capped at its most files is no reason to hold: the findings come from every path the text shows (a
 * bypass in the 201st file included), and only a cut text (a truncation note, a missing base) is "could not read". A reader that gives only the listed files is judged as before: its findings, and held when its list is not whole.
 */
function judgedRead(read: LoginBypassRead): { findings: LoginBypassFinding[]; complete: boolean } {
  if (read.textComplete === undefined || read.loginBypass === undefined) return { findings: loginBypassFindingsOf(read.files), complete: read.complete };
  const listed = loginBypassFindingsOf(read.files);
  const seen = new Set(read.loginBypass.map((finding) => `${finding.kind}\u0000${finding.path}`));
  // The whole-text scan is the judge; a finding the listed files carry that it lacks (never expected: both come from one scan) is kept, so the union never finds less than either.
  const findings = [...read.loginBypass, ...listed.filter((finding) => !seen.has(`${finding.kind}\u0000${finding.path}`))].slice(0, LOGIN_BYPASS_FINDINGS_MAX);
  return { findings, complete: read.textComplete };
}

/**
 * Whether a release lets this read through. A release of findings passes a COMPLETE read whose findings are all ones it named; a read cut short shows only part of the change, so it never passes on a release of findings. A release of a
 * change that could not be read passes a read that shows nothing (it is the same unreadable change).
 */
function releasePasses(released: { files?: readonly unknown[] | undefined } | undefined, foundCount: number, leftCount: number, complete: boolean): boolean {
  if (released === undefined || leftCount > 0) return false;
  return foundCount > 0 ? complete : (released.files ?? []).length === 0;
}

/** The held result: the diff could not be read, so nobody has looked at it for a way past sign-in. The record is left as it is. */
async function unchecked(deps: TaskFlowDeps, task: TaskRecord, candidateDigest: string, why: string): Promise<BuiltLoginBypass> {
  log(deps, { event: "build_step.login_bypass_unchecked", taskId: task.taskId, why });
  // The diff head the hold is for is noted beside the task (the workflow's record needs a finding), so a person may release it; best effort, and when it fails the hold stands as before.
  await noteHeldHead(deps.store, task.taskId, candidateDigest, deps.now?.() ?? new Date()).catch(() => undefined);
  return { record: undefined, block: "unchecked" };
}

/** Where the build step takes what the gate decides: the record to keep, and the reason the build is blocked with. */
export interface LoginBypassSink { record: (record: BuiltLoginBypass["record"]) => void; failure: (reason: string) => void }

const BLOCK_REASON = { added: WORKFLOW_BLOCK_REASONS.loginBypassAdded, stopped: WORKFLOW_BLOCK_REASONS.loginBypassStopped, unchecked: WORKFLOW_BLOCK_REASONS.loginBypassUnchecked } as const;
const BLOCK_ERROR = { added: "the change adds a way to skip sign-in outside tests", stopped: "the change still adds a way to skip sign-in outside tests", unchecked: "the change could not be read to check it for a way to skip sign-in" } as const;

/**
 * The build step's one call: judges the finished build and hands the record to `sink`; a bypass found blocks the build (`sink.failure` has the fixed words, and this throws, which the step's catch turns into the block): the coder's
 * one turn the first time, the final stop after it; a diff that could not be read is held for a person. A build with no bypass, or on a host with no diff reader, returns.
 */
export async function enforceLoginBypass(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string, sink: LoginBypassSink): Promise<void> {
  const judged = await builtLoginBypass(deps, task, workflow, candidateDigest);
  sink.record(judged?.record);
  if (judged?.block === undefined) return;
  sink.failure(BLOCK_REASON[judged.block]);
  throw new Error(BLOCK_ERROR[judged.block]);
}

/** The workflow with this record: written, dropped (`null`) or left as it is (undefined). */
export function withLoginBypass(workflow: WorkflowSnapshot, record: WorkflowLoginBypass | null | undefined): WorkflowSnapshot {
  if (record === undefined) return workflow;
  if (record === null) { const { loginBypass: _dropped, ...rest } = workflow; void _dropped; return WorkflowSnapshotSchema.parse(rest); }
  return WorkflowSnapshotSchema.parse({ ...workflow, loginBypass: record });
}

/**
 * A review report without the findings that only say "no" to the sign-in question (`LOGIN-BYPASS: none`): the question asks for a finding only when there is a bypass, so a plain no is no finding. A report that held nothing else
 * and was marked as having findings is a pass. Anything not certainly a no stays as the reviewer wrote it.
 */
export function withoutLoginBypassNones<T extends Record<string, unknown>>(report: T): T {
  const findings = report["findings"];
  if (!Array.isArray(findings)) return report;
  const kept = findings.filter((finding) => !(typeof finding === "object" && finding !== null && typeof (finding as { text?: unknown }).text === "string" && loginBypassAnswerSaysNone(finding as { text: string; file?: unknown; line?: unknown })));
  if (kept.length === findings.length) return report;
  return { ...report, findings: kept, ...(kept.length === 0 && report["status"] === "FINDINGS" ? { status: "PASS" } : {}) };
}
