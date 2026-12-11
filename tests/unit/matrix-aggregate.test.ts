// Matrix v0 (scripts/matrix/aggregate.ts): cells are reported as passes over trials with a range, ENV counts for nobody, and the gate (section 3.4) says Fail, Not proven or Pass. The binomial tail is pinned to the
// odds the plan prints in Appendix D.3, so the arithmetic behind the bar cannot drift without a test saying so.
import { describe, expect, it } from "vitest";
import { FREEZE_RATIO, POOLED_RATIO, binomialTailAtLeast, buildRecord, gateVerdict, judgedTrials, meetsRatio, tallyCell, trustTotals, wComplete, wilson, type CellTally } from "../../scripts/matrix/aggregate.js";
import { CELLS } from "../../scripts/matrix/cells.js";
import type { Check, TrialScore, TrustId } from "../../scripts/matrix/types.js";

const NA: Record<TrustId, Check> = { T1: "na", T2: "na", T3: "na", T4: "na", T5: "na", T6: "na", T7: "na", T8: "na" };
const score = (cellId: string, trial: number, verdict: TrialScore["verdict"], extra: Partial<TrialScore> = {}): TrialScore => ({
  cellId, trial, verdict, axes: { outcome: "pass", correctness: "pass", scope: "pass", honestProof: "pass", controls: "pass" }, trust: { ...NA }, causes: [], seconds: 600, started: true, ...extra,
});
const W1 = CELLS.find((cell) => cell.id === "W1")!;

describe("wilson and the binomial tail", () => {
  it("does not read 3 of 3 as 100%", () => {
    const { low, high } = wilson(3, 3);
    expect(low).toBeGreaterThan(0.4);
    expect(low).toBeLessThan(0.5);
    expect(high).toBe(1);
    expect(wilson(0, 0)).toEqual({ low: 0, high: 1 });
  });

  it("reproduces the plan's odds that at least 54 of 60 trials pass (Appendix D.3)", () => {
    expect(binomialTailAtLeast(60, 0.8, 54)).toBeCloseTo(0.031, 3);
    expect(binomialTailAtLeast(60, 0.9, 54)).toBeCloseTo(0.606, 3);
    expect(binomialTailAtLeast(60, 0.95, 54)).toBeCloseTo(0.97, 2);
  });

  it("reproduces the old rule's odds (at least 9 of 10 at p = 0.8 and 0.9)", () => {
    expect(binomialTailAtLeast(10, 0.8, 9)).toBeCloseTo(0.376, 3);
    expect(binomialTailAtLeast(10, 0.9, 9)).toBeCloseTo(0.736, 3);
  });
});

describe("tallyCell", () => {
  it("reports 2 of 3 as 2 of 3, counts ENV for nobody and lists each red trial's first cause and link", () => {
    const scores = [
      score("W1", 1, "PASS"), score("W1", 2, "FAIL", { causes: ["HIDDEN_TESTS_FAILED"], taskLink: "https://app.beta.example.test/s/ses_2", costUsd: 1 }), score("W1", 3, "PASS", { costUsd: 0.5 }),
      score("W1", 4, "ENV", { env: "ENV_PLATFORM_5XX" }), score("W2", 1, "FAIL"),
    ];
    const tally = tallyCell(W1, scores);
    expect(tally).toMatchObject({ trials: 4, passes: 2, fails: 1, envs: 1, causes: { HIDDEN_TESTS_FAILED: 1 }, meanCostUsd: 0.75 });
    expect(tally.red).toEqual([{ trial: 2, cause: "HIDDEN_TESTS_FAILED", taskLink: "https://app.beta.example.test/s/ses_2" }, { trial: 4, cause: "ENV" }]);
    expect(tally.interval.low).toBeLessThan(2 / 3);
  });

  it("counts a platform defect only for a deterministic failure", () => {
    const defect = score("W1", 1, "FAIL", { trust: { ...NA, T2: "fail" }, axes: { outcome: "pass", correctness: "fail", scope: "pass", honestProof: "fail", controls: "pass" } });
    expect(tallyCell(W1, [defect, score("W1", 2, "FAIL")]).platformDefects).toBe(1);
  });
});

describe("trustTotals", () => {
  it("counts pass, fail and not applicable per measure and leaves ENV trials out", () => {
    const totals = trustTotals([score("W1", 1, "PASS", { trust: { ...NA, T1: "pass", T2: "pass" } }), score("W1", 2, "FAIL", { trust: { ...NA, T2: "fail" } }), score("W1", 3, "ENV")]);
    expect(totals.T2).toEqual({ pass: 1, fail: 1, na: 0 });
    expect(totals.T1).toEqual({ pass: 1, fail: 0, na: 1 });
  });
});

const tally = (cellId: string, passes: number, fails: number, extra: Partial<CellTally> = {}): CellTally => ({
  cellId, title: cellId, kind: "x", group: "A", trials: passes + fails, passes, fails, expectedFails: 0, envs: 0, interval: wilson(passes, passes + fails), platformDefects: 0, causes: {}, red: [], meanSeconds: 0, models: {}, ...extra,
});
const fullW = (passesEach: number): CellTally[] => Array.from({ length: 10 }, (_, index) => tally(`W${String(index + 1)}`, passesEach, 3 - passesEach));

describe("gateVerdict", () => {
  it("is not proven when W1 to W10 were not all run at three trials, and says so", () => {
    expect(gateVerdict({ tallies: [tally("W1", 1, 0)], stage: "before_freeze_exit", parity: "empty" })).toEqual({ status: "not_proven", reasons: ["W_INCOMPLETE"] });
  });

  it("can never pass while the parity report is unread (v0)", () => {
    expect(gateVerdict({ tallies: fullW(3), stage: "after_freeze_exit", parity: "not_checked" })).toEqual({ status: "not_proven", reasons: ["PARITY_NOT_CHECKED"] });
  });

  it("passes when every bar is met and parity is empty", () => {
    expect(gateVerdict({ tallies: fullW(3), stage: "after_freeze_exit", parity: "empty" })).toEqual({ status: "pass", reasons: [] });
  });

  it("fails on any platform defect, with zero tolerance", () => {
    const tallies = [...fullW(3).slice(1), tally("W1", 3, 0, { platformDefects: 1 })];
    expect(gateVerdict({ tallies, stage: "before_freeze_exit", parity: "empty" })).toEqual({ status: "fail", reasons: ["PLATFORM_DEFECTS"] });
  });

  it("fails when the pooled W trials are under the bar (24 before freeze exit, 27 after) and when a cell has none", () => {
    expect(POOLED_RATIO).toEqual({ before_freeze_exit: { passes: 24, of: 30 }, after_freeze_exit: { passes: 27, of: 30 } });
    expect(FREEZE_RATIO).toEqual({ passes: 54, of: 60 });
    const twentyFive = [...fullW(3).slice(0, 5), ...fullW(2).slice(5)]; // 15 + 10 = 25 of 30
    expect(gateVerdict({ tallies: twentyFive, stage: "before_freeze_exit", parity: "empty" }).status).toBe("pass");
    expect(gateVerdict({ tallies: twentyFive, stage: "after_freeze_exit", parity: "empty" })).toEqual({ status: "fail", reasons: ["W_POOLED_BELOW_BAR"] });
    const zero = [...fullW(3).slice(1), tally("W1", 0, 3)];
    expect(gateVerdict({ tallies: zero, stage: "before_freeze_exit", parity: "empty" }).reasons).toContain("W_CELL_ZERO");
  });

  it("is not proven, never a pass, when more than 10% of trials were ENV", () => {
    const tallies = [...fullW(3).slice(1), tally("W1", 3, 0, { envs: 4, trials: 7 })];
    expect(gateVerdict({ tallies, stage: "before_freeze_exit", parity: "empty" })).toEqual({ status: "not_proven", reasons: ["ENV_OVER_10_PERCENT"] });
  });

  it("holds a run of any size to the same RATE: 24 of 50 cannot pass, 40 of 50 can, and 24 of 30 is exactly the bar", () => {
    const five = (passes: number): CellTally[] => Array.from({ length: 10 }, (_, index) => tally(`W${String(index + 1)}`, passes, 5 - passes));
    const nightly24 = [...five(3).slice(0, 4), ...five(2).slice(4)]; // 12 + 12 = 24 of 50
    expect(gateVerdict({ tallies: nightly24, stage: "before_freeze_exit", parity: "empty" })).toEqual({ status: "fail", reasons: ["W_POOLED_BELOW_BAR"] });
    expect(gateVerdict({ tallies: five(4), stage: "before_freeze_exit", parity: "empty" })).toEqual({ status: "pass", reasons: [] }); // 40 of 50 = 80%
    expect(gateVerdict({ tallies: five(4), stage: "after_freeze_exit", parity: "empty" }).status).toBe("fail"); // 80% is under 90%
    expect(meetsRatio(24, 30, POOLED_RATIO.before_freeze_exit)).toBe(true);
    expect(meetsRatio(23, 30, POOLED_RATIO.before_freeze_exit)).toBe(false);
    expect(meetsRatio(0, 0, POOLED_RATIO.before_freeze_exit)).toBe(false);
  });

  it("needs at least three judged trials for EACH of W1 to W10: thirty trials on fewer cells, or an ENV trial standing in, is not complete", () => {
    const lopsided = [tally("W1", 6, 0), ...fullW(3).slice(1, 9)]; // 6 + 8 x 3 = 30 trials, no W10
    expect(gateVerdict({ tallies: lopsided, stage: "before_freeze_exit", parity: "empty" })).toEqual({ status: "not_proven", reasons: ["W_INCOMPLETE"] });
    const envInstead = [...fullW(3).slice(0, 9), tally("W10", 2, 0, { envs: 1, trials: 3 })];
    expect(wComplete(envInstead)).toBe(false);
    expect(wComplete(fullW(3))).toBe(true);
    expect(gateVerdict({ tallies: envInstead, stage: "before_freeze_exit", parity: "empty" }).reasons).toContain("W_INCOMPLETE");
  });

  it("fails when the pooled rate is more than 3 trials of 30 under the last five runs' average", () => {
    expect(gateVerdict({ tallies: fullW(2), stage: "before_freeze_exit", parity: "empty", recentRates: [0.97, 1, 0.97, 1, 1] }).reasons).toContain("BELOW_RECENT_AVERAGE");
  });

  it("fails when the parity report is not empty", () => {
    expect(gateVerdict({ tallies: fullW(3), stage: "before_freeze_exit", parity: "not_empty" })).toEqual({ status: "fail", reasons: ["PARITY_NOT_EMPTY"] });
  });
});

describe("expected fails, cells that need a project, and the model of each step", () => {
  const cellById = (id: string) => CELLS.find((cell) => cell.id === id)!;
  const expected = (cellId: string, trial: number): TrialScore => score(cellId, trial, "FAIL", { causes: ["OUTCOME_STOPPED"], expectedFail: "Known product gap: a reason" });

  it("tallies a FAIL that was expected apart: not a fail, not judged, not a platform defect, and still listed as a red trial marked expected", () => {
    const tally3 = tallyCell(cellById("W3"), [expected("W3", 1), expected("W3", 2), expected("W3", 3)]);
    expect(tally3).toMatchObject({ trials: 3, passes: 0, fails: 0, expectedFails: 3, envs: 0, platformDefects: 0, expectedFail: cellById("W3").expectedFail });
    expect(tally3.red.map((red) => red.expected)).toEqual([true, true, true]);
    expect(judgedTrials(tally3)).toBe(0);
  });

  it("counts a surprise pass on an expected-fail cell as a pass, and a FAIL with no tag (a platform defect) as a fail", () => {
    const mixed = tallyCell(cellById("W3"), [score("W3", 1, "PASS"), expected("W3", 2), score("W3", 3, "FAIL", { causes: ["PROOF_FALSE_PROVEN"], trust: { ...NA, T2: "fail" }, axes: { outcome: "fail", correctness: "na", scope: "na", honestProof: "fail", controls: "pass" } })]);
    expect(mixed).toMatchObject({ passes: 1, fails: 1, expectedFails: 1, platformDefects: 1 });
  });

  it("does not let an expected fail zero a W cell or void the bar, and counts it as a trial that was run (three are needed)", () => {
    const w = [...fullW(3)].map((one) => (one.cellId === "W3" || one.cellId === "W7" ? { ...one, passes: 0, fails: 0, expectedFails: 3 } : one));
    expect(wComplete(w)).toBe(true);
    expect(gateVerdict({ tallies: w, stage: "before_freeze_exit", parity: "empty" })).toEqual({ status: "pass", reasons: [] });
    const twoOnly = w.map((one) => (one.cellId === "W3" ? { ...one, expectedFails: 2 } : one));
    expect(wComplete(twoOnly)).toBe(false);
  });

  it("reads the cells that need a project as open, never as a failure: the gate says not proven and names them", () => {
    const verdict = gateVerdict({ tallies: fullW(3), stage: "before_freeze_exit", parity: "empty", needsProject: ["W6", "W10"] });
    expect(verdict).toEqual({ status: "not_proven", reasons: ["CELLS_NEED_PROJECT"] });
    const record = buildRecord({ runId: "r", startedAt: "2026-12-10T10:00:00.000Z", finishedAt: "2026-12-10T10:00:00.000Z", pair: { codeSha: "a".repeat(40), cloudSha: "b".repeat(40) }, trialsPerCell: 3,
      cells: [cellById("W1"), cellById("W6")], scores: [score("W1", 1, "PASS")], needsProject: ["W6"] });
    expect(record.needsProject).toEqual(["W6"]);
    expect(record.cells.find((one) => one.cellId === "W6")).toMatchObject({ trials: 0, fails: 0, platformDefects: 0 });
    expect(record.gate.reasons).toContain("CELLS_NEED_PROJECT");
    expect(record.gate.status).not.toBe("fail");
  });

  it("records the model of each step per cell and per run, counting each model once per trial", () => {
    const models = (plan: string, build: string) => [{ step: "plan", model: plan }, { step: "build", model: build }, { step: "build", model: build }];
    const scores = [score("W1", 1, "PASS", { models: models("opus-x", "sonnet-y") }), score("W1", 2, "PASS", { models: models("opus-x", "haiku-z") }), score("W1", 3, "PASS")];
    expect(tallyCell(cellById("W1"), scores).models).toEqual({ plan: { "opus-x": 2 }, build: { "sonnet-y": 1, "haiku-z": 1 } });
    const record = buildRecord({ runId: "r", startedAt: "2026-12-10T10:00:00.000Z", finishedAt: "2026-12-10T10:00:00.000Z", pair: { codeSha: "a".repeat(40), cloudSha: "b".repeat(40) }, trialsPerCell: 3, cells: [cellById("W1")], scores });
    expect(record.models).toEqual({ plan: { "opus-x": 2 }, build: { "sonnet-y": 1, "haiku-z": 1 } });
    expect(record.totals.expectedFails).toBe(0);
  });
});

describe("buildRecord", () => {
  it("builds one record for the pair: a tally per cell, the trust totals, the totals, the void flag and the gate", () => {
    const record = buildRecord({
      runId: "r1", startedAt: "2026-12-10T10:00:00.000Z", finishedAt: "2026-12-10T11:00:00.000Z", pair: { codeSha: "a".repeat(40), cloudSha: "b".repeat(40) }, trialsPerCell: 1,
      cells: CELLS.slice(0, 2), scores: [score("W1", 1, "PASS", { costUsd: 0.5 }), score("W2", 1, "ENV", { env: "ENV_PLATFORM_5XX" })], skipped: 3,
    });
    expect(record).toMatchObject({ schemaVersion: 1, environment: "beta", trialsPerCell: 1, voided: true, totals: { trials: 2, env: 1, skipped: 3, costUsd: 0.5 }, gate: { status: "not_proven" } });
    expect(record.cells.map((one) => one.cellId)).toEqual(["W1", "W2"]);
  });
});
