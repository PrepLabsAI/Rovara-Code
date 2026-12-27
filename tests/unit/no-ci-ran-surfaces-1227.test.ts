// Owner 2026-12-27: where a pull request's CI settled `none` because nothing ran on it (the repository HAS workflow files: `ciNoneReason: "nothing_ran"`), every surface says "No CI ran on this pull request", never "No CI on this repository"
// or "No CI in this repo". A row without the reason (a repository with no workflow files, and every row written before) keeps today's words. The task page's headline, the attention reader's lines and step, the merge card's CI chip and the
// MCP's approved line are read here from stored rows; the draft reason, the merge refusals, the Check and the ready line are in core-merge-no-ci-ran-1227.
import { describe, expect, it } from "vitest";
import { TASK_VIEW_HEADLINE_MAX, WorkflowSnapshotSchema, mergeAskOf, mergeTrackingDecisionDigest, mergeTrackingKey, withMergeAsk, type ActionOffer, type ProofSummary } from "@agentx/contracts";
import { assembleTaskView, projectTaskViewCore, standingFactsOf, stateOf, type StandingFacts } from "../../packages/broker/src/core/task-view/index.js";
import { attentionOf } from "../../packages/broker/src/core-host/app/attention.js";
import { cardOfItem, type DecisionItem } from "../../packages/broker/src/core/decisions/project.js";
import { nextFor } from "../../packages/mcp/src/tools.js";
import { NOW, TASK_ID, blockedReview, code, report, seed, taskOf } from "../support/task-actions-world.js";
import { ORG, mergeWorld } from "../support/merge-world.js";

const RAN = "No CI ran on this pull request";
const REPO = "No CI on this repository";
const THIS_REPO = "No CI in this repo";

const waitingForMerge = () => WorkflowSnapshotSchema.parse({
  ...blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), stage: "WAIT_FOR_MERGE", state: "WAITING",
  pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN", candidateDigest: code.digest, headSha: "b".repeat(40) }],
});
const trackingItem = (orgId: string, overrides: Record<string, unknown>) => {
  const fields = {
    orgId, taskId: TASK_ID, repositoryId: "demo", number: 7, headSha: "b".repeat(40), draft: false, state: "open" as const, baseBranch: "main", ci: "none" as const, ciBasis: "all_checks" as const, checksEverSeen: false,
    failingChecks: [] as string[], review: "not_requested" as const, branch: "up_to_date" as const, headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-11-09", count: 0 }, ...overrides,
  };
  return { ...fields, version: 1, decisionDigest: mergeTrackingDecisionDigest(fields), observedAt: NOW };
};
const offer = (id: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as ActionOffer;
const viewOf = (facts: StandingFacts) => projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions: [offer("task.merge")] });

describe("the task page's headline", () => {
  const factsFor = async (overrides: Record<string, unknown>) => {
    const world = await seed({ workflow: waitingForMerge() });
    await world.h.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK_ID, "demo", 7), entityType: "MERGE_TRACKING", ...trackingItem(world.h.deps.companyId, overrides) })) as never });
    return standingFactsOf(world.h.deps, await taskOf(world.h));
  };
  it("says no CI ran on this pull request, never 'in this repo', when the row's reason is 'nothing ran'", async () => {
    const facts = await factsFor({ ciNoneReason: "nothing_ran" });
    expect(facts).toMatchObject({ pullRequestReady: true, noCi: true, noCiRan: true });
    const view = viewOf(facts);
    expect(view.wait?.code).toBe("READY_TO_MERGE");
    expect(view.headline).toContain(`${RAN} · Rovara's checks only`);
    expect(view.headline).not.toContain(THIS_REPO);
  });
  it("a row with no reason keeps the old words, and carries no 'ran' fact", async () => {
    const facts = await factsFor({});
    expect(facts.noCi).toBe(true);
    expect(facts.noCiRan).toBeUndefined();
    expect(viewOf(facts).headline).toContain("No CI in this repo · Rovara's checks only");
    expect(viewOf(facts).headline).not.toContain(RAN);
  });
  it("is never 'Waiting on CI' for such a row, and a row that read a check later carries no no-CI words", async () => {
    const view = viewOf(await factsFor({ ciNoneReason: "nothing_ran", review: "requested" }));
    expect(view.wait?.code).not.toBe("CI_RUNNING");
    const failing = viewOf(await factsFor({ ci: "failing", checksEverSeen: true, failingChecks: ["unit"] }));
    expect(failing.headline).not.toContain(RAN);
  });
});

describe("the attention reader (the sessions' step and the task page's pull request lines)", () => {
  const attentionFor = async (tracking: Record<string, unknown>) => {
    const w = await mergeWorld();
    await w.seedTracking(tracking);
    return attentionOf({ store: w.store, companyId: ORG }, (await w.task()) as never);
  };
  it("a draft that settled 'nothing ran' says so, not the repository", async () => {
    const attention = await attentionFor({ ci: "none", ciNoneReason: "nothing_ran", checksEverSeen: false, draft: true, readyAt: undefined, review: "not_requested" });
    expect(attention.step).toBe(`${RAN}: left as a draft`);
    expect(JSON.stringify(attention)).not.toContain(REPO);
  });
  it("waiting for a review, and the pull request's own line", async () => {
    const attention = await attentionFor({ ci: "none", ciNoneReason: "nothing_ran", checksEverSeen: false, review: "requested" });
    expect(attention.step).toBe(`${RAN}; waiting for a review`);
    expect(JSON.stringify(attention.view)).toContain(`${RAN}: no checks run on it`);
    expect(JSON.stringify(attention.view)).not.toContain(REPO);
  });
  it("a row with no reason says what it said before", async () => {
    const attention = await attentionFor({ ci: "none", checksEverSeen: false, draft: true, readyAt: undefined, review: "not_requested" });
    expect(attention.step).toBe(`${REPO}: left as a draft`);
  });
});

describe("the merge card and the MCP's line", () => {
  const merge = (over: Record<string, unknown>): DecisionItem => ({
    subjectId: "pr1", taskId: TASK_ID, revealMoney: true, project: "payments", title: "Retry failed payments", createdAt: "2026-12-27T10:00:00.000Z", contentVersion: "v1", openPath: `/app/sessions/ses_${"a".repeat(20)}`, kind: "merge", prRisk: "low", prReasons: [], proof: { proven: 3, passed: 1, failed: 0, notTested: 0 },
    reviewVerdict: "approved", ci: "none", securityFindingsHigh: 0, fullSuitePending: false, ...over,
  }) as unknown as DecisionItem;
  it("the CI chip and the reason to look say what happened", () => {
    const card = cardOfItem(merge({ noCiReason: "nothing_ran" }), {})!.card;
    expect(card.evidence.find((chip) => chip.label === "CI")?.value).toBe(RAN);
    expect(card.recommended.why).toContain(`${RAN}, so no CI checked this code`);
    const plain = cardOfItem(merge({}), {})!.card;
    expect(plain.evidence.find((chip) => chip.label === "CI")?.value).toBe(REPO);
  });
  it("the approved pull request's line for an AI tool", () => {
    const task = (items: Array<Record<string, unknown>>) => ({ workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING", revision: 3 }, merge: { ready: true }, mergeTracking: items }) as never;
    const ran = nextFor(task([{ ci: "passing" }, { ci: "none", ciNoneReason: "nothing_ran" }]));
    expect(ran).toContain(`${RAN}, so no CI checked this code.`);
    expect(ran).not.toContain(REPO);
    expect(nextFor(task([{ ci: "none" }]))).toContain(`${REPO}, so no CI checked this code.`);
    expect(nextFor(task([{ ci: "passing" }]))).toContain("its checks passed");
  });
});

// Seen on beta 12-27: the headline was right in the core and lost one step later, where the merge ask writes the card's headline anew. These read the FINAL view.
describe("the final task page and list row keep the words beside the merge ask", () => {
  const ENTRY = { status: "proven" as const, state: "proven" as const, evidence: [], text: "It adds up." };
  const proven = { schemaVersion: 1, requirements: [{ id: "1", ...ENTRY }], checks: [], pictures: [] } as unknown as ProofSummary;
  const unproven = { ...proven, requirements: [{ id: "1", ...ENTRY, status: "not_checked", state: "could_not_check" }] } as unknown as ProofSummary;
  const record = { taskId: TASK_ID, project: "demo", developerId: "dev-1", developerName: "Ada", title: "Add a badge", requestText: "add a badge", updatedAt: NOW, client: "app", origin: "web", workflow: undefined } as never;
  const coreOf = async (overrides: Record<string, unknown>) => {
    const world = await seed({ workflow: waitingForMerge() });
    await world.h.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK_ID, "demo", 7), entityType: "MERGE_TRACKING", ...trackingItem(world.h.deps.companyId, overrides) })) as never });
    return viewOf(await standingFactsOf(world.h.deps, await taskOf(world.h)));
  };
  it("a pull request nothing ran on says so whatever the ask is, whole and inside the headline's limit", async () => {
    const core = await coreOf({ ciNoneReason: "nothing_ran" });
    for (const [proof, options] of [[proven, {}], [unproven, {}], [proven, { hostHold: "needs_review" }], [proven, { hostHold: "unknown" }]] as const) {
      const ask = mergeAskOf(proof, options);
      const view = assembleTaskView(record, core, { proof, mergeAsk: ask });
      expect(view.headline.startsWith(ask.headline), ask.state).toBe(true);
      expect(view.headline.length).toBeLessThanOrEqual(TASK_VIEW_HEADLINE_MAX);
      // The card's sentence and the words: whole, short or "No CI ran.", never cut and never lost.
      expect(view.headline, ask.state).toMatch(/ No CI ran(?: on this pull request(?: · Rovara's checks only)?)?\.$/u);
      expect(view.headline).not.toContain(THIS_REPO);
    }
    expect(assembleTaskView(record, core, { proof: proven, mergeAsk: mergeAskOf(proven) }).headline).toContain(RAN);
  });
  it("a repository with no CI keeps its own words, and one whose CI passed gets none", async () => {
    expect(withMergeAsk(await coreOf({}), mergeAskOf(proven)).headline).toContain(THIS_REPO);
    const passed = withMergeAsk(await coreOf({ ci: "passing", checksEverSeen: true }), mergeAskOf(proven)).headline;
    expect(passed).toBe(mergeAskOf(proven).headline);
  });
});
