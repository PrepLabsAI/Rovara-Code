// CLEAN BUILD PROOF (fix 3 of the 14 Dec retest diagnosis): the build step re-runs the passing test checks in a clean proof round and compares the new tests with the original code on that round's TRUSTED reports.
// The round here is a stand-in with the real round's contract (`runners`, `reports()`, `notes()`, `close()`): a runner whose report rows are kept per check, as `proof-round.ts` keeps them.
import { afterEach, describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import type { CommandRun, ProjectCommand } from "../../packages/contracts/src/index.js";
import { CheckNotRunError, type CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { newTestsComparison } from "../../packages/worker/src/verification/build-test-proof-run.js";
import { cleanBuildProof, type CleanRoundMaker } from "../../packages/worker/src/verification/clean-build-proof.js";
import { runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { headRowOf, reportingRunner, withoutReports, type ReportingRunner, type ReportingRunnerOptions } from "../support/fails-without-change-fixture.js";
import { passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const COMMAND: ProjectCommand = { cwd: ".", executable: "pytest", args: [], timeoutSeconds: 60 };
const START = { "src/feature.txt": "return wrong\n", "tests/old.spec.txt": 'test a: src/feature.txt has "return"\n' };
const CANDIDATE = { "src/feature.txt": "return right\n", "tests/new.spec.txt": 'test feature: src/feature.txt has "right"\n' };
const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function repository(options: ReportingRunnerOptions = {}) {
  const made = await repositoryWithCandidate(START, CANDIDATE);
  cleanup.push(made.directory);
  const identity = [{ repositoryId: "app", commitSha: made.candidateCommit, treeSha: made.candidateTreeSha }];
  const repositories = [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }];
  return { made, identity, repositories, runner: reportingRunner(made.directory, options) };
}

/** A round as `proof-round.ts` gives one: the runners' report rows are kept per check (the first run of a check), `close()` is counted. */
function fakeRound(runner: ReportingRunner, extra: { run?: (command: ProjectCommand, signal: AbortSignal) => Promise<void> } = {}) {
  const rows: CommandRun[] = [];
  let current: string | undefined;
  const state = { closed: 0, commands: 0 };
  const runners: CheckRunners = {
    ...runner,
    beginCheck(checkId) { current = checkId; runner.beginCheck?.(checkId); },
    async runProjectCommand(command, signal, session) {
      state.commands += 1;
      await extra.run?.(command, signal);
      const result = await runner.runProjectCommand(command, signal, session);
      const report = runner.lastReport?.();
      if (current !== undefined && report !== undefined && !rows.some((row) => row.checkId === current)) rows.push({ checkId: current, side: "head", exitCode: result.exitCode, report });
      current = undefined;
      return result;
    },
  };
  const round = { runners, reports: () => [...rows], notes: () => ["round note"], close: () => { state.closed += 1; return Promise.resolve(); } };
  return { round, state };
}

const input = (setup: Awaited<ReturnType<typeof repository>>, makeRound: CleanRoundMaker, extra: Partial<Parameters<typeof cleanBuildProof>[0]> = {}) => ({
  makeRound, plan: { source: "project" as const, readiness: [COMMAND], projectBefore: ["unknown" as const] }, entries: [passedEntry("readiness:0", "test")], repositories: setup.repositories, candidate: setup.identity,
  candidateDigest: "a".repeat(64), rootPath: setup.made.directory, signal: new AbortController().signal, budgetMs: 600_000, ...extra,
});

describe("the happy path: the passing test check is run again in a clean round and its reports are trusted", () => {
  it("gives per-test proof from the round's reports (words no pattern knows still prove the change: the report says the test failed on the original code)", async () => {
    const setup = await repository({ failText: "odd" });
    const { round, state } = fakeRound(setup.runner);
    const seen: Array<Parameters<typeof runTestProof>[0]> = [];
    const outcome = await cleanBuildProof(input(setup, () => ({ round }), { runProof: (options) => { seen.push(options); return runTestProof(options); } }));
    expect(outcome.kind).toBe("proof");
    if (outcome.kind !== "proof") return;
    // One run of the check on the clean copy, named as the check it is, and one round, closed.
    expect(setup.runner.begun[0]).toBe("readiness:0");
    expect(state.closed).toBe(1);
    expect(outcome.notes).toEqual(["round note"]);
    // The reports are the round's and are passed as trusted: no `untrustedReports`.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.untrustedReports).toBeUndefined();
    expect(seen[0]!.headReports).toHaveLength(1);
    expect(seen[0]!.runners).toBe(round.runners);
    // Per test, not per check, and credited from the report.
    expect(outcome.proof.items.map((item) => item.granularity)).toContain("test");
    expect(outcome.proof.items.map((item) => item.verdict)).toContain("proves_change");
    expect(outcome.proof.items.map((item) => item.reason)).not.toContain("unrecognized_failure_on_old");
  });

  it("runs only the checks that run the changed tests, once (a lint check is not run on the clean copy)", async () => {
    const setup = await repository();
    const { round, state } = fakeRound(setup.runner);
    const lint: ProjectCommand = { cwd: ".", executable: "eslint", args: ["."], timeoutSeconds: 60 };
    const outcome = await cleanBuildProof(input(setup, () => ({ round }), {
      plan: { source: "project", readiness: [lint, COMMAND], projectBefore: ["unknown", "unknown"] }, entries: [passedEntry("readiness:0", "lint"), passedEntry("readiness:1", "test")],
    }));
    expect(outcome.kind).toBe("proof");
    // The comparison runs the test check on the original code once more; the lint check never runs here.
    expect(setup.runner.begun.filter((id) => id === "readiness:1").length).toBeGreaterThanOrEqual(1);
    expect(setup.runner.begun).not.toContain("readiness:0");
    expect(state.closed).toBe(1);
  });
});

describe("fallback to the agent's sandbox, with the reason", () => {
  it("a round that cannot be made: the comparison runs on the agent's runners with untrusted reports, and the reason is noted", async () => {
    const setup = await repository({ failText: "odd" });
    const workspaceRow = await headRowOf(setup.runner, COMMAND);
    const calls: Array<Parameters<typeof runTestProof>[0]> = [];
    const notes: string[] = [];
    const compare = newTestsComparison({
      repositories: () => Promise.resolve({ repositories: setup.repositories, candidateDigest: "a".repeat(64), candidate: setup.identity }),
      runners: withoutReports(setup.runner), rootPath: setup.made.directory, headReports: () => [workspaceRow],
      clean: { makeRound: () => ({ reason: "this worker has no task sandbox image to make a clean copy with" }), onNote: (message) => notes.push(message) },
      runProof: (options) => { calls.push(options); return runTestProof(options); },
    });
    const result = await compare({ plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "test")], budgetMs: 600_000, signal: new AbortController().signal });
    expect(result?.kind).toBe("compared");
    // Today's path: one comparison, the agent's reports, untrusted.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.untrustedReports).toBe(true);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("no task sandbox image");
    // FALSE-PROVEN GUARD: the agent-side report never upgrades; words no pattern knows stay unrecognized.
    const items = result?.kind === "compared" ? result.proof.items : [];
    expect(items.map((item) => item.verdict)).not.toContain("proves_change");
    expect(items.map((item) => item.reason)).toContain("unrecognized_failure_on_old");
  });

  it("a check that passed in the workspace but not on the clean copy falls back, and the round is closed", async () => {
    const setup = await repository();
    const { round, state } = fakeRound(setup.runner, { run: () => Promise.resolve() });
    // The clean copy's check fails (its dependencies are missing there).
    const failing: CheckRunners = { ...round.runners, runProjectCommand: () => Promise.resolve({ exitCode: 127, timedOut: false, stdout: "", stderr: "pytest: not found" }) };
    const outcome = await cleanBuildProof(input(setup, () => ({ round: { ...round, runners: failing } })));
    expect(outcome.kind).toBe("fallback");
    expect(outcome.kind === "fallback" ? outcome.reason : "").toContain("did not pass on a clean copy");
    expect(state.closed).toBe(1);
  });

  it("an original code that cannot be shown on a clean copy falls back (never worse than the agent's own comparison)", async () => {
    const setup = await repository();
    const { round } = fakeRound(setup.runner);
    const unavailable = { ...round.runners, originalCode: () => ({ run: () => Promise.reject(new Error("the original code needs private packages")) }) };
    const outcome = await cleanBuildProof(input(setup, () => ({ round: { ...round, runners: unavailable } })));
    expect(outcome).toEqual({ kind: "fallback", reason: "the original code could not be shown on a clean copy", notes: ["round note"] });
  });

  // RERUN diagnosis 14 Dec (X5): the clean entry's own sentence was thrown away, so "(it did not run)" could not be named from what was stored.
  describe("a clean check that did not run keeps Rovara's own sentence, redacted and bounded, and the round's notes", () => {
    const SECRET = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const refusing = (round: ReturnType<typeof fakeRound>["round"], message: string): CleanRoundMaker => () => ({
      round: { ...round, runners: { ...round.runners, runProjectCommand: () => Promise.reject(new CheckNotRunError(message)) } },
    });

    it("the reason names the step and why; a token in it is redacted; the round's notes come with it", async () => {
      const setup = await repository();
      const { round, state } = fakeRound(setup.runner);
      const outcome = await cleanBuildProof(input(setup, refusing(round, `Rovara did not run this check on a clean copy of the code: the offline npm install failed (npm error code EUSAGE, \`npm ci\` can only install with an existing package-lock.json) ${SECRET}`)));
      expect(outcome.kind).toBe("fallback");
      if (outcome.kind !== "fallback") return;
      expect(outcome.reason).toContain('did not pass on a clean copy (it did not run: Rovara did not run this check on a clean copy of the code: the offline npm install failed');
      expect(outcome.reason).toContain("EUSAGE");
      expect(outcome.reason).not.toContain(SECRET);
      expect(outcome.notes).toEqual(["round note"]);
      expect(state.closed).toBe(1);
    });

    it("only Rovara's first line is kept: project output after it (a check stopped when the budget ran out) is not copied", async () => {
      const setup = await repository();
      const { round } = fakeRound(setup.runner);
      const outcome = await cleanBuildProof(input(setup, refusing(round, "Rovara stopped this check when the time budget for checks ran out.\nPROJECT-LOG-LINE FAIL src/app.test.ts")));
      expect(outcome.kind === "fallback" ? outcome.reason : "").toContain("it did not run: Rovara stopped this check when the time budget for checks ran out");
      expect(outcome.kind === "fallback" ? outcome.reason : "").not.toContain("PROJECT-LOG-LINE");
    });

    it("a very long sentence is cut: the reason stays one bounded line", async () => {
      const setup = await repository();
      const { round } = fakeRound(setup.runner);
      const outcome = await cleanBuildProof(input(setup, refusing(round, `Rovara did not run this check on a clean copy of the code: ${"the install failed ".repeat(200)}`)));
      expect(outcome.kind === "fallback" ? outcome.reason : "").toMatch(/^.{1,360}$/u);
      expect(outcome.kind === "fallback" ? outcome.reason : "").not.toContain("\n");
    });

    it("the comparison says it on the timeline (reason, then the round's notes) and hands the same words to the proof pack; a compared run clears them", async () => {
      const setup = await repository({ failText: "odd" });
      const { round } = fakeRound(setup.runner);
      const workspaceRow = await headRowOf(setup.runner, COMMAND);
      const notes: string[] = [];
      const kept: Array<string | undefined> = [];
      const compare = newTestsComparison({
        repositories: () => Promise.resolve({ repositories: setup.repositories, candidateDigest: "a".repeat(64), candidate: setup.identity }),
        runners: withoutReports(setup.runner), rootPath: setup.made.directory, headReports: () => [workspaceRow],
        clean: { makeRound: refusing(round, "Rovara did not run this check on a clean copy of the code: the offline npm install failed"), onNote: (message) => notes.push(message), onFallback: (note) => kept.push(note) },
      });
      await compare({ plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "test")], budgetMs: 600_000, signal: new AbortController().signal });
      expect(notes[0]).toContain("(the check \"");
      expect(notes[0]).toContain("it did not run: Rovara did not run this check on a clean copy of the code: the offline npm install failed");
      expect(notes[0]).toContain("so it compared them in the agent's own workspace");
      expect(notes[1]).toBe("round note");
      expect(kept).toHaveLength(1);
      expect(kept[0]).toContain("the offline npm install failed");
      expect(kept[0]).toContain("round note");
      expect(kept[0]!.length).toBeLessThanOrEqual(600);
      // A later attempt that gives the comparison clears the note.
      const good = fakeRound(setup.runner);
      const again = newTestsComparison({
        repositories: () => Promise.resolve({ repositories: setup.repositories, candidateDigest: "a".repeat(64), candidate: setup.identity }),
        runners: withoutReports(setup.runner), rootPath: setup.made.directory, headReports: () => [workspaceRow],
        clean: { makeRound: () => ({ round: good.round }), onNote: () => undefined, onFallback: (note) => kept.push(note) },
      });
      await again({ plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "test")], budgetMs: 600_000, signal: new AbortController().signal });
      expect(kept.at(-1)).toBeUndefined();
    });
  });

  it("a stop, a throw while making the round, or too little time left each fall back with a reason; no changed test says nothing", async () => {
    const setup = await repository();
    const makeThrows = await cleanBuildProof(input(setup, () => { throw new Error("boom"); }));
    expect(makeThrows).toEqual({ kind: "fallback", reason: "the round could not be made (boom)" });
    const tooLate = await cleanBuildProof(input(setup, () => { throw new Error("must not be made"); }, { budgetMs: 1_000 }));
    expect(tooLate).toEqual({ kind: "fallback", reason: "not enough time was left in the checks' budget" });
    const nothing = await cleanBuildProof(input(setup, () => { throw new Error("must not be made"); }, { entries: [] }));
    expect(nothing).toEqual({ kind: "fallback", reason: undefined });
  });

  it("the time cap ends the attempt: the round is closed and the comparison goes on in the agent's sandbox", async () => {
    const setup = await repository();
    const { round, state } = fakeRound(setup.runner, { run: (_command, signal) => new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); }) });
    const outcome = await cleanBuildProof(input(setup, () => ({ round }), { capMs: 50, minBudgetMs: 10 }));
    expect(outcome.kind).toBe("fallback");
    expect(state.closed).toBe(1);
  });
});

describe("a check that FAILED on the clean copy is never proven in the agent's sandbox (FALSE PROVEN guard)", () => {
  const failingOn = (runners: CheckRunners): CheckRunners => ({ ...runners, runProjectCommand: () => Promise.resolve({ exitCode: 1, timedOut: false, stdout: "", stderr: "AssertionError: a file the commit does not hold" }) });

  it("is the clean round's answer: the check reads not_passed_on_new, nothing proves the change, and the agent's sandbox is never asked", async () => {
    const setup = await repository({ failText: "odd" });
    const { round, state } = fakeRound(setup.runner);
    const calls: Array<Parameters<typeof runTestProof>[0]> = [];
    const notes: string[] = [];
    const compare = newTestsComparison({
      repositories: () => Promise.resolve({ repositories: setup.repositories, candidateDigest: "a".repeat(64), candidate: setup.identity }),
      runners: withoutReports(setup.runner), rootPath: setup.made.directory, headReports: () => [],
      clean: { makeRound: () => ({ round: { ...round, runners: failingOn(round.runners) } }), onNote: (message) => notes.push(message) },
      runProof: (options) => { calls.push(options); return runTestProof(options); },
    });
    const result = await compare({ plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "test")], budgetMs: 600_000, signal: new AbortController().signal });
    expect(result?.kind).toBe("compared");
    // One comparison, on the clean round (no `untrustedReports`), with the clean copy's failed entry.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.untrustedReports).toBeUndefined();
    expect(calls[0]!.newEntries[0]!.after).toBe("failed");
    const items = result?.kind === "compared" ? result.proof.items : [];
    expect(items).toEqual([expect.objectContaining({ checkId: "readiness:0", verdict: "not_checked", reason: "not_passed_on_new" })]);
    expect(state.closed).toBe(1);
  });

  it("a failure on the clean copy followed by an original code that cannot be shown there is no comparison at all, never the sandbox's", async () => {
    const setup = await repository({ failText: "odd" });
    const { round } = fakeRound(setup.runner);
    const failing = { ...failingOn(round.runners), originalCode: () => ({ run: () => Promise.reject(new Error("private packages")) }) };
    const outcome = await cleanBuildProof(input(setup, () => ({ round: { ...round, runners: failing } }), {
      plan: { source: "project", readiness: [COMMAND, COMMAND], projectBefore: ["unknown", "unknown"] }, entries: [passedEntry("readiness:0", "test"), passedEntry("readiness:1", "test")],
      runProof: (options) => Promise.resolve({ ...emptyProof(options.candidateDigest), status: "not_checked", note: "original_code_unavailable" }),
    }));
    expect(outcome).toEqual({ kind: "no_comparison", reason: "the original code could not be shown on a clean copy" });
    const calls: Array<Parameters<typeof runTestProof>[0]> = [];
    const compare = newTestsComparison({
      repositories: () => Promise.resolve({ repositories: setup.repositories, candidateDigest: "a".repeat(64), candidate: setup.identity }),
      runners: withoutReports(setup.runner), rootPath: setup.made.directory,
      clean: { makeRound: () => ({ round: { ...round, runners: failing } }) },
      runProof: (options) => { calls.push(options); return Promise.resolve({ ...emptyProof(options.candidateDigest), status: "not_checked", note: "original_code_unavailable" }); },
    });
    expect(await compare({ plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "test")], budgetMs: 600_000, signal: new AbortController().signal })).toBeUndefined();
    // Only the clean attempt's comparison ran: the sandbox's never did.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.untrustedReports).toBeUndefined();
  });

  it("the fallback gets only the budget the clean attempt left", async () => {
    const setup = await repository();
    const calls: Array<Parameters<typeof runTestProof>[0]> = [];
    const compare = newTestsComparison({
      repositories: () => new Promise((resolve) => { setTimeout(() => resolve({ repositories: setup.repositories, candidateDigest: "a".repeat(64), candidate: setup.identity }), 60); }),
      runners: withoutReports(setup.runner), rootPath: setup.made.directory,
      clean: { makeRound: () => ({ reason: "no image" }) },
      runProof: (options) => { calls.push(options); return runTestProof(options); },
    });
    await compare({ plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", "test")], budgetMs: 600_000, signal: new AbortController().signal });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.budgetMs).toBeLessThanOrEqual(600_000 - 50);
  });
});

function emptyProof(candidateDigest: string) {
  return { schemaVersion: 1 as const, candidateDigest, status: "checked" as const, note: "completed" as const, changedTests: { added: 1, changed: 0, deleted: 0 }, items: [], durationMs: 0 };
}
