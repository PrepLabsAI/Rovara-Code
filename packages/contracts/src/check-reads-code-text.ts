import { isMutationCodePath } from "./mutation-auto.js";

// FABLE-FIX-DESIGN-1207 section 2 (owner D1): a check that only READS a file may prove a claim about text (a document, a comment, a constant, a config value, a "Not changing" line).
// It may not be the proof of a claim about what code DOES, and it may not read a code file at all unless the claim is about a comment or a constant. Behaviour is proved by running
// something: a test, or a call. This module is the one place that says so; the worker's format retry (`workflow-check-shape-issues.ts`) and the broker's plan lint (`plan-quality.ts`) both ask it.

/** A requirement about the TEXT of a file, not its behaviour: it names a comment, a docstring, a constant, a configuration value or a line of documentation. */
const TEXT_REQUIREMENT_WORDS = /\b(?:comments?|doc-?strings?|constants?|(?:doc|documentation)\s+lines?|settings?|config(?:uration)?\s+(?:values?|keys?|entry|entries)|values?\s+of)\b/iu;
/** A constant or setting named the way code names it (PAGE_SIZE, MAX_RETRIES): a claim about its value in a file is about the file's text. */
const CONSTANT_NAME = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/u;
/** Where a claim about a comment turns to what the comment SAYS: the words after it describe the comment's text, not what the code does. */
const COMMENT_SAYS = /\b(?:comments?|doc-?strings?|(?:doc|documentation)\s+lines?)\b[\s\S]{0,80}?\b(?:says?|saying|states?|stating|explains?|mentions?|notes?|describes?|warns?|tells?)\b/iu;
/** Files whose text is markup or a template with logic in it: reading them shows no more of what they do than reading a script. */
const TEMPLATE_FILE = /\.(?:vue|svelte|html?|astro|erb|ejs|hbs|php)$/iu;
/** A path that is a code file (or a template) a check might read. */
const isCodeFile = (path: string): boolean => isMutationCodePath(path) || TEMPLATE_FILE.test(path);
/** Words that make a requirement about what the code does, not only about the text of a file (read outside quoted text). */
const BEHAVIOUR_WORDS = /\b(?:users?|customers?|visitors?|can|cannot|returns?|responds?|calls?|throws?|raises?|renders?|displays?|shows?|clicks?|requests?|endpoints?|api|routes?|when|whenever|if|unless|after|fails?|errors?|posts?|submits?|saves?|stores?|creates?|deletes?|updates?|sends?|runs?|executes?)\b/iu;
/** A file the requirement names: a path with a file extension (two characters or more in its name, so "e.g." is not one). */
const NAMED_FILE = /(?:^|[\s'"`(])((?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z][\w]{0,7})(?=$|[\s'"`),:;]|\.(?:\s|$))/gu;

/**
 * The files a requirement names when it is about the text of a file (a comment, a docstring, a constant, a documentation line) and not about behaviour. Reading the file IS the proof of such a requirement, whatever kind
 * of file it is (G1206, owner 2026-12-06: "A comment 'x' is at the top of app/calc.py"). Empty when the requirement does not say comment, docstring, constant or documentation line, or names no file: a requirement about
 * behaviour ("users can add a comment") still needs a run.
 */
export function textRequirementFiles(text: string, ancestors: readonly string[] = []): string[] {
  // The words outside any quoted text decide: a requirement that also says what the code DOES (a user, a return value, a request, a "when") is behaviour, whatever file it names, and needs a run.
  const outsideQuotes = text.replace(/(['"`])[^'"`]*\1/gu, " ");
  // A claim about what a comment says is about the comment: what the comment talks about ("skips auth", "the endpoint") is its text, not a behaviour the claim asks for.
  const says = COMMENT_SAYS.exec(outsideQuotes);
  const subject = says === null ? outsideQuotes : outsideQuotes.slice(0, says.index + says[0].length);
  if (BEHAVIOUR_WORDS.test(subject)) return [];
  if (TEXT_REQUIREMENT_WORDS.test(outsideQuotes) || CONSTANT_NAME.test(outsideQuotes)) {
    const named = [...new Set([...text.matchAll(NAMED_FILE)].map((match) => match[1]!.replace(/^\.\//u, "")).filter((file) => !/^\d/u.test(file)))];
    if (named.length > 0) return named;
  }
  // A part of a text requirement (its sub-claim: "the first statement is a docstring", "in agent.py line 1") that says nothing of behaviour is about the same text: it takes the files of the nearest claim above it that is one. `ancestors` is nearest first.
  for (let index = 0; index < ancestors.length; index += 1) {
    const inherited = textRequirementFiles(ancestors[index]!, ancestors.slice(index + 1));
    if (inherited.length > 0) return inherited;
  }
  return [];
}

/** Whether two paths name the same file (one may be written with more leading folders than the other). */
export const samePathEnd = (left: string, right: string): boolean => { const a = left.replace(/^\.\//u, ""); const b = right.replace(/^\.\//u, ""); return a !== "" && b !== "" && (a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)); };

/** Readers whose first argument that is not an option is the pattern or the program, not a file. */
const PATTERN_FIRST = new Set(["grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "mawk"]);
/** Options that carry the pattern or the program themselves (the next argument is not a file). */
const PATTERN_OPTIONS = new Set(["-e", "-f", "--regexp", "--file"]);
const SHELLS = new Set(["sh", "bash", "dash", "zsh"]);

/**
 * The code files a check reads, as paths it names: the built-in file check's file, the files after the pattern of a `grep`, `sed` or `awk`, the files `cat`, `head` and `tail` are given, and the words of a shell script that
 * name a code file. A pattern or a program is never a file: `grep -q app.js README.md` reads README.md. `builtin` is the built-in file check's file when the command is one.
 */
export function codeFilesReadBy(command: { executable: string; args: readonly string[] }, builtinPath?: string): string[] {
  if (builtinPath !== undefined) return isCodeFile(builtinPath) ? [builtinPath] : [];
  const program = command.executable.slice(command.executable.lastIndexOf("/") + 1);
  if (SHELLS.has(program)) return [...new Set(command.args.flatMap((arg) => wordsNaming(arg, /[\s;&|()<>]+/u)))];
  if (INLINE_SCRIPT_FLAGS[program] !== undefined) return [...new Set(command.args.flatMap((arg) => wordsNaming(arg, /[\s;&|()<>,=:{}[\]]+/u)))];
  return [...new Set(operandFiles(program, command.args))];
}

const isRecursiveFlag = (arg: string): boolean => /^-[A-Za-z]*[rR][A-Za-z]*$/u.test(arg) || arg === "--recursive" || arg === "--dereference-recursive";

/** An option whose next argument is its value, not a file: the pattern or program options of a pattern-first reader, and awk's `-v`. */
const takesValue = (program: string, arg: string): boolean => (PATTERN_OPTIONS.has(arg) && PATTERN_FIRST.has(program)) || (arg === "-v" && program.endsWith("awk"));

/** The file operands of a reader that takes a pattern or a program first (`grep`, `sed`, `awk`) or none (`cat`, `head`, `tail`). */
function operandFiles(program: string, args: readonly string[]): string[] {
  const found: string[] = [];
  const recursive = PATTERN_FIRST.has(program) && args.some(isRecursiveFlag);
  let patternSeen = !PATTERN_FIRST.has(program);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (takesValue(program, arg)) { patternSeen = patternSeen || PATTERN_OPTIONS.has(arg); index += 1; continue; }
    if (arg.startsWith("-")) continue;
    if (!patternSeen) { patternSeen = true; continue; }
    // A recursive search of a folder reads every file in it: a folder that is not documentation counts as code.
    if (isCodeFile(arg) || (recursive && isCodeFolder(arg))) found.push(arg);
  }
  return found;
}

/** The words of a script or a command line that name a code file, without their quotes. */
const wordsNaming = (text: string, separators: RegExp): string[] => text.split(separators).map((word) => word.replace(/^['"`]|['"`]$/gu, "")).filter((word) => word.length > 0 && !word.startsWith("-") && isCodeFile(word));

/** A folder operand of a recursive search: no file extension, and not where documentation lives. */
const isCodeFolder = (path: string): boolean => !/\.[A-Za-z0-9]{1,8}$/u.test(path) && !/(?:^|\/)(?:docs?|documentation|website|wiki)(?:\/|$)/iu.test(path);

/** Programs that run a script given on the command line, and the flags that carry the script. */
const INLINE_SCRIPT_FLAGS: Record<string, readonly string[]> = { node: ["-e", "--eval", "-p", "--print"], python: ["-c"], python3: ["-c"], ruby: ["-e"], perl: ["-e", "-ne", "-pe"] };
/** What a one-line script does to a file when it only reads it: and what shows it runs the code instead. */
const SCRIPT_READS_FILE = /\b(?:readFileSync|readFile|read_text|read_bytes|readlines?|File\.(?:read|foreach)|IO\.read|open\s*\()/u;
const SCRIPT_RUNS_CODE = /\b(?:require\s*\(\s*['"`]\.|import\s*\(|spawn|exec|execSync|child_process|subprocess|os\.system|eval\s*\(|importlib|runpy|__import__)/u;

/** Whether a one-line script (`node -e`, `python3 -c`) only reads a file's text: it names a read and does not run the project's code. */
export function inlineScriptReadsFile(command: { executable: string; args: readonly string[] }): boolean {
  const program = command.executable.slice(command.executable.lastIndexOf("/") + 1);
  const flags = INLINE_SCRIPT_FLAGS[program];
  if (flags === undefined) return false;
  const scripts = command.args.filter((_, index) => index > 0 && flags.includes(command.args[index - 1]!));
  return scripts.length > 0 && scripts.every((script) => SCRIPT_READS_FILE.test(script) && !SCRIPT_RUNS_CODE.test(script));
}

/** A `subprocess` call that only runs a read-only git command given as a list (`subprocess.check_output(['git','show', ...])`): reading the base version of a file is still only reading. Any other subprocess call, or a shell string, runs code. */
const READ_ONLY_GIT_CALL = /\bsubprocess\.(?:check_output|run|getoutput)\s*\(\s*\[\s*(['"])git\1\s*,\s*(['"])(?:show|cat-file|diff|log|rev-parse|ls-files)\2/gu;
/** An import line that brings in `subprocess` (the calls are judged on their own). */
const IMPORTS_SUBPROCESS = /\b(import\s+[\w\s,]*?)\bsubprocess\b/gu;
/** What a script does to a file or the project besides reading it. */
const SCRIPT_WRITES = /\bopen\s*\(\s*[^,()]+,\s*(?:mode\s*=\s*)?['"][rbt]*[wax+][a-z+]*['"]|\bmode\s*=\s*['"][rbt]*[wax+][a-z+]*['"]|\b(?:write_text|write_bytes|writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rmSync|rmdirSync|mkdirSync|renameSync|copyFileSync|os\.(?:remove|rename|unlink|mkdir|makedirs|chmod)|shutil|rmtree)\b|(?<!stdout|stderr)\.write\s*\(/u;
/** A way for the script to end with a non-zero status, whatever the file says: an assert, a raise or throw, or an exit whose status (the rest of its statement) can be something other than the bare 0. */
const EXIT_ARGUMENT = /\b(?:sys\.exit|os\._exit|exit|process\.exit)\s*\(([^;\n]*)|process\.exitCode\s*=\s*([^;\n]*)/gu;
/** A script argument or status expression that can be non-zero: a digit other than 0, a negation, a boolean. */
const NON_ZERO_EXPRESSION = /[1-9]|\bnot\b|!|\bTrue\b|\bFalse\b/u;
/** The script compares or searches what it read (a check that never looks at the text proves nothing about it). */
const SCRIPT_COMPARES = /===?|!==?|\bin\b|\.(?:endswith|startswith|includes|endsWith|startsWith|find|index|indexOf|count|match|search|test|splitlines)\s*\(|\bre\.|\bassert\b/u;
const SCRIPT_CAN_FAIL = (script: string): boolean => /\b(?:assert|raise|throw)\b/u.test(script) || [...script.matchAll(EXIT_ARGUMENT)].some((match) => NON_ZERO_EXPRESSION.test(match[1] ?? match[2] ?? ""));

const scriptsOf = (command: { executable: string; args: readonly string[] }): string[] => {
  const program = command.executable.slice(command.executable.lastIndexOf("/") + 1);
  const flags = INLINE_SCRIPT_FLAGS[program];
  return flags === undefined ? [] : command.args.filter((_, index) => index > 0 && flags.includes(command.args[index - 1]!));
};

/**
 * Whether a one-line script (`python3 -c`, `node -e`) is a read-only CHECK of a file's text, like `grep -q`: it reads a file (and may read the base version with `git show`), compares what it read, can end with a non-zero
 * status, and does not write, run the project's code or run a shell. A script that always exits 0, compares nothing or changes anything is not one: it proves nothing about the text. (Which file it reads is judged apart,
 * against the changed document: `inlineScriptNamedWords`.)
 */
export function inlineScriptIsReadOnlyCheck(command: { executable: string; args: readonly string[] }): boolean {
  const scripts = scriptsOf(command);
  return scripts.length > 0 && scripts.every((script) => {
    const rest = script.replace(READ_ONLY_GIT_CALL, "git_read(").replace(IMPORTS_SUBPROCESS, "$1");
    return SCRIPT_READS_FILE.test(script) && !SCRIPT_RUNS_CODE.test(rest) && !SCRIPT_WRITES.test(rest) && SCRIPT_COMPARES.test(script) && SCRIPT_CAN_FAIL(script);
  });
}

/** The words of an inline script, without their quotes: where a check's file names appear (`open('README.md')`, `'sha:README.md'`). Empty for any other command. */
export function inlineScriptNamedWords(command: { executable: string; args: readonly string[] }): string[] {
  return [...new Set(scriptsOf(command).flatMap((script) => script.split(/[\s;&|()<>,=:{}[\]+]+/u).map((word) => word.replace(/^['"`]+|['"`]+$/gu, "")).filter((word) => word.length > 0 && !word.startsWith("-"))))];
}

/** One claim a check is listed under. */
export interface ProvedClaim { id: string; text: string; /** The texts of the claims above this one in the plan, nearest first. */ ancestors?: readonly string[] }

/**
 * The claims a check that only reads code files may NOT prove: those that are not about a comment, a docstring or a constant in a file it reads. Empty when the check reads no code file, when it is not a reader, or when it
 * proves only text (and Not changing entries `ncN`, which are lines that stay). Pure: the caller says whether the command only reads (`reads`) and which claims it is listed under.
 */
export function claimsProvedByReadingCode(input: { reads: boolean; codeFiles: readonly string[]; claims: readonly ProvedClaim[] }): ProvedClaim[] {
  if (!input.reads || input.codeFiles.length === 0) return [];
  return input.claims.filter((claim) => /^nc[1-9][0-9]*$/u.test(claim.id) ? false : !textRequirementFiles(claim.text, claim.ancestors).some((file) => input.codeFiles.some((code) => samePathEnd(file, code))));
}
