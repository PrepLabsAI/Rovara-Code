// Why a check could not run, in Rovara's own plain words, for the check result and every surface that shows it ("couldn't run: pnpm isn't installed", "couldn't run: needs secret STRIPE_TEST_KEY"). A check the environment could
// not run is not a failure of Rovara's work (owner, 2026-12-06), so it does not stop the task; the words say what was missing. Pure. Only a program name or a variable name read from the check's output is copied, each
// through a closed pattern (no spaces, bounded length) and never a line of output.
import { redactText, showsTestsRan } from "@agentx/contracts";
import { missingSecretsIn } from "../task-view/blocked-why.js";

const PROGRAM = /^[A-Za-z0-9_.@+-][A-Za-z0-9_.@+/-]{0,59}$/u;
const NOT_FOUND = /(?:^|\n)(?:[^\n:]{0,40}: )?(?:line \d+: )?([A-Za-z0-9_.@+/-]{1,60}): (?:command )?not found\b/u;
const SPAWN_MISSING = /^spawn (\S{1,60}) ENOENT$/u;
/** A secret named in output counts only when it reads as an environment variable (capitals with an underscore): a bare uppercase word, or a token that is a value, never does. */
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u;
const SECRET_NAME = "([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)";
/** The longest secret name a check result records (its schema's limit): a longer one is not a name Rovara can offer to add, so it is left out, never cut and never an error. */
export const SECRET_NAME_MAX = 64;
const ENV_MISSING = [
  new RegExp(`\\b(?:environment variable|env var|secret)\\s+\`?${SECRET_NAME}\`?\\s+(?:is\\s+|are\\s+)?(?:missing|not set|not defined|required|undefined)`, "u"),
  new RegExp(`\\b${SECRET_NAME}\\s+(?:is|are)\\s+(?:not set|not defined|missing)\\b`, "u"),
] as const;

/** The secret names an output says are missing, most trusted words first (a "project secret" sentence, then an environment variable named as missing). At most four. */
export function missingSecretNamesIn(output: string): string[] {
  const names = new Set(missingSecretsIn(output).filter((name) => ENV_NAME.test(name)));
  for (const pattern of ENV_MISSING) {
    const found = pattern.exec(output)?.[1];
    if (found !== undefined) names.add(found);
  }
  return [...names].filter((name) => name.length <= SECRET_NAME_MAX).slice(0, 4);
}

/** The program a shell or the worker could not find, or undefined. */
export function missingProgramIn(output: string): string | undefined {
  const spawned = SPAWN_MISSING.exec(output.trim())?.[1];
  const found = spawned ?? NOT_FOUND.exec(output)?.[1];
  return found !== undefined && PROGRAM.test(found) ? found : undefined;
}

/**
 * The plain reason a check could not run, or undefined when the check ran and failed (it is then a failure to look at). `couldNotRun`: the command was found broken (exit 126 or 127, a program that would not start).
 * A missing secret counts even when the check exited 1: the check needs something Rovara was not given, so its result says nothing about the change.
 */
export function couldNotRunReason(input: { exitCode: number | null | undefined; output: string; couldNotRun: boolean }): string | undefined {
  const secrets = missingSecretNamesIn(input.output);
  if (secrets.length > 0) return redactText(`needs secret${secrets.length === 1 ? "" : "s"} ${secrets.join(", ")}`).slice(0, 160);
  if (!input.couldNotRun) return undefined;
  const program = missingProgramIn(input.output);
  if (program !== undefined) return redactText(`${program} isn't installed`).slice(0, 160);
  return input.exitCode === 126 ? "its command isn't allowed to run" : "its command couldn't run";
}

/**
 * Output of a test runner or build that never got to run a test: the interpreter cannot start the runner (`python3: No module named pytest`, only in the launcher's own unquoted form: a quoted `ModuleNotFoundError` is
 * code the check imports), or the build file cannot be read (Gradle's evaluation failures, a missing npm script). Closed patterns, linear in the text.
 */
const RUNNER_BROKEN = /(?:^|\n)\S{0,80}python[\d.]{0,5}: No module named [\w.-]{1,60}(?:\n|$)|A problem occurred (?:evaluating|configuring) (?:root |settings |script )?(?:project|settings|script)\b|Could not set unknown property '[^'\n]{1,60}'|Plugin \[id: '[^'\n]{1,80}'\] was not found|Missing script: "?[\w:.-]{1,40}"?/u;
export const RUNNER_BROKEN_REASON = "its test runner or build fails on the unchanged code too";

/**
 * Why a check that failed the same way before and after the change did not really run, or undefined when it did: its output shows no test ran and says the runner or the build itself could not start (RUNNER_BROKEN), or a program
 * is not installed (`missingProgramIn`). An assertion failure, or any output that shows a test ran, never counts: that failure is the code's.
 */
export function runnerBrokenReason(output: string): string | undefined {
  if (showsTestsRan(output)) return undefined;
  const program = missingProgramIn(output);
  if (program !== undefined) return redactText(`${program} isn't installed`).slice(0, 160);
  return RUNNER_BROKEN.test(output) ? RUNNER_BROKEN_REASON : undefined;
}
