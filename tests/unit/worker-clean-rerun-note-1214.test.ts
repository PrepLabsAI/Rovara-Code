// CLEAN RERUN NOTE: when the trusted clean re-run does not happen at all, the timeline and the proof pack's `round.cleanRerunNote` say why (they were silent before).
// Case 1: the project's checks use test services, so no clean round is made. Case 2: the plan's checks all read as `not_a_test_check`, so there is nothing to run again.
import { afterEach, describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import type { ProjectCommand } from "../../packages/contracts/src/index.js";
import { newTestsComparison } from "../../packages/worker/src/verification/build-test-proof-run.js";
import { cleanBuildProof, NO_TEST_CHECK_NOTE } from "../../packages/worker/src/verification/clean-build-proof.js";
import { runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { reportingRunner, withoutReports } from "../support/fails-without-change-fixture.js";
import { passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const TEST_COMMAND: ProjectCommand = { cwd: ".", executable: "pytest", args: [], timeoutSeconds: 60 };
const LINT_COMMAND: ProjectCommand = { cwd: ".", executable: "eslint", args: ["."], timeoutSeconds: 60 };
const START = { "src/feature.txt": "return wrong\n", "tests/old.spec.txt": 'test a: src/feature.txt has "return"\n' };
const CANDIDATE = { "src/feature.txt": "return right\n", "tests/new.spec.txt": 'test feature: src/feature.txt has "right"\n' };
const SERVICES_NOTE = "No clean re-run: this project's checks use test services (such as a database), which the clean round does not run yet; Rovara compared in its own workspace.";
const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function setupOf(start: Record<string, string> = START, candidate: Record<string, string> = CANDIDATE) {
  const made = await repositoryWithCandidate(start, candidate);
  cleanup.push(made.directory);
  const identity = [{ repositoryId: "app", commitSha: made.candidateCommit, treeSha: made.candidateTreeSha }];
  const repositories = [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }];
  return { made, identity, repositories, runner: reportingRunner(made.directory, {}) };
}
type Setup = Awaited<ReturnType<typeof setupOf>>;
const signal = () => new AbortController().signal;
const facts = (setup: Setup) => () => Promise.resolve({ repositories: setup.repositories, candidateDigest: "a".repeat(64), candidate: setup.identity });

describe("test services: no clean round is made, and the timeline and the proof pack say so", () => {
  it("the comparison still runs in the agent's workspace, once, with the note on the timeline and handed to the proof pack", async () => {
    const setup = await setupOf();
    const notes: string[] = [];
    const kept: Array<string | undefined> = [];
    const calls: Array<Parameters<typeof runTestProof>[0]> = [];
    const compare = newTestsComparison({
      repositories: facts(setup), runners: withoutReports(setup.runner), rootPath: setup.made.directory,
      cleanNotMade: { note: SERVICES_NOTE, onNote: (message) => notes.push(message), onFallback: (note) => kept.push(note) },
      runProof: (options) => { calls.push(options); return runTestProof(options); },
    });
    const result = await compare({ plan: { source: "project", readiness: [TEST_COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "test")], budgetMs: 600_000, signal: signal() });
    expect(result?.kind).toBe("compared");
    expect(calls).toHaveLength(1);
    expect(notes).toEqual([SERVICES_NOTE]);
    expect(kept).toEqual([SERVICES_NOTE]);
    expect(SERVICES_NOTE.length).toBeLessThanOrEqual(600);
  });

  it("a documentation-only change (exempt, no comparison) says nothing", async () => {
    const setup = await setupOf({ "README.md": "a\n" }, { "README.md": "b\n" });
    const notes: string[] = [];
    const compare = newTestsComparison({
      repositories: facts(setup), runners: withoutReports(setup.runner), rootPath: setup.made.directory, cleanNotMade: { note: SERVICES_NOTE, onNote: (message) => notes.push(message) },
    });
    const result = await compare({ plan: { source: "project", readiness: [TEST_COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "test")], budgetMs: 600_000, signal: signal() });
    expect(result).toEqual({ kind: "exempt" });
    expect(notes).toEqual([]);
  });

  it("without the setting the comparison is as before: no note", async () => {
    const setup = await setupOf();
    const compare = newTestsComparison({ repositories: facts(setup), runners: withoutReports(setup.runner), rootPath: setup.made.directory });
    const result = await compare({ plan: { source: "project", readiness: [TEST_COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "test")], budgetMs: 600_000, signal: signal() });
    expect(result?.kind).toBe("compared");
  });
});

describe("checks that read as not_a_test_check: no clean re-run, and the note says no planned check runs the tests", () => {
  const input = (setup: Setup, makeRound: () => never, extra: Partial<Parameters<typeof cleanBuildProof>[0]> = {}) => ({
    makeRound, plan: { source: "project" as const, readiness: [LINT_COMMAND], projectBefore: ["unknown" as const] }, entries: [passedEntry("readiness:0", "lint")], repositories: setup.repositories, candidate: setup.identity,
    candidateDigest: "a".repeat(64), rootPath: setup.made.directory, signal: signal(), budgetMs: 600_000, ...extra,
  });

  it("cleanBuildProof says it (and never makes a round)", async () => {
    const setup = await setupOf();
    const outcome = await cleanBuildProof(input(setup, () => { throw new Error("must not be made"); }));
    expect(outcome).toEqual({ kind: "not_attempted", note: NO_TEST_CHECK_NOTE });
    expect(NO_TEST_CHECK_NOTE).toBe("No clean re-run: no planned check runs the tests.");
  });

  it("no passing check at all, or no changed test, is still left to the comparison's own words (no note)", async () => {
    const setup = await setupOf();
    const nothingPassed = await cleanBuildProof(input(setup, () => { throw new Error("must not be made"); }, { entries: [] }));
    expect(nothingPassed).toEqual({ kind: "fallback", reason: undefined });
    const docs = await setupOf({ "src/a.txt": "a\n" }, { "src/a.txt": "b\n" });
    const noTests = await cleanBuildProof(input(docs, () => { throw new Error("must not be made"); }));
    expect(noTests).toEqual({ kind: "fallback", reason: undefined });
  });

  it("the comparison puts it on the timeline and in the proof pack's note, and goes on in the agent's workspace", async () => {
    const setup = await setupOf();
    const notes: string[] = [];
    const kept: Array<string | undefined> = [];
    const calls: Array<Parameters<typeof runTestProof>[0]> = [];
    const compare = newTestsComparison({
      repositories: facts(setup), runners: withoutReports(setup.runner), rootPath: setup.made.directory,
      clean: { makeRound: () => { throw new Error("must not be made"); }, onNote: (message) => notes.push(message), onFallback: (note) => kept.push(note) },
      runProof: (options) => { calls.push(options); return runTestProof(options); },
    });
    const result = await compare({ plan: { source: "project", readiness: [LINT_COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "lint")], budgetMs: 600_000, signal: signal() });
    expect(result?.kind).toBe("compared");
    expect(calls).toHaveLength(1);
    expect(notes).toEqual([NO_TEST_CHECK_NOTE]);
    expect(kept).toEqual([NO_TEST_CHECK_NOTE]);
  });
});
