// ONE-PLAN 1211: what the Linear sink's comment mode reads of a ticket's task besides the view, once per notice run (`TicketFacts`): the task's title, the task log (with the plan's summary written while the plan waits, once per revision, so the
// root still shows the plan after it is decided), the workflow the stop is read from, the reason a queued task was stopped, the setup warning, and the ready line's facts at `status_only`. Never throws for a task of another company: it answers nothing.
import { queryAll, type DocumentStore, type OrgId, type TaskView } from "@agentx/contracts";
import { setupBrokenWarningMessage, setupEvidenceOf, setupTrustLineOf } from "../setup-agent/recheck-rows.js";
import { taskKey } from "../task-flow/keys.js";
import { planSummaryEntryOf } from "../task-log/entries.js";
import type { PlanSummaryFacts } from "../task-log/milestones.js";
import { appendTaskLog, readTaskLog } from "../task-log/store.js";
import type { Binding } from "./notifier.js";
import type { TicketFacts } from "./ticket-facts.js";
import { momentOfView } from "./ticket-notices.js";

export interface TicketFactsInputs {
  store: Pick<DocumentStore, "get" | "put" | "query">;
  companyId: OrgId;
  now: () => number;
  /** The summary of the plan waiting for review (the task log's `plan_summary`). Absent: the log keeps none. */
  planSummaryOf?: ((orgId: OrgId, taskId: string) => Promise<PlanSummaryFacts | undefined>) | undefined;
  setupUrl?: ((project: string) => string | undefined) | undefined;
}

/** The setup facts of a ticket's task: the warning while the setup needs repair, and the evidence line for the pull request comment. */
async function setupFactsOf(inputs: TicketFactsInputs, view: TaskView, project: string, moment: ReturnType<typeof momentOfView>): Promise<Pick<TicketFacts, "setupWarning" | "trustLine">> {
  const { store, companyId } = inputs;
  const evidence = view.stage === "plan" || view.status === "queued" ? undefined : await setupEvidenceOf({ store, companyId }, project, view.id).catch(() => undefined);
  const trustLine = moment === "pr_opened" ? await setupTrustLineOf({ store, companyId }, project, view.id).catch(() => undefined) : undefined;
  return {
    ...(evidence?.state === "broken" && evidence.recheckKey !== undefined ? { setupWarning: { key: `setup_paused#${evidence.recheckKey}`, text: setupBrokenWarningMessage(evidence.failedStep ?? "setup", inputs.setupUrl?.(project)) } } : {}),
    ...(trustLine === undefined ? {} : { trustLine }),
  };
}

/** The ready line's own facts (the pull request's verdict and the customer's eval line) from the milestone the merge code wrote, read only where a fixed comment says them. */
async function readyFactsOf(store: TicketFactsInputs["store"], taskId: string): Promise<TicketFacts["ready"]> {
  const rows = await queryAll(store, { pk: `DEVTASK#${taskId}`, sk: { op: "beginsWith", prefix: "CODE_MILESTONE#pr_ready#" } }).catch(() => []);
  const last = rows.at(-1);
  return last === undefined ? undefined : { ...(typeof last["verdict"] === "string" ? { verdict: last["verdict"] } : {}), ...(typeof last["evalLine"] === "string" ? { evalLine: last["evalLine"] } : {}) };
}

/** While a plan waits its summary is kept in the task log (once per revision), so the root still shows the plan after it is decided. */
async function keepPlanSummary(inputs: TicketFactsInputs, view: TaskView): Promise<void> {
  if ((view.card === undefined && view.wait?.code !== "PLAN_APPROVAL") || inputs.planSummaryOf === undefined) return;
  const facts = await inputs.planSummaryOf(inputs.companyId, view.id).catch(() => undefined);
  const entry = facts === undefined ? undefined : planSummaryEntryOf({ ...facts, at: new Date(inputs.now()).toISOString() });
  if (entry !== undefined) await appendTaskLog(inputs.store, { orgId: inputs.companyId, taskId: view.id, entries: [entry] });
}

export function ticketFactsReader(inputs: TicketFactsInputs): (view: TaskView, binding: Extract<Binding, { kind: "ticket" }>) => Promise<TicketFacts | undefined> {
  const { store, companyId } = inputs;
  return async (view, binding) => {
    const base = binding.ctx?.ticket;
    const task = await store.get(taskKey(view.id));
    if (base === undefined || task === undefined || (task["orgId"] ?? task["companyId"]) !== companyId) return undefined;
    await keepPlanSummary(inputs, view);
    const project = typeof task["project"] === "string" ? task["project"] : binding.project;
    const moment = momentOfView(view);
    const ready = base.level === "status_only" && moment === "pr_opened" ? await readyFactsOf(store, view.id) : undefined;
    return {
      ...base, title: typeof task["title"] === "string" ? task["title"] : "", entries: await readTaskLog(store, companyId, view.id), workflow: task["workflow"] as TicketFacts["workflow"],
      ...(task["closedAt"] !== undefined && typeof task["queueStopped"] === "string" ? { queueStopped: task["queueStopped"] } : {}),
      ...(await setupFactsOf(inputs, view, project, moment)), ...(ready === undefined ? {} : { ready }),
    };
  };
}
