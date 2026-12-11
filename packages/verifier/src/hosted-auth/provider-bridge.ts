import { realProviderOfHost } from "./provider-origins.js";
import type { BridgeContext, BridgeRoute, ProviderBridge } from "./standin-contract.js";

/**
 * The browser side of a stand-in (lane R3-9). The page runs in Chromium inside the executor, which may reach the app's origin and nothing else. For each NAMED provider origin the bridge answers the
 * request itself from the stand-in (`route.fulfill`), so Chromium never resolves the name or opens a connection to it: no DNS and no certificate authority are needed in the browser, and a hosted
 * name written into the app's code cannot leave. Every other origin is aborted, and when its host is a real hosted service the host is recorded, so the run ends "couldn't check".
 */
export type BridgedOrigin = Readonly<{ origin: string; /** Where the stand-in is, resolved when the request is made (the container's address is only known after it starts). */ target: () => string }>;
export type ProviderBridgeInput = Readonly<{
  origins: readonly BridgedOrigin[];
  /** Test seam; the executor uses the global fetch. */
  fetchImpl?: (url: string, init: { method: string; headers: Record<string, string>; body?: Buffer; redirect: "manual"; signal: AbortSignal }) => Promise<{ status: number; headers: { get(name: string): string | null }; arrayBuffer(): Promise<ArrayBuffer> }>;
}>;

const MAX_BODY_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
/** The only request headers passed on to the stand-in: what a provider client library sends. Cookies and everything else the page holds stay in the browser. */
const FORWARDED_REQUEST_HEADERS = ["authorization", "apikey", "content-type", "accept", "x-client-info", "x-supabase-api-version"];
const ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const BLOCKED_HOSTS_CAP = 64;

const originOf = (url: string): string | null => { try { const parsed = new URL(url); return parsed.origin === "null" ? null : parsed.origin; } catch { return null; } };

export function createProviderBridge(input: ProviderBridgeInput): ProviderBridge {
  const named = new Map(input.origins.map((item) => [new URL(item.origin).origin, item]));
  const blocked = new Set<string>();
  const doFetch = input.fetchImpl ?? ((url, init) => fetch(url, init));

  async function answer(route: BridgeRoute, item: BridgedOrigin, appOrigin: string): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const cors = { "access-control-allow-origin": appOrigin, vary: "origin", "access-control-allow-methods": ALLOWED_METHODS, "access-control-allow-headers": FORWARDED_REQUEST_HEADERS.join(", "), "access-control-max-age": "600" };
    if (request.method() === "OPTIONS") { await route.fulfill({ status: 204, headers: cors, body: Buffer.alloc(0) }); return; }
    // The path and query are appended as TEXT to the stand-in's own origin and the result is checked to still be that origin: a path such as `//elsewhere` cannot change the host.
    const base = item.target().replace(/\/$/, "");
    const destination = `${base}${url.pathname}${url.search}`;
    if (originOf(destination) !== originOf(base)) { await route.abort("blockedbyclient"); return; }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers())) if (FORWARDED_REQUEST_HEADERS.includes(name.toLowerCase())) headers[name.toLowerCase()] = value;
    const body = request.postDataBuffer();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await doFetch(destination, { method: request.method(), headers, ...(body === null ? {} : { body }), redirect: "manual", signal: controller.signal });
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_BODY_BYTES) { await route.abort("failed"); return; }
      await route.fulfill({ status: response.status, headers: { ...cors, "content-type": response.headers.get("content-type") ?? "application/json" }, body: bytes });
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
