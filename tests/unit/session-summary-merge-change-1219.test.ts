// Batch SW (BETA-PATCH-SWEEP-1219): the session summary is refreshed when a task's merge tracking or merge standing changes.
// Since Batch RR the summary ("Ready to merge", "Review needed", "Checking") reads the head's STORED merge standing and the tracking items, and a write of either changes no task record, so the change-triggered refresh never
// saw it and only the sweep's next visit (an hour behind on a company with 290 open sessions) showed it: "Checking" on the page's own session row while the card said "Review needed". A merge job's end that changed the
// tracking or the standing now refreshes that task's session (the one `onChanged` the merge job already calls for the notifier), once, in a pass of its own.
import { describe, expect, it, vi } from "vitest";
import { agentSessionKey, change, openAgentSessionKey } from "@agentx/contracts";
import { EMPTY_PROOF, type ProofRequirement, type ProofSummary } from "../../packages/contracts/src/index.js";
import { computeMergeStanding, summaryCheckKey, type MergeStandingFacts } from "../../packages/broker/src/core/merge/index.js";
import { createTaskFactsSource } from "../../packages/broker/src/core-host/app/facts.js";
import { markingStandingWrites } from "../../packages/broker/src/aws/core-job-services.js";
import * as trackingModule from "../../packages/broker/src/services/merge-tracking.js";
import { TASK_ID } from "../support/merge-world.js";

const requirement = (id: string, state: "proven" | "not_proven"): ProofRequirement => ({
  id, text: `Requirement ${id}`, status: state, state, evidence: state === "proven" ? [{ kind: "check", label: "unit test", link: "" }] : [], ...(state === "proven" ? { provenBy: "test" as const } : {}),
});
const proofOf = (requirements: ProofRequirement[]): ProofSummary => ({ ...EMPTY_PROOF, level: requirements.every((entry) => entry.status === "proven") ? "proven" : "not_proven", requirements, checks: [] });
const PARTLY = proofOf([requirement("1", "proven"), requirement("2", "not_proven")]);
const PROVEN = proofOf([requirement("1", "proven"), requirement("2", "proven")]);
const FACTS: Omit<MergeStandingFacts, "proof"> = { taskWaits: true, pullRequestsReady: true, growthOwed: false, noCi: false, judged: true, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed" };

async function setup(options: { notifier?: boolean } = {}) {
  const { host, ORG, SESSION } = await import("../support/service-host.js");
  const { createBrokerCoreServices } = await import("../../packages/broker/src/aws/core-job-services.js");
  const w = await host();
  w.clock.ms = Date.now();
  await w.world.seedTracking();
  const real = createTaskFactsSource(w.h.deps);
  const reads: string[] = [];
  /** Run once, right after the next read of the task's facts (a change that lands while a refresh is running). */
  const hooks: { afterRead?: (() => Promise<void>) | undefined } = {};
  const facts = { read: async (orgId: string, taskId: string) => {
    reads.push(taskId);
    const read = await real.read(orgId, taskId);
    const hook = hooks.afterRead; hooks.afterRead = undefined;
    await hook?.();
    return read;
  }, stamps: real.stamps!.bind(real) };
  const told: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const services = createBrokerCoreServices({
    companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, repository: w.world.host.repository, people: w.people, now: () => new Date(w.clock.ms),
    summary: { facts, cost: { costUsd: async () => 0 } }, ...(options.notifier === false ? {} : { notifier: { notify: async (taskId: string) => { told.push(taskId); return {}; } } }),
    log: (entry: Record<string, unknown>) => { logs.push(entry); },
  });
  // The session's summary as the sweep first writes it: the pull request is tracked and no standing is stored yet.
  await services["session-sweep"].pass({ budgetMs: 1000 });
  const spy = vi.spyOn(trackingModule, "createMergeTrackingService");
  const baseline = async () => (await w.h.store.get(agentSessionKey(ORG, SESSION, "META")))?.["summary"] as { step?: string; display?: { state?: string } } | undefined;
  const before = await baseline();
  /** One merge pass, as the deployed job runs it (it judges the head and stores its standing). The `onChanged` it gave the tracking service is kept. */
  const mergePass = async () => { await services["merge-tracking"].pass({ budgetMs: 1000 }); return spy.mock.calls.at(-1)![0].onChanged; };
  const summary = async () => (await w.h.store.get(agentSessionKey(ORG, SESSION, "META")))?.["summary"] as { step?: string; display?: { state?: string } } | undefined;
  /** What the merge job writes on a head it judged: the stored standing, on its own record (no task record changes). */
  // Every write of a standing moves its version, as the merge job's compare-and-set does (core/merge/summary-check.ts `putRecord`). `through`: the store it is written with (the merge job's marking store, or the plain one).
  const storeStanding = async (proof: ProofSummary, through: typeof w.h.store = w.h.store) => {
    const pr = w.world.prs[0]!;
    const standing = computeMergeStanding({ ...FACTS, proof: { kind: "summary", summary: proof } })!;
    const at = w.clock.ms;
    const key = summaryCheckKey(ORG, TASK_ID, pr.repositoryId, pr.number);
    const prior = (await w.h.store.get(key))?.["version"];
    await through.put({ item: {
      ...key, entityType: "ROVARA_CHECK", orgId: ORG, taskId: TASK_ID, repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head,
      firstSeenAtMs: at, standing: { ...standing, at }, checkOff: true, digest: "d", version: (typeof prior === "number" ? prior : 0) + 1,
    } as never });
  };
  return { w, services, mergePass, before, reads, told, logs, summary, storeStanding, hooks, ORG, SESSION };
}

describe("a merge job's end refreshes the task's session summary", () => {
  it("the merge job that stores the head's standing: the session's summary shows it in the same pass, with no sweep (Review before merging, not Checking)", async () => {
    const s = await setup();
    // Before the job: the sweep's summary, tracked and not judged yet.
    expect(s.before?.display?.state).toBe("checking");
    await s.mergePass();
    expect(await s.summary()).toMatchObject({ step: "Review before merging", display: { state: "needs_you" } });
  });

  it("a standing written after the last refresh shows in the summary within one call: Review before merging, then Ready to merge", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    expect(onChanged).toBeTypeOf("function");
    await s.storeStanding(PROVEN);
    s.reads.length = 0;
    await onChanged(TASK_ID);
    expect(s.reads).toEqual([TASK_ID]);
    expect(await s.summary()).toMatchObject({ step: "Ready to merge", display: { state: "ready_to_merge" } });
    await s.storeStanding(PARTLY);
    await onChanged(TASK_ID);
    expect(await s.summary()).toMatchObject({ step: "Review before merging", display: { state: "needs_you" } });
  });

  it("the one notifier is still told, once per call; a host without a notifier refreshes the summary too", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    s.told.length = 0;
    await onChanged(TASK_ID);
    expect(s.told).toEqual([TASK_ID]);
    const bare = await setup({ notifier: false });
    await bare.mergePass();
    expect((await bare.summary())?.display?.state).toBe("needs_you");
  });

  it("a task with no session is left alone and never fails the job", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    s.reads.length = 0;
    await expect(onChanged("22222222-2222-4222-8222-222222222222")).resolves.toBeUndefined();
    expect(s.reads).toEqual([]);
  });

  it("a refresh that fails is logged and never thrown (the job's end must not fail for it)", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    const get = vi.spyOn(s.w.h.store, "get").mockRejectedValue(new Error("down"));
    await expect(onChanged(TASK_ID)).resolves.toBeUndefined();
    get.mockRestore();
  });
});

describe("review SW-2296: the refresh marks the session active and never fails silently", () => {
  it("a merge change moves the session's open-list row to the active pace (activeAt now), so the sweep follows it every three minutes", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    const row = () => s.w.h.store.get(openAgentSessionKey(s.ORG, s.SESSION));
    // The task went quiet hours ago: its row is on an idle tier.
    await s.w.h.store.update({ key: openAgentSessionKey(s.ORG, s.SESSION), ops: [change.set("activeAt", new Date(s.w.clock.ms - 7 * 3_600_000).toISOString())] });
    s.w.clock.ms += 1_000;
    await onChanged(TASK_ID);
    expect((await row())?.["activeAt"]).toBe(new Date(s.w.clock.ms).toISOString());
  });

  it("a refresh that runs out of its pass's allowance is logged (the pass returns, it does not throw)", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    s.logs.length = 0;
    // The refresh's clock passes its 8 s allowance right after it reads the task: its next store call is refused.
    s.hooks.afterRead = async () => { s.w.clock.ms += 60_000; };
    await expect(onChanged(TASK_ID)).resolves.toBeUndefined();
    expect(s.logs).toContainEqual(expect.objectContaining({ event: "agent_session.merge_change_refresh_failed", taskId: TASK_ID, error: "budget" }));
  });
});

describe("review SW-2296: no stale Ready on the session row (zero false Ready)", () => {
  it("a demotion that lands after a refresh read the ready standing: the refresh's write is refused and it reads again (Review, never Ready)", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    expect((await s.summary())?.display?.state).toBe("needs_you");
    // The standing turns ready (no refresh followed yet), then a refresh reads it, and the standing is demoted before that refresh writes.
    await s.storeStanding(PROVEN);
    s.hooks.afterRead = async () => { await s.storeStanding(PARTLY); };
    s.reads.length = 0;
    await onChanged(TASK_ID);
    expect(s.reads).toHaveLength(2);
    expect(await s.summary()).toMatchObject({ step: "Review before merging", display: { state: "needs_you" } });
  });

  it("the merge job's store marks the session's open-list row when it writes a standing (mergeAt)", async () => {
    const s = await setup();
    await s.mergePass();
    expect(typeof (await s.w.h.store.get(openAgentSessionKey(s.ORG, s.SESSION)))?.["mergeAt"]).toBe("string");
  });

  it("a demotion no change-triggered refresh followed, on an idle row, after a refresh that read the ready standing and wrote nothing: the next sweep pass refreshes it (Review, not a stale Ready)", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    await s.storeStanding(PROVEN);
    await onChanged(TASK_ID);
    expect((await s.summary())?.display?.state).toBe("ready_to_merge");
    // The task went quiet hours ago: its row is on the 60 minute tier, and was just refreshed in full.
    await s.w.h.store.update({ key: openAgentSessionKey(s.ORG, s.SESSION), ops: [change.set("activeAt", new Date(s.w.clock.ms - 7 * 3_600_000).toISOString())] });
    // A refresh reads the ready standing; the merge job then demotes it (through its marking store) and tells no one (a job that ended past its slice); the refresh finds nothing to write, and ends 5 s later.
    const marking = markingStandingWrites(s.w.h.store, s.w.h.store, s.ORG, () => new Date(s.w.clock.ms));
    s.hooks.afterRead = async () => { s.w.clock.ms += 1_000; await s.storeStanding(PARTLY, marking); s.w.clock.ms += 5_000; };
    await onChanged(TASK_ID);
    expect((await s.summary())?.display?.state).toBe("ready_to_merge");
    s.w.clock.ms += 60_000;
    await s.services["session-sweep"].pass({ budgetMs: 1000 });
    expect(await s.summary()).toMatchObject({ step: "Review before merging", display: { state: "needs_you" } });
  });
});

describe("no refresh storm", () => {
  it("one change is one refresh; a burst of 40 changes at once is at most two (the one running, and one more after it that reads the records as they are then)", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    s.reads.length = 0;
    await onChanged(TASK_ID);
    expect(s.reads).toHaveLength(1);
    s.reads.length = 0;
    await s.storeStanding(PROVEN);
    await Promise.all(Array.from({ length: 40 }, () => onChanged(TASK_ID)));
    expect(s.reads.length).toBeGreaterThanOrEqual(1);
    expect(s.reads.length).toBeLessThanOrEqual(2);
    // The last change is covered: the summary shows the standing written before the burst.
    expect((await s.summary())?.display?.state).toBe("ready_to_merge");
    // Two changes one after the other (two jobs) are two refreshes, each of its own change.
    s.reads.length = 0;
    await onChanged(TASK_ID);
    await onChanged(TASK_ID);
    expect(s.reads).toHaveLength(2);
  });

  it("a change that lands while a refresh is running is not lost: one more refresh follows, and shows it", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    await s.storeStanding(PROVEN);
    // The refresh has read the task (it saw the ready standing) when the next standing is written and its change comes in.
    s.hooks.afterRead = async () => { await s.storeStanding(PARTLY); await onChanged(TASK_ID); };
    s.reads.length = 0;
    await onChanged(TASK_ID);
    // Three reads: the first refresh's write is refused (the standing it read was replaced, review SW-2296) and it reads again, then the one more refresh for the change that came while it ran.
    expect(s.reads).toHaveLength(3);
    expect(await s.summary()).toMatchObject({ step: "Review before merging", display: { state: "needs_you" } });
  });

  it("a merge job that changed nothing refreshes nothing: two more passes over the same task read no session facts", async () => {
    const s = await setup();
    await s.mergePass();
    s.reads.length = 0;
    await s.mergePass();
    await s.mergePass();
    expect(s.reads).toEqual([]);
  });

  it("changes of tasks with no session cost no read, however many at once", async () => {
    const s = await setup();
    const onChanged = (await s.mergePass())!;
    s.reads.length = 0;
    await Promise.all(Array.from({ length: 25 }, (_, n) => onChanged(`33333333-3333-4333-8333-${String(n).padStart(12, "0")}`)));
    expect(s.reads).toEqual([]);
  });
});
