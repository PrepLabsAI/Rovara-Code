// The plan card of the task view (FABLE-ZERO-SETUP-AND-PLAN-UI-1210 section 3.7): the card for the document a task waits on (requirements, design or plan), built from the task's own stored document with no model call, and the one place
// that decides the risk word, the files, the money and the reader's standing on it. The web page, Slack, Linear and the pull request draw this shape and keep no plan wording of their own.
//
// Rules this file keeps:
//  - Only a document the task waits on now has a card; a task that moved on has none, so the card (an open approval) and an "Approved" badge cannot show together.
//  - A document that cannot be read, fails its digest, is not this task's own object or is Markdown (no structure to read) has no card. Never a guess.
//  - Source code is the read rule's (`paths`): a reader who may not read source sees how many files change, never their names (and no path in a risk reason).
//  - Money is the reader's (`money`): a reader who may not see the task's figures gets no cost, limit or minutes.
import {
  planCardWaitingOn, PlanCardViewSchema, type PlanCardApprovalField, redactText, type DecisionRisk, type PlanCardKind, type PlanCardView, type PlanOneScreen, type PlanRiskWord, type RunEstimate, type TaskViewCore, type WorkflowArtifact, type WorkflowSnapshot,
} from "@agentx/contracts";
import { loadWorkflowDocument, type LoadedDocument } from "../../developer/plan-document-reader.js";
import { planOneScreen } from "../../developer/plan-one-screen.js";
import { gradeApprovalRisk } from "../design-review/decision.js";
import { planFactsOf } from "../decisions/plan-risk.js";
import { riskTierOf } from "../decisions/risk-tier.js";
import { currentDocumentType } from "../decisions/workflow-subject.js";
import type { TaskRecord } from "../task-flow/records.js";

/** A stored document's reader (the same shape the spec read takes). */
export type PlanCardRead = (objectKey: string, maxBytes: number) => Promise<string | undefined>;

/** What the reader may see of the task's money: the limit the task is held to. Absent: no figure (the card says nothing about cost or time). */
export interface PlanCardMoney { limitUsd: number | undefined }

const RISK_WORD: Record<DecisionRisk, PlanRiskWord> = { low: "Low", medium: "Medium", high: "High" };

/** The tier's sentences name up to two files after a colon ("Touches sensitive paths: a.ts, b.ts."): without the proof of reading source the sentence stands and the files do not. */
const PATH_SENTENCES = [/^(Changes infrastructure, IAM or data files): .*\.$/u, /^(Touches sensitive paths): .*\.$/u, /^(Touches infrastructure, IAM or data): .*\.$/u];
const withoutPathsIn = (reason: string): string => { for (const pattern of PATH_SENTENCES) { const found = pattern.exec(reason); if (found !== null) return `${found[1]!}.`; } return reason; };

/** The task's waiting document: the latest stored version of the document the workflow waits on, read from the task's own object folder and checked against its digest. Undefined when the task does not wait on one or it cannot be read. */
async function waitingDocumentOf(read: PlanCardRead, task: TaskRecord): Promise<{ kind: PlanCardKind; loaded: LoadedDocument; workflow: WorkflowSnapshot; artifact: WorkflowArtifact } | undefined> {
  const workflow = task.workflow;
  if (workflow === undefined || task.closedAt !== undefined || workflow.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING") return undefined;
  const kind = currentDocumentType(workflow);
  const artifact = workflow.artifacts.filter((entry) => entry.type === kind).at(-1);
  // Only this task's own stored documents are read: a pointer to any other object, on a bucket several companies share, is a document that does not read.
  if (artifact === undefined || artifact.format !== "structured" || !artifact.objectKey.startsWith(`private/${task.ownerKey}/${task.workspaceId}/`)) return undefined;
  const loaded = await loadWorkflowDocument(read, artifact, {}).catch(() => undefined);
  return loaded === undefined || loaded.format !== "structured" ? undefined : { kind, loaded, workflow, artifact };
}

/**
 * The tier word and its fixed-words reason for a document. The WORD is the approval gate's own, from the gate's own function and inputs (`gradeApprovalRisk`: the plan or design as loaded, the workflow, the request text and the task's high
 * estimate), so the card never says Low where the gate enforces High; this holds for a plan, a design and the requirements alike. The reason is the tier rule's first sentence, kept only when that rule reaches the same word (a reason that
 * does not explain the word would mislead).
 */
function riskOf(kind: PlanCardKind, loaded: LoadedDocument, workflow: WorkflowSnapshot, requestText: string | undefined, costHighUsd: number | undefined): { word: PlanRiskWord; reason: string | undefined } {
  const facts = planFactsOf(loaded, workflow);
  const word = RISK_WORD[gradeApprovalRisk({ loaded, workflow, requestText, ...(costHighUsd === undefined ? {} : { costHighUsd }) })];
  const tier = kind === "plan"
    ? riskTierOf("approve_plan", { plan: { files: facts.files, untestedClaims: facts.untestedClaims, unread: facts.unread, ...(facts.accessChange === true ? { accessChange: true } : {}), ...(facts.setupChange === true ? { setupChange: true } : {}), ...(costHighUsd === undefined ? {} : { costHighUsd }) } })
    : kind === "design" ? riskTierOf("approve_design", { design: { files: facts.files } }) : riskTierOf("approve_requirements", {});
  return { word, reason: RISK_WORD[tier.risk] === word ? tier.reasons[0] : undefined };
}

/** The card for a loaded structured document, with no read and no clock: the same card whoever asks (the task view, a chat, a ticket, the pull request). `paths`: file names may be shown. `estimate` and `limitUsd`: the dollar figures, left out for a reader who may not see money. `costHighUsd`: the task's high estimate as the approval gate reads it, given to EVERY reader (it grades the risk word, which is the same for all; only the figures are hidden). Undefined when the document is Markdown or its card does not read. */
export function planCardOfDocument(loaded: LoadedDocument, workflow: WorkflowSnapshot, input: { kind?: PlanCardKind; requestText?: string | undefined; paths: boolean; estimate?: RunEstimate | undefined; limitUsd?: number | undefined; costHighUsd?: number | undefined }): PlanOneScreen | undefined {
  if (loaded.format !== "structured") return undefined;
  const kind = input.kind ?? currentDocumentType(workflow);
  const risk = riskOf(kind, loaded, workflow, input.requestText, input.costHighUsd);
  const reason = risk.reason === undefined ? undefined : redactText(input.paths ? risk.reason : withoutPathsIn(risk.reason));
  try {
    return planOneScreen(loaded.plan, { kind, risk: risk.word, riskReason: reason, estimate: input.estimate, limitUsd: input.limitUsd, paths: input.paths });
  } catch {
    // The schema refuses a card that does not read (a model's text can break one rule): no card, never a broken one.
    return undefined;
  }
}

/** The card for the document the task waits on, or undefined when there is none to show. `paths`: the reader may read source code. `money`: the reader may see the task's money (undefined: nothing about cost or time is shown). */
export async function planCardOf(read: PlanCardRead, task: TaskRecord, input: { paths: boolean; money: PlanCardMoney | undefined }): Promise<PlanOneScreen | undefined> {
  const waiting = await waitingDocumentOf(read, task);
  if (waiting === undefined) return undefined;
  const runEstimate = (task as { runEstimate?: RunEstimate }).runEstimate;
  // The gate grades with the task's high estimate whoever reads (`decisions.ts riskOf`): the word never depends on who may see money, only the figures do.
  const costHighUsd = typeof runEstimate?.highUsd === "number" ? runEstimate.highUsd : undefined;
  return planCardOfDocument(waiting.loaded, waiting.workflow, { kind: waiting.kind, requestText: typeof task["requestText"] === "string" ? task["requestText"] : undefined, paths: input.paths, costHighUsd,
    estimate: input.money === undefined ? undefined : runEstimate, limitUsd: input.money?.limitUsd });
}

/** Whose approval the card waits on, in one sentence ("Waiting on Dana to approve. You can read the plan."): the person, else the role, else the plain "someone". */
function waitingOnSentence(wait: TaskViewCore["wait"]): string {
  const who = wait?.who?.name ?? wait?.role;
  return planCardWaitingOn(who === undefined || who === "" ? "someone" : redactText(who));
}

/**
 * The card as the task view serves it: the card and where this reader stands on it. Only while the view waits on an approval of the document (`PLAN_APPROVAL`: the one wait code of a plan, a design and the requirements); in any other state, the
 * card is not served, so the page cannot draw an open approval beside an "Approved" badge. A reader who may decide gets `needs_you` (the buttons are the view's own `action` and `secondary`); everyone else gets the sentence and no button.
 */
export function planCardViewOf(card: PlanOneScreen | undefined, core: Pick<TaskViewCore, "status" | "wait" | "action">, fields?: readonly PlanCardApprovalField[] | undefined): PlanCardView | undefined {
  if (card === undefined || core.wait?.code !== "PLAN_APPROVAL") return undefined;
  const mayDecide = core.status === "needs_you" && core.action?.allowed === true;
  const parsed = PlanCardViewSchema.safeParse({ ...card, approval: mayDecide ? { state: "needs_you", ...(fields === undefined || fields.length === 0 ? {} : { fields }) } : { state: "waiting_on", waitingOn: waitingOnSentence(core.wait) } });
  return parsed.success ? parsed.data : undefined;
}
