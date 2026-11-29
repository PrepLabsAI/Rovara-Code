// Port lane W0: the transactional outbox, written once over the document store and queue ports (no provider in it). It replaces
// the DynamoDB-stream publisher: the message is staged in the same transaction as the state change, then relayed.
import { randomBytes } from "node:crypto";
import {
  EVENTS_AUDIT_QUEUE,
  EVENTS_PENDING_PREFIX,
  EVENT_ROW_MAX_BYTES,
  OUTBOX_PENDING_INDEX,
  OUTBOX_RELAY_OWNERSHIP_MS,
  change,
  companyScoped,
  companyOfChange,
  when,
  type DocumentStore,
  type OutboxMessage,
  type OutboxRelayReport,
  type QueueService,
  type StoredDocument,
  type TransactItem,
  type TransactionalOutbox,
  isEventQueue,
} from "@agentx/contracts";

export interface TransactionalOutboxDependencies {
  /** The store must keep `OUTBOX_PENDING_INDEX`. */
  store: Pick<DocumentStore, "update" | "queryIndex" | "get" | "indexes" | "ttlAttribute">;
  queues: QueueService;
  now?: () => Date;
  /** After this many failed hand-overs a message is set aside as DEAD. Default 10. */
  maxAttempts?: number;
  /** How long a handed-over row stays before a store with a time-to-live attribute may remove it, in seconds. Default 7 days. */
  retainSeconds?: number;
}

const releaseOwner = [change.remove("relayOwner"), change.remove("relayExpiresAt")];

const text = (value: unknown): string => {
  if (typeof value !== "string") throw new Error("an outbox document is malformed");
  return value;
};

/** The key of an outbox row (also how a write site that staged an event reads back whether its transaction committed). */
export const outboxKey = (companyId: string, id: string) => ({ pk: companyScoped(companyId, `OUTBOX#${id}`), sk: "OUTBOX" });
const pendingPartition = (companyId: string) => `PENDING#${companyId}`;
/** The event log's rows wait in a partition of their own, so a relay older than the event log never reads (or dead-letters) one. */
const eventPartition = (companyId: string) => `${EVENTS_PENDING_PREFIX}${companyId}`;
/**
 * Rows a role OUTSIDE the broker may write into the State table (the sign-in Lambda's `signin_<id>`, the identity and operator Lambdas' `company_<id>`; infra/lib/developer-signin.ts grants only those id prefixes). IAM limits the
 * key, not the row's values, so the relay sends such a row only as what it may be: an audit event, waiting in the event partition. Any other queue is a forged dispatch message.
 */
export const OUTSIDE_WRITER_ID = /^(?:signin|company)_/u;
const isEventRow = (item: StoredDocument): boolean => typeof item.queue === "string" && isEventQueue(item.queue);

/**
 * The outbox row of a message, as a `put` for the caller's own transaction. Pure: it writes nothing. A row for an event queue waits in the event partition and is refused above `EVENT_ROW_MAX_BYTES`
 * (an event row is never set aside, so one that could never be sent would be retried forever).
 */
export function outboxRow(message: OutboxMessage, stagedAt: string): Extract<TransactItem, { kind: "put" }> {
  const attributes = message.attributes ?? {};
  if (typeof attributes !== "object" || Array.isArray(attributes) || Object.hasOwn(attributes, "companyId") || Object.hasOwn(attributes, "outboxId") || Object.keys(attributes).length > 7 || Object.values(attributes).some((value) => typeof value !== "string")) throw new Error("invalid outbox attributes");
  const event = isEventQueue(message.queue);
  if (event && Buffer.byteLength(JSON.stringify(message.body)) > EVENT_ROW_MAX_BYTES) throw new Error("the event is too large to stage");
  return {
    kind: "put",
    item: {
      ...outboxKey(message.companyId, message.id),
      entityType: "OUTBOX",
      companyId: message.companyId,
      id: message.id,
      queue: message.queue,
      body: message.body,
      attributes: message.attributes ?? {},
      ...(message.groupId === undefined ? {} : { groupId: message.groupId }),
      status: "PENDING",
      attempts: 0,
      [OUTBOX_PENDING_INDEX.partitionAttribute]: event ? eventPartition(message.companyId) : pendingPartition(message.companyId),
      [OUTBOX_PENDING_INDEX.sortAttribute!]: stagedAt,
    },
    // Staging one id twice is a conflict, so a retried request cannot send twice.
    condition: when.absent(),
  };
}

/** Approved internal broker resume payload: the timed relay remains its backstop even after queue redrive/expiry. */
function durableCloseResume(item: StoredDocument): boolean {
  const body = item["body"] as Record<string, unknown> | null | undefined;
  return body?.["v"] === 1 && body["resumeClose"] === true && body["companyId"] === item["companyId"] && body["operationId"] === item["id"];
}

export function createTransactionalOutbox(dependencies: TransactionalOutboxDependencies): TransactionalOutbox {
  const { store, queues } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const maxAttempts = dependencies.maxAttempts ?? 10;
  const retainSeconds = dependencies.retainSeconds ?? 7 * 24 * 3_600;
  const index = store.indexes.find((candidate) => candidate.name === OUTBOX_PENDING_INDEX.name);
  if (index === undefined || index.partitionAttribute !== OUTBOX_PENDING_INDEX.partitionAttribute || index.sortAttribute !== OUTBOX_PENDING_INDEX.sortAttribute) {
    throw new Error(`the document store must keep the ${OUTBOX_PENDING_INDEX.name} index`);
  }
  const leaveIndex = [change.remove(OUTBOX_PENDING_INDEX.partitionAttribute), change.remove(OUTBOX_PENDING_INDEX.sortAttribute!)];

  /** The rows one relay call takes, dispatch rows first. */
  const selectRows = async (options: Parameters<TransactionalOutbox["relay"]>[0], report: OutboxRelayReport): Promise<StoredDocument[]> => {
    const limit = options.limit ?? 100;
    const eventLimit = options.eventLimit ?? limit;
    if (options.ids !== undefined) {
      const found = (await Promise.all(options.ids.map((id) => store.get(outboxKey(options.companyId, id))))).filter((item): item is StoredDocument => item !== undefined && item.status === "PENDING");
      return [...found.filter((item) => !isEventRow(item)).slice(0, limit), ...found.filter(isEventRow).slice(0, eventLimit)];
    }
    const read = async (partition: string, most: number): Promise<StoredDocument[]> => most <= 0 ? [] : (await store.queryIndex({ index: OUTBOX_PENDING_INDEX.name, partition, limit: Math.min(most, 1_000) })).items.slice(0, most);
    const pending = await read(pendingPartition(options.companyId), limit);
    const events = await read(eventPartition(options.companyId), eventLimit).catch((error: unknown) => {
      // The event rows could not be listed: counted apart (never a failed stream batch) and logged so the relay-failed alarm sees it.
      logRelayFailure(options.companyId, { id: "-", queue: "events-query" } as unknown as StoredDocument, "query", error);
      report.eventsFailed = 1;
      return [];
    });
    return [...pending, ...events];
  };

  /**
   * A row that cannot or must not be sent. `invalid` (corrupt ownership, another company's key) stays pending and counts as a failed row. `refused` (not an event it may be) is logged once and set aside (DEAD, kept until its
   * time-to-live), so it never takes a relay slot again, and is not a failure.
   */
  const setAside = async (item: StoredDocument, key: { pk: string; sk: string }, why: "invalid" | "refused", failed: () => void): Promise<void> => {
    if (why === "invalid") { failed(); return; }
    console.warn(JSON.stringify({ event: "outbox.relay_refused", companyId: item.companyId, outboxId: item.id }));
    await recordRelayFailure(store, { key, ops: [change.set("status", "DEAD"), change.set(store.ttlAttribute ?? "expiresAt", Math.floor(now().getTime() / 1_000) + retainSeconds), ...leaveIndex], condition: when.eq("status", "PENDING") });
  };

  /** Relays one row. A store error on the claim or the mark is thrown to the caller (the dispatch rows' own rule). */
  const relayRow = async (item: StoredDocument, companyId: string, report: OutboxRelayReport): Promise<void> => {
    const eventRow = isEventRow(item);
    const failed = (): void => countFailure(report, eventRow);
    const closeResume = durableCloseResume(item);
    const key = { pk: item.pk, sk: item.sk };
    const unsendable = unsendableRow(item, companyId);
    if (unsendable !== undefined) { await setAside(item, key, unsendable, failed); return; }
    const owner = randomBytes(16).toString("hex");
    const owned = when.and(when.eq("status", "PENDING"), when.eq("relayOwner", owner));
    const at = now();
    const claim = await store.update({
      key,
      ops: [change.set("relayOwner", owner), change.set("relayExpiresAt", new Date(at.getTime() + OUTBOX_RELAY_OWNERSHIP_MS).toISOString())],
      condition: when.and(when.eq("status", "PENDING"), when.or(when.notExists("relayOwner"), when.lte("relayExpiresAt", at.toISOString()))),
    });
    if (!claim.applied) return;
    let handedOver = false;
    try {
      const queue = await queues.queue(text(item.queue));
      await queue.enqueue({
        body: item.body!,
        // The outbox id travels with the message: a queue without duplicate suppression may deliver twice, and the consumer drops the repeat by it.
        attributes: { ...(item.attributes as Record<string, string>), outboxId: text(item.id), companyId },
        // Scoped by company: two companies may stage the same id.
        dedupeId: companyScoped(companyId, `OUTBOX#${text(item.id)}`),
        ...(typeof item.groupId === "string" ? { groupId: item.groupId } : {}),
      });
      handedOver = true;
      const marked = await store.update({
        key,
        ops: [...queuedReceipt(closeResume, store.ttlAttribute, now(), retainSeconds, leaveIndex), ...releaseOwner],
        condition: owned,
      });
      // A late owner cannot overwrite its successor's receipt. Enqueue/receipt crashes still require an idempotent consumer.
      if (marked.applied) report.delivered += 1;
    } catch (error) {
      logRelayFailure(companyId, item, handedOver ? "mark_queued" : "enqueue", error);
      if (handedOver) {
        // The message is on its queue; only the mark failed. It stays owned until expiry, then is handed over again (and dropped as a repeat); it is not a failed delivery.
        failed();
        return;
      }
      const attempts = nextRelayAttempt(item);
      const dead = !eventRow && exhaustedRelay(closeResume, attempts, maxAttempts);
      const recorded = await recordRelayFailure(store, {
        key,
        ops: [...releaseOwner, change.set("attempts", attempts), ...(dead ? [change.set("status", "DEAD"), change.set(store.ttlAttribute ?? "expiresAt", Math.floor(now().getTime() / 1_000) + retainSeconds), ...leaveIndex] : [])],
        condition: owned,
      });
      if (dead && recorded) report.dead += 1;
      else failed();
    }
  };

  return {
    stage(message: OutboxMessage) {
      return outboxRow(message, now().toISOString());
    },

    async relay(options): Promise<OutboxRelayReport> {
      const report: OutboxRelayReport = { delivered: 0, failed: 0, dead: 0 };
      // Dispatch rows first, then the event log's rows. A failure of an event row is counted apart (`eventsFailed`) and the row is never set aside: it must not fail the stream batch it rode in on, and a dead row would be a lost event.
      // After the first event row that fails, this call leaves the other event rows alone (one failure shows the queue or the store is still broken); the one-minute backstop tries again.
      let eventsHalted = false;
      for (const item of await selectRows(options, report)) {
        const eventRow = isEventRow(item);
        if (eventRow && eventsHalted) continue;
        const before = report.eventsFailed ?? 0;
        try {
          await relayRow(item, options.companyId, report);
        } catch (error) {
          if (!eventRow) throw error;
          logRelayFailure(options.companyId, item, "claim", error);
          countFailure(report, true);
        }
        if (eventRow && (report.eventsFailed ?? 0) > before) eventsHalted = true;
      }
      return report;
    },
  };
}

/** Error names identify the failed boundary without logging payloads, URLs or raw provider messages. */
function logRelayFailure(companyId: string, item: StoredDocument, operation: string, error: unknown): void {
  console.warn(JSON.stringify({ event: "outbox.relay_failed", companyId, outboxId: item.id, queue: item.queue,
    attempt: nextRelayAttempt(item), retryable: (error as { retryable?: unknown } | null)?.retryable !== false,
    operation, error: error instanceof Error ? error.name : "unknown",
    ...(error instanceof Error && error.cause instanceof Error ? { cause: error.cause.name } : {}),
  }));
}
function countFailure(report: OutboxRelayReport, eventRow: boolean): void {
  if (eventRow) report.eventsFailed = (report.eventsFailed ?? 0) + 1;
  else report.failed += 1;
}
function nextRelayAttempt(item: StoredDocument): number { return (typeof item.attempts === "number" ? item.attempts : 0) + 1; }
function exhaustedRelay(closeResume: boolean, attempts: number, maxAttempts: number): boolean { return !closeResume && attempts >= maxAttempts; }
function queuedReceipt(closeResume: boolean, ttlAttribute: string | undefined, at: Date, retainSeconds: number, leaveIndex: ReturnType<typeof change.remove>[]) {
  const queuedAt = change.set("queuedAt", at.toISOString());
  return closeResume ? [queuedAt, change.set(OUTBOX_PENDING_INDEX.sortAttribute!, at.toISOString())] : [change.set("status", "QUEUED"), queuedAt, change.set(ttlAttribute ?? "expiresAt", Math.floor(at.getTime() / 1000) + retainSeconds), ...leaveIndex];
}

/** Only a committed, owner-fenced write is a DEAD transition. Store failures leave the lease to expire. */
async function recordRelayFailure(store: TransactionalOutboxDependencies["store"], request: Parameters<DocumentStore["update"]>[0]): Promise<boolean> {
  try { return (await store.update(request)).applied; }
  catch { return false; }
}

/** Why a row is not sent, if it is not: `invalid` (see `invalidRelayRow`) or `refused` (see `refusedRow`). */
function unsendableRow(item: StoredDocument, companyId: string): "invalid" | "refused" | undefined {
  if (invalidRelayRow(item, companyId)) return "invalid";
  return refusedRow(item, companyId) ? "refused" : undefined;
}

/** The actions each outside writer's ids may carry: the sign-in function's outcomes, and the company, member, project and trail events of the identity and operator functions. */
const OUTSIDE_WRITER_ACTIONS: ReadonlyArray<readonly [RegExp, RegExp]> = [[/^signin_/u, /^signin\.(?:succeeded|refused)$/u], [/^company_/u, /^(?:company|member|project|slack|linear|github|tracker)\./u]];

/**
 * A row the relay will not send. Every event row must carry its own company (the collector stores by the body's company, so a body naming another company would put an entry in that company's trail). A row an outside writer may write
 * (`OUTSIDE_WRITER_ID`: IAM limits the key, not the values) must also be an audit event in the event partition, bound for the audit queue and grouped by its company, of an action its prefix may carry.
 */
function refusedRow(item: StoredDocument, companyId: string): boolean {
  const body = item.body as { company?: unknown; action?: unknown } | null | undefined;
  if (isEventRow(item) && body?.company !== companyId) return true;
  if (typeof item.id !== "string" || !OUTSIDE_WRITER_ID.test(item.id)) return false;
  const family = OUTSIDE_WRITER_ACTIONS.find(([prefix]) => prefix.test(item.id as string))?.[1];
  return !(item.queue === EVENTS_AUDIT_QUEUE && item[OUTBOX_PENDING_INDEX.partitionAttribute] === eventPartition(companyId) && item.groupId === companyId
    && typeof body?.action === "string" && family?.test(body.action) === true);
}

/** Validate before claiming or logging any row identity. Corrupt ownership stays pending. */
function invalidRelayRow(item: StoredDocument, companyId: string): boolean {
  if (companyOfChange({ key: item, after: item, kind: "insert", cause: "write", sequence: "" }) !== companyId) return true;
  if (item.relayOwner !== undefined && (typeof item.relayExpiresAt !== "string" || !Number.isFinite(Date.parse(item.relayExpiresAt)))) {
    console.warn(JSON.stringify({ event: "outbox.relay_owner_invalid", companyId, outboxId: item.id }));
    return true;
  }
  return false;
}
