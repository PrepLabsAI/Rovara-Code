// ONE-PLAN 1210 speed lane (row 171): the standing of a task reads its merge tracking ONCE, however many of its facts need it. The failing checks, whether the pull requests are ready and what a grown change owes each used to read it again
// (three reads of the same partition for a task waiting on its merge, on every row of the task list). The facts themselves are unchanged: the standing tests (task-standing, tier-growth) pin what they say.
import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, mergeTrackingDecisionDigest, mergeTrackingKey } from "@agentx/contracts";
import { standingFactsOf } from "../../packages/broker/src/core/task-view/index.js";
import { NOW, TASK_ID, blockedReview, code, report, seed, taskOf } from "../support/task-actions-world.js";

const waitingForMerge = () => WorkflowSnapshotSchema.parse({
  ...blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), stage: "WAIT_FOR_MERGE", state: "WAITING", blockReason: undefined,
  pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN", candidateDigest: code.digest, headSha: "b".repeat(40) }],
});

const trackingItem = (orgId: string, overrides: Record<string, unknown> = {}) => {
  const fields = {
    orgId, taskId: TASK_ID, repositoryId: "demo", number: 7, headSha: "b".repeat(40), draft: false, state: "open" as const, baseBranch: "main", ci: "passing" as const, ciBasis: "all_checks" as const, checksEverSeen: true,
    failingChecks: [] as string[], review: "approved" as const, branch: "up_to_date" as const, headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-11-09", count: 0 }, ...overrides,
  };
  return { ...fields, version: 1, decisionDigest: mergeTrackingDecisionDigest(fields), observedAt: NOW };
};

describe("the standing's merge tracking read", () => {
  it("reads the task's merge tracking once for all the facts that need it, and the facts say what they said", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    await world.h.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK_ID, "demo", 7), entityType: "MERGE_TRACKING", ...trackingItem(world.h.deps.companyId) })) as never });
    const task = await taskOf(world.h);
    const reads: string[] = [];
    const store = world.h.deps.store;
    const query = store.query.bind(store);
    store.query = (async (...args: Parameters<typeof query>) => { reads.push(JSON.stringify(args[0])); return await query(...args); });
    const facts = await standingFactsOf(world.h.deps, task);
    expect(reads.filter((read) => read.includes("MERGE_TRACKING#"))).toHaveLength(1);
    expect(facts).toMatchObject({ failedChecks: false, pullRequestReady: true });
  });

  it("still sees a failing check and a pull request that is not ready, from that one read", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    await world.h.store.put({ item: JSON.parse(JSON.stringify({ ...mergeTrackingKey(TASK_ID, "demo", 7), entityType: "MERGE_TRACKING", ...trackingItem(world.h.deps.companyId, { ci: "failing", failingChecks: ["unit"] }) })) as never });
    expect(await standingFactsOf(world.h.deps, await taskOf(world.h))).toMatchObject({ failedChecks: true, pullRequestReady: false });
  });

  it("reads none for a task with no pull request", async () => {
    const world = await seed({ workflow: WorkflowSnapshotSchema.parse({ ...blockedReview(), stage: "IMPLEMENT", state: "RUNNING", blockReason: undefined, pullRequests: undefined }) });
    const task = await taskOf(world.h);
    const reads: string[] = [];
    const store = world.h.deps.store;
    const query = store.query.bind(store);
    store.query = (async (...args: Parameters<typeof query>) => { reads.push(JSON.stringify(args[0])); return await query(...args); });
    await standingFactsOf(world.h.deps, task);
    expect(reads.filter((read) => read.includes("MERGE_TRACKING#"))).toHaveLength(0);
  });
});
