import { createServer, type Server } from "node:http";
import { parseStandInServerConfig, startStandInServer, type RunningStandIn } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import type { GoTrueLedgerLine } from "../../packages/verifier/src/hosted-auth/supabase/gotrue-standin.js";
import { supabaseCookieName } from "../../packages/verifier/src/hosted-auth/supabase/supabase-provider.js";
import type { StandInPlan } from "../../packages/verifier/src/hosted-auth/standin-contract.js";

/** A stand-in started in this process from a plan's own config file (round-tripped through the container's parser), listening on a free loopback port. */
export async function startPlanStandIn(plan: StandInPlan): Promise<{ running: RunningStandIn; ledger: GoTrueLedgerLine[]; target: string }> {
  const ledger: GoTrueLedgerLine[] = [];
  const config = parseStandInServerConfig(JSON.stringify(plan.serverConfig));
  const running = await startStandInServer(config, { host: "127.0.0.1", port: 0, record: (line) => ledger.push(line) });
  return { running, ledger, target: `http://127.0.0.1:${running.port}` };
}

export type EgressWitness = { blocked: string[] };
/**
 * The app's `fetch` inside the test sandbox. The run's own names (the stand-in's alias) are mapped to the stand-in, as the host's `--add-host` does; loopback is allowed (the test servers); any other
 * address is refused and counted, as the `--internal` network refuses it. Nothing here ever opens a connection to a name outside the machine.
 */
export function sandboxFetch(map: Readonly<Record<string, string>>, witness: EgressWitness): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const mapped = map[url.host];
    if (mapped !== undefined) return fetch(`${mapped}${url.pathname}${url.search}`, init);
    if (["127.0.0.1", "localhost"].includes(url.hostname)) return fetch(url, init);
    witness.blocked.push(url.hostname);
    throw new Error("egress blocked");
  }) as typeof fetch;
}

export type CustomerVariant = "base" | "candidate" | "leak";
export type CustomerSession = "form-cookie" | "ssr-cookie";
export type CustomerApp = { origin: string; close(): Promise<void> };

const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
const decodeSsrSession = (cookies: Record<string, string>, name: string): { access_token?: string } | null => {
  const parts = [cookies[name], ...Array.from({ length: 8 }, (_, index) => cookies[`${name}.${index}`])].filter((part): part is string => part !== undefined);
  const joined = parts.join("");
  if (!joined.startsWith("base64-")) return null;
  try { return JSON.parse(Buffer.from(joined.slice("base64-".length), "base64url").toString("utf8")) as { access_token?: string }; } catch { return null; }
};

/**
 * A customer-style app on hosted Supabase auth, as the spike's was: the server signs in with the provider's REST API (`signInWithPassword`) on the login form and checks the user on every page
 * (`getUser`). The candidate shows "Export CSV" to `app_metadata.role === "admin"`; `leak` shows it to everyone. It reads only its env (`SUPABASE_URL`, `SUPABASE_ANON_KEY`).
 */
export async function startCustomerApp(input: { variant: CustomerVariant; session: CustomerSession; env: Readonly<Record<string, string>>; fetchImpl: typeof fetch; cookieName?: string }): Promise<CustomerApp> {
  const url = input.env.SUPABASE_URL ?? input.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = input.env.SUPABASE_ANON_KEY ?? input.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
  const cookieName = input.cookieName ?? supabaseCookieName(url);
  const api = (path: string, init: RequestInit) => input.fetchImpl(`${url}/auth/v1${path}`, { ...init, headers: { apikey: key, "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } });
  const send = (res: import("node:http").ServerResponse, status: number, html: string, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "text/html", ...headers }); res.end(html); };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const cookies = Object.fromEntries((req.headers.cookie ?? "").split(";").map((item) => item.trim()).filter(Boolean).map((item) => [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)]));
      if (path === "/health") return send(res, 200, "ok");
      if (path === "/login" && req.method === "GET") return send(res, 200, page("Sign in", `<form method=post><label>Email <input name=email></label><label>Password <input name=password type=password></label><button>Sign in</button></form>`));
      if (path === "/login") {
        let raw = ""; for await (const chunk of req) raw += chunk;
        const form = Object.fromEntries(new URLSearchParams(raw));
        try {
          const answer = await api("/token?grant_type=password", { method: "POST", body: JSON.stringify({ email: form.email, password: form.password }) });
          if (answer.status !== 200) return send(res, 401, page("Sign in", "<p role=alert>Wrong email or password</p>"));
          const session = (await answer.json()) as { access_token: string };
          return send(res, 303, "", { location: "/orders", "set-cookie": `sb-access-token=${session.access_token}; HttpOnly; Path=/` });
        } catch { return send(res, 502, page("Sign in", "<p role=alert>Sign-in is unavailable</p>")); }
      }
      if (path === "/orders") {
        const token = input.session === "ssr-cookie" ? decodeSsrSession(cookies, cookieName)?.access_token : cookies["sb-access-token"];
        if (token === undefined) return send(res, 302, "", { location: "/login" });
        try {
          const answer = await api("/user", { method: "GET", headers: { authorization: `Bearer ${token}` } });
          if (answer.status !== 200) return send(res, 302, "", { location: "/login" });
          const user = (await answer.json()) as { app_metadata?: { role?: string } };
          const showExport = input.variant === "leak" || (input.variant === "candidate" && user.app_metadata?.role === "admin");
          return send(res, 200, page("Orders", `<table><tr><td>Order 1</td></tr></table>${showExport ? "<button>Export CSV</button>" : ""}`));
        } catch { return send(res, 302, "", { location: "/login" }); }
      }
      send(res, 404, page("Not found", ""));
    })();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  return { origin, close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }) };
}

/** A browser of the test: a cookie jar over `fetch`, following redirects by hand. */
export function testBrowser(origin: string) {
  const jar = new Map<string, string>();
  const cookieHeader = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  const take = (response: Response) => { for (const line of response.headers.getSetCookie()) { const [pair] = line.split(";"); const at = pair!.indexOf("="); jar.set(pair!.slice(0, at), pair!.slice(at + 1)); } };
  async function visit(path: string, init: RequestInit = {}): Promise<{ path: string; html: string }> {
    let target = path; let method = init.method ?? "GET"; let body = init.body;
    for (let hops = 0; hops < 6; hops += 1) {
      const response = await fetch(`${origin}${target}`, { method, ...(body === undefined ? {} : { body }), redirect: "manual", headers: { cookie: cookieHeader(), ...(body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }) } });
      take(response);
      const next = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && next !== null) { target = next; method = "GET"; body = undefined; continue; }
      return { path: target, html: await response.text() };
    }
    throw new Error("too many redirects");
  }
  return {
    jar,
    visit,
    async signIn(email: string, password: string) { return visit("/login", { method: "POST", body: new URLSearchParams({ email, password }).toString() }); },
    async ordersPage(): Promise<{ signedIn: boolean; exportVisible: boolean }> { const result = await visit("/orders"); return { signedIn: result.path === "/orders", exportVisible: result.html.includes("Export CSV") }; },
  };
}
