// COLD-START (owner pick 9, 2026-12-11): a scheduled ping keeps one container of each API Lambda loaded. EventBridge sends `{ "rovaraWarmUp": true }` every 5 minutes (infra/lib/warm-up.ts); the handler
// loads everything a real request needs (the broker's names and the broker module, the identity function's clients) and then answers without doing any work, so the first person's call after a quiet
// spell finds a loaded container. It imports nothing: the broker's entry must stay light (see COLDSTART-1208 in infra/lib/control-plane.ts, module evaluation is what a cold start waits for).
/** The one key of the ping's event. An API Gateway event never has it at its top level, and nothing else invokes these functions with it. */
export const WARM_UP_KEY = "rovaraWarmUp";
// (isWarmUpEvent reads the property by name, not by WARM_UP_KEY: a computed key would be a forwarding site in the company inventory.)

/** What a handler answers a ping with. */
export const WARMED_UP = { warmedUp: true } as const;

/** Whether this invocation is the scheduled ping. */
export function isWarmUpEvent(event: unknown): boolean {
  return typeof event === "object" && event !== null && (event as { rovaraWarmUp?: unknown }).rovaraWarmUp === true;
}
