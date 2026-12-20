// ONE-PLAN 1210 (PLAN.md 5.5, Appendix A.4, milestone M4): the proof of a task is ONE record. Every requirement links to the evidence that covers it; a requirement is proven only by a passing check that verifies it (a test, a file read
// for a document, or a browser assertion on the thing it names, run on the candidate build; a picture alone never proves it); "passed" is never said beside "0 proven"; and what nothing covers is said plainly ("Not proven: no check covers N requirements"). The plan check that cannot block is in
// tests/integration/plan-check-advisory-1210.test.ts.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EMPTY_PROOF, addBrowserEvidenceToPack, builtinFileCheckCommand, checkCounts, consistentProof, mergeBoxProofWords, proofChecksSentence, proofCounts, proofLevelFor, proofLine, proofRequirementsSentence, PICTURE_ONLY_WORDS, PROVEN_BY, PROVEN_BY_WORDS, provedByWords, unprovenRequirements,
  type BrowserEvidenceOutcome, type EvidencePackV2, type PlanDocument, type ProofRequirement, type ProofSummary,
} from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { buildProofTable } from "../../packages/broker/src/core/proof/proof-table.js";
import { proofCheckResults, proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { NOT_TOLD_APART_WORDS, buildProofSummary, rowCountsAsProven, type ProofAssertionInput, type ProofPictureInput } from "../../packages/broker/src/core/proof/proof-summary.js";
import { browserPicturesOf } from "../../packages/broker/src/core/proof/proof-pictures.js";
import { requirementsOf } from "../../packages/broker/src/core/proof/pull-request-layout.js";
import { requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { failedOnBase } from "../support/recorded-base-runs.js";

const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const now = "2026-12-10T12:00:00.000Z";
const DIGEST = "c".repeat(64);
const CODE = createCandidateManifest([{ repositoryId: "sample", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const cwd = "repo/sample";

function planOf(overrides: Partial<PlanDocument>): PlanDocument {
  return { schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Priya" }], claims: [], notChanging: [], risks: [], decisions: [], ...overrides };
}
function workflowWith(proposed: Array<{ id: string; label: string; command: unknown }>, statuses: Record<string, "PASS" | "FAILED"> = {}, extra: Record<string, unknown> = {}): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: proposed.map((item) => ({ checkId: item.id, status: statuses[item.id] ?? "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], ...extra,
  });
}
const task = { title: "Change" } as never;
const proofLineOf = (body: string) => body.split("\n").find((line) => line.startsWith("**Proven**")) ?? "";
const requirement = (id: string, status: ProofRequirement["status"], withEvidence = status === "proven"): ProofRequirement => ({ id, text: `Requirement ${id}`, status, ...(status === "proven" ? { provenBy: "test" as const } : {}), evidence: withEvidence ? [{ kind: "check", label: "A check", link: "" }] : [] });
const summaryOf = (requirements: ProofRequirement[], checks: ProofSummary["checks"] = []): ProofSummary => ({ level: proofLevelFor(requirements, checks), requirements, checks, pictures: [], notChecked: [] });
const passCheck = { name: "Unit tests", result: "pass" as const, link: "" };

describe("no contradiction state can be rendered from a proof record", () => {
  const statuses: ProofRequirement["status"][] = ["proven", "not_proven", "not_checked"];
  // Every record of up to three requirements, each in every status, with a proven one that has no evidence too (a record that lies), with and without a passing check, and with a level that disagrees.
  const records: ProofSummary[] = [];
  const build = (prefix: ProofRequirement[], depth: number): void => {
    for (const checks of [[], [passCheck], [{ ...passCheck, result: "could_not_run" as const }]]) {
      for (const level of ["proven", "partly_proven", "not_proven", "could_not_run"] as const) records.push({ ...summaryOf(prefix, checks), level });
    }
    if (depth === 0) return;
    for (const status of statuses) for (const withEvidence of [true, false]) build([...prefix, requirement(String(prefix.length + 1), status, withEvidence)], depth - 1);
  };
  build([], 3);

  it("never says 'passed' and never says 'Proven' beside a count of proven requirements that is not the whole", () => {
    expect(records.length).toBeGreaterThan(1_000);
    for (const record of records) {
      const sentence = proofRequirementsSentence(record);
      const consistent = consistentProof(record);
      const counts = proofCounts(record);
      expect(sentence, JSON.stringify(record)).not.toMatch(/passed/iu);
      // The level is derived, never the stored one, and a requirement with no evidence is never counted proven.
      expect(consistent.level).toBe(proofLevelFor(consistent.requirements, consistent.checks));
      expect(consistent.requirements.every((entry) => entry.status !== "proven" || entry.evidence.length > 0)).toBe(true);
      if (counts.proven === 0 && counts.total > 0) expect(sentence, JSON.stringify(record)).not.toMatch(/^Proven|Partly proven/u);
      if (consistent.level === "proven") expect(sentence).toBe(`Proven: ${counts.proven} of ${counts.total} ${counts.total === 1 ? "requirement" : "requirements"}.`);
      if (counts.notChecked > 0 && consistent.level !== "could_not_run") expect(sentence.toLowerCase()).toContain(`no check covers ${counts.notChecked} ${counts.notChecked === 1 ? "requirement" : "requirements"}.`);
      // The merge box says the same sentence, so "Ready to merge" cannot stand beside "0 of 2 proven".
      const box = mergeBoxProofWords(record);
      expect(box.sentence === `Proven ${counts.proven} of ${counts.total}` ? consistent.level === "proven" : box.sentence === sentence).toBe(true);
      expect(proofLine(record).startsWith(sentence)).toBe(true);
    }
  });

  it("says 'Not proven: no check covers 2 requirements' for two requirements nothing covers, and offers to ask for checks", () => {
    const record = summaryOf([requirement("1", "not_checked"), requirement("2", "not_checked")], [passCheck]);
    expect(proofRequirementsSentence(record)).toBe("Not proven: no check covers 2 requirements.");
    expect(mergeBoxProofWords(record)).toEqual({ sentence: "Not proven: no check covers 2 requirements.", canAskForChecks: true });
    expect(unprovenRequirements(record).map((entry) => entry.id)).toEqual(["1", "2"]);
    expect(mergeBoxProofWords(summaryOf([requirement("1", "proven"), requirement("2", "proven")], [passCheck]))).toEqual({ sentence: "Proven 2 of 2", canAskForChecks: false });
  });

  it("demotes a requirement marked proven with nothing behind it, and a level that disagrees with the requirements", () => {
    const lying: ProofSummary = { ...summaryOf([requirement("1", "proven", false)], [passCheck]), level: "proven" };
    const fixed = consistentProof(lying);
    expect(fixed.requirements[0]!.status).toBe("not_checked");
    expect(fixed.level).toBe("not_proven");
    expect(proofRequirementsSentence(lying)).toContain("Not proven: no check covers 1 requirement.");
    // A record that is already consistent is returned as it is, and an empty record claims nothing.
    const fine = summaryOf([requirement("1", "proven")], [passCheck]);
    expect(consistentProof(fine)).toBe(fine);
    expect(proofRequirementsSentence(EMPTY_PROOF)).not.toMatch(/^Proven/u);
    expect(checkCounts(summaryOf([], [passCheck, { name: "x", result: "failing_before", link: "" }]))).toEqual({ pass: 1, fail: 0, failing_before: 1, could_not_run: 0 });
  });
});

describe("a docs change is proven by a file read", () => {
  const reads = (id: string, label: string, text: string) => ({ id, label, command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd, path: "README.md", text }), timeoutSeconds: 30 } });
  const checks = [reads("q1", "README.md contains the new line", "Beta check 1210.")];
  const plan = planOf({
    claims: [{ id: "1", text: "README.md contains the new line" }], notChanging: [],
    checks: { proposed: checks, proves: { q1: ["1"] }, expectOnBase: { q1: "fail" } },
  });
  const workflow = workflowWith(checks, {}, { flow: { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now } } });
  const readme = { files: [{ repository: "sample", path: "README.md", added: 1, removed: 0 }], complete: true };
  const proof = { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) } as never;

  it("the record counts it proven with a file as its evidence, and the description, the table and the task page's count say the same", () => {
    const parts = proofParts(workflow, proof, readme)!;
    const record = buildProofSummary({ table: parts.table, claimTexts: parts.claimTexts, checkResults: proofCheckResults(workflow) });
    expect(record.level).toBe("proven");
    expect(record.requirements).toMatchObject([{ id: "1", status: "proven", provenBy: "file-read", evidence: [{ kind: "file" }] }]);
    expect(record.checks).toMatchObject([{ result: "pass" }]);
    expect(proofLine(record)).toBe("Proven: 1 of 1 requirement. Proven: file contents read - README.md contains the new line. Checks: 1 passed.");
    const body = workflowPullRequestBody(task, workflow, "# Plan\n", undefined, { changedFiles: readme, proof });
    expect(proofLineOf(body)).toContain("1 of 1 requirements proven.");
    expect(body).not.toContain("Not proven: no check covers");
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 1, proven: 1 });
  });
});

describe("a requirement a check proves is proven, and one nothing covers is said plainly", () => {
  const reads = { id: "q1", label: "README.md contains the new line", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd, path: "README.md", text: "Beta check 1210." }), timeoutSeconds: 30 } };
  const testRun = { id: "t1", label: "The new test passes", command: { cwd, executable: "node", args: ["--test", "test/orders.test.mjs"], timeoutSeconds: 60 } };
  const plan = planOf({
    claims: [{ id: "1", text: "README.md contains the new line" }, { id: "2", text: "A non-admin gets a refusal" }],
    checks: { proposed: [reads], proves: { q1: ["1"] }, expectOnBase: { q1: "fail" } },
  });
  const workflow = workflowWith([reads], {}, { flow: { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now } } });
  const files = { files: [{ repository: "sample", path: "README.md", added: 1, removed: 0 }], complete: true };
  const proof = { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) } as never;

  it("proves requirement 1 by the file read, leaves requirement 2 uncovered, and never writes 'passed' beside '0 proven'", () => {
    const parts = proofParts(workflow, proof, files)!;
    const record = buildProofSummary({ table: parts.table, claimTexts: parts.claimTexts, checkResults: proofCheckResults(workflow) });
    expect(record.requirements.map((entry) => [entry.id, entry.status])).toEqual([["1", "proven"], ["2", "not_checked"]]);
    expect(record.level).toBe("partly_proven");
    expect(record.notChecked.map((gap) => gap.why)).toContain("no check or scenario covers it");
    expect(proofRequirementsSentence(record)).toBe("Not proven: 1 of 2 requirements proven. No check covers 1 requirement.");
    const body = workflowPullRequestBody(task, workflow, "# Plan\n", undefined, { changedFiles: files, proof });
    expect(proofLineOf(body)).toContain("1 of 2 requirements proven.");
    expect(proofLineOf(body)).toContain("Not proven: no check covers 1 requirement.");
    expect(body).not.toMatch(/checks passed · 0 of/iu);
  });

  it("when the checks passed but nothing is proven, the heading says Not proven, never 'passed' beside '0 proven'", () => {
    const nothing = planOf({ claims: [{ id: "1", text: "Orders can be exported" }, { id: "2", text: "A non-admin gets a refusal" }], checks: { proposed: [testRun], proves: {}, expectOnBase: {} } });
    const body = workflowPullRequestBody(task, workflowWith([testRun]), "# Plan\n", undefined, { changedFiles: files, proof: { plan: nothing, planOnly: true, checkBaseRuns: {} } } as never);
    expect(proofLineOf(body)).toContain("0 of 2 requirements proven.");
    expect(proofLineOf(body)).toContain("Not proven: no check covers 2 requirements.");
    expect(body).toContain("Not proven · 0 of 2 requirements proven");
    expect(body).not.toMatch(/checks passed · 0 of/iu);
  });

  it("a check that only reads a code file, a mock, or a doubted check does not prove a requirement (it is checked, not proven)", () => {
    const testPlan = planOf({ claims: [{ id: "1", text: "An export of the orders table has its columns" }], checks: { proposed: [testRun], proves: { t1: ["1"] }, expectOnBase: { t1: "fail" } } });
    const table = buildProofTable({
      plan: testPlan, checkResults: [{ checkId: "t1", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: undefined, doubtedCheckIds: ["t1"],
    });
    const [row] = table.rows;
    expect(row!.result).toBe("passed");
    expect(rowCountsAsProven(row!)).toBe(false);
    // The same evidence with no reason it is doubted.
    const undoubted = (entry: typeof row & object) => entry.evidence.map((item) => { const kept = { ...item }; delete kept.notProvenReason; return kept; });
    const record = buildProofSummary({ table, checkResults: [{ checkId: "t1", status: "PASS" }] });
    expect(record.requirements[0]).toMatchObject({ id: "1", status: "not_proven", evidence: [{ kind: "check", label: "ran and passed; the plan check doubted this check: The new test passes", link: "" }] });
    expect(record.notChecked.map((gap) => gap.why).join(" ")).toContain("the plan check doubted the check that passed");
    expect(rowCountsAsProven({ ...row!, evidence: undoubted(row!), readOnly: true })).toBe(false);
    expect(rowCountsAsProven({ ...row!, result: "proven", evidence: undoubted(row!) })).toBe(true);
    expect(rowCountsAsProven({ ...row!, result: "proven" })).toBe(false);
    // The strict rule of the test proof stays: a pass nothing shows would fail without the change is checked, not proven, never promoted by the record.
    expect(rowCountsAsProven({ ...row!, evidence: undoubted(row!) })).toBe(false);
  });

  it("a check that could not run, and a check that was already failing, each give their own reason on the record", () => {
    const testPlan = planOf({ claims: [{ id: "1", text: "An export of the orders table has its columns" }], checks: { proposed: [testRun], proves: { t1: ["1"] }, expectOnBase: { t1: "fail" } } });
    const reasonFor = (result: Record<string, unknown>) => {
      const results = [{ checkId: "t1", status: "FAILED", ...result }] as never;
      const table = buildProofTable({ plan: testPlan, checkResults: results, scenarioRows: [], testProof: undefined, candidateDigest: undefined });
      return buildProofSummary({ table, checkResults: results }).requirements[0];
    };
    expect(reasonFor({ couldNotRun: true })).toMatchObject({ state: "could_not_check", reason: "its check couldn't run" });
    expect(reasonFor({ alreadyFailing: true })).toMatchObject({ reason: "its check was already failing before this change" });
  });
});

const PLAN_DIGEST = "a".repeat(64);
describe("visual proof (FABLE-VISUAL-PROOF-1210): a picture never proves; an assertion that names the thing, fails on the base and passes on the candidate does", () => {
  const plan = planOf({ claims: [{ id: "1", text: "An admin sees an Export button on /orders; a member does not" }, { id: "2", text: "The export file has the table's columns" }], checks: { proposed: [], proves: {} } });
  const picture = (overrides: Partial<ProofPictureInput> = {}): ProofPictureInput => ({ page: "/orders", before: "evidence:aaa", after: "evidence:bbb", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 }, ...overrides });
  const table = () => buildProofTable({ plan, checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined });
  const positive = (overrides: Partial<ProofAssertionInput> = {}): ProofAssertionInput => ({ requirementId: "1", check: "Orders page test", target: "Export button", polarity: "positive", method: "browser-signed-in", result: "pass", base: "fail", ranAgainst: DIGEST, frozenWith: PLAN_DIGEST, ...overrides });
  const negative = (overrides: Partial<ProofAssertionInput> = {}): ProofAssertionInput => positive({ check: "Member orders page test", polarity: "negative", base: "pass", role: "member", ...overrides });
  const build = (assertions: ProofAssertionInput[], extra: Partial<Parameters<typeof buildProofSummary>[0]> = {}) => buildProofSummary({ table: table(), checkResults: [], pictures: [picture()], assertions, candidateDigest: DIGEST, planDigest: PLAN_DIGEST, ...extra });

  it("a picture alone means not proven: it is attached to the requirement and every surface says 'no check asserts this'", () => {
    const record = buildProofSummary({ table: table(), checkResults: [{ checkId: "t0", label: "Unit tests", status: "PASS" }], pictures: [picture()], candidateDigest: DIGEST, planDigest: PLAN_DIGEST });
    expect(record.requirements).toMatchObject([{ id: "1", status: "not_checked", evidence: [{ kind: "picture", link: "evidence:bbb" }] }, { id: "2", status: "not_checked", evidence: [] }]);
    expect(record.level).not.toBe("proven");
    expect(record.notChecked.map((gap) => gap.why)).toContain(PICTURE_ONLY_WORDS);
    expect(PICTURE_ONLY_WORDS).toBe("Not proven: no check asserts this. Picture attached.");
    expect(unprovenRequirements(record)[0]).toMatchObject({ id: "1", why: PICTURE_ONLY_WORDS });
    expect(proofRequirementsSentence(record)).toBe("Not proven: no check covers 2 requirements. 1 requirement has a picture attached, but no check asserts it.");
  });

  it("an assertion that names the element, passes on the candidate and FAILS on the base proves it, and the requirement says which check", () => {
    const record = build([positive()]);
    expect(record.requirements[0]).toMatchObject({ id: "1", status: "proven", evidence: [{ kind: "browser", label: "Orders page test: Export button" }, { kind: "picture" }] });
    expect(record.requirements[1]).toMatchObject({ id: "2", status: "not_checked" });
    expect(provedByWords(record)).toBe("Proven: signed-in browser check - Orders page test: Export button.");
    expect(proofLine(record)).toContain("Proven: signed-in browser check - Orders page test: Export button.");
  });

  it("every Proven says HOW, in the owner's exact words, from the method stored on the record", () => {
    const words = { "browser-signed-in": "Proven: signed-in browser check", "browser-signed-in-standin": "Proven: signed-in browser check (Rovara stand-in for the sign-in service)", "browser-signed-out": "Proven: browser check (signed out)", "test-simulated-sign-in": "Proven: test (sign-in simulated)", test: "Proven: test", "prompt-check": "Proven: old and new prompt run on the same inputs; old failed, new passed", "run-record": "Proven: shown by the run", "file-read": "Proven: file contents read", "change-files": "Proven: the change adds the file it names" } as const;
    expect(PROVEN_BY_WORDS).toEqual(words);
    for (const method of PROVEN_BY.filter((entry) => entry !== "file-read")) {
      const record = build([positive({ method })]);
      expect(record.requirements[0]).toMatchObject({ status: "proven", provenBy: method });
      expect(provedByWords(record)).toBe(`${words[method]} - Orders page test: Export button.`);
      expect(proofLine(record)).toContain(`${words[method]} - Orders page test: Export button.`);
      expect(mergeBoxProofWords(record).sentence).not.toBe("");
    }
  });

  it("a requirement proven by several assertions says the weakest way among them", () => {
    const record = build([positive({ method: "browser-signed-in" }), positive({ method: "test", check: "Orders unit test", target: "Export button" })]);
    expect(record.requirements[0]).toMatchObject({ status: "proven", provenBy: "test" });
  });

  it("a record that says proven but not how reads as not proven, never as a bare Proven", () => {
    const bare: ProofSummary = { level: "proven", requirements: [{ id: "1", text: "Adds", status: "proven", evidence: [{ kind: "check", label: "t", link: "" }] }], checks: [{ name: "t", result: "pass", link: "" }], pictures: [], notChecked: [] };
    expect(consistentProof(bare).requirements[0]?.status).toBe("not_checked");
    expect(proofRequirementsSentence(bare)).not.toMatch(/^Proven/u);
    expect(provedByWords(bare)).toBeUndefined();
  });

  it("two methods on one record say both, strongest first", () => {
    const record: ProofSummary = { level: "proven", requirements: [
      { id: "1", text: "A", status: "proven", provenBy: "test", evidence: [{ kind: "check", label: "unit", link: "" }] },
      { id: "2", text: "B", status: "proven", provenBy: "browser-signed-out", evidence: [{ kind: "browser", label: "login page", link: "" }] },
    ], checks: [{ name: "unit", result: "pass", link: "" }], pictures: [], notChecked: [] };
    expect(provedByWords(record)).toBe("Proven: browser check (signed out) - login page. Proven: test - unit.");
  });

  it("an assertion that passes on the base build too is not proven: it does not need the change", () => {
    const record = build([positive({ base: "pass" })]);
    expect(record.requirements[0]).toMatchObject({ status: "not_proven" });
    expect(record.notChecked.map((gap) => gap.why).join(" ")).toContain("passes without the change");
  });

  it("a base build that did not run means 'couldn't check', never proven", () => {
    const record = build([positive({ base: "not_run" })]);
    expect(record.requirements[0]).toMatchObject({ status: "not_proven" });
    expect(record.notChecked.map((gap) => gap.why).join(" ")).toContain("couldn't check");
  });

  it("a negative assertion alone (only 'not visible') never proves, however it ran", () => {
    expect(build([negative({ base: "fail" }), negative()]).requirements[0]).toMatchObject({ status: "not_proven" });
    expect(build([negative()]).notChecked.map((gap) => gap.why).join(" ")).toContain("negative assertion");
  });

  it("a negative assertion counts beside a positive that proves it", () => {
    expect(build([positive({ role: "admin" }), negative()]).requirements[0]).toMatchObject({ status: "proven" });
  });

  it("every role the requirement names needs an assertion that holds for it", () => {
    const roles = new Map([["1", ["admin", "member"]]]);
    expect(build([positive({ role: "admin" })], { requirementRoles: roles }).requirements[0]).toMatchObject({ status: "not_proven" });
    expect(build([positive({ role: "admin" })], { requirementRoles: roles }).notChecked.map((gap) => gap.why).join(" ")).toContain("member role");
    expect(build([positive({ role: "admin" }), negative()], { requirementRoles: roles }).requirements[0]).toMatchObject({ status: "proven" });
  });

  it("an assertion that fails means not proven, even beside a passing one", () => {
    expect(build([positive({ result: "fail" })]).requirements[0]).toMatchObject({ status: "not_proven" });
    expect(build([positive(), negative({ result: "fail" })]).requirements[0]).toMatchObject({ status: "not_proven" });
  });

  it("an assertion that passes on a different element than the one named means not proven", () => {
    const record = build([positive({ target: "Download link" }), positive({ target: "Exp" })]);
    expect(record.requirements[0]).toMatchObject({ status: "not_proven" });
    expect(record.notChecked.map((gap) => gap.why).join(" ")).toContain("does not name");
  });

  it("an assertion for another build or frozen with another plan proves nothing; neither does one for another requirement", () => {
    expect(build([positive({ ranAgainst: "d".repeat(64) })]).requirements[0]!.status).toBe("not_checked");
    expect(build([positive({ frozenWith: "b".repeat(64) })]).requirements[0]!.status).toBe("not_checked");
    expect(build([positive({ requirementId: "2" })]).requirements[0]!.status).toBe("not_checked");
    expect(build([positive()], { planDigest: undefined }).requirements[0]!.status).toBe("not_checked");
    expect(build([positive()], { candidateDigest: undefined }).requirements[0]!.status).toBe("not_checked");
  });

  it("a passing check that is not linked to a requirement stays 'passed': the requirement is not proven and no row says proven", () => {
    const record = buildProofSummary({ table: table(), checkResults: [{ checkId: "t0", label: "Unit tests", status: "PASS" }], candidateDigest: DIGEST, planDigest: PLAN_DIGEST });
    expect(record.checks).toMatchObject([{ name: "Unit tests", result: "pass" }]);
    expect(record.requirements.map((requirement) => requirement.status)).toEqual(["not_checked", "not_checked"]);
    expect(record.level).toBe("not_proven");
    expect(proofChecksSentence(record)).toBe("1 check ran, but it does not prove a requirement.");
  });

  it("proven with a failing check means not proven: the level, the words and the merge box never say proven", () => {
    const proven = requirement("1", "proven");
    expect(proofLevelFor([proven], [{ result: "pass" }])).toBe("proven");
    expect(proofLevelFor([proven], [{ result: "pass" }, { result: "fail" }])).toBe("not_proven");
    expect(proofLevelFor([proven, requirement("2", "not_checked")], [{ result: "fail" }])).toBe("not_proven");
    const record: ProofSummary = { level: "proven", requirements: [proven], checks: [{ name: "lint", result: "fail", link: "" }], pictures: [], notChecked: [] };
    expect(proofRequirementsSentence(record)).toBe("Failed: a check failed. 1 of 1 requirement had passing evidence.");
    expect(mergeBoxProofWords(record)).toEqual({ sentence: "Failed: a check failed. 1 of 1 requirement had passing evidence.", canAskForChecks: true });
    expect(consistentProof(record).level).toBe("not_proven");
  });

  it("a browser run's picture is read from the pack and shown beside the requirement, and the verdict still says not proven", () => {
    const ref = (seed: string) => ({ kind: "jpeg" as const, sha256: seed.repeat(64).slice(0, 64), bytes: 500, retentionClass: "evidence-std" as const });
    const outcome: BrowserEvidenceOutcome = { isolation: "sandbox", durationMs: 3_000, notShown: [], moreNotShown: 0, routes: [{ route: "/orders", status: "shown", before: ref("a"), after: ref("b"), consoleErrors: { before: 0, after: 0 } }] };
    const basePack: EvidencePackV2 = { schemaVersion: 2, candidate: { digest: CODE.digest, repositories: [] }, producer: { edition: "code", isolation: "sandbox" }, level: { reached: "sandbox_only", required: [] }, result: "verified", checks: [], notTested: [] };
    const read = { status: "v2" as const, pack: addBrowserEvidenceToPack(basePack, outcome), newer: { unknownFields: [] } } as never;
    expect(browserPicturesOf(read, CODE.digest)).toMatchObject([{ page: "/orders", consoleErrors: { before: 0, after: 0 } }]);
    expect(browserPicturesOf(read, DIGEST)).toEqual([]);
    const workflow = workflowWith([{ id: "t0", label: "Unit tests", command: { cwd, executable: "node", args: ["--version"], timeoutSeconds: 30 } }]);
    const parts = proofParts(workflow, { plan: planOf({ claims: [plan.claims[0]!], checks: { proposed: [], proves: {} } }), planOnly: true, evidence: { read, mode: "link" } } as never, undefined)!;
    expect(parts.pictures).toHaveLength(1);
    expect(requirementsOf(parts)).toMatchObject([{ id: "1", result: "not_tested" }]);
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 1, proven: 0 });
  });

  it("flows from the plan's frozen assertion to the verdict and the table: proven only with it, and the row names the check", () => {
    const planned = workflowWith([{ id: "t0", label: "Unit tests", command: { cwd, executable: "node", args: ["--version"], timeoutSeconds: 30 } }], {}, { artifacts: [{ id: "plan-1", type: "plan", version: 1, producer: "planner", createdAt: now, sha256: PLAN_DIGEST, objectKey: `tasks/${taskId}/plan-1.json`, format: "structured" }] });
    const one = planOf({ claims: [plan.claims[0]!], checks: { proposed: [], proves: {} } });
    const without = proofParts(planned, { plan: one, planOnly: true } as never, undefined)!;
    expect(requirementsOf(without)).toMatchObject([{ id: "1", result: "not_tested" }]);
    const withIt = proofParts(planned, { plan: one, planOnly: true, assertions: [positive({ ranAgainst: CODE.digest })], assertionRoles: new Map([["1", ["admin"]]]) } as never, undefined)!;
    expect(requirementsOf(withIt)).toMatchObject([{ id: "1", result: "not_tested" }]);
    const roleOk = proofParts(planned, { plan: one, planOnly: true, assertions: [positive({ ranAgainst: CODE.digest, role: "admin" })], assertionRoles: new Map([["1", ["admin"]]]) } as never, undefined)!;
    expect(requirementsOf(roleOk)).toMatchObject([{ id: "1", result: "proven" }]);
    expect(requirementSummaryOf(roleOk)).toMatchObject({ total: 1, proven: 1 });
    expect(roleOk.render(0).requirements.join("\n")).toContain("✅ Proven: signed-in browser check - Orders page test: Export button");
    const frozenElsewhere = proofParts(planned, { plan: one, planOnly: true, assertions: [positive({ ranAgainst: CODE.digest, frozenWith: "b".repeat(64) })] } as never, undefined)!;
    expect(requirementsOf(frozenElsewhere)).toMatchObject([{ id: "1", result: "not_tested" }]);
  });
});

describe("failing before: a stored baseline if there is one, else the task's own run on the original code, else it says it cannot tell", () => {
  const table = { rows: [], notTested: [] };
  const failed = { checkId: "lint", label: "Lint", status: "FAILED" as const };
  it("uses the baseline hook when given: a failure in the baseline is failing before, a failure outside it is new", () => {
    const base = { table, checkResults: [failed, { ...failed, checkId: "types", label: "Types" }] };
    const record = buildProofSummary({ ...base, baseline: { knownFailingCheckIds: new Set(["lint"]) } });
    expect(record.checks.map((check) => [check.name, check.result])).toEqual([["Lint", "failing_before"], ["Types", "fail"]]);
  });
  it("without a baseline, uses this task's own run on the original code, and otherwise says 'not told apart from old failures'", () => {
    const record = buildProofSummary({ table, checkResults: [{ ...failed, alreadyFailing: true }, { ...failed, checkId: "types", label: "Types" }, { checkId: "e2e", status: "FAILED", couldNotRun: true, reason: "the browser did not start" }] });
    expect(record.checks).toMatchObject([{ name: "Lint", result: "failing_before" }, { name: "Types", result: "fail", reason: NOT_TOLD_APART_WORDS }, { name: "e2e", result: "could_not_run", reason: "the browser did not start" }]);
  });

  it("marks a check that gave no verdict and that no requirement lists (Merge asks for it in a repo with no CI); a check a requirement lists, and a passing one, are not marked", () => {
    const listed = { claimId: "1", requirement: "Requirement 1", evidence: [{ kind: "check" as const, label: "Tests", state: "not_checked" as const }], result: "not_tested" as const };
    const record = buildProofSummary({ table: { rows: [listed], notTested: [] }, checkResults: [
      { checkId: "t", label: "Tests", status: "FAILED", couldNotRun: true, reason: "missing DATABASE_URL" },
      { checkId: "lint", label: "Lint", status: "FAILED", couldNotRun: true },
      { checkId: "types", label: "Types", status: "FAILED", alreadyFailing: true },
      { checkId: "fmt", label: "Format", status: "PASS" },
    ] });
    expect(record.checks.map((check) => [check.name, check.result, check.coversNoRequirement])).toEqual([["Tests", "could_not_run", undefined], ["Lint", "could_not_run", true], ["Types", "failing_before", true], ["Format", "pass", undefined]]);
  });

  it("a broken check that shares its label with a listed check is still marked: a shared label ties no check to a requirement", () => {
    const listed = { claimId: "1", requirement: "Requirement 1", evidence: [{ kind: "check" as const, label: "Tests", state: "passed" as const }], result: "passed" as const };
    const record = buildProofSummary({ table: { rows: [listed], notTested: [] }, checkResults: [
      { checkId: "unit", label: "Tests", status: "PASS" },
      { checkId: "e2e", label: "Tests", status: "FAILED", couldNotRun: true, reason: "missing DATABASE_URL" },
    ] });
    expect(record.checks.map((check) => [check.name, check.result, check.coversNoRequirement])).toEqual([["Tests", "pass", undefined], ["Tests", "could_not_run", true]]);
  });

  // The known-failing fixture: two tests are broken on purpose. A check that fails with exactly those two ids is "failing before, unchanged"; a new failing id is a new failure (the lane brief: only new failures block).
  describe("the known-failing fixture's two broken tests", () => {
    const BROKEN_ADDITION = "tests/test_calc.py::test_known_broken_addition";
    const BROKEN_MULTIPLICATION = "tests/test_calc.py::test_known_broken_multiplication";
    const pytest = { checkId: "pytest", label: "pytest unit tests", status: "FAILED" as const };
    const baseline = { knownFailingCheckIds: new Set<string>(), failingTestsByCheck: new Map([["pytest", new Set([BROKEN_ADDITION, BROKEN_MULTIPLICATION])]]) };
    const recordWith = (failing: string[]) => buildProofSummary({ table, checkResults: [pytest], baseline, failingTests: new Map([["pytest", failing]]) });

    it("fails with exactly the two ids that failed before: failing before, unchanged, and no 'failed' check in the record", () => {
      const record = recordWith([BROKEN_ADDITION, BROKEN_MULTIPLICATION]);
      expect(record.checks).toMatchObject([{ name: "pytest unit tests", result: "failing_before", reason: "it fails the same way on the code before this change" }]);
      expect(checkCounts(record)).toEqual({ pass: 0, fail: 0, failing_before: 1, could_not_run: 0 });
      expect(proofChecksSentence(record)).not.toMatch(/failed/iu);
    });
    it("fails with one of the two (a test that was fixed) is still failing before; any id outside the two is a new failure", () => {
      expect(recordWith([BROKEN_ADDITION]).checks[0]!.result).toBe("failing_before");
      expect(recordWith([BROKEN_ADDITION, BROKEN_MULTIPLICATION, "tests/test_calc.py::test_new_subtraction"]).checks[0]!.result).toBe("fail");
      expect(recordWith(["tests/test_calc.py::test_new_subtraction"]).checks[0]!.result).toBe("fail");
    });
    it("a failure the task's own run on the original code showed stays failing before when no ids are known; a new id wins over it", () => {
      const own = { ...pytest, alreadyFailing: true as const };
      expect(buildProofSummary({ table, checkResults: [own], baseline: { knownFailingCheckIds: new Set() } }).checks[0]!.result).toBe("failing_before");
      expect(buildProofSummary({ table, checkResults: [own], baseline, failingTests: new Map([["pytest", [BROKEN_ADDITION, "tests/test_calc.py::test_new_subtraction"]]]) }).checks[0]!.result).toBe("fail");
    });
    it("without the baseline stored it says it cannot tell (M6a stores it)", () => {
      const record = buildProofSummary({ table, checkResults: [pytest], failingTests: new Map([["pytest", [BROKEN_ADDITION, BROKEN_MULTIPLICATION]]]) });
      expect(record.checks).toMatchObject([{ result: "fail", reason: NOT_TOLD_APART_WORDS }]);
    });
  });
});
