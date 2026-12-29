// DEEP CHECK 1227, groups F2 and F3: a test runner that is not installed in the clean copy is its own class. On the new code it is said (what happened, what Rovara installs, a redacted tail), and the proof keeps no credit; on the original
// code it is a check that did not run, never "failed before". A real failure that prints the same words is still a failure.
import { afterEach, describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import type { CommandRun, ProjectCommand } from "../../packages/contracts/src/index.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { newTestsComparison } from "../../packages/worker/src/verification/build-test-proof-run.js";
import { cleanBuildProof, type CleanRoundMaker } from "../../packages/worker/src/verification/clean-build-proof.js";
import { runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { headRowOf, reportingRunner, withoutReports, type ReportingRunner } from "../support/fails-without-change-fixture.js";
import { passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const COMMAND: ProjectCommand = { cwd: ".", executable: "python", args: ["-m", "pytest", "-q"], timeoutSeconds: 60 };
const START = { "src/feature.txt": "return wrong\n", "tests/old.spec.txt": 'test a: src/feature.txt has "return"\n' };
const CANDIDATE = { "src/feature.txt": "return right\n", "tests/new.spec.txt": 'test feature: src/feature.txt has "right"\n' };
const MISSING = "/work/ws/.venv/bin/python: No module named pytest\n";
const SECRET = `ghp_${"a1B2c3D4e5".repeat(4)}`;
/** The start-up error with a token in the interpreter's own path (the whole output is still only the runner's error). */
const MISSING_WITH_SECRET = `/work/${SECRET}/.venv/bin/python: No module named pytest\n`;
const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function repository() {
  const made = await repositoryWithCandidate(START, CANDIDATE);
  cleanup.push(made.directory);
  const identity = [{ repositoryId: "app", commitSha: made.candidateCommit, treeSha: made.candidateTreeSha }];
  const repositories = [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }];
  return { made, identity, repositories, runner: reportingRunner(made.directory) };
}

/** A round whose runner answers `answer(call)` instead of running the check when it returns a result (call 1 is the clean copy's own run of the check; later calls are the runs on the original code). */
function roundWith(runner: ReportingRunner, answer: (call: number, command: ProjectCommand) => { exitCode: number; stdout: string; stderr: string } | undefined, notes: string[] = []) {
  const rows: CommandRun[] = [];
  let current: string | undefined;
  let call = 0;
  const runners: CheckRunners = {
    ...runner,
    beginCheck(checkId) { current = checkId; runner.beginCheck?.(checkId); },
    async runProjectCommand(command, signal, session) {
      call += 1;
      const said = answer(call, command);
      if (said !== undefined) return { ...said, timedOut: false };
      const result = await runner.runProjectCommand(command, signal, session);
      const report = runner.lastReport?.();
      if (current !== undefined && report !== undefined && !rows.some((row) => row.checkId === current)) rows.push({ checkId: current, side: "head", exitCode: result.exitCode, report });
      current = undefined;
      return result;
    },
  };
  return { round: { runners, reports: () => [...rows], notes: () => notes, close: () => Promise.resolve() }, calls: () => call };
}

const input = (setup: Awaited<ReturnType<typeof repository>>, makeRound: CleanRoundMaker) => ({
  makeRound, plan: { source: "project" as const, readiness: [COMMAND], projectBefore: ["unknown" as const] }, entries: [passedEntry("readiness:0", "pytest -q")], repositories: setup.repositories, candidate: setup.identity,
  candidateDigest: "a".repeat(64), rootPath: setup.made.directory, signal: new AbortController().signal, budgetMs: 600_000,
});

describe("on the new code: a missing runner is said, and nothing is credited", () => {
  it("python -m pytest with no pytest in the clean copy: the outcome keeps its comparison (no sandbox fallback), carries the words and a redacted tail, and no item is proof or a failing test", async () => {
    const setup = await repository();
    const { round } = roundWith(setup.runner, () => ({ exitCode: 1, stdout: "", stderr: MISSING_WITH_SECRET }), ["Rovara installed the test tools this repository declares (pytest; read from tox.ini) in the clean copy, offline from the dependency store"]);
    const outcome = await cleanBuildProof(input(setup, () => ({ round })));
    expect(outcome.kind).toBe("proof");
    if (outcome.kind !== "proof") return;
    expect(outcome.runnerMissing).toContain('The check "python -m pytest -q" ran no test on the clean copy: its test runner pytest is not installed there');
    expect(outcome.runnerMissing).toContain("never guesses one");
    expect(outcome.runnerMissing).toContain("No module named pytest");
    expect(outcome.runnerMissing).not.toContain(SECRET);
    expect(outcome.runnerMissing!.length).toBeLessThanOrEqual(600);
    // Never a pass or a proof: the check did not pass on the clean copy, so nothing is compared and nothing is credited.
    expect(outcome.proof.items.map((item) => item.verdict)).not.toContain("proves_change");
    expect(outcome.proof.items.every((item) => item.verdict === "not_checked")).toBe(true);
    expect(outcome.proof.items.map((item) => item.reason)).toEqual(["not_passed_on_new"]);
  });

  it("the reason a declared tool could not be installed rides in the words (taken from the round's failure note), and the kept failure note is said once", async () => {
    const setup = await repository();
    const failure = "Rovara could not install all the declared test tools in the clean copy (pytest-mock: error: No solution found)";
    const { round } = roundWith(setup.runner, () => ({ exitCode: 1, stdout: "", stderr: MISSING }), [failure]);
    const outcome = await cleanBuildProof(input(setup, () => ({ round })));
    expect(outcome.kind).toBe("proof");
    if (outcome.kind !== "proof") return;
    expect(outcome.runnerMissing).toContain("Not installed: pytest-mock: error: No solution found.");
    expect(outcome.runnerMissing!.length).toBeLessThanOrEqual(600);
  });

  it("a REAL failure of the new code that prints the same words is not read as a missing runner (it cannot be turned into 'could not check')", async () => {
    const setup = await repository();
    for (const output of [`${MISSING}=========== 1 failed, 2 passed in 0.12s ===========\n`, `FAILED tests/test_x.py::test_a - AssertionError: assert 1 == 2\n${MISSING}`, "ModuleNotFoundError: No module named 'pytest'\n", "/work/ws/.venv/bin/python: No module named mylib.newmod\n"]) {
      const { round } = roundWith(setup.runner, () => ({ exitCode: 1, stdout: output, stderr: "" }));
      const outcome = await cleanBuildProof(input(setup, () => ({ round })));
      expect(outcome.kind).toBe("proof");
      if (outcome.kind === "proof") expect(outcome.runnerMissing).toBeUndefined();
    }
  });

  it("the comparison says it on the timeline and keeps the same words in the proof's clean re-run note; a clean run clears them", async () => {
    const setup = await repository();
    const missing = roundWith(setup.runner, () => ({ exitCode: 1, stdout: MISSING, stderr: "" }));
    const workspaceRow = await headRowOf(setup.runner, COMMAND);
    const notes: string[] = [];
    const kept: Array<string | undefined> = [];
    const dependencies = (round: ReturnType<typeof roundWith>["round"]) => ({
      repositories: () => Promise.resolve({ repositories: setup.repositories, candidateDigest: "a".repeat(64), candidate: setup.identity }),
      runners: withoutReports(setup.runner), rootPath: setup.made.directory, headReports: () => [workspaceRow],
      clean: { makeRound: () => ({ round }), onNote: (message: string) => notes.push(message), onFallback: (note: string | undefined) => kept.push(note) },
    });
    const compared = await newTestsComparison(dependencies(missing.round))({ plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "pytest -q")], budgetMs: 600_000, signal: new AbortController().signal });
    expect(compared?.kind).toBe("compared");
    expect(notes.some((note) => note.includes("its test runner pytest is not installed there"))).toBe(true);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toContain("its test runner pytest is not installed there");
    expect(kept[0]!.length).toBeLessThanOrEqual(600);
    const fine = roundWith(setup.runner, () => undefined);
    await newTestsComparison(dependencies(fine.round))({ plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "pytest -q")], budgetMs: 600_000, signal: new AbortController().signal });
    expect(kept.at(-1)).toBeUndefined();
  });

  it("a command that was not found (exit 127) keeps its older reading: a fallback with the check named", async () => {
    const setup = await repository();
    const { round } = roundWith(setup.runner, () => ({ exitCode: 127, stdout: "", stderr: "pytest: not found" }));
    const outcome = await cleanBuildProof(input(setup, () => ({ round })));
    expect(outcome.kind).toBe("fallback");
  });
});

describe("on the original code: a missing runner is a check that did not run, never 'failed before'", () => {
  it("the run on the original code that prints only the runner's start-up error is not_checked, never proves_change; its raw output (redacted, bounded) is kept in the proof", async () => {
    const setup = await repository();
    // Call 1 is the clean copy's own run (it passes); every run on the original code finds no pytest.
    const { round } = roundWith(setup.runner, (call) => (call === 1 ? undefined : { exitCode: 1, stdout: "", stderr: MISSING_WITH_SECRET }));
    const outcome = await cleanBuildProof(input(setup, () => ({ round })));
    expect(outcome.kind).toBe("proof");
    if (outcome.kind !== "proof") return;
    expect(outcome.proof.items.map((item) => item.verdict)).not.toContain("proves_change");
    expect(outcome.proof.items.map((item) => [item.verdict, item.reason])).toEqual([["not_checked", "infrastructure"]]);
    const raw = outcome.proof.originalRuns ?? [];
    expect(raw.length).toBeGreaterThan(0);
    expect(raw[0]).toMatchObject({ after: "not_run", exitCode: 1 });
    expect(raw[0]!.output).toContain("No module named pytest");
    expect(raw[0]!.output).not.toContain(SECRET);
    expect(raw[0]!.output.length).toBeLessThanOrEqual(4_000);
  });

  it("the same words beside a real failure on the original code stay a failure to read (the old rules decide, as before)", async () => {
    const setup = await repository();
    const { round } = roundWith(setup.runner, (call) => (call === 1 ? undefined : { exitCode: 1, stdout: `${MISSING}FAILED tests/test_new.py::test_feature - AssertionError: assert 1 == 2\n`, stderr: "" }));
    const outcome = await cleanBuildProof(input(setup, () => ({ round })));
    expect(outcome.kind).toBe("proof");
    if (outcome.kind !== "proof") return;
    expect(outcome.proof.originalRuns?.[0]?.after).toBe("failed");
  });

  it("the sandbox comparison (no clean round) reads a missing runner on the original code the same way", async () => {
    const setup = await repository();
    const base = reportingRunner(setup.made.directory);
    // runTestProof runs only the original code (the new code's entry is given): every run finds no pytest.
    const runners: CheckRunners = { ...base, runProjectCommand: () => Promise.resolve({ exitCode: 1, timedOut: false, stdout: MISSING, stderr: "" }) };
    const proof = await runTestProof({
      plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "pytest -q")], runners, repositories: setup.repositories,
      candidateDigest: "a".repeat(64), rootPath: setup.made.directory, signal: new AbortController().signal, budgetMs: 600_000, untrustedReports: true,
    });
    expect(proof.items.map((item) => item.verdict)).not.toContain("proves_change");
  });
});
