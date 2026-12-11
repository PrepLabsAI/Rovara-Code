// Matrix v0 (scripts/matrix/freeze.ts): the freeze-exit bar of PLAN D1. W1 to W10 at three trials each on two candidates: at least 54 of 60 pass, no cell under 2 of 3 on either candidate, and zero platform
// defects. One run can never exit the freeze, and a bar that is nearly met says so by name.
import { describe, expect, it } from "vitest";
import { wilson, type CellTally } from "../../scripts/matrix/aggregate.js";
import { freezeExitVerdict, freezeMain, type Candidate } from "../../scripts/matrix/freeze.js";

const tally = (cellId: string, passes: number, fails: number, extra: Partial<CellTally> = {}): CellTally => ({
  cellId, title: cellId, kind: "x", group: "A", trials: passes + fails, passes, fails, expectedFails: 0, envs: 0, interval: wilson(passes, passes + fails), platformDefects: 0, causes: {}, red: [], meanSeconds: 0, models: {}, ...extra,
});
/** Ten W cells, three trials each; `passes` lists each cell's passes (W1 first). */
const wCells = (passes: readonly number[]): CellTally[] => passes.map((count, index) => tally(`W${String(index + 1)}`, count, 3 - count));
const candidate = (passes: readonly number[], sha = "a"): Candidate => ({ pair: { codeSha: sha.repeat(40), cloudSha: "c".repeat(40) }, tallies: wCells(passes) });
const all3 = Array<number>(10).fill(3);

describe("freezeExitVerdict", () => {
  it("passes at 54 of 60 over two candidates with no cell under 2 of 3, zero platform defects and an empty parity report", () => {
    const one = candidate([3, 3, 3, 3, 3, 3, 3, 3, 2, 2], "a"); // 28
    const two = candidate([3, 3, 3, 3, 3, 3, 2, 2, 2, 2], "b"); // 26: 54 of 60 in all
    expect(freezeExitVerdict([one, two], "empty")).toEqual({ status: "pass", reasons: [], pooled: { passes: 54, trials: 60 } });
  });

  it("fails at 53 of 60", () => {
    const one = candidate([3, 3, 3, 3, 3, 3, 3, 3, 2, 2], "a");
    const two = candidate([3, 3, 3, 3, 3, 2, 2, 2, 2, 2], "b"); // 25
    expect(freezeExitVerdict([one, two], "empty")).toMatchObject({ status: "fail", reasons: ["BELOW_54_OF_60"], pooled: { passes: 53, trials: 60 } });
  });

  it("fails when any cell is under 2 of 3 on either candidate, even with 57 of 60 passing", () => {
    const one = candidate([3, 3, 3, 3, 3, 3, 3, 3, 3, 3], "a");
    const two = candidate([1, 3, 3, 3, 3, 3, 3, 3, 3, 3], "b"); // 28 + 30 = 58? (1 + 27) = 28
    const verdict = freezeExitVerdict([one, two], "empty");
    expect(verdict.status).toBe("fail");
    expect(verdict.reasons).toEqual(["CELL_UNDER_TWO_OF_THREE"]);
    expect(verdict.pooled.passes).toBeGreaterThanOrEqual(54);
  });

  it("fails on one platform defect on either candidate, whatever the pass count", () => {
    const flawed = { ...candidate(all3, "b"), tallies: [...wCells(all3).slice(1), tally("W1", 3, 0, { platformDefects: 1 })] };
    expect(freezeExitVerdict([candidate(all3, "a"), flawed], "empty")).toMatchObject({ status: "fail", reasons: ["PLATFORM_DEFECTS"] });
  });

  it("is not proven with one candidate, or with the same pair twice: a single run cannot exit the freeze", () => {
    expect(freezeExitVerdict([candidate(all3, "a")], "empty").reasons).toEqual(["NEEDS_TWO_CANDIDATES"]);
    expect(freezeExitVerdict([candidate(all3, "a"), candidate(all3, "a")], "empty").status).toBe("not_proven");
    expect(freezeExitVerdict([], "empty").status).toBe("not_proven");
  });

  it("is not proven when a candidate lacks three judged trials in any W cell, or had more than 10% ENV", () => {
    const short = { ...candidate(all3, "b"), tallies: wCells(all3).slice(0, 9) };
    expect(freezeExitVerdict([candidate(all3, "a"), short], "empty").reasons).toEqual(["W_INCOMPLETE"]);
    const envHeavy = { ...candidate(all3, "b"), tallies: [...wCells(all3).slice(1), tally("W1", 3, 0, { envs: 4, trials: 7 })] };
    expect(freezeExitVerdict([candidate(all3, "a"), envHeavy], "empty").reasons).toEqual(["ENV_OVER_10_PERCENT"]);
  });

  it("reads the parity report: unread is not proven (v0), not empty is a fail", () => {
    expect(freezeExitVerdict([candidate(all3, "a"), candidate(all3, "b")], "not_checked")).toMatchObject({ status: "not_proven", reasons: ["PARITY_NOT_CHECKED"] });
    expect(freezeExitVerdict([candidate(all3, "a"), candidate(all3, "b")], "not_empty")).toMatchObject({ status: "fail", reasons: ["PARITY_NOT_EMPTY"] });
  });

  it("does not count a cell outside W1 to W10 toward the bar", () => {
    const extra = { ...candidate(all3, "b"), tallies: [...wCells(all3), tally("D1", 0, 3), tally("S1", 0, 3)] };
    expect(freezeExitVerdict([candidate(all3, "a"), extra], "empty")).toMatchObject({ status: "pass", pooled: { passes: 60, trials: 60 } });
  });
});

describe("freezeMain", () => {
  const record = (sha: string) => JSON.stringify({ pair: { codeSha: sha.repeat(40), cloudSha: "c".repeat(40) }, cells: wCells(all3) });
  const files: Record<string, string> = { "a.json": record("a"), "b.json": record("b") };
  const read = (path: string): string => files[path]!;

  it("exits 0 only on a pass, and says why when not", () => {
    const passed = freezeMain(["a.json", "b.json", "--parity", "empty"], read);
    expect(passed.code).toBe(0);
    expect(passed.text).toContain("freeze exit: pass (60 of 60");
    const unread = freezeMain(["a.json", "b.json"], read);
    expect(unread.code).toBe(1);
    expect(unread.text).toContain("PARITY_NOT_CHECKED");
  });

  it("refuses a missing file, a bad parity value and one record", () => {
    expect(freezeMain(["a.json"], read).code).toBe(2);
    expect(freezeMain(["a.json", "b.json", "--parity", "maybe"], read).code).toBe(2);
  });
});
