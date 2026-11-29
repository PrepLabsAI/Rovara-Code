// The setup scorecard's pure rules (scripts/setup-eval/scorecard.ts): how the facts a setup run and a setup check leave behind become Ready, Works with limits or Failed;
// how two scorecards are compared; the spending ceiling; and where a scorecard may be written. No network, no clock.
import { describe, expect, it } from "vitest";
import {
  CEILING_USD, RESULT_LABELS, SCORECARD_MEANING, SETUP_EVAL_REASONS, SetupEvalScorecardSchema, betaGuardProblem, classifyOutcome, diffScorecards, expectationMet, isOutsideRepo, mayStartNext, passKindOf,
  worstCaseUsdFrom, type SetupEvalEntry, type SetupEvalScorecard,
} from "../../scripts/setup-eval/scorecard.js";
import { SETUP_RUN_END_WORDS } from "../../packages/contracts/src/setup-run.js";

const proposedRun = { status: "ready", stop: "proposed", partial: false, verified: true, verifyFails: 0 };
const readyCheck = { status: "ready" };

describe("classifyOutcome: the table", () => {
  it.each([
    ["a proposed run and a passing check", { run: proposedRun, check: readyCheck }, "ready", "proposed_and_current_setup_checked", "done"],
    ["tests that fail after a good install", { run: proposedRun, check: { status: "failed", failedStage: "test_command" } }, "works_with_limits", "tests_failing", "tests"],
    ["a whole proposal whose citations were not all verified", { run: { ...proposedRun, verified: false }, check: readyCheck }, "works_with_limits", "proposal_unverified", "setup_run"],
    ["a whole proposal with a citation that failed its re-read", { run: { ...proposedRun, verifyFails: 1 }, check: readyCheck }, "works_with_limits", "proposal_unverified", "setup_run"],
    ["a whole proposal that says nothing about verification", { run: { status: "ready", stop: "proposed", partial: false }, check: readyCheck }, "works_with_limits", "proposal_unverified", "setup_run"],
    ["a run that used its commands and a passing check", { run: { status: "ready", stop: "attempts_used", partial: true }, check: readyCheck }, "works_with_limits", "partial_attempts_used", "setup_run"],
    ["a run that used its time and a passing check", { run: { status: "ready", stop: "time_used", partial: true }, check: readyCheck }, "works_with_limits", "partial_time_used", "setup_run"],
    ["a run that used its budget and a passing check", { run: { status: "ready", stop: "budget_used", partial: true }, check: readyCheck }, "works_with_limits", "partial_budget_used", "setup_run"],
    ["a run left waiting for a website and a passing check", { run: { status: "ready", stop: "hosts_waiting", partial: true }, check: readyCheck }, "works_with_limits", "partial_hosts_waiting", "setup_run"],
    ["a proposed run that says it is partial", { run: { status: "ready", stop: "proposed", partial: true }, check: readyCheck }, "works_with_limits", "partial_proposal", "setup_run"],
    ["a setup command that fails in the check", { run: proposedRun, check: { status: "failed", failedStage: "setup_command" } }, "failed", "setup_check_failed", "setup_check"],
    ["a check that failed with no stage named", { run: proposedRun, check: { status: "failed" } }, "failed", "setup_check_failed_other", "setup_check"],
    ["a check that failed outside the commands", { run: proposedRun, check: { status: "failed", failedStage: "other" } }, "failed", "setup_check_failed_other", "setup_check"],
    ["a check that is still going", { run: proposedRun, check: { status: "checking" } }, "failed", "check_timeout", "setup_check"],
    ["a check for an older revision", { run: proposedRun, check: { status: "outdated" } }, "failed", "check_outdated", "setup_check"],
    ["a check that never started", { run: proposedRun, check: { status: "unchecked" } }, "failed", "unknown_state", "setup_check"],
    ["no check at all", { run: proposedRun }, "failed", "unknown_state", "setup_check"],
    ["a run that failed", { run: { status: "failed" } }, "failed", "run_failed", "setup_run"],
    ["a run still going when the runner gave up", { run: { status: "running" } }, "failed", "run_timeout", "setup_run"],
    ["a run a person stopped", { run: { status: "ready", stop: "stopped_by_person", partial: true } }, "failed", "run_stopped_by_person", "setup_run"],
    ["a run that says setup needs a code change", { run: { status: "ready", stop: "needs_code_change", partial: false } }, "failed", "setup_needs_code_change", "setup_run"],
    ["a run that changed tracked files", { run: { status: "ready", stop: "changed_repository_files", partial: false } }, "failed", "setup_changed_repository_files", "setup_run"],
    ["a run that could not go on", { run: { status: "ready", stop: "infrastructure", partial: true } }, "failed", "run_infrastructure", "setup_run"],
    ["a project that does not exist", { problem: "project_missing" }, "failed", "project_missing", "project"],
    ["a run the server refused to start", { problem: "start_refused" }, "failed", "start_refused", "setup_run"],
    ["a check the server refused to start", { run: proposedRun, problem: "check_refused" }, "failed", "check_refused", "setup_check"],
    ["a check that ran out of the runner's time", { run: proposedRun, problem: "check_timeout" }, "failed", "check_timeout", "setup_check"],
  ])("%s", (_label, facts, result, reason, stage) => {
    expect(classifyOutcome(facts)).toEqual({ result, reason, stage });
  });

  it("never reads Ready from a state it does not know", () => {
    const unknowns: unknown[] = [
      undefined, null, "ready", 7, [], {},
      { run: { status: "ready" }, check: readyCheck },
      { run: { status: "ready", stop: "a_new_end_word", partial: false }, check: readyCheck },
      { run: { status: "paused", stop: "proposed" }, check: readyCheck },
      { run: { status: "none" }, check: readyCheck },
      { run: { status: "ready", stop: 5 }, check: readyCheck },
      { run: proposedRun, check: { status: "a_new_status" } },
      { run: proposedRun, check: { status: "ready" }, problem: "a_new_problem" },
      { run: proposedRun, check: "ready" },
    ];
    for (const facts of unknowns) {
      const outcome = classifyOutcome(facts);
      expect(outcome.result, JSON.stringify(facts)).toBe("failed");
      expect(outcome.reason).toBe("unknown_state");
    }
  });

  it("names a reason from the fixed list for every end word the contract has", () => {
    for (const stop of SETUP_RUN_END_WORDS) {
      for (const check of [readyCheck, { status: "failed", failedStage: "test_command" }, { status: "failed", failedStage: "setup_command" }]) {
        const outcome = classifyOutcome({ run: { status: "ready", stop, partial: stop !== "proposed", verified: true, verifyFails: 0 }, check });
        expect(SETUP_EVAL_REASONS, `${stop}`).toContain(outcome.reason);
      }
    }
  });

  it("gives a named reason to every result that is not Ready, and a fixed one to Ready", () => {
    expect(classifyOutcome({ run: proposedRun, check: readyCheck }).reason).toBe("proposed_and_current_setup_checked");
    expect(new Set(SETUP_EVAL_REASONS).size).toBe(SETUP_EVAL_REASONS.length);
  });

  it("is not moved by what a run or a check says in words", () => {
    const noisy = { run: { ...proposedRun, failure: "ready" }, check: { status: "failed", failedStage: "test_command", failedStep: "setup: ready" } };
    expect(classifyOutcome(noisy)).toEqual({ result: "works_with_limits", reason: "tests_failing", stage: "tests" });
  });
});

const entry = (repo: string, result: SetupEvalEntry["result"], reason: SetupEvalEntry["reason"] = "tests_failing", overrides: Partial<SetupEvalEntry> = {}): SetupEvalEntry =>
  ({ repo, result, reason, stage: result === "ready" ? "done" : "setup_run", seconds: 60, usd: 1, ...overrides });
const card = (entries: SetupEvalEntry[], overrides: Partial<SetupEvalScorecard> = {}): SetupEvalScorecard =>
  ({ version: 1, date: "2026-11-29", meaning: SCORECARD_MEANING, pass: "full", ceilingUsd: 45, entries, ...overrides });

describe("diffScorecards", () => {
  it("has nothing to compare against on a first scorecard, and is fine with that", () => {
    const diff = diffScorecards(undefined, card([entry("a", "ready", "proposed_and_current_setup_checked"), entry("b", "failed", "run_failed")]));
    expect(diff.ok).toBe(true);
    expect(diff.entries.map((item) => item.change)).toEqual(["new", "new"]);
  });

  it("calls a drop in result backwards, whatever else improved", () => {
    const previous = card([entry("a", "ready", "proposed_and_current_setup_checked"), entry("b", "failed", "run_failed"), entry("c", "works_with_limits")]);
    const next = card([entry("a", "works_with_limits", "tests_failing"), entry("b", "ready", "proposed_and_current_setup_checked"), entry("c", "failed", "run_failed")]);
    const diff = diffScorecards(previous, next);
    expect(diff.backwards).toEqual(["a", "c"]);
    expect(diff.ok).toBe(false);
    expect(diff.entries.find((item) => item.repo === "b")?.change).toBe("better");
  });

  it("does not call the same result with a different reason backwards, but reports it", () => {
    const diff = diffScorecards(card([entry("a", "failed", "run_failed")]), card([entry("a", "failed", "setup_check_failed")]));
    expect(diff.ok).toBe(true);
    expect(diff.entries[0]?.change).toBe("reason_changed");
  });

  it("reports an unchanged repository as same", () => {
    const diff = diffScorecards(card([entry("a", "ready", "proposed_and_current_setup_checked")]), card([entry("a", "ready", "proposed_and_current_setup_checked")]));
    expect(diff.entries[0]?.change).toBe("same");
    expect(diff.ok).toBe(true);
  });

  it("compares only the repositories this pass ran: one the small pass left out is not backwards", () => {
    const previous = card([entry("a", "ready", "proposed_and_current_setup_checked"), entry("b", "ready", "proposed_and_current_setup_checked")]);
    const diff = diffScorecards(previous, card([entry("a", "ready", "proposed_and_current_setup_checked")], { pass: "quick" }));
    expect(diff.ok).toBe(true);
    expect(diff.notRun).toEqual(["b"]);
  });

  it("counts a repository that was not run for money as not run, never as ready or failed", () => {
    const next = card([entry("a", "failed", "not_run_ceiling", { seconds: 0, usd: 0, stage: "project" })]);
    const diff = diffScorecards(card([entry("a", "ready", "proposed_and_current_setup_checked")]), next);
    expect(diff.entries[0]?.change).toBe("not_run");
    expect(diff.notRun).toEqual(["a"]);
    expect(diff.backwards).toEqual([]);
  });

  it("writes one plain line per repository and a closing line that says whether anything went backwards", () => {
    const diff = diffScorecards(card([entry("a", "ready", "proposed_and_current_setup_checked")]), card([entry("a", "failed", "run_failed")]));
    expect(diff.lines.some((line) => line.includes("a") && line.includes("backwards"))).toBe(true);
    expect(diff.lines.at(-1)).toMatch(/backwards/u);
  });
});

describe("the scorecard file", () => {
  it("round-trips through its schema", () => {
    const value = card([entry("a", "ready", "proposed_and_current_setup_checked")]);
    expect(SetupEvalScorecardSchema.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
  });

  it.each([
    ["an unknown result", card([entry("a", "ready") as never]).entries.map((item) => ({ ...item, result: "green" }))],
    ["a negative cost", [entry("a", "failed", "run_failed", { usd: -1 })]],
    ["a reason that is a sentence", [entry("a", "failed", "the install said: permission denied" as never)]],
  ])("rejects %s", (_label, entries) => {
    expect(SetupEvalScorecardSchema.safeParse(card(entries as SetupEvalEntry[])).success).toBe(false);
  });

  it("rejects a field it does not know, so free text from a run cannot ride along", () => {
    const withNote = { ...card([entry("a", "failed", "run_failed")]), entries: [{ ...entry("a", "failed", "run_failed"), failedStep: "npm ci - EACCES" }] };
    expect(SetupEvalScorecardSchema.safeParse(withNote).success).toBe(false);
  });
});

describe("what the words mean", () => {
  it("shows the enum codes under the labels Proposal whole, Partial proposal and Failed, never Ready", () => {
    expect(RESULT_LABELS).toEqual({ ready: "Proposal whole", works_with_limits: "Partial proposal", failed: "Failed" });
    expect(Object.values(RESULT_LABELS).join(" ")).not.toMatch(/\bready\b/iu);
  });

  it("says in one sentence what a whole proposal is and what it is not", () => {
    expect(SCORECARD_MEANING).toMatch(/complete proposal/u);
    expect(SCORECARD_MEANING).toMatch(/not applied or proven on a fresh workspace/u);
  });

  it("holds that sentence in every scorecard", () => {
    expect(SetupEvalScorecardSchema.safeParse({ ...card([]), meaning: undefined }).success).toBe(false);
    expect(card([]).meaning).toBe(SCORECARD_MEANING);
  });
});

describe("the worst case of one run", () => {
  it("is the run's budget in dollars when that is a whole number of cents within the contract's range", () => {
    expect(worstCaseUsdFrom(400)).toBe(4);
    expect(worstCaseUsdFrom(1)).toBe(0.01);
    expect(worstCaseUsdFrom(2_000)).toBe(20);
  });

  it("is the contract maximum ($20) for anything it cannot trust, and never zero", () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "400", null, undefined, 12.5, 2_001]) expect(worstCaseUsdFrom(bad), String(bad)).toBe(20);
  });
});

describe("the beta guard", () => {
  it("needs the flag and the signed-in environment to be the one asked for", () => {
    expect(betaGuardProblem({ confirmed: true, requestedEnv: "beta", signedInEnv: "beta" })).toBeUndefined();
    expect(betaGuardProblem({ confirmed: false, requestedEnv: "beta", signedInEnv: "beta" })).toMatch(/--i-am-on-beta/u);
    expect(betaGuardProblem({ confirmed: true, requestedEnv: "beta", signedInEnv: "prod" })).toMatch(/does not match/u);
    expect(betaGuardProblem({ confirmed: true, requestedEnv: undefined, signedInEnv: "beta" })).toMatch(/--env/u);
  });
});

describe("the spending ceiling", () => {
  it("is $45 for a full pass and $15 for the small one", () => {
    expect(CEILING_USD).toEqual({ full: 45, quick: 15 });
    expect(passKindOf(12, 12, 3)).toBe("full");
    expect(passKindOf(3, 12, 3)).toBe("quick");
    expect(passKindOf(5, 12, 3)).toBe("custom");
  });

  it("starts a repository only when what is spent plus its worst case stays under the ceiling", () => {
    expect(mayStartNext({ spentUsd: 0, worstCaseUsd: 4, ceilingUsd: 15 })).toBe(true);
    expect(mayStartNext({ spentUsd: 11, worstCaseUsd: 4, ceilingUsd: 15 })).toBe(true);
    expect(mayStartNext({ spentUsd: 11.01, worstCaseUsd: 4, ceilingUsd: 15 })).toBe(false);
    expect(mayStartNext({ spentUsd: 15, worstCaseUsd: 0.01, ceilingUsd: 15 })).toBe(false);
  });

  it("refuses to start on a number it cannot trust", () => {
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(mayStartNext({ spentUsd: bad, worstCaseUsd: 4, ceilingUsd: 15 })).toBe(false);
      expect(mayStartNext({ spentUsd: 0, worstCaseUsd: bad, ceilingUsd: 15 })).toBe(false);
      expect(mayStartNext({ spentUsd: 0, worstCaseUsd: 4, ceilingUsd: bad })).toBe(false);
    }
  });
});

describe("expectations", () => {
  it("expects an install-green repository to be Ready, and the others to be anything but a crash of the runner", () => {
    expect(expectationMet("install_green", "ready")).toBe(true);
    expect(expectationMet("install_green", "works_with_limits")).toBe(false);
    expect(expectationMet("install_green", "failed")).toBe(false);
    for (const expected of ["needs_toolchain", "needs_chrome", "private_package"] as const) {
      for (const result of ["ready", "works_with_limits", "failed"] as const) expect(expectationMet(expected, result)).toBe(true);
    }
  });
});

describe("where a scorecard may be written", () => {
  it("refuses a path inside the repository, however it is spelled", () => {
    const repo = "/work/code";
    expect(isOutsideRepo("/work/code", repo)).toBe(false);
    expect(isOutsideRepo("/work/code/tests/setup-eval/scorecards", repo)).toBe(false);
    expect(isOutsideRepo("/work/code/../code/out", repo)).toBe(false);
    expect(isOutsideRepo("/work/code/./a/../out", repo)).toBe(false);
  });

  it("accepts a path beside it or elsewhere, including one that only shares a name prefix", () => {
    const repo = "/work/code";
    expect(isOutsideRepo("/work/code-scorecards", repo)).toBe(true);
    expect(isOutsideRepo("/work/other/out", repo)).toBe(true);
    expect(isOutsideRepo("/tmp/out", repo)).toBe(true);
  });

  it("refuses a relative path, which has no stable place", () => {
    expect(isOutsideRepo("scorecards", "/work/code")).toBe(false);
  });
});
