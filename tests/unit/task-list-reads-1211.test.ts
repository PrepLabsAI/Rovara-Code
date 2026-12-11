// ONE-PLAN 1210 speed lane (row 171): what the task list reads from the store for 20 rows, counted on the real hosted core (the journey world: the real list route, the real `taskStanding`, one fake table).
// The count is pinned so a change that makes a row cost more reads again fails here, and `standing=0` is shown to be the cheap first page.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createJourneyWorld, type JourneyWorld } from "../journeys/harness/hosted-core.js";
import { startTask } from "../journeys/harness/task.js";

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

/** Every command the table is sent while `run` runs, by command name. */
async function counting<T>(w: JourneyWorld, run: () => Promise<T>): Promise<{ result: T; reads: number; byCommand: Record<string, number>; keys: Record<string, number> }> {
  const wire = w.harness.storeWire;
  const original = wire.send.bind(wire) as (command: { constructor: { name: string }; input?: unknown }, options?: unknown) => Promise<unknown>;
  const byCommand: Record<string, number> = {};
  const keys: Record<string, number> = {};
  (wire as { send: unknown }).send = async (command: { constructor: { name: string }; input?: { Key?: Record<string, { S?: string }> } }, options?: unknown) => {
    byCommand[command.constructor.name] = (byCommand[command.constructor.name] ?? 0) + 1;
    if (command.constructor.name === "GetItemCommand") { const shape = ["pk", "sk"].map((name) => (command.input?.Key?.[name]?.S ?? "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{12,}|org_[0-9a-z]+/gu, "#")).join(" | "); keys[shape] = (keys[shape] ?? 0) + 1; }
    return await original(command, options);
  };
  try {
    const result = await run();
    return { result, reads: Object.values(byCommand).reduce((sum, count) => sum + count, 0), byCommand, keys };
  } finally { (wire as { send: unknown }).send = original; }
}

/** The caller's own open task, copied `count` times (the task start's own limit is five tasks waiting): the same task record, its core mark and its index row under new ids, so each copy is a row of the list with the real reads of a task. */
function copiesOf(w: JourneyWorld, taskId: string, count: number): string[] {
  const db = w.harness.db;
  const task = db.get(`DEVTASK#${taskId}`, "META") as Record<string, unknown>;
  const mark = db.get(`TASK_ENGINE#${taskId}`, "STAMP") as Record<string, unknown>;
  const index = db.find((row) => row.pk === `DEVELOPER#${String(task["developerId"])}` && String(row.sk).endsWith(`#${taskId}`))[0] as Record<string, unknown>;
  return Array.from({ length: count }, (_, n) => {
    const id = randomUUID();
    const createdAt = new Date(Date.parse(String(task["createdAt"])) + (n + 1) * 1_000).toISOString();
    db.set({ ...task, taskId: id, pk: `DEVTASK#${id}`, createdAt, updatedAt: createdAt });
    db.set({ ...mark, pk: `TASK_ENGINE#${id}` });
    db.set({ ...index, taskId: id, sk: `TASK#${createdAt}#${id}`, createdAt, updatedAt: createdAt });
    return id;
  });
}

describe("the task list's reads for 20 rows", () => {
  it("reads a page of 20 open tasks within a pinned count, with each row's standing and without it (standing=0), and stops at the limit", async () => {
    world = await createJourneyWorld({ page: true });
    const first = await startTask(world, { instructions: "Task number one" });
    copiesOf(world, first, 23);
    const list = (query: string) => world!.maya("GET", `/v1/dev/tasks?${query}`);
    const full = await counting(world, () => list("detail=1&limit=20"));
    const cheap = await counting(world, () => list("detail=1&limit=20&standing=0"));
    const rowsOf = (answer: { result: { body: Record<string, unknown> } }) => answer.result.body["tasks"] as Array<Record<string, unknown>>;
    // The limit is honoured: 20 of the 24 rows, with a cursor for the rest.
    expect(rowsOf(full)).toHaveLength(20);
    expect(rowsOf(cheap)).toHaveLength(20);
    expect(full.result.body["nextCursor"]).toBeDefined();
    // `standing=0` is the cheap first paint: no standing or status view on the rows, and fewer reads.
    expect(rowsOf(full).every((row) => row["standing"] !== undefined)).toBe(true);
    expect(rowsOf(cheap).some((row) => row["standing"] !== undefined || row["statusView"] !== undefined)).toBe(false);
    expect(cheap.reads).toBeLessThan(full.reads);
    // Only the rows of the page are read (a window never reads on past the limit): 20 rows, not the 24 there are. Before the per-request read memo it was 1,502 table reads for 20 open rows with their standing and 1,262 without (about 75 and 63 a
    // row: the task record 23 times, the People list 19, the project grant 9 and the workspace record 8, each row). Now each of those records, and the workspace's operations, is read from the table once for the request: 324 and 304 (about 16 and 15 a row); the view's overrides (one read of the task's override rows, the page's "Approved anyway by ..." lines, for each row, as the batch merge made it) add 20 to each: 344 and 324 (about 17 and 16 a row). Pinned so a change
    // that makes a row cost more fails here; the target is under 20 reads a row with the standing.
    expect(full.reads).toBeLessThanOrEqual(360);
    expect(cheap.reads).toBeLessThanOrEqual(340);
    expect(full.reads / 20).toBeLessThan(20);
    // The record the whole page asks for over and over is read once for the page, not once for each row's check.
    expect(full.keys["ORG###MEMBER## | PROJECT#payments"]).toBeLessThanOrEqual(2);
    // The memo is one request's: the next request reads the table again (nothing is kept between requests), as many times as the first did.
    const again = await counting(world, () => list("detail=1&limit=20"));
    expect(again.reads).toBeGreaterThanOrEqual(full.reads - 5);
    expect(again.reads).toBeLessThanOrEqual(full.reads + 5);
  });
});
