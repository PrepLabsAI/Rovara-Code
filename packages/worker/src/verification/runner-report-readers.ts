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

/** One example of RSpec's JSON as a test, or undefined when it is not shaped like one. */
function rspecExample(example: unknown): ReportedTest | undefined {
  if (typeof example !== "object" || example === null) return undefined;
  const { full_description: name, file_path: file, status, exception } = example as { full_description?: unknown; file_path?: unknown; status?: unknown; exception?: { message?: unknown } };
  if (typeof name !== "string" || (status !== "passed" && status !== "failed" && status !== "pending")) return undefined;
  const message = status === "failed" && typeof exception?.message === "string" ? failureTextOf(exception.message) : undefined;
  return {
    ...(typeof file === "string" && file !== "" ? { file: file.replace(/^\.\//u, "") } : {}), name: testText(name),
    status: status === "pending" ? "skipped" : status, ...(message === undefined ? {} : { failureText: message }),
  };
}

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
    const test = rspecExample(example);
    if (test === undefined) return undefined;
    tests.push(test);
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

/** The names of the files in `folder` that end with `extension`, sorted; undefined when the folder cannot be listed or holds too many. */
async function namesIn(folder: string, extension: string): Promise<string[] | undefined> {
  const names: string[] = [];
  try {
    for await (const entry of await opendir(folder)) {
      if (names.length >= REPORT_FOLDER_MAX_FILES) return undefined;
      if (entry.name.endsWith(extension)) names.push(entry.name);
    }
  } catch { return undefined; }
  return names.sort();
}

/** Every report file in `nonceDir` (dotnet: one `.trx` per test project). One file that cannot be read makes the whole report unread: a missing project's tests must not read as "all passed". */
export async function readReportFolderOf(nonceDir: string, kind: string, extension: string, realRoot: string): Promise<Read> {
  const names = await namesIn(nonceDir, extension);
  if (names === undefined) return none("unreadable");
  if (names.length === 0) return none("missing");
  const tests: ReportedTest[] = [];
  const bytes: string[] = [];
  let total = 0;
  for (const name of names) {
    const path = join(nonceDir, name);
    if (!(await lstat(path).catch(() => undefined))?.isFile()) return none("unreadable");
    const read = await readReportFile(path, { remaining: Math.min(TEST_REPORT_MAX_BYTES, REPORT_FOLDER_MAX_TOTAL_BYTES - total), realRoot });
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

/**
 * The events whose `Output` is text `go test` prints. E2E 1215c (L1, X9): since Go 1.24 `-json` reports the compiler's messages as `build-output` events, not `output` ones, so a new test that did not compile on the old code read
 * only `FAIL\t<pkg> [build failed]`; the `undefined: Chunk` lines that name what is missing were dropped, and the failure could never read as the change's missing code.
 */
const GO_TEXT_ACTIONS: ReadonlySet<unknown> = new Set(["output", "build-output"]);

/** `go test -json`'s events as the text `go test` prints: the `Output` fields in order, and a line that is not an event as it is. The check's output is then the text every other reader of it expects (summary lines, failure messages), as if no flag was added. */
export function goEventsAsText(stdout: string): string {
  const lines: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!GO_EVENT_START.test(line)) { if (line.trim() !== "") lines.push(`${line}\n`); continue; }
    try {
      const event = JSON.parse(line) as { Action?: unknown; Output?: unknown };
      if (GO_TEXT_ACTIONS.has(event.Action) && typeof event.Output === "string") lines.push(event.Output);
    } catch { lines.push(`${line}\n`); }
  }
  return lines.join("");
}

/**
 * Whether the events show a cut start: every package's first event is `start` (Go 1.20 and later; the image's Go is newer), so a package with an event before its `start`, or with none, lost its start. The kept end of a cut output begins
 * at a whole line, and redaction can shorten it below `GO_OUTPUT_CUT_BYTES`, so the size alone does not catch every cut. An older Go, which writes no `start`, reads as cut: no report, never a partial one.
 */
function lostPackageStart(stdout: string): boolean {
  const started = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (!GO_EVENT_START.test(line)) continue;
    let event: { Action?: unknown; Package?: unknown };
    try { event = JSON.parse(line) as typeof event; } catch { continue; }
    if (typeof event.Package !== "string") continue;
    if (event.Action === "start") started.add(event.Package);
    else if (!started.has(event.Package)) return true;
  }
  return false;
}

/** The report in a command's output. Cut output (it is long enough to have lost its start, its first line is not an event, or a package's events began before its `start`) is `output_cut`; no event at all is `missing`. */
export function readGoJson(stdout: string): Read {
  const first = stdout.split("\n").find((line) => line.trim() !== "");
  if (first === undefined || !GO_EVENT_START.test(first)) return none(first === undefined || !stdout.includes('"Action"') ? "missing" : "output_cut");
  if (Buffer.byteLength(stdout, "utf8") >= GO_OUTPUT_CUT_BYTES || lostPackageStart(stdout)) return none("output_cut");
  const report = parseGoTestJson(stdout);
  return report === undefined ? none("unreadable") : { ok: true, report, digest: digestOf([stdout]) };
}

// ---- Gradle and Maven's folders

const SKIP = new Set(["node_modules", ".git", ".gradle", ".idea", ".hg", "src", "dist", "vendor"]);
const WALK_DEPTH_MAX = 6;
const WALK_ENTRIES_MAX = 20_000;

const isDirectory = async (path: string): Promise<boolean> => (await lstat(path).catch(() => undefined))?.isDirectory() === true;

/** Gradle: `build/test-results/<task>`, one folder per test task. */
async function gradleFolders(build: string): Promise<string[]> {
  const results = join(build, "test-results");
  if (!(await isDirectory(results))) return [];
  const tasks = await readdir(results, { withFileTypes: true }).catch(() => []);
  return tasks.filter((task) => task.isDirectory()).map((task) => join(results, task.name));
}

/** Maven: `target/surefire-reports` (unit tests) and `target/failsafe-reports` (integration tests). */
async function mavenFolders(target: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of ["surefire-reports", "failsafe-reports"]) if (await isDirectory(join(target, name))) found.push(join(target, name));
  return found;
}

const BUILD_OUTPUT = { gradle: { directory: "build", foldersIn: gradleFolders }, maven: { directory: "target", foldersIn: mavenFolders } } as const;

/** The folders a build tool's test task writes JUnit files to, below `from` (the check's own directory): `<module>/build/test-results/<task>` (Gradle) and `<module>/target/surefire-reports`, `failsafe-reports` (Maven). A bounded walk that follows no link. */
export async function reportFoldersOf(from: string, tool: "gradle" | "maven"): Promise<string[]> {
  const { directory: outputName, foldersIn } = BUILD_OUTPUT[tool];
  const found: string[] = [];
  let entries = 0;
  async function walk(directory: string, depth: number): Promise<void> {
    const children = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      entries += 1;
      // A walk cut short could miss a folder before the run and find it after (its old files would then look new): no list at all.
      if (entries > WALK_ENTRIES_MAX) throw new Error("too many entries to look for the build tool's report folders");
      if (!child.isDirectory() || SKIP.has(child.name)) continue;
      const path = join(directory, child.name);
      if (child.name === outputName) found.push(...await foldersIn(path));
      else if (depth < WALK_DEPTH_MAX && child.name !== "build" && child.name !== "target") await walk(path, depth + 1);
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
