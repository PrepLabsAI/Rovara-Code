// Follow-up (2026-12-27): a tracking item that is stored but cannot be read (a value an older or newer build wrote) was never replaced. `trackingItemOf` read it as nothing, the pass wrote a create that
// `when.absent()` refused for good, and the pull request stayed stuck ("the tracking item stayed busy"). The pass now replaces it, keeps what is still readable of the claim, the nudges and the syncs, and never
// drops a merge claim it cannot read.
import { describe, expect, it } from "vitest";
import { change, mergeTrackingKey } from "@agentx/contracts";
import { trackPullRequest } from "../../packages/broker/src/core/merge/index.js";
import { trackingItemOf, trackingWriteItem, unreadableTrackingOf } from "../../packages/broker/src/core/merge/store.js";
import { ORG, TASK_ID, mergeWorld } from "../support/merge-world.js";

async function unreadable(over: Record<string, unknown>) {
  const w = await mergeWorld();
  const pr = w.prs[0]!;
  await w.seedTracking();
  const key = mergeTrackingKey(TASK_ID, pr.repositoryId, pr.number);
  await w.store.update({ key, ops: Object.entries(over).map(([field, value]) => change.set([field], value as never)) });
  const read = () => w.trackingOf(pr).then((stored) => trackingItemOf(stored, ORG, TASK_ID));
  return { w, pr, key, read, pass: () => trackPullRequest(w.tracking, TASK_ID) };
}

describe("a tracking item that cannot be read", () => {
  it("is replaced by the next pass and reads again (it was never replaced: the create was refused for good)", async () => {
    const { w, pr, read, pass } = await unreadable({ ci: "a_state_no_build_knows" });
    expect(await read()).toBeUndefined();
    await pass();
    const after = await read();
    expect(after).toMatchObject({ repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head, state: "open" });
    // The version moves on from the one stored, never back to 1.
    expect(after!.version).toBe(2);
    expect((await w.trackingOf(pr))!["ci"]).not.toBe("a_state_no_build_knows");
  });

  it("keeps the merge claim, the nudges and the syncs that still read, so a merge in flight is never lost", async () => {
    const claim = { headSha: "b".repeat(40), by: "owner", at: "2026-11-09T09:59:00.000Z" };
    const { pr, read, pass, w } = await unreadable({ ci: "a_state_no_build_knows", mergeClaim: claim, nudges: { count: 2 }, syncs: { day: "2026-11-09", count: 1 } });
    await pass();
    expect(await read()).toMatchObject({ mergeClaim: claim, nudges: { count: 2 }, syncs: { day: "2026-11-09", count: 1 } });
    expect((await w.trackingOf(pr))!["version"]).toBe(2);
  });

  it("is left as it is when it holds a merge claim that cannot be read (the guard against a second merge is never dropped)", async () => {
    const { w, pr, key, pass } = await unreadable({ ci: "a_state_no_build_knows", mergeClaim: { headSha: "not a sha", by: "owner", at: "2026-11-09T09:59:00.000Z" } });
    await expect(pass()).rejects.toThrow(/merge claim that cannot be read/u);
    expect(await w.store.get(key)).toMatchObject({ ci: "a_state_no_build_knows", mergeClaim: { headSha: "not a sha" }, version: 1 });
    expect(w.prs[0]!.number).toBe(pr.number);
  });

  it("is not overwritten when another writer changed it after it was read (the write is conditioned on the version read)", async () => {
    const { w, pr, key } = await unreadable({ ci: "a_state_no_build_knows" });
    const stored = (await w.store.get(key))!;
    const replacing = unreadableTrackingOf(stored, ORG, TASK_ID)!;
    expect(replacing.version).toBe(1);
    const readable = trackingItemOf(await (async () => { await w.seedTracking(); return w.trackingOf(pr); })(), ORG, TASK_ID)!;
    // Another writer got there first (the item reads again, at a later version).
    await w.store.update({ key, ops: [change.set(["version"], 7)] });
    const write = trackingWriteItem(undefined, { ...readable, version: replacing.nextVersion }, replacing);
    expect((await w.store.transact([write])).applied).toBe(false);
    expect((await w.store.get(key))!["version"]).toBe(7);
  });

  it("is not another org's or task's item to replace, and a readable item is not 'unreadable'", async () => {
    const { w, pr, key } = await unreadable({ ci: "a_state_no_build_knows" });
    const stored = (await w.store.get(key))!;
    expect(unreadableTrackingOf(stored, ORG, TASK_ID)).toBeDefined();
    expect(unreadableTrackingOf(stored, "org_otherrrrrrrrrrrrrrrr" as never, TASK_ID)).toBeUndefined();
    expect(unreadableTrackingOf(stored, ORG, "22222222-2222-4222-8222-222222222222")).toBeUndefined();
    expect(unreadableTrackingOf(undefined, ORG, TASK_ID)).toBeUndefined();
    await w.seedTracking();
    expect(unreadableTrackingOf((await w.trackingOf(pr))!, ORG, TASK_ID)).toBeUndefined();
  });
});
