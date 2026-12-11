import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAuth0IssuerHandler } from "../../packages/verifier/src/hosted-auth/auth0/auth0-issuer-standin.js";
import { auth0Provider } from "../../packages/verifier/src/hosted-auth/auth0/auth0-provider.js";
import { createProviderBridge, type BridgedOrigin } from "../../packages/verifier/src/hosted-auth/provider-bridge.js";
import { signedInProofWords } from "../../packages/verifier/src/host/signed-in-hosted-auth.js";
import { signedInVerdict, type BridgeRoute, type StandInPlan } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import { issuedCredentials } from "../../packages/verifier/src/hosted-auth/standin-issued.js";
import { parseStandInServerConfig, startStandInServer, type RunningStandIn } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import { checkStandInEnvironment, prepareStandIn } from "../../packages/verifier/src/hosted-auth/standin-slot.js";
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
    });
    return outcome;
  }
  return { context, request };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

/** The stand-in of a plan, started over TLS on loopback exactly as the container does: the leaf and key come from files, and the plan's config names the TLS paths (the slot rewrites them the same way). */
async function startTlsStandIn(plan: StandInPlan, tls: StandInTls = mintStandInTls({ hostnames: plan.fixedHostnames }), issued?: (value: string) => void): Promise<{ running: RunningStandIn; tls: StandInTls; ledger: { method: string; path: string; status: number }[] }> {
  const dir = mkdtempSync(join(tmpdir(), "tls-bridge-"));
  writeFileSync(join(dir, "leaf.pem"), tls.leafCertificatePem); writeFileSync(join(dir, "leaf.key"), tls.leafKeyPem);
  const config = parseStandInServerConfig(JSON.stringify({ ...plan.serverConfig, tls: { certFile: join(dir, "leaf.pem"), keyFile: join(dir, "leaf.key") } }));
  const ledger: { method: string; path: string; status: number }[] = [];
  const running = await startStandInServer(config, { host: "127.0.0.1", port: 0, record: (line) => ledger.push(line), ...(issued === undefined ? {} : { issued }) });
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
    expect((JSON.parse(jwks.text) as { keys: unknown[] }).keys).toHaveLength(1);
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
    const page = await request(`https://${NAME}/authorize?${query.toString()}`);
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
    const refused = await request(`https://${NAME}/authorize?${new URLSearchParams({ response_type: "code", client_id: config.auth0.clientId, redirect_uri: "https://acme.us.auth0.com/callback", scope: "openid", state: "s" }).toString()}`);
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
      bridgeFetch: async (url, init) => { seen.push({ url, caPem: init.tls?.caPem, serverName: init.tls?.serverName }); return { status: 200, headers: { get: () => "application/json" }, arrayBuffer: async () => new TextEncoder().encode("{}").buffer }; } });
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
      bridgeFetch: async (url, init) => { seen.push({ url, hasTls: init.tls !== undefined }); return { status: 200, headers: { get: () => "application/json" }, arrayBuffer: async () => new TextEncoder().encode("{}").buffer }; } });
    if (!prepared.ok) throw new Error("not prepared");
    await prepared.standIn.start(new AbortController().signal);
    const { context, request } = fakeContext();
    await prepared.standIn.browserBridge.install(context, APP);
    await request("http://standin-auth0:8080/.well-known/openid-configuration");
    expect(seen).toEqual([{ url: "http://172.30.0.9:8080/.well-known/openid-configuration", hasTls: false }]);
  });
});

describe("the slot's hygiene and the credentials a stand-in issues", () => {
  const prepare = async (extra: Partial<Parameters<typeof prepareStandIn>[0]> = {}, dockerOverride?: { run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> }) => {
    const runDir = mkdtempSync(join(tmpdir(), "slot-hygiene-"));
    const registered: string[] = [];
    const docker = dockerOverride ?? { async run(args: string[]) {
      if (args[0] === "run") { writeFileSync(join(runDir, "standin", "out", "auth0.ready"), "ready\n"); return { code: 0, stdout: "id\n", stderr: "" }; }
      if (args[0] === "inspect" && args[2] === "{{.State.Status}}") return { code: 0, stdout: "running\n", stderr: "" };
      if (args[0] === "inspect") return { code: 0, stdout: "running 172.30.0.9\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    } };
    const prepared = await prepareStandIn({ provider: auth0Provider, planInput: { runId: "run-h", accounts, envNames: V4_ENV, roleClaim: "roles" }, docker, runDir, executorImage: "img", network: "rvi-run-h", labelArgs: [],
      register: (value) => registered.push(value), readyTimeoutMs: 200, sleep: async () => undefined, ...extra });
    if (!prepared.ok) throw new Error("not prepared");
    return { standIn: prepared.standIn, runDir, registered };
  };

  it("aborts a bridged request before the container has an address, and never sends it to 0.0.0.0", async () => {
    const seen: string[] = [];
    const { standIn } = await prepare({ bridgeFetch: async (url) => { seen.push(url); throw new Error("must not be called"); } });
    const { context, request } = fakeContext();
    await standIn.browserBridge.install(context, APP);
    expect(await request(`https://${NAME}/.well-known/openid-configuration`)).toBe("abort");
    expect(seen).toEqual([]);
  });

  it("deletes the config file (the run's secrets) when the container never started, and when it failed to start", async () => {
    const never = await prepare();
    const config = join(never.runDir, "standin", "config.json");
    expect(existsSync(config)).toBe(true);
    expect((await never.standIn.stop(new AbortController().signal)).ok).toBe(false);
    expect(existsSync(join(never.runDir, "standin"))).toBe(false);

    const failed = await prepare({}, { async run(args: string[]) { return args[0] === "run" ? { code: 125, stdout: "", stderr: "no" } : { code: 0, stdout: "", stderr: "" }; } });
    expect(await failed.standIn.start(new AbortController().signal)).toEqual({ refused: "stand-in-failed" });
    expect(existsSync(join(failed.runDir, "standin", "config.json"))).toBe(false);
    await failed.standIn.stop(new AbortController().signal);
    expect(existsSync(join(failed.runDir, "standin"))).toBe(false);
  });

  it("exports the environment check the runner calls on the recipe's merged environment", async () => {
    expect(checkStandInEnvironment({ AUTH0_DOMAIN: "https://acme.us.auth0.com" })).toBe("real-provider-address");
    expect(checkStandInEnvironment({ AUTH0_DOMAIN: NAME, DATABASE_URL: "postgres://db.internal/app" })).toBeNull();
    const { standIn } = await prepare();
    expect(standIn.checkEnvironment({ NEXT_PUBLIC_SUPABASE_URL: "https://abcdefghijklmnop.supabase.co" })).toBe("real-provider-address");
  });

  it("reads tokens, codes and cookie values out of an answer, and not the ordinary fields", () => {
    const jwt = `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from('{"sub":"auth0|1","role":"admin"}').toString("base64url")}.${randomBytes(32).toString("base64url")}`;
    const found = issuedCredentials({ body: JSON.stringify({ access_token: "access-token-value-1", id_token: jwt, refreshToken: "refresh-value-0001", expires_in: 86400, email: "someone@example.test", token_type: "Bearer", user: { id: "user-0001", session: { access_token: "nested-access-token" } } }),
      setCookie: ["sb-session=cookie-value-1234; Path=/; HttpOnly"], location: "http://app:4317/auth/callback?code=code-value-abcdef&state=st-1" });
    expect(found).toEqual(expect.arrayContaining(["access-token-value-1", jwt, "refresh-value-0001", "nested-access-token", "cookie-value-1234", "code-value-abcdef"]));
    expect(found).toEqual(expect.arrayContaining([jwt.split(".")[2]!]));
    expect(found).not.toContain("someone@example.test");
    expect(found).not.toContain("Bearer");
    expect(found).not.toContain("st-1");
    expect(issuedCredentials({ body: "<html>not json</html>" })).toEqual([]);
  });

  it("registers what the browser is given: the code in a redirect and the tokens in an answer, before the page sees them", async () => {
    const plan = planOf();
    const config = parseStandInServerConfig(JSON.stringify(plan.serverConfig));
    if (config.provider !== "auth0") throw new Error("not auth0");
    const { running, tls } = await startTlsStandIn(plan);
    const registered: string[] = [];
    const bridge = createProviderBridge({ origins: [{ origin: plan.publicOrigin, target: () => `https://127.0.0.1:${running.port}`, trust: { caPem: tls.caCertificatePem, serverName: NAME } }], onIssued: (value) => registered.push(value) });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    const query = new URLSearchParams({ response_type: "code", client_id: config.auth0.clientId, redirect_uri: REDIRECT, scope: "openid", state: "s-1", nonce: "n-1" });
    const page = await request(`https://${NAME}/authorize?${query.toString()}`);
    if (typeof page !== "object") throw new Error("not served");
    const hidden = Object.fromEntries([...page.text.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((match) => [match[1]!, match[2]!.replace(/&#(\d+);/g, (_all, char: string) => String.fromCharCode(Number(char)))]));
    const login = await request(`https://${NAME}/authorize/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...hidden, email: accounts[0]!.email, password: accounts[0]!.password }).toString() });
    if (typeof login !== "object") throw new Error("not served");
    const code = new URL(login.headers.location!).searchParams.get("code")!;
    expect(registered).toContain(code);
  });

  it("reads a credential out of an HTML form's inputs, a form-encoded body, and a redirect's query and fragment, and never the state", () => {
    const jwt = `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from('{"sub":"auth0|1"}').toString("base64url")}.${randomBytes(32).toString("base64url")}`;
    const form = `<!doctype html><html><body onload="document.forms[0].submit()"><form method="post" action="http://app:4317/auth/callback?session_hint=hint-value-abcdef"><input type="hidden" name="code" value="code-form-abcdef"><input type="hidden" name="state" value="state-value-123456"><input type='hidden' value='tok&amp;en-with-amp-01' name='id_token'><input name=access_token value=unquoted-access-01><input type="hidden" name="note" value="plain-visible-text"></form></body></html>`;
    const fromForm = issuedCredentials({ body: form });
    expect(fromForm).toEqual(expect.arrayContaining(["code-form-abcdef", "tok&en-with-amp-01", "unquoted-access-01", "hint-value-abcdef"]));
    expect(fromForm).not.toContain("state-value-123456");
    expect(fromForm).not.toContain("plain-visible-text");
    const encoded = issuedCredentials({ body: `code=code-encoded-abcdef&state=state-encoded-1234&id_token=${encodeURIComponent(jwt)}&refresh_token=refresh-encoded-01&expires_in=86400` });
    expect(encoded).toEqual(expect.arrayContaining(["code-encoded-abcdef", jwt, jwt.split(".")[2]!, "refresh-encoded-01"]));
    expect(encoded).not.toContain("state-encoded-1234");
    const query = issuedCredentials({ location: "http://app:4317/auth/callback?code=code-query-abcdef&state=state-query-1234" });
    expect(query).toEqual(["code-query-abcdef"]);
    const fragment = issuedCredentials({ location: "http://app:4317/cb#access_token=fragment-access-01&id_token=fragment-id-token-01&state=state-fragment-1234&token_type=bearer" });
    expect(fragment).toEqual(expect.arrayContaining(["fragment-access-01", "fragment-id-token-01"]));
    expect(fragment).not.toContain("state-fragment-1234");
    expect(issuedCredentials({ body: "state=state-only-value-1234&email=someone%40example.test" })).toEqual([]);
  });

  it("registers a form_post sign-in's code: the stand-in notes it as it is made, the container file and the bridge both get it, and the state is never kept", async () => {
    const plan = planOf();
    const config = parseStandInServerConfig(JSON.stringify(plan.serverConfig));
    if (config.provider !== "auth0") throw new Error("not auth0");
    const login = (port: number, fields: Record<string, string>) => fetch(`http://127.0.0.1:${port}/authorize/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ response_type: "code", client_id: config.auth0.clientId, redirect_uri: REDIRECT, scope: "openid", response_mode: "form_post", state: "state-post-abcdef1234", nonce: "n-3", email: accounts[0]!.email, password: accounts[0]!.password, ...fields }).toString() });
    const codeOf = (html: string): string => /<input type="hidden" name="code" value="([^"]+)">/.exec(html)![1]!;

    // 1. The issuer notes the code itself, with no help from the server's answer reader: only the handler is served.
    const direct: string[] = [];
    const handler = createAuth0IssuerHandler({ ...config.auth0, issued: (value) => direct.push(value) });
    const server = createServer((request, response) => { void handler(request, response); });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    closers.push(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }));
    const port = (server.address() as { port: number }).port;
    const answer = await login(port, {});
    expect(answer.status).toBe(200);
    const html = await answer.text();
    expect(html).toContain('name="code"');
    const code = codeOf(html);
    expect(direct).toContain(code);
    expect(direct).not.toContain("state-post-abcdef1234");
    const exchanged = await fetch(`http://127.0.0.1:${port}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: config.auth0.clientId, client_secret: config.auth0.clientSecret, code, redirect_uri: REDIRECT }).toString() });
    const tokens = await exchanged.json() as { access_token: string; id_token: string };
    expect(direct).toEqual(expect.arrayContaining([tokens.access_token, tokens.id_token, tokens.id_token.split(".")[2]!]));

    // 2. The container's `<provider>.issued` file and the host bridge's register: both get the code from a form_post answer.
    const lines: string[] = []; const registered: string[] = [];
    const { running, tls } = await startTlsStandIn(plan, undefined, (value) => lines.push(value));
    const bridge = createProviderBridge({ origins: [{ origin: plan.publicOrigin, target: () => `https://127.0.0.1:${running.port}`, trust: { caPem: tls.caCertificatePem, serverName: NAME } }], onIssued: (value) => registered.push(value) });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    const posted = await request(`https://${NAME}/authorize/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ response_type: "code", client_id: config.auth0.clientId, redirect_uri: REDIRECT, scope: "openid", response_mode: "form_post", state: "state-post-abcdef1234", nonce: "n-4", email: accounts[0]!.email, password: accounts[0]!.password }).toString() });
    if (typeof posted !== "object") throw new Error("not served");
    expect(posted.status).toBe(200);
    const postedCode = codeOf(posted.text);
    expect(lines).toContain(postedCode);
    expect(registered).toContain(postedCode);
    expect(lines).not.toContain("state-post-abcdef1234");
    expect(registered).not.toContain("state-post-abcdef1234");
  });

  it("registers what the container issues to the app's server, from its own file, in the slot", async () => {
    const plan = planOf();
    const config = parseStandInServerConfig(JSON.stringify(plan.serverConfig));
    if (config.provider !== "auth0") throw new Error("not auth0");
    const tls = mintStandInTls({ hostnames: plan.fixedHostnames });
    const dir = mkdtempSync(join(tmpdir(), "issued-"));
    writeFileSync(join(dir, "leaf.pem"), tls.leafCertificatePem); writeFileSync(join(dir, "leaf.key"), tls.leafKeyPem);
    const tlsConfig = parseStandInServerConfig(JSON.stringify({ ...plan.serverConfig, tls: { certFile: join(dir, "leaf.pem"), keyFile: join(dir, "leaf.key") } }));
    const issuedPath = join(dir, "auth0.issued");
    const running = await startStandInServer(tlsConfig, { host: "127.0.0.1", port: 0, record: () => undefined, issued: (value) => writeFileSync(issuedPath, `${JSON.stringify(value)}\n`, { flag: "a" }) });
    closers.push(() => running.close());
    // The container side: a sign-in and a code exchange (the app's server) leave the code and the tokens in the file.
    const call = (path: string, body: string) => new Promise<{ status: number; text: string; location: string | undefined }>((done, fail) => {
      const outgoing = httpsRequest({ host: "127.0.0.1", port: running.port, servername: NAME, ca: tls.caCertificatePem, path, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) } }, (response) => {
        const chunks: Buffer[] = []; response.on("data", (chunk: Buffer) => chunks.push(chunk)); response.on("end", () => done({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8"), location: response.headers.location }));
      });
      outgoing.on("error", fail); outgoing.end(body);
    });
    const authorize = new URLSearchParams({ response_type: "code", client_id: config.auth0.clientId, redirect_uri: REDIRECT, scope: "openid", state: "s-2", nonce: "n-2" });
    const login = await call("/authorize/login", new URLSearchParams({ ...Object.fromEntries(authorize), email: accounts[0]!.email, password: accounts[0]!.password }).toString());
    expect(login.status).toBe(302);
    const code = new URL(login.location!).searchParams.get("code")!;
    const exchanged = await call("/oauth/token", new URLSearchParams({ grant_type: "authorization_code", client_id: config.auth0.clientId, client_secret: config.auth0.clientSecret, code, redirect_uri: REDIRECT }).toString());
    expect(exchanged.status).toBe(200);
    const tokens = JSON.parse(exchanged.text) as { access_token: string; id_token: string };
    const lines = readFileSync(issuedPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string);
    expect(lines).toEqual(expect.arrayContaining([code, tokens.access_token, tokens.id_token]));

    // The host side: the slot reads the file the container wrote and registers each value.
    const { standIn, runDir, registered } = await prepare();
    await standIn.start(new AbortController().signal);
    writeFileSync(join(runDir, "standin", "out", "auth0.issued"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\nnot-json\n`);
    expect(await standIn.registerIssued()).toBe(new Set(lines).size);
    expect(registered).toEqual(expect.arrayContaining([code, tokens.access_token, tokens.id_token]));
    expect(await standIn.registerIssued()).toBe(0);
  });

  it("marks a proven verdict as made with a stand-in, and the words say so", () => {
    const sides = { admin: { signedIn: true, assertionHolds: true }, member: { signedIn: true, assertionHolds: false } };
    const verdict = signedInVerdict({ provider: "auth0", base: { admin: { signedIn: true, assertionHolds: false }, member: sides.member }, candidate: sides, observations: { providerContact: [], unservedPaths: 0 } });
    expect(verdict).toEqual({ verdict: "proven", signIn: { by: "standin", provider: "auth0" } });
    if (verdict.verdict !== "proven") throw new Error("not proven");
    expect(signedInProofWords(verdict)).toMatch(/Rovara sandbox stand-in for Auth0, not the real Auth0 service/);
  });
});
