// G1204-100, G1204-109: whether a change has no runtime behaviour to run: it only changes documents (README, CHANGELOG, docs pages in plain prose). For such a change a passing check that reads the file IS the proof of a
// requirement about the file's text; the Proof table (proof-table.ts) then calls the requirement proven instead of "not tested". Anything with code, configuration, a dependency, a CI file or a script keeps the strict rule.
//
// Two sources, and neither can be forged by the worker: the change tier the workflow recorded from the code host's diff (its kinds are all `docs`, or `docs` plus `install_link`, the kind a document gets when it changes a
// command or a link), and the list of changed files the code host gave (complete, and every path a plain document on the docs route). A tier that is only an ESTIMATE (a forecast from the files the plan names, made before any
// code existed) is never read: it says what the plan hoped to change, not what changed. The list sees paths only (a symlink, an executable mode, a document that executes or includes something are the diff tier's to see), so
// the diff tier must ALWAYS say documents only (a missing or unknown tier is the strict rule), and a known list must say so too. Proof by reading also needs the list (proof-table.ts): it names the documents a check must read.
import { builtinFileCheckOf } from "@agentx/contracts";
import { isDocsPath } from "../decisions/change-tier.js";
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

/**
 * The changed documents a requirement is about: those whose path, or whose file name, the requirement's words contain (case-insensitive, whole names only: "NOTREADME.md" is not "README.md"). A requirement that names none
 * names no document, and nothing proves it by reading (fail closed). `texts` are the requirement's own words and those of the requirements above it (a part of a text requirement is about what its parent names).
 */
export function documentsNamedBy(texts: readonly string[], documents: readonly string[]): string[] {
  const haystack = texts.join("\n");
  return documents.filter((document) => {
    const path = normalPath(document);
    const name = path.slice(path.lastIndexOf("/") + 1);
    return [path, name].some((candidate) => candidate.length > 0 && new RegExp(`(?<![\\w.-])${escapeRegExp(candidate)}(?![\\w-]|\\.\\w)`, "iu").test(haystack));
  });
}
