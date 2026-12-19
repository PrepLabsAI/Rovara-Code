// PROD-SMOKE-1219 D10: in a node:test project, a change that adds a NEW module and a NEW test file importing it read "the change weakened an existing test".
// node:test's JUnit names no file (every class is `test`), so on the original code the new test file that cannot load is ONE entry, `test::test/<file>`. The weakening reading took it for an untouched test that
// head no longer has (absentOnNew 1 on the whole-suite check), so the keep requirement linked to that check read `test_weakened_existing` and the card could not be Ready.
// The run on the original code below is shaped like the prod test-proof.json (whole suite: 11 existing tests passed, the new file's one load-failure entry; control: the 11 passed; head: the 11 plus the 2 new tests).
// Trust-critical: a REAL existing test that no longer runs on head is still measured and still reads "weakened"; vitest, jest and pytest ids are read as before.
import { createHash } from "node:crypto";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { testRequirementControlRunsOf, testRequirementProofOf, testReviewKeyForRequirement, type TestRequirementInput, type TestReviewOutcome } from "@agentx/contracts";
import type { CommandRun, CommandRunReport, ProjectCommand, TestProof } from "../../../packages/contracts/src/index.js";
import type { CheckRunners } from "../../../packages/worker/src/verification/checks.js";
import { parsedOfStructured, runTestProof } from "../../../packages/worker/src/verification/test-proof.js";
import { absentOnNew, parseTestReport } from "../../../packages/worker/src/verification/test-report.js";
import { resultsOf } from "../../../packages/worker/src/verification/runner-reports.js";
import { passedEntry, repositoryWithCandidate } from "../../support/test-proof-fixture.js";

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const escape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** One testcase in node's own JUnit reporter form (Node 22): every class is `test`; a file that did not load is a failed testcase named by its path. */
type Case = { name: string; failure?: string };
function nodeJunit(cases: readonly Case[]): string {
  const lines = cases.map((one) => (one.failure === undefined
    ? `\t<testcase name="${escape(one.name)}" time="0.000412" classname="test"/>`
    : `\t<testcase name="${escape(one.name)}" time="0.031208" classname="test" failure="${escape(one.failure)}">\n\t\t<failure type="testCodeFailure" message="${escape(one.failure)}">\n${escape(one.failure)}\n\t\t</failure>\n\t</testcase>`));
  const failed = cases.filter((one) => one.failure !== undefined).length;
  return `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${lines.join("\n")}\n\t<!-- tests ${String(cases.length)} -->\n\t<!-- suites 0 -->\n\t<!-- pass ${String(cases.length - failed)} -->\n\t<!-- fail ${String(failed)} -->\n</testsuites>\n`;
}

/**
 * A node --test runner over the fixture's `test/*.test.mjs` files. It reads the files it finds, so a run on the original code really sees the original code: a file whose `import ... from "../lib/x.mjs"` names a module that is not
 * there cannot load (one failed entry named by its path, ERR_MODULE_NOT_FOUND in the TAP); each `test("<name>", ...)` line is a passing test, and one ending `// only when <path> has "<text>"` runs only when that file holds the text
 * (an existing test that a source change can stop from running). The structured report is the JUnit node writes, read by the worker's own reader.
 */
function nodeTestRunner(root: string): CheckRunners & { runs: () => number } {
  let runs = 0;
  let last: CommandRunReport | undefined;
  return {
    runs: () => runs,
    lastReport: () => last,
    async runProjectCommand(command: ProjectCommand) {
      runs += 1;
      const at = join(root, command.cwd);
      const named = command.args.slice(command.args.indexOf("--test") + 1).filter((word) => !word.startsWith("-"));
      const all = (await readdir(join(at, "test")).catch(() => [] as string[])).filter((name) => name.endsWith(".test.mjs")).sort().map((name) => `test/${name}`);
      const files = named.length > 0 ? named : all;
      const cases: Case[] = [];
      const tap: string[] = ["TAP version 13"];
      for (const file of files) {
        const text = await readFile(join(at, file), "utf8").catch(() => undefined);
        if (text === undefined) { cases.push({ name: file, failure: `Could not find '${join(at, file)}'` }); continue; }
        const missing = [];
        for (const match of text.matchAll(/from "\.\.\/(lib\/[\w.]+)"/gu)) if (!(await stat(join(at, match[1]!)).then(() => true, () => false))) missing.push(match[1]!);
        if (missing.length > 0) {
          const why = `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '${join(at, missing[0]!)}' imported from ${join(at, file)}`;
          cases.push({ name: file, failure: why });
          tap.push(`not ok ${String(cases.length)} - ${file}`, "  ---", "  failureType: 'testCodeFailure'", `  error: "${why}"`, "  code: 'ERR_MODULE_NOT_FOUND'", "  ...");
          continue;
        }
        for (const match of text.matchAll(/^test\("([^"]+)"[^\n]*?(?:\/\/ only when (\S+) has "([^"]*)")?$/gmu)) {
          if (match[2] !== undefined && !(await readFile(join(at, match[2]), "utf8").catch(() => "")).includes(match[3]!)) continue;
          cases.push({ name: match[1]! });
          tap.push(`ok ${String(cases.length)} - ${match[1]!}`);
        }
      }
      const failed = cases.filter((one) => one.failure !== undefined).length;
      tap.push(`1..${String(cases.length)}`, `# tests ${String(cases.length)}`, `# pass ${String(cases.length - failed)}`, `# fail ${String(failed)}`);
      const xml = nodeJunit(cases);
      const { totals, tests, truncated } = await resultsOf(parseTestReport(xml, "junit")!, { root, cwd: command.cwd });
      last = { state: "read", kind: "junit", source: "rovara_flag", totals, tests, truncated, digest: createHash("sha256").update(`${xml}#${String(runs)}`).digest("hex") };
      return { exitCode: failed > 0 ? 1 : 0, timedOut: false, stdout: tap.join("\n"), stderr: "" };
    },
    async runAgentCommand(): Promise<never> { throw new Error("no agent commands in a project-check proof"); },
  };
}

const node = (...files: string[]): ProjectCommand => ({ cwd: ".", executable: "node", args: ["--test", ...files], timeoutSeconds: 60 });
// The prod plan's three checks: the new file alone, the two existing files, and the whole suite.
const NEW_FILE = node("test/ratio.test.mjs");
const EXISTING = node("test/orders.test.mjs", "test/seed.test.mjs");
const WHOLE_SUITE = node();
const COMMANDS = [NEW_FILE, EXISTING, WHOLE_SUITE];

const testsOf = (names: readonly string[], suffix = ""): string => names.map((name) => `test("${name}", () => {});${suffix}`).join("\n");
const ORDERS = ["sums the lines of an order", "applies a percentage discount", "rejects a negative quantity", "rounds totals to cents", "keeps the order of lines", "returns 0 for an empty order"];
const SEED = ["creates the default customer", "creates three products", "is idempotent", "links products to the customer"];
const START = {
  "package.json": JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }),
  "lib/orders.mjs": "export const total = (lines) => lines.reduce((sum, line) => sum + line, 0);\n",
  "lib/seed.mjs": "export const seed = () => [];\nexport const legacy = true;\n",
  "test/orders.test.mjs": `import { test } from "node:test";\nimport { total } from "../lib/orders.mjs";\n${testsOf(ORDERS)}\n`,
  // Five existing tests: the fifth runs only while lib/seed.mjs still has its legacy table.
  "test/seed.test.mjs": `import { test } from "node:test";\nimport { seed } from "../lib/seed.mjs";\n${testsOf(SEED)}\n${testsOf(["seeds the legacy table"], ' // only when lib/seed.mjs has "legacy"')}\n`,
};
// The change: a NEW module and a NEW test file that imports it (W1's shape: "add a function in a new file, with tests").
const ADDS_NEW_FILE = {
  "lib/ratio.mjs": "export const ratio = (part, total) => (total === 0 ? 0 : part / total);\n",
  "test/ratio.test.mjs": `import { test } from "node:test";\nimport { ratio } from "../lib/ratio.mjs";\n${testsOf(["returns the share of the total", "returns 0 when the total is 0"])}\n`,
};

async function prove(candidate: Record<string, string | null>): Promise<TestProof> {
  const made = await repositoryWithCandidate(START, candidate);
  cleanup.push(made.directory);
  const runner = nodeTestRunner(made.directory);
  // The clean round's head rows: each check's run on the candidate, with the runner's report.
  const head: CommandRun[] = [];
  for (const [index, command] of COMMANDS.entries()) {
    const result = await runner.runProjectCommand(command, new AbortController().signal);
    head.push({ checkId: `readiness:${String(index)}`, side: "head", exitCode: result.exitCode, report: runner.lastReport!()! });
  }
  return runTestProof({
    plan: { source: "project", readiness: COMMANDS, projectBefore: ["unknown", "unknown", "unknown"] }, newEntries: COMMANDS.map((_, index) => passedEntry(`readiness:${String(index)}`, "node --test")), runners: runner,
    repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
    candidateDigest: "a".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000, headReports: head,
  });
}

// Requirement 3 of the prod plan: a requirement to keep, linked to the two checks that run the existing tests.
const pass = { pass: true, reason: "ok" };
const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: pass, failsForRightReason: pass, real: pass } };
function requirementThree(proof: TestProof) {
  const input: TestRequirementInput = {
    claims: [{ claimId: "3", text: "The existing order and seed tests keep passing.", visual: false, keepsBehaviour: true }],
    checkProves: { "readiness:1": ["3"], "readiness:2": ["3"] },
    checkResults: [{ checkId: "readiness:1", status: "PASS" }, { checkId: "readiness:2", status: "PASS" }],
    proofItems: proof.status === "checked" ? proof.items.map((item) => ({ checkId: item.checkId, verdict: item.verdict, reason: item.reason, granularity: item.granularity, ...(item.test === undefined ? {} : { test: item.test }) })) : [],
    weakening: proof.status === "checked" ? (proof.weakening ?? []) : [],
    changedTests: [{ path: "test/ratio.test.mjs", source: ADDS_NEW_FILE["test/ratio.test.mjs"] }],
    changedSources: ["lib/ratio.mjs"],
    reviews: { [testReviewKeyForRequirement("readiness:1", "3")]: REVIEWED, [testReviewKeyForRequirement("readiness:2", "3")]: REVIEWED },
    controlRuns: testRequirementControlRunsOf(proof.status === "checked" ? proof.controlRuns : undefined, (checkId) => checkId),
  };
  return testRequirementProofOf(input)[0];
}

const checked = (proof: TestProof) => {
  if (proof.status !== "checked") throw new Error(`proof not checked: ${proof.status}`);
  return proof;
};

describe("D10: a node:test change that adds a new module and a new test file is not 'weakened'", () => {
  it("the prod case end to end: no missing existing test, both checks compare cleanly, and requirement 3 is proven from the control run", async () => {
    const proof = checked(await prove(ADDS_NEW_FILE));
    // As in prod: the new file alone and the whole suite fail on the original code because the new module is not there; the existing files pass there.
    expect(proof.items.map((item) => [item.checkId, item.verdict, item.reason])).toEqual([["readiness:0", "proves_change", "new_code_missing_on_old"], ["readiness:1", "does_not_prove", "passed_on_old"], ["readiness:2", "proves_change", "new_code_missing_on_old"]]);
    expect(proof.weakening).toEqual([0, 1, 2].map((index) => ({ checkId: `readiness:${String(index)}`, skippedBefore: 0, skippedAfter: 0, absentOnNew: [], absentOnNewCount: 0 })));
    expect(proof.weakeningNotCompared).toBeUndefined();
    const control = proof.controlRuns?.find((run) => run.checkId === "readiness:2");
    expect(control).toMatchObject({ after: "passed", tests: "read", keptPassedCount: 11, controlPassedCount: 11, headPassedCount: 13, regressedCount: 0 });
    expect(requirementThree(proof)).toMatchObject({ result: "proven", reason: "test_unchanged_passes_both" });
    expect(requirementThree(proof)).not.toMatchObject({ reason: "test_weakened_existing" });
  });

  it("a REAL existing test that no longer runs on head is still measured as missing and still reads 'weakened', beside the new file that did not load", async () => {
    const proof = checked(await prove({ ...ADDS_NEW_FILE, "lib/seed.mjs": "export const seed = () => [];\n" }));
    const whole = proof.weakening?.find((entry) => "checkId" in entry && entry.checkId === "readiness:2");
    expect(whole).toMatchObject({ absentOnNew: ["test::seeds the legacy table"], absentOnNewCount: 1 });
    expect(proof.weakening?.find((entry) => entry.checkId === "readiness:1")).toMatchObject({ absentOnNew: ["test::seeds the legacy table"], absentOnNewCount: 1 });
    expect(requirementThree(proof)).toMatchObject({ result: "checked_not_proven", reason: "test_weakened_existing" });
  });

  it("two new test files that both did not load: head's new tests are not guessed into either file, so the whole suite reads 'could not compare', never 'weakened'", async () => {
    const proof = checked(await prove({ ...ADDS_NEW_FILE, "lib/share.mjs": "export const share = () => 1;\n", "test/share.test.mjs": `import { test } from "node:test";\nimport { share } from "../lib/share.mjs";\n${testsOf(["returns one share"])}\n` }));
    expect(proof.weakening?.find((entry) => entry.checkId === "readiness:2")).toBeUndefined();
    expect(proof.weakeningNotCompared).toContainEqual({ checkId: "readiness:2", reason: "original_run_truncated" });
    expect(proof.weakening?.every((entry) => entry.absentOnNewCount === 0)).toBe(true);
    expect(requirementThree(proof)).not.toMatchObject({ reason: "test_weakened_existing" });
  });
});

// The reading itself, on the structured reports alone (the id forms each runner writes).
const report = (tests: Array<{ id: string; status: "passed" | "failed" | "skipped" | "error" }>): Extract<CommandRunReport, { state: "read" }> => {
  const totals = { passed: 0, failed: 0, skipped: 0, error: 0 };
  for (const test of tests) totals[test.status] += 1;
  return { state: "read", kind: "junit", source: "rovara_flag", totals, tests, truncated: false, digest: createHash("sha256").update(JSON.stringify(tests)).digest("hex") };
};
const fileOf = (parsed: ReturnType<typeof parsedOfStructured>) => parsed.tests.map((test) => [test.file, test.name]);

describe("D10: parsedOfStructured gives node:test's load-failure entry its changed file, and nothing else", () => {
  const CHANGED = ["test/ratio.test.mjs"];
  it("node:test `test::<changed path>` (as given, absolute, or relative to the check's folder) is that file's own entry", () => {
    const parsed = parsedOfStructured(report([{ id: "test::test/ratio.test.mjs", status: "failed" }, { id: "test::/work/app/test/ratio.test.mjs", status: "failed" }, { id: "test::ratio.test.mjs", status: "failed" }, { id: "test::sums the lines", status: "passed" }]), CHANGED);
    expect(fileOf(parsed)).toEqual([["test/ratio.test.mjs", "test/ratio.test.mjs"], ["test/ratio.test.mjs", "/work/app/test/ratio.test.mjs"], ["test/ratio.test.mjs", "ratio.test.mjs"], ["test", "sums the lines"]]);
    // No longer an untouched test that went missing.
    const head = parsedOfStructured(report([{ id: "test::sums the lines", status: "passed" }]), CHANGED);
    expect(absentOnNew(parsed, head, CHANGED)).toEqual({ ids: [], count: 0 });
  });

  it("a name that is no changed path, or that only reads as one as a dotted module, stays an untouched test", () => {
    const parsed = parsedOfStructured(report([{ id: "test::test/other.test.mjs", status: "failed" }, { id: "test::test.ratio", status: "passed" }, { id: "test::ratio", status: "passed" }]), CHANGED);
    expect(fileOf(parsed)).toEqual([["test", "test/other.test.mjs"], ["test", "test.ratio"], ["test", "ratio"]]);
  });

  it("vitest, jest and pytest ids are read exactly as before (their file part is the file)", () => {
    const changed = ["src/new.test.ts", "tests/test_new.py"];
    const ids = [
      { id: "src/new.test.ts::/abs/src/new.test.ts", status: "failed" as const }, // vitest and jest: a file that did not load
      { id: "src/new.test.ts::adds", status: "passed" as const },
      { id: "src/old.test.ts::keeps", status: "passed" as const },
      { id: "tests/test_new.py::test_adds", status: "passed" as const },
      { id: "tests/test_old.py::test_keeps[tests/test_new.py]", status: "passed" as const },
      { id: "src/old.test.ts::src/new.test.ts", status: "passed" as const }, // an untouched file's test that is only NAMED like a changed path (one test per file): still the untouched file's
      { id: "tests.test_old::tests/test_new.py", status: "passed" as const }, // the same under a dotted-module class
      { id: "tests.test_new", status: "error" as const }, // pytest collection error by dotted module
    ];
    expect(fileOf(parsedOfStructured(report(ids), changed))).toEqual([
      ["src/new.test.ts", "/abs/src/new.test.ts"], ["src/new.test.ts", "adds"], ["src/old.test.ts", "keeps"], ["tests/test_new.py", "test_adds"], ["tests/test_old.py", "test_keeps[tests/test_new.py]"], ["src/old.test.ts", "src/new.test.ts"], ["tests.test_old", "tests/test_new.py"], ["tests/test_new.py", "tests.test_new"],
    ]);
  });
});
