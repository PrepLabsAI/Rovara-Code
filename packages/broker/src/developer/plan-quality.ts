import { isPermissionClaim, isServerRefusalClaim } from "./plan-permission.js";
import {
  DEFAULT_PAGE_MEASURE_POLICY, isPositivePageExpectation, isPositivePageMeasureKind, pageMeasureCheckPolicyIssues, pageMeasureChecksWithUnnamedWidth, pageViewportSizeOf, pageWidthsNamedIn, type PageMeasureCheck,
  E2E_MODEL_ROUTE_DEFAULT_BUDGETS, REQUIREMENT_KINDS, isKeepBehaviourRequirement, isProcessRequirement, isRunInclusionRequirement, placementPathsOf, PLAN_ONE_SCREEN_MAX_CHARS, PLAN_QUALITY_LINTS, builtinFileCheckOf, builtinFileCheckShapeOf, claimsProvedByReadingCode, codeFilesReadBy, fileTextRequirementFiles, hasShaLiteral, inlineScriptReadsFile, signUpSetupProblems, isTestRunnerCommand, promptFilePath, isVisualRequirement, notChangingReference, pageAssertionsNameTheClaim, pageChecksNotNamingTheirClaims, planQualityFinding, planQualityTargetReason, samePathEnd, textRequirementFiles, requirementIsAboutFileText,
  type PlanClaim, type PlanDocument, type PlanDocumentKind, type PlanQualityFinding, type PlanQualityLint, type RequirementKind, type WorkflowCheck,
} from "@agentx/contracts";
import { isTestSuiteRun } from "../core/build-step/check-results.js";
import { wholeSuiteRunsOf } from "../core/proof/proof-table.js";
import { kindsAreDocuments } from "../core/proof/content-only.js";
import { planFullCharacters } from "./plan-one-screen.js";
import { planChangedFiles } from "../core/decisions/plan-facts.js";
import { detailRowFindings, keepDroppedFindings, keepTaggedNewFindings, movedGoneFindings } from "./plan-row-checks.js";
import { planPages } from "../core/proof/browser-evidence-derived.js";
import { scriptEscapedQuoteLints } from "./plan-script-quotes.js";
import { scriptSplitArgumentLints } from "./plan-script-split.js";

/**
 * Plan self-check rules: pure functions of a parsed coding plan and what the planner was told about the project (the
 * feature E2E planning context). They take no task path: Quick and Full plans are held to the same standard.
 * Findings carry fixed codes and IDs only (see `planQualityFinding`); nothing here echoes model text.
 */

/** What the rules read of the planning context; `FeatureE2EPlanningContext` has all of it. */
export interface PlanQualityContext {
  targets: ReadonlyArray<{ targetId: string; kind: string }>;
  mockFixtures: ReadonlyArray<{ componentId: string; requestedTargetIds: readonly string[] }>;
  /** The step and assertion kinds a READY runtime runs per target kind; absent when the context does not say. */
  executableKinds?: ReadonlyArray<{ kind: string; steps: readonly string[]; assertions: readonly string[] }> | undefined;
  /** Targets that cannot run application scenarios now, each with the context's reason. */
  unavailableReasons?: ReadonlyArray<{ targetId: string; reason: string }> | undefined;
}

/** Whether a workflow's change tier (an estimate before coding, the diff after) says the change is documentation only. */
export const isDocsOnlyTier = (workflow: { flow?: { tier?: { kinds: readonly string[] } | undefined } | undefined }): boolean => {
  return kindsAreDocuments(workflow.flow?.tier?.kinds ?? []);
};

/** What the request itself calls for, when the caller can tell (for example AI navigation steps); not guessed here. */
export interface PlanQualityNeeds {
  stepKinds?: readonly string[];
  targetIds?: readonly string[];
  /** The most actions the request allows an AI navigation step; the route's own cap (8) when absent or higher. */
  maxActions?: number;
  /** The task's change is documentation only (its tier kinds are all `docs`): a text check is then the honest proof, so no claim is called "static-only". */
  docsOnly?: boolean;
  /** The project's verified profile says its app starts (Get ready proved it): the planner was asked for page checks, and a page requirement with none is flagged. Absent or false: no page check is asked for or flagged. */
  appStarts?: boolean;
  /** With `appStarts`: the pages the app has (the verified profile's, and the paths the request names). A requirement about what a page shows that names no page itself is checked on these. */
  appPages?: readonly string[];
  /** The test commands Get ready verified for the project (as the planner was told them). Given (even empty) means the profile was read: a plan that runs a test runner none of them uses is flagged (`unverified-runner`). Absent: not judged. */
  verifiedTests?: ReadonlyArray<{ command: string; path: string }>;
  /** The project's app signs in through its own sign-up form (path b) and its worker runs a sign-up setup: a plan with signed-in checks needs `signUpSetup`, and one without it, or with one that cannot tell the roles apart, is flagged. Absent or false: not asked, not flagged. */
  signUp?: boolean;
  /**
   * BV3: the planner was also asked for measure checks (`pageMeasures`), so the page-check line points a look requirement at them rather than at `noCheck` "appearance". `false` (the plan check of a planner that was NOT asked, BV3-1):
   * a measure check it wrote anyway covers nothing (nothing on that host would run it, so it must not quiet `page-check-missing` or `claim-not-covered`). Absent (a reading outside the plan check, such as the proof table's): counted.
   */
  pageMeasures?: boolean;
  /** BVW2: the planner was also asked for signed-in measure checks (`signedInMeasures`). `false` (the plan check knows it was not asked): a signed-in measure check is not counted as coverage, as BV3-1 holds for measure checks. Absent: counted. */
  signedInMeasures?: boolean;
  /**
   * PLAN ROWS 1227: the person's own request words. A row purely about place that the request names stays a requirement (`asked-place-not-placement`). Absent: no row is read as asked.
   */
  request?: string;
  /** PLAN ROWS 1227: this is the first version of the plan (no owner comment has changed it): only then is a row purely about place sent back to be moved. A later plan follows the owner's comments, which may ask for the place in any words. */
  firstPlan?: boolean;
  /** PLAN ROWS 1227: what an earlier automatic revision of this plan was sent back for (rows to tag "keep", rows to move); one that is gone now is told (`keep-claim-dropped`, `moved-claim-gone`). */
  rowsSentBack?: { keepIds: readonly string[]; moved: ReadonlyArray<{ id: string; text: string }> };
}

const PORTABLE_STEP_KINDS = new Set(["invoke-contract", "inspect-contract"]);
const SHELLS = new Set(["sh", "bash", "dash", "zsh"]);
/** Programs that only read: a check made of them cannot show that code runs. Further rules below for find, git, sed and awk. */
const PURE_READERS = new Set(["grep", "egrep", "fgrep", "rg", "cat", "test", "[", "wc", "head", "tail", "ls", "stat", "diff", "cmp", "sort", "tr", "cut", "jq"]);
const FINDERS_THAT_RUN = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const GIT_READERS = new Set(["grep", "diff", "show", "ls-files", "cat-file", "log", "status", "rev-parse"]);
/** The git options before the subcommand that keep it a reader (`-C <dir>` is read apart). Any other (`-c`, `--config-env`, `--exec-path`, `--git-dir`...) can make git run a program (a pager, an fsmonitor, an external diff). */
const GIT_READER_GLOBALS = new Set(["--no-pager", "-P", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks", "--no-replace-objects"]);
/** Options of a git reader that run a program or write a file: a pager (`grep -O`), an external diff, a text conversion or filter driver, an output file. */
const GIT_OPTIONS_THAT_RUN = /^(?:-O|--open-files-in-pager|--ext-diff|--textconv|--filters|--output)/u;
/** Options of the pure readers that run a program or write a file: `rg --pre`/`--hostname-bin`, `sort --compress-program`/`-o`. */
const READER_OPTIONS_THAT_RUN: Readonly<Record<string, RegExp>> = { rg: /^--(?:pre|hostname-bin)(?:=|$)/u, sort: /^(?:--compress-program|--output|-[A-Za-z]*o)/u };
/** awk that runs a command (`system`, any pipe, `getline`), writes (`print ... >`), or loads a program the rule cannot read (`-f`, `@load`, `@include`). */
const UNSAFE_AWK = /system\s*\(|getline|\bprintf?\b[^;}\n]*>|\||@load|@include/u;
const AWK_PROGRAM_OPTIONS = /^(?:-[fEil]|--(?:file|exec|include|load))/u;
/** sed that runs or writes: the `e` command or flag, the `w`/`W` command or flag, or a script from a file (`-f`) the rule cannot read. */
const UNSAFE_SED = /(?:^|[;{}\s\d$/!])[ewW](?:[\s;}]|$)|\/[gpIiMm\d]*[ew][gpIiMmew\d]*(?:[\s;}]|$)/u;
/** Environment assignments before a reader that cannot make it run anything else (a locale, a time zone). Any other (`PATH=`, `GIT_EXTERNAL_DIFF=`, `BASH_ENV=`, `LD_PRELOAD=`) can. */
const SAFE_ASSIGNMENT = /^(?:LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR)=/u;
/** Where a reader named by path may live: a system folder, never the repository (`./grep` is the repository's own program). */
const SYSTEM_PROGRAM = /^(?:\/usr|\/usr\/local|\/opt\/homebrew)?\/s?bin\/[^/]+$/u;
const GREPS = new Set(["grep", "egrep", "fgrep"]);
/** Commands whose exit code does not say whether the text was found. */
const EXIT_INSENSITIVE = new Set(["sed", "awk", "gawk", "mawk", "wc", "head", "tail", "cut", "sort", "tr", "jq"]);
const ABSENCE_WORDS = /\b(?:no|not|never|without|absent|absence|removed?|missing|gone|lacks?|doesn'?t|does\s+not|isn'?t|dropped|eliminated|deleted|replaced|stops?|instead\s+of)\b/iu;
const HIDDEN_WORDS = /\b(?:hidden|hides?|not\s+(?:be\s+)?(?:shown|visible|displayed)|invisible|no\s+longer\s+(?:shown|visible|displayed)|disappear\w*|(?:must\s+not|cannot|can'?t|does\s+not|do\s+not|not)\s+see)\b/iu;
const CLAIM_FINDING_IDS_MAX = 32;
const SHELL_DEPTH_MAX = 3;
/** The most actions an AI navigation step may take (the route's own cap). */
const AGENT_ACTIONS_CAP = E2E_MODEL_ROUTE_DEFAULT_BUDGETS.maxActionsPerStep;

const baseName = (executable: string): string => executable.slice(executable.lastIndexOf("/") + 1);

interface Word { text: string; plain: boolean }

/**
 * The commands of a shell script, split only on operators outside quotes: `;`, `&&`, `||`, `|`, `&`, line breaks,
 * parentheses, `$(` and backticks. Understands single and double quotes and backslashes and nothing else (no variables,
 * here-documents or loops); anything it does not understand ends up as an ordinary word and so as a runtime command.
 */
function scanScript(script: string): Word[][] {
  const commands: Word[][] = [];
  let words: Word[] = [];
  let current: Word | undefined;
  let quote: string | undefined;
  const endWord = () => { if (current !== undefined) words.push(current); current = undefined; };
  const endCommand = () => { endWord(); if (words.length > 0) commands.push(words); words = []; };
  const add = (char: string, plain: boolean) => { current ??= { text: "", plain: true }; current.text += char; if (!plain) current.plain = false; };
  const chars = Array.from(script);
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === "\"" && /["\\$`]/u.test(chars[index + 1] ?? "")) { add(chars[index + 1]!, false); index += 1; }
      else add(char, false);
    } else if (char === "'" || char === "\"") {
      quote = char;
      current ??= { text: "", plain: true };
      current.plain = false;
    } else if (char === "\\" && index + 1 < chars.length) {
      add(chars[index + 1]!, false);
      index += 1;
    } else if (char === ";" || char === "|" || char === "\n" || char === "`" || char === "(" || char === ")") {
      if (char === "(" && current?.text === "$") current = undefined;
      endCommand();
    } else if (char === "&" && chars[index - 1] !== ">" && !/\d/u.test(chars[index + 1] ?? "") ) {
      endCommand();
    } else if (/\s/u.test(char)) {
      endWord();
    } else {
      add(char, true);
    }
  }
  endCommand();
  return commands;
}

interface SimpleCommand {
  executable: string; args: string[]; negated: boolean; writes: boolean; /** Its input is a file given with `<` (a here-document is not one). */ stdinFile: boolean;
  /** It can run a program other than the one named: an environment assignment other than a locale, a program named by a path outside the system folders, or a git option before the subcommand that is not a reader's. */
  unsafe?: true;
}

/** A command's words as a simple command: environment assignments, `!`, braces and redirections taken out. */
/** A command's leading words taken out: `!`, braces, `if`/`then`/`do`, and environment assignments (`unsafe`: one that is not a locale, `SAFE_ASSIGNMENT`). */
function withoutLeadingWords(words: readonly Word[]): { list: Word[]; negated: boolean; unsafe: boolean } {
  let at = 0;
  let negated = false;
  let unsafe = false;
  for (; at < words.length; at += 1) {
    const first = words[at]!;
    if (!first.plain) break;
    if (first.text === "!") negated = !negated;
    else if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(first.text)) unsafe ||= !SAFE_ASSIGNMENT.test(first.text);
    else if (!["{", "}", "then", "do", "if"].includes(first.text)) break;
  }
  return { list: words.slice(at), negated, unsafe };
}

function simpleOf(words: readonly Word[]): SimpleCommand | undefined {
  const { list, negated, unsafe: assigns } = withoutLeadingWords(words);
  let unsafe = assigns;
  let writes = false;
  let stdinFile = false;
  const kept: string[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const word = list[index]!;
    if (word.plain && /^\d*>&\d$/u.test(word.text)) continue;
    if (word.plain && /^\d*>>?$/u.test(word.text)) { if (list[index + 1]?.text !== "/dev/null") writes = true; index += 1; continue; }
    if (word.plain && /^\d*>>?\S/u.test(word.text)) { if (!/^\d*>>?\/dev\/null$/u.test(word.text)) writes = true; continue; }
    if (word.plain && word.text === "<") { stdinFile = true; index += 1; continue; }
    if (word.plain && /^<[^<]/u.test(word.text)) { stdinFile = true; continue; }
    kept.push(word.text);
  }
  // A bare assignment (`PATH=.:$PATH;`) changes what the next command runs: it is kept as a command that does nothing, marked unsafe.
  if (kept.length === 0) return unsafe ? { executable: ":", args: [], negated, writes, stdinFile, unsafe: true } : undefined;
  unsafe ||= kept[0]!.includes("/") && !SYSTEM_PROGRAM.test(kept[0]!);
  let executable = baseName(kept[0]!);
  let args = kept.slice(1);
  if (executable === "git") {
    const git = gitSubcommandOf(args);
    unsafe ||= git.unsafe;
    if (git.subcommand !== undefined) { executable = `git ${git.subcommand}`; args = args.slice(git.at + 1); }
  }
  return { executable, args, negated, writes, stdinFile, ...(unsafe ? { unsafe: true as const } : {}) };
}

/** git's subcommand after its options (`-C <dir>`, `-c <name=value>` take a value), and whether an option before it is not a reader's (`GIT_READER_GLOBALS`). */
function gitSubcommandOf(args: readonly string[]): { subcommand?: string; at: number; unsafe: boolean } {
  let at = 0;
  let unsafe = false;
  while (at < args.length && args[at]!.startsWith("-")) {
    if (args[at] !== "-C" && !GIT_READER_GLOBALS.has(args[at]!)) unsafe = true;
    at += args[at] === "-C" || args[at] === "-c" ? 2 : 1;
  }
  return { ...(args[at] === undefined ? {} : { subcommand: args[at] }), at, unsafe };
}

/** The simple commands a check runs. A shell's `-c` script (`-c`, `-ec`, `-lc`...) is read too, up to three shells deep. */
function simpleCommands(command: Pick<WorkflowCheck["command"], "executable" | "args">, depth = 0): SimpleCommand[] {
  const executable = baseName(command.executable);
  // A shell named by a path outside the system folders (`./sh`) is the repository's own program: what it runs is not read.
  if (SHELLS.has(executable) && command.executable.includes("/") && !SYSTEM_PROGRAM.test(command.executable)) return [{ executable, args: [...command.args], negated: false, writes: false, stdinFile: false, unsafe: true }];
  if (SHELLS.has(executable)) {
    const flag = command.args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/u.test(arg));
    const script = flag < 0 ? undefined : command.args[flag + 1];
    if (script === undefined || depth >= SHELL_DEPTH_MAX) return [{ executable, args: [...command.args], negated: false, writes: false, stdinFile: false }];
    return scanScript(script).flatMap((words) => {
      const simple = simpleOf(words);
      if (simple === undefined) return [];
      return SHELLS.has(simple.executable) && simple.unsafe !== true ? simpleCommands(simple, depth + 1) : [simple];
    });
  }
  const simple = simpleOf([{ text: command.executable, plain: true }, ...command.args.map((text) => ({ text, plain: false }))]);
  return simple === undefined ? [] : [simple];
}

function isStaticSimple(item: SimpleCommand): boolean {
  if (item.writes || item.unsafe === true) return false;
  const { executable, args } = item;
  if (PURE_READERS.has(executable)) return !args.some((arg) => READER_OPTIONS_THAT_RUN[executable]?.test(arg) === true);
  if (executable === "find") return !args.some((arg) => FINDERS_THAT_RUN.has(arg));
  if (executable.startsWith("git ")) return GIT_READERS.has(executable.slice(4)) && !args.some((arg) => GIT_OPTIONS_THAT_RUN.test(arg));
  if (executable === "sed") return !args.some((arg) => /^-[A-Za-z]*[iIf]/u.test(arg) || arg.startsWith("--in-place") || arg.startsWith("--file")) && !args.some((arg) => !arg.startsWith("-") && UNSAFE_SED.test(arg));
  if (executable === "awk" || executable === "gawk" || executable === "mawk") return !args.some((arg) => UNSAFE_AWK.test(arg) || AWK_PROGRAM_OPTIONS.test(arg));
  return false;
}

/** Programs that exit 0 whatever they are given. */
const ALWAYS_EXIT_ZERO = new Set(["true", ":", "echo", "printf"]);
/** A whole one-line script that does nothing but succeed (shell, python, node), and the tail of a shell script that makes any earlier failure not count (`|| true`, `; exit 0`). */
const SUCCEEDS_ALONE = /^\s*(?:true|:|exit(?:\s+0)?|pass|exit\(0?\)|sys\.exit\(0?\)|process\.exit\(0?\)|assert\s+True)\s*;?\s*$/u;
const SUCCEEDS_AT_END = /(?:\|\||;)\s*(?:true|:|exit(?:\s+0)?)\s*;?\s*$/u;
/** A shell script that can still stop with a failure before its last word: `set -e`, or an `exit`/`return` with a code other than 0. Its `; exit 0` or `; true` at the end does not make it always pass. */
const FAILS_BEFORE_END = /\bset\s+-[A-Za-z]*e|\bset\s+-o\s+errexit|\b(?:exit|return)\s+(?!0\b)\S/u;
const INLINE_RUNNERS = new Set(["python", "python3", "node", "ruby", "perl"]);
/** The flags after which an inline runner takes its whole program as the next argument. */
const INLINE_PROGRAM_FLAGS = new Set(["-c", "-e", "--eval"]);

/**
 * True when a check cannot fail: a program that always exits 0 (`true`, `echo`), a script that is only `exit 0`, or a shell script whose last word is `|| true` or `; exit 0` and that cannot stop earlier (no `set -e`, no
 * `exit 1`). Only the script itself is read, never the arguments given to it, and Rovara's own file checks are never said to pass always. Read for the row's reason ("this check always passes"); a check it does not recognise
 * is not said to pass always. The command is Rovara's own reading of the planned command, never run.
 */
export function checkAlwaysPasses(command: Pick<WorkflowCheck["command"], "executable" | "args">): boolean {
  const program = baseName(command.executable);
  if (ALWAYS_EXIT_ZERO.has(program)) return true;
  if (builtinFileCheckOf(command) !== undefined) return false;
  if (SHELLS.has(program)) {
    const flag = command.args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/u.test(arg));
    const script = flag < 0 ? undefined : command.args[flag + 1];
    if (script === undefined) return false;
    const exitsOnError = command.args.slice(0, flag + 1).some((arg) => /^-[A-Za-z]*e/u.test(arg)) || FAILS_BEFORE_END.test(script);
    const commands = simpleCommands(command);
    return (commands.length > 0 && commands.every((item) => ALWAYS_EXIT_ZERO.has(item.executable))) || SUCCEEDS_ALONE.test(script) || (!exitsOnError && SUCCEEDS_AT_END.test(script));
  }
  if (!INLINE_RUNNERS.has(program)) return false;
  const flag = command.args.findIndex((arg) => INLINE_PROGRAM_FLAGS.has(arg));
  const inline = flag < 0 ? undefined : command.args[flag + 1];
  return inline !== undefined && SUCCEEDS_ALONE.test(inline);
}

/** True when a command only reads files (a built-in file check, `grep`, `git grep`, `sed -n`...): it cannot show that code ran. Anything not recognised counts as running code. */
export function isStaticReaderCommand(command: Pick<WorkflowCheck["command"], "executable" | "args">): boolean {
  if (builtinFileCheckOf(command) !== undefined) return true;
  // The built-in script with a text or a file the built-in check refuses (an empty text, an absolute path, `..`, a secret file) is a model-written command, never a reader: what it reads is not what a file check may read.
  if (builtinFileCheckShapeOf(command) !== undefined) return false;
  const commands = simpleCommands(command);
  return commands.length > 0 && commands.every(isStaticSimple);
}

/** True when a check is a one-off program given on the command line (`node -e`, `python3 -c`), not a test file or a call: it runs code, but nothing about it can be shown to fail without the change, so it is not proof of what code does. */
export function isOneOffProgram(command: Pick<WorkflowCheck["command"], "executable" | "args">): boolean {
  return simpleCommands(command).some((item) => INLINE_RUNNERS.has(item.executable) && item.args.some((arg) => INLINE_PROGRAM_FLAGS.has(arg)));
}

/** A shell script's own arguments, read inside it: `$1`...`$9`, `${1}`, `$@`, `$*`. */
const POSITIONAL_PARAMETER = /\$(?:[1-9@*]|\{[1-9@*])/u;

/**
 * True when a command's file or text is not where Rovara's reader rule can see it, so reading it is no proof that the changed file says what it should: a shell script that reads its own arguments (`sh -c 'grep -qF -e "$1" -- "$2"'
 * sh <text> <file>`, the earlier built-in scripts written by hand, or one shell inside another) other than Rovara's own file check (`builtinFileCheckOf`, held to its path and text rules), or a command with an empty argument (an empty
 * `grep` pattern matches every file). It may still be a reader (`isStaticReaderCommand`): it is only never proof by reading.
 */
export function readerArgumentsUnchecked(command: Pick<WorkflowCheck["command"], "executable" | "args">): boolean {
  if (builtinFileCheckOf(command) !== undefined) return false;
  if (command.args.some((arg) => arg.length === 0)) return true;
  return SHELLS.has(baseName(command.executable)) && command.args.some((arg) => POSITIONAL_PARAMETER.test(arg));
}

interface GrepShape { letters: Set<string>; patterns: string[] }

/** The option letters and patterns of a `grep` argument list (short clusters, a few long options, `-e`, `--`). */
function grepShape(args: readonly string[]): GrepShape {
  const letters = new Set<string>();
  const patterns: string[] = [];
  const withValue = new Set(["e", "f", "m", "A", "B", "C", "d", "D"]);
  const longLetters: Record<string, string> = { "--count": "c", "--files-without-match": "L", "--invert-match": "v", "--quiet": "q", "--silent": "q" };
  let optionsEnded = false;
  let sawExplicitPattern = false;
  let positional = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
    } else if (!optionsEnded && arg.startsWith("--")) {
      const letter = longLetters[arg];
      if (letter !== undefined) letters.add(letter);
      const regexp = /^--regexp=(.*)$/u.exec(arg);
      if (regexp !== null) { patterns.push(regexp[1]!); sawExplicitPattern = true; }
    } else if (!optionsEnded && arg.startsWith("-") && arg.length > 1) {
      for (let at = 1; at < arg.length; at += 1) {
        const letter = arg[at]!;
        if (withValue.has(letter)) {
          const value = at + 1 < arg.length ? arg.slice(at + 1) : args[(index += 1)];
          if (letter === "e" && value !== undefined) { patterns.push(value); sawExplicitPattern = true; }
          if (letter === "f") sawExplicitPattern = true;
          break;
        }
        letters.add(letter);
      }
    } else {
      positional += 1;
      if (positional === 1 && !sawExplicitPattern) patterns.push(arg);
    }
  }
  return { letters, patterns };
}

/** Whether a `wc` argument list asks for the line count (`-l`, a cluster holding `l`, or `--lines`). */
const countsLines = (args: readonly string[]): boolean => args.some((arg) => /^(?:--lines|-[A-Za-z]*l[A-Za-z]*)$/u.test(arg));

/** Whether a script counts a file's lines with `wc -l`: on an operand, a `<` redirect, or what `cat` prints. A count of what another command printed is not it. */
const countsFileLines = (commands: readonly SimpleCommand[]): boolean => commands.some((item, at) =>
  item.executable === "wc" && countsLines(item.args) && [item.stdinFile, item.args.some((arg) => !arg.startsWith("-")), commands[at - 1]?.executable === "cat"].includes(true));

const lineCountLints = (commands: readonly SimpleCommand[]): PlanQualityLint[] => (countsFileLines(commands) ? ["wc-line-count"] : []);

/** The git options that take a value (`-C`/`-c` before the subcommand, a few after it): their value is not a revision. */
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--diff-filter", "--relative", "-O", "--output", "--src-prefix", "--dst-prefix"]);

/** Whether a git word list (the subcommand first) reads the working tree or index with no base commit: `status`, `ls-files --others`, `diff` or `diff --cached` with no revision other than `HEAD`. */
function readsWorktreeState(words: readonly string[]): boolean {
  let at = 0;
  while (at < words.length && words[at]!.startsWith("-")) at += GIT_OPTIONS_WITH_VALUE.has(words[at]!) ? 2 : 1;
  const subcommand = words[at];
  const rest = words.slice(at + 1);
  if (subcommand === "status") return true;
  if (subcommand === "ls-files") return rest.some((arg) => /^--(?:others|modified|deleted)$/u.test(arg) || /^-[A-Za-z]*[omd][A-Za-z]*$/u.test(arg));
  if (subcommand !== "diff") return false;
  const operands: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--") break;
    if (GIT_OPTIONS_WITH_VALUE.has(arg)) index += 1;
    else if (!arg.startsWith("-")) operands.push(arg);
  }
  // A revision other than HEAD (a sha, a branch, a range) is a base; HEAD alone is the tree AgentX has just committed.
  return operands.every((operand) => /^(?:HEAD|@)$/u.test(operand));
}

/** The programs that run a script string, in which `git status` can sit as text (an awk `"git status" | getline`). */
const SCRIPT_RUNNERS = new Set(["awk", "gawk", "mawk", "python", "python3", "node", "perl", "ruby"]);

const GIT_TEXT = /\bgit\s+([^"'`|;&)\n]*)/gu;
const GIT_SUBSTITUTION_TEXT = /(?:\$\(|`)\s*git\s+([^"'`|;&)\n]*)/gu;

/** Whether some `git ...` text in a script argument reads the working tree. */
const textReadsWorktree = (text: string, pattern: RegExp): boolean =>
  [...text.matchAll(pattern)].some((match) => readsWorktreeState(match[1]!.split(/\s+/u).filter((word) => word !== "")));

/**
 * Whether a check reads the working tree: as a git command, as git inside a command substitution in a quoted argument (`test "$(git status -s)" = ...`),
 * or as git commands inside the script a runner is given (an awk `"git status" | getline`).
 */
function worktreeStateLints(commands: readonly SimpleCommand[]): PlanQualityLint[] {
  const found = commands.some((item) =>
    (item.executable.startsWith("git ") && readsWorktreeState([item.executable.slice(4), ...item.args]))
    || item.args.some((arg) => textReadsWorktree(arg, SCRIPT_RUNNERS.has(item.executable) ? GIT_TEXT : GIT_SUBSTITUTION_TEXT)));
  return found ? ["git-worktree-state"] : [];
}

/**
 * Whether a git word list (the subcommand first) holds a typed 40-character commit id. `git grep` is left out: its pattern is text searched for (a pinned dependency or action id in a file), not a revision.
 */
function typesCommitId(words: readonly string[]): boolean {
  let at = 0;
  while (at < words.length && words[at]!.startsWith("-")) at += GIT_OPTIONS_WITH_VALUE.has(words[at]!) ? 2 : 1;
  return words[at] !== "grep" && words.some(hasShaLiteral);
}

/**
 * Whether a check types a 40-character commit id into a git command (as the command's own arguments, in a shell script's `git ...` command, or in the `git ...` text of a script a runner is given). The plan cannot know
 * the task's base commit, so a typed id is a guess; the check names the base with `$ROVARA_BASE_SHA` instead. A 40-character id in a command that is not git (a pinned dependency checked with grep), or searched for with
 * `git grep`, is not this.
 */
function baseShaLiteralLints(commands: readonly SimpleCommand[]): PlanQualityLint[] {
  const typed = commands.some((item) =>
    (item.executable.startsWith("git ") && typesCommitId([item.executable.slice(4), ...item.args]))
    || (item.executable === "git" && typesCommitId(item.args))
    || item.args.some((arg) => [...arg.matchAll(SCRIPT_RUNNERS.has(item.executable) ? GIT_TEXT : GIT_SUBSTITUTION_TEXT)].some((match) => typesCommitId(match[1]!.split(/\s+/u).filter((word) => word !== "")))));
  return typed ? ["base-sha-literal"] : [];
}

/** A quote in code style: a double quote, a backtick, or a single quote that is not between two letters (so "we'll" and "don't" are prose, `('id')` is code). */
const hasQuote = (text: string): boolean => /["`]|(?<![\p{L}])'|'(?![\p{L}])/u.test(text);

/**
 * The first known-bad form of a proposed check's command, or undefined. Command semantics decide; the wording of the
 * check's label and of the claims it proves (`wording`) only says whether the check is meant to prove absence.
 * A built-in file check has no bad form: its meaning is fixed.
 */
function lintOf(check: WorkflowCheck, wording: string): PlanQualityLint | undefined {
  if (builtinFileCheckOf(check.command) !== undefined) return undefined;
  const commands = simpleCommands(check.command);
  // `wc -l` counts newline characters: on a file a last line without a newline is not counted.
  const found = new Set<PlanQualityLint>([...lineCountLints(commands), ...worktreeStateLints(commands), ...baseShaLiteralLints(commands), ...scriptEscapedQuoteLints(commands), ...scriptSplitArgumentLints(commands)]);
  const absence = ABSENCE_WORDS.test(wording);
  for (const item of commands.filter((entry) => GREPS.has(entry.executable) || entry.executable === "git grep")) {
    const { letters, patterns } = grepShape(item.args);
    if (letters.has("L") && letters.has("c")) found.add("grep-files-without-match-count");
    else if (letters.has("L")) found.add("grep-files-without-match");
    else if (letters.has("v")) found.add("grep-invert-match");
    else if (letters.has("c") && absence) found.add("grep-count-absence");
    else if (!letters.has("c") && absence && !item.negated) found.add("grep-absence");
    if (letters.has("c")) found.add("grep-count");
    if (patterns.some(hasQuote)) found.add("quoted-literal");
  }
  const last = commands.at(-1);
  if (last !== undefined && EXIT_INSENSITIVE.has(last.executable)) {
    const text = last.args.join(" ");
    const decides = (last.executable === "sed" && /[qQ]\s*\d/u.test(text)) || (last.executable.endsWith("awk") && /\bexit\b/u.test(text))
      || (last.executable === "jq" && last.args.some((arg) => /^-[A-Za-z]*e/u.test(arg) || arg === "--exit-status"));
    if (!decides) found.add("exit-ignores-match");
  }
  return PLAN_QUALITY_LINTS.find((lint) => found.has(lint));
}

/** The text of a claim (or Not changing entry) by its ID, and the texts of the claims above it, nearest first (a sub-claim of a docstring claim is about the same text). */
function claimTextsOf(plan: PlanDocument): { textOf: (id: string) => string; ancestorsOf: (id: string) => string[] } {
  const claimText = new Map<string, string>();
  const claimParent = new Map<string, string>();
  const visit = (claims: PlanDocument["claims"], parent?: string) => { for (const claim of claims) { claimText.set(claim.id, claim.text); if (parent !== undefined) claimParent.set(claim.id, parent); visit(claim.children ?? [], claim.id); } };
  visit(plan.claims);
  const ancestorsOf = (id: string): string[] => { const found: string[] = []; for (let up = claimParent.get(id); up !== undefined && found.length < 16; up = claimParent.get(up)) found.push(claimText.get(up) ?? ""); return found; };
  const textOf = (id: string): string => {
    const position = notChangingReference(id);
    return position === undefined ? (claimText.get(id) ?? "") : (plan.notChanging[position - 1] ?? "");
  };
  return { textOf, ancestorsOf };
}

/** Test runners that exist only where something installed them (a project's own environment folder, or a system Python with the package). `unittest` is part of Python and is never listed. */
const INSTALLED_RUNNERS = new Set(["pytest", "py.test", "nose", "nose2", "tox", "nox", "behave", "coverage"]);
/** The runner a command names when it is a program of the project's environment folder (`./.venv/bin/pytest`) or a Python module (`python3 -m pytest`); undefined for anything else. */
function namedRunnerOf(command: Pick<WorkflowCheck["command"], "executable" | "args">): string | undefined {
  const inEnvironment = /(?:^|\/)\.?venv\/bin\/([A-Za-z0-9_.+-]+)$/u.exec(command.executable)?.[1];
  if (inEnvironment !== undefined) return INSTALLED_RUNNERS.has(inEnvironment) ? inEnvironment : command.args[0] === "-m" && INSTALLED_RUNNERS.has(command.args[1] ?? "") ? command.args[1] : undefined;
  if (!/^python[\d.]*$/u.test(baseName(command.executable))) return undefined;
  const module = command.args[command.args.indexOf("-m") + 1];
  return command.args.includes("-m") && module !== undefined && INSTALLED_RUNNERS.has(module) ? module : undefined;
}
/** `unverified-runner`: a check runs a test runner that no verified test command of the project uses. Only judged when the profile's verified commands are given and there is at least one: with none, nothing says what the project installs. */
function unverifiedRunnerOf(command: Pick<WorkflowCheck["command"], "executable" | "args">, verified: PlanQualityNeeds["verifiedTests"]): boolean {
  if (verified === undefined || verified.length === 0) return false;
  const runner = namedRunnerOf(command);
  if (runner === undefined) return false;
  const word = new RegExp(`(?:^|[\\s/])${runner.replace(/[.+]/gu, "\\$&")}(?:\\s|$)`, "u");
  return !verified.some((test) => word.test(test.command));
}

/** `check-command-lint`: one finding per proposed check whose command has a known-bad form. */
function commandLintFindings(plan: PlanDocument, needs: PlanQualityNeeds = {}): PlanQualityFinding[] {
  const { textOf, ancestorsOf } = claimTextsOf(plan);
  return (plan.checks?.proposed ?? []).flatMap((check) => {
    const proved = plan.checks?.proves[check.id] ?? [];
    const wording = [check.label, ...proved.map(textOf)].join(" ");
    // D1: a check that only reads a code file may not prove what the code does (a built-in file check is no exception: its meaning is fixed, but what it can prove is not). It is reported beside any other lint of the command.
    const readsCode = claimsProvedByReadingCode({ reads: isStaticReaderCommand(check.command) || inlineScriptReadsFile(check.command), codeFiles: codeFilesReadBy(check.command, builtinFileCheckOf(check.command)?.path), claims: proved.filter((id) => !markupProvedByFileCheck(check, textOf(id))).map((id) => ({ id, text: textOf(id), ancestors: ancestorsOf(id) })) }).length > 0;
    const other = lintOf(check, wording);
    // Owner 2026-12-08: a requirement about the text of a file is proved by Rovara's own file check; a script that reads the file cannot be shown to only read it, so it proves nothing. A check that only reads files (grep, sed -n) is left to its own lints.
    const byScript = !isStaticReaderCommand(check.command) && proved.length > 0 && proved.every((id) => { const claim = textOf(id); return fileTextRequirementFiles(claim).length > 0 || textRequirementFiles(claim, ancestorsOf(id)).length > 0; });
    const unverified = unverifiedRunnerOf(check.command, needs.verifiedTests);
    const lints: PlanQualityLint[] = [...(readsCode ? ["reads-code-text" as const] : []), ...(byScript ? ["text-by-script" as const] : []), ...(other === undefined ? [] : [other]), ...(unverified ? ["unverified-runner" as const] : [])];
    return lints.map((lint) => planQualityFinding({ code: "check-command-lint", checkIds: [check.id], lint }));
  });
}

/** True when a scenario drives the app (anything but a source-interface or contract call alone). */
const scenarioRunsApp = (scenario: { steps: ReadonlyArray<{ kind: string }> }): boolean => scenario.steps.length === 0 || scenario.steps.some((step) => !PORTABLE_STEP_KINDS.has(step.kind));

/** The IDs of the mocks a plan selects for a target. */
const mockedOn = (plan: PlanDocument, targetId: string): string[] => (plan.e2e?.mockFixtureRefs ?? []).filter((ref) => ref.requestedTargetId === targetId).map((ref) => ref.componentId);

/** Scenarios that drive the app on a target. */
const appScenariosOn = (plan: PlanDocument, targetId: string) => (plan.e2e?.scenarios ?? []).filter((scenario) => scenarioRunsApp(scenario) && scenario.requestedTargetIds.includes(targetId));

/**
 * `mock-missing-for-target`: a target whose scenarios run the app, a mock offered for it, and no mock selected for it in the plan.
 * A component a scenario on the target lists as real is not offered: asking for its mock would make the approval refuse the plan.
 */
function mockFindings(plan: PlanDocument, context: PlanQualityContext): PlanQualityFinding[] {
  const intent = plan.e2e;
  if (intent === undefined) return [];
  const targetIds = intent.requestedTargetIds.filter((targetId) => appScenariosOn(plan, targetId).length > 0);
  return targetIds.flatMap((targetId) => {
    const real = new Set(appScenariosOn(plan, targetId).flatMap((scenario) => scenario.requiredRealComponentIds));
    const offered = context.mockFixtures.filter((fixture) => fixture.requestedTargetIds.includes(targetId) && !real.has(fixture.componentId)).map((fixture) => fixture.componentId);
    return mockedOn(plan, targetId).length > 0 || offered.length === 0 ? [] : [planQualityFinding({ code: "mock-missing-for-target", targetIds: [targetId], fixtureIds: [...new Set(offered)] })];
  });
}

/** `real-component-mocked`: a component both mocked and required real on one target (the approval refuses it). Needs no planning context. */
function realComponentFindings(plan: PlanDocument): PlanQualityFinding[] {
  return (plan.e2e?.requestedTargetIds ?? []).flatMap((targetId) => {
    const mocked = new Set(mockedOn(plan, targetId));
    const clashing = appScenariosOn(plan, targetId).filter((scenario) => scenario.requiredRealComponentIds.some((componentId) => mocked.has(componentId)));
    if (clashing.length === 0) return [];
    const components = [...new Set(clashing.flatMap((scenario) => scenario.requiredRealComponentIds.filter((componentId) => mocked.has(componentId))))];
    return [planQualityFinding({ code: "real-component-mocked", targetIds: [targetId], fixtureIds: components, scenarioIds: clashing.map((scenario) => scenario.scenarioId) })];
  });
}

/** `agent-budget-exceeded`: an AI navigation step above the request's number of actions, or the route's own cap. Needs no planning context. */
function agentBudgetFindings(plan: PlanDocument, needs: PlanQualityNeeds): PlanQualityFinding[] {
  const limit = Math.min(needs.maxActions ?? AGENT_ACTIONS_CAP, AGENT_ACTIONS_CAP);
  const over = (plan.e2e?.scenarios ?? []).filter((scenario) => scenario.steps.some((step) => step.kind === "agent" && step.maxActions > limit));
  return over.length === 0 ? [] : [planQualityFinding({ code: "agent-budget-exceeded", scenarioIds: over.map((scenario) => scenario.scenarioId), limit })];
}

/** `e2e-kind-unavailable` and `e2e-target-unavailable`: what the plan or the request needs and the pinned project revision does not offer. Not revisable. */
function gapFindings(plan: PlanDocument, context: PlanQualityContext, needs: PlanQualityNeeds): PlanQualityFinding[] {
  const intent = plan.e2e;
  const unavailable = new Map((context.unavailableReasons ?? []).map((item) => [item.targetId, item.reason]));
  const kindOf = new Map(context.targets.map((target) => [target.targetId, target.kind]));
  const missingKinds = new Set<string>();
  if (context.executableKinds !== undefined) {
    const offered = context.executableKinds;
    const anySteps = new Set(offered.flatMap((entry) => entry.steps));
    for (const kind of needs.stepKinds ?? []) if (!anySteps.has(kind)) missingKinds.add(kind);
    for (const scenario of intent?.scenarios ?? []) {
      if (!scenarioRunsApp(scenario)) continue;
      for (const targetId of scenario.requestedTargetIds) {
        const targetKind = kindOf.get(targetId);
        if (targetKind === undefined || unavailable.has(targetId)) continue;
        const entry = offered.find((item) => item.kind === targetKind);
        for (const step of scenario.steps) if (!PORTABLE_STEP_KINDS.has(step.kind) && !(entry?.steps ?? []).includes(step.kind)) missingKinds.add(step.kind);
        for (const assertion of scenario.assertions) if (!(entry?.assertions ?? []).includes(assertion.kind)) missingKinds.add(assertion.kind);
      }
    }
  }
  const findings: PlanQualityFinding[] = missingKinds.size === 0 ? [] : [planQualityFinding({ code: "e2e-kind-unavailable", kinds: [...missingKinds].sort() })];
  const wanted = new Set([
    ...(intent?.requestedTargetIds ?? []), ...(needs.targetIds ?? []),
    ...(intent?.schemaVersion === 2 ? (intent.unavailableTargetRefs ?? []).map((ref) => ref.targetId) : []),
  ]);
  const byReason = new Map<ReturnType<typeof planQualityTargetReason>, string[]>();
  for (const targetId of [...wanted].sort()) {
    const reason = unavailable.has(targetId) ? planQualityTargetReason(unavailable.get(targetId)) : (needs.targetIds ?? []).includes(targetId) && !kindOf.has(targetId) ? "not-offered" : undefined;
    if (reason !== undefined) byReason.set(reason, [...(byReason.get(reason) ?? []), targetId]);
  }
  for (const [targetReason, targetIds] of byReason) findings.push(planQualityFinding({ code: "e2e-target-unavailable", targetIds, targetReason }));
  return findings;
}

/** The ID and every ancestor of a claim ID: `1.2.3` is also `1.2` and `1`; a Not changing reference stands alone. */
export function withAncestors(id: string): string[] {
  if (!/^[1-9][0-9]*(\.[1-9][0-9]*)*$/u.test(id)) return [id];
  const parts = id.split(".");
  return parts.map((_, index) => parts.slice(0, index + 1).join("."));
}

/**
 * The IDs of every claim under the claim with this ID (any depth) that is about behaviour; none for an unknown ID or a claim with no children. A claim about the text of a file (a comment, a docstring, a documentation line that names
 * the file) is left out: a run of the test suite does not prove it, reading the file does.
 */
export function claimsUnder(claims: PlanDocument["claims"], id: string): string[] {
  const below = (list: PlanDocument["claims"]): string[] => list.flatMap((claim) => [...(textRequirementFiles(claim.text).length === 0 ? [claim.id] : []), ...below(claim.children ?? [])]);
  const find = (list: PlanDocument["claims"]): PlanDocument["claims"][number] | undefined => { for (const claim of list) { if (claim.id === id) return claim; const inner = find(claim.children ?? []); if (inner !== undefined) return inner; } return undefined; };
  return below(find(claims)?.children ?? []);
}

/** The claims with no children, in document order. */
function leafClaimIds(claims: PlanDocument["claims"]): string[] {
  return claims.flatMap((claim) => ((claim.children ?? []).length === 0 ? [claim.id] : leafClaimIds(claim.children ?? [])));
}

/** Every claim (any depth) as the plan holds it (its tag too), in document order. */
const flatPlanClaims = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flatPlanClaims(claim.children ?? [])]);

/** Every claim (any depth) with its text, in document order. */
function allClaims(claims: PlanDocument["claims"]): Array<{ id: string; text: string }> {
  return claims.flatMap((claim) => [{ id: claim.id, text: claim.text }, ...allClaims(claim.children ?? [])]);
}

export { textRequirementFiles };

/** Whether a check that only reads files reads one of these files (a built-in file check by its file, any other command by an argument that is the file's path). */
export function readsOneOf(command: Pick<WorkflowCheck["command"], "executable" | "args">, files: readonly string[]): boolean {
  if (files.length === 0 || !isStaticReaderCommand(command)) return false;
  const builtin = builtinFileCheckOf(command);
  const named = (builtin === undefined ? command.args : [builtin.path]).filter((arg) => arg.length > 0 && !arg.startsWith("-"));
  return named.some((arg) => files.some((file) => samePathEnd(arg, file)));
}

/** Whether a claim that only file checks prove is worth a "static-only" finding: not a Not changing entry, not in a documentation-only task, and not a requirement about the text of a file that a check reading that file proves. */
const mayBeStaticOnly = (id: string, needs: PlanQualityNeeds): boolean => needs.docsOnly !== true && notChangingReference(id) === undefined;

/** Whether every check that names this requirement reads a file the requirement is about (it says comment, docstring or documentation line, and names the file): reading is then the proof. */
function provedByReadingItsText(plan: PlanDocument, id: string, text: string | undefined): boolean {
  const files = text === undefined ? [] : textRequirementFiles(text);
  const proving = coverageChecksOf(plan).filter((check) => (plan.checks?.proves[check.id] ?? []).includes(id));
  if (text !== undefined && proving.length > 0 && proving.every((check) => markupProvedByFileCheck(check, text))) return true;
  return files.length > 0 && proving.length > 0 && proving.every((check) => readsOneOf(check.command, files));
}

/**
 * A heading level, an exact order or a position in the markup is proved by a built-in file check that reads the file holding the markup: it is what `structure-claim-test-linked` tells the planner to do, so the other plan checks must
 * not send the plan back for doing it (`claim-static-only`, and `check-command-lint` reads-code-text for a template such as index.html). One revise round satisfies both. A claim that names code structure is left to
 * `implementation-claim-test-linked`.
 */
function markupProvedByFileCheck(check: Pick<WorkflowCheck, "command">, text: string): boolean {
  // Review 1214: and only a claim that says nothing of behaviour ("the error appears directly below the upload button when the upload fails" names a position, but a file read never proves the "when"): the same reading the proof
  // summary applies before it shows "Proven: file contents read", so a plan the checks let through here can be proven as planned.
  return builtinFileCheckOf(check.command) !== undefined && asksForMarkupStructure(text) && !namesCodeStructure(text) && requirementIsAboutFileText(text);
}

/** The checks that cover claims: the plan's proposed checks, and the project's own checks the plan lists as proving a claim (they run on every task, so they count like the proposed ones). */
function coverageChecksOf(plan: PlanDocument) {
  return [...(plan.checks?.proposed ?? []), ...(plan.checks?.alsoRun ?? [])];
}
/**
 * The requirements (and the ones above them) a page check or a signed-in check covers: the checks linked to a requirement must run the app (a positive expectation) AND name what the requirement names (the proof rule's own naming rule,
 * with the page's address words and the generic words left out), as a scenario that proves nothing about it would not. A check that names nothing the requirement says is not coverage: the proof rule would never prove it.
 */
function browserCheckCoverage(plan: PlanDocument): string[] {
  const checks = [...(plan.pageChecks ?? []), ...(plan.signedInChecks ?? [])];
  const text = new Map(allClaims(plan.claims).map((claim) => [claim.id, claim.text]));
  return [...new Set(checks.flatMap((check) => check.proves))].filter((id) => {
    const claim = text.get(id);
    const linked = checks.filter((check) => check.proves.includes(id)).flatMap((check) => check.expect.map((expectation) => ({ ...expectation, route: check.route })));
    return claim !== undefined && pageAssertionsNameTheClaim(linked, claim);
  }).flatMap(withAncestors);
}

/**
 * BV3-1: the plan's measure checks that count as coverage: none when the plan check knows the planner was not asked for them (nothing on that host would run them), all of them otherwise. BVW2: the signed-in measure checks the same
 * way, by their own ask.
 */
const countedMeasureChecks = (plan: PlanDocument, needs: PlanQualityNeeds): PageMeasureCheck[] => [...(needs.pageMeasures === false ? [] : plan.pageMeasures ?? []), ...(needs.signedInMeasures === false ? [] : plan.signedInMeasures ?? [])];

/**
 * The requirements (and the ones above them) a measure check covers (BV3): a check with a positive expectation runs the app on both sides. The naming word list is not applied to measure checks: their independent review replaces it (B2),
 * and a check the review rejects reads "Not proven", never Proven.
 */
function measureCheckCoverage(plan: PlanDocument, needs: PlanQualityNeeds): string[] {
  return countedMeasureChecks(plan, needs).filter((check) => check.expect.some((expectation) => isPositivePageMeasureKind(expectation.kind))).flatMap((check) => check.proves.flatMap(withAncestors));
}

/**
 * `page-measure-invalid` (BV3): a measure check the proof rule could never decide as planned. Three general rules, read from the contract's own helpers and the default measure policy, never from words of a requirement beyond the widths
 * it names in px: a colour word or screen size the policy does not define (`unknown-term`), a width no requirement it proves names (`width-not-named`), and a requirement that names a width none of its measure checks is read at
 * (`width-not-checked`). Shown on the card; the planner revises once.
 */
function pageMeasureFindings(plan: PlanDocument): PlanQualityFinding[] {
  // BVW2: a signed-in measure check is held to the same three rules (its terms, its widths).
  const checks: PageMeasureCheck[] = [...(plan.pageMeasures ?? []), ...(plan.signedInMeasures ?? [])];
  if (checks.length === 0) return [];
  const claims = allClaims(plan.claims).map((claim) => ({ claimId: claim.id, text: claim.text }));
  const unknown = checks.filter((check) => pageMeasureCheckPolicyIssues(check, DEFAULT_PAGE_MEASURE_POLICY).length > 0).map((check) => check.id);
  const unnamed = pageMeasureChecksWithUnnamedWidth(checks, claims);
  const widthOf = (check: PageMeasureCheck): number | undefined => pageViewportSizeOf(check.viewport, DEFAULT_PAGE_MEASURE_POLICY)?.width;
  const unchecked = claims.filter((claim) => {
    const named = pageWidthsNamedIn(claim.text);
    const linked = checks.filter((check) => check.proves.includes(claim.claimId));
    return named.length > 0 && linked.length > 0 && !linked.some((check) => named.includes(widthOf(check) ?? -1));
  }).map((claim) => claim.claimId);
  const kinds = [...(unknown.length > 0 ? ["unknown-term"] : []), ...(unnamed.length > 0 ? ["width-not-named"] : []), ...(unchecked.length > 0 ? ["width-not-checked"] : [])];
  if (kinds.length === 0) return [];
  const checkIds = [...new Set([...unknown, ...unnamed])];
  return [planQualityFinding({ code: "page-measure-invalid", kinds, ...(checkIds.length === 0 ? {} : { checkIds }), ...(unchecked.length === 0 ? {} : { claimIds: unchecked.slice(0, CLAIM_FINDING_IDS_MAX) }) })];
}

/**
 * `role-contrast-mismatch` (the role-check rule, BV6 review finding 3): for each requirement with signed-in checks, a member's `hidden` expectation must sit on a page where the admin's positive for that requirement is. One that does
 * not contrasts nothing. Read from the plan's own routes and roles only. Shown on the card; the planner revises once.
 */
function roleContrastFindings(plan: PlanDocument): PlanQualityFinding[] {
  const claimIds = [...new Set([
    ...contrastMismatchClaimIds(plan.signedInChecks ?? [], (kind) => isPositivePageExpectation(kind as never)),
    // BVW2: a signed-in measure check takes steps, so the member's `hidden` must be read on the admin's positive's route AFTER THE SAME STEPS (BV6-3: a dialog the admin opened is hidden for anyone who never clicked).
    ...contrastMismatchClaimIds(plan.signedInMeasures ?? [], (kind) => isPositivePageMeasureKind(kind as never)),
  ])];
  return claimIds.length === 0 ? [] : [planQualityFinding({ code: "role-contrast-mismatch", claimIds: claimIds.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/**
 * How a check reaches the view it reads: its page, its typed steps (none for a check that takes none; today's signed-in page checks take none) and (review BVW2-1) its screen size (the default for a check that names none, as
 * signed-in page checks do), so a member's `hidden` read at another width is a mismatch.
 */
const wayOfCheck = (check: { route: string; steps?: unknown; viewport?: { preset: string } | { width: number } | undefined }): string => {
  const size = pageViewportSizeOf(check.viewport, DEFAULT_PAGE_MEASURE_POLICY);
  return JSON.stringify([check.route, check.steps ?? [], size === undefined ? null : [size.width, size.height]]);
};

/** The requirements whose member `hidden` is read on no view (route and steps) where an admin positive of the same requirement is read. */
function contrastMismatchClaimIds(checks: ReadonlyArray<{ role: string; route: string; steps?: unknown; viewport?: { preset: string } | { width: number } | undefined; proves: readonly string[]; expect: ReadonlyArray<{ kind: string }> }>, isPositive: (kind: string) => boolean): string[] {
  return [...new Set(checks.flatMap((check) => check.proves))].filter((claimId) => {
    const linked = checks.filter((check) => check.proves.includes(claimId));
    const adminWays = new Set(linked.filter((check) => check.role === "admin" && check.expect.some((entry) => isPositive(entry.kind))).map(wayOfCheck));
    const memberHidden = linked.filter((check) => check.role !== "admin" && check.expect.some((entry) => !isPositive(entry.kind)));
    return adminWays.size > 0 && memberHidden.some((check) => !adminWays.has(wayOfCheck(check)));
  });
}

/** `page-check-not-naming`: a page check that names nothing the requirements it proves name. Shown on the card; the planner revises the plan once for it. */
function pageCheckNamingFindings(plan: PlanDocument): PlanQualityFinding[] {
  const ids = pageChecksNotNamingTheirClaims(plan.pageChecks ?? [], allClaims(plan.claims).map((claim) => ({ claimId: claim.id, text: claim.text })));
  return ids.length === 0 ? [] : [planQualityFinding({ code: "page-check-not-naming", checkIds: ids })];
}

/**
 * `sign-up-setup-missing` and `sign-up-setup-invalid` (path b, SIGNEDIN-SIGNUP): the app signs in through its own sign-up form and the plan has signed-in checks. A role the checks use with no setup is missing; a setup that cannot tell
 * the roles apart (two form sign-ups and no role command), or that asks for a confirmation by email without naming the mail settings (or names them with none asked for), is invalid. Shown on the card; the planner revises the plan once.
 * What a setup may hold (no secret, no outside address, a command's shape) is the schema's: a plan that breaks it does not read, and the planner's format retry fixes it.
 */
function signUpSetupFindings(plan: PlanDocument, needs: PlanQualityNeeds): PlanQualityFinding[] {
  const checks = plan.signedInChecks ?? [];
  if (needs.signUp !== true || checks.length === 0) return [];
  const roles = [...new Set(checks.map((check) => check.role))];
  const held = new Set((plan.signUpSetup?.roles ?? []).map((entry) => entry.role));
  const missing = roles.filter((role) => !held.has(role));
  const invalid = signUpSetupProblems(plan.signUpSetup, roles).filter((problem) => problem !== "role_missing");
  return [
    ...(missing.length === 0 ? [] : [planQualityFinding({ code: "sign-up-setup-missing", kinds: missing })]),
    ...(invalid.length === 0 ? [] : [planQualityFinding({ code: "sign-up-setup-invalid", kinds: invalid })]),
  ];
}

/**
 * `prompt-check-missing` (PROMPT-CHECKS-DESIGN-1213): a file the plan changes is a prompt file by its path (the detector's own path rule), but the plan has no `promptChecks`, and a top-level requirement has no `noCheck` reason. A change to a
 * prompt changes what the AI says, which only an old-versus-new run shows. Shown on the card, and the planner revises the plan once for it.
 */
function promptCheckFindings(plan: PlanDocument): PlanQualityFinding[] {
  if ((plan.promptChecks ?? []).length > 0) return [];
  const changesPrompt = planChangedFiles(plan).some((file) => promptFilePath(file));
  if (!changesPrompt) return [];
  const missing = plan.claims.filter((claim) => plan.noCheck?.[claim.id] === undefined).map((claim) => claim.id);
  return missing.length === 0 ? [] : [planQualityFinding({ code: "prompt-check-missing", claimIds: missing.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/** What a check's proof counts as: reading files, a one-off program, or code that runs (a run of the project's test suite always runs code). */
const coverageKindOf = (command: Pick<WorkflowCheck["command"], "executable" | "args">, suite: boolean): "reading" | "oneOff" | "runtime" => {
  if (isStaticReaderCommand(command)) return "reading";
  return !suite && isOneOffProgram(command) ? "oneOff" : "runtime";
};

/** Whether a claim says what code does: not a Not changing entry, not in a documentation-only task, and not about the text of a file (those are the text-check rules'). */
function isBehaviourClaim(texts: ReturnType<typeof claimTextsOf>, id: string, needs: PlanQualityNeeds): boolean {
  const text = texts.textOf(id);
  return mayBeStaticOnly(id, needs) && textRequirementFiles(text, texts.ancestorsOf(id)).length === 0 && fileTextRequirementFiles(text).length === 0;
}

/**
 * `claim-not-covered`, `claim-static-only`, `hidden-assertion-missing` and `checks-waived`. Every leaf claim and every
 * Not changing entry needs a check (a proof of a child also covers its ancestors, never the reverse); a leaf claim of a task that
 * changes more than documentation needs one that runs, but a Not changing entry may be proved by a text check. A
 * scenario with no assertion proves nothing. A claim that says something is hidden needs a scenario asserting it is not visible.
 */
function coverageFindings(plan: PlanDocument, needs: PlanQualityNeeds): PlanQualityFinding[] {
  const scenarios = plan.e2e?.scenarios ?? [];
  const subjects = [...leafClaimIds(plan.claims), ...plan.notChanging.map((_, index) => `nc${index + 1}`)];
  // A plan that says no check applies, and proposes none, is not revised for it; the owner still sees that its claims have no proof.
  if (plan.checks?.noneReason !== undefined && plan.checks.proposed.length === 0 && scenarios.length === 0) {
    return [planQualityFinding({ code: "checks-waived", claimIds: subjects.slice(0, CLAIM_FINDING_IDS_MAX), count: subjects.length })];
  }
  const runtime = new Set<string>();
  const reading = new Set<string>();
  /** The claims a one-off program (`node -e`) runs for: it counts as running code, but is not the test or call a behaviour requirement needs. */
  const oneOff = new Set<string>();
  const scenariosProving = new Map<string, Array<(typeof scenarios)[number]>>();
  for (const [scenarioId, proves] of Object.entries(plan.scenarioProves ?? {})) {
    const scenario = scenarios.find((item) => item.scenarioId === scenarioId);
    if (scenario === undefined || scenario.assertions.length === 0) continue;
    const runs = scenarioRunsApp(scenario);
    for (const id of proves.flatMap(withAncestors)) {
      (runs ? runtime : reading).add(id);
      if (runs) scenariosProving.set(id, [...(scenariosProving.get(id) ?? []), scenario]);
    }
  }
  browserCheckCoverage(plan).forEach((id) => runtime.add(id));
  measureCheckCoverage(plan, needs).forEach((id) => runtime.add(id));
  for (const check of coverageChecksOf(plan)) {
    // A run of the project's test suite planned for a requirement runs the tests of the criteria under it too (a parent's suite run is not "a check that only reads files" for its children); any other check covers a claim and the claims above it.
    const suite = isTestSuiteRun(check);
    const covered = { reading, oneOff, runtime }[coverageKindOf(check.command, suite)];
    for (const id of (plan.checks?.proves[check.id] ?? []).flatMap((claim) => [...withAncestors(claim), ...(suite ? claimsUnder(plan.claims, claim) : [])])) covered.add(id);
  }
  // A placement claim has no check by design: the change's own list of files proves it (`placement-claim-mismapped` reads its links).
  const placed = new Set(flatPlanClaims(plan.claims).filter((claim) => claim.kind === "placement").map((claim) => claim.id));
  const open = subjects.filter((id) => !runtime.has(id) && !oneOff.has(id) && !placed.has(id));
  const notCovered = open.filter((id) => !reading.has(id)).slice(0, CLAIM_FINDING_IDS_MAX);
  // A Not changing item is proved by its text staying, and a documentation task has nothing to run: a file check is the honest proof there, so neither is called static-only.
  const claimText = new Map(allClaims(plan.claims).map((claim) => [claim.id, claim.text]));
  const staticOnly = open.filter((id) => reading.has(id) && mayBeStaticOnly(id, needs) && !provedByReadingItsText(plan, id, claimText.get(id))).slice(0, CLAIM_FINDING_IDS_MAX);
  // A requirement about what code does, run only by one-off programs: no test and no call shows it fails without the change.
  const texts = claimTextsOf(plan);
  const oneOffOnly = subjects.filter((id) => oneOff.has(id) && !runtime.has(id) && isBehaviourClaim(texts, id, needs)).slice(0, CLAIM_FINDING_IDS_MAX);
  // Proved by scenarios, yet none of them asserts that the thing is gone from the page.
  const hidden = allClaims(plan.claims).filter((claim) => HIDDEN_WORDS.test(claim.text) && (scenariosProving.get(claim.id) ?? []).length > 0
    && !(scenariosProving.get(claim.id) ?? []).some((scenario) => scenario.assertions.some((assertion) => assertion.kind === "visible" && assertion.equals === false))).map((claim) => claim.id);
  return [
    ...(notCovered.length === 0 ? [] : [planQualityFinding({ code: "claim-not-covered", claimIds: notCovered })]),
    ...(staticOnly.length === 0 ? [] : [planQualityFinding({ code: "claim-static-only", claimIds: staticOnly })]),
    ...(oneOffOnly.length === 0 ? [] : [planQualityFinding({ code: "claim-one-off-only", claimIds: oneOffOnly })]),
    ...(hidden.length === 0 ? [] : [planQualityFinding({ code: "hidden-assertion-missing", claimIds: hidden.slice(0, CLAIM_FINDING_IDS_MAX) })]),
  ];
}

/**
 * The plan quality findings for a parsed coding plan, in a fixed order: what the project cannot run (shown first), then
 * mock mistakes, AI step budgets, bad check commands, and claims no running check proves. Only a coding plan (`kind: "plan"`)
 * is judged. Without a `context` (the planning context was unknown) the rules that need it are skipped. The same plan and
 * context give the same findings on every path.
 */
export function planQualityFindings(plan: PlanDocument, input: { kind: PlanDocumentKind; context?: PlanQualityContext | undefined; needs?: PlanQualityNeeds | undefined }): PlanQualityFinding[] {
  if (input.kind !== "plan") return [];
  const { context, needs = {} } = input;
  const found = [
    ...(context === undefined ? [] : gapFindings(plan, context, needs)),
    ...realComponentFindings(plan),
    ...(context === undefined ? [] : mockFindings(plan, context)),
    ...agentBudgetFindings(plan, needs),
    ...commandLintFindings(plan, needs),
    ...keepClaimFindings(plan),
    ...processClaimFindings(plan),
    ...coverageFindings(plan, needs),
    ...permissionFindings(plan),
    ...pageCheckFindings(plan, needs),
    ...pageCheckNamingFindings(plan),
    ...pageMeasureFindings(plan),
    ...roleContrastFindings(plan),
    ...signUpSetupFindings(plan, needs),
    ...promptCheckFindings(plan),
    ...claimNamesPathFindings(plan, needs),
    ...newFilesTestFindings(plan),
    ...sizeFindings(plan),
    ...provesTestsFindings(plan),
    ...implementationClaimFindings(plan),
    ...structureClaimFindings(plan),
    ...requirementKindFindings(plan),
    ...runInclusionFindings(plan),
    ...placementFindings(plan),
  ];
  // PLAN ROWS 1227: a row another finding already names (a detail on a test, a tag its links contradict) is sent back by that finding, once: its line was written not to delete anything and to say what to do when the request asks for it.
  const named = new Set(found.filter((finding) => finding.code === "implementation-claim-test-linked" || finding.code === "requirement-kind-mismatch").flatMap((finding) => finding.claimIds ?? []));
  return [
    ...found,
    ...detailRowFindings(plan, needs.request, { skip: named, placeRows: needs.firstPlan === true }),
    ...keepTaggedNewFindings(plan),
    ...keepDroppedFindings(plan, needs.rowsSentBack?.keepIds ?? []),
    ...movedGoneFindings(plan, needs.rowsSentBack?.moved ?? []),
  ];
}

/** A check in a claim's `proves` is the plan's own check for that requirement: a Gradle task or Maven goal that is not a build step (`gradle check-names`) is read as a test run (proven-rate fix N3b). */
const PLAN_LINKED = { planLinked: true } as const;

/** Words that say how code is written rather than what it does. */
const STRUCTURE_WORDS = /\b(?:uses?|using|delegates?\s+to|imports?|requires?\s+\w+\s+from|maps?|defines?|declares?|gains?|refactor\w*|private\s+helpers?|helper\s+functions?|comments?|docstrings?|constants?|a\s+seen\s+set|sorted\(\)\s+copy)\b/iu;
/**
 * A name in code: in backticks with no space (`limit`, not a quoted message such as `Name is required`), a dunder (`__all__`), a call (`price()`), a package function (`strings.Fields`), or an all-caps constant (`UNITS`) that
 * is not a common acronym of behaviour (an API, a CLI, a URL, an HTTP method).
 */
const CODE_TOKEN = /`[^`\s]+`|\b__\w+__\b|\b\w+\(\)|\b[a-z]\w*\.[A-Z]\w*|\b(?!(?:API|CLI|URL|URI|HTTPS?|JSON|HTML|CSS|CSV|XML|SQL|UUID|JWT|PDF|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b)[A-Z][A-Z0-9_]{2,}\b/u;
/** Whether a requirement names code structure: a file path, or a structure word beside a name in code. Behaviour that names a function ("parse_duration('1h') returns 3600") is not structure. */
export function namesCodeStructure(text: string): boolean {
  const plain = text.replace(/\bhttps?:\/\/\S+/giu, "");
  return FILE_PATH_IN_TEXT.test(plain) || (STRUCTURE_WORDS.test(plain) && CODE_TOKEN.test(plain));
}

/**
 * `implementation-claim-test-linked` (complete retest 1214, fix 2): a claim that names code structure (`namesCodeStructure`) is in the `proves` of a check that runs tests. The test review judges each requirement on its own, so such a
 * leaf no longer sinks its siblings, but it still reads Not proven on its own: the plan rewrites it as behaviour or moves it off the test. Not changing entries are left out.
 */
function implementationClaimFindings(plan: PlanDocument): PlanQualityFinding[] {
  const { textOf } = claimTextsOf(plan);
  const testChecks = new Set([...(plan.checks?.proposed ?? []), ...(plan.checks?.alsoRun ?? [])].filter((check) => !isStaticReaderCommand(check.command) && builtinFileCheckOf(check.command) === undefined && isTestRunnerCommand([check.command.executable, ...check.command.args], PLAN_LINKED)).map((check) => check.id));
  const flagged = new Set<string>();
  for (const [checkId, claimIds] of Object.entries(plan.checks?.proves ?? {})) {
    if (!testChecks.has(checkId)) continue;
    for (const claimId of claimIds) if (notChangingReference(claimId) === undefined && kindOrWords(findClaim(plan.claims, claimId), "detail", () => namesCodeStructure(textOf(claimId)))) flagged.add(claimId);
  }
  return flagged.size === 0 ? [] : [planQualityFinding({ code: "implementation-claim-test-linked", claimIds: [...flagged].slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/** Words that ask for a heading level, an exact order or a position in the markup: what a page check cannot assert and a test of the page cannot show the visual rule. */
const HEADING_LEVEL = /\blevel[- ]?[1-6]\s+heading\b|\bheading\s+level\b|\bh[1-6]\s+(?:heading|element|tag)\b/iu;
/** A position or an order on the page (spatial words only: "directly after sign-up" is time, never read here). */
const MARKUP_POSITION = /\b(?:directly|immediately|right|just)\s+(?:above|below|under)\b|\bplaced\s+(?:between|before|after|above|below|under)\b|\bbetween\s+the\b|\bin\s+(?:this|that|exact|the\s+same|the\s+following)\s+order\b|\bexact\s+order\b/iu;
/** A thing in the markup the position is about. */
const MARKUP_NOUN = /\b(?:headings?|titles?|tables?|lists?|rows?|columns?|buttons?|links?|sections?|headers?|footers?|menus?|items?|labels?|fields?|forms?|cards?|panels?|images?|icons?|elements?|markup|html)\b/iu;

/** Whether a requirement asks for a heading level, or an exact order or position of things in the markup (issue 8b(i)). */
export function asksForMarkupStructure(text: string): boolean {
  return HEADING_LEVEL.test(text) || (MARKUP_POSITION.test(text) && MARKUP_NOUN.test(text));
}

/**
 * `structure-claim-test-linked` (issue 8b(i), owner 12-14): a claim that asks for a heading level, an exact order or a position (`asksForMarkupStructure`) is proved only by checks that run tests: no built-in file check proves it and no
 * page check of its own does (a page check proves the visible part; 8a lets it stand in for the visual naming rule). The planner proves it with a file check that reads the markup instead. Not changing entries, and claims
 * `implementation-claim-test-linked` already names (a file path), are left out.
 */
function structureClaimFindings(plan: PlanDocument): PlanQualityFinding[] {
  const { textOf } = claimTextsOf(plan);
  const checks = [...(plan.checks?.proposed ?? []), ...(plan.checks?.alsoRun ?? [])];
  const testChecks = new Set(checks.filter((check) => !isStaticReaderCommand(check.command) && builtinFileCheckOf(check.command) === undefined && isTestRunnerCommand([check.command.executable, ...check.command.args], PLAN_LINKED)).map((check) => check.id));
  const fileChecks = new Set(checks.filter((check) => builtinFileCheckOf(check.command) !== undefined).map((check) => check.id));
  const provedBy = (claimId: string, ids: ReadonlySet<string>): boolean => Object.entries(plan.checks?.proves ?? {}).some(([checkId, claimIds]) => ids.has(checkId) && claimIds.includes(claimId));
  const pageProved = new Set((plan.pageChecks ?? []).flatMap((check) => check.proves));
  const flagged = [...new Set(Object.values(plan.checks?.proves ?? {}).flat())].filter((claimId) => notChangingReference(claimId) === undefined && provedBy(claimId, testChecks) && !provedBy(claimId, fileChecks)
    && !pageProved.has(claimId) && asksForMarkupStructure(textOf(claimId)) && !namesCodeStructure(textOf(claimId)));
  return flagged.length === 0 ? [] : [planQualityFinding({ code: "structure-claim-test-linked", claimIds: flagged.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/**
 * `proves-tests-missing` (per-test proof, owner 2026-12-13): every claim a check that runs tests proves (a test runner, not a file check or a reader) names its own test in `provesTests`. A claim without one is still judged, from the
 * whole check, and reads "matched by the reviewer"; this only tells the owner and the planner. A Not changing entry is left out (it is proved by a file check or a suite that keeps passing).
 */
function provesTestsFindings(plan: PlanDocument): PlanQualityFinding[] {
  const testChecks = new Set((plan.checks?.proposed ?? []).filter((check) => !isStaticReaderCommand(check.command) && builtinFileCheckOf(check.command) === undefined && isTestRunnerCommand([check.command.executable, ...check.command.args], PLAN_LINKED)).map((check) => check.id));
  const named = (claimId: string): boolean => (plan.provesTests?.[claimId] ?? []).some((test) => test.trim() !== "");
  const claimIds = [...new Set(Object.entries(plan.checks?.proves ?? {}).filter(([checkId]) => testChecks.has(checkId)).flatMap(([, ids]) => ids))]
    .filter((claimId) => notChangingReference(claimId) === undefined && !named(claimId));
  return claimIds.length === 0 ? [] : [planQualityFinding({ code: "proves-tests-missing", claimIds: claimIds.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/**
 * `permission-server-claim-missing`: a hidden button is not a locked door. A plan with a role or permission requirement must also say the server refuses a person without the role (a claim of its own, proved by a check that calls the
 * action as that person), or say in a claim of its own that no check can prove it (`noCheck`, which reads Not proven). A plan with no such requirement is never asked.
 */
export function permissionFindings(plan: PlanDocument): PlanQualityFinding[] {
  const refusal = plan.claims.filter(isServerRefusalClaim);
  if (refusal.length > 0) return [];
  const wanting = plan.claims.filter(isPermissionClaim).map((claim) => claim.id);
  return wanting.length === 0 ? [] : [planQualityFinding({ code: "permission-server-claim-missing", claimIds: wanting.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/** Words that say a requirement is about who sees or does something, so its page is behind a sign-in (or a role): a page check, which runs signed out, cannot prove it. */
const SIGN_IN_WORDS = /\b(?:sign(?:ed|s)?[ -]?in|log(?:ged|s)?[ -]?in|authenticat\w*|admins?|administrators?|members?|roles?|permissions?|owners?|managers?|accounts?|my\s+\w+|dashboard)\b/iu;

/**
 * `page-check-missing` (rung 2, FABLE-E2E-REVIEW-1211 2.1): the project's app starts, and a top-level requirement names a page (`/orders`) that needs no sign-in, but no page check proves it or a claim under it. When NO requirement names a page
 * (beta 1212 trial 2: the request said "on the orders page (`/`)" and the requirements only said "each order's status appears as a badge"), a requirement about what a page shows is about the app's own pages (`needs.appPages`: the profile's, and a path the
 * request names). A requirement the plan gave a `noCheck` reason, one that is about who may see or do something, and one a page check already proves are left alone. Shown on the card, and the planner revises the plan once for it (it was asked for
 * page checks up front).
 */
function pageCheckFindings(plan: PlanDocument, needs: PlanQualityNeeds): PlanQualityFinding[] {
  if (needs.appStarts !== true) return [];
  const proved = new Set([...(plan.pageChecks ?? []), ...countedMeasureChecks(plan, needs), ...(plan.signedInChecks ?? [])].flatMap((check) => check.proves.flatMap(withAncestors)));
  const appPages = needs.appPages ?? [];
  const planNamesPage = planPages(plan).length > 0;
  const aboutAPage = (claim: PlanClaim): boolean => planPages({ claims: [{ ...claim, children: [] }] }).length > 0 || (!planNamesPage && appPages.length > 0 && isVisualRequirement(claim.text));
  const missing = plan.claims.filter((claim) => plan.noCheck?.[claim.id] === undefined && !proved.has(claim.id) && !SIGN_IN_WORDS.test(claim.text) && !isPermissionClaim(claim) && aboutAPage(claim)).map((claim) => claim.id);
  return missing.length === 0 ? [] : [planQualityFinding({ code: "page-check-missing", claimIds: missing.slice(0, CLAIM_FINDING_IDS_MAX), ...(planNamesPage || appPages.length === 0 ? {} : { pages: appPages }), ...(needs.pageMeasures === true ? { measures: true } : {}) })];
}

/** A test file by its name, in the common stacks: `x.test.ts`, `x.spec.tsx`, `test_x.py`, `x_test.go`, `XTest.java`. */
const TEST_FILE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go|rb|exs?)|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+(?:Test|Tests|Spec)\.(?:java|kt|scala|php))$/u;
const isTestFile = (path: string): boolean => TEST_FILE.test(path);

/** The test file a check runs (a program's argument that is a test file, a test id such as `path::name` cut at the name), or undefined. */
function testFileOf(check: WorkflowCheck): string | undefined {
  return check.command.args.map((arg) => arg.replace(/::.*$/u, "").replace(/:\d+$/u, "")).find((arg) => isTestFile(arg));
}

/** The paths the `code` evidence of a claim and every claim under it cites: files the planner read, so files that exist today. */
function citedPathsUnder(claim: PlanClaim): string[] {
  return [...(claim.evidence ?? []).flatMap((item) => (item.kind === "code" ? [item.path] : [])), ...(claim.children ?? []).flatMap(citedPathsUnder)];
}

/** The claim with this ID at any depth. */
function findClaim(claims: PlanDocument["claims"], id: string): PlanClaim | undefined {
  for (const claim of claims) {
    if (claim.id === id) return claim;
    const inner = findClaim(claim.children ?? [], id);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

/**
 * `test-needs-new-files` (FABLE-E2E-REVIEW-1211 2.4): a check runs a test file the plan adds, and every file the plan changes outside tests is one the planner never read (the plan creates it), while the requirements the check proves cite
 * no existing code. On the unchanged code that test cannot load, and the proof rule says a test that could not load never proves. The plan cannot read a test that is not written yet, so this reads the plan's own facts (the files it changes,
 * the code it cites, the tests it lists as existing); it is a warning on the card, never a revision.
 */
function newFilesTestFindings(plan: PlanDocument): PlanQualityFinding[] {
  const created = planChangedFiles(plan).filter((path) => !isTestFile(path));
  if (created.length === 0) return [];
  const existingTests = (plan.expectedTestChanges ?? []).map((entry) => entry.test);
  const citedAnywhere = plan.claims.flatMap(citedPathsUnder);
  const flagged = (plan.checks?.proposed ?? []).filter((check) => {
    // A file check or a reader (`grep`, `cat`) only reads a file: it runs no test. A test the plan lists as existing, or cites as code it read, exists today.
    const test = isStaticReaderCommand(check.command) ? undefined : testFileOf(check);
    if (test === undefined || [...existingTests, ...citedAnywhere].some((known) => samePathEnd(known, test))) return false;
    const cited = (plan.checks?.proves[check.id] ?? []).flatMap((id) => { const claim = findClaim(plan.claims, id); return claim === undefined ? [] : citedPathsUnder(claim); }).filter((path) => !isTestFile(path));
    return cited.length === 0;
  }).map((check) => check.id);
  return flagged.length === 0 ? [] : [planQualityFinding({ code: "test-needs-new-files", checkIds: flagged })];
}

/**
 * `keep-claim-expects-fail`: a requirement that says behaviour stays the same (`isKeepBehaviourRequirement`; a Not changing entry is left to the dry run) is proved by checks that run code (not readers), and every one of them is predicted to FAIL on the unchanged code.
 * A test of unchanged behaviour passes there. Reading the plan's own predictions only; a requirement with a check predicted "pass" or with no prediction is never flagged.
 */
function keepClaimFindings(plan: PlanDocument): PlanQualityFinding[] {
  const expected = plan.checks?.expectOnBase;
  if (expected === undefined) return [];
  const { textOf } = claimTextsOf(plan);
  const runs = new Set((plan.checks?.proposed ?? []).filter((check) => !isStaticReaderCommand(check.command) && builtinFileCheckOf(check.command) === undefined).map((check) => check.id));
  const byClaim = new Map<string, string[]>();
  for (const [checkId, claimIds] of Object.entries(plan.checks?.proves ?? {})) {
    if (runs.has(checkId)) for (const claimId of claimIds) byClaim.set(claimId, [...(byClaim.get(claimId) ?? []), checkId]);
  }
  const flagged = [...byClaim.entries()].filter(([claimId, checkIds]) => notChangingReference(claimId) === undefined && kindOrWords(findClaim(plan.claims, claimId), "keep", () => isKeepBehaviourRequirement(textOf(claimId))) && checkIds.every((id) => expected[id] === "fail")).map(([claimId]) => claimId);
  return flagged.length === 0 ? [] : [planQualityFinding({ code: "keep-claim-expects-fail", claimIds: flagged.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/**
 * `process-claim-test-linked` (trial 4 W7): a requirement that asks for a process (`isProcessRequirement`: "the whole test suite is run and reported", "tell me...", "investigate...") is named in `proves` by a check that runs a test of the
 * code (a test runner on a test file). A unit test does not run that process, so it can never show it: the plan names the run of the whole suite (or no check). Reading the plan's own links only; a requirement linked to a run of the whole suite,
 * or to nothing, is never flagged.
 */
function processClaimFindings(plan: PlanDocument): PlanQualityFinding[] {
  const { textOf } = claimTextsOf(plan);
  const testOfCode = new Set([...(plan.checks?.proposed ?? []), ...(plan.checks?.alsoRun ?? [])].filter((check) => isTestSuiteRun(check) && testFileOf(check) !== undefined).map((check) => check.id));
  if (testOfCode.size === 0) return [];
  const flagged = new Set<string>();
  for (const [checkId, claimIds] of Object.entries(plan.checks?.proves ?? {})) {
    if (!testOfCode.has(checkId)) continue;
    for (const claimId of claimIds) if (notChangingReference(claimId) === undefined && isProcessRequirement(textOf(claimId))) flagged.add(claimId);
  }
  return flagged.size === 0 ? [] : [planQualityFinding({ code: "process-claim-test-linked", claimIds: [...flagged].slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/** A file path in a requirement's words: a folder path ending in a file name with an extension, or a bare file name of a code, data or style file. A web address is not one. */
const FILE_PATH_IN_TEXT = /(?<![\w:/.-])(?:(?:[\w@.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,5}|[\w-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|sh|sql|s?css|json|ya?ml|toml))(?![\w/-])/u;

/**
 * `claim-names-path` (FABLE-GAP-TRIAGE-1211 row 116): a level 1 requirement says what a person can see or do, so it names no file. One that matches a path is sent back once (revisable), and it never blocks.
 * A documentation task is left alone: its file is what the person reads.
 */
function claimNamesPathFindings(plan: PlanDocument, needs: PlanQualityNeeds): PlanQualityFinding[] {
  if (needs.docsOnly === true) return [];
  // A placement claim names its path on purpose (`placement-claim-mismapped` reads it); a run-inclusion claim may name the new test file.
  const naming = plan.claims.filter((claim) => claim.kind !== "placement" && claim.kind !== "run-inclusion" && FILE_PATH_IN_TEXT.test(claim.text.replace(/\bhttps?:\/\/\S+/giu, ""))).map((claim) => claim.id);
  return naming.length === 0 ? [] : [planQualityFinding({ code: "claim-names-path", claimIds: naming.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/**
 * Batch B2: whether a claim is of a kind, for the plan check's rules that name one kind (`keep-claim-expects-fail` reads keep claims, `implementation-claim-test-linked` detail claims): a tagged claim by its tag alone, an untagged one (a plan
 * written before the tag) by its words, as before. These are revision prompts, not proof: a tag that hides a claim from them only costs a revision, and the proof table never lowers a rule for a tag (`core/proof/row-kind.ts`).
 */
function kindOrWords(claim: PlanClaim | undefined, kind: RequirementKind, words: () => boolean): boolean {
  return claim?.kind === undefined ? words() : claim.kind === kind;
}

/** What a claim's own links show, for `requirement-kind-mismatch`: the checks that read a file, the checks that run code (with what the plan predicted each does today), and whether a browser, scenario or AI behaviour check names it. */
function kindLinksOf(plan: PlanDocument, id: string): { reads: number; runs: Array<"pass" | "fail" | undefined>; browser: boolean } {
  const checks = coverageChecksOf(plan).filter((check) => (plan.checks?.proves[check.id] ?? []).includes(id));
  const reading = (check: (typeof checks)[number]): boolean => isStaticReaderCommand(check.command) || builtinFileCheckOf(check.command) !== undefined;
  const browser = [...(plan.pageChecks ?? []), ...(plan.pageMeasures ?? []), ...(plan.signedInChecks ?? []), ...(plan.signedInMeasures ?? []), ...(plan.promptChecks ?? [])].some((check) => check.proves.includes(id))
    || Object.values(plan.scenarioProves ?? {}).some((proves) => proves.includes(id));
  return { reads: checks.filter(reading).length, runs: checks.filter((check) => !reading(check)).map((check) => plan.checks?.expectOnBase?.[check.id]), browser };
}

/**
 * Whether a tagged claim's kind contradicts its own links (`requirement-kind-mismatch`). A claim with no links of its own is left to the coverage rules (`claim-not-covered`), a keep claim whose runs are all predicted to fail to
 * `keep-claim-expects-fail`, and a detail linked to a test to `implementation-claim-test-linked`, so no claim gets two findings for one fault. A run with no prediction (one of the project's own checks) is never read as "passes today".
 */
function kindContradictsLinks(claim: PlanClaim, top: boolean, links: ReturnType<typeof kindLinksOf>): boolean {
  const linked = links.reads + links.runs.length > 0 || links.browser;
  const allPass = links.runs.length > 0 && links.runs.every((expected) => expected === "pass");
  switch (claim.kind) {
    case "behaviour": return linked && !links.browser && (links.runs.length === 0 || allPass);
    case "keep": return linked && !links.browser && (links.runs.length === 0 || (links.runs.includes("fail") && links.runs.includes("pass")));
    case "file-text": return linked && !links.browser && links.reads === 0;
    // A detail never decides its parent, so a part anywhere under it that is not a detail would decide nothing above it either (every detail above such a part is named at once, so one revision clears them all).
    case "detail": return top || flatDetailParts(claim.children ?? []).some((part) => part.kind !== "detail");
    default: return false;
  }
}

/**
 * The kinds a claim's own links accept (`kindContradictsLinks` false), in the order the planner line names them. Never empty: a sub-claim whose parts are details always accepts detail, and a top-level claim accepts behaviour (a run predicted to fail, or no
 * prediction, or a browser check, or nothing linked), keep (runs all predicted to pass) or file-text (a reader): so the planner always has a tag that clears the finding without touching its checks, and the finding cannot loop.
 */
export function kindsLinksAccept(plan: PlanDocument, claim: PlanClaim, top: boolean): RequirementKind[] {
  const links = kindLinksOf(plan, claim.id);
  // Run-inclusion and placement are judged by their own rules (`runInclusionFindings`, `placementFindings`), never offered as a tag that clears this one.
  return REQUIREMENT_KINDS.filter((kind) => kind !== "run-inclusion" && kind !== "placement" && !kindContradictsLinks({ ...claim, kind }, top, links));
}

/** Every part under a claim, at any depth. */
const flatDetailParts = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flatDetailParts(claim.children ?? [])]);

/** `requirement-kind-mismatch` (Batch B2): every tagged claim whose kind its own links contradict (`kindContradictsLinks`). A plan with no tags has none: its rows keep the word reading. Shown on the card; the planner revises once. */
function requirementKindFindings(plan: PlanDocument): PlanQualityFinding[] {
  const flagged: string[] = [];
  const visit = (claims: readonly PlanClaim[], top: boolean): void => {
    for (const claim of claims) {
      if (claim.kind !== undefined && kindContradictsLinks(claim, top, kindLinksOf(plan, claim.id))) flagged.push(claim.id);
      visit(claim.children ?? [], false);
    }
  };
  visit(plan.claims, true);
  return flagged.length === 0 ? [] : [planQualityFinding({ code: "requirement-kind-mismatch", claimIds: flagged.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/** Every check, browser, scenario and AI behaviour check id that names a claim in its proves (the plan's own links). */
function linksOfClaim(plan: PlanDocument, id: string): { checks: string[]; other: boolean } {
  const checks = Object.entries(plan.checks?.proves ?? {}).filter(([, claimIds]) => claimIds.includes(id)).map(([checkId]) => checkId);
  const other = [...(plan.pageChecks ?? []), ...(plan.pageMeasures ?? []), ...(plan.signedInChecks ?? []), ...(plan.promptChecks ?? [])].some((check) => check.proves.includes(id))
    || Object.values(plan.scenarioProves ?? {}).some((proves) => proves.includes(id)) || (plan.provesTests?.[id] ?? []).length > 0;
  return { checks, other };
}

/**
 * `run-inclusion-claim-mismapped` (DEEP-CHECK-1220 Issue 2, owner 12-20): a run-inclusion requirement mapped to a rule that can never prove it. Deterministic, from the plan's own tags, links and the run-record rule's own reading of the words
 * (`isRunInclusionRequirement`, the one the proof table uses): a claim in those words tagged another kind (the behaviour rule needs a test that fails today, and none can), a claim tagged run-inclusion in words the rule does not read, or
 * one named in proves by any check that is not one of the project's own whole-suite runs (`wholeSuiteRunsOf`). Not changing entries are left out.
 */
function runInclusionFindings(plan: PlanDocument): PlanQualityFinding[] {
  const whole = wholeSuiteRunsOf(plan);
  const flagged = flatPlanClaims(plan.claims).filter((claim) => {
    const words = isRunInclusionRequirement(claim.text);
    const tagged = claim.kind === "run-inclusion";
    if (!words && !tagged) return false;
    const links = linksOfClaim(plan, claim.id);
    return (words && claim.kind !== undefined && !tagged) || (tagged && !words) || links.other || links.checks.some((checkId) => !whole.has(checkId));
  }).map((claim) => claim.id);
  return flagged.length === 0 ? [] : [planQualityFinding({ code: "run-inclusion-claim-mismapped", claimIds: flagged.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/** `placement-claim-mismapped` (DEEP-CHECK-1220 Issue 2d, owner 12-20): a claim the planner tagged placement that names no file path (`placementPathsOf`, the proof rule's own reading) or that any check names in its proves. */
function placementFindings(plan: PlanDocument): PlanQualityFinding[] {
  const flagged = flatPlanClaims(plan.claims).filter((claim) => {
    if (claim.kind !== "placement") return false;
    const links = linksOfClaim(plan, claim.id);
    return placementPathsOf(claim.text).length === 0 || links.other || links.checks.length > 0;
  }).map((claim) => claim.id);
  return flagged.length === 0 ? [] : [planQualityFinding({ code: "placement-claim-mismapped", claimIds: flagged.slice(0, CLAIM_FINDING_IDS_MAX) })];
}

/** `plan-too-big`: the plan would not read on one screen. Shown on the card, never revised by itself, never blocks; the same plan always gives the same finding. */
function sizeFindings(plan: PlanDocument): PlanQualityFinding[] {
  const characters = planFullCharacters(plan);
  return characters > PLAN_ONE_SCREEN_MAX_CHARS ? [planQualityFinding({ code: "plan-too-big", count: characters })] : [];
}

export { isPermissionClaim, isServerRefusalClaim };
