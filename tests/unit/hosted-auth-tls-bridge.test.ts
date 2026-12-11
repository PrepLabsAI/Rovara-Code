import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auth0Provider } from "../../packages/verifier/src/hosted-auth/auth0/auth0-provider.js";
import { createProviderBridge, type BridgedOrigin } from "../../packages/verifier/src/hosted-auth/provider-bridge.js";
import type { BridgeRoute, StandInPlan } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import { parseStandInServerConfig, startStandInServer, type RunningStandIn } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import { prepareStandIn } from "../../packages/verifier/src/hosted-auth/standin-slot.js";
import { mintStandInTls, type StandInTls } from "../../packages/verifier/src/hosted-auth/standin-tls.js";

// Lane OP-HOSTED-AUTH: an app that builds `https://${AUTH0_DOMAIN}` (nextjs-auth0 v4) is served over TLS with the run's own authority, and the BROWSER bridge now reaches that stand-in too, so a
// browser sign-in is checked instead of "couldn't check". Nothing leaves the run: the bridge trusts the run's authority alone, a forged key or authority is refused, a real hosted host is still aborted.

const accounts = [
  { accountId: "a1", roleRef: "admin", email: "rovara-admin-1a2b@example.test", password: "p-admin-4f3c9a7e1b2d" },
  { accountId: "a2", roleRef: "member", email: "rovara-member-3c4d@example.test", password: "p-member-9e8d7c6b5a43" },
];
const V4_ENV = ["AUTH0_DOMAIN", "AUTH0_SECRET", "AUTH0_CLIENT_ID", "AUTH0_CLIENT_SECRET", "APP_BASE_URL"];
const APP = "http://app:4317";
const REDIRECT = `${APP}/auth/callback`;
const NAME = "standin-auth0";

const planOf = (registered: string[] = []): StandInPlan => auth0Provider.plan({ runId: "run-tls", accounts, envNames: V4_ENV, roleClaim: "roles", register: (value) => registered.push(value) });

type Served = { response: { status: number; headers: Record<string, string>; text: string } | "abort" | "continue" };
/** A browser context of the test: a request goes through the bridge's own route handler, and what it fulfilled, aborted or continued is returned. */
function fakeContext() {
  let handler: ((route: BridgeRoute) => void | Promise<void>) | undefined;
  const context = { route: async (_pattern: string, fn: (route: BridgeRoute) => void | Promise<void>) => { handler = fn; } };
  async function request(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Served["response"]> {
    let outcome: Served["response"] = "continue";
    await handler!({
      request: () => ({ url: () => url, method: () => init.method ?? "GET", headers: () => init.headers ?? {}, postDataBuffer: () => (init.body === undefined ? null : Buffer.from(init.body)) }),
      continue: async () => { outcome = "continue"; }, abort: async () => { outcome = "abort"; },
      fulfill: async (response) => { outcome = { status: response.status, headers: { ...response.headers }, text: response.body.toString("utf8") }; },
    } as BridgeRoute);
    return outcome;
  }
  return { context, request };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

/** The stand-in of a plan, started over TLS on loopback exactly as the container does: the leaf and key come from files, and the plan's config names the TLS paths (the slot rewrites them the same way). */
async function startTlsStandIn(plan: StandInPlan, tls: StandInTls = mintStandInTls({ hostnames: plan.fixedHostnames })): Promise<{ running: RunningStandIn; tls: StandInTls; ledger: { method: string; path: string; status: number }[] }> {
  const dir = mkdtempSync(join(tmpdir(), "tls-bridge-"));
  writeFileSync(join(dir, "leaf.pem"), tls.leafCertificatePem); writeFileSync(join(dir, "leaf.key"), tls.leafKeyPem);
  const config = parseStandInServerConfig(JSON.stringify({ ...plan.serverConfig, tls: { certFile: join(dir, "leaf.pem"), keyFile: join(dir, "leaf.key") } }));
  const ledger: { method: string; path: string; status: number }[] = [];
  const running = await startStandInServer(config, { host: "127.0.0.1", port: 0, record: (line) => ledger.push(line) });
  closers.push(() => running.close());
  return { running, tls, ledger };
}
const bridgeOver = (origin: string, target: () => string, trust: BridgedOrigin["trust"]) => createProviderBridge({ origins: [{ origin, target, ...(trust === undefined ? {} : { trust }) }] });

describe("the browser bridge reaches a TLS-mode stand-in", () => {
  it("plans the browser origin for an app that builds https://AUTH0_DOMAIN, so the bridge has a name to answer", () => {
    const plan = planOf();
    expect(plan.fixedHostnames).toEqual([NAME]);
    expect(plan.publicOrigin).toBe(`https://${NAME}`);
    expect(plan.bridgeOrigins).toEqual([`https://${NAME}`]);
    expect(plan.runEnv.AUTH0_DOMAIN).toBe(NAME);
  });

  it("answers the discovery document and the key set over https, with the run's authority as the only trust", async () => {
    const plan = planOf();
    const { running, tls } = await startTlsStandIn(plan);
    const bridge = bridgeOver(plan.publicOrigin, () => `https://127.0.0.1:${running.port}`, { caPem: tls.caCertificatePem, serverName: NAME });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    const discovery = await request(`https://${NAME}/.well-known/openid-configuration`);
    if (typeof discovery !== "object") throw new Error(`not served: ${discovery}`);
    expect(discovery.status).toBe(200);
    expect(JSON.parse(discovery.text)).toMatchObject({ issuer: `https://${NAME}/`, jwks_uri: `https://${NAME}/.well-known/jwks.json` });
    const jwks = await request(`https://${NAME}/.well-known/jwks.json`);
    if (typeof jwks !== "object") throw new Error("not served");
    expect(JSON.parse(jwks.text).keys).toHaveLength(1);
    expect(bridge.blockedProviderHosts()).toEqual([]);
  });

  it("signs a browser in through the bridge: login page, form post, and the redirect back to the app with a code the server then exchanges over TLS", async () => {
    const plan = planOf();
    const config = parseStandInServerConfig(JSON.stringify(plan.serverConfig));
    if (config.provider !== "auth0") throw new Error("not auth0");
    const { running, tls, ledger } = await startTlsStandIn(plan);
    const bridge = bridgeOver(plan.publicOrigin, () => `https://127.0.0.1:${running.port}`, { caPem: tls.caCertificatePem, serverName: NAME });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({ response_type: "code", client_id: config.auth0.clientId, redirect_uri: REDIRECT, scope: "openid profile email", state: "st-9", nonce: "n-9", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
    const page = await request(`https://${NAME}/authorize?${query}`);
    if (typeof page !== "object") throw new Error("login page not served");
    expect(page.status).toBe(200);
    expect(page.text).toContain("Sign in");
    const hidden = Object.fromEntries([...page.text.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((match) => [match[1]!, match[2]!.replace(/&#(\d+);/g, (_all, char: string) => String.fromCharCode(Number(char)))]));
    const login = await request(`https://${NAME}/authorize/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...hidden, email: accounts[0]!.email, password: accounts[0]!.password }).toString() });
    if (typeof login !== "object") throw new Error("login not served");
    expect(login.status).toBe(302);
    expect(login.headers.location!.startsWith(`${REDIRECT}?code=`)).toBe(true);
    expect(new URL(login.headers.location!).searchParams.get("state")).toBe("st-9");
    // The browser's next request is the app's own callback: it is the app's origin, so the bridge lets it through, as it does for every request to the app.
    expect(await request(login.headers.location!)).toBe("continue");
    // The app's server then exchanges the code, over TLS with the authority mounted into the app (NODE_EXTRA_CA_CERTS).
    const code = new URL(login.headers.location!).searchParams.get("code")!;
    const body = new URLSearchParams({ grant_type: "authorization_code", client_id: config.auth0.clientId, client_secret: config.auth0.clientSecret, code, redirect_uri: REDIRECT, code_verifier: verifier }).toString();
    const exchanged = await new Promise<{ status: number; text: string }>((done, fail) => {
      const call = httpsRequest({ host: "127.0.0.1", port: running.port, servername: NAME, ca: tls.caCertificatePem, path: "/oauth/token", method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) } }, (response) => {
        const chunks: Buffer[] = []; response.on("data", (chunk: Buffer) => chunks.push(chunk)); response.on("end", () => done({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      });
      call.on("error", fail); call.end(body);
    });
    expect(exchanged.status).toBe(200);
    expect(JSON.parse(exchanged.text)).toMatchObject({ token_type: "Bearer" });
    expect(ledger.map((row) => `${row.method} ${row.path} ${row.status}`)).toEqual(expect.arrayContaining(["GET /authorize 200", "POST /authorize/login 302", "POST /oauth/token 200"]));
    expect(bridge.blockedProviderHosts()).toEqual([]);
  });

  it("refuses a stand-in whose certificate is from another authority (a forged one), and sends nothing the page could use", async () => {
    const plan = planOf();
    const forged = mintStandInTls({ hostnames: [NAME] });
    const run = mintStandInTls({ hostnames: [NAME] });
    const { running } = await startTlsStandIn(plan, forged);
    const bridge = bridgeOver(plan.publicOrigin, () => `https://127.0.0.1:${running.port}`, { caPem: run.caCertificatePem, serverName: NAME });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    expect(await request(`https://${NAME}/.well-known/openid-configuration`)).toBe("abort");
  });

  it("refuses a certificate for another name, even from the run's own authority", async () => {
    const plan = planOf();
    const other = mintStandInTls({ hostnames: ["somewhere-else.example.test"] });
    const { running } = await startTlsStandIn(plan, other);
    const bridge = bridgeOver(plan.publicOrigin, () => `https://127.0.0.1:${running.port}`, { caPem: other.caCertificatePem, serverName: NAME });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    expect(await request(`https://${NAME}/.well-known/openid-configuration`)).toBe("abort");
  });

  it("does not use the system's authorities: an https target with no run authority is never contacted", async () => {
    const plan = planOf();
    const { running } = await startTlsStandIn(plan);
    let called = false;
    const bridge = createProviderBridge({ origins: [{ origin: plan.publicOrigin, target: () => `https://127.0.0.1:${running.port}` }], fetchImpl: async () => { called = true; throw new Error("must not be called"); } });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    expect(await request(`https://${NAME}/.well-known/openid-configuration`)).toBe("abort");
    expect(called).toBe(false);
    // The reverse mistake (an authority given for a plain-http target) sends nothing either.
    const plain = createProviderBridge({ origins: [{ origin: plan.publicOrigin, target: () => "http://127.0.0.1:9", trust: { caPem: "x", serverName: NAME } }], fetchImpl: async () => { called = true; throw new Error("must not be called"); } });
    const second = fakeContext();
    await plain.install(second.context, APP);
    expect(await second.request(`https://${NAME}/x`)).toBe("abort");
    expect(called).toBe(false);
  });

  it("still blocks and records a real hosted tenant, and the redirect it answers is not followed outside the run", async () => {
    const plan = planOf();
    const { running, tls } = await startTlsStandIn(plan);
    const bridge = bridgeOver(plan.publicOrigin, () => `https://127.0.0.1:${running.port}`, { caPem: tls.caCertificatePem, serverName: NAME });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    expect(await request("https://acme.us.auth0.com/authorize?client_id=x")).toBe("abort");
    expect(await request("https://example.com/")).toBe("abort");
    expect(bridge.blockedProviderHosts()).toEqual(["acme.us.auth0.com"]);
    // A redirect the stand-in refuses to make (a real hosted address as the return address) never produces a location.
    const config = parseStandInServerConfig(JSON.stringify(plan.serverConfig));
    if (config.provider !== "auth0") throw new Error("not auth0");
    const refused = await request(`https://${NAME}/authorize?${new URLSearchParams({ response_type: "code", client_id: config.auth0.clientId, redirect_uri: "https://acme.us.auth0.com/callback", scope: "openid", state: "s" })}`);
    if (typeof refused !== "object") throw new Error("not served");
    expect(refused.status).toBe(400);
    expect(refused.headers.location).toBeUndefined();
  });
});

describe("the slot wires the bridge to the TLS stand-in", () => {
  function fakeDocker(runDir: string) {
    return { async run(args: string[]) {
      if (args[0] === "run") { writeFileSync(join(runDir, "standin", "out", "auth0.ready"), "ready\n"); return { code: 0, stdout: "id\n", stderr: "" }; }
      if (args[0] === "inspect" && args[2] === "{{.State.Status}}") return { code: 0, stdout: "running\n", stderr: "" };
      if (args[0] === "inspect") return { code: 0, stdout: "running 172.30.0.9\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    } };
  }

  it("speaks https to the container's address on 443 and trusts the run's authority and no other, for the name the leaf carries", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "tls-slot-"));
    const seen: { url: string; caPem: string | undefined; serverName: string | undefined }[] = [];
    const registered: string[] = [];
    const prepared = await prepareStandIn({ provider: auth0Provider, planInput: { runId: "run-tls", accounts, envNames: V4_ENV, roleClaim: "roles" }, docker: fakeDocker(runDir), runDir, executorImage: "img", network: "rvi-run-tls",
      labelArgs: [], register: (value) => registered.push(value), readyTimeoutMs: 200, sleep: async () => undefined,
      bridgeFetch: async (url, init) => { seen.push({ url, caPem: init.tls?.caPem, serverName: init.tls?.serverName }); return { status: 200, headers: { get: () => "application/json" }, arrayBuffer: async () => new TextEncoder().encode("{}").buffer as ArrayBuffer }; } });
    if (!prepared.ok) throw new Error("not prepared");
    const standIn = prepared.standIn;
    expect(await standIn.start(new AbortController().signal)).toEqual({ ip: "172.30.0.9" });
    const caMount = standIn.appDockerArgs().find((arg) => arg.endsWith(":/etc/rovara/standin-ca.pem:ro"))!;
    const caPem = readFileSync(caMount.replace(/:\/etc\/rovara\/standin-ca\.pem:ro$/, ""), "utf8");
    const { context, request } = fakeContext();
    await standIn.browserBridge.install(context, APP);
    const served = await request(`https://${NAME}/.well-known/openid-configuration`);
    if (typeof served !== "object") throw new Error("not served");
    expect(seen).toEqual([{ url: `https://172.30.0.9:443/.well-known/openid-configuration`, caPem, serverName: NAME }]);
    expect(caPem).toContain("BEGIN CERTIFICATE");
    expect(caPem).not.toContain("PRIVATE KEY");
    expect(await request("https://acme.us.auth0.com/authorize")).toBe("abort");
    expect(standIn.observations().providerContact).toEqual(["acme.us.auth0.com"]);
    expect(seen).toHaveLength(1);
  });

  it("keeps plain http for a stand-in that has no fixed name", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "tls-slot-"));
    const seen: { url: string; hasTls: boolean }[] = [];
    const prepared = await prepareStandIn({ provider: auth0Provider, planInput: { runId: "run-plain", accounts, envNames: ["AUTH0_ISSUER_BASE_URL", "AUTH0_SECRET", "AUTH0_CLIENT_ID", "AUTH0_CLIENT_SECRET"], roleClaim: "roles" }, docker: fakeDocker(runDir), runDir, executorImage: "img",
      network: "rvi-run-plain", labelArgs: [], register: () => undefined, readyTimeoutMs: 200, sleep: async () => undefined,
      bridgeFetch: async (url, init) => { seen.push({ url, hasTls: init.tls !== undefined }); return { status: 200, headers: { get: () => "application/json" }, arrayBuffer: async () => new TextEncoder().encode("{}").buffer as ArrayBuffer }; } });
    if (!prepared.ok) throw new Error("not prepared");
    await prepared.standIn.start(new AbortController().signal);
    const { context, request } = fakeContext();
    await prepared.standIn.browserBridge.install(context, APP);
    await request("http://standin-auth0:8080/.well-known/openid-configuration");
    expect(seen).toEqual([{ url: "http://172.30.0.9:8080/.well-known/openid-configuration", hasTls: false }]);
  });
});
