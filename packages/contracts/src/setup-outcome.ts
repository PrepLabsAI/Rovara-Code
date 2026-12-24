// W-PREP: a task starts and runs when its project's setup or readiness fails. The task's own preparation then runs in "best effort" mode (a typed field on the prepare payload, absent = strict) and says what it did
// and did not manage in a typed `setupOutcome`: the worker writes it on the preparation manifest and sends it in the prepare result, the broker keeps it on the task, and the pull request, the task notice and the
// auto-fix signal read it from there. The setup check (a person's "check the setup", the free re-check, the night's check) never sets the mode, so it stays strict: a failed step still fails it.
import { z } from "zod";
import { redactText } from "./redaction.js";

/** A worker that lists this takes `setupMode: "best_effort"` on a prepare invocation. A worker that does not is sent no field and keeps today's strict preparation (an older worker, during a rollout only). */
export const PREPARE_BEST_EFFORT_FEATURE = "prepare.bestEffort.v1" as const;

/** A worker that lists this takes `pins` together with `setupMode: "best_effort"` on a prepare invocation (a task's workspace made again at the commits it started from, with its setup in best effort). A worker that lists only the two older features refuses the pair, so the broker never sends it (`re-prepare.ts`). */
export const PREPARE_PINNED_BEST_EFFORT_FEATURE = "prepare.pinnedBestEffort.v1" as const;

/**
 * PV2: a worker that lists this takes `resumeAt` on a prepare invocation: a task's workspace made again after its volume was released is put back on the task's recorded pull request head (fetched by its sha, checked out
 * detached) and its tree is checked against the recorded head tree before the preparation completes. A worker that does not list it is never sent the preparation (the broker requires the feature, so an older worker is
 * refused with the plain "too old" words and nothing runs at the base in its place).
 */
export const PREPARE_RESUME_AT_FEATURE = "prepare.resumeAt.v1" as const;

/** One repository's recorded pull request head a re-prepared workspace is put back on: the pull request, its head commit, and the tree that commit must hold (the reviewed code the pull request was opened or last updated with). */
export const PrepareResumeAtSchema = z.object({
  /** The repository's name in the project; it must also be pinned (`pins`), so the base the task started from is what the manifest records. */
  repository: z.string().min(1).max(200),
  pullRequest: z.number().int().min(1),
  headSha: z.string().regex(/^[a-f0-9]{40}$/),
  headTreeSha: z.string().regex(/^[a-f0-9]{40}$/),
}).strict();
export type PrepareResumeAt = z.infer<typeof PrepareResumeAtSchema>;

/** A worker that lists this takes `phase: "clone" | "install"` on a best-effort prepare invocation (START): the clone phase leaves the workspace readable with its install pending, the install phase finishes it. An older worker is sent no field and prepares in one pass. */
export const PREPARE_PHASES_FEATURE = "prepare.phases.v1" as const;
/**
 * START: the steps that only read the workspace, so they may run on a clone whose install has not run yet (UNDERSTAND, PLAN, PLAN_CRITIQUE, and the reviews). The broker starts any other step (coding, a rerun of the
 * checks, a publication, a push) only after the install phase finished; the worker refuses one while the install is pending (the same words, one list).
 */
export const INSTALL_PENDING_READING_MODES: ReadonlySet<string> = new Set(["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "REVIEW", "FEEDBACK_REVIEW"]);

/** The most time a best-effort preparation gives the project's setup steps in all (owner decision): a stuck install waits this long, then the task goes on and the outcome says it timed out. */
export const BEST_EFFORT_SETUP_SECONDS = 600 as const;

/** How many failed steps one outcome names (the manifest it rides on is read back under a 64 KiB bound). */
export const SETUP_OUTCOME_FAILURES_MAX = 20 as const;

export const SETUP_OUTCOME_STAGES = ["setup", "readiness"] as const;
/** How a step ended, in four fixed words: it exited non-zero, it ran out of time, a signal killed it, or it could not run at all (a missing program or folder). */
export const SETUP_FAILURE_REASONS = ["exited", "timed_out", "killed", "could_not_run"] as const;
export type SetupFailureReason = (typeof SETUP_FAILURE_REASONS)[number];

const NO_HIDDEN = /^[^\p{Cc}\p{Cf}]*$/u;
/** The same, but line breaks stay (the output tail is several lines). */
const NO_HIDDEN_EXCEPT_NEWLINE = /^(?:[^\p{Cc}\p{Cf}]|\n)*$/u;

/** How much of a failed setup step an outcome keeps: its command (cut), and the last lines of its output (at most this many lines and this many characters, redacted first). */
export const SETUP_COMMAND_SHOWN_MAX = 120 as const;
export const SETUP_OUTPUT_TAIL_MAX_LINES = 20 as const;
export const SETUP_OUTPUT_TAIL_MAX_CHARS = 2_048 as const;

export const SetupOutcomeFailureSchema = z.object({
  stage: z.enum(SETUP_OUTCOME_STAGES),
  /** The step's position in the project's list for its stage. */
  index: z.number().int().min(0).max(10_000),
  /** Read tolerantly: a word this release does not know reads as "could not run". */
  reason: z.enum(SETUP_FAILURE_REASONS).catch("could_not_run"),
  exitCode: z.number().int().min(-1).max(255).optional(),
  /** The worker's own redacted one-line description of the step and how it ended (never raw output); cut. */
  summary: z.string().min(1).max(300).regex(NO_HIDDEN, "one plain line").optional(),
  /**
   * The failing step's command, redacted and cut to one plain line (what a person would type). Read tolerantly (a value this release cannot read is absent, never an unreadable outcome). Absent for a step that was not
   * started, or from a worker that does not send it.
   */
  command: z.string().min(1).max(SETUP_COMMAND_SHOWN_MAX).regex(NO_HIDDEN, "one plain line").optional().catch(undefined),
  /** The last lines of the failing setup step's output, scrubbed by `setupOutputTailOf` (redacted, no control characters, at most 20 lines and 2 KB). Setup steps only (one per outcome); read tolerantly like `command`. Absent when the step printed nothing. */
  outputTail: z.string().min(1).max(SETUP_OUTPUT_TAIL_MAX_CHARS).regex(NO_HIDDEN_EXCEPT_NEWLINE, "plain lines").optional().catch(undefined),
});
export type SetupOutcomeFailure = z.infer<typeof SetupOutcomeFailureSchema>;

/**
 * Why a preparation went on WITHOUT the private package install (owner, 2026-12-06: setup never blocks a task). The check that no registry token was left in the workspace found one, or could not finish; the workspace was
 * wiped and set up again from a fresh clone, with no private-registry install and so no token issued for that attempt. Fixed codes and plain counts only: never a path, a file name or any part of a token.
 * - `scan_*`: the token check could not finish (`scan_files`: more files than it covers; `scan_bytes`: more data than it reads; `scan_file_size`: one file too big to read; `scan_time`: it ran out of time; `scan_unreadable`: a file or folder it could not read).
 * - `token_found`: a package token was left where the agent could read it. `history_changed`: the install changed a repository's tracked files or history.
 * `files`, `bytes` and `seconds` are what the check had covered when it stopped; `limitFiles` and `limitSeconds` are what it covers in all.
 */
export const PRIVATE_INSTALL_SKIP_REASONS = ["scan_files", "scan_bytes", "scan_file_size", "scan_time", "scan_unreadable", "token_found", "history_changed"] as const;
export type PrivateInstallSkipReason = (typeof PRIVATE_INSTALL_SKIP_REASONS)[number];
export const PRIVATE_INSTALL_SKIP_AREAS = ["workspace", "packages", "cache"] as const;
const skipCount = z.number().int().min(0).max(1_000_000_000_000).optional().catch(undefined);
export const PrivateInstallSkipSchema = z.object({
  reason: z.enum(PRIVATE_INSTALL_SKIP_REASONS),
  area: z.enum(PRIVATE_INSTALL_SKIP_AREAS).optional().catch(undefined),
  files: skipCount, bytes: skipCount, seconds: skipCount, limitFiles: skipCount, limitSeconds: skipCount,
});
export type PrivateInstallSkip = z.infer<typeof PrivateInstallSkipSchema>;

/**
 * What the preparation's install and setup steps left in one repository's files, and that Rovara leaves out of the task's change (a lockfile `npm install` created, tracked files it rewrote or removed). Only plain names:
 * a path that is not made of letters, digits and `. _ / -` is counted but never listed, so nothing of the repository's own text reaches a pull request line.
 */
export const SETUP_LEFT_OUT_REPOSITORIES_MAX = 10 as const;
export const SETUP_LEFT_OUT_PATHS_SHOWN = 5 as const;
const plainName = z.string().min(1).max(200).regex(/^[A-Za-z0-9._/-]+$/u);
const leftOutCount = z.number().int().min(0).max(1_000_000_000);
export const SetupLeftOutSchema = z.object({
  /** The repository's name in the project. */
  repo: plainName,
  /** The first files setup created that the repository did not have (at most `SETUP_LEFT_OUT_PATHS_SHOWN`), and how many in all. */
  created: z.array(plainName).max(SETUP_LEFT_OUT_PATHS_SHOWN),
  createdCount: leftOutCount,
  /** How many tracked files setup rewrote, and how many it removed. */
  rewritten: leftOutCount,
  removed: leftOutCount,
  /** Files setup left beyond what Rovara records: they are NOT left out and may be in the pull request. */
  overflow: leftOutCount.optional(),
});
export type SetupLeftOut = z.infer<typeof SetupLeftOutSchema>;

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/** Lockfiles that only record resolved versions: one a repository does not have is not added by the task's work unless the task asks for it. (The worker's snapshot applies the same list.) */
const LOCKFILE_NAMES: ReadonlySet<string> = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "poetry.lock", "uv.lock", "pipfile.lock", "gemfile.lock", "composer.lock",
]);
export const isLockfilePath = (path: string): boolean => LOCKFILE_NAMES.has((path.split("/").pop() ?? "").toLowerCase());

/** What decides whether a file setup created stays out of the change: a created lockfile stays out unless the task asks for it (even edited); any other created file stays out unless the change edits it. */
function createdRule(row: SetupLeftOut): string {
  const { created, createdCount: count } = row;
  const complete = created.length === count;
  const locks = created.filter(isLockfilePath).length;
  if (complete && locks === count) return `${plural(count, "It is", "They are")} left out of this change unless the task asks for ${plural(count, "it", "them")}, even if the change edits ${plural(count, "it", "them")}`;
  if (complete && locks === 0) return `${plural(count, "It is", "They are")} left out of this change unless the change edits ${plural(count, "it", "them")}`;
  return "A lockfile among them is left out of this change unless the task asks for it, even if the change edits it, and any other file is left out unless the change edits it";
}

/** The sentence about the files setup created in one repository: the first names, then a count, and the rule that keeps them out. */
function createdSentence(row: SetupLeftOut): string {
  const { created, createdCount: count } = row;
  const more = count > created.length ? ` and ${count - created.length} more` : "";
  const names = created.length === 0 ? `${count} ${plural(count, "file", "files")}` : `${created.join(", ")}${more}`;
  return `Setup in ${row.repo} created ${names}. ${createdRule(row)}, and checks ran with ${plural(count, "it", "them")} present.`;
}

/** The sentences about one repository (none when setup left nothing there). */
function leftOutSentences(row: SetupLeftOut): string[] {
  return [
    row.createdCount > 0 ? createdSentence(row) : undefined,
    row.rewritten > 0 ? `Setup changed ${row.rewritten} tracked ${plural(row.rewritten, "file", "files")} in ${row.repo}; this pull request keeps the repository's own ${plural(row.rewritten, "version", "versions")} unless the change edits ${plural(row.rewritten, "it", "them")}.` : undefined,
    row.removed > 0 ? `Setup removed ${row.removed} tracked ${plural(row.removed, "file", "files")} in ${row.repo}; this pull request keeps ${plural(row.removed, "it", "them")} unless the change edits ${plural(row.removed, "it", "them")}.` : undefined,
    (row.overflow ?? 0) > 0 ? `Setup left more files in ${row.repo} than Rovara can keep out of this change, so ${row.overflow} of them may be in this pull request.` : undefined,
  ].filter((line): line is string => line !== undefined);
}

/** The rule for a lockfile a repository does not have: it is left out of the change unless the task asks for it, and a pull request that lacks one may be for that reason. */
export const SETUP_LOCKFILE_RULE_LINE = "A lockfile a repository does not already have, in any folder, is left out of this change unless the task asks for it." as const;

/** The plain sentences a pull request carries about the files setup left and the lockfile rule (none when neither applies), fixed words around the names. */
export const setupLeftOutLines = (rows: readonly SetupLeftOut[] | undefined, lockfileRule?: boolean): string[] => [...(rows ?? []).flatMap(leftOutSentences), ...(lockfileRule === true ? [SETUP_LOCKFILE_RULE_LINE] : [])];

/**
 * What a best-effort preparation did with the project's own commands.
 * - `ok`: every setup step and every readiness command passed.
 * - `failed`: a setup step failed or ran out of time; the later setup steps and the readiness commands were not run (`readinessSkipped`).
 * - `partial`: the setup steps passed and some readiness commands failed (`failed` lists them).
 * Nothing here is a credential, a path or raw command output.
 */
export const SetupOutcomeSchema = z.object({
  setup: z.enum(["ok", "failed", "partial"]),
  /** The private package install was skipped for this preparation, and why (see `PrivateInstallSkipSchema`). Read tolerantly: a value this release cannot read is absent, never an unreadable outcome. */
  privateInstall: PrivateInstallSkipSchema.optional().catch(undefined),
  failed: z.array(SetupOutcomeFailureSchema).max(SETUP_OUTCOME_FAILURES_MAX).optional(),
  readinessSkipped: z.literal(true).optional(),
  /** The project's saved image failed first (its seed was used and the preparation started over fresh), so this outcome is the fresh run's. Never makes the outcome worse; says why the image should be looked at. */
  savedImageFailed: z.literal(true).optional(),
  /** What the install and setup steps left in the repositories' files, kept out of the task's change (see `SetupLeftOutSchema`). Read tolerantly: a value this release cannot read is absent, never an unreadable outcome. */
  installLeftOut: z.array(SetupLeftOutSchema).max(SETUP_LEFT_OUT_REPOSITORIES_MAX).optional().catch(undefined),
  /** The workspace keeps a record of what setup left, so a lockfile a repository does not have is left out of the change unless the task asks for it (`SETUP_LOCKFILE_RULE_LINE`). */
  lockfileRule: z.literal(true).optional().catch(undefined),
});
export type SetupOutcome = z.infer<typeof SetupOutcomeSchema>;

const SKIP_CAUSES: Readonly<Record<PrivateInstallSkipReason, (skip: PrivateInstallSkip) => string>> = {
  scan_time: (skip) => `the token check ran out of time${skip.files === undefined ? "" : ` after ${skip.files} files`}`,
  scan_files: (skip) => `the workspace has more files than the token check covers${skip.limitFiles === undefined ? "" : ` (${skip.limitFiles})`}`,
  scan_bytes: () => "the workspace holds more data than the token check reads",
  scan_file_size: () => "a file was too big for the token check to read",
  scan_unreadable: () => "the token check could not read a file or folder",
  token_found: () => "a package token was left in the workspace, so Rovara removed the workspace and set it up again",
  history_changed: () => "the install changed a repository's files or history, so Rovara removed the workspace and set it up again",
};

/**
 * The plain note a person reads when the private package install was skipped, and what to do next. Built here from the fixed codes, so every surface (the task page, the pull request, a Get ready row) says the same
 * thing and no worker text is ever copied into it. It ends with the reason code and the counts the check had reached (fixed codes and numbers only).
 */
export function privateInstallSkipNote(skip: PrivateInstallSkip): string {
  const covers = skip.reason.startsWith("scan_") && skip.limitFiles !== undefined && skip.limitSeconds !== undefined ? `; the check covers up to ${skip.limitFiles} files in ${skip.limitSeconds} s` : "";
  const counts = [skip.files === undefined ? undefined : `${skip.files} files`, skip.bytes === undefined ? undefined : `${skip.bytes} bytes`, skip.seconds === undefined ? undefined : `${skip.seconds} s`].filter((part) => part !== undefined);
  return `Couldn't finish the private package install safely: ${SKIP_CAUSES[skip.reason](skip)}. Work continues without private packages. If this keeps happening, tell us${covers}. Details: ${[skip.reason, ...counts].join(", ")}.`;
}

/** The fields of a log line or record for a skipped private install: fixed codes and counts. */
export const privateInstallSkipFields = (skip: PrivateInstallSkip): Record<string, string | number> => ({
  privateInstallSkipped: skip.reason,
  ...(skip.area === undefined ? {} : { scanArea: skip.area }),
  ...(skip.files === undefined ? {} : { scanFiles: skip.files }),
  ...(skip.bytes === undefined ? {} : { scanBytes: skip.bytes }),
  ...(skip.seconds === undefined ? {} : { scanSeconds: skip.seconds }),
});

/** The outcome as a worker's result or a stored record gave it, or undefined when it is absent or unreadable (an old worker, a strict preparation, a record this release cannot read). */
export function readSetupOutcome(value: unknown): SetupOutcome | undefined {
  const parsed = SetupOutcomeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** What a record that is present but cannot be read says: the setup did not finish (never "nothing", so a worker that said it failed is never silent). */
export const UNREADABLE_SETUP_OUTCOME: SetupOutcome = { setup: "failed", readinessSkipped: true };

/** Like `readSetupOutcome`, but a value that is PRESENT and cannot be read is the generic "did not finish" outcome; only an absent value is no outcome. */
export function readSetupOutcomeOrUnfinished(value: unknown): SetupOutcome | undefined {
  if (value === undefined) return undefined;
  return readSetupOutcome(value) ?? UNREADABLE_SETUP_OUTCOME;
}

/** True when the project's own setup did not run to its end in this task (a setup step failed or timed out): the checks that need it were not run, and a failed check is the environment's doing. */
export const setupFailedIn = (outcome: SetupOutcome | undefined): boolean => outcome?.setup === "failed";

/** The one-line notice a task shows when its setup did not finish; the work goes on. */
export const SETUP_UNFINISHED_NOTICE = "Setup couldn't finish; work continues." as const;

function failureWords(failure: SetupOutcomeFailure): string {
  const what = failure.stage === "setup" ? `setup step ${failure.index + 1}` : `test command ${failure.index + 1}`;
  switch (failure.reason) {
    case "timed_out": return `${what} timed out`;
    case "killed": return `${what} was stopped`;
    case "could_not_run": return `${what} could not run`;
    case "exited": return failure.exitCode === undefined ? `${what} failed` : `${what} exited ${failure.exitCode}`;
  }
}

/**
 * The line the pull request's "Test setup" section carries about this task's own preparation, or undefined when nothing went wrong. It says what was not checked and why, in fixed words (steps are counted from 1,
 * as a person counts them; the worker's own description is never copied into a pull request).
 */
export function setupOutcomePullRequestLine(outcome: SetupOutcome | undefined): string | undefined {
  if (outcome === undefined) return undefined;
  const skipped = outcome.privateInstall === undefined ? undefined : privateInstallSkipNote(outcome.privateInstall);
  return [setupCommandsLine(outcome), skipped, ...setupLeftOutLines(outcome.installLeftOut, outcome.lockfileRule)].filter((line): line is string => line !== undefined).join(" ") || undefined;
}

/** The part of the pull request line about the project's own setup steps and test commands (undefined when they passed). */
function setupCommandsLine(outcome: SetupOutcome): string | undefined {
  if (outcome.setup === "ok") return undefined;
  const failures = outcome.failed ?? [];
  const first = failures[0];
  const named = first === undefined ? "" : ` (${failureWords(first)}${failures.length > 1 ? `, and ${failures.length - 1} more` : ""})`;
  const short = first === undefined ? "it did not complete" : `${failureWords(first)}${failures.length > 1 ? `, and ${failures.length - 1} more` : ""}`;
  return outcome.setup === "failed"
    ? `Setup couldn't finish: ${short}. The project's test commands were not run before this work started, so the checks that depend on the setup may not have been run.`
    : `The project's setup finished, but some of its test commands failed before this work started${named}; they were already failing on the unchanged code.`;
}

// eslint-disable-next-line no-control-regex -- the point is to remove terminal escape sequences
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/gu;

/**
 * A failed step's output made safe to keep and to show: terminal escapes gone, redacted before any cut (a secret that straddles a cut must not leave a fragment), control characters gone, blank lines dropped, then only the last
 * `SETUP_OUTPUT_TAIL_MAX_LINES` lines and at most `SETUP_OUTPUT_TAIL_MAX_CHARS` characters from the end (whole lines first; one line longer than that is cut from its start). `undefined` when there is nothing to show.
 * Pure and idempotent, so the broker can scrub again on the way out.
 */
export function setupOutputTailOf(...texts: ReadonlyArray<string | undefined>): string | undefined {
  const lines = texts
    .flatMap((text) => (text === undefined ? [] : redactText(text.replace(ANSI, "").replace(/\r\n?/gu, "\n")).split("\n")))
    .map((line) => line.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(-SETUP_OUTPUT_TAIL_MAX_LINES);
  const kept: string[] = [];
  let used = 0;
  for (const line of lines.reverse()) {
    const room = SETUP_OUTPUT_TAIL_MAX_CHARS - used - (kept.length === 0 ? 0 : 1);
    if (room <= 0) break;
    if (Array.from(line).length > room) {
      if (kept.length === 0) kept.push(Array.from(line).slice(-room).join(""));
      break;
    }
    kept.push(line);
    used += Array.from(line).length + (kept.length === 1 ? 0 : 1);
  }
  return kept.length === 0 ? undefined : kept.reverse().join("\n");
}

/** What a task view shows about the setup step that stopped the project's setup: where, what, how it ended, and the end of its output. Every field is already scrubbed. */
export interface SetupFailureView {
  stage: "setup" | "readiness";
  /** The step's number as a person counts it (from 1). */
  step: number;
  reason: SetupFailureReason;
  exitCode?: number;
  command?: string;
  outputTail?: string;
}

/** The failing step of an outcome whose setup did not finish (the first failure, which is the setup step: the later steps and the test commands were not run), or undefined. Reads the stored fields again through the scrubbers. */
export function setupFailureViewOf(outcome: SetupOutcome | undefined): SetupFailureView | undefined {
  const first = outcome?.setup === "failed" ? outcome.failed?.[0] : undefined;
  if (first === undefined) return undefined;
  const command = first.command === undefined ? undefined : redactText(first.command).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, SETUP_COMMAND_SHOWN_MAX);
  const outputTail = setupOutputTailOf(first.outputTail);
  return {
    stage: first.stage, step: first.index + 1, reason: first.reason,
    ...(first.exitCode === undefined ? {} : { exitCode: first.exitCode }),
    ...(command === undefined || command === "" ? {} : { command }),
    ...(outputTail === undefined ? {} : { outputTail }),
  };
}

/** The headline of a failed step, in one line: "Setup step 9 failed: `uv sync` (exit 2)". `code` makes the command's text safe for the place it is printed (a markdown code span, or nothing for plain text). */
export function setupFailureHeadline(failure: SetupFailureView, code: (command: string) => string = (command) => `\`${command.replaceAll("`", "'")}\``): string {
  const what = failure.stage === "setup" ? `Setup step ${failure.step}` : `Test command ${failure.step}`;
  const how = failure.reason === "timed_out" ? "timed out" : failure.reason === "killed" ? "stopped" : failure.reason === "could_not_run" ? "could not run" : failure.exitCode === undefined ? undefined : `exit ${failure.exitCode}`;
  const verb = failure.reason === "timed_out" ? "timed out" : "failed";
  return `${what} ${verb}${failure.command === undefined ? "" : `: ${code(failure.command)}`}${how === undefined || verb === how ? "" : ` (${how})`}`;
}

/** The fixed-format words for a place that takes no repository text (a drawer's summary line): "Setup step 9 failed (exit 2)", "Setup step 9 timed out". Never the command. */
export const setupFailureWords = (failure: SetupFailureView): string => setupFailureHeadline({ stage: failure.stage, step: failure.step, reason: failure.reason, ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }) });
