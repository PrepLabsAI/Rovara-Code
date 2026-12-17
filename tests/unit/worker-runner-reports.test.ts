// ONE PROOF PATH, step P2: the runners' own structured reports in the clean proof round (`worker/verification/runner-reports.ts`, the stack table's runner rows). Per runner: the flag the row adds, that the command's own words and
// exit code are untouched, and what a REAL report of that runner reads as. The fixtures in tests/fixtures/runner-reports are real runner output for pytest, vitest, jest and RSpec (captured on this change's branch with
// pytest 9.2, vitest 5.1, jest, rspec 3.13) and format samples for go test -json, Gradle, Maven, dotnet (trx) and PHPUnit (their runners are not installed on the build machines; the samples follow each tool's documented format).
// Then the trust checks: a report is read from Rovara's folder only, strictly, and a missing or garbled one is "no structured report", never a guess.
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMAND_RUN_TESTS_MAX, CommandRunReportSchema, type CommandRunReport } from "../../packages/contracts/src/index.js";
import { GO_OUTPUT_CUT_BYTES, goEventsAsText, parseRspecJson, readGoJson } from "../../packages/worker/src/verification/runner-report-readers.js";
import { agreesWithExit, messageOf, runWithReport, type RunOutput } from "../../packages/worker/src/verification/runner-reports.js";
import { parseTestReport } from "../../packages/worker/src/verification/test-report.js";

const SAMPLES = fileURLToPath(new URL("../fixtures/runner-reports/", import.meta.url));
const sample = (name: string): Promise<string> => readFile(join(SAMPLES, name), "utf8");

let base: string;
let root: string;
let reportsRoot: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "agentx-runner-reports-")));
  root = join(base, "checkout");
  reportsRoot = join(base, "reports", "r");
  await mkdir(root, { recursive: true });
  await mkdir(reportsRoot, { recursive: true });
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

type Cmd = { cwd: string; executable: string; args: string[]; timeoutSeconds: number; env?: Record<string, string> };
const cmd = (executable: string, args: string[], extra: Partial<Cmd> = {}): Cmd => ({ cwd: ".", executable, args, timeoutSeconds: 100, ...extra });
const put = async (path: string, text: string): Promise<void> => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
/** The sample's own checkout path, replaced by this test's, so a runner's absolute file paths resolve as they would on the side. */
const rooted = (text: string): string => text.split("/work/project").join(root);

interface Behaviour {
  exitCode?: number | null;
  /** The runner refused to start the command (it never ran). */
  refused?: string;
  stdout?: string;
  timedOut?: boolean;
  /** What the runner writes, given the command it was run with and the folder it was told to write to. */
  write?(command: Cmd, nonceDir: string | undefined): Promise<void>;
  /** The second run (without the flag) answers with this. */
  rerun?: Partial<RunOutput>;
}
/** A fake runner: finds the folder Rovara named in the command, lets the behaviour write there, and answers. Records every command it is given. */
function runner(behaviour: Behaviour | Behaviour[]) {
  const seen: Cmd[] = [];
  const list = Array.isArray(behaviour) ? behaviour : [behaviour];
  const run = async (command: never): Promise<RunOutput> => {
    const made = command as Cmd;
    const at = seen.length;
    seen.push(made);
    const step = list[Math.min(at, list.length - 1)]!;
    const nonceDir = nonceOf(made);
    await step.write?.(made, nonceDir);
    return { exitCode: step.exitCode === undefined ? 0 : step.exitCode, timedOut: step.timedOut === true, stdout: step.stdout ?? "", stderr: "", ...(step.refused === undefined ? {} : { refused: step.refused }) };
  };
  return { run, seen };
}
const nonceOf = (command: Cmd): string | undefined => new RegExp(`${reportsRoot.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/[0-9a-f]{16}`, "u").exec(JSON.stringify([command.args, command.env]))?.[0];

async function go(command: Cmd, behaviour: Behaviour | Behaviour[], over: { now?: () => number } = {}) {
  const fake = runner(behaviour);
  const done = await runWithReport({ command, folders: { rootPath: root, reportsRoot }, run: fake.run, ...over });
  return { ...done, seen: fake.seen };
}
const read = (report: CommandRunReport | undefined): Extract<CommandRunReport, { state: "read" }> => {
  expect(report?.state).toBe("read");
  return report as Extract<CommandRunReport, { state: "read" }>;
};
const idsOf = (report: Extract<CommandRunReport, { state: "read" }>): Record<string, string> => Object.fromEntries(report.tests.map((test) => [test.id, test.status]));
/** Writes a file inside the nonce folder the runner was told about. */
const writes = (name: string, text: string | (() => Promise<string>)) => async (_: Cmd, dir: string | undefined): Promise<void> => {
  await writeFile(join(dir!, name), typeof text === "string" ? text : await text());
};

describe("pytest (junit through PYTEST_ADDOPTS)", () => {
  beforeEach(async () => { await put("tests/test_a.py", "x"); });
  it("adds the report to the variable the proof shell already sets, leaves the arguments, and reads the real report", async () => {
    const out = await go(cmd("pytest", ["-q"]), { exitCode: 1, write: writes("report.xml", () => sample("pytest-mixed.xml")) });
    expect(out.seen).toHaveLength(1);
    const options = out.seen[0]!.env!["PYTEST_ADDOPTS"]!;
    expect(options).toMatch(new RegExp(`^--junitxml=${reportsRoot}/[0-9a-f]{16}/report.xml -p no:cacheprovider$`, "u"));
    expect(out.seen[0]!.args).toEqual(["-q"]);
    expect(out.result.exitCode).toBe(1);
    const report = read(out.report);
    expect(report).toMatchObject({ kind: "junit", source: "rovara_flag", truncated: false, totals: { passed: 4, failed: 1, skipped: 1, error: 0 } });
    expect(idsOf(report)).toEqual({
      "tests/test_a.py::test_ok": "passed", "tests/test_a.py::test_bad": "failed", "tests/test_a.py::test_skipped": "skipped", "tests/test_a.py::test_p[1]": "passed", "tests/test_a.py::test_p[2]": "passed", "tests/test_a.py::TestK::test_in_class": "passed",
    });
    // Failing and errored tests come first, with their redacted one-line message.
    expect(report.tests[0]).toMatchObject({ id: "tests/test_a.py::test_bad", status: "failed" });
    expect(report.tests[0]!.message).toContain("assert (1 + 1) == 3");
    expect(CommandRunReportSchema.safeParse(report).success).toBe(true);
  });
  it("a collection error is an errored test, and the run (exit 2) agrees", async () => {
    const out = await go(cmd("python3", ["-m", "pytest"]), { exitCode: 2, write: writes("report.xml", () => sample("pytest-collection-error.xml")) });
    expect(read(out.report).totals).toEqual({ passed: 0, failed: 0, skipped: 0, error: 1 });
  });
  it("keeps a variable the command sets itself and only adds the report to it", async () => {
    const out = await go(cmd("pytest", [], { env: { PYTEST_ADDOPTS: "-x --maxfail=2", OTHER: "1" } }), { exitCode: 1, write: writes("report.xml", () => sample("pytest-mixed.xml")) });
    expect(out.seen[0]!.env).toEqual({ OTHER: "1", PYTEST_ADDOPTS: expect.stringMatching(/^-x --maxfail=2 --junitxml=\S+\/report\.xml$/u) as string });
  });
  it("does not add its report when the command names its own (an argument, its variable, or the plugin switched off)", async () => {
    for (const own of [cmd("pytest", ["--junitxml=out.xml"]), cmd("pytest", ["--junit-xml", "out.xml"]), cmd("pytest", ["-p", "no:junitxml"]), cmd("pytest", [], { env: { PYTEST_ADDOPTS: "--junitxml=x.xml" } })]) {
      const out = await go(own, { exitCode: 1 });
      expect(out.seen).toEqual([own]);
      expect(out.report).toEqual({ state: "none", reason: "flag_not_added" });
    }
  });
});

describe("vitest and jest (JSON through arguments)", () => {
  beforeEach(async () => { await put("package.json", JSON.stringify({ scripts: { test: "vitest run --coverage", unit: "jest --ci", chain: "vitest run && eslint .", piped: "vitest run | tee out.txt", other: "node check.js" } })); });
  it("vitest: adds the default and JSON reporters and reads the real report", async () => {
    const out = await go(cmd("vitest", ["run", "--dir", "test"]), { exitCode: 1, write: writes("vitest.json", async () => rooted(await sample("vitest-mixed.json"))) });
    expect(out.seen[0]!.args).toEqual(["run", "--dir", "test", "--reporter=default", "--reporter=json", expect.stringMatching(/^--outputFile\.json=\S+\/vitest\.json$/u) as string]);
    expect(out.result.exitCode).toBe(1);
    const report = read(out.report);
    expect(report).toMatchObject({ kind: "vitest-json", source: "rovara_flag", totals: { passed: 1, failed: 1, skipped: 1, error: 0 } });
    expect(idsOf(report)).toEqual({ "test/a.test.js::math adds": "passed", "test/a.test.js::math fails": "failed", "test/a.test.js::math skipped": "skipped" });
  });
  it("vitest: a suite that failed to load is an errored test", async () => {
    const out = await go(cmd("vitest", ["run"]), { exitCode: 1, write: writes("vitest.json", async () => rooted(await sample("vitest-load-error.json"))) });
    expect(read(out.report).totals.error).toBeGreaterThanOrEqual(1);
  });
  it("jest: adds the JSON report and reads the real one", async () => {
    const out = await go(cmd("jest", ["--ci"]), { exitCode: 1, write: writes("jest.json", async () => rooted(await sample("jest-mixed.json"))) });
    expect(out.seen[0]!.args).toEqual(["--ci", "--json", expect.stringMatching(/^--outputFile=\S+\/jest\.json$/u) as string]);
    expect(read(out.report)).toMatchObject({ kind: "jest-json", totals: { passed: 1, failed: 1, skipped: 1, error: 0 } });
    const load = await go(cmd("jest", []), { exitCode: 1, write: writes("jest.json", async () => rooted(await sample("jest-load-error.json"))) });
    expect(read(load.report).totals.error).toBeGreaterThanOrEqual(1);
  });
  it("a package script that is only the runner gets the flags forwarded (after `--` for npm); a script that is more than the runner does not, because the arguments would reach the wrong program", async () => {
    const ok = await go(cmd("npm", ["test"]), { exitCode: 1, write: writes("vitest.json", async () => rooted(await sample("vitest-mixed.json"))) });
    expect(ok.seen[0]!.args).toEqual(["test", "--", "--reporter=default", "--reporter=json", expect.stringMatching(/^--outputFile\.json=/u) as string]);
    expect(read(ok.report).kind).toBe("vitest-json");
    const pnpm = await go(cmd("pnpm", ["run", "test"]), { exitCode: 1, write: writes("vitest.json", async () => rooted(await sample("vitest-mixed.json"))) });
    expect(pnpm.seen[0]!.args.slice(0, 2)).toEqual(["run", "test"]);
    expect(pnpm.seen[0]!.args).not.toContain("--");
    for (const script of ["chain", "piped"]) {
      const out = await go(cmd("npm", ["run", script]), { exitCode: 1 });
      expect(out.seen).toEqual([cmd("npm", ["run", script])]);
      expect(out.report).toEqual({ state: "none", reason: "flag_not_added" });
    }
    // A script the table does not name as a runner is not a runner's command at all: nothing is recorded and nothing is changed.
    const other = await go(cmd("npm", ["run", "other"]), { exitCode: 0 });
    expect(other.seen).toEqual([cmd("npm", ["run", "other"])]);
    expect(other.report).toBeUndefined();
  });
  it("a package manager flag that moves to another package (a workspace, a prefix) is left alone: the script read here would be the wrong one", async () => {
    for (const args of [["test", "--workspace", "web"], ["--prefix", "web", "test"], ["--filter", "web", "test"]]) {
      const out = await go(cmd("npm", args), { exitCode: 1 });
      expect(out.seen).toEqual([cmd("npm", args)]);
    }
  });
  it("a command that names its own JSON report or reporter is left alone; one that names reporters keeps them and only gets the JSON one", async () => {
    for (const own of [cmd("vitest", ["run", "--reporter=json"]), cmd("vitest", ["run", "--outputFile=a.json"]), cmd("jest", ["--json"]), cmd("jest", ["--outputFile=a.json"])]) {
      const out = await go(own, { exitCode: 1 });
      expect(out.seen).toEqual([own]);
      expect(out.report).toEqual({ state: "none", reason: "flag_not_added" });
    }
    const kept = await go(cmd("vitest", ["run", "--reporter=verbose"]), { exitCode: 1 });
    expect(kept.seen[0]!.args.slice(0, 3)).toEqual(["run", "--reporter=verbose", "--reporter=json"]);
  });
  it("the flags go before a `--` that hands the rest to another program", async () => {
    const out = await go(cmd("vitest", ["run", "--", "src/x.test.ts"]), { exitCode: 1 });
    const at = out.seen[0]!.args.indexOf("--");
    expect(out.seen[0]!.args.slice(0, at)).toEqual(expect.arrayContaining(["--reporter=json"]));
    expect(out.seen[0]!.args.slice(at)).toEqual(["--", "src/x.test.ts"]);
  });
});

describe("go test (-json, the output is the report)", () => {
  it("adds -json right after `test`, reads the events, and gives every other reader the text `go test` prints", async () => {
    const events = await sample("go-test-mixed.jsonl");
    const out = await go(cmd("go", ["test", "./...", "-run", "Test"]), { exitCode: 1, stdout: events });
    expect(out.seen[0]!.args).toEqual(["test", "-json", "./...", "-run", "Test"]);
    const report = read(out.report);
    expect(report).toMatchObject({ kind: "go-json", source: "rovara_flag", totals: { passed: 1, failed: 1, skipped: 1, error: 0 } });
    expect(idsOf(report)).toEqual({ "example.com/app::TestAdd": "passed", "example.com/app::TestSub": "failed", "example.com/app::TestSkip": "skipped" });
    // The check's output reads as `go test`'s own text: the summary line and the failing line are at the start of a line, as the other readers expect.
    expect(out.result.stdout).toContain("--- FAIL: TestSub");
    expect(out.result.stdout).toMatch(/^FAIL\texample\.com\/app\t0\.003s$/mu);
    expect(out.result.stdout).not.toContain('"Action"');
    expect(out.result.exitCode).toBe(1);
  });
  it("a passing run's `ok pkg` line is back at the start of a line (the suite-pass rule's summary reader needs it)", async () => {
    const out = await go(cmd("go", ["test", "./..."]), { exitCode: 0, stdout: await sample("go-test-pass.jsonl") });
    expect(out.result.stdout).toMatch(/^ok {2}\texample\.com\/app\t0\.002s$/mu);
    expect(read(out.report).totals).toEqual({ passed: 1, failed: 0, skipped: 0, error: 0 });
  });
  it("`go -C dir test` gets the flag after `test`, and a command that already has -json is not changed and its output is not rewritten", async () => {
    expect((await go(cmd("go", ["-C", "svc", "test", "./..."]), { exitCode: 0 })).seen[0]!.args).toEqual(["-C", "svc", "test", "-json", "./..."]);
    const own = await go(cmd("go", ["test", "-json", "./..."]), { exitCode: 1, stdout: await sample("go-test-mixed.jsonl") });
    expect(own.seen[0]!.args).toEqual(["test", "-json", "./..."]);
    expect(own.result.stdout).toContain('"Action"');
    expect(read(own.report).source).toBe("customer_flag");
  });
  it("a flag after -args is not touched: the words after it are the test binary's", async () => {
    expect((await go(cmd("go", ["test", "./...", "-args", "-v"]), { exitCode: 0 })).seen[0]!.args).toEqual(["test", "-json", "./...", "-args", "-v"]);
  });
  it("an output that was cut (only the end of a command's output is kept) is no report", async () => {
    const events = await sample("go-test-mixed.jsonl");
    expect(readGoJson(events.slice(events.indexOf("\n") + 10))).toEqual({ ok: false, reason: "output_cut" });
    expect(readGoJson(events + " ".repeat(GO_OUTPUT_CUT_BYTES))).toEqual({ ok: false, reason: "output_cut" });
    expect(readGoJson("")).toEqual({ ok: false, reason: "missing" });
    // Cut at a whole line and kept under the size (redaction can shorten what is kept): a package's events begin before its `start`, in the first package kept or a later one.
    const second = events.replaceAll("example.com/app", "example.com/lib");
    const lines = `${events}${second}`.split("\n");
    expect(readGoJson(lines.slice(1).join("\n"))).toEqual({ ok: false, reason: "output_cut" });
    expect(readGoJson(lines.filter((line) => !line.includes('"start","Package":"example.com/lib"')).join("\n"))).toEqual({ ok: false, reason: "output_cut" });
    expect(readGoJson(`${events}${second}`)).toMatchObject({ ok: true });
    expect(goEventsAsText('build failed\n{"Action":"output","Output":"x\\n"}\n')).toBe("build failed\nx\n");
  });
});

describe("Gradle and Maven (the folders the build always writes; the command is not changed)", () => {
  const gradleFile = (dir: string) => async (): Promise<void> => { await put(`${dir}/build/test-results/test/TEST-com.example.CalcTest.xml`, await sample("gradle-TEST-CalcTest.xml")); };
  it("Gradle: reads build/test-results/<task> of the modules the run wrote", async () => {
    const out = await go(cmd("./gradlew", ["test", "--no-daemon"]), { exitCode: 1, write: gradleFile("app") });
    expect(out.seen).toEqual([cmd("./gradlew", ["test", "--no-daemon"])]);
    const report = read(out.report);
    expect(report).toMatchObject({ kind: "junit", source: "default_folder", totals: { passed: 1, failed: 1, skipped: 1, error: 0 } });
    expect(idsOf(report)).toEqual({ "com/example/CalcTest::adds()": "passed", "com/example/CalcTest::subtracts()": "failed", "com/example/CalcTest::notYet()": "skipped" });
  });
  it("Maven: reads target/surefire-reports", async () => {
    const out = await go(cmd("mvn", ["-B", "test"]), { exitCode: 1, write: async () => { await put("target/surefire-reports/TEST-com.example.CalcTest.xml", await sample("maven-TEST-CalcTest.xml")); } });
    expect(read(out.report)).toMatchObject({ kind: "junit", totals: { passed: 1, failed: 1, skipped: 0, error: 0 } });
  });
  it("a file the run did not write is never read: a committed fake report beside real results, or alone, is no report", async () => {
    const fake = '<testsuite name="x" tests="1" failures="0"><testcase name="fake" classname="x.Fake"/></testsuite>';
    await put("app/build/test-results/test/TEST-fake.xml", fake);
    const beside = await go(cmd("./gradlew", ["test"]), { exitCode: 1, write: gradleFile("app") });
    expect(beside.report).toEqual({ state: "none", reason: "stale_files" });
    const alone = await go(cmd("./gradlew", ["test"]), { exitCode: 0 });
    expect(alone.report).toEqual({ state: "none", reason: "not_written" });
  });
  it("a build that wrote nothing (it did not compile) is no report; a result file that is garbled is no report", async () => {
    expect((await go(cmd("mvn", ["test"]), { exitCode: 1 })).report).toEqual({ state: "none", reason: "not_written" });
    const garbled = await go(cmd("mvn", ["test"]), { exitCode: 1, write: async () => { await put("target/surefire-reports/TEST-a.xml", "<testsuite><testcase name="); } });
    expect(garbled.report).toEqual({ state: "none", reason: "unreadable" });
  });
  it("a checkout too large to look through before the run is no report (a folder missed before could hold files that look new after)", async () => {
    await put("target/surefire-reports/TEST-fake.xml", '<testsuite name="x" tests="1" failures="0"><testcase name="fake" classname="x.Fake"/></testsuite>');
    await mkdir(join(root, "pad"));
    for (let index = 0; index <= 20_000; index += 1) writeFileSync(join(root, "pad", `f${String(index)}`), "");
    const out = await go(cmd("mvn", ["test"]), { exitCode: 0, write: async () => { await rm(join(root, "pad"), { recursive: true }); } });
    expect(out.seen).toHaveLength(1);
    expect(out.report).toEqual({ state: "none", reason: "unreadable" });
  });
  it("a link in the report folder is not followed", async () => {
    await put("outside/TEST-secret.xml", await sample("maven-TEST-CalcTest.xml"));
    const out = await go(cmd("mvn", ["test"]), { exitCode: 1, write: async () => { await mkdir(join(root, "target/surefire-reports"), { recursive: true }); await symlink(join(root, "outside/TEST-secret.xml"), join(root, "target/surefire-reports/TEST-a.xml")); } });
    expect(out.report).toEqual({ state: "none", reason: "unreadable" });
  });
});

describe("dotnet, PHPUnit and RSpec", () => {
  it("dotnet: adds a trx logger and a results folder of Rovara's own (one .trx per test project), before any `--`", async () => {
    const out = await go(cmd("dotnet", ["test", "--no-build", "--", "RunConfiguration.MaxCpuCount=1"]), { exitCode: 1, write: async (_c, dir) => { await writeFile(join(dir!, "a.trx"), await sample("dotnet-mixed.trx")); await writeFile(join(dir!, "b.trx"), await sample("dotnet-mixed.trx")); } });
    const args = out.seen[0]!.args;
    expect(args.slice(0, 3)).toEqual(["test", "--no-build", "--logger"]);
    expect(args[3]).toBe("trx");
    expect(args[4]).toBe("--results-directory");
    expect(args.slice(6)).toEqual(["--", "RunConfiguration.MaxCpuCount=1"]);
    const report = read(out.report);
    expect(report).toMatchObject({ kind: "trx", totals: { passed: 2, failed: 2, skipped: 2, error: 0 } });
    expect(report.tests.map((test) => test.status).slice(0, 2)).toEqual(["failed", "failed"]);
  });
  it("dotnet: one project's report that cannot be read makes the whole report unread (a missing project must not read as all passed)", async () => {
    const out = await go(cmd("dotnet", ["test"]), { exitCode: 1, write: async (_c, dir) => { await writeFile(join(dir!, "a.trx"), await sample("dotnet-mixed.trx")); await writeFile(join(dir!, "b.trx"), "<TestRun><Results><UnitTestResult"); } });
    expect(out.report).toEqual({ state: "none", reason: "unreadable" });
  });
  it("dotnet: a project that names its own trx logger or results folder is left alone; another logger stays and trx is added beside it", async () => {
    for (const own of [cmd("dotnet", ["test", "--logger", "trx;LogFileName=a.trx"]), cmd("dotnet", ["test", "--logger=trx"]), cmd("dotnet", ["test", "--results-directory", "out"])]) {
      const out = await go(own, { exitCode: 1 });
      expect(out.seen).toEqual([own]);
    }
    const beside = await go(cmd("dotnet", ["test", "--logger", "console;verbosity=detailed"]), { exitCode: 0 });
    expect(beside.seen[0]!.args.slice(0, 3)).toEqual(["test", "--logger", "console;verbosity=detailed"]);
    expect(beside.seen[0]!.args).toContain("trx");
  });
  it("PHPUnit: adds --log-junit; `php artisan test` gets it too and is run again as it was when it refuses it; `--parallel` is left alone", async () => {
    const out = await go(cmd("vendor/bin/phpunit", ["--testsuite", "Unit"]), { exitCode: 1, write: writes("r.xml", () => sample("phpunit-junit.xml")) });
    expect(out.seen[0]!.args).toEqual(["--testsuite", "Unit", "--log-junit", expect.stringMatching(/\/r\.xml$/u) as string]);
    expect(read(out.report)).toMatchObject({ kind: "junit", totals: { passed: 1, failed: 1, skipped: 1, error: 0 } });
    // P4: `php artisan test` forwards `--log-junit` to PHPUnit; a run that refuses it (exits at once with no report) is run again as it was, and has no report.
    const artisan = await go(cmd("php", ["artisan", "test"]), { exitCode: 1 });
    expect(artisan.seen).toEqual([cmd("php", ["artisan", "test", "--log-junit", expect.stringMatching(/\/r\.xml$/u) as unknown as string]), cmd("php", ["artisan", "test"])]);
    expect(artisan.report?.state).toBe("none");
    // `--parallel` (another runner) is left alone.
    const parallel = await go(cmd("php", ["artisan", "test", "--parallel"]), { exitCode: 1 });
    expect(parallel.seen).toEqual([cmd("php", ["artisan", "test", "--parallel"])]);
  });
  it("RSpec: keeps a console formatter and adds the JSON one; a load error outside the examples is an errored test", async () => {
    const out = await go(cmd("rspec", ["spec"]), { exitCode: 1, write: writes("r.json", () => sample("rspec-mixed.json")) });
    expect(out.seen[0]!.args).toEqual(["spec", "--format", "progress", "--format", "json", "--out", expect.stringMatching(/\/r\.json$/u) as string]);
    const report = read(out.report);
    expect(report).toMatchObject({ kind: "rspec-json", totals: { passed: 1, failed: 1, skipped: 1, error: 0 } });
    expect(idsOf(report)).toEqual({ "spec/a_spec.rb::math adds": "passed", "spec/a_spec.rb::math fails": "failed", "spec/a_spec.rb::math skipped": "skipped" });
    const named = await go(cmd("rspec", ["--format", "documentation"]), { exitCode: 1 });
    expect(named.seen[0]!.args.slice(0, 2)).toEqual(["--format", "documentation"]);
    expect(named.seen[0]!.args.filter((word) => word === "progress")).toEqual([]);
    const load = await go(cmd("rspec", []), { exitCode: 1, write: writes("r.json", () => sample("rspec-load-error.json")) });
    expect(read(load.report).totals).toEqual({ passed: 0, failed: 0, skipped: 0, error: 1 });
    expect(parseRspecJson("{}")).toBeUndefined();
  });
});

describe("runners with no report to ask for, and commands that are not a runner", () => {
  it("cargo test has no structured report; nextest's flag waits for its config (T5): both run exactly as written", async () => {
    for (const [command, reason] of [[cmd("cargo", ["test"]), "no_runner_report"], [cmd("cargo", ["nextest", "run"]), "flag_not_added"]] as const) {
      const out = await go(command, { exitCode: 0 });
      expect(out.seen).toEqual([command]);
      expect(out.report).toEqual({ state: "none", reason });
    }
  });
  it("a command no runner row names is run as it is and leaves no row", async () => {
    const out = await go(cmd("make", ["test"]), { exitCode: 2 });
    expect(out.seen).toEqual([cmd("make", ["test"])]);
    expect(out.report).toBeUndefined();
    expect(out.result.exitCode).toBe(2);
  });
});

describe("trust: Rovara's folder, strict reading, agreement with the exit code", () => {
  beforeEach(async () => { await put("tests/test_a.py", "x"); });
  const pytest = (behaviour: Behaviour | Behaviour[], over: { now?: () => number } = {}) => go(cmd("pytest", []), behaviour, over);
  it("the report folder is a fresh folder under the side's report root, outside the checkout, and gone afterwards", async () => {
    let seen: string | undefined;
    await pytest({ exitCode: 1, write: async (command, dir) => { seen = dir; await writeFile(join(dir!, "report.xml"), await sample("pytest-mixed.xml")); expect(command.env!["PYTEST_ADDOPTS"]).toContain(dir!); } });
    expect(seen!.startsWith(`${reportsRoot}/`)).toBe(true);
    expect(seen!.startsWith(`${root}/`)).toBe(false);
    await expect(stat(seen!)).rejects.toThrow();
    expect(await readdir(reportsRoot)).toEqual([]);
    // A new folder for every run.
    const names = new Set<string>();
    for (let index = 0; index < 3; index += 1) await pytest({ write: async (_c, dir) => { names.add(dir!); } });
    expect(names.size).toBe(3);
  });
  it("a report that is a link is not followed (a link to a file outside the folder, and the folder replaced by a link)", async () => {
    await writeFile(join(base, "elsewhere.xml"), await sample("pytest-mixed.xml"));
    const viaFile = await pytest({ exitCode: 1, write: async (_c, dir) => { await symlink(join(base, "elsewhere.xml"), join(dir!, "report.xml")); } });
    expect(viaFile.report).toEqual({ state: "none", reason: "unreadable" });
    await mkdir(join(base, "other"), { recursive: true });
    await writeFile(join(base, "other", "report.xml"), await sample("pytest-mixed.xml"));
    const viaFolder = await pytest({ exitCode: 1, write: async (_c, dir) => { await rm(dir!, { recursive: true }); await symlink(join(base, "other"), dir!); } });
    expect(viaFolder.report?.state).toBe("none");
  });
  it("a report over the size cap, a truncated one, one in another format, and an empty one are no report", async () => {
    for (const text of ["x".repeat(8 * 1024 * 1024 + 1), (await sample("pytest-mixed.xml")).slice(0, 400), '{"not":"junit"}', "", '<testsuites name="empty"></testsuites>']) {
      const out = await pytest({ exitCode: 1, write: writes("report.xml", text) });
      expect(out.report).toEqual({ state: "none", reason: "unreadable" });
      expect(out.result.exitCode).toBe(1);
    }
  });
  it("a run that wrote no report is `not_written` and is not run again when it passed", async () => {
    const out = await pytest({ exitCode: 0 });
    expect(out.report).toEqual({ state: "none", reason: "not_written" });
    expect(out.seen).toHaveLength(1);
  });
  it("a report that disagrees with the exit code is trusted by neither: a failing test in a passing run, and no failing test in a failing run", async () => {
    const passingRun = await pytest({ exitCode: 0, write: writes("report.xml", () => sample("pytest-mixed.xml")) });
    expect(passingRun.report).toEqual({ state: "none", reason: "disagrees_with_exit" });
    const allPassed = '<testsuites><testsuite tests="1"><testcase classname="tests.test_a" name="test_ok"/></testsuite></testsuites>';
    const failingRun = await pytest({ exitCode: 1, write: writes("report.xml", allPassed) });
    expect(failingRun.report).toEqual({ state: "none", reason: "disagrees_with_exit" });
    expect(agreesWithExit(null, { failed: 0, error: 0 })).toBe(false);
    expect(read((await pytest({ exitCode: 0, write: writes("report.xml", allPassed) })).report).totals.passed).toBe(1);
  });
  it("a flag the runner refuses: no report, a non-zero exit, and fast: the check is run again WITHOUT it, and that run is the result", async () => {
    const original = cmd("pytest", ["-q"]);
    const out = await go(original, [{ exitCode: 4 }, { exitCode: 0, stdout: "5 passed in 0.1s" }]);
    expect(out.seen).toHaveLength(2);
    expect(out.seen[1]).toEqual(original);
    expect(out.result).toEqual({ exitCode: 0, timedOut: false, stdout: "5 passed in 0.1s", stderr: "" });
    expect(out.report).toEqual({ state: "none", reason: "flag_refused" });
  });
  it("a run that crashed late is not run again (its result stands), and a command that timed out never is", async () => {
    let clock = 0;
    const slow = await pytest([{ exitCode: 1, write: async () => { clock += 80_000; } }, { exitCode: 0 }], { now: () => clock });
    expect(slow.seen).toHaveLength(1);
    expect(slow.result.exitCode).toBe(1);
    expect(slow.report).toEqual({ state: "none", reason: "not_written" });
    const timedOut = await pytest([{ exitCode: -1, timedOut: true }, { exitCode: 0 }]);
    expect(timedOut.seen).toHaveLength(1);
    expect(timedOut.result.timedOut).toBe(true);
    expect(timedOut.report).toEqual({ state: "none", reason: "timed_out" });
  });
  it("a run with no exit code (stopped or killed) or one the runner refused to start is never run again", async () => {
    const stopped = await pytest([{ exitCode: null }, { exitCode: 0 }]);
    expect(stopped.seen).toHaveLength(1);
    expect(stopped.result.exitCode).toBeNull();
    expect(stopped.report).toEqual({ state: "none", reason: "not_written" });
    const refused = await pytest([{ exitCode: 1, refused: "the round is sealed" }, { exitCode: 0 }]);
    expect(refused.seen).toHaveLength(1);
    expect(refused.result.exitCode).toBe(1);
  });
  it("an unwritable report folder runs the command as written", async () => {
    const original = cmd("pytest", ["-q"]);
    const fake = runner({ exitCode: 1 });
    const out = await runWithReport({ command: original, folders: { rootPath: root, reportsRoot: join(base, "no-such-folder") }, run: fake.run });
    expect(fake.seen).toEqual([original]);
    expect(out.report).toEqual({ state: "none", reason: "flag_not_added" });
  });
  it("what the pack keeps is bounded: a report of 6 000 tests keeps the limit and says it is cut, the totals count all of them; an id that is not valid is counted and not listed", async () => {
    const cases = Array.from({ length: 6_000 }, (_, index) => `<testcase classname="tests.test_a" name="t${String(index)}"/>`).join("") + '<testcase classname="tests.test_a" name="bad&#x202E;name"/>' + '<testcase classname="tests.test_a" name="broken"><failure message="boom"/></testcase>';
    const out = await pytest({ exitCode: 1, write: writes("report.xml", `<testsuites><testsuite>${cases}</testsuite></testsuites>`) });
    const report = read(out.report);
    expect(report.totals).toEqual({ passed: 6_001, failed: 1, skipped: 0, error: 0 });
    expect(report.tests).toHaveLength(COMMAND_RUN_TESTS_MAX);
    expect(report.truncated).toBe(true);
    // The failing test is first, whatever the cut.
    expect(report.tests[0]).toMatchObject({ id: "tests/test_a.py::broken", status: "failed" });
    expect(CommandRunReportSchema.safeParse(report).success).toBe(true);
  });
  it("the same report on two sides has the same digest; different reports differ", async () => {
    const one = read((await pytest({ exitCode: 1, write: writes("report.xml", () => sample("pytest-mixed.xml")) })).report);
    const two = read((await pytest({ exitCode: 1, write: writes("report.xml", () => sample("pytest-mixed.xml")) })).report);
    const other = read((await pytest({ exitCode: 1, write: writes("report.xml", async () => (await sample("pytest-mixed.xml")).replace("test_ok", "test_zz")) })).report);
    expect(one.digest).toBe(two.digest);
    expect(other.digest).not.toBe(one.digest);
  });
  it("a failure message is one redacted line of at most 300 characters", () => {
    // The key shape is put together here so this file holds no literal one for a secret scan to find.
    const key = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    expect(messageOf(`boom ${"x".repeat(500)}\nsecond line ${key}`)).toHaveLength(300);
    expect(messageOf("a\n\n  b\tc")).toBe("a b c");
    expect(messageOf(`key ${key} end`)).not.toContain(key);
  });
});

describe("the parsers read what the runners really wrote", () => {
  it("each real sample parses with the shared reader to the counts the runner printed", async () => {
    expect(parseTestReport(await sample("pytest-mixed.xml"), "junit")).toMatchObject({ total: 6, passed: 4, failed: 1, skipped: 1 });
    expect(parseTestReport(await sample("vitest-mixed.json"), "json")).toMatchObject({ total: 3, passed: 1, failed: 1, skipped: 1 });
    expect(parseTestReport(await sample("jest-mixed.json"), "json")).toMatchObject({ total: 3, passed: 1, failed: 1, skipped: 1 });
    expect(parseRspecJson(await sample("rspec-mixed.json"))).toMatchObject({ total: 3, passed: 1, failed: 1, skipped: 1 });
  });
});

const execFileAsync = promisify(execFile);
const vitestBinary = join(dirname(fileURLToPath(import.meta.url)), "../../node_modules/.bin/vitest");
describe("a live run: vitest, with and without the flags (same exit code, same tests)", () => {
  it("runs the repository's own vitest on a failing project: the exit code is the same with Rovara's flags, and the report agrees with it", async () => {
    await put("package.json", JSON.stringify({ name: "p", private: true, type: "module" }));
    await put("test/a.test.js", 'import { it, expect, describe } from "vitest";\ndescribe("math", () => { it("adds", () => expect(1 + 1).toBe(2)); it("fails", () => expect(1 + 1).toBe(3)); it.skip("skipped", () => {}); });\n');
    await symlink(join(dirname(vitestBinary), ".."), join(root, "node_modules"));
    const environment = { PATH: process.env["PATH"] ?? "", HOME: base, CI: "1" };
    const runIt = async (command: Cmd): Promise<RunOutput> => {
      const done = await execFileAsync(command.executable, command.args, { cwd: root, env: { ...environment, ...command.env }, maxBuffer: 1 << 24 }).then((ok) => ({ code: 0, stdout: ok.stdout }), (error: { code?: number; stdout?: string }) => ({ code: error.code ?? 1, stdout: error.stdout ?? "" }));
      return { exitCode: done.code, timedOut: false, stdout: done.stdout, stderr: "" };
    };
    const plain = await runIt(cmd(vitestBinary, ["run"]));
    const out = await runWithReport({ command: cmd(vitestBinary, ["run"]), folders: { rootPath: root, reportsRoot }, run: (command) => runIt(command as never) });
    expect(plain.exitCode).toBe(1);
    expect(out.result.exitCode).toBe(plain.exitCode);
    expect(read(out.report)).toMatchObject({ kind: "vitest-json", totals: { passed: 1, failed: 1, skipped: 1, error: 0 } });
  }, 120_000);
});
