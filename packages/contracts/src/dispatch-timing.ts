/** Deployment/runtime timing shared below infra and broker; no provider dependency. */
export const CORE_DISPATCH_VISIBILITY_SECONDS = 120;
/** The hosted dispatcher's complete worker POST, including response headers. */
export const WORKER_POST_TIMEOUT_MS = 10_000;
/** The entire hosted claimant expires before it can be reclaimed. */
export const CORE_DISPATCHER_TIMEOUT_SECONDS = 60;
/** Extra scheduling/network margin after visibility plus an in-flight POST. */
const DISPATCH_CLAIM_MARGIN_MS = 20_000;
export const CORE_DISPATCH_CLAIM_STALE_MS = Math.max(CORE_DISPATCH_VISIBILITY_SECONDS * 1_000 + WORKER_POST_TIMEOUT_MS, CORE_DISPATCHER_TIMEOUT_SECONDS * 1_000) + DISPATCH_CLAIM_MARGIN_MS;

/** The broker hosts the durable outbox relay: Lambda bounds its entire enqueue
 * (queue discovery, SDK retries and send) by this invocation lifetime.
 * Batch TR (E2E-C r16c7): 60 s, so the `test-reviews` core job has a pass of its own long enough for its model calls (a review is a non-streaming call of 9 to 25 s; the
 * old 30 s function left its pass 20 s, and a large review was cut every minute and never kept). Every other scheduled job is still sized for a 30 s run
 * (`CORE_JOB_RUN_MS`, core-host/app.ts `scheduledJobBudgetMs`), so its budget is what it was. */
export const CORE_BROKER_TIMEOUT_SECONDS = 60;
/** An API Gateway HTTP API answers 503 to its client once its integration has run this long (the HTTP API's ceiling, and the default the template keeps). */
export const HTTP_API_INTEGRATION_TIMEOUT_SECONDS = 30;
/** Batch TR2 (review of TR, P2): the broker's HTTP request path ends by this, just inside the gateway's 30 s, so a request never runs on in the 60 s function after its client was told 503. */
export const BROKER_HTTP_DEADLINE_MS = HTTP_API_INTEGRATION_TIMEOUT_SECONDS * 1_000 - 1_000;
/** A hosted relay invocation has expired before its successor takes ownership.
 * The POST-sized margin also keeps relay recovery inside dispatch freshness. */
export const OUTBOX_RELAY_OWNERSHIP_MS = CORE_BROKER_TIMEOUT_SECONDS * 1_000 + WORKER_POST_TIMEOUT_MS;
