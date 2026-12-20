// Structured plans: the words a planning run is given when it is asked for a structured plan document (Cloud's `task-operations.ts` planning prompt and `workflow-inputs.ts`
// `structuredWorkflowPrompt`, on the ports). The rules of the document itself (the claim tree, the decisions, the checks, the quality list) are the public `planDocumentInstructions` and
// `planChecksInstructions`; this module only decides which of them a step is asked for and how a revision or the next phase is introduced. The Markdown plan prompt (`step-prompts.ts`) is
// what a worker that cannot read a structured plan is asked for.
import { PLAN_PHASE_LIMITS, PLAN_PLAIN_ENGLISH, localAwsInstruction, planChecksInstructions, planDocumentInstructions, previousPlanDocumentBlock } from "../../developer/plan-instructions.js";
import { canonicalPlanJson, planDesignLines, type PlanDocument, type PlanDocumentKind, type PlanOwnerAnswers, type WorkflowCheck } from "@agentx/contracts";
import { ownerAnswersSentence } from "../../developer/owner-answers-text.js";

import type { FeatureE2EPlanningContextResult } from "../../e2e/feature-plan-planning-context.js";

const KIND_NAMES: Record<PlanDocumentKind, string> = { requirements: "requirements", design: "design", plan: "coding plan" };

/** A structured document a planning run is told about: the earlier version of this document, or the approved document this one builds on. */
export interface StructuredPlanContext {
  kind: PlanDocumentKind;
  version: number;
  plan: PlanDocument;
  /** The owner's answers to that document's decisions, as they approved it (an empty list: AgentX's recommended answer to each) or sent it back with them changed. Absent: none are mentioned. */
  chosen?: PlanOwnerAnswers["chosen"] | undefined;
}

/** What a structured planning prompt needs of the project and the task. */
export interface StructuredPlanInput {
  kind: PlanDocumentKind;
  path: "QUICK" | "FULL";
  /** Rovara Code version 2 (every Code task): the plan may say no code change is needed and a coding plan must name what changes, which files and how it is tested. */
  rovaraV2: boolean;
  /** Source-backed context from the pinned project and prepared commit; only coding plans consume it. */
  e2ePlanningContext?: FeatureE2EPlanningContextResult;
  /** Claim numbers the task's earlier documents dropped: they may not come back. */
  retired?: readonly string[] | undefined;
  /** Rung 2: the project's verified profile says its app starts, so a coding plan is asked for page checks. */
  appStarts?: boolean | undefined;
  /** With `appStarts`: the pages Get ready found in the app, named to the planner beside the page-check ask. */
  appPages?: readonly string[] | undefined;
  /** BV3: with `appStarts`, the host's workers run measure checks, so a coding plan is also asked for `pageMeasures`. */
  pageMeasures?: boolean | undefined;
  /** BVW2: with `signedIn` and `pageMeasures`, the host's workers run signed-in measure checks, so a coding plan is also asked for `signedInMeasures`. */
  signedInMeasures?: boolean | undefined;
  /** Rung 3: the app starts and the profile's auth facts give Rovara a sign-in path, so a coding plan is also asked for signed-in checks. Only with `appStarts`. */
  signedIn?: boolean | undefined;
  /** Path b: with `signedIn`, the app's sign-in is its own sign-up form, so the coding plan is also asked for `signUpSetup` (how each role's test account is made). */
  signUp?: boolean | undefined;
  /** The AWS services Rovara local AWS provides to this task's checks: the coding plan is told Rovara starts them, sets the endpoint and credentials, and resets them between runs. */
  localAws?: readonly string[] | undefined;
  /** Present for a task with a check policy: the repositories the checks run in and the checks that always run. */
  checks?: { repositoryPaths: readonly string[]; required: readonly Pick<WorkflowCheck, "label" | "command">[]; verifiedTests?: ReadonlyArray<{ command: string; path: string }> | undefined } | undefined;
}

/** What a coding plan is asked for about the app in a browser: page checks when the app starts, the pages it has, signed-in checks when Rovara can sign in, and the sign-up setup when the sign-in is the app's own sign-up form. */
function browserAsksOf(input: StructuredPlanInput): Pick<Parameters<typeof planDocumentInstructions>[0], "pageChecks" | "pageMeasures" | "appPages" | "signedInChecks" | "signedInMeasures" | "signUpSetup"> {
  if (input.appStarts !== true) return {};
  return { pageChecks: true, ...(input.pageMeasures === true ? { pageMeasures: true } : {}), ...(input.appPages === undefined || input.appPages.length === 0 ? {} : { appPages: input.appPages }), ...(input.signedIn === true ? { signedInChecks: true, ...(input.signUp === true ? { signUpSetup: true } : {}), ...(input.signedInMeasures === true && input.pageMeasures === true ? { signedInMeasures: true } : {}) } : {}) };
}

/** The rules of a structured planning run for one document kind. */
export function structuredPlanRules(input: StructuredPlanInput): string {
  const instructions = planDocumentInstructions({
    kind: input.kind, path: input.path, anchors: true, planQuality: true,
    ...(input.kind === "plan" ? { promptChecks: true } : {}),
    ...(input.kind !== "plan" || input.e2ePlanningContext === undefined ? {} : { e2ePlanningContext: input.e2ePlanningContext }),
    ...(input.kind === "plan" ? browserAsksOf(input) : {}),
    ...(input.rovaraV2 ? { noChangeOption: true, requiredParts: true, setupChanges: true } : {}),
    ...(input.retired === undefined || input.retired.length === 0 ? {} : { retired: input.retired }),
  });
  const checks = input.kind === "plan" && input.checks !== undefined ? `\n\n${planChecksInstructions(input.checks.repositoryPaths, input.checks.required, input.checks.verifiedTests)}` : "";
  const localAws = input.kind === "plan" && (input.localAws?.length ?? 0) > 0 ? `\n\n${localAwsInstruction(input.localAws!)}` : "";
  return `Planning phase only. Do not edit, write, or create files. Inspect the request and repository. ${PLAN_PHASE_LIMITS} Avoid filler and include only material risks or genuine unanswered questions. ${PLAN_PLAIN_ENGLISH} This document is shown to the owner for approval before the next phase or code changes.\n\n${instructions}${checks}${localAws}`;
}

/**
 * How a step that follows a decision is introduced. Changes sent back: the planner gets the current document as data, to write back whole, with the owner's changed answers. Approval of a
 * Full phase: the next phase builds on the approved document, whose claims keep their IDs, and the owner's answers settle its decisions. The first document of a task has no introduction.
 */
export function structuredPlanIntro(input: { kind: PlanDocumentKind; previous?: StructuredPlanContext | undefined }): string {
  const { previous } = input;
  if (previous === undefined) return "";
  const answers = previous.chosen === undefined ? "" : ownerAnswersSentence(previous.plan, previous.chosen);
  if (previous.kind === input.kind) {
    return `Revise the current ${KIND_NAMES[input.kind]}. The owner's requested changes follow the document.${answers}\n\nReturn the complete revised document. Do not edit files.\n\n${previousPlanDocumentBlock({ json: canonicalPlanJson(previous.plan) })}`;
  }
  const next = input.kind === "design" ? "design" : "coding plan";
  // The `design` member belongs to the design alone (a coding plan that wrote it back would be refused), so the next document is shown the approved design's words beside the claims, not inside the JSON.
  const { design, ...withoutDesign } = previous.plan;
  const approvedDesign = design === undefined ? "" : `\n\nThe approved design, in words (information only; do not write a design member):\n${planDesignLines(design).join("\n")}`;
  return `Prepare the next owner-review document for this request. The owner approved the ${KIND_NAMES[previous.kind]} (version ${previous.version}) below. Write the ${next} as the planning instructions describe, building on the approved document. Do not edit files.${answers}\n\n${previousPlanDocumentBlock({ json: canonicalPlanJson(withoutDesign) })}${approvedDesign}`;
}
