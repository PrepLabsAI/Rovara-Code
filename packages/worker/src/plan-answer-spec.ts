// The planner's answer tool (C-PLANTOOL): the requirements, the design and the coding plan are delivered by calling `submit_requirements`, `submit_design` or `submit_plan` instead of being typed as JSON into a fenced
// block in the model's final text. The arguments are the plan's wire form (packages/contracts/src/plan-wire.ts), fitted to a provider's strict mode; the accepted arguments become the same `agentx-plan` block the
// planner's reader (`parsePlanDocument`) reads, and that reader is the tool's check, so a plan the tool accepts is a plan the step reads, and a refused one is fixed inside the same run (structured-answer.ts).
// Without the tool (the setting is off, an older broker's prompt, a prompt that asks for an E2E intent) the step answers in the fenced block as before.
import { PLAN_DOCUMENT_INFO_STRING, WORKFLOW_PLAN_MAX_BYTES, parsePlanDocument, planAnswerToolName, planBlockFromWire, planPromptAsksForE2E, planWireSchema, type PlanDocumentKind } from "@agentx/contracts";
import { answerSchemaOf, type AnswerChannelSpec } from "./structured-answer.js";

/** What the model is told about the tool: how the arguments differ from the JSON the rest of its instructions describe. */
const WIRE_NOTE = [
  "The arguments are the same document the instructions above describe, in this form:",
  "claims are one flat list in document order (a claim's number says where it belongs: 1.1 is under 1, 1.1.1 under 1.1; there is no `children`);",
  "each evidence item is one object with a `kind` and only the members of that kind;",
  "each check is one object with a `kind` (command, file-contains or file-not-contains) and `proves`;",
  "a setup change is one object with a `kind` and only the members of that kind;",
  "leave out any member you do not need.",
].join(" ");

/** The problems of an answer the reader could not read, in the reader's own plain words, with how to fix it. */
function problemsText(errors: readonly string[]): string {
  return `Your plan could not be used as it is. Fix these problems and call the tool again with the complete plan:\n${errors.map((error) => `- ${error}`).join("\n")}`;
}

const TOO_LONG = `Your plan is too long (the limit is ${WORKFLOW_PLAN_MAX_BYTES.toLocaleString("en-US")} bytes). Keep the most important claims and decisions, shorten or drop the rest, and call the tool again with the complete plan.`;

/** The answer tool of a planning step for a kind of document, with the reader's checks as its check. */
export function planAnswerSpec(kind: PlanDocumentKind, input: { repositoryPaths?: readonly string[] } = {}): AnswerChannelSpec {
  const what = kind === "plan" ? "coding plan" : kind === "design" ? "design" : "requirements";
  return {
    name: planAnswerToolName(kind),
    description: `Submit the ${what}, once: put the document you would have written in the ${PLAN_DOCUMENT_INFO_STRING} block into the arguments. ${WIRE_NOTE}`,
    parameters: answerSchemaOf(planWireSchema(kind)),
    render: (args) => planBlockFromWire(args),
    check: (text) => {
      if (Buffer.byteLength(text, "utf8") > WORKFLOW_PLAN_MAX_BYTES) return TOO_LONG;
      const read = parsePlanDocument(text, { kind, ...(input.repositoryPaths === undefined ? {} : { repositoryPaths: input.repositoryPaths }) });
      return read.ok ? undefined : problemsText(read.errors);
    },
  };
}

/**
 * The answer tool a planning run gets, or undefined when it answers in the fenced block: only a structured planning run (`planFormat: "structured"`, the form the broker reads), and not one whose prompt asks
 * for an E2E intent, which the wire form cannot carry.
 */
export function planAnswerSpecFor(input: { workflowMode: string | undefined; planFormat: string | undefined; workflowE2EPlanVersion: number | undefined; prompt: string; kind: PlanDocumentKind; repositoryPaths: readonly string[] }): AnswerChannelSpec | undefined {
  if (input.workflowMode !== "PLAN" || input.planFormat !== "structured" || input.workflowE2EPlanVersion !== undefined || planPromptAsksForE2E(input.prompt)) return undefined;
  return planAnswerSpec(input.kind, { repositoryPaths: input.repositoryPaths });
}
