// A task's place in its person's line is told right however long the line is: the read follows the pages of the person's queue up to the task's own entry (a line can hold the starts that wait and the runs of every parked task).
import { describe, expect, it } from "vitest";
import { createHarness } from "../support/task-flow-harness.js";
import { queueEntryKey, queuePlaceOf, LINE_PAGE_MAX, LINE_READ_MAX } from "../../packages/broker/src/core/task-flow/task-queue-read.js";

const AT = (n: number): string => new Date(Date.parse("2026-11-09T10:00:00.000Z") + n * 1000).toISOString();

describe("the place in line past the first page", () => {
  it("is right for an entry past the old read bound and past one page, and tells the tasks nearest ahead of it", async () => {
    const h = createHarness({ limits: { member: 5, organization: 50 }, understandFirst: true });
    await h.registerProject();
    const developerId = "local-owner";
    const total = LINE_PAGE_MAX * 2 + 40;
    for (let n = 0; n < total; n += 1) {
      const taskId = `task-${String(n).padStart(4, "0")}`;
      await h.store.transact([{ kind: "put", item: { ...queueEntryKey(h.deps.companyId, developerId, AT(n), taskId), entityType: "TASK_QUEUE_ENTRY", companyId: h.deps.companyId, developerId, taskId, title: `Entry ${String(n)}`, queuedAt: AT(n), request: {}, caller: {} } }]);
    }
    expect(total).toBeGreaterThan(LINE_READ_MAX);
    for (const at of [0, LINE_READ_MAX + 5, LINE_PAGE_MAX - 1, LINE_PAGE_MAX, LINE_PAGE_MAX * 2 + 7, total - 1]) {
      const place = await queuePlaceOf(h.deps, { taskId: `task-${String(at).padStart(4, "0")}`, developerId, queued: { at: AT(at) } });
      expect(place?.position, `entry ${String(at)}`).toBe(at + 1);
      expect(place?.aheadOf.at(-1)).toBe(at === 0 ? undefined : `Entry ${String(at - 1)}`);
      expect(place?.aheadOf.length).toBe(Math.min(at, 20));
    }
  });

  it("is nothing for an entry that is not in the line", async () => {
    const h = createHarness({ limits: { member: 5, organization: 50 }, understandFirst: true });
    await h.registerProject();
    expect(await queuePlaceOf(h.deps, { taskId: "missing", developerId: "local-owner", queued: { at: AT(0) } })).toBeUndefined();
  });
});
