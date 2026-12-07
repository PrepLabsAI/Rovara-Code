// The one open Ask of a task: the question round a task waits on, whichever flow asked it. Today two flows put questions to a person: Understand's (the request is unclear) and the design review's (a finding the planner
// cannot settle). Both are answered through the same path (`POST /v1/dev/tasks/{id}/answers`), so "is the task waiting for an answer, which round, what rule" has ONE answer, here, and every page, card, route and chat
// reply reads it. Pure and browser-safe: it reads the snapshot and nothing else.
import { ASK_RISK_OPTIONS, ASK_RISK_RECOMMENDED, ASK_RISK_REASON_PREFIX, ASK_RISK_WHY, AskPolicySchema, askWhoOfRisk, type AskPolicy } from "./ask-card.js";
import { isHighRiskDesign, type DesignQuestion, type DesignReason, type WorkflowDesignReview } from "./design-review.js";
import type { IntentQuestion } from "./rovara-code.js";
import { openRiskHold, type WorkflowRiskHold } from "./task-workflow.js";

/** The policy of a design question: a design that touches data, login, money, personal data, other services or infrastructure is high risk, and its questions are answered by the task owner (or a People co-owner) only (G1206-256). No default: a design decision is a person's. */
export function designAskPolicy(review: { reasons: readonly DesignReason[] }): AskPolicy {
  const risk = isHighRiskDesign(review.reasons) ? "high" : "low";
  return AskPolicySchema.parse({ kind: "clarify", risk, who: askWhoOfRisk(risk) });
}

export type OpenAsk =
  | { family: "understand"; round: number; questions: readonly IntentQuestion[]; policy: AskPolicy }
  | { family: "design"; round: number; questions: readonly DesignQuestion[]; policy: AskPolicy }
  | { family: "risk"; round: number; findings: WorkflowRiskHold["findings"]; policy: AskPolicy };

interface AskWorkflow {
  stage: string; state: string;
  intent?: { rounds: number; assessment?: { kind: "questions"; questions: readonly IntentQuestion[] } | { kind: "ready" | "answer" } | undefined } | undefined;
  designReview?: WorkflowDesignReview | undefined;
  /** The risks a review left that a person has not answered (`riskHold`), with what is needed to tell the draft pull request is open and waiting. */
  riskHold?: WorkflowRiskHold | undefined;
  candidate?: { digest: string } | undefined;
  pullRequests?: ReadonlyArray<{ required: boolean; state: string }> | undefined;
  decisions?: ReadonlyArray<{ reason: string }> | undefined;
}

/** A held risk is a danger dispute: a person answers it, never a default, and only the people on the task may (owner decision G1206-256: its owner or a People co-owner; the rule of every Ask, `askWhoOfRisk`). */
const RISK_POLICY: AskPolicy = Object.freeze({ kind: "risk", risk: "high", who: askWhoOfRisk("high") } as const);

/** Understand's questions are policy-free: the task owner answers, nothing is decided for them. */
const UNDERSTAND_POLICY: AskPolicy = Object.freeze({ kind: "clarify", risk: "low", who: "task_owner" } as const);

/** The Ask the task waits on, or undefined: Understand's questions (UNDERSTAND/WAITING with a questions assessment), or the design review's question card (status "waiting_answers", the latest round asked and not answered). */
export function openAskOf(workflow: AskWorkflow): OpenAsk | undefined {
  if (workflow.stage === "UNDERSTAND") {
    const asked = workflow.intent?.assessment;
    return workflow.state === "WAITING" && asked?.kind === "questions" && workflow.intent !== undefined ? { family: "understand", round: workflow.intent.rounds, questions: asked.questions, policy: UNDERSTAND_POLICY } : undefined;
  }
  // The risks a review left: asked once the draft pull request that lists them is open and waiting, the round counted from the answers already given (a send back that came back with a risk is a new Ask).
  const hold = openRiskHold(workflow);
  if (hold !== undefined && workflow.stage === "WAIT_FOR_MERGE" && workflow.state === "WAITING" && (workflow.pullRequests ?? []).some((pullRequest) => pullRequest.required && pullRequest.state !== "MERGED")) {
    return { family: "risk", round: 1 + (workflow.decisions ?? []).filter((decision) => decision.reason.startsWith(ASK_RISK_REASON_PREFIX)).length, findings: hold.findings, policy: RISK_POLICY };
  }
  // The review's own status is the wait ("waiting_answers" is only ever set with the workflow at PLAN/WAITING, and `answerDesignQuestions` checks that again).
  const review = workflow.designReview;
  const round = review?.rounds.at(-1);
  if (review?.status !== "waiting_answers" || round?.questions === undefined || round.answers !== undefined) return undefined;
  return { family: "design", round: round.round, questions: round.questions, policy: designAskPolicy(review) };
}

/** One question of an open Ask as every surface reads it, whichever flow asked it: Understand's questions have no consequence or why; a design question has both. */
export interface AskQuestionView {
  id: string;
  text: string;
  options: ReadonlyArray<{ id: string; label: string; consequence?: string | undefined }>;
  recommended?: string | undefined;
  why?: string | undefined;
}

/** The questions of an open Ask, in the one shape (Understand's question text, a design question's `unclear` line). An Understand question with no options is a question in words only. */
export function openAskQuestionsOf(ask: OpenAsk): AskQuestionView[] {
  if (ask.family === "risk") return [{ id: "q1", text: riskQuestionText(ask.findings), options: ASK_RISK_OPTIONS, recommended: ASK_RISK_RECOMMENDED, why: ASK_RISK_WHY }];
  if (ask.family === "design") return ask.questions.map((question) => ({ id: question.id, text: question.unclear, options: question.options, recommended: question.recommended, why: question.why }));
  return ask.questions.map((question) => ({ id: question.id, text: question.text, options: question.options ?? [], recommended: question.recommended }));
}

const oneLine = (text: string, max: number): string => text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, max);

/** The held risk as a question: how many there are and the first of them with their place in the code. The full list is in the draft pull request. */
function riskQuestionText(findings: WorkflowRiskHold["findings"]): string {
  const part = (finding: WorkflowRiskHold["findings"][number]): string => `${oneLine(finding.text, 90).replace(/[.\s]+$/u, "")}${finding.file === undefined ? "" : ` (${oneLine(finding.file, 60)}${finding.line === undefined ? "" : `:${String(finding.line)}`})`}`;
  const listed = findings.slice(0, 2).map(part).join("; ");
  const more = findings.length - 2;
  return `The review left ${findings.length === 1 ? "a risk" : `${String(findings.length)} risks`} it could not settle: ${listed}${more > 0 ? `; and ${String(more)} more` : ""}. What now?`.slice(0, 300);
}
