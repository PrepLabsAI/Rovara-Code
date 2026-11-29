// The repository as a detector sees it: a bounded list of paths and a bounded reader, plus the small pieces every detector shares (where a value came from, the line of a match). Moved from the worker's
// env-detect so the broker's scan and the worker's test-service detectors use ONE reader. Detectors are pure over the reader: they never run a command and never read outside the file list they are given.
import type { CheckKind, ProjectCommand } from "@agentx/contracts";

/** Where a detected value came from: a file and line, or a detector's name. */
export type DetectedSource = { path: string; line: number } | `detector:${string}` | `recipe:${string}@${string}`;

export interface Located<T> { value: T; source: DetectedSource }

export interface DetectedCheck {
  /** Unique within a detection (`unit`, `lint`, `typecheck`, ...). */
  id: string;
  label: string;
  command: ProjectCommand;
  kind: CheckKind;
  reportPath?: string;
  coveragePath?: string;
  sarifPath?: string;
  /** Where the report path and the coverage path came from (a file and line, or the detector's own default); the proposal cites them beside the check. */
  reportSource?: DetectedSource;
  coverageSource?: DetectedSource;
  /** Set only on a check a company recipe made (a path no detector cites): the proposal then cites it beside the check, so no value of a recipe reads as the model's. */
  sarifSource?: DetectedSource;
  selectArgs?: string[];
}

/** The repository as a detector sees it: a bounded list of paths and a bounded reader. */
export interface RepositoryReader {
  /** Repository-relative POSIX paths, files only. */
  paths: readonly string[];
  /** True when the path list was cut at the limit: absence of a file from `paths` then proves nothing. */
  truncated?: boolean;
  /** True once the shared byte budget cut a file (a detector's absence of findings then proves nothing about the files it could not read). */
  budgetExhausted?(): boolean;
  /** The file's text, or undefined when it is missing, binary, unreadable or over the read limits. Never throws. */
  read(path: string): Promise<string | undefined>;
}

export function lineOf(text: string, index: number): number {
  let line = 1;
  for (let at = text.indexOf("\n"); at !== -1 && at < index; at = text.indexOf("\n", at + 1)) line += 1;
  return line;
}

/** The first match's line, or undefined. */
export function findLine(text: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(text);
  return match === null ? undefined : lineOf(text, match.index);
}

/**
 * The blocks of `text` that start with `open` and end at the next `close`, found in one pass. A regular expression `open[\s\S]*?close` rescans to the end of the text from every opener that has no closer, so a file of
 * many openers costs time in proportion to its size squared; this does not. Case sensitive. At most `max` blocks.
 */
export function blocksBetween(text: string, open: string, close: string, max = 5_000): Array<{ index: number; end: number; text: string; inner: string }> {
  const found: Array<{ index: number; end: number; text: string; inner: string }> = [];
  let at = 0;
  while (found.length < max) {
    const start = text.indexOf(open, at);
    if (start < 0) break;
    const stop = text.indexOf(close, start + open.length);
    if (stop < 0) break;
    const end = stop + close.length;
    found.push({ index: start, end, text: text.slice(start, end), inner: text.slice(start + open.length, stop) });
    at = end;
  }
  return found;
}

export const ENV_DETECT_MAX_PATHS = 5_000;
export const ENV_DETECT_MAX_FILE_BYTES = 256 * 1_024;
export const ENV_DETECT_MAX_TOTAL_BYTES = 4 * 1_048_576;

/**
 * A reader over a directory's files given by the caller: paths are cut to the limit, a path outside the list reads as missing, and the byte budget is shared by every detector. `load` returns a file's text (or
 * undefined); it is the caller's, bound to the workspace.
 */
export function boundedReader(paths: readonly string[], load: (path: string) => Promise<string | undefined>): { reader: RepositoryReader; truncated: boolean; bytesRead(): number } {
  const kept = paths.filter((path) => path.length > 0 && path.length <= 512 && !path.startsWith("/") && !path.split("/").includes("..") && !path.includes("\\") && !/[\p{Cc}\p{Cf}]/u.test(path)).slice(0, ENV_DETECT_MAX_PATHS);
  const allowed = new Set(kept);
  let total = 0;
  let exhausted = false;
  const cache = new Map<string, string | undefined>();
  return {
    reader: {
      paths: kept,
      truncated: paths.length > ENV_DETECT_MAX_PATHS,
      budgetExhausted: () => exhausted,
      async read(path) {
        if (!allowed.has(path)) return undefined;
        if (cache.has(path)) return cache.get(path);
        let text: string | undefined;
        try { text = await load(path); } catch { text = undefined; }
        if (text !== undefined && Buffer.byteLength(text) <= ENV_DETECT_MAX_FILE_BYTES && total + Buffer.byteLength(text) > ENV_DETECT_MAX_TOTAL_BYTES) exhausted = true;
        if (text !== undefined && (Buffer.byteLength(text) > ENV_DETECT_MAX_FILE_BYTES || total + Buffer.byteLength(text) > ENV_DETECT_MAX_TOTAL_BYTES)) text = undefined;
        if (text !== undefined) total += Buffer.byteLength(text);
        cache.set(path, text);
        return text;
      },
    },
    truncated: paths.length > ENV_DETECT_MAX_PATHS,
    bytesRead: () => total,
  };
}

