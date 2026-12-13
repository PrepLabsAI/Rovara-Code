import { X509Certificate } from "node:crypto";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { request as httpsRequest, createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { createProviderBridge } from "../../packages/verifier/src/hosted-auth/provider-bridge.js";
import { findRealProviderAddresses, hostOfUrlLike, realProviderOfHost } from "../../packages/verifier/src/hosted-auth/provider-origins.js";
import type { BridgeRoute } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import { prepareStandIn } from "../../packages/verifier/src/hosted-auth/standin-slot.js";
import { createRunKeyMaker, registerStandInSecrets } from "../../packages/verifier/src/hosted-auth/standin-secrets.js";
import { parseStandInServerConfig, startStandInServer } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import { mintStandInTls } from "../../packages/verifier/src/hosted-auth/standin-tls.js";
import { supabaseProvider } from "../../packages/verifier/src/hosted-auth/supabase/supabase-provider.js";
import { startPlanStandIn } from "../support/hosted-auth-world.js";

const accounts = [
  { accountId: "a1", roleRef: "admin", email: "rovara-admin-1a2b@example.test", password: "p-admin-4f3c9a7e1b2d" },
  { accountId: "a2", roleRef: "member", email: "rovara-member-3c4d@example.test", password: "p-member-9e8d7c6b5a43" },
];
const ENV_NAMES = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_JWT_SECRET"];

describe("per-run keys", () => {
  it("makes distinct keys, tells the register at once, and refuses to register a value too short to scrub", () => {
    const told: string[] = [];
    const keys = createRunKeyMaker(undefined, (value) => told.push(value));
    const a = keys.secret(32); const b = keys.secret(32);
    expect(a).not.toBe(b);
    expect(told).toEqual([a, b]);
    keys.remember(a);
    expect(told).toHaveLength(2);
    expect(() => registerStandInSecrets(() => undefined, ["short"])).toThrow(/too short/);
  });
});

describe("the per-run certificate authority", () => {
  it("signs one leaf for the named hosts, which a client trusting only that authority accepts, for those names only", async () => {
    const tls = mintStandInTls({ hostnames: ["Abc.supabase.co", "api.example.test"] });
    const ca = new X509Certificate(tls.caCertificatePem); const leaf = new X509Certificate(tls.leafCertificatePem);
    expect(leaf.verify(ca.publicKey)).toBe(true);
    expect(ca.ca).toBe(true); expect(leaf.ca).toBe(false);
    expect(leaf.subjectAltName).toBe("DNS:abc.supabase.co, DNS:api.example.test");
    const server = createHttpsServer({ cert: tls.leafCertificatePem, key: tls.leafKeyPem }, (_request, response) => { response.end("served"); });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    const get = (options: { ca?: string; servername: string }) => new Promise<string>((done) => {
      httpsRequest({ host: "127.0.0.1", port, servername: options.servername, headers: { host: options.servername }, ...(options.ca === undefined ? {} : { ca: options.ca }) }, (response) => { response.resume(); done(`status ${response.statusCode}`); }).on("error", (error) => done(`error ${error.message}`)).end();
    });
    try {
      expect(await get({ ca: tls.caCertificatePem, servername: "abc.supabase.co" })).toBe("status 200");
      expect(await get({ servername: "abc.supabase.co" })).toMatch(/error .*verify/);
      expect(await get({ ca: tls.caCertificatePem, servername: "other.example.test" })).toMatch(/error .*not in the cert/);
      // Another run's authority is not this run's.
      expect(await get({ ca: mintStandInTls({ hostnames: ["abc.supabase.co"] }).caCertificatePem, servername: "abc.supabase.co" })).toMatch(/error/);
    } finally { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
  });

  it("exposes no authority private key, and refuses a name that is not a plain DNS name", () => {
    const tls = mintStandInTls({ hostnames: ["a.example.test"] });
    expect(Object.keys(tls).sort()).toEqual(["caCertificatePem", "hostnames", "leafCertificatePem", "leafKeyPem"]);
    expect(tls.caCertificatePem).not.toContain("PRIVATE KEY");
    for (const bad of [[], ["bad host"], ["a/b"], ["*.example.test"], ["a".repeat(70) + ".test"], Array.from({ length: 17 }, (_, index) => `h${index}.test`)]) expect(() => mintStandInTls({ hostnames: bad })).toThrow();
  });

  it("serves a stand-in over TLS for a fixed provider name, end to end", async () => {
    const plan = supabaseProvider.plan({ runId: "run-1", accounts, envNames: ENV_NAMES, register: () => undefined });
    const tls = mintStandInTls({ hostnames: ["abc.supabase.co"] });
    const dir = mkdtempSync(join(tmpdir(), "standin-tls-"));
    writeFileSync(join(dir, "leaf.pem"), tls.leafCertificatePem); writeFileSync(join(dir, "leaf.key"), tls.leafKeyPem);
    const config = parseStandInServerConfig(JSON.stringify({ ...plan.serverConfig, tls: { certFile: join(dir, "leaf.pem"), keyFile: join(dir, "leaf.key") } }));
    const running = await startStandInServer(config, { host: "127.0.0.1", port: 0, record: () => undefined });
    try {
      const body = await new Promise<string>((done, fail) => httpsRequest({ host: "127.0.0.1", port: running.port, servername: "abc.supabase.co", ca: tls.caCertificatePem, path: "/auth/v1/health", headers: { host: "abc.supabase.co" } }, (response) => {
        let text = ""; response.on("data", (chunk) => { text += chunk; }); response.on("end", () => done(text));
      }).on("error", fail).end());
      expect(JSON.parse(body)).toMatchObject({ name: "GoTrue" });
    } finally { await running.close(); }
  });
});

describe("real provider addresses", () => {
  it.each([["abcdefghijklmnop.supabase.co", "supabase"], ["x.supabase.in", "supabase"], ["identitytoolkit.googleapis.com", "firebase"], ["acme.auth0.com", "auth0"], ["clerk.acme.com", null], ["example.clerk.accounts.dev", "clerk"], ["standin-supabase", null], ["127.0.0.1", null], ["notsupabase.co", null]])("recognises %s", (host, provider) => {
    expect(realProviderOfHost(host)).toBe(provider);
  });

  it("finds a real address in a whole value or inside a longer one, naming the variable and the host and never the value", () => {
    const found = findRealProviderAddresses({ SUPABASE_URL: "https://abcdefghijklmnop.supabase.co", CONNECTION: "postgres://user:pw@db.abcdefghijklmnop.supabase.co:5432/postgres", FINE: "http://standin-supabase:54321", LIST: "http://a.test,https://x.auth0.com/y" });
    expect(found.map((item) => `${item.name} ${item.host} ${item.provider}`)).toEqual(["SUPABASE_URL abcdefghijklmnop.supabase.co supabase", "CONNECTION db.abcdefghijklmnop.supabase.co supabase", "LIST x.auth0.com auth0"]);
    expect(JSON.stringify(found)).not.toContain("pw@");
    expect(hostOfUrlLike("https://user:secret@Host.Example:8443/p")).toBe("host.example");
    expect(hostOfUrlLike("not a url")).toBeNull();
  });
});

type RouteLog = { event: string; detail?: unknown };
function fakeContext() {
  let handler: ((route: BridgeRoute) => void | Promise<void>) | null = null;
  const context = { route: async (_pattern: string, fn: (route: BridgeRoute) => void | Promise<void>) => { handler = fn; } };
  async function request(url: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer | null } = {}): Promise<RouteLog> {
    const log: RouteLog[] = [];
    await handler!({
      request: () => ({ url: () => url, method: () => init.method ?? "GET", headers: () => init.headers ?? {}, postDataBuffer: () => init.body ?? null }),
      continue: async () => { log.push({ event: "continue" }); },
      abort: async (reason) => { log.push({ event: "abort", detail: reason }); },
      fulfill: async (response) => { log.push({ event: "fulfill", detail: response }); },
    });
    return log[0]!;
  }
  return { context, request };
}

describe("the browser bridge", () => {
  const APP = "http://127.0.0.1:4317";
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { while (closers.length > 0) await closers.pop()!(); });

  async function bridged() {
    const plan = supabaseProvider.plan({ runId: "run-1", accounts, envNames: ENV_NAMES, register: () => undefined });
    const world = await startPlanStandIn(plan);
    closers.push(() => world.running.close());
    const bridge = createProviderBridge({ origins: [{ origin: plan.publicOrigin, target: () => world.target }] });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    return { plan, world, bridge, request };
  }

  it("lets the app's own origin through and aborts every other origin", async () => {
    const { request } = await bridged();
    expect(await request(`${APP}/orders`)).toEqual({ event: "continue" });
    expect(await request("https://example.com/x")).toEqual({ event: "abort", detail: "blockedbyclient" });
    expect(await request("http://169.254.169.254/latest/meta-data")).toEqual({ event: "abort", detail: "blockedbyclient" });
  });

  it("answers a named provider origin from the stand-in, without the browser ever connecting to it, and with the headers a cross-origin call needs", async () => {
    const { plan, request } = await bridged();
    const body = JSON.stringify({ email: accounts[0]!.email, password: accounts[0]!.password });
    const answer = await request(`${plan.publicOrigin}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: plan.runEnv.SUPABASE_ANON_KEY!, "content-type": "application/json", cookie: "session=must-not-travel" }, body: Buffer.from(body) });
    expect(answer.event).toBe("fulfill");
    const response = answer.detail as { status: number; headers: Record<string, string>; body: Buffer };
    expect(response.status).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBe(APP);
    expect((JSON.parse(response.body.toString("utf8")) as { user: { app_metadata: { role: string } } }).user.app_metadata.role).toBe("admin");
  });

  it("answers the pre-flight itself and passes no cookie or other page header to the stand-in", async () => {
    const seen: Record<string, string>[] = [];
    const bridge = createProviderBridge({ origins: [{ origin: "http://standin-supabase:54321", target: () => "http://10.0.0.5:54321" }],
      fetchImpl: async (_url, init) => { seen.push(init.headers); return { status: 200, headers: { get: () => "application/json" }, arrayBuffer: async () => new TextEncoder().encode("{}").buffer }; } });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    const preflight = await request("http://standin-supabase:54321/auth/v1/token", { method: "OPTIONS" });
    expect((preflight.detail as { status: number }).status).toBe(204);
    expect(seen).toHaveLength(0);
    await request("http://standin-supabase:54321/auth/v1/user", { headers: { authorization: "Bearer t", apikey: "k", cookie: "a=b", "x-secret": "z", referer: `${APP}/x` } });
    expect(seen).toEqual([{ authorization: "Bearer t", apikey: "k" }]);
  });

  it("cannot be steered to another host by a path such as //elsewhere", async () => {
    const fetched: string[] = [];
    const bridge = createProviderBridge({ origins: [{ origin: "http://standin-supabase:54321", target: () => "http://10.0.0.5:54321" }],
      fetchImpl: async (url) => { fetched.push(url); return { status: 200, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) }; } });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    await request("http://standin-supabase:54321//evil.example/steal?x=1");
    expect(fetched).toEqual(["http://10.0.0.5:54321//evil.example/steal?x=1"]);
    expect(new URL(fetched[0]!).host).toBe("10.0.0.5:54321");
  });

  it("aborts a real hosted address and records the host, so the run reads 'couldn't check'", async () => {
    const { request, bridge } = await bridged();
    expect(await request("https://abcdefghijklmnop.supabase.co/auth/v1/token?grant_type=password", { method: "POST" })).toEqual({ event: "abort", detail: "blockedbyclient" });
    expect(await request("https://unrelated.example/x")).toEqual({ event: "abort", detail: "blockedbyclient" });
    expect(bridge.blockedProviderHosts()).toEqual(["abcdefghijklmnop.supabase.co"]);
  });

  it("serves a hosted name the app's code wrote itself, only when the plan names that origin", async () => {
    const plan = supabaseProvider.plan({ runId: "run-1", accounts, envNames: ENV_NAMES, register: () => undefined });
    const world = await startPlanStandIn(plan);
    closers.push(() => world.running.close());
    const bridge = createProviderBridge({ origins: [{ origin: "https://abcdefghijklmnop.supabase.co", target: () => world.target }] });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    expect((await request("https://abcdefghijklmnop.supabase.co/auth/v1/health")).event).toBe("fulfill");
    expect(await request("https://zzzzzzzzzzzzzzzz.supabase.co/auth/v1/health")).toEqual({ event: "abort", detail: "blockedbyclient" });
    expect(bridge.blockedProviderHosts()).toEqual(["zzzzzzzzzzzzzzzz.supabase.co"]);
  });
});

/** A recording docker: answers the few commands the slot makes, and reports what it was asked. */
function fakeDocker(options: { runCode?: number; ip?: string; statusAfterStart?: string; writeReady?: (args: string[]) => void } = {}) {
  const calls: string[][] = [];
  return {
    calls,
    docker: {
      async run(args: string[]) {
        calls.push(args);
        if (args[0] === "run") { options.writeReady?.(args); return { code: options.runCode ?? 0, stdout: "id\n", stderr: "" }; }
        if (args[0] === "inspect" && args[2] === "{{.State.Status}}") return { code: 0, stdout: `${options.statusAfterStart ?? "running"}\n`, stderr: "" };
        if (args[0] === "inspect") return { code: 0, stdout: `${options.statusAfterStart ?? "running"} ${options.ip ?? "172.30.0.9"}\n`, stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  };
}

function hashTree(root: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => { for (const name of readdirSync(dir).sort()) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else hash.update(path).update(readFileSync(path)); } };
  walk(root);
  return hash.digest("hex");
}

describe("the stand-in slot on the e2e host", () => {
  const LABELS = ["--label", "rovara.run=run-1", "--label", "rovara.created=2026-12-10T00:00:00.000Z"];
  function setup(overrides: { docker?: ReturnType<typeof fakeDocker>; registered?: string[]; envNames?: readonly string[]; readyTimeoutMs?: number } = {}) {
    const runDir = mkdtempSync(join(tmpdir(), "slot-run-"));
    const customer = mkdtempSync(join(tmpdir(), "slot-customer-"));
    writeFileSync(join(customer, "package.json"), "{\"name\":\"customer\"}");
    mkdirSync(join(customer, "src")); writeFileSync(join(customer, "src", "index.js"), "console.log('app')");
    const fake = overrides.docker ?? fakeDocker({ writeReady: () => { writeFileSync(join(runDir, "standin", "out", "supabase.ready"), "ready\n"); } });
    const registered = overrides.registered ?? [];
    const input = { provider: supabaseProvider, planInput: { runId: "run-1", accounts, envNames: overrides.envNames ?? ENV_NAMES }, docker: fake.docker, runDir, executorImage: "rovara-executor:test", network: "rvi-run-1",
      labelArgs: LABELS, register: (value: string) => registered.push(value), readyTimeoutMs: overrides.readyTimeoutMs ?? 200, sleep: async () => undefined };
    return { input, fake, runDir, customer, registered };
  }

  it("starts one container on the run's internal network alone, hardened like a mock, with no secret in any argument", async () => {
    const { input, fake, registered, customer, runDir } = setup();
    const before = hashTree(customer);
    const prepared = await prepareStandIn(input);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const started = await prepared.standIn.start(new AbortController().signal);
    expect(started).toEqual({ ip: "172.30.0.9" });
    const run = fake.calls.find((args) => args[0] === "run")!;
    expect(run).toEqual(expect.arrayContaining(["-d", "--pull=never", "--cap-drop=ALL", "--read-only", "--init", "--user", "node", "--network", "rvi-run-1", "--network-alias", "standin-supabase", "--memory", "128m"]));
    expect(run.slice(run.indexOf("--security-opt"), run.indexOf("--security-opt") + 2)).toEqual(["--security-opt", "no-new-privileges"]);
    expect(run).toEqual(expect.arrayContaining(LABELS));
    expect(run.filter((arg) => arg === "--network")).toHaveLength(1);
    for (const forbidden of ["-p", "--publish", "-P", "--privileged", "--network=host", "host", "--cap-add", "--volumes-from", "--pid", "--dns"]) expect(run).not.toContain(forbidden);
    expect(run).toContain("--sysctl");
    expect(run.slice(-3)).toEqual(["rovara-executor:test", "node", "/opt/agentx/packages/verifier/dist/hosted-auth/standin-main.js"]);
    // Every mount is under the run's own directory; the only environment is two paths.
    for (const mount of run.flatMap((arg, index) => (run[index - 1] === "-v" ? [arg] : []))) expect(mount.startsWith(`${runDir}/standin/`)).toBe(true);
    expect(run.flatMap((arg, index) => (run[index - 1] === "-e" ? [arg] : []))).toEqual(["ROVARA_STANDIN_CONFIG=/standin/config.json", "ROVARA_STANDIN_OUT=/out/standin"]);
    // No run secret is in any docker argument, of any call, including what the app and the build are given.
    const argv = JSON.stringify([...fake.calls, prepared.standIn.appDockerArgs(), prepared.standIn.buildDockerArgs]);
    expect(registered.length).toBeGreaterThan(4);
    for (const value of registered) expect(argv).not.toContain(value);
    // Nothing was written to the customer's tree.
    expect(hashTree(customer)).toBe(before);
  });

  it("registers every key before any file or container exists", async () => {
    const order: string[] = [];
    const { input, runDir } = setup();
    const result = await prepareStandIn({ ...input, register: (value) => { order.push(existsSync(join(runDir, "standin")) ? "after-files" : "before-files"); void value; } });
    expect(result.ok).toBe(true);
    expect(order.length).toBeGreaterThan(4);
    expect(new Set(order)).toEqual(new Set(["before-files"]));
  });

  it("hands the app an env file, the stand-in's address by name, and nothing about any real provider", async () => {
    const { input, runDir } = setup();
    const prepared = await prepareStandIn(input);
    if (!prepared.ok) throw new Error("expected a stand-in");
    expect(() => prepared.standIn.appDockerArgs()).toThrow(/not started/);
    await prepared.standIn.start(new AbortController().signal);
    expect(prepared.standIn.appDockerArgs()).toEqual(["--env-file", join(runDir, "standin", "app.env"), "--add-host", "standin-supabase:172.30.0.9"]);
    expect(prepared.standIn.buildDockerArgs).toEqual(["--env-file", join(runDir, "standin", "build.env")]);
    const appEnv = readFileSync(join(runDir, "standin", "app.env"), "utf8");
    expect(appEnv).toContain("SUPABASE_URL=http://standin-supabase:54321\n");
    expect(appEnv).not.toMatch(/supabase\.co/);
    const buildEnv = readFileSync(join(runDir, "standin", "build.env"), "utf8");
    expect(buildEnv).toContain("NEXT_PUBLIC_SUPABASE_URL=http://standin-supabase:54321\n");
    expect(buildEnv).not.toMatch(/SERVICE_ROLE|JWT_SECRET/);
    expect(prepared.standIn.envNames).toEqual(["NEXT_PUBLIC_SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_JWT_SECRET", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_URL"]);
  });

  it("refuses a final environment that names a real hosted address, before anything is started", async () => {
    const { input } = setup();
    const prepared = await prepareStandIn(input);
    if (!prepared.ok) throw new Error("expected a stand-in");
    expect(prepared.standIn.checkEnvironment({ SUPABASE_URL: "https://abcdefghijklmnop.supabase.co" })).toBe("real-provider-address");
    expect(prepared.standIn.checkEnvironment({ SUPABASE_URL: "http://standin-supabase:54321", PORT: "4317" })).toBeNull();
  });

  it("reports a stand-in that does not start or does not become ready, and one that dies, as refusals", async () => {
    const failing = setup({ docker: fakeDocker({ runCode: 125 }) });
    const first = await prepareStandIn(failing.input);
    if (!first.ok) throw new Error("expected a stand-in");
    expect(await first.standIn.start(new AbortController().signal)).toEqual({ refused: "stand-in-failed" });
    // A `docker run -d` that failed or timed out may still have made the container: it is removed by its name (nothing else would stop it).
    expect(failing.fake.calls).toContainEqual(["rm", "-f", "rovara-standin-run-1-supabase"]);
    let clock = 0;
    const silent = setup({ docker: fakeDocker({}) });
    const second = await prepareStandIn({ ...silent.input, now: () => (clock += 100) });
    if (!second.ok) throw new Error("expected a stand-in");
    expect(await second.standIn.start(new AbortController().signal)).toEqual({ refused: "stand-in-not-ready" });
    const dead = setup({ docker: fakeDocker({ statusAfterStart: "exited" }) });
    const third = await prepareStandIn(dead.input);
    if (!third.ok) throw new Error("expected a stand-in");
    expect(await third.standIn.start(new AbortController().signal)).toEqual({ refused: "stand-in-failed" });
  });

  it("reads the ledger after killing the container, removes it and its files, and trusts nothing from a stand-in that had stopped", async () => {
    const { input, fake, runDir } = setup();
    const prepared = await prepareStandIn(input);
    if (!prepared.ok) throw new Error("expected a stand-in");
    await prepared.standIn.start(new AbortController().signal);
    writeFileSync(join(runDir, "standin", "out", "supabase.jsonl"), `${JSON.stringify({ method: "POST", path: "/auth/v1/token", status: 200 })}\n${JSON.stringify({ method: "POST", path: "/auth/v1/signup", status: 404 })}\nnot json\n`);
    const ledger = await prepared.standIn.stop(new AbortController().signal);
    expect(ledger).toEqual({ ok: true, issuedRegistered: true, requests: [{ method: "POST", path: "/auth/v1/token", status: 200 }, { method: "POST", path: "/auth/v1/signup", status: 404 }] });
    expect(prepared.standIn.observations().unservedPaths).toBe(1);
    const verbs = fake.calls.map((args) => args[0]);
    expect(verbs.indexOf("kill")).toBeGreaterThan(verbs.lastIndexOf("inspect"));
    expect(verbs.indexOf("kill")).toBeLessThan(verbs.indexOf("rm"));
    expect(existsSync(join(runDir, "standin"))).toBe(false);
  });

  it("turns a contact with a real hosted service, from the page or from the app, into an observation", async () => {
    const { input } = setup();
    const prepared = await prepareStandIn(input);
    if (!prepared.ok) throw new Error("expected a stand-in");
    expect(prepared.standIn.observations().providerContact).toEqual([]);
    prepared.standIn.recordAppEgress("registry.npmjs.org");
    prepared.standIn.recordAppEgress("Abcdefghijklmnop.supabase.co");
    expect(prepared.standIn.observations().providerContact).toEqual(["abcdefghijklmnop.supabase.co"]);
  });

  it("refuses to plan for an app whose address is not an environment name, and for a run id that is not a safe name", async () => {
    const { input } = setup({ envNames: ["DATABASE_URL"] });
    expect(await prepareStandIn(input)).toEqual({ ok: false, reason: "no-address-env" });
    await expect(prepareStandIn({ ...input, planInput: { ...input.planInput, runId: "bad run;id" } })).rejects.toThrow(/safe container name/);
  });

  it("starts a fixed provider name over TLS with the authority mounted into the app only, never the key", async () => {
    const tlsProvider = { ...supabaseProvider, plan: (planInput: Parameters<typeof supabaseProvider.plan>[0]) => ({ ...supabaseProvider.plan(planInput), fixedHostnames: ["abcdefghijklmnop.supabase.co"] }) };
    const runDir = mkdtempSync(join(tmpdir(), "slot-tls-"));
    const registered: string[] = [];
    const fake = fakeDocker({ writeReady: () => { writeFileSync(join(runDir, "standin", "out", "supabase.ready"), "ready\n"); } });
    const prepared = await prepareStandIn({ provider: tlsProvider, planInput: { runId: "run-2", accounts, envNames: ENV_NAMES }, docker: fake.docker, runDir, executorImage: "img", network: "rvi-run-2", labelArgs: LABELS,
      register: (value) => registered.push(value), readyTimeoutMs: 200, sleep: async () => undefined });
    if (!prepared.ok) throw new Error("expected a stand-in");
    await prepared.standIn.start(new AbortController().signal);
    const run = fake.calls.find((args) => args[0] === "run")!;
    expect(run).toEqual(expect.arrayContaining(["net.ipv4.ip_unprivileged_port_start=0"]));
    expect(run.some((arg) => arg.endsWith(":/standin/tls:ro"))).toBe(true);
    const appArgs = prepared.standIn.appDockerArgs();
    expect(appArgs).toEqual(expect.arrayContaining(["--add-host", "abcdefghijklmnop.supabase.co:172.30.0.9", "-v", `${join(runDir, "standin", "ca.pem")}:/etc/rovara/standin-ca.pem:ro`]));
    expect(readFileSync(join(runDir, "standin", "app.env"), "utf8")).toContain("NODE_EXTRA_CA_CERTS=/etc/rovara/standin-ca.pem\n");
    expect(readFileSync(join(runDir, "standin", "ca.pem"), "utf8")).not.toContain("PRIVATE KEY");
    expect(JSON.stringify(appArgs)).not.toContain("PRIVATE KEY");
    expect(registered.some((value) => value.includes("PRIVATE KEY"))).toBe(true);
    expect(readdirSync(join(runDir, "standin")).sort()).toEqual(["app.env", "build.env", "ca.pem", "config.json", "out", "tls"]);
  });
});

describe("the stand-in container's entry point", () => {
  it("loads node built-ins and its own sibling files only, so it starts in a 128 MiB container (no package, no contracts barrel)", () => {
    const result = buildSync({ entryPoints: [join(process.cwd(), "packages/verifier/src/hosted-auth/standin-main.ts")], bundle: true, platform: "node", format: "esm", target: "node22", write: false, metafile: true, logLevel: "silent", packages: "external" });
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.length).toBeGreaterThan(3);
    for (const path of inputs) expect(path.startsWith("packages/verifier/src/hosted-auth/")).toBe(true);
    const imports = Object.values(result.metafile.inputs).flatMap((input) => input.imports.map((item) => item.path));
    expect(imports.filter((path) => !path.startsWith("node:") && !path.startsWith("packages/verifier/src/hosted-auth/"))).toEqual([]);
  });
});
