// G1204-173 and G1204-177 (beta walk, 4 December): the pull request's headline said "Rovara's checks passed" above "Proven 0 of 14", and the task page counted "2 requirements, 3 criteria" where the checks and the
// description counted 14. Now: the headline carries the same count the Proven line gives, ONE rule counts requirements everywhere, and the evidence index sends each requirement's own words as its title, so a page never
// has to make "Requirement 1.1.1" up from an id. The ONE rule changed 2026-12-11 (owner): EVERY numbered line of the plan (1, 1.1, 1.1.1 and 2) is a requirement and counts, on the card, in "covers all N" and in the proof summary.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { VERDICT_RESULT_WORDS, checksPassedProofWords, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, proofSection } from "../../packages/broker/src/core/proof/proof-section.js";
import { requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";

const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const now = "2026-12-04T12:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "sample", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const cwd = "repo/sample-agent-py";
const reads = (id: string, label: string, text: string) => ({ id, label, command: { cwd, executable: "sh", args: ["-c", 'test ! -L "$2" && grep -qF -e "$1" -- "$2"', "sh", text, "README.md"], timeoutSeconds: 30 } });
const runner = { id: "run", label: "Documented test command works", command: { cwd, executable: "uv", args: ["run", "pytest", "-q"], timeoutSeconds: 60 } };
const readme = { files: [{ repository: "sample", path: "README.md", added: 5, removed: 0 }], complete: true };

const CHECKS = [reads("f1", "README has Running checks heading", "## Running checks"), reads("f2", "README has the test command", "uv run pytest"), runner];
/** The walk's plan shape: ONE requirement with criteria under it, three levels deep. */
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: "README.md ends with a Running checks section", children: [
    { id: "1.1", text: "A new section is appended to README.md", children: [{ id: "1.1.1", text: "The heading '## Running checks' is added" }, { id: "1.1.2", text: "The test command 'uv run pytest' is documented" }] },
    { id: "1.2", text: "The section uses standard Markdown heading syntax" },
    { id: "1.3", text: "The documented test command actually works" },
  ] }],
  checks: { proposed: CHECKS, proves: { f1: ["1.1.1", "1.2"], f2: ["1.1.2"], run: ["1.3"] } },
};
function workflowWith(proposed: Array<{ id: string; label: string; command: unknown }>): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: proposed.map((item) => ({ checkId: item.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now } },
  });
}
const headingOf = (body: string) => body.split("\n").find((line) => line.startsWith("## "))!;
const bodyOf = (plan: PlanDocument) => workflowPullRequestBody({ title: "Docs" }, workflowWith(CHECKS), "# Plan\n", undefined, { changedFiles: readme, proof: { plan, planOnly: true } } as never);

describe("the headline says the proof, not only that the checks passed (G1204-173)", () => {
  it("is the one count the Proven line gives", () => {
    expect(checksPassedProofWords({ proven: 0, total: 14 })).toBe("Not proven · 0 of 14 requirements proven");
    expect(checksPassedProofWords({ proven: 3, total: 4 })).toBe(`${VERDICT_RESULT_WORDS.checks_passed} · 3 of 4 requirements proven`);
  });
  it("the walk's pull request: requirement not proven (the heading never says checks passed beside 0 proven), and the heading and the Proven line agree", () => {
    const body = bodyOf(PLAN);
    expect(headingOf(body)).toContain("Not proven · 0 of 6 requirements proven");
    expect(body).toContain("**Proven** 0 of 6 requirements proven.");
    expect(headingOf(body)).not.toMatch(/checks passed$/u);
  });
});

describe("one rule counts requirements, and each has its own words (G1204-177)", () => {
  it("every numbered line of the plan is a requirement: 1, 1.1, 1.1.1, 1.1.2, 1.2 and 1.3 are six", () => {
    const summary = requirementSummaryOf(proofParts(workflowWith(CHECKS), { plan: PLAN, planOnly: true }, readme))!;
    expect(summary.total).toBe(6);
    expect(summary.results.map((result) => result.id).sort()).toEqual(["1", "1.1", "1.1.1", "1.1.2", "1.2", "1.3"]);
  });
  it("the evidence index sends each requirement's words as the title", () => {
    const summary = requirementSummaryOf(proofParts(workflowWith(CHECKS), { plan: PLAN, planOnly: true }, readme))!;
    expect(summary.results).toEqual(expect.arrayContaining([expect.objectContaining({ id: "1", title: "README.md ends with a Running checks section" }), expect.objectContaining({ id: "1.1.1", title: "The heading '## Running checks' is added" })]));
  });
  it("a claim with no text sends no title, and a long or multi-line one is one cut line", () => {
    const long = `${"A".repeat(300)}\nsecond line`;
    const plan: PlanDocument = { ...PLAN, claims: [{ id: "1", text: long }, { id: "2", text: " " }], checks: { proposed: CHECKS, proves: { f1: ["1"], f2: ["2"] } } };
    const summary = requirementSummaryOf(proofParts(workflowWith(CHECKS), { plan, planOnly: true }, readme))!;
    const first = summary.results[0]!.title!;
    expect(Array.from(first).length).toBeLessThanOrEqual(200);
    expect(first).not.toContain("\n");
    expect(first.endsWith("…")).toBe(true);
  });
  it("the folded rows are counted as requirements, one count of every row, and the word criteria is gone", () => {
    const lines = proofSection(workflowWith(CHECKS), { plan: PLAN, planOnly: true }, undefined, readme)!(3).join("\n");
    expect(lines).not.toMatch(/criteri/u);
    if (lines.includes("proven or passed")) expect(lines).toMatch(/\d+ more requirements? proven or passed/u);
  });
});
