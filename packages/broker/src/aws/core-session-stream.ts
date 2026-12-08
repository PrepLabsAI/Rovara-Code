// The State table's stream tells the broker when a task's own record changed, so the session views (the summary, the attention and inbox rows, the chat thread's plan card) are refreshed at once and not at the
// session sweep's next pass (a minute). The stream path was proven by the outbox relay (core-outbox-stream.ts); this adds the one record kind a session's visible state follows: the task's own row.
//
//   notifier (the stream's existing reader)  -> `taskChangeRecordOf`: only a task's own record (`DEVTASK#<id>` / `META`) that names its company, cut down to the few fields the broker reads (no plan, no workflow
//                                              snapshot), so a batch is a few kilobytes however large the tasks are. The mapping's filter already lets these records through (`DEVELOPER_TASK`): no new reader and no new filter.
//   broker (this file)                        -> `projectTaskChangeStream`: the records go into a `DynamoStreamChangeFeed` built for this one batch, and every company in the batch subscribes to it ONLY through
//                                              `companyChangeFeed`: a company's handler is called with the records whose owner (their key and both images, `companyOfChange`) is that company and never with another's;
//                                              a record that names no owner, or two, reaches nobody (it is counted). The handler asks the company's own runtime to refresh the sessions those records are about.
//
// What the trigger is NOT: the summary's source. A refresh recomputes from the source records and writes only when its digest differs, so a duplicate, a late or an out-of-order record only means looking again, and a
// record about an ended or an absent session creates nothing (a refresh never makes a session or reopens one). The sweep (core/sessions/sweep.ts) stays the backstop: a record this path loses, defers or refuses is caught
// by the sweep's next pass, and so is what the task's row does not show (the cost, the run's events, the review rows) at its three-minute "due" refresh.
import { DynamoStreamChangeFeed, type DynamoStreamRecord } from "@rovara/aws-adapters";
import { OrgIdSchema, companyChangeFeed, type DocumentChange } from "@agentx/contracts";
import { InvokeCommand, type LambdaClient } from "@aws-sdk/client-lambda";
import { z } from "zod";
import type { CompanyRunReport } from "../core-host/jobs.js";

type Image = Record<string, { S?: unknown }> | undefined;
type RecordShape = { eventSource?: unknown; eventName?: unknown; dynamodb?: { SequenceNumber?: unknown; Keys?: Image; NewImage?: Image; OldImage?: Image } };

/** The most records one batch hands over (the stream mapping's batch size). */
export const TASK_CHANGE_BATCH_MAX = 100;
/** The longest a change-triggered refresh may take: the notifier's call is cut off at 20 s (`invokeCoreTaskChanges`). */
export const TASK_CHANGE_BUDGET_MS = 20_000;
const TASK_PREFIX = "DEVTASK#";
// `orgId` travels too (when the row has one): `companyOfChange` reads both owner fields, so a row whose two disagree stays ownerless after the cut, as it is before it.
const SLIM_FIELDS = ["pk", "sk", "entityType", "companyId", "orgId", "taskId", "sessionId"] as const;
const text = (image: Image, name: string): string | undefined => {
  const value = image?.[name]?.S;
  return typeof value === "string" ? value : undefined;
};

/** A task's own record in this image: its key says task and META, it says it is a task and names its company (a legacy install's task names none: it is not the core's). */
function ownTaskImage(image: Image): boolean {
  const pk = text(image, "pk");
  return pk !== undefined && pk.startsWith(TASK_PREFIX) && text(image, "sk") === "META" && text(image, "entityType") === "DEVELOPER_TASK"
    && text(image, "taskId") === pk.slice(TASK_PREFIX.length) && OrgIdSchema.safeParse(text(image, "companyId")).success;
}

function slimImage(image: Image): Record<string, { S: string }> | undefined {
  if (image === undefined) return undefined;
  const slim: Record<string, { S: string }> = {};
  for (const name of SLIM_FIELDS) {
    const value = text(image, name);
    if (value !== undefined) slim[name] = { S: value };
  }
  return slim;
}

/**
 * The record this stream record is, for the session views: an INSERT or MODIFY of a task's own record, cut down to the key, the sequence, and the fields the broker reads (`pk`, `sk`, `entityType`, `companyId`, `orgId`, `taskId`,
 * `sessionId`) of the new and the old image. Anything else (a removal, another row, an outbox insert, a record of a legacy install's task) is `undefined`. The cut-down record passes this test again unchanged.
 */
export function taskChangeRecordOf(record: unknown): DynamoStreamRecord | undefined {
  const entry = record as (RecordShape & { eventID?: unknown }) | null;
  if (entry?.eventSource !== "aws:dynamodb" || (entry.eventName !== "INSERT" && entry.eventName !== "MODIFY")) return undefined;
  const data = entry.dynamodb;
  const sequence = data?.SequenceNumber;
  if (typeof sequence !== "string" || !/^\d{1,40}$/u.test(sequence) || !ownTaskImage(data?.NewImage)) return undefined;
  const pk = text(data?.Keys, "pk"), sk = text(data?.Keys, "sk");
  if (pk === undefined || sk !== "META" || pk !== text(data?.NewImage, "pk")) return undefined;
  const before = slimImage(data?.OldImage);
  return {
    eventName: entry.eventName, eventSource: "aws:dynamodb",
    dynamodb: { SequenceNumber: sequence, Keys: slimImage(data?.Keys)!, NewImage: slimImage(data?.NewImage)!, ...(before === undefined ? {} : { OldImage: before }) },
  } as DynamoStreamRecord;
}

/** The task-change records of a stream event, cut down; none for an event that is not a stream batch. */
export function taskChangeRecordsOf(event: unknown): DynamoStreamRecord[] {
  const records = (event as { Records?: unknown } | null)?.Records;
  if (!Array.isArray(records)) return [];
  return records.flatMap((record: unknown) => { const slim = taskChangeRecordOf(record); return slim === undefined ? [] : [slim]; }).slice(0, TASK_CHANGE_BATCH_MAX);
}

/** What one batch did: how many records were task changes, how many companies they named, and what the companies' refreshes reported. Numbers only. */
export interface TaskChangeResult { records: number; companies: number; refreshed: number; failed: number; deferred: number; unreadable: number; ambiguous: number; poisoned: number }

const consumerOf = (companyId: string): string => `session-projector:${companyId}`;

/**
 * Hands the batch's task changes to each company, and only to it. `refresh` is the company's own refresh (`CoreHostApp.refreshSessions`): it is given the company and the changes the company's view of the batch selected.
 * Answers `undefined` when the event holds no task change. A company whose refresh does not run is retried once by the feed, then counted `poisoned` and left to the sweep: this never throws for a company's failure (a
 * trigger that fails must not hold the stream's other work), and never for a record it cannot read (counted `unreadable`).
 */
export async function projectTaskChangeStream(
  event: unknown,
  refresh: (companyId: string, changes: readonly DocumentChange[], leftMs: number) => Promise<CompanyRunReport>,
  options: { retryDelayMs?: number; budgetMs?: number; nowMs?: () => number } = {},
): Promise<TaskChangeResult | undefined> {
  const records = taskChangeRecordsOf(event);
  if (records.length === 0) return undefined;
  const companies = [...new Set(records.map((record) => text(record.dynamodb?.NewImage, "companyId")).filter((company): company is string => company !== undefined))].sort();
  const result: TaskChangeResult = { records: records.length, companies: companies.length, refreshed: 0, failed: 0, deferred: 0, unreadable: 0, ambiguous: 0, poisoned: 0 };
  // ONE deadline for the batch: a company's retry is given only what is left of it, never a fresh budget, so a slow first attempt and its retry together still end inside the broker's own timeout.
  const nowMs = options.nowMs ?? Date.now;
  const deadline = nowMs() + Math.min(options.budgetMs ?? TASK_CHANGE_BUDGET_MS, TASK_CHANGE_BUDGET_MS);
  // One feed for this batch. Every consumer is a company's view of it (`companyChangeFeed`), so no handler can be handed a record another company owns.
  const feed = new DynamoStreamChangeFeed({ consumers: companies.map(consumerOf), maxAttempts: 2, retryDelayMs: options.retryDelayMs ?? 100, onUnreadable: () => { result.unreadable += 1; } });
  const subscriptions = [];
  try {
    for (const companyId of companies) {
      subscriptions.push(await companyChangeFeed(feed, companyId, () => { result.ambiguous += 1; }).subscribe(consumerOf(companyId), async (changes) => {
        const leftMs = deadline - nowMs();
        // No time left for this company (its first attempt took it all): counted, and left to the sweep.
        if (leftMs <= 0) { result.deferred += 1; return; }
        const report = await refresh(companyId, changes, leftMs);
        if (report.outcome !== "ran") throw new Error("the sessions could not be refreshed");
        const counts = report.report ?? {};
        for (const name of ["refreshed", "failed", "deferred"] as const) result[name] += typeof counts[name] === "number" ? counts[name] : 0;
      }, { onPoison: () => { result.poisoned += 1; } }));
    }
    await feed.deliver(records);
  } catch {
    result.poisoned += 1;
  } finally {
    for (const subscription of subscriptions) await subscription.stop();
  }
  return result;
}

const taskChangeAnswer = z.object({ batchItemFailures: z.array(z.never()).max(0), sessions: z.object({ records: z.number(), companies: z.number(), refreshed: z.number(), failed: z.number(), deferred: z.number(), unreadable: z.number(), ambiguous: z.number(), poisoned: z.number() }).strict().optional(), requestId: z.literal("core-engine").optional() }).strict();

/**
 * The notifier's call: the cut-down task-change records go to the broker in ONE synchronous invocation of their own, apart from the outbox's, so the session refresh's time or failure never holds an outbox relay (and an
 * outbox failure never repeats a refresh). Fixed words on any failure; the caller logs it and goes on (the sweep is the backstop).
 */
export async function invokeCoreTaskChanges(client: Pick<LambdaClient, "send">, functionName: string, records: unknown[], remainingMs = 30_000): Promise<TaskChangeResult | undefined> {
  try {
    if (records.length === 0 || records.length > TASK_CHANGE_BATCH_MAX || records.some((record) => taskChangeRecordOf(record) === undefined)) throw new Error();
    const payload = Buffer.from(JSON.stringify({ Records: records }));
    if (payload.byteLength > 1024 * 1024) throw new Error();
    const response = await client.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: payload }), {
      abortSignal: AbortSignal.timeout(Math.max(1, Math.min(TASK_CHANGE_BUDGET_MS, remainingMs - 2_000))),
    });
    if (response.StatusCode !== 200 || response.FunctionError !== undefined || response.Payload === undefined || response.Payload.byteLength > 64_000) throw new Error();
    const envelope = z.object({ statusCode: z.literal(200), body: z.string() }).passthrough().parse(JSON.parse(Buffer.from(response.Payload).toString("utf8")));
    return taskChangeAnswer.parse(JSON.parse(envelope.body)).sessions;
  } catch {
    throw new Error("core session refresh unavailable");
  }
}

/**
 * The notifier's side of the trigger: the task-change records of a stream batch go to `relay` (the broker call) and the answer is logged; never thrown (a refresh that fails is left to the session sweep, and must never fail
 * the batch the outbox relay is in). Nothing is called where no broker is wired or the batch holds no task change. Starts at once and answers when done, so the caller can run its own work beside it.
 */
export function forwardTaskChanges(relay: ((records: unknown[], remainingMs?: number) => Promise<TaskChangeResult | undefined>) | undefined, records: readonly unknown[], context: { getRemainingTimeInMillis(): number } | undefined, log: (entry: Record<string, unknown>) => void): Promise<void> {
  const changes = relay === undefined ? [] : taskChangeRecordsOf({ Records: records });
  if (relay === undefined || changes.length === 0) return Promise.resolve();
  return relay(changes, context?.getRemainingTimeInMillis()).then((done) => { log({ event: "developer_notifier.task_changes", records: changes.length, ...(done ?? {}) }); }, () => { log({ event: "developer_notifier.task_changes_failed", records: changes.length }); });
}
