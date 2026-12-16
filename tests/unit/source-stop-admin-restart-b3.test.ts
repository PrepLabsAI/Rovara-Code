// Owner decision 2026-12-16 (B3 + B5-HOLDS): a company owner or admin who is NOT the task's owner presses Continue at a project's paused own AI account (`customer_source`): it clears the pause AND restarts the step.
//   - only at that stop kind; any other retry stays the owner's (the owner loader);
//   - only a live company owner or admin (the loader refuses anyone else, a script token, or a task no longer at that stop);
//   - audited with the person who pressed as the actor, before the step is started;
//   - the step runs as the owner's retry does (the acting key is the task owner's, as the broker's own retries use).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkflowSnapshotSchema, blockWorkflow, createWorkflowSnapshot, stopWords, type AuditEvent } from "@agentx/contracts";
import type { PressContext, SourceStopHost, SourceStopRow, Standing } from "../../packages/broker/src/core/task-actions/types.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import type { OwnerLoad } from "../../packages/broker/src/core/task-flow/owner-round.js";

const parity = vi.hoisted(() => ({ calls: [] as Array<{ action: string; load: OwnerLoad | undefined }>, stored: undefined as TaskRecord | undefined }));
vi.mock("../../packages/broker/src/core-host/parity-task-actions.js", () => ({
  runParityTaskAction: async (_deps: unknown, _options: unknown, _caller: unknown, _taskId: string, action: string, _value: unknown, load?: OwnerLoad) => { parity.calls.push({ action, load }); },
}));
vi.mock("../../packages/broker/src/core/task-flow/reads.js", async (importOriginal) => ({ ...(await importOriginal<object>()), readTask: async () => parity.stored }));

const { performStepRetry } = await import("../../packages/broker/src/core/task-actions/effects/moves.js");
const { mayContinueSourceStop } = await import("../../packages/broker/src/core/task-actions/effects/source-stop.js");
const { taskOwnerKey } = await import("../../packages/broker/src/developer/task-records.js");

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const TASK_ID = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const at = "2026-12-16T03:00:00.000Z";
const running = () => WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: TASK_ID, ownerId: "a".repeat(64), now: at }), stage: "PLAN", state: "RUNNING" });
const taskAt = (limit: string): TaskRecord => ({
  taskId: TASK_ID, companyId: COMPANY, project: "payments", developerId: "owner-1", workspaceId: "ws-1",
  workflow: blockWorkflow(running(), stopWords({ limit: limit as never }), at, { stop: { limit } }),
} as unknown as TaskRecord);
const STOP: SourceStopRow = { source: "bedrock_byo", routeClass: "agent", project: "payments", stopId: "stop-1" };
const ADMIN: Standing = { kind: "admin" };
const ADMIN_OWNER: Standing = { kind: "owner", acting: { actorId: "k" }, admin: true };
const MEMBER_OWNER: Standing = { kind: "owner", acting: { actorId: "k" }, admin: false };

function press(standing: Standing | undefined, task = taskAt("customer_source")) {
  const audits: AuditEvent[] = [], log: string[] = [];
  const host: SourceStopHost = { list: async () => [STOP], continue: async () => { log.push("continue"); return "continued"; }, wait: async () => undefined };
  const deps = {
    companyId: COMPANY, now: () => new Date(at),
    audit: { record: async (event: AuditEvent) => { log.push(`audit:${JSON.stringify(event.details?.["outcome"])}`); audits.push(event); }, stage: () => [] },
    access: { checkStep: async () => ({ allowed: true, owner: { personId: "owner-1" } }) },
  };
  const ctx: PressContext = {
    env: { deps: deps as never, options: {}, sourceStops: host }, deps: deps as never, via: "page",
    caller: { principal: { personId: "admin-1", companyId: COMPANY } as never, companyRole: standing?.kind === "admin" || (standing?.kind === "owner" && standing.admin) ? "admin" : "member" },
    task, standing, binding: { revision: 1 }, requestId: "press-1", values: {},
  };
  parity.stored = task;
  return { ctx, audits, log, deps };
}

beforeEach(() => { parity.calls.length = 0; });

describe("Continue at a paused own AI account, by a company owner or admin who does not own the task", () => {
  it("clears the pause, audits the restart with the admin as actor, and restarts the step as the owner's retry", async () => {
    const { ctx, audits, log, deps } = press(ADMIN);
    expect(await performStepRetry(ctx)).toEqual({ status: "started" });
    expect(log).toEqual(["audit:\"requested\"", "continue", "audit:\"step_restarted\""]);
    expect(audits[1]).toMatchObject({ action: "company.source_stop_continued", actor: { type: "person", id: "admin-1" }, subject: { type: "task", id: TASK_ID }, details: { outcome: "step_restarted", basis: "company-admin" } });
    expect(parity.calls).toHaveLength(1);
    const load = parity.calls[0]!.load!;
    expect(load).toBeTypeOf("function");
    // The step runs as the owner's: the acting key is the task owner's, never the admin's.
    await expect(load(deps as never, ctx.caller, TASK_ID)).resolves.toMatchObject({ task: { taskId: TASK_ID }, acting: { actorId: taskOwnerKey("owner-1", TASK_ID) } });
  });

  it("the loader refuses a task that moved off that stop since, and a script token", async () => {
    const { ctx, deps } = press(ADMIN);
    await performStepRetry(ctx);
    const load = parity.calls[0]!.load!;
    parity.stored = taskAt("org");
    await expect(load(deps as never, ctx.caller, TASK_ID)).rejects.toMatchObject({ code: "FORBIDDEN" });
    parity.stored = taskAt("customer_source");
    await expect(load(deps as never, { ...ctx.caller, scriptToken: {} as never }, TASK_ID)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a member (even the task's owner) may not: refused before anything is cleared, written or started", async () => {
    expect(mayContinueSourceStop("step.retry", MEMBER_OWNER, taskAt("customer_source"))).toBe(false);
    expect(mayContinueSourceStop("step.retry", { kind: "reader" }, taskAt("customer_source"))).toBe(false);
    const { ctx, log } = press(MEMBER_OWNER);
    await expect(performStepRetry(ctx)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(log).toEqual([]);
    expect(parity.calls).toEqual([]);
  });

  it("the task's owner who is a company admin: clears the pause and retries exactly as before (the owner loader, no restart record)", async () => {
    const { ctx, log } = press(ADMIN_OWNER);
    expect(await performStepRetry(ctx)).toEqual({ status: "started" });
    expect(log).toEqual(["audit:\"requested\"", "continue"]);
    expect(parity.calls).toEqual([{ action: "workflow/retry", load: undefined }]);
  });

  it("any other stop: the owner's retry, untouched (an admin who is not the owner gets no admin loader)", async () => {
    expect(mayContinueSourceStop("step.retry", ADMIN, taskAt("org"))).toBeUndefined();
    expect(mayContinueSourceStop("step.retry", ADMIN, taskAt("customer_source_held"))).toBeUndefined();
    const { ctx, log } = press(ADMIN_OWNER, taskAt("org"));
    await performStepRetry(ctx);
    expect(log).toEqual([]);
    expect(parity.calls).toEqual([{ action: "workflow/retry", load: undefined }]);
  });
});
