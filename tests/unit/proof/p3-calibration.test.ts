// ONE-PROOF-PATH P3 calibration (design 2.4 and 2.5): the trial-4 and round-2 cells that read "0 proven" on CORRECT work because of the old-code reading, re-read with the language-free rule. The stored old-code outputs of those
// tasks were not kept (RETEST-1213-ROUND2 "the stored old-code output is not kept in S3"), so each cell's run is SYNTHESISED from its stack's observed shape: what its runner does on the old code (a test class that does not compile, a
// cargo compile error, a runtime failure in words no pattern knows), with and without the clean round's structured report. The worker's real comparison (test-proof.ts) measures it on a real repository; the broker's real table,
// with the independent review passing, reads the requirements. A cell reads Proven only through BOTH halves; without the review it stays "being reviewed", and the old rule's reading is kept beside it for the scorecard.
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { replyForEach } from "../../support/test-review-replies.js";
import { PROOF_RULES_VERSION, TEST_PROOF_ARTIFACT, type PlanDocument, type ProjectCommand, type TestProof } from "../../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../../packages/broker/src/core/proof/proof-section.js";
import { requirementSummaryOf } from "../../../packages/broker/src/core/build-step/requirement-proof.js";
import { proofWithKeptTestRules, runTestReviews } from "../../../packages/broker/src/core/build-step/test-review-run.js";
import { MemoryDocumentStore } from "../../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../../packages/broker/src/core/task-flow/workspace-location.js";
import { runTestProof } from "../../../packages/worker/src/verification/test-proof.js";
import { ORG } from "../../support/service-host.js";
import { passedEntry, repositoryWithCandidate } from "../../support/test-proof-fixture.js";
import { headRowOf, reportingRunner, withoutReports, type ReportingRunnerOptions } from "../../support/fails-without-change-fixture.js";

const JAVAC = "src/test/java/com/example/PalindromeTest.java:9: error: cannot find symbol\n    assertTrue(Text.isPalindrome(\"level\"));\n                   ^\n  symbol:   method isPalindrome(String)\n  location: class Text\n1 error\n> Task :compileTestJava FAILED\nFAILURE: Build failed with an exception.";
const KOTLINC = "e: file:///work/src/test/kotlin/AnagramTest.kt:7:16 Unresolved reference: isAnagram\n> Task :compileTestKotlin FAILED\nBUILD FAILED in 31s";
const MAVEN = "[ERROR] COMPILATION ERROR :\n[ERROR] /work/src/test/java/com/example/SlugTest.java:[12,22] cannot find symbol\n  symbol:   method slugify(java.lang.String)\n[INFO] BUILD FAILURE";
const RUSTC = "error[E0425]: cannot find function `mean` in module `stats`\n  --> tests/stats.rs:4:23\nerror: could not compile `fxrust` (test \"stats\") due to 1 previous error";
// R2 and X4 read "no clear answer": the old code's run failed in words no pattern knows (a KeyError-style message, a vitest diff with no "expected" phrase).
const ODD = "odd";

interface Cell {
  id: string; stack: string; requirements: number; trial: string; before: string;
  /** How the stack's runner behaves on the old code. */
  runner: ReportingRunnerOptions; compiled: boolean;
}
const CELLS: readonly Cell[] = [
  { id: "X1", stack: "Java, Gradle wrapper", requirements: 6, trial: "round 2", before: "Not proven (0 of 6: on the unchanged code the test could not load)", runner: { noReportOnLoadError: true, loadText: JAVAC }, compiled: true },
  { id: "X10", stack: "Kotlin, Gradle", requirements: 7, trial: "round 2", before: "Not proven (0 of 7: on the unchanged code the test could not load)", runner: { noReportOnLoadError: true, loadText: KOTLINC }, compiled: true },
  { id: "X2", stack: "Java, Maven", requirements: 5, trial: "trial 4", before: "Not proven (0 of 5: on the unchanged code the test could not load)", runner: { noReportOnLoadError: true, loadText: MAVEN }, compiled: true },
  { id: "L2", stack: "Java, Gradle (fx-java-small; cause not kept, compile class assumed)", requirements: 6, trial: "trial 4", before: "Not proven (0 of 6)", runner: { noReportOnLoadError: true, loadText: JAVAC }, compiled: true },
  { id: "X3", stack: "Rust, cargo (no runner report)", requirements: 8, trial: "trial 4", before: "Not proven (0 of 8)", runner: { noReport: true, loadText: RUSTC }, compiled: true },
  { id: "R2", stack: "Python, pytest", requirements: 5, trial: "trial 4", before: "Not proven (0 of 5: the run on the unchanged code gave no clear answer)", runner: { failText: ODD }, compiled: false },
  { id: "X4", stack: "React + Vite + TS, vitest", requirements: 8, trial: "trial 4", before: "Not proven (0 of 8: the run on the unchanged code gave no clear answer)", runner: { failText: ODD }, compiled: false },
];

const COMMAND: ProjectCommand = { cwd: ".", executable: "pytest", args: [], timeoutSeconds: 60 };
const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

/** The cell's change, measured by the worker: a correct change and its test, on a repository whose old code's own tests pass. `clean`: the clean round's structured reports (CHECKS, and every run once P5 lands); else the coding run's sandbox (no report flag). */
async function measure(cell: Cell, clean: boolean): Promise<TestProof> {
  const spec = (lines: string[]) => `${lines.join("\n")}\n`;
  // A compiled stack: the test calls a method only the change adds, so the test class does not compile on the old code. A runtime stack: the method exists and returns the wrong value there.
  const made = cell.compiled
    ? await repositoryWithCandidate({ "src/main/Text.txt": "class Text\n", "src/test/java/TextTest.txt": spec(['test exists: src/main/Text.txt has "Text"']) },
      { "src/main/Text.txt": "class Text { feature }\n", "src/main/Feature.txt": "feature\n", "src/test/java/FeatureTest.txt": spec(["requires: src/main/Feature.txt", 'test feature: src/main/Text.txt has "feature"']) })
    : await repositoryWithCandidate({ "src/feature.txt": "return wrong\n", "tests/test_app.spec.txt": spec(['test app: src/feature.txt has "return"']) },
      { "src/feature.txt": "return right\n", "tests/test_feature.spec.txt": spec(['test feature: src/feature.txt has "right"']) });
  cleanup.push(made.directory);
  const runner = reportingRunner(made.directory, cell.runner);
  const head = clean ? [await headRowOf(runner, COMMAND)] : undefined;
  return runTestProof({
    plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "test")], runners: clean ? runner : withoutReports(runner),
    repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
    candidateDigest: CODE.digest, rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000, ...(head === undefined ? {} : { headReports: head }),
  });
}

// ---- the broker's reading (the 1211 harness, one check proving every requirement of the cell)

const now = "2026-12-13T20:00:00.000Z";
const taskId = "3c1f8a2e-5b7d-4e0a-9c6f-1a2b3c4d5e6f";
const WORKSPACE = "7d0e5a1b-2c3d-4e5f-8a9b-0c1d2e3f4a5b";
const OWNER = "2".repeat(64);
const CODE = createCandidateManifest([{ repositoryId: "fx", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
const PROPOSED = [{ id: "proposed-1", label: "The new tests pass", command: { executable: "pytest", args: [], cwd: "repo/fx", timeoutSeconds: 600 } }];
const planOf = (count: number): PlanDocument => ({
  schemaVersion: 1, title: "Add the feature", why: [{ author: "Rovara member", text: "Add the feature." }],
  claims: Array.from({ length: count }, (_, index) => ({ id: String(index + 1), text: `The function returns result number ${String(index + 1)} for its input` })),
  notChanging: [], risks: [], decisions: [], filesChanged: ["repo/fx/src/feature.txt"],
  checks: { proposed: PROPOSED, expectOnBase: { "proposed-1": "fail" }, proves: { "proposed-1": Array.from({ length: count }, (_, index) => String(index + 1)) } },
});
const FILES = { files: [{ repository: "fx", path: "src/feature.txt", added: 1, removed: 1 }, { repository: "fx", path: "tests/test_feature.py", added: 4, removed: 0 }], complete: true };
const PATCHED = [{ path: "src/feature.txt", status: "modified", patch: "@@ -1 +1 @@\n-return wrong\n+return right" }, { path: "tests/test_feature.py", status: "added", patch: "@@ -0,0 +1,3 @@\n+from feature import f\n+def test_feature():\n+    assert f(2) == 4" }];

function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: role === "CRITIC" ? "11111111-cb36-45f4-bb29-f08b781993d3" : "11111111-cb36-45f4-bb29-f08b781993d4", candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: OWNER, now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: PROPOSED },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: WORKSPACE, recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")],
  });
}

async function worldOf(proof: unknown, requirements: number) {
  const store = new MemoryDocumentStore();
  const objects = new Map<string, Uint8Array>();
  const reply = JSON.stringify({ checks: { pass: true, reason: "asserts each result" }, failsForRightReason: { pass: true, reason: "fails on the old code for the feature" }, real: { pass: true, reason: "real calls" }, members: [], conditions: [] });
  const prompts: string[] = [];
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined, artifacts: { get: async (key: string) => objects.get(key) },
    installModel: async () => ({ provider: "test", modelId: "reviewer" }), tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return replyForEach(JSON.parse(reply) as Record<string, unknown>)(prompt); }, tierReviewMeter: async () => true,
  };
  const location = await workspaceKeys(deps, WORKSPACE);
  const operationId = "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a";
  const objectKey = `private/${OWNER}/${WORKSPACE}/operations/${operationId}/${TEST_PROOF_ARTIFACT}`;
  objects.set(objectKey, new TextEncoder().encode(JSON.stringify(proof)));
  await store.put({ item: { ...location.row(`ARTIFACT#${operationId}#${TEST_PROOF_ARTIFACT}`), entityType: "ARTIFACT", name: TEST_PROOF_ARTIFACT, objectKey, createdAt: now, workspaceId: WORKSPACE } });
  const task = { taskId, workspaceId: WORKSPACE } as never;
  const workflow = workflowOf();
  const base: ProofContext = { plan: planOf(requirements), planOnly: true };
  const review = async (): Promise<unknown> => runTestReviews(deps as never, task, { workflow, proof: await proofWithKeptTestRules(deps, task, workflow, base), read: FILES, files: PATCHED });
  const summary = async () => requirementSummaryOf(proofParts(workflow, await proofWithKeptTestRules(deps, task, workflow, base), FILES))!;
  return { store, location, prompts, review, summary };
}

async function readingOf(proof: TestProof, requirements: number, reviewed: boolean): Promise<{ proven: number; total: number }> {
  const world = await worldOf(proof, requirements);
  if (reviewed) await world.review();
  const summary = await world.summary();
  return { proven: summary.proven, total: summary.total };
}

describe("P3 calibration: the '0 proven on correct work' cells, re-read", () => {
  for (const cell of CELLS) {
    it(`${cell.id} (${cell.stack}, ${cell.trial}; was "${cell.before}"): the clean round reads every requirement Proven once the review passes`, async () => {
      const proof = await measure(cell, true);
      const items = proof.items.map((item) => item.reason);
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((reason) => reason === (cell.compiled ? "needs_change_to_load" : "failed_on_old")), JSON.stringify(proof.items)).toBe(true);
      expect(await readingOf(proof, cell.requirements, true)).toMatchObject({ proven: cell.requirements, total: cell.requirements });
      // Without the review it is never Proven: half of the rule is the reviewer.
      expect((await readingOf(proof, cell.requirements, false)).proven).toBe(0);
    });
  }

  it("the coding run's sandbox (no report flag until P5): the compiled cells (X1, X10, X2, L2, X3) still read Proven through the control run; R2 and X4 stay 'no clear answer' (honest, not a false credit)", async () => {
    const readings: Record<string, string> = {};
    for (const cell of CELLS) {
      const proof = await measure(cell, false);
      readings[cell.id] = `${proof.items[0]!.verdict}/${proof.items[0]!.reason}`;
    }
    expect(readings).toEqual({
      X1: "proves_change/needs_change_to_load", X10: "proves_change/needs_change_to_load", X2: "proves_change/needs_change_to_load", L2: "proves_change/needs_change_to_load", X3: "proves_change/needs_change_to_load",
      R2: "could_not_run_on_old/unrecognized_failure_on_old", X4: "could_not_run_on_old/unrecognized_failure_on_old",
    });
  });

  it("the deliberate false-Proven shape stays out: a correct-looking cell whose new test passes on the old code too reads 'passes without the change', with or without the review", async () => {
    const made = await repositoryWithCandidate({ "src/feature.txt": "return right\n" }, { "tests/test_feature.spec.txt": 'test feature: src/feature.txt has "right"\n' });
    cleanup.push(made.directory);
    const runner = reportingRunner(made.directory);
    const proof = await runTestProof({
      plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "test")], runners: runner,
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
      candidateDigest: CODE.digest, rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000, headReports: [await headRowOf(runner, COMMAND)],
    });
    expect(proof.items.map((item) => item.reason)).toEqual(["passed_on_old"]);
    expect((await readingOf(proof, 5, true)).proven).toBe(0);
  });

  it("the rules bump (INTENT I-2c): a review kept under the earlier rules is not read for a proof of the new rules: it reads 'being reviewed' and is asked again; a proof of the earlier rules keeps its review", async () => {
    const proof = { ...(await measure(CELLS[0]!, true)) };
    const world = await worldOf(proof, 3);
    await world.review();
    expect((await world.summary()).proven).toBe(3);
    expect(world.prompts).toHaveLength(1);
    // The reviewer is told what the new reasons mean.
    expect(world.prompts[0]).toContain("needs_change_to_load");
    expect(world.prompts[0]).toContain("failed_on_old");
    // The row as an older broker kept it: stamped with the rules just before these (every bump, e.g. Batch P's 3 -> 4).
    const key = { ...world.location.workspaceKey, sk: `TEST_REVIEWS#${CODE.digest}` };
    await world.store.update({ key, ops: [{ op: "set", path: ["proofRules"], value: PROOF_RULES_VERSION - 1 }], condition: { op: "exists", path: ["pk"] } });
    const stale = await world.summary();
    expect(stale.proven).toBe(0);
    expect(stale.results.every((result) => result.reason === "Rovara's test is being reviewed")).toBe(true);
    await world.review();
    expect(world.prompts).toHaveLength(2);
    expect((await world.summary()).proven).toBe(3);
    expect((await world.store.get(key))?.["proofRules"]).toBe(PROOF_RULES_VERSION);
    // A proof measured under the earlier rules (stamp 2) keeps the review kept under them, and still needs one: never the pre-rules reading.
    const older = await worldOf({ ...proof, proofRules: 2 }, 3);
    expect((await older.summary()).proven).toBe(0);
    await older.review();
    await older.store.update({ key, ops: [{ op: "set", path: ["proofRules"], value: 2 }], condition: { op: "exists", path: ["pk"] } });
    expect((await older.summary()).proven).toBe(3);
  });
});
