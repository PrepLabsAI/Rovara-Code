// Signed company read and refresh of the reachable-models snapshot (C-DISCOVER). `GET /v1/service/companies/<company>/reachable-models` answers the stored snapshot (refreshed first when it is over a day old);
// `POST` on the same path refreshes it now (on connect, or a person pressed "Check again"). Both are signed by the install's broker with its task key (a token of its own audience: no other service token opens this),
// and the token's company must be the path's company. The answer carries models, prices, states and plain-word messages; never a key, a role ARN, an account id or an address.
import type { IncomingMessage, ServerResponse } from "node:http";
import { reachableStale, type ReachableSnapshot } from "@preplabsai/rovara-gateway-client/reachable-models";
import { SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_TYPE, parseServiceClaimsFor } from "./offered-models.js";
import type { SignedTokenKind } from "./token.js";
import { serviceCallLimiter } from "./service-call.js";
import { readReachable, refreshBackedOff, refreshReachable, type RefreshOptions } from "./reachable-models-refresh.js";

export const REACHABLE_MODELS_AUDIENCE = "rovara-model-gateway-reachable-models";
export const REACHABLE_MODELS_PATH = /^\/v1\/service\/companies\/(org_[0-9a-z]{20})\/reachable-models(?:\?.*)?$/u;
type Claims = NonNullable<ReturnType<typeof parseServiceClaimsFor<typeof REACHABLE_MODELS_AUDIENCE>>>;
export const REACHABLE_MODELS_TOKEN_KIND: SignedTokenKind<Claims> = { typ: SERVICE_TOKEN_TYPE, maxSeconds: SERVICE_TOKEN_SECONDS, parse: (value) => parseServiceClaimsFor(value, REACHABLE_MODELS_AUDIENCE) };
/** At most this many reads in flight, and started per minute, per serving task (the path is on the public load balancer). */
export const REACHABLE_MODELS_OPEN = 4;
export const REACHABLE_MODELS_PER_MINUTE = 120;
/** One company's refresh on demand is made at most this often; a press inside it is answered with the stored snapshot. */
export const REACHABLE_ON_DEMAND_MIN_MS = 30_000;

export interface ReachableRouteOptions extends RefreshOptions {
  verify(token: unknown): Promise<Claims | undefined>;
}
const ANSWERS = {
  busy: { status: 429, body: { error: { type: "busy", message: "too many service calls; try again later" } } },
  notFound: { status: 404, body: { error: { type: "not_found", message: "not found" } } },
  refused: { status: 401, body: { error: { type: "unauthorized", message: "the service call is not signed" } } },
  unavailable: { status: 503, body: { error: { type: "unavailable", message: "reachable models unavailable" } } },
} as const;
const answerOf = (snapshot: ReachableSnapshot | undefined, nowMs: number, refreshed: boolean): { status: number; body: unknown } => snapshot === undefined
  ? { status: 200, body: { state: "none" } }
  : { status: 200, body: { state: "available", refreshed, stale: reachableStale(snapshot, nowMs), snapshot } };

/** The claims of a call that is signed for THIS company: a bearer token only (never an API key header), and the token's company is the path's (a path naming another says nothing about either company). */
async function signedClaims(options: ReachableRouteOptions, headers: Readonly<Record<string, string | string[] | undefined>>, cid: string): Promise<Claims | undefined> {
  const auth = headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ") || headers["x-api-key"] !== undefined) return undefined;
  const claims = await options.verify(auth.slice(7));
  return claims !== undefined && claims.cid === cid ? claims : undefined;
}

const lastPress = new Map<string, number>();
/** The answer to one request. Exported for tests; the handler writes it. */
export async function answerReachableModels(options: ReachableRouteOptions, request: { method: string; url: string; headers: Readonly<Record<string, string | string[] | undefined>> }): Promise<{ status: number; body: unknown }> {
  const target = REACHABLE_MODELS_PATH.exec(request.url);
  if (target === null || (request.method !== "GET" && request.method !== "POST")) return ANSWERS.notFound;
  const claims = await signedClaims(options, request.headers, target[1]!);
  if (claims === undefined) return ANSWERS.refused;
  const nowMs = options.now();
  try {
    if (request.method === "GET") {
      const read = await readReachable(options, claims.iss, claims.cid);
      return answerOf(read.snapshot, nowMs, read.refreshed);
    }
    const key = JSON.stringify([claims.iss, claims.cid]);
    const last = lastPress.get(key);
    // A press inside the limit, or within ten minutes of a failed refresh (the marker is on the company's record), is answered with the stored snapshot: nothing paid is run.
    if ((last !== undefined && nowMs - last < REACHABLE_ON_DEMAND_MIN_MS) || await refreshBackedOff(options, claims.iss, claims.cid)) return answerOf((await readReachable(options, claims.iss, claims.cid)).snapshot, nowMs, false);
    lastPress.set(key, nowMs);
    if (lastPress.size > 2_000) for (const [k, at] of lastPress) if (nowMs - at >= REACHABLE_ON_DEMAND_MIN_MS) lastPress.delete(k);
    // A person's press asks again what is unavailable, unchecked or a new version (a key just fixed must not wait out an old refusal); a pass or fail under a week old stands.
    return answerOf(await refreshReachable(options, claims.iss, claims.cid, { fresh: true }), nowMs, true);
  } catch { return ANSWERS.unavailable; }
}

/** The HTTP handler the serving process mounts for REACHABLE_MODELS_PATH (process.ts). */
export function createReachableModelsHandler(options: ReachableRouteOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const limit = serviceCallLimiter(() => options.now(), REACHABLE_MODELS_OPEN, REACHABLE_MODELS_PER_MINUTE);
  return async (req, res) => {
    const release = limit.take();
    try {
      // A GET carries no body worth reading, and a POST's body means nothing here: dropped unread.
      req.resume();
      const answer = release === undefined ? ANSWERS.busy : await answerReachableModels(options, { method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      if (res.headersSent || res.destroyed) return;
      res.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(answer.body));
    } finally { release?.(); }
  };
}
