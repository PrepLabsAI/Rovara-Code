// PR-SYNC-2: what the status line of a pull request (branch-status.ts) knows beyond the tracking item: how many commits it is behind, whether the base needs it up to date, the hold that stopped an update, and the files a conflict named.
// Kept as `branchNotes` on the task's tracking row (free-form, like `humanAt`: no item or workflow schema change, no digest change, and an older release ignores it). One note per pull request, for ONE head: a note for another head
// is not read. Best effort: a store that fails leaves the line as it was.
import { change, redactText, when, type DocumentStore, type JsonValue } from "@agentx/contracts";
import { recoveryRowKey } from "../merge/store.js";
import type { SyncHold } from "./sync-rules.js";

type Store = Pick<DocumentStore, "get" | "update">;

export const BRANCH_NOTES_MAX = 32;
/** The most conflicting file names a note keeps (the line names a few and counts the rest). */
export const BRANCH_NOTE_FILES_MAX = 5;

const HOLDS: readonly SyncHold[] = ["merge_queue", "idle", "base_failing", "base_action_required", "base_pending", "base_busy", "repository_busy"];

export interface BranchNote {
  repositoryId: string;
  number: number;
  /** The pull request head the note was written for. */
  head: string;
  /** Commits the head is behind its base, when the host said. */
  behindBy?: number | undefined;
  /** Whether the host calls the branch behind because the base requires up-to-date branches. */
  required?: boolean | undefined;
  /** Whether the base dismisses an approval when commits are pushed (true/false when the host said); absent: not known, which the line reads as "may". */
  dismissesStale?: boolean | undefined;
  /** The project's "Keep pull requests up to date" when it is "never" (absent: when needed), for the card's words. */
  keepUpToDate?: "never" | undefined;
  /** Why an update that is due was not started (sync-rules.ts), while that stands. */
  hold?: SyncHold | undefined;
  /** The first conflicting files by name (one line each, cleaned), and how many conflicted in all. */
  files?: string[] | undefined;
  fileCount?: number | undefined;
}

const sameNote = (left: BranchNote | undefined, right: BranchNote): boolean => left !== undefined && JSON.stringify(left) === JSON.stringify(right);

/** A file name from the repository's own tree: one printable line with no markup, no secret shape and nothing that can end a sentence of Rovara's. */
export function cleanFileName(path: string): string {
  return redactText(path.replace(/[\p{Cc}\p{Cf}<>]/gu, " ")).replace(/\s+/gu, " ").trim().slice(0, 120);
}

/** One stored note, as far as it reads (undefined when it is not a note). */
function parseNote(entry: unknown): BranchNote | undefined {
  if (entry === null || typeof entry !== "object") return undefined;
  const note = entry as Record<string, unknown>;
  if (typeof note["repositoryId"] !== "string" || typeof note["number"] !== "number" || typeof note["head"] !== "string") return undefined;
  const files = Array.isArray(note["files"]) ? note["files"].filter((name): name is string => typeof name === "string").slice(0, BRANCH_NOTE_FILES_MAX).map(cleanFileName).filter((name) => name !== "") : [];
  const hold = typeof note["hold"] === "string" && (HOLDS as readonly string[]).includes(note["hold"]) ? note["hold"] as SyncHold : undefined;
  const count = (value: unknown, least: number): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= least ? value : undefined);
  const behindBy = count(note["behindBy"], 0), fileCount = count(note["fileCount"], 1);
  return {
    repositoryId: note["repositoryId"], number: note["number"], head: note["head"],
    ...(behindBy === undefined ? {} : { behindBy }), ...(typeof note["required"] === "boolean" ? { required: note["required"] } : {}), ...(typeof note["dismissesStale"] === "boolean" ? { dismissesStale: note["dismissesStale"] } : {}), ...(note["keepUpToDate"] === "never" ? { keepUpToDate: "never" as const } : {}),
    ...(hold === undefined ? {} : { hold }), ...(files.length === 0 ? {} : { files }), ...(fileCount === undefined ? {} : { fileCount }),
  };
}

/** The notes a row holds, as far as they read (anything else is left out). */
export function parseBranchNotes(value: unknown): BranchNote[] {
  return Array.isArray(value) ? value.slice(0, BRANCH_NOTES_MAX).flatMap((entry) => parseNote(entry) ?? []) : [];
}

/** The task's notes, read from its tracking row; none when the row is not there or a read fails. */
export async function readBranchNotes(store: Pick<DocumentStore, "get">, taskId: string): Promise<BranchNote[]> {
  try {
    const row = await store.get(recoveryRowKey(taskId));
    return row === undefined || row["kind"] !== "tracking" ? [] : parseBranchNotes(row["branchNotes"]);
  } catch {
    return [];
  }
}

/** The note for one pull request at one head (another head's note is not this pull request's now). */
export const noteOf = (notes: readonly BranchNote[], repositoryId: string, number: number, head: string): BranchNote | undefined =>
  notes.find((note) => note.repositoryId === repositoryId && note.number === number && note.head === head);

/** Writes the notes if the row still has the revision they were read at; false when it lost its race. */
async function writeNotes(store: Store, rowKey: ReturnType<typeof recoveryRowKey>, kept: readonly BranchNote[], revision: number | undefined): Promise<boolean> {
  const result = await store.update({
    key: rowKey, ops: [change.set("branchNotes", JSON.parse(JSON.stringify(kept)) as JsonValue), change.set("branchNotesRev", (revision ?? 0) + 1)],
    condition: when.and(when.present(), when.eq("kind", "tracking"), revision === undefined ? when.notExists("branchNotesRev") : when.eq("branchNotesRev", revision)),
  });
  return result.applied;
}

/** The notes a change leaves (and the revision they were read at), or undefined when the note did not change. A pull request keeps one note: the note of an older head is replaced by the new one. */
function changedNotes(row: Record<string, unknown>, key: { repositoryId: string; number: number; head: string }, next: (prior: BranchNote | undefined) => BranchNote | undefined): { kept: BranchNote[]; revision: number | undefined } | undefined {
  const notes = parseBranchNotes(row["branchNotes"]);
  const prior = noteOf(notes, key.repositoryId, key.number, key.head);
  const wanted = next(prior);
  if (wanted === undefined ? prior === undefined : sameNote(prior, wanted)) return undefined;
  const others = notes.filter((note) => !(note.repositoryId === key.repositoryId && note.number === key.number));
  return { kept: [...others, ...(wanted === undefined ? [] : [wanted])].slice(-BRANCH_NOTES_MAX), revision: typeof row["branchNotesRev"] === "number" ? row["branchNotesRev"] : undefined };
}

/**
 * Changes one pull request's note: `next` is given the note the row holds for this head now (undefined when none) and returns the note to keep, or undefined to drop it. Nothing is written when the note did not change. A write that
 * lost its race is tried once more. Best effort.
 */
export async function updateBranchNote(
  store: Store, taskId: string, key: { repositoryId: string; number: number; head: string }, next: (prior: BranchNote | undefined) => BranchNote | undefined,
): Promise<void> {
  const rowKey = recoveryRowKey(taskId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const row = await store.get(rowKey);
      const changed = row === undefined || row["kind"] !== "tracking" ? undefined : changedNotes(row, key, next);
      if (changed === undefined || (await writeNotes(store, rowKey, changed.kept, changed.revision))) return;
    } catch {
      return;
    }
  }
}

/** Records the conflicting files a merge of the base left (the first few by name, and how many), for the head that conflicted. */
export async function noteConflictFiles(store: Store, taskId: string, input: { repositoryId: string; number: number; head: string; paths: readonly string[] }): Promise<void> {
  const files = input.paths.slice(0, BRANCH_NOTE_FILES_MAX).map(cleanFileName).filter((name) => name !== "");
  if (files.length === 0) return;
  await updateBranchNote(store, taskId, input, (prior) => ({ ...(prior ?? { repositoryId: input.repositoryId, number: input.number, head: input.head }), files, fileCount: input.paths.length }));
}
