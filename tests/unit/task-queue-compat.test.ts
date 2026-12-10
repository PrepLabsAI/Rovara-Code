// Released CLI and MCP clients parse the task read strictly (`DeveloperTaskResponseSchema`), and a list row with their own schema. A queued task's new data must never make them throw: the task read's `queue` keeps exactly the
// shape it had on mainline, and the cause and the holders are fields of their own that an older schema ignores; the list row's new `queue` block is a key the older row schema does not name.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DeveloperTaskDetailedListResponseSchema, DeveloperTaskListDetailSchema, DeveloperTaskListItemSchema, DeveloperTaskResponseSchema, DeveloperTaskViewSchema,
} from "@agentx/contracts";

/** The task read's `queue` exactly as mainline had it before the queue block (packages/contracts/src/developer-tasks.ts at 5d328d5aa): strict, with no cause and no session. */
const MAINLINE_QUEUE = z.object({
  position: z.number().int().positive(), words: z.string().max(200).optional(), aheadOf: z.array(z.string().max(320)).max(20),
  holding: z.array(z.object({ taskId: z.string().min(1).max(100), title: z.string().max(320), needsPerson: z.boolean() }).strict()).max(20).optional(),
}).strict().optional();

const base = {
  taskId: "6f9d0c1e-2b3a-4c5d-8e7f-001122334455", title: "Waits", project: "payments", status: "STARTING", shared: false, client: "cli", createdAt: "2026-12-09T10:00:00.000Z", updatedAt: "2026-12-09T10:00:00.000Z",
  startingRevision: 1, events: [],
};
const NEW_QUEUE = { position: 2, words: "Queued (2nd in line). Your 20 open tasks are all waiting on you. Approve, merge or close one and this starts.", aheadOf: ["Add a retry"], holding: [{ taskId: "t1", title: "Fix refunds", needsPerson: true }] };
const NEW_FIELDS = { queueReason: "all_need_you", queueHolders: [{ taskId: "t1", sessionId: "ses_aaaaaaaaaaaaaaaaaaaa", title: "Fix refunds", needsPerson: true }] };

describe("the task read of a queued task, for a released client", () => {
  it("keeps `queue` exactly as mainline had it, so a client that parses it strictly accepts a new answer", () => {
    const viewQueue = DeveloperTaskViewSchema.shape.queue;
    // The current `queue` accepts what mainline's does, and refuses what mainline's refused.
    for (const queue of [undefined, NEW_QUEUE, { position: 1, aheadOf: [] }, { position: 1, words: "Waiting for a free run slot (1st in line). Starts automatically.", aheadOf: [] }]) {
      expect(viewQueue.safeParse(queue).success).toBe(MAINLINE_QUEUE.safeParse(queue).success);
      expect(MAINLINE_QUEUE.safeParse(queue).success).toBe(true);
    }
    for (const queue of [{ ...NEW_QUEUE, reason: "all_need_you" }, { ...NEW_QUEUE, holding: [{ ...NEW_QUEUE.holding[0], sessionId: "ses_aaaaaaaaaaaaaaaaaaaa" }] }, { ...NEW_QUEUE, words: "x".repeat(201) }]) {
      expect(viewQueue.safeParse(queue).success).toBe(MAINLINE_QUEUE.safeParse(queue).success);
      expect(MAINLINE_QUEUE.safeParse(queue).success).toBe(false);
    }
  });

  it("is parsed by the mainline task schema: the older schema is the current one without the new top-level fields and with the mainline `queue`", () => {
    const mainline = z.object({ task: DeveloperTaskViewSchema.omit({ queueReason: true, queueHolders: true, queue: true }).extend({ queue: MAINLINE_QUEUE }) });
    // The older schema does not name the new fields and does not refuse unknown top-level keys.
    expect(Object.keys(mainline.shape.task.shape)).not.toContain("queueReason");
    const answer = { task: { ...base, queue: NEW_QUEUE, ...NEW_FIELDS } };
    const parsed = mainline.parse(answer);
    expect(parsed.task.queue).toEqual(NEW_QUEUE);
    expect(parsed.task).not.toHaveProperty("queueReason");
    expect(mainline.safeParse({ task: { ...base, ...NEW_FIELDS } }).success).toBe(true);
  });

  it("is parsed by the current task schema, with the cause and the holders", () => {
    const parsed = DeveloperTaskResponseSchema.parse({ task: { ...base, queue: NEW_QUEUE, ...NEW_FIELDS } }).task;
    expect(parsed.queueReason).toBe("all_need_you");
    expect(parsed.queueHolders?.[0]?.sessionId).toBe("ses_aaaaaaaaaaaaaaaaaaaa");
    expect(DeveloperTaskViewSchema.safeParse({ ...base, queueReason: "other" }).success).toBe(false);
    expect(DeveloperTaskViewSchema.safeParse({ ...base, queueHolders: [{ taskId: "t", title: "x", needsPerson: true, extra: 1 }] }).success).toBe(false);
    // An older Code's answer (no new fields) still parses.
    expect(DeveloperTaskResponseSchema.safeParse({ task: { ...base, queue: NEW_QUEUE } }).success).toBe(true);
  });
});

describe("the list row of a queued task, for a released client", () => {
  const BLOCK = { position: 2, reason: "all_need_you", words: NEW_QUEUE.words, holders: NEW_FIELDS.queueHolders };

  it("is parsed by the mainline list schema, which does not name the block and strips it", () => {
    const mainlineRow = DeveloperTaskListItemSchema.extend(DeveloperTaskListDetailSchema.omit({ queue: true }).shape);
    const mainline = z.object({ tasks: z.array(mainlineRow), nextCursor: z.string().optional() }).strict();
    const row = { taskId: base.taskId, title: base.title, project: base.project, status: base.status, shared: false, createdAt: base.createdAt, updatedAt: base.updatedAt };
    const parsed = mainline.parse({ tasks: [{ ...row, queue: BLOCK }] });
    expect(parsed.tasks[0]).not.toHaveProperty("queue");
    expect(DeveloperTaskDetailedListResponseSchema.parse({ tasks: [{ ...row, queue: BLOCK }] }).tasks[0]?.queue).toEqual(BLOCK);
  });
});
