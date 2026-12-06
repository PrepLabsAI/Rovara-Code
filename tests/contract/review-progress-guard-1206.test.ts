// The progress guard for review fix rounds (owner decision 2026-12-06, Fable cost report): automatic review rounds end when a fix round does NOT lower the number of must-fix findings, a finding that restates an earlier
// one ("Not fixed from the last review round: ...") counts once, and Rovara records `no-progress` as the reason it asked, so the existing blocked / Ask path tells the person why it stopped.
// Beta 2026-12-06 (task 74559261): three review rounds, four must-fix findings every round, $1.33 on a $0.85 estimate, stopped only by the send-back limit with that wrong reason.
import { describe, expect, it } from "vitest";
import {
  AUTO_FIX_ASK_REASONS, NOT_FIXED_LEAD, WORKFLOW_AGENTX_ACTOR_ID, WorkflowDecisionRecordSchema, WorkflowSnapshotSchema, autoFixDecision, createCandidateManifest, createWorkflowSnapshot, distinctMustFixCount,
  reviewMadeNoProgress, reviewRoundProgress, wholeTaskSpendUsd, workflowFindingFingerprint, type AutoFixBudget, type WorkflowDecision, type WorkflowSnapshot,
} from "@agentx/contracts";
import { autoFixAskReasonSentence } from "../../packages/broker/src/developer/autofix-messages.js";

const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const ownerId = "a".repeat(64);
const NOW = "2026-12-06T12:00:00.000Z";
const candidate = createCandidateManifest([{ repositoryId: "app", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const LEAD = NOT_FIXED_LEAD;

const budget = (): AutoFixBudget => ({ enabled: true, dayBudgetHasRoom: true, baselineRequests: 0, spend: { spentUsd: wholeTaskSpendUsd(0.5), roundEstimateUsd: 0.3, capUsd: 15 } });
const approval = (): WorkflowDecision => WorkflowDecisionRecordSchema.parse({ requestId: uuid(1), workflowRevision: 2, decision: "APPROVE", actorId: ownerId, actorRole: "TASK_OWNER", reason: "approved", artifactDigest: "b".repeat(64), at: NOW });
const autoFix = (n: number): WorkflowDecision => WorkflowDecisionRecordSchema.parse({ requestId: uuid(n), workflowRevision: 5, decision: "REQUEST_CHANGES", actorId: WORKFLOW_AGENTX_ACTOR_ID, actorRole: "AGENTX", reason: "automatic", source: "AUTO_FIX", at: NOW, auto: { stage: "REVIEW", candidateDigest: candidate.digest } });
const finding = (text: string) => ({ text, origin: "INTRODUCED", blocking: true });
const review = (role: "CRITIC" | "SECURITY", findings: Array<{ text: string; origin: string; blocking?: boolean }>) => ({
  operationId: uuid(role === "CRITIC" ? 90 : 91), candidateDigest: candidate.digest, role, provider: "p", version: "1", status: findings.length === 0 ? "PASS" : "FINDINGS", findings, readOnly: true, recordedAt: NOW,
});
const earlier = (...texts: Array<[string, string]>) => ({ findings: texts.map(([role, text]) => ({ role, text })) });

/** A review round that blocked: the reviews of the current code, with what the round before left (`earlierReview`) and the automatic send-backs so far. */
function blockedReview(reviews: Array<ReturnType<typeof review>>, over: Record<string, unknown> = {}): WorkflowSnapshot {
  return WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId, now: NOW }), revision: 7, stage: "REVIEW", state: "BLOCKED", candidate, decisions: [approval()], reviews, ...over });
}
const decide = (workflow: WorkflowSnapshot) => autoFixDecision(workflow, {}, budget());

// The four security findings of the beta task, each restated by the reviewer in the next round the way its second-round answer words a finding it did not find fixed.
const FOUR = ["The helper's return type is not exported, so type-check fails", "The new test imports a module that does not exist", "The null case is not handled in trim()", "The README example still shows the old signature"];
const restated = (text: string, evidence = "still missing in src/trim.ts:12") => `${LEAD}${text} (${evidence})`;

describe("counting must-fix problems: a finding that restates an earlier one counts once", () => {
  it("counts different problems, and the same problem once however it is worded back", () => {
    expect(distinctMustFixCount([])).toBe(0);
    expect(distinctMustFixCount(FOUR.map((text) => ({ role: "SECURITY", text })))).toBe(4);
    // The reviewer lists the original AND the "not fixed" restatement of it in one report: one problem.
    expect(distinctMustFixCount([{ role: "SECURITY", text: FOUR[0]! }, { role: "SECURITY", text: restated(FOUR[0]!) }])).toBe(1);
    // A restatement of a restatement (round three) is still that problem.
    expect(distinctMustFixCount([{ role: "SECURITY", text: restated(FOUR[0]!) }, { role: "SECURITY", text: `${LEAD}${restated(FOUR[0]!)} (checked again in round 3)` }])).toBe(1);
    // The same words from the other review are another finding (each review answers for its own); and a different problem is different.
    expect(distinctMustFixCount([{ role: "SECURITY", text: FOUR[0]! }, { role: "CRITIC", text: FOUR[0]! }, { role: "SECURITY", text: FOUR[1]! }])).toBe(3);
  });
  it("does not merge two short, different findings that merely start alike", () => {
    expect(distinctMustFixCount([{ role: "CRITIC", text: "Null deref" }, { role: "CRITIC", text: "Null deref in cart" }])).toBe(2);
    expect(distinctMustFixCount([{ role: "CRITIC", text: "Null deref" }, { role: "CRITIC", text: "null  deref" }])).toBe(1);
  });
});

describe("the round-to-round comparison", () => {
  it("has nothing to compare in a first review round (no round before it)", () => {
    const first = blockedReview([review("SECURITY", FOUR.map(finding))]);
    expect(reviewRoundProgress(first)).toBeUndefined();
    expect(reviewMadeNoProgress(first)).toBe(false);
    expect(decide(first)).toEqual({ action: "SEND_BACK", codes: ["review-findings"] });
  });

  it("REPLAY of the beta task: four must-fix findings in round one, the same four (restated) in round two: no progress, the person is asked with the reason, at the second round, not the third", () => {
    const secondRound = blockedReview([review("SECURITY", FOUR.map((text) => finding(restated(text))))], { earlierReview: earlier(...FOUR.map((text): [string, string] => ["SECURITY", text])), decisions: [approval(), autoFix(2)] });
    expect(reviewRoundProgress(secondRound)).toEqual({ previous: 4, current: 4 });
    expect(reviewMadeNoProgress(secondRound)).toBe(true);
    // Before the guard this answered SEND_BACK (one send-back used of two) and the third round was paid for.
    expect(decide(secondRound)).toEqual({ action: "ASK", reason: "no-progress", codes: ["review-findings"] });
  });

  it("an original and its restatement in the same report are one problem: 1 now against 1 before is no progress, and 2 distinct against 3 is progress", () => {
    const sameOne = blockedReview([review("SECURITY", [finding(FOUR[0]!), finding(restated(FOUR[0]!))])], { earlierReview: earlier(["SECURITY", FOUR[0]!]) });
    expect(reviewRoundProgress(sameOne)).toEqual({ previous: 1, current: 1 });
    expect(decide(sameOne)).toMatchObject({ action: "ASK", reason: "no-progress" });
    const fewer = blockedReview([review("SECURITY", [finding(restated(FOUR[0]!)), finding(FOUR[1]!)])], { earlierReview: earlier(["SECURITY", FOUR[0]!], ["SECURITY", FOUR[1]!], ["SECURITY", FOUR[2]!]), decisions: [approval(), autoFix(2)] });
    expect(reviewRoundProgress(fewer)).toEqual({ previous: 3, current: 2 });
    expect(decide(fewer)).toEqual({ action: "SEND_BACK", codes: ["review-findings"] });
  });

  it("a fix round that lowers the count is sent back again; one that raises it, or leaves it, asks", () => {
    const base = { decisions: [approval(), autoFix(2)] };
    const lowered = blockedReview([review("CRITIC", FOUR.slice(0, 2).map(finding))], { ...base, earlierReview: earlier(...FOUR.map((text): [string, string] => ["CRITIC", text])) });
    expect(decide(lowered)).toEqual({ action: "SEND_BACK", codes: ["review-findings"] });
    const same = blockedReview([review("CRITIC", FOUR.map(finding))], { ...base, earlierReview: earlier(...FOUR.map((text): [string, string] => ["CRITIC", text])) });
    expect(decide(same)).toMatchObject({ action: "ASK", reason: "no-progress" });
    const more = blockedReview([review("CRITIC", FOUR.map(finding)), review("SECURITY", [finding("A secret is logged")])], { ...base, earlierReview: earlier(...FOUR.map((text): [string, string] => ["CRITIC", text])) });
    expect(reviewRoundProgress(more)).toEqual({ previous: 4, current: 5 });
    expect(decide(more)).toMatchObject({ action: "ASK", reason: "no-progress" });
  });

  it("findings the owner accepted are not open, so they do not count against progress", () => {
    const accepted = FOUR.slice(1).map((text) => ({ candidateDigest: candidate.digest, role: "SECURITY" as const, fingerprint: workflowFindingFingerprint("SECURITY", { text }), text, reason: "known", actorId: ownerId, at: NOW }));
    const round = blockedReview([review("SECURITY", FOUR.map(finding))], { earlierReview: earlier(...FOUR.map((text): [string, string] => ["SECURITY", text])), acceptedFindings: accepted, decisions: [approval(), autoFix(2)] });
    expect(reviewRoundProgress(round)).toEqual({ previous: 4, current: 1 });
    expect(decide(round)).toEqual({ action: "SEND_BACK", codes: ["review-findings"] });
  });

  it("notes (blocking false) are not must-fix findings and never count", () => {
    const note = { text: "Rename the helper", origin: "INTRODUCED", blocking: false, severity: "LOW" };
    const round = blockedReview([review("CRITIC", [finding(FOUR[0]!), note])], { earlierReview: earlier(["CRITIC", FOUR[0]!], ["CRITIC", FOUR[1]!]), decisions: [approval(), autoFix(2)] });
    expect(reviewRoundProgress(round)).toEqual({ previous: 2, current: 1 });
  });

  it("the guard is only for review findings: a failed check on the same task is not read as no progress", () => {
    const checks = WorkflowSnapshotSchema.parse({ ...blockedReview([]), stage: "VERIFY", earlierReview: earlier(["CRITIC", FOUR[0]!]) });
    expect(decide(checks)).not.toMatchObject({ reason: "no-progress" });
  });

  it("the stop reason is a fixed, recorded reason with words for the person", () => {
    expect(AUTO_FIX_ASK_REASONS).toContain("no-progress");
    const words = autoFixAskReasonSentence("no-progress");
    expect(words).toMatch(/did not lower the number of problems/u);
    expect(words, "not the send-back-limit sentence").not.toBe(autoFixAskReasonSentence("send-back-limit"));
  });
});
