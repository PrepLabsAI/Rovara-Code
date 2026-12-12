// Owner 2026-12-12: a repository with no CI counts as ready, in every mode, once Rovara has confirmed it has none (`ci: "none"`, settled). The view then says "No CI in this repo · Rovara's checks only" in place of "Waiting on CI",
// and the merge rules (review, branch, proof) still apply. Failing, pending, required-but-missing and unreadable CI never become ready.
import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, mergeTrackingDecisionDigest, mergeTrackingKey, type ActionOffer, type MergeTrackingItem } from "@agentx/contracts";
import { readyToMerge } from "../../packages/broker/src/core/merge/merge-tracking.js";
import { projectTaskViewCore, standingFactsOf, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";
import { NOW, TASK_ID, blockedReview, code, report, seed, taskOf } from "../support/task-actions-world.js";

const NO_CI_WORDS = "No CI in this repo · Rovara's checks only";
const item = (over: Partial<MergeTrackingItem> = {}): Pick<MergeTrackingItem, "state" | "draft" | "ci" | "checksEverSeen" | "review" | "branch" | "headByRovara"> =>
  ({ state: "open", draft: false, ci: "none", checksEverSeen: false, review: "not_requested", branch: "up_to_date", headByRovara: true, ...over });

describe("readyToMerge: a settled no-CI repository is ready in every mode, nothing else becomes ready", () => {
  it("passing CI, and settled no CI, are ready", () => {
    expect(readyToMerge(item({ ci: "passing", checksEverSeen: true }))).toBe(true);
    expect(readyToMerge(item())).toBe(true);
    expect(readyToMerge(item({ review: "approved" }))).toBe(true);
  });
  it("failing, pending, required-missing and unreadable CI are never ready", () => {
    for (const ci of ["failing", "pending", "required_missing", "unreadable"] as const) expect(readyToMerge(item({ ci })), ci).toBe(false);
  });
  it("a none reading on a pull request that had checks before is not 'no CI at all'", () => {
    expect(readyToMerge(item({ checksEverSeen: true }))).toBe(false);
  });
  it("the merge rules still apply to a no-CI repository", () => {
    expect(readyToMerge(item({ draft: true }))).toBe(false);
    expect(readyToMerge(item({ state: "merged" }))).toBe(false);
    expect(readyToMerge(item({ review: "requested" }))).toBe(false);
    expect(readyToMerge(item({ review: "changes_requested" }))).toBe(false);
    expect(readyToMerge(item({ branch: "conflicted" }))).toBe(false);
    expect(readyToMerge(item({ headByRovara: false }))).toBe(false);
  });
});

const waitingForMerge = () => WorkflowSnapshotSchema.parse({
  ...blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), stage: "WAIT_FOR_MERGE", state: "WAITING", blockReason: undefined,
  pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN", candidateDigest: code.digest, headSha: "b".repeat(40) }],
});
const trackingItem = (orgId: string, overrides: Record<string, unknown>) => {
  const fields = {
    orgId, taskId: TASK_ID, repositoryId: "demo", number: 7, headSha: "b".repeat(40), draft: false, state: "open" as const, baseBranch: "main", ci: "passing" as const, ciBasis: "all_checks" as const, checksEverSeen: true,
    failingChecks: [] as string[], review: "approved" as const, branch: "up_to_date" as const, headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-11-09", count: 0 }, ...overrides,
  };
  return { ...fields, version: 1, decisionDigest: mergeTrackingDecisionDigest(fields), observedAt: NOW };
};
const offer = (id: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as ActionOffer;
const viewOf = (facts: StandingFacts) => projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions: [offer("task.merge")] });

describe("the task view of a pull request in a repository with no CI (project mode their_ci_fix, the default)", () => {
  const factsFor = async (overrides: Record<string, unknown>) => {
    const world = await seed({ workflow: waitingForMerge() });
    await world.h.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK_ID, "demo", 7), entityType: "MERGE_TRACKING", ...trackingItem(world.h.deps.companyId, overrides) })) as never });
    return standingFactsOf(world.h.deps, await taskOf(world.h));
  };

  it("a settled no-CI repository is ready, says so in the header, and never reads 'Waiting on CI'", async () => {
    const facts = await factsFor({ ci: "none", checksEverSeen: false, review: "not_requested" });
    expect(facts).toMatchObject({ pullRequestReady: true, noCi: true });
    const view = viewOf(facts);
    expect(view.wait?.code).toBe("READY_TO_MERGE");
    expect(view.headline).toContain(NO_CI_WORDS);
    expect(view.move).not.toEqual({ who: "role", role: "CI" });
  });
  it("a no-CI repository whose review is still asked for is not ready, and is not 'Waiting on CI' either", async () => {
    const facts = await factsFor({ ci: "none", checksEverSeen: false, review: "requested" });
    expect(facts).toMatchObject({ pullRequestReady: false, noCi: true });
    const view = viewOf(facts);
    expect(view.wait?.code).not.toBe("CI_RUNNING");
    expect(view.headline).toContain(NO_CI_WORDS);
  });
  it("CI that is still pending stays 'Waiting on CI', with no no-CI words", async () => {
    const facts = await factsFor({ ci: "pending" });
    expect(facts.pullRequestReady).toBe(false);
    expect(facts.noCi).toBeUndefined();
    const view = viewOf(facts);
    expect(view.wait?.code).toBe("CI_RUNNING");
    expect(view.move).toEqual({ who: "role", role: "CI" });
    expect(view.headline).not.toContain(NO_CI_WORDS);
  });
  it("failing and unreadable CI are not ready and carry no no-CI words", async () => {
    for (const [ci, failingChecks] of [["failing", ["unit"]], ["unreadable", []]] as const) {
      const facts = await factsFor({ ci, failingChecks: [...failingChecks] });
      expect(facts.pullRequestReady, ci).toBe(false);
      expect(viewOf(facts).headline, ci).not.toContain(NO_CI_WORDS);
    }
  });
});

describe("the view of a task with a pull request that is not read", () => {
  it("has no no-CI words", () => {
    const workflow = { stage: "WAIT_FOR_MERGE", state: "WAITING", path: "QUICK", definitionVersion: "1.1.0", revision: 5 } as StandingWorkflow;
    const facts: StandingFacts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, workflow };
    expect(viewOf(facts).headline).not.toContain(NO_CI_WORDS);
  });
});
