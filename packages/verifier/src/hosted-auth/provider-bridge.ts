import { request as httpsRequest } from "node:https";
import { issuedCredentials } from "./standin-issued.js";
import { realProviderOfHost } from "./provider-origins.js";
import type { BridgeContext, BridgeRoute, ProviderBridge } from "./standin-contract.js";

/**
 * The browser side of a stand-in (lane R3-9). The page runs in Chromium inside the executor, which may reach the app's origin and nothing else. For each NAMED provider origin the bridge answers the
 * request itself from the stand-in (`route.fulfill`), so Chromium never resolves the name or opens a connection to it: no DNS and no certificate authority are needed in the browser, and a hosted
 * name written into the app's code cannot leave. Every other origin is aborted, and when its host is a real hosted service the host is recorded, so the run ends "couldn't check".
 */
export type BridgedOrigin = Readonly<{
  origin: string;
  /** Where the stand-in is, resolved when the request is made (the container's address is only known after it starts; `null` before that, and the request is then aborted: nothing is guessed, and `0.0.0.0` would reach the executor's own loopback). An `https:` target is a stand-in that serves TLS (a fixed provider name): it needs `trust`. */
  target: () => string | null;
  /** For an `https:` target: the run's own authority (the ONLY certificate authority used for it) and the name the stand-in's certificate carries. The connection goes to the target's address, never to a name. */
  trust?: TlsTrust;
}>;
export type TlsTrust = Readonly<{ caPem: string; serverName: string }>;
type BridgeFetchInit = { method: string; headers: Record<string, string>; body?: Buffer; redirect: "manual"; signal: AbortSignal; tls?: TlsTrust };
type BridgeFetchResponse = { status: number; headers: { get(name: string): string | null }; arrayBuffer(): Promise<ArrayBuffer> };
export type ProviderBridgeInput = Readonly<{
  origins: readonly BridgedOrigin[];
  /** Gets every credential the stand-in issued in an answer the browser is given (token, code, cookie value), before the page sees it: the slot registers them as session secrets. */
  onIssued?: (value: string) => void;
  /** Test seam; the executor uses the global fetch. */
  fetchImpl?: (url: string, init: BridgeFetchInit) => Promise<BridgeFetchResponse>;
}>;

const MAX_BODY_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
/** The only request headers passed on to the stand-in: what a provider client library sends. Cookies and everything else the page holds stay in the browser. */
const FORWARDED_REQUEST_HEADERS = ["authorization", "apikey", "content-type", "accept", "x-client-info", "x-supabase-api-version"];
const ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const BLOCKED_HOSTS_CAP = 64;

/**
 * One request to a TLS-mode stand-in. The socket opens to the stand-in's own address (the URL's host, an IP on the run network), and the certificate is checked against the run's authority alone
 * (`ca` replaces the system roots) for the name the leaf carries (`servername`): a certificate from any other authority, or for another name, fails the connection. No redirect is followed, and no
 * more than `MAX_BODY_BYTES` of the body is read.
 */
function fetchOverRunTls(url: string, init: BridgeFetchInit & { tls: TlsTrust }): Promise<BridgeFetchResponse> {
  const target = new URL(url);
  if (target.protocol !== "https:") return Promise.reject(new Error("a TLS stand-in is reached over https only"));
  return new Promise((done, fail) => {
    const request = httpsRequest({ host: target.hostname, port: target.port === "" ? 443 : Number(target.port), path: `${target.pathname}${target.search}`, method: init.method, servername: init.tls.serverName,
      ca: init.tls.caPem, rejectUnauthorized: true, minVersion: "TLSv1.2", agent: false, signal: init.signal, headers: { ...init.headers, host: init.tls.serverName, ...(init.body === undefined ? {} : { "content-length": String(init.body.length) }) } }, (response) => {
      const chunks: Buffer[] = []; let size = 0;
      response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_BODY_BYTES + 1) { request.destroy(new Error("the stand-in's answer is too large")); return; } chunks.push(chunk); });
      response.on("error", fail);
      response.on("end", () => done({ status: response.statusCode ?? 502, headers: { get: (name: string) => { const value = response.headers[name.toLowerCase()]; return Array.isArray(value) ? value[0] ?? null : value ?? null; } }, arrayBuffer: async () => { const body = Buffer.concat(chunks); return body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer; } }));
    });
    request.on("error", fail);
    request.end(init.body);
  });
}

const originOf = (url: string): string | null => { try { const parsed = new URL(url); return parsed.origin === "null" ? null : parsed.origin; } catch { return null; } };

export function createProviderBridge(input: ProviderBridgeInput): ProviderBridge {
  const named = new Map(input.origins.map((item) => [new URL(item.origin).origin, item]));
  const blocked = new Set<string>();
  const doFetch = input.fetchImpl ?? ((url: string, init: BridgeFetchInit) => (init.tls === undefined ? fetch(url, init) : fetchOverRunTls(url, { ...init, tls: init.tls })));

  /** Where a request to the stand-in goes, or null when nothing may be sent. The path and query are appended as TEXT to the stand-in's own origin and the result is checked to still be that origin: a path such as `//elsewhere` cannot change the host. */
  function destinationFor(item: BridgedOrigin, url: URL): { destination: string } | null {
    const target = item.target();
    if (target === null) return null;
    const base = target.replace(/\/$/, "");
    const destination = `${base}${url.pathname}${url.search}`;
    if (originOf(destination) !== originOf(base)) return null;
    // A TLS target is reached only with the run's own authority; one without it (or a trust given for a plain target) is a wiring mistake and nothing is sent.
    return base.startsWith("https:") !== (item.trust !== undefined) ? null : { destination };
  }
  const forwardedHeadersOf = (all: Record<string, string>): Record<string, string> => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(all)) if (FORWARDED_REQUEST_HEADERS.includes(name.toLowerCase())) headers[name.toLowerCase()] = value;
    return headers;
  };

  async function answer(route: BridgeRoute, item: BridgedOrigin, appOrigin: string): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const cors = { "access-control-allow-origin": appOrigin, vary: "origin", "access-control-allow-methods": ALLOWED_METHODS, "access-control-allow-headers": FORWARDED_REQUEST_HEADERS.join(", "), "access-control-max-age": "600" };
    if (request.method() === "OPTIONS") { await route.fulfill({ status: 204, headers: cors, body: Buffer.alloc(0) }); return; }
    const where = destinationFor(item, url);
    if (where === null) { await route.abort("blockedbyclient"); return; }
    const { destination } = where;
    const headers = forwardedHeadersOf(request.headers());
    const body = request.postDataBuffer();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await doFetch(destination, { method: request.method(), headers, ...(body === null ? {} : { body }), redirect: "manual", signal: controller.signal, ...(item.trust === undefined ? {} : { tls: item.trust }) });
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_BODY_BYTES) { await route.abort("failed"); return; }
      if (input.onIssued !== undefined) for (const value of issuedCredentials({ body: bytes.toString("utf8"), setCookie: response.headers.get("set-cookie") ?? undefined, location: response.headers.get("location") ?? undefined })) input.onIssued(value);
      // A redirect (the login answering with `302 <app callback>?code=...`) keeps its `location`; the browser's next request goes through this same route handler, so a target that is neither the app nor a named origin is aborted.
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      await route.fulfill({ status: response.status, headers: { ...cors, "content-type": response.headers.get("content-type") ?? "application/json", ...(location === null ? {} : { location }) }, body: bytes });
    } catch { await route.abort("connectionrefused"); } finally { clearTimeout(timer); }
  }

  return {
    async install(context: BridgeContext, appOrigin: string): Promise<void> {
      const app = new URL(appOrigin).origin;
      await context.route("**/*", async (route) => {
        const url = route.request().url();
        const origin = originOf(url);
        if (origin === app) { await route.continue(); return; }
        const item = origin === null ? undefined : named.get(origin);
        if (item !== undefined) { await answer(route, item, app); return; }
        if (origin !== null) {
          const host = new URL(origin).hostname;
          if (realProviderOfHost(host) !== null && blocked.size < BLOCKED_HOSTS_CAP) blocked.add(host.toLowerCase());
        }
        await route.abort("blockedbyclient");
      });
    },
    blockedProviderHosts: () => [...blocked].sort(),
  };
}
