// A session whose refresh alone costs more than a whole pass (#1987's "too large" case) must not wedge the sweep: the order is in the store, so it must move behind the others even though the pass's store refuses every write after it.
import { describe, expect, it } from "vitest";
import { OrgIdSchema } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { boundedCorePass, CORE_PASS_MAX_OPERATIONS } from "../../packages/broker/src/aws/core-job-pass.js";
import { createTaskSessionItems, developerIdOf, sweepOpenSessions, taskSessionId, type SummaryDependencies } from "../../packages/broker/src/core/sessions/index.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";

const ORG = OrgIdSchema.parse(TEST_COMPANY);
const OWNER = testOwnerPrincipal();
const OWNER_ID = developerIdOf(OWNER);
const T0 = "2026-11-09T10:00:00.000Z";
const taskOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("a session too large for one pass", () => {
  it("does not stop every later pass at it: the other sessions keep being refreshed", async () => {
    const store = new MemoryDocumentStore();
    for (let n = 0; n < 4; n++) {
      await store.transact(createTaskSessionItems({
        orgId: ORG, sessionId: taskSessionId(taskOf(n)), taskId: taskOf(n), project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: `Task ${n}`, owner: OWNER,
        origin: "app", payer: { kind: "member", developerId: OWNER_ID } as never, now: T0,
      }));
    }
    let tick = Date.parse("2026-11-09T10:05:00.000Z");
    const refreshed: string[] = [];
    const huge = taskOf(0);
    const pass = boundedCorePass(store, () => Date.now(), async (limited, deadlineMs, hasRoom) => {
      const deps: SummaryDependencies = {
        store: limited,
        facts: { read: async (_orgId, taskId) => {
          const reads = taskId === huge ? CORE_PASS_MAX_OPERATIONS + 10 : 3;
          for (let i = 0; i < reads; i++) await limited.get({ pk: `DEVTASK#${taskId}`, sk: "META" });
          refreshed.push(taskId);
          return { companyId: ORG, taskId, project: "web", ownerDeveloperId: OWNER_ID, runStatus: "RUNNING", workflow: { stage: "PLAN_REVIEW", state: "WAITING" }, step: "Waiting", updatedAt: T0 };
        } },
        cost: { costUsd: async () => 0 }, now: () => new Date((tick += 1000)), log: () => undefined,
      };
      return { ...await sweepOpenSessions(deps, { companyId: ORG, hasRoom, maxItems: 100, budgetMs: Math.max(0, deadlineMs - Date.now()) }) };
    });
    for (let n = 0; n < 6; n++) await pass.pass({ budgetMs: 10_000 });
    const healthy = [1, 2, 3].map(taskOf);
    for (const taskId of healthy) expect(refreshed.filter((seen) => seen === taskId).length).toBeGreaterThanOrEqual(2);
  });
});
