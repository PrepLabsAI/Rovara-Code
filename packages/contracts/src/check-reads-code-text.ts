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
/**
 * Proven-rate fix N2: the same turn after a document part (a README, a section, a note, a bullet, a line, a paragraph, a heading): "a note saying the tests were run", "a section explaining the tests that are known to fail", "the
 * section says the two tests fail on purpose". `that are known|documented|expected...` after such a noun cuts the same way.
 */
const DOCUMENT_PART_SAYS = /\b(?:readmes?|sections?|notes?|bullets?|lines?|paragraphs?|headings?)\b[\s\S]{0,80}?\b(?:says?|saying|states?|stating|explains?|explaining|mentions?|mentioning|notes?|describes?|describing|warns?|tells?|that\s+are\s+(?:known|documented|expected|currently|intentionally|listed|skipped|marked|supported|deprecated))\b/iu;
/** Words that name a document (not a part of a page): only beside one is a section, a note or a heading surely a part of a document's text. */
const NAMES_DOCUMENT = /\b(?:readme|contributing|changelog|docs|documentation|guide|markdown|wiki)\b|\.(?:md|mdx|rst|txt|adoc)\b/iu;
/**
 * Review 1214 (N2): a page has sections, headings, notes and lines too ("the page heading says Upload failed when the upload fails", "the summary line states how many files failed after each run"). With no document named, the cut
 * at a document part holds only when the words after it carry no condition and no actor: a condition or a person there says what the code does, so the whole sentence is read.
 */
const CONDITION_OR_ACTOR = /\b(?:when|whenever|if|unless|after|before|once|while|until|users?|customers?|visitors?|people|person)\b/iu;
/** The words a requirement's subject ends with: up to the end of a comment's or a document part's "says", else all of them. */
function subjectOf(outsideQuotes: string): string {
  const says = COMMENT_SAYS.exec(outsideQuotes);
  if (says !== null) return outsideQuotes.slice(0, says.index + says[0].length);
  const part = DOCUMENT_PART_SAYS.exec(outsideQuotes);
  if (part === null) return outsideQuotes;
  const cut = part.index + part[0].length;
  return NAMES_DOCUMENT.test(outsideQuotes) || !CONDITION_OR_ACTOR.test(outsideQuotes.slice(cut)) ? outsideQuotes.slice(0, cut) : outsideQuotes;
}
/** Files whose text is markup or a template with logic in it: reading them shows no more of what they do than reading a script. */
const TEMPLATE_FILE = /\.(?:vue|svelte|html?|astro|erb|ejs|hbs|php)$/iu;
/** A path that is a code file (or a template) a check might read. */
const isCodeFile = (path: string): boolean => isMutationCodePath(path) || TEMPLATE_FILE.test(path);
/** Words that make a requirement about what the code does, not only about the text of a file (read outside quoted text). */
const BEHAVIOUR_WORD_LIST = "users?|customers?|visitors?|can|cannot|returns?|returned|responds?|calls?|called|invoked?|invokes|triggered|fired|sent|emitted|throws?|raises?|renders?|displays?|shows?|clicks?|requests?|endpoints?|api|routes?|when|whenever|if|unless|after|fails?|errors?|posts?|submits?|saves?|stores?|creates?|deletes?|updates?|sends?|runs?|executes?";
/**
 * More words that say what a program does ("the README command works", "the service rejects a fourth attempt"). Read only where a file read would PROVE the row (`requirementIsAboutFileText`), with file paths taken out first: in the
 * shared list they would make a row about a comment ("the docstring lists the formats it accepts") an implementation detail that no longer decides its parent.
 */
const MORE_BEHAVIOUR_WORDS = /\b(?:works?|working|serves?|serving|prints?|printing|outputs?|rejects?|rejected|limits?|limited|accepts?|redirects?|allows?|validates?|locks?|locked)\b/iu;
const BEHAVIOUR_WORDS = new RegExp(`\\b(?:${BEHAVIOUR_WORD_LIST})\\b`, "iu");
/**
 * OP-RULES 1227 (owner B, H3): the behaviour words that only NAME something (an audience: a user, a customer, a visitor; a thing a document lists: an endpoint, an API, a route). Every other word of the list says an action (can, returns,
 * shows, clicks, when, fails, runs ...).
 */
const NAMING_WORDS = new Set(["users?", "customers?", "visitors?", "endpoints?", "api", "routes?"]);
const ACTION_WORDS = new RegExp(`\\b(?:${BEHAVIOUR_WORD_LIST.split("|").filter((word) => !NAMING_WORDS.has(word)).join("|")})\\b`, "iu");
/** Words that say the requirement is about a document's text (the README, a section, the text it says): only then is "pull requests" the name of a thing the document talks about. */
const DOCUMENT_WORDS = /\b(?:readme|contributing|changelog|docs?|documentation|guide|text|wording|section|heading|paragraph|sentence|markdown)\b|\.(?:md|mdx|rst|txt|adoc)\b/iu;
/**
 * Beta 1211 (README "## Contributing" task): phrases that hold a behaviour word but say nothing of behaviour. "Pull requests" (and merge, feature or change requests) is the name of a thing a document talks about, never a request a
 * program makes; "after the Tests section" (before, below, above a heading, line, paragraph...) is where text sits in a document, never a "when". They are read as plain words before the behaviour words are looked for, so
 * "README welcomes pull requests" and "the heading goes after the Tests section" are about the document's text, while "users can open pull requests" and "after sign-in the page shows a banner" still are behaviour.
 */
// Review 1211: "pull requests" is read as plain words only beside words about a document ("the webhook handles pull requests" stays behaviour), and the words between "after" and "section" may not themselves be behaviour words
// ("cleared after a user saves the profile section" stays behaviour).
const PULL_REQUEST_PHRASE = /\b(?:pull|merge|feature|change)[\s-]+requests?\b/giu;
const POSITION_PHRASE = new RegExp(`\\b(?:after|before|below|above|under)\\s+(?:(?:the|a|an|its|this|that|existing|current)\\s+)?(?:(?!(?:${BEHAVIOUR_WORD_LIST})\\b)[\\p{L}\\p{N}#_.-]+\\s+){0,4}?(?:sections?|headings?|headers?|lines?|paragraphs?|titles?|lists?|tables?|blocks?|entries|entry|items?|bullets?|sentences?)\\b`, "giu");
/**
 * Proven-rate fix N2 (D1, "bullets for new users"): beside words about a document, "for new users" says who the text is written for, never that a user does something. "users can sign in" and "shows a banner for users" still read
 * as behaviour (their other behaviour words stay).
 */
// Review 1214: only beside a named document (README, docs, a .md file): "the section for signed-in users lists their orders" is a page, and its users stay behaviour.
const AUDIENCE_PHRASE = new RegExp(`\\b(?:for|aimed\\s+at)\\s+(?:(?!(?:${BEHAVIOUR_WORD_LIST})\\b)[\\p{L}-]+\\s+){0,2}?(?:users?|customers?|visitors?|readers?)\\b`, "giu");
/** Whether words (read outside quoted text) say what code or a person DOES: a behaviour word that is not one of the phrases above. */
const plainWordsOf = (words: string): string => {
  const documentWords = DOCUMENT_WORDS.test(words) ? words.replace(PULL_REQUEST_PHRASE, " ") : words;
  return (NAMES_DOCUMENT.test(words) ? documentWords.replace(AUDIENCE_PHRASE, " ") : documentWords).replace(POSITION_PHRASE, " ");
};
const saysBehaviour = (words: string): boolean => BEHAVIOUR_WORDS.test(plainWordsOf(words));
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
  const subject = subjectOf(outsideQuotes);
  if (saysBehaviour(subject)) return [];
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

/**
 * Whether a requirement is about the TEXT of a document or file and not about what code does or what a person can do: the only kind of requirement that reading a file's contents may prove ("Proven: file contents read", the weakest
 * way a requirement is proven). The words outside quoted text decide, with the same behaviour words `textRequirementFiles` uses: "users can sign in" and "the page loads in two seconds" are behaviour and are not proven by reading a file.
 */
export function requirementIsAboutFileText(text: string): boolean {
  const outsideQuotes = text.replace(/(['"`])[^'"`]*\1/gu, " ");
  const subject = subjectOf(outsideQuotes);
  return !saysBehaviour(subject) && !MORE_BEHAVIOUR_WORDS.test(plainWordsOf(subject).replace(/\S+\.\w+/gu, " "));
}

/** The document itself is the SUBJECT and it HOLDS text: "README.md gains a section ...", "The README lists ...", "docs/limits.md names ...". A document only mentioned later in the sentence ("..., as described in docs/limits.md") is not. */
const DOCUMENT_HOLDS = /^\s*(?:the\s+|a\s+)?(?:(?:[\w.-]+\/)*[\w.-]+\.(?:md|mdx|rst|txt|adoc)|readme|contributing|changelog)\s+(?:file\s+)?(?:has|gains|holds|contains|includes|lists|names|says|answers)\b/iu;

/**
 * OP-RULES 1227 (owner B, H3): whether a requirement that a row's independent text review CONFIRMED as file text and passed may be read as about text although the words' list (`requirementIsAboutFileText`) finds a behaviour word in it.
 * Only when a document is the SUBJECT and holds text (`DOCUMENT_HOLDS`) AND every behaviour word the sentence holds merely names something (a user, a customer, an endpoint, a route: "README.md gains a section answering three
 * new-user questions"). An action word (can, returns, shows, clicks, when, runs ...) keeps the words' reading, and so does a requirement whose subject is not a document, or that only mentions one, or that goes on after a semicolon. A bare "the guide" or "the wiki" is not a document here: it may be a page of the product. The review can still be wrong
 * about a requirement it is shown: this narrows what its word may lift, it does not make the review infallible. The caller uses it beside `requirementIsAboutFileText`, and only for a row whose review confirmed and passed.
 */
export function requirementIsAboutFileTextBeyondNames(text: string): boolean {
  const subject = subjectOf(text.replace(/(['"`])[^'"`]*\1/gu, " "));
  return DOCUMENT_HOLDS.test(subject) && !subject.includes(";") && !ACTION_WORDS.test(plainWordsOf(subject));
}

/** Words that say a file HOLDS, ENDS WITH or LACKS some text, or that a line is added to it: the shape of a requirement the built-in file check proves. */
const FILE_TEXT_CLAIM = /\b(?:ends?\s+with|ending\s+with|(?:does\s+not|doesn't|must\s+not|never)\s+(?:contain|include|have|hold)|contains?|includes?|holds?|has\s+(?:the\s+|a\s+)?(?:line|text|sentence)|appends?|appended|(?:last|final|closing)\s+line|(?:add|adds|added)\s+(?:the\s+|a\s+|one\s+)?(?:new\s+)?(?:line|sentence|text))\b/iu;

/** Words that say the text is what code PRODUCES or READS (a script writes a file, a parser reads one, a command prints a table): a requirement about what code does, proved by running it, never sent back for a script. */
const PRODUCED_TEXT_WORDS = /\b(?:running|ran|produces?|produced|generates?|generated|writes?|written|outputs?|prints?|printed|reads?|parses?|parsed|emits?|emitted|compiles?|compiled|migrations?)\b/iu;

/**
 * The files a requirement names when it is about the text of a file that is not code: a document or a config file "ends with the line ...", "contains ...", "does not contain ...", a line "appended to the end of README.md". The
 * built-in file check (`file-ends-with`, `file-contains`, `file-not-contains`) is the proof of such a requirement, so the plan check sends back a plan that proves one with a script (owner, 2026-12-08). Empty for a requirement about
 * behaviour (a user, a return value, a "when"), for one that names no file, and for one that names only code files (what code does is proved by running it; a comment or a constant has `textRequirementFiles`).
 */
export function fileTextRequirementFiles(text: string): string[] {
  const outsideQuotes = text.replace(/(['"`])[^'"`]*\1/gu, " ");
  if (!FILE_TEXT_CLAIM.test(outsideQuotes) || saysBehaviour(outsideQuotes) || PRODUCED_TEXT_WORDS.test(outsideQuotes)) return [];
  return [...new Set([...text.matchAll(NAMED_FILE)].map((match) => match[1]!.replace(/^\.\//u, "")).filter((file) => !/^\d/u.test(file) && !isCodeFile(file)))];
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
