// PRICING PR 12 review: the task limit freezes through the REAL plan decision (the workflow subject the decision service builds, the engine's own approve move), not only through hand-made stage pairs.
// The decision's task write carries `taskLimitMicros` (the ceiling, or twice a larger plan's up-to figure) and the plan's figures rewritten to it; a request for changes carries neither; a plan with no estimate writes no limit.
import { describe, expect, it } from "vitest";
import { createWorkflowSnapshot, submitWorkflowArtifact, type JsonValue, type WorkflowSnapshot } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { createWorkflowDocumentSubject, workflowTaskKey } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import { limitOnApproval, taskLimitFreezeOps } from "../../packages/broker/src/core/task-flow/task-limit.js";

const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e7";
const PLAN = "c".repeat(64);

function waiting(): WorkflowSnapshot {
  const initial = createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: "2026-11-09T09:59:00.000Z" });
  return submitWorkflowArtifact(initial, {
    expectedRevision: initial.revision, now: "2026-11-09T10:00:00.000Z",
    artifact: { id: "plan-v1", type: "plan", version: 1, sha256: PLAN, producer: "agentx-planner", objectKey: `tasks/${TASK}/plan-v1.md`, createdAt: "2026-11-09T10:00:00.000Z", format: "markdown" },
  });
}

async function decide(runEstimate: Record<string, unknown> | undefined, outcome: "approve" | "request_changes", maximumUsd = 20) {
  const workflow = waiting();
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...workflowTaskKey(TASK), orgId: TEST_COMPANY, companyId: TEST_COMPANY, project: "web", ...(runEstimate === undefined ? {} : { runEstimate: runEstimate as JsonValue }), workflow: JSON.parse(JSON.stringify(workflow)) as JsonValue } });
  const subject = createWorkflowDocumentSubject({ store, riskOf: () => "low", decidedTaskOps: taskLimitFreezeOps({ taskMaximumUsd: async () => maximumUsd }) });
  const loaded = (await subject.load(TEST_COMPANY, TASK))!;
  const attempt = { companyId: TEST_COMPANY, kind: subject.kind, subjectId: TASK, requestId: "11111111-1111-4111-8111-111111111112", outcome, seen: { revision: workflow.revision, artifactDigest: PLAN }, reason: "ok", credentials: [], details: {} };
  const applied = await subject.apply(loaded, attempt, [testOwnerPrincipal({ companyId: TEST_COMPANY })], "2026-11-09T10:05:00.000Z") as unknown as { ops: ReadonlyArray<{ path: readonly string[]; value?: unknown }>; result: { workflow: WorkflowSnapshot } };
  const field = (name: string) => applied.ops.find((op) => op.path.length === 1 && op.path[0] === name)?.value;
  return { after: applied.result.workflow, taskLimitMicros: field("taskLimitMicros"), runEstimate: field("runEstimate") as Record<string, unknown> | undefined };
}

const PLANNED = { lowUsd: 0.97, highUsd: 2.98, runLimitUsd: 5.96, stopAtUsd: 5.96, basis: "default", samples: 0 };

describe("the task limit an approved plan sets is written in the approval's own task write", () => {
  it("the engine's approve move is the transition the freeze waits for: the write carries the limit and the plan's figures say the same", async () => {
    const { after, taskLimitMicros, runEstimate } = await decide(PLANNED, "approve");
    expect(after).toMatchObject({ stage: "IMPLEMENT", state: "READY" });
    // A small plan leaves the task the $10 ceiling it started with: the estimate no longer sets the limit.
    expect(taskLimitMicros).toBe(10_000_000);
    expect(runEstimate).toMatchObject({ lowUsd: 0.97, highUsd: 2.98, runLimitUsd: 10, stopAtUsd: 10 });
  });

  it("a plan whose up-to figure is above half the ceiling raises the limit to twice that figure, in the same write", async () => {
    const { taskLimitMicros, runEstimate } = await decide({ lowUsd: 6, highUsd: 12, runLimitUsd: 24, stopAtUsd: 24, basis: "default", samples: 0 }, "approve", 50);
    expect(taskLimitMicros).toBe(24_000_000);
    expect(runEstimate).toMatchObject({ highUsd: 12, runLimitUsd: 24, stopAtUsd: 24 });
  });

  it("the maximum read AT approval binds: the install's safety net lowered since the plan was written lowers the limit", async () => {
    const { taskLimitMicros, runEstimate } = await decide(PLANNED, "approve", 4);
    expect(taskLimitMicros).toBe(4_000_000);
    expect(runEstimate).toMatchObject({ runLimitUsd: 4, stopAtUsd: 4 });
  });

  it("a request for changes freezes nothing, and an approved plan with no estimate freezes nothing", async () => {
    const sentBack = await decide(PLANNED, "request_changes");
    expect(sentBack.after.stage).not.toBe("IMPLEMENT");
    expect(sentBack.taskLimitMicros).toBeUndefined();
    const noEstimate = await decide(undefined, "approve");
    expect(noEstimate.after).toMatchObject({ stage: "IMPLEMENT", state: "READY" });
    expect(noEstimate.taskLimitMicros).toBeUndefined();
  });
});

// LIM review (12-23): `limitOnApproval` was cut out of `taskLimitFreezeOps` for the plan card to share. The approval's write must be the old formula exactly (cap, else stored limit, else bootstrap; maximum read the same way), whatever the reads give.
describe("the approval's limit is the one the card says: the extraction changed nothing", () => {
  const oldWrite = async (estimate: { highUsd: number }, cap: number | "throws" | undefined, maximum: number | "throws" | undefined, storedMicros: number | undefined) => {
    const { limitAfterApproval } = await import("../../packages/broker/src/core/cost/estimate.js");
    const read = async (value: number | "throws" | undefined) => value === "throws" ? (async () => { throw new Error("unreadable"); })().catch(() => undefined) : value;
    const maxUsd = await read(maximum);
    const stored = typeof storedMicros === "number" ? storedMicros / 1_000_000 : undefined;
    const current = (await read(cap)) ?? stored;
    return limitAfterApproval(estimate, { currentLimitUsd: current, maximumUsd: maxUsd });
  };
  it("over a grid of plans, caps, maxima, stored limits and failed reads it gives the figure the old code gave, and says what it is", async () => {
    const highs = [0, 0.01, 2.98, 4.99, 5, 5.01, 10.42, 24.99, 25, 123.456, 499.99, 500, 999.99, 1500];
    const values: Array<number | "throws" | undefined> = [undefined, "throws", 1, 10, 15, 20.84, 50, 700, 1000];
    let seen = 0;
    for (const highUsd of highs) for (const cap of values) for (const maximum of values) for (const storedMicros of [undefined, 12_500_000]) {
      const flow = { taskCapUsd: async () => { if (cap === "throws") throw new Error("unreadable"); return cap; }, taskMaximumUsd: async () => { if (maximum === "throws") throw new Error("unreadable"); return maximum; } };
      const task = { ...(storedMicros === undefined ? {} : { taskLimitMicros: storedMicros }) } as never;
      const expected = await oldWrite({ highUsd }, cap, maximum, storedMicros);
      const got = await limitOnApproval(flow, task, { highUsd });
      expect(got?.raised).toEqual(expected);
      expect(got?.unreadable ?? false).toBe(expected === undefined ? false : cap === "throws" || maximum === "throws");
      // The write is the figure, in micro-dollars and in the plan's own numbers.
      const ops = await taskLimitFreezeOps(flow)({ task: { runEstimate: { highUsd }, ...(storedMicros === undefined ? {} : { taskLimitMicros: storedMicros }) } as never, before: { stage: "PLAN" } as never, after: { stage: "IMPLEMENT", state: "READY" } as never });
      if (expected !== undefined) {
        const set = (name: string) => (ops as unknown as Array<{ path: readonly string[]; value?: unknown }>).find((op) => op.path.length === 1 && op.path[0] === name)?.value;
        expect(set("taskLimitMicros")).toBe(expected.micros);
        expect((set("runEstimate") as { runLimitUsd: number }).runLimitUsd).toBe(expected.usd);
        seen += 1;
      }
    }
    expect(seen).toBeGreaterThan(500);
  });
});
