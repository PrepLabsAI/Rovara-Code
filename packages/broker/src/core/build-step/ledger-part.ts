// ONE-PROOF-PATH-DESIGN-1213, step P1: what the broker itself knows of the plan's checks at dispatch and result time, so a check it did NOT send the worker is said ("Couldn't check: the check was not run (<reason>)") and never silently
// absent. The worker reports the checks it ran (`proof-pack.json`); this reports the ones the broker withheld, with the same fixed reasons (`COULDNT_RUN_REASONS`). It changes no dispatch, adds no check and can lift no verdict.
import type { CouldntRunReason, LedgerRow, PlanDocument, WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { OperationRecord, TaskRecord } from "../task-flow/records.js";
import { selectedCommandChecksOf, type LedgerKeepInput } from "../proof/proof-ledger.js";
import { approvedCodingPlan } from "./plan-input.js";

/** The kinds of a plan's browser checks and why each was not sent (a kind absent here was sent, has nothing planned, or is held back for a reason that is not this step's: a recipe that needs a sign-in, the run's mode). */
export type BrowserNotSent = Partial<Record<"page_check" | "signed_in_check", CouldntRunReason>>;

async function approvedPlanOfWorkflow(deps: Pick<TaskFlowDeps, "artifacts">, workflow: Pick<WorkflowSnapshot, "artifacts" | "decisions"> | undefined): Promise<PlanDocument | undefined> {
  if (workflow === undefined) return undefined;
  return (await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined))?.structured;
}

/**
 * The fixed reason a plan's page checks and signed-in checks are not sent to the worker, for the cases that used to be silent: this install keeps no run evidence (`capture_off`), or it does, there is no recipe to run them with, and
 * Get ready never proved the app starts (`app_not_started`), or no page could be named (`no_page_to_open`), or nothing at all is set (`no_recipe`). A recipe that exists but is not used by this run (a sign-in recipe in a coding run, a
 * signed-in check in a coding run) is not named here: those are carried by P4 and P5. Never throws.
 */
export async function browserNotSentOf(deps: Pick<TaskFlowDeps, "keepEvidence" | "browserEvidence" | "artifacts">, task: TaskRecord, workflow: Pick<WorkflowSnapshot, "artifacts" | "decisions"> | undefined): Promise<BrowserNotSent> {
  try {
    const plan = await approvedPlanOfWorkflow(deps, workflow ?? task.workflow);
    const kinds = [...((plan?.pageChecks?.length ?? 0) + (plan?.pageMeasures?.length ?? 0) > 0 ? ["page_check" as const] : []), ...((plan?.signedInChecks?.length ?? 0) + (plan?.signedInMeasures?.length ?? 0) > 0 ? ["signed_in_check" as const] : [])];
    if (kinds.length === 0) return {};
    let reason: CouldntRunReason | undefined;
    if (deps.keepEvidence === undefined) reason = "capture_off";
    else if (await deps.browserEvidence?.recipe(task, { plan }).catch(() => undefined) === undefined) {
      const said = await deps.browserEvidence?.couldntCheck?.(task, { plan }).catch(() => undefined);
      reason = said === "app_not_started" || said === "no_page_to_open" ? said : "no_recipe";
    }
    return reason === undefined ? {} : Object.fromEntries(kinds.map((kind) => [kind, reason]));
  } catch {
    return {};
  }
}

/** One `couldnt_run` row per planned check of a kind the run's dispatch did not carry (`sent` absent), when its reason is known; none otherwise. */
function notSentRows(checks: ReadonlyArray<{ id: string }> | undefined, kind: "page_check" | "signed_in_check", reason: CouldntRunReason | undefined, sent: unknown): LedgerRow[] {
  if (reason === undefined || sent !== undefined) return [];
  return (checks ?? []).map((check) => ({ checkId: check.id, kind, status: "couldnt_run", reason }));
}

/**
 * The ledger input of a run: one `couldnt_run` row for each planned page or signed-in check the run's own dispatch did not carry (read from the operation's stored payload, never from the worker) whose reason is known, and the selected
 * commands in the worker's order. Undefined when there is nothing to say and no command (the keeper then still keeps the worker's pack, if any, through `commands: []`).
 */
export async function ledgerPartOf(deps: Pick<TaskFlowDeps, "keepEvidence" | "browserEvidence" | "artifacts">, task: TaskRecord, workflow: WorkflowSnapshot, operation: Pick<OperationRecord, "dispatch">): Promise<{ ledger: LedgerKeepInput }> {
  const commands = selectedCommandChecksOf(workflow.checkPolicy);
  const rows: LedgerRow[] = [];
  try {
    const plan = await approvedPlanOfWorkflow(deps, workflow);
    const payload = operation.dispatch.payload;
    const notSent = await browserNotSentOf(deps, task, workflow);
    rows.push(...notSentRows(plan?.pageChecks, "page_check", notSent.page_check, payload["browserEvidencePageChecks"]));
    // BV: a measure check is a signed-out browser check (ledger kind `page_check`), withheld for the same reasons.
    rows.push(...notSentRows(plan?.pageMeasures, "page_check", notSent.page_check, payload["browserEvidencePageMeasures"]));
    rows.push(...notSentRows(plan?.signedInChecks, "signed_in_check", notSent.signed_in_check, payload["browserEvidenceSignedIn"]));
    // BVW2: a signed-in measure check is a signed-in check (ledger kind `signed_in_check`), withheld for the same reasons.
    rows.push(...notSentRows(plan?.signedInMeasures, "signed_in_check", notSent.signed_in_check, payload["browserEvidenceSignedIn"]));
  } catch { /* informational: no rows */ }
  return { ledger: { rows, commands } };
}
