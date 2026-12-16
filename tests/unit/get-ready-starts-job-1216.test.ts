// Batch C (C5): the Get ready starts are a job of their own. A company with 40 projects waiting must not take time from any company's machine queue, and must not keep another company's few starts waiting more than a few minutes:
// the machine-queue job runs for every company whatever the starts do, and the starts job rotates who goes first (the job table's own rule), so each company's starts are reached.
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { CORE_JOBS, createCoreHostApp, scheduleEventOf, type CoreService, type CoreServiceName } from "../../packages/broker/src/core-host/index.js";
import { CORE_JOB_SCHEDULES } from "@agentx/contracts";
import { listPendingStarts, recordPendingStarts, runPendingStarts, settlePendingStart } from "../../packages/broker/src/core/environment/pending-start.js";
import { createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";

const A = "org_corehost00000000000a" as OrgId;
const B = "org_corehost00000000000b" as OrgId;
const C = "org_corehost00000000000c" as OrgId;
const PERSON = "a".repeat(64);
/** What one start takes on the fake clock: about what a real one took on beta. */
const START_MS = 9_000;

function appFor(world: FakeWorld, started: Array<{ company: string; project: string }>): ReturnType<typeof createCoreHostApp> {
  return createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now, servedCompanies: async () => [A, B, C],
    runtime: () => ({
      callbackSigningKey: Buffer.alloc(32, 7), access: createOwnerTaskAccess(), repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined,
      ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const },
      services: (flow): Partial<Record<CoreServiceName, CoreService>> => ({
        "merge-tracking": { pass: async () => ({ swept: 0 }) }, "session-sweep": { pass: async () => ({ swept: 0 }) }, "notify-deliver": { pass: async () => ({ sent: 0 }) }, "admission-hold-sweep": { pass: async () => ({ charged: 0 }) },
        "get-ready-starts": {
          pass: async ({ budgetMs }) => ({ ...await runPendingStarts({
            store: flow.deps.store, orgId: flow.deps.companyId, now: () => world.clock.now, budgetMs, log: () => undefined,
            // A start takes START_MS of the (shared, fake) clock, as the real one did.
            start: async (row) => { world.clock.now += START_MS; started.push({ company: flow.deps.companyId, project: row.project }); await settlePendingStart(flow.deps.store, flow.deps.companyId, row.project); return { kind: "started" }; },
          }) }),
        },
      }),
    }),
  });
}

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${String(index + 1).padStart(2, "0")}`);

describe("the Get ready starts are a job of their own, scheduled like the others", () => {
  it("is a scheduled core job and in the deployed schedule list, once", () => {
    const job = CORE_JOBS.find((row) => row.name === "get-ready-starts");
    expect(job?.trigger).toEqual({ kind: "schedule", rate: "rate(1 minute)" });
    expect(CORE_JOB_SCHEDULES.filter((entry) => entry.job === "get-ready-starts")).toEqual([{ job: "get-ready-starts", rate: "rate(1 minute)" }]);
    // The machine queue's own row is what it was: it takes no part in the starts and has no extra exit margin.
    expect(CORE_JOBS.find((row) => row.name === "machine-queue")?.exitMarginMs).toBeUndefined();
  });

  it("three companies, one with 40 projects waiting: every company's machine queue runs every minute, and the other two companies' starts are all made within three passes", async () => {
    const world = createFakeWorld();
    const started: Array<{ company: string; project: string }> = [];
    const app = appFor(world, started);
    const at = world.clock.now;
    await recordPendingStarts(world.store, { orgId: A, personId: PERSON, projects: names("a", 40), nowMs: at });
    await recordPendingStarts(world.store, { orgId: B, personId: PERSON, projects: names("b", 2), nowMs: at });
    await recordPendingStarts(world.store, { orgId: C, personId: PERSON, projects: names("c", 2), nowMs: at });
    const queueJob = scheduleEventOf(CORE_JOBS.find((row) => row.name === "machine-queue")!);
    const startsJob = scheduleEventOf(CORE_JOBS.find((row) => row.name === "get-ready-starts")!);
    for (let pass = 0; pass < 3; pass += 1) {
      world.clock.now += 60_000;
      // Each minute both jobs run, from a fresh function with its 30 s to live (the deployed budget).
      const queue = await app.handleScheduledJob(queueJob, { remainingMs: 30_000 }) as { companies: Array<{ companyId: string; outcome: string }> };
      expect(queue.companies.map((entry) => [entry.companyId, entry.outcome]).sort()).toEqual([[A, "ran"], [B, "ran"], [C, "ran"]]);
      const result = await app.handleScheduledJob(startsJob, { remainingMs: 30_000 }) as { companies: Array<{ companyId: string; outcome: string }> };
      expect(result.companies.length).toBeGreaterThan(0);
    }
    const madeFor = (company: string) => started.filter((entry) => entry.company === company).length;
    expect(madeFor(B)).toBe(2);
    expect(madeFor(C)).toBe(2);
    expect(madeFor(A)).toBeGreaterThan(0);
    expect(madeFor(A)).toBeLessThan(40);
    expect((await listPendingStarts(world.store, B))).toEqual([]);
    expect((await listPendingStarts(world.store, C))).toEqual([]);
    expect((await listPendingStarts(world.store, A)).length).toBe(40 - madeFor(A));
    // Nothing started twice.
    expect(new Set(started.map((entry) => `${entry.company}/${entry.project}`)).size).toBe(started.length);
  });

  it("the big company's rows go on being started pass after pass until none is left, and nothing is started twice", async () => {
    const world = createFakeWorld();
    const started: Array<{ company: string; project: string }> = [];
    const app = appFor(world, started);
    await recordPendingStarts(world.store, { orgId: A, personId: PERSON, projects: names("a", 40), nowMs: world.clock.now });
    const startsJob = scheduleEventOf(CORE_JOBS.find((row) => row.name === "get-ready-starts")!);
    for (let pass = 0; pass < 60 && (await listPendingStarts(world.store, A)).length > 0; pass += 1) {
      world.clock.now += 60_000;
      await app.handleScheduledJob(startsJob, { remainingMs: 30_000 });
    }
    expect(await listPendingStarts(world.store, A)).toEqual([]);
    expect(started.filter((entry) => entry.company === A)).toHaveLength(40);
    expect(new Set(started.map((entry) => entry.project)).size).toBe(40);
  });
});
