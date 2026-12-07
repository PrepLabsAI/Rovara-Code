import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { runFileOp } from "./sandbox-file-ops.js";
import { lastPlanBlock, redactText, replaceLastPlanBlock, type PlanClaim, type PlanDocument } from "@agentx/contracts";

/** A cited file is read whole only up to this size; a larger one is only counted, so its anchors are not checked. */
export const CITED_FILE_MAX_BYTES = 2 * 1024 * 1024;

/** What the check needs of a cited file: its line count, and the lines unless the file is too large to hold. */
export interface CitedFile { lineCount: number; lines: string[] | undefined }
/** Reads a cited file by absolute path; undefined when there is no such file, or it lies outside the workspace. */
export type CitedFileReader = (path: string) => Promise<CitedFile | undefined>;

export interface CitationRepository { path: string }

type CodeEvidence = Extract<NonNullable<PlanClaim["evidence"]>[number], { kind: "code" }>;

/** The lines of a text: split on CRLF or LF, and the empty piece after a final newline is not a line. */
function textLines(text: string): string[] {
  const lines = text.split(/\r?\n/u);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Reads a file inside `root`; a larger file than CITED_FILE_MAX_BYTES is counted while streaming, never held. With the
 * workspace's repositories, a file is read only from the repository that holds it. On Linux the read never lets the kernel
 * follow a link (the file tools' own walk, rooted at that folder): the task controls these files, and in a devcontainer
 * project its code can run while the plan is checked, flipping one between a real file and a link to a worker file.
 */
export function citedFileReader(root: string, repositories?: readonly CitationRepository[]): CitedFileReader {
  return async (path) => {
    if (process.platform === "linux") return readConfined(root, repositories, path);
    let real: string;
    let size: number;
    try {
      real = await realpath(path);
      const rootReal = await realpath(root);
      const inside = relative(rootReal, real);
      if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
      const info = await stat(real);
      if (!info.isFile()) return undefined;
      size = info.size;
    } catch {
      return undefined;
    }
    try {
      if (size <= CITED_FILE_MAX_BYTES) {
        const lines = textLines(await readFile(real, "utf8"));
        return { lineCount: lines.length, lines };
      }
      let newlines = 0;
      let last = 0x0a;
      for await (const chunk of createReadStream(real)) {
        const bytes = chunk as Buffer;
        for (const byte of bytes) if (byte === 0x0a) newlines += 1;
        last = bytes[bytes.length - 1] ?? last;
      }
      return { lineCount: last === 0x0a ? newlines : newlines + 1, lines: undefined };
    } catch {
      return undefined;
    }
  };
}

async function readConfined(root: string, repositories: readonly CitationRepository[] | undefined, path: string): Promise<CitedFile | undefined> {
  try {
    const rootReal = await realpath(root);
    const below = relative(resolve(root), resolve(path));
    if (below === "" || below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below)) return undefined;
    const posixBelow = below.split(sep).join("/");
    let folder = rootReal;
    let inner = posixBelow;
    if (repositories !== undefined) {
      const repository = repositoryOf(posixBelow, repositories);
      if (repository === undefined || posixBelow === repository.path) return undefined;
      folder = await realpath(resolve(root, repository.path));
      inner = posixBelow.slice(repository.path.length + 1);
      // The repository folder must be where the workspace put it: a link the task made for it, to anywhere, is refused.
      if (folder !== resolve(rootReal, repository.path)) return undefined;
    }
    const info = await runFileOp({ root: folder, op: "stat", path: inner });
    if (!info.ok || (info.result as { type?: string }).type !== "file") return undefined;
    if ((info.result as { size: number }).size > CITED_FILE_MAX_BYTES) {
      const counted = await runFileOp({ root: folder, op: "countLines", path: inner });
      return counted.ok ? { lineCount: (counted.result as { lineCount: number }).lineCount, lines: undefined } : undefined;
    }
    const read = await runFileOp({ root: folder, op: "readFile", path: inner });
    if (!read.ok) return undefined;
    const lines = textLines(Buffer.from((read.result as { contentBase64: string }).contentBase64, "base64").toString("utf8"));
    return { lineCount: lines.length, lines };
  } catch {
    return undefined;
  }
}

function repositoryOf(path: string, repositories: readonly CitationRepository[]): CitationRepository | undefined {
  return [...repositories]
    .sort((a, b) => b.path.length - a.path.length)
    .find((repository) => path === repository.path || path.startsWith(`${repository.path}/`));
}

/**
 * A line as the matching below compares it when no line of the file is the anchor as written: white space folded (indentation, tabs against spaces, runs of spaces) and every quote mark one kind (straight, curly, back
 * tick). These are the differences that come from copying a line out of a reader or a chat; none of them changes which line of the file the words are. Everything else (an ending, a printed line number, part of a line)
 * is still a different line, and is never used to accept words that are only PART of a line or that no line holds.
 */
export function looseLine(text: string): string {
  return text.replace(/[\u2018\u2019\u201A\u201B\u2032`"\u201C\u201D\u201E\u201F\u2033]/gu, "'").replace(/\s+/gu, " ").trim();
}

/** The shortest line the loose matching accepts: a one-character line (a brace) says nothing about which line was meant. */
const LOOSE_MIN_CHARS = 4;
/** The loose matching also needs a letter or a digit: a line of punctuation and braces alone (`});`, `"",`, `} , {`) is in nearly every file and says nothing about which line was meant. */
const HAS_WORD = /[\p{L}\p{N}]/u;

/** The 1-based lines of the file that hold the anchor as written (the end of the line aside), else, failing that, the lines that are the same words under `looseLine`. */
function linesHolding(lines: readonly string[], anchor: string): number[] {
  const wanted = anchor.trimEnd();
  const exact: number[] = [];
  for (const [position, line] of lines.entries()) if (line.trimEnd() === wanted) exact.push(position + 1);
  if (exact.length > 0) return exact;
  const key = looseLine(anchor);
  if (key.length < LOOSE_MIN_CHARS || !HAS_WORD.test(key)) return [];
  const loose: number[] = [];
  for (const [position, line] of lines.entries()) if (looseLine(line) === key) loose.push(position + 1);
  return loose;
}

/** The longest anchor the plan format keeps; a line longer than this can never be an anchor. */
const ANCHOR_MAX = 300;

/** How a line starts, in words (the retry text is flattened to single spaces, so the count has to be said): "4 spaces", "1 tab", "no indentation". */
function indentWords(line: string): string {
  const lead = /^[ \t]*/u.exec(line)?.[0] ?? "";
  if (lead === "") return "no spaces or tabs before it";
  const tabs = [...lead].filter((char) => char === "\t").length;
  const spaces = lead.length - tabs;
  return `${[spaces === 0 ? "" : `${String(spaces)} space${spaces === 1 ? "" : "s"}`, tabs === 0 ? "" : `${String(tabs)} tab${tabs === 1 ? "" : "s"}`].filter((part) => part !== "").join(" and ")} before it`;
}

/**
 * G1205 B8: what the retry tells a planner whose anchor is not a line of the file. The beta misses were never invented text: the planner copied the line without its indentation, without its ending (a comma), or only a
 * sentence out of a longer line. So the retry names the file's own line the anchor came from (found without the indentation, as a part of a line, or as the line that holds it): the planner copies it whole. The matching
 * itself is unchanged: an anchor must still be one whole line of the file, indentation and all.
 * (G1206: when NO line is the anchor as written, a line that is the same words with white space or quote marks aside counts as the line: `linesHolding`. An anchor that is only part of a
 * line, or words no line holds, is still a problem.)
 */
function nearestLineHint(lines: readonly string[], wanted: string, range: { startLine: number; endLine: number }): string {
  const key = wanted.trim();
  if (key.length < 3) return "";
  const found: number[] = [];
  for (const [position, line] of lines.entries()) {
    const text = line.trim();
    if (text === "") continue;
    if (text === key || text.includes(key) || (text.length >= 8 && key.includes(text))) found.push(position + 1);
  }
  const at = found.find((line) => line >= range.startLine && line <= range.endLine) ?? found[0];
  if (at === undefined) return "";
  const line = lines[at - 1]!;
  const text = redactText(line.trim()).replace(/\s+/gu, " ");
  if (line.trim().length > ANCHOR_MAX) return ` Line ${String(at)} holds your words but is longer than ${String(ANCHOR_MAX)} characters, so cite a shorter whole line next to it.`;
  return ` Line ${String(at)} of the file is "${text}" with ${indentWords(line)}: copy the whole line, indentation and ending included.`;
}

/**
 * Checks every `code` citation of a plan against the files in the workspace before the plan is posted.
 *
 * - A range that runs past the last line is cut to it; a start past the last line is a problem.
 * - An `anchor` (the first cited line, copied from the file) that is inside the range keeps it. One found once elsewhere
 *   moves the range to start at it, keeping its length and ending no later than the file. One missing, or found several
 *   times with none inside the range, is a problem the planner is asked to fix.
 * - A file that is not in the workspace is a problem.
 *
 * Returns the plan with corrected ranges, and the problems in the planner's own words.
 */
export async function checkCodeCitations(
  plan: PlanDocument,
  root: string,
  repositories: readonly CitationRepository[],
  read: CitedFileReader = citedFileReader(root, repositories),
): Promise<{ plan: PlanDocument; issues: string[] }> {
  const issues: string[] = [];
  const files = new Map<string, Promise<CitedFile | undefined>>();
  const fileOf = (path: string): Promise<CitedFile | undefined> => {
    let found = files.get(path);
    if (found === undefined) {
      const repository = repositoryOf(path, repositories);
      found = repository === undefined ? Promise.resolve(undefined) : read(resolve(root, path));
      files.set(path, found);
    }
    return found;
  };

  async function claims(list: PlanClaim[]): Promise<PlanClaim[]> {
    const result: PlanClaim[] = [];
    for (const claim of list) {
      const next: PlanClaim = { ...claim };
      if (claim.evidence !== undefined) {
        next.evidence = [];
        for (const [index, item] of claim.evidence.entries()) next.evidence.push(item.kind === "code" ? await citation(claim.id, index, item) : item);
      }
      if (claim.children !== undefined) next.children = await claims(claim.children);
      result.push(next);
    }
    return result;
  }

  async function citation(claimId: string, index: number, item: CodeEvidence): Promise<CodeEvidence> {
    // Counted from 1, as the plan's format errors count evidence.
    const name = `evidence ${claimId}#${index + 1} ${item.path}`;
    const file = await fileOf(item.path);
    if (file === undefined) {
      issues.push(`${name}: the file does not exist in the workspace`);
      return item;
    }
    const total = file.lineCount;
    if (item.startLine > total) {
      issues.push(`${name}: the file has ${total} ${total === 1 ? "line" : "lines"}; cite lines inside it`);
      return item;
    }
    let { startLine, endLine } = item;
    if (item.anchor !== undefined && file.lines !== undefined) {
      const wanted = item.anchor.trimEnd();
      const found = linesHolding(file.lines, item.anchor);
      if (found.some((line) => line >= startLine && line <= endLine)) {
        // The anchor is inside the cited range: the numbers are right.
      } else if (found.length === 1) {
        const length = endLine - startLine;
        startLine = Math.max(1, Math.min(found[0]!, total - length));
        endLine = startLine + length;
      } else {
        issues.push(`${name}: the anchor line is not in the file; copy one exact line from the lines you cite.${nearestLineHint(file.lines, wanted, { startLine, endLine })}`);
        return item;
      }
    }
    endLine = Math.min(endLine, total);
    return startLine === item.startLine && endLine === item.endLine ? item : { ...item, startLine, endLine };
  }

  return { plan: { ...plan, claims: await claims(plan.claims) }, issues };
}

/** At most this many citation problems are quoted back to the planner in its one format retry. */
export const PLAN_CITATION_ISSUES_MAX = 20;
/** G1205 B8: what a planner is told about a citation that did not match: open the file again and copy the line as the file holds it (the beta misses were a dropped indentation or ending, and one sentence out of a longer line; the problem list also names the file's own line). */
export const CITATION_REPAIR_HINT = "Open each cited file again and copy the first cited line exactly as the file holds it: the whole line (never one sentence or part of a longer line), its indentation and ending included, and with no line number or other mark your file reader printed in front of it.";

/** Whether two plans cite the same ranges. */
export function sameCitedRanges(a: PlanDocument, b: PlanDocument): boolean {
  const ranges = (plan: PlanDocument): string[] => {
    const found: string[] = [];
    const walk = (list: PlanClaim[]): void => {
      for (const claim of list) {
        for (const item of claim.evidence ?? []) if (item.kind === "code") found.push(`${item.startLine}-${item.endLine}`);
        walk(claim.children ?? []);
      }
    };
    walk(plan.claims);
    return found;
  };
  return ranges(a).join() === ranges(b).join();
}

/**
 * The answer with the corrected ranges written into its last `agentx-plan` block. The block's own JSON is changed, not
 * rebuilt from the parsed plan, so a coding plan's checks stay as the planner wrote them.
 */
export function withCorrectedRanges(answer: string, corrected: PlanDocument): string {
  const block = lastPlanBlock(answer);
  if (typeof block !== "string") return answer;
  let raw: unknown;
  try {
    raw = JSON.parse(block);
  } catch {
    return answer;
  }
  const apply = (rawClaims: unknown, fixed: PlanClaim[]): void => {
    if (!Array.isArray(rawClaims)) return;
    for (const [position, claim] of fixed.entries()) {
      const rawClaim: unknown = rawClaims[position];
      if (typeof rawClaim !== "object" || rawClaim === null) continue;
      const record = rawClaim as { evidence?: unknown; children?: unknown };
      if (Array.isArray(record.evidence)) {
        for (const [index, item] of (claim.evidence ?? []).entries()) {
          const rawItem: unknown = record.evidence[index];
          if (item.kind !== "code" || typeof rawItem !== "object" || rawItem === null) continue;
          Object.assign(rawItem, { startLine: item.startLine, endLine: item.endLine });
        }
      }
      apply(record.children, claim.children ?? []);
    }
  };
  if (typeof raw !== "object" || raw === null) return answer;
  apply((raw as { claims?: unknown }).claims, corrected.claims);
  return replaceLastPlanBlock(answer, JSON.stringify(raw, null, 2));
}
