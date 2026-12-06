// Owner decisions 2026-12-03 on the review loop: only a blocking finding sends work back; a note never costs a round; round two checks round one's blocking findings (fixed or not fixed, with evidence) instead of
// reviewing from scratch; a security finding the reviewer marks blocking still blocks; the step's maxRounds still holds; and the rounds and the blocking/non-blocking counts are recorded.
import { describe, expect, it } from "vitest";
import {
  BLOCKING_RULE, WorkflowReviewReportSchema, WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, findingBlocks, parseWorkflowReviewerResponse, recordWorkflowVerification, reviewJsonShape,
  sendBackProblems, submitWorkflowReview, workflowSendBackOffered, earlierReviewOf, type WorkflowProgram, type WorkflowSnapshot,
} from "@agentx/contracts";
import { recordCatch } from "../../packages/broker/src/core/decisions/change-tier.js";

const at = "2026-12-03T12:00:00.000Z";
const TASK_ID = "00000000-0000-4000-8000-0000000000b1";
const PROGRAM: WorkflowProgram = { steps: [
  { id: "plan", kind: "plan" }, { id: "plan_critic", kind: "plan_critic" }, { id: "build", kind: "build" }, { id: "check", kind: "check" },
  { id: "review", kind: "review", reviewers: ["code", "security"], onFindings: { backTo: "build", maxRounds: 3 } }, { id: "pull_request", kind: "pull_request" },
] };
const code = (n: number) => createCandidateManifest([{ repositoryId: "payments", commitSha: String(n).repeat(40), treeSha: String(n).repeat(40), baseCommitSha: "e".repeat(40) }]);
const answer = (body: unknown) => JSON.stringify(body);
const blockingBug = { text: "Null deref on empty cart", origin: "INTRODUCED", severity: "HIGH", file: "src/cart.ts", line: 4, blocking: true };
const nit = { text: "Rename x to total", origin: "INTRODUCED", severity: "LOW", file: "src/cart.ts", line: 9, blocking: false };

function reviewing(candidate = code(1), extra: Record<string, unknown> = {}): WorkflowSnapshot {
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: TASK_ID, ownerId: "a".repeat(64), now: at, definitionVersion: "1.1.0", program: PROGRAM }),
    revision: 5, stage: "REVIEW", state: "WAITING", programStepId: "review", candidate,
    verification: { candidateDigest: candidate.digest, producer: "broker", environmentId: "test", recordedAt: at, results: [{ checkId: "unit", status: "PASS" }] },
    ...extra,
  });
}
const report = (current: WorkflowSnapshot, role: "CRITIC" | "SECURITY", parsedFrom: string, options: Parameters<typeof parseWorkflowReviewerResponse>[1] = {}) => {
  const parsed = parseWorkflowReviewerResponse(parsedFrom, { role, ...options });
  return WorkflowReviewReportSchema.parse({
    operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: current.candidate!.digest, role, provider: "anthropic", version: "claude-opus-5-5", status: parsed.status, findings: parsed.findings,
    ...(parsed.earlier === undefined ? {} : { earlier: parsed.earlier }), readOnly: true, recordedAt: at,
  });
};
/** Both reviews of one round recorded; returns the workflow after the second one. */
const round = (current: WorkflowSnapshot, code_: string, security: string, options: Parameters<typeof parseWorkflowReviewerResponse>[1] = {}) =>
  submitWorkflowReview(submitWorkflowReview(current, report(current, "CRITIC", code_, options), at), report(current, "SECURITY", security), at);

describe("a finding that is a note never sends the work back", () => {
  it("findingBlocks: a note does not block, an unmarked finding (every older report) still does, and a HIGH finding is never a note", () => {
    expect(findingBlocks({ origin: "INTRODUCED", blocking: false, severity: "LOW" }, "CRITIC")).toBe(false);
    // A security reviewer's finding is never a note, whatever its severity or flag.
    expect(findingBlocks({ origin: "INTRODUCED", blocking: false, severity: "MEDIUM" }, "SECURITY")).toBe(true);
    expect(findingBlocks({ origin: "INTRODUCED", blocking: false, severity: "LOW" }, "SECURITY")).toBe(true);
    expect(findingBlocks({ origin: "INTRODUCED", blocking: false }, "SECURITY")).toBe(true);
    expect(findingBlocks({ origin: "INTRODUCED", blocking: true, severity: "LOW" }, "CRITIC")).toBe(true);
    expect(findingBlocks({ origin: "INTRODUCED" }, "CRITIC")).toBe(true);
    expect(findingBlocks({ origin: "INTRODUCED", blocking: false, severity: "HIGH" }, "CRITIC")).toBe(true);
    expect(findingBlocks({ origin: "PRE_EXISTING", blocking: true }, "CRITIC")).toBe(false);
    expect(findingBlocks("an old plain string finding", "CRITIC")).toBe(true);
    // A security finding is never advisory, whatever the flag says.
    expect(findingBlocks({ origin: "INTRODUCED", advisory: true, blocking: true }, "SECURITY")).toBe(true);
  });

  it("a review with only notes passes, keeps the notes, and goes on to the pull request", () => {
    const start = reviewing();
    const next = round(start, answer({ findings: [nit] }), answer({ findings: [] }));
    expect(next).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
    expect(next.programRounds).toEqual({ review: 1 });
    expect(next.reviews?.find((review) => review.role === "CRITIC")).toMatchObject({ status: "PASS", findings: [{ text: nit.text, blocking: false }] });
    expect(sendBackProblems(next)).toEqual([]);
  });

  it("a blocking finding goes back to the build step and is what the coder is told", () => {
    const start = reviewing();
    const next = round(start, answer({ findings: [nit, blockingBug] }), answer({ findings: [] }));
    expect(next).toMatchObject({ stage: "IMPLEMENT", state: "READY", programStepId: "build" });
    expect(sendBackProblems(next).map((problem) => problem.text)).toEqual(["Null deref on empty cart (src/cart.ts:4)"]);
  });

  it("a security finding always blocks: marked blocking, marked a note, or unmarked", () => {
    const start = reviewing();
    const secBlocking = { text: "Token logged in clear", origin: "INTRODUCED", severity: "LOW", blocking: true, file: "src/log.ts", line: 2 };
    const blocked = round(start, answer({ findings: [] }), answer({ findings: [secBlocking] }));
    expect(blocked).toMatchObject({ stage: "IMPLEMENT", state: "READY", programStepId: "build" });
    expect(blocked.reviews?.find((review) => review.role === "SECURITY")).toMatchObject({ status: "FINDINGS" });
    const noted = round(start, answer({ findings: [] }), answer({ findings: [{ ...secBlocking, blocking: false }] }));
    expect(noted).toMatchObject({ stage: "IMPLEMENT", programStepId: "build" });
    expect(noted.reviews?.find((review) => review.role === "SECURITY")).toMatchObject({ status: "FINDINGS" });
    // An unmarked security finding blocks, as before this field.
    const { blocking: _unused, ...unmarked } = secBlocking;
    void _unused;
    expect(round(start, answer({ findings: [] }), answer({ findings: [unmarked] }))).toMatchObject({ stage: "IMPLEMENT" });
  });

  it("maxRounds holds: the third round with a blocking finding blocks the step instead of going back", () => {
    let current = reviewing();
    for (let n = 1; n <= 2; n += 1) {
      current = round(current, answer({ findings: [blockingBug] }), answer({ findings: [] }));
      expect(current, `round ${String(n)}`).toMatchObject({ stage: "IMPLEMENT", programStepId: "build" });
      current = reviewing(code(n + 1), { programRounds: current.programRounds, ...(current.earlierReview === undefined ? {} : { earlierReview: current.earlierReview }) });
    }
    const last = round(current, answer({ findings: [blockingBug] }), answer({ findings: [] }));
    expect(last).toMatchObject({ stage: "REVIEW", state: "BLOCKED", programRounds: { review: 3 } });
    expect(last.blockReason).toMatch(/did not pass/);
    // The step is blocked on a blocking finding: sending it back is what the owner is offered.
    expect(workflowSendBackOffered(last)).toBe(true);
  });

  it("the reviewer's shape asks for the flag, with a rule that names correctness, security, missing proof, data loss and public interfaces, and says style and naming never block", () => {
    for (const role of ["CRITIC", "SECURITY"] as const) {
      expect(reviewJsonShape(role)).toContain('"blocking":boolean');
      expect(reviewJsonShape(role)).toContain(BLOCKING_RULE);
    }
    expect(BLOCKING_RULE).toMatch(/correctness bug, a security issue, a failing or missing proof of the change.*data loss.*public interface/);
    expect(BLOCKING_RULE).toMatch(/Style and naming nits never block/);
    // The rule names no language, framework or product.
    expect(BLOCKING_RULE).not.toMatch(/typescript|javascript|python|java\b|react|node|npm|jest|vitest|pytest/i);
  });
});

describe("round two checks round one", () => {
  const earlier = [{ text: "Null deref on empty cart", file: "src/cart.ts", line: 4 }, { text: "Totals ignore tax", file: "src/total.ts" }];

  it("remembers the blocking findings of the round when new code replaces it, and forgets them after a clean round", () => {
    const start = reviewing();
    const sentBack = round(start, answer({ findings: [blockingBug, nit] }), answer({ findings: [] }));
    expect(earlierReviewOf(reviewing(code(1), { reviews: sentBack.reviews }))).toEqual({ findings: [{ role: "CRITIC", text: blockingBug.text, file: "src/cart.ts", line: 4 }] });
    const verifying = WorkflowSnapshotSchema.parse({ ...sentBack, stage: "VERIFY", state: "WAITING" });
    const rebuilt = recordWorkflowVerification(verifying, { candidate: code(2), checks: { candidateDigest: code(2).digest, producer: "broker", environmentId: "test", recordedAt: at, results: [{ checkId: "unit", status: "PASS" }] }, now: at });
    expect(rebuilt.earlierReview).toEqual({ findings: [{ role: "CRITIC", text: blockingBug.text, file: "src/cart.ts", line: 4 }] });
    expect(rebuilt.reviews).toEqual([]);
    // The round that follows finds nothing blocking: the next new code carries no earlier findings.
    const clean = round(rebuilt, answer({ earlier: [{ n: 1, status: "fixed", evidence: "src/cart.ts:4 returns early" }], findings: [nit] }), answer({ findings: [] }), { earlier: [blockingBug] });
    expect(clean.reviews?.map((review) => review.status)).toEqual(["PASS", "PASS"]);
    // (Before the fix of 2026-12-04 this used `reviews: []`, code never reviewed; such code now carries the earlier findings on: see the next test.)
    const again = recordWorkflowVerification(WorkflowSnapshotSchema.parse({ ...reviewing(code(2), { earlierReview: rebuilt.earlierReview, reviews: clean.reviews }), stage: "VERIFY", state: "WAITING" }), {
      candidate: code(3), checks: { candidateDigest: code(3).digest, producer: "broker", environmentId: "test", recordedAt: at, results: [{ checkId: "unit", status: "PASS" }] }, now: at,
    });
    expect(again.earlierReview).toBeUndefined();
  });

  it("keeps the earlier findings when the new code is replaced again before any review of it finished (its checks failed)", () => {
    const sentBack = round(reviewing(), answer({ findings: [blockingBug] }), answer({ findings: [{ text: "Token logged", origin: "INTRODUCED", severity: "MEDIUM", file: "src/log.ts", line: 2 }] }));
    const verify = (from: WorkflowSnapshot, n: number, status: "PASS" | "FAILED") => recordWorkflowVerification(WorkflowSnapshotSchema.parse({ ...from, stage: "VERIFY", state: "WAITING" }), {
      candidate: code(n), checks: { candidateDigest: code(n).digest, producer: "broker", environmentId: "test", recordedAt: at, results: [{ checkId: "unit", status }] }, now: at,
    });
    const failedChecks = verify(sentBack, 2, "FAILED");
    expect(failedChecks.earlierReview?.findings.map((finding) => finding.role)).toEqual(["CRITIC", "SECURITY"]);
    // Coding again after the failed checks: code 3 replaces code 2, which was never reviewed; the round-one findings still reach the next review.
    const rebuilt = verify(failedChecks, 3, "PASS");
    expect(rebuilt.earlierReview).toEqual(failedChecks.earlierReview);
    // A role that answered on the replaced code hands on its own result; a role whose review had no answer keeps its earlier findings.
    const reviewed = reviewing(code(3), { earlierReview: rebuilt.earlierReview });
    const critic = report(reviewed, "CRITIC", answer({ earlier: [{ n: 1, status: "fixed", evidence: "src/cart.ts:4" }], findings: [] }), { earlier: [{ text: blockingBug.text }] });
    const securityNoAnswer = { ...report(reviewed, "SECURITY", "not json"), status: "UNKNOWN" as const };
    const partly = submitWorkflowReview(submitWorkflowReview(reviewed, critic, at), securityNoAnswer, at);
    const next = verify(WorkflowSnapshotSchema.parse({ ...partly, reviews: [critic, securityNoAnswer] }), 4, "PASS");
    expect(next.earlierReview?.findings.map((finding) => finding.role)).toEqual(["SECURITY"]);
  });

  it("an earlier finding the reviewer finds fixed passes the round, and the verdict is recorded with its evidence", () => {
    const parsed = parseWorkflowReviewerResponse(answer({ earlier: [{ n: 1, status: "fixed", evidence: "src/cart.ts:4 now returns early" }, { n: 2, status: "fixed", evidence: "tax added in src/total.ts:12" }], findings: [] }), { role: "CRITIC", earlier });
    expect(parsed).toMatchObject({ status: "PASS", findings: [], earlier: [{ n: 1, status: "fixed" }, { n: 2, status: "fixed" }] });
    const stored = WorkflowReviewReportSchema.parse({ operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: "a".repeat(64), role: "CRITIC", provider: "anthropic", version: "claude-opus-5-5", status: "PASS", findings: [], earlier: parsed.earlier, readOnly: true, recordedAt: at });
    expect(stored.earlier).toHaveLength(2);
  });

  it("an earlier finding not fixed stands again as a blocking finding, with the evidence, at its file and line", () => {
    const parsed = parseWorkflowReviewerResponse(answer({ earlier: [{ n: 1, status: "not_fixed", evidence: "cart.ts:4 still dereferences items[0]" }, { n: 2, status: "fixed", evidence: "src/total.ts:12" }], findings: [] }), { role: "CRITIC", earlier });
    expect(parsed.status).toBe("FINDINGS");
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]).toMatchObject({ origin: "INTRODUCED", blocking: true, file: "src/cart.ts", line: 4 });
    expect(parsed.findings[0]!.text).toContain("Not fixed from the last review round: Null deref on empty cart");
    expect(parsed.findings[0]!.text).toContain("still dereferences items[0]");
    expect(parsed.earlier).toEqual([{ n: 1, status: "not_fixed", evidence: "cart.ts:4 still dereferences items[0]" }, { n: 2, status: "fixed", evidence: "src/total.ts:12" }]);
    // A not-fixed finding sends the work back like any blocking finding.
    const start = reviewing(code(2));
    const next = round(start, answer({ earlier: [{ n: 1, status: "not_fixed", evidence: "still there" }, { n: 2, status: "fixed", evidence: "ok" }], findings: [] }), answer({ findings: [] }), { earlier });
    expect(next).toMatchObject({ stage: "IMPLEMENT", programStepId: "build" });
  });

  it("a number the reviewer skips reads as not fixed; an answer with no earlier part, or a malformed one, is not an answer", () => {
    const skipped = parseWorkflowReviewerResponse(answer({ earlier: [{ n: 2, status: "fixed", evidence: "src/total.ts:12" }], findings: [] }), { role: "CRITIC", earlier });
    expect(skipped.status).toBe("FINDINGS");
    expect(skipped.earlier?.[0]).toMatchObject({ n: 1, status: "not_fixed" });
    const bad = { status: "UNKNOWN", findings: [], failureReason: "INVALID_SHAPE" };
    expect(parseWorkflowReviewerResponse(answer({ findings: [] }), { role: "CRITIC", earlier })).toEqual(bad);
    for (const entry of [{ n: 3, status: "fixed", evidence: "x" }, { n: 1, status: "maybe", evidence: "x" }, { n: 1, status: "fixed" }, { n: 1, status: "fixed", evidence: "x", extra: 1 }, { n: 0, status: "fixed", evidence: "x" }]) {
      expect(parseWorkflowReviewerResponse(answer({ earlier: [entry], findings: [] }), { role: "CRITIC", earlier }), JSON.stringify(entry)).toEqual(bad);
    }
    expect(parseWorkflowReviewerResponse(answer({ earlier: [{ n: 1, status: "fixed", evidence: "x" }, { n: 1, status: "fixed", evidence: "y" }], findings: [] }), { role: "CRITIC", earlier })).toEqual(bad);
    // Nothing asked: an earlier key is not accepted.
    expect(parseWorkflowReviewerResponse(answer({ earlier: [], findings: [] }), { role: "CRITIC" })).toEqual(bad);
  });

  it("round two raises a new blocking finding for something new, beside the verdicts, and the shape and rule say so", () => {
    const parsed = parseWorkflowReviewerResponse(answer({ earlier: [{ n: 1, status: "fixed", evidence: "a" }, { n: 2, status: "fixed", evidence: "b" }], findings: [{ text: "New race in cache refresh", origin: "INTRODUCED", severity: "HIGH", blocking: true, file: "src/cache.ts", line: 3 }] }), { role: "CRITIC", earlier });
    expect(parsed.status).toBe("FINDINGS");
    const shape = reviewJsonShape("CRITIC", { earlier: true });
    expect(shape).toContain('"earlier":[{"n":1,"status":"fixed"|"not_fixed"');
    expect(shape).toMatch(/Do not review the change from scratch/);
    expect(reviewJsonShape("CRITIC")).not.toMatch(/earlier/);
  });
});

describe("a report for a broker that predates the blocking flag", () => {
  it("notes: false drops the flag, so every finding blocks by the old rule, and the shape does not ask for it", () => {
    const parsed = parseWorkflowReviewerResponse(answer({ findings: [nit] }), { role: "CRITIC", notes: false });
    expect(parsed.status).toBe("FINDINGS");
    expect(parsed.findings[0]).not.toHaveProperty("blocking");
    expect(reviewJsonShape("CRITIC", { notes: false })).not.toMatch(/blocking/);
    expect(reviewJsonShape("SECURITY", { notes: false })).not.toMatch(/blocking/);
  });
});

describe("the task evidence counts rounds and blocking against non-blocking", () => {
  it("each review run adds one round, and findings minus mustFix is the number of notes", () => {
    const first = recordCatch(undefined, { step: "code_review", findings: 3, mustFix: 1 });
    expect(first.catchCounters).toEqual([{ step: "code_review", findings: 3, mustFix: 1, changedCode: 0, rounds: 1 }]);
    const second = recordCatch(first, { step: "code_review", findings: 1, mustFix: 0 });
    expect(second.catchCounters).toEqual([{ step: "code_review", findings: 1, mustFix: 0, changedCode: 0, rounds: 2 }]);
    expect(recordCatch(second, { step: "security_review", findings: 0, mustFix: 0 }).catchCounters?.map((counter) => [counter.step, counter.rounds])).toEqual([["code_review", 2], ["security_review", 1]]);
  });
});
