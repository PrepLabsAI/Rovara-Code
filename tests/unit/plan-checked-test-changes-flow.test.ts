// Plan-checked test changes, through the real review step on the task flow's fakes: the REVIEW start asks the code reviewer the question about the unplanned changes still open on this code, and the REVIEW end reads
// the answers: a yes is recorded and highlighted and clears the question, a no (or no answer) blocks the review with a finding the normal review loop returns to coding. Nothing is asked for code with no open question.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot, type WorkflowTestChanges } from "@agentx/contracts";
import { recordReviewed } from "../../packages/broker/src/core/build-step/results.js";
import { startReview } from "../../packages/broker/src/core/build-step/start.js";
import { developerCharge, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import type { OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { COMPANY, plain } from "../support/second-review-world.js";

const NOW = "2026-12-03T10:00:00.000Z";
const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const workspaceId = "0f1d2c3b-4a59-4687-8695-a4b3c2d1e0f9";
const code = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);

const asked: WorkflowTestChanges = { turnGiven: true, candidateDigest: code.digest, basis: "plan", asked: [{ test: "tests/test_importer.py", change: "remove", stated: "The request removes the importer." }] };

function workflowAt(testChanges: WorkflowTestChanges | undefined): WorkflowSnapshot {
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }),
    stage: "REVIEW", state: "WAITING", candidate: code,
    checkPolicy: { required: [{ id: "unit", label: "Unit", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [], proposed: [] },
    verification: { candidateDigest: code.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "unit", status: "PASS" }] },
    ...(testChanges === undefined ? {} : { testChanges }),
  });
}

/** A task waiting for its reviews, its workspace ready. */
async function seeded(testChanges: WorkflowTestChanges | undefined): Promise<Harness> {
  const h = createHarness({ companyId: COMPANY, audit: "recording" });
  await h.registerProject();
  const workflow = workflowAt(testChanges);
  await h.store.put({ item: {
    ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: COMPANY, developerId: "local-owner", provider: "local-owner", developerName: "Local owner", client: "test", project: "payments", title: "Add a retry flag",
    workspaceId, ownerKey: "local-owner", conversationId: randomUUID(), startingRevision: 1, charge: plain(developerCharge({ companyId: COMPANY, developerId: "local-owner" })), shared: false, createdAt: NOW, updatedAt: NOW, workflow: plain(workflow),
  } });
  await h.store.put({ item: { ...workspaceKey(COMPANY, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: COMPANY, orgId: COMPANY, ownerKey: "local-owner", projectName: "payments", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1,
    workspaceProject: "payments", workspaceCreatedAt: NOW, createdAt: NOW, updatedAt: NOW } });
  return h;
}

async function started(h: Harness): Promise<OperationRecord> {
  const row = { taskId, workflowRevision: (await readTask(h.deps, taskId))!.workflow!.revision };
  expect(await startReview(h.deps, row)).toBe("STARTED");
  const [operation] = (await workspaceOperations(h.deps, workspaceId)).filter((entry) => entry.workflowMode === "REVIEW");
  return operation!;
}

const report = (role: "CRITIC" | "SECURITY", operationId: string, more: Record<string, unknown> = {}) => ({
  operationId, candidateDigest: code.digest, role, provider: "anthropic", version: "claude-opus-5-5", status: "PASS", findings: [], readOnly: true, recordedAt: NOW, ...more,
});

/** The REVIEW operation ends; the code review reports these findings. */
async function ends(h: Harness, operation: OperationRecord, findings: Array<Record<string, unknown>>) {
  const result = {
    workflowCandidateRepositories: code.repositories,
    workflowReviews: [report("CRITIC", operation.id, { findings, status: findings.some((finding) => finding["advisory"] !== true) ? "FINDINGS" : "PASS" }), report("SECURITY", operation.id)],
  };
  const task = (await readTask(h.deps, taskId))!;
  await recordReviewed(h.deps, task, operation, { status: "SUCCEEDED", outcome: { kind: "reviewed", result } as never });
  return (await readTask(h.deps, taskId))!.workflow!;
}

describe("plan-checked test changes in the review step", () => {
  it("asks the code reviewer about the unplanned changes still open on this code, with the test named and how to answer", async () => {
    const h = await seeded(asked);
    const operation = await started(h);
    const prompt = JSON.stringify(operation.dispatch.payload);
    expect(prompt).toContain("TEST-CHANGE-YES");
    expect(prompt).toContain("tests/test_importer.py");
    expect(prompt).toContain("The request removes the importer.");
  });

  it("asks nothing when no test change is open for this code", async () => {
    for (const record of [undefined, { turnGiven: true, candidateDigest: code.digest }, { ...asked, candidateDigest: "f".repeat(64) }]) {
      const operation = await started(await seeded(record));
      expect(JSON.stringify(operation.dispatch.payload)).not.toContain("TEST-CHANGE");
    }
  });

  it("a yes passes the review, records the change as accepted with the reviewer's reason, and the question is closed", async () => {
    const h = await seeded(asked);
    const workflow = await ends(h, await started(h), [{ text: "TEST-CHANGE-YES: tests/test_importer.py :: the request removes the importer", origin: "INTRODUCED", advisory: true }]);
    expect(workflow.stage).not.toBe("IMPLEMENT");
    expect(workflow.state).not.toBe("BLOCKED");
    expect(workflow.testChanges?.accepted).toEqual([{ test: "tests/test_importer.py", change: "remove", why: "the request removes the importer" }]);
    expect(workflow.testChanges?.asked).toBeUndefined();
    expect(workflow.reviews?.find((review) => review.role === "CRITIC")?.status).toBe("PASS");
  });

  it("a no is a blocking finding: the normal review loop sends the code back to coding; nothing is accepted", async () => {
    const h = await seeded(asked);
    const workflow = await ends(h, await started(h), [{ text: "TEST-CHANGE-NO: tests/test_importer.py :: the request does not remove it", origin: "INTRODUCED" }]);
    const critic = workflow.reviews?.find((review) => review.role === "CRITIC");
    expect(critic?.status).toBe("FINDINGS");
    expect(critic?.findings?.[0]).toMatchObject({ origin: "INTRODUCED" });
    expect(workflow.testChanges?.accepted).toBeUndefined();
    // The normal review loop takes it from here: the code goes back to the coder.
    expect([workflow.stage, workflow.state]).toEqual(["IMPLEMENT", "READY"]);
  });

  it("no answer is a no: the review that would have passed sends the code back", async () => {
    const h = await seeded(asked);
    const workflow = await ends(h, await started(h), []);
    expect(workflow.reviews?.find((review) => review.role === "CRITIC")?.status).toBe("FINDINGS");
    // The normal review loop takes it from here: the code goes back to the coder.
    expect([workflow.stage, workflow.state]).toEqual(["IMPLEMENT", "READY"]);
  });

  it("a review for code with no open question is recorded exactly as before", async () => {
    const h = await seeded(undefined);
    const workflow = await ends(h, await started(h), []);
    expect(workflow.testChanges).toBeUndefined();
    expect(workflow.reviews?.find((review) => review.role === "CRITIC")?.status).toBe("PASS");
  });
});
