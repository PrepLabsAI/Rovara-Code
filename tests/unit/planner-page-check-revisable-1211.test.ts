// FABLE-GAP-TRIAGE-1211 row 130 (owner pick 2, kept in its own commit so it can be dropped): `page-check-missing` and `page-check-not-naming` are revisable, once. They are not a lock: the plan is sent back a single time
// to add or fix its page check, and when the revision still has the problem the plan is shown with the finding on the card and Approve is not held.
import { describe, expect, it } from "vitest";
import { createWorkflowSnapshot, type PlanDocument } from "@agentx/contracts";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { autoRevisableFindings } from "../../packages/broker/src/developer/plan-self-check.js";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import { writeProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const pagePlan = (): PlanDocument => planDocument({
  claims: [{ id: "1", text: "The /orders page shows an \"Export CSV\" button", evidence: [{ kind: "code", path: "repo/web/src/pages/Orders.tsx", startLine: 1, endLine: 9, note: "the page" }] }],
  notChanging: ["None"], decisions: [],
});

describe("row 130: the page-check findings are revisable", () => {
  it("a signed-out visual requirement with no page check, on a project whose app starts, yields a revisable finding", () => {
    const found = planQualityFindings(pagePlan(), { kind: "plan", needs: { appStarts: true } }).find((finding) => finding.code === "page-check-missing");
    expect(found).toMatchObject({ claimIds: ["1"], revisable: true });
    expect(autoRevisableFindings([found!], true)).toEqual([found]);
  });

  it("a page check that names nothing is revisable too", () => {
    const plan = { ...pagePlan(), pageChecks: [{ id: "pc1", proves: ["1"], route: "/orders", expect: [{ kind: "visible" as const, by: { role: "heading" as const, name: "Orders" } }] }] };
    const found = planQualityFindings(plan, { kind: "plan", needs: { appStarts: true } }).find((finding) => finding.code === "page-check-not-naming");
    expect(found).toMatchObject({ checkIds: ["pc1"], revisable: true });
  });

  describe("revised once, never a lock", () => {
    const operation = (taskId: string): OperationRecord => ({
      pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
      kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dispatch: { kind: "task", projectRevision: 1, payload: { taskId } },
    } as unknown as OperationRecord);
    const checks = { checks: [{ label: "Orders test", cwd: "repo/web", executable: "npm", args: ["test", "--", "orders.test.ts"], proves: ["1", "nc1"], expectOnBase: "fail" as const }], none_reason: null };
    const profile = {
      projectId: "payments", version: 1, updatedAt: "2026-12-10T10:00:00Z",
      units: [{ path: ".", language: ["typescript"], app: { state: "verified", source: "scan", evidence: { runId: "r1", commit: "a".repeat(40), at: "2026-12-10T10:00:00Z", logLink: "/x" }, value: { start: "npm run dev", port: 3000, health: "/", pages: [], services: [], env: [] } } }],
    };

    async function settle(planSelfCheck?: unknown, over: { pages?: string[]; plan?: PlanDocument; requestText?: string } = {}) {
      const h = createHarness();
      await h.registerProject();
      const withPages = { ...profile, units: [{ ...profile.units[0]!, app: { ...profile.units[0]!.app, value: { ...profile.units[0]!.app.value, pages: over.pages ?? [] } } }] };
      await writeProjectProfile(h.deps.store, h.deps.companyId, "payments", withPages as never, undefined);
      const workflow = createWorkflowSnapshot({
        taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: new Date().toISOString(), definitionVersion: "1.1.0",
        checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] },
      });
      const task = { pk: `DEVTASK#${workflow.taskId}`, sk: "META", taskId: workflow.taskId, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w", ...(over.requestText === undefined ? {} : { requestText: over.requestText }), ...(planSelfCheck === undefined ? {} : { planSelfCheck }) } as unknown as TaskRecord;
      const answer = { content: planAnswer(over.plan ?? pagePlan(), { checks }), artifact: { id: "plan", createdAt: new Date().toISOString() } };
      return processPlanAnswer(h.deps, { put: async () => undefined }, { task, workflow, operation: operation(task.taskId), answer });
    }

    it("the plan goes back once to add a page check; the same plan back from that revision is shown, not sent back again", async () => {
      const first = await settle();
      expect(first.kind).toBe("plan_again");
      if (first.kind !== "plan_again") return;
      expect(first.prompt).toContain("page-check-missing");
      expect(first.selfCheck).toMatchObject({ used: 1 });
      const second = await settle(first.selfCheck);
      expect(second.kind).toBe("planned");
    });

    // Beta 1212 trial 2: the requirements named no page (the request did: "on the orders page"), so the plan was never asked for a page check. Kills: the fallback to the profile's pages (or the request's) being unused.
    const badgePlan = (): PlanDocument => planDocument({ claims: [{ id: "1", text: "Each order's status appears as a badge in capital letters", evidence: [{ kind: "code", path: "repo/web/src/pages/Orders.tsx", startLine: 1, endLine: 9, note: "the page" }] }], notChanging: ["None"], decisions: [] });
    it("requirements that name no page are sent back for a page check when the profile has pages, naming them", async () => {
      const first = await settle(undefined, { pages: ["/"], plan: badgePlan() });
      expect(first.kind).toBe("plan_again");
      if (first.kind !== "plan_again") return;
      expect(first.prompt).toContain("page-check-missing");
      expect(first.prompt).toContain("its pages: /)");
    });
    it("a path the request names stands in when the profile has no page; with neither, nothing is asked", async () => {
      // The fixture's check covers nothing, so the plan goes back either way: what is read is the page-check finding in the revision prompt.
      const promptOf = (outcome: Awaited<ReturnType<typeof settle>>) => (outcome.kind === "plan_again" ? outcome.prompt : "");
      expect(promptOf(await settle(undefined, { plan: badgePlan(), requestText: "Show each order's status as a badge on the /orders page" }))).toContain("page-check-missing");
      expect(promptOf(await settle(undefined, { plan: badgePlan(), requestText: "Show each order's status as a badge" }))).not.toContain("page-check-missing");
    });
  });
});
