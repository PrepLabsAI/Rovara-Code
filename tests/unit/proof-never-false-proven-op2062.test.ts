// PR 2062 must-fixes: never show "Proven" when a check failed, and every surface says the same thing. One probe per fix, each the false "Proven" path now refused.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROVEN_BY, PROVEN_BY_WORDS, builtinFileCheckCommand, mergeBoxProofWords, proofLevelFor, proofLine, provedByWords, type PlanDocument, type ProofRequirement, type ProofSummary } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { buildProofTable } from "../../packages/broker/src/core/proof/proof-table.js";
import { proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { FILE_READ_NOT_TEXT_WORDS, buildProofSummary, requirementNamesTarget, type ProofAssertionInput } from "../../packages/broker/src/core/proof/proof-summary.js";
import { requirementsOf } from "../../packages/broker/src/core/proof/pull-request-layout.js";
import { requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { mergeBoxProofLine } from "../../packages/broker/src/core-host/app/attention.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { failedOnBase } from "../support/recorded-base-runs.js";

const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const now = "2026-12-10T12:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "sample", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const PLAN_DIGEST = "a".repeat(64);
const cwd = "repo/sample";
const task = { title: "Change" } as never;

const planOf = (overrides: Partial<PlanDocument>): PlanDocument => ({ schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Priya" }], claims: [], notChanging: [], risks: [], decisions: [], ...overrides });
function workflowWith(proposed: Array<{ id: string; label: string; command: unknown }>): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: proposed.map((item) => ({ checkId: item.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")],
    flow: { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now } },
    artifacts: [{ id: "plan-1", type: "plan", version: 1, producer: "planner", createdAt: now, sha256: PLAN_DIGEST, objectKey: `tasks/${taskId}/plan-1.json`, format: "structured" }],
  });
}
const reads = (id: string, label: string, text: string) => ({ id, label, command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd, path: "README.md", text }), timeoutSeconds: 30 } });
const readme = { files: [{ repository: "sample", path: "README.md", added: 1, removed: 0 }], complete: true };
const assertion = (overrides: Partial<ProofAssertionInput> = {}): ProofAssertionInput => ({ requirementId: "1", check: "Browser check", target: "new line", polarity: "positive", method: "browser-signed-in", result: "pass", base: "fail", ranAgainst: CODE.digest, frozenWith: PLAN_DIGEST, ...overrides });
const proofOf = (claimText: string, assertions: ProofAssertionInput[] = []) => {
  const checks = [reads("q1", "README.md contains the new line", "Beta check 1210.")];
  const plan = planOf({ claims: [{ id: "1", text: claimText }], checks: { proposed: checks, proves: { q1: ["1"] }, expectOnBase: { q1: "fail" } } });
  const workflow = workflowWith(checks);
  const proof = { plan, planOnly: true, checkBaseRuns: failedOnBase(plan), assertions } as never;
  return { workflow, proof, parts: proofParts(workflow, proof, readme)! };
};
const requirement = (id: string, status: ProofRequirement["status"]): ProofRequirement => ({ id, text: `Requirement ${id}`, status, ...(status === "proven" ? { provenBy: "test" as const } : {}), evidence: status === "proven" ? [{ kind: "check", label: "unit - test", link: "" }] : [] });

describe("fix 1: no 'Proven: <how>' beside a failed check", () => {
  const record: ProofSummary = { level: "proven", requirements: [requirement("1", "proven")], checks: [{ name: "lint", result: "fail", link: "" }, { name: "unit", result: "pass", link: "" }], pictures: [], notChecked: [] };
  it("the one-line proof, the merge box and the how-proven words leave the method out when any check failed", () => {
    expect(provedByWords(record)).toBeUndefined();
    const line = proofLine(record);
    expect(line).toContain("Not proven: a check failed.");
    expect(line).not.toMatch(/Proven: /u);
    expect(line).not.toContain("Proven: test");
    const box = mergeBoxProofLine(record);
    expect(box).toContain("Not proven: a check failed.");
    expect(box).not.toMatch(/Proven: /u);
    expect(mergeBoxProofWords(record).sentence).not.toMatch(/Proven: /u);
  });
  it("the same record with no failed check still says how", () => {
    const clean: ProofSummary = { ...record, checks: [{ name: "unit", result: "pass", link: "" }] };
    expect(proofLine(clean)).toContain("Proven: test - unit - test.");
    expect(mergeBoxProofLine(clean)).toContain("Proven: test");
  });
});

describe("fix 2: the table and the verdict derive from the record's final status", () => {
  const claim = "README.md contains the new line";
  it("without the failing browser check the row is proven (control)", () => {
    const { parts } = proofOf(claim);
    expect(requirementsOf(parts)).toMatchObject([{ id: "1", result: "proven", provenBy: "file-read" }]);
  });
  it("a table row marked proven whose browser check failed is not proven in the table, the verdict, the task page's count and the description", () => {
    const { parts, workflow, proof } = proofOf(claim, [assertion({ result: "fail" })]);
    expect(parts.table.rows[0]?.result).toBe("proven");
    expect(parts.provenIds?.has("1")).toBe(false);
    const table = parts.render(0).requirements.join("\n");
    expect(table).toContain("❌ not proven (a check that asserts it failed)");
    expect(table).not.toContain("Proven: ");
    expect(requirementsOf(parts)).toMatchObject([{ id: "1", result: "failed" }]);
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 1, proven: 0 });
    const body = workflowPullRequestBody(task, workflow, "# Plan\n", undefined, { changedFiles: readme, proof });
    expect(body).not.toContain("Proven: test");
    expect(body).not.toContain("Proven: file contents read");
    expect(body).toContain("0 of 1 requirements proven.");
  });
  it("a folded level never folds the downgraded row into 'proven or passed'", () => {
    const { parts } = proofOf(claim, [assertion({ result: "fail" })]);
    const folded = parts.render(3).requirements.join("\n");
    expect(folded).toContain("not proven (a check that asserts it failed)");
    expect(folded).not.toContain("proven or passed");
  });
});

describe("fix 3: 'Proven: file contents read' is its own label, the weakest method, for text requirements only", () => {
  it("has its own words and ranks last (weakest) in PROVEN_BY", () => {
    expect(PROVEN_BY_WORDS["file-read"]).toBe("Proven: file contents read");
    expect(PROVEN_BY.at(-1)).toBe("file-read");
    expect(PROVEN_BY.indexOf("test")).toBeLessThan(PROVEN_BY.indexOf("file-read"));
  });
  it("a document requirement proven by reading says so on the record, the table, the verdict and the one-line proof, never 'Proven: test'", () => {
    const { parts, workflow, proof } = proofOf("README.md contains the new line");
    const record = buildProofSummary({ table: parts.table, criteria: parts.criteria, claimTexts: parts.claimTexts, checkResults: [{ checkId: "q1", label: "README.md contains the new line", status: "PASS" }] });
    expect(record.requirements).toMatchObject([{ id: "1", status: "proven", provenBy: "file-read" }]);
    expect(proofLine(record)).toContain("Proven: file contents read - README.md contains the new line.");
    expect(proofLine(record)).not.toContain("Proven: test");
    expect(parts.render(0).requirements.join("\n")).toContain("✅ Proven: file contents read");
    expect(requirementsOf(parts)).toMatchObject([{ id: "1", result: "proven", provenBy: "file-read" }]);
    const body = workflowPullRequestBody(task, workflow, "# Plan\n", undefined, { changedFiles: readme, proof });
    expect(body).toContain("Proven: file contents read");
    expect(body).not.toContain("Proven: test");
    expect(mergeBoxProofLine(record)).toContain("Proven: file contents read");
  });
  it("a requirement about behaviour is not proven by reading a file, however the table reads", () => {
    const { parts } = proofOf("Users can open README.md and see the new line");
    expect(parts.table.rows[0]?.result).toBe("proven");
    const record = buildProofSummary({ table: parts.table, criteria: parts.criteria, claimTexts: parts.claimTexts, checkResults: [] });
    expect(record.requirements[0]?.status).toBe("not_proven");
    expect(record.notChecked.map((gap) => gap.why)).toContain(FILE_READ_NOT_TEXT_WORDS);
    expect(parts.render(0).requirements.join("\n")).toContain(`not proven (${FILE_READ_NOT_TEXT_WORDS})`);
    expect(requirementsOf(parts)).toMatchObject([{ id: "1", result: "passed" }]);
  });
  it("a requirement proven by a browser check and a file read says the weakest way: file contents read", () => {
    const { parts } = proofOf("README.md contains the new line", [assertion()]);
    expect(parts.provenIds?.get("1")?.method).toBe("file-read");
  });
  it("a plain test is stronger than a file read when the record ranks the methods", () => {
    const rank = (method: (typeof PROVEN_BY)[number]) => PROVEN_BY.indexOf(method);
    expect(rank("test")).toBeLessThan(rank("file-read"));
    expect(proofLevelFor([requirement("1", "proven")], [])).toBe("proven");
  });
});

describe("fix 4: a target must be a real name", () => {
  it("'the', 'the page' and 'button' name nothing; a named element or quoted text does", () => {
    const text = "Show the export button on the orders page";
    for (const target of ["the", "The", "the page", "button", "a", "page", "it"]) expect(requirementNamesTarget(text, target), target).toBe(false);
    expect(requirementNamesTarget(text, "export button")).toBe(true);
    expect(requirementNamesTarget("The save control shows \"OK\" after saving", "OK")).toBe(true);
    expect(requirementNamesTarget("Click #export-csv to download", "#export-csv")).toBe(true);
  });
  it("an assertion on 'the' proves nothing even though the requirement's words contain it", () => {
    const plan = planOf({ claims: [{ id: "1", text: "Show the export button" }], checks: { proposed: [], proves: {} } });
    const table = buildProofTable({ plan, checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined });
    const record = buildProofSummary({ table, checkResults: [], assertions: [assertion({ target: "the" })], candidateDigest: CODE.digest, planDigest: PLAN_DIGEST });
    expect(record.requirements[0]?.status).toBe("not_proven");
    expect(record.notChecked[0]?.why).toBe("the check asserted something the requirement does not name");
    const named = buildProofSummary({ table, checkResults: [], assertions: [assertion({ target: "export button" })], candidateDigest: CODE.digest, planDigest: PLAN_DIGEST });
    expect(named.requirements[0]?.status).toBe("proven");
  });
});
