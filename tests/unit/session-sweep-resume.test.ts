// A task that needs its person (requirements, design or plan to approve) is told to its Slack thread from its session's `plan_ready` moment, and that moment is written by the session sweep. The sweep ran on
// a pass with a fixed allowance (operations, items, bytes, time) and always began at the top of the list again, so with enough open sessions the ones at the end were never refreshed and never told.
import { describe, expect, it } from "vitest";
import { OrgIdSchema } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { boundedCorePass, CORE_PASS_MAX_OPERATIONS } from "../../packages/broker/src/aws/core-job-pass.js";
import { PassBudgetExhausted, createTaskSessionItems, developerIdOf, sweepOpenSessions, taskSessionId, type SummaryDependencies } from "../../packages/broker/src/core/sessions/index.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";

const ORG = OrgIdSchema.parse(TEST_COMPANY);
const OWNER = testOwnerPrincipal();
const OWNER_ID = developerIdOf(OWNER);
const T0 = "2026-11-09T10:00:00.000Z";
const taskOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function world(count: number, onRead: (taskId: string) => void = () => undefined) {
  const store = new MemoryDocumentStore();
  for (let n = 0; n < count; n++) {
    await store.transact(createTaskSessionItems({
      orgId: ORG, sessionId: taskSessionId(taskOf(n)), taskId: taskOf(n), project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: `Task ${n}`, owner: OWNER,
      origin: "app", payer: { kind: "member", developerId: OWNER_ID } as never, now: T0,
    }));
  }
  const clock = new Date("2026-11-09T10:05:00.000Z");
  const deps = (limited: MemoryDocumentStore = store): SummaryDependencies => ({
    store: limited,
    facts: { read: async (_orgId, taskId) => {
      // Every session costs a few store reads, as the deployed fact source does.
      for (let i = 0; i < 5; i++) await limited.get({ pk: `DEVTASK#${taskId}`, sk: "META" });
      onRead(taskId);
      return { companyId: ORG, taskId, project: "web", ownerDeveloperId: OWNER_ID, runStatus: "RUNNING", workflow: { stage: "PLAN_REVIEW", state: "WAITING" }, step: "Waiting", updatedAt: T0 };
    } },
    cost: { costUsd: async () => 0 }, now: () => clock, log: () => undefined,
  });
  return { store, deps };
}

describe("the session sweep takes the session refreshed longest ago first", () => {
  it("passes that each stop at the item cap together refresh every open session, and each session is refreshed once per round", async () => {
    const seen: string[] = [];
    const w = await world(25, (taskId) => seen.push(taskId));
    for (let pass = 0; pass < 3; pass++) {
      const result = await sweepOpenSessions(w.deps(), { companyId: ORG, maxItems: 10, pageSize: 7 });
      expect(result.failed).toBe(0);
    }
    expect(new Set(seen).size).toBe(25);
    // 30 refreshes over 25 sessions: after one round the sessions already done wait behind the ones not yet reached (not the same first ten again).
    expect(seen.slice(0, 25)).toHaveLength(25);
    expect(new Set(seen.slice(0, 25)).size).toBe(25);
  });

  it("each pass is a fresh function instance: the order is in the store, not in memory", async () => {
    const seen: string[] = [];
    const w = await world(6, (taskId) => seen.push(taskId));
    await sweepOpenSessions(w.deps(), { companyId: ORG, maxItems: 3 });
    const second = await sweepOpenSessions(w.deps(), { companyId: ORG, maxItems: 3 });
    expect(new Set(seen).size).toBe(6);
    expect(second).toMatchObject({ visited: 3, open: 6, neverSwept: 3, deferred: 3, complete: false });
  });

  it("a pass out of allowance stops without counting the sessions it never looked at as failed, and the next pass starts with the one it stopped on", async () => {
    const w = await world(6);
    const order: string[] = [];
    let blow = true;
    const base = w.deps();
    const deps: SummaryDependencies = { ...base, facts: { read: async (orgId, taskId) => {
      if (order.length === 3 && blow) { blow = false; throw new PassBudgetExhausted(); }
      order.push(taskId);
      return base.facts.read(orgId, taskId);
    } } };
    const first = await sweepOpenSessions(deps, { companyId: ORG });
    expect(first).toMatchObject({ visited: 3, failed: 0, complete: false, open: 6, deferred: 3, neverSwept: 6, resumedFrom: "never" });
    const second = await sweepOpenSessions(deps, { companyId: ORG });
    expect(second).toMatchObject({ failed: 0, complete: true, neverSwept: 3, deferred: 0 });
    // The second pass begins with the three the first never reached (the one cut off first), and only then comes back to the three it had refreshed.
    expect(new Set(order.slice(0, 6)).size).toBe(6);
  });

  it("a session that fails is still moved to the back, so it cannot hold the others up", async () => {
    const w = await world(4);
    const base = w.deps();
    const broken = taskOf(0);
    const deps: SummaryDependencies = { ...base, facts: { read: async (orgId, taskId) => { if (taskId === broken) throw new Error("down"); return base.facts.read(orgId, taskId); } } };
    const seen: string[] = [];
    const watch: SummaryDependencies = { ...deps, facts: { read: async (orgId, taskId) => { seen.push(taskId); return deps.facts.read(orgId, taskId); } } };
    const first = await sweepOpenSessions(watch, { companyId: ORG, maxItems: 2 });
    expect(first.failed).toBe(1);
    await sweepOpenSessions(watch, { companyId: ORG, maxItems: 2 });
    expect(new Set(seen).size).toBe(4);
  });

  it("the deployed bounded pass: more open sessions than one pass's operation allowance are all refreshed within a few passes, none cut off half done", async () => {
    const count = Math.ceil(CORE_PASS_MAX_OPERATIONS / 8) * 3;
    const refreshed = new Map<string, number>();
    const w = await world(count);
    let passes = 0;
    const failures: number[] = [];
    const pass = boundedCorePass(w.store, () => Date.now(), async (limited, deadlineMs, hasRoom) => {
      const deps = w.deps(limited as MemoryDocumentStore);
      const counted: SummaryDependencies = { ...deps, facts: { read: async (orgId, taskId) => { refreshed.set(taskId, (refreshed.get(taskId) ?? 0) + 1); return deps.facts.read(orgId, taskId); } } };
      const result = await sweepOpenSessions(counted, { companyId: ORG, hasRoom, maxItems: 1000, budgetMs: Math.max(0, deadlineMs - Date.now()) });
      failures.push(result.failed);
      return { ...result };
    });
    while (refreshed.size < count && passes < 12) { await pass.pass({ budgetMs: 10_000 }); passes += 1; }
    expect(refreshed.size).toBe(count);
    expect(failures.every((failed) => failed === 0)).toBe(true);
    expect(passes).toBeGreaterThan(1);
    expect(passes).toBeLessThanOrEqual(8);
  });
});
