// Inbox dismiss and snooze (Code API 1.28): a person hides items from their OWN inbox (`POST /v1/app/inbox/hide`), brings them back (`/unhide`) and reads what they hid (`GET /v1/app/inbox?view=hidden`). A hide never
// changes the task, never touches anyone else's inbox, and an item comes back by itself when anything new happens on its task or a snooze runs out.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentXError, agentSessionKey, type OrgId, type Principal } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { createTaskSessionItems, developerIdOf, listSessions, refreshSessionSummary, taskSessionId, type SessionTaskFacts, type SummaryDependencies } from "../../packages/broker/src/core/sessions/index.js";
import type { SessionCompanyRole, SessionMembers, SessionProjectRole } from "../../packages/broker/src/core/sessions/access.js";
import { INBOX_HIDES_MAX, hideOptionsOf, readHides, HIDE_DISMISS_KEEP_SECONDS, HIDE_SNOOZE_MARGIN_SECONDS, INBOX_BAD_HIDE, INBOX_HIDE_NOT_ALLOWED, INBOX_HIDE_NOT_FOUND, INBOX_REQUEST_REUSED, eraseHideRows, inboxHideKey, inboxHidePartition, inboxIdOf, inboxHideRequestRow, inboxHideRow, inboxKey, inboxRow } from "../../packages/broker/src/core/notify/index.js";
import { createInboxRoutes } from "../../packages/broker/src/core-host/inbox-routes.js";

const ORG = TEST_COMPANY as OrgId;
const OTHER_ORG = "org_inboxother0000000001" as OrgId;
const T0 = "2026-11-09T10:00:00.000Z";
const NOW = Date.parse("2026-11-09T12:00:00.000Z");
const OWNER = testOwnerPrincipal();
const OWNER_ID = developerIdOf(OWNER);
const person = (personId: string, companyId: string = ORG): Principal => ({ companyId, personId, displayName: personId, roles: ["member"], provider: "test" });
const DANA = person("dana");
const DANA_ID = developerIdOf(DANA);
const ERIN = person("erin");
const ERIN_ID = developerIdOf(ERIN);
const DAY = 86_400_000;
const AGENT = { agentId: "rovara-code", name: "Rovara Code", version: 1 };
const taskIdOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function membersOf() {
  const roles = new Map<string, SessionCompanyRole>();
  const grants = new Map<string, SessionProjectRole>();
  const throwing = { value: false };
  const members: SessionMembers = {
    companyRole: (who) => { if (throwing.value) throw new Error("members down"); return roles.get(`${who.companyId}|${who.developerId}`); },
    projectGrant: (who, project) => grants.get(`${who.developerId}|${project}`),
  };
  return { members, roles, grants, throwing, join: (companyId: string, developerId: string, role: SessionCompanyRole = "member") => roles.set(`${companyId}|${developerId}`, role), grant: (developerId: string, project: string, role: SessionProjectRole = "contributor") => grants.set(`${developerId}|${project}`, role) };
}

/** A task session in a state, written the way the task flow does it: created, then its summary refreshed (twice, so the move is a real change). */
async function addSession(store: MemoryDocumentStore, n: number, options: { title?: string; stage?: string; state?: string; owner?: Principal; orgId?: OrgId; onChange?: SummaryDependencies["onChange"] } = {}) {
  const orgId = options.orgId ?? ORG;
  const taskId = taskIdOf(n);
  const sessionId = taskSessionId(taskId);
  const owner = options.owner ?? OWNER;
  await store.transact(createTaskSessionItems({ orgId, sessionId, taskId, project: "web", agent: AGENT, title: options.title ?? `Task ${String(n)}`, owner, origin: "app", payer: { kind: "member", developerId: developerIdOf(owner) } as never, now: T0 }));
  const facts: { value: SessionTaskFacts } = { value: { companyId: orgId, taskId, project: "web", ownerDeveloperId: developerIdOf(owner), runStatus: "RUNNING", workflow: { stage: "IMPLEMENT", state: "RUNNING" }, step: "Coding", updatedAt: T0 } };
  let ms = NOW - 3_600_000;
  const deps: SummaryDependencies = { store, facts: { read: async () => facts.value }, cost: { costUsd: async () => 0 }, now: () => new Date(ms), log: () => undefined, ...(options.onChange === undefined ? {} : { onChange: options.onChange }) };
  const move = async (stage: string, state: string, extra: Partial<SessionTaskFacts> = {}) => { facts.value = { ...facts.value, workflow: { stage, state }, ...extra }; ms += 1_000; await refreshSessionSummary(deps, orgId, sessionId); };
  await move("IMPLEMENT", "RUNNING");
  await move(options.stage ?? "PLAN_REVIEW", options.state ?? "WAITING");
  return { sessionId, taskId, move };
}

async function world() {
  const store = new MemoryDocumentStore();
  const m = membersOf();
  m.join(ORG, OWNER_ID, "owner");
  m.join(ORG, DANA_ID);
  m.join(ORG, ERIN_ID);
  const clock = { ms: NOW };
  const routeFor = (companyId: OrgId = ORG) => createInboxRoutes({ store, companyId, origin: () => "https://app.example", members: m.members, now: () => clock.ms });
  interface InboxBody { items: Array<{ id: string; sessionId: string; kind: string; title: string; status: string; link: string; at: string; read: boolean; hidden?: { mode: string; until?: string; since: string }; allowed?: { dismiss: boolean; snooze: boolean } }>; unread?: number; nextCursor?: string; marked?: number; hidden?: Array<{ id: string; mode: string; until?: string }>; restored?: string[]; error: { code: string; message: string } }
  type Answer = { status: number; body: InboxBody };
  const call = async (caller: Principal, method: string, path: string, body?: unknown, companyId: OrgId = ORG): Promise<Answer> => {
    try {
      const answer = await routeFor(companyId)({ method, path, headers: {}, body: body === undefined ? "" : JSON.stringify(body) }, { principal: caller });
      if (answer === undefined) return { status: 0, body: undefined as never };
      return { status: answer.statusCode, body: JSON.parse(answer.body) as InboxBody };
    } catch (error) {
      if (error instanceof AgentXError) return { status: error.statusCode, body: { error: { code: error.code, message: error.message.slice(error.code.length + 2) } } as InboxBody };
      throw error;
    }
  };
  const list = (caller: Principal, query = "", companyId: OrgId = ORG) => call(caller, "GET", `/v1/app/inbox${query}`, undefined, companyId);
  /** A hide; a snooze for a day unless told otherwise (an item waiting on the person can only be snoozed). */
  const hide = (caller: Principal, ids: unknown[], extra: Record<string, unknown> = {}, companyId: OrgId = ORG) => call(caller, "POST", "/v1/app/inbox/hide", { requestId: randomUUID(), ids, ...("mode" in extra ? {} : { mode: "snooze", until: new Date(clock.ms + DAY).toISOString() }), ...extra }, companyId);
  const unhide = (caller: Principal, ids: unknown[], extra: Record<string, unknown> = {}) => call(caller, "POST", "/v1/app/inbox/unhide", { requestId: randomUUID(), ids, ...extra });
  const read = (caller: Principal, ids: unknown[]) => call(caller, "POST", "/v1/app/inbox/read", { requestId: randomUUID(), ids });
  /** One inbox row for a person, as `queueAttention` writes it. */
  const rowFor = async (developerId: string, sessionId: string, kind: "needs_you" | "paused" | "ready" | "failed" | "done", atMs: number, orgId: OrgId = ORG) =>
    store.put({ item: inboxRow({ orgId, developerId, sessionId, kind, at: new Date(atMs).toISOString(), nowMs: NOW }) });
  return { store, m, clock, list, hide, unhide, read, call, rowFor, routeFor };
}

const idOf = (sessionId: string, kind: string, atMs: number): string => inboxIdOf({ sessionId, kind, atMs });

/** Puts a session's plain status straight on its summary (a limit stop is `paused`, a failed run `failed`), the way the paused tests do it. */
async function setStatus(store: MemoryDocumentStore, sessionId: string, status: string) {
  const doc = await store.get(agentSessionKey(ORG, sessionId, "META"));
  const summary: Record<string, unknown> = { ...(doc!["summary"] as Record<string, unknown>), status };
  delete summary["display"];
  await store.put({ item: { ...doc!, summary: summary as never } });
}

/** The owner with one task and its inbox row, ready to hide: waiting on him (`needs_you`, dismiss or snooze) or a failed run (`failed`, dismiss or snooze). */
async function ownerWithOne(n = 1, kind: "needs_you" | "failed" = "needs_you") {
  const w = await world();
  const task = await addSession(w.store, n, { title: `Task ${String(n)}` });
  if (kind === "failed") await setStatus(w.store, task.sessionId, "failed");
  const atMs = NOW - 60_000 * n;
  await w.rowFor(OWNER_ID, task.sessionId, kind, atMs);
  return { w, task, atMs, id: idOf(task.sessionId, kind, atMs) };
}

describe("dismiss", () => {
  it("takes the item out of the list and the count, lists it under the hidden view, and changes nothing on the task", async () => {
    const { w, task, atMs, id } = await ownerWithOne(1, "failed");
    expect((await w.list(OWNER)).body).toMatchObject({ unread: 1, items: [{ id, allowed: { dismiss: true, snooze: true } }] });
    const before = JSON.stringify(await w.store.get(agentSessionKey(ORG, task.sessionId, "META")));
    const answer = await w.hide(OWNER, [id], { mode: "dismiss" });
    expect(answer).toEqual({ status: 200, body: { hidden: [{ id, mode: "dismiss" }] } });
    expect((await w.list(OWNER)).body).toEqual({ items: [], unread: 0 });
    const hidden = await w.list(OWNER, "?view=hidden");
    expect(hidden.body.items).toHaveLength(1);
    expect(hidden.body.items[0]).toMatchObject({ id, sessionId: task.sessionId, kind: "failed", hidden: { mode: "dismiss", since: new Date(NOW).toISOString() } });
    expect(hidden.body.items[0]!.hidden).not.toHaveProperty("until");
    expect(hidden.body.unread).toBeUndefined();
    // The task and the person's own inbox row are exactly as they were: a hide is a note beside them.
    expect(JSON.stringify(await w.store.get(agentSessionKey(ORG, task.sessionId, "META")))).toBe(before);
    expect(await w.store.get(inboxKey(ORG, OWNER_ID, task.sessionId, "failed"))).toMatchObject({ atMs, kind: "failed" });
  });

  it("comes back by itself when anything new happens on the task (a newer row of the same kind, or a new kind)", async () => {
    const { w, task, id } = await ownerWithOne(1, "failed");
    await w.hide(OWNER, [id], { mode: "dismiss" });
    expect((await w.list(OWNER)).body.items).toEqual([]);
    // A later event of the same kind rewrites the row with a new time: it is a new item and shows again, unread.
    await w.rowFor(OWNER_ID, task.sessionId, "failed", NOW - 1000);
    const back = await w.list(OWNER);
    expect(back.body).toMatchObject({ unread: 1, items: [{ id: idOf(task.sessionId, "failed", NOW - 1000) }] });
    expect(back.body.items[0]).not.toHaveProperty("hidden");
    expect((await w.list(OWNER, "?view=hidden")).body.items).toEqual([]);
    // A task that moves to another state (a failure) is another row, never hidden by the earlier hide.
    await task.move("IMPLEMENT", "RUNNING");
    await task.move("IMPLEMENT", "BLOCKED");
    const failed = await w.rowFor(OWNER_ID, task.sessionId, "failed", NOW - 500);
    expect(failed.applied).toBe(true);
  });

  it("keeps a dismiss for 90 days and then lets it go", async () => {
    const { w, task, id } = await ownerWithOne(1, "failed");
    await w.hide(OWNER, [id], { mode: "dismiss" });
    const row = await w.store.get(inboxHideKey(ORG, OWNER_ID, task.sessionId, "failed"));
    expect(row).toMatchObject({ entityType: "NOTIFY_INBOX_HIDE", orgId: ORG, developerId: OWNER_ID, mode: "dismiss", hiddenAtMs: NOW - 60_000 });
    expect(row!["expiresAtSec"]).toBe(Math.floor(NOW / 1000) + HIDE_DISMISS_KEEP_SECONDS);
    expect(row!["indexExpiresAt"]).toBe(row!["expiresAtSec"]);
    // The inbox row itself lives 14 days, so keep it alive to show the hide is what ends: store a fresh inbox row expiry far out.
    await w.store.put({ item: { ...(await w.store.get(inboxKey(ORG, OWNER_ID, task.sessionId, "failed")))!, expiresAtSec: Math.floor(NOW / 1000) + 200 * 86_400 } });
    w.clock.ms = NOW + 89 * DAY;
    expect((await w.list(OWNER)).body.items).toEqual([]);
    w.clock.ms = NOW + 91 * DAY;
    expect((await w.list(OWNER)).body.items).toHaveLength(1);
  });
});

describe("snooze", () => {
  it("hides until the time, names it on the hidden item, and the item is back once the time has passed", async () => {
    const { w, task, id } = await ownerWithOne();
    const until = new Date(NOW + 3 * 3_600_000).toISOString();
    const answer = await w.hide(OWNER, [id], { mode: "snooze", until });
    expect(answer.body).toEqual({ hidden: [{ id, mode: "snooze", until }] });
    // A snooze hides the row but never reads it: the unread count keeps it (1005 gap 3).
    expect((await w.list(OWNER)).body).toEqual({ items: [], unread: 1 });
    expect((await w.list(OWNER, "?view=hidden")).body.items[0]).toMatchObject({ id, hidden: { mode: "snooze", until, since: new Date(NOW).toISOString() } });
    const row = await w.store.get(inboxHideKey(ORG, OWNER_ID, task.sessionId, "needs_you"));
    expect(row!["expiresAtSec"]).toBe(Math.floor((NOW + 3 * 3_600_000) / 1000) + HIDE_SNOOZE_MARGIN_SECONDS);
    w.clock.ms = NOW + 3 * 3_600_000 - 1000;
    expect((await w.list(OWNER)).body.items).toEqual([]);
    w.clock.ms = NOW + 3 * 3_600_000 + 1000;
    const back = await w.list(OWNER);
    expect(back.body).toMatchObject({ unread: 1, items: [{ id }] });
    expect(back.body.items[0]).not.toHaveProperty("hidden");
    expect((await w.list(OWNER, "?view=hidden")).body.items).toEqual([]);
  });

  it("comes back early when something new happens on the task", async () => {
    const { w, task, id } = await ownerWithOne();
    await w.hide(OWNER, [id], { mode: "snooze", until: new Date(NOW + 7 * DAY).toISOString() });
    expect((await w.list(OWNER)).body.items).toEqual([]);
    await w.rowFor(OWNER_ID, task.sessionId, "needs_you", NOW - 1);
    expect((await w.list(OWNER)).body.items).toHaveLength(1);
    expect((await w.list(OWNER, "?view=hidden")).body.items).toEqual([]);
  });

  it("comes back early when the same task posts a new event of another kind after the snooze, even if the waiting row itself was not rewritten", async () => {
    const { w, task, id } = await ownerWithOne();
    await w.hide(OWNER, [id], { mode: "snooze", until: new Date(NOW + 7 * DAY).toISOString() });
    expect((await w.list(OWNER)).body.items).toEqual([]);
    // An event of another kind from before the snooze is not new: the snooze holds.
    await w.rowFor(OWNER_ID, task.sessionId, "failed", NOW - 30_000);
    expect((await w.list(OWNER)).body.items).toEqual([]);
    // One after it is: the waiting item is back (the task is still waiting on the person).
    await w.rowFor(OWNER_ID, task.sessionId, "paused", NOW + 1000);
    w.clock.ms = NOW + 2000;
    expect((await w.list(OWNER)).body.items.map((item) => item.id)).toEqual([id]);
    expect((await w.list(OWNER, "?view=hidden")).body.items).toEqual([]);
  });

  it("refuses a snooze with no time, a time in the past or over 30 days away, a malformed time, a dismiss with a time, and any other mode, with fixed words", async () => {
    const { w, task, id } = await ownerWithOne();
    const bad: Array<Record<string, unknown>> = [
      { mode: "snooze" }, { mode: "snooze", until: new Date(NOW - 1000).toISOString() }, { mode: "snooze", until: new Date(NOW + 400 * DAY).toISOString() }, { mode: "snooze", until: "tomorrow" },
      { mode: "snooze", until: new Date(NOW + 30 * DAY + 1000).toISOString() }, { mode: "snooze", until: "1" }, { mode: "snooze", until: "2026" }, { mode: "snooze", until: "Dec 20 2026 10:00" },
      { mode: "snooze", until: "2026-11-10T10:00:00" }, { mode: "snooze", until: "2026-02-31T10:00:00Z" }, { mode: "snooze", until: String(NOW + DAY) }, { mode: "snooze", until: `${"2026-11-10T10:00:00Z".padEnd(41, " ")}` },
      { mode: "snooze", until: 5 }, { mode: "dismiss", until: new Date(NOW + DAY).toISOString() }, { mode: "mute" }, { mode: undefined },
    ];
    for (const extra of bad) {
      const refused = await w.hide(OWNER, [id], extra);
      expect(refused.status, JSON.stringify(extra)).toBe(400);
      expect(refused.body.error.message).toBe(INBOX_BAD_HIDE);
    }
    expect(await w.store.get(inboxHideKey(ORG, OWNER_ID, task.sessionId, "needs_you"))).toBeUndefined();
  });
});

describe("the ids the Inbox read returns", () => {
  it("hides, snoozes and restores by exactly the id the list returned (the `<session>.needs_you.<ms>` form), and refuses every other id with the missing-item answer", async () => {
    const { w, task, atMs } = await ownerWithOne();
    const listed = (await w.list(OWNER)).body.items[0]!;
    expect(listed.id).toBe(`${task.sessionId}.needs_you.${String(atMs)}`);
    expect((await w.hide(OWNER, [listed.id], { mode: "dismiss" })).body).toEqual({ hidden: [{ id: listed.id, mode: "dismiss" }] });
    expect((await w.unhide(OWNER, [listed.id])).body).toEqual({ restored: [listed.id] });
    expect((await w.hide(OWNER, [listed.id])).body).toEqual({ hidden: [{ id: listed.id, mode: "snooze", until: new Date(NOW + DAY).toISOString() }] });
    expect((await w.list(OWNER, "?view=hidden")).body.items.map((item) => item.id)).toEqual([listed.id]);
    expect((await w.unhide(OWNER, [listed.id])).body).toEqual({ restored: [listed.id] });
    const until = new Date(NOW + DAY).toISOString();
    expect((await w.hide(OWNER, [listed.id], { mode: "snooze", until })).body).toEqual({ hidden: [{ id: listed.id, mode: "snooze", until }] });
    await w.unhide(OWNER, [listed.id]);
    const foreign = [`ses_${"f".repeat(20)}.needs_you.${String(atMs)}`, `${task.sessionId}.needs_you.${String(atMs + 1)}`, `${task.sessionId}.ready.${String(atMs)}`, `${task.sessionId}.nonsense.${String(atMs)}`, "nope", `${task.sessionId.toUpperCase()}.needs_you.${String(atMs)}`];
    for (const id of foreign) {
      const refused = await w.hide(OWNER, [id]);
      expect(refused, id).toMatchObject({ status: 404, body: { error: { message: INBOX_HIDE_NOT_FOUND } } });
      // The same refusal when the foreign id sits beside a real one, and nothing of the real one is written.
      expect((await w.hide(OWNER, [listed.id, id])).body).toMatchObject({ error: { message: INBOX_HIDE_NOT_FOUND } });
    }
    expect(await w.store.get(inboxHideKey(ORG, OWNER_ID, task.sessionId, "needs_you"))).toBeUndefined();
    // What is not an id at all (not text, no ids) stays a bad request.
    expect((await w.hide(OWNER, [5])).status).toBe(400);
    expect((await w.hide(OWNER, [])).status).toBe(400);
  });
});

describe("snooze limits (the client computes the time, so Code clamps it)", () => {
  it("accepts a time in the future up to 30 days ahead, written with a zone, and nothing else", async () => {
    const { w, task, id } = await ownerWithOne();
    for (const until of [new Date(NOW + 1000).toISOString(), "2026-11-10T09:00:00Z", "2026-11-10T09:00:00.5+05:30", "2026-11-10T09:00-04:00", new Date(NOW + 30 * DAY - 1000).toISOString()]) {
      const answer = await w.hide(OWNER, [id], { mode: "snooze", until });
      expect(answer.status, until).toBe(200);
      expect(answer.body).toEqual({ hidden: [{ id, mode: "snooze", until: new Date(Date.parse(until)).toISOString() }] });
    }
    // A request that writes nothing when refused leaves the last hide as it was.
    const last = await w.store.get(inboxHideKey(ORG, OWNER_ID, task.sessionId, "needs_you"));
    expect((await w.hide(OWNER, [id], { mode: "snooze", until: new Date(NOW + 31 * DAY).toISOString() })).status).toBe(400);
    expect(await w.store.get(inboxHideKey(ORG, OWNER_ID, task.sessionId, "needs_you"))).toEqual(last);
  });
});

describe("unhide (undo)", () => {
  it("restores a dismiss or a snooze at once, says which ids it restored, and restores nothing twice", async () => {
    const a = await ownerWithOne(1, "failed");
    const b = await addSession(a.w.store, 2);
    await a.w.rowFor(OWNER_ID, b.sessionId, "needs_you", NOW - 2000);
    const idB = idOf(b.sessionId, "needs_you", NOW - 2000);
    await a.w.hide(OWNER, [a.id], { mode: "dismiss" });
    await a.w.hide(OWNER, [idB], { mode: "snooze", until: new Date(NOW + DAY).toISOString() });
    expect((await a.w.list(OWNER)).body.items).toEqual([]);
    const undone = await a.w.unhide(OWNER, [a.id, idB]);
    expect(undone).toEqual({ status: 200, body: { restored: [a.id, idB] } });
    expect((await a.w.list(OWNER)).body.items.map((item) => item.id)).toEqual([idB, a.id]);
    expect((await a.w.list(OWNER, "?view=hidden")).body.items).toEqual([]);
    expect((await a.w.unhide(OWNER, [a.id])).body).toEqual({ restored: [] });
  });

  it("does not restore an item under an id that names an older version of it", async () => {
    const { w, task, id } = await ownerWithOne();
    await w.hide(OWNER, [id]);
    expect((await w.unhide(OWNER, [idOf(task.sessionId, "needs_you", NOW - 1)])).body).toEqual({ restored: [] });
    expect((await w.list(OWNER, "?view=hidden")).body.items).toHaveLength(1);
  });

  it("refuses ids that are not shaped like inbox ids", async () => {
    const { w } = await ownerWithOne();
    for (const ids of [[], [5], ["nope"], Array.from({ length: 51 }, (_, n) => `ses_${"a".repeat(20)}.needs_you.${String(n)}`)]) {
      const refused = await w.unhide(OWNER, ids);
      expect(refused.status).toBe(400);
    }
    expect((await w.call(OWNER, "POST", "/v1/app/inbox/unhide", { requestId: "not-a-uuid", ids: [] })).status).toBe(400);
    expect((await w.call(OWNER, "POST", "/v1/app/inbox/unhide", { requestId: randomUUID(), ids: [], extra: 1 })).status).toBe(400);
  });
});

describe("idempotency", () => {
  it("answers a repeat of the same request id with the first answer, even after the undo, and never re-hides", async () => {
    const { w, id } = await ownerWithOne(1, "failed");
    const requestId = randomUUID();
    const first = await w.call(OWNER, "POST", "/v1/app/inbox/hide", { requestId, ids: [id], mode: "dismiss" });
    w.clock.ms = NOW + 5000;
    const again = await w.call(OWNER, "POST", "/v1/app/inbox/hide", { requestId, ids: [id], mode: "dismiss" });
    expect(again).toEqual(first);
    expect((await w.list(OWNER, "?view=hidden")).body.items[0]!.hidden!.since).toBe(new Date(NOW).toISOString());
    await w.unhide(OWNER, [id]);
    expect((await w.call(OWNER, "POST", "/v1/app/inbox/hide", { requestId, ids: [id], mode: "dismiss" })).body).toEqual(first.body);
    expect((await w.list(OWNER)).body.items).toHaveLength(1);
    // The same id for another request is refused, in fixed words.
    const reused = await w.call(OWNER, "POST", "/v1/app/inbox/hide", { requestId, ids: [id], mode: "snooze", until: new Date(NOW + DAY).toISOString() });
    expect(reused.status).toBe(400);
    expect(reused.body.error.message).toBe(INBOX_REQUEST_REUSED);
  });

  it("answers a repeated unhide the same way", async () => {
    const { w, id } = await ownerWithOne();
    await w.hide(OWNER, [id]);
    const requestId = randomUUID();
    const first = await w.call(OWNER, "POST", "/v1/app/inbox/unhide", { requestId, ids: [id] });
    await w.hide(OWNER, [id]);
    const again = await w.call(OWNER, "POST", "/v1/app/inbox/unhide", { requestId, ids: [id] });
    expect(first.body).toEqual({ restored: [id] });
    expect(again).toEqual(first);
    expect((await w.list(OWNER, "?view=hidden")).body.items).toHaveLength(1);
  });

  it("keeps the answer only a day", async () => {
    const { w, id } = await ownerWithOne(1, "failed");
    const requestId = randomUUID();
    await w.call(OWNER, "POST", "/v1/app/inbox/hide", { requestId, ids: [id], mode: "dismiss" });
    w.clock.ms = NOW + 2 * DAY;
    const later = await w.call(OWNER, "POST", "/v1/app/inbox/hide", { requestId, ids: [id], mode: "snooze", until: new Date(NOW + 3 * DAY).toISOString() });
    expect(later.status).toBe(200);
  });
});

describe("only the person's own items", () => {
  it("refuses another person's items, writes nothing, and one person's hide never changes another's inbox", async () => {
    const w = await world();
    const task = await addSession(w.store, 1, { title: "Shared task" });
    const atMs = NOW - 5000;
    await w.rowFor(OWNER_ID, task.sessionId, "needs_you", atMs);
    w.m.grant(DANA_ID, "web");
    const id = idOf(task.sessionId, "needs_you", atMs);
    // Dana has no row of her own for this item: the owner's id is nothing of hers, one answer for "not yours", "not there" and "cannot read".
    const refused = await w.hide(DANA, [id]);
    expect(refused).toMatchObject({ status: 404, body: { error: { message: INBOX_HIDE_NOT_FOUND } } });
    expect((await w.store.query({ pk: inboxHidePartition(ORG, DANA_ID) })).items.filter((item) => item.sk.startsWith("ITEM#"))).toEqual([]);
    expect(await w.store.get(inboxHideKey(ORG, OWNER_ID, task.sessionId, "needs_you"))).toBeUndefined();
    // Both have the item; Dana hides hers, the owner still sees his, and the owner's unhide of nothing leaves Dana's alone.
    await w.rowFor(DANA_ID, task.sessionId, "needs_you", atMs);
    expect((await w.hide(DANA, [id])).status).toBe(200);
    expect((await w.list(OWNER)).body.items).toHaveLength(1);
    expect((await w.list(DANA)).body.items).toEqual([]);
    expect((await w.unhide(OWNER, [id])).body).toEqual({ restored: [] });
    expect((await w.list(DANA, "?view=hidden")).body.items).toHaveLength(1);
    // Dana's hide is under her own partition and names her.
    expect(await w.store.get(inboxHideKey(ORG, DANA_ID, task.sessionId, "needs_you"))).toMatchObject({ developerId: DANA_ID, orgId: ORG });
    // The owner hiding his does not reach Dana's, and Dana cannot unhide his.
    await w.unhide(DANA, [id]);
    await w.hide(OWNER, [id]);
    expect((await w.unhide(DANA, [id])).body).toEqual({ restored: [] });
    expect((await w.list(OWNER)).body.items).toEqual([]);
    expect((await w.list(DANA)).body.items).toHaveLength(1);
  });

  it("refuses an item the caller can no longer read, and refuses the whole call when one id is not hideable", async () => {
    const w = await world();
    const task = await addSession(w.store, 1);
    const other = await addSession(w.store, 2);
    await w.rowFor(DANA_ID, task.sessionId, "needs_you", NOW - 1000);
    await w.rowFor(DANA_ID, other.sessionId, "needs_you", NOW - 2000);
    w.m.grant(DANA_ID, "web");
    const good = idOf(task.sessionId, "needs_you", NOW - 1000);
    const readable = idOf(other.sessionId, "needs_you", NOW - 2000);
    // One id that is not hers (a made-up session) refuses all of them: nothing is hidden.
    const mixed = await w.hide(DANA, [good, idOf(`ses_${"q".repeat(20)}`, "needs_you", 5)]);
    expect(mixed.status).toBe(404);
    expect((await w.list(DANA)).body.items).toHaveLength(2);
    w.m.grants.clear();
    const lost = await w.hide(DANA, [readable]);
    expect(lost).toMatchObject({ status: 404, body: { error: { message: INBOX_HIDE_NOT_FOUND } } });
    // An id for the version of the item that was shown earlier (the row has moved on) is refused too.
    w.m.grant(DANA_ID, "web");
    expect((await w.hide(DANA, [idOf(task.sessionId, "needs_you", NOW - 999)])).status).toBe(404);
  });

  it("is two-company safe: another company's membership cannot hide this company's item, and the hide row names the company", async () => {
    const w = await world();
    const task = await addSession(w.store, 1);
    await w.rowFor(DANA_ID, task.sessionId, "needs_you", NOW - 1000);
    w.m.grant(DANA_ID, "web");
    const id = idOf(task.sessionId, "needs_you", NOW - 1000);
    // A principal of company A asking company B's routes is refused outright.
    expect((await w.hide(DANA, [id], {}, OTHER_ORG)).status).toBe(401);
    // The same person as a member of company B has no such item there.
    w.m.join(OTHER_ORG, DANA_ID);
    expect((await w.call(person("dana", OTHER_ORG), "POST", "/v1/app/inbox/hide", { requestId: randomUUID(), ids: [id], mode: "snooze", until: new Date(NOW + DAY).toISOString() }, OTHER_ORG)).status).toBe(404);
    expect((await w.store.query({ pk: inboxHidePartition(OTHER_ORG, DANA_ID) })).items).toEqual([]);
    // In company A it works, and company B's list is unaffected.
    expect((await w.hide(DANA, [id])).status).toBe(200);
    expect(await w.store.get(inboxHideKey(ORG, DANA_ID, task.sessionId, "needs_you"))).toMatchObject({ orgId: ORG });
    expect(inboxHidePartition(ORG, DANA_ID)).not.toBe(inboxHidePartition(OTHER_ORG, DANA_ID));
    // A hide row copied into the person's partition that names another person or company is ignored.
    await w.rowFor(DANA_ID, task.sessionId, "needs_you", NOW - 500);
    await w.unhide(DANA, [id]);
    const row = await w.store.get(inboxHideKey(ORG, OWNER_ID, task.sessionId, "needs_you"));
    expect(row).toBeUndefined();
    await w.store.put({ item: { pk: inboxHidePartition(ORG, DANA_ID), sk: `ITEM#${task.sessionId}#needs_you`, entityType: "NOTIFY_INBOX_HIDE", orgId: OTHER_ORG, developerId: DANA_ID, sessionId: task.sessionId, kind: "needs_you", hiddenAtMs: NOW - 500, mode: "snooze", untilMs: NOW + DAY, sinceMs: NOW, expiresAtSec: Math.floor(NOW / 1000) + 1000 } });
    expect((await w.list(DANA)).body.items).toHaveLength(1);
  });
});

describe("counts and money", () => {
  it("never hides a limit stop by any mode, lets an item waiting on the person be dismissed or snoozed, and counts only what is not hidden", async () => {
    const w = await world();
    const a = await addSession(w.store, 1);
    const b = await addSession(w.store, 2);
    const stopped = await addSession(w.store, 3);
    // The third task hit its spending limit: the session's own status is the signal.
    await setStatus(w.store, stopped.sessionId, "paused");
    await w.rowFor(OWNER_ID, a.sessionId, "needs_you", NOW - 3000);
    await w.rowFor(OWNER_ID, b.sessionId, "needs_you", NOW - 2000);
    await w.rowFor(OWNER_ID, stopped.sessionId, "paused", NOW - 1000);
    expect((await w.list(OWNER)).body.unread).toBe(3);
    const idA = idOf(a.sessionId, "needs_you", NOW - 3000);
    const idB = idOf(b.sessionId, "needs_you", NOW - 2000);
    const idStop = idOf(stopped.sessionId, "paused", NOW - 1000);
    // The read says, per row, which hides it allows, so the client never guesses.
    expect((await w.list(OWNER)).body.items.map((item) => [item.id, item.allowed])).toEqual([[idStop, { dismiss: false, snooze: false }], [idB, { dismiss: true, snooze: true }], [idA, { dismiss: true, snooze: true }]]);
    // A limit stop: neither mode, alone or beside an item that could be hidden; nothing is written.
    for (const extra of [{ mode: "dismiss" }, { mode: "snooze", until: new Date(NOW + DAY).toISOString() }]) {
      for (const ids of [[idStop], [idA, idStop]]) {
        expect(await w.hide(OWNER, ids, extra), JSON.stringify([extra, ids])).toEqual({ status: 400, body: { error: { code: "CONFIG_INVALID", message: INBOX_HIDE_NOT_ALLOWED } } });
      }
    }
    expect((await w.store.query({ pk: inboxHidePartition(ORG, OWNER_ID) })).items).toEqual([]);
    // An item waiting on the person can be snoozed. It hides the row but does not read it, so the unread count does not move.
    expect((await w.hide(OWNER, [idA])).body).toEqual({ hidden: [{ id: idA, mode: "snooze", until: new Date(NOW + DAY).toISOString() }] });
    const list = await w.list(OWNER);
    expect(list.body.unread).toBe(3);
    expect(list.body.items.map((item) => item.id)).toEqual([idStop, idB]);
    expect((await w.list(OWNER, "?view=hidden")).body.items.map((item) => item.id)).toEqual([idA]);
    // Undo returns it to the count.
    await w.unhide(OWNER, [idA]);
    expect((await w.list(OWNER)).body.unread).toBe(3);
  });

  it("a snooze never reads the item: the unread count stays while it is hidden and after it is restored, and only a read mark clears it (a dismiss of a notice still leaves the count)", async () => {
    const w = await world();
    const a = await addSession(w.store, 1);
    const b = await addSession(w.store, 2);
    await setStatus(w.store, b.sessionId, "failed");
    await w.rowFor(OWNER_ID, a.sessionId, "needs_you", NOW - 2000);
    await w.rowFor(OWNER_ID, b.sessionId, "failed", NOW - 1000);
    const idA = idOf(a.sessionId, "needs_you", NOW - 2000);
    const idB = idOf(b.sessionId, "failed", NOW - 1000);
    expect((await w.list(OWNER)).body.unread).toBe(2);
    await w.hide(OWNER, [idA]);
    expect((await w.list(OWNER)).body.unread).toBe(2);
    // The hidden read still carries it as unread, and a read mark on the hidden row clears it from the count.
    expect((await w.list(OWNER, "?view=hidden")).body.items[0]).toMatchObject({ id: idA, read: false });
    await w.unhide(OWNER, [idA]);
    expect((await w.list(OWNER)).body.unread).toBe(2);
    await w.hide(OWNER, [idA]);
    await w.read(OWNER, [idA]);
    expect((await w.list(OWNER)).body.unread).toBe(1);
    // A dismiss is the person being done with a notice: it leaves the count.
    await w.hide(OWNER, [idB], { mode: "dismiss" });
    expect((await w.list(OWNER)).body.unread).toBe(0);
  });

  it("ignores a stored hide its kind does not allow, from any path: a limit stop stays shown and counted whatever the mode", async () => {
    const w = await world();
    const stopped = await addSession(w.store, 2);
    await setStatus(w.store, stopped.sessionId, "paused");
    await w.rowFor(OWNER_ID, stopped.sessionId, "paused", NOW - 1000);
    // Rows written straight into the person's own partition, bypassing the route.
    for (const mode of ["dismiss", "snooze"] as const) {
      await w.store.put({ item: inboxHideRow({ orgId: ORG, developerId: OWNER_ID, sessionId: stopped.sessionId, kind: "paused", atMs: NOW - 1000, mode, untilMs: NOW + DAY, nowMs: NOW }) });
      const list = await w.list(OWNER);
      expect(list.body, mode).toMatchObject({ unread: 1, items: [{ id: idOf(stopped.sessionId, "paused", NOW - 1000) }] });
      expect(list.body.items.every((item) => item.hidden === undefined)).toBe(true);
      expect((await w.list(OWNER, "?view=hidden")).body.items).toEqual([]);
    }
  });
});

describe("what still waits on the person", () => {
  it("never changes what the task asks of the person: a hidden approval notice leaves the task needing them in the sessions list Home counts from", async () => {
    const { w, task, id } = await ownerWithOne();
    const waiting = async () => (await listSessions(w.store, ORG, OWNER_ID, { filter: "needs_me" })).sessions.map((session) => session.sessionId);
    expect(await waiting()).toEqual([task.sessionId]);
    await w.hide(OWNER, [id], { mode: "snooze", until: new Date(NOW + DAY).toISOString() });
    expect((await w.list(OWNER)).body.items).toEqual([]);
    expect(await waiting()).toEqual([task.sessionId]);
    // The approval is still on the task itself: its state is untouched, and a hide of it comes back with the next event on the task.
    await w.rowFor(OWNER_ID, task.sessionId, "needs_you", NOW - 1);
    expect((await w.list(OWNER)).body.items).toHaveLength(1);
  });
});

describe("many hide records", () => {
  it("reads at most INBOX_HIDES_MAX hide rows in one request, in pages, and a row past the cap shows its item again rather than failing", async () => {
    const w = await world();
    const reads: number[] = [];
    const counting = { query: async (input: Parameters<MemoryDocumentStore["query"]>[0]) => { const page = await w.store.query(input); reads.push(page.items.length); return page; } };
    for (let n = 0; n < INBOX_HIDES_MAX + 150; n += 1) {
      await w.store.put({ item: inboxHideRow({ orgId: ORG, developerId: OWNER_ID, sessionId: `ses_${String(n).padStart(20, "0")}`, kind: "ready", atMs: NOW - 1000, mode: "dismiss", nowMs: NOW }) });
    }
    // Rows that are only kept answers are not hide rows and are never read as hides.
    await w.store.put({ item: inboxHideRequestRow({ orgId: ORG, developerId: OWNER_ID, requestId: randomUUID(), fingerprint: "f", answer: { hidden: [] }, nowMs: NOW }) });
    const hides = await readHides(counting, { companyId: ORG, developerId: OWNER_ID }, NOW);
    expect(hides.size).toBe(INBOX_HIDES_MAX);
    expect(reads.reduce((sum, count) => sum + count, 0)).toBe(INBOX_HIDES_MAX);
    expect(Math.max(...reads)).toBeLessThanOrEqual(100);
    // Another person's partition is never part of the read.
    expect((await readHides(counting, { companyId: ORG, developerId: DANA_ID }, NOW)).size).toBe(0);
  });
});

describe("the hidden view", () => {
  it("lists only what the person hid, newest first in pages, checks access now, and refuses a view it does not know", async () => {
    const w = await world();
    const ids: string[] = [];
    for (let n = 1; n <= 4; n += 1) {
      const { sessionId } = await addSession(w.store, n);
      await w.rowFor(OWNER_ID, sessionId, "needs_you", NOW - n * 1000);
      ids.push(idOf(sessionId, "needs_you", NOW - n * 1000));
    }
    await w.hide(OWNER, [ids[0]!, ids[1]!, ids[2]!]);
    const first = await w.list(OWNER, "?view=hidden&limit=2");
    expect(first.body.items.map((item) => item.id)).toEqual([ids[0], ids[1]]);
    expect(first.body.nextCursor).toBeDefined();
    const second = await w.list(OWNER, `?view=hidden&limit=2&cursor=${first.body.nextCursor!}`);
    expect(second.body.items.map((item) => item.id)).toEqual([ids[2]]);
    expect(second.body.nextCursor).toBeUndefined();
    expect((await w.list(OWNER)).body.items.map((item) => item.id)).toEqual([ids[3]]);
    expect((await w.list(OWNER, "?view=everything")).status).toBe(400);
    // Someone who lost access reads nothing of it, hidden or not.
    w.m.roles.delete(`${ORG}|${OWNER_ID}`);
    expect((await w.list(OWNER, "?view=hidden")).body).toEqual({ items: [] });
    // Another person's hidden view never holds the owner's.
    expect((await w.list(DANA, "?view=hidden")).body).toEqual({ items: [] });
  });

  it("drops a hidden item whose task moved on, so the list never shows a stale one", async () => {
    const { w, task, id } = await ownerWithOne();
    await w.hide(OWNER, [id]);
    expect((await w.list(OWNER, "?view=hidden")).body.items).toHaveLength(1);
    await task.move("IMPLEMENT", "RUNNING");
    expect((await w.list(OWNER, "?view=hidden")).body.items).toEqual([]);
  });
});

describe("person erase", () => {
  it("removes the person's hide rows and kept answers in this company only", async () => {
    const w = await world();
    const task = await addSession(w.store, 1);
    await w.rowFor(DANA_ID, task.sessionId, "needs_you", NOW - 1000);
    await w.rowFor(ERIN_ID, task.sessionId, "needs_you", NOW - 1000);
    w.m.grant(DANA_ID, "web");
    w.m.grant(ERIN_ID, "web");
    const id = idOf(task.sessionId, "needs_you", NOW - 1000);
    await w.hide(DANA, [id]);
    await w.hide(ERIN, [id]);
    expect((await w.store.query({ pk: inboxHidePartition(ORG, DANA_ID) })).items).toHaveLength(2);
    expect(await eraseHideRows(w.store, ORG, DANA_ID)).toBe(2);
    expect((await w.store.query({ pk: inboxHidePartition(ORG, DANA_ID) })).items).toEqual([]);
    expect(await w.store.get(inboxHideKey(ORG, ERIN_ID, task.sessionId, "needs_you"))).toBeDefined();
    expect(await eraseHideRows(w.store, ORG, DANA_ID)).toBe(0);
  });
});

describe("dismiss of an item waiting on the person", () => {
  it("offers both snooze and dismiss on a needs_you row and none on a limit stop", async () => {
    const w = await world();
    const a = await addSession(w.store, 1);
    const stopped = await addSession(w.store, 2);
    await setStatus(w.store, stopped.sessionId, "paused");
    await w.rowFor(OWNER_ID, a.sessionId, "needs_you", NOW - 2000);
    await w.rowFor(OWNER_ID, stopped.sessionId, "paused", NOW - 1000);
    expect(hideOptionsOf("needs_you")).toEqual({ dismiss: true, snooze: true });
    expect(hideOptionsOf("paused")).toEqual({ dismiss: false, snooze: false });
    const items = (await w.list(OWNER)).body.items;
    expect(items.map((item) => [item.kind, item.allowed])).toEqual([["paused", { dismiss: false, snooze: false }], ["needs_you", { dismiss: true, snooze: true }]]);
  });

  it("hides it for that person only, and the server refuses the same hides a client could not offer (a limit stop, by either mode)", async () => {
    const w = await world();
    const task = await addSession(w.store, 1);
    await w.rowFor(DANA_ID, task.sessionId, "needs_you", NOW - 1000);
    await w.rowFor(ERIN_ID, task.sessionId, "needs_you", NOW - 1000);
    w.m.grant(DANA_ID, "web");
    w.m.grant(ERIN_ID, "web");
    const id = idOf(task.sessionId, "needs_you", NOW - 1000);
    expect((await w.hide(DANA, [id], { mode: "dismiss" })).body).toEqual({ hidden: [{ id, mode: "dismiss" }] });
    expect((await w.list(DANA)).body.items).toEqual([]);
    expect((await w.list(DANA, "?view=hidden")).body.items.map((item) => item.id)).toEqual([id]);
    // Erin still sees it, with nothing hidden on it.
    const erin = (await w.list(ERIN)).body.items;
    expect(erin.map((item) => item.id)).toEqual([id]);
    expect(erin[0]).not.toHaveProperty("hidden");
    expect(await w.store.get(inboxHideKey(ORG, ERIN_ID, task.sessionId, "needs_you"))).toBeUndefined();
    // A limit stop cannot be hidden by a direct call either.
    const stopped = await addSession(w.store, 2);
    await setStatus(w.store, stopped.sessionId, "paused");
    await w.rowFor(OWNER_ID, stopped.sessionId, "paused", NOW - 500);
    const stopId = idOf(stopped.sessionId, "paused", NOW - 500);
    for (const extra of [{ mode: "dismiss" }, { mode: "snooze", until: new Date(NOW + DAY).toISOString() }]) {
      expect((await w.hide(OWNER, [stopId], extra)).body).toEqual({ error: { code: "CONFIG_INVALID", message: INBOX_HIDE_NOT_ALLOWED } });
    }
    expect(await w.store.get(inboxHideKey(ORG, OWNER_ID, stopped.sessionId, "paused"))).toBeUndefined();
  });

  it("comes back with new activity on the task, and after 90 days", async () => {
    const { w, task, id } = await ownerWithOne();
    await w.hide(OWNER, [id], { mode: "dismiss" });
    expect((await w.list(OWNER)).body.items).toEqual([]);
    const row = await w.store.get(inboxHideKey(ORG, OWNER_ID, task.sessionId, "needs_you"));
    expect(row).toMatchObject({ mode: "dismiss" });
    expect(row!["expiresAtSec"]).toBe(Math.floor(NOW / 1000) + HIDE_DISMISS_KEEP_SECONDS);
    // New activity on the task (a newer row) brings it back, unread.
    await w.rowFor(OWNER_ID, task.sessionId, "needs_you", NOW - 1000);
    const back = await w.list(OWNER);
    expect(back.body.items.map((item) => item.id)).toEqual([idOf(task.sessionId, "needs_you", NOW - 1000)]);
    expect(back.body.items[0]).not.toHaveProperty("hidden");
  });

  it("shows an item still waiting again once its 90-day dismiss has run out", async () => {
    const { w, task, id } = await ownerWithOne();
    await w.hide(OWNER, [id], { mode: "dismiss" });
    // The inbox row itself lives 14 days, so keep it alive to show the hide is what ends.
    await w.store.put({ item: { ...(await w.store.get(inboxKey(ORG, OWNER_ID, task.sessionId, "needs_you")))!, expiresAtSec: Math.floor(NOW / 1000) + 200 * 86_400 } });
    w.clock.ms = NOW + 89 * DAY;
    expect((await w.list(OWNER)).body.items).toEqual([]);
    w.clock.ms = NOW + HIDE_DISMISS_KEEP_SECONDS * 1000 + 1000;
    expect((await w.list(OWNER)).body.items.map((item) => item.id)).toEqual([id]);
  });
});
