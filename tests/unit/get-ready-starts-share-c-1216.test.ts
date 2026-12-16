// Batch C integration (C2 x C5): the one-minute Get ready starts job runs through C2's fair-share runner (core-host/jobs.ts runPerCompany). A pass begins a start only while PENDING_START_NEEDS_MS of its time is left, so
// an even split of the run's time below that starts nothing for the company it is given to. The job's share floor and start minimum are that time: every company the run serves starts at least one project, and a company
// the run cannot give that time to is deferred (the rotating start puts it first in a later run), never run with a share in which nothing can start.
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { PENDING_START_NEEDS_MS, listPendingStarts, recordPendingStarts, runPendingStarts, type PendingStartAnswer } from "../../packages/broker/src/core/environment/pending-start.js";
import { companyShareMinMs, companyStartMinMs, runPerCompany } from "../../packages/broker/src/core-host/jobs.js";

const JOB = { name: "get-ready-starts" } as const;
const PERSON = "a".repeat(64);
const BASE = 1_000_000;

describe("get-ready-starts in the fair-share runner", () => {
  it("its share floor and start minimum are the time one start needs", () => {
    expect(companyShareMinMs(JOB)).toBe(PENDING_START_NEEDS_MS);
    expect(companyStartMinMs(JOB)).toBe(PENDING_START_NEEDS_MS);
  });

  for (const count of [3, 6]) {
    it(`${String(count)} companies with pending rows: in every run each company that is run starts at least one, and every company is run within ${String(count)} runs`, async () => {
      const companies = Array.from({ length: count }, (_, n) => `org_${String.fromCharCode(97 + n).repeat(20)}` as OrgId);
      // A realistic run: the default job budget, and a start that takes most of what it needs (the real start took about ten seconds on beta).
      const budgetMs = count === 3 ? 25_000 : 50_000;
      const startMs = Math.floor(PENDING_START_NEEDS_MS * 0.8);
      const everRan = new Set<string>();
      for (let rotation = 0; rotation < count; rotation += 1) {
        const store = new MemoryDocumentStore();
        for (const company of companies) await recordPendingStarts(store, { orgId: company, personId: PERSON, projects: ["web", "api", "docs"], nowMs: BASE });
        let clock = BASE;
        const started = new Map<string, number>();
        const reports = await runPerCompany(companies, async (companyId, leftMs) => {
          const report = await runPendingStarts({
            store, orgId: companyId as OrgId, now: () => clock, budgetMs: leftMs, log: () => undefined,
            // Starts that run at once overlap in time: each ends `startMs` after it began.
            async start(): Promise<PendingStartAnswer> { const began = clock; await Promise.resolve(); clock = Math.max(clock, began + startMs); return { kind: "started" }; },
          });
          started.set(companyId, report.started);
          return { ...report };
        }, { rotation, budgetMs, nowMs: () => clock, minShareMs: companyShareMinMs(JOB), minStartMs: companyStartMinMs(JOB) });
        const ran = reports.filter((entry) => entry.outcome === "ran").map((entry) => entry.companyId);
        expect(ran.length, `rotation ${String(rotation)}`).toBeGreaterThan(0);
        for (const companyId of ran) {
          expect(started.get(companyId), `rotation ${String(rotation)} ${companyId}`).toBeGreaterThanOrEqual(1);
          everRan.add(companyId);
        }
        // A deferred company keeps all of its rows for the next run.
        for (const entry of reports.filter((report) => report.outcome === "deferred")) expect(await listPendingStarts(store, entry.companyId as OrgId)).toHaveLength(3);
      }
      expect([...everRan].sort()).toEqual([...companies].sort());
    });
  }
});
