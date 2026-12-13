// TIER-RETRY (follow-up of TASK-STATE2): (1) each of the grown tier's two reviews is kept the moment its call returns, so a round cut off between them (the function ended, or the pass had no time to see the second call
// through) pays for the missing review only; (2) the "Retry the reviews" move (`task.retry-reviews`): offered where a retry can help, refused with words where it cannot, and it keeps every cap.
import { describe, expect, it, vi } from "vitest";
import { GROWTH_WORDS, TASK_VIEW_HEADLINE_MAX, WorkflowSnapshotSchema, mergeTrackingDecisionDigest, mergeTrackingKey } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { DEFERRED, runGrownReviews, type CheckingModel, type RoleKeep, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { REVIEWER_CALLS_PER_TASK_MAX, keptReviewResult, reserveReviewerCall, reviewerCallsAtTaskCap, roleReviewKeep } from "../../packages/broker/src/core/build-step/tier-review-budget.js";
import { growthOwedOf } from "../../packages/broker/src/core/merge/grown-owed.js";
import { actionsFor, performRegistryAction, type ActionCaller } from "../../packages/broker/src/core/task-actions/index.js";
import { NOW, TASK_ID, blockedReview, report, seed, taskOf, type Seeded } from "../support/task-actions-world.js";

const CLEAN = JSON.stringify({ findings: [] });
const MODEL: CheckingModel = { model: undefined, sameModelAsChecked: false };

describe("each review is kept the moment its call returns", () => {
  const keepOf = (store = new MemoryDocumentStore()) => ({ store, keep: roleReviewKeep({ store, companyId: "org_test", now: () => new Date(NOW) }, { taskId: "t1", head: "h1", level: "standard" }) });
  const round = (call: TierReviewCall, keep: RoleKeep, extra: { canStart?: () => boolean } = {}) => runGrownReviews({ call, model: MODEL, level: "standard", files: ["a.ts"], patchText: "diff", keep, ...extra });
  const counting = (answers: Record<string, string> = {}) => { const asked: string[] = []; return { asked, call: (async ({ purpose }) => { asked.push(purpose); return answers[purpose] ?? CLEAN; }) as TierReviewCall }; };
  /** A function that ends right after the first review is kept: nothing after that point ever runs. */
  const diesAfterCode = (keep: RoleKeep): RoleKeep => ({ get: (role) => keep.get(role), put: async (role, result) => { await keep.put(role, result); if (role === "code_review") await new Promise<never>(() => undefined); } });

  it("the code review answers, the function dies before security: the next pass reuses the code answer and pays for security only (two paid in all)", async () => {
    const { keep } = keepOf();
    const first = counting();
    void round(first.call, diesAfterCode(keep));
    await vi.waitFor(() => expect(first.asked).toEqual(["code_review"]));
    await vi.waitFor(async () => expect(await keep.get("code_review")).toMatchObject({ completed: true, findings: 0, mustFix: 0 }));
    const next = counting();
    const result = await round(next.call, keep);
    expect(next.asked, "only the review that is missing is asked").toEqual(["security_review"]);
    expect(first.asked.length + next.asked.length, "paid for exactly twice").toBe(2);
    expect(result).toMatchObject({ completed: true, findings: 0, mustFix: 0, roles: { code_review: { completed: true }, security_review: { completed: true } } });
    const again = counting();
    await round(again.call, keep);
    expect(again.asked, "both are kept now: nothing is paid for again").toEqual([]);
  });

  it("the first answer paid for is the answer: a code review that found a problem is reused as it was, never asked again for a cleaner one", async () => {
    const { keep } = keepOf();
    void round(counting({ code_review: JSON.stringify({ findings: [{ text: "off by one", mustFix: true }] }) }).call, diesAfterCode(keep));
    await vi.waitFor(async () => expect(await keep.get("code_review")).toMatchObject({ completed: true, findings: 1, mustFix: 1 }));
    const next = counting();
    expect(await round(next.call, keep)).toMatchObject({ completed: true, findings: 1, mustFix: 1 });
    expect(next.asked).toEqual(["security_review"]);
  });

  it("a review that did not answer in the right shape is not kept, and is asked again", async () => {
    const { keep } = keepOf();
    const bad = counting({ code_review: "not json" });
    expect(await round(bad.call, keep)).toMatchObject({ completed: false, failure: "malformed" });
    expect(await keep.get("code_review")).toBeUndefined();
    expect(await keep.get("security_review"), "the other review answered and is kept").toMatchObject({ completed: true });
    const next = counting();
    await round(next.call, keep);
    expect(next.asked, "only the one that gave no usable answer is asked again").toEqual(["code_review"]);
  });

  it("a pass with no time left does not start the second call: it is left for the next pass, unrecorded, and the first answer is kept", async () => {
    const { keep, store } = keepOf();
    const first = counting();
    let started = 0;
    const left = await round(first.call, keep, { canStart: () => { started += 1; return false; } });
    expect(left).toMatchObject({ completed: false, failure: DEFERRED, roles: { code_review: { completed: true } } });
    expect(first.asked, "the first call of a pass always starts").toEqual(["code_review"]);
    expect(started, "and the question is asked before the second only").toBe(1);
    expect(await keptReviewResult({ store, companyId: "org_test" }, { taskId: "t1", head: "h1", level: "standard" }), "no whole-round answer is kept for a round that did not finish").toBeUndefined();
    const next = counting();
    expect(await round(next.call, keep, { canStart: () => true })).toMatchObject({ completed: true });
    expect(next.asked).toEqual(["security_review"]);
    expect(first.asked.length + next.asked.length).toBe(2);
  });

  it("a first review that did not answer is recorded as a failed round, never deferred: a deferral would lose its failure and ask it again on every pass", async () => {
    const { keep } = keepOf();
    const down = counting({ code_review: "not json" });
    const result = await round(down.call, keep, { canStart: () => false });
    expect(result).toMatchObject({ completed: false, failure: "malformed" });
    expect(down.asked).toEqual(["code_review"]);
  });

  it("a pass that has time runs both reviews in one go", async () => {
    const { keep } = keepOf();
    const both = counting();
    expect(await round(both.call, keep, { canStart: () => true })).toMatchObject({ completed: true });
    expect(both.asked).toEqual(["code_review", "security_review"]);
  });
});

describe("the reviews' Retry (task.retry-reviews)", () => {
  const H = "b".repeat(40);
  const attempt = (detail: string) => ({ kind: "code_config", outcome: "failed", at: NOW, detail: `review level=standard head=${H} ${detail}` });
  const flowOf = (details: string[], grew = true) => ({ rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at: NOW, headSha: H }, ...(grew ? { grewAfterBuild: { from: "small", to: "standard", at: NOW } } : {}), quickChecks: details.map(attempt) });
  const tracked = [{ repositoryId: "demo", number: 7, headSha: H, state: "open" as const }];

  /** The states a grown change's reviews can be stopped at, and whether a person's Retry can help each one. */
  const STATES: Array<[string, string[], boolean]> = [
    ["the reviews could not run and the runs are spent", ["0 findings, 0 must be fixed; did not run (unavailable); runs=3"], true],
    ["an answer that could not be read, runs spent", ["0 findings, 0 must be fixed; did not run (malformed); runs=3"], true],
    ["the task's count of reviewer calls is used up", ["0 findings, 0 must be fixed; did not run (task_call_limit); runs=1"], true],
    ["the reviews found problems", ["1 findings, 1 must be fixed"], false],
    ["a spending limit stopped them", ["0 findings, 0 must be fixed; did not run (cap); runs=0; limit=task"], false],
    ["this version used its own calls", ["0 findings, 0 must be fixed; did not run (call_limit); runs=1"], false],
    ["the checking model cannot run them", ["0 findings, 0 must be fixed; did not run (unsupported); runs=1"], false],
    ["the change is too large to put to them", ["0 findings, 0 must be fixed; did not run (too_large); runs=1"], false],
    ["no reviewer is wired", ["0 findings, 0 must be fixed; did not run (no_reviewer); runs=1"], false],
    ["they could not run and Rovara asks again by itself", ["0 findings, 0 must be fixed; did not run (unavailable); runs=1"], false],
    ["they are running", [], false],
  ];

  it("reads the same on the pure reader: the retry flag is set only where a retry can help, and no state's words outgrow the headline", () => {
    for (const [name, details, offered] of STATES) {
      const owed = growthOwedOf({ flow: flowOf(details) } as never, tracked);
      expect(owed?.retry === true, name).toBe(offered);
      if (owed?.state === "needs_you") expect(`${owed.reason} ${owed.next}`.length, name).toBeLessThanOrEqual(TASK_VIEW_HEADLINE_MAX);
    }
    expect(GROWTH_WORDS.nextTaskCallLimit, "the task's count is lifted by Retry; asking for changes is not promised").toMatch(/^Retry the reviews/u);
    expect(GROWTH_WORDS.nextTaskCallLimit).not.toMatch(/Ask for changes/u);
  });

  const seedWorld = async (details: string[], grew = true): Promise<{ w: Seeded; env: { deps: Seeded["h"]["deps"]; options: Record<string, never> }; caller: ActionCaller }> => {
    const workflow = WorkflowSnapshotSchema.parse({
      ...blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), stage: "WAIT_FOR_MERGE", state: "WAITING", blockReason: undefined,
      pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN", candidateDigest: blockedReview().candidate!.digest, headSha: H }],
      flow: flowOf(details, grew),
    });
    const w = await seed({ workflow });
    const fields = { orgId: w.h.deps.companyId, taskId: TASK_ID, repositoryId: "demo", number: 7, headSha: H, draft: false, state: "open" as const, baseBranch: "main", ci: "passing" as const, ciBasis: "all_checks" as const, checksEverSeen: true,
      failingChecks: [] as string[], review: "approved" as const, branch: "up_to_date" as const, headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-11-09", count: 0 } };
    await w.h.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK_ID, "demo", 7), entityType: "MERGE_TRACKING", ...fields, version: 1, decisionDigest: mergeTrackingDecisionDigest(fields), observedAt: NOW })) as never });
    return { w, env: { deps: w.h.deps, options: {} }, caller: { principal: w.h.owner.principal, client: "web" } };
  };
  const offerOf = async (world: Awaited<ReturnType<typeof seedWorld>>) => (await actionsFor(world.env as never, world.caller, await taskOf(world.w.h))).find((offer) => offer.id === "task.retry-reviews");
  const press = async (world: Awaited<ReturnType<typeof seedWorld>>, key: string) => performRegistryAction(world.env, world.caller, { actionId: "task.retry-reviews", taskId: TASK_ID, binding: { revision: (await taskOf(world.w.h)).workflow!.revision }, requestKey: key, via: "page" });

  it("is offered to the owner on the states a retry can help, and on no other", async () => {
    for (const [name, details, offered] of STATES) {
      const offer = await offerOf(await seedWorld(details));
      expect(offer !== undefined, name).toBe(offered);
      if (offer !== undefined) expect(offer).toMatchObject({ label: "Retry the reviews", risk: "money", needsDialog: false });
    }
    expect(await offerOf(await seedWorld(["0 findings, 0 must be fixed; did not run (unavailable); runs=3"], false)), "a change that never grew owes no reviews").toBeUndefined();
  });

  it("a press re-runs the reviews: the failed attempt is cleared so the next pass asks again, the task's count starts again once (audited), and a second press has nothing to retry", async () => {
    const world = await seedWorld(["0 findings, 0 must be fixed; did not run (task_call_limit); runs=1"]);
    for (let call = 0; call < REVIEWER_CALLS_PER_TASK_MAX; call += 1) await reserveReviewerCall(world.w.h.deps, { taskId: TASK_ID, head: `h${String(Math.floor(call / 10))}` });
    expect(await reviewerCallsAtTaskCap(world.w.h.deps, TASK_ID)).toBe(true);
    expect(await press(world, "retry-1")).toMatchObject({ status: "started" });
    expect(await reviewerCallsAtTaskCap(world.w.h.deps, TASK_ID), "the cap is lifted once, for this press").toBe(false);
    expect(world.w.h.audit.filter((event) => event.action === "task.reviewer_calls_reset")).toEqual([expect.objectContaining({ actor: { type: "person", id: world.caller.principal.personId } })]);
    const flow = (await taskOf(world.w.h)).workflow!.flow;
    expect(flow?.quickChecks ?? [], "the attempt that did not run is cleared").toEqual([]);
    expect(growthOwedOf({ flow } as never, tracked), "the reviews are owed again and the next pass runs them").toMatchObject({ state: "reviewing" });
    expect(await offerOf(world)).toBeUndefined();
    expect(await press(world, "retry-2")).toMatchObject({ status: "refused", reason: "not_offered", writes: "none", said: GROWTH_WORDS.retryRefused.nothing });
    expect(world.w.h.audit.filter((event) => event.action === "task.reviewer_calls_reset"), "no second reset").toHaveLength(1);
  });

  it("keeps the caps: a version that used its own calls, a limit and problems found each refuse with words that say what will work, and write nothing", async () => {
    const cases: Array<[string, string, string]> = [
      ["0 findings, 0 must be fixed; did not run (call_limit); runs=1", GROWTH_WORDS.retryRefused.version, "call_limit"],
      ["0 findings, 0 must be fixed; did not run (cap); runs=0; limit=task", GROWTH_WORDS.retryRefused.cap, "cap"],
      ["1 findings, 1 must be fixed", GROWTH_WORDS.retryRefused.mustFix, "must fix"],
      ["0 findings, 0 must be fixed; did not run (too_large); runs=1", GROWTH_WORDS.nextNewVersion, "too large (not a must-fix)"],
    ];
    for (const [detail, said, name] of cases) {
      const world = await seedWorld([detail]);
      const before = (await taskOf(world.w.h)).workflow!.flow;
      expect(await press(world, `refused-${name}`), name).toMatchObject({ status: "refused", reason: "not_offered", writes: "none", said });
      expect((await taskOf(world.w.h)).workflow!.flow, `${name}: nothing was written`).toEqual(before);
      expect(world.w.h.audit.filter((event) => event.action === "task.reviewer_calls_reset"), name).toEqual([]);
    }
  });

  it("only the task's owner may press it", async () => {
    const world = await seedWorld(["0 findings, 0 must be fixed; did not run (unavailable); runs=3"]);
    const stranger: ActionCaller = { principal: { ...world.w.h.owner.principal, personId: "stranger", roles: [] }, client: "web" };
    expect(await performRegistryAction(world.env as never, stranger, { actionId: "task.retry-reviews", taskId: TASK_ID, binding: { revision: 1 }, requestKey: "stranger", via: "page" })).toMatchObject({ status: "refused" });
    expect((await taskOf(world.w.h)).workflow!.flow?.quickChecks).toHaveLength(1);
  });
});
