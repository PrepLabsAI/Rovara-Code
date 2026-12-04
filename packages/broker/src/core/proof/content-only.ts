// G1204-100, G1204-109: whether a change has no runtime behaviour to run: it only changes documents (README, CHANGELOG, docs pages in plain prose). For such a change a passing check that reads the file IS the proof of a
// requirement about the file's text; the Proof table (proof-table.ts) then calls the requirement proven instead of "not tested". Anything with code, configuration, a dependency, a CI file or a script keeps the strict rule.
//
// Two sources, and neither can be forged by the worker: the change tier the workflow recorded (its kinds are all `docs`, or `docs` plus `install_link`, the kind a document gets when it changes a command or a link),
// and the list of changed files the code host gave (complete, and every path a plain document on the docs route). The tier is absent for a Quick task (no tier is recorded when planning is skipped), so the host's list is what
// carries that case; when both are known, both must say documents only. An unread or incomplete list with no tier, or any other kind, says no.
import { isDocsPath } from "../decisions/change-tier.js";
import type { ChangedFilesRead } from "./pull-request-body.js";

/** The tier kinds a documentation-only change may carry. `install_link` is a document that changes a command or a link; a script (an install script) always adds `code_config` beside it, which is not here. */
const DOCUMENT_KINDS: ReadonlySet<string> = new Set(["docs", "install_link"]);

/** Whether the workflow's recorded change tier says the change is documents only. */
function tierSaysContentOnly(workflow: { flow?: { tier?: { kinds: readonly string[] } | undefined } | undefined }): boolean {
  const kinds = workflow.flow?.tier?.kinds ?? [];
  return kinds.includes("docs") && kinds.every((kind) => DOCUMENT_KINDS.has(kind));
}

/** Whether the host's complete list of changed files holds only plain documents (a rename counts both names). */
function filesSayContentOnly(read: ChangedFilesRead | undefined): boolean {
  if (read === undefined || !read.complete || read.files.length === 0) return false;
  return read.files.every((file) => isDocsPath(file.path) && (file.renamedFrom === undefined || isDocsPath(file.renamedFrom)));
}

/** No runtime behaviour in the change: documents only. With the host's complete file list, both it and any recorded tier must say so (neither can be overruled upward); without one, the recorded tier decides. */
export function isContentOnlyChange(workflow: { flow?: { tier?: { kinds: readonly string[] } | undefined } | undefined }, changedFiles?: ChangedFilesRead): boolean {
  const tierKnown = (workflow.flow?.tier?.kinds ?? []).length > 0;
  const listKnown = changedFiles !== undefined && changedFiles.complete && changedFiles.files.length > 0;
  if (listKnown) return filesSayContentOnly(changedFiles) && (!tierKnown || tierSaysContentOnly(workflow));
  return tierSaysContentOnly(workflow);
}
