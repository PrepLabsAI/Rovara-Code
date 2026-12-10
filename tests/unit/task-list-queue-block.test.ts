// A list row of a task that waits for a place carries its queue block (`queue`: place, cause, sentence, holders) even when `standing=0` leaves the status out, for a start that waits and for a resumed run that waits for a place.
// A row of any other task costs no queue read; a deployment with no queue read (an older Code) leaves the block out and the row is as it was.
import { describe, expect, it } from "vitest";
import { DeveloperTaskListQueueSchema, queuedWords } from "@agentx/contracts";
import { routeDeveloperTaskRequest } from "../../packages/broker/src/aws/developer-tasks.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { membershipReadFailed } from "../../packages/broker/src/core/membership-read.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const DEV = "d".repeat(64);
const caller = { developerId: DEV, sessionId: "s", name: "Maya" } as never;
const QUEUED = "11111111-1111-4111-8111-111111111111";
const RESUMED = "22222222-2222-4222-8222-222222222222";
const RUNNING = "33333333-3333-4333-8333-333333333333";

function seed(db: FakeDynamoDb, taskId: string, at: string, status: string, extra: Record<string, unknown> = {}) {
  const meta = { pk: `DEVTASK#${taskId}`, sk: "META", entityType: "DEVELOPER_TASK", taskId, developerId: DEV, companyId: COMPANY, title: `task ${taskId.slice(0, 2)}`, project: "payments", createdAt: at, updatedAt: at, shared: false, ...extra };
  db.set(meta);
  db.set({ ...meta, pk: `DEVELOPER#${DEV}`, sk: `TASK#${at}#${taskId}`, entityType: "DEVELOPER_TASK_INDEX", status });
  db.set({ ...coreTaskMarkKey(taskId), entityType: "TASK_ENGINE", coreEngine: { engine: "core", areas: { merge: "core", build: "core", flow: "core" }, flags: "cc=on", stampedAt: at } });
}

const BLOCK = { position: 2, reason: "all_need_you", words: queuedWords(2, { reason: "all_need_you", open: 2 }), holders: [{ taskId: "h1", title: "stuck", needsPerson: true }, { taskId: "h2", title: "also stuck", needsPerson: true }] };

function world() {
  const db = new FakeDynamoDb();
  seed(db, QUEUED, "2026-11-01T01:00:00.000Z", "STARTING", { queued: { at: "2026-11-01T01:00:00.000Z" } });
  seed(db, RESUMED, "2026-11-01T02:00:00.000Z", "RUNNING", { placeWaiting: { at: "2026-11-01T02:00:00.000Z", operationId: "op" } });
  seed(db, RUNNING, "2026-11-01T03:00:00.000Z", "RUNNING");
  const calls = { queue: [] as string[], standing: [] as string[] };
  const coreTasks = {
    route: async () => ({ statusCode: 404, headers: {}, body: "{}" }),
    taskMoney: async () => ({ costUsd: 0, runLimitUsd: 5 }),
    taskReadable: async () => true,
    taskStanding: async (_caller: unknown, taskId: string) => { calls.standing.push(taskId); return undefined; },
    taskQueue: async (_caller: unknown, taskId: string) => { calls.queue.push(taskId); return BLOCK; },
  };
  return { db, calls, coreTasks };
}

function list(db: FakeDynamoDb, coreTasks: unknown, query: string) {
  const taskReaderPerson = async () => ({ name: "Maya", projectMember: true });
  return routeDeveloperTaskRequest({ documentClient: db, tableName: "state", companyId: COMPANY, developer: {}, taskReaderPerson, coreTasks } as never, caller,
    { method: "GET", path: `/v1/dev/tasks${query}`, headers: {} } as never, new URL(`/v1/dev/tasks${query}`, "https://agentx.invalid")) as Promise<{ tasks: Array<Record<string, unknown> & { taskId: string }> }>;
}

describe("the queue block on a list row", () => {
  it("is carried by a start that waits and by a resumed run that waits, and by no other row", async () => {
    const { db, calls, coreTasks } = world();
    const page = await list(db, coreTasks, "?limit=50&detail=1");
    const byId = Object.fromEntries(page.tasks.map((task) => [task.taskId, task]));
    expect(byId[QUEUED]?.["queue"]).toEqual(BLOCK);
    expect(byId[RESUMED]?.["queue"]).toEqual(BLOCK);
    expect(byId[RUNNING]).not.toHaveProperty("queue");
    expect([...calls.queue].sort()).toEqual([QUEUED, RESUMED].sort());
    expect(DeveloperTaskListQueueSchema.safeParse(byId[QUEUED]?.["queue"]).success).toBe(true);
  });

  it("is carried even when standing=0 skips the status, and the status is not read", async () => {
    const { db, calls, coreTasks } = world();
    const page = await list(db, coreTasks, "?limit=50&detail=1&standing=0");
    const byId = Object.fromEntries(page.tasks.map((task) => [task.taskId, task]));
    expect(byId[QUEUED]?.["queue"]).toEqual(BLOCK);
    expect(byId[QUEUED]).not.toHaveProperty("statusView");
    expect(byId[QUEUED]).not.toHaveProperty("standing");
    expect(calls.standing).toEqual([]);
  });

  it("is left out of the ordinary list, which carries no detail", async () => {
    const { db, calls, coreTasks } = world();
    const page = await list(db, coreTasks, "?limit=50");
    for (const task of page.tasks) expect(task).not.toHaveProperty("queue");
    expect(calls.queue).toEqual([]);
  });

  it("is left out where the deployment has no queue read (an older Code), and the row keeps what it had", async () => {
    const { db, coreTasks } = world();
    const { taskQueue: _unused, ...older } = coreTasks;
    void _unused;
    const page = await list(db, older, "?limit=50&detail=1");
    const queued = page.tasks.find((task) => task.taskId === QUEUED)!;
    expect(queued).not.toHaveProperty("queue");
    expect(queued).toMatchObject({ taskId: QUEUED, status: "STARTING", costUsd: 0, runLimitUsd: 5 });
  });

  it("is left out when the queue read answers nothing, and a failed membership read is the retryable error", async () => {
    const { db, coreTasks } = world();
    const none = await list(db, { ...coreTasks, taskQueue: async () => undefined }, "?limit=50&detail=1");
    expect(none.tasks.find((task) => task.taskId === QUEUED)).not.toHaveProperty("queue");
    await expect(list(db, { ...coreTasks, taskQueue: async () => { throw membershipReadFailed(); } }, "?limit=50&detail=1")).rejects.toHaveProperty("code");
  });
});
