// The commands a documentation change documents (a fenced shell command in README.md or CONTRIBUTING.md), and what became of them. A document is never executed, and a command in it is never run because the document says so.
// The commands that count are only those THIS task already ran, in the document's own repository: the setup steps of the task's pinned Environment (what the worker was sent) and the checks of the task's policy (the project's required checks, and its optional ones when selected). For these the
// existing run is reused (the setup ran before the checks; each check has its recorded result), so nothing new is run and nothing costs more. Any other documented command is not run, and the description says why in plain words.
// "Documented commands run" is a claim of its own ("the documented commands work"): it never counts as proof of a requirement about the document's text.
import { workflowSelectedChecks, type SetupOutcome, type WorkflowSnapshot } from "@agentx/contracts";
import { commandText, squash } from "./documented-command-text.js";
import { inertCodeLine } from "./inert-text.js";
import { proofCheckResults } from "./proof-section.js";
import type { ChangedFileEntry } from "./verification-report.js";

/** The most documented commands one description lists; the rest are counted. */
export const DOCUMENTED_COMMANDS_MAX = 12;

/**
 * The setup THIS task's worker ran: the install steps of the task's pinned Environment (the list the worker is sent, in its order; never the project's own `definition.setup`, which no worker runs), each with the folder it
 * ran in, and how far it got by the task's own recorded outcome. `reached` is `all` only when the outcome says every step passed; a setup that stopped names the step (0-based) that failed; anything else is `unknown`.
 */
export interface DocumentedCommandSetup {
  steps: ReadonlyArray<{ cwd: string; text: string }>;
  reached: { kind: "all" } | { kind: "stopped"; at: number } | { kind: "unknown" };
}

export interface DocumentedCommandInput {
  /** The host's list of changed files (each document's added commands ride on its entry); undefined or empty: nothing is said. */
  files: readonly ChangedFileEntry[] | undefined;
  workflow: WorkflowSnapshot;
  /** The task's own setup (see `DocumentedCommandSetup`). Undefined: not known, so no documented command counts as setup. */
  setup: DocumentedCommandSetup | undefined;
  /** Each repository's folder in the workspace, by the name the host's list uses: a command counts for a document only when it ran in that document's repository. Undefined: no command can be matched. */
  repositoryPaths: Readonly<Record<string, string>> | undefined;
}

/** How far the task's own setup got, from its recorded outcome: every step passed (`ok`, or `partial`, whose setup steps all passed), it stopped at a named setup step, or not known (no outcome, or a stop with no step named). */
export function setupReachedOf(outcome: SetupOutcome | undefined): DocumentedCommandSetup["reached"] {
  if (outcome === undefined) return { kind: "unknown" };
  if (outcome.setup !== "failed") return { kind: "all" };
  const step = outcome.failed?.find((failure) => failure.stage === "setup");
  return step === undefined ? { kind: "unknown" } : { kind: "stopped", at: step.index };
}

type Outcome = { command: string; state: "ran" | "failed" } | { command: string; state: "not_run"; why: string };

const NOT_ON_LIST = "not in the project's setup or checks, so Rovara does not run text from a document";
const NOT_SELECTED = "the project's optional check for it was not selected";
const CHECK_DID_NOT_RUN = "its check did not run";
const SETUP_STOPPED = "the project's setup stopped before that step";
const SETUP_UNKNOWN = "Rovara has no record that this task's setup ran it";

/** Whether a command's folder is the repository's folder or one inside it. */
const inRepository = (cwd: string, path: string | undefined): boolean => path !== undefined && (cwd === path || cwd.startsWith(`${path}/`));

/** What became of each documented command, in the order the documents list them (each once per repository). */
export function documentedCommandOutcomes(input: DocumentedCommandInput): Outcome[] {
  const byKey = new Map<string, { repository: string; command: string }>();
  for (const file of input.files ?? []) {
    for (const raw of file.documentedCommands ?? []) {
      const command = squash(raw);
      if (command !== "") byKey.set(`${file.repository}\u0000${command}`, byKey.get(`${file.repository}\u0000${command}`) ?? { repository: file.repository, command });
    }
  }
  const documented = [...byKey.values()];
  if (documented.length === 0) return [];
  const policy = input.workflow.checkPolicy;
  const selected = new Set(workflowSelectedChecks(policy).map((check) => check.id));
  const known = [...(policy?.required ?? []), ...(policy?.optional ?? [])].map((check) => ({ id: check.id, cwd: check.command.cwd, text: commandText(check.command) }));
  const results = new Map(proofCheckResults(input.workflow).map((result) => [result.checkId, result]));
  return documented.map(({ repository, command }): Outcome => {
    const path = input.repositoryPaths?.[repository];
    const check = known.find((entry) => entry.text === command && inRepository(entry.cwd, path));
    if (check !== undefined) {
      if (!selected.has(check.id)) return { command, state: "not_run", why: NOT_SELECTED };
      const result = results.get(check.id);
      if (result === undefined || result.status === "UNKNOWN" || result.couldNotRun === true) return { command, state: "not_run", why: CHECK_DID_NOT_RUN };
      return { command, state: result.status === "PASS" ? "ran" : "failed" };
    }
    return setupOutcome(command, path, input.setup) ?? { command, state: "not_run", why: NOT_ON_LIST };
  });
}

/** A documented command that is one of this task's setup steps (in its repository): it ran only if every step with that text came before the step that stopped the setup; a step that stopped it failed; later steps never started. */
function setupOutcome(command: string, path: string | undefined, setup: DocumentedCommandSetup | undefined): Outcome | undefined {
  const at = (setup?.steps ?? []).flatMap((step, index) => (squash(step.text) === command && inRepository(step.cwd, path) ? [index] : []));
  if (setup === undefined || at.length === 0) return undefined;
  if (setup.reached.kind === "unknown") return { command, state: "not_run", why: SETUP_UNKNOWN };
  if (setup.reached.kind === "all") return { command, state: "ran" };
  const stoppedAt = setup.reached.at;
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
  for (const why of [NOT_ON_LIST, NOT_SELECTED, CHECK_DID_NOT_RUN, SETUP_STOPPED, SETUP_UNKNOWN]) {
    const group = shown.filter((entry): entry is Extract<Outcome, { state: "not_run" }> => entry.state === "not_run" && entry.why === why);
    if (group.length > 0) lines.push(`- Documented commands not run: ${group.map((entry) => span(entry.command)).join(", ")} (${why})`);
  }
  if (outcomes.length > shown.length) lines.push(`- ${outcomes.length - shown.length} more documented commands are not listed.`);
  return lines;
}
