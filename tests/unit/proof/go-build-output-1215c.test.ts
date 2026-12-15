// Beta E2E 1215c (Code 0925c3ed6, with #2216): Go cells L1 (fx-go-small#7, 0 of 6) and X9 (fx-go-newer#8, 0 of 3) still read "On the unchanged code the test could not load"; the beta test-proof.json had
// `go test ./sliceutil/chunk_test.go ./sliceutil/sliceutil.go` and `go test ./wordutil/wordutil.go ./wordutil/uniquewords_test.go` as `load_failure_on_old`. Cause: Rovara adds `-json` to `go test`, and since Go 1.24 the compiler's
// messages come as `build-output` events, not `output` ones. `goEventsAsText` kept only `output`, so the check's text on the old code was just `FAIL\tcommand-line-arguments [build failed]`: the `undefined: Chunk` lines were gone,
// nothing named the missing code, and `[build failed]` read as a load failure. #2216's test used `go test`'s plain text, which the worker never sees.
// The JSON below is what `go test -json` printed for the PRs' own files on the fixtures' `matrix-base` (B: the old code with the new test file laid over it; C: the same command on the old code, which has no such file).
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decideCheck, decideTest, needsControl, type CheckFacts, type SideRun, type SideTests } from "../../../packages/worker/src/verification/fails-without-change.js";
import { addedCodeOf, namesOnlyNewCode } from "../../../packages/worker/src/verification/missing-new-code.js";
import { goEventsAsText } from "../../../packages/worker/src/verification/runner-report-readers.js";
import { runWithReport, type RunOutput } from "../../../packages/worker/src/verification/runner-reports.js";
import { failureVerdict } from "../../../packages/worker/src/verification/test-proof.js";

const L1_PKG = "command-line-arguments [command-line-arguments.test]";
const buildOutput = (pkg: string, lines: readonly string[]) => lines.map((line) => JSON.stringify({ ImportPath: pkg, Action: "build-output", Output: `${line}\n` }));
const buildFailed = (importPath: string, pkg: string) => [
  JSON.stringify({ ImportPath: importPath, Action: "build-fail" }),
  JSON.stringify({ Time: "2026-12-15T20:13:36.858338Z", Action: "start", Package: pkg }),
  JSON.stringify({ Time: "2026-12-15T20:13:36.858426Z", Action: "output", Package: pkg, Output: `FAIL\t${pkg} [build failed]\n` }),
  JSON.stringify({ Time: "2026-12-15T20:13:36.858437Z", Action: "fail", Package: pkg, Elapsed: 0, FailedBuild: importPath }),
];
const events = (pkg: string, importPath: string, lines: readonly string[]) => [...buildOutput(importPath, [`# ${importPath}`, ...lines]), ...buildFailed(importPath, pkg)].join("\n") + "\n";

// L1 B: `go test -json ./sliceutil/chunk_test.go ./sliceutil/sliceutil.go` (exit 1).
const L1_B_JSON = events("command-line-arguments", L1_PKG, [9, 21, 32, 39, 47].map((line, at) => `sliceutil/chunk_test.go:${line}:${[14, 15, 14, 13, 14][at]}: undefined: Chunk`));
// X9 B, check 0: `go test -json ./wordutil/wordutil.go ./wordutil/uniquewords_test.go` (exit 1); check 1, `go test -json -run TestReverse|TestCountWords ./wordutil/`, names the package path instead.
const X9_LINES = ["wordutil/uniquewords_test.go:9:9: undefined: UniqueWords", "wordutil/uniquewords_test.go:18:10: undefined: UniqueWords"];
const X9_B0_JSON = events("command-line-arguments", L1_PKG, X9_LINES);
const X9_B1_JSON = events("example.com/fxgonewer/wordutil", "example.com/fxgonewer/wordutil [example.com/fxgonewer/wordutil.test]", X9_LINES);
// C for both file-list checks: the old code has no such test file. Go prints this as plain text (no event), exit 1, and runs nothing.
const C_NO_FILE = "stat ./sliceutil/chunk_test.go: no such file or directory\n";

// The PRs' own non-test lines.
const diff = (path: string, added: string[]) => [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`, "@@ -1,0 +1 @@", ...added.map((line) => `+${line}`)].join("\n");
const L1_ADDED = addedCodeOf(diff("sliceutil/sliceutil.go", ["import \"fmt\"", "// Chunk splits items into consecutive groups of at most size items.", "func Chunk[T any](items []T, size int) ([][]T, error) {", "\tout := make([][]T, 0, (len(items)+size-1)/size)"]));
const X9_ADDED = addedCodeOf(diff("wordutil/wordutil.go", ["// UniqueWords returns the distinct words of a text in the order they first appear.", "func UniqueWords(text string) []string {", "\tseen := map[string]bool{}"]));

describe("E2E 1215c: `go test -json` keeps the compiler's messages", () => {
  it("the text of a build that failed holds the `undefined:` lines, as `go test` prints them", () => {
    const text = goEventsAsText(L1_B_JSON);
    expect(text).toBe([`# ${L1_PKG}`, "sliceutil/chunk_test.go:9:14: undefined: Chunk", "sliceutil/chunk_test.go:21:15: undefined: Chunk", "sliceutil/chunk_test.go:32:14: undefined: Chunk",
      "sliceutil/chunk_test.go:39:13: undefined: Chunk", "sliceutil/chunk_test.go:47:14: undefined: Chunk", "FAIL\tcommand-line-arguments [build failed]", ""].join("\n"));
  });

  it("a passing run's text is unchanged (no build-output events)", () => {
    const pass = [
      JSON.stringify({ Action: "start", Package: "command-line-arguments" }), JSON.stringify({ Action: "run", Package: "command-line-arguments", Test: "TestChunk" }),
      JSON.stringify({ Action: "output", Package: "command-line-arguments", Test: "TestChunk", Output: "=== RUN   TestChunk\n" }), JSON.stringify({ Action: "output", Package: "command-line-arguments", Output: "ok  \tcommand-line-arguments\t0.002s\n" }),
    ].join("\n");
    expect(goEventsAsText(pass)).toBe("=== RUN   TestChunk\nok  \tcommand-line-arguments\t0.002s\n");
  });

  it.each([["L1 chunk_test.go by path", L1_B_JSON, L1_ADDED], ["X9 uniquewords_test.go by path", X9_B0_JSON, X9_ADDED], ["X9 the package by -run", X9_B1_JSON, X9_ADDED]] as const)("%s: B reads as the change's missing code", (_name, json, added) => {
    expect(failureVerdict(goEventsAsText(json), added)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  it("the worker's own run (`-json` added by Rovara) gives the check that text", async () => {
    const out = await withReportRun({ exitCode: 1, stdout: L1_B_JSON });
    expect(out.seen).toEqual([["test", "-json", "./sliceutil/chunk_test.go", "./sliceutil/sliceutil.go"]]);
    expect(out.result.stdout).toContain("undefined: Chunk");
    expect(failureVerdict(out.result.stdout, L1_ADDED).reason).toBe("new_code_missing_on_old");
  });
});

// ---- the rule: C ran nothing (the old code has no such file), so B's reading stands, with #2216's guards

const failed = (tests: SideTests, text: SideRun["text"]): SideRun => ({ after: "failed", exitCode: 1, text, tests });
const C_RAN_NOTHING = { after: "failed" as const, exitCode: 1 };
const facts = (base: SideRun, newTests: string[] | undefined, over: Partial<CheckFacts> = {}): CheckFacts => ({ base, newTests, buildChanged: false, sourceChanged: true, ...over });
const L1_B = failureVerdict(goEventsAsText(L1_B_JSON), L1_ADDED);

describe("E2E 1215c: L1 and X9 through the rule", () => {
  it("the whole check, and each new test, read missing new code (the independent review still decides Proven)", () => {
    const check = facts(failed({ kind: "none" }, L1_B), undefined, { control: C_RAN_NOTHING });
    expect(needsControl(check)).toBe(true);
    expect(decideCheck(check)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
    expect(failureVerdict(C_NO_FILE, L1_ADDED).reason).toBe("load_failure_on_old");
    const perTest = facts(failed({ kind: "not_written" }, L1_B), ["command-line-arguments::TestChunk"], { control: C_RAN_NOTHING });
    expect(decideTest(perTest, "command-line-arguments::TestChunk")).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  // #2216's guards stay: a changed build file with no control, or a side with exactly head's files, never credits.
  it("a changed go.mod, or no code change, never credits", () => {
    expect(decideCheck(facts(failed({ kind: "none" }, L1_B), undefined, { control: C_RAN_NOTHING, buildChanged: true }))).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
    expect(decideTest(facts(failed({ kind: "not_written" }, L1_B), ["t"], { control: C_RAN_NOTHING, buildChanged: true }), "t").reason).toBe("test_missing_on_old");
    expect(decideCheck(facts(failed({ kind: "none" }, L1_B), undefined, { control: C_RAN_NOTHING, sourceChanged: false })).verdict).not.toBe("proves_change");
  });
});

// ---- Go's other two shapes of a missing name (an external test package, a method)

describe("E2E 1215c: Go's qualified and method shapes", () => {
  // `package sliceutil_test` calling `sliceutil.Chunk` (go 1.26 on the L1 fixture): the name is after the package.
  const external = goEventsAsText(events("example.com/gosmall/sliceutil", "example.com/gosmall/sliceutil_test [example.com/gosmall/sliceutil.test]", ["sliceutil/chunk_test.go:10:24: undefined: sliceutil.Chunk", "sliceutil/chunk_test.go:22:25: undefined: sliceutil.Chunk"]));
  const STACK_ADDED = addedCodeOf(diff("stack/stack.go", ["func (s *Stack) Peek() int {"]));
  const method = goEventsAsText(events("ex.com/gm", "ex.com/gm [ex.com/gm.test]", ["./s_test.go:7:7: s.Peek undefined (type *Stack has no field or method Peek)"]));

  it("a package-qualified name and a missing method read as the change's missing code", () => {
    expect(failureVerdict(external, L1_ADDED).reason).toBe("new_code_missing_on_old");
    expect(failureVerdict(method, STACK_ADDED).reason).toBe("new_code_missing_on_old");
  });

  // ADVERSARIAL (false Proven): a name nobody added, a missing module, or another compile error beside the missing name stays a load failure.
  it("a name the change did not add, a missing module, or another compile error proves nothing", () => {
    expect(namesOnlyNewCode(external.replaceAll("sliceutil.Chunk", "sliceutil.Window"), L1_ADDED)).toBe(false);
    expect(namesOnlyNewCode(method, L1_ADDED)).toBe(false);
    const qualifierOnly = goEventsAsText(events("p", "p [p.test]", ["x_test.go:3:2: undefined: Chunk.Window"]));
    expect(namesOnlyNewCode(qualifierOnly, L1_ADDED)).toBe(false);
    const module = goEventsAsText(events("p", "p [p.test]", ["x_test.go:4:2: no required module provides package github.com/x/chunk; to add it:", "\tgo get github.com/x/chunk"]));
    expect(failureVerdict(module, L1_ADDED).reason).toBe("load_failure_on_old");
    const beside = goEventsAsText(events("p", "p [p.test]", ["sliceutil/chunk_test.go:9:14: undefined: Chunk", "sliceutil/chunk_test.go:12:3: cannot use x (variable of type int) as string value in argument to f"]));
    expect(failureVerdict(beside, L1_ADDED).reason).toBe("load_failure_on_old");
  });
});

// ---- the worker's report run, with a fake `go` that answers with B's events

let base: string;
beforeEach(async () => { base = await realpath(await mkdtemp(join(tmpdir(), "agentx-go-1215c-"))); await mkdir(join(base, "checkout"), { recursive: true }); await mkdir(join(base, "reports", "r"), { recursive: true }); });
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

async function withReportRun(answer: { exitCode: number; stdout: string }): Promise<{ result: RunOutput; seen: string[][] }> {
  const seen: string[][] = [];
  const run = async (command: never): Promise<RunOutput> => {
    seen.push((command as { args: string[] }).args);
    return { exitCode: answer.exitCode, timedOut: false, stdout: answer.stdout, stderr: "" };
  };
  const done = await runWithReport({ command: { cwd: ".", executable: "go", args: ["test", "./sliceutil/chunk_test.go", "./sliceutil/sliceutil.go"], timeoutSeconds: 100 }, folders: { rootPath: join(base, "checkout"), reportsRoot: join(base, "reports", "r") }, run });
  return { result: done.result, seen };
}
