// Per-test proof for more languages (owner 2026-12-13): the reports TESTPROOF reads per test beyond a vitest/jest JSON or a JUnit XML file the command names (`reportSpecOf`). The command is never altered; each source is one the
// check ALREADY produces:
//   - gotestsum's own files (`--junitfile`, `--jsonfile`);
//   - Gradle's JUnit folder (`build/test-results/test`) for a Gradle run of `test`, and Maven Surefire's (`target/surefire-reports`) for a Maven run of `test` (and later phases), read with the shared folder reader;
//   - the check's own OUTPUT when the command makes it a report: `go test -json` (test2json events) and `cargo test -- -Z unstable-options --format json` (libtest JSON events).
// Parsing reuses the shared readers (`parseGoTestJson`, `readJunitFolder`); only libtest JSON is read here (no other reader knows it).
//
// Go and libtest name no test FILE (a package, a module path), so a test is tied to a changed test file only when exactly ONE changed test file declares it (Go: `func TestX(` in a `_test.go` file of the test's package folder;
// Rust: `fn name(` in a `.rs` test file). Two candidates, or none, and the test is tied to no file: it is then no per-test item, never a guess. A cut output (the stored tail) can only lose tests, and a lost test is never a proof.
import { readJunitFolder } from "./test-report-folder.js";
import { parseGoTestJson, type ReportedTest } from "./test-report.js";
import type { ProjectCommand } from "@agentx/contracts";

/** One test as TESTPROOF's per-test reading needs it. */
export interface TestRecord { file: string | undefined; name: string; status: "passed" | "failed" | "skipped"; message: string; classname?: string; fileGiven?: boolean }

/** Where a check's per-test report is: a file or a folder its command names or its build tool always writes, or the check's own output. */
export interface ProofReportSource { kind: "gotest" | "libtest" | "junit" | "records"; source: "file" | "folder" | "output"; argument: string }

const baseName = (executable: string): string => executable.slice(executable.lastIndexOf("/") + 1);

/** gotestsum's report options (`--junitfile x`, `--jsonfile=x`). */
function gotestsumFile(args: readonly string[]): ProofReportSource | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const match = /^--(junitfile|jsonfile)(?:=(.*))?$/u.exec(args[index]!);
    if (match === null) continue;
    const value = match[2] ?? args[index + 1];
    if (value !== undefined && value !== "" && !value.startsWith("-")) return { kind: match[1] === "junitfile" ? "junit" : "gotest", source: "file", argument: value };
  }
  return undefined;
}

/** The words before a `--` (the build tool's own) and after it (the test binary's). */
function splitAtDashes(args: readonly string[]): { own: readonly string[]; binary: readonly string[] } {
  const at = args.indexOf("--");
  return at < 0 ? { own: args, binary: [] } : { own: args.slice(0, at), binary: args.slice(at + 1) };
}

const GRADLE_TEST_TASK = /^(?:[\w.-]*:)*test$/u;
const MAVEN_TEST_PHASES = new Set(["test", "verify", "package", "install", "deploy"]);

/**
 * The per-test report source of a check beyond `reportSpecOf`, or undefined. Only what the command already produces: a file it names, the folder its build tool always writes for the test task it runs, or its own output when
 * it is a report.
 */
export function extraReportSourceOf(command: Pick<ProjectCommand, "executable" | "args">): ProofReportSource | undefined {
  const name = baseName(command.executable);
  const args = command.args;
  if (name === "gotestsum" || (name === "go" && args.includes("gotest.tools/gotestsum")) || args.some((arg) => /gotestsum(?:@[\w.-]+)?$/u.test(arg))) {
    const file = gotestsumFile(args);
    if (file !== undefined) return file;
  }
  if (name === "go" && args[0] === "test" && splitAtDashes(args).own.includes("-json")) return { kind: "gotest", source: "output", argument: "" };
  if (name === "cargo") {
    const { own, binary } = splitAtDashes(args);
    const subcommand = own.find((word) => !word.startsWith("-") && !word.startsWith("+"));
    const format = binary.findIndex((word) => word === "--format" || word.startsWith("--format="));
    const value = format < 0 ? undefined : binary[format]!.includes("=") ? binary[format]!.slice("--format=".length) : binary[format + 1];
    if (subcommand === "test" && value === "json" && binary.includes("-Z") && binary.includes("unstable-options")) return { kind: "libtest", source: "output", argument: "" };
  }
  if (/^gradle\d*$/u.test(name) || name === "gradlew") {
    if (args.some((word) => GRADLE_TEST_TASK.test(word)) && !args.some((word, index) => word === "-x" && args[index + 1] === "test")) return { kind: "records", source: "folder", argument: "build/test-results/test" };
  }
  if (name === "mvn" || name === "mvnw" || name === "mvnd") {
    if (args.some((word) => MAVEN_TEST_PHASES.has(word)) && !args.some((word) => /^-D(?:skipTests|maven\.test\.skip)(?:=true)?$/u.test(word))) return { kind: "records", source: "folder", argument: "target/surefire-reports" };
  }
  return undefined;
}

/** A shared reader's test as a per-test record: an errored test is a failed one, its failure text the message. */
export const recordOf = (test: ReportedTest): TestRecord => ({
  file: test.file, name: test.name, status: test.status === "passed" ? "passed" : test.status === "skipped" ? "skipped" : "failed", message: test.failureText ?? "",
  ...(test.classname === undefined ? {} : { classname: test.classname }), ...(test.fileGiven === true ? { fileGiven: true } : {}),
});

const LIBTEST_LINE_MAX = 1_048_576;
const LIBTEST_TESTS_MAX = 50_000;

/**
 * libtest's JSON events (`cargo test -- -Z unstable-options --format json`), one per line: `{"type":"test","event":"ok"|"failed"|"ignored"|"timeout","name":"module::test","stdout":"..."}`. A test that started and never ended
 * failed (a cut or crashed run never reads as passing). Lines that are not events are skipped. The name is the test's path inside its test binary; no file is named.
 */
export function parseLibtestJson(text: string): TestRecord[] {
  const records: TestRecord[] = [];
  const started = new Set<string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{") || line.length > LIBTEST_LINE_MAX) continue;
    let event: { type?: unknown; event?: unknown; name?: unknown; stdout?: unknown };
    try { event = JSON.parse(line) as typeof event; } catch { continue; }
    if (event === null || typeof event !== "object" || event.type !== "test" || typeof event.name !== "string" || event.name === "") continue;
    if (event.event === "started") { started.add(event.name); continue; }
    const status = event.event === "ok" ? "passed" : event.event === "failed" || event.event === "timeout" ? "failed" : event.event === "ignored" ? "skipped" : undefined;
    if (status === undefined) continue;
    started.delete(event.name);
    if (records.length >= LIBTEST_TESTS_MAX) return [];
    records.push({ file: undefined, name: event.name, status, message: typeof event.stdout === "string" ? event.stdout.slice(0, 4_000) : "" });
  }
  for (const name of started) records.push({ file: undefined, name, status: "failed", message: "" });
  return records;
}

/** The records of a report's text, by its kind (`records`: a folder already read, kept as JSON). JSON and JUnit files are read by the caller's own readers. */
export function recordsOfReport(kind: ProofReportSource["kind"], text: string): TestRecord[] {
  if (kind === "gotest") return (parseGoTestJson(text)?.tests ?? []).map(recordOf);
  if (kind === "libtest") return parseLibtestJson(text);
  if (kind === "records") {
    try { return JSON.parse(text) as TestRecord[]; } catch { return []; }
  }
  return [];
}

/**
 * A build tool's JUnit folder as records, kept as JSON text (so the two sides can be compared byte for byte, as a file is): `missing` when there is no folder, `unreadable` when any file in it could not be read or a bound was
 * passed (a partial folder could hide a failure).
 */
export async function readFolderRecords(path: string, root: string): Promise<{ state: "ok"; bytes: Buffer } | { state: "missing" } | { state: "unreadable" }> {
  const outcome = await readJunitFolder(path, root);
  if (outcome.report === undefined) return outcome.filesRead === 0 && outcome.filesMalformed === 0 && outcome.filesRefused === 0 ? { state: "missing" } : { state: "unreadable" };
  if (!outcome.complete) return { state: "unreadable" };
  return { state: "ok", bytes: Buffer.from(JSON.stringify(outcome.report.tests.map(recordOf))) };
}

const GO_TEST_FUNC = (name: string): RegExp => new RegExp(`^func\\s+${name.replace(/[^\w]/gu, "")}\\s*\\(`, "mu");
const RUST_TEST_FN = (name: string): RegExp => new RegExp(`\\bfn\\s+${name.replace(/[^\w]/gu, "")}\\s*(?:<[^>]*>)?\\s*\\(`, "u");
const folderOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/**
 * The ONE changed test file a Go or libtest test is declared in, or undefined (none, or more than one: never a guess). Go: a `_test.go` file whose folder is the end of the test's package path and that declares the top-level test
 * function. Rust: a `.rs` file that declares the test function (the last part of its path).
 */
export function declaringTestFile(record: Pick<TestRecord, "file" | "name">, kind: ProofReportSource["kind"], sources: ReadonlyMap<string, string>): string | undefined {
  const candidates: string[] = [];
  for (const [path, source] of sources) {
    if (kind === "gotest") {
      const top = record.name.split("/")[0] ?? "";
      const folder = folderOf(path);
      const inPackage = record.file !== undefined && (folder === "" || record.file === folder || record.file.endsWith(`/${folder}`));
      if (path.endsWith("_test.go") && /^Test\w*$/u.test(top) && inPackage && GO_TEST_FUNC(top).test(source)) candidates.push(path);
    } else if (kind === "libtest") {
      const last = record.name.split("::").pop() ?? "";
      if (path.endsWith(".rs") && /^\w+$/u.test(last) && RUST_TEST_FN(last).test(source)) candidates.push(path);
    }
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** A JUnit test whose classname is a dotted class (`com.example.AuthTest`, made `com/example/AuthTest` by the reader) against a changed path that ends with it (`src/test/java/com/example/AuthTest.java`): Java and Kotlin. */
export function classFileMatches(record: Pick<TestRecord, "file" | "fileGiven">, path: string): boolean {
  if (record.fileGiven === true || record.file === undefined || !record.file.includes("/") || !/\.(?:java|kt|groovy|scala)$/u.test(path)) return false;
  const bare = path.replace(/\.[^./]+$/u, "");
  return bare === record.file || bare.endsWith(`/${record.file}`);
}
