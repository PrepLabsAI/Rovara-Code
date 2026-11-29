/**
 * EVENTS-2: the event log's deployment names and numbers, as plain data for the CDK app (infra/lib/event-log.ts), the broker (the relay's queue declarations and its outbox rows) and the collector.
 * An event is written beside its change as an outbox row (core outbox), relayed to one of two queues, and stored by the collector, the only writer of the events table.
 */

/** The names the broker's queue adapter knows the two event queues by (an outbox row's `queue`). */
export const EVENTS_AUDIT_QUEUE = "events-audit";
export const EVENTS_USAGE_QUEUE = "events-usage";
export const isEventQueue = (name: string): boolean => name === EVENTS_AUDIT_QUEUE || name === EVENTS_USAGE_QUEUE;

/** The outbox pending partition of an event row. The pre-EVENTS-2 relay reads only `PENDING#<company>`, so a rolled-back broker never touches (or dead-letters) an event row. */
export const EVENTS_PENDING_PREFIX = "EVENTS#";
/** An event row bigger than this is refused when it is staged (a never-dead row that can never be sent would sit forever; the queue's own limit is 256 KiB). */
export const EVENT_ROW_MAX_BYTES = 64 * 1_024;
/** The most event rows a stream-triggered relay sends (dispatch rows go first); the one-minute backstop sends the default 100. Keeps the stream path inside the notifier's 20 s budget. */
export const EVENT_STREAM_RELAY_LIMIT = 25;

/** The queues and their dead letters, by fixed per-environment names (the audit queue is FIFO, grouped by company; the usage queue is standard: a charge write does not depend on order). */
export const eventsAuditQueueName = (env: string): string => `agentx-${env}-events-audit.fifo`;
export const eventsAuditDeadLetterName = (env: string): string => `agentx-${env}-events-audit-dead.fifo`;
export const eventsUsageQueueName = (env: string): string => `agentx-${env}-events-usage`;
export const eventsUsageDeadLetterName = (env: string): string => `agentx-${env}-events-usage-dead`;
/** The variables the broker reads the four URLs as (derived from the environment's name, DERIVED_BROKER_VARIABLES). */
export const EVENTS_AUDIT_QUEUE_URL_VARIABLE = "EVENTS_AUDIT_QUEUE_URL";
export const EVENTS_AUDIT_DEAD_LETTER_URL_VARIABLE = "EVENTS_AUDIT_DEAD_LETTER_URL";
export const EVENTS_USAGE_QUEUE_URL_VARIABLE = "EVENTS_USAGE_QUEUE_URL";
export const EVENTS_USAGE_DEAD_LETTER_URL_VARIABLE = "EVENTS_USAGE_DEAD_LETTER_URL";
/** The variable the broker reads the events table's name as (derived from the environment's name, DERIVED_BROKER_VARIABLES): it reads the audit events there. */
export const EVENTS_TABLE_NAME_VARIABLE = "EVENTS_TABLE_NAME";
/** The events table, by a fixed per-environment name. */
export const eventsTableName = (env: string): string => `agentx-${env}-events`;

/** How long a row is kept at least (the table's TTL deletes it within a few days after; a reader ignores an expired row). The owner may change either number. */
export const AUDIT_KEEP_DAYS = 365;
/** Owner decision 11-29: per-call charge rows are kept 13 months (396 days), like the spending totals; audit stays 365 days. */
export const USAGE_CHARGE_KEEP_DAYS = 396;
/** Collector queue settings: the visibility timeout is six times the function's timeout; a message is received five times, then it is in the dead-letter queue. */
export const EVENTS_COLLECTOR_TIMEOUT_SECONDS = 15;
export const EVENTS_VISIBILITY_TIMEOUT_SECONDS = 90;
export const EVENTS_MAX_RECEIVES = 5;
/** "Events delayed": the oldest message of a queue is older than this. */
export const EVENTS_DELAYED_SECONDS = 15 * 60;
