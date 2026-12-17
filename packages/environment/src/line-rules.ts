// What an Environment line may be (ENVREC's rule, moved here so the scan and the save apply ONE function): one command line that parses, sets no environment variable the system owns or that looks like a secret,
// holds no secret (whoever typed it: the line is stored for good, shown to every member and sent to every worker), and, unless a person typed it, does not download and run code.
import { inlineEnvEntries, parseCommandLine, projectCommandEnvProblems, redactText, remoteCodeReason, type ProjectCommand } from "@agentx/contracts";
import { ENVIRONMENT_LIMITS } from "@preplabsai/rovara-code-api";
import { installs } from "./scan/ci.js";

export type LineProblem = "too_long" | "not_plain" | "env" | "secret" | "remote_code";

/**
 * The reason a line was left out, in its own words (P4: a line that fails one of the five rules used to be reported as "not a plain command" whichever rule it failed, so a person could not tell a line that holds a secret from one that has an open quote).
 * Fixed sentences, never the line's own text.
 */
export const LINE_PROBLEM_WORDS: Readonly<Record<LineProblem, string>> = {
  too_long: "it is longer than one line may be",
  not_plain: "it is not one plain command (an open quote, an empty line or a hidden character)",
  env: "it sets an environment variable that Rovara or the system reserves, or one that looks like a secret",
  secret: "it holds what looks like a secret",
  remote_code: "it downloads code and runs it",
};

/**
 * What a setup step is, so each kind has its own words and its own rule (P4): a `tool-install` puts a build tool at a version (`gem install bundler -v 2.5.3`, `gem update --system`), `deps` installs the project's dependencies
 * (`npm ci`, `bundle install`, `composer install`, `dotnet restore`), and `run` is any other command. Only the closed forms below are tool installs: a `gem install` of anything but Bundler, or with another flag, is a plain `run`.
 */
export type StepKind = "tool-install" | "deps" | "run";
const TOOL_INSTALL = /^gem (?:install bundler(?: (?:-v|--version)[ =]["']?(?:[~<>=!]{0,2} ?)?\d+(?:\.\d+){0,3}["']?)?(?: --no-(?:document|ri|rdoc))*|update --system(?: \d+(?:\.\d+){1,3})?(?: --no-(?:document|ri|rdoc))*)$/u;
export function stepKindOf(text: string): StepKind {
  const line = text.trim().replace(/\s+/gu, " ");
  if (TOOL_INSTALL.test(line)) return "tool-install";
  return line.split(/\s*&&\s*/u).some((part) => installs(part.split(" "))) ? "deps" : "run";
}
const NOUN: Readonly<Record<StepKind, string>> = { "tool-install": "A tool install step", deps: "An install line", run: "A step" };
/** The note for a line the rules left out: `An install line was left out because it holds what looks like a secret.` `what`: the kind of line it was written as (an install line or a check). */
export function leftOutWords(what: "install" | "check", problem: LineProblem, text: string): string {
  const noun = what === "check" ? "A check" : NOUN[stepKindOf(text)];
  return `${noun} was left out because ${LINE_PROBLEM_WORDS[problem]}.`;
}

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
