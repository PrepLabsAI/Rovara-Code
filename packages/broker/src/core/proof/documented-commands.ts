// The commands a documentation change documents (a fenced shell command in README.md or CONTRIBUTING.md), and what became of them. A document is never executed, and a command in it is never run because the document says so.
// The commands that count are only those the project ALREADY runs: its own recorded setup commands and the checks of the task's policy (the project's required checks, and its optional ones when selected). For these the
// existing run is reused (the setup ran before the checks; each check has its recorded result), so nothing new is run and nothing costs more. Any other documented command is not run, and the description says why in plain words.
// "Documented commands run" is a claim of its own ("the documented commands work"): it never counts as proof of a requirement about the document's text.
import { workflowSelectedChecks, type WorkflowSnapshot } from "@agentx/contracts";
import { commandText, squash } from "./documented-command-text.js";
import { inertCodeLine } from "./inert-text.js";
import { proofCheckResults } from "./proof-section.js";
import type { ChangedFileEntry } from "./verification-report.js";

/** The most documented commands one description lists; the rest are counted. */
export const DOCUMENTED_COMMANDS_MAX = 12;
export interface DocumentedCommandInput {
  /** The host's list of changed files (each document's added commands ride on its entry); undefined or empty: nothing is said. */
  files: readonly ChangedFileEntry[] | undefined;
  workflow: WorkflowSnapshot;
  /** The project's own recorded setup commands (`definition.setup`), as text. Undefined: not known, so no documented command counts as setup. */
  setupCommands: readonly string[] | undefined;
  /** The step number (from 1, as a person counts it) of the setup step that failed or ran out of time, when one did. The steps before it ran; it did not pass; the steps after it were never started. */
  setupFailedStep: number | undefined;
}

type Outcome = { command: string; state: "ran" | "failed" } | { command: string; state: "not_run"; why: string };

const NOT_ON_LIST = "not in the project's setup or checks, so Rovara does not run text from a document";
const NOT_SELECTED = "the project's optional check for it was not selected";
const CHECK_DID_NOT_RUN = "its check did not run";
const SETUP_STOPPED = "the project's setup stopped before that step";

/** What became of each documented command, in the order the documents list them (each once). */
export function documentedCommandOutcomes(input: DocumentedCommandInput): Outcome[] {
  const documented = [...new Set((input.files ?? []).flatMap((file) => file.documentedCommands ?? []).map(squash))].filter((command) => command !== "");
  if (documented.length === 0) return [];
  const policy = input.workflow.checkPolicy;
  const selected = new Set(workflowSelectedChecks(policy).map((check) => check.id));
  const known = [...(policy?.required ?? []), ...(policy?.optional ?? [])].map((check) => ({ id: check.id, text: commandText(check.command) }));
  const results = new Map(proofCheckResults(input.workflow).map((result) => [result.checkId, result]));
  const setup = (input.setupCommands ?? []).map(squash);
  return documented.map((command): Outcome => {
    const check = known.find((entry) => entry.text === command);
    if (check !== undefined) {
      if (!selected.has(check.id)) return { command, state: "not_run", why: NOT_SELECTED };
      const result = results.get(check.id);
      if (result === undefined || result.status === "UNKNOWN" || result.couldNotRun === true) return { command, state: "not_run", why: CHECK_DID_NOT_RUN };
      return { command, state: result.status === "PASS" ? "ran" : "failed" };
    }
    return setupOutcome(command, setup, input.setupFailedStep) ?? { command, state: "not_run", why: NOT_ON_LIST };
  });
}

/** A documented command that is one of the project's setup steps: it ran only if every step with that text came before the step that stopped the setup; a step that stopped it failed; later steps were never started. */
function setupOutcome(command: string, setup: readonly string[], failedStep: number | undefined): Outcome | undefined {
  const at = setup.flatMap((text, index) => (text === command ? [index] : []));
  if (at.length === 0) return undefined;
  if (failedStep === undefined) return { command, state: "ran" };
  const stoppedAt = failedStep - 1;
  if (at.every((index) => index < stoppedAt)) return { command, state: "ran" };
  return at.includes(stoppedAt) ? { command, state: "failed" } : { command, state: "not_run", why: SETUP_STOPPED };
}

const span = (command: string): string => `\`${inertCodeLine(command, 120).replaceAll("`", "'")}\``;

/**
 * The description's lines about the documented commands (the Checks drawer): which ran and passed, which failed (never left out), and, in plain words, which were not run and why. Each line is one line, inert, and says
 * nothing when the change documents no command.
 */
export function documentedCommandLines(input: DocumentedCommandInput): string[] {
  const outcomes = documentedCommandOutcomes(input);
  if (outcomes.length === 0) return [];
  const shown = outcomes.slice(0, DOCUMENTED_COMMANDS_MAX);
  const lines: string[] = [];
  const ran = shown.filter((entry) => entry.state !== "not_run");
  if (ran.length > 0) lines.push(`- Documented commands run: ${ran.map((entry) => `${span(entry.command)} ${entry.state === "ran" ? "✓" : "✗ failed"}`).join(", ")}`);
  for (const why of [NOT_ON_LIST, NOT_SELECTED, CHECK_DID_NOT_RUN, SETUP_STOPPED]) {
    const group = shown.filter((entry): entry is Extract<Outcome, { state: "not_run" }> => entry.state === "not_run" && entry.why === why);
    if (group.length > 0) lines.push(`- Documented commands not run: ${group.map((entry) => span(entry.command)).join(", ")} (${why})`);
  }
  if (outcomes.length > shown.length) lines.push(`- ${outcomes.length - shown.length} more documented commands are not listed.`);
  return lines;
}
