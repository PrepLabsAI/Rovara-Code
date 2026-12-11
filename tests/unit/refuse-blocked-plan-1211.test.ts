// refuseBlockedPlan through the real decision gate and workflow subject.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createWorkflowSnapshot, submitWorkflowArtifact, type WorkflowSnapshot } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { LOCAL_SESSION_METHOD, createLocalOwnerApprovers, createNoopAuditSink } from "../../packages/broker/src/ports/policy-defaults.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { createDecisionGate } from "../../packages/broker/src/core/decisions/approval-gate.js";
import { PLAN_BLOCKED_WORDS, createWorkflowDocumentSubject, waitingDocumentDigest, workflowTaskKey } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import { standingBlockingPoints } from "../../packages/broker/src/rovara-code/critique-lines.js";

const TASK_ID = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const SESSION = ["local", "session", "secret", "for", "tests"].join("-");
const NOW = new Date("2026-11-09T12:00:00.000Z");

function waiting(critique?: unknown): WorkflowSnapshot {
  const initial = createWorkflowSnapshot({ taskId: TASK_ID, ownerId: "a".repeat(64), now: "2026-11-09T09:59:00.000Z", definitionVersion: "1.1.0" });
  const w = submitWorkflowArtifact(initial, { expectedRevision: initial.revision, artifact: {
    id: "plan-v1", type: "plan", version: 1, sha256: "b".repeat(64), producer: "agentx-planner", objectKey: `tasks/${TASK_ID}/plan-v1.json`, createdAt: "2026-11-09T10:00:00.000Z", format: "structured",
  }, now: "2026-11-09T10:00:00.000Z" });
  return critique === undefined ? w : ({ ...w, critique } as WorkflowSnapshot);
}
const crit = (severity: "blocking" | "note", revisions: number, count: number) => ({
  status: "done", revisions,
  critiques: Array.from({ length: count }, (_, i) => ({ verdict: "revise", points: [{ id: `p${String(i)}`, severity, text: "The migration drops the table." }], model: { provider: "p", modelId: "m", company: "other" } })),
});

async function decide(workflow: WorkflowSnapshot) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...workflowTaskKey(TASK_ID), entityType: "DEVELOPER_TASK", orgId: TEST_COMPANY, project: "web", workflow: JSON.parse(JSON.stringify(workflow)) as never } });
  const approvers = createLocalOwnerApprovers({ owner: testOwnerPrincipal(), now: () => NOW, verifySession: (token) => token === SESSION });
  const gate = createDecisionGate({ store, approvers, audit: createNoopAuditSink(), subjects: [createWorkflowDocumentSubject({ store, riskOf: () => "low" })], now: () => NOW });
  const result = await gate.decide({ companyId: TEST_COMPANY, kind: "workflow-document", subjectId: TASK_ID, requestId: randomUUID(), outcome: "approve",
    seen: { revision: workflow.revision, artifactDigest: waitingDocumentDigest(workflow)! }, credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }] });
  const after = (await store.get(workflowTaskKey(TASK_ID)))!["workflow"] as unknown as WorkflowSnapshot;
  return { result, after };
}

describe("refuseBlockedPlan through the gate", () => {
  it("baseline: a plan with no critique is approved", async () => {
    const { result } = await decide(waiting());
    expect(result).toMatchObject({ status: "decided" });
  });
  it("a standing blocking point refuses the approval with PLAN_BLOCKED_WORDS and writes nothing", async () => {
    const w = waiting(crit("blocking", 1, 2));
    const { result, after } = await decide(w);
    expect(result).toMatchObject({ status: "refused", reason: "invalid_outcome", detail: PLAN_BLOCKED_WORDS });
    expect(after.revision).toBe(w.revision);
    expect(after.decisions).toEqual(w.decisions);
  });
  it("a note does not lock Approve", async () => {
    const { result } = await decide(waiting(crit("note", 1, 2)));
    expect(result).toMatchObject({ status: "decided" });
  });
  it("a blocking point of an EARLIER plan version (revised, second check never landed) must not lock Approve", async () => {
    const critique = crit("blocking", 1, 1);
    expect(standingBlockingPoints(critique as never)).toBe(0); // the card says no standing problem
    const { result } = await decide(waiting(critique));
    expect(result).toMatchObject({ status: "decided" });
  });
});
