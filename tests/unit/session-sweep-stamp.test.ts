// A session whose task changed is refreshed within one pass, whatever the number of open sessions, and a session whose task did not change costs the pass a share of two batch reads, not a refresh.
// The session sweep keeps the stamp of the task's own record on the session's open-list row (`core/sessions/sweep.ts`): the stamp is only ever a reason to SKIP, so a missing, failed or wrong stamp is a full refresh.
import { describe, expect, it } from "vitest";
import { OrgIdSchema, agentSessionKey, change, openAgentSessionKey, type DocumentKey } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { boundedCorePass, CORE_PASS_MAX_OPERATIONS } from "../../packages/broker/src/aws/core-job-pass.js";
import { CORE_JOBS } from "../../packages/broker/src/core-host/jobs.js";
import {
  SESSION_FULL_REFRESH_MS, TASK_STAMP_ABSENT, createTaskSessionItems, developerIdOf, projectChanges, refreshSessionSummary, sessionTargetsOf, sweepOpenSessions, taskSessionId,
  type SweepResult, type SummaryDependencies, type TaskFactsSource,
} from "../../packages/broker/src/core/sessions/index.js";
import { createTaskFactsSource, taskSourceStamp } from "../../packages/broker/src/core-host/app/facts.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";

const ORG = OrgIdSchema.parse(TEST_COMPANY);
const OTHER = OrgIdSchema.parse("org_bbbbbbbbbbbbbbbbbbbb");
const OWNER = testOwnerPrincipal();
const OWNER_ID = developerIdOf(OWNER);
const T0 = "2026-11-09T10:00:00.000Z";
const taskOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sessionOf = (n: number) => taskSessionId(taskOf(n));
const openKey = (n: number, orgId = ORG): DocumentKey => openAgentSessionKey(orgId, sessionOf(n));

/** A task row as the task flow keeps it, in a workflow stage that waits for its owner. */
const taskRow = (n: number, orgId: string = ORG) => ({
  pk: `DEVTASK#${taskOf(n)}`, sk: "META", entityType: "DEVELOPER_TASK", taskId: taskOf(n), developerId: OWNER_ID, provider: "owner", companyId: orgId, project: "web", sessionId: sessionOf(n), title: `Task ${n}`,
  createdAt: T0, updatedAt: T0, workflow: { stage: "PLAN_REVIEW", state: "WAITING", revision: 3, definitionVersion: "1.1.0", path: "FULL" },
});

/** What the store was asked: a deployed pass counts each call as one operation, and each document it returns as one item. */
interface Counts { operations: number; byKind: Record<string, number>; items: number }
function counting(store: MemoryDocumentStore): { store: MemoryDocumentStore; counts: Counts } {
  const counts: Counts = { operations: 0, byKind: {}, items: 0 };
  const proxy = new Proxy(store, { get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver) as unknown;
    if (typeof value !== "function") return value;
    return async (...args: unknown[]) => {
      counts.operations += 1;
      counts.byKind[String(property)] = (counts.byKind[String(property)] ?? 0) + 1;
      const result: unknown = await Reflect.apply(value, target, args);
      counts.items += Array.isArray(result) ? result.length : result !== null && typeof result === "object" && Array.isArray((result as { items?: unknown }).items) ? (result as { items: unknown[] }).items.length : result === undefined ? 0 : 1;
      return result;
    };
  } });
  return { store: proxy, counts };
}

type Pass = SweepResult & Record<string, unknown>;
interface WorldOptions { facts?: (inner: TaskFactsSource, limited: MemoryDocumentStore) => TaskFactsSource; afterRefresh?: SummaryDependencies["afterRefresh"]; stamps?: boolean; wrap?: (store: MemoryDocumentStore) => MemoryDocumentStore }

async function world(count: number, options: { orgOf?: (n: number) => string } = {}) {
  const store = new MemoryDocumentStore();
  const clock = { ms: Date.parse("2026-11-09T10:05:00.000Z") };
  for (let n = 0; n < count; n++) {
    const orgId = options.orgOf?.(n) ?? ORG;
    await store.put({ item: taskRow(n, orgId) });
    await store.transact(createTaskSessionItems({
      orgId, sessionId: sessionOf(n), taskId: taskOf(n), project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: `Task ${n}`, owner: OWNER,
      origin: "app", payer: { kind: "member", developerId: OWNER_ID } as never, now: T0,
    }));
  }
  const reads: string[] = [];
  const after: string[] = [];
  const counted = counting(store);
  const w = {
    store, clock, reads, after, counts: counted.counts,
    deps(over: MemoryDocumentStore, opts: WorldOptions = {}): SummaryDependencies {
      const real = createTaskFactsSource({ store: over, companyId: ORG });
      const inner: TaskFactsSource = { read: async (orgId, taskId) => { reads.push(taskId); return real.read(orgId, taskId); }, ...(opts.stamps === false ? {} : { stamps: real.stamps!.bind(real) }) };
      return { store: over, facts: opts.facts?.(inner, over) ?? inner, cost: { costUsd: async () => 0 }, now: () => new Date(clock.ms), log: () => undefined, afterRefresh: opts.afterRefresh ?? (async (_orgId, sessionId) => { after.push(sessionId); }) };
    },
    /** Moves a task the way the task flow does: a new workflow revision, `updatedAt`, and the stage when given. */
    async move(n: number, workflow: Record<string, string> = {}) {
      const row = await store.get(taskKey(taskOf(n)));
      const revision = Number((row?.["workflow"] as { revision: number }).revision) + 1;
      clock.ms += 1000;
      await store.update({ key: taskKey(taskOf(n)), ops: [change.set(["workflow", "revision"], revision), change.set(["updatedAt"], new Date(clock.ms).toISOString()), ...Object.entries(workflow).map(([key, value]) => change.set(["workflow", key], value))] });
    },
    /** One pass as the deployed job runs it: the bounded store, the sweep with its allowance's `hasRoom`. */
    async pass(opts: WorldOptions & { maxItems?: number } = {}): Promise<Pass> {
      const bounded = boundedCorePass(opts.wrap?.(counted.store) ?? counted.store, () => Date.now(), async (limited, deadlineMs, hasRoom) => ({
        ...await sweepOpenSessions(w.deps(limited as MemoryDocumentStore, opts), { companyId: ORG, hasRoom, maxItems: opts.maxItems ?? 400, budgetMs: Math.max(0, deadlineMs - Date.now()) }) }));
      return await bounded.pass({ budgetMs: 10_000 }) as Pass;
    },
    /** Passes until one refreshes nothing: every session has its stamp. */
    async settle(opts: WorldOptions & { maxItems?: number } = {}): Promise<number> {
      for (let passes = 1; passes <= 40; passes++) { if ((await w.pass(opts)).visited === 0) return passes; }
      throw new Error("the sweep did not settle");
    },
    open: async (n: number, orgId = ORG): Promise<Record<string, unknown>> => (await store.get(openKey(n, orgId))) ?? {},
    reset() { reads.length = 0; after.length = 0; counted.counts.operations = 0; counted.counts.items = 0; counted.counts.byKind = {}; },
    summaryOf: async (n: number) => (await store.get(agentSessionKey(ORG, sessionOf(n), "META")))?.["summary"] as { status: string },
  };
  return w;
}

describe("a changed session is refreshed in the next pass; an unchanged one costs no refresh", () => {
  it("with 300 sessions, the one whose task changed is refreshed in the next pass and no other is", async () => {
    const w = await world(300);
    await w.settle();
    expect((await w.summaryOf(250)).status).toBe("needs_person");
    w.reset();
    await w.move(250, { stage: "IMPLEMENT", state: "RUNNING" });
    const result = await w.pass();
    expect(w.reads).toEqual([taskOf(250)]);
    expect(w.after).toEqual([sessionOf(250)]);
    expect(result).toMatchObject({ visited: 1, updated: 1, skipped: 299, failed: 0, complete: true });
    // The web status moved in that one pass (the workflow runs now; nothing says a run started yet, so "starting").
    expect((await w.summaryOf(250)).status).toBe("starting");
    // And its stamp is current again: the next pass skips it.
    w.reset();
    expect(await w.pass()).toMatchObject({ visited: 0, skipped: 300 });
    expect(w.reads).toEqual([]);
  });

  it("a changed session at any list position is refreshed in the next pass (first, middle, last)", async () => {
    const w = await world(300);
    await w.settle();
    for (const n of [0, 149, 299]) {
      w.reset();
      await w.move(n, { state: "RUNNING" });
      expect(await w.pass()).toMatchObject({ visited: 1, skipped: 299 });
      expect(w.reads).toEqual([taskOf(n)]);
    }
  });

  it("a session that is new is refreshed at once: its list row has no stamp yet", async () => {
    const w = await world(50);
    await w.settle();
    w.reset();
    await w.store.put({ item: taskRow(900) });
    await w.store.transact(createTaskSessionItems({ orgId: ORG, sessionId: sessionOf(900), taskId: taskOf(900), project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "New", owner: OWNER, origin: "app", payer: { kind: "member", developerId: OWNER_ID } as never, now: T0 }));
    expect(await w.pass()).toMatchObject({ visited: 1, skipped: 50 });
    expect(w.reads).toEqual([taskOf(900)]);
    expect((await w.summaryOf(900)).status).toBe("needs_person");
  });

  it("unchanged sessions do no facts read, no session read and no after-refresh work: a pass is the list and one batch read of the task records per hundred", async () => {
    const w = await world(300);
    await w.settle();
    w.reset();
    const result = await w.pass();
    expect(w.reads).toEqual([]);
    expect(w.after).toEqual([]);
    expect(result).toMatchObject({ visited: 0, updated: 0, skipped: 300, due: 0, failed: 0, complete: true });
    // 3 list pages + 3 batch reads (and the end of the list): never a read of a session, a task or the cost.
    expect(w.counts.byKind).toEqual({ query: 3, getMany: 3 });
    expect(w.counts.operations).toBeLessThanOrEqual(7);
    expect(w.counts.operations / 300).toBeLessThan(0.03);
  });

  it("one pass over unchanged sessions leaves the open-list rows as they were (a skip writes nothing)", async () => {
    const w = await world(20);
    await w.settle();
    const before = await Promise.all(Array.from({ length: 20 }, (_, n) => w.open(n)));
    w.reset();
    await w.pass();
    expect(w.counts.byKind["update"]).toBeUndefined();
    expect(w.counts.byKind["transact"]).toBeUndefined();
    expect(await Promise.all(Array.from({ length: 20 }, (_, n) => w.open(n)))).toEqual(before);
  });

  it("the stamp, the task and the time of the full refresh are on the open-list row", async () => {
    const w = await world(1);
    await w.settle();
    const row = await w.open(0);
    expect(row).toMatchObject({ orgId: ORG, sessionId: sessionOf(0), taskId: taskOf(0), stamp: taskSourceStamp((await w.store.get(taskKey(taskOf(0)))) as unknown as TaskRecord), fullAt: new Date(w.clock.ms).toISOString() });
  });

  it("more open sessions than one pass looks at: the probe window moves on each minute, so a changed session is refreshed within ceil(N / scan cap) passes, none left out", async () => {
    const w = await world(450);
    await w.settle({ maxItems: 300 });
    w.reset();
    // One at each end of the list: whatever window the first minute probes, one of them is outside it.
    const bySk = [...Array(450).keys()].sort((a, b) => openKey(a).sk.localeCompare(openKey(b).sk));
    const ends = [bySk[0]!, bySk[449]!];
    for (const n of ends) await w.move(n, { state: "RUNNING" });
    let passes = 0;
    while (!ends.every((n) => w.reads.includes(taskOf(n))) && passes < 6) { await w.pass({ maxItems: 300 }); passes += 1; w.clock.ms += 60_000; }
    expect(passes).toBeLessThanOrEqual(2);
    for (const n of ends) expect(w.reads.filter((id) => id === taskOf(n))).toHaveLength(1);
    // Nothing else was read in full while it did.
    expect(new Set(w.reads)).toEqual(new Set(ends.map(taskOf)));
  });

  it("compared with a source that keeps no stamps (before), one settled pass of 300 sessions reads every session, not none", async () => {
    const before = await world(300);
    for (let pass = 0; pass < 3; pass++) await before.pass({ stamps: false });
    before.reset();
    const result = await before.pass({ stamps: false });
    // Without stamps nothing is skipped: the pass refreshes as many sessions as its allowance holds, as the sweep did before.
    expect(result.skipped).toBe(0);
    expect(before.reads.length).toBeGreaterThan(20);
    expect(before.counts.operations).toBeGreaterThan(300);
    expect(before.reads.length).toBeLessThan(80);
  });
});

describe("what is due is refreshed after what changed", () => {
  it("a session past the age limit is refreshed although its task did not change (the cost, a steer to settle and a run's events are not in the stamp)", async () => {
    const w = await world(30);
    await w.settle();
    w.reset();
    w.clock.ms += SESSION_FULL_REFRESH_MS - 1000;
    expect(await w.pass()).toMatchObject({ visited: 0, skipped: 30 });
    w.clock.ms += 2000;
    const result = await w.pass();
    expect(result).toMatchObject({ visited: 30, skipped: 0, failed: 0 });
    expect(new Set(w.reads).size).toBe(30);
    expect(w.after).toHaveLength(30);
  });

  it("with every session due and one changed at the end of the list, the changed one is refreshed first and in the same pass", async () => {
    const w = await world(300);
    await w.settle();
    w.clock.ms += SESSION_FULL_REFRESH_MS + 1000;
    await w.move(299, { state: "RUNNING" });
    w.reset();
    const result = await w.pass();
    expect(w.reads[0]).toBe(taskOf(299));
    // The rest of the pass's allowance went to the due ones, oldest first.
    expect(w.reads.length).toBeGreaterThan(10);
    expect(result.due).toBeGreaterThan(200);
    expect(result.skipped).toBe(0);
  });

  it("the due sessions are all refreshed within a few passes, the oldest first, none starved", async () => {
    const w = await world(120);
    await w.settle();
    w.clock.ms += SESSION_FULL_REFRESH_MS + 1000;
    w.reset();
    const order: string[] = [];
    let passes = 0;
    while (new Set(w.reads).size < 120 && passes < 12) { await w.pass(); passes += 1; for (const id of w.reads) if (!order.includes(id)) order.push(id); }
    expect(new Set(w.reads).size).toBe(120);
    expect(passes).toBeGreaterThan(1);
    expect(passes).toBeLessThanOrEqual(8);
    // No session was refreshed twice before every one had been once.
    expect(w.reads.length).toBe(120);
  });

  it("a pass with no room left for a probe makes none and leaves every session for the next pass, so no session is lost", async () => {
    const w = await world(30);
    await w.settle();
    w.reset();
    const probes: number[] = [];
    const deps = w.deps(w.store, { facts: (inner) => ({ ...inner, stamps: async (orgId, taskIds) => { probes.push(taskIds.length); return inner.stamps!(orgId, taskIds); } }) });
    const result = await sweepOpenSessions(deps, { companyId: ORG, hasRoom: () => false });
    expect(probes).toEqual([]);
    expect(result).toMatchObject({ visited: 0, skipped: 0, deferred: 30, complete: false });
    // With room again the next pass probes and skips all 30.
    expect(await sweepOpenSessions(deps, { companyId: ORG, hasRoom: () => true })).toMatchObject({ visited: 0, skipped: 30, deferred: 0, complete: true });
    expect(probes).toEqual([30]);
  });

  it("a due session that runs the pass out is put behind the others and the sweep does not wedge on it, with or without a changed session in front of it each pass", async () => {
    for (const churn of [false, true]) {
      const w = await world(8);
      await w.settle();
      w.clock.ms += SESSION_FULL_REFRESH_MS + 1000;
      w.reset();
      const poison = 3;
      const heavy: WorldOptions = { facts: (inner, limited) => ({ ...inner, read: async (orgId, taskId) => {
        if (taskId === taskOf(poison)) for (let i = 0; i < CORE_PASS_MAX_OPERATIONS; i++) await limited.get({ pk: `DEVTASK#${taskId}`, sk: "META" });
        return inner.read(orgId, taskId);
      } }) };
      const passes: number[] = [];
      for (let pass = 0; pass < 5; pass++) { if (churn) await w.move(0, { state: pass % 2 === 0 ? "RUNNING" : "WAITING" }); passes.push((await w.pass(heavy)).failed); }
      const read = new Set(w.reads);
      for (let n = 0; n < 8; n++) if (n !== poison) expect(read.has(taskOf(n)), `task ${String(n)} churn ${String(churn)}`).toBe(true);
      // Without a changed session in front of it, the poisoned one is the first refresh of its pass and counts as failed (too large); with one, it is only put behind the others.
      expect(churn || passes.some((failed) => failed > 0)).toBe(true);
    }
  });
});

describe("a missed or failed stamp is a full refresh, never a skip", () => {
  it("a session whose open-list row has no stamp (it is older than the stamp, or its refresh did not finish) is refreshed, and only that one", async () => {
    const w = await world(40);
    await w.settle();
    await w.store.update({ key: openKey(7), ops: [change.remove("stamp")] });
    await w.store.update({ key: openKey(8), ops: [change.remove("fullAt")] });
    await w.store.update({ key: openKey(9), ops: [change.remove("taskId")] });
    w.reset();
    expect(await w.pass()).toMatchObject({ visited: 3, skipped: 37 });
    expect(new Set(w.reads)).toEqual(new Set([taskOf(7), taskOf(8), taskOf(9)]));
    // The refresh put them right: the next pass skips them.
    w.reset();
    expect(await w.pass()).toMatchObject({ visited: 0, skipped: 40 });
  });

  it("a legacy open-list row (no task, no stamp, no time) is refreshed once and given them", async () => {
    const w = await world(0);
    await w.store.put({ item: taskRow(5) });
    await w.store.transact(createTaskSessionItems({ orgId: ORG, sessionId: sessionOf(5), taskId: taskOf(5), project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Old", owner: OWNER, origin: "app", payer: { kind: "member", developerId: OWNER_ID } as never, now: T0 }));
    await w.store.put({ item: { pk: "OPEN_AGENT_SESSIONS", sk: `${ORG}#${sessionOf(5)}`, entityType: "OPEN_AGENT_SESSION", orgId: ORG, sessionId: sessionOf(5) } });
    expect(await w.pass()).toMatchObject({ visited: 1 });
    expect(await w.open(5)).toMatchObject({ taskId: taskOf(5), stamp: expect.any(String) as string, fullAt: expect.any(String) as string });
    w.reset();
    expect(await w.pass()).toMatchObject({ visited: 0, skipped: 1 });
  });

  it("a probe that fails refreshes every session of its page in full (and says so), and a probe that answers wrongly does the same", async () => {
    for (const probe of ["throws", "short", "empty-answer", "none"] as const) {
      const w = await world(25);
      await w.settle();
      w.reset();
      const facts: WorldOptions["facts"] = (inner) => ({ read: (orgId, taskId) => inner.read(orgId, taskId), ...(probe === "none" ? {} : { stamps: async (orgId: string, taskIds: readonly string[]) => {
        if (probe === "throws") throw new Error("the batch read failed");
        if (probe === "short") return (await inner.stamps!(orgId, taskIds)).slice(1);
        return taskIds.map(() => undefined);
      } }) });
      const result = await w.pass({ facts });
      expect(result.skipped, probe).toBe(0);
      expect(result.visited, probe).toBeGreaterThanOrEqual(20);
      expect(result.failed, probe).toBe(0);
    }
  });

  it("one session whose stamp the probe cannot give is refreshed alone; the others are still skipped", async () => {
    const w = await world(25);
    await w.settle();
    w.reset();
    const facts: WorldOptions["facts"] = (inner) => ({ ...inner, stamps: async (orgId, taskIds) => (await inner.stamps!(orgId, taskIds)).map((stamp, index) => (taskIds[index] === taskOf(4) ? undefined : stamp)) });
    expect(await w.pass({ facts })).toMatchObject({ visited: 1, skipped: 24 });
    expect(w.reads).toEqual([taskOf(4)]);
  });

  it("a fact source with no stamps (an older host) is never skipped, as before", async () => {
    const w = await world(12);
    await w.pass({ stamps: false });
    for (let pass = 0; pass < 2; pass++) {
      w.reset();
      expect(await w.pass({ stamps: false })).toMatchObject({ visited: 12, skipped: 0 });
      expect(w.reads).toHaveLength(12);
    }
  });

  it("a stamp that could not be written leaves the session without one, so the next pass refreshes it again", async () => {
    const w = await world(10);
    const failing = (store: MemoryDocumentStore): MemoryDocumentStore => new Proxy(store, { get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (property !== "update" || typeof value !== "function") return value;
      return async (request: { key: DocumentKey }) => { if (request.key.pk === "OPEN_AGENT_SESSIONS") throw new Error("the stamp write failed"); return Reflect.apply(value, target, [request]) as unknown; };
    } });
    const first = await w.pass({ wrap: failing });
    // The refreshes themselves went through: the summaries are written; only the stamps are not.
    expect(first.failed).toBe(0);
    expect((await w.summaryOf(1)).status).toBe("needs_person");
    expect(await w.open(1)).not.toHaveProperty("stamp");
    w.reset();
    expect(await w.pass()).toMatchObject({ visited: 10, skipped: 0 });
    w.reset();
    expect(await w.pass()).toMatchObject({ visited: 0, skipped: 10 });
  });

  it("a refresh whose after-refresh work failed (a thread notice that could not be sent) keeps no stamp, so it is tried again at the next pass", async () => {
    const w = await world(6);
    let broken = true;
    const afterRefresh: SummaryDependencies["afterRefresh"] = async (_orgId, sessionId) => { w.after.push(sessionId); if (broken && sessionId === sessionOf(2)) throw new Error("the thread could not be told"); };
    await w.settle({ afterRefresh }).catch(() => undefined);
    w.reset();
    expect(await w.pass({ afterRefresh })).toMatchObject({ visited: 1, skipped: 5 });
    expect(w.after).toEqual([sessionOf(2)]);
    broken = false;
    w.reset();
    expect(await w.pass({ afterRefresh })).toMatchObject({ visited: 1, skipped: 5 });
    w.reset();
    expect(await w.pass({ afterRefresh })).toMatchObject({ visited: 0, skipped: 6 });
  });

  it("a refresh that lost its race both times wrote nothing, so it keeps no stamp", async () => {
    const w = await world(1);
    const losing = (store: MemoryDocumentStore): MemoryDocumentStore => new Proxy(store, { get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      return property === "transact" ? async () => ({ applied: false, reason: "condition_failed", failed: [0] }) : value;
    } });
    await w.pass({ wrap: losing });
    expect(await w.open(0)).not.toHaveProperty("stamp");
    expect((await w.summaryOf(0)).status).toBe("starting");
  });

  it("a refresh that other code runs (the projector, a close) does not keep the stamp: only the sweep's own after-refresh work makes a session skippable", async () => {
    const w = await world(3);
    await refreshSessionSummary(w.deps(w.store), ORG, sessionOf(1));
    expect(await w.open(1)).not.toHaveProperty("stamp");
    expect((await w.summaryOf(1)).status).toBe("needs_person");
    w.reset();
    // The sweep still refreshes it (its thread notice has not been written by anyone).
    expect(await w.pass()).toMatchObject({ visited: 3 });
    expect(w.after).toContain(sessionOf(1));
  });

  it("a session that ends in the refresh leaves the list for good: the stamp write does not bring its row back", async () => {
    const w = await world(3);
    await w.settle();
    await w.move(1, { stage: "MERGED", state: "DONE" });
    expect(await w.pass()).toMatchObject({ visited: 1, skipped: 2 });
    expect(await w.store.get(openKey(1))).toBeUndefined();
    expect((await w.summaryOf(1)).status).toBe("succeeded");
    w.reset();
    expect(await w.pass()).toMatchObject({ visited: 0, skipped: 2 });
    expect(await w.store.get(openKey(1))).toBeUndefined();
  });

  it("a task that is not there reads `absent`, once; when the task appears the session is refreshed", async () => {
    const w = await world(3);
    await w.store.delete({ key: taskKey(taskOf(1)) });
    await w.settle();
    expect((await w.open(1))["stamp"]).toBe(TASK_STAMP_ABSENT);
    w.reset();
    expect(await w.pass()).toMatchObject({ visited: 0, skipped: 3 });
    await w.store.put({ item: taskRow(1) });
    w.reset();
    expect(await w.pass()).toMatchObject({ visited: 1, skipped: 2 });
    expect(w.reads).toEqual([taskOf(1)]);
    expect((await w.open(1))["stamp"]).not.toBe(TASK_STAMP_ABSENT);
  });
});

describe("each company's sessions stay its own", () => {
  it("a pass for one company never probes, reads, refreshes or stamps another company's sessions", async () => {
    const w = await world(20, { orgOf: (n) => (n % 2 === 0 ? ORG : OTHER) });
    const asked: string[] = [];
    const facts: WorldOptions["facts"] = (inner) => ({ ...inner, stamps: async (orgId, taskIds) => { asked.push(orgId); return inner.stamps!(orgId, taskIds); } });
    await w.settle({ facts });
    w.reset();
    expect(await w.pass({ facts })).toMatchObject({ visited: 0, skipped: 10 });
    expect(new Set(asked)).toEqual(new Set([ORG]));
    for (let n = 1; n < 20; n += 2) expect(await w.open(n, OTHER)).not.toHaveProperty("stamp");
    expect(w.reads.every((id) => Number(id.slice(-12)) % 2 === 0)).toBe(true);
  });

  it("a store that returns another company's list rows is not asked about them either", async () => {
    const w = await world(4);
    const foreign = { pk: "OPEN_AGENT_SESSIONS", sk: `${OTHER}#session`, orgId: OTHER, sessionId: "session", taskId: taskOf(2), stamp: "x", fullAt: new Date(w.clock.ms).toISOString() };
    const asked: string[] = [];
    const store = new Proxy(w.store, { get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (property === "query") return async (request: unknown) => { const page = await (value as (r: unknown) => Promise<{ items: unknown[] }>).call(target, request); return { ...page, items: [...page.items, foreign] }; };
      return value;
    } });
    const deps = w.deps(store, { facts: (inner) => ({ ...inner, stamps: async (orgId, taskIds) => { asked.push(orgId); return inner.stamps!(orgId, taskIds); } }) });
    expect(await sweepOpenSessions(deps, { companyId: ORG })).toMatchObject({ visited: 4, skipped: 0 });
    expect(asked.filter((orgId) => orgId !== ORG)).toEqual([]);
    expect(w.reads).not.toContain("session");
  });

  it("the batch read of the task records answers `absent` for another company's task and for a task read as another company's, so neither is ever skipped on a stamp", async () => {
    const w = await world(2);
    await w.store.put({ item: taskRow(1, OTHER) });
    const source = createTaskFactsSource({ store: w.store, companyId: ORG });
    expect(await source.stamps!(ORG, [taskOf(0), taskOf(1), taskOf(77)])).toEqual([expect.not.stringMatching(/^absent$/u), TASK_STAMP_ABSENT, TASK_STAMP_ABSENT]);
    expect(await source.stamps!(OTHER, [taskOf(0)])).toEqual([TASK_STAMP_ABSENT]);
  });
});

describe("the stamp of a task's record", () => {
  const base = taskRow(0) as unknown as TaskRecord;
  it("is the same for the same record and moves with each field the task flow moves", () => {
    expect(taskSourceStamp(base)).toBe(taskSourceStamp({ ...base }));
    const moved: Record<string, TaskRecord> = {
      updatedAt: { ...base, updatedAt: "2026-11-09T10:00:01.000Z" },
      revision: { ...base, workflow: { ...base.workflow!, revision: 4 } },
      stage: { ...base, workflow: { ...base.workflow!, stage: "IMPLEMENT" } },
      state: { ...base, workflow: { ...base.workflow!, state: "RUNNING" } },
      closedAt: { ...base, closedAt: T0 },
      closeOperationId: { ...base, closeOperationId: "op-1" },
      personStop: { ...base, personStop: { at: T0 } },
      placeWaiting: { ...base, placeWaiting: { at: T0, operationId: "op-1" } },
      placeParkedAt: { ...base, placeParkedAt: T0 },
      spentUpdatedAt: { ...base, spentUpdatedAt: T0 },
    };
    for (const [field, record] of Object.entries(moved)) expect(taskSourceStamp(record), field).not.toBe(taskSourceStamp(base));
    expect(new Set(Object.values(moved).map(taskSourceStamp)).size).toBe(Object.keys(moved).length);
  });

  it("a person's stop (which does not touch `updatedAt`) and a close in progress move it, so a session is refreshed for them", async () => {
    const w = await world(5);
    await w.settle();
    w.reset();
    await w.store.update({ key: taskKey(taskOf(2)), ops: [change.set(["personStop"], { at: "2026-11-09T10:06:00.000Z", revision: 3 })] });
    await w.store.update({ key: taskKey(taskOf(3)), ops: [change.set(["closeOperationId"], "op-close")] });
    expect(await w.pass()).toMatchObject({ visited: 2, skipped: 3 });
    expect(new Set(w.reads)).toEqual(new Set([taskOf(2), taskOf(3)]));
  });
});

describe("the deployed job", () => {
  it("runs every minute, so a changed session waits one pass, not five", () => {
    expect(CORE_JOBS.find((job) => job.name === "session-sweep")?.trigger).toEqual({ kind: "schedule", rate: "rate(1 minute)" });
  });

  it("the company session pass looks at SESSION_PASS_SCAN_MAX sessions (its window moves on each minute): 350 sessions with a current stamp are skipped, that many of them in one pass, and nothing is read of them", async () => {
    const { host, ORG: HOST_ORG } = await import("../support/service-host.js");
    const { createBrokerCoreServices, SESSION_PASS_SCAN_MAX } = await import("../../packages/broker/src/aws/core-job-services.js");
    const w = await host();
    const at = new Date(w.clock.ms).toISOString();
    for (let n = 0; n < 350; n++) await w.h.store.put({ item: { pk: "OPEN_AGENT_SESSIONS", sk: `${HOST_ORG}#bulk-${String(n).padStart(3, "0")}`, orgId: HOST_ORG, sessionId: `ses_${String(n).padStart(20, "0")}`, taskId: taskOf(n), stamp: TASK_STAMP_ABSENT, fullAt: at } });
    const reads: string[] = [];
    const real = createTaskFactsSource({ store: w.h.store, companyId: HOST_ORG });
    const facts: TaskFactsSource = { read: async (orgId, taskId) => { reads.push(taskId); return real.read(orgId, taskId); }, stamps: real.stamps!.bind(real) };
    const services = createBrokerCoreServices({ companyId: HOST_ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts, cost: w.sessions.deps.cost }, now: () => new Date(w.clock.ms) });
    const result = await services["session-sweep"].pass({ budgetMs: 10_000 }) as Pass;
    expect(result.skipped).toBeGreaterThanOrEqual(SESSION_PASS_SCAN_MAX - 1);
    expect(result.skipped).toBeLessThanOrEqual(SESSION_PASS_SCAN_MAX);
    expect(result.visited).toBeLessThanOrEqual(1);
    expect(reads.length).toBeLessThanOrEqual(1);
    // The pass went on at the one left of the list (the session of the world, with no stamp yet) and refreshed it; after that a pass has nothing to refresh.
    const second = await services["session-sweep"].pass({ budgetMs: 10_000 }) as Pass;
    expect(result.visited + second.visited).toBe(1);
    const third = await services["session-sweep"].pass({ budgetMs: 10_000 }) as Pass;
    expect(third.visited).toBe(0);
  });
});

describe("the deployed probe window leaves the pass room to refresh (beta 2026-12-13: 127 open sessions, one or two refreshed a minute, about 70 minutes between refreshes)", () => {
  it("with 127 sessions whose task records are beta's size (about 40 KB) and all due, a pass at SESSION_PASS_SCAN_MAX refreshes several; at the old 300 it refreshed one or two", async () => {
    const { SESSION_PASS_SCAN_MAX } = await import("../../packages/broker/src/aws/core-job-services.js");
    const w = await world(127);
    for (let n = 0; n < 127; n++) await w.store.update({ key: taskKey(taskOf(n)), ops: [change.set(["padding"], "x".repeat(40_000))] });
    await w.settle({ maxItems: 400 });
    // Every session's last full refresh is older than the age limit: all are due.
    w.clock.ms += SESSION_FULL_REFRESH_MS + 1_000;
    const old = await w.pass({ maxItems: 300 });
    expect(old.visited).toBeLessThanOrEqual(2);
    const now = await w.pass({ maxItems: SESSION_PASS_SCAN_MAX });
    expect(now.visited).toBeGreaterThanOrEqual(5);
  });
});

// Beta 2026-12-14: 178 open sessions, nearly all old test work, every one "due" every three minutes. A pass refreshed 8 and a cycle took 25 minutes, so the few sessions with something new waited 30 to 63 minutes.
describe("idle sessions are looked at less often, and a change of a task's tracking item refreshes its session at once", () => {
  const IDLE = 31 * 60_000;
  it("a session that has been idle for half an hour is not probed until 15 minutes after its last full refresh, and one idle for six hours until an hour after", async () => {
    const w = await world(300);
    await w.settle();
    w.clock.ms += IDLE;
    // Active at the first refresh, idle now: a full refresh is due (its last one is 31 minutes old), as before.
    await w.settle();
    w.reset();
    w.clock.ms += 5 * 60_000;
    const resting = await w.pass();
    // Nothing is read: no probe of a task's record, no refresh. The pass is the list alone.
    expect(resting).toMatchObject({ visited: 0, skipped: 300, due: 0, failed: 0, complete: true });
    expect(w.counts.byKind["getMany"]).toBeUndefined();
    expect(w.reads).toEqual([]);
    w.clock.ms += 11 * 60_000;
    const back = await w.pass();
    expect(back.visited).toBeGreaterThan(0);
    // Six hours idle: an hour between full refreshes.
    await w.settle();
    w.clock.ms += 6 * 3_600_000;
    await w.settle();
    w.reset();
    w.clock.ms += 30 * 60_000;
    expect(await w.pass()).toMatchObject({ visited: 0, skipped: 300 });
    expect(w.counts.byKind["getMany"]).toBeUndefined();
    w.clock.ms += 31 * 60_000;
    expect((await w.pass()).visited).toBeGreaterThan(0);
  });

  it("an active session keeps the three-minute pace: a session whose task changed is active again and is refreshed at once, whatever the others are doing", async () => {
    const w = await world(100);
    await w.settle();
    w.clock.ms += 8 * 3_600_000;
    await w.settle();
    w.reset();
    await w.move(7, { stage: "IMPLEMENT", state: "RUNNING" });
    // The change is found by the sweep's probe as soon as that session's rest is over; the change feed reaches it at once (below). Its row is active again after the refresh.
    w.clock.ms += 61 * 60_000;
    await w.settle();
    expect(typeof (await w.open(7))["activeAt"]).toBe("string");
    expect(Date.parse((await w.open(7))["activeAt"] as string)).toBeGreaterThan(Date.parse((await w.open(8))["activeAt"] as string));
    w.reset();
    w.clock.ms += SESSION_FULL_REFRESH_MS + 1_000;
    const result = await w.pass();
    expect(w.reads).toEqual([taskOf(7)]);
    expect(result).toMatchObject({ visited: 1, skipped: 99 });
  });

  it("a row written before `activeAt` existed counts as active, and the first refresh starts its idle clock", async () => {
    const w = await world(3);
    await w.settle();
    const row = await w.open(1);
    expect(row["activeAt"]).toBeDefined();
    await w.store.update({ key: openKey(1), ops: [change.remove("activeAt")] });
    expect((await w.open(1))["activeAt"]).toBeUndefined();
    w.clock.ms += SESSION_FULL_REFRESH_MS + 1_000;
    await w.settle();
    expect(typeof (await w.open(1))["activeAt"]).toBe("string");
  });

  it("a change of a task's tracking item refreshes its session whatever the task record's stamp says; a change of another row of the task does not", async () => {
    const w = await world(5);
    await w.settle();
    w.reset();
    const tracking = { pk: `DEVTASK#${taskOf(2)}`, sk: "MERGE_TRACKING#app#1" };
    const changes = [{ key: tracking, kind: "modify" as const, before: { orgId: ORG, taskId: taskOf(2) }, after: { orgId: ORG, taskId: taskOf(2), version: 2 } }];
    expect(sessionTargetsOf(changes as never)).toEqual([{ orgId: ORG, sessionId: sessionOf(2), forced: true }]);
    const counts = await projectChanges(w.deps(w.store), changes as never, { companyId: ORG, recordStamp: true, skipUnchanged: true });
    expect(counts).toMatchObject({ refreshed: 1, failed: 0 });
    expect(w.reads).toEqual([taskOf(2)]);
    // A row of the task that is not its record or its tracking item still follows the stamp: unchanged, so skipped.
    w.reset();
    const other = [{ key: { pk: `DEVTASK#${taskOf(3)}`, sk: "RUN#1" }, kind: "modify" as const, after: { orgId: ORG, sessionId: sessionOf(3) } }];
    expect(await projectChanges(w.deps(w.store), other as never, { companyId: ORG, recordStamp: true, skipUnchanged: true })).toMatchObject({ refreshed: 0, skipped: 1 });
    expect(w.reads).toEqual([]);
  });
});
