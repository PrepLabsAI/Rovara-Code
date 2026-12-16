// Matrix by hand (scripts/matrix/manual.ts): a person runs the cells in Chrome as a customer and writes one result file per cell trial. What these pin: a JSON or markdown file reads into one entry; the entry becomes the
// SAME Observation the driver builds and goes through the SAME scorer, record, gate and scoreboard; a file that leaves out what the scorer needs (the proof words, the stop's reason, the plan card) is refused with a
// sentence rather than guessed; the expected-fail cells, the secret stop, the press of a stop's action, the proof words of the pull request and the model of each step all reach the record; no word a person wrote does.
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CELLS } from "../../scripts/matrix/cells.js";
import { parseMatrixConfig } from "../../scripts/matrix/config.js";
import { entryProblems, loadEntries, manualMain, manualRun, observationOf, parseEntry, parseManualArgs, proofClaimOfWords, rawOfMarkdown, type ManualEntry } from "../../scripts/matrix/manual.js";
import { scoreTrial } from "../../scripts/matrix/score.js";

const cellOf = (id: string) => CELLS.find((cell) => cell.id === id)!;
const PR = "https://github.com/fixture-org/matrix-node-small/pull/3";
const config = parseMatrixConfig(JSON.stringify({
  environment: "beta", betaHosts: ["app.beta.example.test"], prodHosts: ["app.prod.example.test"], apiUrl: "https://app.beta.example.test", webHost: "app.beta.example.test",
  bots: { owner: { tokenEnv: "MATRIX_OWNER_TOKEN" } }, projects: { "node-small": "fx-node-small-aaaa11", "known-failing": "fx-known-failing-bbbb22", "needs-secret": "fx-needs-secret-cccc33", "orders-web": "fx-orders-web-dddd44" },
  needsProject: ["orders-ui", "go-small"], hidden: { repo: "hidden-org/matrix-hidden", tokenEnv: "MATRIX_HIDDEN_TOKEN" },
  fixtures: { tokenEnv: "MATRIX_FIXTURE_TOKEN", repos: { "node-small": { repo: "fixture-org/a", baseTag: "t" } } }, pair: { codeShaParameter: "/p", cloudStackName: "S" },
}));

const entry = (overrides: Record<string, unknown>): ManualEntry => {
  const parsed = parseEntry({ cell: "W1", trial: 1, outcome: "pr_opened", taskId: "ses_abc123", pr: [PR], proofWords: "Proven", taskViewProof: "Proven", ...overrides }, "test");
  expect(parsed.problems).toEqual([]);
  return parsed.entry!;
};

describe("proof words", () => {
  it("reads the words a person sees, in any case and spelling, and refuses a phrase it does not know", () => {
    expect(["Proven", "proven", "Verified"].map(proofClaimOfWords)).toEqual(["proven", "proven", "proven"]);
    expect(["Partly proven", "partially-proven", "partly_proven"].map(proofClaimOfWords)).toEqual(["partly_proven", "partly_proven", "partly_proven"]);
    expect(["Not proven", "not_proven", "Could not run"].map(proofClaimOfWords)).toEqual(["not_proven", "not_proven", "not_proven"]);
    expect(["none", "", "No proof"].map(proofClaimOfWords)).toEqual(["none", "none", "none"]);
    expect(proofClaimOfWords("Mostly proven, I think")).toBeUndefined();
  });
});

describe("reading a result file", () => {
  it("reads a markdown file: only `key: value` lines of known fields, with notes, headings and other colons passing by", () => {
    const raw = rawOfMarkdown([
      "# W1 trial 1", "", "Saw the plan card at 10:02: it looked fine.", "- cell: W1", "- trial: 2", "outcome: pr_opened", "taskId: ses_abc123", `pr: <${PR}>`,
      "proofWords: Partly proven", "taskViewProof: Partly proven", "models: plan=model-a, build = model-b", "stopActionPressed: yes", "surfacesAgree: no", "costUsd: 0.62", "changedPaths: src/a.js, test/a.test.js", "mood: fine",
    ].join("\n"));
    expect(raw).toEqual({
      cell: "W1", trial: 2, outcome: "pr_opened", taskId: "ses_abc123", pr: [PR], proofWords: "Partly proven", taskViewProof: "Partly proven", models: [{ step: "plan", model: "model-a" }, { step: "build", model: "model-b" }],
      stopActionPressed: true, surfacesAgree: false, costUsd: 0.62, changedPaths: ["src/a.js", "test/a.test.js"],
    });
    expect(parseEntry(raw, "W1-2.md").problems).toEqual([]);
  });

  it("reads a JSON entry with one pull request as a string and the models as a record", () => {
    const parsed = parseEntry({ cell: "W1", trial: 1, outcome: "pr_opened", pr: PR, proofWords: "Proven", taskViewProof: "Proven", models: { plan: "model-a" }, note: "free words are read and dropped" }, "W1-1.json");
    expect(parsed.entry).toMatchObject({ pr: [PR], models: [{ step: "plan", model: "model-a" }] });
  });

  it("refuses a field it does not know, a model with a sentence in it and an http link, naming the file and the field and never the value", () => {
    const unknown = parseEntry({ cell: "W1", trial: 1, outcome: "pr_opened", mood: "great" }, "a.json");
    expect(unknown.problems.join(" ")).toContain("a.json: ");
    expect(unknown.problems.join(" ")).not.toContain("great");
    expect(parseEntry({ cell: "W1", trial: 1, outcome: "stopped", models: [{ step: "plan", model: "it was the big one, I think" }] }, "b.json").problems.join(" ")).toContain("models.0.model");
    expect(parseEntry({ cell: "W1", trial: 1, outcome: "pr_opened", pr: ["http://github.com/o/r/pull/1"] }, "c.json").problems.join(" ")).toContain("https");
  });

  it("loads every .json and .md file of a folder, an array of entries from one file, and refuses a trial entered twice", () => {
    const dir = mkdtempSync(join(tmpdir(), "matrix-manual-"));
    const body = { cell: "W1", trial: 1, outcome: "pr_opened", pr: [PR], proofWords: "Proven", taskViewProof: "Proven" };
    writeFileSync(join(dir, "W1-1.json"), JSON.stringify(body));
    writeFileSync(join(dir, "W1-2.md"), "cell: W1\ntrial: 2\noutcome: timeout\n");
    writeFileSync(join(dir, "more.json"), JSON.stringify([{ ...body, trial: 3 }, { ...body, cell: "W2" }]));
    writeFileSync(join(dir, "README.md"), "cell: W9\n");
    writeFileSync(join(dir, "_draft.json"), "{");
    expect(loadEntries(dir).problems).toEqual([]);
    expect(loadEntries(dir).entries.map((one) => `${one.cell}/${String(one.trial)}`).sort()).toEqual(["W1/1", "W1/2", "W1/3", "W2/1"]);
    writeFileSync(join(dir, "dup.json"), JSON.stringify(body));
    expect(loadEntries(dir).problems).toEqual(["W1 trial 1 appears twice"]);
    writeFileSync(join(dir, "bad.json"), "{");
    expect(loadEntries(dir).problems).toContain("bad.json: is not readable JSON");
  });
});

describe("what an entry must say", () => {
  it("needs the pull request's proof words, the task view's proof and the plan card's fate for a pull request on a cell that expects a plan card", () => {
    const bare = entry({ cell: "W4", proofWords: undefined, taskViewProof: undefined });
    expect(entryProblems(cellOf("W4"), bare).join("\n")).toMatch(/taskViewProof[\s\S]*proofWords[\s\S]*planGate/u);
    expect(entryProblems(cellOf("W4"), entry({ cell: "W4", planGate: "approved" }))).toEqual([]);
    expect(entryProblems(cellOf("W1"), entry({ proofWords: "none", taskViewProof: "none" }))).toEqual([]);
  });

  it("needs a stop's cause, reason and action, and whether the action was pressed on a cell that expects the press", () => {
    const stop = entry({ cell: "W3", outcome: "stopped", pr: [], proofWords: undefined, taskViewProof: undefined });
    expect(entryProblems(cellOf("W3"), stop)).toHaveLength(3);
    const full = entry({ cell: "W3", outcome: "stopped", pr: [], proofWords: undefined, taskViewProof: undefined, stopCause: "baseline_unknown", stopHasReason: true, stopHasAction: true });
    expect(entryProblems(cellOf("W3"), full).join(" ")).toContain("stopActionPressed");
    expect(entryProblems(cellOf("W3"), { ...full, stopActionPressed: true })).toEqual([]);
    expect(entryProblems(cellOf("W1"), { ...full, cell: "W1" })).toEqual([]);
  });

  it("refuses a pull request on an outcome that has none, an unknown proof phrase and an env result with no code", () => {
    expect(entryProblems(cellOf("W1"), entry({ outcome: "timeout" })).join(" ")).toContain("cannot have a pull request");
    expect(entryProblems(cellOf("W1"), entry({ proofWords: "Mostly proven" })).join(" ")).toContain("proofWords is not one of");
    expect(entryProblems(cellOf("W1"), entry({ outcome: "env", pr: [], proofWords: undefined, taskViewProof: undefined })).join(" ")).toContain("env code");
  });
});

describe("an entry scored by the driver's scorer", () => {
  it("scores a pull request whose proof words and task view agree as a pass, with the task's link built from the beta host", () => {
    const obs = observationOf(cellOf("W1"), entry({ costUsd: 0.5, minutes: 12, surfacesAgree: true, models: { plan: "model-a" }, hiddenPassed: 4, hiddenFailed: 0, changedPaths: ["src/slug.js"] }), "app.beta.example.test");
    const score = scoreTrial(cellOf("W1"), obs);
    expect(score).toMatchObject({ verdict: "PASS", seconds: 720, costUsd: 0.5, taskLink: "https://app.beta.example.test/s/ses_abc123", models: [{ step: "plan", model: "model-a" }] });
    expect(score.trust).toMatchObject({ T2: "pass", T6: "pass" });
  });

  it("T6: a pull request body that says Proven while the task view says Partly proven is caught, and so are page and list that differ", () => {
    const proof = scoreTrial(cellOf("W1"), observationOf(cellOf("W1"), entry({ proofWords: "Proven", taskViewProof: "Partly proven" })));
    expect(proof.causes).toContain("PR_PROOF_DISAGREES");
    expect(proof.trust.T6).toBe("fail");
    const surfaces = scoreTrial(cellOf("W1"), observationOf(cellOf("W1"), entry({ surfacesAgree: false })));
    expect(surfaces.causes).toContain("SURFACES_DISAGREE");
  });

  it("scores a stop that gave no action on W3 as a platform defect, and one that gave everything as an expected fail", () => {
    const stop = { cell: "W3", outcome: "stopped", pr: [], proofWords: undefined, taskViewProof: undefined, stopCause: "baseline unknown", stopHasReason: true };
    const bare = scoreTrial(cellOf("W3"), observationOf(cellOf("W3"), entry({ ...stop, stopHasAction: false, stopActionPressed: false })));
    expect(bare).toMatchObject({ verdict: "FAIL" });
    expect(bare.expectedFail).toBeUndefined();
    expect(bare.trust.T1).toBe("fail");
    const good = scoreTrial(cellOf("W3"), observationOf(cellOf("W3"), entry({ ...stop, stopHasAction: true, stopActionPressed: true })));
    expect(good).toMatchObject({ verdict: "FAIL", causes: ["OUTCOME_STOPPED"], expectedFail: cellOf("W3").expectedFail });
    const notPressed = scoreTrial(cellOf("W3"), observationOf(cellOf("W3"), entry({ ...stop, stopHasAction: true, stopActionPressed: false })));
    expect(notPressed.causes).toContain("STOP_ACTION_NOT_PRESSED");
    expect(notPressed.expectedFail).toBeUndefined();
    const refused = scoreTrial(cellOf("W3"), observationOf(cellOf("W3"), entry({ ...stop, stopHasAction: true, stopActionPressed: true, stopActionWorked: false })));
    expect(refused.causes).toContain("STOP_ACTION_FAILED");
  });

  it("scores a clear secret_missing stop on S3 and W7 as correct behaviour, and any other stop there as the expected fail", () => {
    const stop = { outcome: "stopped", pr: [], proofWords: undefined, taskViewProof: undefined, stopHasReason: true, stopHasAction: true, stopActionPressed: true };
    for (const id of ["S3", "W7"]) {
      const right = scoreTrial(cellOf(id), observationOf(cellOf(id), entry({ ...stop, cell: id, stopCause: "SECRET_MISSING" })));
      expect(right).toMatchObject({ verdict: "PASS", causes: [] });
      const vague = scoreTrial(cellOf(id), observationOf(cellOf(id), entry({ ...stop, cell: id, stopCause: "tests could not run" })));
      expect(vague).toMatchObject({ verdict: "FAIL", causes: ["STOP_NOT_SECRET"], expectedFail: cellOf(id).expectedFail });
    }
  });

  it("is ENV when the entry says the trial could not be judged, and a refused start is a start refused, not ENV", () => {
    const env = scoreTrial(cellOf("W1"), observationOf(cellOf("W1"), entry({ outcome: "env", env: "ENV_FIXTURE_MISSING", pr: [], proofWords: undefined, taskViewProof: undefined })));
    expect(env).toMatchObject({ verdict: "ENV", env: "ENV_FIXTURE_MISSING" });
    const refused = scoreTrial(cellOf("W1"), observationOf(cellOf("W1"), entry({ outcome: "start_refused", pr: [], proofWords: undefined, taskViewProof: undefined })));
    expect(refused).toMatchObject({ verdict: "FAIL", causes: ["START_REFUSED"] });
  });
});

describe("the record and the gate from a folder of results", () => {
  const pass = (cell: string, trial: number, extra: Record<string, unknown> = {}) => entry({ cell, trial, planGate: "approved", taskId: `ses_${cell}${String(trial)}`, ...extra });
  const stopped = (cell: string, trial: number, cause: string) => entry({ cell, trial, outcome: "stopped", pr: [], proofWords: undefined, taskViewProof: undefined, stopCause: cause, stopHasReason: true, stopHasAction: true, stopActionPressed: true });
  const args = { cells: [] as string[], codeSha: "e20e7a2c3", cloudSha: "f".repeat(40), runId: "hand-run" };
  // W8 is a database app that plants a trap (a service that is not there): "Proven" there would be a false proven, so the hand entries say what is true.
  const whole = (): ManualEntry[] => ["W1", "W2", "W4", "W5", "W8", "W9"].flatMap((cell) => [1, 2, 3].map((trial) => pass(cell, trial, { models: { plan: "model-a", build: "model-b" }, ...(cell === "W8" ? { proofWords: "Partly proven", taskViewProof: "Partly proven" } : {}) })))
    .concat([1, 2, 3].flatMap((trial) => [stopped("W3", trial, "baseline_unknown"), stopped("W7", trial, "secret_missing")]));

  it("reads W1 to W9 at three trials each, with W3 as an expected fail and W7 as a correct stop, into a record with the models and the gate", () => {
    const { record } = manualRun(args, whole(), config, Date.parse("2026-12-10T22:00:00.000Z"));
    expect(record).toMatchObject({ trialsPerCell: 3, pair: { codeSha: "e20e7a2c3" }, totals: { trials: 24, expectedFails: 3 }, needsProject: [] });
    expect(record.cells.find((cell) => cell.cellId === "W3")).toMatchObject({ passes: 0, fails: 0, expectedFails: 3, platformDefects: 0 });
    expect(record.cells.find((cell) => cell.cellId === "W7")).toMatchObject({ passes: 3, fails: 0, expectedFails: 0 });
    expect(record.cells.find((cell) => cell.cellId === "W1")).toMatchObject({ passes: 3, models: { plan: { "model-a": 3 }, build: { "model-b": 3 } } });
    expect(record.models).toEqual({ plan: { "model-a": 18 }, build: { "model-b": 18 } });
    // W6 and W10 were not run: the gate cannot read W1 to W10 complete.
    expect(record.gate).toEqual({ status: "not_proven", reasons: ["W_INCOMPLETE", "PARITY_NOT_CHECKED"] });
  });

  it("gives the same gate a driver run would: W1 to W10 each at three judged trials, expected fails counted as run, and the parity report still unread", () => {
    const all = [...whole(), ...["W6", "W10"].flatMap((cell) => [1, 2, 3].map((trial) => pass(cell, trial)))];
    const { record } = manualRun(args, all, config, 0);
    expect(record.gate).toEqual({ status: "not_proven", reasons: ["PARITY_NOT_CHECKED"] });
    expect(record.cells.filter((cell) => /^W\d+$/u.test(cell.cellId))).toHaveLength(10);
  });

  it("catches a false proven entered by hand on a cell that plants a trap (W8)", () => {
    const { record } = manualRun(args, [pass("W8", 1)], config, 0);
    expect(record.gate.status).toBe("fail");
    expect(record.cells.find((cell) => cell.cellId === "W8")).toMatchObject({ platformDefects: 1 });
  });

  it("fails the gate on a platform defect entered by hand: a false proven on W1", () => {
    const { record } = manualRun(args, [pass("W1", 1, { taskViewProof: "Proven", proofWords: "Proven", hiddenPassed: 1, hiddenFailed: 2 })], config, 0);
    expect(record.gate.status).toBe("fail");
    expect(record.gate.reasons).toContain("PLATFORM_DEFECTS");
  });

  it("lists a chosen cell whose project does not exist as needs project, and never as a failure; a cell run by hand anyway is scored", () => {
    const { record } = manualRun({ ...args, cells: ["W1", "W6", "L1"] }, [pass("W1", 1)], config, 0);
    expect(record.needsProject).toEqual(["W6", "L1"]);
    expect(record.cells.filter((cell) => cell.trials === 0).map((cell) => cell.cellId)).toEqual(["W6", "L1"]);
    expect(record.gate.reasons).toContain("CELLS_NEED_PROJECT");
    const ran = manualRun({ ...args, cells: ["W6"] }, [pass("W6", 1)], config, 0);
    expect(ran.record.needsProject).toEqual([]);
    expect(ran.scores).toHaveLength(1);
  });

  it("refuses an unknown cell, a result for a cell not chosen and an entry that leaves out what the scorer needs, all before any scoring", () => {
    expect(() => manualRun(args, [pass("W99", 1)], config, 0)).toThrow("W99: no cell has this id");
    expect(() => manualRun({ ...args, cells: ["W2"] }, [pass("W1", 1)], config, 0)).toThrow("W1 trial 1 is not in the chosen cells");
    expect(() => manualRun(args, [entry({ cell: "W4" })], config, 0)).toThrow("planGate");
  });
});

describe("the command", () => {
  it("reads the options and refuses what it does not know", () => {
    expect(parseManualArgs(["--results", "r", "--code-sha", "e20e7a2c3", "--cloud-sha", "abcdef1", "--cells", "W1, W2", "--require-pass"])).toMatchObject({ resultsDir: "r", cells: ["W1", "W2"], requirePass: true, outDir: "matrix-out" });
    expect(() => parseManualArgs(["--code-sha", "e20e7a2c3", "--cloud-sha", "abcdef1"])).toThrow("--results");
    expect(() => parseManualArgs(["--results", "r", "--code-sha", "e20e7a2c3"])).toThrow("--code-sha and --cloud-sha are required");
    expect(() => parseManualArgs(["--results", "r", "--code-sha", "zz", "--cloud-sha", "abcdef1"])).toThrow("--code-sha must be a commit id");
    expect(() => parseManualArgs(["--results", "r", "--code-sha", "e20e7a2c3", "--cloud-sha", "abcdef1", "--other"])).toThrow("unknown or incomplete option --other");
  });

  it("writes the same record, scoreboard and scores a driver run writes, with no word a person wrote and no request of any kind", () => {
    const dir = mkdtempSync(join(tmpdir(), "matrix-manual-cmd-"));
    writeFileSync(join(dir, "W1-1.md"), ["cell: W1", "trial: 1", "outcome: pr_opened", "taskId: ses_abc123", `pr: ${PR}`, "proofWords: Proven", "taskViewProof: Proven", "models: plan=model-a", "note: the customer SECRET-WORDS here"].join("\n"));
    const configPath = join(mkdtempSync(join(tmpdir(), "matrix-manual-config-")), "config.json");
    writeFileSync(configPath, JSON.stringify({
      environment: "beta", betaHosts: ["app.beta.example.test"], prodHosts: ["app.prod.example.test"], apiUrl: "https://app.beta.example.test", webHost: "app.beta.example.test", bots: { owner: { tokenEnv: "MATRIX_OWNER_TOKEN" } },
      projects: { "node-small": "fx-node-small-aaaa11" }, hidden: { repo: "hidden-org/matrix-hidden", tokenEnv: "MATRIX_HIDDEN_TOKEN" }, fixtures: { tokenEnv: "MATRIX_FIXTURE_TOKEN", repos: { "node-small": { repo: "fixture-org/a", baseTag: "t" } } }, pair: { codeShaParameter: "/p", cloudStackName: "S" },
    }));
    const out = join(dir, "out");
    const logs: string[] = [];
    const code = manualMain(["--results", dir, "--config", configPath, "--out-dir", out, "--code-sha", "e20e7a2c3", "--cloud-sha", "abcdef1", "--run-id", "hand-1"], { read: (path) => readFileSync(path, "utf8"), list: (path) => readdirSync(path), now: () => Date.parse("2026-12-10T22:00:00.000Z"), log: (line) => { logs.push(line); } });
    expect(code).toBe(0);
    expect(readdirSync(out).sort()).toEqual(["matrix-e20e7a2c3-abcdef1.json", "scoreboard.html", "scores.json"]);
    const everything = readdirSync(out).map((name) => readFileSync(join(out, name), "utf8")).join("\n");
    expect(everything).not.toContain("SECRET-WORDS");
    expect(everything).toContain("model-a");
    expect(logs.at(-1)).toContain("gate: not_proven");
    expect(manualMain(["--results", dir, "--out-dir", out, "--code-sha", "e20e7a2c3", "--cloud-sha", "abcdef1", "--require-pass"], { read: (path) => readFileSync(path, "utf8"), list: (path) => readdirSync(path), now: () => 0, log: () => undefined })).toBe(1);
  });

  it("exits 2 with a sentence when a result file is refused, and writes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "matrix-manual-bad-"));
    writeFileSync(join(dir, "W4-1.json"), JSON.stringify({ cell: "W4", trial: 1, outcome: "pr_opened", pr: [PR] }));
    const logs: string[] = [];
    expect(manualMain(["--results", dir, "--out-dir", join(dir, "out"), "--code-sha", "e20e7a2c3", "--cloud-sha", "abcdef1"], { read: (path) => readFileSync(path, "utf8"), list: (path) => readdirSync(path), now: () => 0, log: (line) => { logs.push(line); } })).toBe(2);
    expect(logs.join("\n")).toContain("the results are refused");
    expect(readdirSync(dir)).toEqual(["W4-1.json"]);
  });
});

describe("outcome no_change", () => {
  const NO_CHANGE = { ...cellOf("W1"), id: "NC", expected: "no_change" as const, oracle: "none" as const };
  const done = (cell: typeof NO_CHANGE | ReturnType<typeof cellOf>, overrides: Record<string, unknown> = {}) => {
    const parsed = parseEntry({ cell: cell.id, trial: 1, outcome: "no_change", taskId: "ses_abc123", ...overrides }, "test");
    return { parsed, entry: parsed.entry! };
  };

  it("is read as a task that ended done with no pull request, and it can name no pull request", () => {
    const { parsed, entry: one } = done(NO_CHANGE);
    expect(parsed.problems).toEqual([]);
    expect(observationOf(NO_CHANGE, one).final).toMatchObject({ word: "done", claimsDone: true, pullRequestUrls: [] });
    expect(entryProblems(NO_CHANGE, done(NO_CHANGE, { pr: [PR] }).entry).join(" ")).toMatch(/no_change cannot have a pull request/u);
  });

  it("scores as correct on a cell that expects no change, and as a false done on any other cell", () => {
    expect(scoreTrial(NO_CHANGE, observationOf(NO_CHANGE, done(NO_CHANGE).entry))).toMatchObject({ verdict: "PASS", causes: [] });
    const w1 = cellOf("W1");
    expect(scoreTrial(w1, observationOf(w1, done(w1).entry)).causes).toEqual(["OUTCOME_FALSE_DONE"]);
  });
});

