// P3 fixtures: a fake test runner that reads the files it finds (so a run on the original code really sees the original code, through the in-place swap) and, like the clean round's runners, keeps a STRUCTURED report of its last
// command (`CheckRunners.lastReport`). Test support only.
//
// A test file is any `tests/**/*.spec.txt` (or a Java-like `src/test/**/*Test.txt`). Its lines:
//   requires: <path>          the file must exist, else the whole file cannot load (a compile or import error)
//   requires: dep:<name>      package.json must name <name> (a dependency the build files bring in)
//   test <name>: <path> has "<text>"   one test: passes when the file holds the text
//   skip <name>               one skipped test
import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { CommandRun, CommandRunReport, ProjectCommand, TestResult } from "../../packages/contracts/src/index.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";

export interface ReportingRunnerOptions {
  /** What a run prints when a test file cannot load (default: a javac line). */
  loadText?: string;
  /** What a run prints for a failed test (default: an assertion). `odd` prints words no pattern knows. */
  failText?: string;
  /** The runner writes NO report when a file cannot load (Gradle, Maven: the test classes never compiled). */
  noReportOnLoadError?: boolean;
  /** No structured report at all (cargo test). */
  noReport?: boolean;
  /** The test ids that fail on the given run (1-based), whatever the files say: a flaky test. */
  flaky?: (run: number) => readonly string[];
  /** Replaces the report this run gives (a report test code faked, one that disagrees with the exit code). */
  forge?: (run: number, report: CommandRunReport, exitCode: number) => CommandRunReport;
}

export interface ReportingRunner extends CheckRunners { begun: string[]; runs: () => number; roots: string[] }

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

async function testFiles(root: string, folder: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const name of await readdir(at).catch(() => [] as string[])) {
      const path = join(at, name);
      const info = await stat(path).catch(() => undefined);
      if (info?.isDirectory() === true) await walk(path);
      else if (/\.spec\.txt$|Test\.txt$/u.test(name)) found.push(relative(root, path));
    }
  };
  await walk(join(root, folder));
  return found.sort();
}

/** A real report holds times and a timestamp, so two runs never write the same bytes: the run number stands in for them. */
const digestOf = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function reportingRunner(root: string, options: ReportingRunnerOptions = {}): ReportingRunner {
  let runs = 0;
  let last: CommandRunReport | undefined;
  const begun: string[] = [];
  const roots: string[] = [];
  return {
    begun, roots, runs: () => runs,
    beginCheck(checkId) { begun.push(checkId); },
    lastReport: () => last,
    async runProjectCommand(command: ProjectCommand) {
      runs += 1;
      roots.push(root);
      const at = join(root, command.cwd);
      const flaky = new Set(options.flaky?.(runs) ?? []);
      const tests: TestResult[] = [];
      const lines: string[] = [];
      let loadError = false;
      const packageJson = await readFile(join(at, "package.json"), "utf8").catch(() => "");
      for (const file of [...await testFiles(at, "tests"), ...await testFiles(at, "src/test")]) {
        const text = await readFile(join(at, file), "utf8");
        const missing: string[] = [];
        for (const match of text.matchAll(/^requires: (\S+)$/gmu)) {
          const need = match[1]!;
          if (need.startsWith("dep:") ? !packageJson.includes(`"${need.slice(4)}"`) : !(await exists(join(at, need)))) missing.push(need);
        }
        if (missing.length > 0) {
          loadError = true;
          tests.push({ id: file, status: "error", message: `cannot load ${missing.join(", ")}` });
          lines.push(options.loadText ?? `${file}:3: error: cannot find symbol\n  symbol:   ${missing[0]!}`);
          continue;
        }
        for (const match of text.matchAll(/^test (\w+): (\S+) has "([^"]*)"$/gmu)) {
          const id = `${file}::${match[1]!}`;
          const holds = (await readFile(join(at, match[2]!), "utf8").catch(() => "")).includes(match[3]!);
          const passed = holds && !flaky.has(id);
          tests.push({ id, status: passed ? "passed" : "failed" });
          if (!passed) lines.push(options.failText === "odd" ? `boom ${id} went sideways` : options.failText ?? `FAIL ${id}\nAssertionError: expected "${match[3]!}"`);
        }
        for (const match of text.matchAll(/^skip (\w+)$/gmu)) tests.push({ id: `${file}::${match[1]!}`, status: "skipped" });
      }
      const failed = tests.some((test) => test.status === "failed" || test.status === "error");
      const exitCode = failed ? 1 : 0;
      const totals = { passed: 0, failed: 0, skipped: 0, error: 0 };
      for (const test of tests) totals[test.status] += 1;
      const read: CommandRunReport = { state: "read", kind: "junit", source: "rovara_flag", totals, tests, truncated: false, digest: digestOf({ tests, run: runs }) };
      const report: CommandRunReport = options.noReport === true ? { state: "none", reason: "no_runner_report" } : loadError && options.noReportOnLoadError === true ? { state: "none", reason: "not_written" } : read;
      last = options.forge === undefined ? report : options.forge(runs, report, exitCode);
      return { exitCode, timedOut: false, stdout: failed ? lines.join("\n") : `${String(totals.passed)} passed\n`, stderr: "" };
    },
    async runAgentCommand(): Promise<never> { throw new Error("no agent commands in a project-check proof"); },
  };
}

/** The head row the clean round would keep for a check: the runner's report of its run on the candidate (the repository's working tree). */
export async function headRowOf(runner: ReportingRunner, command: ProjectCommand, checkId = "readiness:0"): Promise<CommandRun> {
  const result = await runner.runProjectCommand(command, new AbortController().signal);
  const report = runner.lastReport!()!;
  return { checkId, side: "head", exitCode: result.exitCode, report };
}

/** The same runner as the coding run's sandbox sees it: no structured report (the report flag is only added in the clean round). */
export function withoutReports(runner: ReportingRunner): CheckRunners {
  const rest: CheckRunners = { ...runner };
  delete rest.lastReport;
  return rest;
}
