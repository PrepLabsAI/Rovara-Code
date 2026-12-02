// The "Test setup" drawer's first lines: what the task's own preparation could not do with the project's setup (W-PREP), then the one line about a setup re-check (L4-U5). Each is made inert, like every line a task writes into a
// pull request description.
import { redactText, setupFailureHeadline, setupFailureWords, setupOutputTailOf, type SetupFailureView } from "@agentx/contracts";
import { inertCodeLine, inertLine } from "./inert-text.js";

export const setupSectionLines = (context: { prepareLines?: readonly string[] | undefined; setupLine?: string | undefined }): string[] => [
  ...(context.prepareLines ?? []).map((line) => `- ${inertLine(line, 300)}`),
  ...(context.setupLine === undefined ? [] : [`- ${inertLine(context.setupLine, 300)}`]),
];

/** The "Test setup" drawer's summary-line words for the step that stopped the task's own setup: fixed format, no repository text ("Setup step 9 failed (exit 2)"). */
export const setupFailureSummary = (failure: SetupFailureView): string => setupFailureWords(failure);

/**
 * The headline of the step, for the drawer's body: "Setup step 9 failed: `uv sync` (exit 2)". The command is repository text: redacted, one line, cut, made inert, and written in a code span (a backtick in it becomes an
 * apostrophe, so it cannot end the span).
 */
const setupFailureHeadlineLine = (failure: SetupFailureView): string =>
  setupFailureHeadline(failure, (command) => `\`${inertCodeLine(command, 120).replaceAll("`", "'")}\``);

/**
 * The drawer's collapsed block with the scrubbed end of the failed step's output (at most 20 lines and 2 KB, scrubbed again here), in a fenced block that no line of the output can close (the fence is longer than any run of
 * backticks in it) and whose text cannot open a comment, mention anyone or write a marker of its own.
 */
function outputBlockLines(tail: string): string[] {
  const safe = redactText(tail).replace(/<(?=[!/?A-Za-z])/gu, "<\u200D").replaceAll("@", "@\u200D").replaceAll("://", "://\u200D").replace(/#(?=\d)/gu, "#\u200D");
  const longest = Math.max(0, ...(safe.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return ["<details>", "<summary>Output of the failed step (last lines)</summary>", "", `${fence}text`, ...safe.split("\n"), fence, "", "</details>"];
}

/**
 * The drawer's lines about the step that stopped the setup, after the evidence lines: the headline with the command, then the scrubbed output in a collapsed block ONLY where the repository is known to be private (the
 * description is read by everyone who can see the repository); anywhere else a line says the output is on the task page (signed in). Nothing when there is no failure.
 */
export const setupFailureBlock = (failure: SetupFailureView | undefined, repositoryKnownPrivate: boolean | undefined): string[] => {
  if (failure === undefined) return [];
  const tail = setupOutputTailOf(failure.outputTail);
  const output = tail === undefined ? [] : repositoryKnownPrivate === true ? ["", ...outputBlockLines(tail)] : ["- The output of the failed step is on the task page (sign-in needed)."];
  return ["", `- ${setupFailureHeadlineLine(failure)}`, ...output];
};

/** The "Test setup" drawer's summary line: the verdict's fixed words, then (when a step stopped the setup) the step's fixed-format words, so it shows with the drawer closed. */
export const setupDrawerSummary = (fixedWords: string, failure: SetupFailureView | undefined): string => (failure === undefined ? fixedWords : `${fixedWords} - ${setupFailureSummary(failure)}`);
