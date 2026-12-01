// AI-STORES V3-4 round 4: the host names of a project's own OpenAI-compatible address and of the company's own Coding AI address, for Code's broker (the egress policy refuses these names
// to every sandbox of the project, in every phase: app code must reach a model only through Rovara's route, where the project's limits and stops are). Names only: never a key, a path or the
// address itself. Signed with the task key like the other service reads (rate-quote.ts): `GET /v1/service/companies/<company>/projects/<project>/endpoint-hosts` -> `{ hosts: [...] }`.
import type { IncomingMessage, ServerResponse } from "node:http";
import { domainToASCII } from "node:url";
import { endpointTarget } from "./endpoint-guard.js";
import { parseEndpointConnect } from "./endpoint-source.js";
import { COMPANY, PROJECT, record, whole } from "./model-gateway-token.js";
import { SERVICE_TOKEN_CLAIMS, SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_TYPE } from "./offered-models.js";
import type { ProductSourceResolution } from "./product-keys.js";
import { serviceCallLimiter } from "./service-call.js";
import type { SignedTokenKind } from "./token.js";

export const ENDPOINT_HOSTS_AUDIENCE = "rovara-model-gateway-endpoint-hosts";
export const ENDPOINT_HOSTS_PATH = /^\/v1\/service\/companies\/(org_[0-9a-z]{20})\/projects\/([a-z][a-z0-9-]{0,62})\/endpoint-hosts$/u;
interface Claims { iss: string; cid: string; aud: typeof ENDPOINT_HOSTS_AUDIENCE; jti: string; iat: number; nbf: number; exp: number }
export const ENDPOINT_HOSTS_TOKEN_KIND: SignedTokenKind<Claims> = {
  typ: SERVICE_TOKEN_TYPE, maxSeconds: SERVICE_TOKEN_SECONDS,
  parse(value) {
    const c = record(value);
    if (c === undefined || Object.keys(c).length !== SERVICE_TOKEN_CLAIMS.length || !SERVICE_TOKEN_CLAIMS.every((k) => Object.hasOwn(c, k)) || c.aud !== ENDPOINT_HOSTS_AUDIENCE || typeof c.iss !== "string" || !c.iss || c.iss.length > 2048 || typeof c.cid !== "string" || !COMPANY.test(c.cid) || typeof c.jti !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(c.jti) || !whole(c.iat) || !whole(c.nbf) || !whole(c.exp)) return undefined;
    return c as unknown as Claims;
  },
};

/** What the key store gives: the project's own endpoint source, the company's Coding AI one, and the sealed connection of either. */
export interface EndpointHostsKeys {
  resolve(iss: string, cid: string, project: string, provider: "endpoint"): Promise<ProductSourceResolution | undefined>;
  learningSource(iss: string, cid: string, provider: "endpoint"): Promise<ProductSourceResolution | undefined>;
  useKey(iss: string, cid: string, resolution: ProductSourceResolution): Promise<string | undefined>;
}
export interface EndpointHostsOptions { verify(token: unknown): Promise<Claims | undefined>; keys: EndpointHostsKeys; now?: () => number }

/** The host names (lower case, no trailing dot, in their ASCII form) of the project's own address and the company's Coding AI address. A source that cannot be read throws: the caller answers unavailable and the broker fails closed. */
export async function endpointHostsOf(keys: EndpointHostsKeys, iss: string, cid: string, project: string): Promise<string[]> {
  const hosts = new Set<string>();
  for (const resolution of [await keys.resolve(iss, cid, project, "endpoint"), await keys.learningSource(iss, cid, "endpoint")]) {
    if (resolution === undefined) continue;
    const text = await keys.useKey(iss, cid, resolution);
    if (text === undefined) continue;
    const connection = parseEndpointConnect(text) ?? parseEndpointConnect(text, { project: false });
    if (connection === undefined) throw new Error("unreadable");
    const target = endpointTarget(connection.baseUrl);
    if (target === undefined) continue;
    const host = domainToASCII(target.hostname.replace(/\.+$/u, "").toLowerCase());
    if (host !== "") hosts.add(host);
  }
  return [...hosts].sort();
}

const refused = { status: 401, body: { error: { type: "unauthorized", message: "the service call is not signed" } } } as const;
export async function answerEndpointHosts(options: EndpointHostsOptions, request: { method: string; url: string; headers: Readonly<Record<string, string | string[] | undefined>> }): Promise<{ status: number; body: unknown }> {
  const target = ENDPOINT_HOSTS_PATH.exec(request.url);
  if (target === null) return { status: 404, body: { error: { type: "not_found" } } };
  if (request.method !== "GET") return { status: 405, body: { error: { type: "not_found" } } };
  const auth = request.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ") || request.headers["x-api-key"] !== undefined) return refused;
  let claims: Claims | undefined;
  try { claims = await options.verify(auth.slice(7)); } catch { return refused; }
  if (claims === undefined || claims.cid !== target[1] || !PROJECT.test(target[2]!)) return refused;
  try { return { status: 200, body: { hosts: await endpointHostsOf(options.keys, claims.iss, claims.cid, target[2]!) } }; } catch { return { status: 503, body: { error: { type: "unavailable" } } }; }
}

export function createEndpointHostsHandler(options: EndpointHostsOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const limiter = serviceCallLimiter(options.now ?? Date.now, 8, 600);
  return async (req, res) => {
    const release = limiter.take();
    try {
      req.resume();
      const answer = release === undefined ? { status: 429, body: { error: { type: "busy" } } } : await answerEndpointHosts(options, { method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      if (res.destroyed || res.headersSent) return;
      res.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(answer.body));
    } finally { release?.(); }
  };
}
