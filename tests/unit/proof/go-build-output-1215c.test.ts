// Beta E2E 1215c (Code 0925c3ed6, with #2216): Go cells L1 (fx-go-small#7, 0 of 6) and X9 (fx-go-newer#8, 0 of 3) still read "On the unchanged code the test could not load"; the beta test-proof.json had
// `go test ./sliceutil/chunk_test.go ./sliceutil/sliceutil.go` and `go test ./wordutil/wordutil.go ./wordutil/uniquewords_test.go` as `load_failure_on_old`. Cause: Rovara adds `-json` to `go test`, and since Go 1.24 the compiler's
// messages come as `build-output` events, not `output` ones. `goEventsAsText` kept only `output`, so the check's text on the old code was just `FAIL\tcommand-line-arguments [build failed]`: the `undefined: Chunk` lines were gone,
// nothing named the missing code, and `[build failed]` read as a load failure. #2216's test used `go test`'s plain text, which the worker never sees.
// The JSON below is what `go test -json` printed for the PRs' own files on the fixtures' `matrix-base` (B: the old code with the new test file laid over it; C: the same command on the old code, which has no such file).
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decideCheck, decideTest, isBuildFile, needsControl, type CheckFacts, type SideRun, type SideTests } from "../../../packages/worker/src/verification/fails-without-change.js";
import { absentOnBase, addedCodeOf, namesOnlyNewCode } from "../../../packages/worker/src/verification/missing-new-code.js";
import { goEventsAsText } from "../../../packages/worker/src/verification/runner-report-readers.js";
import { runWithReport, type RunOutput } from "../../../packages/worker/src/verification/runner-reports.js";
import { failureVerdict } from "../../../packages/worker/src/verification/test-proof.js";
import { git, repositoryWithCandidate } from "../../support/test-proof-fixture.js";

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

// ---- Review of #2225 (adversarial): build output that is not the change's missing code never supplies a credit

describe("review of #2225: other build output beside a missing name", () => {
  const withChunk = (lines: readonly string[]) => goEventsAsText(events("p", "p [p.test]", ["sliceutil/chunk_test.go:9:14: undefined: Chunk", ...lines]));

  it.each([
    ["a cgo failure of another package", ["# example.com/m/native", "cgo: C compiler \"gcc\" not found: exec: \"gcc\": executable file not found in $PATH"]],
    ["a C compiler error", ["# example.com/m/native", "native/hash.c:3:10: fatal error: openssl/sha.h: file not found"]],
    ["a syntax error in the agent's test", ["sliceutil/chunk_test.go:30:1: syntax error: unexpected }, expected expression"]],
    ["a vet finding", ["sliceutil/chunk_test.go:12:2: fmt.Sprintf format %d has arg s of wrong type string"]],
    ["the compiler's error cap (what follows is hidden)", ["sliceutil/chunk_test.go:60:2: too many errors"]],
    ["a package that is not there", ["sliceutil/chunk_test.go:4:2: package example.com/m/gone is not in std"]],
  ] as const)("%s keeps it a load failure", (_name, lines) => {
    expect(failureVerdict(withChunk(lines), L1_ADDED).reason).toBe("load_failure_on_old");
  });

  it("only build-output and output events become text: another action's Output (a crafted event) is dropped", () => {
    const crafted = [JSON.stringify({ Action: "build-fail", ImportPath: "p", Output: "x_test.go:1:1: undefined: Chunk\n" }), JSON.stringify({ Action: "output", Package: "p", Output: "FAIL\tp [build failed]\n" })].join("\n");
    expect(goEventsAsText(crafted)).toBe("FAIL\tp [build failed]\n");
  });

  it("a changed go.work or vendored module list is a build file (BH decides, never B alone)", () => {
    for (const path of ["go.work", "go.work.sum", "svc/go.work", "vendor/modules.txt", "svc/vendor/modules.txt"]) expect(isBuildFile(path), path).toBe(true);
    for (const path of ["modules.txt", "vendor/github.com/x/lib/lib.go", "work.go"]) expect(isBuildFile(path), path).toBe(false);
  });
});

// ---- Review of #2225 (adversarial, a real repository): the qualified and method shapes still credit only a name the original code did not have

describe("review of #2225: the original code already has the name", () => {
  const cleanup: string[] = [];
  afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
  async function narrowed(base: Record<string, string>, candidate: Record<string, string>, output: string) {
    const made = await repositoryWithCandidate(base, candidate);
    cleanup.push(made.directory);
    const repository = { directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha };
    const added = addedCodeOf(git(made.directory, "diff-tree", "-r", "-p", "-U0", "--no-renames", `${made.startCommit}^{tree}`, made.candidateTreeSha));
    return absentOnBase(added, [output], [repository]);
  }
  const BASE = { "go.mod": "module example.com/m\n\ngo 1.24\n", "sliceutil/sliceutil.go": "package sliceutil\n\nfunc Sum(xs []int) int { return 0 }\n", "stack/stack.go": "package stack\n\ntype Stack struct{ items []int }\n\nfunc (s *Stack) Len() int { return len(s.items) }\n" };

  it("`undefined: pkg.Name`: a name the change adds proves it; one already in the original code (in any package) does not", async () => {
    const candidate = { "sliceutil/sliceutil.go": "package sliceutil\n\nfunc Sum(xs []int) int { return 0 }\n\nfunc Chunk(xs []int, n int) [][]int { return nil }\n\nfunc Total(xs []int) int { return Sum(xs) }\n" };
    const fresh = goEventsAsText(events("p", "p [p.test]", ["sliceutil/chunk_test.go:10:24: undefined: sliceutil.Chunk"]));
    expect(failureVerdict(fresh, await narrowed(BASE, candidate, fresh)).reason).toBe("new_code_missing_on_old");
    const old = goEventsAsText(events("p", "p [p.test]", ["sliceutil/chunk_test.go:10:24: undefined: other.Sum"]));
    expect(failureVerdict(old, await narrowed(BASE, candidate, old)).reason).toBe("load_failure_on_old");
  });

  it("`has no field or method X`: a method the change adds proves it; a name the original code has (a library's or its own) does not", async () => {
    const candidate = { "stack/stack.go": `${BASE["stack/stack.go"]}\nfunc (s *Stack) Peek() int { return s.items[len(s.items)-1] }\n\nfunc (s *Stack) Size() int { return s.Len() }\n` };
    const fresh = goEventsAsText(events("p", "p [p.test]", ["stack/stack_test.go:7:7: s.Peek undefined (type *Stack has no field or method Peek)"]));
    expect(failureVerdict(fresh, await narrowed(BASE, candidate, fresh)).reason).toBe("new_code_missing_on_old");
    const old = goEventsAsText(events("p", "p [p.test]", ["stack/stack_test.go:7:7: b.Len undefined (type *bytes.Reader has no field or method Len)"]));
    expect(failureVerdict(old, await narrowed(BASE, candidate, old)).reason).toBe("load_failure_on_old");
    const library = goEventsAsText(events("p", "p [p.test]", ["stack/stack_test.go:7:7: b.Grow undefined (type *strings.Reader has no field or method Grow)"]));
    expect(failureVerdict(library, await narrowed(BASE, candidate, library)).reason).toBe("load_failure_on_old");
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
