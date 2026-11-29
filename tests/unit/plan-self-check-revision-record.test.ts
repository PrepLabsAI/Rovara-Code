// The plan self-check's one automatic revision, end to end through `processPlanAnswer`: the findings that sent the planner's first answer back are kept with the plan the revision produces, so the
// owner can see why. The record beside the plan names them; a plan that needed no revision (or whose first answer was only unreadable) names none.
import { describe, expect, it } from "vitest";
import { createWorkflowSnapshot } from "@agentx/contracts";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import { PlanSelfCheckRecordSchema, readPlanSelfCheck, type PlanSelfCheckState } from "../../packages/broker/src/developer/plan-self-check.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-29T10:00:00.000Z";
const taskWith = (planSelfCheck?: PlanSelfCheckState): TaskRecord => {
  const workflow = createWorkflowSnapshot({ taskId: TASK_ID, ownerId: "a".repeat(64), now: NOW, checkPolicy: { required: [], optional: [], selectedOptionalIds: [] } });
  return { pk: `DEVTASK#${TASK_ID}`, sk: "META", entityType: "DEVELOPER_TASK", taskId: TASK_ID, companyId: "company-a", project: "payments", startingRevision: 1, workflow, developerId: "developer-a", provider: "local-owner", developerName: "Owner",
    client: "test", title: "Retry", workspaceId: "22222222-2222-4222-8222-222222222222", ownerKey: "a".repeat(64), conversationId: "33333333-3333-4333-8333-333333333333", shared: false, createdAt: NOW, updatedAt: NOW,
    charge: { member: { pk: "company-a#member", sk: "LIMIT" }, organization: { pk: "company-a", sk: "LIMIT" } }, ...(planSelfCheck === undefined ? {} : { planSelfCheck }) } as unknown as TaskRecord;
};
const operation = (task: TaskRecord): OperationRecord => ({ pk: `WORKSPACE#${task.workspaceId}`, sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: task.workspaceId,
  companyId: task.companyId, eventSequence: 0, kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64), createdAt: NOW, updatedAt: NOW,
  dispatch: { kind: "task", projectRevision: 1, payload: {} } } as unknown as OperationRecord);

/** A plan whose one check counts matches with `grep -c`: a known-bad form the self-check asks the planner to rewrite. */
const countingCheck = { label: "Retry is wired", cwd: "repo/demo", executable: "grep", args: ["-c", "retry", "src/pay.ts"], proves: ["1", "1.1", "2", "nc1"] };
const soundCheck = { ...countingCheck, executable: "npx", args: ["vitest", "run"] };

async function run(answerChecks: typeof countingCheck, planSelfCheck?: PlanSelfCheckState) {
  const h = createHarness();
  await h.registerProject();
  const task = taskWith(planSelfCheck);
  const objects = new Map<string, string>();
  const blobs = { put: async (key: string, bytes: Uint8Array) => { objects.set(key, Buffer.from(bytes).toString("utf8")); } };
  const answer = { content: planAnswer(planDocument(), { checks: { checks: [answerChecks], none_reason: null } }), artifact: { id: "plan-answer", createdAt: NOW } };
  const outcome = await processPlanAnswer(h.deps, blobs, { task, workflow: task.workflow!, operation: operation(task), answer });
  return { outcome, objects };
}
const recordOf = (objects: Map<string, string>) => { const text = [...objects].find(([key]) => key.endsWith(".quality.json"))?.[1]; return text === undefined ? undefined : PlanSelfCheckRecordSchema.parse(JSON.parse(text)); };

describe("the findings that sent a plan back are kept with the revised plan", () => {
  it("the first answer is sent back with its findings in the revision state; the revised plan's record names them, and the plan reader shows them", async () => {
    const first = await run(countingCheck);
    if (first.outcome.kind !== "plan_again") throw new Error(`expected the plan to be sent back, got ${first.outcome.kind}`);
    expect(first.objects.size).toBe(0);
    const state = first.outcome.selfCheck;
    expect(state).toMatchObject({ artifactType: "plan", version: 1, used: 1 });
    expect(state.revised?.map((finding) => finding.code)).toEqual(["check-command-lint", "claim-static-only"]);

    const second = await run(soundCheck, state);
    expect(second.outcome.kind).toBe("planned");
    const record = recordOf(second.objects)!;
    expect(record).toMatchObject({ status: "checked", autoRevisions: 1, revisedFor: state.revised });
    const view = readPlanSelfCheck(JSON.stringify(record), record.artifactSha256);
    expect(view.revisedFor).toEqual(state.revised!.map((finding) => finding.ownerSentence));
  });

  it("a plan that needed no revision names none, and neither does one whose first answer was only unreadable", async () => {
    const plain = await run(soundCheck);
    expect(plain.outcome.kind).toBe("planned");
    expect(recordOf(plain.objects)).not.toHaveProperty("revisedFor");
    const retried = await run(soundCheck, { artifactType: "plan", version: 1, used: 1 });
    expect(recordOf(retried.objects)).toMatchObject({ autoRevisions: 1 });
    expect(recordOf(retried.objects)).not.toHaveProperty("revisedFor");
  });
});
