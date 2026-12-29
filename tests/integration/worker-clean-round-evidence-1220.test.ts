// Batch RE (owner 12-20, DEEP-CHECK-FU-1220 Issue 2): a NORMAL task (a coding run, no e2e checks, so no CHECKS stage) keeps the per-test file names the run-inclusion proof reads.
// The beta shape, for real: the project's own `npm run test`, whose script is `node --test "test/*.test.js"` (5 tests), the builder adds lib/clamp.js and test/clamp.test.js, the checks pass, the new tests are compared with the original code in a clean proof
// round, and that round's own per-test report (Rovara's node:test reporter, real Node) reaches the worker's `evidence-raw.json`, which the broker's proof table reads as "Proven: shown by the run".
// The round itself is a stand-in with the real round's contract (`runners`, `reports()`, `notes()`, `close()`): a real container is not available offline; the commands, the reports and the runs on the original code are real.
// Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { EVIDENCE_RAW_ARTIFACT, EvidenceRawSchema, PROOF_RULES_VERSION, TEST_PROOF_ARTIFACT, TestProofSchema, type CommandRun, type PlanClaim, type PlanDocument, type ProjectCommand, type WorkerInvocation } from "../../packages/contracts/src/index.js";
import type { WorkerArtifact } from "../../packages/worker/src/artifacts.js";
import type { WorkerEvent } from "../../packages/worker/src/events.js";
import { createDefaultPiSessionAdapter, type PiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { runTaskInvocation } from "../../packages/worker/src/run-task.js";
import { projectCheckKey } from "../../packages/worker/src/verification/check-history.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { runWithReport, type RunOutput } from "../../packages/worker/src/verification/runner-reports.js";
import type * as ProofRoundWiring from "../../packages/worker/src/proof-round-wiring.js";
import type * as WorkspaceReports from "../../packages/worker/src/verification/workspace-reports.js";
import { buildProofTable, type ProofTableInput } from "../../packages/broker/src/core/proof/proof-table.js";
import { RUN_RECORD_WORDS } from "../../packages/contracts/src/run-record-proof.js";
import { createFixtureDirectory } from "../fixtures/index.js";
import { FAUX_MODEL, fauxModelRuntime } from "../support/faux-model.js";

// The seams of the offline run: the runners the test hands the worker are "injected", which turns off both the agent's sandbox reports and the clean round (they need a real container). The stand-ins give back the two a real
// worker has: a clean round made over the same real-Node runner, and no reports from the agent's sandbox (`reports()` is empty, as on the beta task).
const seam = vi.hoisted(() => ({ makeRound: undefined as undefined | (() => { round: unknown } | { reason: string }) }));
vi.mock("../../packages/worker/src/proof-round-wiring.js", async (importOriginal) => ({ ...(await importOriginal<typeof ProofRoundWiring>()), cleanRoundMakerOf: () => () => seam.makeRound!() }));
vi.mock("../../packages/worker/src/verification/workspace-reports.js", async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspaceReports>();
  return { ...actual, workspaceReportsFor: (base: CheckRunners) => ({ runners: base, reports: () => [], newRound: () => undefined, originalCode: <T>(provider: T) => provider }) };
});

const execute = promisify(execFile);
const NODE_BIN = dirname(process.execPath);
const DONE = "Rovara result: done";
const DIGEST = "d".repeat(64);
const NEW_FILE = "test/clamp.test.js";
const OLD_NAMES = ["adds", "subtracts", "multiplies", "divides", "negates"];
const NEW_NAMES = ["clamp below", "clamp above", "clamp inside"];
/** The project's own check, as Get ready verified it: `npm run test`, whose script is `node --test "test/*.test.js"`. */
const TEST_SCRIPT = 'node --test "test/*.test.js"';
const TEST_COMMAND: ProjectCommand = { cwd: "app", executable: "npm", args: ["run", "test"], timeoutSeconds: 120 };
const gitIn = (directory: string, ...args: string[]): string => execFileSync("git", ["-C", directory, "-c", "user.name=AgentX Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
const testFile = (names: string[], from = "../lib/math.js", symbol = "add"): string => `const { test } = require("node:test");\nconst assert = require("node:assert/strict");\nconst { ${symbol} } = require(${JSON.stringify(from)});\n${names.map((name) => `test(${JSON.stringify(name)}, () => { assert.equal(${symbol}(1, 1), 2); });`).join("\n")}\n`;

/** A workspace root whose manifest names one committed repository `app`: the project's own `node --test` with 5 passing tests. */
async function workspace(): Promise<string> {
  const rootPath = await realpath(await createFixtureDirectory("agentx-clean-evidence-"));
  const repository = join(rootPath, "app");
  await mkdir(join(rootPath, ".agentx"));
  for (const [path, text] of Object.entries({ "package.json": JSON.stringify({ name: "clamp-fixture", scripts: { test: TEST_SCRIPT } }), "lib/math.js": "exports.add = (a, b) => a + b;\n", "test/math.test.js": testFile(OLD_NAMES), "README.md": "fixture\n" })) {
    await mkdir(dirname(join(repository, path)), { recursive: true });
    await writeFile(join(repository, path), text);
  }
  execFileSync("git", ["init", "-q", repository]);
  gitIn(repository, "add", ".");
  gitIn(repository, "commit", "-qm", "fixture");
  await writeFile(join(rootPath, ".agentx/preparation-manifest.json"), JSON.stringify({
    schemaVersion: 2, projectName: "verify", projectRevision: 1,
    repositories: [{ name: "app", path: "app", defaultBranch: "main", resolvedCommit: gitIn(repository, "rev-parse", "HEAD"), resolvedAt: new Date().toISOString(), completedAt: new Date().toISOString() }],
    completedSetupSteps: [], readinessResults: [], readinessCommandKeys: [projectCheckKey(TEST_COMMAND)], creationIdentity: "fixture", arch: process.arch, complete: true, updatedAt: new Date().toISOString(),
  }));
  return rootPath;
}

/** The runners of the project's own commands with real Node: the command exactly as given, Rovara's reporter asked for through the run's environment (`runWithReport`), the structured report of the last command kept. */
function nodeRunners(rootPath: string, reportRows?: CommandRun[]): CheckRunners {
  let last: CommandRun["report"] | undefined;
  let current: string | undefined;
  return {
    beginCheck(checkId) { current = checkId; },
    lastReport: () => last,
    async runProjectCommand(command): Promise<RunOutput> {
      const reportsRoot = await mkdtemp(join(await realpath(tmpdir()), "clean-evidence-reports-"));
      const { result, report } = await runWithReport({
        command, folders: { rootPath, reportsRoot },
        run: async (flagged) => {
          const env: Record<string, string | undefined> = { ...process.env, PATH: `${NODE_BIN}:${process.env["PATH"] ?? ""}`, ...(flagged.env ?? {}) };
          if (flagged.env?.["NODE_OPTIONS"] === undefined) delete env["NODE_OPTIONS"];
          try {
            const { stdout, stderr } = await execute(flagged.executable, [...flagged.args], { cwd: join(rootPath, flagged.cwd), env, timeout: flagged.timeoutSeconds * 1000 });
            return { exitCode: 0, timedOut: false, stdout, stderr };
          } catch (error) {
            const failed = error as { code?: number; stdout?: string; stderr?: string; killed?: boolean };
            return { exitCode: typeof failed.code === "number" ? failed.code : null, timedOut: failed.killed === true, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
          }
        },
      });
      last = report;
      // As the round keeps its rows: the first run of a check, the head side.
      if (reportRows !== undefined && current !== undefined && report !== undefined && !reportRows.some((row) => row.checkId === current)) reportRows.push({ checkId: current, side: "head", exitCode: result.exitCode, report });
      current = undefined;
      return result;
    },
    async runAgentCommand() { throw new Error("no agent commands in a project-check proof"); },
  };
}

const fileOf = (path: string, content: string) => fauxToolCall("write", { path, content }, { id: `write-${path}` });
const CLAMP_SOURCE = "exports.clamp = (value, min, max) => Math.min(max, Math.max(min, value));\n";
const clampTests = (assertion: string) => `const { test } = require("node:test");\nconst assert = require("node:assert/strict");\nconst { clamp } = require("../lib/clamp.js");\n${NEW_NAMES.map((name) => `test(${JSON.stringify(name)}, () => { ${assertion} });`).join("\n")}\n`;
const writes = fauxAssistantMessage([fileOf("app/lib/clamp.js", CLAMP_SOURCE), fileOf(`app/${NEW_FILE}`, clampTests("assert.equal(clamp(5, 0, 10), 5);"))], { stopReason: "toolUse" });
/** Tests that never call the new code: they pass on the original code too, so the builder is given one more turn (fail before, pass after). */
const UNPROVING_TESTS = `const { test } = require("node:test");\nconst assert = require("node:assert/strict");\n${NEW_NAMES.map((name) => `test(${JSON.stringify(name)}, () => { assert.equal(1, 1); });`).join("\n")}\n`;
const writesUnprovingTests = fauxAssistantMessage([fileOf("app/lib/clamp.js", CLAMP_SOURCE), fileOf(`app/${NEW_FILE}`, UNPROVING_TESTS)], { stopReason: "toolUse" });

/** A normal task: a coding run (IMPLEMENT) that the broker asked for `newTests`, with no e2e checks and no `evidenceCapture`. `rounds`: how the clean round is made, for each comparison in turn. */
async function normalTask(rounds: Array<"clean" | "none">, steps: FauxResponseStep[] = [writes, fauxAssistantMessage(`Added clamp with tests.\n${DONE}`)], planMarkdown?: string) {
  const { modelRuntime, faux } = await fauxModelRuntime();
  faux.setResponses(steps);
  const base = createDefaultPiSessionAdapter({ modelRuntime: async () => ({ runtime: modelRuntime, model: FAUX_MODEL }) });
  const shell: BashOperations = { exec: async (_command, _cwd, options) => { options.onData(Buffer.from("ok\n")); return { exitCode: 0 }; } };
  const piAdapter: PiSessionAdapter = { create: (input) => base.create({ ...input, bashOperations: shell }) };
  const rootPath = await workspace();
  const rows: CommandRun[] = [];
  let made = 0;
  seam.makeRound = () => (rounds[Math.min(made++, rounds.length - 1)] === "none" ? { reason: "this worker has no task sandbox image to make a clean copy with" }
    : { round: { runners: nodeRunners(rootPath, rows), reports: () => [...rows], notes: () => [], close: () => Promise.resolve() } });
  const invocation: Extract<WorkerInvocation, { kind: "task" }> = {
    protocolVersion: 1, kind: "task", operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
    payload: { conversationId: randomUUID(), prompt: "add clamp with tests", readiness: [TEST_COMMAND], workflowMode: "IMPLEMENT", checkReportNewTests: true, ...(planMarkdown === undefined ? {} : { workflowApprovedPlan: { markdown: planMarkdown, sha256: "a".repeat(64), ownerInstructions: [] } }) },
  };
  const events: WorkerEvent[] = [];
  const artifacts: WorkerArtifact[] = [];
  await runTaskInvocation(invocation, {
    rootPath, model: FAUX_MODEL, piAdapter, checkRunners: nodeRunners(rootPath),
    eventSink: async (batch) => { events.push(...batch); },
    artifactSink: async (artifact) => { artifacts.push(artifact); },
  });
  const named = (name: string) => artifacts.filter((artifact) => artifact.name === name);
  return { artifacts, named, events, rows, comparisons: made };
}

// ---- the broker's half: the proof table of the beta plan, with the per-test names the kept evidence holds for the project's required check
const plan = (): PlanDocument => ({
  schemaVersion: 1, title: "Clamp", why: [{ text: "Add clamp with tests.", author: "w" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "3", text: "The clamp tests run as part of the project's test command.", kind: "run-inclusion" } as PlanClaim],
  checks: { proposed: [], alsoRun: [{ id: "required-1", label: "npm run test", kind: "test", command: { executable: "npm", args: ["run", "test"], cwd: ".", timeoutSeconds: 300 } }], proves: { "required-1": ["3"] }, expectOnBase: {} },
} as unknown as PlanDocument);
const control = { checkId: "readiness:0", command: "check", after: "passed", exitCode: 0, tests: "read", keptPassed: [], keptPassedCount: 5, controlPassedCount: 5, headPassedCount: 8, controlFailed: [], controlFailedCount: 0, regressedCount: 0 };
const inclusionRow = (names: ReadonlyArray<{ name: string; status: string }> | undefined) => {
  const states = [{ repository: "o/clamp", path: "lib/clamp.js", state: "added" as const }, { repository: "o/clamp", path: NEW_FILE, state: "added" as const }];
  const table: ProofTableInput = {
    plan: plan(), checkResults: [{ checkId: "required-1", status: "PASS", testsRan: 8 }], scenarioRows: [], candidateDigest: DIGEST, recordedCheckIds: ["required-1"],
    testProof: { schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: DIGEST, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 1, items: [], controlRuns: [control] } as never,
    changedTestFiles: [{ repository: "o/clamp", path: NEW_FILE }] as never, changeFileList: states.map(({ repository, path }) => ({ repository, path })), changeFileStates: states,
    ...(names === undefined ? {} : { suiteTestNames: new Map([["required-1", names]]) }),
  };
  return buildProofTable(table).rows.find((entry) => entry.claimId === "3")!;
};
/** What the broker reads from the worker's `evidence-raw.json`: each check's per-test names (proof-section.ts `runRecordFactsOf`), for the required check. */
const namesOf = (artifact: WorkerArtifact | undefined) => {
  if (artifact === undefined) return undefined;
  const raw = EvidenceRawSchema.parse(JSON.parse(artifact.content));
  return (raw.checks.find((check) => check.checkId === "readiness:0")?.tests?.names ?? []).filter((name) => name.unlisted !== true).map((name) => ({ name: name.name, status: name.status }));
};

describe("the plan's test names reach the clean comparison (review 1229)", () => {
  // Kills: `plannedTests` left out in run-task.ts, build-test-proof-run.ts or clean-build-proof.ts.
  it("the test the plan names is the first kept test, although it is the last of the report", async () => {
    const last = OLD_NAMES.at(-1)!;
    const keptOf = async (markdown?: string) => TestProofSchema.parse(JSON.parse((await normalTask(["clean"], undefined, markdown)).named(TEST_PROOF_ARTIFACT).at(-1)!.content)).controlRuns?.[0]?.keptPassed;
    const without = await keptOf();
    expect(without).toHaveLength(OLD_NAMES.length);
    expect(without?.[0]).not.toContain(last);
    expect((await keptOf(`# Plan\n\n## Tests named for each requirement\n- Requirement 1: \`${last}\`\n`))?.[0]).toContain(last);
  }, 120_000);
});

describe("a normal task (no CHECKS stage): the clean round's per-test report reaches the evidence", () => {
  // Kills: the coding run keeping no evidence-raw at all (the worker called `saveEvidenceRaw` only in the CHECKS stage), so the pack held no per-test file names and the run-inclusion row never read Proven; and a report that is read but
  // whose test ids lose their file (node's old junit reporter).
  it("`npm run test` = `node --test \"test/*.test.js\"`: 5 tests become 8 with a new file, and the run-inclusion row reads Proven: shown by the run", async () => {
    const task = await normalTask(["clean"]);
    // The task is a coding run with no e2e stage: the clean round compared the new tests and saved the comparison.
    expect(TestProofSchema.parse(JSON.parse(task.named(TEST_PROOF_ARTIFACT).at(-1)!.content))).toMatchObject({ status: "checked" });
    expect(task.rows).toHaveLength(1);
    expect(task.rows[0]!.report).toMatchObject({ state: "read", totals: { passed: 8, failed: 0, skipped: 0, error: 0 } });
    // The evidence file: written once, for the clean round's report, with each test's file.
    expect(task.named(EVIDENCE_RAW_ARTIFACT)).toHaveLength(1);
    const raw = EvidenceRawSchema.parse(JSON.parse(task.named(EVIDENCE_RAW_ARTIFACT)[0]!.content));
    expect(raw.checks.map((check) => check.checkId)).toEqual(["readiness:0"]);
    expect(raw.checks[0]!.tests).toMatchObject({ total: 8, passed: 8, failed: 0 });
    const names = namesOf(task.named(EVIDENCE_RAW_ARTIFACT)[0])!;
    expect(names.filter((entry) => entry.name.startsWith(`${NEW_FILE}::`)).map((entry) => entry.name).sort()).toEqual(NEW_NAMES.map((name) => `${NEW_FILE}::${name}`).sort());
    expect(names.filter((entry) => entry.name.startsWith("test/math.test.js::"))).toHaveLength(5);
    // The broker's table, for exactly this evidence.
    const row = inclusionRow(names);
    expect(row.result).toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ kind: "run", result: "proven", reason: "run_includes_new_tests", words: RUN_RECORD_WORDS.run_includes_new_tests });
  }, 180_000);

  // Kills: the evidence taken from anything but the clean round (the agent's own sandbox ran the same command, with no reports asked for): with no clean round nothing is written and the row is Couldn't check with the NO-REPORT words,
  // not the file-names words and never Proven.
  it("no clean round (the comparison ran in the agent's own sandbox): no evidence file, and the row says no report was kept", async () => {
    const task = await normalTask(["none"]);
    expect(task.named(TEST_PROOF_ARTIFACT)).toHaveLength(1);
    expect(task.named(EVIDENCE_RAW_ARTIFACT)).toHaveLength(0);
    const row = inclusionRow(namesOf(task.named(EVIDENCE_RAW_ARTIFACT)[0]));
    expect(row.result).not.toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_report", words: RUN_RECORD_WORDS.run_inclusion_no_report });
  }, 180_000);

  // The comparison that stands is the one after the builder's extra turn: the first (which gave the turn) ran on a clean round, the second did not, so there is no clean report for the final code and none is kept.
  it("an extra turn whose second comparison is not on a clean round keeps no evidence from the first round", async () => {
    const task = await normalTask(["clean", "none"], [writesUnprovingTests, fauxAssistantMessage(`Added clamp with tests.\n${DONE}`), fauxAssistantMessage(`Left them as they are.\n${DONE}`)]);
    expect(task.comparisons).toBe(2);
    expect(task.rows).toHaveLength(1);
    expect(task.named(EVIDENCE_RAW_ARTIFACT)).toHaveLength(0);
  }, 240_000);
});
