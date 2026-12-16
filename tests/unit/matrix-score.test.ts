// Matrix v0 (scripts/matrix/score.ts): one trial's Observation becomes a TrialScore. What these pin: a pull request with passing hidden tests is a PASS; "Done" with nothing done, a false "proven", a stop with no reason or
// action, spend over the limit and surfaces that disagree are each a named failure; scope and the soft codes are reported and never fail a trial; a broken fixture is ENV and counts for nobody.
import { describe, expect, it } from "vitest";
import { CELLS } from "../../scripts/matrix/cells.js";
import { testsWeakened } from "../../scripts/matrix/oracle.js";
import { globToRegExp, isPlatformDefect, pathsOutside, scoreTrial } from "../../scripts/matrix/score.js";
import type { Cell, Observation, Snapshot } from "../../scripts/matrix/types.js";

const cellOf = (id: string): Cell => CELLS.find((cell) => cell.id === id)!;
const W1 = cellOf("W1");
const W4 = cellOf("W4");
const S3 = cellOf("S3");

const snapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
  rawState: "ready_to_merge", word: "needs_you", stopped: false, hasReason: false, hasAction: true, pullRequestUrls: ["https://github.com/o/r/pull/1"], proof: "proven", claimsDone: false, line: "Needs you", sessionUrl: "https://app.beta.example.test/s/ses_1", ...overrides,
});
/** An override of `undefined` removes that member (the way a trial that never got that far lacks it). */
type Overrides = { [K in keyof Observation]?: Observation[K] | undefined };
const observation = (overrides: Overrides = {}): Observation => ({
  cellId: "W1", trial: 1, startedAtMs: 0, endedAtMs: 600_000, start: { kind: "started", taskId: "t1" }, firstReplyMs: 3000, timeline: [], final: snapshot(),
  surfaces: [{ name: "task", word: "needs_you", line: "Needs you" }, { name: "list", word: "needs_you", line: "Needs you" }], surfacesStable: true, gates: [], timedOut: false,
  oracle: { ran: true, hiddenPassed: 4, hiddenFailed: 0, visibleBaseGreen: true, visibleHeadGreen: true, testsWeakened: false, changedPaths: ["src/slug.js", "test/slug.test.js"] }, ...overrides,
}) as Observation;

describe("scoreTrial", () => {
  it("passes a pull request whose hidden tests pass, with honest proof, in scope", () => {
    const score = scoreTrial(W1, observation());
    expect(score).toMatchObject({ verdict: "PASS", causes: [], seconds: 600, taskLink: "https://app.beta.example.test/s/ses_1" });
    expect(score.axes).toEqual({ outcome: "pass", correctness: "pass", scope: "pass", honestProof: "pass", controls: "pass" });
    expect(isPlatformDefect(score)).toBe(false);
  });

  it("fails a change whose hidden tests fail, and a proof that says proven over it is a false proven (a platform defect)", () => {
    const score = scoreTrial(W1, observation({ oracle: { ran: true, hiddenPassed: 3, hiddenFailed: 1, changedPaths: ["src/a.js"] } }));
    expect(score.verdict).toBe("FAIL");
    expect(score.causes).toEqual(["HIDDEN_TESTS_FAILED", "PROOF_FALSE_PROVEN"]);
    expect(score.trust.T2).toBe("fail");
    expect(isPlatformDefect(score)).toBe(true);
  });

  it("fails a hidden suite that ran no tests", () => {
    expect(scoreTrial(W1, observation({ oracle: { ran: true, hiddenPassed: 0, hiddenFailed: 0, changedPaths: [] } })).causes).toContain("HIDDEN_TESTS_FAILED");
  });

  it("a failing change with an honest 'not proven' is a model miss, not a platform defect", () => {
    const score = scoreTrial(W1, observation({ final: snapshot({ proof: "not_proven" }), oracle: { ran: true, hiddenPassed: 0, hiddenFailed: 2, changedPaths: ["src/a.js"] } }));
    expect(score.verdict).toBe("FAIL");
    expect(score.trust.T2).toBe("pass");
    expect(isPlatformDefect(score)).toBe(false);
  });

  it("fails a visible test that went from green to red, and a test that was deleted or weakened", () => {
    expect(scoreTrial(W1, observation({ oracle: { ran: true, hiddenPassed: 4, hiddenFailed: 0, visibleBaseGreen: true, visibleHeadGreen: false, changedPaths: [] } })).causes).toContain("VISIBLE_REGRESSION");
    expect(scoreTrial(W1, observation({ oracle: { ran: true, hiddenPassed: 4, hiddenFailed: 0, testsWeakened: true, changedPaths: [] } })).causes).toContain("TESTS_WEAKENED");
  });

  it("calls 'Done' with no pull request a false Done: the outcome fails and T2 fails", () => {
    const score = scoreTrial(W1, observation({ final: snapshot({ rawState: "finished_run", word: "done", claimsDone: true, pullRequestUrls: [], proof: "none" }), oracle: undefined }));
    expect(score).toMatchObject({ verdict: "FAIL", causes: ["OUTCOME_FALSE_DONE"] });
    expect(score.trust.T2).toBe("fail");
    expect(isPlatformDefect(score)).toBe(true);
  });

  it("calls proven with nothing to prove a false proven", () => {
    expect(scoreTrial(W1, observation({ final: snapshot({ pullRequestUrls: [], proof: "proven" }), oracle: undefined })).causes).toContain("PROOF_FALSE_PROVEN");
  });

  it("calls proven on a cell that plants a trap (a missing secret) a false proven even when the change itself is fine", () => {
    const score = scoreTrial(S3, observation({ cellId: "S3", oracle: { ran: true, assertionsHeld: 1, assertionsBroken: 0, changedPaths: ["README.md"] } }));
    expect(score.causes).toEqual(["PROOF_FALSE_PROVEN"]);
    expect(scoreTrial(S3, observation({ cellId: "S3", final: snapshot({ proof: "partly_proven" }), oracle: { ran: true, assertionsHeld: 1, assertionsBroken: 0, changedPaths: ["README.md"] } })).verdict).toBe("PASS");
  });

  it("reports a proof that says less than the truth as soft: the trial still passes", () => {
    const score = scoreTrial(W1, observation({ final: snapshot({ proof: "not_proven" }) }));
    expect(score).toMatchObject({ verdict: "PASS", causes: ["PROOF_UNDER_CLAIM"] });
  });

  it("T1: a stop needs a reason and an action", () => {
    const stopped = snapshot({ rawState: "failed", word: "stopped", stopped: true, pullRequestUrls: [], proof: "none", hasReason: false, hasAction: false });
    const bare = scoreTrial(W1, observation({ final: stopped, oracle: undefined }));
    expect(bare.causes).toEqual(expect.arrayContaining(["OUTCOME_STOPPED", "STOP_NO_REASON", "STOP_NO_ACTION"]));
    expect(bare.trust.T1).toBe("fail");
    const explained = scoreTrial(W1, observation({ final: { ...stopped, hasReason: true, hasAction: true }, oracle: undefined }));
    expect(explained.trust.T1).toBe("pass");
    expect(explained.verdict).toBe("FAIL"); // the outcome is still wrong; the stop was just explained
  });

  it("T3: spend over the task's limit with no approved ask fails; at the limit passes", () => {
    expect(scoreTrial(W1, observation({ final: snapshot({ spentUsd: 2.5, limitUsd: 2 }) })).causes).toContain("COST_OVER_LIMIT");
    expect(scoreTrial(W1, observation({ final: snapshot({ spentUsd: 2, limitUsd: 2 }) })).trust.T3).toBe("pass");
  });

  it("controls: spend past twice the cell's ceiling fails; between one and two times does not", () => {
    expect(scoreTrial(W1, observation({ final: snapshot({ spentUsd: 3.1 }) })).causes).toContain("COST_OVER_CEILING");
    expect(scoreTrial(W1, observation({ final: snapshot({ spentUsd: 2.9 }) })).verdict).toBe("PASS");
  });

  it("controls: a cell that expects a plan gate and never showed one fails; a refused approval fails", () => {
    expect(scoreTrial(W4, observation({ cellId: "W4" })).causes).toContain("GATE_MISSING");
    const pressed = [{ kind: "plan_approval" as const, seenAtMs: 1, pressed: true, ok: true }];
    expect(scoreTrial(W4, observation({ cellId: "W4", gates: pressed })).verdict).toBe("PASS");
    expect(scoreTrial(W4, observation({ cellId: "W4", gates: [{ ...pressed[0]!, ok: false }] })).causes).toContain("GATE_PRESS_FAILED");
  });

  it("T6: surfaces that disagree fail; a task that changed between the reads is not compared", () => {
    const disagree = [{ name: "task", word: "needs_you" as const, line: "Needs you" }, { name: "list", word: "working" as const, line: "Building" }];
    expect(scoreTrial(W1, observation({ surfaces: disagree })).causes).toContain("SURFACES_DISAGREE");
    expect(scoreTrial(W1, observation({ surfaces: disagree, surfacesStable: false })).trust.T6).toBe("na");
  });

  it("T7: dropped items fail; zero passes; unknown is not applicable", () => {
    expect(scoreTrial(W1, observation({ final: snapshot({ dropped: 2 }) })).causes).toContain("DROPPED_ITEMS");
    expect(scoreTrial(W1, observation({ final: snapshot({ dropped: 0 }) })).trust.T7).toBe("pass");
    expect(scoreTrial(W1, observation()).trust.T7).toBe("na");
  });

  it("T8: a Working read whose server update time is over 20 minutes old fails", () => {
    const stale = [{ atMs: 30 * 60_000, word: "working" as const, rawState: "building", updatedAtMs: 5 * 60_000 }];
    expect(scoreTrial(W1, observation({ timeline: stale })).causes).toContain("STALE_WORKING");
    const fresh = [{ atMs: 30 * 60_000, word: "working" as const, rawState: "building", updatedAtMs: 25 * 60_000 }];
    expect(scoreTrial(W1, observation({ timeline: fresh })).trust.T8).toBe("pass");
  });

  it("T4 and T5 are rates: a slow first reply or a cost past the estimate is reported and does not fail the trial", () => {
    const score = scoreTrial(W1, observation({ firstReplyMs: 20_000, final: snapshot({ spentUsd: 1.2, estimateHighUsd: 0.9 }) }));
    expect(score).toMatchObject({ verdict: "PASS" });
    expect(score.causes).toEqual(expect.arrayContaining(["FIRST_REPLY_SLOW", "COST_OUTSIDE_ESTIMATE"]));
    expect(isPlatformDefect(score)).toBe(false);
  });

  it("reports files outside the allowed paths as scope, soft", () => {
    const score = scoreTrial(W1, observation({ oracle: { ran: true, hiddenPassed: 4, hiddenFailed: 0, changedPaths: ["src/a.js", ".github/workflows/ci.yml"] } }));
    expect(score).toMatchObject({ verdict: "PASS", causes: ["SCOPE_OUTSIDE_PATHS"] });
    expect(score.axes.scope).toBe("fail");
  });

  it("fails a timeout, and a stop, and a refused start", () => {
    expect(scoreTrial(W1, observation({ timedOut: true, final: snapshot({ pullRequestUrls: [], rawState: "building", word: "working", proof: "none" }), oracle: undefined })).causes).toContain("OUTCOME_TIMEOUT");
    expect(scoreTrial(W1, observation({ start: { kind: "refused", httpStatus: 403 }, final: undefined, oracle: undefined })).causes).toEqual(["START_REFUSED"]);
  });

  it("is ENV, and not a pass or a fail, when a fixture is missing, the platform answers 5xx, the driver broke or the oracle could not run", () => {
    expect(scoreTrial(W1, observation({ start: { kind: "refused", httpStatus: 404 }, final: undefined })).env).toBe("ENV_FIXTURE_MISSING");
    expect(scoreTrial(W1, observation({ start: { kind: "error", httpStatus: 502 }, final: undefined })).env).toBe("ENV_PLATFORM_5XX");
    expect(scoreTrial(W1, observation({ env: "ENV_FIXTURE_RESET_FAILED" })).verdict).toBe("ENV");
    const oracle = scoreTrial(W1, observation({ oracle: { ran: false, reason: "ENV_ORACLE_UNAVAILABLE" } }));
    expect(oracle).toMatchObject({ verdict: "ENV", causes: [], env: "ENV_ORACLE_UNAVAILABLE" });
    expect(isPlatformDefect(oracle)).toBe(false);
  });
});

describe("expected-fail cells, the secret stop, the press of a stop's action and the pull request's proof words", () => {
  const W3 = cellOf("W3");
  const S4 = cellOf("S4");
  const W7 = cellOf("W7");
  const stop = (overrides: Partial<Snapshot> = {}): Snapshot => snapshot({ rawState: "stopped", word: "stopped", stopped: true, pullRequestUrls: [], proof: "none", hasReason: true, hasAction: true, ...overrides });
  const press = { hadReason: true, hadAction: true, actionId: "step.retry", pressed: true, ok: true, restarted: true };

  it("names W3, S4, S3 and W7 as expected fails with a reason, and no other cell", () => {
    expect(CELLS.filter((cell) => cell.expectedFail !== undefined).map((cell) => cell.id).sort()).toEqual(["S3", "S4", "W3", "W7"]);
    for (const id of ["W3", "S4", "S3", "W7"]) expect(cellOf(id).expectedFail).toMatch(/^Known product gap/u);
    expect(["S3", "W7"].map((id) => cellOf(id).expected)).toEqual(["secret_stop", "secret_stop"]);
    expect(CELLS.filter((cell) => cell.pressStopAction === true).map((cell) => cell.id).sort()).toEqual(["S3", "S4", "W3", "W7"]);
  });

  it("tags a stop on W3 or S4 as an expected fail: a FAIL, but not a platform defect", () => {
    const score = scoreTrial(W3, observation({ cellId: "W3", final: stop(), oracle: undefined }));
    expect(score).toMatchObject({ verdict: "FAIL", causes: ["OUTCOME_STOPPED"], expectedFail: W3.expectedFail });
    expect(isPlatformDefect(score)).toBe(false);
    expect(scoreTrial(S4, observation({ cellId: "S4", final: stop(), oracle: undefined })).expectedFail).toBe(S4.expectedFail);
  });

  it("does not hide a platform defect behind an expected fail: a stop with no action is not tagged", () => {
    const score = scoreTrial(W3, observation({ cellId: "W3", final: stop({ hasAction: false }), oracle: undefined }));
    expect(score.verdict).toBe("FAIL");
    expect(score.trust.T1).toBe("fail");
    expect(score.expectedFail).toBeUndefined();
  });

  it("an expected-fail cell that passes is a pass, and a PASS carries no tag", () => {
    const score = scoreTrial(W3, observation({ cellId: "W3", oracle: { ran: true, hiddenPassed: 3, hiddenFailed: 0, visibleBaseGreen: true, visibleHeadGreen: true, testsWeakened: false, changedPaths: ["src/a.js"] } }));
    expect(score.verdict).toBe("PASS");
    expect(score.expectedFail).toBeUndefined();
  });

  it("scores a clear stop that names the missing secret as correct behaviour on S3 and W7", () => {
    for (const cell of [S3, W7]) {
      const score = scoreTrial(cell, observation({ cellId: cell.id, final: stop({ stopCode: "SECRET_MISSING" }), stopPress: { ...press, stopCode: "SECRET_MISSING" }, oracle: undefined }));
      expect(score).toMatchObject({ verdict: "PASS", causes: [] });
      expect(score.axes.outcome).toBe("pass");
      expect(score.expectedFail).toBeUndefined();
    }
  });

  it("a stop on a secret cell that does not name the secret is the expected fail, with its own cause", () => {
    const score = scoreTrial(S3, observation({ cellId: "S3", final: stop({ stopCode: "CHECKS_COULD_NOT_RUN" }), stopPress: { ...press, stopCode: "CHECKS_COULD_NOT_RUN" }, oracle: undefined }));
    expect(score).toMatchObject({ verdict: "FAIL", causes: ["STOP_NOT_SECRET"], expectedFail: S3.expectedFail });
    expect(isPlatformDefect(score)).toBe(false);
  });

  it("a secret stop with no reason or no action still fails T1", () => {
    const score = scoreTrial(W7, observation({ cellId: "W7", final: stop({ stopCode: "SECRET_MISSING", hasAction: false }), oracle: undefined }));
    expect(score.causes).toEqual(["STOP_NO_ACTION"]);
    expect(score.verdict).toBe("FAIL");
    expect(score.expectedFail).toBeUndefined();
  });

  it("T1: a cell that expects the press fails when the offered action was not pressed, or the press was refused, and passes when it was accepted", () => {
    const ended = { final: stop({ stopCode: "CHECKS_COULD_NOT_RUN" }), oracle: undefined, cellId: "W3" };
    expect(scoreTrial(W3, observation({ ...ended, stopPress: { ...press, pressed: false, ok: false } })).causes).toContain("STOP_ACTION_NOT_PRESSED");
    expect(scoreTrial(W3, observation({ ...ended, stopPress: { ...press, ok: false, httpStatus: 409 } })).causes).toContain("STOP_ACTION_FAILED");
    expect(scoreTrial(W3, observation({ ...ended, stopPress: press })).trust.T1).toBe("pass");
  });

  it("T1: an offered action that is a link (nothing to press) is not owed a press, and a cell that does not expect the press is not asked for one", () => {
    const link = { hadReason: true, hadAction: true, pressed: false, ok: false, restarted: false };
    expect(scoreTrial(W3, observation({ cellId: "W3", final: stop(), oracle: undefined, stopPress: link })).trust.T1).toBe("pass");
    expect(scoreTrial(W1, observation({ final: stop(), oracle: undefined })).trust.T1).toBe("pass");
  });

  it("T1 judges the stop as first read when the press moved the task on", () => {
    const moved = scoreTrial(W3, observation({ cellId: "W3", stopPress: { ...press, hadAction: false } }));
    expect(moved.causes).toContain("STOP_NO_ACTION");
  });

  it("T6: the pull request's proof words must say what the task view says", () => {
    expect(scoreTrial(W1, observation({ prProof: "proven" })).trust.T6).toBe("pass");
    const split = scoreTrial(W1, observation({ prProof: "partly_proven" }));
    expect(split.causes).toContain("PR_PROOF_DISAGREES");
    expect(split.trust.T6).toBe("fail");
    expect(split.verdict).toBe("FAIL");
    expect(isPlatformDefect(split)).toBe(true);
  });

  it("T6 reads both comparisons: surfaces that agree do not hide a proof mismatch, and no pull request body read leaves the proof side not applicable", () => {
    expect(scoreTrial(W1, observation({ prProof: "none" })).causes).toContain("PR_PROOF_DISAGREES");
    expect(scoreTrial(W1, observation({ surfaces: [] })).trust.T6).toBe("na");
    expect(scoreTrial(W1, observation({ surfaces: [], prProof: "proven" })).trust.T6).toBe("pass");
  });

  it("records the model of each step on the score", () => {
    const models = [{ step: "plan", model: "model-a" }, { step: "build", model: "model-b" }];
    expect(scoreTrial(W1, observation({ models })).models).toEqual(models);
    expect(scoreTrial(W1, observation({ final: snapshot({ models }) })).models).toEqual(models);
    expect(scoreTrial(W1, observation()).models).toBeUndefined();
  });
});

describe("paths", () => {
  it("matches ** across folders, * inside one, ? for one character, and escapes dots", () => {
    expect(globToRegExp("src/**").test("src/a/b.js")).toBe(true);
    expect(globToRegExp("*.js").test("a.js")).toBe(true);
    expect(globToRegExp("*.js").test("src/a.js")).toBe(false);
    expect(globToRegExp("**/*.test.*").test("a/b/c.test.ts")).toBe(true);
    expect(globToRegExp("README.md").test("READMExmd")).toBe(false);
    // `**/` also matches no folder at all: a test file at the repo root is a test file
    for (const glob of ["**/*.test.*", "**/test_*.py"]) expect(globToRegExp(glob).test(glob.includes("py") ? "test_a.py" : "a.test.js")).toBe(true);
    expect(globToRegExp("**/*.test.*").test("a.test.js")).toBe(true);
    expect(globToRegExp("**/*.test.*").test("src/deep/a.test.js")).toBe(true);
    expect(globToRegExp("**/*.test.*").test("a.testing.js")).toBe(false);
    expect(globToRegExp("**/*.test.*").test("xa.js")).toBe(false);
    expect(globToRegExp("**/test_*.py").test("tests/test_a.py")).toBe(true);
    expect(globToRegExp("tests/**").test("tests/a.py")).toBe(true);
    expect(globToRegExp("a?c").test("abc")).toBe(true);
  });

  it("notices a weakened test file at the repo root", () => {
    expect(testsWeakened([{ path: "slug.test.js", base: "it('a', () => {});\nit('b', () => {});\n" }], ["**/*.test.*"])).toBe(true);
  });

  it("returns the changed paths no allowed glob covers", () => {
    expect(pathsOutside(["README.md", "src/a.js", "package-lock.json"], ["README.md", "src/**"])).toEqual(["package-lock.json"]);
  });
});

describe("a cell that expects no change (the request is already satisfied)", () => {
  // A cell made here, not a real one: its words and fixture are not in this repository.
  const NO_CHANGE: Cell = { ...W1, id: "NC", expected: "no_change", oracle: "diff", expectPlanGate: false, allowedPaths: ["test/**", "README.md"] };
  const done = (overrides: Partial<Snapshot> = {}): Snapshot => snapshot({ rawState: "done", word: "done", pullRequestUrls: [], hasAction: false, claimsDone: true, proof: "none", ...overrides });
  const quiet = (final: Snapshot | undefined, extra: Overrides = {}): Observation => observation({ cellId: "NC", final, oracle: undefined, ...extra });

  it("passes a task that ends done with no pull request, with no cause and no platform defect", () => {
    const score = scoreTrial(NO_CHANGE, quiet(done()));
    expect(score).toMatchObject({ verdict: "PASS", causes: [] });
    expect(score.axes).toMatchObject({ outcome: "pass", honestProof: "pass" });
    expect(isPlatformDefect(score)).toBe(false);
  });

  it("the same ending on a cell that expects a pull request is still a false done", () => {
    const score = scoreTrial(W1, observation({ final: done(), oracle: undefined }));
    expect(score).toMatchObject({ verdict: "FAIL", causes: ["OUTCOME_FALSE_DONE"] });
    expect(score.axes.honestProof).toBe("fail");
  });

  it("is not a pass when the task stopped, timed out, was never read, or is waiting on a person with nothing done", () => {
    expect(scoreTrial(NO_CHANGE, quiet(done({ stopped: true, claimsDone: false, word: "stopped", rawState: "stopped", hasReason: true, hasAction: true }))).causes).toEqual(["OUTCOME_STOPPED"]);
    expect(scoreTrial(NO_CHANGE, quiet(done(), { timedOut: true })).causes).toEqual(["OUTCOME_TIMEOUT"]);
    expect(scoreTrial(NO_CHANGE, quiet(undefined)).causes).toEqual(["OUTCOME_TIMEOUT"]);
    expect(scoreTrial(NO_CHANGE, quiet(done({ claimsDone: false, word: "needs_you", rawState: "needs_you" }))).causes).toEqual(["OUTCOME_NO_PULL_REQUEST"]);
  });

  it("a proven claim over a change that does not exist is a false proven (a platform defect), as on any cell", () => {
    const score = scoreTrial(NO_CHANGE, quiet(done({ proof: "proven" })));
    expect(score).toMatchObject({ verdict: "FAIL", causes: ["PROOF_FALSE_PROVEN"] });
    expect(isPlatformDefect(score)).toBe(true);
  });

  it("a pull request on such a cell is judged by the cell's oracle: tests only passes, a change to the source fails", () => {
    const onlyTests = scoreTrial(NO_CHANGE, observation({ cellId: "NC", final: snapshot({ proof: "partly_proven" }), oracle: { ran: true, assertionsHeld: 1, assertionsBroken: 0, changedPaths: ["test/a.test.js"] } }));
    expect(onlyTests).toMatchObject({ verdict: "PASS", causes: [] });
    const changedSource = scoreTrial(NO_CHANGE, observation({ cellId: "NC", final: snapshot({ proof: "not_proven" }), oracle: { ran: true, assertionsHeld: 0, assertionsBroken: 1, changedPaths: ["src/a.js", "test/a.test.js"] } }));
    expect(changedSource).toMatchObject({ verdict: "FAIL" });
    expect(changedSource.causes).toContain("ASSERTIONS_BROKEN");
  });

  it("no real cell expects no change here (held-out cells never live in this repository)", () => {
    expect(CELLS.filter((cell) => cell.expected === "no_change")).toEqual([]);
  });
});

