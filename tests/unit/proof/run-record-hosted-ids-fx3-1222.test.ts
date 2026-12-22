// FX3 item 1 (DEEP-CHECK-FX2-1222 Issue 1). The evidence pack's checks are written by the worker as `readiness:<index>`; the run-record rule looks a run up by the plan's check id (`required-1`, `proposed-1`). The lookup missed on every
// hosted task, so "the new tests run as part of npm test" read "the test run kept no per-test report" though the pack named every test, and the 12-13 guard ("a 0 in the per-test report beats the summary line") never applied. These
// cases go through `proofParts` with a pack and results shaped as hosted tasks have them (never a table input with plan ids seeded directly). Each names the mutant it kills.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot } from "../../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../../packages/broker/src/core/proof/proof-section.js";

const now = "2026-12-22T16:30:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "clamp", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const NEW_FILE = "test/clamp-to.test.js";
const REQUIRED = { id: "required-1", label: "npm run test", kind: "test", command: { cwd: ".", executable: "npm", args: ["run", "test"], timeoutSeconds: 300 } };
const PROPOSED = { id: "proposed-1", label: "node --test test/clamp-to.test.js", kind: "test", command: { cwd: ".", executable: "node", args: ["--test", NEW_FILE], timeoutSeconds: 120 } };
const PLAN = {
  schemaVersion: 1, title: "clampTo", why: [{ text: "Add clampTo with tests.", author: "w" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: "All tests pass" }, { id: "2", text: "The new tests run as part of npm test" }],
  checks: { proposed: [PROPOSED], alsoRun: [REQUIRED], proves: {} },
} as unknown as PlanDocument;
const test = (name: string, status = "passed") => ({ name, status });
const OLD_TESTS = ["a", "b", "c", "d", "e"].map((name) => test(`test/old.test.js::${name}`));
const NEW_TESTS = ["below", "above", "inside", "min"].map((name) => test(`${NEW_FILE}::clampTo ${name}`));
const counts = (names: { name: string; status: string }[], passed = names.filter((entry) => entry.status === "passed").length) => ({ total: names.length, passed, failed: 0, skipped: 0, errored: 0, names });

/** A hosted task's results (plan ids, in selected-check order) and its pack (the worker's `readiness:<index>` ids, in that same order). */
function proofOf(options: { packChecks?: { checkId: string; tests?: ReturnType<typeof counts> }[]; testsRan?: number; changed?: string[] } = {}) {
  const { testsRan = 9, changed = [NEW_FILE, "lib/clamp.mjs"] } = options;
  const results = [{ checkId: "required-1" }, { checkId: "proposed-1" }].map((result) => ({ ...result, status: "PASS", testsRan }));
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const workflow = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "f8f2e898-559a-44d4-9bc1-f803845b8aef", ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [{ id: REQUIRED.id, label: REQUIRED.label, command: { ...REQUIRED.command, cwd: "repo/clamp" } }], optional: [], selectedOptionalIds: [], proposed: [{ ...PROPOSED, command: { ...PROPOSED.command, cwd: "repo/clamp" } }] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
  const packChecks = options.packChecks ?? [{ checkId: "readiness:0", tests: counts([...OLD_TESTS, ...NEW_TESTS]) }, { checkId: "readiness:1", tests: counts(NEW_TESTS) }];
  const evidence = { pack: { candidateDigest: CODE.digest, checks: packChecks } as never, mode: "link" as const };
  const context: ProofContext = { plan: PLAN, planOnly: true, evidence };
  const built = proofParts(workflow, context, { files: changed.map((path) => ({ repository: "clamp", path, added: 1, removed: 0, ...(path === NEW_FILE ? { fileAdded: true } : {}) })), complete: true } as never)!;
  const reason = (id: string) => { const row = built.table.rows.find((candidate) => candidate.claimId === id)!; return { result: row.result, reason: row.ruleVerdict?.reason }; };
  return { inclusion: reason("2"), suitePass: reason("1") };
}

describe("the run-record rule reads the pack through the recorded check ids (hosted-shaped data)", () => {
  // Kills: the pack's `readiness:<index>` names looked up by plan id (the miss that read "kept no per-test report" on every hosted task).
  it("a pack keyed readiness:N shows the new tests running", () => {
    expect(proofOf().inclusion).toMatchObject({ reason: "run_includes_new_tests" });
    expect(proofOf().inclusion.reason).not.toBe("run_inclusion_no_report");
  });
  // Kills: the pack's per-test count for check N used for check M (the index mapped by position in the wrong list).
  it("each pack check is the recorded check of the same index, not another", () => {
    // The whole-suite run is required-1 (readiness:0). A pack where only readiness:1 has the new tests must not show them in the suite run.
    const swapped = proofOf({ packChecks: [{ checkId: "readiness:0", tests: counts(OLD_TESTS) }, { checkId: "readiness:1", tests: counts(NEW_TESTS) }] });
    expect(swapped.inclusion.result).not.toBe("proven");
    expect(swapped.inclusion.reason).toBe("run_inclusion_not_in_run");
  });
  // Kills: the 12-13 guard still dead on hosted data: a 0 in the per-test report outvoted by the runner's summary count (a test can print a summary line).
  it("a 0 in the per-test report beats the summary line on a hosted pack", () => {
    const zero = proofOf({ testsRan: 12, packChecks: [{ checkId: "readiness:0", tests: counts([], 0) }, { checkId: "readiness:1", tests: counts(NEW_TESTS) }] });
    expect(zero.suitePass).toMatchObject({ reason: "run_no_tests_shown" });
    expect(zero.suitePass.result).not.toBe("proven");
    // The per-test report counts when it has tests (the summary line alone also counts when there is no report).
    expect(proofOf({ testsRan: 12 }).suitePass).toMatchObject({ result: "proven", reason: "run_passed" });
  });
});

describe("a missing or ambiguous mapping never reads Proven", () => {
  const readsNothing = (shown: ReturnType<typeof proofOf>) => {
    expect(shown.inclusion.result).not.toBe("proven");
    expect(shown.inclusion.reason).toBe("run_inclusion_no_report");
  };
  // Kills: a pack written with plan ids (no worker does) accepted as is, or a fallback to the plan id when the mapping fails.
  it("a pack keyed by plan ids is no report", () => {
    readsNothing(proofOf({ packChecks: [{ checkId: "required-1", tests: counts([...OLD_TESTS, ...NEW_TESTS]) }, { checkId: "proposed-1", tests: counts(NEW_TESTS) }] }));
  });
  // Kills: a pack of other results (fewer or more checks than the recorded ones) read by position.
  it("a pack that does not name exactly the recorded checks is no report", () => {
    readsNothing(proofOf({ packChecks: [{ checkId: "readiness:0", tests: counts([...OLD_TESTS, ...NEW_TESTS]) }] }));
    readsNothing(proofOf({ packChecks: [{ checkId: "readiness:0", tests: counts([...OLD_TESTS, ...NEW_TESTS]) }, { checkId: "readiness:1", tests: counts(NEW_TESTS) }, { checkId: "readiness:2", tests: counts(NEW_TESTS) }] }));
  });
  // Kills: an id past the recorded checks, or a non-canonical id (`readiness:00`), matched to a check by accident.
  it("an id that maps to no recorded check is no report", () => {
    readsNothing(proofOf({ packChecks: [{ checkId: "readiness:00", tests: counts([...OLD_TESTS, ...NEW_TESTS]) }, { checkId: "readiness:7", tests: counts(NEW_TESTS) }] }));
  });
  // Kills: two reports for one check (which one is the run?) resolved by taking the first or the last.
  it("two pack checks for one recorded check are ambiguous: no report", () => {
    readsNothing(proofOf({ packChecks: [{ checkId: "readiness:0", tests: counts([...OLD_TESTS, ...NEW_TESTS]) }, { checkId: "readiness:0", tests: counts(OLD_TESTS) }, { checkId: "readiness:1", tests: counts(NEW_TESTS) }] }));
  });
});

describe("pin: the run-record facts never key a pack check by its own id", () => {
  // Kills: the next edit of `runRecordFactsOf` going back to `[check.checkId, ...]` (the worker's id as the table's key), which no hosted-shaped fixture would show if it was written with plan ids.
  it("proof-section.ts reads the pack's checks only through the recorded ids", () => {
    const source = readFileSync(new URL("../../../packages/broker/src/core/proof/proof-section.ts", import.meta.url), "utf8");
    expect(source).toContain("packChecksByRecordedId(pack?.checks ?? [], recordedCheckIdsOf(workflow))");
    expect(source).not.toMatch(/\[check\.checkId,/u);
  });
});
