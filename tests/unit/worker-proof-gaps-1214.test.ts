// Proof gaps found in the 14 December complete retest (beta). Each describe block is one gap; the evidence for each is in the pull request that adds this file.
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectCommand } from "../../packages/contracts/src/index.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { changedTestFiles, failureVerdict, parsedOfStructured, runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { gitOriginalCode } from "../../packages/worker/src/verification/original-code.js";
import { InlineTestsUnsafeError, inlineChangeOf, inlineTestBlocks, withInlineTestsOf, withoutInlineTests } from "../../packages/worker/src/verification/rust-inline-tests.js";
import { withProjectPython } from "../../packages/worker/src/verification/project-python.js";
import { changedFilesFromHostFiles } from "../../packages/broker/src/core/proof/changed-files.js";
import { verificationReport } from "../../packages/broker/src/core/proof/verification-report.js";
import { ProofSummarySchema } from "../../packages/contracts/src/index.js";
import { NODE_TEST, PYTEST } from "../../packages/stacks/src/runners.js";
import { parseTestReport } from "../../packages/worker/src/verification/test-report.js";
import { WORKSPACE_REPORTS_PREFIX, withWorkspaceReports } from "../../packages/worker/src/verification/workspace-reports.js";
import { headRowOf, reportingRunner, withoutReports } from "../support/fails-without-change-fixture.js";
import { passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

describe("X4 React and Vite: a Testing Library query that finds nothing is an assertion, not an unrecognized failure", () => {
  it("reads the old code's run of a new component test as a failed assertion", async () => {
    const output = await readFile("tests/fixtures/proof-gaps-1214/testing-library-old-code.txt", "utf8");
    expect(failureVerdict(output)).toEqual({ verdict: "proves_change", reason: "assertion_failed_on_old" });
  });

  it("still reads an output with no failure words as unrecognized", () => {
    expect(failureVerdict("Something exited 1 for no stated reason")).toEqual({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
  });
});

describe("every pull request said \"could not compare the tests before and after\": the comparison never read the runners' own reports", () => {
  const COMMAND: ProjectCommand = { cwd: ".", executable: "pytest", args: [], timeoutSeconds: 60 };
  const START = { "src/feature.txt": "return wrong\n", "tests/old.spec.txt": 'test a: src/feature.txt has "return"\nskip s1\n' };
  const CANDIDATE = { "src/feature.txt": "return right\n", "tests/new.spec.txt": 'test feature: src/feature.txt has "right"\n' };

  async function prove(structured: boolean) {
    const made = await repositoryWithCandidate(START, CANDIDATE);
    cleanup.push(made.directory);
    const runner = reportingRunner(made.directory);
    const head = structured ? [await headRowOf(runner, COMMAND)] : undefined;
    return runTestProof({
      plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "test")], runners: structured ? runner : withoutReports(runner),
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
      candidateDigest: "a".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000, ...(head === undefined ? {} : { headReports: head }),
    });
  }

  it("compares the skips and the untouched tests of the two runs from the runners' structured reports when the command names no report of its own", async () => {
    const proof = await prove(true);
    expect(proof.weakeningNotCompared).toBeUndefined();
    expect(proof.weakening).toEqual([{ checkId: "readiness:0", skippedBefore: 1, skippedAfter: 1, absentOnNew: [], absentOnNewCount: 0 }]);
  });

  it("without those reports it still says it could not compare (the reason is unchanged)", async () => {
    const proof = await prove(false);
    expect(proof.weakening).toBeUndefined();
    expect(proof.weakeningNotCompared).toEqual([{ checkId: "readiness:0", reason: "no_report" }]);
  });

  it("an id that names a change's test file is that file's own entry (a file that did not load), not an untouched test that errored", () => {
    const parsed = parsedOfStructured({ state: "read", kind: "junit", source: "rovara_flag", totals: { passed: 1, failed: 0, skipped: 0, error: 1 }, truncated: false, digest: "d".repeat(64),
      tests: [{ id: "tests/new.spec.txt", status: "error" }, { id: "tests/old.spec.txt::a", status: "passed" }] }, ["tests/new.spec.txt"]);
    expect(parsed.tests.map((test) => [test.file, test.name, test.status])).toEqual([["tests/new.spec.txt", "tests/new.spec.txt", "errored"], ["tests/old.spec.txt", "a", "passed"]]);
  });
});

describe("the runners' own reports in a coding run (the central cause: the build's comparison ran on the agent's sandbox, where no report was ever asked for)", () => {
  /** A sandbox runner that, like vitest given `--outputFile.json=<file>`, writes a report to the file it is told. */
  function sandbox(root: string, onRun?: (command: ProjectCommand) => void): CheckRunners & { calls: ProjectCommand[] } {
    const calls: ProjectCommand[] = [];
    return {
      calls,
      async runProjectCommand(command) {
        calls.push(command);
        onRun?.(command);
        const named = command.args.find((word) => word.startsWith("--outputFile.json="));
        if (named !== undefined) await writeFile(named.slice("--outputFile.json=".length), JSON.stringify({ testResults: [{ name: join(root, "src/a.test.ts"), assertionResults: [{ fullName: "adds", status: "passed", failureMessages: [] }] }] }));
        return { exitCode: 0, timedOut: false, stdout: "ok\n", stderr: "" };
      },
      async runAgentCommand(): Promise<never> { throw new Error("no agent commands here"); },
    };
  }
  async function workspace(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "agentx-wsreports-"));
    cleanup.push(root);
    await mkdir(join(root, "repo"), { recursive: true });
    await writeFile(join(root, "repo", "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    return root;
  }
  const npmTest: ProjectCommand = { cwd: "repo", executable: "npm", args: ["test"], timeoutSeconds: 60 };
  const signal = new AbortController().signal;

  it("asks the runner for its report in a folder of the workspace root, keeps one head row per check and removes the folder", async () => {
    const root = await workspace();
    const inner = sandbox(root);
    const reporting = withWorkspaceReports(inner, { rootPath: root });
    reporting.runners.beginCheck?.("readiness:0");
    const result = await reporting.runners.runProjectCommand(npmTest, signal);
    expect(result.exitCode).toBe(0);
    // The flag was added after the `--` that npm needs, and points into a folder under the workspace root.
    const flagged = inner.calls[0]!.args;
    expect(flagged.slice(0, 2)).toEqual(["test", "--"]);
    expect(flagged.find((word) => word.startsWith("--outputFile.json="))).toContain(`${root}/${WORKSPACE_REPORTS_PREFIX}`);
    const rows = reporting.reports();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ checkId: "readiness:0", side: "head", exitCode: 0, report: { state: "read", kind: "vitest-json", totals: { passed: 1, failed: 0, skipped: 0, error: 0 } } });
    expect(reporting.runners.lastReport?.()).toMatchObject({ state: "read" });
    expect((await readdir(root)).filter((name) => name.startsWith(WORKSPACE_REPORTS_PREFIX))).toEqual([]);
  });

  it("a second round of the same checks replaces the first round's rows; a run on the original code never becomes a head row", async () => {
    const root = await workspace();
    const reporting = withWorkspaceReports(sandbox(root), { rootPath: root });
    reporting.runners.beginCheck?.("readiness:0");
    await reporting.runners.runProjectCommand(npmTest, signal);
    const original = reporting.originalCode(() => ({ run: async (work) => work() }))([]);
    await original.run(async () => {
      reporting.runners.beginCheck?.("readiness:0");
      await reporting.runners.runProjectCommand(npmTest, signal);
      // The comparison reads the original code's report by position.
      expect(reporting.runners.lastReport?.()).toMatchObject({ state: "read" });
    });
    expect(reporting.reports()).toHaveLength(1);
    reporting.runners.beginCheck?.("readiness:0");
    await reporting.runners.runProjectCommand(npmTest, signal);
    expect(reporting.reports()).toHaveLength(1);
    expect(reporting.reports()[0]!.side).toBe("head");
  });

  it("a new round drops the earlier round's rows even when only another check runs in it (they belong to code that may no longer be the candidate)", async () => {
    const root = await workspace();
    const reporting = withWorkspaceReports(sandbox(root), { rootPath: root });
    reporting.runners.beginCheck?.("readiness:0");
    await reporting.runners.runProjectCommand(npmTest, signal);
    expect(reporting.reports().map((row) => row.checkId)).toEqual(["readiness:0"]);
    reporting.newRound();
    expect(reporting.reports()).toEqual([]);
    reporting.runners.beginCheck?.("readiness:1");
    await reporting.runners.runProjectCommand(npmTest, signal);
    expect(reporting.reports().map((row) => row.checkId)).toEqual(["readiness:1"]);
  });

  it("a command no runner names runs as written and leaves no row; a folder that cannot be made means the command runs unchanged", async () => {
    const root = await workspace();
    const inner = sandbox(root);
    const reporting = withWorkspaceReports(inner, { rootPath: root });
    reporting.runners.beginCheck?.("readiness:1");
    await reporting.runners.runProjectCommand({ cwd: "repo", executable: "npm", args: ["run", "lint"], timeoutSeconds: 60 }, signal);
    expect(inner.calls[0]!.args).toEqual(["run", "lint"]);
    expect(reporting.reports()).toEqual([]);
    const refused = withWorkspaceReports(inner, { rootPath: root, makeFolder: () => Promise.reject(new Error("no room")) });
    refused.runners.beginCheck?.("readiness:0");
    await refused.runners.runProjectCommand(npmTest, signal);
    expect(inner.calls[1]!.args).toEqual(["test"]);
    expect(refused.reports()).toEqual([]);
  });
});

// ---- X3 Rust: tests beside the code

const LIB_START = `pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds() {
        assert_eq!(add(1, 2), 3);
    }
}
`;
const LIB_CANDIDATE = `pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

/// The mean of a slice, 0 for an empty one.
pub fn mean(values: &[i32]) -> i32 {
    if values.is_empty() { return 0; }
    values.iter().sum::<i32>() / values.len() as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds() {
        assert_eq!(add(1, 2), 3);
    }

    #[test]
    fn means() {
        let text = "}{ not a brace";
        assert_eq!(mean(&[2, 4]), 3, "{}", text);
    }
}
`;

const textsOfBlocks = (text: string): string[] => inlineTestBlocks(text).map((block) => text.slice(block.start, block.end));

describe("X3 Rust: inline test modules are tests", () => {
  it("finds the test module and the test functions, and not a brace in a string, a comment or a character", () => {
    const text = `fn a() { let s = "}"; let c = '}'; /* } */ // }\n}\n#[test]\nfn t() { let r = r#"}"#; }\n#[cfg(test)]\nmod tests { fn x() {} }\nfn after() {}\n`;
    const blocks = inlineTestBlocks(text);
    expect(blocks.map((block) => text.slice(block.start, block.end).split("\n")[0])).toEqual(["#[test]", "#[cfg(test)]"]);
    expect(withoutInlineTests(text)).toContain("fn after() {}");
    expect(withoutInlineTests(text)).not.toContain("mod tests");
    // An out-of-line test module is an item of its own, to its `;`.
    expect(textsOfBlocks("#[cfg(test)]\nmod tests;\nfn x() {}\n")).toEqual(["#[cfg(test)]\nmod tests;"]);
  });

  // Review 1214: the merged file must never fail to build for a reason of its own making (the rule reads any failure to build there as "needs the change to load").
  it("reads only code: an attribute or a brace inside a raw string, a block comment or a char is not a test, and the attributes stacked above a test go with it", () => {
    const text = 'const SRC: &str = r#"\n#[cfg(test)]\nmod fake { }\n"#;\n/*\n#[test]\nfn nope() {}\n*/\n#[allow(dead_code)]\n#[cfg(test)] mod tests { const C: char = \'}\'; }\n#[test]\nfn sized() -> [u8; 3] { [0; 3] }\n';
    expect(textsOfBlocks(text)).toEqual(["#[allow(dead_code)]\n#[cfg(test)] mod tests { const C: char = '}'; }", "#[test]\nfn sized() -> [u8; 3] { [0; 3] }"]);
    expect(withoutInlineTests(text)).toContain("mod fake { }");
    expect(withoutInlineTests(text)).not.toContain("dead_code");
  });

  it("a test item the change put inside other code is refused, not moved to the end of the file (where `Self` and `super` mean something else)", () => {
    const original = "pub struct S;\nimpl S {\n    pub fn new() -> Self { S }\n}\n";
    const candidate = "pub struct S;\nimpl S {\n    pub fn new() -> Self { S }\n    #[cfg(test)]\n    fn fake() -> Self { S }\n}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() { let _ = super::S::fake(); }\n}\n";
    expect(() => withInlineTestsOf(original, candidate)).toThrow(InlineTestsUnsafeError);
    // The same nested item on both sides stays with the code, and the merge goes on.
    const both = original.replace("    pub fn new() -> Self { S }\n", "    pub fn new() -> Self { S }\n    #[cfg(test)]\n    fn fake() -> Self { S }\n");
    const merged = withInlineTestsOf(both, candidate);
    expect(merged).toContain("    #[cfg(test)]\n    fn fake() -> Self { S }\n}");
    expect(merged).toContain("fn t()");
  });

  it("a test block of the change that brings in another file is refused; a `use` the tests need goes with them", () => {
    const original = "pub fn a() -> i32 { 1 }\n";
    expect(() => withInlineTestsOf(original, `${original}#[cfg(test)]\nmod helpers;\n#[cfg(test)]\nmod tests { #[test] fn t() {} }\n`)).toThrow(InlineTestsUnsafeError);
    expect(() => withInlineTestsOf(original, `${original}#[cfg(test)]\nmod tests { include!("cases.rs"); }\n`)).toThrow(InlineTestsUnsafeError);
    expect(withInlineTestsOf(original, `${original}#[cfg(test)]\nuse std::collections::HashMap;\n#[cfg(test)]\nmod tests { #[test] fn t() { let _ = HashMap::<i32, i32>::new(); } }\n`)).toContain("#[cfg(test)]\nuse std::collections::HashMap;");
    expect(() => withInlineTestsOf(original, `${original}#[cfg(test)]\nmod tests { fn t() { let s = "never closes; }\n`)).toThrow(InlineTestsUnsafeError);
  });

  it("says what the change did to a file's tests and to its code", () => {
    expect(inlineChangeOf(LIB_START, LIB_CANDIDATE)).toEqual({ tests: true, code: true });
    expect(inlineChangeOf(LIB_START, LIB_START)).toEqual({ tests: false, code: false });
    expect(inlineChangeOf(LIB_START, LIB_START.replace("assert_eq!(add(1, 2), 3)", "assert_eq!(add(2, 2), 4)"))).toEqual({ tests: true, code: false });
    expect(inlineChangeOf(undefined, LIB_CANDIDATE)).toEqual({ tests: true, code: true });
  });

  it("the original file keeps its own code and gets only the candidate's test blocks", () => {
    const merged = withInlineTestsOf(LIB_START, LIB_CANDIDATE);
    expect(merged).toContain("fn means()");
    expect(merged).not.toContain("pub fn mean(");
    expect(merged).toContain("pub fn add(");
    expect(withInlineTestsOf(LIB_START, "pub fn x() {}\n")).toBe(LIB_START);
  });

  it("a changed source file that adds inline tests is a changed test file, and its code still counts as the change's code", async () => {
    const made = await repositoryWithCandidate({ "src/lib.rs": LIB_START, "Cargo.toml": "[package]\n" }, { "src/lib.rs": LIB_CANDIDATE });
    cleanup.push(made.directory);
    const changed = await changedTestFiles({ directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha });
    expect(changed.paths).toEqual(["src/lib.rs"]);
    expect(changed).toMatchObject({ changed: 1, added: 0, source: 1 });
    // A change to the code alone, tests untouched, is no changed test.
    const codeOnly = await repositoryWithCandidate({ "src/lib.rs": LIB_START }, { "src/lib.rs": LIB_START.replace("a + b", "b + a") });
    cleanup.push(codeOnly.directory);
    expect((await changedTestFiles({ directory: codeOnly.directory, startCommit: codeOnly.startCommit, candidateTreeSha: codeOnly.candidateTreeSha })).paths).toEqual([]);
  });

  it("the original code is shown with the change's tests laid over it, never its code", async () => {
    const made = await repositoryWithCandidate({ "src/lib.rs": LIB_START }, { "src/lib.rs": LIB_CANDIDATE });
    cleanup.push(made.directory);
    let seen = "";
    await gitOriginalCode([{ directory: made.directory, commit: made.startCommit, overlay: ["src/lib.rs"] }]).run(async () => { seen = await readFile(join(made.directory, "src/lib.rs"), "utf8"); });
    expect(seen).toContain("fn means()");
    expect(seen).not.toContain("pub fn mean(");
    // The agent's file is back exactly.
    expect(await readFile(join(made.directory, "src/lib.rs"), "utf8")).toBe(LIB_CANDIDATE);
  });

  it("a file whose tests cannot be laid over faithfully shows no original code at all (not checked), and the agent's file is untouched", async () => {
    const unsafe = LIB_CANDIDATE.replace("pub fn add(", "pub struct S;\nimpl S {\n    #[cfg(test)]\n    fn fake() -> Self { S }\n}\npub fn add(");
    const made = await repositoryWithCandidate({ "src/lib.rs": LIB_START }, { "src/lib.rs": unsafe });
    cleanup.push(made.directory);
    let ran = false;
    await expect(gitOriginalCode([{ directory: made.directory, commit: made.startCommit, overlay: ["src/lib.rs"] }]).run(async () => { ran = true; })).rejects.toThrow(InlineTestsUnsafeError);
    expect(ran).toBe(false);
    expect(await readFile(join(made.directory, "src/lib.rs"), "utf8")).toBe(unsafe);
  });

  it("the broker counts such a file as a test added, so the pull request no longer says 'The change adds no test'", () => {
    const patch = (lines: string[]): string => `@@ -1,3 +1,${String(lines.length)} @@\n${lines.map((line) => `+${line}`).join("\n")}`;
    const { files } = changedFilesFromHostFiles("rust", [
      { path: "src/lib.rs", status: "modified", patch: patch(["pub fn mean() {}", "#[cfg(test)]", "mod tests {", "    #[test]", "    fn means() {}", "}"]) },
      { path: "src/other.rs", status: "modified", patch: patch(["pub fn only_code() {}"]) },
    ] as never, true);
    expect(files.find((file) => file.path === "src/lib.rs")?.inlineTestsAdded).toBe(true);
    expect(files.find((file) => file.path === "src/other.rs")?.inlineTestsAdded).toBeUndefined();
    const workflow = { candidate: undefined, verification: undefined } as never;
    expect(verificationReport(workflow, files.map((file) => ({ ...file, repository: "rust" })), {}).testsAdded).toEqual([{ repository: "rust", path: "src/lib.rs" }]);
  });

  it("the broker reads a Rust test attribute by the worker's rule: one on the same line as its module counts; one in a comment, a string or a block comment does not", () => {
    const patch = (lines: string[]): string => `@@ -1,3 +1,${String(lines.length)} @@\n${lines.join("\n")}`;
    const added = (lines: string[]): boolean | undefined => changedFilesFromHostFiles("rust", [{ path: "src/lib.rs", status: "modified", patch: patch(lines) }] as never, true).files[0]?.inlineTestsAdded;
    expect(added(["+#[cfg(test)] mod tests { fn t() {} }"])).toBe(true);
    expect(added(["+    #[tokio::test] async fn t() {}"])).toBe(true);
    expect(added(["+#[test_case(1, \"]\")] fn t() {}"])).toBe(true);
    expect(added(["+// #[test]", "+let s = \"#[test]\";", "+let x = 1; #[test]"])).toBeUndefined();
    expect(added(["+/*", "+#[test]", "+fn nope() {}", "+*/", "+pub fn code() {}"])).toBeUndefined();
    // Context lines open a comment too (the hunk shows only part of the file).
    expect(added([" /*", "+#[cfg(test)]", " */"])).toBeUndefined();
    expect(added(["+/* a */ #[test]", "+fn t() {}"])).toBeUndefined();
  });
});

// ---- fix 5: the project's Python

describe("a bare python in a planned check is the project's", () => {
  const command = (executable: string): ProjectCommand => ({ cwd: "repo/app", executable, args: ["-m", "pytest"], timeoutSeconds: 60 });
  it("runs the folder's virtual environment when it has one", async () => {
    const has = (path: string) => Promise.resolve(path === "/w/repo/app/.venv/bin/python");
    expect((await withProjectPython(command("python3"), "/w", has)).executable).toBe(".venv/bin/python");
    expect((await withProjectPython(command("python"), "/w", has)).executable).toBe(".venv/bin/python");
    expect((await withProjectPython(command("python3.12"), "/w", has)).executable).toBe(".venv/bin/python");
  });
  it("in the agent's workspace a .venv/bin/python is used only when it is a link that leaves the workspace; a file the agent could have written is not", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-venv-"));
    cleanup.push(root);
    const bin = (folder: string) => join(root, folder, ".venv", "bin");
    // A virtual environment as the image makes it: the interpreter links to the system Python (a target this machine may not even have).
    await mkdir(bin("linked"), { recursive: true });
    await symlink("/usr/bin/python3-not-here", join(bin("linked"), "python"));
    // A script written in its place, and a link that stays inside the workspace (to such a script).
    await mkdir(bin("written"), { recursive: true });
    await writeFile(join(bin("written"), "python"), "#!/bin/sh\necho planted\n");
    await mkdir(bin("inside"), { recursive: true });
    await writeFile(join(bin("inside"), "real"), "#!/bin/sh\n");
    await symlink("real", join(bin("inside"), "python"));
    const at = (cwd: string): ProjectCommand => ({ cwd, executable: "python3", args: ["-m", "pytest"], timeoutSeconds: 60 });
    expect((await withProjectPython(at("linked"), root)).executable).toBe(".venv/bin/python");
    expect((await withProjectPython(at("written"), root)).executable).toBe("python3");
    expect((await withProjectPython(at("inside"), root)).executable).toBe("python3");
    expect((await withProjectPython({ ...at("written"), executable: "python" }, root)).executable).toBe("python3");
    // In a clean proof round the environment is Rovara's own, so its interpreter is preferred whatever it is.
    expect((await withProjectPython(at("written"), root, undefined, { trusted: true })).executable).toBe(".venv/bin/python");
    expect((await withProjectPython(at("linked"), root, undefined, { trusted: true })).executable).toBe(".venv/bin/python");
  });
  it("with none, a bare python is the image's python3 and everything else is left as written", async () => {
    const none = () => Promise.resolve(false);
    expect((await withProjectPython(command("python"), "/w", none)).executable).toBe("python3");
    expect((await withProjectPython(command("python3"), "/w", none)).executable).toBe("python3");
    expect((await withProjectPython(command("./venv/bin/python"), "/w", none)).executable).toBe("./venv/bin/python");
    expect((await withProjectPython(command("pytest"), "/w", () => Promise.resolve(true))).executable).toBe("pytest");
  });
});

// ---- X11: the page reads what the pull request reads

describe("X11: the proof record carries the test proof the pull request says", () => {
  it("keeps the lines in the record, tolerantly", () => {
    const base = { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] };
    expect(ProofSummarySchema.parse({ ...base, testProof: ["Test proof: 2 checks fail on the original code and pass now"] }).testProof).toEqual(["Test proof: 2 checks fail on the original code and pass now"]);
    expect(ProofSummarySchema.parse({ ...base, testProof: [] }).testProof).toBeUndefined();
    expect(ProofSummarySchema.parse(base).testProof).toBeUndefined();
  });
});

// ---- fix 7: runner rows for the commands planners write

describe("node:test and wrapped pytest are runners with a report to ask for", () => {
  const files = (scripts: Record<string, string>) => ({ read: (path: string) => Promise.resolve(path === "package.json" ? JSON.stringify({ scripts }) : undefined) });
  const none = { read: () => Promise.resolve(undefined) };
  it("npm test over a `node --test` script asks for a JUnit file (Rovara's reporter) in NODE_OPTIONS and keeps the TAP the check printed", async () => {
    const side = files({ test: 'node --test "test/*.test.js"' });
    const command = { executable: "npm", args: ["run", "test"] };
    expect(await NODE_TEST.matches(command, side)).toBe(true);
    expect(await NODE_TEST.report!.allows!(command, side)).toBe(true);
    const flagged = NODE_TEST.report!.apply(command, "/r/n1");
    expect(flagged.args).toEqual(["run", "test"]);
    // DEEP-CHECK-1220 Issue 2: Rovara's own reporter (the JUnit Node writes, with each test's file), written into the run's report folder.
    expect(flagged.env?.["NODE_OPTIONS"]).toBe("--test-reporter=tap --test-reporter-destination=stdout --test-reporter=/r/n1/rovara-node-junit.mjs --test-reporter-destination=/r/n1/node.xml");
  });
  it("a command that names a reporter of its own, or a script of another package, is left as written", async () => {
    expect(await NODE_TEST.report!.allows!({ executable: "node", args: ["--test", "--test-reporter=spec"] }, none)).toBe(false);
    expect(await NODE_TEST.report!.allows!({ executable: "node", args: ["--test"], env: { NODE_OPTIONS: "--test-reporter=dot" } }, none)).toBe(false);
    expect(await NODE_TEST.report!.allows!({ executable: "npm", args: ["test", "--workspace=a"] }, files({ test: "node --test" }))).toBe(false);
    expect(await NODE_TEST.matches({ executable: "npm", args: ["test"] }, files({ test: "vitest run" }))).toBe(false);
  });
  it("the JUnit file node writes reads as tests by name", () => {
    const xml = '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n\t<testcase name="satisfiesRange checks a version against a range" time="0.001262" classname="test"/>\n\t<testcase name="bump moves a version up one step" time="0.000123" classname="test"/>\n\t<!-- tests 2 -->\n</testsuites>\n';
    expect(parseTestReport(xml, "junit")).toMatchObject({ total: 2, passed: 2, failed: 0 });
  });
  it("uv run and poetry run pytest get the pytest report variable, which the wrapper hands on", async () => {
    const command = { executable: "poetry", args: ["run", "pytest", "-q"] };
    expect(await PYTEST.matches(command, none)).toBe(true);
    const flagged = PYTEST.report!.apply(command, "/r/n2");
    expect(flagged.args).toEqual(["run", "pytest", "-q"]);
    expect(flagged.env?.["PYTEST_ADDOPTS"]).toContain("--junitxml=/r/n2/report.xml");
    expect(await PYTEST.report!.allows!({ executable: "uv", args: ["run", "pytest", "--junitxml=out.xml"] }, none)).toBe(false);
  });
});

describe("reports from the agent's sandbox never credit 'fails without the change' on their own", () => {
  const COMMAND: ProjectCommand = { cwd: ".", executable: "pytest", args: [], timeoutSeconds: 60 };
  it("a report that says the new test ran and failed on the original code is read as proof only when the reports are trusted; untrusted, the old reading stands (here: words no pattern knows)", async () => {
    const made = await repositoryWithCandidate({ "src/feature.txt": "return wrong\n", "tests/old.spec.txt": 'test a: src/feature.txt has "return"\n' }, { "src/feature.txt": "return right\n", "tests/new.spec.txt": 'test feature: src/feature.txt has "right"\n' });
    cleanup.push(made.directory);
    const runner = reportingRunner(made.directory, { failText: "odd" });
    const head = [await headRowOf(runner, COMMAND)];
    const prove = (untrustedReports: boolean) => runTestProof({ plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "test")], runners: runner,
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }], candidateDigest: "a".repeat(64), rootPath: made.directory,
      signal: new AbortController().signal, budgetMs: 120_000, headReports: head, ...(untrustedReports ? { untrustedReports: true } : {}) });
    expect((await prove(false)).items.map((item) => item.verdict)).toContain("proves_change");
    const untrusted = await prove(true);
    expect(untrusted.items.map((item) => item.verdict)).not.toContain("proves_change");
    expect(untrusted.items.map((item) => item.reason)).toContain("unrecognized_failure_on_old");
  });
});
