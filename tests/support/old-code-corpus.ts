// B1 corpus support (DEEP-CHECK-1215 cluster C, "Verify"): the runner outputs of the old-code measurement, kept RAW (the runner's own stdout, stderr, exit code and the report file it wrote: JUnit XML, vitest JSON, `go test -json`
// events), and replayed through the worker's real comparison (`runTestProof`, `runWithReport`, the stack table's runner rows). Shared by the corpus generator (scripts/proof-corpus/old-code-corpus.ts, which runs the real
// runners) and the corpus test (tests/unit/proof/old-code-corpus.test.ts, which replays them). Test support only.
//
// A run is told by the files it saw (the SIDE: H head, B the old code with the change's tests, C the old code, BH B with the change's build files), never by the order of runs, so a replay serves exactly what the real runner
// printed on the same files, and a run the recording does not have is a test failure, not a guess.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { CommandRunReport, ProjectCommand } from "../../packages/contracts/src/index.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { runWithReport, type RunOutput } from "../../packages/worker/src/verification/runner-reports.js";
import { changedTestFiles } from "../../packages/worker/src/verification/test-proof.js";

export type Side = "H" | "B" | "C" | "BH";

/** One run as the runner did it: the command's own words (before Rovara's report flag), what it printed, and the report file the flag made it write (its name in the report folder, and its text). */
export interface RecordedRun {
  side: Side;
  executable: string;
  args: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  report?: { file: string; text: string };
}

export interface CorpusCase {
  id: string;
  language: "node" | "python" | "go" | "rust" | "java" | "kotlin" | "ruby";
  runner: string;
  /** `local-real`: this corpus's generator ran the real runner. `beta-real`: B's bytes are a beta run's own (E2E 1215b/c), the other sides in the runner's documented shape. `shape`: every side in the runner's shape (no toolchain here). */
  source: "local-real" | "beta-real" | "shape";
  /** Held out: never looked at while the rule was tuned; its accuracy is reported on its own. */
  heldOut: boolean;
  /** What the case is (and, for an adversarial case, what could fool a reader). */
  note: string;
  /** The truth: the change's tests really fail without the change's code (`proves`), or they do not, or nothing can tell (`does_not_prove`). */
  truth: "proves" | "does_not_prove";
  /** The reading the design must give (a fail-safe "could not run" where no measurement exists: then `truth` and `expected` differ, and the case counts as a miss, never as false proof). */
  expected: { verdict: string; reason: string };
  command: ProjectCommand;
  base: Record<string, string>;
  head: Record<string, string | null>;
  /** No structured report on any side (the coding run's sandbox, or a runner with none). */
  noReports?: boolean;
  runs: RecordedRun[];
}

const SKIPPED_FOLDERS = new Set([".git", "node_modules", "__pycache__", ".pytest_cache", "target", "build", ".gradle"]);

/** The files of a folder (not the runners' caches), as a sorted path-to-content map. */
export async function filesOf(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (at: string): Promise<void> => {
    for (const name of (await readdir(at)).sort()) {
      if (SKIPPED_FOLDERS.has(name)) continue;
      const path = join(at, name);
      const info = await stat(path);
      if (info.isDirectory()) await walk(path);
      else files.set(relative(root, path).split("\\").join("/"), await readFile(path, "utf8"));
    }
  };
  await walk(root);
  return files;
}

/** The digest of a file map (the side a tree is). */
export const digestOfFiles = (files: ReadonlyMap<string, string>): string => createHash("sha256").update(JSON.stringify([...files.entries()].sort(([a], [b]) => a.localeCompare(b)))).digest("hex");

/** The four trees a proof can show, as digests: head, the old code, the old code with the change's tests and test support, and that with the change's build files too. */
export async function sideDigests(repository: { directory: string; startCommit: string; candidateTreeSha: string }, base: Record<string, string>, head: Record<string, string | null>): Promise<Map<string, Side>> {
  const changed = await changedTestFiles(repository);
  const headFiles = new Map(Object.entries(base));
  for (const [path, content] of Object.entries(head)) { if (content === null) headFiles.delete(path); else headFiles.set(path, content); }
  const overlay = (paths: readonly string[]): Map<string, string> => {
    const shown = new Map(Object.entries(base));
    for (const path of paths) { const content = headFiles.get(path); if (content === undefined) shown.delete(path); else shown.set(path, content); }
    return shown;
  };
  const tests = [...changed.paths, ...changed.support];
  return new Map<string, Side>([
    [digestOfFiles(headFiles), "H"], [digestOfFiles(new Map(Object.entries(base))), "C"], [digestOfFiles(overlay(tests)), "B"], [digestOfFiles(overlay([...tests, ...changed.build])), "BH"],
  ].reverse() as Array<[string, Side]>);
}

export async function sideOf(directory: string, digests: ReadonlyMap<string, Side>): Promise<Side | undefined> {
  return digests.get(digestOfFiles(await filesOf(directory)));
}

/** The runners of one case: every project command is answered by `answer` (a real process, or a recording), through the worker's real report flags and readers, and its structured report is kept as the clean round keeps it. */
export function corpusRunners(directory: string, reportsRoot: string, answer: (side: Side | undefined, command: ProjectCommand, flagged: ProjectCommand, reportFolder: string | undefined) => Promise<RunOutput>, digests: ReadonlyMap<string, Side>, reports: boolean): CheckRunners & { lastReport: () => CommandRunReport | undefined } {
  let last: CommandRunReport | undefined;
  return {
    lastReport: () => last,
    async runProjectCommand(command) {
      const side = await sideOf(directory, digests);
      if (!reports) { last = undefined; return answer(side, command, command, undefined); }
      const ran = await runWithReport({ command, folders: { rootPath: directory, reportsRoot }, run: async (flagged) => answer(side, command, flagged, await newestFolder(reportsRoot)) });
      last = ran.report;
      return ran.result;
    },
    async runAgentCommand(): Promise<never> { throw new Error("no agent commands in the old-code corpus"); },
  };
}

/** The report folder `runWithReport` made for this run (the one subfolder of the reports root; it removes each after reading). */
async function newestFolder(reportsRoot: string): Promise<string | undefined> {
  const names = await readdir(reportsRoot).catch(() => [] as string[]);
  return names.length === 1 ? join(reportsRoot, names[0]!) : undefined;
}

/** A replayed run: what the recording says the runner printed for this side and these words, with its report file written where the flag asked. Undefined: no such recording. */
export async function replayed(runs: readonly RecordedRun[], side: Side | undefined, command: ProjectCommand, reportFolder: string | undefined, root: string): Promise<RunOutput | undefined> {
  const run = runs.find((one) => one.side === side && one.executable === command.executable && JSON.stringify(one.args) === JSON.stringify(command.args));
  if (run === undefined) return undefined;
  const placed = (text: string): string => text.replaceAll("@@ROOT@@", root).replaceAll("@@REPORTS@@", reportFolder ?? "/reports");
  if (run.report !== undefined && run.report.file.includes("/")) {
    // A build tool's own report folder (Gradle `build/test-results/test`, Maven `target/surefire-reports`), relative to the check's folder: the test task clears it and writes it again.
    const folder = join(root, command.cwd, dirname(run.report.file));
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    await writeFile(join(root, command.cwd, run.report.file), placed(run.report.text));
  } else if (run.report !== undefined && reportFolder !== undefined) await writeFile(join(reportFolder, run.report.file), placed(run.report.text));
  return { exitCode: run.exitCode, timedOut: false, stdout: placed(run.stdout), stderr: placed(run.stderr) };
}
