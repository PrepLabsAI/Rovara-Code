// DEEP CHECK 1227, group F2: a test runner that is not installed is its own class, read only from output that is the runner's own start-up error and nothing else. A real failure of the new code can never be taken for one.
import { describe, expect, it } from "vitest";
import type { ProjectCommand } from "../../packages/contracts/src/index.js";
import { missingRunnerNote, missingRunnerOf, tailOf } from "../../packages/worker/src/verification/runner-missing.js";

const run = (output: string, exitCode = 1) => ({ exitCode, output });
const cmd = (executable: string, ...args: string[]): ProjectCommand => ({ cwd: ".", executable, args, timeoutSeconds: 60 });

describe("what is a missing runner (the whole output is the runner's own start-up error)", () => {
  it("python -m pytest with no pytest (the cachetools shape)", () => {
    expect(missingRunnerOf(run("/work/.venv/bin/python: No module named pytest\n"), cmd("python", "-m", "pytest", "-q"))).toEqual({ runner: "pytest", line: "/work/.venv/bin/python: No module named pytest" });
    expect(missingRunnerOf(run("python3: No module named pytest"), cmd(".venv/bin/python", "-m", "pytest"))?.runner).toBe("pytest");
    expect(missingRunnerOf(run("\u001b[31m/x/python3.12: No module named tox\u001b[0m"), cmd("python", "-m", "tox"))?.runner).toBe("tox");
  });

  it("uv run pytest (two lines), poetry run pytest, a Node runner under node_modules, PHPUnit and a cargo subcommand", () => {
    expect(missingRunnerOf(run("error: Failed to spawn: `pytest`\n  Caused by: No such file or directory (os error 2)\n", 2), cmd("uv", "run", "pytest"))?.runner).toBe("pytest");
    expect(missingRunnerOf(run("Command not found: pytest\n"), cmd("poetry", "run", "pytest"))?.runner).toBe("pytest");
    const node = [
      "node:internal/modules/cjs/loader:1228", "  throw err;", "  ^", "", "Error: Cannot find module '/w/node_modules/mocha/bin/mocha'", "    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)",
      "    at Module._load (node:internal/modules/cjs/loader:1051:27) {", "  code: 'MODULE_NOT_FOUND',", "  requireStack: []", "}", "", "Node.js v20.11.1",
    ].join("\n");
    expect(missingRunnerOf(run(node), cmd("node", "node_modules/mocha/bin/mocha"))?.runner).toBe("mocha");
    expect(missingRunnerOf(run("Could not open input file: vendor/bin/phpunit\n"), cmd("php", "vendor/bin/phpunit"))?.runner).toBe("phpunit");
    expect(missingRunnerOf(run("error: no such command: `nextest`\n\n\tView all installed commands with `cargo --list`\n\tFind a package to install `nextest` with `cargo search cargo-nextest`\n", 101), cmd("cargo", "nextest", "run"))?.runner).toBe("nextest");
  });

  it("a real failure is never one: a test summary, an assertion, a traceback or any other line makes it a failure to read", () => {
    const missing = "/w/.venv/bin/python: No module named pytest";
    // Tests ran and one failed; the same words appear inside a test's own printed text.
    expect(missingRunnerOf(run(`${missing}\n=========== 1 failed, 2 passed in 0.12s ===========\n`), cmd("python", "-m", "pytest"))).toBeUndefined();
    expect(missingRunnerOf(run(`FAILED tests/test_x.py::test_a - AssertionError\n${missing}`), cmd("python", "-m", "pytest"))).toBeUndefined();
    expect(missingRunnerOf(run(`${missing}\nTraceback (most recent call last):\n  File "x.py", line 1\nValueError: boom`), cmd("python", "-m", "pytest"))).toBeUndefined();
    // The project's own missing module (quoted, a traceback, a test file the change was meant to write) is the change's failure.
    expect(missingRunnerOf(run("ModuleNotFoundError: No module named 'pytest'"), cmd("python", "-m", "pytest"))).toBeUndefined();
    expect(missingRunnerOf(run("/w/.venv/bin/python: No module named mylib.newmod"), cmd("python", "-m", "mylib.newmod"))).toBeUndefined();
    expect(missingRunnerOf(run("/w/.venv/bin/python: No module named tests.test_new"), cmd("python", "-m", "tests.test_new"))).toBeUndefined();
    expect(missingRunnerOf(run("ERROR: file or directory not found: tests/test_new.py"), cmd("pytest", "tests/test_new.py"))).toBeUndefined();
    // A Node project file that cannot be found is the project's, not a runner under node_modules.
    expect(missingRunnerOf(run("Error: Cannot find module './src/new-file.js'"), cmd("node", "test.js"))).toBeUndefined();
    // Node's trace beside an assertion is a failure.
    expect(missingRunnerOf(run("Error: Cannot find module '/w/node_modules/mocha/bin/mocha'\n    at x (y)\nAssertionError: expected 1 to be 2"), cmd("node", "node_modules/mocha/bin/mocha"))).toBeUndefined();
  });

  it("only a run that ended non-zero with the exit code the shell does not own is read, and the runner must be one of the command's own words", () => {
    const line = "/w/.venv/bin/python: No module named pytest";
    expect(missingRunnerOf(run(line, 0), cmd("python", "-m", "pytest"))).toBeUndefined();
    expect(missingRunnerOf({ exitCode: null, output: line }, cmd("python", "-m", "pytest"))).toBeUndefined();
    // 126 and 127 are the callers' older reading, not this one.
    expect(missingRunnerOf(run(line, 127), cmd("python", "-m", "pytest"))).toBeUndefined();
    expect(missingRunnerOf(run(line, 126), cmd("python", "-m", "pytest"))).toBeUndefined();
    // The command did not mean to start that runner.
    expect(missingRunnerOf(run(line), cmd("python", "-m", "tox"))).toBeUndefined();
    expect(missingRunnerOf(run(line), cmd("make", "test"))).toBeUndefined();
    // No command given: the closed reading alone (the old-code run reads it with its command; entries alone are never enough to name a runner for someone else).
    expect(missingRunnerOf(run(line))?.runner).toBe("pytest");
  });

  it("the filler of ANOTHER runner's start-up error is no filler here: a uv spawn error with a node 'at' line, or node's stack lines beside python's, is not a missing runner", () => {
    expect(missingRunnerOf(run("/w/.venv/bin/python: No module named pytest\nCaused by: No such file or directory (os error 2)\n"), cmd("python", "-m", "pytest"))).toBeUndefined();
    expect(missingRunnerOf(run("error: Failed to spawn: `pytest`\n  at Object.<anonymous> (/w/x.js:1:1)\n"), cmd("uv", "run", "pytest"))).toBeUndefined();
    expect(missingRunnerOf(run("Command not found: pytest\nCaused by: No such file or directory (os error 2)\n"), cmd("poetry", "run", "pytest"))).toBeUndefined();
    expect(missingRunnerOf(run("Could not open input file: vendor/bin/phpunit\nthrow err;\n"), cmd("php", "vendor/bin/phpunit"))).toBeUndefined();
    // The runner's own filler is still allowed with its own naming line.
    expect(missingRunnerOf(run("error: Failed to spawn: `pytest`\n  Caused by: No such file or directory (os error 2)\n", 2), cmd("uv", "run", "pytest"))?.runner).toBe("pytest");
  });

  it("a project's own console script, an unknown module and an over-long or empty output are never a runner", () => {
    expect(missingRunnerOf(run("error: Failed to spawn: `mytool`\n  Caused by: No such file or directory (os error 2)"), cmd("uv", "run", "mytool"))).toBeUndefined();
    expect(missingRunnerOf(run("/w/python: No module named flask"), cmd("python", "-m", "flask"))).toBeUndefined();
    expect(missingRunnerOf(run(""), cmd("pytest"))).toBeUndefined();
    expect(missingRunnerOf(run(Array.from({ length: 40 }, () => "/w/python: No module named pytest").join("\n")), cmd("python", "-m", "pytest"))).toBeUndefined();
  });

  it("a very long line does not make the reading slow (every pattern is linear in a bounded line)", () => {
    const started = Date.now();
    expect(missingRunnerOf(run(`${"/a".repeat(200_000)}python: No module named pytest`), cmd("python", "-m", "pytest"))).toBeUndefined();
    expect(missingRunnerOf(run(`Error: Cannot find module '${"x/".repeat(200_000)}node_modules/mocha'`), cmd("mocha"))).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("the words and the kept tail", () => {
  const SECRET = `ghp_${"a1B2c3D4e5".repeat(4)}`;
  it("name the runner and what Rovara installs, keep a redacted tail, and stay inside the proof note's limit", () => {
    const note = missingRunnerNote({ label: "pytest -q", runner: "pytest", output: `token ${SECRET}\n/w/.venv/bin/python: No module named pytest\n` });
    expect(note).toContain('The check "pytest -q" ran no test on the clean copy: its test runner pytest is not installed there');
    expect(note).toContain("never guesses one");
    expect(note).toContain("No module named pytest");
    expect(note).not.toContain(SECRET);
    expect(note.length).toBeLessThanOrEqual(600);
    const longest = missingRunnerNote({ label: "x".repeat(500), runner: "pytest", output: "y".repeat(5_000), installNote: "z".repeat(900) });
    expect(longest.length).toBeLessThanOrEqual(600);
  });

  it("the tail is cut after redaction and keeps the end", () => {
    expect(tailOf(`${SECRET} ${"a ".repeat(200)}END`, 20)).toMatch(/END$/u);
    expect(tailOf(`${SECRET} ${"a ".repeat(200)}END`, 20).length).toBeLessThanOrEqual(20);
    expect(tailOf(`start ${SECRET}`, 400)).not.toContain(SECRET);
  });

  it("the scratch folder of the checkout is named <workspace>, never printed (before the redaction and the cut)", () => {
    const tail = tailOf("/private/var/folders/ab/xyz/ws-1/.venv/bin/python: No module named pytest", 120);
    expect(tail).toBe("<workspace>/.venv/bin/python: No module named pytest");
    expect(tailOf("Error: Cannot find module '/tmp/ws/node_modules/mocha/bin/mocha'", 120)).toBe("Error: Cannot find module '<workspace>/node_modules/mocha/bin/mocha'");
    expect(tailOf("note: no folder here", 40)).toBe("note: no folder here");
    expect(missingRunnerNote({ label: "pytest", runner: "pytest", output: "/a/b/c/.venv/bin/python: No module named pytest" })).not.toContain("/a/b/c");
  });

  it("the install reason rides in the note, and is cut to its share", () => {
    const note = missingRunnerNote({ label: "pytest -q", runner: "pytest", output: "python: No module named pytest", installNote: "Not installed: pytest-mock: error: No solution found." });
    expect(note).toContain("Not installed: pytest-mock: error: No solution found.");
    expect(missingRunnerNote({ label: "x", runner: "pytest", output: "o", installNote: "q".repeat(400) })).not.toContain("q".repeat(151));
    expect(missingRunnerNote({ label: "x", runner: "pytest", output: "o" })).not.toContain("Not installed");
  });
});

