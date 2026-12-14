// Why merge-tracking passes failed for days on beta (2026-12-08). The sweep split its reads window over every due row (up to ten), so with five rows due each had 3.4 s, a row needs about six seconds to read its pull
// request (files, feedback, checks and reviews), every row spent its whole slice, timed out and failed; each failure pushed the row back, so the same rows came due together again (attempts of 80 to 192 on the rows).
// And the failed pass left no line: the broker built the job services with no log sink.
import { expect, it } from "vitest";
import { change } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { ROW_MIN_MS, createMergeTrackingService, createMilestoneService } from "../../packages/broker/src/services/merge-tracking.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { recoveryRowKey, taskRecordKey } from "../../packages/broker/src/core/merge/store.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { sweepLogEntryOf } from "../../packages/broker/src/aws/core-job-services.js";

type World = Awaited<ReturnType<typeof host>>;

/** `count` more tasks of the same company that are due now. They carry the core's mark, so the sweep owns them; they have no linked pull request, so reading one fails (a fixed, known refusal). */
async function dueClones(w: World, count: number, row: (n: number) => Record<string, unknown> = () => ({}), from = 0): Promise<string[]> {
  const ids: string[] = [];
  const record = (await w.h.store.get(taskRecordKey(TASK_ID)))!;
  const mark = (await w.h.store.get(coreTaskMarkKey(TASK_ID)))!;
  for (let n = from; n < from + count; n++) {
    const taskId = `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`;
    await w.h.store.put({ item: { ...record, pk: `DEVTASK#${taskId}`, taskId } });
    await w.h.store.put({ item: { ...mark, ...coreTaskMarkKey(taskId), taskId } });
    await w.h.store.put({ item: { ...recoveryRowKey(taskId), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId, nextAttemptAt: 0, createdAt: new Date(w.clock.ms).toISOString(), ...row(n) } });
    ids.push(taskId);
  }
  return ids;
}

const serviceOver = (w: World, log: (entry: Record<string, unknown>) => void) => createMergeTrackingService({
  flow: w.h.deps, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), people: w.people,
  settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now: () => w.clock.ms, log,
  // These pin the planned rows of a pass; the fake clock does not move while a row reads, so a pass would otherwise read every row past them (`extraRows`, tested in merge-tracking-sweep-budget.test.ts).
  extraRows: false,
});

it("reads only as many due rows as the reads window gives their minimum time, and leaves the rest untouched for the next pass", async () => {
  const w = await host();
  const ids = await dueClones(w, 5);
  const lines: Record<string, unknown>[] = [];
  const tracking = serviceOver(w, (entry) => { lines.push(entry); });
  // A 20 s pass reads for 17 s: two rows of at least six seconds, not six rows of 2.8 s.
  const { attempted } = await tracking.sweep({ budgetMs: 20_000 });
  expect(attempted).toBe(Math.floor(17_000 / ROW_MIN_MS));
  const rows = await Promise.all([TASK_ID, ...ids].map((taskId) => w.h.store.get(recoveryRowKey(taskId))));
  expect(rows.filter((row) => typeof row?.["lastAttemptAt"] === "number")).toHaveLength(attempted);
  expect(lines.find((line) => line["event"] === "sweep.rows_deferred")).toMatchObject({ deferred: 6 - attempted });
  // Every row that was read had its whole minimum.
  const failed = lines.filter((line) => line["event"] === "sweep.pass_failed");
  expect(failed.length).toBeGreaterThan(0);
  for (const line of failed) expect(line["sliceMs"] as number).toBeGreaterThanOrEqual(ROW_MIN_MS);
});

it("the rows left over come first on the next pass (round robin), so every row is reached", async () => {
  const w = await host();
  const ids = await dueClones(w, 5);
  const tracking = serviceOver(w, () => undefined);
  const all = [TASK_ID, ...ids];
  const seen = new Set<string>();
  for (let pass = 0; pass < 6 && seen.size < all.length; pass++) {
    w.clock.ms += 60 * 60_000;
    await tracking.sweep({ budgetMs: 20_000 });
    for (const taskId of all) if (typeof (await w.h.store.get(recoveryRowKey(taskId)))?.["lastAttemptAt"] === "number") seen.add(taskId);
  }
  expect(seen.size).toBe(all.length);
});

it("a pass that is too short for two rows still reads one", async () => {
  const w = await host();
  await dueClones(w, 2);
  const tracking = serviceOver(w, () => undefined);
  expect((await tracking.sweep({ budgetMs: 4_000 })).attempted).toBe(1);
});

it("logs each failed pass with a fixed class, its attempt count and its time, and nothing a customer wrote", async () => {
  const w = await host();
  const [taskId] = await dueClones(w, 1);
  await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("nextAttemptAt", w.clock.ms + 3_600_000)] });
  const lines: Record<string, unknown>[] = [];
  const tracking = serviceOver(w, (entry) => { lines.push(entry); });
  await tracking.sweep({ budgetMs: 20_000 });
  const failed = lines.filter((line) => line["event"] === "sweep.pass_failed");
  expect(failed).toEqual([expect.objectContaining({ component: "merge_tracking", event: "sweep.pass_failed", taskId, reason: "config_invalid", scope: "task", attempts: 1, ms: expect.any(Number) as number, sliceMs: expect.any(Number) as number })]);
  expect((await w.h.store.get(recoveryRowKey(taskId!)))).toMatchObject({ attempts: 1 });
  // A second failure counts again.
  w.clock.ms += 3_600_000;
  await tracking.sweep({ budgetMs: 20_000 });
  expect(lines.filter((line) => line["event"] === "sweep.pass_failed").at(-1)).toMatchObject({ taskId, attempts: 2 });
  // The line the job logs keeps only listed scalar fields, so even a stray field never reaches the broker log.
  const kept = sweepLogEntryOf({ ...failed[0]!, message: "customer text", token: "ghs_SECRET" });
  expect(kept).toEqual(expect.objectContaining({ event: "sweep.pass_failed", reason: "config_invalid", attempts: 1, scope: "task" }));
  expect(JSON.stringify(kept)).not.toMatch(/customer text|ghs_SECRET/u);
});

it("a never-read row is read on the first pass behind more stale failing rows than the sweep takes as candidates", async () => {
  const w = await host();
  // The first task's own row is pushed far out; 45 stale rows (80 to 350 failed attempts, tried an hour ago) are due, and one never-read row whose key sorts after all of them.
  await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("nextAttemptAt", w.clock.ms + 3_600_000)] });
  await dueClones(w, 45, (n) => ({ attempts: 80 + 6 * n, lastAttemptAt: w.clock.ms - 3_600_000 - n }), 1000);
  const [fresh] = await dueClones(w, 1, () => ({}), 5000);
  await serviceOver(w, () => undefined).sweep({ budgetMs: 20_000 });
  expect(typeof (await w.h.store.get(recoveryRowKey(fresh!)))?.["lastAttemptAt"]).toBe("number");
});

it("stale failing rows take turns (fewest attempts, then longest ago): none is read twice before the others are read once", async () => {
  const w = await host();
  await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("nextAttemptAt", w.clock.ms + 30 * 86_400_000)] });
  const ids = await dueClones(w, 6, () => ({ attempts: 100, lastAttemptAt: w.clock.ms - 86_400_000 }), 1000);
  const tracking = serviceOver(w, () => undefined);
  const reads = new Map<string, number>(ids.map((id) => [id, 0]));
  for (let pass = 0; pass < 3; pass++) {
    w.clock.ms += 86_400_000;
    const before = new Map<string, unknown>();
    for (const id of ids) before.set(id, (await w.h.store.get(recoveryRowKey(id)))?.["lastAttemptAt"]);
    await tracking.sweep({ budgetMs: 20_000 });
    for (const id of ids) if ((await w.h.store.get(recoveryRowKey(id)))?.["lastAttemptAt"] !== before.get(id)) reads.set(id, reads.get(id)! + 1);
  }
  // Three passes of two rows: six rows, each exactly once.
  expect([...reads.values()]).toEqual([1, 1, 1, 1, 1, 1]);
});

it("among rows with the same failed attempts, the one tried longest ago is read first, and a never-read row before any", async () => {
  const w = await host();
  await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("nextAttemptAt", w.clock.ms + 30 * 86_400_000)] });
  // Keys sort the opposite way to the ages, so key order cannot be what decides.
  const ids = await dueClones(w, 4, (n) => ({ attempts: 7, lastAttemptAt: w.clock.ms - 1_000_000 + (n - 1000) * 1_000 }), 1000);
  const [never] = await dueClones(w, 1, () => ({ attempts: 7 }), 5000);
  const tracking = serviceOver(w, () => undefined);
  const before = w.clock.ms;
  await tracking.sweep({ budgetMs: 20_000 });
  const read = async (id: string) => (await w.h.store.get(recoveryRowKey(id)))?.["lastAttemptAt"] !== undefined && ((await w.h.store.get(recoveryRowKey(id)))?.["lastAttemptAt"] as number) >= before;
  expect(await Promise.all([never!, ...ids].map(read))).toEqual([true, true, false, false, false]);
});

it("a row whose last pass TIMED OUT is read alone with the whole window, not with half of it beside another row (beta 2026-12-09: sixteen rows timed out at an 8 s slice, again and again); rows that fail at once keep the shared window", async () => {
  const w = await host();
  await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("nextAttemptAt", w.clock.ms + 3_600_000)] });
  const ids = await dueClones(w, 4, () => ({ attempts: 1, lastAttemptAt: w.clock.ms - 3_600_000, lastFailure: "timeout" }));
  const lines: Record<string, unknown>[] = [];
  const { attempted } = await serviceOver(w, (entry) => { lines.push(entry); }).sweep({ budgetMs: 20_000 });
  expect(attempted).toBe(1);
  // The pass reads for 17 s: that whole window is the one row's slice.
  const failed = lines.find((line) => line["event"] === "sweep.pass_failed")!;
  expect(failed["sliceMs"] as number).toBeGreaterThanOrEqual(16_000);
  expect(lines.find((line) => line["event"] === "sweep.rows_deferred")).toMatchObject({ deferred: ids.length - 1 });
  // The row that was read says why it failed now (no linked pull request: a refusal, not a timeout), so it is not given a whole window next time.
  const [readId] = await Promise.all(ids.map(async (id) => ((await w.h.store.get(recoveryRowKey(id)))?.["lastAttemptAt"] as number) > w.clock.ms - 1_000 ? id : undefined)).then((all) => all.filter((id) => id !== undefined));
  expect(await w.h.store.get(recoveryRowKey(readId!))).toMatchObject({ lastFailure: "config_invalid", attempts: 2 });
});

it("rows that failed at once (not a timeout) still share the window, two to a pass", async () => {
  const w = await host();
  await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("nextAttemptAt", w.clock.ms + 3_600_000)] });
  await dueClones(w, 4, () => ({ attempts: 80, lastAttemptAt: w.clock.ms - 3_600_000, lastFailure: "config_invalid" }));
  expect((await serviceOver(w, () => undefined).sweep({ budgetMs: 20_000 })).attempted).toBe(Math.floor(17_000 / ROW_MIN_MS));
});
