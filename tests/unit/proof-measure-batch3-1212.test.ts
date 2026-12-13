// Batch PROOF3 (beta matrix trial 2): three ways the proof measured wrongly, each from the real output shape of the trial's records.
//   1. A test command with a virtual-environment path, `python -m unittest` or an `env A=B` prefix was never read as a test, so the changed test was never run on the original code (W3, R2).
//   2. A check that fails on the unchanged code only because its runner or build cannot start was read as "already failing", and every requirement was marked failed (R4, L2).
//   3. A new test whose lookup finds nothing on the original code (W6: `Cannot read properties of undefined (reading 'textContent')`) is read as new code only under the narrow rule of `queriedByNewTest`.
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { isTestRunnerCommand, workflowCheckResultCleared, type CheckEntry, type ProjectCommand } from "../../packages/contracts/src/index.js";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { runnerBrokenReason } from "../../packages/broker/src/core/build-step/couldnt-run.js";
import { queriedByNewTest } from "../../packages/worker/src/verification/missing-new-code.js";
import { failureVerdict, runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const exec = promisify(execFile);

describe("which commands read as a test runner", () => {
  it.each([
    ["a virtual environment's pytest (W3, trial 1)", ["./.venv/bin/pytest", "-q", "tests/test_durations.py"]],
    ["a virtual environment's python with -m pytest", [".venv/bin/python", "-m", "pytest", "-q"]],
    ["python -m unittest with a dotted module (W3, trial 2)", ["python3", "-m", "unittest", "tests.test_durations"]],
    ["an env prefix and PYTHONPATH (R2)", ["env", "PYTHONPATH=src", "python3", "-m", "unittest", "tests.test_rr", "-v"]],
    ["a bare NAME=value prefix", ["PYTHONPATH=src", "pytest", "-q"]],
    ["an absolute interpreter with a version", ["/usr/bin/python3.11", "-m", "unittest", "discover", "-s", "tests", "-t", "."]],
    ["timeout before the runner", ["timeout", "60", "pytest"]],
    ["a runner in node_modules", ["./node_modules/.bin/vitest", "run"]],
    ["the existing heads, unchanged", ["npm", "test"]],
  ])("%s", (_name, words) => {
    expect(isTestRunnerCommand(words)).toBe(true);
  });

  it.each([
    ["an unknown command", ["./scripts/run-everything.sh", "tests/test_durations.py"]],
    ["a program that only has a runner's name inside it", ["my-pytest-wrapper", "-q"]],
    ["echo of a runner", ["echo", "pytest"]],
    ["python running a script", ["python3", "tools/gen.py"]],
    ["python -m of something else", ["python3", "-m", "pip", "install", "pytest"]],
    ["env with nothing after it", ["env", "PYTHONPATH=src"]],
    ["nothing", []],
  ])("%s is not one", (_name, words) => {
    expect(isTestRunnerCommand(words)).toBe(false);
  });
});

describe("a changed test is run on the original code for these commands (W3, R2)", () => {
  const run = (command: ProjectCommand, changed: Record<string, string>) => async () => {
    const made = await repositoryWithCandidate({ "app/durations.py": "X = 1\n", "tests/test_durations.py": "# start\n" }, { "app/durations.py": "X = 2\n", ...changed });
    const runners = {
      async runProjectCommand() { return { exitCode: 1, timedOut: false, stdout: "AssertionError: 0 != 5400\nFAILED (failures=1)", stderr: "" }; },
      async runAgentCommand(): Promise<never> { throw new Error("none"); },
    };
    const proof = await runTestProof({
      plan: { source: "project", readiness: [command], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "check")], runners,
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
      candidateDigest: "d".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000,
    });
    await rm(made.directory, { recursive: true, force: true });
    return proof;
  };
  const changedTest = { "tests/test_durations.py": "import unittest\n" };
  const cwd = ".";
  const shell = (line: string): ProjectCommand => ({ cwd, executable: "bash", args: ["-e", "-o", "pipefail", "-c", line], timeoutSeconds: 60 });

  it.each([
    ["W3 trial 1: ./.venv/bin/pytest", { cwd, executable: "./.venv/bin/pytest", args: ["-q", "tests/test_durations.py"], timeoutSeconds: 60 }],
    ["W3 trial 2: python3 -m unittest tests.test_durations", { cwd, executable: "python3", args: ["-m", "unittest", "tests.test_durations"], timeoutSeconds: 60 }],
    ["R2: env PYTHONPATH=src python3 -m unittest tests.test_rr -v", { cwd, executable: "env", args: ["PYTHONPATH=src", "python3", "-m", "unittest", "tests.test_durations", "-v"], timeoutSeconds: 60 }],
    ["a shell line with a NAME=value prefix", shell("PYTHONPATH=src python3 -m unittest discover -s tests")],
    ["a coverage wrapper that names the dotted module", { cwd, executable: "python3", args: ["-m", "coverage", "run", "-m", "tests.test_durations"], timeoutSeconds: 60 }],
  ])("%s is compared with the original code", async (_name, command) => {
    const proof = await run(command, changedTest)();
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "proves_change", reason: "assertion_failed_on_old" })]);
    expect(proof.status).toBe("checked");
  });

  it("an unknown command is still not a test", async () => {
    const proof = await run({ cwd, executable: "./scripts/check.sh", args: ["all"], timeoutSeconds: 60 }, changedTest)();
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "not_applicable", reason: "not_a_test_check" })]);
  });

  it("a dotted module that is not a changed test is not a test either", async () => {
    const proof = await run({ cwd, executable: "python3", args: ["-m", "app.durations"], timeoutSeconds: 60 }, changedTest)();
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "not_applicable", reason: "not_a_test_check" })]);
  });
});

describe("a real python -m unittest run with an env prefix, on the original code (R2)", () => {
  const cleanup: string[] = [];
  afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
  it("the new test fails there only because the new function is missing: the change is proven", async () => {
    const made = await repositoryWithCandidate(
      { "src/rr.py": "def pick(items):\n    return items[0]\n", "tests/__init__.py": "", "tests/test_rr.py": "import unittest\nfrom rr import pick\n\nclass T(unittest.TestCase):\n    def test_pick(self):\n        self.assertEqual(pick([1]), 1)\n" },
      { "src/rr.py": "def pick(items):\n    return items[0]\n\ndef pick_last(items):\n    return items[-1]\n", "tests/test_rr.py": "import unittest\nfrom rr import pick, pick_last\n\nclass T(unittest.TestCase):\n    def test_pick(self):\n        self.assertEqual(pick([1]), 1)\n    def test_pick_last(self):\n        self.assertEqual(pick_last([1, 2]), 2)\n" },
    );
    cleanup.push(made.directory);
    const command: ProjectCommand = { cwd: ".", executable: "env", args: ["PYTHONPATH=src", "python3", "-m", "unittest", "tests.test_rr", "-v"], timeoutSeconds: 60 };
    const runners = {
      async runProjectCommand(c: ProjectCommand) {
        try { const done = await exec(c.executable, c.args, { cwd: made.directory, encoding: "utf8" }); return { exitCode: 0, timedOut: false, stdout: done.stdout, stderr: done.stderr }; }
        catch (error) { const failed = error as { code?: number; stdout?: string; stderr?: string }; return { exitCode: failed.code ?? 1, timedOut: false, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" }; }
      },
      async runAgentCommand(): Promise<never> { throw new Error("none"); },
    };
    const proof = await runTestProof({
      plan: { source: "project", readiness: [command], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "check")], runners,
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
      candidateDigest: "d".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000,
    });
    expect(proof.status).toBe("checked");
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "proves_change", reason: "new_code_missing_on_old" })]);
  });
});

// ---- 2. Could not run, not already failing ----

const entry = (patch: Partial<CheckEntry>): CheckEntry => ({ id: "readiness:0", label: "Tests", source: "project", before: "failed", after: "failed", class: "already_failing", output: "", durationMs: 1, exitCode: 1, ...patch });
const selected = [{ id: "unit", command: { executable: "python3", args: ["-m", "pytest", "tests/test_ttl.py"], cwd: "." } }];
const GRADLE = "Starting a Gradle Daemon, 1 incompatible and 4 stopped Daemons could not be reused, use --status for details\n\n\nFAILURE: Build failed with an exception.\n\n* Where:\nBuild file '/mnt/workspace/repo/fx-java-small/build.gradle' line: 6\n\n* What went wrong:\nA problem occurred evaluating root project 'javasmall'.\n> Could not set unknown property 'sourceCompatibility' for root project 'javasmall' of type org.gradle.api.Project.\n\n* Try:\n> Run with --stacktrace option to get the stack trace.\n\nBUILD FAILED in 9s\n";

describe("a check whose runner or build cannot start, on the unchanged code too (R4, L2)", () => {
  it.each([
    ["R4: python3 has no pytest", "/usr/bin/python3: No module named pytest\n", "its test runner or build fails on the unchanged code too"],
    ["L2: Gradle cannot evaluate the build file", GRADLE, "its test runner or build fails on the unchanged code too"],
    ["a program that is not installed, exit 1 through a pipe", "bash: line 1: vitest: command not found\n", "vitest isn't installed"],
    ["a project with no test script", 'npm ERR! Missing script: "test"\n', "its test runner or build fails on the unchanged code too"],
  ])("%s could not run: broken, with a plain reason, never already failing", (_name, output, reason) => {
    const [result] = verificationResultsOf(selected, [entry({ output })]);
    expect(result).toMatchObject({ status: "FAILED", broken: true, reason });
    expect(result).not.toHaveProperty("alreadyFailing");
    expect(result).not.toHaveProperty("outputTail");
    expect(workflowCheckResultCleared(result!)).toBe(true);
  });

  it("stays broken for a check the plan proposed and expected to fail (the excuse is not what clears it)", () => {
    const [result] = verificationResultsOf(selected, [entry({ output: "/usr/bin/python3: No module named pytest\n" })], new Set(["unit"]));
    expect(result).toMatchObject({ status: "FAILED", broken: true });
    expect(workflowCheckResultCleared(result!)).toBe(true);
  });

  it.each([
    ["a real assertion failure", "FAILED tests/test_ttl.py::test_expire - AssertionError: 3 != 4\n2 failed, 7 passed in 0.03s\n"],
    ["a test that imports a missing module (quoted, inside the code)", "E   ModuleNotFoundError: No module named 'cachetools.ttl2'\nERROR tests/test_ttl.py\n1 error in 0.1s\n"],
    ["tests that ran and failed, whatever else the output says", "Ran 5 tests in 0.1s\n\nFAILED (failures=1)\n/usr/bin/python3: No module named pytest\n"],
    ["a failure that says nothing about the runner", "boom\n"],
  ])("%s keeps its reading as already failing", (_name, output) => {
    expect(runnerBrokenReason(output)).toBeUndefined();
    const [result] = verificationResultsOf(selected, [entry({ output })]);
    expect(result).toMatchObject({ status: "FAILED", alreadyFailing: true });
    expect(result).not.toHaveProperty("broken");
  });

  it("only a check that failed on the unchanged code too: a broken runner after the change alone is the change's", () => {
    const [result] = verificationResultsOf(selected, [entry({ before: "passed", class: "regression", output: "/usr/bin/python3: No module named pytest\n" })]);
    expect(result).not.toHaveProperty("broken");
    expect(workflowCheckResultCleared(result!)).toBe(false);
    const [unmeasured] = verificationResultsOf(selected, [entry({ before: "unknown", class: "failing_no_before", output: "/usr/bin/python3: No module named pytest\n" })]);
    expect(unmeasured).not.toHaveProperty("broken");
  });
});

// ---- 3. W6: a lookup that finds nothing ----

const BADGE_TEST = [
  'const assert = require("node:assert/strict");',
  'const { test } = require("node:test");',
  'const { render } = require("../src");',
  'test("shows a badge", () => {',
  '  const found = render({ status: "shipped" }).find("status-badge");',
  '  assert.equal(found.textContent, "Shipped");',
  "});",
].join("\n");
const TESTS = new Map([["test/badge.test.js", BADGE_TEST]]);
const NEW = { words: new Set(["badge", "status", "Shipped"]), files: new Set<string>() };
const TAP = (frame: string, message = "Cannot read properties of undefined (reading 'textContent')") => `TAP version 13
# Subtest: shows a badge
not ok 1 - shows a badge
  ---
  duration_ms: 0.8
  type: 'test'
  failureType: 'testCodeFailure'
  error: "${message}"
  code: 'ERR_TEST_FAILURE'
  name: 'TypeError'
  stack: |-
    ${frame}
    Test.runInAsyncScope (node:async_hooks:211:14)
  ...
# fail 1
`;
const FRAME = "TestContext.<anonymous> (/mnt/workspace/repo/fx-orders-ui/test/badge.test.js:6:24)";

describe("a lookup that finds nothing: the narrow rule (W6)", () => {
  it("reads the words of the lookup on and just above the failing line, only for an error thrown from a changed test", () => {
    expect(queriedByNewTest(TAP(FRAME), TESTS)).toEqual(expect.arrayContaining(["status", "badge", "Shipped"]));
    expect(queriedByNewTest(`FAIL test/badge.test.js > shows a badge\nTypeError: Cannot read properties of undefined (reading 'textContent')\n ❯ test/badge.test.js:6:24\n`, TESTS)).toEqual(expect.arrayContaining(["badge"]));
    expect(queriedByNewTest(`✖ shows a badge (0.8ms)\n  TypeError: Cannot read properties of undefined (reading 'textContent')\n      at TestContext.<anonymous> (file:///w/test/badge.test.js:6:24)\n`, TESTS)).toEqual(expect.arrayContaining(["badge"]));
  });

  it("proves the change when the lookup uses a word the change added", () => {
    const queried = queriedByNewTest(TAP(FRAME), TESTS)!;
    expect(failureVerdict(TAP(FRAME), NEW, queried)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  it("without the lookup words, the failure stays unrecognized (the conservative reading)", () => {
    expect(failureVerdict(TAP(FRAME), NEW)).toEqual({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
  });

  it("proves nothing when no word of the lookup is something the change added", () => {
    const queried = queriedByNewTest(TAP(FRAME), TESTS)!;
    expect(failureVerdict(TAP(FRAME), { words: new Set(["unrelated"]), files: new Set() }, queried).verdict).toBe("could_not_run_on_old");
  });

  it.each([
    ["thrown from the code under test, not the test's own frame", TAP("render (/mnt/workspace/repo/fx-orders-ui/src/index.js:3:9)")],
    ["thrown from a test file the change did not touch", TAP("TestContext.<anonymous> (/mnt/workspace/repo/fx-orders-ui/test/other.test.js:6:24)")],
    ["no stack frame at all", TAP("(no frame)")],
    ["another failing test fails some other way", `${TAP(FRAME)}\nnot ok 2 - other\n  error: 'Expected values to be strictly equal'\n  name: 'AssertionError'\n`],
    ["another test fails with a different TypeError", `${TAP(FRAME)}\nnot ok 2 - other\n  error: "x is not a function"\n  name: 'TypeError'\n  stack: |-\n    TypeError: x is not a function\n`],
    ["a syntax error beside it", `SyntaxError: Unexpected token '}'\n${TAP(FRAME)}`],
    ["no such error at all", "# pass 1\n# fail 0\n"],
  ])("%s keeps the conservative reading", (_name, output) => {
    expect(queriedByNewTest(output, TESTS)).toBeUndefined();
    expect(failureVerdict(output, NEW).reason).not.toBe("new_code_missing_on_old");
  });
});

// The whole path with the real runner: the base has no `status-badge` anywhere, the change adds it, and the test's lookup finds nothing there.
describe("a real node --test run: a new test whose lookup finds nothing on the original code (W6)", () => {
  const cleanup: string[] = [];
  afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
  const BASE_SRC = 'function render(order) { return { cells: [order.status], find: () => undefined }; }\nmodule.exports = { render };\n';
  const NEW_SRC = 'function render(order) {\n  const parts = { "status-badge": { textContent: "Shipped" } };\n  return { cells: [order.status], find: (name) => parts[name] };\n}\nmodule.exports = { render };\n';
  const command: ProjectCommand = { cwd: ".", executable: "node", args: ["--test", "test/badge.test.js"], timeoutSeconds: 60 };

  async function proofOf(candidateSource: string, baseSource = BASE_SRC) {
    const made = await repositoryWithCandidate({ "src/index.js": baseSource, "test/other.test.js": "// nothing\n" }, { "src/index.js": candidateSource, "test/badge.test.js": BADGE_TEST });
    cleanup.push(made.directory);
    const runners = {
      async runProjectCommand(c: ProjectCommand) {
        try { const done = await exec(c.executable, c.args, { cwd: made.directory, encoding: "utf8" }); return { exitCode: 0, timedOut: false, stdout: done.stdout, stderr: done.stderr }; }
        catch (error) { const failed = error as { code?: number; stdout?: string; stderr?: string }; return { exitCode: failed.code ?? 1, timedOut: false, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" }; }
      },
      async runAgentCommand(): Promise<never> { throw new Error("none"); },
    };
    return runTestProof({
      plan: { source: "project", readiness: [command], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "node --test")], runners,
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
      candidateDigest: "d".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000,
    });
  }

  it("the lookup is for a name the change adds: proven", async () => {
    const proof = await proofOf(NEW_SRC);
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "proves_change", reason: "new_code_missing_on_old" })]);
  });

  it("the original code already had every word the lookup uses: it fails for another reason, nothing is proven", async () => {
    const proof = await proofOf(NEW_SRC, `${BASE_SRC}// status-badge and Shipped were here before\n`);
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" })]);
  });

  it("the change adds nothing the lookup uses: nothing is proven", async () => {
    const proof = await proofOf(`${BASE_SRC}// unrelated\n`);
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" })]);
  });
});
