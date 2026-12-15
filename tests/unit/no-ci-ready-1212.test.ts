// Owner 2026-12-12: a repository with no CI counts as ready, in every mode, once Rovara has confirmed it has none (`ci: "none"`, settled). The view then says "No CI in this repo · Rovara's checks only" in place of "Waiting on CI",
// and the merge rules (review, branch, proof) still apply. Failing, pending, required-but-missing and unreadable CI never become ready.
import { describe, expect, it } from "vitest";
import { STAGE_ACTION_LABEL, WorkflowSnapshotSchema, mergeTrackingDecisionDigest, mergeTrackingKey, stageActionOf, statusWordOf, type ActionOffer, type MergeTrackingItem } from "@agentx/contracts";
import { readyToMerge } from "../../packages/broker/src/core/merge/merge-tracking.js";
import { renderAck, renderLinearActivity, renderMessage } from "../../packages/broker/src/core/notifier/index.js";
import { assembleTaskView, projectTaskViewCore, standingFactsOf, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";
import { NOW, TASK_ID, blockedReview, code, report, seed, taskOf } from "../support/task-actions-world.js";

const NO_CI_WORDS = "No CI in this repo · Rovara's checks only";
const item = (over: Partial<MergeTrackingItem> = {}): Pick<MergeTrackingItem, "state" | "draft" | "ci" | "checksEverSeen" | "review" | "branch" | "headByRovara"> =>
  ({ state: "open", draft: false, ci: "none", checksEverSeen: false, review: "not_requested", branch: "up_to_date", headByRovara: true, ...over });

describe("readyToMerge: a settled no-CI repository is ready in every mode, nothing else becomes ready", () => {
  it("passing CI, and settled no CI, are ready", () => {
    expect(readyToMerge(item({ ci: "passing", checksEverSeen: true }), "passed")).toBe(true);
    expect(readyToMerge(item(), "passed")).toBe(true);
    expect(readyToMerge(item({ review: "approved" }), "passed")).toBe(true);
  });
  it("failing, pending, required-missing and unreadable CI are never ready", () => {
    for (const ci of ["failing", "pending", "required_missing", "unreadable"] as const) expect(readyToMerge(item({ ci }), "passed"), ci).toBe(false);
  });
  it("a none reading on a pull request that had checks before is not 'no CI at all'", () => {
    expect(readyToMerge(item({ checksEverSeen: true }), "passed")).toBe(false);
  });
  it("no CI is ready only where Rovara's own checks and reviews passed on this head, as the hosted Merge button asks", () => {
    expect(readyToMerge(item(), "not_passed")).toBe(false);
    expect(readyToMerge(item(), "other_head")).toBe(false);
    expect(readyToMerge(item({ ci: "passing", checksEverSeen: true }), "not_passed")).toBe(true);
  });
  it("CI that appears after a none reading is never ready until it passes", () => {
    // `readCi` keeps `checksEverSeen` once a check reported, so a later empty list reads `pending`, never `none` again.
    for (const ci of ["pending", "none"] as const) expect(readyToMerge(item({ ci, checksEverSeen: true }), "passed"), ci).toBe(false);
  });
  it("the merge rules still apply to a no-CI repository", () => {
    expect(readyToMerge(item({ draft: true }), "passed")).toBe(false);
    expect(readyToMerge(item({ state: "merged" }), "passed")).toBe(false);
    expect(readyToMerge(item({ review: "requested" }), "passed")).toBe(false);
    expect(readyToMerge(item({ review: "changes_requested" }), "passed")).toBe(false);
    expect(readyToMerge(item({ branch: "conflicted" }), "passed")).toBe(false);
    expect(readyToMerge(item({ headByRovara: false }), "passed")).toBe(false);
  });
});

const waitingForMerge = (results?: ReadonlyArray<Record<string, unknown>>) => WorkflowSnapshotSchema.parse({
  ...blockedReview(results === undefined ? {} : { verification: { candidateDigest: code.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results } }, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), stage: "WAIT_FOR_MERGE", state: "WAITING", blockReason: undefined,
  pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN", candidateDigest: code.digest, headSha: "b".repeat(40) }],
});
const trackingItem = (orgId: string, overrides: Record<string, unknown>) => {
  const fields = {
    orgId, taskId: TASK_ID, repositoryId: "demo", number: 7, headSha: "b".repeat(40), draft: false, state: "open" as const, baseBranch: "main", ci: "passing" as const, ciBasis: "all_checks" as const, checksEverSeen: true,
    failingChecks: [] as string[], review: "approved" as const, branch: "up_to_date" as const, headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-11-09", count: 0 }, ...overrides,
  };
  const { observedAt = NOW, ...rest } = fields as typeof fields & { observedAt?: string };
  return { ...rest, version: 1, decisionDigest: mergeTrackingDecisionDigest(rest), observedAt };
};
const offer = (id: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as ActionOffer;
const viewOf = (facts: StandingFacts) => projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions: [offer("task.merge")] });

describe("the task view of a pull request in a repository with no CI (project mode their_ci_fix, the default)", () => {
  const factsFor = async (overrides: Record<string, unknown>, results?: ReadonlyArray<Record<string, unknown>>) => {
    const world = await seed({ workflow: waitingForMerge(results) });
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
  it("a no-CI head Rovara's own checks never ran on is not ready (the hosted Merge button refuses it too)", async () => {
    const facts = await factsFor({ ci: "none", checksEverSeen: false, review: "not_requested", headSha: "c".repeat(40) });
    expect(facts).toMatchObject({ pullRequestReady: false, noCi: true });
    expect(viewOf(facts).wait?.code).not.toBe("READY_TO_MERGE");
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

describe("a no-CI pull request whose own checks gave a person something to weigh is never left waiting (beta 2026-12-12)", () => {
  const settled = { ci: "none", checksEverSeen: false, review: "not_requested" };
  const factsFor = async (results: ReadonlyArray<Record<string, unknown>>, overrides: Record<string, unknown> = settled) => {
    const world = await seed({ workflow: waitingForMerge(results) });
    await world.h.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK_ID, "demo", 7), entityType: "MERGE_TRACKING", ...trackingItem(world.h.deps.companyId, overrides) })) as never });
    return standingFactsOf(world.h.deps, await taskOf(world.h));
  };
  it.each([
    ["a check that was already failing before the change", { checkId: "unit", status: "FAILED", alreadyFailing: true }],
    ["a check whose command could not run", { checkId: "unit", status: "FAILED", broken: true, reason: "needs secret DATABASE_URL" }],
  ])("%s: ready to merge (the proof lists the check as it was), never 'checks are failing'", async (_name, result) => {
    const facts = await factsFor([result, { checkId: "extra", status: "PASS" }]);
    expect(facts).toMatchObject({ pullRequestReady: true, failedChecks: false, noCi: true });
    const view = viewOf(facts);
    expect(view.wait?.code).toBe("READY_TO_MERGE");
    expect(view.headline).not.toMatch(/checks are failing/u);
  });
});

describe("while Rovara still looks for CI that has not reported, the page never says 'Waiting on CI'", () => {
  // Rovara pushed one minute before the read: inside the wait (`NO_CI_GRACE_MS`) that settles whether the repository has CI.
  const pushedAt = new Date(Date.parse(NOW) - 60_000).toISOString();
  const factsFor = async (overrides: Record<string, unknown>, nowMs = Date.parse(NOW)) => {
    const world = await seed({ workflow: waitingForMerge() });
    world.h.deps.now = () => new Date(nowMs);
    await world.h.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK_ID, "demo", 7), entityType: "MERGE_TRACKING", ...trackingItem(world.h.deps.companyId, { lastRovaraPushAt: pushedAt, ...overrides }) })) as never });
    return standingFactsOf(world.h.deps, await taskOf(world.h));
  };
  it("nothing has ever reported and the wait has not ended: Rovara is checking, with no CI chip", async () => {
    const facts = await factsFor({ ci: "pending", checksEverSeen: false, review: "not_requested" });
    expect(facts).toMatchObject({ pullRequestReady: false, ciSettling: true });
    expect(facts.noCi).toBeUndefined();
    const view = viewOf(facts);
    expect(view.wait?.code).not.toBe("CI_RUNNING");
    expect(view.move).not.toEqual({ who: "role", role: "CI" });
    // Owner 2026-12-14 (issue 9): the draft is open, so the words say that, never "Opening a pull request".
    expect(view.headline).toBe("Draft pull request open · checking whether this repository has CI to wait for.");
    expect(view).toMatchObject({ status: "working", stage: "pull_request", pullRequestOpen: "draft" });
  });
  it("a base that requires checks, or a pull request that had checks, has CI: it stays 'Waiting on CI'", async () => {
    for (const overrides of [{ ci: "pending", checksEverSeen: false, ciBasis: "required" }, { ci: "pending", checksEverSeen: true }, { ci: "pending", checksEverSeen: false, ciMissingChecks: ["build"] }]) {
      const facts = await factsFor(overrides);
      expect(facts.ciSettling, JSON.stringify(overrides)).toBeUndefined();
      expect(viewOf(facts).wait?.code, JSON.stringify(overrides)).toBe("CI_RUNNING");
    }
  });
  it("past the wait, a row not read since still says Rovara is checking (its stored 'pending' is older than the clock); it never flips to 'Waiting on CI' and back", async () => {
    const settling = { ci: "pending", checksEverSeen: false, review: "not_requested" };
    const late = await factsFor(settling, Date.parse(NOW) + 10 * 60_000);
    expect(late.ciSettling).toBe(true);
    expect(viewOf(late).wait?.code).not.toBe("CI_RUNNING");
  });
  it("past the wait, a row read AFTER it that is still pending has CI that is slow to start (its workflow files are there): 'Waiting on CI' again, never 'checking' for ever", async () => {
    const settling = { ci: "pending", checksEverSeen: false, review: "not_requested" };
    const late = await factsFor({ ...settling, observedAt: new Date(Date.parse(NOW) + 9 * 60_000).toISOString() }, Date.parse(NOW) + 10 * 60_000);
    expect(late.ciSettling).toBeUndefined();
    expect(viewOf(late).wait?.code).toBe("CI_RUNNING");
    // No push time known, a check the customer marked that has not reported, or checks that could not be read: never "checking whether this repository has CI".
    for (const overrides of [{ lastRovaraPushAt: undefined }, { ciMarked: [{ name: "build", state: "waiting" }] }, { ciUnreadableSince: pushedAt }]) {
      const facts = await factsFor({ ...settling, ...overrides });
      expect(facts.ciSettling, JSON.stringify(overrides)).toBeUndefined();
    }
  });
  it("before merge tracking has read the pull request at all, Rovara is checking: never 'Waiting on CI' for the minutes until the first read", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const facts = await standingFactsOf(world.h.deps, await taskOf(world.h));
    expect(facts).toMatchObject({ pullRequestReady: false, ciSettling: true });
    expect(viewOf(facts).wait?.code).not.toBe("CI_RUNNING");
  });
});

describe("the view of a task with a pull request that is not read", () => {
  it("has no no-CI words", () => {
    const workflow = { stage: "WAIT_FOR_MERGE", state: "WAITING", path: "QUICK", definitionVersion: "1.1.0", revision: 5 } as StandingWorkflow;
    const facts: StandingFacts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, workflow };
    expect(viewOf(facts).headline).not.toContain(NO_CI_WORDS);
  });
});

describe("issue 9: a pull request that is open never reads 'Opening a pull request', on any surface", () => {
  const pushedAt = new Date(Date.parse(NOW) - 60_000).toISOString();
  const world = async (overrides: Record<string, unknown> | undefined, nowMs = Date.parse(NOW)) => {
    const seeded = await seed({ workflow: waitingForMerge() });
    seeded.h.deps.now = () => new Date(nowMs);
    if (overrides !== undefined) await seeded.h.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK_ID, "demo", 7), entityType: "MERGE_TRACKING", ...trackingItem(seeded.h.deps.companyId, { lastRovaraPushAt: pushedAt, ...overrides }) })) as never });
    const task = await taskOf(seeded.h);
    const facts = await standingFactsOf(seeded.h.deps, task);
    return { task, facts, core: viewOf(facts) };
  };

  it("inside the wait with no CI reported: the header word is Checking and the card says 'Draft pull request open · checking whether this repository has CI'; Slack and Linear say the same", async () => {
    const { task, core } = await world({ ci: "pending", checksEverSeen: false, review: "not_requested" });
    expect(statusWordOf(core)).toBe("Checking");
    expect(stageActionOf(core)).toBe("Draft pull request open");
    expect(core.headline).toBe("Draft pull request open · checking whether this repository has CI to wait for.");
    const view = assembleTaskView(task, core);
    for (const text of [renderMessage(view), renderAck(view)].map((message) => JSON.stringify(message))) {
      expect(text, text).toContain("Checking");
      expect(text, text).toContain("Draft pull request open · checking whether this repository has CI");
      expect(text, text).not.toContain("Opening a pull request");
      expect(text, text).not.toContain("Working");
    }
    const linear = renderLinearActivity(view);
    expect(linear).toMatchObject({ type: "action", action: stageActionOf(view) });
    expect(JSON.stringify(linear)).not.toContain("Opening a pull request");
  });
  it("before the pull request exists the step is still 'Opening a pull request' and the word is Working", () => {
    const workflow = { stage: "PULL_REQUEST", state: "RUNNING", path: "QUICK", definitionVersion: "1.1.0", revision: 5 } as StandingWorkflow;
    const facts: StandingFacts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, workflow };
    const core = viewOf(facts);
    expect(core).toMatchObject({ status: "working", stage: "pull_request" });
    expect(core.pullRequestOpen).toBeUndefined();
    expect(statusWordOf(core)).toBe("Working");
    expect(stageActionOf(core)).toBe(STAGE_ACTION_LABEL.pull_request);
    expect(stageActionOf(core)).toBe("Opening a pull request");
    expect(core.headline).toContain("Opening a pull request");
    // The record names the pull request already (still at the opening step): the words follow it.
    const named = viewOf({ ...facts, workflow: { ...workflow, pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN" }] } as StandingWorkflow });
    expect(named.pullRequestOpen).toBe("open");
    expect(stageActionOf(named)).toBe("Pull request open");
  });
  it("a grown change's higher reviews on the open pull request keep their own reason: the step words lead, the reason is not lost", () => {
    const workflow = { stage: "WAIT_FOR_MERGE", state: "WAITING", path: "QUICK", definitionVersion: "1.1.0", revision: 5 } as StandingWorkflow;
    const owed = { level: "standard", state: "reviewing", words: "w", reason: "This change grew, so Rovara is running the standard checks", next: "n" } as never;
    const core = viewOf({ closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, workflow, pullRequestReady: true, growthOwed: owed });
    expect(core).toMatchObject({ status: "working", pullRequestOpen: "open" });
    expect(core.headline).toBe("Pull request open. This change grew, so Rovara is running the standard checks.");
    expect(core.headline).not.toContain("Opening a pull request");
  });
  it("after the wait with no CI: ready to merge, as before (the status is not Checking and no open-pull-request words)", async () => {
    const { core } = await world({ ci: "none", checksEverSeen: false, review: "not_requested", observedAt: new Date(Date.parse(NOW) + 9 * 60_000).toISOString() }, Date.parse(NOW) + 10 * 60_000);
    expect(core.wait?.code).toBe("READY_TO_MERGE");
    expect(core.pullRequestOpen).toBeUndefined();
    expect(statusWordOf(core)).not.toBe("Checking");
  });
  it("a pull request still waiting on its own checks says 'Pull request open', not draft; every other status keeps its own word", async () => {
    const { core } = await world({ ci: "pending", checksEverSeen: true });
    expect(core.status).toBe("waiting");
    expect(core.pullRequestOpen).toBeUndefined();
    expect(statusWordOf(core)).toBe("Waiting on someone");
    expect(statusWordOf({ status: "needs_you", pullRequestOpen: "open" })).toBe("Needs you");
    expect(statusWordOf({ status: "done", outcome: "merged" })).toBe("Done · Merged");
  });
});
