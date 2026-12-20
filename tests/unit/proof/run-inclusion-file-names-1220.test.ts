// Batch TP2 (owner 12-20, DEEP-CHECK-1220 Issue 2, on review TP-2309). Node's built-in test runner's JUnit report names no test file (every class is `test`), and the evidence read only a report the check's own command names, so the
// run-inclusion proof ("the clamp tests run as part of the project's test command") read Couldn't check on the beta shape even though the project's own `npm run test` ran 10 tests where the old code ran 5. Now:
//   - Rovara's own node:test reporter (written into the run's report folder, loaded through NODE_OPTIONS beside the TAP on stdout) writes the same JUnit with each test case's file; the command, its exit and its stdout are unchanged;
//   - the evidence reads Rovara's runner report of the clean round for a check whose command names no report of its own;
//   - a report whose test ids name no test FILE (node's old JUnit, a Go package, a Java class) reads Couldn't check, never Not proven;
//   - several added test files with no file named and none tied to the requirement by the plan read Couldn't check (review follow-up 2);
//   - a worker without "task.requirementKinds.v2" is never told by a revision to use a kind its parser refuses (review follow-up 1).
// Each case names the mutant it kills.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NODE_TEST, NODE_TEST_REPORTER_FILE } from "@agentx/stacks";
import { EvidenceRawSchema, PROOF_RULES_VERSION, RUN_RECORD_WORDS, planQualityFinding, runRecordProofOf, type CheckEntry, type CommandRun, type PlanClaim, type PlanDocument, type ProjectCommand } from "@agentx/contracts";
import { runWithReport, type RunOutput } from "../../../packages/worker/src/verification/runner-reports.js";
import { collectEvidenceRaw } from "../../../packages/worker/src/verification/evidence-raw.js";
import { parsedRunnerReport, runnerReportsByCheck } from "../../../packages/worker/src/verification/check-tests.js";
import { buildProofTable, type ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";
import { planRevisionPrompt } from "../../../packages/broker/src/developer/plan-self-check.js";
import { asksForNewRequirementKinds, withoutNewRequirementKindsText } from "../../../packages/broker/src/developer/plan-instructions.js";

const run = promisify(execFile);
const DIGEST = "d".repeat(64);
const NODE_BIN = dirname(process.execPath);
const NODE_MAJOR = Number(process.versions.node.split(".")[0]);
const INCLUSION = "The clamp tests run as part of the project's test command.";
const NEW_FILE = "test/clamp.test.mjs";

// ---- the beta project, for real: `npm run test` is `node --test`, 5 old tests; the change adds lib/clamp.mjs and test/clamp.test.mjs with 5 more.
const OLD_NAMES = ["adds", "subtracts", "multiplies", "divides", "negates"];
const NEW_NAMES = ["clamp below", "clamp above", "clamp inside", "clamp at min", "clamp at max"];
const BASE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "clamp-fixture", type: "module", scripts: { test: "node --test" } }),
  "lib/math.mjs": "export const add = (a, b) => a + b;\n",
  "test/math.test.mjs": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../lib/math.mjs";\n${OLD_NAMES.map((name) => `test(${JSON.stringify(name)}, () => { assert.equal(add(1, 1), 2); });`).join("\n")}\n`,
};
const CHANGE: Record<string, string> = {
  "lib/clamp.mjs": "export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));\n",
  [NEW_FILE]: `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "../lib/clamp.mjs";\n${NEW_NAMES.map((name) => `test(${JSON.stringify(name)}, () => { assert.equal(clamp(5, 0, 10), 5); });`).join("\n")}\n`,
};
const BROKEN: Record<string, string> = { [NEW_FILE]: `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("clamp below", () => { assert.equal(1, 2); });\ntest("clamp above", () => {});\n` };
const NPM_TEST: ProjectCommand = { cwd: ".", executable: "npm", args: ["run", "test"], timeoutSeconds: 120 } as ProjectCommand;

let scratch = "";
async function project(name: string, ...layers: Record<string, string>[]): Promise<string> {
  const root = join(scratch, name);
  for (const layer of layers) for (const [path, text] of Object.entries(layer)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); }
  return root;
}
/** The side's runner, as the round runs a project command: its program, its arguments and its folder exactly as given, with the command's own variables over the worker's. */
const localRun = (root: string) => async (command: ProjectCommand): Promise<RunOutput> => {
  const env = { ...process.env, PATH: `${NODE_BIN}:${process.env["PATH"] ?? ""}`, ...(command.env ?? {}) };
  delete env["NODE_OPTIONS"]; // the test runner's own options never reach the fixture
  if (command.env?.["NODE_OPTIONS"] !== undefined) env["NODE_OPTIONS"] = command.env["NODE_OPTIONS"];
  try {
    const { stdout, stderr } = await run(command.executable, [...command.args], { cwd: join(root, command.cwd), env, timeout: command.timeoutSeconds * 1000 });
    return { exitCode: 0, timedOut: false, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string; killed?: boolean };
    return { exitCode: typeof failed.code === "number" ? failed.code : null, timedOut: failed.killed === true, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
};
async function reportedRun(root: string, command: ProjectCommand = NPM_TEST): Promise<{ result: RunOutput; row: CommandRun }> {
  const reportsRoot = await mkdtemp(join(scratch, "reports-"));
  const { result, report } = await runWithReport({ command, folders: { rootPath: root, reportsRoot }, run: localRun(root) });
  return { result, row: { checkId: "readiness:0", side: "head", exitCode: result.exitCode, report: report! } };
}
/** TAP with its timings taken out: the only bytes two runs of the same tests may differ in. */
const untimed = (tap: string): string => tap.replace(/duration_ms:? [\d.]+/gu, "duration_ms X");

beforeAll(async () => { scratch = await realpath(await mkdtemp(join(tmpdir(), "tp2-node-"))); });
afterAll(async () => { await rm(scratch, { recursive: true, force: true }); });

// ---- the proof table's half (the beta plan)
const planOf = (claims: PlanClaim[], proves: Record<string, string[]> = { "required-1": ["3"] }, proposed: Array<{ id: string; args: string[] }> = [{ id: "proposed-1", args: ["--test", NEW_FILE] }]): PlanDocument => ({
  schemaVersion: 1, title: "Clamp", why: [{ text: "Add clamp with tests.", author: "w" }], notChanging: [], risks: [], decisions: [], claims,
  checks: {
    proposed: proposed.map((check) => ({ id: check.id, label: `node ${check.args.join(" ")}`, kind: "test", command: { executable: "node", args: check.args, cwd: ".", timeoutSeconds: 120 } })),
    alsoRun: [{ id: "required-1", label: "npm run test", kind: "test", command: { executable: "npm", args: ["run", "test"], cwd: ".", timeoutSeconds: 300 } }],
    proves, expectOnBase: Object.fromEntries(proposed.map((check) => [check.id, "fail"])),
  },
} as unknown as PlanDocument);
const inclusionClaims = (children: PlanClaim[] = []): PlanClaim[] => [{ id: "1", text: "clamp returns min when the value is below min", kind: "behaviour" }, { id: "3", text: INCLUSION, kind: "run-inclusion", ...(children.length === 0 ? {} : { children }) }];
const testProofWith = (head: number, control: number) => ({
  schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: DIGEST, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 1,
  items: [{ checkId: "readiness:0", label: "npm run test", granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" }],
  controlRuns: [{ checkId: "readiness:0", command: "check", after: "passed", exitCode: 0, tests: "read", keptPassed: [], keptPassedCount: control, controlPassedCount: control, headPassedCount: head, controlFailed: [], controlFailedCount: 0, regressedCount: 0 }],
});
const changed = (paths: string[]) => paths.map((path) => ({ repository: "o/clamp", path, state: "added" as const }));
const tableInput = (names: ReadonlyArray<{ name: string; status: string }>, more: Partial<ProofTableInput> = {}): ProofTableInput => {
  const states = changed(["lib/clamp.mjs", NEW_FILE]);
  return {
    plan: planOf(inclusionClaims()), checkResults: [{ checkId: "required-1", status: "PASS", testsRan: 10 }, { checkId: "proposed-1", status: "PASS", testsRan: 5 }],
    scenarioRows: [], candidateDigest: DIGEST, recordedCheckIds: ["required-1", "proposed-1"], testProof: testProofWith(10, 5) as never,
    changedTestFiles: [{ repository: "o/clamp", path: NEW_FILE }] as never, changeFileList: states.map(({ repository, path }) => ({ repository, path })), changeFileStates: states,
    suiteTestNames: new Map([["required-1", names]]), ...more,
  };
};
const inclusionRow = (table: ProofTableInput) => buildProofTable(table).rows.find((entry) => entry.claimId === "3")!;

describe.skipIf(NODE_MAJOR < 20)("node:test for real: the beta shape (5 tests become 10) reaches Proven end to end", () => {
  // Kills: Node's own `junit` reporter kept (ids `test::<name>`: the run-inclusion row reads Couldn't check), and the evidence reading only a report the command names (no per-test names reach the broker at all).
  it("the project's own `npm run test` names the new file's tests, the evidence keeps them, and the row reads Proven: shown by the run", async () => {
    const base = await reportedRun(await project("beta-base", BASE));
    const head = await reportedRun(await project("beta-head", BASE, CHANGE));
    expect(base.row.report).toMatchObject({ state: "read", kind: "junit", source: "rovara_flag", totals: { passed: 5, failed: 0 } });
    expect(head.row.report).toMatchObject({ state: "read", totals: { passed: 10, failed: 0, skipped: 0, error: 0 }, truncated: false });
    const ids = head.row.report.state === "read" ? head.row.report.tests.map((test) => test.id) : [];
    expect(ids.filter((id) => id.startsWith(`${NEW_FILE}::`)).sort()).toEqual(NEW_NAMES.map((name) => `${NEW_FILE}::${name}`).sort());
    expect(ids.filter((id) => id.startsWith("test/math.test.mjs::"))).toHaveLength(5);

    // The worker's evidence file: the check names no report of its own, so Rovara's runner report of the same run is read.
    const entry: CheckEntry = { id: "readiness:0", label: "npm run test", source: "project", before: "passed", after: "passed", class: "passing", output: head.result.stdout, durationMs: 900, exitCode: 0 } as CheckEntry;
    const raw = await collectEvidenceRaw({ rootPath: join(scratch, "beta-head"), commands: [NPM_TEST], entries: [entry], candidateDigest: DIGEST, repositories: [], runnerReports: runnerReportsByCheck([head.row]) });
    expect(EvidenceRawSchema.safeParse(raw).success).toBe(true);
    const tests = raw?.checks.find((check) => check.checkId === "readiness:0")?.tests;
    expect(tests).toMatchObject({ total: 10, passed: 10, failed: 0 });

    // The broker: the pack's names for the project's required check, the change adds the new file, a control run says 5 passed on the old code.
    const names = (tests?.names ?? []).map((name) => ({ name: name.name, status: name.status }));
    const row = inclusionRow(tableInput(names, { testProof: testProofWith(10, base.row.report.state === "read" ? base.row.report.totals.passed : 0) as never }));
    expect(row.result).toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ kind: "run", result: "proven", reason: "run_includes_new_tests", words: RUN_RECORD_WORDS.run_includes_new_tests });
  }, 120_000);

  // Kills: the reporter changing what the customer's command does (its exit, the TAP it prints), on a passing and on a failing suite.
  it("the customer's command, its exit code and its stdout are what they were without Rovara's reporter", async () => {
    for (const [name, layers] of [["same-pass", [BASE, CHANGE]], ["same-fail", [BASE, CHANGE, BROKEN]]] as const) {
      const root = await project(name, ...layers);
      const plain = await localRun(root)(NPM_TEST);
      const { result, row } = await reportedRun(root);
      expect(result.exitCode, name).toBe(plain.exitCode);
      expect(untimed(result.stdout), name).toBe(untimed(plain.stdout));
      expect(row.report.state, name).toBe("read");
    }
    expect((await localRun(join(scratch, "same-fail"))(NPM_TEST)).exitCode).not.toBe(0);
  }, 120_000);

  // Kills: the reporter dropping skipped, todo or failing tests, or a test with subtests counted as a test case (Node's own reporter writes it as a suite).
  it("keeps Node's own reading of each test: a failure, a skip, a todo, and subtests under a suite", async () => {
    const root = await project("statuses", BASE, { "test/kinds.test.mjs": `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("parent", async (t) => { await t.test("child ok", () => {}); await t.test("child bad", () => assert.equal(1, 2)); });\ntest("later", { skip: "not yet" }, () => {});\ntest.todo("to do");\n` });
    const { row } = await reportedRun(root);
    expect(row.report).toMatchObject({ state: "read", totals: { passed: 6, failed: 1, skipped: 2, error: 0 } });
    const ids = row.report.state === "read" ? row.report.tests.map((test) => `${test.status} ${test.id}`).sort() : [];
    expect(ids.filter((id) => id.includes("kinds.test.mjs"))).toEqual(["failed test/kinds.test.mjs::child bad", "passed test/kinds.test.mjs::child ok", "skipped test/kinds.test.mjs::later", "skipped test/kinds.test.mjs::to do"]);
  }, 120_000);
});

describe("only the reporting is added: the unchanged-command rule", () => {
  // Kills: the reporter put in the command's own arguments (that would be a changed test command) instead of the run's environment.
  it("the flagged command keeps its program and arguments; the reporter rides in NODE_OPTIONS and is written into the run's report folder", () => {
    const flagged = NODE_TEST.report!.apply({ executable: "npm", args: ["run", "test"] }, "/r/n1");
    expect(flagged.executable).toBe("npm");
    expect(flagged.args).toEqual(["run", "test"]);
    expect(flagged.env?.["NODE_OPTIONS"]).toContain(`--test-reporter=/r/n1/${NODE_TEST_REPORTER_FILE}`);
    expect(Object.keys(NODE_TEST.report!.files ?? {})).toEqual([NODE_TEST_REPORTER_FILE]);
  });
  // Kills: the run-record rule reading Rovara's reporting as a change to how the suite runs (R4). It reads only the change's own files: the plan's check and its command are as Get ready verified them.
  it("the project's check, run with Rovara's reporter, is still the project's own unchanged run", () => {
    const names = [...OLD_NAMES.map((name) => `test/math.test.mjs::${name}`), ...NEW_NAMES.map((name) => `${NEW_FILE}::${name}`)].map((name) => ({ name, status: "passed" }));
    expect(inclusionRow(tableInput(names)).ruleVerdict).toMatchObject({ reason: "run_includes_new_tests" });
    const states = [...changed(["lib/clamp.mjs", NEW_FILE]), { repository: "o/clamp", path: "package.json", state: "edited" as const }];
    expect(inclusionRow(tableInput(names, { changeFileStates: states, changeFileList: states.map(({ repository, path }) => ({ repository, path })) })).ruleVerdict).toMatchObject({ reason: "run_setup_changed" });
  });
});

describe("the evidence reads Rovara's runner report only where the command names none, and only whole", () => {
  // Kills: a cut report (some tests left out) read as the run's tests: its counts would be too low.
  it("a truncated report, or none, gives nothing", () => {
    const report = { state: "read" as const, kind: "junit" as const, source: "rovara_flag" as const, totals: { passed: 2, failed: 0, skipped: 0, error: 0 }, tests: [{ id: `${NEW_FILE}::a`, status: "passed" as const }], truncated: true, digest: "a".repeat(64) };
    expect(parsedRunnerReport(report)).toBeUndefined();
    expect(parsedRunnerReport(undefined)).toBeUndefined();
    expect(parsedRunnerReport({ ...report, truncated: false })).toMatchObject({ total: 1, passed: 1, tests: [{ file: NEW_FILE, name: "a", status: "passed" }] });
  });
  // Kills: a side other than the change's own run (the old code's) or an unread report taken as the check's report.
  it("only the head run's read report counts", () => {
    const read = { state: "read" as const, kind: "junit" as const, source: "rovara_flag" as const, totals: { passed: 1, failed: 0, skipped: 0, error: 0 }, tests: [{ id: "t.test.mjs::a", status: "passed" as const }], truncated: false, digest: "a".repeat(64) };
    const rows: CommandRun[] = [{ checkId: "readiness:0", side: "base_control", exitCode: 0, report: read }, { checkId: "readiness:1", side: "head", exitCode: 0, report: { state: "none", reason: "not_written" } }, { checkId: "readiness:2", side: "head", exitCode: 0, report: read }];
    expect([...runnerReportsByCheck(rows).keys()]).toEqual(["readiness:2"]);
  });
});

describe("a report whose test ids name no test file reads Couldn't check, never Not proven", () => {
  const passed = (names: string[]) => names.map((name) => ({ name, status: "passed" }));
  // Kills: a loose "names a file" reading (any id part with a dot or a slash): a Go package path or a Java class read as files, so the row reads Not proven ("no test from the new file") where nothing could tell.
  it("node's old JUnit class, a Go package and a Java class are not test files", () => {
    for (const ids of [["test::clamp below", "test::adds"], ["github.com/acme/clamp::TestClamp", "github.com/acme/clamp/internal/x::TestX"], ["com/acme/ClampTest::clampsBelow", "com.acme.ClampTest::clampsAbove"]]) {
      expect(inclusionRow(tableInput(passed(ids))).ruleVerdict, ids[0]).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_file_names" });
    }
  });
  it("a report that names files and none of the new one is still Not proven", () => {
    expect(inclusionRow(tableInput(passed(["test/math.test.mjs::adds"]))).ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "run_inclusion_not_in_run" });
  });
});

describe("several added test files: only a file the plan ties to the requirement proves it (review follow-up 2)", () => {
  const OTHER = "test/negative.test.mjs";
  const names = [...NEW_NAMES.map((name) => `${NEW_FILE}::${name}`), "test/negative.test.mjs::rejects", "test/math.test.mjs::adds"].map((name) => ({ name, status: "passed" }));
  const two = (plan: PlanDocument): ProofTableInput => {
    const states = changed(["lib/clamp.mjs", NEW_FILE, OTHER]);
    return tableInput(names, { plan, changeFileStates: states, changeFileList: states.map(({ repository, path }) => ({ repository, path })), changedTestFiles: [{ repository: "o/clamp", path: NEW_FILE }, { repository: "o/clamp", path: OTHER }] as never });
  };
  // Kills: any added file proving a claim that names none (the clamp file showing "the negative tests run in npm test").
  it("nothing ties a file to it: Couldn't check", () => {
    const row = inclusionRow(two(planOf(inclusionClaims())));
    expect(row.result).not.toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ result: "could_not_check", reason: "run_inclusion_not_tied", words: RUN_RECORD_WORDS.run_inclusion_not_tied });
  });
  // Kills: a tie that is never read (the rule refusing every multi-file change), and a tie to a file that did not pass in the run.
  it("a linked check that names the file, a part that names it, or a test the plan names for it ties it", () => {
    expect(inclusionRow(two(planOf(inclusionClaims(), { "required-1": ["3"], "proposed-1": ["3"] }))).ruleVerdict).toMatchObject({ result: "proven", reason: "run_includes_new_tests" });
    expect(inclusionRow(two(planOf(inclusionClaims([{ id: "3.1", text: `The tests are in ${NEW_FILE}.`, kind: "placement" }])))).ruleVerdict).toMatchObject({ result: "proven" });
    expect(inclusionRow(two({ ...planOf(inclusionClaims()), provesTests: { "3": [`${NEW_FILE}::clamp below`] } } as PlanDocument)).ruleVerdict).toMatchObject({ result: "proven" });
    const tiedToNegative = planOf(inclusionClaims(), { "required-1": ["3"], "proposed-2": ["3"] }, [{ id: "proposed-2", args: ["--test", OTHER] }]);
    const noNegativePass = two(tiedToNegative);
    expect(inclusionRow({ ...noNegativePass, suiteTestNames: new Map([["required-1", names.filter((name) => !name.name.startsWith(OTHER))]]) }).ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "run_inclusion_not_in_run" });
  });
  it("words that name the file still decide, and one added file needs no tie", () => {
    const named = planOf([{ id: "3", text: `The tests in ${NEW_FILE} run as part of the project's test command`, kind: "run-inclusion" }]);
    expect(inclusionRow(two(named)).ruleVerdict).toMatchObject({ result: "proven" });
    expect(inclusionRow(tableInput(names)).ruleVerdict).toMatchObject({ result: "proven" });
  });
  it("the rule itself: untied is Couldn't check whatever the runs show", () => {
    expect(runRecordProofOf([{ claimId: "3", suiteRun: false, runs: ["passed"], inclusion: { addedTestFiles: 2, untied: true, runs: [{ report: "read", newFilePassed: 5, moreThanBefore: true }] } }])[0]).toMatchObject({ result: "could_not_check", reason: "run_inclusion_not_tied" });
  });
});

describe("a worker without task.requirementKinds.v2 is never told to use the new kinds (review follow-up 1)", () => {
  const revision = planRevisionPrompt([
    planQualityFinding({ code: "run-inclusion-claim-mismapped", claimIds: ["3", "4"] }),
    planQualityFinding({ code: "placement-claim-mismapped", claimIds: ["3.1"] }),
    planQualityFinding({ code: "claim-not-covered", claimIds: ["2"] }),
  ]);
  // Kills: the revision's finding lines sent as they are to an older worker (its plan parser refuses `kind: "run-inclusion"` and `"placement"`, so the revision becomes a format retry).
  it("the revision asks for the same fix without the tag, drops the placement line, and keeps every other line", () => {
    expect(asksForNewRequirementKinds(revision)).toBe(true);
    const older = withoutNewRequirementKindsText(revision);
    expect(older).not.toMatch(/"run-inclusion"|"placement"|tagged "placement"/u);
    expect(older).not.toContain("placement-claim-mismapped");
    expect(older).toContain("- run-inclusion-claim-mismapped: 3, 4 says the new tests are part of the project's own test run.");
    expect(older).toContain("Leave out `kind` and `kindReason` for each of these claims");
    expect(older).toContain("claim-not-covered");
    expect(older.split("\n").length).toBe(revision.split("\n").length - 1);
  });
  // Kills: a prompt with nothing of the new kinds rewritten (the gate firing on every prompt).
  it("a prompt without them is left exactly as it is", () => {
    const plain = planRevisionPrompt([planQualityFinding({ code: "claim-not-covered", claimIds: ["2"] })]);
    expect(asksForNewRequirementKinds(plain)).toBe(false);
    expect(withoutNewRequirementKindsText(plain)).toBe(plain);
  });
});
