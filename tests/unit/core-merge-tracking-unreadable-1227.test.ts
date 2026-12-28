// Review of the 2026-12-27 tracking lane: replacing a tracking item the schema cannot read lost what it held (`checksEverSeen`, the CI clocks), so a pull request whose CI was only slow went to "no CI", out of
// draft and to Ready. No unreadable item has ever been seen, so the pass keeps its old answer (it fails, nothing is written) and says so in one log line that names the task.
import { describe, expect, it } from "vitest";
import { change, mergeTrackingKey } from "@agentx/contracts";
import { trackPullRequest } from "../../packages/broker/src/core/merge/index.js";
import { TASK_ID, mergeWorld } from "../support/merge-world.js";

describe("a tracking item that cannot be read", () => {
  it("is never replaced: the pass fails, the item keeps everything it held, and one log line names the task", async () => {
    const w = await mergeWorld();
    const pr = w.prs[0]!;
    await w.seedTracking();
    const key = mergeTrackingKey(TASK_ID, pr.repositoryId, pr.number);
    // A pull request whose CI is slow: it has seen checks, and holds the clocks of its wait.
    await w.store.update({ key, ops: [change.set(["checksEverSeen"], true), change.set(["ciMarkedSince"], 1234), change.set(["ci"], "a_state_no_build_knows")] });
    const before = await w.store.get(key);
    const lines: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const tracking = { ...w.tracking, log: (event: string, fields?: Record<string, unknown>) => { lines.push({ event, fields: fields ?? {} }); } };
    await expect(trackPullRequest(tracking, TASK_ID)).rejects.toThrow();
    expect(await w.store.get(key)).toEqual(before);
    const unreadable = lines.filter((line) => line.event === "merge_tracking.item_unreadable");
    expect(unreadable).toHaveLength(1);
    expect(unreadable[0]!.fields).toMatchObject({ taskId: TASK_ID, number: pr.number });
  });

  it("logs nothing for an item that reads, and nothing for a pull request that has no item yet", async () => {
    const w = await mergeWorld();
    const lines: string[] = [];
    const tracking = { ...w.tracking, log: (event: string) => { lines.push(event); } };
    await trackPullRequest(tracking, TASK_ID);
    await trackPullRequest(tracking, TASK_ID);
    expect(lines.filter((line) => line === "merge_tracking.item_unreadable")).toEqual([]);
  });
});
