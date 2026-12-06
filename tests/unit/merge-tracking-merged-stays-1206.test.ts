// G1205-249: the Merge press records a pull request as merged the moment GitHub says so. A tracking read that has not caught up with the merge (GitHub still answers "open" for a moment) must never put that record back to open.
import { describe, expect, it } from "vitest";
import { trackPullRequest } from "../../packages/broker/src/core/merge/index.js";
import type { CodeHost } from "../../packages/contracts/src/index.js";
import { FakeCodeHost } from "@agentx/broker/fakes";
import { TASK_ID, mergeWorld, pressAsOwner } from "../support/merge-world.js";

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

describe("the press tells the host to record a merge only on GitHub's own `merged` answer", () => {
  const press = async (outcome: "merged" | "already_merged") => {
    const recorded: Array<Record<string, unknown>> = [];
    const world = await mergeWorld({ codeHost: (model) => {
      const fake = new FakeCodeHost(model);
      return Object.create(fake, { kind: { value: "github" }, merge: { value: async (...args: Parameters<NonNullable<CodeHost["merge"]>>) => (outcome === "merged" ? fake.merge(...args) : { outcome: "already_merged" as const }) } }) as CodeHost;
    } });
    await world.seedTracking();
    world.host.recordMerged = async (_task, pullRequest) => { recorded.push(pullRequest); };
    const prepared = await world.prepare();
    await pressAsOwner(world.deps, prepared);
    return { recorded, world };
  };

  it("a `merged` answer is recorded with the head the person confirmed and the merge commit", async () => {
    const { recorded, world } = await press("merged");
    expect(recorded).toEqual([{ repositoryId: world.prs[0]!.repositoryId, number: world.prs[0]!.number, headSha: world.prs[0]!.head, mergeCommit: expect.stringMatching(/^[a-f0-9]{40}$/u) as string }]);
  });

  it("an `already_merged` answer (a refusal and a read, with no word on which head merged) is left to the tracking pass", async () => {
    const { recorded } = await press("already_merged");
    expect(recorded).toEqual([]);
  });
});
