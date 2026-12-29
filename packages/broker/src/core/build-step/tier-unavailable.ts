// BETA 2026-12-01 (Task C): a tier pass that THREW logged `tier_checks.unavailable error=Error` (the error's name and nothing else) and wrote nothing, so the task kept saying "Rovara is running the standard
// reviews" for a pass that could not run. This is the one place a thrown pass is told apart (its kind, where it stopped, the words of the error), logged, and recorded on the head as a review that did not run,
// so the card says so and the existing re-run rules (a wait that doubles, at most `REVIEW_RUNS_MAX` runs) apply to it like to any other outage of the reviews.
import { change, when, type WorkflowFlow } from "@agentx/contracts";
import { tierReviewRecorded, type TierLevel } from "../decisions/change-tier.js";
import { withoutTierReviews } from "../decisions/tier-floor-state.js";
import { REVIEW_RUNS_MAX, askedAgainByItself, failureKindsOf, reviewAttempt } from "../merge/grown-owed.js";
import { inertLine } from "../proof/inert-text.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { flowIs } from "../task-flow/flow-guard.js";
import { taskKey } from "../task-flow/keys.js";
import { readTask } from "../task-flow/reads.js";
import type { TaskRecord } from "../task-flow/records.js";
import { ownQuickChecks, quickCheckEntry, withQuickChecks } from "../task-flow/stage-selection.js";
import { iso, log } from "../task-flow/support.js";

/** Where the pass stopped, as one fixed word (it is also what the person's words are chosen by: `GROWTH_WORDS.why`). */
export type TierPhase = "start" | "read_host" | "read_changes" | "read_commits" | "read_plan" | "choose_model" | "floor" | "reviews" | "write" | "notice";

/** What the pass knew when it threw: the phase it was in, and the level and head its reviews are owed on (when it had got that far). */
export interface TierWhere { phase: TierPhase; level?: TierLevel | undefined; head?: string | undefined }

/** Remembers the level the reviews are owed at, once the pass has found the change grew (a small change owes none). */
export function noteLevel(where: TierWhere, level: TierLevel | undefined, grew: boolean): void {
  if (grew && level !== "small") where.level = level;
}

/** The pass's own allowance (its requests or its time) ran out: it is asked again by the next pass and says nothing new about the reviews. */
const PASS_STOPS: ReadonlySet<string> = new Set(["GithubBudgetExhaustedError", "TrackingRequestCapError", "AbortError"]);

/** What a thrown error is, for the log: its name, a kind (`pass_budget` the pass's own allowance, `host` a code host that did not answer, `error` anything else), a code when it has one, and its words (cut and made safe). */
export function describeFailure(error: unknown): { name: string; kind: "pass_budget" | "host" | "error"; code?: string; message: string } {
  const name = error instanceof Error ? error.name : "unknown";
  const code = typeof (error as { code?: unknown } | null)?.code === "string" ? (error as { code: string }).code : undefined;
  const message = inertLine(error instanceof Error ? error.message : typeof error === "string" ? error : "", 200);
  return { name, kind: PASS_STOPS.has(name) ? "pass_budget" : code === "RUNTIME_UNAVAILABLE" ? "host" : "error", ...(code === undefined ? {} : { code }), message };
}

/** The runs the attempt of this level and head has used so far (an entry from before the count was kept is one run). */
function runsSoFar(flow: WorkflowFlow | undefined, level: TierLevel, head: string): number {
  const earlier = ownQuickChecks(flow).find((check) => check.detail?.includes(reviewAttempt(level, head)) === true && failureKindsOf(check.detail ?? "").length > 0);
  return earlier === undefined ? 0 : Number(/\bruns=(\d+)/u.exec(earlier.detail ?? "")?.[1] ?? "1");
}

/** OP 1229: whether the head's attempt is an answer that could not be read and could hold a must-fix: it waits for a person, and a pass that could not run never writes over it (that would ask for another answer by itself). */
const waitsForPerson = (flow: WorkflowFlow | undefined, level: TierLevel, head: string): boolean =>
  ownQuickChecks(flow).some((check) => check.detail?.includes(reviewAttempt(level, head)) === true && failureKindsOf(check.detail).includes("malformed") && !askedAgainByItself(check.detail));

/** The attempt as the pass writes one: no findings, did not run, and why (the phase). `limit=` and the review's own tokens are never in it. */
export const unavailableAttempt = (level: TierLevel, head: string, runs: number, phase: TierPhase): string => `${reviewAttempt(level, head)} 0 findings, 0 must be fixed; did not run (unavailable); runs=${String(runs)}; why=${phase}`;

/** A pass that answered "unavailable" WITHOUT throwing (a repository the project does not name, no head to bind, a head that moved while it was read, a record another writer kept changing): the same line, with a fixed kind and words. */
export function logTierStop(deps: TaskFlowDeps, task: TaskRecord, where: TierWhere, stop: { kind: "no_repository" | "no_head" | "head_moved" | "record_busy" | "no_files"; message: string }): "unavailable" {
  log(deps, { event: "tier_checks.unavailable", taskId: task.taskId, error: "none", kind: stop.kind, phase: where.phase, message: stop.message });
  return "unavailable";
}

/**
 * Logs why a pass threw, and (when the reviews are owed on a known head) records one outage attempt for it, so the person's card says the reviews could not run and why. Best effort: nothing here throws. A stop by the
 * pass's own allowance is logged but not recorded: nothing about the reviews happened, and the next pass asks again.
 */
export async function noteTierUnavailable(deps: TaskFlowDeps, task: TaskRecord, where: TierWhere, error: unknown): Promise<void> {
  const failure = describeFailure(error);
  log(deps, { event: "tier_checks.unavailable", taskId: task.taskId, error: failure.name, kind: failure.kind, phase: where.phase, ...(failure.code === undefined ? {} : { code: failure.code }), message: failure.message });
  if (failure.kind === "pass_budget" || where.level === undefined || where.head === undefined) return;
  const { level, head } = { level: where.level, head: where.head };
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await readTask(deps, task.taskId);
      const flow = current?.workflow?.flow;
      if (current === undefined || current.closedAt !== undefined || flow === undefined || tierReviewRecorded(flow, level, head)) return;
      const runs = runsSoFar(flow, level, head);
      // A head whose runs are spent stays as it is (only a new push runs it again); the entry is kept as written.
      if (runs >= REVIEW_RUNS_MAX || waitsForPerson(flow, level, head)) return;
      const noted = withoutTierReviews(withQuickChecks(flow, [quickCheckEntry({ kind: "code_config", outcome: "failed", at: iso(deps), detail: unavailableAttempt(level, head, runs + 1, where.phase) })]), head);
      const written = await deps.store.update({ key: taskKey(task.taskId), ops: [change.set(["workflow", "flow"], JSON.parse(JSON.stringify(noted)) as never)], condition: when.and(when.notExists("closedAt"), flowIs(flow)) });
      if (written.applied) return;
    }
  } catch { /* the log line says what happened; the next pass records it */ }
}
