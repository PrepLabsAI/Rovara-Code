// EVENTS-2: the collector. What a person relies on: an audit event reaches the store once however often or in whatever order it is delivered; a company's trail is numbered without gaps and never reuses a number;
// a later amount of a charge replaces the earlier and a repeat or older one changes nothing; the collector accepts an action only a newer Code knows; a bad message fails alone with its company's later messages.
import { describe, expect, it } from "vitest";
import { AUDIT_KEEP_DAYS, EVENTS_AUDIT_QUEUE, OUTBOX_PENDING_INDEX, USAGE_CHARGE_KEEP_DAYS } from "@agentx/contracts";
import { createCollectorHandler } from "../../packages/broker/src/aws/event-collector.js";
import { EventRejected, auditPartition, collectAudit, collectUsage, headPartition, seqKeyPart, usagePartition } from "../../packages/broker/src/events/collect.js";
import { factsDigestV1 } from "../../packages/broker/src/events/digest.js";
import { stageAuditEvent } from "../../packages/broker/src/events/stage.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { MemoryQueueService } from "../../packages/broker/src/ports/memory-queue.js";
import { createTransactionalOutbox } from "../../packages/broker/src/ports/transactional-outbox.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa";
const B = "org_bbbbbbbbbbbbbbbbbbbb";
const NOW = new Date("2026-11-29T12:00:00.000Z");
const audit = (id: string, extra: Record<string, unknown> = {}) => ({ v: 2, id, company: A, time: "2026-11-29T10:00:00.000Z", action: "task.stop_requested", outcome: { result: "success" }, actor: { type: "person", id: "p1" }, ...extra });
const charge = (revision: number, extra: Record<string, unknown> = {}) => ({ v: 1, id: "charge-1", revision, basis: revision === 1 ? "estimate" : "final", company: A, time: "2026-11-29T23:59:00.000Z", purpose: "task", amountUsdMicros: 1_000 * revision, priceVersion: "p1", kind: "ai_call", provider: "anthropic", model: "m", tokens: { input: 1, output: 1 }, ...extra });
const make = () => { const store = new MemoryDocumentStore(); return { store, deps: { store, now: () => NOW } }; };
const facts = async (store: MemoryDocumentStore, company = A) => (await store.query({ pk: auditPartition(company), sk: { op: "beginsWith", prefix: "SEQ#" } })).items;

describe("audit events", () => {
  it("stores an event once however many times it is delivered, and numbers the company's trail from 1 without gaps", async () => {
    const { store, deps } = make();
    expect(await collectAudit(deps, audit("e-1"))).toBe("stored");
    expect(await collectAudit(deps, audit("e-1"))).toBe("duplicate");
    expect(await collectAudit(deps, audit("e-2"))).toBe("stored");
    expect(await collectAudit(deps, audit("e-1"))).toBe("duplicate");
    expect((await facts(store)).map((row) => [row.sk, row.id])).toEqual([[seqKeyPart(1), "e-1"], [seqKeyPart(2), "e-2"]]);
    expect(await store.get({ pk: headPartition(A), sk: "AUDIT" })).toMatchObject({ seq: 2 });
  });

  it("keeps two companies' numbering apart", async () => {
    const { store, deps } = make();
    await collectAudit(deps, audit("e-1"));
    await collectAudit(deps, audit("e-1", { company: B }));
    await collectAudit(deps, audit("e-2", { company: B }));
    expect(await facts(store, A)).toHaveLength(1);
    expect((await facts(store, B)).map((row) => row.sk)).toEqual([seqKeyPart(1), seqKeyPart(2)]);
  });

  it("never gives two events one number when two collectors race", async () => {
    const { store, deps } = make();
    await Promise.all(Array.from({ length: 3 }, (_, index) => collectAudit(deps, audit(`e-${String(index)}`))));
    const rows = await facts(store);
    expect(rows.map((row) => row.sk)).toEqual(Array.from({ length: 3 }, (_, index) => seqKeyPart(index + 1)));
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
  });

  it("takes the same facts at a later moment for the same event (a retry, a resend, a redrive), and still refuses other facts", async () => {
    const { store, deps } = make();
    await collectAudit(deps, audit("e-1"));
    expect(await collectAudit(deps, audit("e-1", { time: "2026-11-29T11:30:00.000Z" }))).toBe("duplicate");
    await expect(collectAudit(deps, audit("e-1", { time: "2026-11-29T11:30:00.000Z", action: "task.closed" }))).rejects.toBeInstanceOf(EventRejected);
    expect(await facts(store)).toHaveLength(1);
  });

  it("still knows an event stored before the digest left out the time (a receipt without `digestV`): a redelivery is a duplicate, never an id reused", async () => {
    const { store, deps } = make();
    const first = audit("e-old");
    await collectAudit(deps, first);
    // The receipt EVENTS-2 wrote: the digest of the event WITH its time, and no version.
    const receiptKey = { pk: auditPartition(A), sk: "ID#e-old" };
    const rest = { ...(await store.get(receiptKey))! };
    delete rest["digest"]; delete rest["digestV"];
    await store.put({ item: { ...rest, digest: factsDigestV1(first as never) } });
    expect(await collectAudit(deps, first)).toBe("duplicate");
    await expect(collectAudit(deps, { ...first, time: "2026-11-29T11:00:00.000Z" })).rejects.toBeInstanceOf(EventRejected);
  });

  it("refuses an id reused for other facts instead of merging them", async () => {
    const { deps } = make();
    await collectAudit(deps, audit("e-1"));
    await expect(collectAudit(deps, audit("e-1", { action: "task.closed" }))).rejects.toThrow(EventRejected);
  });

  it("accepts a well-formed action Code's closed list does not have yet, and refuses what is not an event", async () => {
    const { deps } = make();
    expect(await collectAudit(deps, audit("e-1", { action: "some_future.thing_happened" }))).toBe("stored");
    for (const bad of [audit("e-2", { action: "Not Dotted" }), audit("e-3", { extra: 1 }), { ...audit("e-4"), company: "" }, "text", null]) await expect(collectAudit(deps, bad)).rejects.toThrow(EventRejected);
  });

  it("keeps the changed values in an erasable detail row, not in the fact", async () => {
    const { store, deps } = make();
    const changes = [{ key: "setup.limit_seconds", before: 30, after: 45 }, { key: "script_token.value", sensitive: true, fingerprint: "a".repeat(64) }];
    await collectAudit(deps, audit("e-1", { changes }));
    const fact = (await facts(store))[0]!;
    expect(fact.changes).toEqual([{ key: "setup.limit_seconds" }, { key: "script_token.value", sensitive: true, fingerprint: "a".repeat(64) }]);
    const detail = await store.get({ pk: `ORG#${A}#EVT#AUDIT-DETAIL`, sk: seqKeyPart(1) });
    expect(detail?.changes).toEqual([{ key: "setup.limit_seconds", before: 30, after: 45 }, { key: "script_token.value" }]);
  });

  it("keeps ids only: a display name a writer sent is dropped (nothing can erase it from this table yet)", async () => {
    const { store, deps } = make();
    await collectAudit(deps, audit("e-1", { actor: { type: "person", id: "p1", display: "Pat Example" }, onBehalfOf: { type: "person", id: "p2", display: "Sam Example" }, targets: [{ type: "task", id: "t1", display: "Fix the thing" }] }));
    const fact = (await facts(store))[0]!;
    expect(fact).toMatchObject({ actor: { type: "person", id: "p1" }, onBehalfOf: { type: "person", id: "p2" }, targets: [{ type: "task", id: "t1" }] });
    expect(JSON.stringify(fact)).not.toMatch(/Example|Fix the thing/u);
    // The same event again, with or without the names, is the same event.
    expect(await collectAudit(deps, audit("e-1", { actor: { type: "person", id: "p1" }, onBehalfOf: { type: "person", id: "p2" }, targets: [{ type: "task", id: "t1" }] }))).toBe("duplicate");
  });

  it("keeps an audit event at least a year, the head for good", async () => {
    const { store, deps } = make();
    await collectAudit(deps, audit("e-1"));
    expect(((await facts(store))[0]!.expiresAt as number) - Math.floor(Date.parse("2026-11-29T10:00:00.000Z") / 1000)).toBeGreaterThanOrEqual(AUDIT_KEEP_DAYS * 86_400);
    expect((await store.get({ pk: headPartition(A), sk: "AUDIT" }))?.expiresAt).toBeUndefined();
  });

  it("goes from the write site through the relay and the queue to the store", async () => {
    const setup = new MemoryDocumentStore({ indexes: [OUTBOX_PENDING_INDEX] });
    const queues = new MemoryQueueService();
    const outbox = createTransactionalOutbox({ store: setup, queues });
    await setup.transact([stageAuditEvent(audit("e-1", { changes: [{ key: "k_seconds", before: 1, after: 2 }] }))]);
    await outbox.relay({ companyId: A });
    const [message] = await (await queues.queue(EVENTS_AUDIT_QUEUE)).receive({ maxMessages: 1 });
    const { store, deps } = make();
    expect(await collectAudit(deps, message!.body)).toBe("stored");
    expect((await facts(store))[0]).toMatchObject({ id: "e-1", seq: 1 });
  });
});

describe("charges", () => {
  const rowsOf = async (store: MemoryDocumentStore, day = "2026-11-29") => (await store.query({ pk: usagePartition(A, day) })).items;

  it("keeps the latest amount of a charge: a later revision replaces, a repeat or an older one changes nothing, in any order", async () => {
    const { store, deps } = make();
    expect(await collectUsage(deps, charge(2))).toBe("stored");
    expect(await collectUsage(deps, charge(1))).toBe("stale");
    expect(await collectUsage(deps, charge(2))).toBe("stale");
    expect(await collectUsage(deps, charge(3))).toBe("stored");
    const rows = await rowsOf(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ revision: 3, amountUsdMicros: 3_000 });
  });

  it("files a charge on the day it was made, and keeps it 13 months", async () => {
    const { store, deps } = make();
    await collectUsage(deps, charge(1));
    await collectUsage({ ...deps, now: () => new Date("2026-11-30T00:05:00.000Z") }, charge(2));
    const [row] = await rowsOf(store, "2026-11-29");
    expect(row).toMatchObject({ revision: 2 });
    expect(await rowsOf(store, "2026-11-30")).toHaveLength(0);
    expect(USAGE_CHARGE_KEEP_DAYS).toBeGreaterThanOrEqual(395);
    expect((row!.expiresAt as number) - Math.floor(Date.parse("2026-11-29T23:59:00.000Z") / 1000)).toBeGreaterThanOrEqual(USAGE_CHARGE_KEEP_DAYS * 86_400);
  });

  it("refuses what is not a charge", async () => {
    const { deps } = make();
    await expect(collectUsage(deps, charge(1, { amountUsdMicros: -1 }))).rejects.toThrow(EventRejected);
  });
});

describe("the queue handler", () => {
  const AUDIT_ARN = "arn:aws:sqs:us-east-1:1:audit.fifo";
  const run = async (records: Array<{ messageId: string; body: string; group?: string; usage?: boolean }>) => {
    const { deps } = make();
    const handler = createCollectorHandler({ audit: (body) => collectAudit(deps, body), usage: (body) => collectUsage(deps, body), auditQueueArn: AUDIT_ARN, log: () => undefined });
    return await handler({ Records: records.map((record) => ({ messageId: record.messageId, body: record.body, eventSourceARN: record.usage === true ? "arn:aws:sqs:us-east-1:1:usage" : AUDIT_ARN, ...(record.group === undefined ? {} : { attributes: { MessageGroupId: record.group } }) })) });
  };

  it("fails a bad message and the same company's later messages, and no other company's", async () => {
    const answer = await run([
      { messageId: "1", body: JSON.stringify(audit("e-1")), group: A },
      { messageId: "2", body: "not json", group: A },
      { messageId: "3", body: JSON.stringify(audit("e-3")), group: A },
      { messageId: "4", body: JSON.stringify(audit("e-4", { company: B })), group: B },
      { messageId: "5", body: JSON.stringify(charge(1)), usage: true },
    ]);
    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "2" }, { itemIdentifier: "3" }]);
  });

  it("fails a usage message alone", async () => {
    const answer = await run([{ messageId: "1", body: JSON.stringify(charge(1, { amountUsdMicros: -5 })), usage: true }, { messageId: "2", body: JSON.stringify(charge(1)), usage: true }]);
    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "1" }]);
  });
});
