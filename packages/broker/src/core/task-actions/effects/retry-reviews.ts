// The owner's Retry of a grown change's reviews (`task.retry-reviews`): the move the "needs you" states of `growthOwedOf` offer where a retry can help (the reviews could not run, or the task's count of reviewer calls is used up).
// ONE call into `retryScopeChecks`, which keeps every cap as it is: it clears the failed attempts of the current head (a head's own call count is never reset, so a version that used its calls is reviewed again only as a new version), resets
// the task's count once for the press and audited, and refuses what a re-run must not wash out (reviews that found problems). Pressing it spends nothing by itself: the next pass asks the reviewer through the task's spending meter, as
// every review does, so a spending limit still stops it.
import { GROWTH_WORDS, agentXError, type ActionBinding } from "@agentx/contracts";
import { retryScopeChecks } from "../../build-step/scope-question.js";
import { growthOwedOf, owedLevelOf, type GrowthOwed } from "../../merge/grown-owed.js";
import { readMergeTracking } from "../../merge/store.js";
import type { TaskFlowDeps } from "../../task-flow/deps.js";
import type { TaskRecord } from "../../task-flow/records.js";
import { wakeMergeTrackingForPerson } from "../../../services/merge-tracking.js";
import type { ActionEnv, PressContext, Performed } from "../types.js";
import { taskIsOpen } from "./moves.js";

/** What a grown change owes now, only for an open task whose pull request waits and whose change grew (everything else asks nothing of the store). */
async function owedOf(deps: TaskFlowDeps, task: TaskRecord): Promise<GrowthOwed | undefined> {
  const workflow = task.workflow;
  if (!taskIsOpen(task) || workflow === undefined || workflow.stage !== "WAIT_FOR_MERGE" || owedLevelOf(workflow) === undefined) return undefined;
  return growthOwedOf(workflow, await readMergeTracking(deps.store, task.taskId, task.companyId));
}

/** Offered while the reviews are stopped at a state a retry can help (`GrowthOwed.retry`). Async on purpose: a host with no store (a card for no one in particular) offers nothing. */
export async function retryReviewsWhen(env: ActionEnv, task: TaskRecord): Promise<ActionBinding | undefined> {
  const owed = await owedOf(env.deps, task);
  return owed?.retry === true && task.workflow !== undefined ? { revision: task.workflow.revision } : undefined;
}

/** Why the move is not offered, in words that say what will work instead (the press's refusal); undefined where nothing grew or nothing is owed, which keeps the plain "not offered". */
export async function retryReviewsRefusedWords(env: ActionEnv, task: TaskRecord): Promise<string | undefined> {
  const owed = await owedOf(env.deps, task).catch(() => undefined);
  if (owed === undefined) return undefined;
  if (owed.state === "reviewing") return GROWTH_WORDS.retryRefused.nothing;
  if (owed.cap === true) return GROWTH_WORDS.retryRefused.cap;
  if (owed.words === GROWTH_WORDS.callLimit(owed.level)) return GROWTH_WORDS.retryRefused.version;
  // Problems found is told by its own words: `nextNewVersion` (too large, empty) reads the same as `nextNeedsYou`, and is not a must-fix.
  return owed.words === GROWTH_WORDS.foundProblems(owed.level) ? GROWTH_WORDS.retryRefused.mustFix : owed.next;
}

export async function performRetryReviews(ctx: PressContext): Promise<Performed> {
  const answer = await retryScopeChecks(ctx.deps, ctx.task.taskId, ctx.caller.principal.personId);
  if (answer !== "retrying") {
    const said = answer === "refused_must_fix" ? GROWTH_WORDS.retryRefused.mustFix : GROWTH_WORDS.retryRefused.nothing;
    throw agentXError("TASK_ACTION_NOT_OFFERED", said, { reason: "not_offered", writes: "none", said });
  }
  // The task's tracking row is due now, so the pass that asks the reviewer again is the next one, not the next poll.
  await wakeMergeTrackingForPerson(ctx.deps.store, ctx.task.taskId, (ctx.deps.now?.() ?? new Date()).getTime()).catch(() => undefined);
  return { status: "started" };
}
