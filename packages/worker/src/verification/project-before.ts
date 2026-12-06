// A project check that FAILED after the change and has no `before` (a fresh hosted workspace holds no history, so every `before` is unknown and the class would be `failing_no_before`, which counts as the change's own failure) is
// rerun ONCE on the unchanged code, inside the round's own time budget, the way D-16 measures an agent command's before (original-code.ts shows the original files and puts the agent's back exactly). What the original code
// answered becomes the check's `before`, and the class follows from the one rule (`classifyCheck`): failed before is `already_failing` (it does not block, and says so), passed before is a `regression` (the agent's to fix, as
// ever). A check that could not be measured keeps its unknown `before` and stays a failure: a regression is never excused for want of a measurement. Only failing checks are rerun, so a passing round costs nothing more.
import { classifyCheck, type CheckEntry, type CheckOutcome } from "@agentx/contracts";
import { projectCheckKey } from "./check-history.js";
import { runChecks, type CheckPlan, type CheckRunners } from "./checks.js";
import { isWorkspaceUnsafe, type OriginalCode } from "./original-code.js";

/** The share of a round's budget the before reruns may use (the same as an agent command's), so the after runs always have time left. */
export const PROJECT_BEFORE_BUDGET_SHARE = 0.5;

const FAILED = (outcome: CheckOutcome): boolean => outcome === "failed" || outcome === "timed_out";
const indexOf = (entry: Pick<CheckEntry, "id">): number | undefined => { const match = /^readiness:(\d+)$/u.exec(entry.id); return match === null ? undefined : Number(match[1]); };

/** The plan with every measured before in place of an unknown one (a later round of the same task does not rerun what was already measured). */
export function withMeasuredProjectBefore(plan: CheckPlan, measured: ReadonlyMap<string, CheckOutcome>): CheckPlan {
  if (plan.source !== "project" || plan.readiness === undefined || measured.size === 0) return plan;
  return { ...plan, projectBefore: plan.readiness.map((command, index) => { const known = plan.projectBefore?.[index] ?? "unknown"; return known === "unknown" ? measured.get(projectCheckKey(command)) ?? known : known; }) };
}

/** The entries with the measured before and the class it gives, for the failing project checks whose before was unknown. Everything else is returned as it was. */
function applied(plan: CheckPlan, entries: readonly CheckEntry[], measured: ReadonlyMap<string, CheckOutcome>): CheckEntry[] {
  return entries.map((entry) => {
    const index = indexOf(entry);
    const command = index === undefined ? undefined : plan.readiness?.[index];
    const before = command === undefined || entry.source !== "project" || entry.before !== "unknown" || !FAILED(entry.after) ? undefined : measured.get(projectCheckKey(command));
    return before === undefined ? entry : { ...entry, before, class: classifyCheck(before, entry.after) };
  });
}

/**
 * Measures the before of the round's failing project checks that have none, once each (`measured` keeps the answers for the task's later rounds). Never throws except for an unsafe workspace, which the caller must not
 * go on from. Nothing is measured without the original code (no repository commit known), after a stop, or when nothing failed without a before.
 */
export async function measureProjectBefore(input: {
  plan: CheckPlan; entries: readonly CheckEntry[]; measured: Map<string, CheckOutcome>; originalCode: OriginalCode | undefined; runners: CheckRunners; budgetMs: number; signal: AbortSignal; onDiagnostic?: ((message: string) => void) | undefined;
}): Promise<CheckEntry[]> {
  const { plan, entries, measured } = input;
  if (plan.source !== "project" || plan.readiness === undefined || input.originalCode === undefined || input.signal.aborted) return [...entries];
  const wanted = entries.flatMap((entry) => {
    const index = indexOf(entry);
    const command = index === undefined ? undefined : plan.readiness![index];
    return command !== undefined && entry.source === "project" && entry.before === "unknown" && FAILED(entry.after) && !measured.has(projectCheckKey(command)) ? [command] : [];
  });
  const unique = [...new Map(wanted.map((command) => [projectCheckKey(command), command])).values()];
  if (unique.length > 0) {
    try {
      const round = await input.originalCode.run(() => runChecks({ source: "project", readiness: unique, projectBefore: unique.map(() => "unknown" as const) }, input.runners, { budgetMs: input.budgetMs * PROJECT_BEFORE_BUDGET_SHARE, signal: input.signal }));
      round.entries.forEach((entry, index) => { if (entry.after !== "not_run" && entry.after !== "unknown") measured.set(projectCheckKey(unique[index]!), entry.after); });
    } catch (error) {
      if (isWorkspaceUnsafe(error)) throw error;
      try { input.onDiagnostic?.(`Rovara could not run the failing checks on the original code, so they have no before result: ${error instanceof Error ? error.message : String(error)}`); } catch { /* Reporting must not break the round. */ }
    }
  }
  return applied(plan, entries, measured);
}
