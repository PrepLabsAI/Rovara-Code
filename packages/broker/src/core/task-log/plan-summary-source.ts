// The shared log's plan summary: the card's summary lines and the decision gate's risk tier, without private cost figures.
// Read at the moment the plan waits for review, for the revision that waits.
import { TASK_LOG_PLAN_LINES_MAX, TASK_LOG_PLAN_LINE_MAX, untrustedDoubtedCheckIds, type DocumentStore, type OrgId, type WorkflowArtifact, type WorkflowCheckPolicy, type WorkflowSnapshot } from "@agentx/contracts";
import { loadWorkflowDocument } from "../../developer/plan-document-reader.js";
import { textReaderOf } from "../build-step/plan-input.js";
import { readAutoServices } from "../test-env/auto-services.js";
import { planCardOf } from "../task-view/plan-card.js";
import { waitsOnAdminRule } from "../decisions/waiting-index.js";
import { documentSummary } from "../decisions/plan-summary.js";
import type { DecisionGate } from "../decisions/approval-gate.js";
import { WORKFLOW_DOCUMENT_KIND, currentDocumentType } from "../decisions/workflow-subject.js";
import type { ArtifactReader } from "../task-flow/deps.js";
import { taskKey } from "../task-flow/keys.js";
import type { TaskRecord } from "../task-flow/records.js";
import type { PlanSummaryFacts } from "./milestones.js";

export interface PlanSummarySourceDeps {
  store: Pick<DocumentStore, "get">;
  artifacts: ArtifactReader | undefined;
  gate: Pick<DecisionGate, "requirement">;
}

/**
 * D3: a ticket (Linear) cannot decide an approval, so what it shows is what a person needs to know before they go to the Rovara page: the plan check doubted some checks, they run, and they count as proof only if the person
 * trusts them there. One line, put last (it replaces the last summary line when the summary is full).
 */
export function withDoubtedLine(lines: readonly string[], policy: Pick<WorkflowCheckPolicy, "doubted" | "trustedDoubtedIds"> | undefined): string[] {
  const open = new Set(untrustedDoubtedCheckIds(policy));
  const labels = (policy?.doubted ?? []).filter((entry) => open.has(entry.checkId)).map((entry) => entry.label.replace(/\s+/gu, " ").trim());
  if (labels.length === 0) return [...lines];
  const first = labels[0]!.length > 60 ? `${labels[0]!.slice(0, 59)}…` : labels[0]!;
  const sentence = labels.length === 1
    ? `The plan check doubted the check "${first}". It runs, but counts as proof only if you trust it when you approve on the Rovara page.`
    : `The plan check doubted ${String(labels.length)} checks, such as "${first}". They run, but count as proof only if you trust them when you approve on the Rovara page.`;
  return [...lines.slice(0, TASK_LOG_PLAN_LINES_MAX - 1), Array.from(sentence).slice(0, TASK_LOG_PLAN_LINE_MAX).join("")];
}

/** The summary of the plan this company's task waits on, or undefined when it does not wait on one, the document cannot be read or says nothing usable. */
export function planSummarySourceOf(deps: PlanSummarySourceDeps): (orgId: OrgId, taskId: string) => Promise<PlanSummaryFacts | undefined> {
  return async (orgId, taskId) => {
    const task = await deps.store.get(taskKey(taskId));
    if (task === undefined || (task["orgId"] ?? task["companyId"]) !== orgId || task["closedAt"] !== undefined) return undefined;
    const workflow = task["workflow"] as WorkflowSnapshot | undefined;
    if (workflow === undefined || workflow.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING") return undefined;
    const artifact: WorkflowArtifact | undefined = workflow.artifacts.filter((entry) => entry.type === currentDocumentType(workflow)).at(-1);
    if (artifact === undefined) return undefined;
    // Only this task's own stored documents are read (the decision card's rule): a pointer to any other object, on a bucket several companies share, is a document that does not read.
    if (typeof task["ownerKey"] !== "string" || typeof task["workspaceId"] !== "string" || !artifact.objectKey.startsWith(`private/${task["ownerKey"]}/${task["workspaceId"]}/`)) return undefined;
    const summary = documentSummary(await loadWorkflowDocument(textReaderOf(deps.artifacts), artifact, {}).catch(() => undefined));
    if (summary === undefined) return undefined;
    // The one card (FABLE-ZERO-SETUP-AND-PLAN-UI-1210 3.5): a ticket is read by everyone on it, so no file names and no private cost.
    const autoServices = typeof task["project"] === "string" ? await readAutoServices({ store: deps.store as DocumentStore }, orgId, task["project"], taskId) : undefined;
    const card = await planCardOf(textReaderOf(deps.artifacts), task as unknown as TaskRecord, { paths: false, money: undefined, autoServices }).catch(() => undefined);
    const found = await deps.gate.requirement(orgId, WORKFLOW_DOCUMENT_KIND, taskId);
    return {
      revision: workflow.revision, needed: summary.needed, lines: withDoubtedLine(summary.lines, workflow.checkPolicy), risk: found?.risk ?? "high", ...(card === undefined ? {} : { card }), ...(waitsOnAdminRule(task) ? { adminWait: true as const } : {}),
    };
  };
}
