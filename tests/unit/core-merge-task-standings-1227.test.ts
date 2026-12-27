// Follow-up (2026-12-27): a task with several pull requests stored each one's standing in the middle of the pass, from the tracking items as they stood THEN: the pull request read first was judged from the others'
// items of the pass before. When the others had just become ready, the first one's standing said "not ready" (stored, shown by the card as "Review needed: ... something else holds this pull request") until the next
// pass read it again. The pass now states the earlier pull requests again once a later one of the same pass changed, so the standings of one task are all from the same items.
import { describe, expect, it } from "vitest";
import { EMPTY_PROOF, type ProofSummary } from "../../packages/contracts/src/index.js";
import {
  MERGE_PROVEN_NOT_READY_HEADLINE, personMergeView, readMergeTracking, readTaskStandings, readyToMerge, trackPullRequest, type MergeTrackingDependencies,
} from "../../packages/broker/src/core/merge/index.js";
import { CLOCK, ORG, TASK_ID, mergeWorld } from "../support/merge-world.js";

const PROVEN: ProofSummary = { ...EMPTY_PROOF, level: "proven", requirements: [{ id: "1", text: "It works", status: "proven", state: "proven", provenBy: "test", evidence: [{ kind: "check", label: "unit test", link: "" }] }], checks: [] };
const PASS = { conclusion: "success" as const, state: "completed" as const, required: false, url: "" };

async function twoPullRequests() {
  const w = await mergeWorld({ pullRequests: [{ repositoryId: "app", number: 1 }, { repositoryId: "web", number: 1 }] });
  const [first, second] = w.prs as [(typeof w.prs)[number], (typeof w.prs)[number]];
  // The facts the card's own readers give: every pull request of the task reads ready by the stored items.
  const tracking: MergeTrackingDependencies = {
    ...w.tracking, summaryCheck: { enabled: () => true },
    standingFacts: async (task) => {
      const items = await readMergeTracking(w.store, task.taskId, ORG);
      return { proof: { kind: "summary", summary: PROVEN }, pullRequestsReady: items.length > 0 && items.every((item) => item.state === "open" && readyToMerge(item, "passed")), growthOwed: false, noCi: false };
    },
  };
  const pass = () => trackPullRequest(tracking, TASK_ID);
  const card = async () => personMergeView(await readTaskStandings(w.store, ORG, TASK_ID), { nowMs: w.now.value });
  return { w, first, second, pass, card };
}

describe("the standings of a task with several pull requests", () => {
  it("are all stated from the same items: no 'something else holds this pull request' while the other pull request had just become ready", async () => {
    const { w, first, second, pass, card } = await twoPullRequests();
    // The second one's CI fails at first: the task is not ready, and the card says so.
    second.model.setChecks(second.head, [{ ...PASS, name: "unit", conclusion: "failure", runId: "21" }]);
    first.model.setChecks(first.head, [{ ...PASS, name: "unit", runId: "11" }]);
    await pass();
    expect((await card()).ask.headline).not.toBe(MERGE_PROVEN_NOT_READY_HEADLINE);
    // Its CI is fixed: the pass reads the first pull request, then the second, which is now ready.
    second.model.setChecks(second.head, [{ ...PASS, name: "unit", runId: "22" }]);
    w.now.value = CLOCK + 6 * 60_000;
    await pass();
    const view = await card();
    expect(view.ask.headline).not.toBe(MERGE_PROVEN_NOT_READY_HEADLINE);
    expect(view).toMatchObject({ kind: "ready", final: true });
  });

  it("stay not ready while the other pull request is not ready (the second statement never makes a task ready)", async () => {
    const { w, first, second, pass, card } = await twoPullRequests();
    second.model.setChecks(second.head, [{ ...PASS, name: "unit", conclusion: "failure", runId: "21" }]);
    first.model.setChecks(first.head, [{ ...PASS, name: "unit", runId: "11" }]);
    await pass();
    w.now.value = CLOCK + 6 * 60_000;
    await pass();
    expect((await card()).kind).not.toBe("ready");
    const read = await readTaskStandings(w.store, ORG, TASK_ID);
    expect(read.standings.every((entry) => entry.standing.ready)).toBe(false);
  });
});
