// Batch SW (BETA-PATCH-SWEEP-1219): the session sweep takes the sessions on the active pace before the idle ones, and still reaches every idle one.
// Beta 2026-12-19: 292 open sessions (159 on the 15 minute tier, 132 on the 60 minute one, 1 active), a pass refreshes about 5, and the sweep took the due rows oldest-`sweptAt` first whatever their pace, so the one active
// task's row waited behind about 150 older idle rows (and, with at most 40 rows probed a pass, might not even be probed that minute).
import { describe, expect, it } from "vitest";
import { OrgIdSchema, change, openAgentSessionKey } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createTaskSessionItems, developerIdOf, sweepOpenSessions, taskSessionId, type SummaryDependencies } from "../../packages/broker/src/core/sessions/index.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";

const ORG = OrgIdSchema.parse(TEST_COMPANY);
const OWNER = testOwnerPrincipal();
const OWNER_ID = developerIdOf(OWNER);
const T0 = "2026-12-19T10:00:00.000Z";
const NOW = Date.parse("2026-12-19T22:00:00.000Z");
const MIN = 60_000;
const taskOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const iso = (ms: number) => new Date(ms).toISOString();

type Kind = "active" | "idle";
interface Spec { kind: Kind; sweptAgoMin: number }

/**
 * The open sessions as the sweep finds them in steady state: every row has a stamp that still matches its task (so nothing is "changed"), and a last full refresh older than its pace (so it is DUE). An active row's task
 * changed a minute ago (the 3 minute pace); an idle one an hour ago (the 15 minute pace) and was refreshed 20 minutes ago.
 */
async function world(specs: readonly Spec[]) {
  const store = new MemoryDocumentStore();
  const clock = { ms: NOW };
  for (const [n, spec] of specs.entries()) {
    await store.transact(createTaskSessionItems({
      orgId: ORG, sessionId: taskSessionId(taskOf(n)), taskId: taskOf(n), project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: `Task ${n}`, owner: OWNER,
      origin: "app", payer: { kind: "member", developerId: OWNER_ID } as never, now: T0,
    }));
    await store.update({ key: openAgentSessionKey(ORG, taskSessionId(taskOf(n))), ops: [
      change.set("taskId", taskOf(n)), change.set("stamp", "same"), change.set("sweptAt", iso(NOW - spec.sweptAgoMin * MIN)),
      change.set("fullAt", iso(NOW - (spec.kind === "active" ? 10 : 20) * MIN)), change.set("activeAt", iso(NOW - (spec.kind === "active" ? 1 : 60) * MIN)),
    ] });
  }
  const refreshed: number[] = [];
  const deps = (): SummaryDependencies => ({
    store, now: () => new Date(clock.ms), log: () => undefined, cost: { costUsd: async () => 0 },
    facts: {
      read: async (_orgId, taskId) => {
        refreshed.push(Number(taskId.slice(-12)));
        return { companyId: ORG, taskId, project: "web", ownerDeveloperId: OWNER_ID, runStatus: "RUNNING", workflow: { stage: "PLAN_REVIEW", state: "WAITING" }, step: "Waiting", updatedAt: T0, stamp: "same" };
      },
      stamps: async (_orgId, taskIds) => taskIds.map(() => "same"),
    },
  });
  /** One pass that has room for `room` refreshes (the deployed pass's allowance, cut to a few sessions). */
  const pass = (room: number, maxItems?: number) => sweepOpenSessions(deps(), { companyId: ORG, hasRoom: () => refreshed.length - before() < room, ...(maxItems === undefined ? {} : { maxItems }) });
  let mark = 0;
  const before = () => mark;
  const run = async (room: number, maxItems?: number): Promise<number[]> => {
    mark = refreshed.length;
    await pass(room, maxItems);
    return refreshed.slice(mark);
  };
  return { clock, run, refreshed };
}

describe("an active session is refreshed before the idle ones", () => {
  // The idle rows were swept 100 to 250 minutes ago, the active one 5 minutes ago: oldest-first put it behind all 150.
  const SPECS: Spec[] = [{ kind: "active", sweptAgoMin: 5 }, ...Array.from({ length: 150 }, (_, n): Spec => ({ kind: "idle", sweptAgoMin: 100 + n }))];

  it("an active row beats 150 older idle rows in a pass that has room for a few refreshes", async () => {
    const w = await world(SPECS);
    const order = await w.run(3);
    expect(order).toHaveLength(3);
    expect(order[0]).toBe(0);
  });

  it("and so does it under the deployed probe cap of 40 rows a pass, in every minute of the probe window", async () => {
    for (let minute = 0; minute < 8; minute++) {
      // A pass of its own at each minute of the probe window (the window moves on by one each minute): a fresh company each time, as the rows were before the pass.
      const w = await world(SPECS);
      w.clock.ms = NOW + minute * MIN;
      const order = await w.run(3, 40);
      expect(order[0], `minute ${minute}`).toBe(0);
    }
  });
});

describe("the idle sessions are still reached", () => {
  it("with more active sessions than a pass can refresh, every idle one is refreshed within a bound, and the active ones still go first", async () => {
    // 9 active rows (each due every 3 minutes: 3 a minute) against room for 3 refreshes a minute: the active ones alone fill every pass. 12 idle rows that are due, none ever refreshed.
    const specs: Spec[] = [...Array.from({ length: 9 }, (_, n): Spec => ({ kind: "active", sweptAgoMin: 5 + n })), ...Array.from({ length: 12 }, (_, n): Spec => ({ kind: "idle", sweptAgoMin: 100 + n }))];
    for (const maxItems of [undefined, 10]) {
      const w = await world(specs);
      const seen = new Set<number>();
      let firstPass: number[] = [];
      for (let pass = 1; pass <= 14; pass++) {
        w.clock.ms = NOW + (pass - 1) * MIN;
        const order = await w.run(3, maxItems);
        if (pass === 1) firstPass = order;
        for (const n of order) seen.add(n);
      }
      // Pass one: the active ones first (the idle share comes last in a pass of three).
      expect(firstPass.slice(0, 2).every((n) => n < 9), `maxItems ${String(maxItems)}`).toBe(true);
      // Within 14 passes (12 idle rows, one share place a pass) every idle row was refreshed.
      for (let n = 9; n < 21; n++) expect(seen.has(n), `idle row ${n}, maxItems ${String(maxItems)}`).toBe(true);
      // And the active ones were not starved by the share: each was refreshed too.
      for (let n = 0; n < 9; n++) expect(seen.has(n), `active row ${n}, maxItems ${String(maxItems)}`).toBe(true);
    }
  });

  it("with room for three refreshes or more, a pass always takes one of the longest waiting, whatever its pace", async () => {
    const specs: Spec[] = [...Array.from({ length: 6 }, (_, n): Spec => ({ kind: "active", sweptAgoMin: 5 + n })), { kind: "idle", sweptAgoMin: 500 }];
    const w = await world(specs);
    const order = await w.run(3);
    expect(order).toHaveLength(3);
    expect(order).toContain(6);
  });
});
