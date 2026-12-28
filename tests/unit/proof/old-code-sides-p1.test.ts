// Batch P, P1 (DEEP-DIVE-PROVEN-RATE C3b, C5): C (the old code with its own tests) for every compared check, read per test beside H for the keep reading (`controlRuns`); BH (the original source with the change's test and build
// files) in B's place when every B reading is "could not run" (L2). Constraint: never a false Proven. Property and fault tests below: a test the change edited is never kept, a cut or untrusted report keeps nothing, an extra C never
// changes a reading of the change's tests, and BH never credits when the change's code is not the only difference.
import { rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { TestProofSchema, TestProofWriteSchema, type CommandRun, type ProjectCommand, type TestProof } from "../../../packages/contracts/src/index.js";
import { decideCheck, decideTest, headBuildAsBase, headBuildReplacesBase, needsHeadBuild, LOAD_FAILURE_ON_OLD, PASSED_ON_OLD, UNRECOGNIZED_ON_OLD, type CheckFacts, type SideRun } from "../../../packages/worker/src/verification/fails-without-change.js";
import { changesOldTests, controlRunOf, untouchedTest, type ControlRunInput, type ReadReport } from "../../../packages/worker/src/verification/old-code-control.js";
import { runTestProof, serializeTestProof } from "../../../packages/worker/src/verification/test-proof.js";
import { gitOriginalCode } from "../../../packages/worker/src/verification/original-code.js";
import type { InstalledNames } from "../../../packages/worker/src/installed-names.js";
import { sidesRunner } from "../../support/old-code-sides-fake.js";
import { passedEntry, repositoryWithCandidate } from "../../support/test-proof-fixture.js";

// ---- a seeded generator, so a property run is the same every time
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
}
const pick = <T>(random: () => number, list: readonly T[]): T => list[Math.floor(random() * list.length)]!;

const report = (tests: Array<[string, ReadReport["tests"][number]["status"]]>, digest = "a".repeat(64), truncated = false): ReadReport => {
  const totals = { passed: 0, failed: 0, skipped: 0, error: 0 };
  for (const [, status] of tests) totals[status] += 1;
  return { digest, truncated, totals, tests: tests.map(([id, status]) => ({ id, status })) };
};
const input = (over: Partial<ControlRunInput>): ControlRunInput => ({
  checkId: "readiness:0", planned: false, after: "passed", exitCode: 0, trusted: true, touchedTests: [], testFilesOnlyAdded: true, headTestFiles: [], idOut: (id) => id,
  control: report([["tests/a.test.js::keep1", "passed"], ["tests/a.test.js::keep2", "passed"]]), head: report([["tests/a.test.js::keep1", "passed"], ["tests/a.test.js::keep2", "passed"], ["tests/new.test.js::n", "passed"]], "b".repeat(64)),
  ...over,
});

describe("controlRunOf: the tests that passed in C and in H, unedited", () => {
  it("keeps the old tests that passed on both sides and nothing the change added", () => {
    const run = controlRunOf(input({}));
    expect(run).toMatchObject({ tests: "read", keptPassed: ["tests/a.test.js::keep1", "tests/a.test.js::keep2"], keptPassedCount: 2, controlPassedCount: 2, headPassedCount: 3, controlFailed: [], controlFailedCount: 0 });
    expect(TestProofWriteSchema.shape.controlRuns.safeParse([run]).success).toBe(true);
  });

  it("a test that failed in C, or does not pass in H, is never kept; C's failures are listed (the per-test C report for D5)", () => {
    const run = controlRunOf(input({ control: report([["tests/a.test.js::keep1", "failed"], ["tests/a.test.js::keep2", "passed"], ["tests/b.test.js::gone", "passed"]]) }));
    expect(run.keptPassed).toEqual(["tests/a.test.js::keep2"]);
    expect(run.controlFailed).toEqual(["tests/a.test.js::keep1"]);
  });

  // FAULT: a change that edits an existing test can make it pass on its broken code (C runs the old test, H the new one): never kept.
  it("a test in a test file the change edited or deleted is never kept; with an old test file edited, a test whose id names no head file is left out", () => {
    const edited = { testFilesOnlyAdded: false, touchedTests: ["tests/a.test.js"], headTestFiles: ["tests/a.test.js", "tests/b.test.js"] };
    expect(controlRunOf(input(edited)).keptPassed).toEqual([]);
    expect(untouchedTest("tests/b.test.js::x", edited)).toBe(true);
    expect(untouchedTest("TestGo", edited)).toBe(false);
    expect(untouchedTest("demo.CalcTest::adds", edited)).toBe(false);
    expect(untouchedTest("repo/sub/tests/a.test.js::x", edited)).toBe(false);
    // Only added test files: an old test is untouched whatever its id looks like.
    expect(untouchedTest("TestGo", { ...edited, testFilesOnlyAdded: true, touchedTests: ["x_test.go"] })).toBe(true);
  });

  // FAULT (review of #2245): an old test whose own file is untouched can still pass on broken code when the change rewrote what it checks against (a snapshot, a golden file) or runs with (a fixture, a helper, conftest.py).
  it("a change that edited or deleted a snapshot, golden file, fixture or test helper keeps no test; an added fixture or new snapshot does not block", () => {
    const kind = (path: string) => ({ test: /(?:^|\/)tests?\//u.test(path) || /\.test\./u.test(path), support: /conftest\.py$|fixtures\/|testdata\/|test[-_]?helpers?\//u.test(path) });
    for (const path of ["src/__snapshots__/a.test.js.snap", "tests/__snapshots__/a.test.js.snap", "pkg/testdata/render.golden", "snapshots/crate__x.snap", "tests/a.approved.txt", "tests/helpers.js", "tests/data/input.json", "conftest.py", "tests/fixtures/user.json", "src/test-helpers/sort.js"]) {
      expect(changesOldTests(path, false, kind(path))).toBe(true);
    }
    for (const path of ["tests/a.test.js", "tests/test_a.py", "pkg/a_test.go", "src/code.js", "README.md"]) expect(changesOldTests(path, false, kind(path))).toBe(false);
    // Added: a new fixture or a new test's own snapshot cannot change an old test; a conftest.py the runner loads by itself can.
    for (const path of ["tests/fixtures/new.json", "pkg/testdata/new.golden", "src/__snapshots__/new.test.js.snap", "tests/helpers2.js"]) expect(changesOldTests(path, true, kind(path))).toBe(false);
    expect(changesOldTests("tests/conftest.py", true, kind("tests/conftest.py"))).toBe(true);
    expect(controlRunOf(input({ harnessTouched: true }))).toMatchObject({ tests: "read", keptPassed: [], keptPassedCount: 0, controlPassedCount: 2 });
    expect(untouchedTest("TestGo", { touchedTests: [], testFilesOnlyAdded: true, headTestFiles: [], harnessTouched: true })).toBe(false);
  });

  it.each([
    ["untrusted reports (the coding run's sandbox)", { trusted: false }, "not_trusted"],
    ["no head report", { head: undefined }, "no_head_report"],
    ["no control report", { control: "none" as const }, "no_control_report"],
    ["C's report is head's very bytes", { control: report([["tests/a.test.js::keep1", "passed"]], "b".repeat(64)) }, "no_control_report"],
    ["C's report was cut", { control: report([["tests/a.test.js::keep1", "passed"]], "a".repeat(64), true) }, "report_cut"],
    ["C lists fewer passed tests than its totals", { control: { ...report([["tests/a.test.js::keep1", "passed"]]), totals: { passed: 5, failed: 0, skipped: 0, error: 0 } } }, "report_cut"],
    ["H lists fewer passed tests than its totals", { head: { ...report([["tests/a.test.js::keep1", "passed"]], "b".repeat(64)), totals: { passed: 9, failed: 0, skipped: 0, error: 0 } } }, "report_cut"],
  ] as const)("keeps nothing when %s", (_name, over, state) => {
    const run = controlRunOf(input(over));
    expect(run.tests).toBe(state);
    expect(run.keptPassed).toEqual([]);
    expect(run.keptPassedCount).toBe(0);
  });

  it("caps the lists at 100 and counts them all; an id the writer leaves out is never listed", () => {
    const many = Array.from({ length: 150 }, (_, i) => [`tests/a.test.js::t${String(i)}`, "passed"] as [string, "passed"]);
    const run = controlRunOf(input({ control: report(many), head: report(many, "b".repeat(64)), idOut: (id) => (id.endsWith("::t7") ? undefined : id) }));
    expect(run.keptPassed).toHaveLength(100);
    expect(run.keptPassed).not.toContain("tests/a.test.js::t7");
    expect(run.keptPassedCount).toBe(150);
  });

  // PROPERTY: for any reports and any change, a kept test passed in C and in H, is in no touched file, and anything is kept only from two trusted, complete reports.
  it("property: a kept test always passed on both sides, unedited, from trusted complete reports", () => {
    const random = rng(1216);
    const files = ["tests/a.test.js", "tests/b.test.js", "pkg/c_test.go", "src/test/java/demo/CalcTest.java"];
    const names = ["x", "y", "z"];
    const statuses = ["passed", "failed", "error", "skipped"] as const;
    for (let round = 0; round < 500; round += 1) {
      const idOf = () => (random() < 0.2 ? pick(random, names) : `${pick(random, files)}::${pick(random, names)}`);
      const side = (digest: string) => {
        const tests = new Map<string, (typeof statuses)[number]>();
        for (let i = 0; i < 6; i += 1) tests.set(idOf(), pick(random, statuses));
        const made = report([...tests.entries()], digest, random() < 0.1);
        return random() < 0.1 ? { ...made, totals: { ...made.totals, passed: made.totals.passed + 1 } } : made;
      };
      const control = side("a".repeat(64));
      const head = side(random() < 0.05 ? "a".repeat(64) : "b".repeat(64));
      const touchedTests = files.filter(() => random() < 0.3);
      const testFilesOnlyAdded = random() < 0.5;
      const trusted = random() < 0.9;
      const run = controlRunOf(input({ control, head, touchedTests, testFilesOnlyAdded, headTestFiles: files, trusted }));
      for (const id of run.keptPassed) {
        expect(control.tests.find((test) => test.id === id)?.status).toBe("passed");
        expect(head.tests.find((test) => test.id === id)?.status).toBe("passed");
        expect(untouchedTest(id, { touchedTests, testFilesOnlyAdded, headTestFiles: files })).toBe(true);
        expect(trusted && !control.truncated && control.digest !== head.digest).toBe(true);
      }
    }
  });
});

// ---- BH in B's place (C5, cell L2)

const side = (over: Partial<SideRun>): SideRun => ({ after: "failed", exitCode: 1, text: UNRECOGNIZED_ON_OLD, tests: { kind: "none" }, ...over });
const l2Facts = (over: Partial<CheckFacts> = {}): CheckFacts => ({ base: side({ text: LOAD_FAILURE_ON_OLD }), newTests: undefined, buildChanged: true, sourceChanged: true, ...over });

describe("BH replaces B when the check needs the change's build files", () => {
  it("L2: a build file and code changed, and B could not run: BH reads in B's place", () => {
    expect(headBuildReplacesBase(l2Facts())).toBe(true);
    // BH's compile failure names only code the change added: with the build files no difference any more, that is missing new code (still for the independent review).
    const bh = headBuildAsBase(l2Facts(), side({ text: { verdict: "proves_change", reason: "new_code_missing_on_old" } }), undefined);
    expect(bh.buildChanged).toBe(false);
    expect(bh.control).toBeUndefined();
    expect(decideCheck(bh)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
    // The build change alone carried it: BH passes, so the requirement reads "passes without the change" (the safe direction).
    expect(decideCheck(headBuildAsBase(l2Facts(), side({ after: "passed", exitCode: 0, text: PASSED_ON_OLD }), undefined))).toEqual(PASSED_ON_OLD);
  });

  it.each([
    ["no build file changed", { buildChanged: false }],
    ["no code changed (BH would hold head's very files)", { sourceChanged: false }],
    ["the build-file guard's BH already ran", { headBuild: side({}) }],
    ["the old suite fails here (C ran and failed)", { control: { after: "failed" as const, exitCode: 1, ranAndFailed: true } }],
    ["B measured a pass", { base: side({ after: "passed", exitCode: 0, text: PASSED_ON_OLD }) }],
  ])("never when %s", (_name, over) => {
    expect(headBuildReplacesBase(l2Facts(over as Partial<CheckFacts>))).toBe(false);
  });

  it("per test, BH replaces B only when every reading is 'could not run'", () => {
    const perTest = l2Facts({ newTests: ["t::a", "t::b"], base: side({ text: LOAD_FAILURE_ON_OLD, tests: { kind: "read", statuses: new Map([["t::a", "failed"]]), complete: true, failedOutside: false } }) });
    // Deep check 1227: B's credit for "t::a" is confirmed by BH (the same tools as head) or it is none: with no BH it is "could not run" (and BH is wanted). The test still reads as B's credit once BH confirms it.
    expect(decideTest(perTest, "t::a").verdict).toBe("could_not_run_on_old");
    expect(needsHeadBuild(perTest)).toBe(true);
    // With no confirmed credit every reading is "could not run", so BH (the same tools as head) is the one that is read in B's place.
    expect(headBuildReplacesBase(perTest)).toBe(true);
    // A reading B still holds that is not "could not run" keeps B: a test that PASSED in B stays B's.
    const mixed = l2Facts({ newTests: ["t::a", "t::b"], base: side({ text: LOAD_FAILURE_ON_OLD, tests: { kind: "read", statuses: new Map([["t::a", "failed"], ["t::b", "passed"]]), complete: true, failedOutside: false } }) });
    expect(headBuildReplacesBase(mixed)).toBe(false);
  });

  // PROPERTY: BH with no code change never credits (it holds head's files); with a code change, its credit needs a test that ran and failed there or a missing name the change added, never a load failure alone or an unclear run.
  it("property: BH in B's place never credits without a code change, nor from a load failure or an unclear failure", () => {
    const random = rng(42);
    const texts = [LOAD_FAILURE_ON_OLD, UNRECOGNIZED_ON_OLD, PASSED_ON_OLD, { verdict: "proves_change" as const, reason: "new_code_missing_on_old" as const }, { verdict: "proves_change" as const, reason: "assertion_failed_on_old" as const }];
    const testStates = ["failed", "passed", "skipped", undefined] as const;
    for (let round = 0; round < 400; round += 1) {
      const sourceChanged = random() < 0.5;
      const newTests = random() < 0.5 ? ["t::a"] : undefined;
      const status = pick(random, testStates);
      const tests: SideRun["tests"] = random() < 0.5 ? { kind: "none" } : random() < 0.5 ? { kind: "not_written" } : { kind: "read", statuses: new Map(status === undefined ? [] : [["t::a", status]]), complete: random() < 0.8, failedOutside: random() < 0.3 };
      const after = random() < 0.2 ? "passed" as const : "failed" as const;
      const text = after === "passed" ? PASSED_ON_OLD : pick(random, texts);
      const bh = headBuildAsBase(l2Facts({ sourceChanged }), side({ after, exitCode: after === "passed" ? 0 : 1, text, tests }), newTests);
      const readings = [decideCheck(bh), ...(newTests === undefined ? [] : newTests.map((id) => decideTest(bh, id)))];
      for (const value of readings) {
        if (value.verdict !== "proves_change") continue;
        expect(sourceChanged).toBe(true);
        expect(value.reason === "failed_on_old" ? tests.kind === "read" && status === "failed" : text.verdict === "proves_change").toBe(true);
        expect(value.reason).not.toBe("needs_change_to_load");
      }
    }
  });
});

// ---- through the real comparison (a real git repository; the original code really shown)

const NODE_ALL: ProjectCommand = { cwd: ".", executable: "node", args: ["--test"], timeoutSeconds: 60 };

type Phase = "head" | "B" | "C" | "BH";
async function prove(start: Record<string, string>, change: Record<string, string | null>, command: ProjectCommand, extra: Partial<Parameters<typeof runTestProof>[0]> = {}, ids: "file" | "bare" = "file", installed?: (phase: Phase) => InstalledNames): Promise<{ proof: TestProof; calls: string[] }> {
  const made = await repositoryWithCandidate(start, change);
  try {
    const runners = sidesRunner(made.directory, { ids });
    // Deep check 1227: the package lists of the side the runners are on (by what is laid over the original code: nothing is C, the tests B, the tests and a build file BH).
    let phase: Phase = "head";
    if (installed !== undefined) {
      runners.installedNames = async () => installed(phase);
      extra = { ...extra, originalCode: (repositories) => {
        const inner = gitOriginalCode(repositories);
        const overlay = repositories[0]!.overlay ?? [];
        const here: Phase = overlay.length === 0 ? "C" : overlay.some((path) => path === "package.json") ? "BH" : "B";
        return { run: async <R>(work: () => Promise<R>): Promise<R> => { phase = here; try { return await inner.run(work); } finally { phase = "head"; } } };
      }, ...extra };
    }
    const head = await runners.runProjectCommand(command, new AbortController().signal);
    expect(head.exitCode).toBe(0);
    const headRow: CommandRun = { checkId: "readiness:0", side: "head", exitCode: 0, report: runners.lastReport() ?? { state: "none", reason: "no_runner_report" } };
    runners.calls.length = 0;
    const proof = await runTestProof({
      plan: { source: "project", readiness: [command], projectBefore: ["unknown"] }, newEntries: [{ ...passedEntry("readiness:0", [command.executable, ...command.args].join(" ")), output: head.stdout }], runners,
      repositories: [{ repositoryId: "fx", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }], candidateDigest: "c".repeat(64), rootPath: made.directory,
      signal: new AbortController().signal, budgetMs: 600_000, headReports: [headRow], ...extra,
    });
    expect(TestProofWriteSchema.safeParse(JSON.parse(serializeTestProof(proof))).success).toBe(true);
    expect(TestProofSchema.safeParse(proof).success).toBe(true);
    return { proof, calls: runners.calls.map((call) => [call.command.executable, ...call.command.args].join(" ")) };
  } finally {
    await rm(made.directory, { recursive: true, force: true });
  }
}

const KEEP_START = { "src/code.js": "a=1\nb=1\n", "tests/old.test.js": "T keepA a 1\n", "tests/other.test.js": "T keepB b 1\n" };

describe("runTestProof: C for every compared check in the clean round", () => {
  it("a check whose B answer needed no C still gets C, read per test; the change's test readings are the same as without it", async () => {
    // The new test fails on the old code by an assertion (it RAN: per test, no control needed).
    const change = { "src/code.js": "a=1\nb=1\nc=2\n", "tests/new.test.js": "T newC c 2\n" };
    const start = { ...KEEP_START, "src/code.js": "a=1\nb=1\nc=1\n" };
    const before = await prove(start, change, NODE_ALL);
    const after = await prove(start, change, NODE_ALL, { keepOriginalRuns: true });
    expect(before.proof.controlRuns).toBeUndefined();
    expect(before.calls).toHaveLength(1);
    expect(after.calls).toHaveLength(2);
    expect(after.proof.items).toEqual(before.proof.items);
    expect(after.proof.items.find((item) => item.test === "tests/new.test.js::newC")).toMatchObject({ verdict: "proves_change", reason: "failed_on_old" });
    expect(after.proof.controlRuns).toEqual([expect.objectContaining({ checkId: "readiness:0", command: "check", after: "passed", tests: "read", keptPassed: ["tests/old.test.js::keepA", "tests/other.test.js::keepB"], keptPassedCount: 2, controlFailed: [] })]);
  });

  it("C3b: B does not even load the new test (a new function), C still answers for the old tests", async () => {
    const change = { "src/code.js": "a=1\nb=1\nchunk=3\n", "tests/new.test.js": "T newChunk chunk 3\n" };
    const { proof } = await prove(KEEP_START, change, NODE_ALL, { controlEveryCheck: true });
    expect(proof.controlRuns?.[0]?.keptPassed).toEqual(["tests/old.test.js::keepA", "tests/other.test.js::keepB"]);
  });

  // FAULT: the change breaks keepB's behaviour and rewrites the old test to match. C passes keepB (old test, old code) and H passes it (new test, new code): it must not be kept.
  it("a broken behaviour with its old test rewritten to match is never kept", async () => {
    const change = { "src/code.js": "a=1\nb=9\n", "tests/other.test.js": "T keepB b 9\n" };
    const { proof } = await prove(KEEP_START, change, NODE_ALL, { controlEveryCheck: true });
    expect(proof.controlRuns?.[0]?.keptPassed).toEqual(["tests/old.test.js::keepA"]);
  });

  // FAULT (review of #2245): the change breaks keepB's behaviour and updates the stored expected output keepB compares with (its snapshot); the test file itself is untouched. Never kept.
  it("an edited snapshot (or helper) beside an untouched old test keeps nothing; an added fixture keeps as before", async () => {
    const start = { ...KEEP_START, "tests/__snapshots__/other.test.js.snap": "b 1\n", "tests/helpers.js": "h 1\n" };
    const snapshot = await prove(start, { "src/code.js": "a=1\nb=1\nc=2\n", "tests/new.test.js": "T newC c 2\n", "tests/__snapshots__/other.test.js.snap": "b 9\n" }, NODE_ALL, { controlEveryCheck: true });
    expect(snapshot.proof.controlRuns?.[0]).toMatchObject({ tests: "read", keptPassed: [], keptPassedCount: 0 });
    const helper = await prove(start, { "src/code.js": "a=1\nb=1\nc=2\n", "tests/new.test.js": "T newC c 2\n", "tests/helpers.js": "h 9\n" }, NODE_ALL, { controlEveryCheck: true });
    expect(helper.proof.controlRuns?.[0]?.keptPassed).toEqual([]);
    const fixture = await prove(start, { "src/code.js": "a=1\nb=1\nc=2\n", "tests/new.test.js": "T newC c 2\n", "tests/fixtures/new.json": "{}\n" }, NODE_ALL, { controlEveryCheck: true });
    expect(fixture.proof.controlRuns?.[0]?.keptPassed).toEqual(["tests/old.test.js::keepA", "tests/other.test.js::keepB"]);
  });

  it("the coding run's sandbox (untrusted reports) runs C only when B needs it, and keeps no ids", async () => {
    const change = { "src/code.js": "a=1\nb=1\nchunk=3\n", "tests/new.test.js": "T newChunk chunk 3\n" };
    const { proof } = await prove(KEEP_START, change, NODE_ALL, { keepOriginalRuns: true, untrustedReports: true });
    for (const run of proof.controlRuns ?? []) expect(run).toMatchObject({ tests: "not_trusted", keptPassed: [] });
  });
});

describe("runTestProof: BH in B's place (L2, a task the change adds to its build file)", () => {
  const start = { "src/code.js": "initials=0\n", "package.json": JSON.stringify({ scripts: {} }), "tests/old.test.js": "T old initials 0\n" };
  const addTask = (code: string) => ({ "src/code.js": code, "package.json": JSON.stringify({ scripts: { "check-initials": "node --test tests/initials.test.js" } }), "tests/initials.test.js": "T initialsAB initials 2\n" });
  const command: ProjectCommand = { cwd: ".", executable: "npm", args: ["run", "check-initials"], timeoutSeconds: 60 };

  it("the task is missing on the old build; on BH the new test runs and fails on the old source: failed on the old code, read from BH", async () => {
    const { proof, calls } = await prove(start, addTask("initials=2\n"), command);
    expect(proof.readOnHeadBuild).toEqual(["readiness:0"]);
    expect(proof.items.find((item) => item.test === "tests/initials.test.js::initialsAB")).toMatchObject({ verdict: "proves_change", reason: "failed_on_old" });
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  // FAULT: the code change does not touch what the test checks (the build change alone makes it pass): BH passes, so it reads "passes without the change", never proof.
  it("when the test passes on BH (the change's code is not what makes it pass), it never proves", async () => {
    const same = { ...addTask("initials=0\nother=1\n"), "tests/initials.test.js": "T initialsAB initials 0\n" };
    const { proof } = await prove(start, same, command);
    expect(proof.readOnHeadBuild).toEqual(["readiness:0"]);
    for (const item of proof.items) expect(item.verdict).not.toBe("proves_change");
  });

  it("package lists: BH read in B's place counts its OWN list. The same lists keep the credit; a BH whose list cannot be read, or that lacks a package the candidate has, never credits (B's list is not used for it)", async () => {
    const names = (...list: string[]): InstalledNames => ({ state: "read", names: list });
    const lists = (byPhase: Partial<Record<Phase, InstalledNames | "throws">>) => (phase: Phase): InstalledNames => { const found = byPhase[phase] ?? names("a"); if (found === "throws") throw new Error("no list"); return found; };
    const verdicts = async (installed: (phase: Phase) => InstalledNames) => (await prove(start, addTask("initials=2\n"), command, {}, "file", installed)).proof.items.filter((item) => item.test === "tests/initials.test.js::initialsAB").map((item) => item.verdict);
    expect(await verdicts(lists({}))).toEqual(["proves_change"]);
    // B's list is fine and equal to the candidate's; only BH's cannot be read.
    expect(await verdicts(lists({ BH: "throws" }))).not.toContain("proves_change");
    // BH lacks a package the candidate has (B's list would have said otherwise).
    expect(await verdicts(lists({ head: names("a", "b"), B: names("a", "b"), BH: names("a") }))).not.toContain("proves_change");
  });

  it("drift: when only code files changed (no build file) two readable lists that differ are not compared; any other changed file keeps the comparison", async () => {
    const scripts = JSON.stringify({ scripts: { "check-initials": "node --test tests/initials.test.js" } });
    const first = { "src/code.js": "initials=0\n", "package.json": scripts, "tests/old.test.js": "T old initials 0\n" };
    const test = { "tests/initials.test.js": "T initialsAB initials 2\n" };
    const names = (...list: string[]): InstalledNames => ({ state: "read", names: list });
    const drifted = (phase: Phase): InstalledNames => (phase === "head" ? names("a", "b") : names("a"));
    const verdicts = async (change: Record<string, string>, installed: (phase: Phase) => InstalledNames) => (await prove(first, { ...change, ...test }, command, {}, "file", installed)).proof.items.filter((item) => item.test === "tests/initials.test.js::initialsAB").map((item) => item.verdict);
    // Only a code file: the lists drifted (a new name on the candidate's side), the credit stands.
    expect(await verdicts({ "src/code.js": "initials=2\n" }, drifted)).toEqual(["proves_change"]);
    // A code file and a file that could alter what is installed (no build-file name, not a known code kind): the comparison stands, so the lists decide.
    expect(await verdicts({ "src/code.js": "initials=2\n", "src/extra.cfg": "x=1\n" }, drifted)).not.toContain("proves_change");
    // An unreadable list still credits nothing with only code changed.
    expect(await verdicts({ "src/code.js": "initials=2\n" }, (phase) => (phase === "B" ? { state: "unreadable" } : names("a")))).not.toContain("proves_change");
  });

  it("with no code change at all, BH is never run in B's place and nothing proves", async () => {
    const { proof } = await prove(start, { "package.json": JSON.stringify({ scripts: { "check-initials": "node --test tests/initials.test.js" } }), "tests/initials.test.js": "T initialsAB initials 0\n" }, command);
    expect(proof.readOnHeadBuild).toBeUndefined();
    for (const item of proof.items) expect(item.verdict).not.toBe("proves_change");
  });
});
