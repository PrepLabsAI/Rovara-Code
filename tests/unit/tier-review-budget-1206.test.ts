// The count of background reviewer calls one task may make (beta 2026-11-30: 813 calls in three days). Real in-memory store; the counter is the only thing under test.
import { describe, expect, it } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { REVIEWER_CALLS_PER_HEAD_MAX, REVIEWER_CALLS_PER_TASK_MAX, keepReviewResult, keptReviewResult, reserveReviewerCall, reviewerCallsPk } from "../../packages/broker/src/core/build-step/tier-review-budget.js";

const deps = (store = new MemoryDocumentStore()) => ({ store, companyId: "org_test" as never, now: () => new Date("2026-12-06T12:00:00.000Z") });

describe("reviewer calls are counted per head and per task, atomically, before they are made", () => {
  it("allows exactly the per-head number for one head, then refuses that head and no other", async () => {
    const d = deps();
    const answers: string[] = [];
    for (let call = 0; call < REVIEWER_CALLS_PER_HEAD_MAX + 3; call += 1) answers.push(await reserveReviewerCall(d, { taskId: "t1", head: "h1" }));
    expect(answers.filter((answer) => answer === "ok")).toHaveLength(REVIEWER_CALLS_PER_HEAD_MAX);
    expect(new Set(answers.slice(REVIEWER_CALLS_PER_HEAD_MAX))).toEqual(new Set(["head"]));
    expect(await reserveReviewerCall(d, { taskId: "t1", head: "h2" }), "a new head has its own count").toBe("ok");
  });

  it("a refused call is not counted (the head's count stops at its cap, the task's count never goes past what was allowed)", async () => {
    const d = deps();
    for (let call = 0; call < REVIEWER_CALLS_PER_HEAD_MAX + 5; call += 1) await reserveReviewerCall(d, { taskId: "t1", head: "h1" });
    expect((await d.store.get({ pk: reviewerCallsPk(d.companyId, "t1"), sk: "HEAD#h1" }))?.["count"]).toBe(REVIEWER_CALLS_PER_HEAD_MAX);
    expect((await d.store.get({ pk: reviewerCallsPk(d.companyId, "t1"), sk: "TASK" }))?.["count"]).toBe(REVIEWER_CALLS_PER_HEAD_MAX);
  });

  it("stops the whole task at its cap across many heads, and tells the task's cap from the head's", async () => {
    const d = deps();
    const limits = { perHead: 4, perTask: 10 };
    const answers: string[] = [];
    for (let call = 0; call < 14; call += 1) answers.push(await reserveReviewerCall(d, { taskId: "t1", head: `h${String(Math.floor(call / 4))}` }, limits));
    expect(answers.filter((answer) => answer === "ok")).toHaveLength(10);
    expect(answers[10]).toBe("task");
    // Another task is unaffected.
    expect(await reserveReviewerCall(d, { taskId: "t2", head: "h0" }, limits)).toBe("ok");
    expect(REVIEWER_CALLS_PER_TASK_MAX).toBeGreaterThan(REVIEWER_CALLS_PER_HEAD_MAX);
  });

  it("holds under concurrent passes: many reservations at once let through no more than the cap", async () => {
    const d = deps();
    const answers = await Promise.all(Array.from({ length: 60 }, () => reserveReviewerCall(d, { taskId: "t1", head: "h1" }, { perHead: 7, perTask: 50 })));
    expect(answers.filter((answer) => answer === "ok")).toHaveLength(7);
  });

  it("fails closed: a store that cannot be written refuses the call", async () => {
    const broken = { ...deps(), store: { transact: async () => { throw new Error("down"); } } as never };
    expect(await reserveReviewerCall(broken, { taskId: "t1", head: "h1" })).toBe("unreadable");
  });
});

describe("the reviews that ran are kept, so a result that could not be written is not paid for again", () => {
  const ran = { completed: true, findings: 3, mustFix: 1, roles: { code_review: { completed: true, mustFix: 1 }, security_review: { completed: true, mustFix: 0 } } };

  it("keeps the answer of one head and level and reads it back as it was", async () => {
    const d = deps();
    expect(await keptReviewResult(d, { taskId: "t1", head: "h1", level: "standard" })).toBeUndefined();
    await keepReviewResult(d, { taskId: "t1", head: "h1", level: "standard", result: ran });
    expect(await keptReviewResult(d, { taskId: "t1", head: "h1", level: "standard" })).toEqual(ran);
  });

  it("is for that head, that level and that task only", async () => {
    const d = deps();
    await keepReviewResult(d, { taskId: "t1", head: "h1", level: "standard", result: ran });
    expect(await keptReviewResult(d, { taskId: "t1", head: "h2", level: "standard" })).toBeUndefined();
    expect(await keptReviewResult(d, { taskId: "t1", head: "h1", level: "risky" })).toBeUndefined();
    expect(await keptReviewResult(d, { taskId: "t2", head: "h1", level: "standard" })).toBeUndefined();
  });

  it("keeps the first answer paid for: a later one never overwrites it", async () => {
    const d = deps();
    await keepReviewResult(d, { taskId: "t1", head: "h1", level: "standard", result: ran });
    await keepReviewResult(d, { taskId: "t1", head: "h1", level: "standard", result: { completed: true, findings: 0, mustFix: 0 } });
    expect(await keptReviewResult(d, { taskId: "t1", head: "h1", level: "standard" })).toEqual(ran);
  });

  it("keeps only reviews that ran: a review that gave no answer is asked again, as it always was", async () => {
    const d = deps();
    await keepReviewResult(d, { taskId: "t1", head: "h1", level: "standard", result: { completed: false, findings: 0, mustFix: 0, failure: "unavailable" } });
    expect(await keptReviewResult(d, { taskId: "t1", head: "h1", level: "standard" })).toBeUndefined();
  });

  it("never throws and never invents an answer: an unreadable store or a damaged row reads as nothing kept", async () => {
    const broken = { ...deps(), store: { get: async () => { throw new Error("down"); }, transact: async () => { throw new Error("down"); } } as never };
    await expect(keepReviewResult(broken, { taskId: "t1", head: "h1", level: "standard", result: ran })).resolves.toBeUndefined();
    expect(await keptReviewResult(broken, { taskId: "t1", head: "h1", level: "standard" })).toBeUndefined();
    const d = deps();
    await d.store.put({ item: { pk: reviewerCallsPk(d.companyId, "t1"), sk: "RESULT#h1#standard", entityType: "TIER_REVIEW_CALLS", companyId: String(d.companyId), taskId: "t1", head: "h1", level: "standard", findings: 1, mustFix: 5 } });
    expect(await keptReviewResult(d, { taskId: "t1", head: "h1", level: "standard" }), "more must-fix than findings is not an answer").toBeUndefined();
  });
});
