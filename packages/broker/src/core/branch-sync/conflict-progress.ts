// PR-SYNC-3: when Rovara stops fixing a conflict. The rule is "no progress", not a count of rounds (owner decisions 2026-11-30, design review "Limits"):
// - the same files conflicted a third time with no person's touch in between (a lockfile, a generated file or a routes index is often this: Rovara fixing it again would be the same paid round);
// - Rovara's fix of one conflict failed the project's checks twice (a person's Retry between the two does not make the second failure the first: they chose to try again, and it failed again).
// A person's own push is never rewritten and is never merged into (branch-sync.ts `begin`: only the head Rovara recorded), so an overwritten fix needs no third detector here. The count of conflict rounds
// (`CONFLICT_ROUNDS_MAX`, 6) stays only as a hidden backstop that is logged as a bug.
// The history is `conflictRuns` on the task's tracking row (free-form like `branchNotes` and `humanAt`: no item or workflow schema change; an older release ignores it), one entry per conflict round begun, per pull
// request, the last few. An ACTIVE touch (`activeAt`: comment, review, push, Merge press, Update now, a conflict go-ahead; opening the task page does not count) starts the count again: runs from before it are not read.
import { CONFLICT_ROUNDS_BACKSTOP, change, when, type DocumentStore, type JsonValue } from "@agentx/contracts";
import { recoveryRowKey } from "../merge/store.js";
import { cleanFileName } from "./branch-note.js";

type Store = Pick<DocumentStore, "get" | "update">;

/** The runs the row keeps (older ones are dropped first). */
export const CONFLICT_RUNS_MAX = 12;
/** The file names a run keeps for comparing (sorted; the count of all of them is kept beside). */
export const CONFLICT_RUN_FILES_MAX = 8;
/** A third conflict in the same files stops: this many earlier runs in the same files. */
export const CONFLICT_SAME_FILES_EARLIER_MAX = 2;
/** The second failed check of a fix stops. */
export const CONFLICT_FAILED_CHECKS_MAX = 2;

export interface ConflictRun {
  repositoryId: string;
  number: number;
  /** The pull request head that conflicted. */
  head: string;
  /** The conflicting files by name, cleaned and sorted, at most `CONFLICT_RUN_FILES_MAX`. */
  files: string[];
  /** How many files conflicted in all. */
  fileCount: number;
  /** When the round began (ms). */
  at: number;
  /** How many times Rovara's fix of this round failed the project's checks. */
  failed: number;
}

export type ConflictStop = { why: "same_files"; files: string[] } | { why: "checks" };

/** The names a run keeps for a list of conflicting paths: cleaned, de-duplicated, sorted. */
export function runFilesOf(paths: readonly string[]): { files: string[]; fileCount: number } {
  const names = [...new Set(paths.map(cleanFileName).filter((name) => name !== ""))].sort();
  return { files: names.slice(0, CONFLICT_RUN_FILES_MAX), fileCount: Math.max(names.length, 1) };
}

const sameFiles = (left: { files: readonly string[]; fileCount: number }, right: { files: readonly string[]; fileCount: number }): boolean =>
  left.files.length > 0 && left.fileCount === right.fileCount && left.files.length === right.files.length && left.files.every((name, index) => name === right.files[index]);

/** The runs of one pull request since a person last touched the task ACTIVELY (none read when no active touch is known: all of them count). */
export function runsSinceTouch(runs: readonly ConflictRun[], pullRequest: { repositoryId: string; number: number }, activeAt: number | undefined): ConflictRun[] {
  return runs.filter((run) => run.repositoryId === pullRequest.repositoryId && run.number === pullRequest.number && (activeAt === undefined || run.at > activeAt));
}

/** A conflict that is the third in the same files (the two earlier runs, since the last touch, had exactly these files): the stop, or undefined to go on. `paths` are the files the merge just reported. */
export function repeatedConflictStop(since: readonly ConflictRun[], paths: readonly string[]): ConflictStop | undefined {
  const now = runFilesOf(paths);
  return since.filter((run) => sameFiles(run, now)).length >= CONFLICT_SAME_FILES_EARLIER_MAX ? { why: "same_files", files: now.files } : undefined;
}

/** Rovara's fix of this round failed the project's checks twice. A later round starts its own count. */
export function failedChecksStop(run: Pick<ConflictRun, "failed">): ConflictStop | undefined {
  return run.failed >= CONFLICT_FAILED_CHECKS_MAX ? { why: "checks" } : undefined;
}

// ---- the row

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

function parseRun(entry: unknown): ConflictRun | undefined {
  if (entry === null || typeof entry !== "object") return undefined;
  const run = entry as Record<string, unknown>;
  const [at, failed, fileCount, number] = [count(run["at"]), count(run["failed"]), count(run["fileCount"]), count(run["number"])];
  if (typeof run["repositoryId"] !== "string" || typeof run["head"] !== "string" || at === undefined || failed === undefined || fileCount === undefined || number === undefined || !Array.isArray(run["files"])) return undefined;
  const files = run["files"].filter((name): name is string => typeof name === "string").slice(0, CONFLICT_RUN_FILES_MAX).map(cleanFileName).filter((name) => name !== "");
  return { repositoryId: run["repositoryId"], number, head: run["head"], files, fileCount, at, failed };
}

/** The runs a row holds, as far as they read (anything else is left out). */
export function parseConflictRuns(value: unknown): ConflictRun[] {
  return Array.isArray(value) ? value.slice(-CONFLICT_RUNS_MAX).flatMap((entry) => parseRun(entry) ?? []) : [];
}

/** The task's runs and its last ACTIVE touch by a person (ms), read from the tracking row; none when the row is not there or a read fails. */
export async function readConflictHistory(store: Pick<DocumentStore, "get">, taskId: string): Promise<{ runs: ConflictRun[]; activeAt: number | undefined; /** The row could not be read (or is not there): the caller stops, it does not read this as "no rounds so far". */ unreadable: boolean }> {
  try {
    const row = await store.get(recoveryRowKey(taskId));
    if (row === undefined || row["kind"] !== "tracking") return { runs: [], activeAt: undefined, unreadable: true };
    return { runs: parseConflictRuns(row["conflictRuns"]), activeAt: typeof row["activeAt"] === "number" ? row["activeAt"] : undefined, unreadable: false };
  } catch {
    return { runs: [], activeAt: undefined, unreadable: true };
  }
}

/** Changes the runs under the row's revision; a write that lost its race is tried once more. Returns the runs kept, or undefined when nothing could be written. Best effort. */
async function changeRuns(store: Store, taskId: string, next: (runs: ConflictRun[]) => ConflictRun[] | undefined): Promise<ConflictRun[] | undefined> {
  const key = recoveryRowKey(taskId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const row = await store.get(key);
      if (row === undefined || row["kind"] !== "tracking") return undefined;
      const wanted = next(parseConflictRuns(row["conflictRuns"]));
      if (wanted === undefined) return undefined;
      const revision = typeof row["conflictRunsRev"] === "number" ? row["conflictRunsRev"] : undefined;
      const kept = wanted.slice(-CONFLICT_RUNS_MAX);
      const result = await store.update({
        key, ops: [change.set("conflictRuns", JSON.parse(JSON.stringify(kept)) as JsonValue), change.set("conflictRunsRev", (revision ?? 0) + 1)],
        condition: when.and(when.present(), when.eq("kind", "tracking"), revision === undefined ? when.notExists("conflictRunsRev") : when.eq("conflictRunsRev", revision)),
      });
      if (result.applied) return kept;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** A conflict round begins for this head: one more run. True only when it is kept (a row that is missing or a write that lost its race twice is false: the caller does not start a round nothing counts). */
export async function appendConflictRun(store: Store, taskId: string, input: { repositoryId: string; number: number; head: string; paths: readonly string[]; at: number }): Promise<boolean> {
  const run: ConflictRun = { repositoryId: input.repositoryId, number: input.number, head: input.head, ...runFilesOf(input.paths), at: input.at, failed: 0 };
  return (await changeRuns(store, taskId, (runs) => [...runs, run])) !== undefined;
}

/**
 * A round that was kept but whose commit was refused is taken back out, so the next try (on the task read again) keeps it once, not twice: only the very run `appendConflictRun` made (same pull request, head and
 * time). A run that cannot be taken out stays, which counts toward the stop (fail closed). Best effort.
 */
export async function removeConflictRun(store: Store, taskId: string, input: { repositoryId: string; number: number; head: string; at: number }): Promise<boolean> {
  const same = (run: ConflictRun): boolean => run.repositoryId === input.repositoryId && run.number === input.number && run.head === input.head && run.at === input.at;
  return (await changeRuns(store, taskId, (runs) => { const index = runs.findLastIndex(same); return index < 0 ? undefined : runs.filter((_run, at) => at !== index); })) !== undefined;
}

/**
 * Rovara's fix of the conflict failed the project's checks: the round in flight (the task's latest run: only one fix runs at a time) counts one more failure. Returns that run, or undefined when no run is kept (or the
 * store failed): the caller then leaves the block as it was, for a person's Retry.
 */
export async function noteConflictFixFailed(store: Store, taskId: string): Promise<ConflictRun | undefined> {
  let failed: ConflictRun | undefined;
  const kept = await changeRuns(store, taskId, (runs) => {
    const last = runs.at(-1);
    if (last === undefined) return undefined;
    failed = { ...last, failed: last.failed + 1 };
    return [...runs.slice(0, -1), failed];
  });
  return kept === undefined ? undefined : failed;
}

/** What `planBranchSyncOutcome` is given: this pull request's earlier rounds since a person's active touch, and how many rounds the task has begun, when the merge reported conflicts (else nothing is read). */
export async function conflictRunsFor(store: Pick<DocumentStore, "get">, taskId: string, pullRequest: { repositoryId: string; number: number }, conflicts: readonly string[] | undefined, log?: (event: string, fields: Record<string, unknown>) => void): Promise<{ conflictRuns?: ConflictRun[]; conflictRoundsBegun?: number | "unreadable" }> {
  if (conflicts === undefined) return {};
  const history = await readConflictHistory(store, taskId);
  // The two stops that need no paid round are said in the log (the decider says the same for the same stops before a merge): the backstop is a bug, an unreadable history is a fault to look at.
  if (history.unreadable) log?.("branch_sync.history_unreadable", { taskId, repositoryId: pullRequest.repositoryId, number: pullRequest.number, reason: "conflict_history" });
  else if (history.runs.length >= CONFLICT_ROUNDS_BACKSTOP) log?.("branch_sync.backstop_reached", { bug: true, taskId, repositoryId: pullRequest.repositoryId, number: pullRequest.number, reason: "conflict_rounds" });
  // A history that cannot be read stops the conflict (fail closed): it is never read as "no rounds so far".
  return history.unreadable ? { conflictRoundsBegun: "unreadable" } : { conflictRuns: runsSinceTouch(history.runs, pullRequest, history.activeAt), conflictRoundsBegun: history.runs.length };
}

/** The conflict rounds the task has begun (the last `CONFLICT_RUNS_MAX` are kept, more than the backstop). Throws when the row cannot be read: the decider stops on that (fail closed). */
export async function conflictRoundsBegunBy(store: Pick<DocumentStore, "get">, taskId: string): Promise<number> {
  const row = await store.get(recoveryRowKey(taskId));
  if (row === undefined || row["kind"] !== "tracking") throw new Error("the tracking row is not there");
  return parseConflictRuns(row["conflictRuns"]).length;
}
