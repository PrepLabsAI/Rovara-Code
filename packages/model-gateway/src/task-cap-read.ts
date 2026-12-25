// The company's per-task cap, as the gateway holds a task to it (pricing review PR 12, finding F2). A task's limit is derived from its estimate and must never be above the company's own per-task
// maximum, which only the gateway's company-settings read knows (`CompanyBudgetCaps`: the `task` budget plus the company's spend-limit overrides). The broker asks it here so the limit it shows and holds is
// the limit the gateway will enforce, instead of finding out as a refusal.
//
//   GET /v1/service/companies/<companyId>/task-cap/<project>
//     authorization: Bearer <service token>   typ rovara-service+jwt, aud TASK_CAP_READ_AUDIENCE, cid = the company asked about, signed by the install's TASK key (verified exactly as the upkeep-cap
//                                             read's token is)
//   200 exactly {"version":1,"company","project","taskCapMicros": <whole micro-dollars | null>[,"taskDefaultMicros": <whole micro-dollars>]}   null: the company sets no per-task cap; `taskDefaultMicros` (owner decision
//       2026-12-06) is the company's default task limit and is present ONLY when the company set one, so a reader that does not know it still reads every answer of a company without one
//
// Reserved public cohorts additionally require publicFunding: true. Never cache a public decision.
// The cap is the SAME `CapsSource` the agent route reads on every call, asked for the company and project (the task row's own id is never read), so the answer is what the route's next call is held to.
// Caps that do not read (the company has no settings row, or an override item that does not read) are NOT an answer: 503, never `null`. Company isolation, rate limiting and fixed answers are the
// upkeep-cap read's, unchanged: nothing from the request, a token or a store is echoed.
import type { IncomingMessage, ServerResponse } from "node:http";
import { NO_CAP } from "./company-caps.js";
import { validCaps, type CapsSource } from "./caps.js";
import { COMPANY, record, whole } from "./model-gateway-token.js";
import { SERVICE_TOKEN_CLAIMS, SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_TYPE } from "./offered-models.js";
import { serviceCallLimiter } from "./service-call.js";
import { UPKEEP_CAP_READ_PATH } from "./upkeep-cap-read.js";
import { createJwksReader, StaticInstallRegistry, type Install } from "./installs.js";
import { createSignedTokenVerifier } from "./token.js";
import type { SignedTokenKind } from "./token.js";

import { publicCompany, type PublicFunding } from "./public-funding.js";
export const TASK_CAP_READ_AUDIENCE = "rovara-model-gateway-task-cap";
export const TASK_CAP_READ_PATH = /^\/v1\/service\/companies\/(org_[0-9a-z]{20})\/task-cap\/([a-z][a-z0-9-]{0,62})$/u;
export const TASK_CAP_READ_OPEN = 8;
export const TASK_CAP_READ_PER_MINUTE = 600;
/** The caps source wants a task id in the token's own format; the task cap never reads it (it is per company and project). */
const READ_TASK = "task-cap-read";

export interface TaskCapReadClaims { iss: string; aud: typeof TASK_CAP_READ_AUDIENCE; jti: string; iat: number; nbf: number; exp: number; cid: string }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** The service token's claims, exactly (the offered-models token's members, with this route's audience). */
export function parseTaskCapReadClaims(value: unknown): TaskCapReadClaims | undefined {
  const c = record(value);
  if (c === undefined || Object.keys(c).length !== SERVICE_TOKEN_CLAIMS.length || !SERVICE_TOKEN_CLAIMS.every((name) => Object.hasOwn(c, name))) return undefined;
  if (typeof c.iss !== "string" || c.iss.length === 0 || c.iss.length > 2048 || c.aud !== TASK_CAP_READ_AUDIENCE) return undefined;
  if (typeof c.jti !== "string" || !UUID.test(c.jti) || !whole(c.iat) || !whole(c.nbf) || !whole(c.exp)) return undefined;
  if (typeof c.cid !== "string" || !COMPANY.test(c.cid)) return undefined;
  return c as unknown as TaskCapReadClaims;
}
export const TASK_CAP_READ_TOKEN_KIND: SignedTokenKind<TaskCapReadClaims> = { typ: SERVICE_TOKEN_TYPE, parse: parseTaskCapReadClaims, maxSeconds: SERVICE_TOKEN_SECONDS };

export interface TaskCapReadHandlerOptions {
  funding?: PublicFunding | undefined;
  verify: (token: unknown) => Promise<TaskCapReadClaims | undefined>;
  /** The SAME caps source the agent route enforces (process.ts: `caps`). */
  caps: Pick<CapsSource, "capsFor">;
  now?: () => number;
}
export interface TaskCapReadAnswer { publicFunding?: true; version: 1; company: string; project: string; taskCapMicros: number | null; taskDefaultMicros?: number }

const ANSWERS = {
  busy: { status: 429, body: { error: { type: "busy", message: "too many service calls; try again later" } } },
  notFound: { status: 404, body: { error: { type: "not_found", message: "not found" } } },
  notAllowed: { status: 405, body: { error: { type: "not_found", message: "not found" } } },
  refused: { status: 401, body: { error: { type: "unauthorized", message: "the service call is not signed" } } },
  unavailable: { status: 503, body: { error: { type: "unavailable", message: "model access unavailable" } } },
} as const;

/** The answer to one request: status and JSON body. Exported for tests; the server writes it. */
export async function answerTaskCapRead(options: TaskCapReadHandlerOptions, request: { method: string; url: string; headers: Readonly<Record<string, string | string[] | undefined>> }): Promise<{ status: number; body: unknown }> {
  const target = TASK_CAP_READ_PATH.exec(request.url);
  if (target === null) return ANSWERS.notFound;
  if (request.method !== "GET") return ANSWERS.notAllowed;
  const auth = request.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ") || request.headers["x-api-key"] !== undefined) return ANSWERS.refused;
  const claims = await options.verify(auth.slice(7));
  if (claims === undefined || claims.cid !== target[1]) return ANSWERS.refused;
  try {
    const caps = await options.caps.capsFor({ iss: claims.iss, cid: claims.cid, pid: target[2]!, tid: READ_TASK });
    if (!validCaps(caps)) return ANSWERS.unavailable;
    const limited = publicCompany(claims.cid);
    if (limited && await options.funding?.ready(claims.cid, claims.iss) !== true) return ANSWERS.unavailable;
    const answer: TaskCapReadAnswer = { ...(limited ? { publicFunding: true } : {}), version: 1, company: claims.cid, project: target[2]!, taskCapMicros: caps.task >= NO_CAP ? null : caps.task, ...(caps.taskDefault === undefined ? {} : { taskDefaultMicros: caps.taskDefault }) };
    return { status: 200, body: answer };
  } catch { return ANSWERS.unavailable; }
}

/** The HTTP handler the serving process mounts for TASK_CAP_READ_PATH (process.ts). */
export function createTaskCapReadHandler(options: TaskCapReadHandlerOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const limit = serviceCallLimiter(options.now ?? Date.now, TASK_CAP_READ_OPEN, TASK_CAP_READ_PER_MINUTE);
  return async (req, res) => {
    const release = limit.take();
    try {
      req.resume();
      const answer = release === undefined ? ANSWERS.busy : await answerTaskCapRead(options, { method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      if (res.headersSent || res.destroyed) return;
      res.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(answer.body));
    } finally { release?.(); }
  };
}

/** The two reads of a company's per-task and nightly-upkeep caps share one place in the serving process's route list: the path test and the handler that picks between them (kept out of the server's own function). */
export const isCompanyCapReadPath = (url: string): boolean => UPKEEP_CAP_READ_PATH.test(url) || TASK_CAP_READ_PATH.test(url);
export const companyCapReadHandler = (upkeep: (req: IncomingMessage, res: ServerResponse) => Promise<void>, task: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
  (req: IncomingMessage, res: ServerResponse): Promise<void> => (TASK_CAP_READ_PATH.test(req.url ?? "") ? task : upkeep)(req, res);

/** The serving process's task-cap read for its one install: the verifier, the caps, the clock (kept out of the server's own function). */
export function createInstallTaskCapReadHandler(input: { funding?: PublicFunding | undefined; install: Install; fetch: typeof fetch | undefined; caps: Pick<CapsSource, "capsFor">; now: () => number }): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const verify = createSignedTokenVerifier({ registry: new StaticInstallRegistry([input.install]), readJwks: createJwksReader(input.fetch ?? fetch), now: input.now }, TASK_CAP_READ_TOKEN_KIND);
  return createTaskCapReadHandler({ funding: input.funding, verify, caps: input.caps, now: input.now });
}
