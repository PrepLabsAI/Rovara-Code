// What an Environment line may be (ENVREC's rule, moved here so the scan and the save apply ONE function): one command line that parses, sets no environment variable the system owns or that looks like a secret,
// holds no secret (whoever typed it: the line is stored for good, shown to every member and sent to every worker), and, unless a person typed it, does not download and run code.
import { inlineEnvEntries, parseCommandLine, projectCommandEnvProblems, redactText, remoteCodeReason, type ProjectCommand } from "@agentx/contracts";
import { ENVIRONMENT_LIMITS } from "@preplabsai/rovara-code-api";

export type LineProblem = "too_long" | "not_plain" | "env" | "secret" | "remote_code";

/** The seconds one install line or one check may run in a task (the old per-command timeouts collapse into this one). */
export const ENVIRONMENT_STEP_SECONDS = 1800;

export function lineProblem(text: string, repositoryPath: string, personTyped: boolean): { problem: LineProblem } | { command: ProjectCommand } {
  if (text.length > ENVIRONMENT_LIMITS.lineChars) return { problem: "too_long" };
  let command: ProjectCommand;
  try { command = parseCommandLine(text, repositoryPath, ENVIRONMENT_STEP_SECONDS); } catch { return { problem: "not_plain" }; }
  const env = Object.fromEntries(inlineEnvEntries(text).map((word) => [word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1)]));
  if (projectCommandEnvProblems(env).length > 0) return { problem: "env" };
  if (redactText(text) !== text) return { problem: "secret" };
  if (!personTyped && remoteCodeReason(text) !== undefined) return { problem: "remote_code" };
  return { command };
}
