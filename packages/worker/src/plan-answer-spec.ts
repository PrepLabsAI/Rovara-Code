// The planner's answer tool (C-PLANTOOL): the requirements, the design and the coding plan are delivered by calling `submit_requirements`, `submit_design` or `submit_plan` instead of being typed as JSON into a fenced
// block in the model's final text. The arguments are the plan's wire form (packages/contracts/src/plan-wire.ts), fitted to a provider's strict mode; the accepted arguments become the same `agentx-plan` block the
// planner's reader (`parsePlanDocument`) reads. The tool's check is that reader and the checks the run makes on the plan after it (the three parts of a coding plan, the design member, the citations of code), so a plan
// the tool accepts is a plan the step keeps, and a refused one is fixed inside the same run, with the field named, instead of by a full second planning prompt (structured-answer.ts). `finishPlan` makes the same
// checks again on whatever the step ends with, as the backstop for an answer that arrived as text.
// Without the tool (the setting is off, an older broker's prompt, a prompt that asks for an E2E intent) the step answers in the fenced block as before.
import {
  PLAN_DOCUMENT_INFO_STRING, PLAN_DOCUMENT_OPENING_FENCE, WORKFLOW_PLAN_MAX_BYTES, asksForDesignMember, asksForPlanParts, designMissingParts, parsePlanDocument, planAnswerMissingParts, planAnswerToolName, planBlockFromWire, planPromptAsksForE2E, planPromptForAnswerTool, planWireSchema,
  type PlanDocumentKind,
} from "@agentx/contracts";
import { CITATION_REPAIR_HINT, PLAN_CITATION_ISSUES_MAX, checkCodeCitations, type CitationRepository } from "./plan-citations.js";
import { answerSchemaOf, answerToolInstruction, type AnswerChannelSpec } from "./structured-answer.js";

/** What the model is told about the tool: how the arguments differ from the JSON the rest of its instructions describe. */
const WIRE_NOTE = [
  "The arguments are the same document the instructions above describe, in this form:",
  "claims are one flat list in document order (a claim's number says where it belongs: 1.1 is under 1, 1.1.1 under 1.1; there is no `children`);",
  "each evidence item is one object with a `kind` and only the members of that kind;",
  "each check is one object with a `kind` (command, file-contains, file-not-contains or file-ends-with) and `proves`;",
  "a setup change is one object with a `kind` and only the members of that kind;",
  "leave out any member you do not need.",
].join(" ");

/** What a planner with the answer tool is told to do only when the tool cannot be used: the one place its step names the plain-text form (the block the reader reads when no tool call came). */
export const PLAN_TEXT_FORM = `the same JSON object between a line that is exactly ${PLAN_DOCUMENT_OPENING_FENCE} and a line of three backticks, as the end of your answer`;

/** Whether an answer tool is the planner's (`submit_plan`, `submit_design`, `submit_requirements`), as against Understand's or the plan check's. */
export const isPlanAnswerTool = (spec: AnswerChannelSpec | undefined): boolean =>
  spec !== undefined && (["requirements", "design", "plan"] as const).some((kind) => planAnswerToolName(kind) === spec.name);

/** The planner's prompt for its step: with its answer tool the prompt does not also ask for a fenced block. */
export const planStepPrompt = (prompt: string, hasPlanTool: boolean): string => (hasPlanTool ? planPromptForAnswerTool(prompt) : prompt);

/** The line that tells a step to deliver its answer through its tool; a planner's also says what plain text to write if the tool cannot be used. */
export const answerToolLineFor = (spec: AnswerChannelSpec): string => answerToolInstruction(spec.name, isPlanAnswerTool(spec) ? PLAN_TEXT_FORM : undefined);

/** How a retry asks for the plan again: with the answer tool, by calling it; without it, by writing the block as before. */
export const planAnswerAgainText = (hasAnswerTool: boolean): string =>
  (hasAnswerTool ? "call the tool again with the complete plan" : `return the complete answer again, ending with the ${PLAN_DOCUMENT_INFO_STRING} block`);

/** The problems of an answer the reader could not read, in the reader's own plain words, with how to fix it. */
function problemsText(errors: readonly string[]): string {
  return `Your plan could not be used as it is. Fix these problems and call the tool again with the complete plan:\n${errors.map((error) => `- ${error}`).join("\n")}`;
}

/** The problems of a plan whose cited code does not match the files: each one names the claim, the item and the file, and where it can the file's own line. */
function citationText(issues: readonly string[]): string {
  const lines = issues.slice(0, PLAN_CITATION_ISSUES_MAX).map((issue) => `- ${issue.replace(/\s+/gu, " ").trim()}`).join("\n");
  return `Your plan cites code that does not match the files in the workspace. Fix these problems and call the tool again with the complete plan:\n${lines}\n\n${CITATION_REPAIR_HINT}`;
}

const TOO_LONG = `Your plan is too long (the limit is ${WORKFLOW_PLAN_MAX_BYTES.toLocaleString("en-US")} bytes). Keep the most important claims and decisions, shorten or drop the rest, and call the tool again with the complete plan.`;

/** What reading a planner's answer takes besides the answer. */
export interface PlanAnswerReading {
  kind: PlanDocumentKind;
  repositoryPaths: readonly string[];
  /** The negotiated version 2 application intent: without it a version 2 intent is a problem to fix. */
  e2eVersion2Offered?: boolean;
  /** The prompt asks a coding plan for the three parts (what changes, which files, how it is tested). */
  asksForParts?: boolean;
  /** The prompt asks a design for its `design` member, and this reading holds the answer to it. */
  asksForDesign?: boolean;
}

/** The planner's answer read as its step reads it: the plan document, then the rules the prompt adds (the three parts, the design member). One reading for the answer tool's check and for `finishPlan`. */
export function readPlanAnswer(answer: string, reading: PlanAnswerReading): ReturnType<typeof parsePlanDocument> {
  const parsed = parsePlanDocument(answer, { kind: reading.kind, repositoryPaths: reading.repositoryPaths });
  if (parsed.ok && parsed.plan.e2e?.schemaVersion === 2 && reading.e2eVersion2Offered !== true) {
    return { ok: false, errors: ["the plan: e2e schemaVersion 2 was not offered for this planning step; use the schemaVersion 1 portable intent, or leave e2e out"] };
  }
  if (parsed.ok && reading.asksForParts === true) {
    const missing = planAnswerMissingParts(answer, parsed.plan);
    if (missing.length > 0) return { ok: false, errors: missing };
  }
  if (parsed.ok && reading.asksForDesign === true) {
    const missing = designMissingParts(parsed.plan);
    if (missing.length > 0) return { ok: false, errors: missing };
  }
  return parsed;
}

/** Where the plan's cited code is looked up: the workspace and its repositories. Without it the tool does not check the citations (`finishPlan` still does). */
export interface PlanCitationSource { root: string; repositories: readonly CitationRepository[] }

/** The answer tool of a planning step for a kind of document, with the reader's checks as its check. */
export function planAnswerSpec(kind: PlanDocumentKind, input: { repositoryPaths?: readonly string[]; asksForParts?: boolean; asksForDesign?: boolean; citations?: PlanCitationSource } = {}): AnswerChannelSpec {
  const what = kind === "plan" ? "coding plan" : kind === "design" ? "design" : "requirements";
  const reading: PlanAnswerReading = {
    kind, repositoryPaths: input.repositoryPaths ?? [], asksForParts: input.asksForParts === true, asksForDesign: input.asksForDesign === true,
  };
  return {
    name: planAnswerToolName(kind),
    description: `Submit the ${what}, once: put the document you would have written in the ${PLAN_DOCUMENT_INFO_STRING} block into the arguments. ${WIRE_NOTE}`,
    parameters: answerSchemaOf(planWireSchema(kind)),
    render: (args) => planBlockFromWire(args),
    check: async (text) => {
      if (Buffer.byteLength(text, "utf8") > WORKFLOW_PLAN_MAX_BYTES) return TOO_LONG;
      const read = readPlanAnswer(text, reading);
      if (!read.ok) return problemsText(read.errors);
      if (input.citations === undefined) return undefined;
      // A range that is merely off is corrected by `finishPlan` (the anchor says where it is); a citation of a file or a line that is not there is the model's to fix now.
      const { issues } = await checkCodeCitations(read.plan, input.citations.root, input.citations.repositories);
      return issues.length === 0 ? undefined : citationText(issues);
    },
  };
}

/**
 * The answer tool a planning run gets, or undefined when it answers in the fenced block: only a structured planning run (`planFormat: "structured"`, the form the broker reads), and not one whose prompt asks
 * for an E2E intent, which the wire form cannot carry.
 */
export function planAnswerSpecFor(input: {
  workflowMode: string | undefined; planFormat: string | undefined; workflowE2EPlanVersion: number | undefined; prompt: string; kind: PlanDocumentKind;
  repositories: readonly CitationRepository[]; root: string;
}): AnswerChannelSpec | undefined {
  if (input.workflowMode !== "PLAN" || input.planFormat !== "structured" || input.workflowE2EPlanVersion !== undefined || planPromptAsksForE2E(input.prompt)) return undefined;
  return planAnswerSpec(input.kind, {
    repositoryPaths: input.repositories.map((repository) => repository.path),
    asksForParts: input.kind === "plan" && asksForPlanParts(input.prompt),
    asksForDesign: input.kind === "design" && asksForDesignMember(input.prompt),
    citations: { root: input.root, repositories: input.repositories },
  });
}
