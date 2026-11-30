// PR-SYNC-1: the pure rules (`holdOnSync`), the record of a person's touch, and the per-repository count of running updates. The deciders that use them are tested in core-merge-action-deciders.test.ts.
import { describe, expect, it } from "vitest";
import { BRANCH_SYNC_IDLE_DAYS, BRANCH_SYNC_QUIET_MINUTES, BRANCH_SYNCS_RUNNING_PER_REPOSITORY_MAX, baseBranchFailingMessage, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { latestPersonReviewAt, readHumanActivity, touchHumanActivity } from "../../packages/broker/src/core/branch-sync/human-activity.js";
import { baseFactsOf, countRunningSyncs, holdOnSync, isIdle, runningSyncItem, type BaseFacts } from "../../packages/broker/src/core/branch-sync/sync-rules.js";
import { recoveryRowKey, taskRecordKey } from "../../packages/broker/src/core/merge/store.js";

const NOW = Date.parse("2026-11-30T15:00:00.000Z");
const DAY = 86_400_000;
const MIN = 60_000;
const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const GREEN: BaseFacts = { checks: "passing", committedAt: NOW - 60 * MIN, mergeQueue: false };
const hold = (over: Partial<Parameters<typeof holdOnSync>[0]> = {}) => holdOnSync({ reason: "behind", now: NOW, activityAt: NOW - MIN, base: GREEN, runningInRepository: 0, ...over });

describe("the owner's numbers", () => {
  it("3 idle days, 15 quiet minutes, 2 running per repository", () => {
    expect([BRANCH_SYNC_IDLE_DAYS, BRANCH_SYNC_QUIET_MINUTES, BRANCH_SYNCS_RUNNING_PER_REPOSITORY_MAX]).toEqual([3, 15, 2]);
    expect(baseBranchFailingMessage("main")).toBe("main is failing its checks.");
  });
});

describe("holdOnSync", () => {
  it("lets a sync start when nothing says wait", () => {
    expect(hold()).toBeUndefined();
    expect(hold({ reason: "conflict" })).toBeUndefined();
  });
  it("holds for each reason, in the order the log tells it", () => {
    expect(hold({ base: { ...GREEN, mergeQueue: true } })).toBe("merge_queue");
    expect(hold({ reason: "conflict", base: { ...GREEN, mergeQueue: true } })).toBeUndefined();
    expect(hold({ activityAt: NOW - 3 * DAY })).toBe("idle");
    expect(hold({ activityAt: NOW - 3 * DAY + 1 })).toBeUndefined();
    expect(hold({ base: undefined })).toBe("base_unknown");
    expect(hold({ base: { ...GREEN, checks: "unknown" } })).toBe("base_unknown");
    expect(hold({ base: { ...GREEN, checks: "failing" } })).toBe("base_failing");
    expect(hold({ base: { ...GREEN, checks: "pending" } })).toBe("base_pending");
    expect(hold({ base: { ...GREEN, checks: "none" } })).toBeUndefined();
    expect(hold({ reason: "conflict", base: { ...GREEN, committedAt: NOW - 14 * MIN } })).toBe("base_busy");
    expect(hold({ reason: "conflict", base: { ...GREEN, committedAt: NOW - 15 * MIN } })).toBeUndefined();
    expect(hold({ reason: "behind", base: { ...GREEN, committedAt: NOW } }), "the person-pressed path is never debounced").toBeUndefined();
    expect(hold({ runningInRepository: 1 })).toBeUndefined();
    expect(hold({ runningInRepository: 2 })).toBe("repository_busy");
    // A queue is checked before idle, and a red base before the quiet wait.
    expect(hold({ activityAt: NOW - 9 * DAY, base: { ...GREEN, mergeQueue: true } })).toBe("merge_queue");
    expect(hold({ reason: "conflict", base: { ...GREEN, checks: "failing", committedAt: NOW } })).toBe("base_failing");
  });
  it("reads no touch as not idle", () => {
    expect(isIdle(undefined, NOW)).toBe(false);
    expect(hold({ activityAt: undefined })).toBeUndefined();
  });
  it("turns the host's answer into facts, an unread base staying unread", () => {
    expect(baseFactsOf(undefined)).toBeUndefined();
    expect(baseFactsOf({ headRevision: "a".repeat(40), checks: "passing", committedAt: "2026-11-30T14:00:00.000Z", mergeQueue: true })).toEqual({ checks: "passing", committedAt: Date.parse("2026-11-30T14:00:00.000Z"), mergeQueue: true });
    expect(baseFactsOf({ headRevision: "a".repeat(40), checks: "none" })).toEqual({ checks: "none" });
  });
});

describe("a person's touch", () => {
  const TASK = "00000000-0000-4000-8000-0000000000a1";
  const seeded = async (extra: Record<string, unknown> = {}) => {
    const store = new MemoryDocumentStore();
    await store.transact([{ kind: "put", item: { ...recoveryRowKey(TASK), kind: "tracking", taskId: TASK, ...extra } }]);
    return store;
  };
  const humanAt = async (store: MemoryDocumentStore) => (await store.get(recoveryRowKey(TASK)))?.["humanAt"];
  const review = (over: Record<string, unknown> = {}) => ({ accountType: "person", state: "APPROVED" as const, submittedAt: new Date(NOW - 5 * DAY).toISOString(), ...over });

  it("is recorded, only grows, and ends the pause on any touch", async () => {
    const store = await seeded();
    await touchHumanActivity(store, TASK, NOW - 4 * DAY);
    expect(await humanAt(store)).toBe(NOW - 4 * DAY);
    await touchHumanActivity(store, TASK, NOW - 5 * DAY);
    expect(await humanAt(store), "an older touch never moves it back").toBe(NOW - 4 * DAY);
    expect(isIdle(await readHumanActivity(store, TASK, [], NOW), NOW)).toBe(true);
    await touchHumanActivity(store, TASK, NOW);
    expect(isIdle(await readHumanActivity(store, TASK, [], NOW + MIN), NOW + MIN)).toBe(false);
  });
  it("is never written for a task with no tracking row, and never fails the caller", async () => {
    const store = new MemoryDocumentStore();
    await touchHumanActivity(store, TASK, NOW);
    expect(await store.get(recoveryRowKey(TASK))).toBeUndefined();
    expect(await readHumanActivity(store, TASK, [], NOW)).toBeUndefined();
  });
  it("seeds a task seen for the first time, so nothing is paused the moment this ships", async () => {
    const store = await seeded();
    expect(await readHumanActivity(store, TASK, [], NOW)).toBe(NOW);
    expect(await humanAt(store)).toBe(NOW);
    expect(await readHumanActivity(store, TASK, [], NOW + 2 * DAY), "the clock started at the first sight").toBe(NOW);
  });
  it("does not call a task idle because its only review is old: the clock starts at the first sight", async () => {
    const store = await seeded();
    expect(await readHumanActivity(store, TASK, [review()], NOW)).toBe(NOW);
  });
  it("counts a person's review, never a bot's or a pending one, and takes the later of that and the record", async () => {
    const store = await seeded({ humanAt: NOW - 4 * DAY });
    expect(await readHumanActivity(store, TASK, [review({ accountType: "bot", submittedAt: new Date(NOW).toISOString() })], NOW)).toBe(NOW - 4 * DAY);
    expect(await readHumanActivity(store, TASK, [review({ state: "PENDING", submittedAt: new Date(NOW).toISOString() })], NOW)).toBe(NOW - 4 * DAY);
    expect(await readHumanActivity(store, TASK, [review({ submittedAt: new Date(NOW - 2 * DAY).toISOString() })], NOW)).toBe(NOW - 2 * DAY);
    expect(await humanAt(store)).toBe(NOW - 2 * DAY);
    expect(latestPersonReviewAt([review({ submittedAt: "not a time" })])).toBeUndefined();
  });
});

describe("how many updates run in a repository", () => {
  const REPO = "github:acme/payments";
  const taskA = "00000000-0000-4000-8000-0000000000a1";
  const taskB = "00000000-0000-4000-8000-0000000000b2";
  const taskC = "00000000-0000-4000-8000-0000000000c3";
  async function world(): Promise<MemoryDocumentStore> {
    const store = new MemoryDocumentStore();
    for (const task of [taskA, taskB, taskC]) await store.transact([{ kind: "put", item: { ...taskRecordKey(task), companyId: ORG, workflow: task === taskC ? {} : { branchSync: { reason: "behind" } } } }]);
    return store;
  }
  const start = (store: MemoryDocumentStore, taskId: string, now = NOW, repositoryKey = REPO, orgId: OrgId = ORG) =>
    store.transact([runningSyncItem({ orgId, repositoryKey, taskId, repositoryId: "payments", number: 7, now })]);
  const count = (store: MemoryDocumentStore, except: string, now = NOW, repositoryKey = REPO) => countRunningSyncs(store, { orgId: ORG, repositoryKey, exceptTaskId: except, now });

  it("counts other tasks whose merge marker is still on, not itself, not finished ones, not another repository or company", async () => {
    const store = await world();
    await start(store, taskA);
    await start(store, taskB);
    await start(store, taskC);
    expect(await count(store, taskA), "B runs; C has no marker any more").toBe(1);
    expect(await count(store, "00000000-0000-4000-8000-0000000000ff")).toBe(2);
    expect(await count(store, taskA, NOW, "github:acme/other")).toBe(0);
    expect(await countRunningSyncs(store, { orgId: "org_bbbbbbbbbbbbbbbbbbbb", repositoryKey: REPO, exceptTaskId: taskA, now: NOW })).toBe(0);
  });
  it("forgets a row older than its lease, so a crashed update frees its place", async () => {
    const store = await world();
    await start(store, taskB, NOW - 3 * 3_600_000);
    expect(await count(store, taskA)).toBe(0);
  });
  it("keeps the row in the pull request index's own record family (no new record type)", () => {
    expect(runningSyncItem({ orgId: ORG, repositoryKey: REPO, taskId: taskA, repositoryId: "payments", number: 7, now: NOW })).toMatchObject({ item: { entityType: "PR_HEAD", sk: `sync:${taskA}:7` } });
  });
});
