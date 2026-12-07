import { isMutationCodePath } from "./mutation-auto.js";

// FABLE-FIX-DESIGN-1207 section 2 (owner D1): a check that only READS a file may prove a claim about text (a document, a comment, a constant, a config value, a "Not changing" line).
// It may not be the proof of a claim about what code DOES, and it may not read a code file at all unless the claim is about a comment or a constant. Behaviour is proved by running
// something: a test, or a call. This module is the one place that says so; the worker's format retry (`workflow-check-shape-issues.ts`) and the broker's plan lint (`plan-quality.ts`) both ask it.

/** A requirement about the TEXT of a file, not its behaviour: it names a comment, a docstring, a constant or a line of documentation. */
const TEXT_REQUIREMENT_WORDS = /\b(?:comments?|doc-?strings?|constants?|(?:doc|documentation)\s+lines?)\b/iu;
/** Words that make a requirement about what the code does, not only about the text of a file (read outside quoted text). */
const BEHAVIOUR_WORDS = /\b(?:users?|customers?|visitors?|can|cannot|returns?|responds?|calls?|throws?|raises?|renders?|displays?|shows?|clicks?|requests?|endpoints?|api|routes?|when|whenever|if|unless|after|fails?|errors?|posts?|submits?|saves?|stores?|creates?|deletes?|updates?|sends?|runs?|executes?)\b/iu;
/** A file the requirement names: a path with a file extension (two characters or more in its name, so "e.g." is not one). */
const NAMED_FILE = /(?:^|[\s'"`(])((?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z][\w]{0,7})(?=$|[\s'"`),:;]|\.(?:\s|$))/gu;

/**
 * The files a requirement names when it is about the text of a file (a comment, a docstring, a constant, a documentation line) and not about behaviour. Reading the file IS the proof of such a requirement, whatever kind
 * of file it is (G1206, owner 2026-12-06: "A comment 'x' is at the top of app/calc.py"). Empty when the requirement does not say comment, docstring, constant or documentation line, or names no file: a requirement about
 * behaviour ("users can add a comment") still needs a run.
 */
export function textRequirementFiles(text: string): string[] {
  // The words outside any quoted text decide: a requirement that also says what the code DOES (a user, a return value, a request, a "when") is behaviour, whatever file it names, and needs a run.
  const outsideQuotes = text.replace(/(['"`])[^'"`]*\1/gu, " ");
  if (!TEXT_REQUIREMENT_WORDS.test(outsideQuotes) || BEHAVIOUR_WORDS.test(outsideQuotes)) return [];
  return [...new Set([...text.matchAll(NAMED_FILE)].map((match) => match[1]!.replace(/^\.\//u, "")).filter((file) => !/^\d/u.test(file)))];
}

/** Whether two paths name the same file (one may be written with more leading folders than the other). */
export const samePathEnd = (left: string, right: string): boolean => { const a = left.replace(/^\.\//u, ""); const b = right.replace(/^\.\//u, ""); return a !== "" && b !== "" && (a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)); };

/** Programs that only read what they are given: a check made of them cannot show that code runs. The broker knows more (`isStaticReaderCommand`); the worker's reader knows these. */
const READER_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "mawk", "cat", "head", "tail", "test", "["]);
/** Readers whose first argument that is not an option is the pattern or the program, not a file. */
const PATTERN_FIRST = new Set(["grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "mawk"]);
/** Options that carry the pattern or the program themselves (the next argument is not a file). */
const PATTERN_OPTIONS = new Set(["-e", "-f", "--regexp", "--file"]);
const SHELLS = new Set(["sh", "bash", "dash", "zsh"]);

/** Whether the worker's reader recognises a program as one that only reads a file (a built-in file check, or a reader program). */
export const isReaderProgramName = (executable: string): boolean => READER_PROGRAMS.has(executable.slice(executable.lastIndexOf("/") + 1));

/**
 * The code files a check reads, as paths it names: the built-in file check's file, the files after the pattern of a `grep`, `sed` or `awk`, the files `cat`, `head` and `tail` are given, and the words of a shell script that
 * name a code file. A pattern or a program is never a file: `grep -q app.js README.md` reads README.md. `builtin` is the built-in file check's file when the command is one.
 */
export function codeFilesReadBy(command: { executable: string; args: readonly string[] }, builtinPath?: string): string[] {
  if (builtinPath !== undefined) return isMutationCodePath(builtinPath) ? [builtinPath] : [];
  const program = command.executable.slice(command.executable.lastIndexOf("/") + 1);
  const found: string[] = [];
  if (SHELLS.has(program)) {
    for (const arg of command.args) for (const word of arg.split(/[\s;&|()<>]+/u)) if (word.length > 0 && !word.startsWith("-") && isMutationCodePath(word.replace(/^['"]|['"]$/gu, ""))) found.push(word.replace(/^['"]|['"]$/gu, ""));
    return [...new Set(found)];
  }
  let patternSeen = !PATTERN_FIRST.has(program);
  for (let index = 0; index < command.args.length; index += 1) {
    const arg = command.args[index]!;
    if (PATTERN_OPTIONS.has(arg) && PATTERN_FIRST.has(program)) { patternSeen = true; index += 1; continue; }
    if (arg === "-v" && program.endsWith("awk")) { index += 1; continue; }
    if (arg.startsWith("-")) continue;
    if (!patternSeen) { patternSeen = true; continue; }
    if (isMutationCodePath(arg)) found.push(arg);
  }
  return [...new Set(found)];
}

/** One claim a check is listed under. */
export interface ProvedClaim { id: string; text: string }

/**
 * The claims a check that only reads code files may NOT prove: those that are not about a comment, a docstring or a constant in a file it reads. Empty when the check reads no code file, when it is not a reader, or when it
 * proves only text (and Not changing entries `ncN`, which are lines that stay). Pure: the caller says whether the command only reads (`reads`) and which claims it is listed under.
 */
export function claimsProvedByReadingCode(input: { reads: boolean; codeFiles: readonly string[]; claims: readonly ProvedClaim[] }): ProvedClaim[] {
  if (!input.reads || input.codeFiles.length === 0) return [];
  return input.claims.filter((claim) => /^nc[1-9][0-9]*$/u.test(claim.id) ? false : !textRequirementFiles(claim.text).some((file) => input.codeFiles.some((code) => samePathEnd(file, code))));
}

/** The plain words of the problem, said to the planner inside its own run; fixed text and plan ids only. */
export function readsCodeTextSentence(checkName: string, claimIds: readonly string[], file: string): string {
  const shown = claimIds.slice(0, 3).join(", ");
  return `check ${checkName}: reads the text of the code file ${file.slice(0, 80)}, which does not show what the code does; prove claim ${shown} by running it (a test run with the project's test runner on the test file, or a call to the thing), and keep a text check for a document, a comment, a constant or a Not changing line`;
}
