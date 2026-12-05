// Queue follow-up: the sweep reads the people who have a line page by page, so more people waiting than one page holds (200) are all reached in one pass. Each test is on the real flow over the in-memory store.
import { describe, expect, it } from "vitest";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { QUEUE_SWEEP_PAGES_MAX, QUEUE_SWEEP_PEOPLE_MAX, listQueue, listQueuedPeople, queueSweepCursorKey, queuedPeoplePages, readSweepCursor } from "../../packages/broker/src/core/task-flow/task-queue-read.js";

const person = (h: Harness, n: number): Harness["owner"] => ({ ...h.owner, principal: { ...h.owner.principal, personId: `person-${String(n).padStart(4, "0")}`, displayName: `person-${String(n)}` } });
const start = (h: Harness, instructions: string, caller: Harness["owner"]) => { h.clock.advance(1); return h.flow.start(caller, { requestId: newRequestId(), project: "payments", instructions }); };

/** `count` people, each with one running task (their one place) and one waiting. */
async function crowd(count: number) {
  const h = createHarness({ limits: { member: 1, organization: count + 10 } });
  await h.registerProject();
  const running: string[] = [], waiting: string[] = [];
  for (let n = 1; n <= count; n += 1) {
    running.push((await start(h, `running ${String(n)}`, person(h, n))).task.taskId);
    const queued = await start(h, `waiting ${String(n)}`, person(h, n));
    expect(queued.queued).toBeDefined();
    waiting.push(queued.task.taskId);
  }
  return { h, running, waiting };
}
const isWaiting = async (h: Harness, taskId: string) => (await readTask(h.deps, taskId))?.queued !== undefined;

describe("the sweep reaches every person who has a line, however many there are", () => {
  it("450 people waiting: capacity freed for the 430th (without the pump) starts their task within one sweep, and nobody else's", async () => {
    const { h, running, waiting } = await crowd(450);
    // The pages: 200, 200 and 50 markers, in order.
    const sizes: number[] = [];
    for await (const page of queuedPeoplePages(h.deps)) sizes.push(page.length);
    expect(sizes).toEqual([200, 200, 50]);
    // A place frees for person 430 only, and nothing pumps their line (the freeing happened elsewhere, e.g. a task finishing on another install).
    const original = h.deps.afterPlaceFreed!;
    h.deps.afterPlaceFreed = async () => undefined;
    await h.flow.close(person(h, 430), running[429]!);
    h.deps.afterPlaceFreed = original;
    expect(await isWaiting(h, waiting[429]!)).toBe(true);
    await h.flow.queueSweepOnce();
    expect(await isWaiting(h, waiting[429]!)).toBe(false);
    expect((await readTask(h.deps, waiting[429]!))?.closedAt).toBeUndefined();
    // Everyone else still holds their place (their running task still holds the one place they have), and the line of the 430th is empty.
    for (const index of [0, 199, 200, 399, 400, 428, 430, 449]) expect([index, await isWaiting(h, waiting[index]!)]).toEqual([index, true]);
    expect((await listQueue(h.deps, "person-0430", 5)).length).toBe(0);
    expect((await listQueue(h.deps, "person-0001", 5)).length).toBe(1);
  }, 120_000);

  it("a sweep over people whose places are all taken makes a bounded number of store calls for each of them", async () => {
    const { h } = await crowd(60);
    const calls = { n: 0 };
    for (const method of ["get", "getMany", "query", "queryIndex", "transact", "put", "update", "delete"] as const) {
      const original = h.deps.store[method].bind(h.deps.store) as (...args: unknown[]) => Promise<unknown>;
      (h.deps.store as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => { calls.n += 1; return original(...args); };
    }
    await h.flow.queueSweepOnce();
    // Each person costs a few reads (their parked places, their line, their counters); nothing grows with how many people or tasks there are.
    expect(calls.n).toBeLessThanOrEqual(60 * 7 + 10);
  });

  it("capacity freed for people on every page starts all of them in the same pass", async () => {
    const { h, running, waiting } = await crowd(450);
    const original = h.deps.afterPlaceFreed!;
    h.deps.afterPlaceFreed = async () => undefined;
    for (const index of [0, 5, 199, 200, 205, 399, 400, 405, 449]) await h.flow.close(person(h, index + 1), running[index]!);
    h.deps.afterPlaceFreed = original;
    await h.flow.queueSweepOnce();
    for (const index of [0, 5, 199, 200, 205, 399, 400, 405, 449]) expect([index, await isWaiting(h, waiting[index]!)]).toEqual([index, false]);
    expect(await isWaiting(h, waiting[6]!)).toBe(true);
  }, 120_000);

  it("a sweep reads at most 25 pages (5,000 people)", () => {
    expect(QUEUE_SWEEP_PAGES_MAX).toBe(25);
  });

  it("a sweep capped at one page saves where it stopped, and the next sweeps resume from there until everyone has been reached", async () => {
    const { h, running, waiting } = await crowd(450);
    const original = h.deps.afterPlaceFreed!;
    h.deps.afterPlaceFreed = async () => undefined;
    // One person on each of the three pages has a place free.
    for (const index of [5, 205, 405]) await h.flow.close(person(h, index + 1), running[index]!);
    h.deps.afterPlaceFreed = original;
    expect(await readSweepCursor(h.deps)).toBeUndefined();
    await h.flow.queueSweepOnce({ maxPages: 1 });
    expect([await isWaiting(h, waiting[5]!), await isWaiting(h, waiting[205]!), await isWaiting(h, waiting[405]!)]).toEqual([false, true, true]);
    expect(await readSweepCursor(h.deps)).toBeDefined();
    await h.flow.queueSweepOnce({ maxPages: 1 });
    expect([await isWaiting(h, waiting[205]!), await isWaiting(h, waiting[405]!)]).toEqual([false, true]);
    expect(await readSweepCursor(h.deps)).toBeDefined();
    // The third page is the last: the sweep reaches the end, so the saved place is cleared and the next sweep starts from the first page again.
    await h.flow.queueSweepOnce({ maxPages: 1 });
    expect(await isWaiting(h, waiting[405]!)).toBe(false);
    expect(await readSweepCursor(h.deps)).toBeUndefined();
    // A place that frees for someone on the first page is reached by the very next sweep.
    h.deps.afterPlaceFreed = async () => undefined;
    await h.flow.close(person(h, 3), running[2]!);
    h.deps.afterPlaceFreed = original;
    await h.flow.queueSweepOnce({ maxPages: 1 });
    expect(await isWaiting(h, waiting[2]!)).toBe(false);
    // Nobody else was started on the way.
    for (const index of [0, 199, 200, 399, 400, 449]) expect([index, await isWaiting(h, waiting[index]!)]).toEqual([index, true]);
  }, 180_000);

  it("a sweep that is not capped reaches the last page, leaves no saved place, and a saved place the store no longer accepts is dropped", async () => {
    const { h, running, waiting } = await crowd(250);
    await h.flow.queueSweepOnce({ maxPages: 1 });
    expect(await readSweepCursor(h.deps)).toBeDefined();
    await h.flow.queueSweepOnce();
    expect(await readSweepCursor(h.deps)).toBeUndefined();
    // A saved cursor that is not one the store accepts: the sweep fails once (logged), drops it, and the next sweep walks from the first page.
    await h.deps.store.transact([{ kind: "put", item: { ...queueSweepCursorKey(h.deps.companyId), entityType: "TASK_QUEUE_SWEEP_CURSOR", companyId: h.deps.companyId, cursor: "not-a-cursor" } }]);
    await h.flow.queueSweepOnce();
    h.deps.afterPlaceFreed = async () => undefined;
    await h.flow.close(person(h, 7), running[6]!);
    await h.flow.queueSweepOnce();
    expect(await isWaiting(h, waiting[6]!)).toBe(false);
  }, 180_000);

  it("the on-finish sweep skips only the person already pumped, and still reaches the people after them", async () => {
    const { h, running, waiting } = await crowd(5);
    // Person 4's place frees with nothing pumping it, then person 2's task closes with the pump on: the sweep that follows (except person 2) must still start person 4's task.
    const original = h.deps.afterPlaceFreed!;
    h.deps.afterPlaceFreed = async () => undefined;
    await h.flow.close(person(h, 4), running[3]!);
    h.deps.afterPlaceFreed = original;
    expect(await isWaiting(h, waiting[3]!)).toBe(true);
    await h.flow.close(person(h, 2), running[1]!);
    expect(await isWaiting(h, waiting[1]!)).toBe(false);
    expect(await isWaiting(h, waiting[3]!)).toBe(false);
    for (const index of [0, 2, 4]) expect([index, await isWaiting(h, waiting[index]!)]).toEqual([index, true]);
  });

  it("a store that hands back the same cursor ends the walk after that page instead of looping", async () => {
    const { h } = await crowd(3);
    const query = h.deps.store.query.bind(h.deps.store);
    let calls = 0;
    // Every answer is the first page again with the cursor "same", whatever cursor it was asked with.
    const stuck = { companyId: h.deps.companyId, store: { query: async (request: Parameters<typeof query>[0]) => { calls += 1; const { cursor: _dropped, ...first } = request; void _dropped; return { ...(await query(first)), cursor: "same" }; } } as unknown as typeof h.deps.store };
    const pages: string[][] = [];
    for await (const page of queuedPeoplePages(stuck)) { pages.push(page); if (pages.length > 5) break; }
    expect(calls).toBe(2);
    expect(pages.length).toBe(2);
  });

  it("a page holds at most 200 markers and hands on a cursor; the last page has none", async () => {
    const { h } = await crowd(201);
    const first = await listQueuedPeople(h.deps);
    expect(first.people).toHaveLength(QUEUE_SWEEP_PEOPLE_MAX);
    expect(first.cursor).toBeDefined();
    const second = await listQueuedPeople(h.deps, first.cursor);
    expect(second.people).toEqual(["person-0201"]);
    expect(second.cursor).toBeUndefined();
  }, 120_000);
});
