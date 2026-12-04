// The in-app inbox read (`GET /v1/app/inbox`, Cloud's asks with limit=1) must stay fast for a person with many rows: the rows of a page are checked a few at a time, the person's company role and project grants
// are read once for the request, and the first page still checks every row (count included). None of this changes who may see a row: each row keeps its own company, session, owner and grant checks, a row of
// another company is never listed however the batch runs, the order is the order of one-by-one reads, and a read budget that runs out ends the page before the row with a cursor, never a row left out.
import { describe, expect, it } from "vitest";
import { agentSessionKey, type OrgId, type Principal } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { createTaskSessionItems, developerIdOf, refreshSessionSummary, taskSessionId, type SessionTaskFacts, type SummaryDependencies } from "../../packages/broker/src/core/sessions/index.js";
import { requestMembers, type SessionCompanyRole, type SessionMembers, type SessionProjectRole } from "../../packages/broker/src/core/sessions/access.js";
import { inboxRow } from "../../packages/broker/src/core/notify/index.js";
import { createInboxRoutes } from "../../packages/broker/src/core-host/inbox-routes.js";
import { CompanyReadItemLimit } from "../../packages/broker/src/aws/company-check.js";
import { ROW_READ_CONCURRENCY } from "../../packages/broker/src/core/ordered-reads.js";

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
function counted(inner: MemoryDocumentStore, hook: (op: "get" | "query", key: Key) => Promise<void> | void = () => undefined) {
  const stats = { reads: 0, inFlight: 0, maxInFlight: 0 };
  const around = async <T>(op: "get" | "query", key: Key, run: () => Promise<T>): Promise<T> => {
    stats.reads += 1; stats.inFlight += 1; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try { await new Promise((resolve) => setImmediate(resolve)); await hook(op, key); return await run(); } finally { stats.inFlight -= 1; }
  };
  const store = Object.create(inner) as MemoryDocumentStore;
  store.get = ((key: Key) => around("get", key, () => inner.get(key)));
  store.query = ((request: { pk: string; sk?: unknown }) => around("query", { pk: request.pk, sk: "" }, () => inner.query(request as never)));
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
async function world(count: number, options: { hook?: Parameters<typeof counted>[1]; projectOf?: (n: number) => string } = {}) {
  const base = new MemoryDocumentStore();
  const sessions: Array<{ sessionId: string; taskId: string }> = [];
  for (let n = 1; n <= count; n += 1) {
    const made = await addSession(base, n, ORG, options.projectOf?.(n) ?? "web");
    sessions.push(made);
    await base.put({ item: inboxRow({ orgId: ORG, developerId: DANA_ID, sessionId: made.sessionId, kind: "needs_you", at: new Date(NOW - n * 60_000).toISOString(), nowMs: NOW }) });
  }
  const m = countedMembers();
  m.roles.set(`${ORG}|${DANA_ID}`, "member");
  m.grants.set(`${ORG}|${DANA_ID}|web`, "contributor");
  const reads = counted(base, options.hook);
  const routes = createInboxRoutes({ store: reads.store, companyId: ORG, origin: () => "https://app.example", members: m.members, now: () => NOW });
  const list = async (query = "") => {
    const answer = await routes({ method: "GET", path: `/v1/app/inbox${query}`, headers: {}, body: "" }, { principal: DANA });
    return JSON.parse(answer!.body) as { items: Array<{ sessionId: string; read: boolean }>; unread?: number; nextCursor?: string };
  };
  return { base, reads, m, sessions, list };
}

describe("the inbox read of a person with many rows", () => {
  it("reads far less than one role and one grant per row, and checks the rows together (read count, 40 rows, limit 1 as Cloud asks)", async () => {
    const w = await world(40);
    const page = await w.list("?limit=1");
    expect(page.items).toHaveLength(1);
    expect(page.unread).toBe(40);
    // The company role and the project grant are read once for the request, not once per row (before: 40 and 40).
    expect(w.m.calls.companyRole).toBe(1);
    expect(w.m.calls.projectGrant).toBe(1);
    // The store reads per row are unchanged (the session, the task, its People list, its shares: 4 per row) plus the inbox query.
    expect(w.reads.stats.reads).toBeLessThanOrEqual(40 * 4 + 1);
    expect(w.reads.stats.maxInFlight).toBeGreaterThan(1);
    expect(w.reads.stats.maxInFlight).toBeLessThanOrEqual(ROW_READ_CONCURRENCY);
  });

  it("keeps the same answer as one-by-one reads: the order, the unread count, the cursor and the next page, however long each row takes to check", async () => {
    // The newest rows are checked slowest, so a page that kept the order of whichever finished first would list the oldest first.
    const turns = new Map<string, number>();
    const w = await world(30, { hook: async (op, key) => { if (op !== "get") return; for (const [sessionId, count] of turns) if (key.pk.includes(sessionId)) for (let turn = 0; turn < count; turn += 1) await new Promise((resolve) => setImmediate(resolve)); } });
    w.sessions.forEach((one, position) => turns.set(one.sessionId, (30 - position) * 2));
    const first = await w.list("?limit=7");
    expect(first.items.map((item) => item.sessionId)).toEqual(w.sessions.slice(0, 7).map((one) => one.sessionId));
    expect(first.unread).toBe(30);
    const second = await w.list(`?limit=7&cursor=${first.nextCursor!}`);
    expect(second.items.map((item) => item.sessionId)).toEqual(w.sessions.slice(7, 14).map((one) => one.sessionId));
    expect(second.unread).toBeUndefined();
    expect((await w.list("?limit=7")).items.map((item) => item.sessionId)).toEqual(first.items.map((item) => item.sessionId));
    expect(w.reads.stats.maxInFlight).toBeGreaterThan(1);
  });

  it("never lists a row of another company or a session that is not the person's, whatever the batch around it (cross-company row in the middle of a concurrent batch)", async () => {
    const w = await world(20);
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
    expect(page.unread).toBe(18);
    // The batch really did run together (otherwise this proves nothing about concurrency).
    expect(w.reads.stats.maxInFlight).toBeGreaterThan(1);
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
    const w = await world(20, { projectOf: (n) => (hidden.has(n) ? "secret" : "web") });
    const page = await w.list("?limit=50");
    expect(page.items.map((item) => item.sessionId)).toEqual(w.sessions.filter((_, index) => !hidden.has(index + 1)).map((one) => one.sessionId));
    expect(page.unread).toBe(16);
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
    // Only the first row was being read: the rows after it had not started.
    expect(asked).toBe(1);
    failing = false;
  });
});
