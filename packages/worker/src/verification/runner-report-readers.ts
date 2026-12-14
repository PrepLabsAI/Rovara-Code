// ONE-PROOF-PATH step P2: the readers of a test runner's own report, one per place a report can be. Every reader is STRICT and fails closed: it returns the report or the fixed reason there is none, and never a guess.
//   - a file the runner wrote into Rovara's report folder (pytest, vitest, jest, PHPUnit, RSpec): opened without following a link, inside the folder, at most `TEST_REPORT_MAX_BYTES`, parsed by the shared parsers;
//   - a folder of `.trx` files (dotnet, one per test project): every file must read, or there is no report;
//   - the build tool's JUnit folders (Gradle `build/test-results/<task>`, Maven `target/surefire-reports`): found by a bounded walk of the side's own checkout, and read only when every file in a touched folder is new (a file that
//     was there before the run and was not written again could be a committed fake or an old run's);
//   - the runner's own output (`go test -json`), refused when the output was cut (only the end of a command's output is kept).
// The parsers are the ones TESTPROOF and the evidence already use (`test-report.ts`, `report-adapters.ts`, `test-report-folder.ts`); a test can still lie about itself from inside the runner, so no reader's result is more than "the runner said".
import { createHash } from "node:crypto";
import { lstat, opendir, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ReportNoneReason } from "@agentx/contracts";
import { readJunitFolder, readReportFile, REPORT_FOLDER_MAX_FILES, REPORT_FOLDER_MAX_TOTAL_BYTES } from "./test-report-folder.js";
import { counted, failureTextOf, parseGoTestJson, testText, TEST_REPORT_MAX_BYTES, TEST_REPORT_MAX_TESTS, type ParsedTestReport, type ReportedTest } from "./test-report.js";
import { parseReportParts, type ReportFormatHint } from "./report-adapters.js";

export type Read = { ok: true; report: ParsedTestReport; digest: string } | { ok: false; reason: ReportNoneReason | "missing" };
const none = (reason: ReportNoneReason | "missing"): Read => ({ ok: false, reason });
const digestOf = (parts: readonly (string | Buffer)[]): string => { const hash = createHash("sha256"); for (const part of parts) hash.update(part); return hash.digest("hex"); };

/** The format hint each report kind is parsed with: a hint that is not the file's format reads as no report (`parseReportParts` never falls through to another format when a hint names one). */
export const HINT_OF: Record<string, ReportFormatHint> = { junit: "junit", "vitest-json": "json", "jest-json": "json", trx: "trx" };

/** RSpec's `--format json`: `examples[]` with `full_description`, `file_path`, `status` (`passed`, `failed`, `pending`) and, outside the examples, `summary.errors_outside_of_examples_count` (a spec file that did not load). */
export function parseRspecJson(text: string): ParsedTestReport | undefined {
  if (text.length === 0 || Buffer.byteLength(text, "utf8") > TEST_REPORT_MAX_BYTES) return undefined;
  let root: unknown;
  try { root = JSON.parse(text); } catch { return undefined; }
  if (typeof root !== "object" || root === null || Array.isArray(root)) return undefined;
  const { examples, summary } = root as { examples?: unknown; summary?: unknown };
  if (!Array.isArray(examples) || typeof summary !== "object" || summary === null || examples.length > TEST_REPORT_MAX_TESTS) return undefined;
  const tests: ReportedTest[] = [];
  for (const example of examples as unknown[]) {
    if (typeof example !== "object" || example === null) return undefined;
    const { full_description: name, file_path: file, status, exception } = example as { full_description?: unknown; file_path?: unknown; status?: unknown; exception?: { message?: unknown } };
    if (typeof name !== "string" || (status !== "passed" && status !== "failed" && status !== "pending")) return undefined;
    const message = typeof exception?.message === "string" ? failureTextOf(exception.message) : undefined;
    tests.push({
      ...(typeof file === "string" && file !== "" ? { file: file.replace(/^\.\//u, "") } : {}), name: testText(name),
      status: status === "pending" ? "skipped" : status, ...(message === undefined || status !== "failed" ? {} : { failureText: message }),
    });
  }
  const outside = (summary as { errors_outside_of_examples_count?: unknown }).errors_outside_of_examples_count;
  if (typeof outside === "number" && outside > 0) tests.push({ name: "errors outside of examples", status: "errored" });
  return tests.length === 0 ? undefined : counted("json", tests);
}

const parseOf = (kind: string, text: string): ParsedTestReport | undefined => (kind === "rspec-json" ? parseRspecJson(text) : parseReportParts(text, HINT_OF[kind] ?? "auto")?.tests);

/** One file the runner wrote at `nonceDir/<file>`, read inside the report folder (`realRoot`, resolved BEFORE the run: a folder swapped for a link by the run is not followed). */
export async function readReportFileOf(nonceDir: string, file: string, kind: string, realRoot: string): Promise<Read> {
  const path = join(nonceDir, file);
  const entry = await lstat(path).catch(() => undefined);
  if (entry === undefined) return none("missing");
  if (!entry.isFile()) return none("unreadable");
  const read = await readReportFile(path, { remaining: TEST_REPORT_MAX_BYTES, realRoot });
  if (typeof read === "string") return none("unreadable");
  const report = parseOf(kind, read.text);
  return report === undefined ? none("unreadable") : { ok: true, report, digest: digestOf([read.text]) };
}

/** Every report file in `nonceDir` (dotnet: one `.trx` per test project). One file that cannot be read makes the whole report unread: a missing project's tests must not read as "all passed". */
export async function readReportFolderOf(nonceDir: string, kind: string, extension: string, realRoot: string): Promise<Read> {
  const names: string[] = [];
  try {
    const handle = await opendir(nonceDir);
    for await (const entry of handle) {
      if (names.length >= REPORT_FOLDER_MAX_FILES) return none("unreadable");
      if (entry.name.endsWith(extension)) names.push(entry.name);
    }
  } catch { return none("missing"); }
  if (names.length === 0) return none("missing");
  names.sort();
  const tests: ReportedTest[] = [];
  const bytes: string[] = [];
  let total = 0;
  for (const name of names) {
    const entry = await lstat(join(nonceDir, name)).catch(() => undefined);
    if (entry === undefined || !entry.isFile()) return none("unreadable");
    const read = await readReportFile(join(nonceDir, name), { remaining: Math.min(TEST_REPORT_MAX_BYTES, REPORT_FOLDER_MAX_TOTAL_BYTES - total), realRoot });
    if (typeof read === "string") return none("unreadable");
    total += read.size;
    const report = parseOf(kind, read.text);
    if (report === undefined || tests.length + report.tests.length > TEST_REPORT_MAX_TESTS) return none("unreadable");
    tests.push(...report.tests);
    bytes.push(read.text);
  }
  return { ok: true, report: counted("trx", tests), digest: digestOf(bytes) };
}

// ---- go test -json

const GO_EVENT_START = /^\s*\{"/u;
/** About what the end of a command's output keeps (`MAX_COMMAND_OUTPUT_BYTES`, 1 MiB): an output this long may have lost its start. */
export const GO_OUTPUT_CUT_BYTES = 1_000_000;

/** `go test -json`'s events as the text `go test` prints: the `Output` fields in order, and a line that is not an event as it is. The check's output is then the text every other reader of it expects (summary lines, failure messages), as if no flag was added. */
export function goEventsAsText(stdout: string): string {
  const lines: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!GO_EVENT_START.test(line)) { if (line.trim() !== "") lines.push(`${line}\n`); continue; }
    try {
      const event = JSON.parse(line) as { Action?: unknown; Output?: unknown };
      if (event.Action === "output" && typeof event.Output === "string") lines.push(event.Output);
    } catch { lines.push(`${line}\n`); }
  }
  return lines.join("");
}

/** The report in a command's output. Cut output (it is long enough to have lost its start, or its first line is not an event) is `output_cut`; no event at all is `missing`. */
export function readGoJson(stdout: string): Read {
  const first = stdout.split("\n").find((line) => line.trim() !== "");
  if (first === undefined || !GO_EVENT_START.test(first)) return none(first === undefined || !stdout.includes('"Action"') ? "missing" : "output_cut");
  if (Buffer.byteLength(stdout, "utf8") >= GO_OUTPUT_CUT_BYTES) return none("output_cut");
  const report = parseGoTestJson(stdout);
  return report === undefined ? none("unreadable") : { ok: true, report, digest: digestOf([stdout]) };
}

// ---- Gradle and Maven's folders

const SKIP = new Set(["node_modules", ".git", ".gradle", ".idea", ".hg", "src", "dist", "vendor"]);
const WALK_DEPTH_MAX = 6;
const WALK_ENTRIES_MAX = 20_000;

/** The folders a build tool's test task writes JUnit files to, below `from` (the check's own directory): `<module>/build/test-results/<task>` (Gradle) and `<module>/target/surefire-reports`, `failsafe-reports` (Maven). A bounded walk that follows no link. */
export async function reportFoldersOf(from: string, tool: "gradle" | "maven"): Promise<string[]> {
  const found: string[] = [];
  let entries = 0;
  const isDir = async (path: string): Promise<boolean> => (await lstat(path).catch(() => undefined))?.isDirectory() === true;
  async function walk(directory: string, depth: number): Promise<void> {
    let children;
    try { children = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const child of children) {
      entries += 1;
      if (entries > WALK_ENTRIES_MAX) return;
      if (!child.isDirectory() || SKIP.has(child.name)) continue;
      const path = join(directory, child.name);
      if (tool === "gradle" && child.name === "build") {
        const results = join(path, "test-results");
        if (await isDir(results)) for (const task of await readdir(results, { withFileTypes: true }).catch(() => [])) if (task.isDirectory()) found.push(join(results, task.name));
      } else if (tool === "maven" && child.name === "target") {
        for (const name of ["surefire-reports", "failsafe-reports"]) if (await isDir(join(path, name))) found.push(join(path, name));
      } else if (depth < WALK_DEPTH_MAX && child.name !== "build" && child.name !== "target") await walk(path, depth + 1);
    }
  }
  await walk(from, 0);
  return found.sort();
}

/** The `.xml` files of each folder with the change time and size they had: the picture a later read is compared with. */
export type FolderSnapshot = ReadonlyMap<string, ReadonlyMap<string, string>>;

export async function snapshotOf(folders: readonly string[]): Promise<FolderSnapshot> {
  const snapshot = new Map<string, Map<string, string>>();
  for (const folder of folders) {
    const files = new Map<string, string>();
    for (const child of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      if (!child.name.endsWith(".xml")) continue;
      const entry = await lstat(join(folder, child.name)).catch(() => undefined);
      if (entry !== undefined) files.set(child.name, `${String(entry.mtimeMs)}:${String(entry.size)}:${entry.isFile() ? "f" : "x"}`);
    }
    snapshot.set(folder, files);
  }
  return snapshot;
}

/**
 * The JUnit folders a build tool wrote in this run: every folder that holds at least one file that is new or changed since `before`. A touched folder that also holds a file the run did not write is `stale_files` (it could be a committed
 * fake or an old run's), and a file that cannot be read makes the whole report unread. No touched folder: `missing`.
 */
export async function readBuildFolders(from: string, tool: "gradle" | "maven", before: FolderSnapshot, root: string): Promise<Read> {
  const folders = await reportFoldersOf(from, tool);
  const after = await snapshotOf(folders);
  const tests: ReportedTest[] = [];
  for (const folder of folders) {
    const was = before.get(folder);
    const now = after.get(folder) ?? new Map<string, string>();
    const touched = [...now].some(([name, stamp]) => was?.get(name) !== stamp);
    if (!touched) continue;
    if ([...now].some(([name, stamp]) => was?.get(name) === stamp)) return none("stale_files");
    const outcome = await readJunitFolder(folder, root);
    if (outcome.report === undefined || !outcome.complete) return none("unreadable");
    if (tests.length + outcome.report.tests.length > TEST_REPORT_MAX_TESTS) return none("unreadable");
    tests.push(...outcome.report.tests);
  }
  if (tests.length === 0) return none("missing");
  // What the folders said (not when they were written), so the same results on two sides have one digest.
  return { ok: true, report: counted("junit", tests), digest: digestOf(tests.map((test) => `${test.file ?? ""}\u0000${test.name}\u0000${test.status}\n`)) };
}

/** The folder resolved now, before a run: the one place a read is allowed to land in. */
export const realFolderOf = (folder: string): Promise<string> => realpath(folder);
