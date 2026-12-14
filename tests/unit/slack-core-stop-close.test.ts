// RR1214-3: a typed Slack stop on a core task that is not running (it waits for a plan, an answer or a review) is the web's Close, made through the same door, and the outcome is returned at once.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { BrokerRequest, BrokerResponse } from "../../packages/broker/src/handler.js";

import type * as boundary from "../../packages/broker/src/aws/engine-boundary.js";
import { closeCoreTaskAs, type CoreTaskEntry } from "../../packages/broker/src/aws/engine-boundary.js";

vi.mock("../../packages/broker/src/aws/engine-boundary.js", async (importOriginal) => ({ ...await importOriginal<typeof boundary>(), isCoreTask: async () => true }));

import { coreThreadStop } from "../../packages/broker/src/aws/slack-core-stop.js";

const TASK = randomUUID();
const table = { documentClient: { send: async () => ({}) }, tableName: "t" };
const shared = { taskId: TASK, project: "payments" } as never;
const binding = { projectName: "payments" };
const caller = async () => ({ developerId: "d".repeat(64), sessionId: "s", name: "Pat" });
const json = (statusCode: number, body: unknown): BrokerResponse => ({ statusCode, headers: {}, body: JSON.stringify(body) });
const offer = (id: string) => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 0 } });

/** A core entry whose task offers `offers`, answering the close door's confirm and the cancel route as given. */
function entryOf(offers: string[] | undefined, door: (body: Record<string, unknown>) => BrokerResponse) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const entry = {
    route: async (request: BrokerRequest) => {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      calls.push({ path: request.path, body });
      return request.path.endsWith("/cancel") ? json(200, { task: {} }) : door(body);
    },
    ...(offers === undefined ? {} : { taskActions: async () => offers.map(offer) }),
  } as unknown as CoreTaskEntry;
  return { entry, calls };
}

const confirmThenClose = (body: Record<string, unknown>) => body.confirmed === true ? json(200, { view: {} }) : json(200, { confirm: "Close this task", confirmDigest: "a".repeat(64), confirmLines: { title: "Close", lines: [], button: "Close task", danger: true } });

describe("a typed stop on a core task that is waiting", () => {
  it("closes it through the close door (confirm, then the yes on its digest) and says CLOSED, without asking the core to cancel a run", async () => {
    const { entry, calls } = entryOf(["task.close", "plan.approve"], confirmThenClose);
    expect(await coreThreadStop(table, entry, shared, binding, caller)).toEqual({ outcome: "CLOSED", taskId: TASK });
    expect(calls.map((call) => call.path)).toEqual([`/v1/dev/tasks/${TASK}/actions/task.close`, `/v1/dev/tasks/${TASK}/actions/task.close`]);
    expect(calls[1]?.body).toMatchObject({ confirmed: true, confirmDigest: "a".repeat(64) });
    expect(calls[0]?.body.requestId).toEqual(expect.any(String));
  });

  it("still cancels a running task: Stop is offered, so the core's stop runs as before", async () => {
    const { entry, calls } = entryOf(["task.stop", "task.close"], confirmThenClose);
    expect(await coreThreadStop(table, entry, shared, binding, caller)).toEqual({ outcome: "CANCEL_REQUESTED", taskId: TASK });
    expect(calls.map((call) => call.path)).toEqual([`/v1/dev/tasks/${TASK}/cancel`]);
  });

  it("keeps the old stop where the offers cannot be read", async () => {
    const { entry, calls } = entryOf(undefined, confirmThenClose);
    expect(await coreThreadStop(table, entry, shared, binding, caller)).toEqual({ outcome: "CANCEL_REQUESTED", taskId: TASK });
    expect(calls.map((call) => call.path)).toEqual([`/v1/dev/tasks/${TASK}/cancel`]);
  });

  it("sends a close that needs a choice about unpublished work to the web, and closes nothing", async () => {
    const { entry, calls } = entryOf(["task.close"], () => json(200, { confirm: "Close this task", confirmDigest: "b".repeat(64), fields: [{ kind: "choice", id: "discard", label: "Unpublished work" }] }));
    expect(await coreThreadStop(table, entry, shared, binding, caller)).toEqual({ outcome: "CLOSE_ON_WEB", taskId: TASK });
    expect(calls).toHaveLength(1);
  });

  it("a refused close is the not-the-owner answer", async () => {
    const { entry } = entryOf(["task.close"], () => json(403, { error: { code: "FORBIDDEN", message: "no" } }));
    expect(await coreThreadStop(table, entry, shared, binding, caller)).toEqual({ outcome: "NOT_OWNER" });
  });

  it("closeCoreTaskAs refuses a missing entry and a bad id", async () => {
    expect(await closeCoreTaskAs(undefined, { developerId: "d", sessionId: "s", name: "n" }, TASK)).toBe("refused");
    const { entry } = entryOf(["task.close"], confirmThenClose);
    expect(await closeCoreTaskAs(entry, { developerId: "d", sessionId: "s", name: "n" }, "not-a-task")).toBe("refused");
  });
});
