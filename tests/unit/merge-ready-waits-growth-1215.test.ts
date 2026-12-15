// E2E-1215b (beta 2026-12-15): `readyAt` and the "ready" milestone ignored a grown change's owed reviews (`growthOwedOf`), so Slack, Linear and the web said "ready" (and the pull-request-to-card time counted it) while the card
// still said "running the standard checks" and Merge refused. They now wait for the reviews; the pass after the reviews are on the record for the head says "ready" at once.
import { describe, expect, it } from "vitest";
import { readMergeTracking, trackPullRequest } from "../../packages/broker/src/core/merge/index.js";
import { recordTierReview } from "../../packages/broker/src/core/decisions/change-tier.js";
import { ORG, TASK_ID, mergeWorld } from "../support/merge-world.js";

const AT = new Date(0).toISOString();

async function grownWorld(grew: boolean) {
  const world = await mergeWorld();
  const stored = (await world.store.get({ pk: `DEVTASK#${TASK_ID}`, sk: "META" }))!;
  const flow = { ...((stored["workflow"] as { flow?: object }).flow ?? {}), rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: AT }, ...(grew ? { grewAfterBuild: { from: "small", to: "standard", at: AT } } : {}) };
  await world.setWorkflow({ flow });
  const pass = () => trackPullRequest(world.tracking, TASK_ID);
  const ready = () => world.milestones.written.filter((entry) => entry.kind === "pr_ready");
  const readyAt = async () => (await readMergeTracking(world.store, TASK_ID, ORG))[0]?.readyAt;
  return { world, flow, pass, ready, readyAt };
}

describe("ready waits for a grown change's owed reviews", () => {
  it("a change that never grew is ready on its first passing read (as before)", async () => {
    const { pass, ready, readyAt } = await grownWorld(false);
    await pass();
    expect(await readyAt()).toBeDefined();
    expect(ready()).toHaveLength(1);
  });

  it("a change that grew is not called ready while the reviews are owed, and is on the first pass after they are on the record for the head", async () => {
    const { world, flow, pass, ready, readyAt } = await grownWorld(true);
    await pass();
    await pass();
    expect(await readyAt()).toBeUndefined();
    expect(ready()).toHaveLength(0);
    // The tier pass records the reviews for the head the pull request shows (and wakes the row: `merge-tracking-sweep-lanes`).
    await world.setWorkflow({ flow: recordTierReview(flow as never, { level: "standard", headSha: world.prs[0]!.head, findings: 0, mustFix: 0, at: AT }) });
    await pass();
    expect(await readyAt()).toBeDefined();
    expect(ready()).toHaveLength(1);
  });

  it("a review recorded for an older head does not count: still not ready", async () => {
    const { world, flow, pass, ready, readyAt } = await grownWorld(true);
    await world.setWorkflow({ flow: recordTierReview(flow as never, { level: "standard", headSha: "f".repeat(40), findings: 0, mustFix: 0, at: AT }) });
    await pass();
    expect(await readyAt()).toBeUndefined();
    expect(ready()).toHaveLength(0);
  });
});
