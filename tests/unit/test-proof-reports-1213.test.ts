// Per-test proof for more languages (review 12-13, owner's fuller fix): go test -json, libtest JSON and Gradle/Maven JUnit folders give per-test items, reusing the shared readers. A test is tied to a changed test file only when
// that is certain (the file the report names, the dotted Java class, or the ONE changed test file that declares a Go or Rust test): never a guess, so a test that cannot be placed is no item and never a proof.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyCheck, type CheckEntry, type ProjectCommand } from "../../packages/contracts/src/index.js";
import type { CheckPlan, CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { classFileMatches, declaringTestFile, extraReportSourceOf, parseLibtestJson } from "../../packages/worker/src/verification/test-proof-reports.js";
import { repositoryWithCandidate } from "../support/test-proof-fixture.js";

const cmd = (executable: string, args: string[]): ProjectCommand => ({ cwd: ".", executable, args, timeoutSeconds: 60 });

describe("which report a check already produces", () => {
  it("reads go test -json and libtest JSON from the output, gotestsum's files, and Gradle's and Maven's folders; nothing else", () => {
    expect(extraReportSourceOf(cmd("go", ["test", "-json", "./..."]))).toEqual({ kind: "gotest", source: "output", argument: "" });
    expect(extraReportSourceOf(cmd("go", ["test", "./..."]))).toBeUndefined();
    expect(extraReportSourceOf(cmd("gotestsum", ["--junitfile", "r.xml", "--", "./..."]))).toEqual({ kind: "junit", source: "file", argument: "r.xml" });
    expect(extraReportSourceOf(cmd("go", ["run", "gotest.tools/gotestsum@v1.12.0", "--jsonfile=e.json"]))).toEqual({ kind: "gotest", source: "file", argument: "e.json" });
    expect(extraReportSourceOf(cmd("cargo", ["test", "--", "-Z", "unstable-options", "--format", "json"]))).toEqual({ kind: "libtest", source: "output", argument: "" });
    expect(extraReportSourceOf(cmd("cargo", ["test"]))).toBeUndefined();
    expect(extraReportSourceOf(cmd("./gradlew", ["test"]))).toEqual({ kind: "records", source: "folder", argument: "build/test-results/test" });
    expect(extraReportSourceOf(cmd("./gradlew", ["build", "-x", "test"]))).toBeUndefined();
    expect(extraReportSourceOf(cmd("mvn", ["-q", "test"]))).toEqual({ kind: "records", source: "folder", argument: "target/surefire-reports" });
    expect(extraReportSourceOf(cmd("mvn", ["test", "-DskipTests"]))).toBeUndefined();
    expect(extraReportSourceOf(cmd("npm", ["test"]))).toBeUndefined();
  });

  it("reads libtest events; a test that started and never ended failed", () => {
    const text = ['{ "type": "suite", "event": "started", "test_count": 3 }', '{ "type": "test", "event": "started", "name": "rejects_wrong_password" }', '{ "type": "test", "name": "rejects_wrong_password", "event": "ok" }',
      '{ "type": "test", "name": "tests::other", "event": "failed", "stdout": "assertion `left == right` failed" }', '{ "type": "test", "event": "started", "name": "crashed" }', "not json"].join("\n");
    expect(parseLibtestJson(text)).toEqual([
      { file: undefined, name: "rejects_wrong_password", status: "passed", message: "" },
      { file: undefined, name: "tests::other", status: "failed", message: "assertion `left == right` failed" },
      { file: undefined, name: "crashed", status: "failed", message: "" },
    ]);
  });

  it("places a Go or Rust test only in the ONE changed test file that declares it, and a Java class by its path", () => {
    const go = new Map([["pkg/auth/auth_test.go", "package auth\nfunc TestRejectsBadLogin(t *testing.T) {}\n"], ["pkg/other/other_test.go", "package other\nfunc TestRejectsBadLogin(t *testing.T) {}\n"]]);
    expect(declaringTestFile({ file: "example.com/app/pkg/auth", name: "TestRejectsBadLogin/empty" }, "gotest", go)).toBe("pkg/auth/auth_test.go");
    // Two files in the same package folder declare it: no guess.
    const twice = new Map([["pkg/auth/a_test.go", "func TestX(t *testing.T) {}"], ["pkg/auth/b_test.go", "func TestX(t *testing.T) {}"]]);
    expect(declaringTestFile({ file: "example.com/app/pkg/auth", name: "TestX" }, "gotest", twice)).toBeUndefined();
    expect(declaringTestFile({ file: undefined, name: "rejects_wrong_password" }, "libtest", new Map([["tests/auth.rs", "#[test]\nfn rejects_wrong_password() {}"]]))).toBe("tests/auth.rs");
    expect(classFileMatches({ file: "com/example/AuthTest" }, "src/test/java/com/example/AuthTest.java")).toBe(true);
    expect(classFileMatches({ file: "com/example/AuthTest" }, "src/test/java/com/example/OtherTest.java")).toBe(false);
  });
});

describe("TESTPROOF reads them per test", () => {
  const cleanup: string[] = [];
  afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
  const entry = (output: string): CheckEntry => ({ id: "readiness:0", label: "tests", source: "project", before: "unknown", after: "passed", class: classifyCheck("unknown", "passed"), output, durationMs: 5, exitCode: 0 });
  const options = (made: Awaited<ReturnType<typeof repositoryWithCandidate>>, command: ProjectCommand, runners: CheckRunners, output: string) => ({
    plan: { source: "project", readiness: [command], projectBefore: ["unknown"] } as CheckPlan, newEntries: [entry(output)], runners,
    repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
    candidateDigest: "d".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 60_000,
  });
  const goEvents = (fixed: boolean) => [
    `{"Action":"run","Package":"example.com/app/pkg/auth","Test":"TestRejectsBadLogin"}`,
    fixed ? `{"Action":"pass","Package":"example.com/app/pkg/auth","Test":"TestRejectsBadLogin","Elapsed":0}` : `{"Action":"output","Package":"example.com/app/pkg/auth","Test":"TestRejectsBadLogin","Output":"    auth_test.go:5: expected false, got true\\n"}\n{"Action":"output","Package":"example.com/app/pkg/auth","Test":"TestRejectsBadLogin","Output":"--- FAIL: TestRejectsBadLogin (0.00s)\\n"}\n{"Action":"fail","Package":"example.com/app/pkg/auth","Test":"TestRejectsBadLogin","Elapsed":0}`,
    `{"Action":"run","Package":"example.com/app/pkg/auth","Test":"TestStillLogsIn"}`, `{"Action":"pass","Package":"example.com/app/pkg/auth","Test":"TestStillLogsIn","Elapsed":0}`,
  ].join("\n");

  it("go test -json: the new test that failed on the original code proves the change, the one that passed there does not, each by its own id", async () => {
    const made = await repositoryWithCandidate({ "pkg/auth/auth.go": "package auth\n// old\n" }, { "pkg/auth/auth.go": "package auth\n// fixed\n", "pkg/auth/auth_test.go": "package auth\nfunc TestRejectsBadLogin(t *testing.T) {}\nfunc TestStillLogsIn(t *testing.T) {}\n" });
    cleanup.push(made.directory);
    const runners: CheckRunners = {
      async runProjectCommand() {
        const { readFile } = await import("node:fs/promises");
        const fixed = (await readFile(join(made.directory, "pkg/auth/auth.go"), "utf8")).includes("fixed");
        return { exitCode: fixed ? 0 : 1, timedOut: false, stdout: goEvents(fixed), stderr: "" };
      },
      async runAgentCommand() { throw new Error("none"); },
    };
    const proof = await runTestProof(options(made, cmd("go", ["test", "-json", "./..."]), runners, goEvents(true)));
    expect(proof.items.map((item) => [item.granularity, item.test, item.verdict, item.reason])).toEqual([
      // P3 (rules 3): the report says the test RAN on the original code and failed: `failed_on_old`, with no text read.
      ["test", "pkg/auth/auth_test.go::TestRejectsBadLogin", "proves_change", "failed_on_old"],
      ["test", "pkg/auth/auth_test.go::TestStillLogsIn", "does_not_prove", "passed_on_old"],
    ]);
  });

  // The ids of a file named for auth (`auth_test.go::TestX`) are no longer blanked as an "auth:" credential: the file and the name are redacted each on their own (both tests above live in pkg/auth/auth_test.go).
  it("Gradle's JUnit folder: per test, the Java class tied to its changed file", async () => {
    const testFile = "src/test/java/com/example/AuthTest.java";
    const made = await repositoryWithCandidate({ "src/main/java/com/example/Auth.java": "class Auth { /* old */ }\n" }, { "src/main/java/com/example/Auth.java": "class Auth { /* fixed */ }\n", [testFile]: "class AuthTest { @Test void rejectsBadLogin() {} }\n" });
    cleanup.push(made.directory);
    const xml = (fixed: boolean) => `<?xml version="1.0"?><testsuite name="com.example.AuthTest" tests="1"><testcase name="rejectsBadLogin()" classname="com.example.AuthTest" time="0.01">${fixed ? "" : "<failure message=\"expected: &lt;false&gt; but was: &lt;true&gt;\">org.opentest4j.AssertionFailedError: expected: &lt;false&gt; but was: &lt;true&gt;</failure>"}</testcase></testsuite>`;
    const folder = join(made.directory, "build/test-results/test");
    const runners: CheckRunners = {
      async runProjectCommand() {
        const { readFile } = await import("node:fs/promises");
        const fixed = (await readFile(join(made.directory, "src/main/java/com/example/Auth.java"), "utf8")).includes("fixed");
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, "TEST-com.example.AuthTest.xml"), xml(fixed));
        return { exitCode: fixed ? 0 : 1, timedOut: false, stdout: "", stderr: "" };
      },
      async runAgentCommand() { throw new Error("none"); },
    };
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "TEST-com.example.AuthTest.xml"), xml(true));
    const proof = await runTestProof(options(made, cmd("./gradlew", ["test"]), runners, "BUILD SUCCESSFUL"));
    expect(proof.items.map((item) => [item.granularity, item.test, item.verdict])).toEqual([["test", `${testFile}::rejectsBadLogin()`, "proves_change"]]);
  });
});
