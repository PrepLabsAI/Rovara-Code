// BETA 12-14 (C-3): the stop that says "The standard reviews found problems to fix" listed no problem. The tier pass counted the grown change's must-fix findings and dropped their words, so the task page had a stop, a headline cut
// off mid-sentence ("Rovara's...") and an empty findings column. Now: (1) each review's must-fix words are kept (redacted, one line, cut, at most ten) in its own row; (2) the task view's `growthFindings` reads them back for the head
// the pull requests are at, at THAT stop only; (3) the no-CI aside is added whole or not at all, so the headline is never cut. A review kept before the words were has a count and no items.
import { describe, expect, it } from "vitest";
import { GROWTH_FINDINGS_ITEMS_MAX, GROWTH_FINDING_TEXT_MAX, GROWTH_WORDS, TASK_VIEW_HEADLINE_MAX, TaskViewSchema, WorkflowSnapshotSchema, mergeTrackingDecisionDigest, mergeTrackingKey, type ActionOffer } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { runGrownReviews, type CheckingModel, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { keepReviewResult, keptReviewItems, reviewerCallsPk, roleReviewKeep } from "../../packages/broker/src/core/build-step/tier-review-budget.js";
import { growthFindingsOf } from "../../packages/broker/src/core/task-view/growth-findings.js";
import { assembleTaskView, projectTaskViewCore, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";
import { NOW, TASK_ID, blockedReview, report, seed, taskOf } from "../support/task-actions-world.js";

const MODEL: CheckingModel = { model: undefined, sameModelAsChecked: false };
const H = "b".repeat(40);
const finding = (text: string, mustFix: boolean) => ({ text, mustFix });
const answer = (...findings: Array<{ text: string; mustFix: boolean }>) => JSON.stringify({ findings });
const reviewers = (byRole: Record<string, string>): TierReviewCall => async ({ purpose }) => byRole[purpose] ?? answer();

describe("the words of the must-fix findings are kept", () => {
  const keepOf = () => { const store = new MemoryDocumentStore(); const deps = { store, companyId: "org_test" as never, now: () => new Date(NOW) }; return { store, deps, keep: roleReviewKeep(deps, { taskId: "t1", head: H, level: "standard" }) }; };
  const round = (call: TierReviewCall, keep: ReturnType<typeof keepOf>["keep"]) => runGrownReviews({ call, model: MODEL, level: "standard", files: ["a.ts"], patchText: "diff", keep });

  it("keeps only what must be fixed, one plain line each, secrets redacted and long words cut, per review, and reads them back from the role rows", async () => {
    const { deps, keep } = keepOf();
    const secret = "AKIA" + "ABCDEFGHIJKLMNOP";
    const result = await round(reviewers({
      code_review: answer(finding("Off by one in the loop\n\n   at src/parse.ts:12", true), finding("Rename this variable", false), finding("x".repeat(GROWTH_FINDING_TEXT_MAX + 50), true)),
      security_review: answer(finding(`The key ${secret} is written to the log (src/log.ts:3)`, true)),
    }), keep);
    expect(result).toMatchObject({ completed: true, findings: 4, mustFix: 3 });
    expect(result.items?.map((item) => item.role)).toEqual(["code_review", "code_review", "security_review"]);
    const read = await keptReviewItems(deps, { taskId: "t1", head: H, level: "standard" });
    expect(read.mustFix).toBe(3);
    expect(read.items[0]).toEqual({ role: "code_review", text: "Off by one in the loop at src/parse.ts:12" });
    expect(read.items[1]!.text).toHaveLength(GROWTH_FINDING_TEXT_MAX);
    expect(read.items[1]!.text.endsWith("…")).toBe(true);
    expect(read.items[2]!.role).toBe("security_review");
    expect(read.items[2]!.text, "a secret in a finding is never stored").not.toContain(secret);
    for (const sk of [`RESULT#${H}#standard#code_review`, `RESULT#${H}#standard#security_review`]) expect(JSON.stringify(await deps.store.get({ pk: reviewerCallsPk(deps.companyId, "t1"), sk })), "no stored row holds the secret").not.toContain(secret);
  });

  it("keeps at most ten per review, and nothing for a review with nothing to fix", async () => {
    const { deps, keep } = keepOf();
    await round(reviewers({ code_review: answer(...Array.from({ length: 14 }, (_, n) => finding(`problem ${String(n)}`, true))), security_review: answer(finding("only advice", false)) }), keep);
    const read = await keptReviewItems(deps, { taskId: "t1", head: H, level: "standard" });
    expect(read.items.filter((item) => item.role === "code_review")).toHaveLength(GROWTH_FINDINGS_ITEMS_MAX);
    expect(read.items.filter((item) => item.role === "security_review")).toEqual([]);
    expect(read.mustFix, "the count is the reviews' own, not the shown").toBe(14);
  });

  it("a review kept before the words were has a count and no items (the stop still shows how many)", async () => {
    const { deps } = keepOf();
    await keepReviewResult(deps, { taskId: "t1", head: H, level: "standard#code_review", result: { completed: true, findings: 4, mustFix: 1 } });
    expect(await keptReviewItems(deps, { taskId: "t1", head: H, level: "standard" })).toEqual({ mustFix: 1, items: [] });
  });
});

describe("the task view's growthFindings", () => {
  const flowOf = (detail: string) => ({ rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at: NOW, headSha: H }, grewAfterBuild: { from: "small", to: "standard", at: NOW }, quickChecks: [{ kind: "code_config", outcome: "failed", at: NOW, detail: `review level=standard head=${H} ${detail}` }] });
  const world = async (detail: string) => {
    const workflow = WorkflowSnapshotSchema.parse({
      ...blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), stage: "WAIT_FOR_MERGE", state: "WAITING", blockReason: undefined,
      pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN", candidateDigest: blockedReview().candidate!.digest, headSha: H }],
      flow: flowOf(detail),
    });
    const w = await seed({ workflow });
    const fields = { orgId: w.h.deps.companyId, taskId: TASK_ID, repositoryId: "demo", number: 7, headSha: H, draft: false, state: "open" as const, baseBranch: "main", ci: "none" as const, ciBasis: "all_checks" as const, checksEverSeen: false,
      failingChecks: [] as string[], review: "approved" as const, branch: "up_to_date" as const, headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-11-09", count: 0 } };
    await w.h.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK_ID, "demo", 7), entityType: "MERGE_TRACKING", ...fields, version: 1, decisionDigest: mergeTrackingDecisionDigest(fields), observedAt: NOW })) as never });
    return w;
  };
  const keepFindings = async (w: Awaited<ReturnType<typeof world>>) => {
    const keep = roleReviewKeep(w.h.deps, { taskId: TASK_ID, head: H, level: "standard" });
    await runGrownReviews({ call: reviewers({ code_review: answer(finding("The retry loop never stops (src/retry.ts:9)", true)), security_review: answer() }), model: MODEL, level: "standard", files: ["a.ts"], patchText: "diff", keep });
  };

  it("lists what the reviews found, at the stop where they found problems, for the head the pull request is at", async () => {
    const w = await world("2 findings, 1 must be fixed");
    await keepFindings(w);
    expect(await growthFindingsOf(w.h.deps, w.h.deps.companyId, await taskOf(w.h))).toEqual({ level: "standard", mustFix: 1, items: [{ review: "code", text: "The retry loop never stops (src/retry.ts:9)" }] });
  });

  it("carries the count and no items for a version reviewed before the words were kept", async () => {
    const w = await world("2 findings, 1 must be fixed");
    await keepReviewResult(w.h.deps, { taskId: TASK_ID, head: H, level: "standard#code_review", result: { completed: true, findings: 2, mustFix: 1 } });
    expect(await growthFindingsOf(w.h.deps, w.h.deps.companyId, await taskOf(w.h))).toEqual({ level: "standard", mustFix: 1, items: [] });
  });

  it("is absent at every other state: reviews that could not run, a limit, reviews still running, and a change that never grew", async () => {
    for (const detail of ["0 findings, 0 must be fixed; did not run (call_limit); runs=1", "0 findings, 0 must be fixed; did not run (cap); runs=0; limit=task", "0 findings, 0 must be fixed; did not run (unavailable); runs=1"]) {
      const w = await world(detail);
      await keepFindings(w);
      expect(await growthFindingsOf(w.h.deps, w.h.deps.companyId, await taskOf(w.h)), detail).toBeUndefined();
    }
  });

  it("is in the assembled view, and the view still reads through the contract's reader", async () => {
    const w = await world("2 findings, 1 must be fixed");
    await keepFindings(w);
    const growthFindings = await growthFindingsOf(w.h.deps, w.h.deps.companyId, await taskOf(w.h));
    const core = headlineView({ noCi: false }).core;
    const view = assembleTaskView(await taskOf(w.h), core, { growthFindings, canAsk: false });
    expect(view).toMatchObject({ canAsk: false, growthFindings: { level: "standard", mustFix: 1 } });
    expect(TaskViewSchema.parse(JSON.parse(JSON.stringify(view)))).toMatchObject({ canAsk: false, growthFindings: { items: [{ review: "code" }] } });
    expect(assembleTaskView(await taskOf(w.h), core, {})).not.toHaveProperty("growthFindings");
    expect(assembleTaskView(await taskOf(w.h), core, {})).not.toHaveProperty("canAsk");
  });
});

const wf = (stage: string, state: string): StandingWorkflow => ({ stage, state, path: "QUICK", definitionVersion: "1.1.0", revision: 5 }) as StandingWorkflow;
const offer = (id: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as ActionOffer;
function headlineView(extra: Partial<StandingFacts>, level = "standard") {
  const facts: StandingFacts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false, workflow: wf("WAIT_FOR_MERGE", "WAITING"), pullRequestReady: true,
    growthOwed: { level, state: "needs_you", words: GROWTH_WORDS.foundProblems(level), reason: GROWTH_WORDS.short.foundProblems(level), next: GROWTH_WORDS.nextNeedsYou }, ...extra } as StandingFacts;
  const core = projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [offer("task.close")], owner: { id: "dev-1", name: "Ada" }, readerIsOwner: true });
  return { core };
}

describe("the headline of the grown change's stop is never cut", () => {
  it("a repository with no CI: the aside is added short, whole, with the reason and the next step (it was cut at \"Rovara's...\")", () => {
    const { core } = headlineView({ noCi: true });
    expect(core.headline).toBe("The standard reviews found problems to fix. Ask for changes to get a new version reviewed, or close the task. No CI in this repo.");
    expect(core.headline.length).toBeLessThanOrEqual(TASK_VIEW_HEADLINE_MAX);
    expect(core.headline).not.toContain("…");
  });

  it("the full aside is kept where it fits, and left out where neither fits (never half of it)", () => {
    const plain = headlineView({ noCi: true }, "standard").core;
    expect(plain.headline.endsWith("No CI in this repo.")).toBe(true);
    const ready = projectTaskViewCore({ facts: { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, workflow: wf("WAIT_FOR_MERGE", "WAITING"), pullRequestReady: true, noCi: true } as StandingFacts,
      state: stateOf({ closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, workflow: wf("WAIT_FOR_MERGE", "WAITING"), pullRequestReady: true, noCi: true } as StandingFacts), needed: true, actions: [offer("task.merge")], owner: { id: "dev-1", name: "Ada" }, readerIsOwner: true });
    expect(ready.headline, "a short headline keeps the full aside").toContain("No CI in this repo · Rovara's checks only.");
    const long = headlineView({ noCi: true, growthOwed: { level: "standard", state: "needs_you", words: "w", reason: "r".repeat(90), next: GROWTH_WORDS.nextRetry } as never }).core;
    expect(long.headline.length).toBeLessThanOrEqual(TASK_VIEW_HEADLINE_MAX);
    expect(long.headline, "no aside rather than a cut one").not.toMatch(/No CI in this repo…|Rovara's…/u);
  });
});
