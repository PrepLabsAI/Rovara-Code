// CLEAN-PROOF-2: the per-check proof note. A check result that ran with something Rovara could not fully vouch for says so in ONE short fixed-shape line that travels with the result from the worker's check entry, through the
// broker's recorded result and the proof table, to the Proof tab's evidence and checks and the pull request's proof table, beside the verdict (the verdict can still be Proven: the owner chose that, the note is the honesty).
// It follows the signed-in note (`SIGNED_IN_NETWORK_NOTE`, "network limited by allow-list, not blocked"), except that this one is per check. Two kinds, both made here so every surface words them alike:
//   - LIBRARY: a private package could not be fetched and checked against the lockfile's hash, so the copy the check used came from the task's workspace ("libraries from the task's workspace, not verified: <names>");
//   - NOT CLEAN: the round could not run on a clean checkout with trusted dependencies ("not run on a clean copy of the code: <why>").
// Pure, browser-safe. Names are package names only (cut short and redacted); a note never holds output text, a path or a value.
import { z } from "zod";
import { redactText } from "./redaction.js";
import { inertEvidenceText } from "./evidence-inert.js";

export const PROOF_NOTE_MAX = 160;
export const LIBRARY_NOTE_PREFIX = "libraries from the task's workspace, not verified: ";
export const NOT_CLEAN_NOTE_PREFIX = "not run on a clean copy of the code: ";
/** The room the package names get inside a library note: names beyond it are counted ("+2 more"), never listed. */
export const LIBRARY_NOTE_NAMES_MAX = 60;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}$/u;

/** One note: a short line with no control character. Optional on every record that carries it (an older worker or broker sends none). */
export const ProofNoteSchema = z.string().trim().min(1).max(PROOF_NOTE_MAX).regex(/^[^\p{Cc}\p{Cf}]*$/u);

/** The note for a result that used private packages copied from the workspace. Names that are not plain package names are dropped (never echoed), the list is cut to `LIBRARY_NOTE_NAMES_MAX` characters and the rest counted. */
export function libraryNoteOf(names: readonly string[]): string {
  const plain = [...new Set(names.filter((name) => PACKAGE_NAME.test(name) && redactText(name) === name))].sort();
  const shown: string[] = [];
  let length = 0;
  for (const name of plain) {
    const next = length + (shown.length === 0 ? 0 : 2) + name.length;
    if (next > LIBRARY_NOTE_NAMES_MAX && shown.length > 0) break;
    shown.push(name.length > LIBRARY_NOTE_NAMES_MAX ? `${name.slice(0, LIBRARY_NOTE_NAMES_MAX - 1)}…` : name);
    length = next;
  }
  const more = plain.length - shown.length;
  const list = shown.length === 0 ? "some packages" : `${shown.join(", ")}${more > 0 ? ` +${String(more)} more` : ""}`;
  return `${LIBRARY_NOTE_PREFIX}${list}`;
}

/** The note for a result that did not run on a clean copy: the reason is one of Rovara's own fixed sentences, redacted and cut. */
export function notCleanNoteOf(reason: string): string {
  const one = redactText(reason).replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim().replace(/[.;]+$/u, "");
  return `${NOT_CLEAN_NOTE_PREFIX}${one}`.slice(0, PROOF_NOTE_MAX);
}

/** Two notes of one result as one (a result can carry both kinds). Never longer than the limit; the first wins the room. */
export function joinProofNotes(first: string | undefined, second: string | undefined): string | undefined {
  if (first === undefined) return second;
  if (second === undefined || first === second) return first;
  return `${first}; ${second}`.slice(0, PROOF_NOTE_MAX);
}

/** A label with its note beside it, within `max` characters: the label gives way first (cut with an ellipsis), never the note. Without a note, the label as it is (cut to `max`). */
export function withProofNote(label: string, note: string | undefined, max: number): string {
  const points = (text: string): string[] => Array.from(text);
  if (note === undefined) return points(label).length <= max ? label : `${points(label).slice(0, max - 1).join("")}…`;
  const room = max - points(note).length - 3;
  if (room < 12) return note.slice(0, max);
  const cutLabel = points(label).length <= room ? label : `${points(label).slice(0, room - 1).join("")}…`;
  return `${cutLabel} (${note})`;
}

/**
 * The proof notes of a task's results as one inert line for a summary that names no single check (a chat or Linear message, the pull request's opening line), or undefined when no result that ran carries one. A summary that says "the checks
 * passed" must never read cleaner than the record: this line goes beside it.
 */
export function proofNotesSummaryOf(results: readonly { status?: string | undefined; proofNote?: string | undefined }[]): string | undefined {
  const notes = [...new Set(results.flatMap((result) => (result.proofNote !== undefined && (result.status === "PASS" || result.status === "FAILED") ? [result.proofNote] : [])))];
  if (notes.length === 0) return undefined;
  return inertEvidenceText(notes.reduce<string | undefined>((joined, note) => joinProofNotes(joined, note), undefined)!, PROOF_NOTE_MAX);
}
