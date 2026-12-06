// G1205-249: the Merge press records a pull request as merged the moment GitHub says so. A tracking read that has not caught up with the merge (GitHub still answers "open" for a moment) must never put that record back to open.
import { describe, expect, it } from "vitest";
import { trackPullRequest } from "../../packages/broker/src/core/merge/index.js";
import { TASK_ID, mergeWorld } from "../support/merge-world.js";

describe("a pull request recorded as merged stays merged", () => {
  it("a read that still says open does not take the tracking item back to open", async () => {
    const world = await mergeWorld();
    await world.seedTracking({ state: "merged" });
    const pr = world.prs[0]!;
    expect(pr.model.getChangeRequest(String(pr.number)).state).toBe("open");
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ state: "merged" });
  });

  it("an open item is still read as the host says (the guard is for merged only)", async () => {
    const world = await mergeWorld();
    await world.seedTracking({ state: "open" });
    const pr = world.prs[0]!;
    pr.model.getChangeRequest(String(pr.number)).state = "closed";
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ state: "closed" });
  });
});
