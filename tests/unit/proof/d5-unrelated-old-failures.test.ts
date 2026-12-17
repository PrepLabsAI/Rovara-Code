// Owner decision D5 (2026-12-16, DEEP-DIVE-PROVEN-RATE C6 W7, C5 S2): the old code's own suite partly fails here for a reason that has nothing to do with the change (a test that needs a secret the sandbox does not have). Before D5, any
// failing old test in the control run C made every reading of the check "the project's own tests do not build or pass on the unchanged code" (couldn't check). Now a NEW test's own failure on the old code counts as measured only when:
//   - it RAN on the old code (B) and failed by an ASSERTION (report status `failed`): never a collection, import, load or setup error (`error`, a file that did not load, a load failure in the text);
//   - the old suite's other failures are UNRELATED: other test ids, failing IDENTICALLY (same ids, same statuses) when C's own command runs on head (H'); any test that fails on H' and not in C, or in C and not on H', blocks;
//   - the same test passed on head (H), and the old code's own run does not have it; the change only added test files and edited no build file.
// The riskiest loosening of the batch: fault and property tests below show a wrong change never reads proven.
import { rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { TestProofWriteSchema, type CommandRun, type ProjectCommand, type TestProof, type TestResultStatus } from "../../../packages/contracts/src/index.js";
import { decideCheck, FAILED_ON_OLD, OLD_CODE_DOES_NOT_BUILD, needsHeadControl, UNRECOGNIZED_ON_OLD, type CheckFacts, type SideRun } from "../../../packages/worker/src/verification/fails-without-change.js";
import { runTestProof, serializeTestProof } from "../../../packages/worker/src/verification/test-proof.js";
import { sidesRunner } from "../../support/old-code-sides-fake.js";
import { passedEntry, repositoryWithCandidate } from "../../support/test-proof-fixture.js";

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
}
const pick = <T>(random: () => number, list: readonly T[]): T => list[Math.floor(random() * list.length)]!;

const ASSERTION = { verdict: "proves_change" as const, reason: "assertion_failed_on_old" as const };
const statuses = (pairs: Array<[string, TestResultStatus]>): ReadonlyMap<string, TestResultStatus> => new Map(pairs);

/** W7's shape: the new test `mask` failed by an assertion in B; the old suite's `needsToken` fails in C and, the same, on head. */
const w7 = (over: Partial<CheckFacts> = {}, base: Partial<SideRun> = {}): CheckFacts => ({
  base: { after: "failed", exitCode: 1, text: ASSERTION, tests: { kind: "none" }, failedTests: ["mask"], assertionFailures: ["mask"], ...base },
  newTests: undefined, buildChanged: false, sourceChanged: true, testFilesOnlyAdded: true, headPassed: new Set(["mask"]),
  control: { after: "failed", exitCode: 1, ranAndFailed: true, passedTests: new Set(["keepA"]) },
  oldSuite: { controlFailed: statuses([["needsToken", "failed"]]), headFailed: statuses([["needsToken", "failed"]]), controlIds: new Set(["keepA", "needsToken"]) },
  ...over,
});

describe("D5: a new test's assertion failure on the old code counts when the old suite's other failures are unrelated", () => {
  it("W7: the new test failed by an assertion, the secret test fails the same on old and new code: failed on the old code", () => {
    expect(needsHeadControl(w7({ oldSuite: undefined }))).toBe(true);
    expect(decideCheck(w7())).toEqual(FAILED_ON_OLD);
  });

  it("before H' ran (or when it could not), the old refusal stands", () => {
    expect(decideCheck(w7({ oldSuite: undefined }))).toEqual(OLD_CODE_DOES_NOT_BUILD);
  });

  it("B also failed the unrelated test (the check runs the whole suite), with the same status as in C: still measured", () => {
    expect(decideCheck(w7({}, { failedTests: ["mask", "needsToken"], assertionFailures: ["mask", "needsToken"] }))).toEqual(FAILED_ON_OLD);
  });

  // FAULT cases: each one is a way a wrong change, a broken environment or a flake could look like proof. None may read proven.
  it.each<[string, Partial<CheckFacts>, Partial<SideRun>]>([
    ["the new test ERRORED in B (an exception or a setup error, not an assertion)", {}, { assertionFailures: [] }],
    ["the new test's file did not load in B (an import error: the text reads a load failure)", {}, { text: { verdict: "could_not_run_on_old", reason: "load_failure_on_old" } }],
    ["B's report says no test ran (a collection error)", {}, { noTestRan: true }],
    ["B's text names only missing new code (an import of a new name)", {}, { text: { verdict: "proves_change", reason: "new_code_missing_on_old" } }],
    ["B's failure is an exception read from the text (N5), not an assertion", {}, { text: { verdict: "proves_change", reason: "failed_on_old" } }],
    ["H' fails a test that C does not (a regression on the new code)", { oldSuite: { controlFailed: statuses([["needsToken", "failed"]]), headFailed: statuses([["needsToken", "failed"], ["keepA", "failed"]]), controlIds: new Set(["keepA", "needsToken"]) } }, {}],
    ["C fails a test that H' passes (the old failure is not the same on the new code)", { oldSuite: { controlFailed: statuses([["needsToken", "failed"], ["keepA", "failed"]]), headFailed: statuses([["needsToken", "failed"]]), controlIds: new Set(["keepA", "needsToken"]) } }, {}],
    ["the unrelated test fails differently (an assertion in C, an error on H')", { oldSuite: { controlFailed: statuses([["needsToken", "failed"]]), headFailed: statuses([["needsToken", "error"]]), controlIds: new Set(["needsToken"]) } }, {}],
    ["nothing failed on H' at all (C's command passes on head: not the same failures)", { oldSuite: { controlFailed: statuses([["needsToken", "failed"]]), headFailed: statuses([]), controlIds: new Set(["needsToken"]) } }, {}],
    ["an OLD test failed in B that passed in C (a flake, or the new tests disturbing it)", {}, { failedTests: ["mask", "keepA"], assertionFailures: ["mask", "keepA"] }],
    ["B failed an unrelated test with another status than C (error in B, failed in C)", {}, { failedTests: ["mask", "needsToken"], assertionFailures: ["mask"] }],
    ["the failing test is not one head passed", { headPassed: new Set(["other"]) }, {}],
    ["the failing test is in the old code's own run (it is no new test)", { oldSuite: { controlFailed: statuses([["needsToken", "failed"]]), headFailed: statuses([["needsToken", "failed"]]), controlIds: new Set(["mask", "needsToken"]) } }, {}],
    ["the change edited an old test file", { testFilesOnlyAdded: false }, {}],
    ["the change edited a build file", { buildChanged: true }, {}],
    ["the change touched no code (B holds head's files)", { sourceChanged: false }, {}],
    ["C's report was cut", { control: { after: "failed", exitCode: 1, ranAndFailed: true, listCut: true } }, {}],
    ["only the unrelated test failed in B (no new test failed)", {}, { failedTests: ["needsToken"], assertionFailures: ["needsToken"] }],
  ])("never proven: %s", (_name, over, base) => {
    const reading = decideCheck(w7(over, base));
    expect(reading.verdict).not.toBe("proves_change");
  });

  it("a passed C keeps the reading it always had; an unknown C keeps today's", () => {
    expect(decideCheck(w7({ control: { after: "passed", exitCode: 0, passedTests: new Set(["keepA", "needsToken"]) }, oldSuite: undefined }))).toEqual(ASSERTION);
    expect(decideCheck(w7({ control: undefined, oldSuite: undefined }, { text: { verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" } }))).toEqual(UNRECOGNIZED_ON_OLD);
  });

  // PROPERTY: over random reports, a D5 credit (a failed C read as failed_on_old) needs every condition at once.
  it("property: a check whose C failed reads proven only when every D5 condition holds", () => {
    const random = rng(5);
    const ids = ["mask", "keepA", "needsToken", "other"];
    const states: TestResultStatus[] = ["failed", "error"];
    const someMap = () => statuses(ids.filter(() => random() < 0.35).map((id) => [id, pick(random, states)]));
    for (let round = 0; round < 2000; round += 1) {
      const failedTests = ids.filter(() => random() < 0.4);
      const assertionFailures = failedTests.filter(() => random() < 0.7);
      const controlFailed = someMap();
      const headFailed = random() < 0.5 ? controlFailed : someMap();
      const controlIds = new Set([...controlFailed.keys(), ...ids.filter(() => random() < 0.3)]);
      const headPassed = new Set(ids.filter(() => random() < 0.6));
      const facts = w7({
        buildChanged: random() < 0.15, testFilesOnlyAdded: random() < 0.85, headPassed, oldSuite: random() < 0.9 ? { controlFailed, headFailed, controlIds } : undefined,
        control: { after: "failed", exitCode: 1, ranAndFailed: true, ...(random() < 0.1 ? { listCut: true } : {}) },
      }, { failedTests, assertionFailures, text: random() < 0.8 ? ASSERTION : pick(random, [{ verdict: "could_not_run_on_old" as const, reason: "load_failure_on_old" as const }, { verdict: "proves_change" as const, reason: "new_code_missing_on_old" as const }]), ...(random() < 0.1 ? { noTestRan: true } : {}) });
      if (decideCheck(facts).verdict !== "proves_change") continue;
      const suite = facts.oldSuite!;
      expect(facts.buildChanged).toBe(false);
      expect(facts.testFilesOnlyAdded).toBe(true);
      expect(facts.base.text).toEqual(ASSERTION);
      expect(facts.base.noTestRan).not.toBe(true);
      expect(facts.control?.listCut).not.toBe(true);
      // Same unrelated failures on both sides.
      expect(suite.controlFailed.size).toBeGreaterThan(0);
      expect([...suite.headFailed.entries()].sort()).toEqual([...suite.controlFailed.entries()].sort());
      const fresh = failedTests.filter((id) => !suite.controlFailed.has(id));
      expect(fresh.length).toBeGreaterThan(0);
      for (const id of fresh) {
        expect(assertionFailures).toContain(id);
        expect(headPassed.has(id)).toBe(true);
        expect(suite.controlIds.has(id)).toBe(false);
      }
      for (const id of failedTests.filter((one) => suite.controlFailed.has(one))) expect(assertionFailures.includes(id) ? "failed" : "error").toBe(suite.controlFailed.get(id));
    }
  });
});

// ---- through the real comparison: node:test's report names no file (ids are bare), so the check is read as a whole and C, run as the old suite, includes the secret test.

async function prove(start: Record<string, string>, change: Record<string, string | null>, command: ProjectCommand): Promise<{ proof: TestProof; calls: string[] }> {
  const made = await repositoryWithCandidate(start, change);
  try {
    const runners = sidesRunner(made.directory, { ids: "bare" });
    const head = await runners.runProjectCommand(command, new AbortController().signal);
    expect(head.exitCode).toBe(0);
    const headRow: CommandRun = { checkId: "readiness:0", side: "head", exitCode: 0, report: runners.lastReport() ?? { state: "none", reason: "no_runner_report" } };
    runners.calls.length = 0;
    const proof = await runTestProof({
      plan: { source: "project", readiness: [command], projectBefore: ["unknown"] }, newEntries: [{ ...passedEntry("readiness:0", [command.executable, ...command.args].join(" ")), output: head.stdout }], runners,
      repositories: [{ repositoryId: "fx", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }], candidateDigest: "c".repeat(64), rootPath: made.directory,
      signal: new AbortController().signal, budgetMs: 600_000, headReports: [headRow], keepOriginalRuns: true,
    });
    expect(TestProofWriteSchema.safeParse(JSON.parse(serializeTestProof(proof))).success).toBe(true);
    return { proof, calls: runners.calls.map((call) => [call.command.executable, ...call.command.args].join(" ")) };
  } finally {
    await rm(made.directory, { recursive: true, force: true });
  }
}

const MASK: ProjectCommand = { cwd: ".", executable: "node", args: ["--test", "tests/mask.test.js"], timeoutSeconds: 60 };
const START = { "src/code.js": "a=1\nmask=0\n", "tests/old.test.js": "T keepA a 1\n", "tests/token.test.js": "S needsToken\n" };

describe("D5 through runTestProof", () => {
  it("W7: the old suite's secret test fails on old and new code alike; the new test failed by an assertion: failed on the old code", async () => {
    const { proof, calls } = await prove(START, { "src/code.js": "a=1\nmask=2\n", "tests/mask.test.js": "T maskStars mask 2\n" }, MASK);
    expect(proof.items).toEqual([expect.objectContaining({ checkId: "readiness:0", granularity: "check", verdict: "proves_change", reason: "failed_on_old" })]);
    expect(calls).toEqual(["node --test tests/mask.test.js", "node --test", "node --test"]);
    expect(proof.controlRuns?.[0]).toMatchObject({ command: "planned", after: "failed", controlFailed: ["test::needsToken"], unrelatedFailuresSameOnHead: true });
  });

  // FAULT: the change breaks keepA on the new code. H' then fails keepA too, which C does not: a regression, never proof.
  it("a change that breaks an old test on the new code is never proven", async () => {
    const { proof } = await prove(START, { "src/code.js": "a=7\nmask=2\n", "tests/mask.test.js": "T maskStars mask 2\n" }, MASK);
    expect(proof.items[0]).toMatchObject({ verdict: "could_not_run_on_old", reason: "old_code_does_not_build" });
    expect(proof.controlRuns?.[0]?.unrelatedFailuresSameOnHead).toBeUndefined();
  });

  // FAULT: the new test imports a name the old code does not have: an import error in B, never counted under D5.
  it("a new test that fails to IMPORT on the old code is never counted", async () => {
    const { proof } = await prove({ ...START, "src/code.js": "a=1\n" }, { "src/code.js": "a=1\nmask=2\n", "tests/mask.test.js": "T maskStars mask 2\n" }, MASK);
    expect(proof.items[0]?.verdict).not.toBe("proves_change");
  });

  // FAULT: the new test ERRORS on the old code (an exception, not an assertion), though it passes on head.
  it("a new test that errors on the old code is never counted", async () => {
    const { proof } = await prove(START, { "src/code.js": "a=1\nmask=2\n", "tests/mask.test.js": "X maskStars mask 2\n" }, MASK);
    expect(proof.items[0]).toMatchObject({ verdict: "could_not_run_on_old", reason: "old_code_does_not_build" });
  });
});
