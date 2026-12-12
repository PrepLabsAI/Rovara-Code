// G1204-100, G1204-109: whether a change has no runtime behaviour to run: it only changes documents (README, CHANGELOG, docs pages in plain prose). For such a change a passing check that reads the file IS the proof of a
// requirement about the file's text; the Proof table (proof-table.ts) then calls the requirement proven instead of "not tested". Anything with code, configuration, a dependency, a CI file or a script keeps the strict rule.
//
// Two sources, and neither can be forged by the worker: the change tier the workflow recorded from the code host's diff (its kinds are all `docs`, or `docs` plus `install_link`, the kind a document gets when it changes a
// command or a link), and the list of changed files the code host gave (complete, and every path a plain document on the docs route). A tier that is only an ESTIMATE (a forecast from the files the plan names, made before any
// code existed) is never read: it says what the plan hoped to change, not what changed. The list sees paths only (a symlink, an executable mode, a document that executes or includes something are the diff tier's to see), so
// the diff tier must ALWAYS say documents only (a missing or unknown tier is the strict rule), and a known list must say so too. Proof by reading also needs the list (proof-table.ts): it names the documents a check must read.
import { builtinFileCheckOf } from "@agentx/contracts";
import { isDocsPath } from "../decisions/change-tier.js";
import { docStemOf } from "../decisions/sensitive-list.js";
import type { ChangedFilesRead } from "./pull-request-body.js";

/** The tier kinds a documentation-only change may carry. `install_link` is a document that changes a command or a link; a script (an install script) always adds `code_config` beside it, which is not here. */
const DOCUMENT_KINDS: ReadonlySet<string> = new Set(["docs", "install_link"]);

/**
 * 2.8: the one definition of "documents only" by kinds: at least one `docs`, and nothing but documents (a document with a link or a command in it, `install_link`, is still a document). The plan step (a forecast from the
 * files the plan names) and the proof step (the diff) both ask this, so a README with a link is "documents only" at both ends and never "docs only" at one and "not tested" at the other.
 */
export const kindsAreDocuments = (kinds: readonly string[]): boolean => kinds.includes("docs") && kinds.every((kind) => DOCUMENT_KINDS.has(kind));

/** The part of a workflow this reads: the recorded tier (`source` says whether it came from a forecast, the code host's diff or the merge result). */
type TieredWorkflow = { flow?: { tier?: { kinds: readonly string[]; source?: string | undefined; level?: string | undefined; reasons?: ReadonlyArray<{ code: string }> | undefined } | undefined } | undefined };

/** The tier read from the host's diff (or the merge); an estimate is only a forecast and is no tier here. */
const diffTierOf = (workflow: TieredWorkflow): { kinds: readonly string[]; level?: string | undefined; reasons?: ReadonlyArray<{ code: string }> | undefined } | undefined => {
  const tier = workflow.flow?.tier;
  return tier !== undefined && tier.kinds.length > 0 && (tier.source === "diff" || tier.source === "merge") ? tier : undefined;
};

/**
 * The only reason a document may be off the plain-prose route and still be a document here: a line that is not plain prose (a command in a code fence or a code span, a sentence that reads as a command line). Rovara never
 * runs or builds a document, so what a fence says can make no text requirement about the document false to prove by reading it. Every other reason (code that runs, an include, an unread file, a docs site build, a credential,
 * text written for the reviewer) keeps the document off this route.
 */
const NOT_PLAIN_ONLY: ReadonlySet<string> = new Set(["docs_not_plain"]);
/** The most reasons a tier keeps: a tier at the cap may have dropped one, so it is never read as having only the reasons it lists. */
const TIER_REASONS_MAX = 50;

/**
 * Whether the workflow's tier, read from the diff, says the change is documents only. A risky tier is not documents only: a document whose text could not be read, or that holds a credential or text written for the reviewer, is no plain document.
 * A document with commands in code fences (`docs_not_plain`, which adds `code_config` beside `docs`) counts when the host's complete list says every changed file is a plain document path (an instruction file, a script or a
 * configuration file is not) and that is the tier's only reason.
 */
function tierSaysContentOnly(workflow: TieredWorkflow, listSaysDocuments: boolean): boolean {
  const tier = diffTierOf(workflow);
  if (tier === undefined || tier.level === "risky") return false;
  if (kindsAreDocuments(tier.kinds)) return true;
  const reasons = tier.reasons ?? [];
  return listSaysDocuments && tier.kinds.every((kind) => DOCUMENT_KINDS.has(kind) || kind === "code_config") && reasons.length > 0 && reasons.length < TIER_REASONS_MAX && reasons.every((reason) => NOT_PLAIN_ONLY.has(reason.code));
}

/** The most files a kept list holds (`VERIFIED_FILES_KEPT_MAX` in build-step/changed-files.ts): a list that long may have been cut, so it is never read as whole. */
export const CHANGED_FILES_LIST_MAX = 200;

/** Whether the host's complete list of changed files holds only plain documents (a rename counts both names). */
function filesSayContentOnly(read: ChangedFilesRead | undefined): boolean {
  if (read === undefined || !read.complete || read.files.length === 0 || read.files.length >= CHANGED_FILES_LIST_MAX) return false;
  return read.files.every((file) => isDocsPath(file.path) && (file.renamedFrom === undefined || isDocsPath(file.renamedFrom)));
}

/** No runtime behaviour in the change: documents only. The tier read from the diff must say so (no diff tier: no), and the host's complete file list, when known, must say so too (neither can be overruled upward). */
export function isContentOnlyChange(workflow: TieredWorkflow, changedFiles?: ChangedFilesRead): boolean {
  if (!tierSaysContentOnly(workflow, filesSayContentOnly(changedFiles))) return false;
  const listKnown = changedFiles !== undefined && changedFiles.complete && changedFiles.files.length > 0;
  return !listKnown || filesSayContentOnly(changedFiles);
}

/**
 * Beta 1211: whether the documents-only answer is still waiting on the code host. The change is forecast as documents only (the plan's files, before any push) or its diff tier would say so with the host's list, but the host's
 * list of changed files has not been read yet. Until it is, every requirement would read "not tested" (the strict rule) and then turn proven once the list is in: a count shown now would change under a person's eyes, so none is shown.
 */
export function contentOnlyAwaitsFileList(workflow: TieredWorkflow, changedFiles?: ChangedFilesRead): boolean {
  if (changedFiles !== undefined) return false;
  const tier = workflow.flow?.tier;
  if (tier === undefined) return false;
  return diffTierOf(workflow) === undefined ? tier.source === "estimate" && kindsAreDocuments(tier.kinds) : tierSaysContentOnly(workflow, true);
}

/** What the proof table is told of a change: whether it is documents only and, with the host's list, which documents (a check must read one of them to prove the change's text). */
export function contentProofOf(workflow: TieredWorkflow, changedFiles?: ChangedFilesRead): { docsOnly: boolean; changedDocuments?: readonly string[] } {
  const docsOnly = isContentOnlyChange(workflow, changedFiles);
  return docsOnly && changedFiles !== undefined && filesSayContentOnly(changedFiles) ? { docsOnly, changedDocuments: changedFiles.files.map((file) => file.path) } : { docsOnly };
}

const normalPath = (path: string): string => path.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");

/**
 * Whether a check names one of the changed documents (or a folder holding one): a built-in file check by its file; any other command by an argument that is the document's path, its path under the check's folder, or a
 * folder above it. A check that reads only other files proves nothing about the change's own text, whatever it says of them.
 */
export function commandNamesDocument(command: { executable: string; args: readonly string[] }, documents: readonly string[]): boolean {
  const builtin = builtinFileCheckOf(command);
  const named = (builtin === undefined ? command.args : [builtin.path]).map(normalPath).filter((arg) => arg.length > 0 && !arg.startsWith("-"));
  return documents.map(normalPath).some((document) => named.some((arg) => arg === document || arg === "." || document.endsWith(`/${arg}`) || arg.endsWith(`/${document}`) || document.startsWith(`${arg}/`)));
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Programs whose first operand is the text searched for, not a file (unless `-e`/`-f` gives it). */
const SEARCHERS: ReadonlySet<string> = new Set(["grep", "egrep", "fgrep", "rg", "ag"]);
/** Options whose value is the next argument: a pattern (`-e`, `-f`, `--regexp`, `--file`, a short cluster ending in `e` or `f`) or a count or a glob filter. */
const PATTERN_OPTION = /^(?:-[A-Za-z]*[ef]|--regexp|--file)$/u;
const VALUE_OPTION = /^(?:-[mABCdDgt]|--(?:max-count|after-context|before-context|context|glob|iglob|type))$/u;

/**
 * A command's operands (its words that are not options), with the searched-for text and a git subcommand left out. After `--` every word is an operand; a git command after `--` names only paths. Only a search
 * (`SEARCHERS`, `git grep`) has its option values read (`-e`, `-f`, `-m`...): another program's `-f` (`test -f README.md`) takes no value.
 */
function operandsOf(program: string, args: readonly string[]): string[] {
  const search = SEARCHERS.has(program) || (program === "git" && args.find((arg) => !arg.startsWith("-")) === "grep");
  const operands: string[] = [];
  let explicitPattern = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return program === "git" ? args.slice(index + 1) : searchedFiles(program, [...operands, ...args.slice(index + 1)], explicitPattern);
    if (search && PATTERN_OPTION.test(arg)) { explicitPattern = true; index += 1; } else if (search && VALUE_OPTION.test(arg)) index += 1;
    else if (!arg.startsWith("-")) operands.push(arg);
  }
  return searchedFiles(program, operands, explicitPattern);
}
/** The operands that are files: a git command loses its subcommand (and `git grep` its pattern), a search program its pattern. */
function searchedFiles(program: string, operands: readonly string[], explicitPattern: boolean): string[] {
  const rest = program === "git" ? operands.slice(1) : operands;
  const searches = SEARCHERS.has(program) || (program === "git" && operands[0] === "grep");
  return searches && !explicitPattern ? rest.slice(1) : [...rest];
}

/** A shell-style glob (`*`, `?`) as a pattern for a whole path; `*` also crosses folders (as in a git pathspec), so it reads wider, never narrower. */
const globRegExp = (glob: string): RegExp => new RegExp(`^${glob.split("").map((char) => (char === "*" ? ".*" : char === "?" ? "." : escapeRegExp(char))).join("")}$`, "u");
/** Whether a path argument reaches `document`: the same path, the path under the check's folder, or a glob that matches it (or its path under the check's folder). */
const argReaches = (arg: string, document: string): boolean => {
  if (!/[*?]/u.test(arg)) return arg === document || document.endsWith(`/${arg}`) || arg.endsWith(`/${document}`);
  const pattern = globRegExp(arg);
  return document.split("/").some((_, at, parts) => pattern.test(parts.slice(at).join("/")));
};

/**
 * Whether a check reads one of `documents` BY NAME, so that it can carry a reading proof of a requirement about them: a built-in file check by its file; any other command by an operand that is the document's path (or its path
 * under the check's folder), or a glob that, of all the `changed` documents, matches that one only. A folder (`.`, `docs/`) or a recursive search reads many files: it may pass beside the proof but never carries it. Unlike
 * `commandNamesDocument`, the text a search looks for is never taken as a path, nor is a git pathspec with magic (`:(exclude)README.md`).
 */
export function commandReadsDocument(command: { executable: string; args: readonly string[] }, documents: readonly string[], changed: readonly string[]): boolean {
  const builtin = builtinFileCheckOf(command);
  const program = command.executable.split("/").at(-1) ?? "";
  const files = (builtin === undefined ? operandsOf(program, command.args) : [builtin.path]).map(normalPath).filter((arg) => arg.length > 0 && arg !== "." && !arg.startsWith(":"));
  const all = changed.map(normalPath);
  return documents.map(normalPath).some((document) => files.some((arg) => argReaches(arg, document) && (!/[*?]/u.test(arg) || all.filter((other) => argReaches(arg, other)).length === 1)));
}

/** The name a requirement may call a changed document by as a bare word ("the README gains a line"): its stem, as #2007 reads an instruction file (`docStemOf`), and only when no other changed document has the same stem. */
function bareNamesOf(documents: readonly string[]): Map<string, string> {
  const stems = documents.map((document) => docStemOf(document));
  return new Map(documents.flatMap((document, index) => {
    const stem = stems[index];
    return stem === undefined || stems.filter((other) => other === stem).length > 1 ? [] : [[document, stem] as const];
  }));
}

/**
 * Quoted words ("...", curly quotes, `...`, a 'quoted' phrase, unclosed to the end) are what a document SAYS, never which document a requirement is about: `README.md ends with "see CHANGELOG.md"` names README.md only. A quote
 * that is nothing but a changed document's path, file name or bare name (`` `README.md` gains a line ``) is that document's name and stays.
 */
const QUOTED = /"[^"]*"?|\u201c[^\u201d]*(?:\u201d)?|\u2018[^\u2019]*(?:\u2019)?|`[^`]*`?|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu;
function withoutQuotes(text: string, names: ReadonlySet<string>): string {
  return text.replace(QUOTED, (quote) => {
    const inner = normalPath(quote.replace(/^[`"'\u201c\u2018]+|[`"'\u201d\u2019]+$/gu, "").trim()).toLowerCase();
    return names.has(inner) ? ` ${inner} ` : " ";
  });
}

/** Whether `name` stands in `text` as a whole name: not inside a longer word or file name ("NOTREADME.md", "my-README.md", "README.md.bak", "readmes" are not "README.md" or "readme"). */
const namesWhole = (text: string, name: string): boolean => name.length > 0 && new RegExp(`(?<![\\p{L}\\p{N}_.-])${escapeRegExp(name)}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, "iu").test(text);

/**
 * The changed documents a requirement is about: those whose path, file name or bare name (`bareNamesOf`) the requirement's words contain outside quotes (`withoutQuotes`), case-insensitive, whole names only. A requirement
 * that names none names no document, and nothing proves it by reading (fail closed). `texts` are the requirement's own words, then those of each requirement above it, nearest first: the first that names a document decides,
 * so a part that names its own document is about that document only, and a part that names none is about what its nearest parent names.
 */
export function documentsNamedBy(texts: readonly string[], documents: readonly string[]): string[] {
  const bare = bareNamesOf(documents);
  const namesOf = (document: string): string[] => {
    const path = normalPath(document).toLowerCase();
    return [path, path.slice(path.lastIndexOf("/") + 1), bare.get(document) ?? ""].filter((name) => name.length > 0);
  };
  const allNames = new Set(documents.flatMap(namesOf));
  for (const text of texts) {
    const plain = withoutQuotes(text, allNames);
    const named = documents.filter((document) => namesOf(document).some((name) => namesWhole(plain, name)));
    if (named.length > 0) return named;
  }
  return [];
}
