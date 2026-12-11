// ONE-PLAN 1210 speed lane (row 171): `readRowsInWindow`, the task list's sliding window. It reads the rows with the same meaning as `readRowsInOrder` (outcomes applied in index order, the first row alone, never more rows in
// flight than the list can still use, a failed read reaches `apply` as a failure, the list stopping where `apply` says) and a slow row holds up one place of the window, not a whole group of rows.
import { describe, expect, it } from "vitest";
import { LIST_ROW_WINDOW, readRowsInWindow } from "../../packages/broker/src/core/ordered-reads.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const rows = (count: number): number[] => Array.from({ length: count }, (_, index) => index);

describe("readRowsInWindow", () => {
  it("applies every outcome in index order whichever row is read first, and reads at most the window at once", async () => {
    let inFlight = 0;
    let most = 0;
    const applied: number[] = [];
    await readRowsInWindow(rows(40), { alone: () => false, room: () => 40, most: LIST_ROW_WINDOW }, async (row) => {
      inFlight += 1; most = Math.max(most, inFlight);
      // later rows finish first
      for (let n = 0; n < (row % 5 === 0 ? 6 : 1); n += 1) await tick();
      inFlight -= 1;
      return row;
    }, (row, outcome) => { applied.push(row); expect(outcome).toEqual({ status: "fulfilled", value: row }); });
    expect(applied).toEqual(rows(40));
    expect(most).toBe(LIST_ROW_WINDOW);
  });

  it("keeps the window full while one row is slow (a group would wait for it)", async () => {
    const started: number[] = [];
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const done = readRowsInWindow(rows(40), { alone: () => false, room: () => 40, most: 4 }, async (row) => {
      started.push(row);
      if (row === 1) await slow;
      else await tick();
    }, () => undefined);
    for (let n = 0; n < 30; n += 1) await tick();
    // rows 0..3 first; row 1 is slow, yet every other row goes on starting behind it (only the head of the line waits to be applied, the window counts started rows not yet applied)
    expect(started.length).toBeGreaterThanOrEqual(4);
    expect(started.slice(0, 4)).toEqual([0, 1, 2, 3]);
    release();
    await done;
    expect(started).toEqual(rows(40));
  });

  it("reads the first row alone, and never more rows at once than the list can still use", async () => {
    let alone = true;
    const room = 3;
    let inFlight = 0;
    let most = 0;
    const firstWindow: number[] = [];
    await readRowsInWindow(rows(10), { alone: () => alone, room: () => room, most: 16 }, async (row) => {
      if (alone) firstWindow.push(row);
      inFlight += 1; most = Math.max(most, inFlight);
      await tick();
      inFlight -= 1;
      return row;
    }, (row) => { if (row === 0) alone = false; });
    // nothing but row 0 is started while the first row has not been applied; after it, room 3 allows three rows at once
    expect(firstWindow).toEqual([0]);
    expect(most).toBe(3);
  });

  it("stops where apply says and waits for the reads it already started; the rows after it are not applied", async () => {
    const applied: number[] = [];
    let finished = 0;
    await readRowsInWindow(rows(40), { alone: () => false, room: () => 40, most: 8 }, async (row) => { await tick(); await tick(); finished += 1; return row; }, (row) => { applied.push(row); return row === 4; });
    expect(applied).toEqual([0, 1, 2, 3, 4]);
    // nothing runs on after the list is answered: every read it started has finished
    expect(finished).toBeGreaterThanOrEqual(5);
    const settledAfter = finished;
    for (let n = 0; n < 20; n += 1) await tick();
    expect(finished).toBe(settledAfter);
  });

  it("hands a read that threw to apply as a rejected outcome, and a throw of apply ends the list with every started read waited for", async () => {
    const boom = new Error("read failed");
    const seen: string[] = [];
    await readRowsInWindow(rows(6), { alone: () => false, room: () => 6, most: 3 }, async (row) => { await tick(); if (row === 2) throw boom; return row; }, (row, outcome) => { seen.push(`${String(row)}:${outcome.status}`); });
    expect(seen).toEqual(["0:fulfilled", "1:fulfilled", "2:rejected", "3:fulfilled", "4:fulfilled", "5:fulfilled"]);
    let reads = 0;
    await expect(readRowsInWindow(rows(12), { alone: () => false, room: () => 12, most: 4 }, async () => { await tick(); await tick(); reads += 1; }, (row) => { if (row === 1) throw new Error("apply failed"); })).rejects.toThrow("apply failed");
    const settled = reads;
    for (let n = 0; n < 20; n += 1) await tick();
    expect(reads).toBe(settled);
  });
});
