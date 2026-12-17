// The plan check's last word on Rovara's own checks (G1205 B2, G1206, FABLE-FIX-DESIGN-1207 2.7 and D3). The second model points at a proposed check by its id (`checkId`) after the planner's one revision. A remark is an opinion,
// never a reason to drop a check that works (beta 2026-12-06: a critic's "no build check" removed the one real test check and the task then ran with nothing but a text match). So a blocking point about a proposed check
// becomes a plain note that keeps the critic's words, and the check stays selected. It is also FLAGGED (`doubtedChecksOf`): the check runs, the doubt is shown on every surface, and the check does not count as proof unless a person
// trusts it at approval. A check is left out only when its own dry run says it is broken (the command could not run on the unchanged code, which the worker tells apart from an environment that cannot run
// it: only built-in file checks, grep, test and awk are tried at all) or when lint flagged it (both are dropped where the plan is stored, `core/plan/process.ts`); `brokenIds` is the same dry-run fact read again here, and only a check
// in it is left out and said so, in words that give that reason ("it could not run on the unchanged code").
import { PLAN_CRITIC_REVISIONS_MAX, redactText, type PlanCritique, type WorkflowDoubtedCheck, type WorkflowSnapshot } from "@agentx/contracts";
import { droppedCheckSentence } from "../../developer/plan-self-check.js";

type Point = PlanCritique["points"][number];

const CHECK_NAMED = /^Check\s+"?([^:"]{1,80}?)"?\s*:/u;
const sameWords = (text: string): string => text.replace(/\s+/gu, " ").trim().toLowerCase();

/** The proposed check a point names: by its id (`checkId`), else by the label the point begins with (`Check <label>:`, as older critiques wrote it). None for a point that names no check or one the plan does not have. */
function namedCheck(point: Point, proposed: ReadonlyArray<{ id: string; label: string }>): { id: string; label: string } | undefined {
  if (point.checkId !== undefined) return proposed.find((check) => check.id === point.checkId);
  const label = CHECK_NAMED.exec(point.text)?.[1];
  return label === undefined ? undefined : proposed.find((check) => sameWords(check.label) === sameWords(label));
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

export const oneLineCut = (value: string, max: number): string => { const flat = Array.from(redactText(value).replace(/\s+/gu, " ").trim()); return flat.length <= max ? flat.join("") : `${flat.slice(0, max - 1).join("")}…`; };

/**
 * The proposed checks the plan check doubted: each has a BLOCKING point that names it (`checkId`), whatever the checking model's rating (a doubt about a check is information, not a block), except a check whose dry run was broken
 * (that one is left out). These checks run; a doubted check does not count as proof for the claims the doubt covers unless a person trusts it at approval.
 * TYPED DOUBTS (Batch P, P3, owner D1; beta E2E C W4): a point the plan check typed `convention` (where the test lives, a style) is about placement, not proof: it stays a note and is never a doubt (one such point took proof
 * from all of a check's requirements, though the independent review passed four of them). A `cannot_prove` point that names claims (`claimIds`, else its `claimId`) is a doubt of those claims only. Every other point (untyped,
 * `broken`, or a `cannot_prove` naming no claim) is a doubt of the whole check, as before: the safe default. Several points about one check join: their claim scopes add up, and one whole-check point makes it whole.
 */
export function doubtedChecksOf(workflow: WorkflowSnapshot, points: readonly Point[], brokenIds: ReadonlySet<string> = new Set()): WorkflowDoubtedCheck[] {
  const proposed = workflow.checkPolicy?.proposed ?? [];
  const found = new Map<string, WorkflowDoubtedCheck>();
  for (const point of points) {
    const check = point.severity === "blocking" && point.doubt !== "convention" ? namedCheck(point, proposed) : undefined;
    if (check === undefined || brokenIds.has(check.id)) continue;
    const scope = doubtScopeOf(point);
    const before = found.get(check.id);
    if (before !== undefined) { found.set(check.id, joinedDoubt(before, scope, oneLineCut(point.text, 500))); continue; }
    const text = oneLineCut(point.text, 500);
    if (text === "") continue;
    found.set(check.id, { checkId: check.id, label: oneLineCut(check.label, 80) || check.id, text, ...(point.claimId === undefined ? {} : { claimId: point.claimId }), ...scope });
  }
  return [...found.values()].slice(0, 8);
}

/** A point's doubt type and claim scope as the record keeps it: `cannot_prove` with the claims it names; anything else (untyped, `broken`, naming no claim) is a doubt of the whole check (no `claimIds`). */
function doubtScopeOf(point: Point): Pick<WorkflowDoubtedCheck, "type" | "claimIds"> {
  if (point.doubt === "broken") return { type: "broken" };
  if (point.doubt !== "cannot_prove") return {};
  const named = [...new Set([...(point.claimIds ?? []), ...(point.claimId === undefined ? [] : [point.claimId])])].slice(0, 32);
  return named.length === 0 ? {} : { type: "cannot_prove", claimIds: named };
}

/**
 * Two doubts of one check joined: both scoped to claims, the union of the claims and both points' words (the reviewer of a claim is shown the doubt's text and must answer it, so the words of every point that scoped a claim are
 * kept); any whole-check doubt makes the join whole (the type and claims are dropped, read as every claim). When both points' words do not fit the record's 500 characters the join is whole too: a claim is never lifted by a review
 * that was not shown the point about it.
 */
function joinedDoubt(before: WorkflowDoubtedCheck, next: Pick<WorkflowDoubtedCheck, "type" | "claimIds">, nextText: string): WorkflowDoubtedCheck {
  const { type: _type, claimIds: _claims, ...rest } = before;
  void _type; void _claims;
  if (before.type !== "cannot_prove" || next.type !== "cannot_prove") return rest;
  const text = nextText === "" || before.text.includes(nextText) ? before.text : `${before.text} ${nextText}`;
  if (nextText === "" || text.length > 500) return rest;
  return { ...rest, text, type: "cannot_prove", claimIds: [...new Set([...(before.claimIds ?? []), ...(next.claimIds ?? [])])].slice(0, 32) };
}

/** The workflow with the doubted checks recorded in its check policy (the field is left out when there are none). A task with no check policy has no checks to doubt. */
export function withDoubtedChecks(workflow: WorkflowSnapshot, doubted: readonly WorkflowDoubtedCheck[]): WorkflowSnapshot {
  if (workflow.checkPolicy === undefined) return workflow;
  const { doubted: _old, trustedDoubtedIds: _trusted, ...policy } = workflow.checkPolicy;
  void _old; void _trusted;
  return { ...workflow, checkPolicy: { ...policy, ...(doubted.length === 0 ? {} : { doubted: [...doubted] }) } };
}
