// #1690: a model call to an address whose certificate the install issued itself: the model gateway's internal entrance, whose certificate comes from the install's own
// certificate authority (infra/lib/model-gateway.ts GatewayTlsCertFn), so no public trust store knows it. The authority comes with the address in the model-access answer,
// over the worker's authenticated callback to the control plane.
//
// Requests to THAT origin are made over TLS that trusts this authority alone: not the public roots beside it, and verification is never off (the name in the certificate is
// checked against the host as always). Every other request goes through the ordinary transport, unchanged. The process's own trust store is never touched.
import { createHash } from "node:crypto";
import { Agent, fetch as undiciFetch } from "undici";

/** Connection pools kept, one per origin and authority; the oldest is closed past this many (an authority changes once a certificate is made again, which is rare). */
const MAX_AGENTS = 4;
const agents = new Map<string, Agent>();

function agentFor(origin: string, caCertificate: string): Agent {
  const key = `${origin}\n${createHash("sha256").update(caCertificate).digest("hex")}`;
  const existing = agents.get(key);
  if (existing !== undefined) return existing;
  // `ca` replaces the default roots for these connections only; rejectUnauthorized stays at its default (true).
  const agent = new Agent({ connect: { ca: caCertificate } });
  agents.set(key, agent);
  for (const [oldest, pool] of agents) {
    if (agents.size <= MAX_AGENTS) break;
    agents.delete(oldest);
    void pool.close().catch(() => undefined);
  }
  return agent;
}

const urlOf = (input: Parameters<typeof fetch>[0]): string => typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/**
 * A fetch that reaches `baseUrl`'s origin trusting only `caCertificate`, and sends everything else through `fallback`. `baseUrl` must be https. A Request object for the pinned
 * origin is sent with its method, headers and body; the model clients send a URL and an init.
 */
export function pinnedOriginFetch(baseUrl: string, caCertificate: string, fallback: typeof fetch): typeof fetch {
  const origin = new URL(baseUrl);
  if (origin.protocol !== "https:") throw new Error("a pinned certificate authority needs an https address");
  const dispatcher = agentFor(origin.origin, caCertificate);
  return async (input, init) => {
    const url = urlOf(input);
    if (new URL(url).origin !== origin.origin) return fallback(input, init);
    const request = typeof input === "string" || input instanceof URL ? undefined : input;
    const sent: Record<string, unknown> = request === undefined ? { ...init } : { method: request.method, headers: request.headers, body: request.body, signal: request.signal, ...(request.body === null ? {} : { duplex: "half" }), ...init };
    // undici's own fetch with its own pool: the global fetch's dispatcher is another copy of undici, so a pool from this package is only ever used with this package's fetch.
    return await undiciFetch(url, { ...sent, dispatcher }) as unknown as Response;
  };
}
