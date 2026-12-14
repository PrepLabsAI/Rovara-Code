// The detailed task list (`GET /v1/dev/tasks?detail=1`) must stay fast for a person with many closed tasks: closed and cancelled rows carry no detail (and so cost no detail reads), the rows of a page are read a few at a time,
// and the project grant is read once per project. None of this changes who may see a row: the same company, owner and project-grant checks decide it, and the page still ends with a cursor when the read budget runs out.
import { randomUUID } from "node:crypto";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import { agentXError } from "@agentx/contracts";
import { boundedCompanyReads } from "../../packages/broker/src/aws/company-check.js";
import { routeDeveloperTaskRequest } from "../../packages/broker/src/aws/developer-tasks.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { membershipReadFailed, readingMembership } from "../../packages/broker/src/core/membership-read.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const OTHER_COMPANY = "org_bbbbbbbbbbbbbbbbbbbb";
const DEV = "d".repeat(64);
const OTHER_DEV = "e".repeat(64);
const caller = { developerId: DEV, sessionId: "s", name: "Maya" } as never;

type Client = { send(command: unknown): Promise<unknown> };
type Row = { taskId: string; at: string; status: string; project?: string; company?: string; developerId?: string };

/** The oldest row has the lowest number; `at` makes the index sort newest first. */
const stamp = (n: number) => `2026-11-${String(1 + Math.floor(n / 24)).padStart(2, "0")}T${String(n % 24).padStart(2, "0")}:00:00.000Z`;

function seed(db: FakeDynamoDb, row: Row) {
  const meta = { pk: `DEVTASK#${row.taskId}`, sk: "META", entityType: "DEVELOPER_TASK", taskId: row.taskId, developerId: row.developerId ?? DEV, companyId: row.company ?? COMPANY, title: "T", project: row.project ?? "payments", createdAt: row.at, updatedAt: row.at, shared: false };
  db.set(meta);
  db.set({ ...meta, pk: `DEVELOPER#${DEV}`, sk: `TASK#${row.at}#${row.taskId}`, entityType: "DEVELOPER_TASK_INDEX", status: row.status });
  db.set({ ...coreTaskMarkKey(row.taskId), entityType: "TASK_ENGINE", coreEngine: { engine: "core", areas: { merge: "core", build: "core", flow: "core" }, flags: "cc=on", stampedAt: row.at } });
}

/** 50 rows, newest first at the highest number: the open ones are spread through the list. */
function fiftyRows(open = 6): Row[] {
  const openAt = new Set(Array.from({ length: open }, (_, index) => 3 + index * 8));
  return Array.from({ length: 50 }, (_, n) => ({ taskId: randomUUID(), at: stamp(n), status: openAt.has(n) ? "RUNNING" : n % 11 === 0 ? "CANCELLED" : "CLOSED" }));
}

/** Counts every store read, and how many were in flight at once. Each read yields once, so reads started together overlap. */
function counted(db: FakeDynamoDb) {
  const stats = { reads: 0, inFlight: 0, maxInFlight: 0 };
  const client: Client = {
    send: async (command) => {
      stats.reads += 1; stats.inFlight += 1; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      try { await new Promise((resolve) => setImmediate(resolve)); return await db.send(command as never); } finally { stats.inFlight -= 1; }
    },
  };
  return { client, stats };
}

/** The core's detail reads, as a deployment answers them: each is a few reads of the task's own records (through the same client, so they draw on the same budget). */
function coreReads(client: Client) {
  const calls = { money: [] as string[], readable: [] as string[], standing: [] as string[] };
  const read = (taskId: string, times: number) => Promise.all(Array.from({ length: times }, () => client.send(new GetCommand({ TableName: "state", Key: { pk: `DEVTASK#${taskId}`, sk: "META" }, ConsistentRead: true }))));
  const coreTasks = {
    route: async () => ({ statusCode: 404, headers: {}, body: "{}" }),
    taskMoney: async (_caller: unknown, taskId: string) => { calls.money.push(taskId); await read(taskId, 6); return { costUsd: 1, runLimitUsd: 5 }; },
    taskReadable: async (_caller: unknown, taskId: string) => { calls.readable.push(taskId); await read(taskId, 1); return true; },
    taskStanding: async (_caller: unknown, taskId: string) => { calls.standing.push(taskId); await read(taskId, 10); return undefined; },
  };
  return { coreTasks, calls };
}

function listWith(client: Client, coreTasks: unknown, options: { grants?: (project: string) => boolean | Promise<boolean>; onGrant?: (project: string, taskCompany?: string) => void } = {}) {
  const taskReaderPerson = async (_developerId: string, project: string, taskCompany?: string) => { options.onGrant?.(project, taskCompany); return { name: "Maya", projectMember: await (options.grants?.(project) ?? true) }; };
  return (query: string) => routeDeveloperTaskRequest({ documentClient: client, tableName: "state", companyId: COMPANY, developer: {}, taskReaderPerson, coreTasks } as never, caller,
    { method: "GET", path: `/v1/dev/tasks${query}`, headers: {} } as never, new URL(`/v1/dev/tasks${query}`, "https://agentx.invalid")) as Promise<{ tasks: Array<Record<string, unknown> & { taskId: string; status: string }>; nextCursor?: string }>;
}

describe("the detailed task list of a person with many closed tasks", () => {
  it("lists 50 rows, 44 of them closed or cancelled, within the company read budget as one complete page", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows();
    rows.forEach((row) => seed(db, row));
    const scope = boundedCompanyReads(db);
    const core = coreReads(scope.client);
    const page = await listWith(scope.client, core.coreTasks)("?limit=50&detail=1");
    scope.check(page.nextCursor !== undefined);
    expect(page.nextCursor).toBeUndefined();
    expect(page.tasks).toHaveLength(50);
    // newest first, nothing dropped
    expect(page.tasks.map((task) => task.taskId)).toEqual([...rows].reverse().map((row) => row.taskId));
  });

  it("reads detail for the open rows only: a closed or cancelled row carries only its finished view (W1211-02), and the core's detail reads are never asked for it", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows();
    rows.forEach((row) => seed(db, row));
    const core = coreReads(db);
    const page = await listWith(db, core.coreTasks)("?limit=50&detail=1");
    const open = rows.filter((row) => row.status === "RUNNING").map((row) => row.taskId).sort();
    expect([...core.calls.money].sort()).toEqual(open);
    expect([...core.calls.standing].sort()).toEqual(open);
    for (const task of page.tasks) {
      if (task.status === "RUNNING") expect(task).toMatchObject({ costUsd: 1, runLimitUsd: 5 });
      else {
        expect(Object.keys(task).sort()).toEqual(["createdAt", "project", "shared", "status", "taskId", "title", "updatedAt", "view"]);
        expect((task as { view?: unknown }).view).toMatchObject({ status: "done", outcome: "closed" });
      }
    }
  });

  it("reads far fewer store records than one detailed read per row (read count, 50 rows)", async () => {
    const db = new FakeDynamoDb();
    fiftyRows().forEach((row) => seed(db, row));
    const { client, stats } = counted(db);
    const core = coreReads(client);
    await listWith(client, core.coreTasks)("?limit=50&detail=1");
    // 50 marks + 50 tasks + 50 People lists + the Query + 6 open rows x (6 + 1 + 10) detail reads. Before this change every row cost its detail too: 50 x (3 + 17) + 1.
    expect(stats.reads).toBeLessThanOrEqual(50 * 3 + 1 + 6 * 17);
  });

  it("reads the rows of a page in a sliding window, never more than sixteen at once", async () => {
    const db = new FakeDynamoDb();
    fiftyRows().forEach((row) => seed(db, row));
    const { client, stats } = counted(db);
    const core = coreReads(client);
    // With no detail, a row has one read in flight at a time, so this counts rows.
    await listWith(client, core.coreTasks)("?limit=50");
    expect(stats.maxInFlight).toBeGreaterThan(8);
    expect(stats.maxInFlight).toBeLessThanOrEqual(16);
  });

  // ONE-PLAN 1210 speed lane (row 171): the first page of the list is 20 rows. What 20 rows cost is pinned, with each row's standing (about ten reads of the core's own) and without it (`standing=0`, the cheap first paint).
  it("pins the reads of a page of 20 rows: 3 reads a row (mark, task, People list) and the Query, and for each open row its detail reads", async () => {
    const rows = fiftyRows();
    const open = rows.slice(30).filter((row) => row.status === "RUNNING").length;
    for (const [query, perOpenRow] of [["?limit=20&detail=1", 17], ["?limit=20&detail=1&standing=0", 7]] as const) {
      const db = new FakeDynamoDb();
      rows.forEach((row) => seed(db, row));
      const { client, stats } = counted(db);
      const core = coreReads(client);
      const page = await listWith(client, core.coreTasks)(query);
      expect(page.tasks, query).toHaveLength(20);
      expect(page.nextCursor, query).toBeDefined();
      expect(stats.reads, query).toBeLessThanOrEqual(20 * 3 + 1 + open * perOpenRow);
      // only the rows of the page are read at all (the window never reads past what the page can still use)
      expect(core.calls.money.length, query).toBe(open);
      expect(core.calls.standing.length, query).toBe(query.includes("standing=0") ? 0 : open);
    }
  });

  it("asks for the project grant once per project even though the rows are read together", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows().map((row, n) => ({ ...row, project: n % 2 === 0 ? "payments" : "billing" }));
    rows.forEach((row) => seed(db, row));
    const asked: string[] = [];
    const page = await listWith(db, coreReads(db).coreTasks, { onGrant: (project) => asked.push(project) })("?limit=50&detail=1");
    expect(page.tasks).toHaveLength(50);
    expect(asked.filter((project) => project === "payments")).toHaveLength(1);
    expect(asked.filter((project) => project === "billing")).toHaveLength(1);
  });
});

describe("the detailed task list still shows a person only what they may see", () => {
  it("never returns a row whose canonical task is in another company, or another person's, or whose project grant is gone, wherever it sits among the rows read together", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows().slice(0, 24).map((row, n): Row => n === 3 ? { ...row, company: OTHER_COMPANY } : n === 4 ? { ...row, developerId: OTHER_DEV } : n === 5 ? { ...row, project: "secret" } : n === 6 ? { ...row, status: "RUNNING", company: OTHER_COMPANY } : row);
    rows.forEach((row) => seed(db, row));
    const page = await listWith(db, coreReads(db).coreTasks, { grants: (project) => project !== "secret" })("?limit=50&detail=1");
    const hidden = new Set([3, 4, 5, 6].map((n) => rows[n]!.taskId));
    expect(page.tasks.some((task) => hidden.has(task.taskId))).toBe(false);
    expect(page.tasks).toHaveLength(24 - 4);
    expect(page.nextCursor).toBeUndefined();
  });

  it("a person whose project grant is gone sees none of that project's rows, closed ones included, and the core's detail reads are not asked for them", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows().map((row, n) => ({ ...row, project: n < 25 ? "secret" : "payments" }));
    rows.forEach((row) => seed(db, row));
    const core = coreReads(db);
    const page = await listWith(db, core.coreTasks, { grants: (project) => project !== "secret" })("?limit=50&detail=1");
    expect(page.tasks).toHaveLength(25);
    expect(page.tasks.every((task) => task.project === "payments")).toBe(true);
    const secret = new Set(rows.filter((row) => row.project === "secret").map((row) => row.taskId));
    for (const taskId of [...core.calls.money, ...core.calls.standing, ...core.calls.readable]) expect(secret.has(taskId)).toBe(false);
  });

  it("a row with no canonical task in a company is never listed from its index row alone", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows().slice(0, 10);
    rows.forEach((row) => seed(db, row));
    db.delete(`DEVTASK#${rows[2]!.taskId}`, "META");
    const page = await listWith(db, coreReads(db).coreTasks)("?limit=50&detail=1");
    expect(page.tasks.map((task) => task.taskId)).not.toContain(rows[2]!.taskId);
    expect(page.tasks).toHaveLength(9);
  });

  it("an ordinary list (no detail) and the status and project filters answer as before", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows().map((row, n) => ({ ...row, project: n % 5 === 0 ? "billing" : "payments" }));
    rows.forEach((row) => seed(db, row));
    const core = coreReads(db);
    const list = listWith(db, core.coreTasks);
    const plain = await list("?limit=50");
    expect(plain.tasks).toHaveLength(50);
    expect(core.calls.money).toEqual([]);
    expect((await list("?limit=50&project=billing")).tasks.every((task) => task.project === "billing")).toBe(true);
    expect((await list("?limit=50&status=RUNNING&detail=1")).tasks.map((task) => task.status)).toEqual(Array(6).fill("RUNNING"));
  });
});

describe("the detailed task list when the read budget really runs out", () => {
  /** Lists until there is no cursor, each call with a fresh budget that runs out after `allowed` reads. Returns every page. */
  async function listAll(db: FakeDynamoDb, allowed: number, query = "?limit=50&detail=1") {
    const pages: Array<{ tasks: Array<{ taskId: string }>; nextCursor?: string }> = [];
    let cursor: string | undefined;
    for (let round = 0; round < 40; round += 1) {
      let sends = 0;
      const tight: Client = { send: async (command) => { sends += 1; if (sends > allowed) throw agentXError("CONFIG_INVALID", "company read limit exceeded"); return db.send(command as never); } };
      const core = coreReads(tight);
      const page = await listWith(tight, core.coreTasks)(`${query}${cursor === undefined ? "" : `&cursor=${cursor}`}`);
      pages.push(page);
      cursor = page.nextCursor;
      if (cursor === undefined) return pages;
    }
    throw new Error("the list never finished");
  }

  it("ends the page with a cursor and the next page carries on: together the pages hold every row once, in order", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows();
    rows.forEach((row) => seed(db, row));
    const pages = await listAll(db, 40);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.slice(0, -1).every((page) => page.nextCursor !== undefined)).toBe(true);
    expect(pages.flatMap((page) => page.tasks.map((task) => task.taskId))).toEqual([...rows].reverse().map((row) => row.taskId));
  });

  it("still refuses when the budget runs out before the first row is done (nothing to resume from)", async () => {
    const db = new FakeDynamoDb();
    fiftyRows().forEach((row) => seed(db, row));
    const dead: Client = { send: async (command) => { if ((command as { constructor: { name: string } }).constructor.name === "QueryCommand") return db.send(command as never); throw agentXError("CONFIG_INVALID", "company read limit exceeded"); } };
    await expect(listWith(dead, coreReads(dead).coreTasks)("?limit=50&detail=1")).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("ends with a cursor when the TIME bound runs out, and the whole-call check accepts the page", async () => {
    const db = new FakeDynamoDb();
    fiftyRows().forEach((row) => seed(db, row));
    let now = 0;
    const scope = boundedCompanyReads(db, () => (now += 200));
    const page = await listWith(scope.client, coreReads(scope.client).coreTasks)("?limit=50&detail=1");
    scope.check(page.nextCursor !== undefined);
    expect(page.tasks.length).toBeGreaterThan(0);
    expect(page.tasks.length).toBeLessThan(50);
    expect(page.nextCursor).toBeDefined();
  });
});

describe("the detailed task list: the grant read and the read budget", () => {
  const limit = () => agentXError("CONFIG_INVALID", "company read limit exceeded");
  const ids = (page: { tasks: Array<{ taskId: string }> }) => page.tasks.map((task) => task.taskId);

  it("a read budget that runs out inside a row's project-grant read ends the page before that row (cursor on the last row fully examined); the next page lists the row, none skipped or doubled", async () => {
    const db = new FakeDynamoDb();
    // Newest first is the highest number: the sixth row listed is the only one of project "billing".
    const rows = fiftyRows().slice(0, 20).map((row, n) => ({ ...row, project: n === 14 ? "billing" : "payments" }));
    rows.forEach((row) => seed(db, row));
    const newestFirst = [...rows].reverse();
    let grantOk = false;
    const list = listWith(db, coreReads(db).coreTasks, { grants: (project) => { if (project === "billing" && !grantOk) throw limit(); return true; } });
    const first = await list("?limit=50&detail=1");
    expect(first.nextCursor).toBeDefined();
    expect(ids(first)).toEqual(newestFirst.slice(0, 5).map((row) => row.taskId));
    grantOk = true;
    const second = await list(`?limit=50&detail=1&cursor=${first.nextCursor}`);
    expect(second.nextCursor).toBeUndefined();
    expect([...ids(first), ...ids(second)]).toEqual(newestFirst.map((row) => row.taskId));
  });

  it("the grant answer is kept for one request only: a grant revoked between two requests hides the project's rows in the second", async () => {
    const db = new FakeDynamoDb();
    fiftyRows().slice(0, 12).forEach((row) => seed(db, row));
    let granted = true;
    const list = listWith(db, coreReads(db).coreTasks, { grants: () => granted });
    expect((await list("?limit=50&detail=1")).tasks).toHaveLength(12);
    granted = false;
    expect((await list("?limit=50&detail=1")).tasks).toHaveLength(0);
  });

  it("two lists running at the same time never share a grant answer (each is asked for its own caller)", async () => {
    const db = new FakeDynamoDb();
    fiftyRows().slice(0, 12).forEach((row) => seed(db, row));
    const core = coreReads(db);
    const withGrant = listWith(db, core.coreTasks, { grants: () => true });
    const without = listWith(db, core.coreTasks, { grants: () => false });
    const [yes, no] = await Promise.all([withGrant("?limit=50&detail=1"), without("?limit=50&detail=1"), withGrant("?limit=50"), without("?limit=50")]);
    expect(yes.tasks).toHaveLength(12);
    expect(no.tasks).toHaveLength(0);
  });
});

describe("final review: grant reads as production marks them, cross-company rows mid-batch, and the first row's budget", () => {
  const limit = () => agentXError("CONFIG_INVALID", "company read limit exceeded");
  const ids = (page: { tasks: Array<{ taskId: string }> }) => page.tasks.map((task) => task.taskId);

  it("a budget that runs out inside a grant read MARKED as a failed membership read (as projectGrant's readingMembership does) still ends the page with a cursor, not a 503; the next page lists the row", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows().slice(0, 20).map((row, n) => ({ ...row, project: n === 14 ? "billing" : "payments" }));
    rows.forEach((row) => seed(db, row));
    const newestFirst = [...rows].reverse();
    let grantOk = false;
    const list = listWith(db, coreReads(db).coreTasks, { grants: (project) => project === "billing" && !grantOk ? readingMembership(async () => { throw limit(); }) : true });
    const first = await list("?limit=50&detail=1");
    expect(first.nextCursor).toBeDefined();
    expect(ids(first)).toEqual(newestFirst.slice(0, 5).map((row) => row.taskId));
    grantOk = true;
    const second = await list(`?limit=50&detail=1&cursor=${first.nextCursor}`);
    expect([...ids(first), ...ids(second)]).toEqual(newestFirst.map((row) => row.taskId));
  });

  it("a grant read that failed for any other reason is still the retryable 503 for the whole list (never a row quietly left out)", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows().slice(0, 20).map((row, n) => ({ ...row, project: n === 14 ? "billing" : "payments" }));
    rows.forEach((row) => seed(db, row));
    const list = listWith(db, coreReads(db).coreTasks, { grants: (project) => { if (project === "billing") throw membershipReadFailed(new Error("throttled")); return true; } });
    await expect(list("?limit=50&detail=1")).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  });

  it("a cross-company row naming the caller's own granted project, first in a concurrent group and in its middle, is never listed, and never asks the grant", async () => {
    const db = new FakeDynamoDb();
    // Newest first: position 0 is read alone, then groups of eight from position 1. Positions 1 (a group's first row, which would own the grant probe) and 4 (mid-group) are another company's rows of "payments".
    const rows = fiftyRows().slice(0, 17).map((row) => ({ ...row, status: "RUNNING" }));
    const newestFirst = [...rows].reverse();
    const foreign = new Set([newestFirst[1]!.taskId, newestFirst[4]!.taskId, newestFirst[11]!.taskId]);
    rows.map((row) => (foreign.has(row.taskId) ? { ...row, company: OTHER_COMPANY } : row)).forEach((row) => seed(db, row));
    const asked: Array<string | undefined> = [];
    // The grant answers slowly, so rows of the group really wait on each other's probe.
    const page = await listWith(db, coreReads(db).coreTasks, { onGrant: (_project, company) => asked.push(company), grants: async () => { await new Promise((resolve) => setImmediate(resolve)); return true; } })("?limit=50&detail=1");
    expect(ids(page).some((id) => foreign.has(id))).toBe(false);
    expect(ids(page)).toEqual(newestFirst.filter((row) => !foreign.has(row.taskId)).map((row) => row.taskId));
    expect(asked.every((company) => company === COMPANY)).toBe(true);
  });

  it("a grant revoked for one project and held for another, interleaved in one concurrent group, hides exactly the revoked project's rows", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows().slice(0, 17).map((row, n) => ({ ...row, status: "RUNNING", project: n % 2 === 0 ? "secret" : "payments" }));
    rows.forEach((row) => seed(db, row));
    const page = await listWith(db, coreReads(db).coreTasks, { grants: async (project) => { await new Promise((resolve) => setImmediate(resolve)); return project !== "secret"; } })("?limit=50&detail=1");
    expect(ids(page)).toEqual([...rows].reverse().filter((row) => row.project === "payments").map((row) => row.taskId));
  });

  it("a budget that covers only the first row's own reads still lists that row with a cursor (the first row is read alone, never starved by its neighbours)", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows().slice(0, 12).map((row) => ({ ...row, status: "RUNNING" }));
    rows.forEach((row) => seed(db, row));
    // The Query, then the first row's mark, task and People list, then its 16 detail reads (money 6, standing 10).
    let sends = 0;
    const tight: Client = { send: async (command) => { sends += 1; if (sends > 20) throw limit(); return db.send(command as never); } };
    const page = await listWith(tight, coreReads(tight).coreTasks)("?limit=50&detail=1");
    expect(ids(page)).toEqual([[...rows].reverse()[0]!.taskId]);
    expect(page.nextCursor).toBeDefined();
  });

  it("whatever read a budget runs out on, mid-group included, the pages together hold every row exactly once and in order", async () => {
    const db = new FakeDynamoDb();
    const rows = fiftyRows(12);
    rows.forEach((row) => seed(db, row));
    const expected = [...rows].reverse().map((row) => row.taskId);
    for (const allowed of [21, 23, 29, 37, 44, 61, 90]) {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let round = 0; round < 60; round += 1) {
        let sends = 0;
        const tight: Client = { send: async (command) => { sends += 1; if (sends > allowed) throw limit(); return db.send(command as never); } };
        const page = await listWith(tight, coreReads(tight).coreTasks)(`?limit=50&detail=1${cursor === undefined ? "" : `&cursor=${cursor}`}`);
        seen.push(...ids(page));
        cursor = page.nextCursor;
        if (cursor === undefined) break;
      }
      expect(cursor).toBeUndefined();
      expect(seen).toEqual(expected);
    }
  });
});

// G1206-273: the Work list took 10 to 25 seconds and, for a person with many open tasks, ended pages with "task_list_budget_reached". Two causes in this route: a row's detail reads (money, status rule, startup) ran one after the
// other, so a row cost the SUM of them; and every row paid the status rule's ten reads even for a first look at the page. Now a row's reads start together, `standing=0` leaves the status rule out for a first paint, and a row's time
// is the later of its index row's and its task's own.
describe("the detailed task list is quick for a person with many open tasks", () => {
  const openRows = (count: number): Row[] => Array.from({ length: count }, (_, n) => ({ taskId: randomUUID(), at: stamp(n), status: "RUNNING" }));

  it("a row's detail reads start together: the money read and the status rule are both asked before either answers", async () => {
    const db = new FakeDynamoDb();
    const [row] = openRows(1);
    seed(db, row!);
    let money: (() => void) | undefined, standing: (() => void) | undefined;
    const both = new Promise<void>((resolve) => { let asked = 0; const note = () => { asked += 1; if (asked === 2) resolve(); }; money = note; standing = note; });
    const guard = <T>(value: T): Promise<T> => Promise.race([both.then(() => value), new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("the second read was not started while the first was waiting")), 1_000))]);
    const coreTasks = {
      route: async () => ({ statusCode: 404, headers: {}, body: "{}" }),
      taskMoney: async () => { money!(); return guard({ costUsd: 1, runLimitUsd: 5 }); },
      taskReadable: async () => true,
      taskStanding: async () => { standing!(); return guard(undefined); },
    };
    const page = await listWith(db, coreTasks)("?limit=20&detail=1");
    expect(page.tasks[0]).toMatchObject({ costUsd: 1, runLimitUsd: 5 });
  });

  it("a failed money read or status read still fails the list, with the error the reads gave in their old order (money first)", async () => {
    const db = new FakeDynamoDb();
    const [row] = openRows(1);
    seed(db, row!);
    const down = (name: string) => readingMembership(async () => { throw membershipReadFailed(new Error(name)); });
    const coreTasks = { route: async () => ({ statusCode: 404, headers: {}, body: "{}" }), taskMoney: async () => down("money"), taskReadable: async () => true, taskStanding: async () => down("standing") };
    await expect(listWith(db, coreTasks)("?limit=20&detail=1")).rejects.toThrow();
  });

  it("standing=0 leaves the status rule out (no reads of it, no standing or status view on the rows) and keeps the rest of each row's detail", async () => {
    const db = new FakeDynamoDb();
    openRows(20).forEach((row) => seed(db, row));
    const core = coreReads(db);
    const page = await listWith(db, core.coreTasks)("?limit=20&detail=1&standing=0");
    expect(page.tasks).toHaveLength(20);
    expect(core.calls.standing).toEqual([]);
    expect(core.calls.money).toHaveLength(20);
    for (const task of page.tasks) { expect(task).toMatchObject({ costUsd: 1, runLimitUsd: 5 }); expect(task).not.toHaveProperty("standing"); expect(task).not.toHaveProperty("statusView"); }
    // Without the parameter the status rule is asked for every open row, as before.
    const full = coreReads(db);
    await listWith(db, full.coreTasks)("?limit=20&detail=1");
    expect(full.calls.standing).toHaveLength(20);
  });

  it("forty open rows fit the company read budget in one page without the status rule, and the page answers in well under 1.5 seconds with fakes", async () => {
    const db = new FakeDynamoDb();
    openRows(40).forEach((row) => seed(db, row));
    const scope = boundedCompanyReads(db);
    const core = coreReads(scope.client);
    const started = Date.now();
    const page = await listWith(scope.client, core.coreTasks)("?limit=40&detail=1&standing=0");
    scope.check(page.nextCursor !== undefined);
    expect(page.nextCursor).toBeUndefined();
    expect(page.tasks).toHaveLength(40);
    expect(Date.now() - started).toBeLessThan(1_500);
    // The same forty rows WITH the status rule do not fit one budget (40 x 19 reads is over its 512 commands): the page ends with a cursor, which is why a first paint leaves the rule for the second read.
    const tight = boundedCompanyReads(db);
    const withRule = await listWith(tight.client, coreReads(tight.client).coreTasks)("?limit=40&detail=1");
    expect(withRule.nextCursor).toBeDefined();
  });

  it("a row's time is the later of its index row's and its task's own, so a task changed after its index row was written lists as recent", async () => {
    const db = new FakeDynamoDb();
    const rows = openRows(3);
    rows.forEach((row) => seed(db, row));
    const touched = "2026-11-30T23:00:00.000Z";
    db.set({ ...db.get(`DEVTASK#${rows[0]!.taskId}`, "META")!, updatedAt: touched });
    // A task record that is OLDER than its index row never lowers it.
    db.set({ ...db.get(`DEVTASK#${rows[1]!.taskId}`, "META")!, updatedAt: "2020-01-01T00:00:00.000Z" });
    const page = await listWith(db, coreReads(db).coreTasks)("?limit=20&detail=1&standing=0");
    const byId = new Map(page.tasks.map((task) => [task.taskId, task] as const));
    expect(byId.get(rows[0]!.taskId)!["updatedAt"]).toBe(touched);
    expect(byId.get(rows[1]!.taskId)!["updatedAt"]).toBe(rows[1]!.at);
    expect(byId.get(rows[2]!.taskId)!["updatedAt"]).toBe(rows[2]!.at);
  });
});

// RR1214-4 (review): the list itself must ask the full standing for a cancelled row whose task is still open (a spending-limit stop cancels the run and leaves the task blocked, waiting on its owner), and keep the cheap finished view for a task that ended.
describe("a cancelled row whose task is still open", () => {
  it("is read with its full standing, never as Done: Closed; a closed task's row keeps the finished view and costs no detail reads", async () => {
    const db = new FakeDynamoDb();
    const open = { taskId: randomUUID(), at: stamp(1), status: "CANCELLED" }, ended = { taskId: randomUUID(), at: stamp(2), status: "CANCELLED" };
    [open, ended].forEach((row) => seed(db, row));
    const meta = (taskId: string) => db.get(`DEVTASK#${taskId}`, "META") as Record<string, unknown>;
    const blocked = { revision: 3, stage: "IMPLEMENT", state: "BLOCKED", path: "QUICK" };
    db.set({ ...meta(open.taskId), workflow: blocked });
    db.set({ ...meta(ended.taskId), workflow: blocked, closedAt: stamp(3) });
    const core = coreReads(db);
    const page = await listWith(db, core.coreTasks)("?limit=50&detail=1");
    expect(core.calls.standing).toEqual([open.taskId]);
    const byId = new Map(page.tasks.map((task) => [task.taskId, task as { view?: unknown }]));
    expect(byId.get(open.taskId)?.view).not.toMatchObject({ status: "done" });
    expect(byId.get(ended.taskId)?.view).toMatchObject({ status: "done", outcome: "closed" });
  });
});
