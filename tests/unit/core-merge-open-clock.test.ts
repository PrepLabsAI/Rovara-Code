// The push clock of a pull request's first read. The core's publish step records no `pullRequestUpdatedAt`, so the first read used to start Rovara's clock at the moment a sweep managed to read the pull request: on beta a pull
// request opened at 08:56:54 had its clock start at 09:02:42, and its wait for a CI that never reports started six minutes late. The row Rovara writes when it publishes says when the pull request opened.
import { describe, expect, it } from "vitest";
import { NO_CI_GRACE_MS, trackPullRequest } from "../../packages/broker/src/core/merge/index.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { TASK_ID, mergeWorld } from "../support/merge-world.js";

const iso = (ms: number): string => new Date(ms).toISOString();

async function noCiWorld(openedMsAgo: number) {
  const world = await mergeWorld();
  const pr = world.prs[0]!;
  pr.model.getChangeRequest(String(pr.number)).draft = true;
  pr.model.setChecks(pr.head, []);
  await world.store.put({ item: { ...recoveryRowKey(TASK_ID), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: TASK_ID, nextAttemptAt: 0, createdAt: iso(world.now.value - openedMsAgo) } });
  return { world, pr };
}

describe("the first read of a pull request starts Rovara's push clock when it opened", () => {
  it("seeds lastRovaraPushAt from the row's createdAt, so a pull request opened a whole wait ago with no CI reads none on its first read", async () => {
    const { world, pr } = await noCiWorld(NO_CI_GRACE_MS + 60_000);
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ lastRovaraPushAt: iso(world.now.value - NO_CI_GRACE_MS - 60_000), ci: "none", headByRovara: true });
  });

  it("a pull request opened a moment ago still waits its whole no-CI wait (the clock is the opening, not an older time)", async () => {
    const { world, pr } = await noCiWorld(10_000);
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ lastRovaraPushAt: iso(world.now.value - 10_000), ci: "pending" });
    world.now.value += NO_CI_GRACE_MS;
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ ci: "none" });
  });

  it("a workflow that records its own pull request time keeps it over the row's", async () => {
    const { world, pr } = await noCiWorld(NO_CI_GRACE_MS + 60_000);
    const recorded = iso(world.now.value - 30_000);
    await world.setWorkflow({ pullRequestUpdatedAt: recorded });
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ lastRovaraPushAt: recorded, ci: "pending" });
  });

  it("a later head of a pull request already read starts at now, never at the opening", async () => {
    const { world, pr } = await noCiWorld(NO_CI_GRACE_MS + 60_000);
    await trackPullRequest(world.tracking, TASK_ID);
    world.now.value += 3 * 60_000;
    const next = pr.model.commit(pr.model.getChangeRequest(String(pr.number)).sourceBranch, { "src/b.ts": "x\n" });
    pr.model.setChecks(next, []);
    await trackPullRequest({ ...world.tracking, recordedHead: async () => next }, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ headSha: next, lastRovaraPushAt: iso(world.now.value), ci: "pending" });
  });

  it("a row with no readable createdAt falls back to the time of the first read", async () => {
    const world = await mergeWorld();
    const pr = world.prs[0]!;
    pr.model.setChecks(pr.head, []);
    await world.store.put({ item: { ...recoveryRowKey(TASK_ID), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: TASK_ID, nextAttemptAt: 0, createdAt: "not a time" } });
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ lastRovaraPushAt: iso(world.now.value) });
  });
});
