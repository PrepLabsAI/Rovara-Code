// The count of background reviewer calls one task may make (beta 2026-11-30: 813 calls in three days). Real in-memory store; the counter is the only thing under test.
import { describe, expect, it } from "vitest";
import { GROWTH_WORDS } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { growthOwedOf } from "../../packages/broker/src/core/merge/grown-owed.js";
import { retryScopeChecks } from "../../packages/broker/src/core/build-step/scope-question.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { REVIEWER_CALLS_PER_HEAD_MAX, REVIEWER_CALLS_PER_TASK_MAX, UNREVIEWED_SMALL_LEVEL, keepReviewResult, keptReviewResult, reserveReviewerCall, resetReviewerCallsByPerson, reviewerCallsAtTaskCap, reviewerCallsPk } from "../../packages/broker/src/core/build-step/tier-review-budget.js";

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

describe("every row is under the company's own partition, so the company purge removes it (customer data must be deletable)", () => {
  /** The company purge's rule: every partition whose key starts `ORG#<company>#` is the company's and is removed (`StoreScan` over `scanPage`). */
  const purge = async (store: MemoryDocumentStore, company: string): Promise<number> => {
    let removed = 0;
    let cursor: string | undefined;
    do {
      const page = await store.scanPage({ limit: 100, ...(cursor === undefined ? {} : { cursor }) });
      for (const item of page.items) {
        if (typeof item["pk"] === "string" && item["pk"].startsWith(`ORG#${company}#`)) { await store.delete({ key: { pk: item["pk"], sk: String(item["sk"]) } }); removed += 1; }
      }
      cursor = (page as { nextCursor?: string }).nextCursor;
    } while (cursor !== undefined);
    return removed;
  };

  it("the counters and the kept results of a task are all removed by the purge of their company, and none of another company's", async () => {
    const store = new MemoryDocumentStore();
    const a = { ...deps(store), companyId: "org_aaaaaaaaaaaaaaaaaaaa" as never };
    const b = { ...deps(store), companyId: "org_bbbbbbbbbbbbbbbbbbbb" as never };
    for (const d of [a, b]) {
      await reserveReviewerCall(d, { taskId: "t1", head: "h1" });
      await keepReviewResult(d, { taskId: "t1", head: "h1", level: "standard", result: { completed: true, findings: 1, mustFix: 0 } });
      await keepReviewResult(d, { taskId: "t1", head: "h1", level: UNREVIEWED_SMALL_LEVEL, result: { completed: true, findings: 0, mustFix: 0 } });
    }
    expect(reviewerCallsPk(a.companyId, "t1")).toBe("ORG#org_aaaaaaaaaaaaaaaaaaaa#TIER_REVIEW_CALLS#t1");
    expect(await purge(store, "org_aaaaaaaaaaaaaaaaaaaa"), "TASK, HEAD and two RESULT rows").toBe(4);
    expect((await store.query({ pk: reviewerCallsPk(a.companyId, "t1") })).items).toEqual([]);
    expect((await store.query({ pk: reviewerCallsPk(b.companyId, "t1") })).items).toHaveLength(4);
  });
});

describe("a person lets the task ask again: the task's count is reset once per press, and audited", () => {
  const withAudit = (store = new MemoryDocumentStore()) => {
    const audit: Array<Record<string, unknown>> = [];
    return { ...deps(store), audit: { stage: (event: Record<string, unknown>) => { audit.push(event); return []; } } as never, events: audit };
  };
  const fill = async (d: ReturnType<typeof withAudit>) => {
    for (let call = 0; call < REVIEWER_CALLS_PER_TASK_MAX; call += 1) expect(await reserveReviewerCall(d, { taskId: "t1", head: `h${String(Math.floor(call / 10))}` })).toBe("ok");
  };

  it("does nothing below the cap", async () => {
    const d = withAudit();
    await reserveReviewerCall(d, { taskId: "t1", head: "h1" });
    expect(await resetReviewerCallsByPerson(d, "t1", "person-1")).toBe(false);
    expect(d.events).toHaveLength(0);
  });

  it("at the cap the task is refused until a person's press resets it; the press resets once, with its audit record, and the cap holds again after", async () => {
    const d = withAudit();
    await fill(d);
    expect(await reviewerCallsAtTaskCap(d, "t1")).toBe(true);
    expect(await reserveReviewerCall(d, { taskId: "t1", head: "h9" }), "never reset by itself").toBe("task");
    expect(await resetReviewerCallsByPerson(d, "t1", "person-1")).toBe(true);
    expect(await resetReviewerCallsByPerson(d, "t1", "person-1"), "a second press under the cap resets nothing").toBe(false);
    expect(d.events).toEqual([expect.objectContaining({ action: "task.reviewer_calls_reset", actor: { type: "person", id: "person-1" }, subject: { type: "task", id: "t1" }, details: { calls: REVIEWER_CALLS_PER_TASK_MAX, reset: 1 } })]);
    expect(await reserveReviewerCall(d, { taskId: "t1", head: "h9" })).toBe("ok");
    expect((await d.store.get({ pk: reviewerCallsPk(d.companyId, "t1"), sk: "TASK" }))?.["resets"]).toBe(1);
  });

  it("two presses at once reset once", async () => {
    const d = withAudit();
    await fill(d);
    const answers = await Promise.all([resetReviewerCallsByPerson(d, "t1", "p1"), resetReviewerCallsByPerson(d, "t1", "p2"), resetReviewerCallsByPerson(d, "t1", "p3")]);
    expect(answers.filter(Boolean)).toHaveLength(1);
    // (The stub sink is asked to stage each press's record; only the press whose write applied commits it, in the same transaction.)
    expect((await d.store.get({ pk: reviewerCallsPk(d.companyId, "t1"), sk: "TASK" }))).toMatchObject({ count: 0, resets: 1 });
  });

  it("never throws: a store that cannot be read or written resets nothing", async () => {
    const broken = { ...withAudit(), store: { get: async () => { throw new Error("down"); }, transact: async () => { throw new Error("down"); } } as never };
    expect(await resetReviewerCallsByPerson(broken, "t1", "p1")).toBe(false);
    expect(await reviewerCallsAtTaskCap(broken, "t1")).toBe(false);
  });
});

describe("the task's cap ends in a question to a person, and the person's Retry of the reviews is the answer", () => {
  const H = "a".repeat(40);
  const attempt = `review level=standard head=${H} 0 findings, 0 must be fixed; did not run (task_call_limit); runs=1`;
  const flow = { tier: { level: "standard", headSha: H, reasons: [{ code: "lines" }], kinds: ["code"], source: "diff" }, grewAfterBuild: { from: "small", to: "standard", at: "2026-12-06T12:00:00.000Z" },
    quickChecks: [{ kind: "code_config", outcome: "failed", at: "2026-12-06T12:00:00.000Z", detail: attempt }] };

  it("says why it stopped (the task's count, not this version's and not a spending limit) and what the person can do", () => {
    const owed = growthOwedOf({ flow } as never, [{ repositoryId: "app", number: 1, headSha: H, state: "open" }]);
    expect(owed).toMatchObject({ state: "needs_you", words: GROWTH_WORDS.taskCallLimit("standard"), next: GROWTH_WORDS.nextTaskCallLimit });
    expect(owed?.words).not.toBe(GROWTH_WORDS.callLimit("standard"));
    expect(GROWTH_WORDS.nextTaskCallLimit, "Retry is what lifts the task's count: asking for changes is not promised as the way on").toMatch(/^Retry the reviews/u);
  });

  it("the Retry clears the attempt AND resets the task's count once, audited; a Retry with no audit sink resets nothing", async () => {
    const store = new MemoryDocumentStore();
    const audit: Array<Record<string, unknown>> = [];
    const d = { ...deps(store), audit: { stage: (event: Record<string, unknown>) => { audit.push(event); return []; } } as never };
    for (let call = 0; call < REVIEWER_CALLS_PER_TASK_MAX; call += 1) await reserveReviewerCall(d, { taskId: "t1", head: `h${String(Math.floor(call / 10))}` });
    await store.put({ item: { ...taskKey("t1"), taskId: "t1", companyId: "org_test", workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING", revision: 4, flow } } });
    expect(await retryScopeChecks({ store, now: d.now }, "t1", "person-1"), "no audit sink: the attempt is cleared").toBe("retrying");
    expect(await reviewerCallsAtTaskCap(d, "t1"), "but the count is not reset unaudited").toBe(true);
    await store.put({ item: { ...taskKey("t1"), taskId: "t1", companyId: "org_test", workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING", revision: 4, flow } } });
    expect(await retryScopeChecks(d, "t1", "person-1")).toBe("retrying");
    expect(await reviewerCallsAtTaskCap(d, "t1")).toBe(false);
    expect(audit).toEqual([expect.objectContaining({ action: "task.reviewer_calls_reset", actor: { type: "person", id: "person-1" } })]);
    expect(await reserveReviewerCall(d, { taskId: "t1", head: H })).toBe("ok");
  });
});
