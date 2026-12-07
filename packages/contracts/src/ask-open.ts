// The one open Ask of a task: the question round a task waits on, whichever flow asked it. Today two flows put questions to a person: Understand's (the request is unclear) and the design review's (a finding the planner
// cannot settle). Both are answered through the same path (`POST /v1/dev/tasks/{id}/answers`), so "is the task waiting for an answer, which round, what rule" has ONE answer, here, and every page, card, route and chat
// reply reads it. Pure and browser-safe: it reads the snapshot and nothing else.
import { AskPolicySchema, askWhoOfRisk, type AskPolicy } from "./ask-card.js";
import { isHighRiskDesign, type DesignQuestion, type DesignReason, type WorkflowDesignReview } from "./design-review.js";

/** The policy of a design question: a design that touches data, login, money, personal data, other services or infrastructure is high risk, and its questions are answered by the task owner (or a People co-owner) only (G1206-256). No default: a design decision is a person's. */
export function designAskPolicy(review: { reasons: readonly DesignReason[] }): AskPolicy {
  const risk = isHighRiskDesign(review.reasons) ? "high" : "low";
  return AskPolicySchema.parse({ kind: "clarify", risk, who: askWhoOfRisk(risk) });
}

export type OpenAsk =
  | { family: "understand"; round: number; policy: AskPolicy }
  | { family: "design"; round: number; questions: readonly DesignQuestion[]; policy: AskPolicy };

interface AskWorkflow {
  stage: string; state: string;
  intent?: { rounds: number; assessment?: { kind: string } | undefined } | undefined;
  designReview?: WorkflowDesignReview | undefined;
}

/** Understand's questions are policy-free: the task owner answers, nothing is decided for them. */
const UNDERSTAND_POLICY: AskPolicy = Object.freeze({ kind: "clarify", risk: "low", who: "task_owner" } as const);

/** The Ask the task waits on, or undefined: Understand's questions (UNDERSTAND/WAITING with a questions assessment), or the design review's question card (status "waiting_answers", the latest round asked and not answered). */
export function openAskOf(workflow: AskWorkflow): OpenAsk | undefined {
  if (workflow.stage === "UNDERSTAND") {
    return workflow.state === "WAITING" && workflow.intent?.assessment?.kind === "questions" ? { family: "understand", round: workflow.intent.rounds, policy: UNDERSTAND_POLICY } : undefined;
  }
  // The review's own status is the wait ("waiting_answers" is only ever set with the workflow at PLAN/WAITING, and `answerDesignQuestions` checks that again).
  const review = workflow.designReview;
  const round = review?.rounds.at(-1);
  if (review?.status !== "waiting_answers" || round?.questions === undefined || round.answers !== undefined) return undefined;
  return { family: "design", round: round.round, questions: round.questions, policy: designAskPolicy(review) };
}
