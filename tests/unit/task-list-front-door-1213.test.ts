// U1, the front door (owner 12-13), Code's side. On beta the person's task list (`GET /v1/dev/tasks?detail=1`, 50 rows) took 9 to 19 s (p50 about 10 s, 880 reads in 12 hours): X-Ray showed about 3,500 table reads and 16 MB read for one page,
// about 70 reads a row. Most of it was two things the Today and Work lists never draw or ask twice: every row's COST (`money`, `costUsd`, `runLimitUsd`: the cost ledger read whole, 200 model calls a query and parsed one by one,
// per row) and the person's company membership (a read of the sign-in table by each check of each row). `money=0` leaves the cost out, and a membership is read once for a request (the request read memo).
// This pins the reads of one page of 30 open tasks, and is the release gate's load-time check: with every table command given a realistic delay (beta's reads under load took 90 to 170 ms), the page must come in under LOAD_BUDGET_MS.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createJourneyWorld, type JourneyWorld } from "../journeys/harness/hosted-core.js";
import { planUntilCard, startTask } from "../journeys/harness/task.js";

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

/** What the page of 30 may take (the release gate's number for Today and the project page), with every table command delayed by `READ_DELAY_MS`. */
const LOAD_BUDGET_MS = 3_000, READ_DELAY_MS = 40, ROWS = 30;

/**
 * The table counted at both of its doors (the core's store goes through its own wire, the sign-in and grant readers through the raw client), and each command delayed as a real table's would be under load.
 * `byTable` splits the count by the table's name (`state` or `signin`).
 */
async function counting<T>(w: JourneyWorld, delayMs: number, run: () => Promise<T>): Promise<{ result: T; reads: number; byTable: Record<string, number>; shapes: Record<string, number>; ms: number }> {
  const doors = [w.harness.db as unknown as { send: (command: unknown, options?: unknown) => Promise<unknown> }, w.harness.storeWire as unknown as { send: (command: unknown, options?: unknown) => Promise<unknown> }];
  const originals = doors.map((door) => door.send.bind(door));
  const byTable: Record<string, number> = {};
  const shapes: Record<string, number> = {};
  let reads = 0;
  doors.forEach((door, at) => {
    door.send = async (command: unknown, options?: unknown) => {
      const named = (command as { input?: { TableName?: unknown } }).input?.TableName, table = typeof named === "string" ? named : "?";
      byTable[table] = (byTable[table] ?? 0) + 1; reads += 1;
      const input = (command as { constructor: { name: string }; input?: { Key?: Record<string, unknown>; ExpressionAttributeValues?: unknown } }).input;
      const sv = (x: unknown): string => typeof x === "string" ? x : String((x as { S?: string } | undefined)?.S ?? "");
      const shape = (command as { constructor: { name: string } }).constructor.name + " " + table + " " + (input?.Key !== undefined ? sv(input.Key["pk"]) + " | " + sv(input.Key["sk"]) : JSON.stringify(input?.ExpressionAttributeValues ?? {}));
      const generic = shape.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{12,}|org_[0-9a-z]+/gu, "#");
      shapes[generic] = (shapes[generic] ?? 0) + 1;
      if (delayMs > 0) await new Promise<void>((done) => { setTimeout(done, delayMs); });
      return await originals[at]!(command, options);
    };
  });
  const started = performance.now();
  try { const result = await run(); return { result, reads, byTable, shapes, ms: performance.now() - started }; } finally { doors.forEach((door, at) => { door.send = originals[at]!; }); }
}

/** The caller's open task copied `count` times: every record of the task (its record, People list, core mark, dispatch, cost row) under a new id, so each copy is a row with the real reads of a task. */
function copiesOf(w: JourneyWorld, taskId: string, count: number): void {
  const db = w.harness.db;
  const rows = db.find((row: Record<string, unknown>) => String(row["pk"]).includes(taskId) || String(row["sk"]).includes(taskId)) as Array<Record<string, unknown>>;
  const created = String((rows.find((row) => String(row["pk"]).startsWith("DEVTASK#") && row["sk"] === "META") as Record<string, unknown>)["createdAt"]);
  for (let n = 0; n < count; n += 1) {
    const id = randomUUID();
    const at = new Date(Date.parse(created) + (n + 1) * 1_000).toISOString();
    for (const row of rows) db.set(JSON.parse(JSON.stringify(row).split(taskId).join(id).split(created).join(at)) as Record<string, unknown>);
  }
}

describe("the task list's front door: 30 open tasks", () => {
  it("money=0 reads far less than the default, and a page of 30 comes in under the budget at a realistic read delay", async () => {
    world = await createJourneyWorld({ page: true });
    const first = await startTask(world, { instructions: "Task number one" });
    await planUntilCard(world, first);
    copiesOf(world, first, ROWS - 1);
    const list = (query: string) => world!.maya("GET", `/v1/dev/tasks?${query}`);
    const rowsOf = (answer: { result: { body: Record<string, unknown> } }) => answer.result.body["tasks"] as Array<Record<string, unknown>>;
    const withMoney = await counting(world, 0, () => list(`detail=1&limit=${String(ROWS)}`));
    const noMoney = await counting(world, 0, () => list(`detail=1&limit=${String(ROWS)}&money=0`));
    expect(rowsOf(withMoney)).toHaveLength(ROWS);
    expect(rowsOf(noMoney)).toHaveLength(ROWS);
    // The rows still carry Code's view (the status word, headline and action Today draws); only the cost is left out.
    expect(rowsOf(noMoney).every((row) => row["view"] !== undefined && row["standing"] !== undefined)).toBe(true);
    expect(rowsOf(withMoney).some((row) => row["money"] !== undefined || row["runLimitUsd"] !== undefined)).toBe(true);
    expect(rowsOf(noMoney).some((row) => row["money"] !== undefined || row["costUsd"] !== undefined || row["runLimitUsd"] !== undefined)).toBe(false);
    // The pin: reads a row (both doors of the table, so a document client read that the store's wire carries on counts twice), without the cost: 9.5 here (12.5 before TODAY-SPEED 1214: a row's own People list was asked for the
    // take-over offer a row never draws (the registry's subject row and the creator's record), and the task record and People list were read once through the document client and again through the store). Every read is counted,
    // also those the request memo's client sends on (review 12-13: the memo's wrapper had kept the table's `send` from before this counter stood in, so its reads were neither counted nor delayed).
    expect(noMoney.reads / ROWS, JSON.stringify(noMoney.shapes, null, 1)).toBeLessThanOrEqual(10);
    // A row reads no People subject row and no creator's record (the take-over offer is never asked for a row), and the task record and its People list are read once for the request, however many doors ask.
    expect(Object.keys(noMoney.shapes).filter((shape) => shape.includes("PERSON_SUBJECT") || shape.includes("DEVELOPER## | META") && shape.startsWith("GetItem")), JSON.stringify(noMoney.shapes)).toEqual([]);
    expect(noMoney.shapes["GetItemCommand state DEVTASK## | META"] ?? 0, JSON.stringify(noMoney.shapes)).toBeLessThanOrEqual(ROWS + 1);
    expect(noMoney.shapes["GetItemCommand state DEVTASK## | PEOPLE"] ?? 0, JSON.stringify(noMoney.shapes)).toBeLessThanOrEqual(ROWS + 1);
    expect(noMoney.shapes["GetCommand signin DEVELOPER## | META"] ?? 0, JSON.stringify(noMoney.shapes)).toBeLessThanOrEqual(4);
    expect(noMoney.reads, `with ${JSON.stringify(withMoney.byTable)}, without ${JSON.stringify(noMoney.byTable)}`).toBeLessThan(withMoney.reads * 0.65);
    // The person's membership is read a few times for the request, never once for each check of each row.
    expect(noMoney.shapes["GetCommand signin COMPANY_MEMBER## | COMPANY"] ?? 0, JSON.stringify(noMoney.shapes)).toBeLessThanOrEqual(4);
    // The release gate's load-time check: the page of 30 at a realistic delay on every table command.
    const slow = await counting(world, READ_DELAY_MS, () => list(`detail=1&limit=${String(ROWS)}&money=0`));
    expect(rowsOf(slow)).toHaveLength(ROWS);
    expect(slow.ms, `${String(Math.round(slow.ms))} ms for ${String(slow.reads)} reads`).toBeLessThan(LOAD_BUDGET_MS);
  }, 300_000);

  it("TODAY-SPEED 1214: a task merged more than a week ago is a row read from its record alone; one merged yesterday still reads its facts", async () => {
    world = await createJourneyWorld({ page: true });
    const first = await startTask(world, { instructions: "Task number one" });
    await planUntilCard(world, first);
    copiesOf(world, first, ROWS - 1);
    const db = world.harness.db;
    const metas = db.find((row: Record<string, unknown>) => String(row["pk"]).startsWith("DEVTASK#") && row["sk"] === "META") as Array<Record<string, unknown>>;
    const mergedAt = (daysAgo: number): void => {
      for (const row of metas) db.set({ ...row, updatedAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(), workflow: { ...(row["workflow"] as Record<string, unknown>), stage: "MERGED", state: "COMPLETE", outcome: "MERGED" } });
    };
    const list = () => world!.maya("GET", `/v1/dev/tasks?detail=1&limit=${String(ROWS)}&money=0`);
    const rowsOf = (answer: { result: { body: Record<string, unknown> } }) => answer.result.body["tasks"] as Array<Record<string, unknown>>;
    mergedAt(10);
    const old = await counting(world, 0, list);
    mergedAt(1);
    const recent = await counting(world, 0, list);
    // Both read "Merged" for every row; the old rows cost a few reads a row (the record and the checks that decide whether the person lists it), the recent ones their facts as well.
    for (const answer of [old, recent]) {
      expect(rowsOf(answer)).toHaveLength(ROWS);
      expect(rowsOf(answer).every((row) => (row["standing"] as { pill?: { key?: string } } | undefined)?.pill?.key === "merged" || JSON.stringify(row["standing"]).includes("merged")), JSON.stringify(rowsOf(answer)[0])).toBe(true);
      expect(rowsOf(answer).every((row) => (row["view"] as { status?: string } | undefined)?.status === "done")).toBe(true);
    }
    expect(old.reads / ROWS, JSON.stringify(old.shapes, null, 1)).toBeLessThanOrEqual(8);
    expect(old.reads, `old ${JSON.stringify(old.shapes)} recent ${JSON.stringify(recent.shapes)}`).toBeLessThan(recent.reads);
    expect(Object.keys(old.shapes).filter((shape) => shape.includes("WORKFLOW_DISPATCH"))).toEqual([]);
  }, 300_000);
});
