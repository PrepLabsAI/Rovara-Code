// Scan state of two core jobs that must not live in function memory. A deployed schedule is served by a cold or a different instance almost every time, so anything a job "remembers" in a variable is lost:
// the notification queue's place (a company with more pending rows than one pass reads starved the rows behind the first ones) and the company the run starts with (the same tail companies were deferred every time).
// Every "pass" below is a fresh start: nothing is carried but the store and the clock.
import { describe, expect, it, vi } from "vitest";
import type { DocumentStore, OrgId, StoredDocument } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { PENDING_PK, deliverAttention, notifySentKey, notifyScanKey } from "../../packages/broker/src/core/notify/attention.js";
import { CORE_JOBS, createCoreHostApp, jobPeriodMs, rotationAt, runPerCompany, type CoreService, type CoreServiceName } from "../../packages/broker/src/core-host/index.js";
import { createFakeWorld } from "../support/core-host-fakes.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId, B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const NOW = Date.parse("2026-12-08T10:00:00.000Z");
const person = (n: number): string => `p${String(n).padStart(3, "0")}`;

/** A row whose person was just messaged: still inside their batching window, so not due. */
async function notDue(store: DocumentStore, orgId: string, n: number): Promise<void> {
  await store.put({ item: { pk: PENDING_PK, sk: `${orgId}#${person(n)}#session#ready`, orgId, developerId: person(n), sessionId: "session", kind: "ready", at: "2026-12-08T09:00:00.000Z" } });
  await store.put({ item: { ...notifySentKey(orgId, person(n)), entityType: "NOTIFY_SENT", orgId, developerId: person(n), lastAt: NOW - 1_000, failures: {}, retryAt: {} } });
}

/** A row of a person who is due, for a session that is gone: reading it drops it (counted in `dropped`), so a pass that reached it shows. */
async function dueGone(store: DocumentStore, orgId: string, name: string): Promise<void> {
  await store.put({ item: { pk: PENDING_PK, sk: `${orgId}#${name}#session#ready`, orgId, developerId: name, sessionId: "session", kind: "ready", at: "2026-12-08T09:00:00.000Z" } });
}

const pass = (store: DocumentStore, companyId: OrgId, maxItems: number, now: () => number = () => NOW) =>
  deliverAttention({ store, registry: createAdapterRegistry(), now, log: () => undefined }, { companyId, maxItems, resume: true, deadlineMs: NOW + 60_000 });

describe("notify-deliver keeps its place in the store", () => {
  it("reaches the rows behind more not-due rows than one pass reads, on a fresh start every pass", async () => {
    const store = new MemoryDocumentStore();
    for (let n = 0; n < 12; n++) await notDue(store, A, n);
    await dueGone(store, A, "zz-due");
    // 13 rows, 5 a pass: the due row is the last. Read from the top every time (the old behaviour on a cold instance) it is never reached.
    let dropped = 0, passes = 0;
    while (dropped === 0 && passes < 3) { dropped += (await pass(store, A, 5)).dropped; passes += 1; }
    expect(dropped).toBe(1);
    expect(passes).toBe(3);
    expect((await store.query({ pk: PENDING_PK })).items.some((row) => row["developerId"] === "zz-due")).toBe(false);
  });

  it("every row is read within ceil(rows / maxItems) passes, wherever the first pass stops", async () => {
    const store = new MemoryDocumentStore();
    for (let n = 0; n < 23; n++) await notDue(store, A, n);
    const seen = new Set<string>();
    const query = vi.spyOn(store, "query");
    for (let round = 0; round < 6; round++) await pass(store, A, 5);
    for (const result of query.mock.results) for (const item of (await result.value as { items: StoredDocument[] }).items) seen.add(String(item["sk"]));
    // 23 rows at 5 a pass is 5 passes: the 6th goes round again.
    expect([...seen].filter((sk) => sk.startsWith(`${A}#`))).toHaveLength(23);
    const reads = query.mock.results.length;
    expect(reads).toBeGreaterThanOrEqual(6);
  });

  it("wraps round within one pass: the end of the queue and then the start, no row twice", async () => {
    const store = new MemoryDocumentStore();
    for (let n = 0; n < 10; n++) await notDue(store, A, n);
    // The place is at the 8th row: the next pass reads 2 rows after it, then wraps for 3 from the start (the query hands back the place's own row too, which the pass skips: it was read last time).
    await store.put({ item: { ...notifyScanKey(A), entityType: "NOTIFY_SCAN", orgId: A, after: `${A}#${person(7)}#session#ready` } });
    const read: string[] = [];
    const query = vi.spyOn(store, "query");
    await pass(store, A, 5);
    for (const result of query.mock.results) for (const item of (await result.value as { items: StoredDocument[] }).items) read.push(String(item["sk"]));
    expect(read.map((sk) => sk.split("#")[1])).toEqual([7, 8, 9, 0, 1, 2].map(person));
    expect((await store.get(notifyScanKey(A)))?.["after"]).toBe(`${A}#${person(2)}#session#ready`);
  });

  it("a queue that fits one pass is read whole every time and leaves no place behind; one that does not leaves a place until a pass reads the whole of it", async () => {
    const store = new MemoryDocumentStore();
    for (let n = 0; n < 4; n++) await notDue(store, A, n);
    expect((await pass(store, A, 5)).complete).toBe(true);
    expect(await store.get(notifyScanKey(A))).toBeUndefined();
    for (let n = 4; n < 9; n++) await notDue(store, A, n);
    expect((await pass(store, A, 5)).complete).toBe(false);
    expect(await store.get(notifyScanKey(A))).toBeDefined();
    // The queue shrinks to fit one pass (rows delivered or expired): the next pass reads all of it and the place goes.
    for (let n = 3; n < 9; n++) await store.delete({ key: { pk: PENDING_PK, sk: `${A}#${person(n)}#session#ready` } });
    expect((await pass(store, A, 5)).complete).toBe(true);
    expect(await store.get(notifyScanKey(A))).toBeUndefined();
  });

  it("keeps each company to its own rows and its own place", async () => {
    const store = new MemoryDocumentStore();
    for (let n = 0; n < 8; n++) { await notDue(store, A, n); await notDue(store, B, n); }
    const read: StoredDocument[] = [];
    const query = vi.spyOn(store, "query");
    await pass(store, A, 5);
    for (const result of query.mock.results) read.push(...(await result.value as { items: StoredDocument[] }).items);
    expect(read.length).toBeGreaterThan(0);
    expect(read.every((row) => row["orgId"] === A)).toBe(true);
    expect(await store.get(notifyScanKey(A))).toBeDefined();
    expect(await store.get(notifyScanKey(B))).toBeUndefined();
    expect(notifyScanKey(A).pk).not.toBe(notifyScanKey(B).pk);
    // B's own pass starts at B's top and never touches A's place.
    const place = (await store.get(notifyScanKey(A)))?.["after"];
    await pass(store, B, 5);
    expect((await store.get(notifyScanKey(A)))?.["after"]).toBe(place);
    expect((await store.get(notifyScanKey(B)))?.["after"]).toEqual(expect.stringMatching(new RegExp(`^${B}#`)));
  });

  it("a place that cannot be read or written costs one pass nothing but a reread", async () => {
    const store = new MemoryDocumentStore();
    for (let n = 0; n < 8; n++) await notDue(store, A, n);
    await dueGone(store, A, "zz-due");
    const get = store.get.bind(store), put = store.put.bind(store);
    vi.spyOn(store, "get").mockImplementation(async (key) => { if (key.pk.includes("NOTIFY_SCAN")) throw new Error("unavailable"); return get(key); });
    vi.spyOn(store, "put").mockImplementation(async (request) => { if (String(request.item["pk"]).includes("NOTIFY_SCAN")) throw new Error("unavailable"); return put(request); });
    await expect(pass(store, A, 5)).resolves.toMatchObject({ dropped: 0, complete: false });
  });

  it("a row put in before the place, and a place whose own row is gone, are both still reached", async () => {
    const store = new MemoryDocumentStore();
    for (let n = 0; n < 10; n++) await notDue(store, A, n);
    // The place names a row that has since been delivered (deleted), and a due row arrived that sorts before everything already read.
    await store.put({ item: { ...notifyScanKey(A), entityType: "NOTIFY_SCAN", orgId: A, after: `${A}#${person(4)}#session#ready` } });
    await store.delete({ key: { pk: PENDING_PK, sk: `${A}#${person(4)}#session#ready` } });
    await dueGone(store, A, "a-early");
    let dropped = 0;
    // 10 rows are left at 5 a pass: the first pass reads the 5 after the place, the second wraps round to the start.
    for (let passes = 0; passes < 2; passes++) dropped += (await pass(store, A, 5)).dropped;
    expect(dropped).toBe(1);
  });

  it("a place that names another company's row is ignored", async () => {
    const store = new MemoryDocumentStore();
    for (let n = 0; n < 3; n++) await notDue(store, A, n);
    await store.put({ item: { ...notifyScanKey(A), entityType: "NOTIFY_SCAN", orgId: A, after: `${B}#${person(1)}#session#ready` } });
    const read: string[] = [];
    const query = vi.spyOn(store, "query");
    await pass(store, A, 5);
    for (const result of query.mock.results) for (const item of (await result.value as { items: StoredDocument[] }).items) read.push(String(item["sk"]));
    expect(read).toHaveLength(3);
  });
});

describe("the company a scheduled run starts with comes from its clock", () => {
  const COMPANIES = ["org_c0000000000000000003", "org_c0000000000000000001", "org_c0000000000000000002"];

  it("reads a job's period from its schedule", () => {
    const period = (name: string) => jobPeriodMs(CORE_JOBS.find((job) => job.name === name)!.trigger);
    expect(period("notify-deliver")).toBe(300_000);
    expect(period("merge-tracking")).toBe(60_000);
    expect(period("upkeep-night")).toBe(3_600_000);
    expect(jobPeriodMs({ kind: "schedule", rate: "rate(1 minute)" })).toBe(60_000);
    expect(jobPeriodMs({ kind: "schedule", rate: "rate(2 days)" })).toBe(172_800_000);
    expect(jobPeriodMs({ kind: "schedule", rate: "cron(0 1 * * ? *)" })).toBe(60_000);
    expect(jobPeriodMs({ kind: "stream", on: "outbox-insert" })).toBe(1_000);
  });

  it("consecutive runs of a job are consecutive turns, and every company is first in turn", () => {
    const trigger = { kind: "schedule", rate: "rate(5 minutes)" } as const;
    const turns = [0, 1, 2, 3].map((tick) => rotationAt(trigger, NOW + tick * 300_000));
    expect(turns.map((turn, index) => index === 0 ? 1 : turn - turns[index - 1]!)).toEqual([1, 1, 1, 1]);
    expect(new Set(turns.slice(0, 3).map((turn) => turn % COMPANIES.length)).size).toBe(3);
  });

  it("a fresh instance on each run: the first company differs run to run and the deferred tail is not always the same", async () => {
    const world = createFakeWorld();
    const first: string[] = [], deferred: string[] = [];
    for (let tick = 0; tick < 6; tick++) {
      world.clock.now = NOW + tick * 300_000;
      // A new app each run: a cold instance.
      const app = createCoreHostApp({
        modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now, servedCompanies: async () => COMPANIES,
        runtime: () => ({
          callbackSigningKey: Buffer.alloc(32, 7), access: createOwnerTaskAccess(), repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined,
          // Every company's pass uses the whole budget, so only the first one in turn runs.
          services: (): Partial<Record<CoreServiceName, CoreService>> => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => { world.clock.now += 50_000; return {}; } }, "admission-hold-sweep": { pass: async () => ({}) } }),
          ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const },
        }),
      });
      const result = await app.handleScheduledJob({ source: "agentx.core-job", job: "notify-deliver" }) as { companies: Array<{ companyId: string; outcome: string }> };
      first.push(result.companies[0]!.companyId);
      deferred.push(...result.companies.filter((entry) => entry.outcome === "deferred").map((entry) => entry.companyId));
      expect(result.companies.map((entry) => entry.outcome)).toEqual(["ran", "deferred", "deferred"]);
    }
    // Two full rounds: each company went first twice and was deferred four times (never "always the same").
    for (const company of COMPANIES) {
      expect(first.filter((id) => id === company)).toHaveLength(2);
      expect(deferred.filter((id) => id === company)).toHaveLength(4);
    }
  });

  it("the order does not depend on the order the companies were listed in", async () => {
    const order = async (companies: readonly string[]) => (await runPerCompany(companies, async () => ({}), { rotation: 7, budgetMs: 1_000, nowMs: () => 0 })).map((entry) => entry.companyId);
    expect(await order(COMPANIES)).toEqual(await order([...COMPANIES].reverse()));
  });

  it("keeps each company isolated: one that throws does not stop the others", async () => {
    const reports = await runPerCompany(COMPANIES, async (companyId) => { if (companyId.endsWith("1")) throw new TypeError("boom"); return { ok: true }; }, { rotation: 1, budgetMs: 1_000, nowMs: () => 0 });
    expect(reports.map((entry) => [entry.companyId.slice(-1), entry.outcome])).toEqual([["2", "ran"], ["3", "ran"], ["1", "failed"]]);
    expect(reports.find((entry) => entry.outcome === "failed")?.error).toBe("TypeError");
  });

  it("the stream relay turns by the second, so back-to-back batches do not always start with the same company", async () => {
    const world = createFakeWorld();
    const firsts = new Set<string>();
    for (let second = 0; second < 3; second++) {
      world.clock.now = NOW + second * 1_000;
      const app = createCoreHostApp({
        modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
        runtime: () => ({
          callbackSigningKey: Buffer.alloc(32, 7), access: createOwnerTaskAccess(), repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined,
          services: (): Partial<Record<CoreServiceName, CoreService>> => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } }),
          ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const },
        }),
      });
      firsts.add((await app.relayOutbox(COMPANIES))[0]!.companyId);
    }
    expect(firsts.size).toBe(3);
  });
});
