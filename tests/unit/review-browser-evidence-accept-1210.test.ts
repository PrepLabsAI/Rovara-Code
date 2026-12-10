// TE-H1 stage 3: the review operation's dispatch (prompt and payload) is stored inline in the operation row, one DynamoDB item (400 KB), when the review is accepted. With the plan, the checks and the note at their own maxima
// the pictures (200 000 base64 characters) would push it past the limit and the review would retry for ever, so the pictures are left out at accept time and the pages stay.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { change, DEVELOPER_INSTRUCTIONS_MAX_BYTES, REVIEW_BROWSER_IMAGES_MAX_BASE64, WORKFLOW_PLAN_MAX_BYTES, type ReviewBrowserEvidence } from "@agentx/contracts";
import { reviewWorld, startReviewStep, TASK_ID, workflowAt, CODE } from "../support/f4-pins-world.js";
import { plain } from "../support/second-review-world.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { startReview } from "../../packages/broker/src/core/build-step/start.js";
import { REVIEW_DISPATCH_PICTURES_MAX_BYTES } from "../../packages/broker/src/core/build-step/review-context.js";

const route = (index: number) => `/${"r".repeat(70)}${String(index)}`;
const evidenceWith = (base64Total: number): ReviewBrowserEvidence => {
  const per = base64Total / 6;
  return {
    pages: [0, 1, 2].map((index) => ({ route: route(index), status: "shown" as const, consoleErrors: { before: 0, after: 1 } })),
    images: Array.from({ length: 6 }, (_unused, index) => ({ route: route(index % 3), side: index < 3 ? "after" as const : "before" as const, jpegBase64: "A".repeat(per) })),
  };
};

/** A review ready to start with the plan, the checks and the retry note at their maxima, and the browser evidence the test gives. */
async function maximalReview(evidence: ReviewBrowserEvidence) {
  const w = await reviewWorld({ mode: "off" });
  const planBytes = Buffer.from(`# Approved plan\n${"p".repeat(WORKFLOW_PLAN_MAX_BYTES - 40)}\n`);
  const planSha = createHash("sha256").update(planBytes).digest("hex");
  const command = (index: number) => ({ cwd: "repo/demo", executable: "npm", args: ["test", `${String(index)}${"x".repeat(1_100)}`], timeoutSeconds: 30 });
  const required = Array.from({ length: 64 }, (_unused, index) => ({ id: `r${String(index)}`, label: `${"L".repeat(78)}${String(index % 10)}`, command: command(index) }));
  const optional = Array.from({ length: 20 }, (_unused, index) => ({ id: `o${String(index)}`, label: `${"O".repeat(78)}${String(index % 10)}`, command: command(index) }));
  const flow = workflowAt({
    checkPolicy: { required, optional, selectedOptionalIds: optional.map((check) => check.id), proposed: [] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: "2026-11-09T10:00:00.000Z", results: [...required, ...optional].map((check) => ({ checkId: check.id, status: "PASS" })) },
    artifacts: [{ id: "plan", type: "plan", version: 1, objectKey: "plan.md", sha256: planSha, producer: "op-plan", createdAt: "2026-11-09T10:00:00.000Z" }],
    decisions: [{ requestId: "11111111-1111-4111-8111-111111111111", workflowRevision: 1, decision: "APPROVE", actorId: "a".repeat(64), actorRole: "TASK_OWNER", reason: "Approved", artifactDigest: planSha, at: "2026-11-09T10:00:00.000Z" }],
    earlierReview: { findings: Array.from({ length: 20 }, () => ({ role: "CRITIC", text: "e".repeat(600), file: "f".repeat(500), line: 10_000_000 })) },
  });
  await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", plain(flow)), change.set("requestText", "q".repeat(4_000))] });
  w.h.deps.artifacts = { get: async () => planBytes };
  w.h.deps.reviewBrowserEvidence = async () => evidence;
  const logs: Array<Record<string, unknown>> = [];
  w.h.deps.log = (entry) => { logs.push(entry); };
  return { w, logs };
}

describe("the review operation's stored dispatch stays under the item limit", () => {
  it("leaves the pictures out when plan, checks, note and pictures at their maxima would pass the bound, keeps the pages, and the operation is accepted", async () => {
    const { w, logs } = await maximalReview(evidenceWith(REVIEW_BROWSER_IMAGES_MAX_BASE64));
    const note = "n".repeat(DEVELOPER_INSTRUCTIONS_MAX_BYTES);
    const task = (await readTask(w.h.deps, TASK_ID))!;
    const result = await startReview(w.h.deps, { taskId: TASK_ID, workflowRevision: task.workflow!.revision }, { manual: { requestId: "22222222-2222-4222-8222-222222222222", note, extra: [] } });
    expect(result).not.toBe("STALE");
    const [operation] = (await workspaceOperations(w.h.deps, task.workspaceId)).filter((entry) => entry.workflowMode === "REVIEW");
    expect(operation).toBeDefined();
    const stored = JSON.stringify(operation!.dispatch);
    expect(Buffer.byteLength(stored, "utf8")).toBeLessThan(400_000);
    const payload = operation!.dispatch.payload as { workflowReviewContext?: { browserEvidence?: ReviewBrowserEvidence }; workflowReviewPlan?: unknown; workflowReviewChecks?: { checks: unknown[] } };
    // The plan and the checks are in the payload at their maxima; the pictures are gone and the pages stay.
    expect(payload.workflowReviewPlan).toBeDefined();
    expect(payload.workflowReviewChecks?.checks).toHaveLength(84);
    expect(payload.workflowReviewContext?.browserEvidence).toEqual({ pages: evidenceWith(REVIEW_BROWSER_IMAGES_MAX_BASE64).pages });
    expect(stored).not.toContain("AAAAAAAAAAAAAAAA");
    expect(logs).toContainEqual(expect.objectContaining({ event: "task_flow.review_pictures_omitted_at_accept", taskId: TASK_ID }));
  });

  it("without the pictures this dispatch is under the bound, and with them it would not be: the bound is what keeps the row storable", async () => {
    const { w } = await maximalReview(evidenceWith(REVIEW_BROWSER_IMAGES_MAX_BASE64));
    const note = "n".repeat(DEVELOPER_INSTRUCTIONS_MAX_BYTES);
    const task = (await readTask(w.h.deps, TASK_ID))!;
    await startReview(w.h.deps, { taskId: TASK_ID, workflowRevision: task.workflow!.revision }, { manual: { requestId: "22222222-2222-4222-8222-222222222222", note, extra: [] } });
    const [operation] = (await workspaceOperations(w.h.deps, task.workspaceId)).filter((entry) => entry.workflowMode === "REVIEW");
    const without = Buffer.byteLength(JSON.stringify(operation!.dispatch), "utf8");
    expect(without).toBeLessThanOrEqual(REVIEW_DISPATCH_PICTURES_MAX_BYTES);
    expect(without + REVIEW_BROWSER_IMAGES_MAX_BASE64).toBeGreaterThan(400_000);
  });

  it("keeps the pictures when the dispatch stays under the bound with them", async () => {
    const small = evidenceWith(12_000);
    const w = await reviewWorld({ mode: "off" });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", plain(workflowAt())), change.set("requestText", "Fix it")] });
    w.h.deps.reviewBrowserEvidence = async () => small;
    const logs: Array<Record<string, unknown>> = [];
    w.h.deps.log = (entry) => { logs.push(entry); };
    const { operation } = await startReviewStep(w.h);
    const payload = operation!.dispatch.payload as { workflowReviewContext?: { browserEvidence?: ReviewBrowserEvidence } };
    expect(payload.workflowReviewContext?.browserEvidence).toEqual(small);
    expect(logs.some((entry) => entry["event"] === "task_flow.review_pictures_omitted_at_accept")).toBe(false);
  });
});
