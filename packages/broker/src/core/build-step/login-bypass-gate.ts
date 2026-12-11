// N4 (zero-setup browser proof): a login bypass never lands in a customer's pull request. The judge is contracts/src/login-bypass.ts (a deterministic scan of the diff the coding run reported, which the changed-files reader
// already holds per file: `ChangedFileEntry.loginBypass`). This file is the build step's use of it, in the way `test-change-gate.ts` uses the test-change rules: a finished build whose change ADDS a way to skip sign-in outside
// the tests is blocked as a code fault with the fixed words (`WORKFLOW_BLOCK_REASONS.loginBypassAdded`), and the automatic send back that follows is the coder's ONE turn to remove it, inside the same send-back, spend and day
// limits as any other code fault. The same bypass in other code (the turn is used) is the final stop (`loginBypassStopped`): nothing is opened or updated, and a person decides. A build with no bypass drops the record.
// Applies to every build, a fix round for an open pull request included: a push to a pull request is judged like its opening. The worker judges the commit it pushes again (worker/src/login-bypass-guard.ts), from Git
// and not from this report, so a diff that could not be read here (`complete` is false) is still caught before anything leaves the machine. A seam that cannot be read leaves the change to that second look (logged), never held.
import { WORKFLOW_BLOCK_REASONS, WorkflowSnapshotSchema, LOGIN_BYPASS_FINDINGS_MAX, type LoginBypassFinding, type WorkflowLoginBypass, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import type { ChangedFileEntry } from "../proof/verification-report.js";
import { reportedDiffRead } from "./changed-files.js";

export interface BuiltLoginBypass {
  /** What the workflow keeps: a record to write, `null` to drop the one it holds (a clean build), undefined to leave it as it is. */
  record: WorkflowLoginBypass | null | undefined;
  /** Why the build is blocked: the coder's one turn (`added`), or the final stop (`stopped`). Absent: nothing is blocked. */
  block?: "added" | "stopped";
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
 * Judges the change a finished build holds. Undefined when this host has no diff reader or the diff could not be read at all (logged): the worker's own check of the commit it pushes is then the guard.
 * `read` is a seam for tests; the build step reads the task's own diff.
 */
export async function builtLoginBypass(
  deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string,
  read: () => Promise<{ files: readonly ChangedFileEntry[]; complete: boolean } | undefined> = () => reportedDiffRead(deps, task.workspaceId),
): Promise<BuiltLoginBypass | undefined> {
  try {
    const diff = await read();
    if (diff === undefined) { log(deps, { event: "build_step.login_bypass_unjudged", taskId: task.taskId, why: "no_diff_reader" }); return undefined; }
    if (diff.files.length === 0 && !diff.complete) { log(deps, { event: "build_step.login_bypass_unjudged", taskId: task.taskId, why: "diff_unreadable" }); return undefined; }
    return decideLoginBypass(workflow.loginBypass, candidateDigest, loginBypassFindingsOf(diff.files));
  } catch (error) {
    log(deps, { event: "build_step.login_bypass_unjudged", taskId: task.taskId, why: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

/** Where the build step takes what the gate decides: the record to keep, and the reason the build is blocked with. */
export interface LoginBypassSink { record: (record: BuiltLoginBypass["record"]) => void; failure: (reason: string) => void }

/**
 * The build step's one call: judges the finished build and hands the record to `sink`; a bypass found blocks the build (`sink.failure` has the fixed words, and this throws, which the step's catch turns into the block): the coder's
 * one turn the first time, the final stop after it. A build with no bypass, or one that could not be judged, returns.
 */
export async function enforceLoginBypass(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string, sink: LoginBypassSink): Promise<void> {
  const judged = await builtLoginBypass(deps, task, workflow, candidateDigest);
  sink.record(judged?.record);
  if (judged?.block === undefined) return;
  sink.failure(judged.block === "added" ? WORKFLOW_BLOCK_REASONS.loginBypassAdded : WORKFLOW_BLOCK_REASONS.loginBypassStopped);
  throw new Error(judged.block === "added" ? "the change adds a way to skip sign-in outside tests" : "the change still adds a way to skip sign-in outside tests");
}

/** The workflow with this record: written, dropped (`null`) or left as it is (undefined). */
export function withLoginBypass(workflow: WorkflowSnapshot, record: WorkflowLoginBypass | null | undefined): WorkflowSnapshot {
  if (record === undefined) return workflow;
  if (record === null) { const { loginBypass: _dropped, ...rest } = workflow; void _dropped; return WorkflowSnapshotSchema.parse(rest); }
  return WorkflowSnapshotSchema.parse({ ...workflow, loginBypass: record });
}
