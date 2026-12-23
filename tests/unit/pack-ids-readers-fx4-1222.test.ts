// FX4 item 2 (REVIEW-FX3-2322, "the three untouched same-class readers"). The worker writes the evidence pack's checks as `readiness:<index>`; the readers below keyed them by the plan's check id (`required-1`, `proposed-3`), so on
// hosted data none of them found the pack's check: the Testing row missed its passed count and its excused or timed-out reason (testing-section), the classifier's original-code guard never fired and an excused check was never named
// (verification-result), and the proof record's per-test comparison never ran (requirement-proof). They now read the pack through FX3's one mapping (`planIdsOfEvidence`), whole or not at all.
//
// These fixes move a check from "Failed" toward "excused, already failing before", which feeds Ready. So the tests here are shaped like a hosted task (a pack of `readiness:N` ids, results by plan id) and hold ZERO FALSE READY:
// the excuse is given only when the pack, mapped through the recorded results, shows that very check failing on the original code too with every failing test known. Every way the pack can disagree with the results
// (a mismatch, a short or a long pack, a non-canonical or a duplicate id, a pack keyed by plan ids, no pack, a pack for other code) excuses nothing. Each case names the mutant it kills.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  EvidencePackSchema, WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, wholeTaskSpendUsd,
  type AutoFixBudget, type EvidencePack, type EvidencePackRead, type WorkflowSnapshot,
} from "@agentx/contracts";
import { planIdsOfEvidence, planIdsOfPackChecks } from "../../packages/broker/src/core/proof/readiness-ids.js";
import { classifyTestingResult, type KnownFailingEntry, type ResultOutcome } from "../../packages/broker/src/core/proof/verification-result.js";
import { testingViewOf } from "../../packages/broker/src/core/proof/testing-section.js";
import { checkOriginalOf } from "../../packages/broker/src/core-host/known-failing.js";
import { failingTestsOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";

const NOW = "2026-12-22T12:00:00.000Z";
const candidate = createCandidateManifest([{ repositoryId: "app", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
const other = createCandidateManifest([{ repositoryId: "app", commitSha: "4".repeat(40), treeSha: "5".repeat(40), baseCommitSha: "3".repeat(40) }]);
const budget: AutoFixBudget = { enabled: false, dayBudgetHasRoom: true, baselineRequests: 0, spend: { spentUsd: wholeTaskSpendUsd(0), roundEstimateUsd: 0, capUsd: 15 } };
const command = (executable: string, args: string[]) => ({ cwd: "repo/app", executable, args, timeoutSeconds: 600 });
/** A hosted task: two required checks (a test check and a lint), recorded results by plan id, in the order the worker numbers them `readiness:0`, `readiness:1`. */
const POLICY = { required: [{ id: "required-1", label: "Unit tests", command: command("npm", ["test"]), kind: "test" }, { id: "required-2", label: "Lint", command: command("npm", ["run", "lint"]), kind: "lint" }], optional: [], selectedOptionalIds: [], proposed: [] };
const workflow = (rows: Array<Record<string, unknown>>, over: Record<string, unknown> = {}): WorkflowSnapshot => WorkflowSnapshotSchema.parse({
  ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: NOW }), definitionVersion: "1.1.0", revision: 7, stage: "REVIEW", state: "READY", candidate, checkPolicy: POLICY,
  verification: { candidateDigest: candidate.digest, producer: "worker", environmentId: "env", recordedAt: NOW, results: rows },
  reviews: (["CRITIC", "SECURITY"] as const).map((role) => ({ operationId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", candidateDigest: candidate.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: NOW })), ...over,
});
const UNIT_FAILED = workflow([{ checkId: "required-1", status: "FAILED" }, { checkId: "required-2", status: "PASS" }]);
const testsOf = (failed: string[], extra: Record<string, unknown> = {}) => ({ total: 10, passed: 10 - failed.length, failed: failed.length, skipped: 0, errored: 0, newTests: [], names: failed.map((name) => ({ name, status: "failed" })), ...extra });
type Row = Record<string, unknown>;
const unitFailing = (over: Row = {}): Row => ({ checkId: "readiness:0", kind: "test", label: "Unit tests", before: "failed", after: "failed", class: "already_failing", durationMs: 5, tests: testsOf(["t::a"]), ...over });
const lintPassing = (over: Row = {}): Row => ({ checkId: "readiness:1", kind: "lint", label: "Lint", before: "passed", after: "passed", class: "passing", durationMs: 5, ...over });
const pack = (checks: Row[] = [unitFailing(), lintPassing()], over: Row = {}): EvidencePack => EvidencePackSchema.parse({
  schemaVersion: 1, candidateDigest: candidate.digest, environment: { tier: "sandbox", envRevision: 1, services: [], data: "synthetic", accounts: [] }, checks,
  selection: { method: "full", selected: 10, total: 10 }, api: [], browser: [], notTested: [], ...over,
});

/** What the hosted task GET does with them: the facts from the pack (`checkOriginalOf`), then the classifier. */
const classify = (flow: WorkflowSnapshot, evidence: EvidencePack | undefined, alreadyFailing: readonly KnownFailingEntry[]): ResultOutcome =>
  classifyTestingResult({ workflow: flow, facts: { checkOriginal: checkOriginalOf(flow, evidence) }, budget, evidence, alreadyFailing });
/** Ready: a result that lets the task go on. Verified, or Partially verified with only old failures excused. */
const ready = (outcome: ResultOutcome): boolean => outcome.decided && (outcome.result === "verified" || (outcome.result === "partially_verified" && outcome.reasons.includes("known_failing_only")));

/** Every way the pack can disagree with the recorded results (the unit check is the failing one and the pack says it was already failing and known). */
const MISMATCHES: Array<{ name: string; evidence: () => EvidencePack | undefined; flow?: () => WorkflowSnapshot; otherCode?: true }> = [
  { name: "no pack", evidence: () => undefined },
  { name: "a pack for other code", evidence: () => ({ ...pack(), candidateDigest: other.digest }), otherCode: true },
  { name: "a short pack (names one of the two recorded checks)", evidence: () => pack([unitFailing()]) },
  { name: "a long pack (names a third check)", evidence: () => pack([unitFailing(), lintPassing(), lintPassing({ checkId: "readiness:2" })]) },
  { name: "a pack of other numbers (readiness:1 and readiness:2)", evidence: () => pack([unitFailing({ checkId: "readiness:1" }), lintPassing({ checkId: "readiness:2" })]) },
  { name: "a non-canonical id (readiness:00)", evidence: () => pack([unitFailing({ checkId: "readiness:00" }), lintPassing()]) },
  // The pack's own schema refuses duplicate ids; a reader may still be handed one that was stored before that rule, so it is built raw.
  { name: "a duplicate id", evidence: () => ({ ...pack(), checks: [pack().checks[0]!, pack().checks[0]!] }) },
  { name: "ids that are the plan's own (a pack keyed by plan ids)", evidence: () => pack([unitFailing({ checkId: "required-1" }), lintPassing({ checkId: "required-2" })]) },
  { name: "one id that is not a readiness id", evidence: () => pack([unitFailing(), lintPassing({ checkId: "lint" })]) },
  { name: "a pack against results recorded for other code", evidence: () => pack(), flow: () => workflow([{ checkId: "required-1", status: "FAILED" }, { checkId: "required-2", status: "PASS" }], { verification: { candidateDigest: other.digest, producer: "worker", environmentId: "env", recordedAt: NOW, results: [{ checkId: "required-1", status: "FAILED" }, { checkId: "required-2", status: "PASS" }] } }) },
];

describe("the one mapping: the pack's checks keyed by the plan's check ids, whole or not at all", () => {
  const recorded = ["required-1", "required-2"];
  it("maps exactly the recorded checks, by their index", () => {
    expect([...planIdsOfPackChecks(["readiness:0", "readiness:1"], recorded)!]).toEqual([["readiness:0", "required-1"], ["readiness:1", "required-2"]]);
    expect([...planIdsOfPackChecks(["readiness:1", "readiness:0"], recorded)!]).toEqual([["readiness:1", "required-2"], ["readiness:0", "required-1"]]);
  });
  // Kills: a mapping that keeps the ids that map and drops the rest (a reader would then see a pack that is not the results' pack, as if it were).
  it("anything else maps nothing at all", () => {
    for (const ids of [["readiness:0"], ["readiness:0", "readiness:1", "readiness:2"], ["readiness:0", "readiness:0"], ["readiness:0", "readiness:00"], ["readiness:0", "required-2"], ["required-1", "required-2"], ["readiness:1", "readiness:2"], []])
      expect(planIdsOfPackChecks(ids, recorded), ids.join()).toBeUndefined();
    expect(planIdsOfPackChecks(["readiness:0", "readiness:1"], undefined)).toBeUndefined();
    expect(planIdsOfPackChecks(["readiness:0", "readiness:1"], [])).toBeUndefined();
    // Two recorded results for one check cannot be told apart.
    expect(planIdsOfPackChecks(["readiness:0", "readiness:1"], ["required-1", "required-1"])).toBeUndefined();
  });
  it("reads the recorded results of the CURRENT code only", () => {
    expect(planIdsOfEvidence(UNIT_FAILED, pack().checks)?.get("readiness:0")).toBe("required-1");
    expect(planIdsOfEvidence(workflow([{ checkId: "required-1", status: "FAILED" }, { checkId: "required-2", status: "PASS" }], { verification: { candidateDigest: other.digest, producer: "worker", environmentId: "env", recordedAt: NOW, results: [{ checkId: "required-1", status: "PASS" }, { checkId: "required-2", status: "PASS" }] } }), pack().checks)).toBeUndefined();
    expect(planIdsOfEvidence({ candidate: undefined, verification: undefined }, pack().checks)).toBeUndefined();
  });
});

describe("the classifier on hosted-shaped data: an excuse is proven by the pack, and only by it", () => {
  // Kills: the old behaviour on hosted data, where an excused check was never named (the answer stayed "waiting") and the guard never fired. The pack, mapped, now excuses exactly the failing unit check.
  it("a valid pack whose failing check was already failing and whose every failing test is known: Partially verified, known failing only", () => {
    expect(classify(UNIT_FAILED, pack(), ["t::a"])).toEqual({ decided: true, result: "partially_verified", reasons: ["known_failing_only"] });
    expect(classify(UNIT_FAILED, pack(), [{ name: "t::a", checkId: "readiness:0" }])).toEqual({ decided: true, result: "partially_verified", reasons: ["known_failing_only"] });
  });

  // Kills: any reader that gives the excuse when the pack and the results do not describe the same checks. ZERO FALSE READY, over every mismatch and every way the test can be known.
  it("every mismatch between the pack and the results excuses nothing: never Ready", () => {
    const known: KnownFailingEntry[][] = [["t::a"], [{ name: "t::a", checkId: "readiness:0" }], [{ name: "t::a", checkId: "readiness:0" }, "t::a"]];
    for (const entry of MISMATCHES) for (const alreadyFailing of known) {
      const flow = entry.flow?.() ?? UNIT_FAILED;
      const outcome = classify(flow, entry.evidence(), alreadyFailing);
      expect(ready(outcome), `${entry.name}: ${JSON.stringify(outcome)}`).toBe(false);
    }
  });

  // Kills: an excuse for a failing test the nightly and the marks do not know, or for a regression, or for a test the change added: the pack's own per-test data decides.
  it("an excuse still needs every failing test known, the failure on the original code too, and no test the change added", () => {
    expect(ready(classify(UNIT_FAILED, pack(), []))).toBe(false);
    expect(ready(classify(UNIT_FAILED, pack(), ["t::other"]))).toBe(false);
    expect(ready(classify(UNIT_FAILED, pack([unitFailing({ class: "regression", before: "passed" }), lintPassing()]), ["t::a"]))).toBe(false);
    expect(ready(classify(UNIT_FAILED, pack([unitFailing({ tests: testsOf(["t::a"], { newTests: ["t::a"] }) }), lintPassing()]), ["t::a"]))).toBe(false);
    expect(ready(classify(UNIT_FAILED, pack([unitFailing({ tests: testsOf(["t::a", "t::a"]) }), lintPassing()]), ["t::a"]))).toBe(false);
    // A mark for another check (the lint's number) does not excuse the unit check's failure.
    expect(ready(classify(UNIT_FAILED, pack(), [{ name: "t::a", checkId: "readiness:1" }]))).toBe(false);
  });

  // Kills: the guard that was dead on hosted data: a test check that failed on the original code (by the facts) and that the pack does not name has no per-test data, so it is the code's fault.
  it("the guard for a failed test check the pack does not name is live: results and facts are the plan's ids, the pack's are mapped", () => {
    const facts = { checkOriginal: { "required-1": "failed" as const } };
    // With no mapping at all (the pack is not the results' pack) the failed test check has no per-test data: the code's fault.
    expect(classifyTestingResult({ workflow: UNIT_FAILED, facts, budget, evidence: pack([unitFailing()]), alreadyFailing: ["t::a"] })).toEqual({ decided: true, result: "code_failed", reasons: ["new_failing_test", "fails_on_original_code"] });
  });

  // Kills: the facts of a pack that does not map being read as plan-keyed facts.
  it("the original-code facts of a pack are keyed by the plan's check id, and only for a pack that maps", () => {
    expect(checkOriginalOf(UNIT_FAILED, pack())).toEqual({ "required-1": "failed" });
    expect(checkOriginalOf(UNIT_FAILED, pack([unitFailing(), lintPassing({ class: "already_failing", before: "failed", after: "failed" })]))).toEqual({ "required-1": "failed", "required-2": "failed" });
    for (const entry of MISMATCHES) expect(checkOriginalOf(entry.flow?.() ?? UNIT_FAILED, entry.evidence()), entry.name).toEqual({});
  });
});

describe("the Testing view on hosted-shaped data: the row finds its pack check", () => {
  const view = (flow: WorkflowSnapshot, evidence: EvidencePack | undefined, alreadyFailing: readonly KnownFailingEntry[] = []) => testingViewOf({ workflow: flow, facts: { checkOriginal: checkOriginalOf(flow, evidence) }, budget, evidence, alreadyFailing });
  const PASSED = workflow([{ checkId: "required-1", status: "PASS" }, { checkId: "required-2", status: "PASS" }]);

  // Kills: the row that never found its check (no passed count on a passed row).
  it("a passed row shows the passed count of its own pack check", () => {
    const evidence = pack([unitFailing({ before: "passed", after: "passed", class: "passing", tests: testsOf([], { total: 37, passed: 37 }) }), lintPassing()]);
    expect(view(PASSED, evidence).view?.rows).toEqual([{ label: "Unit tests", command: "npm test", status: "passed", passedTests: 37 }, { label: "Lint", command: "npm run lint", status: "passed" }]);
  });
  // Kills: a failed row that skipped the excused branch (it read "failed" even when the outcome line said known failing only).
  it("a failed row that is excused says so, in step with the result; one that is not says the code failed", () => {
    expect(view(UNIT_FAILED, pack(), ["t::a"]).view).toMatchObject({ result: "partially_verified", reasons: ["known_failing_only"], rows: [{ status: "known_failing", reason: "known_failing_only" }, { status: "passed" }] });
    expect(view(UNIT_FAILED, pack(), []).view).toMatchObject({ result: "code_failed", rows: [{ status: "failed", reason: "new_failing_test" }, { status: "passed" }] });
  });
  // Kills: any row read from a pack that is not the results' pack.
  it("with a pack that does not match the results, no row is excused and none shows a count", () => {
    for (const entry of MISMATCHES) {
      const outcome = view(entry.flow?.() ?? UNIT_FAILED, entry.evidence(), ["t::a"]);
      const rows = outcome.view?.rows ?? [];
      expect(rows.some((row) => row.status === "known_failing"), entry.name).toBe(false);
      expect(rows.some((row) => row.status === "passed" && row.passedTests !== undefined), entry.name).toBe(false);
      expect(outcome.view === undefined || !(outcome.view.result === "partially_verified" && outcome.view.reasons.includes("known_failing_only")), entry.name).toBe(true);
    }
  });
});

describe("the proof record on hosted-shaped data: the per-test comparison runs, and excuses only what the pack shows failing before", () => {
  const read = (evidence: EvidencePack | undefined): EvidencePackRead | undefined => (evidence === undefined ? undefined : { status: "v1", pack: evidence });
  const check = { checkId: "required-1", label: "Unit tests", status: "FAILED" as const };
  const baseline = { knownFailingCheckIds: new Set<string>(), failingTestsByCheck: new Map([["required-1", new Set(["t::a"])]]) };
  const record = (failing: Map<string, string[]> | undefined) => buildProofSummary({ table: { rows: [], notTested: [] }, checkResults: [check], baseline, ...(failing === undefined ? {} : { failingTests: failing }) }).checks[0]!.result;

  it("keys the failing tests by the plan's check id", () => {
    expect([...failingTestsOf(read(pack()), UNIT_FAILED)!]).toEqual([["required-1", ["t::a"]]]);
  });
  // Kills: the record staying "fail" beside a baseline that names the failing test (the comparison never ran on hosted data), and the opposite: a record that excuses on the baseline alone.
  it("failing before only with the pack's ids mapped and every id in the baseline; a new id is a failure", () => {
    expect(record(failingTestsOf(read(pack()), UNIT_FAILED))).toBe("failing_before");
    expect(record(failingTestsOf(read(pack([unitFailing({ tests: testsOf(["t::a", "t::new"]) }), lintPassing()])), UNIT_FAILED))).toBe("fail");
  });
  // Kills: an excuse for a failure the pack shows is new (it passed on the original code, so it is not an old failure whatever the nightly says).
  it("a failure the pack does not show on the original code too is never excused", () => {
    for (const over of [{ class: "regression", before: "passed" }, { class: "failing_no_before", before: "unknown" }, { class: "not_rerun", before: "not_run" }])
      expect(record(failingTestsOf(read(pack([unitFailing(over), lintPassing()])), UNIT_FAILED)), JSON.stringify(over)).toBe("fail");
  });
  it("a pack that does not match the results gives no ids: the record says it cannot tell, never failing before", () => {
    for (const entry of MISMATCHES.filter((one) => one.otherCode !== true)) {
      const ids = failingTestsOf(read(entry.evidence()), entry.flow?.() ?? UNIT_FAILED);
      expect(ids, entry.name).toBeUndefined();
      expect(record(ids), entry.name).toBe("fail");
    }
  });
});

describe("the readers use the shared mapping (a pin: no reader looks a pack check up by the plan's id again)", () => {
  const source = (path: string): string => readFileSync(new URL(`../../packages/broker/src/${path}`, import.meta.url), "utf8");
  // Kills: a reader going back to `entry.checkId === check.id` on the pack's checks.
  it.each(["core/proof/testing-section.ts", "core/proof/verification-result.ts", "core/build-step/requirement-proof.ts", "core-host/known-failing.ts"])("%s reads the pack through planIdsOfEvidence", (path) => {
    expect(source(path)).toMatch(/planIdsOfEvidence/u);
  });
  it("testing-section no longer finds the pack's check by the plan's id", () => {
    expect(source("core/proof/testing-section.ts")).not.toMatch(/evidence\?\.checks\.find\(\(entry\) => entry\.checkId === check\.id\)/u);
  });
  it("the classifier no longer compares the pack's check ids with the results' ids directly", () => {
    expect(source("core/proof/verification-result.ts")).not.toMatch(/some\(\(check\) => check\.checkId === result\.checkId\)/u);
  });
});
