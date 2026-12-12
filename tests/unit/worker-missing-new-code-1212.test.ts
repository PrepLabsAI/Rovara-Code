// Beta 1212: a task that adds a plain new function and its test was never Proven, because the new test's failure on the original code ("slugify is not a function") was no assertion. It proves the change when what it cannot find is
// code THE CHANGE ADDED, and only then. Real runner output for each language; the negatives are the failures that are some other cause (a missing package, a file that does not parse, a name nobody added).
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectCommand } from "../../packages/contracts/src/index.js";
import { absentOnBase, addedCodeOf, namesOnlyNewCode } from "../../packages/worker/src/verification/missing-new-code.js";
import { failureVerdict, runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { git, passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const exec = promisify(execFile);

const diff = (path: string, added: string[], created = false) => [
  `diff --git a/${path} b/${path}`, created ? "new file mode 100644" : `index 1111111..2222222 100644`, created ? "--- /dev/null" : `--- a/${path}`, `+++ b/${path}`, "@@ -0,0 +1 @@", ...added.map((line) => `+${line}`),
].join("\n");

describe("what the change adds", () => {
  it("is the words of the lines it adds to code, and the name of a code file it creates", () => {
    const added = addedCodeOf([diff("src/index.js", ["function slugify(text) {", "module.exports = { greet, slugify };"]), diff("app/mathx.py", ["def clamp(value, low, high):"], false), diff("app/slug.py", ["x = 1"], true)].join("\n"));
    expect(added.words).toContain("slugify");
    expect(added.words).toContain("clamp");
    expect(added.files).toEqual(new Set(["slug"]));
  });

  it("ignores test files, lock files and data files: their words are not code the change wrote", () => {
    const added = addedCodeOf([diff("test/index.test.js", ["function inTest() {}"]), diff("package-lock.json", ['"slugify": "1.0.0"']), diff("README.md", ["slugify docs"]), diff("tests/helpers.py", ["def helper():"], true)].join("\n"));
    expect(added.words.size + added.files.size).toBe(0);
  });
});

const ADDED = { words: new Set(["slugify", "clamp", "parseDuration"]), files: new Set(["durations"]) };

describe("a failure that names only code the change added", () => {
  const node = `TAP version 13
# Subtest: slugify lowercases
not ok 2 - slugify lowercases
  ---
  failureType: 'testCodeFailure'
  error: 'slugify is not a function'
  code: 'ERR_TEST_FAILURE'
  name: 'TypeError'
  stack: |-
    TestContext.<anonymous> (/work/test/index.test.js:6:49)
  ...
# fail 1
`;
  it.each([
    ["Node's test runner (TAP, the TypeError is not on the message line: the real shape of fx-node-small)", node],
    ["Vitest or Jest: TypeError", "FAIL test/index.test.js > slugify\nTypeError: slugify is not a function\n ❯ test/index.test.js:6:5"],
    ["a compiled import, `(0 , _index.slugify)`", "TypeError: (0 , _index.slugify) is not a function"],
    ["Node ESM: the module has no such export", "SyntaxError: The requested module '../src/index.js' does not provide an export named 'slugify'"],
    ["Jest: the file the change created", "Test suite failed to run\n\n  Cannot find module '../src/durations' from 'test/durations.test.js'"],
    ["Vitest: the file the change created", 'Error: Failed to resolve import "../src/durations.js" from "test/durations.test.js". Does the file exist?'],
    ["Python unittest: AttributeError on the module (the real shape of fx-py-small)", "ERROR: test_clamp (__main__.MathxTests.test_clamp)\nTraceback (most recent call last):\nAttributeError: module 'mathx' has no attribute 'clamp'\n\nFAILED (errors=1)"],
    ["pytest: the import in the test module", "ImportError while importing test module '/w/tests/test_mathx.py'.\nE   ImportError: cannot import name 'clamp' from 'mathx' (/w/mathx.py)\nERROR tests/test_mathx.py\n!!! Interrupted: 1 error during collection !!!"],
    ["Python: a module the change created", "E   ModuleNotFoundError: No module named 'app.durations'"],
    ["Python NameError", "NameError: name 'clamp' is not defined"],
    ["Go: a function the change added", "# example.com/pkg [example.com/pkg.test]\n./slug_test.go:9:9: undefined: slugify\nFAIL\texample.com/pkg [build failed]"],
  ])("%s proves the change", (_name, output) => {
    expect(namesOnlyNewCode(output, ADDED)).toBe(true);
    expect(failureVerdict(output, ADDED)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  it("is not told apart without knowing what the change added: the older reading stands (a load failure that proves nothing)", () => {
    expect(failureVerdict(node)).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
  });
});

describe("a failure with some other cause proves nothing", () => {
  it.each([
    ["a package that is not installed", "Error: Cannot find module 'lodash'"],
    ["a Python package that is not installed", "ModuleNotFoundError: No module named 'requests'"],
    ["a name nobody added", "TypeError: helperThatDoesNotExist is not a function"],
    ["a name the change added AND one it did not", "TypeError: slugify is not a function\nTypeError: ghost is not a function"],
    ["a syntax error in a file, beside the missing name", "SyntaxError: Unexpected token '}'\nTypeError: slugify is not a function"],
    ["a Python syntax error in another file", "  File \"/w/app/other.py\", line 3\n    def (:\nSyntaxError: invalid syntax\nAttributeError: module 'mathx' has no attribute 'clamp'"],
    ["a TypeScript error that names no missing thing", "test/a.test.ts(3,5): error TS2339: Property 'x' does not exist on type 'Y'.\nTypeError: slugify is not a function"],
    ["a Go compile error that is not a missing name", "./slug_test.go:9:9: cannot use 1 (untyped int constant) as string value\n./slug_test.go:10:2: undefined: slugify"],
    ["a failure that names nothing missing (a crash, a port in use)", "Error: listen EADDRINUSE: address already in use :::3000"],
    ["Node ESM: a package missing beside the new name", "TypeError: slugify is not a function\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad' imported from /w/test/a.test.js"],
  ])("%s", (_name, output) => {
    expect(namesOnlyNewCode(output, ADDED)).toBe(false);
    expect(failureVerdict(output, ADDED).reason).not.toBe("new_code_missing_on_old");
  });

  // Review 2087: "added code" is every word on an added line, so the word alone must never make a failure the change's. Each case below read as proving before the review.
  const WORDY = { words: new Set(["client", "requests", "json", "resp", "map", "list", "x", "undefined"]), files: new Set<string>() };
  it.each([
    ["a module whose name is only a word on an added line (`client.send()`), missing on the original code for another reason", "Error: Cannot find module './generated/client' from 'test/a.test.js'"],
    ["a third-party package the change imports (`import requests`), not installed where the original code ran", "ModuleNotFoundError: No module named 'requests'"],
    ["a None value, not missing code (`resp.json()` on a None)", "AttributeError: 'NoneType' object has no attribute 'json'"],
    ["an undefined value called", "TypeError: undefined is not a function"],
  ])("%s proves nothing", (_name, output) => {
    expect(namesOnlyNewCode(output, WORDY)).toBe(false);
    expect(failureVerdict(output, WORDY).reason).not.toBe("new_code_missing_on_old");
  });

  it("a check run that reads no failure of its own proves nothing", () => {
    expect(namesOnlyNewCode("", ADDED)).toBe(false);
  });
});

// The whole path on a real repository with the real runner (Node's own test runner, the shape of the fx-node-small task): the start commit, the candidate, the run on the original code, the output read.
describe("a real node --test run on the original code", () => {
  const cleanup: string[] = [];
  afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
  const COMMAND: ProjectCommand = { cwd: ".", executable: "node", args: ["--test", "test/index.test.js"], timeoutSeconds: 60 };
  const TEST = (imports: string, body: string) => `const assert = require("node:assert/strict");\nconst { test } = require("node:test");\n${imports}\ntest("greet", () => { assert.equal(greet("A"), "Hello, A!"); });\n${body}`;
  const GREET = 'function greet(n) { return `Hello, ${n}!`; }\n';

  async function proofOf(candidate: { source: string; test: string }) {
    const made = await repositoryWithCandidate({ "src/index.js": `${GREET}module.exports = { greet };\n`, "test/index.test.js": TEST('const { greet } = require("../src");', "") }, { "src/index.js": candidate.source, "test/index.test.js": candidate.test });
    cleanup.push(made.directory);
    const runners = {
      async runProjectCommand(command: ProjectCommand) {
        try { const done = await exec(command.executable, command.args, { cwd: made.directory, encoding: "utf8" }); return { exitCode: 0, timedOut: false, stdout: done.stdout, stderr: done.stderr }; }
        catch (error) { const failed = error as { code?: number; stdout?: string; stderr?: string }; return { exitCode: failed.code ?? 1, timedOut: false, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" }; }
      },
      async runAgentCommand(): Promise<never> { throw new Error("no agent commands in a project-check proof"); },
    };
    return runTestProof({
      plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "node --test")], runners,
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
      candidateDigest: "d".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000,
    });
  }

  it("a new function and its test: the test fails on the original code only because the function is not there, which proves the change", async () => {
    const proof = await proofOf({
      source: `${GREET}function slugify(text) { return String(text).toLowerCase(); }\nmodule.exports = { greet, slugify };\n`,
      test: TEST('const { greet, slugify } = require("../src");', 'test("slugify", () => { assert.equal(slugify("Hi"), "hi"); });\n'),
    });
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "proves_change", reason: "new_code_missing_on_old" })]);
  });

  // Review 2087: a word on an added line that the original code already had (`map`) is not new code: the original code is missing it for another reason (here: a value that is not an array), never because of the change.
  it("a missing name the original code already had is not new code, even on a line the change adds", async () => {
    const made = await repositoryWithCandidate({ "src/a.js": "const map = 1;\nmodule.exports = { map };\n" }, { "src/a.js": "const map = 1;\nconst twice = (list) => list.map((x) => x * 2);\nmodule.exports = { map, twice };\n" });
    cleanup.push(made.directory);
    const repository = { directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha };
    const added = addedCodeOf(git(made.directory, "diff-tree", "-r", "-p", "-U0", "--no-renames", `${made.startCommit}^{tree}`, made.candidateTreeSha));
    expect(added.words).toContain("map");
    const output = "TypeError: items.map is not a function";
    const narrowed = await absentOnBase(added, [output], [repository]);
    expect(narrowed?.words.has("map")).toBe(false);
    expect(narrowed?.words.has("twice")).toBe(true);
    expect(failureVerdict(output, narrowed)).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
    expect(failureVerdict("TypeError: twice is not a function", await absentOnBase(added, ["TypeError: twice is not a function"], [repository]))).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  it("a new test that needs a package that is not installed is a load failure: some other cause proves nothing", async () => {
    const proof = await proofOf({
      source: `${GREET}module.exports = { greet, extra: 1 };\n`,
      test: TEST('const { greet } = require("../src");\nconst missing = require("a-package-nobody-installed");', 'test("uses it", () => { missing(); });\n'),
    });
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" })]);
  });
});
