// Beta 12-13: npm (10.9+) stopped on `double-loading config "/dev/null" as "global", previously loaded as "user"` before it read package.json, and every npm check read "fails on the change" (Proven 0 of 6, 6 failed).
// A tool that stops on its own configuration read nothing of the project: the check could not run, and the change cannot be the cause. A check that PASSED on the unchanged code stays the change's failure (the rule above all others).
import { describe, expect, it } from "vitest";
import { reportsOnlyToolStartupFailures, verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { CheckEntrySchema } from "@agentx/contracts";
import { planChecks, runChecks, type CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { GRADLE_DAEMON_BROKEN_REASON, TOOL_STARTUP_BROKEN_REASON, gradleDaemonBrokenReason, proofRefusalReason, toolStartupBrokenReason } from "../../packages/broker/src/core/build-step/couldnt-run.js";

const NPM_OUTPUT = "npm error Exit prior to config file resolving\nnpm error cause\nnpm error double-loading config \"/dev/null\" as \"global\", previously loaded as \"user\"\n";
const NPM_PLAIN = "Exit prior to config file resolving\ncause\ndouble-loading config \"/dev/null\" as \"global\", previously loaded as \"user\"\n";
const check = { id: "detected-1", command: { executable: "npm", args: ["test"], cwd: "repo/demo" } };
const entry = (over: Record<string, unknown>) => ({ id: "readiness:0", label: "npm test", source: "project", before: "failed", after: "failed", class: "already_failing", output: NPM_OUTPUT, exitCode: 1, durationMs: 5, ...over });

describe("a tool that stops on its own configuration is a check that could not run", () => {
  it("reads npm's config errors, and nothing else", () => {
    expect(toolStartupBrokenReason("npm", NPM_OUTPUT)).toBe(TOOL_STARTUP_BROKEN_REASON);
    // npm 10.9.9 (Node 22.24.0), as it really prints it: no prefix, before its logger starts
    expect(toolStartupBrokenReason("npx", NPM_PLAIN)).toBe(TOOL_STARTUP_BROKEN_REASON);
    expect(toolStartupBrokenReason("npm", "Exit prior to config file resolving\ncause\n")).toBe(TOOL_STARTUP_BROKEN_REASON);
    expect(toolStartupBrokenReason("npm", "FAIL src/a.test.ts\nAssertionError: expected 1 to be 2\n")).toBeUndefined();
    expect(toolStartupBrokenReason("npm", "expected the text 'double-loading config' to be shown")).toBeUndefined();
  });
  it("never reads the project's own output as npm's startup error (a real failure cannot dodge into couldn't-run)", () => {
    // a test that prints npm's words among its own output
    expect(toolStartupBrokenReason("npm", `FAIL src/a.test.ts\n${NPM_PLAIN}AssertionError: expected 1 to be 2\n`)).toBeUndefined();
    expect(toolStartupBrokenReason("npm", `${NPM_PLAIN}FAIL src/a.test.ts\n`)).toBeUndefined();
    expect(toolStartupBrokenReason("npm", `${NPM_PLAIN}Tests: 1 failed, 3 passed\n`)).toBeUndefined();
    // npm started the project's script (its `>` header), and the script printed the words
    expect(toolStartupBrokenReason("npm", `> demo@1.0.0 test\n> node t.js\n\n${NPM_PLAIN}`)).toBeUndefined();
    // the words, but not first
    expect(toolStartupBrokenReason("npm", `cause\n${NPM_PLAIN}`)).toBeUndefined();
    // a program that is not npm by plain name: the repository's own file, or another runner
    for (const executable of ["./bin/npm", "node_modules/.bin/npm", "/workspace/repo/npm", "node", "pnpm", "sh"]) expect(toolStartupBrokenReason(executable, NPM_PLAIN), executable).toBeUndefined();
  });
  it("a project check that prints npm's words in its own failure stays a failure of the change", () => {
    for (const command of [{ executable: "node", args: ["t.js"], cwd: "repo/demo" }, { executable: "./bin/npm", args: ["test"], cwd: "repo/demo" }]) {
      const [result] = verificationResultsOf([{ id: "detected-1", command }], [entry({ before: "unknown", class: "failing_no_before", output: NPM_PLAIN }) as never]);
      expect(result?.status).toBe("FAILED");
      expect((result as { broken?: true }).broken, command.executable).toBeUndefined();
    }
    const [mixed] = verificationResultsOf([check], [entry({ before: "unknown", class: "failing_no_before", output: `${NPM_PLAIN}FAIL a.test.ts\nAssertionError: expected 1 to be 2\n` }) as never]);
    expect((mixed as { broken?: true }).broken).toBeUndefined();
  });
  it("a failing npm check with that output could not run, whether the unchanged code failed or was not measured", () => {
    for (const over of [{}, { before: "unknown", class: "failing_no_before" }, { before: "unknown", class: "failing_no_before", output: NPM_PLAIN }]) {
      const [result] = verificationResultsOf([check], [entry(over) as never]);
      expect(result, JSON.stringify(over)).toMatchObject({ status: "FAILED", broken: true, reason: TOOL_STARTUP_BROKEN_REASON });
      // "broken" with a reason is how a check that could not run is recorded (it is not the change's failure, so it keeps no output tail and is not "already failing")
      expect((result as { outputTail?: string; alreadyFailing?: true }).outputTail).toBeUndefined();
      expect((result as { alreadyFailing?: true }).alreadyFailing).toBeUndefined();
    }
  });
  it("a check that passed on the unchanged code stays the change's failure, whatever its output says", () => {
    const [result] = verificationResultsOf([check], [entry({ before: "passed", class: "regression" }) as never]);
    expect(result?.status).toBe("FAILED");
    expect((result as { broken?: true }).broken).toBeUndefined();
  });
  it("an ordinary failing test is still a failure of the change", () => {
    const [result] = verificationResultsOf([check], [entry({ before: "unknown", class: "failing_no_before", output: "FAIL a.test.ts\nAssertionError: expected 1 to be 2\n" }) as never]);
    expect(result?.status).toBe("FAILED");
    expect((result as { broken?: true }).broken).toBeUndefined();
  });
});

describe("Gradle's daemon that never got to run the build is a check that could not run (beta trial 4)", () => {
  const DAEMON = "Starting a Gradle Daemon, 1 incompatible and 2 stopped Daemons could not be reused, use --status for details\n";
  const gradle = { id: "detected-1", command: { executable: "./gradlew", args: ["test"], cwd: "repo/demo" } };
  const gradleEntry = (over: Record<string, unknown>) => ({ id: "readiness:0", label: "./gradlew test", source: "project", before: "unknown", after: "unknown", class: "not_rerun", output: DAEMON, exitCode: null, durationMs: 5, ...over });

  it("reads only the daemon's own lines, with no test run", () => {
    expect(gradleDaemonBrokenReason(DAEMON)).toBe(GRADLE_DAEMON_BROKEN_REASON);
    expect(gradleDaemonBrokenReason(`${DAEMON}Gradle build daemon disappeared unexpectedly (it may have been killed or may have crashed)\n`)).toBe(GRADLE_DAEMON_BROKEN_REASON);
    expect(toolStartupBrokenReason("./gradlew", DAEMON, true)).toBe(GRADLE_DAEMON_BROKEN_REASON);
    expect(toolStartupBrokenReason("gradle", "Starting a Gradle Daemon (subsequent builds will be faster)\n")).toBe(GRADLE_DAEMON_BROKEN_REASON);
  });
  it("the repository's own wrapper script counts only when the unchanged code was measured failing too: the change may have edited it to print the daemon's lines", () => {
    expect(toolStartupBrokenReason("./gradlew", DAEMON)).toBeUndefined();
    expect(toolStartupBrokenReason("gradlew", DAEMON)).toBeUndefined();
    for (const executable of ["./bin/gradle", "build/gradlew", "/workspace/repo/gradlew", "sh", "java"]) expect(toolStartupBrokenReason(executable, DAEMON, true), executable).toBeUndefined();
    const ran = { id: "readiness:0", label: "./gradlew test", source: "project", after: "failed", output: DAEMON, exitCode: 1, durationMs: 5 };
    // Not measured on the unchanged code: the wrapper's words are the change's failure.
    const [unmeasured] = verificationResultsOf([gradle], [{ ...ran, before: "unknown", class: "failing_no_before" } as never]);
    expect(unmeasured?.status).toBe("FAILED");
    expect((unmeasured as { broken?: true }).broken).toBeUndefined();
    // Failed the same way on the unchanged code: the daemon, not the change.
    const [both] = verificationResultsOf([gradle], [{ ...ran, before: "failed", class: "already_failing" } as never]);
    expect(both).toMatchObject({ status: "FAILED", broken: true, reason: GRADLE_DAEMON_BROKEN_REASON });
    // The image's own gradle by name, not measured: the daemon (the project cannot make the program print only those lines without a regression class).
    const [image] = verificationResultsOf([{ ...gradle, command: { ...gradle.command, executable: "gradle" } }], [{ ...ran, before: "unknown", class: "failing_no_before" } as never]);
    expect(image).toMatchObject({ status: "FAILED", broken: true, reason: GRADLE_DAEMON_BROKEN_REASON });
    // A check that passed before is the change's, whatever program.
    const [regressed] = verificationResultsOf([{ ...gradle, command: { ...gradle.command, executable: "gradle" } }], [{ ...ran, before: "passed", class: "regression" } as never]);
    expect((regressed as { broken?: true }).broken).toBeUndefined();
  });
  it("never reads a build that did something: a failing test, a compile error, a test that ran, or a line that is not the daemon's", () => {
    expect(gradleDaemonBrokenReason("")).toBeUndefined();
    expect(gradleDaemonBrokenReason(`${DAEMON}> Task :test FAILED\n`)).toBeUndefined();
    expect(gradleDaemonBrokenReason(`${DAEMON}5 tests completed, 1 failed\n`)).toBeUndefined();
    expect(gradleDaemonBrokenReason(`${DAEMON}BUILD SUCCESSFUL in 3s\n3 tests completed\n`)).toBeUndefined();
    expect(gradleDaemonBrokenReason("Gradle build daemon disappeared unexpectedly after a test printed it\nAssertionError\n")).toBeUndefined();
    expect(toolStartupBrokenReason("node", DAEMON)).toBeUndefined();
  });
  it("a check left without a result by that reads couldn't-run with the reason, and the report is not a runner that failed", () => {
    expect(reportsOnlyToolStartupFailures([gradleEntry({}) as never, gradleEntry({ id: "readiness:1", after: "not_run" }) as never])).toBe(true);
    expect(reportsOnlyToolStartupFailures([gradleEntry({}) as never, gradleEntry({ output: "FAIL a\n" }) as never])).toBe(false);
    expect(reportsOnlyToolStartupFailures([])).toBe(false);
    const [result] = verificationResultsOf([gradle], [gradleEntry({}) as never]);
    expect(result).toMatchObject({ status: "FAILED", broken: true, reason: GRADLE_DAEMON_BROKEN_REASON });
    // Only for Gradle by name: another program's unrun check stays UNKNOWN.
    const [other] = verificationResultsOf([{ ...gradle, command: { ...gradle.command, executable: "node" } }], [gradleEntry({}) as never]);
    expect(other?.status).toBe("UNKNOWN");
    // A check that ran (a verdict, whatever the output) is the change's, never the daemon's
    const [ran] = verificationResultsOf([gradle], [gradleEntry({ before: "passed", after: "failed", class: "regression" }) as never]);
    expect((ran as { broken?: true }).broken).toBeUndefined();
  });
});

describe("a command the proof did not start for want of a toolchain reads couldn't-run with the worker's words (beta trial 4: go.mod needs Go 1.27.5, the image has 1.26.12)", () => {
  const REFUSED = "couldn't run: needs Go 1.27.5; Rovara offers Go 1.26.12\n";
  const goCheck = { id: "detected-1", command: { executable: "go", args: ["test", "./..."], cwd: "repo/demo" } };
  const SENTENCE = "needs Go 1.27.5; Rovara offers Go 1.26.12";
  const refusedEntry = (over: Record<string, unknown>) => ({ id: "readiness:0", label: "go test ./...", source: "project", before: "unknown", after: "failed", class: "failing_no_before", output: REFUSED, exitCode: 1, durationMs: 5, toolchainRefused: SENTENCE, ...over });
  const marked = (output: string, toolchainRefused: string | undefined = SENTENCE) => ({ output, toolchainRefused });

  it("reads one refusal line, the one the worker marked, and nothing else", () => {
    expect(proofRefusalReason(marked(REFUSED))).toBe(SENTENCE);
    expect(proofRefusalReason(marked("couldn't run: needs Gradle 8.14; Rovara could not provide it", "needs Gradle 8.14; Rovara could not provide it"))).toBe("needs Gradle 8.14; Rovara could not provide it");
    expect(proofRefusalReason(marked(`${REFUSED}--- FAIL: TestX\n`))).toBeUndefined();
    expect(proofRefusalReason(marked("couldn't run: pnpm isn't installed\n"))).toBeUndefined();
    expect(proofRefusalReason(marked("ok  \texample.com/x\t0.1s\ncouldn't run: needs Go 1.27.5; Rovara offers Go 1.26.12\n"))).toBeUndefined();
    expect(proofRefusalReason(marked(""))).toBeUndefined();
  });
  it("output alone never decides it: a project's test that prints the refusal line and exits 1 stays the change's failure", () => {
    expect(proofRefusalReason({ output: REFUSED })).toBeUndefined();
    expect(proofRefusalReason(marked(REFUSED, ""))).toBeUndefined();
    // The worker refused something else: the output is not its refusal.
    expect(proofRefusalReason(marked(REFUSED, "needs Go 1.30.0; Rovara offers Go 1.26.12"))).toBeUndefined();
    const [faked] = verificationResultsOf([goCheck], [refusedEntry({ toolchainRefused: undefined }) as never]);
    expect(faked?.status).toBe("FAILED");
    expect((faked as { broken?: true }).broken).toBeUndefined();
    expect((faked as { reason?: string }).reason).toBeUndefined();
  });
  it("the check could not run, with the reason; it is not the change's failure or 'already failing'", () => {
    for (const over of [{}, { before: "failed", class: "already_failing" }]) {
      const [result] = verificationResultsOf([goCheck], [refusedEntry(over) as never]);
      expect(result, JSON.stringify(over)).toMatchObject({ status: "FAILED", broken: true, reason: "needs Go 1.27.5; Rovara offers Go 1.26.12" });
      expect((result as { outputTail?: string }).outputTail).toBeUndefined();
      expect((result as { alreadyFailing?: true }).alreadyFailing).toBeUndefined();
    }
  });
  it("the worker marks only the command its own proof-tool decision refused: a command that printed the same words is not marked", async () => {
    const runners = (refusedOne: boolean): CheckRunners => ({
      runProjectCommand: () => Promise.resolve({ exitCode: 1, timedOut: false, stdout: "", stderr: REFUSED, ...(refusedOne ? { refused: SENTENCE } : {}) }),
      runAgentCommand: () => Promise.resolve({ exitCode: 0, timedOut: false, output: "" }),
    });
    const plan = planChecks([{ cwd: ".", executable: "go", args: ["test", "./..."], timeoutSeconds: 60 }], { firstRuns: () => [] });
    const options = { budgetMs: 600_000, signal: new AbortController().signal };
    const [refused] = (await runChecks(plan, runners(true), options)).entries;
    expect(CheckEntrySchema.parse(refused)).toMatchObject({ after: "failed", toolchainRefused: SENTENCE });
    expect(verificationResultsOf([goCheck], [refused!])).toMatchObject([{ status: "FAILED", broken: true, reason: SENTENCE }]);
    const [printed] = (await runChecks(plan, runners(false), options)).entries;
    expect(printed?.toolchainRefused).toBeUndefined();
    expect((verificationResultsOf([goCheck], [printed!])[0] as { broken?: true }).broken).toBeUndefined();
  });
  it("a check that passed on the unchanged code stays the change's failure, whatever the output says", () => {
    const [result] = verificationResultsOf([goCheck], [refusedEntry({ before: "passed", class: "regression" }) as never]);
    expect((result as { broken?: true }).broken).toBeUndefined();
  });
});
