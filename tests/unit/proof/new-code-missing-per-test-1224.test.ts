// DEEP-CHECK-PROOF-DROP-1224 F1. A node:test project's proof fell from 6 of 8 to 0 of 8 once Rovara's reporter named each test's file (Batch TP2): the check is read per test, and "the new code does not exist on the old code" became
// the vaguer `failed_on_old`, which the reviewer then failed. The reason is now read from the failing test's OWN message, for that test only. The verdict, the credit and the required review are what they were.
// The node:test and vitest cases run the real runners through the worker's real comparison (`runTestProof`, `runWithReport`) on a real git repository; pytest replays its JUnit in the form pytest 9 writes (captured).
// Each negative case names the mutant it kills.
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandRun, CommandRunReport, ProjectCommand, TestProof } from "../../../packages/contracts/src/index.js";
import type { CheckRunners } from "../../../packages/worker/src/verification/checks.js";
import { runWithReport, type RunOutput } from "../../../packages/worker/src/verification/runner-reports.js";
import { messageNamesOnlyNewCode } from "../../../packages/worker/src/verification/missing-new-code.js";
import { ASSERTION_FAILURE, runTestProof } from "../../../packages/worker/src/verification/test-proof.js";
import { parseJsonReport } from "../../../packages/worker/src/verification/test-report.js";
import { passedEntry, repositoryWithCandidate } from "../../support/test-proof-fixture.js";

const exec = promisify(execFile);
const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

type Files = Record<string, string>;
type Execute = (command: ProjectCommand, root: string) => Promise<RunOutput>;
const real: Execute = async (command, root) => {
  const env: Record<string, string | undefined> = { PATH: `${dirname(process.execPath)}:${process.env["PATH"] ?? ""}`, HOME: root, CI: "1", ...(command.env ?? {}) };
  return exec(command.executable, [...command.args], { cwd: join(root, command.cwd), env, maxBuffer: 1 << 24 }).then(
    ({ stdout, stderr }) => ({ exitCode: 0, timedOut: false, stdout, stderr }),
    (error: { code?: number; stdout?: string; stderr?: string }) => ({ exitCode: typeof error.code === "number" ? error.code : null, timedOut: false, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
  );
};

/** The change measured as the clean round measures it: each command's head run and report, then the comparison with the original code. */
async function prove(base: Files, change: Files, commands: readonly ProjectCommand[], execute: Execute = real, options: { modules?: boolean; ownReport?: boolean } = {}): Promise<TestProof["items"]> {
  const made = await repositoryWithCandidate(options.modules === true ? { ".gitignore": "node_modules\nreport.*\n", ...base } : { ".gitignore": "report.*\n", ...base }, change);
  const reportsRoot = await realpath(await mkdtemp(join(tmpdir(), "f1-reports-")));
  cleanup.push(made.directory, reportsRoot);
  if (options.modules === true) await symlink(join(dirname(fileURLToPath(import.meta.url)), "../../../node_modules"), join(made.directory, "node_modules"));
  let last: CommandRunReport | undefined;
  const runners: CheckRunners = {
    lastReport: () => last,
    async runProjectCommand(command) {
      const ran = await runWithReport({ command, folders: { rootPath: made.directory, reportsRoot }, run: (flagged) => execute(flagged, made.directory) });
      last = ran.report;
      return ran.result;
    },
    async runAgentCommand(): Promise<never> { throw new Error("no agent commands"); },
  };
  if (options.ownReport === true) delete runners.lastReport;
  const head: CommandRun[] = [];
  for (const [index, command] of commands.entries()) {
    const result = await runners.runProjectCommand(command, new AbortController().signal);
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    if (options.ownReport !== true) head.push({ checkId: `readiness:${String(index)}`, side: "head", exitCode: result.exitCode, report: last! });
  }
  const proof = await runTestProof({
    plan: { source: "project", readiness: [...commands], projectBefore: commands.map(() => "unknown" as const) }, newEntries: commands.map((command, index) => passedEntry(`readiness:${String(index)}`, [command.executable, ...command.args].join(" "))),
    runners, repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
    candidateDigest: "a".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000, ...(options.ownReport === true ? {} : { headReports: head }),
  });
  return proof.items;
}
/** Each test's reason in one check, by the test's name. */
const reasons = (items: TestProof["items"], check = 0): Record<string, string> => Object.fromEntries(items.filter((item) => item.checkId === `readiness:${String(check)}`).map((item) => [item.test?.slice(item.test.indexOf("::") + 2) ?? "(check)", `${item.verdict} ${item.reason}`]));
const NEW_CODE = "proves_change new_code_missing_on_old";
const FAILED = "proves_change failed_on_old";
const PASSED = "does_not_prove passed_on_old";

// ---- node:test, the shape of the beta pull request: a CommonJS test that imports the new ES module inside each test
const NPM_TEST: ProjectCommand = { cwd: ".", executable: "npm", args: ["run", "test"], timeoutSeconds: 120 };
const NEW_FILE_ONLY: ProjectCommand = { cwd: ".", executable: "node", args: ["--test", "test/clamp.test.js"], timeoutSeconds: 120 };
const NODE_BASE: Files = {
  "package.json": JSON.stringify({ name: "orders-web", version: "1.0.0", private: true, scripts: { test: 'node --test "test/*.test.js"' } }),
  "src/pricing.js": '"use strict";\nfunction total(lines) { return lines.reduce((sum, line) => sum + line, 0); }\nmodule.exports = { total };\n',
  "test/pricing.test.js": '"use strict";\nconst assert = require("node:assert/strict");\nconst { test } = require("node:test");\nconst { total } = require("../src/pricing.js");\ntest("sums the lines", () => { assert.equal(total([1, 2]), 3); });\n',
};
const CLAMP = "export function clamp(value, min, max) {\n  if (min > max) {\n    throw new RangeError(`min (${min}) must not be greater than max (${max})`);\n  }\n  return Math.min(Math.max(value, min), max);\n}\n";
const CLAMP_TEST = `"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");

const load = async () => (await import("../lib/clamp.mjs")).clamp;

test("returns a value inside the range unchanged", async () => {
  const clamp = await load();
  assert.equal(clamp(5, 0, 10), 5);
});
test("throws RangeError when min is greater than max", async () => {
  const clamp = await load();
  assert.throws(() => clamp(5, 10, 0), RangeError);
});
test("is picked up by the project's test command", () => {
  assert.match(require("../package.json").scripts.test, /test\\/\\*\\.test\\.js/);
});
`;

describe("node:test for real", () => {
  // Reproduces cause A1: on fb4ffb9c4 both new tests read `failed_on_old`.
  it("the beta shape: a test that only lacks the new module says so, in the whole suite and in the new file alone; the one that passes on the old code still does not prove", async () => {
    const items = await prove(NODE_BASE, { "lib/clamp.mjs": CLAMP, "test/clamp.test.js": CLAMP_TEST }, [NPM_TEST, NEW_FILE_ONLY]);
    for (const check of [0, 1]) {
      expect(reasons(items, check)).toEqual({
        "returns a value inside the range unchanged": NEW_CODE, "throws RangeError when min is greater than max": NEW_CODE, "is picked up by the project's test command": PASSED,
      });
    }
  }, 120_000);

  // Kills: the check's output, or another test's message, read for every test of the file.
  it("tests of the same file that fail on the old code for another reason stay failed_on_old, whatever the test beside them says", async () => {
    const mixed = `${CLAMP_TEST}
test("reads the rates", async () => { const { readFileSync } = require("node:fs"); assert.equal(readFileSync("lib/rates.txt", "utf8"), "1"); });
test("gives the new total", () => { assert.equal(require("../src/pricing.js").total([1, 2]), 4); });
test("the service answers", async () => { try { await load(); } catch { throw new Error("connect ECONNREFUSED 127.0.0.1:5432"); } });
test("hides the missing module in an assertion", async () => { const said = await load().then(() => "", (error) => String(error)); assert.equal(said, ""); });
test("chains another failure", async () => { await load().catch((cause) => { throw new Error("the rates service is down: " + cause.message.split("\\n")[0] + "\\nError: timed out"); }); });
`;
    const items = await prove(NODE_BASE, { "lib/clamp.mjs": CLAMP, "lib/rates.txt": "1", "src/pricing.js": NODE_BASE["src/pricing.js"]!.replace("0); }", "1); }"), "test/pricing.test.js": NODE_BASE["test/pricing.test.js"]!.replace("3); }", "4); }"), "test/clamp.test.js": mixed }, [NEW_FILE_ONLY]);
    expect(reasons(items)).toEqual({
      "returns a value inside the range unchanged": NEW_CODE, "throws RangeError when min is greater than max": NEW_CODE, "is picked up by the project's test command": PASSED,
      "reads the rates": FAILED, "gives the new total": FAILED, "the service answers": FAILED, "hides the missing module in an assertion": FAILED, "chains another failure": FAILED,
    });
  }, 120_000);

  // Kills: `absentOnBase` skipped for a test's own message, or asked only of the names the check's output gives.
  it("a name the original code already had, or a package the change did not write, is not new code", async () => {
    const test = `"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const pricing = require("../src/pricing.js");
test("a new function", () => { assert.equal(pricing.discount(10), 9); });
test("an old name on a new line", () => { assert.equal(pricing.lines.total([1]), 1); });
test("a name nobody added", () => { if (pricing.discount === undefined) pricing.ghost(); });
test("a missing package", () => { if (pricing.discount === undefined) require("left-pad"); });
`;
    const items = await prove(NODE_BASE, { "src/pricing.js": `${NODE_BASE["src/pricing.js"]!}module.exports.lines = { total };\nmodule.exports.discount = (value) => value * 0.9;\n`, "test/discount.test.js": test }, [{ ...NEW_FILE_ONLY, args: ["--test", "test/discount.test.js"] }]);
    expect(reasons(items)).toEqual({ "a new function": NEW_CODE, "an old name on a new line": FAILED, "a name nobody added": FAILED, "a missing package": FAILED });
  }, 120_000);

  // Kills: the build-file guard left out (a dependency the change's package.json brings in is not the change's code).
  it("a change that also edits a build file keeps the plain reason", async () => {
    const items = await prove(NODE_BASE, { "package.json": NODE_BASE["package.json"]!.replace("1.0.0", "1.0.1"), "lib/clamp.mjs": CLAMP, "test/clamp.test.js": CLAMP_TEST }, [NEW_FILE_ONLY]);
    expect(reasons(items)["returns a value inside the range unchanged"]).toBe(FAILED);
  }, 120_000);
});

// ---- vitest, for real
const VITEST_BIN = join(dirname(fileURLToPath(import.meta.url)), "../../../node_modules/.bin/vitest");
const VITEST_BASE: Files = { "package.json": JSON.stringify({ name: "p", private: true, type: "module" }), "lib/orders.js": "export const total = (value) => value;\n", "test/orders.test.js": 'import { expect, it } from "vitest";\nimport { total } from "../lib/orders.js";\nit("keeps", () => { expect(total(1)).toBe(1); });\n' };
const VITEST_CHANGE: Files = {
  "lib/clamp.js": CLAMP, "lib/orders.js": "export const total = (value) => value;\nexport const subtotal = (value) => value;\nexport const rate = 2;\n",
  "test/clamp.test.js": `import { expect, it } from "vitest";
import * as orders from "../lib/orders.js";
it("a new module", async () => { const { clamp } = await import("../lib/clamp.js"); expect(clamp(5, 0, 10)).toBe(5); });
it("a new function", () => { expect(orders.subtotal(5)).toBe(5); });
it("a wrong value", () => { expect(orders.rate).toBe(2); });
it("another error", () => { if (orders.rate === undefined) throw new Error("connect ECONNREFUSED"); });
`,
};
const VITEST_WANTED = { "a new module": NEW_CODE, "a new function": NEW_CODE, "a wrong value": FAILED, "another error": FAILED };

describe("vitest for real", () => {
  it("each test by its own message, from the report Rovara asks for", async () => {
    expect(reasons(await prove(VITEST_BASE, VITEST_CHANGE, [{ cwd: ".", executable: VITEST_BIN, args: ["run", "test/clamp.test.js"], timeoutSeconds: 120 }], real, { modules: true }))).toEqual(VITEST_WANTED);
  }, 120_000);
  it("and from the report the project's own command writes (JSON and JUnit)", async () => {
    for (const reporter of ["json", "junit"]) {
      const items = await prove(VITEST_BASE, VITEST_CHANGE, [{ cwd: ".", executable: VITEST_BIN, args: ["run", "test/clamp.test.js", `--reporter=${reporter}`, `--outputFile=report.${reporter === "json" ? "json" : "xml"}`], timeoutSeconds: 120 }], real, { modules: true, ownReport: true });
      expect(reasons(items), reporter).toEqual(VITEST_WANTED);
    }
  }, 120_000);
});

// ---- pytest: its JUnit body is the test's source, then the `E ` lines
const PY_TESTS = ["test_inside", "test_new_name", "test_chained", "test_wrong_value", "test_words_in_source", "test_long"] as const;
const pyFailure = (name: (typeof PY_TESTS)[number]): string => ({
  test_inside: "def test_inside():\n&gt;       from lib.clamp import clamp\nE       ModuleNotFoundError: No module named 'lib.clamp'\n\ntests/test_clamp.py:2: ModuleNotFoundError",
  test_new_name: "def test_new_name():\n&gt;       from lib.orders import subtotal\nE       ImportError: cannot import name 'subtotal' from 'lib.orders' (/w/lib/orders.py)\n\ntests/test_clamp.py:6: ImportError",
  test_chained: "def test_chained():\n        try:\n&gt;           from lib.clamp import clamp\nE           ModuleNotFoundError: No module named 'lib.clamp'\n\ntests/test_clamp.py:10: ModuleNotFoundError\n\nDuring handling of the above exception, another exception occurred:\n\n    def test_chained():\n&gt;           raise RuntimeError(\"the rates service is down\")\nE           RuntimeError: the rates service is down\n\ntests/test_clamp.py:12: RuntimeError",
  test_wrong_value: "def test_wrong_value():\n&gt;       assert rate() == 2\nE       assert 1 == 2\nE        +  where 1 = rate()\n\ntests/test_clamp.py:15: AssertionError",
  test_words_in_source: "def test_words_in_source(db):\n        \"\"\"name 'subtotal' is not defined\"\"\"\nE       fixture 'db' not found\n\ntests/test_clamp.py:18",
  test_long: `def test_long():\n&gt;       from lib.clamp import clamp\nE       ModuleNotFoundError: No module named 'lib.clamp'\n${"    # a long traceback\n".repeat(400)}E       ConnectionError: refused`,
})[name];
const pytestRun: Execute = async (command, root) => {
  const old = !(await stat(join(root, "lib/clamp.py")).then(() => true, () => false));
  const path = /--junitxml=(\S+)/u.exec([command.env?.["PYTEST_ADDOPTS"] ?? "", ...command.args].join(" "))?.[1];
  const cases = PY_TESTS.map((name) => `<testcase classname="tests.test_clamp" name="${name}" time="0.00${old ? "1" : "2"}">${old ? `<failure message="m">${pyFailure(name)}</failure>` : ""}</testcase>`).join("");
  if (path !== undefined) await writeFile(path.startsWith("/") ? path : join(root, path), `<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests"><testsuite name="pytest" errors="0" failures="${old ? String(PY_TESTS.length) : "0"}" skipped="0" tests="${String(PY_TESTS.length)}">${cases}</testsuite></testsuites>`);
  return { exitCode: old ? 1 : 0, timedOut: false, stdout: old ? "FAILED tests/test_clamp.py::test_inside - ModuleNotFoundError: No module named 'lib.clamp'\n" : `${String(PY_TESTS.length)} passed\n`, stderr: "" };
};

describe("pytest's JUnit form", () => {
  const base: Files = { "lib/__init__.py": "", "lib/orders.py": "def total(xs):\n    return sum(xs)\n", "tests/test_orders.py": "def test_old():\n    pass\n" };
  const change: Files = { "lib/clamp.py": "def clamp(value, low, high):\n    return min(max(value, low), high)\n", "lib/orders.py": `${base["lib/orders.py"]!}\n\ndef subtotal(xs):\n    return sum(xs)\n`, "tests/test_clamp.py": `${PY_TESTS.map((name) => `def ${name}():\n    pass\n`).join("\n")}` };
  // Kills: a chained exception, a rewritten assert, words in the printed source, or a cut message read as missing new code.
  const wanted = { test_inside: NEW_CODE, test_new_name: NEW_CODE, test_chained: FAILED, test_wrong_value: FAILED, test_words_in_source: FAILED, test_long: FAILED };
  it("each test by its own message, from Rovara's report and from the command's own", async () => {
    expect(reasons(await prove(base, change, [{ cwd: ".", executable: "pytest", args: ["tests/test_clamp.py"], timeoutSeconds: 60 }], pytestRun))).toEqual(wanted);
    expect(reasons(await prove(base, change, [{ cwd: ".", executable: "pytest", args: ["tests/test_clamp.py", "--junitxml=report.xml"], timeoutSeconds: 60 }], pytestRun, { ownReport: true }))).toEqual(wanted);
  }, 60_000);
});

// ---- review of #2334: a second failure whose class has no "Error" in its name
describe("a second failure beside the missing code", () => {
  const added = { words: new Set(["clamp"]), files: new Set(["clamp"]) };
  const only = (message: string): boolean => messageNamesOnlyNewCode(message, added, ASSERTION_FAILURE);
  const MISSING = "E   ModuleNotFoundError: No module named 'lib.clamp'";
  // Kills: only a header that says Error or Exception counted as another failure.
  it.each([
    ["a pytest chain that ends in Timeout", `${MISSING}\n\nDuring handling of the above exception, another exception occurred:\n\nE   requests.exceptions.Timeout: timed out`],
    ["a pytest chain that ends in a bare class", `${MISSING}\n\nDuring handling of the above exception, another exception occurred:\n\nE   _queue.Empty`],
    ["raise ... from", `${MISSING}\n\nThe above exception was the direct cause of the following exception:\n\nE   app.models.Order.DoesNotExist: no row`],
    ["an exception group", `E   ExceptionGroup: errors (2 sub-exceptions)\n${MISSING}`],
    ["a cause", "TypeError: clamp is not a function\n    at t.js:1:1\nCaused by: connect refused"],
    ["a cause as Node prints it", "TypeError: clamp is not a function\n    at t.js:1:1 {\n  [cause]: Timeout: refused"],
    ["another class", "TypeError: clamp is not a function\n    at t.js:1:1\nTimeout: the database did not answer"],
  ])("%s is not only missing new code", (_name, message) => { expect(only(message)).toBe(false); });
  it("the missing code alone still is", () => {
    expect(only(MISSING)).toBe(true);
    expect(only("TypeError: clamp is not a function\n    at t.js:1:1")).toBe(true);
  });
  // Kills: several failure messages of one JSON case joined and read as one whole failure.
  it("a JSON case with more than one failure message is not one whole failure", () => {
    const report = (failureMessages: string[]) => parseJsonReport(JSON.stringify({ testResults: [{ name: "/w/test/a.test.js", status: "failed", assertionResults: [{ fullName: "a", status: "failed", failureMessages }] }] }))?.tests[0]?.failureTextCut;
    expect(report(["TypeError: clamp is not a function", "connection refused"])).toBe(true);
    expect(report(["TypeError: clamp is not a function"])).toBeUndefined();
  });
});
