// Never finished quietly unverified: a task with no saved, readable or planned check still has its result checked. The builder is told to find and run the repository's own tests, Rovara always reruns those commands at the end
// (the worker's `agent_commands` source, on hosted tasks too), and only when nothing ran is the result "Not verified". Everything here is exit codes and the stack-neutral detectors; no test names a language's own runner except as data.
import { describe, expect, it } from "vitest";
import { CheckEntrySchema, HowWeWorkStageSchema, VerificationResultsSchema, agentRerunOutcome, agentRerunSentence, type CheckEntry, type ProjectCommand } from "@agentx/contracts";
import { isUnreadCiNote, scanRepository, boundedReader } from "@agentx/environment";
import { FIND_TESTS_NOTE, implementPrompt, sendBackPrompt } from "../../packages/broker/src/core/build-step/prompts.js";
import { agentRerunOf, reviewOnlyMarks } from "../../packages/broker/src/core/build-step/check-results.js";
import { ranNoChecks } from "../../packages/broker/src/core/proof/agent-rerun.js";
import { checkCoverageOf } from "../../packages/broker/src/core/playbook/check-coverage.js";
import { planChecks } from "../../packages/worker/src/verification/checks.js";
import type { RecordedCommand } from "../../packages/worker/src/verification/recorder.js";

const project = (executable: string, args: string[] = []): ProjectCommand => ({ cwd: ".", executable, args, timeoutSeconds: 600 });
const recorded = (replay: string, exitCode = 0): RecordedCommand => ({ order: 0, command: replay, replay, exitCode, afterFirstEdit: false, output: "" });
const recorderOf = (runs: RecordedCommand[]) => ({ firstRuns: () => runs });
const entry = (over: Partial<CheckEntry> & Pick<CheckEntry, "label" | "after">): CheckEntry => CheckEntrySchema.parse({
  id: "agent:0", source: "agent_commands", before: "unknown", class: over.after === "passed" ? "passing" : "failing_no_before", output: "", durationMs: 1, ...over,
});

describe("the worker reruns the builder's own tests whenever no check is selected (the fallback condition)", () => {
  const runs = [recorded("pytest -q"), recorded("go test ./...")];

  it("an empty list of selected checks (what a hosted task with no saved check sends) takes the agent's commands, as does no list at all", () => {
    expect(planChecks([], recorderOf(runs)).source).toBe("agent_commands");
    expect(planChecks(undefined, recorderOf(runs)).source).toBe("agent_commands");
    expect(planChecks([], recorderOf(runs)).agentRuns?.map((run) => run.replay)).toEqual(["pytest -q", "go test ./..."]);
  });

  it("one selected check wins over the agent's commands, and nothing at all is the one case that is none", () => {
    expect(planChecks([project("npm", ["test"])], recorderOf(runs)).source).toBe("project");
    expect(planChecks([], recorderOf([])).source).toBe("none");
  });
});

describe("what the broker records of that rerun", () => {
  it("keeps each command with how its rerun ended, from the exit code alone: passed, failed or timed out, anything else unknown", () => {
    const rerun = agentRerunOf([
      entry({ id: "agent:0", label: "pytest -q", after: "passed" }), entry({ id: "agent:1", label: "go test ./...", after: "failed" }),
      entry({ id: "agent:2", label: "make test", after: "timed_out" }), entry({ id: "agent:3", label: "mvn test", after: "not_run" }),
    ]);
    expect(rerun).toEqual([{ command: "pytest -q", status: "PASS" }, { command: "go test ./...", status: "FAILED" }, { command: "make test", status: "FAILED" }, { command: "mvn test", status: "UNKNOWN" }]);
  });

  it("ignores project entries, repeats and a blank label, and records nothing at all when the builder ran no test command", () => {
    expect(agentRerunOf([])).toBeUndefined();
    expect(agentRerunOf([entry({ id: "readiness:0", source: "project", label: "npm test", after: "passed" })])).toBeUndefined();
    expect(agentRerunOf([entry({ label: "pytest", after: "passed" }), entry({ id: "agent:1", label: "pytest", after: "failed" })])).toEqual([{ command: "pytest", status: "PASS" }]);
  });

  it("redacts a secret in a command and keeps it on one line, cut to its limit", () => {
    const key = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const [kept] = agentRerunOf([entry({ label: `API_KEY=${key} pytest\n${"x".repeat(400)}`, after: "passed" })])!;
    expect(kept!.command).not.toContain(key);
    expect(kept!.command).not.toContain("\n");
    expect(kept!.command.length).toBeLessThanOrEqual(300);
  });

  it("is stored only with a review-only verification, and a verification with a rerun has no results", () => {
    const base = { candidateDigest: "a".repeat(64), producer: "w", environmentId: "e", recordedAt: "2026-12-03T00:00:00.000Z" };
    expect(VerificationResultsSchema.safeParse({ ...base, results: [], reviewOnly: true, agentRerun: [{ command: "pytest", status: "PASS" }] }).success).toBe(true);
    expect(VerificationResultsSchema.safeParse({ ...base, results: [{ checkId: "a", status: "PASS" }], agentRerun: [{ command: "pytest", status: "PASS" }] }).success).toBe(false);
  });

  it("records a rerun only from a report whose source is the builder's own commands, and only for a review-only task", () => {
    const checks = [entry({ label: "pytest -q", after: "passed" })];
    expect(reviewOnlyMarks(true, { source: "agent_commands", checks })).toEqual({ reviewOnly: true, agentRerun: [{ command: "pytest -q", status: "PASS" }] });
    expect(reviewOnlyMarks(true, { source: "project", checks })).toEqual({ reviewOnly: true });
    expect(reviewOnlyMarks(true, { checks })).toEqual({ reviewOnly: true });
    expect(reviewOnlyMarks(false, { source: "agent_commands", checks })).toEqual({});
  });

  it("a round counts as having run checks only when every rerun command passed: a failed, partly passed or absent rerun is 'no checks ran'", () => {
    expect(ranNoChecks({ reviewOnly: true, results: [], agentRerun: [{ command: "pytest", status: "PASS" }] })).toBe(false);
    expect(ranNoChecks({ reviewOnly: true, results: [], agentRerun: [{ command: "pytest", status: "FAILED" }] })).toBe(true);
    expect(ranNoChecks({ reviewOnly: true, results: [], agentRerun: [{ command: "pytest", status: "PASS" }, { command: "go test ./...", status: "UNKNOWN" }] })).toBe(true);
    expect(ranNoChecks({ reviewOnly: true, results: [] })).toBe(true);
    expect(ranNoChecks({ results: [{}] })).toBe(false);
  });
});

describe("the outcome and the sentence every surface uses", () => {
  const verification = (...statuses: Array<"PASS" | "FAILED" | "UNKNOWN">) => ({ reviewOnly: true, agentRerun: statuses.map((status, index) => ({ command: `cmd${index}`, status })) });

  it("is verified only when every command passed, partly when some did, failed when none did, and none when nothing reran", () => {
    expect(agentRerunOutcome(verification("PASS", "PASS"))).toBe("verified");
    expect(agentRerunOutcome(verification("PASS", "FAILED"))).toBe("partly");
    expect(agentRerunOutcome(verification("PASS", "UNKNOWN"))).toBe("partly");
    expect(agentRerunOutcome(verification("FAILED"))).toBe("failed");
    expect(agentRerunOutcome({ reviewOnly: true })).toBe("none");
    expect(agentRerunOutcome(undefined)).toBe("none");
    // A rerun is only believed on a review-only verification.
    expect(agentRerunOutcome({ agentRerun: [{ command: "pytest", status: "PASS" }] })).toBe("none");
  });

  it("says 'Checked by rerunning the tests Rovara found and ran: <commands>' for a full pass, and says plainly when it was not one", () => {
    expect(agentRerunSentence(verification("PASS", "PASS"))).toBe("Checked by rerunning the tests Rovara found and ran: cmd0, cmd1.");
    expect(agentRerunSentence(verification("PASS", "FAILED"))).toBe("Partly verified: Rovara reran the tests it found and ran. Passing: cmd0. Failing or not run: cmd1.");
    expect(agentRerunSentence(verification("FAILED"))).toBe("Not verified: none of the tests Rovara found and ran passed on its rerun (cmd0).");
    expect(agentRerunSentence({ reviewOnly: true })).toBeUndefined();
  });
});

describe("the builder is told to find and run the repository's tests when no check is selected", () => {
  const plan = { text: "1. Add the flag.", sha256: "f".repeat(64) };

  it("asks for the repository's own tests, then for tests of its own change, then for plain words about nothing runnable, in any language", () => {
    expect(FIND_TESTS_NOTE).toContain("find the repository's own tests");
    expect(FIND_TESTS_NOTE).toContain("write tests for your change");
    expect(FIND_TESTS_NOTE).toContain("say so plainly");
    expect(FIND_TESTS_NOTE).toContain("AgentX reruns the test commands you run yourself");
    // Stack neutral: no language's runner is named.
    expect(FIND_TESTS_NOTE).not.toMatch(/\b(?:npm|pytest|cargo|gradle|maven|jest|rspec|go test)\b/iu);
  });

  it("is in the first run and in a send-back only for a task with no selected check; the prompt of a task with checks is as it was", () => {
    expect(implementPrompt(plan, true, true)).toContain(FIND_TESTS_NOTE);
    expect(implementPrompt(plan, false, true)).toContain(FIND_TESTS_NOTE);
    expect(implementPrompt(plan)).not.toContain(FIND_TESTS_NOTE);
    expect(implementPrompt(plan, true, false)).toBe(implementPrompt(plan));
    const back = { problems: "A review found a bug.", plan, constraints: "" };
    expect(sendBackPrompt({ ...back, findTests: true })).toContain(FIND_TESTS_NOTE);
    expect(sendBackPrompt(back)).not.toContain(FIND_TESTS_NOTE);
  });
});

describe("How we work's Check step: can Rovara run any check, and which CI steps it could not read", () => {
  const scan = (over: Record<string, unknown> = {}) => ({ repo: "api", commit: "a".repeat(40), state: "read", scannerVersion: "1", digest: "d", ecosystems: [], install: [], checks: [], versions: [], browserDownloads: [], registries: [], notes: [], ...over }) as never;
  const found = { id: "unit", label: "Tests", text: "make test", kind: "test", source: { kind: "scan" } };

  it("a saved check, or a detector's check in any repository, means Rovara can run something", () => {
    expect(checkCoverageOf(1, undefined)).toEqual({ runnable: true, unread: [] });
    expect(checkCoverageOf(0, [scan(), scan({ repo: "web", checks: [found] })])).toEqual({ runnable: true, unread: [] });
  });

  it("no saved check and every repository read in full with no detector check is the one case that warns", () => {
    expect(checkCoverageOf(0, [scan(), scan({ repo: "web" })])).toEqual({ runnable: false, unread: [] });
  });

  it("says nothing about running when it could not tell: no scan, a repository it could not read or read only in part", () => {
    expect(checkCoverageOf(0, undefined)).toBeUndefined();
    expect(checkCoverageOf(0, [])).toBeUndefined();
    expect(checkCoverageOf(0, [scan(), scan({ repo: "web", state: "unavailable" })])).toBeUndefined();
    expect(checkCoverageOf(0, [scan({ state: "partial" })])).toBeUndefined();
  });

  it("lists the CI steps it could not read, with the repository, and only those notes", () => {
    const notes = ["one step in .github/workflows/ci.yml was not read, because it's a shell script rather than a single command.", ".gitlab-ci.yml was not read. Rovara reads GitHub Actions files only for now.", "The node reader could not finish."];
    const coverage = checkCoverageOf(0, [scan({ notes })]);
    expect(coverage).toEqual({ runnable: false, unread: [`api: ${notes[0]}`, `api: ${notes[1]}`] });
    // Unread steps are listed even when the answer is open.
    expect(checkCoverageOf(0, [scan({ state: "partial", notes })])).toEqual({ unread: [`api: ${notes[0]}`, `api: ${notes[1]}`] });
  });

  it("the stage's own schema takes the field on the check stage and nothing else is added to the contract", () => {
    const base = { id: "check", name: "Check", kind: "check", who: { model: { value: null, source: "rovara", locked: false }, thinking: { value: null, source: "rovara", locked: false }, differentCompanyFrom: { value: [], source: "rovara", locked: false } },
      knows: { instructions: [] }, may: { tools: { value: null, source: "rovara", locked: false }, readOnly: false }, checked: { items: [] }, evidence: { items: [] }, approves: { items: [] } };
    expect(HowWeWorkStageSchema.safeParse({ ...base, checkCoverage: { runnable: false, unread: ["api: .gitlab-ci.yml was not read. Rovara reads GitHub Actions files only for now."] } }).success).toBe(true);
    expect(HowWeWorkStageSchema.safeParse({ ...base, checkCoverage: { runnable: false, unread: [], extra: 1 } }).success).toBe(false);
  });
});

describe("the free scan names every CI step it could not read", () => {
  const reader = (files: Record<string, string>) => boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader;
  const scan = (files: Record<string, string>) => scanRepository(reader(files), { repo: "svc", commit: "c".repeat(40) });
  const workflow = (run: string) => `name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n${run.split("\n").map((line) => `          ${line}`).join("\n")}\n`;
  const manifest = { "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) };

  it("a step that looks like a check but uses shell syntax is named, in fixed words, and a plain one is not", async () => {
    const shell = await scan({ ...manifest, ".github/workflows/ci.yml": workflow("npm test | tee out.txt") });
    expect(shell.notes.filter(isUnreadCiNote)).toEqual(["one step in .github/workflows/ci.yml was not read, because it's a shell script rather than a single command."]);
    const plain = await scan({ ...manifest, ".github/workflows/ci.yml": workflow("npm test") });
    expect(plain.notes.filter(isUnreadCiNote)).toEqual([]);
    // A shell line that is not a check (an echo) is not an unread check.
    expect((await scan({ ...manifest, ".github/workflows/ci.yml": workflow('echo "hello $USER"') })).notes.filter(isUnreadCiNote)).toEqual([]);
  });

  it("names the step when its name is plain and safe to print, and leaves a name out that could hold a secret", async () => {
    const named = (name: string) => `name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: ${name}\n        run: npm test | tee out.txt\n`;
    expect((await scan({ ...manifest, ".github/workflows/ci.yml": named("Run unit tests") })).notes.filter(isUnreadCiNote)).toEqual(['the step "Run unit tests" in .github/workflows/ci.yml was not read, because it\'s a shell script rather than a single command.']);
    const hidden = (await scan({ ...manifest, ".github/workflows/ci.yml": named("run with ghp_abcdefghijklmnopqrstuvwxyz0123456789") })).notes.filter(isUnreadCiNote);
    expect(hidden).toEqual(["one step in .github/workflows/ci.yml was not read, because it's a shell script rather than a single command."]);
    expect(JSON.stringify(hidden)).not.toContain("ghp_");
  });

  it("a CI system Rovara does not read at all is named too, for each such file", async () => {
    const result = await scan({ ...manifest, ".gitlab-ci.yml": "test:\n  script: [npm test]\n", Jenkinsfile: "pipeline {}" });
    expect(result.notes.filter(isUnreadCiNote)).toEqual([".gitlab-ci.yml was not read. Rovara reads GitHub Actions files only for now.", "Jenkinsfile was not read. Rovara reads GitHub Actions files only for now."]);
  });

  it("is the same for a repository the detectors know nothing about: a notice is not a language rule", async () => {
    const result = await scan({ "README.md": "hello", "main.zig": "pub fn main() void {}", ".circleci/config.yml": "version: 2.1" });
    expect(result.checks).toEqual([]);
    expect(result.notes.filter(isUnreadCiNote)).toEqual([".circleci/config.yml was not read. Rovara reads GitHub Actions files only for now."]);
  });
});
