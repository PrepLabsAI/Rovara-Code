// Beta walk 12-11, controller decisions D2 and D3 (WALK-GAPS-TRIAGE-1211): the planner is told to write plain grammatical English, and every agent run in a task's activity is named by the stage it ran.
import { describe, expect, it } from "vitest";
import { activityStepName, sessionActivityView, type OrgId } from "@agentx/contracts";
import { structuredPlanRules } from "../../packages/broker/src/core/plan/prompts.js";
import { PLAN_PLAIN_ENGLISH } from "../../packages/broker/src/developer/plan-instructions.js";
import { readSessionActivity } from "../../packages/broker/src/core-host/app/session-activity.js";
import { operationEventKey, operationKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY } from "../support/test-owner.js";

describe("D2 (W1211-32): the planner writes plain grammatical English", () => {
  it("every structured planning run is told the rule, with the article example", () => {
    expect(PLAN_PLAIN_ENGLISH).toContain("an automated check");
    for (const kind of ["requirements", "design", "plan"] as const) expect(structuredPlanRules({ kind, path: "FULL", rovaraV2: true })).toContain(PLAN_PLAIN_ENGLISH);
  });
});

describe("D3 (W1211-11): each agent run in Activity is named by its stage", () => {
  const ORG = TEST_COMPANY as OrgId, WORKSPACE = "3f1d2c4b-5a69-4e7f-8a1b-2c3d4e5f6a7b";
  const PLAN = "1a2b3c4d-0000-4000-8000-000000000001", BUILD = "1a2b3c4d-0000-4000-8000-000000000002", OTHER = "1a2b3c4d-0000-4000-8000-000000000003";

  it("two task runs at different stages read differently; a run Rovara has no name for has none", async () => {
    const store = new MemoryDocumentStore({ indexes: [] });
    await store.put({ item: { ...workspaceKey(ORG, WORKSPACE), entityType: "WORKSPACE", id: WORKSPACE, companyId: ORG, orgId: ORG } });
    const runs: Array<[string, string | undefined, string]> = [[PLAN, "PLAN", "2026-12-11T10:00:00.000Z"], [BUILD, "IMPLEMENT", "2026-12-11T10:05:00.000Z"], [OTHER, undefined, "2026-12-11T10:09:00.000Z"]];
    for (const [id, mode, at] of runs) {
      await store.put({ item: { ...operationKey(ORG, WORKSPACE, id), entityType: "OPERATION", id, kind: id === OTHER ? "custom_step" : "task", ...(mode === undefined ? {} : { workflowMode: mode }), status: "SUCCEEDED", createdAt: at } });
      await store.put({ item: { ...operationEventKey(ORG, WORKSPACE, id, 1), entityType: "OPERATION_EVENT", operationId: id, sequence: 1, type: "progress", timestamp: at, payload: { message: "working" } } });
    }
    const page = await readSessionActivity({ store, companyId: ORG }, { workspaceId: WORKSPACE, ended: true, after: null, limit: null });
    expect(page.operations.map((operation) => operation.name)).toEqual(["Writing the plan", "Building the change", undefined]);
    const steps = sessionActivityView(page.events, page.operations).filter((item) => item.kind === "step");
    expect(steps.map((item) => item.kind === "step" ? item.name : undefined)).toEqual(["Writing the plan", "Building the change", undefined]);
  });

  it("names the operation kinds Cloud used to guess at", () => {
    expect(activityStepName("prepare", undefined)).toBe("Getting the project ready");
    expect(activityStepName("publish", undefined)).toBe("Opening the pull request");
    expect(activityStepName("task", "PLAN_CRITIQUE")).toBe("Checking the plan");
  });
});
