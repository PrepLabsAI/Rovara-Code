// APPROVE-SPEED-1208: on beta, one Approve press from Slack took ~20 s on the broker (a 19.8 s invoke, 2,349 store reads in its trace). The plan card's facts were read with `sources.list(caller, new Set())`: every task
// the person has (up to 500), each read and judged, to find ONE card; and the registry asked for the facts three times per press (offered, described, performed). A press is about one task: the facts are read for that task
// ALONE (`only`) and ONCE per press.
import { describe, expect, it, vi } from "vitest";
import type { CoreRuntime } from "../../packages/broker/src/core-host/core-runtime.js";
import type { CoreDevWiring } from "../../packages/broker/src/core-host/dev-routes.js";
import { planHostFor } from "../../packages/broker/src/core-host/task-action-routes.js";
import type { DecisionItem } from "../../packages/broker/src/core/decisions/project.js";
import type { ActionCaller } from "../../packages/broker/src/core/task-actions/index.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";

const TASK = "8b579b4b-eaa7-4bf2-87bf-6da86b97c9e6";
const COMPANY = "org_88isms2r7kmihd3t3beq";
const DIGEST = "a".repeat(64);
const planItem = (taskId: string): DecisionItem => ({
  subjectId: taskId, taskId, revealMoney: true, project: "web", title: "Add retry", createdAt: "2026-12-08T10:00:00.000Z", contentVersion: DIGEST, binding: { revision: 4, artifactDigest: DIGEST },
  openPath: `/app/tasks/${taskId}`, kind: "approve_plan", path: "quick", files: ["src/retry.ts"], claims: 1, untestedClaims: 0,
});

const caller = { principal: { personId: "person-1", companyId: COMPANY, provider: "clerk", displayName: "Owner" }, companyRole: "owner" } as unknown as ActionCaller;
const task = (taskId: string): TaskRecord => ({ taskId } as unknown as TaskRecord);

const listing = (items: readonly DecisionItem[]) => vi.fn<(...args: unknown[]) => Promise<readonly DecisionItem[]>>(async () => items);

function hostWith(list: (...args: unknown[]) => Promise<readonly DecisionItem[]>) {
  const sources = { list, locks: vi.fn(async () => ({})) };
  const runtime = { companyId: COMPANY, flow: { deps: { audit: {} } } } as unknown as CoreRuntime;
  const wiring = { decisions: { sources } } as unknown as CoreDevWiring;
  const presser = { conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.2" }, actor: { channel: "slack", tenant: "T1", userId: "U1" } };
  return planHostFor({ runtime, wiring, chat: {} as never, presser, fence: [] });
}

describe("the plan facts of an Approve press", () => {
  it("asks the decision source for the pressed task alone, never for the person's whole list", async () => {
    const list = listing([planItem(TASK)]);
    const facts = await hostWith(list).facts(caller, task(TASK));
    expect(facts?.risk).toBeDefined();
    expect(facts?.filesTouched).toBe(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0]?.[2]).toEqual({ subjectId: TASK });
  });

  it("reads them once for the whole press, however many steps of it ask (offered, described, performed)", async () => {
    const list = listing([planItem(TASK)]);
    const host = hostWith(list);
    const [first, second, third] = [await host.facts(caller, task(TASK)), await host.facts(caller, task(TASK)), await host.facts(caller, task(TASK))];
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("keeps the answer per task, and reads again after a read that failed", async () => {
    const other = "11111111-1111-4111-8111-111111111111";
    const list = vi.fn<(...args: unknown[]) => Promise<readonly DecisionItem[]>>()
      .mockRejectedValueOnce(new Error("store throttled"))
      .mockImplementation(async (...args: unknown[]) => [planItem((args[2] as { subjectId: string }).subjectId)]);
    const host = hostWith(list);
    await expect(host.facts(caller, task(TASK))).rejects.toThrow("store throttled");
    await expect(host.facts(caller, task(TASK))).resolves.toBeDefined();
    await expect(host.facts(caller, task(other))).resolves.toBeDefined();
    expect(list.mock.calls.map((call) => (call[2] as { subjectId: string }).subjectId)).toEqual([TASK, TASK, other]);
  });

  it("answers nothing for a task that has no waiting plan card", async () => {
    expect(await hostWith(listing([])).facts(caller, task(TASK))).toBeUndefined();
  });
});
