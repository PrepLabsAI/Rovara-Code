// BETA 12-14 (C-3): what a grown change's higher-level reviews found, for the task view. The stop that says "The standard reviews found problems to fix" listed nothing: the reviews' answers were counted and their words were dropped. The tier
// pass now keeps the words of each must-fix finding (`tier-review-calls.ts` `mustFixItemsOf`, in the two role rows of `tier-review-budget.ts`), and this reads them back for the head the pull requests are at now. Read-only for every reader:
// a grown change's reviews have no accept move (a new version is reviewed afresh), so the page lists what to fix and the person asks for changes or closes. A version reviewed before the words were kept shows the count and no items.
import { GROWTH_WORDS, type OrgId, type TaskViewGrowthFindings } from "@agentx/contracts";
import { keptReviewItems } from "../build-step/tier-review-budget.js";
import { boundCommits } from "../merge/change-tier-read.js";
import { growthOwedOf, owedLevelOf } from "../merge/grown-owed.js";
import { readMergeTracking } from "../merge/store.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";

/**
 * The findings that must be fixed at the stop where the grown change's reviews found problems on the pull requests' current head; undefined at any other state (nothing owed, the reviews running or unable to run, a closed task). Never throws:
 * a read that fails leaves the view as it was (the stop still says what it says, with no list).
 */
export async function growthFindingsOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, orgId: OrgId, task: TaskRecord): Promise<TaskViewGrowthFindings | undefined> {
  try {
    const workflow = task.workflow;
    const level = owedLevelOf(workflow);
    if (workflow === undefined || level === undefined || task.closedAt !== undefined || workflow.stage !== "WAIT_FOR_MERGE") return undefined;
    const items = await readMergeTracking(deps.store, task.taskId, orgId);
    const owed = growthOwedOf(workflow, items);
    if (owed?.state !== "needs_you" || owed.reason !== GROWTH_WORDS.short.foundProblems(level)) return undefined;
    const head = boundCommits(items.filter((item) => item.state === "open").map((item) => ({ repositoryId: item.repositoryId, headSha: item.headSha }))).headSha;
    if (head === undefined) return undefined;
    const kept = await keptReviewItems(deps, { taskId: task.taskId, head, level });
    return {
      level, mustFix: kept.mustFix,
      items: kept.items.map((item) => ({ review: item.role === "security_review" ? "security" as const : "code" as const, text: item.text })),
    };
  } catch {
    return undefined;
  }
}
