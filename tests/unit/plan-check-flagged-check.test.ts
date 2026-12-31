// FABLE-FIX-DESIGN-1207 2.7 (owner D3, gap 276): when the plan check doubts a check, the check STILL RUNS, the doubt is shown (one sentence, on every surface), and the check counts as proof only if a person
// ticks "trust this check". The beta case: an awk script whose END block overrides the exit status passed, the plan check had flagged it, and the proof still said "passed". The point names the check by id,
// never by matching its label in text, and a model rated below "full" cannot turn the doubt into a note.
import { describe, expect, it } from "vitest";
import {
  PLAN_CRITIC_REVISIONS_MAX, WorkflowTransitionError, decideWorkflow, submitWorkflowArtifact,
  WorkflowDecisionRequestSchema, WorkflowSnapshotSchema, createWorkflowSnapshot, doubtedCheckSentence, untrustedDoubtedCheckIds, readPlanCritique, type PlanDocument, type WorkflowCheck,
} from "@agentx/contracts";
import { doubtedChecksOf, ownCheckOutcome, withDoubtedChecks } from "../../packages/broker/src/core/plan/own-check-points.js";
import { planCheckPointsOf } from "../../packages/broker/src/core/decisions/plan-points.js";
import { DOUBTED_PROOF_PREFIX, buildProofTable } from "../../packages/broker/src/core/proof/proof-table.js";
import { planDocument } from "../support/plan-documents.js";

const NOW = "2026-12-07T12:00:00.000Z";
const awk: WorkflowCheck = { id: "proposed-1", label: "README names the packages folder", command: { cwd: "repo/demo", executable: "awk", args: ["END{exit !f}", "README.md"], timeoutSeconds: 30 } };
const other: WorkflowCheck = { id: "proposed-2", label: "README line stays", command: { cwd: "repo/demo", executable: "grep", args: ["-qF", "stays", "README.md"], timeoutSeconds: 30 } };
const workflow = () => WorkflowSnapshotSchema.parse({
  ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: NOW }),
  checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [awk, other] },
});
const doubt = { id: "p1", severity: "blocking" as const, text: "The END block overrides the exit status, so this check passes whatever the file says.", claimId: "1", checkId: "proposed-1" };

describe("the point names the check by id", () => {
  it("a point with a check id is read from the plan check's block and kept", () => {
    const block = JSON.stringify({ verdict: "revise", points: [{ severity: "blocking", text: doubt.text, claimId: "1", checkId: "proposed-1" }] });
    const read = readPlanCritique(`\`\`\`rovara-plan-critique\n${block}\n\`\`\``);
    expect(JSON.stringify(read)).toContain("proposed-1");
  });
  it("only a plain id is accepted (nothing else can name a check)", () => {
    const block = JSON.stringify({ verdict: "revise", points: [{ severity: "blocking", text: "x is wrong", checkId: "Check: README names" }] });
    expect(JSON.stringify(readPlanCritique(`\`\`\`rovara-plan-critique\n${block}\n\`\`\``))).not.toContain("README names");
  });
});

describe("a doubted check runs, shows the doubt, and does not count as proof until a person trusts it", () => {
  it("is recorded on the check policy whatever the rating, with the check's own label", () => {
    const doubted = doubtedChecksOf(workflow(), [doubt]);
    expect(doubted).toEqual([{ checkId: "proposed-1", label: "README names the packages folder", text: doubt.text, claimId: "1", claimIds: ["point:0"] }]);
    const recorded = withDoubtedChecks(workflow(), doubted);
    expect(recorded.checkPolicy?.doubted).toHaveLength(1);
    expect(untrustedDoubtedCheckIds(recorded.checkPolicy)).toEqual(["proposed-1"]);
  });
  it("a note about a check is not a doubt, and a point about no check names none", () => {
    expect(doubtedChecksOf(workflow(), [{ ...doubt, severity: "note" }, { ...doubt, checkId: undefined }])).toEqual([]);
  });
  it("the card line is one sentence, the same on every surface, and says what trusting does", () => {
    const entry = { checkId: "proposed-1", label: "README names the packages folder", text: "The END block overrides the exit status." };
    expect(doubtedCheckSentence(entry, false)).toContain("It still runs, but it does not count as proof unless you trust it.");
    expect(doubtedCheckSentence(entry, true)).toContain("You trusted this check, so it counts as proof.");
    const points = planCheckPointsOf({ status: "done", critiques: [{ verdict: "revise", points: [doubt], model: { provider: "anthropic", modelId: "m", company: "anthropic" } }], revisedAt: undefined } as never, planDocument(), { doubted: [entry] });
    expect(points[0]!.text).toContain("does not count as proof unless you trust it");
  });
  it("only the doubted checks of the plan can be trusted at approval, and only by an approval", () => {
    const base = { requestId: "00000000-0000-4000-8000-000000000001", expectedRevision: 1, decision: "APPROVE", artifactDigest: "a".repeat(64), reason: "Approved." };
    expect(WorkflowDecisionRequestSchema.safeParse({ ...base, trustedCheckIds: ["proposed-1"] }).success).toBe(true);
    expect(WorkflowDecisionRequestSchema.safeParse({ ...base, decision: "REJECT", trustedCheckIds: ["proposed-1"] }).success).toBe(false);
    expect(WorkflowDecisionRequestSchema.safeParse({ ...base, trustedCheckIds: ["proposed-1", "proposed-1"] }).success).toBe(false);
  });
});

describe("the proof says 'ran and passed; the plan check doubted this check', never 'proven'", () => {
  const plan: PlanDocument = planDocument({
    claims: [{ id: "1", text: "README.md names the packages folder" }], notChanging: ["None"], decisions: [],
    checks: { proposed: [awk], proves: { "proposed-1": ["1"] } },
  });
  const candidate = "d".repeat(64);
  const input = (doubtedCheckIds?: string[]) => ({ plan, testProof: undefined, checkResults: [{ checkId: "proposed-1", status: "PASS" as const }], scenarioRows: [], candidateDigest: candidate, recordedCheckIds: ["proposed-1"], ...(doubtedCheckIds === undefined ? {} : { doubtedCheckIds }) });
  it("an undoubted passing check keeps its row; a doubted one is 'passed' with the doubt's words", () => {
    const row = buildProofTable(input(["proposed-1"])).rows.find((entry) => entry.claimId === "1")!;
    expect(row.result).not.toBe("proven");
    expect(row.evidence[0]!.label.startsWith(DOUBTED_PROOF_PREFIX)).toBe(true);
    expect(row.evidence[0]!.notProvenReason).toBe("doubted_by_plan_check");
  });
  it("a check the person trusted is not marked (it is no longer in the untrusted list)", () => {
    const row = buildProofTable(input([])).rows.find((entry) => entry.claimId === "1")!;
    expect(row.evidence[0]!.notProvenReason).toBeUndefined();
  });
});

describe("the doubt is recorded from the plan check's own points, whatever happens to them after the last revision", () => {
  it("even when the outcome turns the blocking point into a note, the doubt about the named check is kept", () => {
    const points = [doubt];
    const last = { ...workflow(), critique: { revisions: PLAN_CRITIC_REVISIONS_MAX, critiques: [] } } as never;
    const outcome = ownCheckOutcome(last, { points, verdict: "revise" }, new Set());
    expect(outcome.points.every((point) => point.severity !== "blocking")).toBe(true);
    expect(doubtedChecksOf(workflow(), points).map((entry) => entry.checkId)).toEqual(["proposed-1"]);
  });
});

describe("the trust tick is recorded with the approval, and refuses anything the plan check did not doubt", () => {
  const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
  const plan = { id: "plan-v1", type: "plan" as const, version: 1, sha256: "b".repeat(64), producer: "agentx-planner", objectKey: `tasks/${taskId}/plan-v1.json`, createdAt: NOW, format: "structured" as const };
  const policy = { required: [], optional: [], selectedOptionalIds: [], proposed: [awk, other], doubted: [{ checkId: "proposed-1", label: awk.label, text: "The END block overrides the exit status." }] };
  const waiting = () => {
    const initial = createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, checkPolicy: { ...policy, doubted: undefined } });
    const submitted = submitWorkflowArtifact(initial, { expectedRevision: initial.revision, artifact: plan, now: NOW });
    // A new plan version proposes its checks afresh; the plan check then records its doubts on the policy.
    return { ...submitted, checkPolicy: policy } as typeof submitted;
  };
  const actor = { actorId: "a".repeat(64), role: "TASK_OWNER" as const };
  const approve = (extra: Record<string, unknown>) => decideWorkflow(waiting(), { requestId: "d532a6e0-3de1-44e3-a6d2-e8c635d77f2b", expectedRevision: waiting().revision, decision: "APPROVE", artifactDigest: plan.sha256, reason: "Approved.", ...extra }, actor, { now: NOW, allowedSkipStages: [], decisions: [] });

  it("an approval with the tick trusts that check; one without it leaves the check untrusted", () => {
    const trusted = approve({ trustedCheckIds: ["proposed-1"] });
    expect(trusted.checkPolicy?.trustedDoubtedIds).toEqual(["proposed-1"]);
    expect(untrustedDoubtedCheckIds(trusted.checkPolicy)).toEqual([]);
    expect(trusted.decisions.at(-1)?.trustedCheckIds).toEqual(["proposed-1"]);
    const plain = approve({});
    expect(untrustedDoubtedCheckIds(plain.checkPolicy)).toEqual(["proposed-1"]);
  });
  it("refuses a check the plan check did not doubt", () => {
    expect(() => approve({ trustedCheckIds: ["proposed-2"] })).toThrow(WorkflowTransitionError);
  });
});
