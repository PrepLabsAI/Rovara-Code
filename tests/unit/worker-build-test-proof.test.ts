// FAIL BEFORE, PASS AFTER in Build: after the builder finishes and the project's checks pass, the tests it added or changed are run against the code as it was before the change.
// A new test that passes there too earns the builder ONE extra turn, told by name; after that the result is recorded and the task goes on. Real git repositories in temp
// directories and the real comparison (test-proof.ts); only the "test runner" is the fake of tests/support/test-proof-fixture.ts, which reads the workspace files it finds,
// so a run on the original code really sees the original code. The extension is driven through a fake Pi, as the flaky-rerun tests do.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CheckReportSchema, type CheckReport, type PlannedTests, type ProjectCommand, type TestProof } from "../../packages/contracts/src/index.js";
import { checksSection } from "../../packages/contracts/src/checks-section.js";
import { NEW_TESTS_STILL_UNPROVEN_LINE, newTestsFeedback, newTestsRecord, unprovenTests, type NewTestsComparison } from "../../packages/worker/src/verification/build-test-proof.js";
import { AgentFilesRestoreError } from "../../packages/worker/src/verification/original-code.js";
import { isDocumentationOrConfigPath, newTestsComparison } from "../../packages/worker/src/verification/build-test-proof-run.js";
import { CHECKS_MESSAGE_TYPE, verificationExtension, type VerificationOptions } from "../../packages/worker/src/verification/extension.js";
import { ToolLoopGuard } from "../../packages/worker/src/tool-loop-guard.js";
import { FAKE_TEST_COMMAND, fakeTestRunner, git, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const SOURCE_1 = "export const value = 1;\n";
const SOURCE_2 = "export const value = 2;\n";
const TEST_EXPECTS = (n: number) => `import { value } from "./bug.js";\nexpect(value).toBe(${n});\n`;
const MINUTE = 60_000;

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function made(start: Record<string, string>, candidate: Record<string, string | null>) {
  const repository = await repositoryWithCandidate(start, candidate);
  cleanup.push(repository.directory);
  return repository;
}

/** Fake Pi: the extension's handlers, and a way to settle it as the agent finishing a turn. */
function fakePi(extension: unknown) {
  const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
  (extension as { factory: (pi: unknown) => void }).factory({ on: (name: string, handler: (event: unknown, context: unknown) => unknown) => { handlers.set(name, handler); } });
  return (): Promise<{ continue?: boolean; entries?: Array<{ customType?: string; content?: string }> }> =>
    Promise.resolve(handlers.get("agent_before_settle")!({ outcome: "completed", entries: [] }, { signal: new AbortController().signal })) as never;
}

interface World {
  start: Record<string, string>;
  candidate: Record<string, string | null>;
  /** Replaces the comparison's budget or turn allowance. */
  budgetMs?: number;
  canGrantTurn?: () => boolean;
  /** The tests the plan names, with the requirements that keep behaviour marked. */
  planned?: PlannedTests;
  /** Settles the agent this many times (it "finishes" again after each extra turn). */
  settles?: number;
  command?: ProjectCommand;
  /** What the builder does in its extra turn: files written and committed before it finishes again. */
  extraTurnWrites?: Record<string, string>;
  /** The candidate's identity changes while the original code is shown (it was not put back as it was). */
  driftAfterComparison?: boolean;
}

async function build(world: World) {
  const repository = await made(world.start, world.candidate);
  const calls: ProjectCommand[] = [];
  const runners = fakeTestRunner(repository.directory, calls);
  const reports: CheckReport[] = [];
  const notes: string[] = [];
  const turns: string[] = [];
  const drifted: string[] = [];
  let identityReads = 0;
  let compareCalls = 0;
  const command = world.command ?? FAKE_TEST_COMMAND;
  const extension = verificationExtension({
    plan: () => ({ source: "project", readiness: [command], projectBefore: ["passed"] }),
    runners, budgetMs: () => world.budgetMs ?? 30 * MINUTE, signal: new AbortController().signal,
    recorder: { settled: async () => undefined, observeCall: async () => undefined, observe: () => undefined, observeExecutionEnd: () => undefined, observeTurnEnd: () => undefined } as unknown as VerificationOptions["recorder"],
    onReport: (report) => { reports.push(report); },
    ...(world.driftAfterComparison !== true ? {} : { candidateIdentity: async () => (identityReads++ < 2 ? "same" : "moved"), onCandidateDrift: () => { drifted.push("drift"); } }),
    newTests: {
      compare: (() => { const real = newTestsComparison({
        repositories: async () => ({
          candidateDigest: "d".repeat(64),
          // The candidate as it is now: the extra turn's files are committed, as the build step commits the worktree before its checks.
          repositories: [{ repositoryId: "app", directory: repository.directory, startCommit: repository.startCommit, candidateTreeSha: git(repository.directory, "rev-parse", "HEAD^{tree}") }],
        }),
        runners, rootPath: repository.directory,
      }); return (input: Parameters<typeof real>[0]) => { compareCalls += 1; return real(input); }; })(),
      ...(world.planned === undefined ? {} : { planned: world.planned }),
      ...(world.canGrantTurn === undefined ? {} : { canGrantTurn: world.canGrantTurn }),
      onTurn: () => { turns.push("turn"); },
      onNote: (message) => { notes.push(message); },
    },
  });
  const settle = fakePi(extension);
  const results: Array<Awaited<ReturnType<typeof settle>>> = [];
  for (let index = 0; index < (world.settles ?? 1); index += 1) {
    if (index > 0 && world.extraTurnWrites !== undefined) {
      for (const [path, content] of Object.entries(world.extraTurnWrites)) {
        await mkdir(dirname(join(repository.directory, path)), { recursive: true });
        await writeFile(join(repository.directory, path), content);
      }
      git(repository.directory, "add", "-A");
      git(repository.directory, "commit", "-q", "-m", "extra turn");
    }
    results.push(await settle());
  }
  return { results, reports, notes, turns, calls, repository, drifted, compareCalls: () => compareCalls };
}

// The new test passes on the old code too: the source changes but the value does not, so the test would pass without the change.
const PASSES_ON_OLD = { start: { "src/bug.ts": SOURCE_1 }, candidate: { "src/bug.ts": "export const value = 1; // refactored\n", "src/bug.test.ts": TEST_EXPECTS(1) } };
// A correct test: it fails on the old code (value is 1) and passes on the new (value is 2).
const PROVES = { start: { "src/bug.ts": SOURCE_1 }, candidate: { "src/bug.ts": SOURCE_2, "src/bug.test.ts": TEST_EXPECTS(2) } };

// A test of behaviour that stays the same passes on both codes: that is what proves it, so no turn asks for one that fails on the old code (2026-12-29).
describe("a new test of a requirement that keeps behaviour", () => {
  const KEEP: PlannedTests = { requirements: [{ id: "1", keep: true, tests: [] }], onlyKeep: true };
  it("gives no extra turn when every requirement keeps behaviour: the check is reported at once, and the record still says what was measured", async () => {
    const run = await build({ ...PASSES_ON_OLD, planned: KEEP });
    expect(run.turns).toEqual([]);
    expect(run.results.map((result) => result.continue)).toEqual([undefined]);
    expect(run.reports).toHaveLength(1);
    expect(run.reports[0]).toMatchObject({ status: "verified", newTests: { outcome: "did_not_prove", extraTurn: "not_needed" } });
    expect(run.notes).toEqual(["1 new test passes on the code as it was before and on the new code, as a test of behaviour that stays the same should. Rovara did not ask the builder to change it."]);
  });
  it("still gives the turn when a requirement of new behaviour is there too and the check cannot say whose test it is", async () => {
    const run = await build({ ...PASSES_ON_OLD, planned: { requirements: [...KEEP.requirements, { id: "2", keep: false, tests: ["src/bug.test.ts::x"] }], onlyKeep: false } });
    expect(run.turns).toEqual(["turn"]);
    expect(run.results[0]!.entries?.at(-1)?.content).toContain("Requirement 1 keeps behaviour as it was");
  });
});

describe("a new test that passes on the old code too", () => {
  it("gives the builder exactly one extra turn, with the check named, and runs nothing more until the builder finishes again", async () => {
    const run = await build(PASSES_ON_OLD);
    const [first] = run.results;
    expect(first!.continue).toBe(true);
    const message = first!.entries?.at(-1);
    expect(message?.customType).toBe(CHECKS_MESSAGE_TYPE);
    expect(message?.content).toContain(`Your new or changed tests in the check "npm test" pass on the old code too, so they don't prove the change.`);
    expect(message?.content).toContain("You have one more turn");
    expect(run.reports).toHaveLength(0);
    expect(run.turns).toEqual(["turn"]);
    expect(run.notes).toEqual(["New tests did not prove the change: 1 still passes on the code as it was before. Rovara asked the builder for one more turn."]);
    // The round on the candidate, then once on the original code.
    expect(run.calls).toHaveLength(2);
  });

  it("then records the result and goes on when the builder finishes again with the test unchanged, with no second extra turn", async () => {
    const run = await build({ ...PASSES_ON_OLD, settles: 3 });
    expect(run.results.map((result) => result.continue)).toEqual([true, undefined, undefined]);
    expect(run.turns).toHaveLength(1);
    // One report per settle after the turn (a queued message settles again): each says the same, and the task is verified.
    expect(run.reports).toHaveLength(2);
    for (const report of run.reports) {
      expect(report).toMatchObject({ status: "verified", extraTry: "not_needed", newTests: { outcome: "did_not_prove", extraTurn: "given", unproven: ["npm test"] } });
      expect(CheckReportSchema.safeParse(report).success).toBe(true);
    }
    expect(run.notes.filter((line) => line === NEW_TESTS_STILL_UNPROVEN_LINE)).toHaveLength(2);
    // Rounds and comparisons: 2 for the first settle, then 2 for each later one. Never an extra turn's worth more.
    expect(run.calls).toHaveLength(6);
  });

  it("records `proved` with the turn marked given when the builder fixes the code and the test in its extra turn", async () => {
    // The extra turn makes the value really change, so the same test now fails on the old code.
    const run = await build({ ...PASSES_ON_OLD, settles: 2, extraTurnWrites: { "src/bug.ts": SOURCE_2, "src/bug.test.ts": TEST_EXPECTS(2) } });
    expect(run.results.map((result) => result.continue)).toEqual([true, undefined]);
    expect(run.reports).toHaveLength(1);
    expect(run.reports[0]).toMatchObject({ status: "verified", newTests: { outcome: "proved", extraTurn: "given", unproven: [] } });
    expect(run.notes).toHaveLength(1);
  });
});

describe("a correct test", () => {
  it("proceeds with no extra turn and records that it proved the change", async () => {
    const run = await build(PROVES);
    expect(run.results[0]!.continue).toBeUndefined();
    expect(run.turns).toEqual([]);
    expect(run.notes).toEqual([]);
    expect(run.reports).toHaveLength(1);
    expect(run.reports[0]).toMatchObject({ status: "verified", extraTry: "not_needed", newTests: { outcome: "proved", extraTurn: "not_needed", unproven: [] } });
    // The candidate, the original code with the new test, and (P3) the control: the original code as it was, whose own tests pass, so the failure is the new test's.
    expect(run.calls).toHaveLength(3);
  });
});

describe("a test that does not pass on the new code", () => {
  it("is the regression turn's, not this one's: the comparison is not run on a failing round", async () => {
    // The test expects 2, the code says 1: the check fails now although it passed before (the old tests).
    const run = await build({ start: { "src/bug.ts": SOURCE_1, "src/bug.test.ts": TEST_EXPECTS(1) }, candidate: { "src/bug.test.ts": TEST_EXPECTS(2) } });
    expect(run.results[0]!.continue).toBe(true);
    expect(run.results[0]!.entries?.at(-1)?.content).toContain("found a regression");
    expect(run.turns).toEqual([]);
    expect(run.calls).toHaveLength(1);
    expect(run.compareCalls()).toBe(0);
  });

  it("is still not compared when the builder finishes again with the check failing after its regression turn", async () => {
    const run = await build({ start: { "src/bug.ts": SOURCE_1, "src/bug.test.ts": TEST_EXPECTS(1) }, candidate: { "src/bug.test.ts": TEST_EXPECTS(2) }, settles: 2 });
    expect(run.results.map((result) => result.continue)).toEqual([true, undefined]);
    expect(run.reports[0]).toMatchObject({ status: "regression", extraTry: "given" });
    expect(run.compareCalls()).toBe(0);
  });
});

describe("the candidate after the comparison", () => {
  it("must be what the checks ran on: a candidate that moved while the original code was shown is not verified, and no turn is given", async () => {
    const run = await build({ ...PROVES, driftAfterComparison: true });
    expect(run.results[0]!.continue).toBeUndefined();
    expect(run.drifted).toEqual(["drift"]);
    expect(run.reports).toHaveLength(1);
    expect(run.reports[0]).toMatchObject({ status: "not_verified", notVerifiedReason: "error" });
    expect(run.reports[0]!.newTests).toBeUndefined();
  });
});

describe("what is exempt", () => {
  const cases: Array<[string, Record<string, string>, Record<string, string | null>]> = [
    ["a documentation-only change", { "src/bug.ts": SOURCE_1, "README.md": "a\n" }, { "README.md": "b\n", "docs/guide.md": "new\n" }],
    ["a documentation file that sits in a tests folder", { "src/bug.ts": SOURCE_1 }, { "tests/README.md": "how to run\n" }],
    ["a configuration-only change", { "src/bug.ts": SOURCE_1, "package.json": "{}\n" }, { "package.json": "{\"name\":\"x\"}\n", "tsconfig.json": "{}\n", ".github/ci.yml": "a: 1\n" }],
    ["a change with no new or changed test", { "src/bug.ts": SOURCE_1 }, { "src/bug.ts": "export const value = 1; // refactored\n" }],
  ];
  for (const [name, start, candidate] of cases) {
    it(`${name}: no extra turn, nothing recorded, and the original code is never run`, async () => {
      const run = await build({ start, candidate });
      expect(run.results[0]!.continue).toBeUndefined();
      expect(run.turns).toEqual([]);
      expect(run.notes).toEqual([]);
      expect(run.reports[0]!.newTests).toBeUndefined();
      expect(run.reports[0]!.status).toBe("verified");
      expect(run.calls).toHaveLength(1);
    });
  }

  it("is not exempt when a test file changes alongside documentation", async () => {
    const run = await build({ ...PASSES_ON_OLD, candidate: { ...PASSES_ON_OLD.candidate, "README.md": "text\n" } });
    expect(run.results[0]!.continue).toBe(true);
  });

  it("names the paths that are documentation or configuration, and only those", () => {
    for (const path of ["README.md", "docs/a.md", "tests/README.md", "package.json", "config/app.yaml", "a/b/settings.toml", ".github/workflows/ci.yml", "uv.lock"]) expect(isDocumentationOrConfigPath(path), path).toBe(true);
    for (const path of ["src/a.ts", "tests/a.test.ts", "app.py", "main.go", "Makefile", "script.sh", "docs/example.py"]) expect(isDocumentationOrConfigPath(path), path).toBe(false);
  });
});

describe("the budget", () => {
  it("is respected: with no tool calls left the builder is not given the turn, and the result is recorded at once", async () => {
    const guard = new ToolLoopGuard(25);
    for (let call = 0; call < 10; call += 1) guard.beforeToolCall();
    expect(guard.callsRemaining).toBe(15);
    const run = await build({ ...PASSES_ON_OLD, canGrantTurn: () => guard.callsRemaining >= 20 });
    expect(run.results[0]!.continue).toBeUndefined();
    expect(run.turns).toEqual([]);
    expect(run.reports[0]).toMatchObject({ status: "verified", newTests: { outcome: "did_not_prove", extraTurn: "not_needed" } });
    expect(run.notes).toEqual([NEW_TESTS_STILL_UNPROVEN_LINE]);
  });

  it("gives the turn while the allowance holds", async () => {
    const guard = new ToolLoopGuard(300);
    const run = await build({ ...PASSES_ON_OLD, canGrantTurn: () => guard.callsRemaining >= 20 });
    expect(run.results[0]!.continue).toBe(true);
  });

  it("counts calls the way the backstop does: none left after the limit, never below zero", () => {
    const guard = new ToolLoopGuard(3);
    expect(guard.callsRemaining).toBe(3);
    for (let call = 0; call < 5; call += 1) guard.beforeToolCall();
    expect(guard.callsRemaining).toBe(0);
  });

  it("does not run the original code when too little of the round's budget is left, and asks for nothing", async () => {
    const run = await build({ ...PASSES_ON_OLD, budgetMs: 30_000 });
    expect(run.results[0]!.continue).toBeUndefined();
    expect(run.turns).toEqual([]);
    expect(run.reports[0]).toMatchObject({ status: "verified", newTests: { outcome: "not_checked", extraTurn: "not_needed" } });
    expect(run.calls).toHaveLength(1);
  });
});

// ---- the reading of the comparison (no git, no runner)

const DIGEST = "d".repeat(64);
const item = (verdict: TestProof["items"][number]["verdict"], over: Partial<TestProof["items"][number]> = {}): TestProof["items"][number] => ({
  checkId: "readiness:0", label: "npm test", granularity: "check", verdict,
  reason: verdict === "proves_change" ? "assertion_failed_on_old" : verdict === "does_not_prove" ? "passed_on_old" : verdict === "not_applicable" ? "not_a_test_check" : "load_failure_on_old", ...over,
});
const proof = (items: TestProof["items"], over: Partial<TestProof> = {}): TestProof => ({
  schemaVersion: 1, candidateDigest: DIGEST, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, items, durationMs: 1, ...over,
});

describe("the comparison, read", () => {
  it("names only the tests that pass on the old code too", () => {
    const items = [item("proves_change", { test: "test_a" }), item("does_not_prove", { test: "test_x" }), item("could_not_run_on_old", { test: "test_c" }), item("not_checked", { test: "test_d" })];
    expect(unprovenTests(proof(items)).map((entry) => entry.test)).toEqual(["test_x"]);
  });

  it("finds nothing unproven in a comparison that was not made", () => {
    const items = [item("does_not_prove")];
    expect(unprovenTests(proof(items, { status: "not_checked", note: "budget" }))).toEqual([]);
    expect(unprovenTests(proof(items, { status: "no_changed_tests", note: "no_changed_tests" }))).toEqual([]);
  });

  it("tells the builder, per test, the exact result", () => {
    const text = newTestsFeedback(proof([item("does_not_prove", { granularity: "test", test: "test_x" })]));
    expect(text).toContain("- Your new test test_x passes on the old code too, so it doesn't prove the change.");
    expect(text).toContain("You have one more turn");
    expect(text).toContain("Rovara does not give another turn after this one.");
  });

  it("tells the builder only about the tests that pass on the old code too, never about one that proves the change", () => {
    const text = newTestsFeedback(proof([
      item("proves_change", { granularity: "test", test: "test_proves_it" }), item("does_not_prove", { granularity: "test", test: "test_proves_nothing" }),
      item("could_not_run_on_old", { granularity: "test", test: "test_cannot_load" }),
    ]));
    expect(text).toContain("test_proves_nothing");
    expect(text).not.toContain("test_proves_it");
    expect(text).not.toContain("test_cannot_load");
  });

  it("names at most five and counts the rest, one line each, with markup removed", () => {
    const many = Array.from({ length: 7 }, (_, index) => item("does_not_prove", { granularity: "test", test: `test_${String(index)} <b>\n\`x\`` }));
    const text = newTestsFeedback(proof(many));
    expect(text.split("\n").filter((line) => line.startsWith("- Your new test"))).toHaveLength(5);
    expect(text).toContain("- And 2 more.");
    for (const forbidden of ["<b>", "`"]) expect(text).not.toContain(forbidden);
    const record = newTestsRecord(proof(many), "given");
    expect(record?.unproven).toHaveLength(5);
    expect(record?.unproven.every((name) => !name.includes("\n") && !name.includes("<") && !name.includes("`"))).toBe(true);
  });

  it("records did_not_prove over proved when any test passes on both, and proved only when something fails on the old code", () => {
    expect(newTestsRecord(proof([item("proves_change"), item("does_not_prove", { checkId: "readiness:1" })]), "given")).toMatchObject({ outcome: "did_not_prove", extraTurn: "given" });
    expect(newTestsRecord(proof([item("proves_change")]), "not_needed")).toEqual({ outcome: "proved", extraTurn: "not_needed", unproven: [] });
    expect(newTestsRecord(proof([item("could_not_run_on_old")]), "not_needed")).toEqual({ outcome: "not_checked", extraTurn: "not_needed", unproven: [] });
  });

  it("records nothing when nothing was compared", () => {
    expect(newTestsRecord(proof([], { status: "no_changed_tests", note: "no_changed_tests" }), "not_needed")).toBeUndefined();
    expect(newTestsRecord(proof([item("not_applicable")], { status: "not_checked", note: "no_test_checks" }), "not_needed")).toBeUndefined();
    expect(newTestsRecord(proof([], { status: "not_checked", note: "original_code_unavailable" }), "not_needed")).toBeUndefined();
  });
});

// ---- shown plainly on the task and in the pull request evidence

describe("the record is shown plainly", () => {
  const report = (newTests: CheckReport["newTests"]): CheckReport => ({
    status: "verified", source: "project", preambleVersion: "1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "success", checks: [
      { id: "readiness:0", label: "npm test", source: "project", before: "passed", after: "passed", class: "passing", output: "ok", durationMs: 1 },
    ], ...(newTests === undefined ? {} : { newTests }),
  });

  it("is a sentence in the pull request's checks section when the tests still do not prove the change after the extra turn", () => {
    const section = checksSection(undefined, report({ outcome: "did_not_prove", extraTurn: "given", unproven: ["npm test", "tests/a.test.ts: test_x"] }));
    expect(section).toContain("**New tests did not prove the change:** `npm test`, `tests/a.test.ts: test_x` also pass on the code as it was before the change. Rovara asked the builder to fix this once, and it still holds.");
    // It is a statement, not a block: the pull request is not turned into a draft by it.
    expect(section).toContain("No check that passed before this change fails now.");
  });

  it("is absent for a proof, an unchecked comparison and a report without one", () => {
    for (const newTests of [undefined, { outcome: "proved" as const, extraTurn: "given" as const, unproven: [] }, { outcome: "not_checked" as const, extraTurn: "not_needed" as const, unproven: [] }]) {
      expect(checksSection(undefined, report(newTests))).not.toContain("did not prove the change");
    }
  });

  it("is a field older readers' reports do without, and a strict one: nothing else rides in it", () => {
    expect(CheckReportSchema.safeParse(report(undefined)).success).toBe(true);
    expect(CheckReportSchema.safeParse({ ...report(undefined), newTests: { outcome: "did_not_prove", extraTurn: "given", unproven: [], extra: 1 } }).success).toBe(false);
    expect(CheckReportSchema.safeParse({ ...report(undefined), newTests: { outcome: "bad", extraTurn: "given", unproven: [] } }).success).toBe(false);
    expect(CheckReportSchema.safeParse({ ...report(undefined), newTests: { outcome: "proved", extraTurn: "given", unproven: Array.from({ length: 6 }, () => "x") } }).success).toBe(false);
  });
});

// ---- review of #1851: guards the tests above did not reach (each killed a surviving mutant)

describe("the comparison's own guards", () => {
  const quietRecorder = { settled: async () => undefined, observeCall: async () => undefined, observe: () => undefined, observeExecutionEnd: () => undefined, observeTurnEnd: () => undefined } as unknown as VerificationOptions["recorder"];
  const unproven: NewTestsComparison = { kind: "compared", proof: proof([item("does_not_prove")]) };

  it("compares nothing for a task checked only by the builder's own commands (no project check): no turn and nothing recorded", async () => {
    let compareCalls = 0;
    const reports: CheckReport[] = [];
    const settle = fakePi(verificationExtension({
      plan: () => ({ source: "agent_commands", agentRuns: [{ order: 0, command: "make test", replay: "make test", exitCode: 0, afterFirstEdit: false, output: "ok" }] }),
      runners: { runProjectCommand: async () => { throw new Error("no project command here"); }, runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "ok" }) },
      budgetMs: () => 30 * MINUTE, signal: new AbortController().signal, recorder: quietRecorder,
      onReport: (report) => { reports.push(report); },
      newTests: { compare: async () => { compareCalls += 1; return unproven; } },
    }));
    const result = await settle();
    expect(result.continue).toBeUndefined();
    expect(compareCalls).toBe(0);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ status: "verified", source: "agent_commands" });
    expect(reports[0]!.newTests).toBeUndefined();
  });

  it("reports a run stopped during the comparison as stopped, gives no turn and records nothing", async () => {
    const repository = await made(PASSES_ON_OLD.start, PASSES_ON_OLD.candidate);
    const stop = new AbortController();
    const reports: CheckReport[] = [];
    const turns: string[] = [];
    const settle = fakePi(verificationExtension({
      plan: () => ({ source: "project", readiness: [FAKE_TEST_COMMAND], projectBefore: ["passed"] }),
      runners: fakeTestRunner(repository.directory), budgetMs: () => 30 * MINUTE, signal: stop.signal, recorder: quietRecorder,
      onReport: (report) => { reports.push(report); },
      newTests: { compare: async () => { stop.abort(); return unproven; }, onTurn: () => { turns.push("turn"); } },
    }));
    const result = await settle();
    expect(result.continue).toBeUndefined();
    expect(turns).toEqual([]);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ status: "not_verified", notVerifiedReason: "stopped" });
    expect(reports[0]!.newTests).toBeUndefined();
  });

  it("rethrows a workspace that cannot be trusted, and claims nothing for any other fault", async () => {
    const repository = await made(PASSES_ON_OLD.start, PASSES_ON_OLD.candidate);
    const compareWith = (fault: Error) => newTestsComparison({
      repositories: async () => ({
        candidateDigest: DIGEST,
        repositories: [{ repositoryId: "app", directory: repository.directory, startCommit: repository.startCommit, candidateTreeSha: git(repository.directory, "rev-parse", "HEAD^{tree}") }],
      }),
      runners: fakeTestRunner(repository.directory), rootPath: repository.directory,
      runProof: async () => { throw fault; },
    });
    const input = { plan: { source: "project" as const, readiness: [FAKE_TEST_COMMAND] }, entries: [], budgetMs: 30 * MINUTE, signal: new AbortController().signal };
    await expect(compareWith(new AgentFilesRestoreError("the agent's files could not be put back"))(input)).rejects.toBeInstanceOf(AgentFilesRestoreError);
    await expect(compareWith(new Error("git broke"))(input)).resolves.toBeUndefined();
  });
});
