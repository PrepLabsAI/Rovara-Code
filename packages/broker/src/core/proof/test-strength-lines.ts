// "Test strength": the pull request's and the task page's lines about the automatic mutation check ("6 of 8 planted mistakes caught", or why it did not run, and each planted mistake no test noticed).
// The words are the report's own: the contract only accepts sentences Rovara wrote (`MutationCheckReportSchema`), and each line is made inert for GitHub again here, so nothing a repository holds can mention a person
// or link anywhere. Only the report of exactly the workflow's current code is shown.
import { testStrengthLines, type WorkflowSnapshot } from "@agentx/contracts";
import { inertPlanLine } from "./inert-text.js";

/** The lines for the code the workflow holds now, or none (no report, or a report about other code). */
export function testStrengthOf(workflow: Pick<WorkflowSnapshot, "testStrength" | "candidate">): string[] {
  const report = workflow.testStrength;
  if (report === undefined || report.candidateDigest !== workflow.candidate?.digest) return [];
  return testStrengthLines(report).map((line) => inertPlanLine(line));
}

/** A version 2 description's section: a heading and the lines, after the block's own parts. Empty when there is nothing to say. */
export function testStrengthSection(workflow: Pick<WorkflowSnapshot, "testStrength" | "candidate">): string[] {
  const [first, ...survivors] = testStrengthOf(workflow);
  return first === undefined ? [] : ["", "**Test strength**", first, ...survivors.map((line) => `- ${line}`)];
}

/** A version 1 description's lines: one labelled line, then each planted mistake no test noticed. */
export function testStrengthPlainLines(workflow: Pick<WorkflowSnapshot, "testStrength" | "candidate">): string[] {
  const [first, ...survivors] = testStrengthOf(workflow);
  return first === undefined ? [] : [`Test strength: ${first}`, ...survivors.map((line) => `- ${line}`)];
}
