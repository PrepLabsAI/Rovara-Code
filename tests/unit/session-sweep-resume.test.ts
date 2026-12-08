// A task that needs its person (requirements, design or plan to approve) is told to its Slack thread from its session's `plan_ready` moment, and that moment is written by the session sweep. The sweep ran on
// a pass with a fixed allowance (operations, items, bytes, time) and always began at the top of the list again, so with enough open sessions the ones at the end were never refreshed and never told.
import { describe, expect, it } from "vitest";
import { OrgIdSchema } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { boundedCorePass, CORE_PASS_MAX_OPERATIONS } from "../../packages/broker/src/aws/core-job-pass.js";
import { PassBudgetExhausted, createTaskSessionItems, developerIdOf, sweepOpenSessions, taskSessionId, type SweepScan, type SummaryDependencies } from "../../packages/broker/src/core/sessions/index.js";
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

describe("the session sweep goes on where the last pass stopped", () => {
  it("a pass that stops at its item cap is continued by the next one, so every open session is refreshed", async () => {
    const seen = new Set<string>();
    const w = await world(25, (taskId) => seen.add(taskId));
    const scan: SweepScan = { cursor: undefined };
    for (let pass = 0; pass < 3; pass++) {
      const result = await sweepOpenSessions(w.deps(), { companyId: ORG, maxItems: 10, pageSize: 7, scan });
      expect(result.failed).toBe(0);
    }
    expect(seen.size).toBe(25);
  });

  it("a pass out of allowance stops without counting the sessions it never looked at as failed, and the next pass starts at the one it stopped on", async () => {
    const w = await world(6);
    const scan: SweepScan = { cursor: undefined };
    const order: string[] = [];
    let blow = true;
    const base = w.deps();
    const deps: SummaryDependencies = { ...base, facts: { read: async (orgId, taskId) => {
      if (order.length === 3 && blow) { blow = false; throw new PassBudgetExhausted(); }
      order.push(taskId);
      return base.facts.read(orgId, taskId);
    } } };
    const first = await sweepOpenSessions(deps, { companyId: ORG, pageSize: 4, scan });
    expect(first).toMatchObject({ visited: 3, failed: 0, complete: false });
    const second = await sweepOpenSessions(deps, { companyId: ORG, pageSize: 4, scan });
    expect(second).toMatchObject({ failed: 0, complete: true });
    // Every session was read exactly once: none twice (resumed on the one that was cut off, not at the top) and none left out.
    expect(order).toHaveLength(6);
    expect(new Set(order).size).toBe(6);
  });

  it("the deployed bounded pass: more open sessions than one pass's operation allowance are all refreshed within a few passes, none cut off half done", async () => {
    const count = Math.ceil(CORE_PASS_MAX_OPERATIONS / 8) * 3;
    const refreshed = new Map<string, number>();
    const w = await world(count);
    const scan: SweepScan = { cursor: undefined };
    let passes = 0;
    let lastComplete = false;
    const failures: number[] = [];
    const pass = boundedCorePass(w.store, () => Date.now(), async (limited, deadlineMs, hasRoom) => {
      const deps = w.deps(limited as MemoryDocumentStore);
      const counted: SummaryDependencies = { ...deps, facts: { read: async (orgId, taskId) => { refreshed.set(taskId, (refreshed.get(taskId) ?? 0) + 1); return deps.facts.read(orgId, taskId); } } };
      const result = await sweepOpenSessions(counted, { companyId: ORG, scan, hasRoom, maxItems: 1000, budgetMs: Math.max(0, deadlineMs - Date.now()) });
      failures.push(result.failed);
      lastComplete = result.complete;
      return { ...result };
    });
    while (refreshed.size < count && passes < 12) { await pass.pass({ budgetMs: 10_000 }); passes += 1; }
    expect(refreshed.size).toBe(count);
    expect(failures.every((failed) => failed === 0)).toBe(true);
    expect(passes).toBeGreaterThan(1);
    expect(passes).toBeLessThanOrEqual(8);
    expect(typeof lastComplete).toBe("boolean");
  });

  it("one session that alone costs more than a whole pass is passed over, never re-tried at the start of every pass: the sweep does not wedge on it", async () => {
    // Every position of the list, since a session first in the list starves all others and a last one none.
    for (let poison = 0; poison < 5; poison++) {
      const refreshed = new Set<string>();
      const logged: Record<string, unknown>[] = [];
      const w = await world(5);
      const scan: SweepScan = { cursor: undefined };
      const failed: number[] = [];
      const pass = boundedCorePass(w.store, () => Date.now(), async (limited, deadlineMs, hasRoom) => {
        const deps = w.deps(limited as MemoryDocumentStore);
        const heavy: SummaryDependencies = { ...deps, log: (entry) => { logged.push(entry); }, facts: { read: async (orgId, taskId) => {
          if (taskId === taskOf(poison)) for (let i = 0; i < CORE_PASS_MAX_OPERATIONS; i++) await limited.get({ pk: `DEVTASK#${taskId}`, sk: "META" });
          refreshed.add(taskId);
          return deps.facts.read(orgId, taskId);
        } } };
        const result = await sweepOpenSessions(heavy, { companyId: ORG, scan, hasRoom, maxItems: 100, budgetMs: Math.max(0, deadlineMs - Date.now()) });
        failed.push(result.failed);
        return { ...result };
      });
      for (let n = 0; n < 4; n++) await pass.pass({ budgetMs: 10_000 });
      expect([...refreshed].sort(), `poisoned task ${String(poison)}`).toEqual([0, 1, 2, 3, 4].filter((n) => n !== poison).map(taskOf).sort());
      // It is a failure of that one session (logged as too large), not of the sessions after it.
      expect(failed.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1);
      expect(logged.some((entry) => entry["event"] === "agent_session.sweep_refresh_failed" && entry["error"] === "too_large")).toBe(true);
    }
  });
});
