// B1 corpus generator (DEEP-CHECK-1215 cluster C, "Verify"): runs the REAL test runners of this machine (Node's node:test, Vitest, pytest, Python's unittest, Ruby's minitest) through the worker's real old-code comparison
// (`runTestProof`: H, then B, C and BH as the rule asks, with the stack table's report flags), and keeps every run RAW in tests/fixtures/old-code-corpus/<id>.json for tests/unit/proof/old-code-corpus.test.ts to replay.
// It also keeps the run of the check's own command on the old code (today's control), so the same corpus measures the reading before this change.
//
// Usage: PATH=<node 22>:<a python with pytest>:$PATH npx tsx scripts/proof-corpus/old-code-corpus.ts [case-id ...]
// Toolchains this machine does not have (Go, Rust, a JDK) are not generated here: their cases are kept by hand from beta runs' own bytes and the runners' documented shapes (`source` says which).
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CommandRun, ProjectCommand, TestProof } from "../../packages/contracts/src/index.js";
import type { RunOutput } from "../../packages/worker/src/verification/runner-reports.js";
import { runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { corpusRunners, digestOfFiles, sideDigests, type CorpusCase, type RecordedRun, type Side } from "../../tests/support/old-code-corpus.js";
import { passedEntry, repositoryWithCandidate } from "../../tests/support/test-proof-fixture.js";
import { CASES, type CaseDefinition } from "./old-code-cases.js";

const OUT = join(import.meta.dirname, "../../tests/fixtures/old-code-corpus");
const OUTPUT_MAX = 16_000;

/** Runs one command for real in `cwd`, with this case's toggles in the environment; the report file the flag asked for is read before `runWithReport` removes its folder. */
function realRun(directory: string, toggles: Record<string, string>, reportFolder: string | undefined, captured: { report?: { file: string; text: string } }) {
  return (command: ProjectCommand): Promise<RunOutput> => new Promise((done) => {
    const child = spawn(command.executable, command.args, {
      cwd: join(directory, command.cwd), env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1", PYTHONDONTWRITEBYTECODE: "1", ...toggles, ...(command.env ?? {}) },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), command.timeoutSeconds * 1_000);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("close", (code) => {
      clearTimeout(timer);
      void (async () => {
        if (reportFolder !== undefined) {
          const names = await readdir(reportFolder).catch(() => [] as string[]);
          if (names.length === 1) captured.report = { file: names[0]!, text: await readFile(join(reportFolder, names[0]!), "utf8") };
        }
        done({ exitCode: code, timedOut: false, stdout, stderr });
      })();
    });
  });
}

const cut = (text: string): string => (text.length <= OUTPUT_MAX ? text : text.slice(-OUTPUT_MAX));
/** What a run printed, with this machine's folders taken out: the checkout is `@@ROOT@@` (the replay puts its own back), the report folder `@@REPORTS@@`, the home folder `~`. */
const scrubbed = (text: string, roots: readonly string[], reportsRoot: string): string => {
  let out = text;
  for (const root of roots) out = out.replaceAll(root, "@@ROOT@@").replaceAll(root.replace(/^\/private/u, ""), "@@ROOT@@");
  out = out.replaceAll(reportsRoot, "@@REPORTS@@").replaceAll(reportsRoot.replace(/^\/private/u, ""), "@@REPORTS@@");
  return process.env.HOME === undefined ? out : out.replaceAll(process.env.HOME, "~");
};

async function generate(definition: CaseDefinition): Promise<CorpusCase> {
  const made = await repositoryWithCandidate(definition.base, definition.head);
  const reportsRoot = await mkdtemp(join(tmpdir(), "b1-reports-"));
  const toggleDir = await mkdtemp(join(tmpdir(), "b1-toggles-"));
  const toggles = { B1_COUNTER: join(toggleDir, "counter"), B1_BROKEN: join(toggleDir, "broken") };
  const digests = await sideDigests(made, definition.base, definition.head);
  const runs: RecordedRun[] = [];
  let root = made.directory;
  const answer = async (side: Side | undefined, command: ProjectCommand, flagged: ProjectCommand, reportFolder: string | undefined): Promise<RunOutput> => {
    if (side === undefined) throw new Error(`${definition.id}: a run on files that are no side`);
    const captured: { report?: { file: string; text: string } } = {};
    const result = await realRun(root, toggles, reportFolder, captured)(flagged);
    const clean = (text: string) => scrubbed(text, [root], reportsRoot);
    runs.push({ side, executable: command.executable, args: [...command.args], exitCode: result.exitCode, stdout: cut(clean(result.stdout)), stderr: cut(clean(result.stderr)), ...(captured.report === undefined ? {} : { report: { file: captured.report.file, text: clean(captured.report.text) } }) });
    return result;
  };
  const runners = corpusRunners(made.directory, reportsRoot, answer, digests, definition.noReports !== true);
  const command: ProjectCommand = { cwd: ".", timeoutSeconds: 120, ...definition.command };
  // H: the clean round's run of the check on the candidate.
  const head = await runners.runProjectCommand(command, new AbortController().signal);
  if (head.exitCode !== 0) throw new Error(`${definition.id}: the check does not pass on head:\n${head.stdout}\n${head.stderr}`);
  const headRow: CommandRun = { checkId: "readiness:0", side: "head", exitCode: head.exitCode, report: runners.lastReport() ?? { state: "none", reason: "no_runner_report" } };
  // A case whose old code breaks in this environment after head ran (an unrelated build failure).
  if (definition.breakAfterHead === true) await writeFile(toggles.B1_BROKEN, "1");
  const proof: TestProof = await runTestProof({
    plan: { source: "project", readiness: [command], projectBefore: ["unknown"] }, newEntries: [{ ...passedEntry("readiness:0", [command.executable, ...command.args].join(" ")), output: head.stdout }], runners,
    repositories: [{ repositoryId: "fx", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }], candidateDigest: "c".repeat(64), rootPath: made.directory,
    signal: new AbortController().signal, budgetMs: 600_000, ...(definition.noReports === true ? {} : { headReports: [headRow] }),
  });
  // Today's control: the check's own command on the old code (kept so the same corpus reads the rule before this change too).
  const same = (run: RecordedRun) => run.side === "C" && JSON.stringify(run.args) === JSON.stringify(command.args);
  if (runs.some((run) => run.side === "C") && !runs.some(same)) {
    const oldDirectory = realpathSync(await mkdtemp(join(tmpdir(), "b1-old-")));
    for (const [path, text] of Object.entries(definition.base)) { await mkdir(dirname(join(oldDirectory, path)), { recursive: true }); await writeFile(join(oldDirectory, path), text); }
    root = oldDirectory;
    await corpusRunners(oldDirectory, reportsRoot, answer, new Map([[digestOfFiles(new Map(Object.entries(definition.base))), "C" as const]]), definition.noReports !== true).runProjectCommand(command, new AbortController().signal);
    await rm(oldDirectory, { recursive: true, force: true });
  }
  await Promise.all([made.directory, reportsRoot, toggleDir].map((path) => rm(path, { recursive: true, force: true })));
  const items = proof.items.map((item) => `${item.granularity} ${item.verdict} ${item.reason}${item.test === undefined ? "" : ` ${item.test}`}`);
  console.log(`${definition.id}: ${items.join(" | ")}`);
  const { breakAfterHead: _breakAfterHead, ...rest } = definition;
  void _breakAfterHead;
  return { ...rest, command, source: "local-real", runs };
}

const wanted = new Set(process.argv.slice(2));
await mkdir(OUT, { recursive: true });
for (const definition of CASES) {
  if (wanted.size > 0 && !wanted.has(definition.id)) continue;
  const corpusCase = await generate(definition);
  const path = join(OUT, `${definition.id}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(corpusCase, null, 1)}\n`);
}
