// ONE-PLAN 1225 (Lane A): what the detailed task list (`GET /v1/dev/tasks?detail=1`) reads from the store and the bucket for a page of 20 rows, counted by exact key on the real hosted core (the journey world: the real list route, the real `taskStanding`,
// one fake table, one fake bucket), for a mixed page: a plan card waiting, a build running, a pull request open and in review, a merged one (a day old, and a week and more old), a stopped one, one that waits for a place, a closed one, a task of another
// project, a task of a project the person holds no grant for, and a task another person owns. Pinned here:
//   1. the table of reads: which exact keys a request reads more than once, for one row and across rows (the memo's job is the repeats; what is left is listed, with why);
//   2. the page's read count, against what mainline read for the same page before the request memo reached lists and objects (BASELINE);
//   3. the answer, byte for byte: the same page, with ids and times named in order, is the one mainline answered (tests/fixtures/task-list-mixed-1225.json);
//   4. a memo is one request's: the next request reads again as much, and a list writes nothing.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildMixedRows, recordingReads, type MixedRows, type Read, type RowKind } from "../support/task-list-mixed-rows-1225.js";

const FIXTURE = new URL("../fixtures/task-list-mixed-1225.json", import.meta.url);
/** `UPDATE_GOLDEN=1` rewrites the answer fixture; it is made on mainline, never from the code under test. */
const UPDATE = process.env["UPDATE_GOLDEN"] === "1";

/** What mainline (43d10e116, before the memo reached lists and objects) read for the same page: the front door's own query, and the query with the cost left in. Measured by this test on that tree. */
const BASELINE = { frontDoor: 154, withMoney: 437 };
/** What it reads now: the repeats of a task's merge tracking, its proof's objects (the evidence pack, the plan document), its artifact rows, the merge standing's head records and a person's queue are gone; the rest is not a repeat (see the table). */
const NOW = { frontDoor: 138, withMoney: 421 };

let built: MixedRows;
// The clock stands still (the Date only: timers run), so every time the page holds is one this test chose and a run is the same as the last.
// The model runtime the journey world makes keeps its sign-in file under the agent folder (PI_CODING_AGENT_DIR, the person's own ~/.pi/agent by default) behind a lock, and when another test process holds that lock
// the library waits for it by spinning on `Date.now()` until 20 ms have passed. With the Date stood still that wait never ends: the file hung at full CPU whenever it ran beside a file that held the lock. So this file
// has an agent folder of its own (no other process holds its lock), and it is the clock's stillness that must never meet a library that waits on it.
let agentDir: string;
beforeAll(async () => {
  agentDir = mkdtempSync(join(tmpdir(), "task-list-agent-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-20T10:00:00.000Z") });
  built = await buildMixedRows();
}, 300_000);
afterAll(async () => { await built?.world.close(); vi.useRealTimers(); vi.unstubAllEnvs(); if (agentDir !== undefined) rmSync(agentDir, { recursive: true, force: true }); });

const FRONT_DOOR = "detail=1&limit=20&money=0";
const WITH_MONEY = "detail=1&limit=20";

async function list(query: string) {
  const { world } = built;
  return recordingReads(world, () => world.maya("GET", `/v1/dev/tasks?${query}`));
}

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;
const shapeOf = (key: string): string => key.replace(ID, "#").replace(/[0-9a-f]{64}/gu, "H").replace(/org_[0-9a-z]+/gu, "ORG");

/** The table: for each shape of key, how many reads, how many distinct keys, and how many reads repeated a key of one row (its ids are in the key) or of no row (a company's or a person's own). */
export function readTable(reads: readonly Read[], rows: MixedRows["rows"]): Array<{ shape: string; reads: number; keys: number; repeatsInRow: number; repeatsAcrossRows: number }> {
  const owned = rows.flatMap((row) => row.ids);
  const exact = new Map<string, number>();
  for (const read of reads) exact.set(`${read.table}\u0000${read.command}\u0000${read.key}`, (exact.get(`${read.table}\u0000${read.command}\u0000${read.key}`) ?? 0) + 1);
  const byShape = new Map<string, { reads: number; keys: number; repeatsInRow: number; repeatsAcrossRows: number }>();
  for (const [name, count] of exact) {
    const [table, command, key] = name.split("\u0000") as [string, string, string];
    const shape = `${table} ${command.replace("Command", "")} ${shapeOf(key)}`;
    const entry = byShape.get(shape) ?? { reads: 0, keys: 0, repeatsInRow: 0, repeatsAcrossRows: 0 };
    entry.reads += count; entry.keys += 1;
    if (owned.some((id) => key.includes(id))) entry.repeatsInRow += count - 1; else entry.repeatsAcrossRows += count - 1;
    byShape.set(shape, entry);
  }
  return [...byShape].map(([shape, entry]) => ({ shape, ...entry })).sort((left, right) => right.reads - left.reads);
}

/** The page's answer with every id, every time and every row's spend named by the order it first appears in, so two runs of the same page compare equal, and a change in any word, field or order does not. */
function named(body: unknown): string {
  const ids = new Map<string, string>(), times = new Map<string, string>(), digests = new Map<string, string>(), refs = new Map<string, string>(), money = new Map<string, string>();
  const pick = (map: Map<string, string>, text: string, label: string): string => { if (!map.has(text)) map.set(text, `${label}${String(map.size + 1)}`); return map.get(text)!; };
  // What a row has spent follows the length of the agent's prompts, which hold this machine's temporary folder: named by order, in micros, so the same spend has the same name in every field and a row given another row's spend shows.
  const spent = (micros: number): string => pick(money, String(Math.round(micros)), "spent");
  const walk = (value: unknown, field?: string): unknown => {
    if (field === "costUsd" && typeof value === "number" && value > 0) return spent(value * 1_000_000);
    if ((field === "spentMicros" || field === "estimatedMicros") && value !== null && typeof value === "object" && "value" in value && typeof value.value === "number" && value.value > 0) return { ...value, value: spent(value.value) };
    if (typeof value === "string") {
      if (field === "nextCursor") return walk(Buffer.from(value, "base64url").toString("utf8"));
      return value.replace(ID, (id) => pick(ids, id, "id")).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu, (time) => pick(times, time, "t")).replace(/[0-9a-f]{64}/gu, (digest) => pick(digests, digest, "sha")).replace(/INC-[0-9A-F]{8}/gu, (ref) => pick(refs, ref, "INC-"));
    }
    if (Array.isArray(value)) return value.map((entry) => walk(entry));
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, walk(entry, name)]));
    return value;
  };
  return JSON.stringify(walk(body), null, 1);
}

describe("the detailed task list's reads for a mixed page of 20 rows", () => {
  it("lists the page (18 rows are the person's to see: a task of a project they hold no grant for, and one another person owns, are not listed)", async () => {
    const { result } = await list(FRONT_DOOR);
    const tasks = (result.body as { tasks: Array<{ taskId: string }> }).tasks;
    const kindOf = new Map<string, RowKind>(built.rows.map((row) => [row.taskId, row.kind]));
    expect(tasks).toHaveLength(18);
    expect(tasks.map((task) => kindOf.get(task.taskId)).sort()).toEqual(built.rows.map((row) => row.kind).filter((kind) => kind !== "no-project-grant" && kind !== "not-own").sort());
  });

  it("a list writes nothing, and the next request reads as much again (a memo is one request's)", async () => {
    const first = await list(FRONT_DOOR);
    const second = await list(FRONT_DOOR);
    expect(first.writes).toEqual([]);
    expect(second.writes).toEqual([]);
    expect(second.reads.length).toBe(first.reads.length);
  });

  it("the front door's page (money=0) reads each record and object once, except the reads listed here", async () => {
    const { reads } = await list(process.env["QUERY"] ?? FRONT_DOOR);
    const table = readTable(reads, built.rows);
    if (process.env["READ_TABLE_OUT"] !== undefined) writeFileSync(process.env["READ_TABLE_OUT"], table.map((entry) => `${String(entry.reads).padStart(4)} ${String(entry.keys).padStart(4)} ${String(entry.repeatsInRow).padStart(4)} ${String(entry.repeatsAcrossRows).padStart(4)}  ${entry.shape}`).join("\n"));
    if (process.env["QUERY"] !== undefined) return;
    const repeated = table.filter((entry) => entry.repeatsInRow + entry.repeatsAcrossRows > 0);
    // What is still read more than once for the request, and why each stays a real read:
    //  - the sign-in table's rows (the caller's company membership, their developer record, the web client): read by the sign-in and company checks BEFORE the list opens its request memo; they are the request's, not any row's, and the checks that
    //    read them decide whether the request may run at all.
    //  - a task's money total (`readTaskMoney`): the total is read, the entries are read, and the total is read AGAIN and compared, to see whether the figure moved while the entries were read: that re-read must be a real one. (Only a row
    //    that waits for a place reads money here: the front door asks `money=0`.)
    expect(repeated.map((entry) => entry.shape).sort(), JSON.stringify(table, null, 1)).toEqual([
      "signin Get COMPANY_MEMBER#H | COMPANY", "signin Get DEVELOPER#H | META", "signin Get SIGNIN_CLIENTS | CLIENT#web-app", "state GetItem ORG#ORG#COST## | TOTAL",
    ].sort());
    expect(repeated.filter((entry) => entry.shape.startsWith("signin")).every((entry) => entry.repeatsInRow === 0 && entry.reads <= 3)).toBe(true);
    expect(repeated.filter((entry) => entry.shape.includes("COST##")).map((entry) => [entry.reads, entry.keys])).toEqual([[3, 1]]);
    // A task's merge tracking, its proof's objects, its operations, artifact and pull request rows and its queue are read once for the page, not once for each check of each row.
    for (const entry of table.filter((candidate) => /MERGE_TRACKING|evidence-pack|plan-documents|OPERATION#|ARTIFACT#|PULL_REQUEST#|TASK_QUEUE|ROVARA_CHECK/u.test(candidate.shape))) expect(entry.reads, entry.shape).toBe(entry.keys);
  });

  it("reads the page's repeats once: fewer reads than mainline's, and no more than it reads now", async () => {
    const front = await list(FRONT_DOOR);
    const money = await list(WITH_MONEY);
    expect(front.reads.length, "front door").toBeLessThanOrEqual(NOW.frontDoor);
    expect(money.reads.length, "with money").toBeLessThanOrEqual(NOW.withMoney);
    expect(NOW.frontDoor).toBeLessThan(BASELINE.frontDoor);
    expect(NOW.withMoney).toBeLessThan(BASELINE.withMoney);
    // the bucket: the evidence pack and the plan documents are read once each (mainline read 8 + 4 + 3 objects for 6 distinct ones)
    expect(front.reads.filter((read) => read.door === "bucket")).toHaveLength(new Set(front.reads.filter((read) => read.door === "bucket").map((read) => read.key)).size);
    if (process.env["READ_TABLE_OUT"] !== undefined) writeFileSync(`${process.env["READ_TABLE_OUT"]}.counts`, `front door ${String(front.reads.length)} (mainline ${String(BASELINE.frontDoor)})\nwith money ${String(money.reads.length)} (mainline ${String(BASELINE.withMoney)})\n`);
  });

  it("answers the page byte for byte as mainline did", async () => {
    const front = named((await list(FRONT_DOOR)).result.body);
    const money = named((await list(WITH_MONEY)).result.body);
    const answers = JSON.stringify({ frontDoor: JSON.parse(front) as unknown, withMoney: JSON.parse(money) as unknown }, null, 1);
    if (UPDATE) { writeFileSync(FIXTURE, `${answers}\n`); return; }
    expect(answers).toBe(readFileSync(FIXTURE, "utf8").trimEnd());
  });
});
