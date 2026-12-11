// The in-app inbox read (`GET /v1/app/inbox`, Cloud's asks with limit=1) must stay fast for a person with many rows: the rows of a page are checked a few at a time, the person's company role and project grants
// are read once for the request, and the first page counts the newest ten unread rows (the badge reads "9+" from ten). None of this changes who may see a row: each row keeps its own company, session, owner and grant checks, a row of
// another company is never listed however the batch runs, the order is the order of one-by-one reads, and a read budget that runs out ends the page before the row with a cursor, never a row left out.
import { describe, expect, it } from "vitest";
import { agentSessionKey, type JsonValue, type OrgId, type Principal } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { createTaskSessionItems, developerIdOf, refreshSessionSummary, taskSessionId, type SessionTaskFacts, type SummaryDependencies } from "../../packages/broker/src/core/sessions/index.js";
import { requestMembers, type SessionCompanyRole, type SessionMembers, type SessionProjectRole } from "../../packages/broker/src/core/sessions/access.js";
import { inboxRow } from "../../packages/broker/src/core/notify/index.js";
import { createInboxRoutes } from "../../packages/broker/src/core-host/inbox-routes.js";
import { CompanyReadItemLimit } from "../../packages/broker/src/aws/company-check.js";
import { INBOX_ROW_CONCURRENCY, INBOX_UNREAD_MAX, listInbox } from "../../packages/broker/src/core/notify/inbox.js";
import { requestReads } from "../../packages/broker/src/core/request-reads.js";

const ORG = TEST_COMPANY as OrgId;
const OTHER_ORG = "org_inboxspeed0000000001" as OrgId;
const T0 = "2026-11-09T10:00:00.000Z";
const NOW = Date.parse("2026-11-09T12:00:00.000Z");
const OWNER = testOwnerPrincipal();
const DANA: Principal = { companyId: ORG, personId: "dana", displayName: "dana", roles: ["member"], provider: "test" };
const DANA_ID = developerIdOf(DANA);
const AGENT = { agentId: "rovara-code", name: "Rovara Code", version: 1 };
const taskIdOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Key = { pk: string; sk: string };

/** The store, counted: every read, how many were in flight at once (each read yields once, so reads started together overlap), and a hook that can slow or fail one read. */
function counted(inner: MemoryDocumentStore, hook: (op: "get" | "query", key: Key) => Promise<void> | void = () => undefined, batch = true) {
  const stats = { reads: 0, inFlight: 0, maxInFlight: 0, calls: 0, shareQueries: 0, getMany: 0 };
  const around = async <T>(op: "get" | "query", key: Key, run: () => Promise<T>): Promise<T> => {
    stats.reads += 1; stats.calls += 1; stats.inFlight += 1; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try { await new Promise((resolve) => setImmediate(resolve)); await hook(op, key); return await run(); } finally { stats.inFlight -= 1; }
  };
  const store = Object.create(inner) as MemoryDocumentStore;
  store.get = ((key: Key) => around("get", key, () => inner.get(key)));
  store.query = ((request: Parameters<MemoryDocumentStore["query"]>[0]) => { if ((request.sk as { prefix?: string } | undefined)?.prefix === "SHARE#") stats.shareQueries += 1; return around("query", { pk: request.pk, sk: "" }, () => inner.query(request)); });
  // A `getMany` is one call however many keys it holds (the real store sends one batch per hundred keys); the records it reads are read on the inner store, so they are not counted again as single gets.
  // `batch: false` is a store whose batch read is down: the request primes nothing and every row reads its own records (the path before the batch read).
  // A batch read is budgeted and slowed like the reads in it (the hook sees each key as a `get`), so a read that runs out of budget fails the batch as it would on the real store.
  store.getMany = (async (keys: readonly Key[]) => { stats.calls += 1; stats.getMany += 1; if (!batch) throw new Error("batch read down"); for (const key of keys) await hook("get", key); return inner.getMany(keys); });
  return { store: store, stats };
}

/** The members seam, with every ask counted. */
function countedMembers() {
  const roles = new Map<string, SessionCompanyRole>();
  const grants = new Map<string, SessionProjectRole>();
  const calls = { companyRole: 0, projectGrant: 0 };
  const members: SessionMembers = {
    companyRole: async (who) => { calls.companyRole += 1; await new Promise((resolve) => setImmediate(resolve)); return roles.get(`${who.companyId}|${who.developerId}`); },
    projectGrant: async (who, project) => { calls.projectGrant += 1; await new Promise((resolve) => setImmediate(resolve)); return grants.get(`${who.companyId}|${who.developerId}|${project}`); },
  };
  return { members, calls, roles, grants };
}

async function addSession(store: MemoryDocumentStore, n: number, orgId: OrgId = ORG, project = "web") {
  const taskId = taskIdOf(n);
  const sessionId = taskSessionId(taskId);
  await store.transact(createTaskSessionItems({ orgId, sessionId, taskId, project, agent: AGENT, title: `Task ${String(n)}`, owner: OWNER, origin: "app", payer: { kind: "member", developerId: developerIdOf(OWNER) } as never, now: T0 }));
  const facts: { value: SessionTaskFacts } = { value: { companyId: orgId, taskId, project, ownerDeveloperId: developerIdOf(OWNER), runStatus: "RUNNING", workflow: { stage: "IMPLEMENT", state: "RUNNING" }, step: "Coding", updatedAt: T0 } };
  let ms = NOW - 3_600_000;
  const deps: SummaryDependencies = { store, facts: { read: async () => facts.value }, cost: { costUsd: async () => 0 }, now: () => new Date(ms), log: () => undefined };
  for (const [stage, state] of [["IMPLEMENT", "RUNNING"], ["PLAN_REVIEW", "WAITING"]] as const) { facts.value = { ...facts.value, workflow: { stage, state } }; ms += 1000; await refreshSessionSummary(deps, orgId, sessionId); }
  return { sessionId, taskId };
}

/** Dana's inbox: `count` rows (row n is n minutes old, so row 1 is newest), each for a session of the owner that Dana reads through her project grant. */
/** `tasks`: also write each session's task record ("task"), and a People list naming only the owner ("people"), as a hosted company has them. */
async function world(count: number, options: { hook?: Parameters<typeof counted>[1]; projectOf?: (n: number) => string; log?: (entry: Record<string, unknown>) => void; batch?: boolean; tasks?: "task" | "people" } = {}) {
  const base = new MemoryDocumentStore();
  const sessions: Array<{ sessionId: string; taskId: string }> = [];
  for (let n = 1; n <= count; n += 1) {
    const made = await addSession(base, n, ORG, options.projectOf?.(n) ?? "web");
    sessions.push(made);
    if (options.tasks !== undefined) await base.put({ item: { pk: `DEVTASK#${made.taskId}`, sk: "META", orgId: ORG, taskId: made.taskId, developerId: OWNER.personId } });
    if (options.tasks === "people") await base.put({ item: { pk: `DEVTASK#${made.taskId}`, sk: "PEOPLE", schemaVersion: 1, revision: 1, people: [{ developerId: OWNER.personId, name: "owner", role: "owner" }] } });
    await base.put({ item: inboxRow({ orgId: ORG, developerId: DANA_ID, sessionId: made.sessionId, kind: "needs_you", at: new Date(NOW - n * 60_000).toISOString(), nowMs: NOW }) });
  }
  const m = countedMembers();
  m.roles.set(`${ORG}|${DANA_ID}`, "member");
  m.grants.set(`${ORG}|${DANA_ID}|web`, "contributor");
  const reads = counted(base, options.hook, options.batch);
  const routes = createInboxRoutes({ store: reads.store, companyId: ORG, origin: () => "https://app.example", members: m.members, now: () => NOW, ...(options.log === undefined ? {} : { log: options.log }) });
  const list = async (query = "") => {
    const answer = await routes({ method: "GET", path: `/v1/app/inbox${query}`, headers: {}, body: "" }, { principal: DANA });
    return JSON.parse(answer!.body) as { items: Array<{ sessionId: string; read: boolean }>; unread?: number; nextCursor?: string };
  };
  return { base, reads, m, sessions, list };
}

describe("the inbox read of a person with many rows", () => {
  it("reads far less than one role and one grant per row, and checks the rows together (read count, 40 rows, limit 1 as Cloud asks), also when the batch read is down", async () => {
    const w = await world(40, { batch: false });
    const page = await w.list("?limit=1");
    expect(page.items).toHaveLength(1);
    expect(page.unread).toBe(INBOX_UNREAD_MAX);
    // The company role and the project grant are read once for the request, not once per row (before: 40 and 40).
    expect(w.m.calls.companyRole).toBe(1);
    expect(w.m.calls.projectGrant).toBe(1);
    // With no batch read each row reads its own records (the session, the task, its People list: three per row, and no shares for a person who already holds a level) plus the inbox query and the batches that failed.
    expect(w.reads.stats.reads).toBeLessThanOrEqual(40 * 3 + 6);
    expect(w.reads.stats.maxInFlight).toBeGreaterThan(1);
    expect(w.reads.stats.maxInFlight).toBeLessThanOrEqual(INBOX_ROW_CONCURRENCY);
  });

  it.each([true, false])("keeps the same answer as one-by-one reads: the order, the unread count, the cursor and the next page, however long each row takes to check (batch read %s)", async (batch) => {
    // The newest rows are checked slowest, so a page that kept the order of whichever finished first would list the oldest first.
    const turns = new Map<string, number>();
    const w = await world(30, { batch, hook: async (op, key) => { if (op !== "get") return; for (const [sessionId, count] of turns) if (key.pk.includes(sessionId)) for (let turn = 0; turn < count; turn += 1) await new Promise((resolve) => setImmediate(resolve)); } });
    w.sessions.forEach((one, position) => turns.set(one.sessionId, (30 - position) * 2));
    const first = await w.list("?limit=7");
    expect(first.items.map((item) => item.sessionId)).toEqual(w.sessions.slice(0, 7).map((one) => one.sessionId));
    expect(first.unread).toBe(INBOX_UNREAD_MAX);
    const second = await w.list(`?limit=7&cursor=${first.nextCursor!}`);
    expect(second.items.map((item) => item.sessionId)).toEqual(w.sessions.slice(7, 14).map((one) => one.sessionId));
    expect(second.unread).toBeUndefined();
    expect((await w.list("?limit=7")).items.map((item) => item.sessionId)).toEqual(first.items.map((item) => item.sessionId));
    if (!batch) expect(w.reads.stats.maxInFlight).toBeGreaterThan(1);
  });

  it.each([true, false])("never lists a row of another company or a session that is not the person's, whatever the batch around it (cross-company row in the middle of a concurrent batch; batch read %s)", async (batch) => {
    const w = await world(20, { batch });
    // Row 10's session record names another company; row 11 is an inbox row written for another company; row 12's session is gone.
    const middle = w.sessions[9]!;
    const record = await w.base.get(agentSessionKey(ORG, middle.sessionId, "META"));
    await w.base.put({ item: { ...record!, orgId: OTHER_ORG } });
    await w.base.put({ item: inboxRow({ orgId: OTHER_ORG, developerId: DANA_ID, sessionId: w.sessions[10]!.sessionId, kind: "needs_you", at: new Date(NOW - 11 * 60_000).toISOString(), nowMs: NOW }) });
    await w.base.delete({ key: agentSessionKey(ORG, w.sessions[11]!.sessionId, "META") });
    const page = await w.list("?limit=50");
    const listed = page.items.map((item) => item.sessionId);
    expect(listed).toEqual(w.sessions.filter((_, index) => index !== 9 && index !== 11).map((one) => one.sessionId));
    expect(listed).not.toContain(middle.sessionId);
    // The ten newest unread rows are counted; row 10 (another company's session) is one of them and does not stand.
    expect(page.unread).toBe(9);
    // The batch really did run together (otherwise this proves nothing about concurrency).
    if (!batch) expect(w.reads.stats.maxInFlight).toBeGreaterThan(1);
  });

  it("never shares a role or a grant between two people or two companies, and does not keep a read that failed", async () => {
    const inner = countedMembers();
    inner.roles.set(`${ORG}|a`, "member");
    inner.grants.set(`${ORG}|a|web`, "contributor");
    const members = requestMembers(inner.members);
    const person = (companyId: string, developerId: string) => ({ companyId, developerId, principal: { companyId, personId: developerId, displayName: "x", roles: ["member"], provider: "test" } as Principal });
    expect(await members.companyRole(person(ORG, "a"))).toBe("member");
    expect(await members.companyRole(person(ORG, "b"))).toBeUndefined();
    expect(await members.companyRole(person(OTHER_ORG, "a"))).toBeUndefined();
    expect(await members.projectGrant(person(ORG, "a"), "web")).toBe("contributor");
    expect(await members.projectGrant(person(ORG, "a"), "api")).toBeUndefined();
    expect(await members.projectGrant(person(ORG, "b"), "web")).toBeUndefined();
    expect(await members.projectGrant(person(OTHER_ORG, "a"), "web")).toBeUndefined();
    expect(inner.calls).toEqual({ companyRole: 3, projectGrant: 4 });
    // The same ask again is answered from the request's own memory.
    await members.companyRole(person(ORG, "a"));
    expect(inner.calls.companyRole).toBe(3);
    // A read that failed is asked again by the next row.
    let attempts = 0;
    const flaky = requestMembers({ companyRole: async () => { attempts += 1; if (attempts === 1) throw new Error("down"); return "member" as const; }, projectGrant: async () => undefined });
    await expect(flaky.companyRole(person(ORG, "a"))).rejects.toThrow("down");
    expect(await flaky.companyRole(person(ORG, "a"))).toBe("member");
  });

  it("keeps every row's own project grant check when the grant reads are shared: a project the person has no grant on is never listed, even in the middle of a batch and after a grant read that said yes for another project", async () => {
    // Rows 4, 5, 13 and 14 sit in a project Dana has no grant on (and does not own: the owner of those sessions is someone else), among rows of the project she holds.
    const hidden = new Set([4, 5, 13, 14]);
    const w = await world(20, { batch: false, projectOf: (n) => (hidden.has(n) ? "secret" : "web") });
    const page = await w.list("?limit=50");
    expect(page.items.map((item) => item.sessionId)).toEqual(w.sessions.filter((_, index) => !hidden.has(index + 1)).map((one) => one.sessionId));
    // Rows 4 and 5 are in the ten newest and do not stand.
    expect(page.unread).toBe(8);
    // One grant read per project (web and secret), one company role read: shared, but never answered for the wrong project.
    expect(w.m.calls.projectGrant).toBe(2);
    expect(w.m.calls.companyRole).toBe(1);
    expect(w.reads.stats.maxInFlight).toBeGreaterThan(1);
    // A person who lost the grant between two requests sees nothing of it in the second (nothing is kept past a request).
    w.m.grants.delete(`${ORG}|${DANA_ID}|web`);
    expect((await w.list("?limit=50")).items).toEqual([]);
    w.m.roles.delete(`${ORG}|${DANA_ID}`);
    w.m.grants.set(`${ORG}|${DANA_ID}|web`, "contributor");
    expect((await w.list("?limit=50")).items).toEqual([]);
  });

  it("a failed or refused grant read is never turned into a yes: a read that throws fails closed for its row only and is asked again, and a refusal stays a refusal for the rest of the request", async () => {
    const base = await world(3);
    let attempts = 0;
    const flakyMembers: SessionMembers = {
      ...base.m.members,
      projectGrant: async (who, project) => { attempts += 1; if (attempts === 1) throw new Error("grant store down"); return base.m.members.projectGrant(who, project); },
    };
    const routes = createInboxRoutes({ store: base.reads.store, companyId: ORG, origin: () => "https://app.example", members: flakyMembers, now: () => NOW });
    const answer = await routes({ method: "GET", path: "/v1/app/inbox?limit=50", headers: {}, body: "" }, { principal: DANA });
    const page = JSON.parse(answer!.body) as { items: Array<{ sessionId: string }> };
    // The first row's grant read failed: that row reads as nothing (never as a yes), the next ones asked again and were answered.
    expect(page.items.map((item) => item.sessionId)).toEqual(base.sessions.slice(1).map((one) => one.sessionId));
    const none = requestMembers({ companyRole: async () => "member" as const, projectGrant: async () => undefined });
    const dana = { companyId: ORG, developerId: DANA_ID, principal: DANA };
    expect(await none.projectGrant(dana, "web")).toBeUndefined();
    expect(await none.projectGrant(dana, "web")).toBeUndefined();
  });

  it("ends the page before a row whose read ran out of budget, with a cursor at the last row checked, and the next page carries on from that row", async () => {
    let failing: string | undefined;
    const w = await world(20, { hook: (op, key) => { if (op === "get" && failing !== undefined && key.pk === `DEVTASK#${failing}` && key.sk === "META") throw new CompanyReadItemLimit(); } });
    failing = w.sessions[5]!.taskId;
    const cut = await w.list("?limit=50");
    // Rows 1 to 5 are listed, nothing after the failing row and not the failing row itself: it is not quietly left out, the page ends before it.
    expect(cut.items.map((item) => item.sessionId)).toEqual(w.sessions.slice(0, 5).map((one) => one.sessionId));
    expect(cut.nextCursor).toBeDefined();
    failing = undefined;
    const rest = await w.list(`?limit=50&cursor=${cut.nextCursor!}`);
    expect(rest.items.map((item) => item.sessionId)).toEqual(w.sessions.slice(5).map((one) => one.sessionId));
    expect(rest.nextCursor).toBeUndefined();
  });

  it("fails (and never answers an empty inbox) when the very first row runs out of budget, and reads that first row alone", async () => {
    let failing = true;
    let asked = 0;
    const w = await world(20, { hook: (op, key) => { if (op === "get" && failing && key.sk === "META" && key.pk.startsWith("DEVTASK#")) { asked += 1; throw new CompanyReadItemLimit(); } } });
    const answer = await createInboxRoutes({ store: w.reads.store, companyId: ORG, origin: () => "https://app.example", members: w.m.members, now: () => NOW })({ method: "GET", path: "/v1/app/inbox", headers: {}, body: "" }, { principal: DANA }).catch((error: unknown) => error);
    expect(answer).toBeInstanceOf(CompanyReadItemLimit);
    // The batch read of the tasks stopped at its first key (the budget), then only the first row was being read alone: the rows after it had not started.
    expect(asked).toBe(2);
    failing = false;
  });
});

// The batched read of a listing (`core/request-reads.ts`): the sessions, their tasks and People lists of the rows are asked for together, and each row's access check asks only whether the person may read it. Neither
// changes who sees a row, a count or a title: every row keeps its own checks, on records read now (never kept past the request), and the checks that are skipped can only skip what cannot change the answer.
describe("the inbox read of a person with many rows: a few batched reads, the same access", () => {
  const shareKey = (sessionId: string, name: string) => agentSessionKey(ORG, sessionId, `SHARE#${name}`);
  const share = (sessionId: string, name: string, principal: JsonValue, level = "view") => ({ ...shareKey(sessionId, name), entityType: "AGENT_SESSION_SHARE", orgId: ORG, sessionId, principal, level });
  /** The task's own record (the access check reads it for the People list; the sessions of this file have none until a test needs one). */
  const withTask = (base: MemoryDocumentStore, taskId: string) => base.put({ item: { pk: `DEVTASK#${taskId}`, sk: "META", orgId: ORG, taskId, developerId: OWNER.personId } });
  const people = (taskId: string, entries: Array<[string, "owner" | "commenter" | "viewer" | "denied"]>) => ({ pk: `DEVTASK#${taskId}`, sk: "PEOPLE", schemaVersion: 1, revision: 1, people: entries.map(([developerId, role]) => ({ developerId, name: developerId, role })) });

  it("a hundred rows at limit 1 are a handful of store calls, with no share read and the ten newest unread rows counted (before: about 4 reads per row)", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const w = await world(100, { log: (entry) => lines.push(entry), tasks: "people" });
    const page = await w.list("?limit=1");
    expect(page.items).toHaveLength(1);
    expect(page.unread).toBe(INBOX_UNREAD_MAX);
    // The rows' own query, the hide rows, and the batches of sessions, tasks and People lists (a hundred keys a batch): not one read per row.
    expect(w.reads.stats.calls).toBeLessThanOrEqual(10);
    expect(w.reads.stats.getMany).toBeGreaterThanOrEqual(2);
    // Dana holds the project, so no session's shares are read for her.
    expect(w.reads.stats.shareQueries).toBe(0);
    // One timing line: counts and milliseconds, no id, title or name.
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0]!).sort()).toEqual(["calls", "event", "first", "ms", "proved", "rows_checked"]);
    expect(lines[0]).toMatchObject({ event: "inbox.list_timing", first: true, calls: w.reads.stats.calls });
    expect(JSON.stringify(lines)).not.toMatch(/ses_|Task |dana/u);
  });

  it("a record the batch read answers as absent is asked again alone (the batch leaves out what it cannot represent), so a task with no People list costs one more read, never a wrong answer", async () => {
    const w = await world(100, { tasks: "task" });
    const page = await w.list("?limit=1");
    expect(page.unread).toBe(INBOX_UNREAD_MAX);
    // The batches as above, plus one single read for each People list the batch found absent: the rows of the page with its margin and the badge's ten, not a hundred.
    expect(w.reads.stats.calls).toBeLessThanOrEqual(10 + 26 + 4);
    expect(w.reads.stats.calls).toBeGreaterThanOrEqual(10);
    expect(w.reads.stats.shareQueries).toBe(0);
  });

  it("a later page primes its own page and a margin, not the hundred rows of the first page", async () => {
    const w = await world(100, { tasks: "people" });
    const first = await w.list("?limit=5");
    const before = w.reads.stats.calls;
    const second = await w.list(`?limit=5&cursor=${first.nextCursor!}`);
    expect(second.items.map((item) => item.sessionId)).toEqual(w.sessions.slice(5, 10).map((one) => one.sessionId));
    // Few calls, and a row past the page and its margin is not asked for at all (rows 36 and on).
    expect(w.reads.stats.calls - before).toBeLessThanOrEqual(10);
    const asked = new Set<string>();
    const real = w.base.getMany.bind(w.base);
    w.base.getMany = (keys) => { for (const key of keys) asked.add(key.pk); return real(keys); };
    await w.list(`?limit=5&cursor=${first.nextCursor!}`);
    expect(asked.has(`ORG#${ORG}#SESSION#${w.sessions[9]!.sessionId}`) || [...asked].some((pk) => pk.includes(w.sessions[9]!.sessionId))).toBe(true);
    expect([...asked].some((pk) => pk.includes(w.sessions[60]!.sessionId))).toBe(false);
  });

  it("never shows, counts or titles a row the person cannot read: a person taken off a share, denied by People, or whose task moved out of their grant (rows, count and cards, with the batched read)", async () => {
    // Dana holds only "web". Row 1 is web (listed). Rows 2 and 3 are in "locked", read through a share to her and a share to the whole company. Row 4 is a locked share to her that People denies. Row 5 is locked with no share.
    // Row 6 is web but People denies her. Row 7 is web and will move to "locked".
    const w = await world(7, { projectOf: (n) => ([1, 6, 7].includes(n) ? "web" : "locked") });
    const [s1, s2, s3, s4, s5, s6, s7] = [1, 2, 3, 4, 5, 6, 7].map((n) => w.sessions[n - 1]!) as [typeof w.sessions[0], typeof w.sessions[0], typeof w.sessions[0], typeof w.sessions[0], typeof w.sessions[0], typeof w.sessions[0], typeof w.sessions[0]];
    await w.base.put({ item: share(s2.sessionId, "dana", { kind: "member", developerId: DANA_ID }) });
    await w.base.put({ item: share(s3.sessionId, "company", { kind: "org" }) });
    await w.base.put({ item: share(s4.sessionId, "dana", { kind: "member", developerId: DANA_ID }) });
    for (const one of [s4, s6]) { await withTask(w.base, one.taskId); await w.base.put({ item: people(one.taskId, [["dana", "denied"]]) }); }
    const ids = (page: { items: Array<{ sessionId: string }> }) => page.items.map((item) => item.sessionId);
    const open = await w.list("?limit=50");
    expect(ids(open)).toEqual([s1, s2, s3, s7].map((one) => one.sessionId));
    expect(open.unread).toBe(4);
    // The share of the person is taken away (and the one of the company): their rows read as nothing, and the count follows.
    await w.base.delete({ key: shareKey(s2.sessionId, "dana") });
    await w.base.delete({ key: shareKey(s3.sessionId, "company") });
    // The task of row 7 moves to a project she has no grant on.
    const meta = await w.base.get(agentSessionKey(ORG, s7.sessionId, "META"));
    await w.base.put({ item: { ...meta!, project: "locked" } });
    const after = await w.list("?limit=50");
    expect(ids(after)).toEqual([s1.sessionId]);
    expect(after.unread).toBe(1);
    expect(JSON.stringify(after)).not.toContain(s5.sessionId);
    // The same, one page at a time.
    const paged = await w.list("?limit=1");
    expect(ids(paged)).toEqual([s1.sessionId]);
    expect(paged.unread).toBe(1);
    expect(paged.nextCursor).toBeUndefined();
  });

  it("a share still opens a session to a person who holds no grant (the shares are read when the person holds nothing else), and a People denial beats a share without a read of it", async () => {
    const w = await world(3, { projectOf: () => "locked" });
    const [a, b, c] = [0, 1, 2].map((n) => w.sessions[n]!) as [typeof w.sessions[0], typeof w.sessions[0], typeof w.sessions[0]];
    await w.base.put({ item: share(a.sessionId, "dana", { kind: "member", developerId: DANA_ID }) });
    await w.base.put({ item: share(b.sessionId, "dana", { kind: "member", developerId: DANA_ID }) });
    await withTask(w.base, b.taskId);
    await w.base.put({ item: people(b.taskId, [["dana", "denied"]]) });
    const page = await w.list("?limit=50");
    expect(page.items.map((item) => item.sessionId)).toEqual([a.sessionId]);
    expect(page.unread).toBe(1);
    expect(JSON.stringify(page)).not.toContain(c.sessionId);
    // Rows a and c hold no level without their shares, so their shares were read; row b is denied, so its share needs no read.
    expect(w.reads.stats.shareQueries).toBe(2);
  });

  it("a share opens a session to a person a People list gives nothing (their entry is none, not a denial), so a share is read for them too", async () => {
    const w = await world(2, { projectOf: () => "locked" });
    const [a, b] = [0, 1].map((n) => w.sessions[n]!) as [typeof w.sessions[0], typeof w.sessions[0]];
    // Both tasks have a People list that does not name Dana (she is unlisted: no entry, no denial); the first is shared with her.
    for (const one of [a, b]) { await withTask(w.base, one.taskId); await w.base.put({ item: people(one.taskId, [["erin", "owner"]]) }); }
    await w.base.put({ item: share(a.sessionId, "dana", { kind: "member", developerId: DANA_ID }) });
    const page = await w.list("?limit=50");
    expect(page.items.map((item) => item.sessionId)).toEqual([a.sessionId]);
    expect(page.unread).toBe(1);
    expect(w.reads.stats.shareQueries).toBe(2);
  });

  it("answers from the request's own reads only: a person removed between two requests sees nothing of the first request's records", async () => {
    const w = await world(5);
    expect((await w.list("?limit=50")).items).toHaveLength(5);
    await withTask(w.base, w.sessions[0]!.taskId);
    await w.base.put({ item: people(w.sessions[0]!.taskId, [["dana", "denied"]]) });
    const second = await w.list("?limit=50");
    expect(second.items.map((item) => item.sessionId)).toEqual(w.sessions.slice(1).map((one) => one.sessionId));
    expect(second.unread).toBe(4);
  });

  it("proves a session once per listing, snoozed rows included (two kinds of one task, and a snoozed row, are never proved twice)", async () => {
    const base = new MemoryDocumentStore();
    const made = await addSession(base, 1);
    const other = await addSession(base, 2);
    await base.put({ item: inboxRow({ orgId: ORG, developerId: DANA_ID, sessionId: made.sessionId, kind: "needs_you", at: new Date(NOW - 60_000).toISOString(), nowMs: NOW }) });
    await base.put({ item: inboxRow({ orgId: ORG, developerId: DANA_ID, sessionId: made.sessionId, kind: "failed", at: new Date(NOW - 120_000).toISOString(), nowMs: NOW }) });
    await base.put({ item: inboxRow({ orgId: ORG, developerId: DANA_ID, sessionId: other.sessionId, kind: "needs_you", at: new Date(NOW - 180_000).toISOString(), nowMs: NOW }) });
    const m = countedMembers();
    m.roles.set(`${ORG}|${DANA_ID}`, "member");
    m.grants.set(`${ORG}|${DANA_ID}|web`, "contributor");
    const proofs: string[] = [];
    const reads = requestReads(base);
    const lines: Array<Record<string, unknown>> = [];
    const deps = { store: reads.store, now: () => NOW, link: (id: string) => id, prime: (keys: Parameters<typeof reads.prime>[0]) => reads.prime(keys), calls: () => reads.calls(), log: (entry: Record<string, unknown>) => lines.push(entry), access: async (session: { sessionId: string }) => { proofs.push(session.sessionId); return { owner: false }; } };
    const page = await listInbox(deps, { companyId: ORG, developerId: DANA_ID }, { limit: 5 });
    // The second kind of the first task no longer matches its summary (it waits on the person), so it is not an item; the task was still proved once.
    expect(page.items.map((item) => item.sessionId)).toEqual([made.sessionId, other.sessionId]);
    expect(proofs.sort()).toEqual([made.sessionId, other.sessionId].sort());
    expect(lines[0]).toMatchObject({ rows_checked: 3, proved: 2 });
  });
  // The batch read of the real store LEAVES OUT a record it cannot represent (a set or bytes written outside the port: it comes back as absent), where a single read of it throws. An absent People list denies
  // nobody, so a People list dropped by the batch and taken as absent would WIDEN access. It must fail closed: the row reads as nothing, as it does when a single read of the list throws.
  it("never reads a People list (or task) the batch read dropped as absent: a denied person whose list the batch leaves out still sees nothing, the count included", async () => {
    const w = await world(3);
    const [a, b, c] = [0, 1, 2].map((n) => w.sessions[n]!) as [typeof w.sessions[0], typeof w.sessions[0], typeof w.sessions[0]];
    // Row a: People denies Dana, and the list does not read (the batch drops it; a single read throws). Row b: the TASK does not read (a take-over the batch would hide). Row c: a plain readable row.
    for (const one of [a, b]) await withTask(w.base, one.taskId);
    await w.base.put({ item: people(a.taskId, [["dana", "denied"]]) });
    const unreadable = new Set([`DEVTASK#${a.taskId}|PEOPLE`, `DEVTASK#${b.taskId}|META`]);
    const realGet = w.base.get.bind(w.base);
    const realMany = w.base.getMany.bind(w.base);
    w.base.get = async (key) => { if (unreadable.has(`${key.pk}|${key.sk}`)) throw new Error("unrepresentable value"); return realGet(key); };
    w.base.getMany = async (keys) => (await realMany(keys)).map((document, index) => (unreadable.has(`${keys[index]!.pk}|${keys[index]!.sk}`) ? undefined : document));
    const page = await w.list("?limit=50");
    expect(page.items.map((item) => item.sessionId)).toEqual([c.sessionId]);
    expect(page.unread).toBe(1);
    expect(JSON.stringify(page)).not.toContain(a.sessionId);
    expect(JSON.stringify(page)).not.toContain(b.sessionId);
    // The same at limit 1 (Cloud's badge): one row, count 1.
    const badge = await w.list("?limit=1");
    expect(badge.unread).toBe(1);
  });

  it("the request's map keeps an absent answer of a batch read only when a single read agrees, and never keeps a key whose single read failed", async () => {
    const inner = new MemoryDocumentStore();
    const present = { pk: "DEVTASK#t1", sk: "META" };
    const gone = { pk: "DEVTASK#t1", sk: "PEOPLE" };
    const bad = { pk: "DEVTASK#t2", sk: "PEOPLE" };
    await inner.put({ item: { ...present, orgId: ORG } });
    await inner.put({ item: { ...bad, people: [] } });
    let singles = 0;
    const isBad = (key: Key) => key.pk === bad.pk && key.sk === bad.sk;
    const store = {
      get: async (key: Key) => { singles += 1; if (isBad(key)) throw new Error("unrepresentable value"); return inner.get(key); },
      getMany: async (keys: readonly Key[]) => (await inner.getMany(keys)).map((document, index) => (isBad(keys[index]!) ? undefined : document)),
      query: inner.query.bind(inner), put: inner.put.bind(inner), update: inner.update.bind(inner),
    };
    const reads = requestReads(store);
    await reads.prime([present, gone, bad]);
    // The batch said absent for two keys: each was asked alone (the present one was not).
    expect(singles).toBe(2);
    singles = 0;
    expect(await reads.store.get(present)).toMatchObject(present);
    expect(await reads.store.get(gone)).toBeUndefined();
    expect(singles).toBe(0);
    // The dropped, unreadable record is not answered from the map as absent: the read goes to the store and throws.
    await expect(reads.store.get(bad)).rejects.toThrow("unrepresentable value");
    expect(singles).toBe(1);
  });
});

// ONE-PLAN 1211 lane 3 (row 147): the badge counts at most ten unread rows and checks no more than those, read ones never; the app shows ten as "9+".
describe("the inbox badge checks at most ten unread rows", () => {
  it("a hundred unread rows at limit 1: the count is ten, and about a dozen rows are proved, not a hundred", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const w = await world(100, { log: (entry) => lines.push(entry), tasks: "people" });
    const page = await w.list("?limit=1");
    expect(page.items).toHaveLength(1);
    expect(page.unread).toBe(INBOX_UNREAD_MAX);
    expect(INBOX_UNREAD_MAX).toBe(10);
    expect(lines).toHaveLength(1);
    expect(lines[0]!["proved"] as number).toBeLessThanOrEqual(12);
    expect(lines[0]!["rows_checked"] as number).toBeLessThanOrEqual(12 + 1);
    // The store is asked for about a dozen sessions, tasks and People lists, not a hundred of each.
    expect(w.reads.stats.calls).toBeLessThanOrEqual(10);
  });

  it("read rows are never checked for the count: sixty rows with three unread count three and prove the page's rows and those three", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const w = await world(60, { log: (entry) => lines.push(entry), tasks: "people" });
    for (let n = 4; n <= 60; n += 1) await w.base.put({ item: { ...inboxRow({ orgId: ORG, developerId: DANA_ID, sessionId: w.sessions[n - 1]!.sessionId, kind: "needs_you", at: new Date(NOW - n * 60_000).toISOString(), nowMs: NOW }), readAt: NOW } });
    const page = await w.list("?limit=1");
    expect(page.unread).toBe(3);
    expect(lines[0]!["proved"] as number).toBeLessThanOrEqual(3);
  });

  it("a later page counts nothing and the page still lists as many rows as asked (the cap is the badge's, not the page's)", async () => {
    const w = await world(30);
    const first = await w.list("?limit=25");
    expect(first.items).toHaveLength(25);
    expect(first.unread).toBe(INBOX_UNREAD_MAX);
    const next = await w.list(`?limit=25&cursor=${first.nextCursor!}`);
    expect(next.items).toHaveLength(5);
    expect(next.unread).toBeUndefined();
  });
});
