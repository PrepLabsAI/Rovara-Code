// Batch RE (owner 12-20, DEEP-CHECK-FU-1220 Issue 2a and 2b). What a coding run keeps of its clean proof round's per-test reports (`saveCleanRoundTests`), and the two different reasons a run-inclusion row can have for
// "Couldn't check" (no per-test report at all, a report that names no test's file). The trust rules of the CHECKS stage's fallback read hold exactly: Rovara's own report only, the head side only, whole reports only, the first run of
// each check, and only for the code the checks ran on. Each case names the mutant it kills.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EvidenceRawSchema, RUN_RECORD_WORDS, createCandidateManifest, runRecordProofOf, type CandidateRepository, type CheckEntry, type CommandRun, type CommandRunReport, type ProjectCommand, type RunInclusionRun } from "../../packages/contracts/src/index.js";
import type { WorkerArtifact } from "../../packages/worker/src/artifacts.js";
import { saveCleanRoundTests } from "../../packages/worker/src/verification/evidence-raw.js";
import { passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const NEW_FILE = "test/clamp.test.js";
type Read = Extract<CommandRunReport, { state: "read" }>;
const read = (ids: string[], more: Partial<Read> = {}): Read => ({ state: "read", kind: "junit", source: "rovara_flag", totals: { passed: ids.length, failed: 0, skipped: 0, error: 0 }, tests: ids.map((id) => ({ id, status: "passed" as const })), truncated: false, digest: "a".repeat(64), ...more });
const row = (checkId: string, report: CommandRunReport, side: CommandRun["side"] = "head"): CommandRun => ({ checkId, side, exitCode: 0, report });
const TEST: ProjectCommand = { cwd: ".", executable: "npm", args: ["run", "test"], timeoutSeconds: 60 };
const LINT: ProjectCommand = { cwd: ".", executable: "eslint", args: ["."], timeoutSeconds: 60 };
const OLD = ["test/math.test.js::adds", "test/math.test.js::subtracts"];
const NEW = [`${NEW_FILE}::clamp below`, `${NEW_FILE}::clamp above`];

const cleanup: string[] = [];
let scratch = "";
beforeAll(async () => { scratch = await realpath(await mkdtemp(join(tmpdir(), "re-evidence-"))); });
afterAll(async () => { await rm(scratch, { recursive: true, force: true }); await Promise.all(cleanup.map((directory) => rm(directory, { recursive: true, force: true }))); });

async function setup() {
  const made = await repositoryWithCandidate({ "package.json": "{}\n", "test/math.test.js": "// old\n" }, { [NEW_FILE]: "// new\n" });
  cleanup.push(made.directory);
  const candidateBefore: CandidateRepository[] = [{ repositoryId: "app", commitSha: made.candidateCommit, treeSha: made.candidateTreeSha }];
  const repositories = [{ repositoryId: "app", directory: made.directory, baseCommitSha: made.startCommit }];
  return { made, candidateBefore, repositories };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Runs the saver and returns the file it wrote (parsed), or undefined when it wrote none. */
async function saved(where: Setup, input: { commands?: ProjectCommand[]; entries?: CheckEntry[]; reports: CommandRun[]; comparedDigest?: string }): Promise<{ wrote: boolean; raw: ReturnType<typeof EvidenceRawSchema.parse> | undefined; files: WorkerArtifact[] }> {
  const files: WorkerArtifact[] = [];
  const wrote = await saveCleanRoundTests({ sink: async (artifact) => { files.push(artifact); }, commands: input.commands ?? [TEST], entries: input.entries ?? [passedEntry("readiness:0", "npm run test")], reports: input.reports, repositories: where.repositories, candidateBefore: where.candidateBefore, comparedDigest: input.comparedDigest ?? createCandidateManifest(where.candidateBefore).digest });
  return { wrote, raw: files[0] === undefined ? undefined : EvidenceRawSchema.parse(JSON.parse(files[0].content)), files };
}
const namesOf = (raw: Awaited<ReturnType<typeof saved>>["raw"], checkId = "readiness:0") => (raw?.checks.find((check) => check.checkId === checkId)?.tests?.names ?? []).map((name) => name.name);

describe("a coding run keeps the clean round's per-test report as evidence (DEEP-CHECK-FU-1220 Issue 2a)", () => {
  // Kills: the report's tests lost on the way (no per-test ids, so the broker reads no file names), the file not bound to the checked code, and the new file's tests not marked new.
  it("writes each test of the report with its file, bound to the candidate the checks ran on, and marks the added file's tests new", async () => {
    const where = await setup();
    const { wrote, raw, files } = await saved(where, { reports: [row("readiness:0", read([...OLD, ...NEW]))] });
    expect(wrote).toBe(true);
    expect(files.map((file) => file.name)).toEqual(["evidence-raw.json"]);
    expect(raw?.candidateDigest).toBe(createCandidateManifest(where.candidateBefore).digest);
    expect(namesOf(raw).sort()).toEqual([...OLD, ...NEW].sort());
    expect(raw?.checks[0]?.tests).toMatchObject({ total: 4, passed: 4, failed: 0 });
    // Only tests and their ids: nothing the agent's workspace could have written (no coverage, findings, migrations, output or selection).
    expect(raw?.checks[0]).not.toHaveProperty("coverage");
    expect(raw?.checks[0]).not.toHaveProperty("outputTail");
    expect(raw).not.toHaveProperty("selection");
  });

  // Kills: reading a side other than the change's own run (the original code's runs would show the old tests as the check's).
  it("only the head side's report counts", async () => {
    const where = await setup();
    for (const side of ["base_control", "base_with_new_tests", "base_with_head_build"] as const) {
      expect((await saved(where, { reports: [row("readiness:0", read(OLD), side)] })).wrote, side).toBe(false);
    }
  });

  // Kills: a report that was not read (none, or one the runner refused) taken as the check's tests; and a report the agent could have written: a report file the command names in the workspace is never read here.
  it("only Rovara's own report counts: no report, or a report file in the workspace, gives nothing", async () => {
    const where = await setup();
    expect((await saved(where, { reports: [row("readiness:0", { state: "none", reason: "not_written" })] })).wrote).toBe(false);
    expect((await saved(where, { reports: [] })).wrote).toBe(false);
    // The agent's workspace holds a JUnit file that a check's own command names; it names tests that never ran. It is not read: the clean round's report decides.
    await mkdir(join(where.made.directory, "reports"), { recursive: true });
    await writeFile(join(where.made.directory, "reports/junit.xml"), `<testsuites><testsuite name="s"><testcase classname="${NEW_FILE}" name="forged"/></testsuite></testsuites>`);
    const own: ProjectCommand = { cwd: ".", executable: "pytest", args: ["--junitxml=reports/junit.xml"], timeoutSeconds: 60 };
    expect((await saved(where, { commands: [own], reports: [] })).wrote).toBe(false);
    const withRound = await saved(where, { commands: [own], reports: [row("readiness:0", read(OLD))] });
    expect(namesOf(withRound.raw)).toEqual(OLD);
  });

  // Kills: a report that kept only some of its tests read as the run's tests (its counts would be too low and its names a guess).
  it("only whole reports count: a cut report gives nothing, the others are kept", async () => {
    const where = await setup();
    const entries = [passedEntry("readiness:0", "lint"), passedEntry("readiness:1", "npm run test")];
    const { raw } = await saved(where, { commands: [LINT, TEST], entries, reports: [row("readiness:0", read(OLD, { truncated: true })), row("readiness:1", read([...OLD, ...NEW]))] });
    expect(raw?.checks.map((check) => check.checkId)).toEqual(["readiness:1"]);
    expect((await saved(where, { reports: [row("readiness:0", read(OLD, { truncated: true }))] })).wrote).toBe(false);
  });

  // Kills: a later run of the check replacing the first (a flaky rerun's report standing for the round).
  it("the first run of a check is the one that counts", async () => {
    const where = await setup();
    const { raw } = await saved(where, { reports: [row("readiness:0", read(OLD)), row("readiness:0", read([...OLD, ...NEW]))] });
    expect(namesOf(raw)).toEqual(OLD);
  });

  // Kills: the report of a check that did not end (timed out, stopped, never run) read as its tests (an older report may be left on disk), and a report named for the wrong check's command.
  it("only a check that ended, and each report under its own check", async () => {
    const where = await setup();
    const stopped: CheckEntry = { ...passedEntry("readiness:0", "npm run test"), after: "timed_out" };
    expect((await saved(where, { entries: [stopped], reports: [row("readiness:0", read(OLD))] })).wrote).toBe(false);
    expect((await saved(where, { entries: [], reports: [row("readiness:0", read(OLD))] })).wrote).toBe(false);
    const entries = [passedEntry("readiness:0", "lint"), passedEntry("readiness:1", "npm run test")];
    const { raw } = await saved(where, { commands: [LINT, TEST], entries, reports: [row("readiness:1", read(NEW))] });
    expect(raw?.checks.map((check) => check.checkId)).toEqual(["readiness:1"]);
    expect(namesOf(raw, "readiness:1")).toEqual(NEW);
    // A report for a check this plan does not have is never written.
    expect((await saved(where, { reports: [row("readiness:7", read(OLD))] })).wrote).toBe(false);
  });

  // Review RE-2319: kills keeping the report of a check that FAILED on the clean copy (`failedOnCleanCopy`: it passed only in the agent's sandbox). Its new tests' passes, and its passed count, would stand for a run the broker records as passed.
  it("only a check whose clean run passed: a clean run that exited non-zero gives nothing", async () => {
    const where = await setup();
    const failing = read([...OLD, ...NEW], { totals: { passed: 3, failed: 1, skipped: 0, error: 0 }, tests: [...OLD, ...NEW].map((id, index) => ({ id, status: index === 0 ? "failed" as const : "passed" as const })) });
    expect((await saved(where, { reports: [{ ...row("readiness:0", failing), exitCode: 1 }] })).wrote).toBe(false);
    expect((await saved(where, { reports: [{ ...row("readiness:0", read(OLD)), exitCode: null }] })).wrote).toBe(false);
    // The first run decides: a later passing run of the same check does not stand in for the one that failed.
    expect((await saved(where, { reports: [{ ...row("readiness:0", failing), exitCode: 1 }, row("readiness:0", read([...OLD, ...NEW]))] })).wrote).toBe(false);
  });

  // Kills: a throwing sink failing the task (the evidence is informational).
  it("a sink that fails is only a missing file", async () => {
    const where = await setup();
    await expect(saveCleanRoundTests({ sink: () => Promise.reject(new Error("full")), commands: [TEST], entries: [passedEntry("readiness:0")], reports: [row("readiness:0", read(OLD))], repositories: where.repositories, candidateBefore: where.candidateBefore, comparedDigest: createCandidateManifest(where.candidateBefore).digest })).resolves.toBe(false);
  });

  // Kills: reports of a comparison made on other code saved for the code the checks ran on (the broker would read tests that did not run on it).
  it("a comparison made on other code gives nothing", async () => {
    const where = await setup();
    expect((await saved(where, { reports: [row("readiness:0", read(OLD))], comparedDigest: "f".repeat(64) })).wrote).toBe(false);
    expect((await saved(where, { reports: [row("readiness:0", read(OLD))] })).wrote).toBe(true);
  });
});

describe("two different reasons for Couldn't check, said apart (DEEP-CHECK-FU-1220 Issue 2b)", () => {
  const verdict = (runs: RunInclusionRun[]) => runRecordProofOf([{ claimId: "3", suiteRun: false, runs: runs.map(() => "passed" as const), inclusion: { addedTestFiles: 1, runs } }])[0]!;
  // Kills: the two cases sharing one reason and one sentence (a run with no report at all blamed on the report's format).
  it("no per-test report at all, and a report that names no file, have their own reasons and words", () => {
    const none = verdict([{ report: "no_report", newFilePassed: 0 }]);
    const unnamed = verdict([{ report: "no_file_names", newFilePassed: 0 }]);
    expect(none).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_report" });
    expect(unnamed).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_file_names" });
    expect(RUN_RECORD_WORDS.run_inclusion_no_report).toBe("Couldn't check: the test run kept no per-test report, so Rovara cannot tell the new tests ran in it");
    expect(RUN_RECORD_WORDS.run_inclusion_no_file_names).toBe("Couldn't check: the test run's report does not name each test's file, so Rovara cannot tell the new tests ran in it");
    expect(RUN_RECORD_WORDS.run_inclusion_no_report).not.toBe(RUN_RECORD_WORDS.run_inclusion_no_file_names);
  });
  // Kills: the no-report words used when some run DID keep a report (that run's gap is the file names), and either gap read as Proven or Not proven.
  it("a mix says the gap a report has; a read report that shows the new tests still decides first", () => {
    expect(verdict([{ report: "no_report", newFilePassed: 0 }, { report: "no_file_names", newFilePassed: 0 }])).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_file_names" });
    expect(verdict([{ report: "no_report", newFilePassed: 0 }, { report: "no_report", newFilePassed: 0 }])).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_report" });
    expect(verdict([{ report: "no_report", newFilePassed: 0 }, { report: "read", newFilePassed: 3 }])).toMatchObject({ result: "proven", reason: "run_includes_new_tests" });
    expect(verdict([{ report: "no_report", newFilePassed: 0 }, { report: "read", newFilePassed: 0 }])).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_report" });
  });
});
