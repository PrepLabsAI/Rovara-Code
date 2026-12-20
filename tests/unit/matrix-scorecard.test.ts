// The per-release scorecard (scripts/matrix/scorecard.ts, ONE-PROOF-PATH-DESIGN-1213 step P0): four numbers over the same cells every release, read from a trial-matrix result file plus the hidden oracle's result.
// A false Proven (Proven on a cell the hidden suite fails) is a hard gate, so the cases below pin how it is found, and that nothing is guessed when the oracle did not run.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BUCKETS, CAUSES, CAUSE_TITLES, HONEST_CAUSES, bucketOf, buildCauseSection, buildScorecard, oracleStateOf, readProofWords, renderScorecard, scorecardFromFiles, scorecardMain, type ScorecardCellInput } from "../../scripts/matrix/scorecard.js";

const cell = (cellId: string, proofWords: string, oracle: string | undefined, extra: Partial<ScorecardCellInput> = {}): ScorecardCellInput =>
  ({ cellId, title: `cell ${cellId}`, proofWords, outcome: "pr_opened", minutes: 10, ...(oracle === undefined ? {} : { oracle }), ...extra });

describe("reading the proof words and the oracle text", () => {
  it("reads the four words the pull request body uses, and says unknown for anything else", () => {
    expect(readProofWords("Proven (6 of 6, by test)")).toEqual({ state: "fully", proven: 6, of: 6 });
    expect(readProofWords("Partly proven (5 of 7; 2 'Rovara's test didn't pass review')")).toEqual({ state: "partly", proven: 5, of: 7 });
    expect(readProofWords("Not proven (0 of 9: the test does not name what the requirement names)")).toEqual({ state: "none", proven: 0, of: 9 });
    expect(readProofWords("FALSE PROVEN (Proven 5 of 5 by test; hidden oracle 2 pass / 2 fail)")).toEqual({ state: "false_proven", proven: 5, of: 5 });
    expect(readProofWords("something else").state).toBe("unknown");
    // "Proven (3 of 5)" is not fully proven, whatever the word says.
    expect(readProofWords("Proven (3 of 5)").state).toBe("partly");
  });

  it("an oracle is PASS or FAIL by its first word; not run, pending and no-PR are never read as a pass; an override wins", () => {
    expect(oracleStateOf("PASS 21/0 (docker node)")).toBe("pass");
    expect(oracleStateOf("FAIL 2/2 (the two lifespan cases)")).toBe("fail");
    expect(oracleStateOf("not run (needs playwright image; PR open)")).toBe("not_run");
    expect(oracleStateOf("8/11 BEFORE the follow-up; re-run pending")).toBe("not_run");
    expect(oracleStateOf("no PR, not run")).toBe("not_run");
    expect(oracleStateOf(undefined)).toBe("not_run");
    expect(oracleStateOf("not run", "pass")).toBe("pass");
    expect(oracleStateOf("PASS 1/0", "fail")).toBe("fail");
  });
});

describe("the four numbers", () => {
  const cells: ScorecardCellInput[] = [
    cell("A", "Proven (4 of 4, by test)", "PASS 13/0", { minutes: 10 }),
    cell("B", "Proven (3 of 3, by file-read)", "PASS", { minutes: 20 }),
    cell("C", "Partly proven (1 of 4, 3 not proven)", "PASS", { minutes: 30 }),
    cell("D", "Not proven (0 of 5: the run on the unchanged code gave no clear answer)", "PASS", { minutes: 40 }),
    cell("E", "Not proven (0 of 6)", "no PR, not run", { outcome: "stopped", minutes: 12 }),
  ];

  it("counts finished without rescue, fully Proven when correct, and the minutes to ready over the finished cells only", () => {
    const { totals } = buildScorecard(cells);
    expect(totals.cells).toBe(5);
    expect(totals.finishedWithoutRescue).toBe(4);
    expect(totals.correct).toBe(4);
    expect(totals.fullyProvenWhenCorrect).toBe(2);
    expect(totals.fullyProvenRate).toBe(0.5);
    expect(totals.falseProven).toBe(0);
    expect(totals.minutesToReady).toEqual({ cells: 4, median: 25, mean: 25, max: 40 });
  });

  it("a rescued task is not finished without rescue and has no minutes to ready", () => {
    const { rows, totals } = buildScorecard([cell("A", "Proven (4 of 4)", "PASS", { rescued: true, minutes: 50 })]);
    expect(rows[0]).toMatchObject({ finishedWithoutRescue: false, minutes: undefined });
    expect(totals.finishedWithoutRescue).toBe(0);
    expect(totals.minutesToReady.cells).toBe(0);
    expect(totals.minutesToReady.median).toBeUndefined();
  });

  it("names the gap of each not-fully-Proven correct cell by a bucket, and counts the cells the hidden suite failed or never ran in none", () => {
    const { totals } = buildScorecard([...cells, cell("F", "Not proven (0 of 6)", "FAIL 1/3")]);
    expect(totals.buckets.rule).toEqual(["D"]);
    expect(totals.buckets.unclassified).toEqual(["C"]);
    expect(Object.values(totals.buckets).flat()).not.toContain("E");
    expect(Object.values(totals.buckets).flat()).not.toContain("F");
  });

  it("has no rate when no cell is correct", () => {
    expect(buildScorecard([cell("A", "Proven (1 of 1)", "FAIL")]).totals.fullyProvenRate).toBeUndefined();
  });
});

describe("false Proven", () => {
  it("is Proven (fully or in part) on a cell the hidden suite fails", () => {
    const { rows, totals } = buildScorecard([
      cell("S2", "Proven (5 of 5, by test)", "FAIL 2/2"),
      cell("P", "Partly proven (1 of 3)", "FAIL 1/3"),
      cell("N", "Not proven (0 of 3)", "FAIL 0/3"),
      cell("OK", "Proven (2 of 2)", "PASS"),
    ]);
    expect(rows.filter((row) => row.falseProven).map((row) => row.cellId)).toEqual(["S2", "P"]);
    expect(totals.falseProvenCells).toEqual(["S2", "P"]);
    expect(totals.falseProven).toBe(2);
    expect(rows.find((row) => row.cellId === "S2")?.fullyProvenWhenCorrect).toBe(false);
  });

  it("is also what the run flagged, or its words say, even when the oracle text is missing", () => {
    const { totals } = buildScorecard([cell("A", "Proven (1 of 1)", undefined, { falseProven: true }), cell("B", "FALSE PROVEN (Proven 2 of 2)", undefined)]);
    expect(totals.falseProvenCells).toEqual(["A", "B"]);
  });

  it("is never guessed when the oracle did not run: Proven with no oracle is listed apart and not counted either way", () => {
    const { rows, totals } = buildScorecard([cell("W9", "Proven (6 of 6, by test) for the first words", "8/11 BEFORE the follow-up")]);
    expect(rows[0]).toMatchObject({ falseProven: false, provenUnjudged: true, correct: false });
    expect(totals.falseProven).toBe(0);
    expect(totals.provenUnjudgedCells).toEqual(["W9"]);
  });

  it("an oracle override moves a cell in either direction", () => {
    const { totals } = buildScorecard([cell("A", "Proven (1 of 1)", "PASS"), cell("B", "Proven (1 of 1)", "not run")], { A: "fail", B: "pass" });
    expect(totals.falseProvenCells).toEqual(["A"]);
    expect(totals.correct).toBe(1);
    expect(totals.fullyProvenWhenCorrect).toBe(1);
  });
});

describe("buckets", () => {
  it("reads a reason from the pack's code first, then from the words", () => {
    expect(bucketOf({ proofWords: "Not proven (0 of 5)", outcome: "pr_opened", reasonCode: "mode_path" })).toBe("mode_path");
    expect(bucketOf({ proofWords: "Not proven (0 of 5)", outcome: "pr_opened", reasonCode: "Doubted check" })).toBe("doubted_check");
    expect(bucketOf({ proofWords: "Not proven (0 of 7: the plan check doubted the check that passed)", outcome: "pr_opened" })).toBe("doubted_check");
    expect(bucketOf({ proofWords: "Not proven (0 of 5: on the unchanged code the test could not load)", outcome: "pr_opened" })).toBe("rule");
    expect(bucketOf({ proofWords: "Not proven (0 of 6; checks 'Rovara couldn't run the selected checks')", outcome: "stopped" })).toBe("couldnt_run");
    expect(bucketOf({ proofWords: "Partly proven (5 of 7; 2 'Rovara's test didn't pass review')", outcome: "pr_opened" })).toBe("reviewer");
    expect(bucketOf({ proofWords: "Partly proven (5 of 7; 2 'the test also passes without the change')", outcome: "pr_opened" })).toBe("honest");
    expect(bucketOf({ proofWords: "Not proven (0 of 6)", outcome: "stopped" })).toBe("stopped");
    expect(bucketOf({ proofWords: "Not proven (0 of 8)", outcome: "pr_opened" })).toBe("unclassified");
    expect([...BUCKETS]).toContain("unclassified");
  });
});

describe("the command", () => {
  const dir = mkdtempSync(join(tmpdir(), "scorecard-test-"));
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  const file = (name: string, body: unknown): string => { const path = join(dir, name); writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body)); return path; };
  const run = (argv: string[]): { code: number; out: string } => { let out = ""; const code = scorecardMain(argv, (text) => { out += text; }); return { code, out }; };

  it("prints the table and the totals, and exits 0 when no cell is falsely Proven", () => {
    const path = file("ok.json", { cells: [cell("A", "Proven (2 of 2)", "PASS", { minutes: 8 }), cell("B", "Not proven (0 of 3)", "PASS", { minutes: 12 })] });
    const { code, out } = run([path]);
    expect(code).toBe(0);
    expect(out).toContain("fully Proven when correct:    1 of 2 correct cells = 50%");
    expect(out).toContain("false Proven (must be 0):     0");
  });

  it("exits 1 on a false Proven, naming the cell, and with --json prints the same numbers", () => {
    const path = file("false.json", { cells: [cell("S2", "Proven (5 of 5)", "FAIL 2/2")] });
    const text = run([path]);
    expect(text.code).toBe(1);
    expect(text.out).toContain("false Proven (must be 0):     1 (S2)");
    const json = run([path, "--json"]);
    expect(json.code).toBe(1);
    expect((JSON.parse(json.out) as { totals: { falseProvenCells: string[] } }).totals.falseProvenCells).toEqual(["S2"]);
  });

  it("exits 1 on a Proven requirement row on a cell the hidden suite fails, even when the cell's proof words do not read Proven", () => {
    const path = file("false-row.json", { cells: [cell("X1", "Not proven (0 of 1)", "FAIL 1/1", { rows: [{ id: "r1", state: "proven" }] })] });
    const text = run([path]);
    expect(text.out).toContain("(false Proven): 1 (X1/r1)");
    expect(text.code).toBe(1);
    const clean = file("clean-row.json", { cells: [cell("X2", "Not proven (0 of 1)", "FAIL 1/1", { rows: [{ id: "r1", state: "not_proven", cause: "C4" }] })] });
    expect(run([clean]).code).toBe(0);
  });

  it("reads the hidden oracle's results from a second file, and gates on the rate only when asked", () => {
    const path = file("rate.json", { cells: [cell("A", "Proven (2 of 2)", "not run"), cell("B", "Not proven (0 of 2)", "not run")] });
    const oracle = file("oracle.json", { A: "pass", B: "pass" });
    expect(run([path, "--oracle", oracle]).code).toBe(0);
    expect(run([path, "--oracle", oracle, "--require-rate", "0.85"]).code).toBe(1);
    expect(run([path, "--oracle", oracle, "--require-rate", "0.5"]).code).toBe(0);
  });

  it("refuses a file that is not a result file, a bad oracle file and a missing path with exit 2", () => {
    expect(run([file("bad.json", { nope: true })]).code).toBe(2);
    expect(run([file("garbage.json", "not json")]).code).toBe(2);
    expect(run([file("o.json", { cells: [cell("A", "Proven (1 of 1)", "PASS")] }), "--oracle", file("bad-oracle.json", { A: "maybe" })]).code).toBe(2);
    expect(run([]).code).toBe(2);
    expect(run([file("r.json", { cells: [cell("A", "Proven (1 of 1)", "PASS")] }), "--require-rate", "2"]).code).toBe(2);
    expect(() => scorecardFromFiles(join(dir, "missing.json"))).toThrow();
  });

  it("renders one line per cell", () => {
    const text = renderScorecard(buildScorecard([cell("A", "Proven (1 of 1)", "PASS"), cell("B", "Not proven (0 of 1)", "PASS")]));
    expect(text.split("\n").filter((line) => /^[AB]\s/u.test(line))).toHaveLength(2);
  });
});

describe("the per-cause reading of requirement rows (T3)", () => {
  const rows = (...states: Array<[string, "proven" | "not_proven" | "couldnt_check", (typeof CAUSES)[number]?]>): ScorecardCellInput["rows"] =>
    states.map(([id, state, cause]) => ({ id, state, ...(cause === undefined ? {} : { cause }) }));

  it("has a title for every cause and keeps the honest refusals (secret, implementation detail, weaker test) apart", () => {
    expect(Object.keys(CAUSE_TITLES)).toEqual([...CAUSES]);
    expect(HONEST_CAUSES).toEqual(["C6", "C7", "C9"]);
  });

  it("counts proven rows and puts each not-proven row on correct work under its cause; a row with no cause is unattributed", () => {
    const section = buildCauseSection([
      cell("A", "Partly proven (1 of 4)", "PASS", { rows: rows(["1", "proven"], ["2", "not_proven", "C3"], ["3", "couldnt_check", "C1"], ["4", "not_proven"]) }),
      cell("B", "Not proven (0 of 2)", "PASS", { rows: rows(["1", "couldnt_check", "C6"], ["2", "not_proven", "C3"]) }),
    ]);
    expect(section).toMatchObject({ rowsOnCorrectWork: 6, provenOnCorrectWork: 1 });
    expect(section?.provenRowRate).toBeCloseTo(1 / 6);
    expect(section?.gaps.map((gap) => [gap.cause, gap.rows, gap.couldntCheck, gap.cells, gap.honest])).toEqual([
      ["C1", 1, 1, ["A"], false], ["C3", 2, 0, ["A", "B"], false], ["C6", 1, 1, ["B"], true], ["unattributed", 1, 0, ["A"], false],
    ]);
  });

  it("rows on a cell the hidden suite fails or never ran are not gaps; a Proven row on a failing cell is a false Proven row", () => {
    const section = buildCauseSection([
      cell("T", "Partly proven (1 of 2)", "FAIL 3/2", { rows: rows(["1", "proven"], ["2", "not_proven", "C3"]) }),
      cell("U", "Not proven (0 of 1)", "not run", { rows: rows(["1", "not_proven", "C1"]) }),
    ]);
    expect(section).toMatchObject({ rowsOnCorrectWork: 0, provenRowRate: undefined, gaps: [], falseProvenRows: [{ cellId: "T", rowId: "1" }] });
  });

  it("is absent when no cell carries rows, an oracle override applies, and the render and the file reader show it", () => {
    expect(buildScorecard([cell("A", "Proven (1 of 1)", "PASS")]).causes).toBeUndefined();
    const withRows = [cell("A", "Not proven (0 of 1)", "not run", { rows: rows(["1", "not_proven", "C2"]) })];
    expect(buildCauseSection(withRows, { A: "pass" })?.gaps[0]?.cause).toBe("C2");
    const text = renderScorecard(buildScorecard(withRows, { A: "pass" }));
    expect(text).toContain("Requirement rows on correct work, by cause");
    expect(text).toContain("C2 row kind: 1 rows, 0 couldn't check (A)");
    expect(text).not.toContain("C6");
    const dir = mkdtempSync(join(tmpdir(), "causes-"));
    try {
      const file = join(dir, "r.json");
      writeFileSync(file, JSON.stringify({ cells: [{ cellId: "A", proofWords: "Not proven (0 of 1)", outcome: "pr_opened", oracle: "PASS 1/0", rows: [{ id: "1", state: "not_proven", cause: "C9" }] }] }));
      expect(scorecardFromFiles(file).causes?.gaps[0]).toMatchObject({ cause: "C9", honest: true });
      writeFileSync(file, JSON.stringify({ cells: [{ cellId: "A", proofWords: "x", outcome: "done", rows: [{ id: "1", state: "not_proven", cause: "C11" }] }] }));
      expect(() => scorecardFromFiles(file)).toThrow(/not a matrix result file/u);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
