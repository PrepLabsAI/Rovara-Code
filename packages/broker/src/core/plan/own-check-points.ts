// The plan check's last word on Rovara's own checks (G1205 B2, G1206). The second model points at a proposed check ("Check <label>: ...") after the planner's one revision. A remark is an opinion, never a reason to drop a check
// that works (beta 2026-12-06: a critic's "no build check" removed the one real test check and the task then ran with nothing but a text match). So a blocking point about a proposed check becomes a plain note that keeps the
// critic's words, and the check stays selected. A check is left out only when its own dry run says it is broken (the command could not run on the unchanged code, which the worker tells apart from an environment that cannot run
// it: only built-in file checks, grep, test and awk are tried at all) or when lint flagged it (both are dropped where the plan is stored, `core/plan/process.ts`); `brokenIds` is the same dry-run fact read again here, and only a check in it
// is left out and said so, in words that give that reason ("it could not run on the unchanged code").
import { PLAN_CRITIC_REVISIONS_MAX, type PlanCritique, type WorkflowSnapshot } from "@agentx/contracts";
import { droppedCheckSentence } from "../../developer/plan-self-check.js";

type Point = PlanCritique["points"][number];

const CHECK_NAMED = /^Check\s+"?([^:"]{1,80}?)"?\s*:/u;

/** The proposed check a point names by its label (`Check <label>:`), compared without case or spacing. */
function namedCheck(point: Point, proposed: ReadonlyArray<{ id: string; label: string }>): { id: string; label: string } | undefined {
  const label = CHECK_NAMED.exec(point.text)?.[1];
  if (label === undefined) return undefined;
  const key = (text: string): string => text.replace(/\s+/gu, " ").trim().toLowerCase();
  return proposed.find((check) => key(check.label) === key(label));
}

/**
 * The points after the LAST plan check, with each blocking point about a proposed check turned into a note that the check was left out, and the ids of the proposed checks that stay selected. Nothing changes before the last check
 * (the planner's revision comes first), for a point that names no check, or for a note.
 */
export function withoutFlaggedOwnChecks(workflow: WorkflowSnapshot, points: readonly Point[], brokenIds: ReadonlySet<string> = new Set()): { points: Point[]; selectedProposedIds?: string[] } {
  const proposed = workflow.checkPolicy?.proposed ?? [];
  const last = (workflow.critique?.revisions ?? 0) >= PLAN_CRITIC_REVISIONS_MAX;
  if (!last || proposed.length === 0) return { points: [...points] };
  const dropped = new Set<string>();
  const next = points.map((point): Point => {
    const check = point.severity === "blocking" ? namedCheck(point, proposed) : undefined;
    if (check === undefined) return point;
    // A working check is kept: the remark stays as a note (in the critic's own words) and the check runs.
    if (!brokenIds.has(check.id)) return { ...point, severity: "note" };
    dropped.add(check.id);
    return { ...point, severity: "note", text: droppedCheckSentence(check.label, point.claimId !== undefined, "broken") };
  });
  if (dropped.size === 0) return { points: next };
  const selected = workflow.checkPolicy?.selectedProposedIds ?? proposed.map((check) => check.id);
  return { points: next, selectedProposedIds: selected.filter((id) => !dropped.has(id)) };
}

/** What the plan check settles after the last check: the points and verdict with every blocking point about one of Rovara's own checks turned into a note (a broken check is also left out) (a verdict with no blocking point left is `ok`), and the proposed checks that stay selected. */
export function ownCheckOutcome(workflow: WorkflowSnapshot, settled: { points: readonly Point[]; verdict: "ok" | "revise" }, brokenIds: ReadonlySet<string> = new Set()): { points: Point[]; verdict: "ok" | "revise"; selectedProposedIds?: string[] } {
  const own = withoutFlaggedOwnChecks(workflow, settled.points, brokenIds);
  return { ...own, verdict: own.points.some((point) => point.severity === "blocking") ? settled.verdict : "ok" };
}

/** The workflow with only the kept proposed checks selected (unchanged when none was dropped). */
export function withKeptChecks(workflow: WorkflowSnapshot, selectedProposedIds: string[] | undefined): WorkflowSnapshot {
  return selectedProposedIds === undefined || workflow.checkPolicy === undefined ? workflow : { ...workflow, checkPolicy: { ...workflow.checkPolicy, selectedProposedIds } };
}
