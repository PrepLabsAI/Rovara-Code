// EVENTS-2: an event is staged in the same transaction as the change it records, waits in a partition of its own, is relayed to its queue by the core relay, and is never set aside. What a person relies on:
// an event exists if and only if its change committed; a stuck event never fails a batch that carries other records (so it can never stall the State stream) and never holds back a dispatch message;
// an older relay cannot see it (so a rollback cannot lose it); a stop request records its event once.
import { describe, expect, it, vi } from "vitest";
import { AuditLogError, EVENTS_AUDIT_QUEUE, OUTBOX_PENDING_INDEX, type JsonValue, type QueueService, type StoredDocument, when } from "@agentx/contracts";
import { stageAuditEvent, stageUsageEvent } from "../../packages/broker/src/events/stage.js";
import { relayCoreOutboxStream } from "../../packages/broker/src/aws/core-outbox-stream.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { MemoryQueueService } from "../../packages/broker/src/ports/memory-queue.js";
import { createTransactionalOutbox } from "../../packages/broker/src/ports/transactional-outbox.js";
import { CORE_JOBS } from "../../packages/broker/src/core-host/jobs.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const audit = (id: string, extra: Record<string, unknown> = {}) => ({ v: 2, id, company: COMPANY, time: "2026-11-29T10:00:00.000Z", action: "task.stop_requested", outcome: { result: "success" }, actor: { type: "person", id: "p1" }, ...extra });
const usage = (revision: number) => ({ v: 1, id: "charge-1", revision, basis: revision === 1 ? "estimate" : "final", company: COMPANY, time: "2026-11-29T10:00:00.000Z", purpose: "task", amountUsdMicros: 1_000 * revision, priceVersion: "p1", kind: "ai_call", provider: "anthropic", model: "m", tokens: { input: 1, output: 1 } });
const setup = (queues: QueueService = new MemoryQueueService()) => {
  const store = new MemoryDocumentStore({ indexes: [OUTBOX_PENDING_INDEX] });
  return { store, queues, outbox: createTransactionalOutbox({ store, queues }) };
};
const broken: QueueService = { queue: async (name) => { if (name === "task-dispatch") return new MemoryQueueService().queue(name); throw new Error("queue unreachable"); } };
const pendingIn = async (store: MemoryDocumentStore, partition: string) => (await store.queryIndex({ index: OUTBOX_PENDING_INDEX.name, partition })).items;

describe("an event is recorded with its change and with nothing else", () => {
  it("exists if the change committed, and not at all if the change rolled back", async () => {
    const { store } = setup();
    await store.put({ item: { pk: "X", sk: "X", v: 1 } });
    const refused = await store.transact([{ kind: "put", item: { pk: "X", sk: "X", v: 2 }, condition: when.absent() }, stageAuditEvent(audit("a-1"))]);
    expect(refused.applied).toBe(false);
    expect(await pendingIn(store, `EVENTS#${COMPANY}`)).toHaveLength(0);
    const committed = await store.transact([{ kind: "put", item: { pk: "Y", sk: "Y" }, condition: when.absent() }, stageAuditEvent(audit("a-1"))]);
    expect(committed.applied).toBe(true);
    expect(await pendingIn(store, `EVENTS#${COMPANY}`)).toHaveLength(1);
  });

  it("refuses an event the format refuses, and one over 64 KiB, in the write site (so the change is not made)", () => {
    expect(() => stageAuditEvent(audit("bad id with spaces"))).toThrow(AuditLogError);
    expect(() => stageAuditEvent(audit("a-2", { action: "not a dotted name" }))).toThrow(AuditLogError);
    const targets = Array.from({ length: 8 }, (_, index) => ({ type: "task", id: `t${String(index)}` }));
    expect(() => stageAuditEvent(audit("a-3", { targets }))).not.toThrow();
    expect(() => stageUsageEvent({ ...usage(1), costTags: { a: "x".repeat(64) } })).not.toThrow();
    expect(() => stageUsageEvent({ ...usage(1), model: "x".repeat(200) })).toThrow(AuditLogError);
  });
});

describe("a retry of a committed event, and rows a role outside the broker may write", () => {
  it("a retry of the same facts is harmless: the row is sent again, the collector says duplicate, and the row leaves the pending index again; other facts under the same id refuse the transaction", async () => {
    const { store, queues, outbox } = setup();
    expect((await store.transact([stageAuditEvent(audit("a-1"))])).applied).toBe(true);
    await outbox.relay({ companyId: COMPANY });
    expect(await pendingIn(store, `EVENTS#${COMPANY}`)).toHaveLength(0);
    // The same event again, later (a site retried after its transaction committed): the step is accepted and the row is pending once more.
    expect((await store.transact([stageAuditEvent(audit("a-1", { time: "2026-11-29T11:00:00.000Z" }))])).applied).toBe(true);
    expect(await pendingIn(store, `EVENTS#${COMPANY}`)).toHaveLength(1);
    expect(await outbox.relay({ companyId: COMPANY })).toMatchObject({ delivered: 1, failed: 0 });
    const queue = await queues.queue(EVENTS_AUDIT_QUEUE);
    const seen = (await queue.receive({ maxMessages: 10 })).map((message) => (message.body as { id: string }).id);
    expect(seen.every((id) => id === "a-1")).toBe(true);
    expect(await pendingIn(store, `EVENTS#${COMPANY}`)).toHaveLength(0);
    expect((await store.transact([stageAuditEvent(audit("a-1", { action: "task.closed" }))])).applied).toBe(false);
  });

  const forged = (id: string, queue: string, partition: string, extra: Record<string, JsonValue> = {}): StoredDocument => ({
    pk: `ORG#${COMPANY}#OUTBOX#${id}`, sk: "OUTBOX", entityType: "OUTBOX", companyId: COMPANY, id, queue, body: { forged: true }, attributes: {}, status: "PENDING", attempts: 0,
    [OUTBOX_PENDING_INDEX.partitionAttribute]: partition, [OUTBOX_PENDING_INDEX.sortAttribute!]: "2026-11-29T10:00:00.000Z", ...extra,
  });
  const honest = (id: string, action: string, over: Record<string, JsonValue> = {}) => forged(id, EVENTS_AUDIT_QUEUE, `EVENTS#${COMPANY}`, { groupId: COMPANY, body: audit(id, { action }) as unknown as JsonValue, ...over });

  it("never sends a `signin_` or `company_` row that names a dispatch queue (a role outside the broker may write the key, not the row's values), and says so without failing the batch", async () => {
    const { store, queues, outbox } = setup();
    await store.put({ item: forged("signin_forged", "task-dispatch", `PENDING#${COMPANY}`) });
    await store.put({ item: forged("company_forged", "task-dispatch", `EVENTS#${COMPANY}`) });
    await store.put({ item: honest("signin_honest", "signin.succeeded") });
    const report = await outbox.relay({ companyId: COMPANY });
    expect(report).toMatchObject({ delivered: 1, failed: 0, dead: 0 });
    expect((await queues.queue("task-dispatch").then((queue) => queue.receive({ maxMessages: 10 })))).toEqual([]);
  });

  it("refuses an audit-queue row of an outside writer that is in the dispatch partition, names another company, has another group or carries an action its prefix may not", async () => {
    const { store, queues, outbox } = setup();
    await store.put({ item: honest("signin_wrongpartition", "signin.succeeded", { [OUTBOX_PENDING_INDEX.partitionAttribute]: `PENDING#${COMPANY}` }) });
    await store.put({ item: honest("signin_othercompany", "signin.succeeded", { body: audit("signin_othercompany", { action: "signin.succeeded", company: "org_bbbbbbbbbbbbbbbbbbbb" }) as unknown as JsonValue }) });
    await store.put({ item: honest("signin_othergroup", "signin.succeeded", { groupId: "org_bbbbbbbbbbbbbbbbbbbb" }) });
    await store.put({ item: honest("signin_wrongaction", "member.role_changed") });
    await store.put({ item: honest("company_wrongaction", "signin.succeeded") });
    await store.put({ item: honest("company_ok", "member.role_changed") });
    expect(await outbox.relay({ companyId: COMPANY })).toMatchObject({ delivered: 1, failed: 0, dead: 0 });
    const sent = (await (await queues.queue(EVENTS_AUDIT_QUEUE)).receive({ maxMessages: 10 })).map((message) => (message.body as { id: string }).id);
    expect(sent).toEqual(["company_ok"]);
  });

  it("sets a refused row aside, so it takes no relay slot and is logged once", async () => {
    const { store, outbox } = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await store.put({ item: forged("signin_forged", "task-dispatch", `PENDING#${COMPANY}`) });
    await outbox.relay({ companyId: COMPANY });
    await outbox.relay({ companyId: COMPANY });
    expect((await store.get({ pk: `ORG#${COMPANY}#OUTBOX#signin_forged`, sk: "OUTBOX" }))?.["status"]).toBe("DEAD");
    expect(await pendingIn(store, `PENDING#${COMPANY}`)).toHaveLength(0);
    expect(warn.mock.calls.filter(([line]) => String(line).includes("outbox.relay_refused"))).toHaveLength(1);
    warn.mockRestore();
  });

  it("refuses ANY event row whose body names another company than its key", async () => {
    const { store, queues, outbox } = setup();
    await store.put({ item: honest("evt-mismatch", "task.started", { body: audit("evt-mismatch", { company: "org_bbbbbbbbbbbbbbbbbbbb" }) as unknown as JsonValue }) });
    expect(await outbox.relay({ companyId: COMPANY })).toMatchObject({ delivered: 0, failed: 0 });
    expect(await (await queues.queue(EVENTS_AUDIT_QUEUE)).receive({ maxMessages: 10 })).toEqual([]);
  });
});

describe("the relay hands events to their queues and never sets one aside", () => {
  it("delivers an event to the audit queue, grouped by company, and a revision of a charge as its own row", async () => {
    const { store, queues, outbox } = setup();
    await store.transact([stageAuditEvent(audit("a-1")), stageUsageEvent(usage(1)), stageUsageEvent(usage(2))]);
    expect(await outbox.relay({ companyId: COMPANY })).toEqual({ delivered: 3, failed: 0, dead: 0 });
    const received = await (await queues.queue(EVENTS_AUDIT_QUEUE)).receive({ maxMessages: 1 });
    expect(received[0]).toMatchObject({ groupId: COMPANY, body: { id: "a-1", action: "task.stop_requested" } });
    expect(await pendingIn(store, `EVENTS#${COMPANY}`)).toHaveLength(0);
  });

  it("keeps an event pending through twenty failed hand-overs (never DEAD) and counts it apart from a failed dispatch", async () => {
    const { store, outbox } = setup(broken);
    await store.transact([stageAuditEvent(audit("a-1"))]);
    for (let round = 0; round < 20; round += 1) expect(await outbox.relay({ companyId: COMPANY })).toEqual({ delivered: 0, failed: 0, dead: 0, eventsFailed: 1 });
    const row = (await pendingIn(store, `EVENTS#${COMPANY}`))[0]!;
    expect(row).toMatchObject({ status: "PENDING", attempts: 20 });
  });

  it("does not let a stuck event hold back a dispatch message in the same call", async () => {
    const { store, outbox } = setup(broken);
    await store.transact([stageAuditEvent(audit("a-1")), outbox.stage({ companyId: COMPANY, id: "d-1", queue: "task-dispatch", body: { v: 1 } })]);
    expect(await outbox.relay({ companyId: COMPANY })).toEqual({ delivered: 1, failed: 0, dead: 0, eventsFailed: 1 });
  });

  it("is invisible to a relay older than the event log: it reads only the dispatch partition, so a rollback cannot dead-letter an event", async () => {
    const { store } = setup();
    await store.transact([stageAuditEvent(audit("a-1"))]);
    expect(await pendingIn(store, `PENDING#${COMPANY}`)).toHaveLength(0);
    expect(await pendingIn(store, `EVENTS#${COMPANY}`)).toHaveLength(1);
  });

  it("tries one event row per call once a hand-over fails (no hot retry loop), and the next call tries again", async () => {
    let opened = 0;
    const queues: QueueService = { queue: async () => { opened += 1; throw new Error("queue unreachable"); } };
    const { store, outbox } = setup(queues);
    await store.transact(Array.from({ length: 30 }, (_, index) => stageAuditEvent(audit(`a-${String(index)}`))));
    expect(await outbox.relay({ companyId: COMPANY })).toEqual({ delivered: 0, failed: 0, dead: 0, eventsFailed: 1 });
    expect(opened).toBe(1);
    await outbox.relay({ companyId: COMPANY });
    expect(opened).toBe(2);
  });

  it("counts a State store error on an event row apart, never as a failed call: the dispatch rows of the company still go and nothing throws", async () => {
    const { store, outbox } = setup();
    await store.transact([stageAuditEvent(audit("a-1")), outbox.stage({ companyId: COMPANY, id: "d-1", queue: "task-dispatch", body: { v: 1 } })]);
    const update = store.update.bind(store);
    store.update = async (request) => { if (request.key.pk.endsWith("OUTBOX#a-1")) throw new Error("throttled"); return await update(request); };
    expect(await outbox.relay({ companyId: COMPANY })).toEqual({ delivered: 1, failed: 0, dead: 0, eventsFailed: 1 });
    expect(await pendingIn(store, `EVENTS#${COMPANY}`)).toHaveLength(1);
  });

  it("is what the real stream job asks for: at most 25 event rows, however many are pending", async () => {
    const { store, outbox } = setup();
    await store.transact(Array.from({ length: 30 }, (_, index) => stageAuditEvent(audit(`a-${String(index)}`))));
    const streamJob = CORE_JOBS.find((job) => job.trigger.kind === "stream")!;
    const runtime = { flow: { relayOnce: (options?: { limit?: number; eventLimit?: number }) => outbox.relay({ companyId: COMPANY, ...options }) } };
    expect(await streamJob.run(runtime as never, 50_000)).toMatchObject({ delivered: 25 });
    const backstop = CORE_JOBS.find((job) => job.name === "outbox-relay-backstop")!;
    expect(await backstop.run(runtime as never, 50_000)).toMatchObject({ delivered: 5 });
  });

  it("sends at most the event limit a stream-triggered call is given, the rest left for the next call", async () => {
    const { store, outbox } = setup();
    await store.transact(Array.from({ length: 30 }, (_, index) => stageAuditEvent(audit(`a-${String(index)}`))));
    expect(await outbox.relay({ companyId: COMPANY, eventLimit: 25 })).toMatchObject({ delivered: 25 });
    expect(await outbox.relay({ companyId: COMPANY })).toMatchObject({ delivered: 5 });
  });
});

describe("the State stream", () => {
  const record = { eventSource: "aws:dynamodb", eventName: "INSERT", dynamodb: { SequenceNumber: "1", NewImage: { pk: { S: `ORG#${COMPANY}#OUTBOX#a-1` }, outboxState: { S: `EVENTS#${COMPANY}` } } } };

  it("is not failed by a company's stuck event row, and that company's dispatch rows still relay", async () => {
    const { store, outbox } = setup(broken);
    await store.transact([stageAuditEvent(audit("a-1")), outbox.stage({ companyId: COMPANY, id: "d-1", queue: "task-dispatch", body: { v: 1 } })]);
    const answer = await relayCoreOutboxStream({ Records: [record] }, async (companies) => await Promise.all(companies.map(async (companyId) => ({ companyId, outcome: "ran" as const, report: { ...(await outbox.relay({ companyId, eventLimit: 25 })) } }))));
    expect(answer).toEqual({ batchItemFailures: [] });
    expect(await pendingIn(store, `PENDING#${COMPANY}`)).toHaveLength(0);
    expect(await pendingIn(store, `EVENTS#${COMPANY}`)).toHaveLength(1);
  });

  it("is still failed by a dispatch row that cannot be relayed (unchanged)", async () => {
    const queues: QueueService = { queue: async () => { throw new Error("down"); } };
    const { store, outbox } = setup(queues);
    await store.transact([outbox.stage({ companyId: COMPANY, id: "d-1", queue: "task-dispatch", body: { v: 1 } })]);
    const answer = await relayCoreOutboxStream({ Records: [record] }, async (companies) => await Promise.all(companies.map(async (companyId) => ({ companyId, outcome: "ran" as const, report: { ...(await outbox.relay({ companyId })) } }))));
    expect(answer?.batchItemFailures).toEqual([{ itemIdentifier: "1" }]);
  });
});
