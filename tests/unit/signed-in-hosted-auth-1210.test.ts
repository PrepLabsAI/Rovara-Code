// R3-2 with R3-9 and R3-10: the signed-in runner wired to Rovara's stand-in for a hosted provider, with Supabase. The docker CLI is a script that starts the stand-in's own server in this process from the
// container's own config file, so the slot, the plan, the registered secrets, the bridge and the driver are the real ones; only the container is not.
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { E2E_ACCOUNTS_FILE_SEED_PROFILE, SIGNED_IN_WORDS, SignedInRecipeSchema, type SignedInPageAssertion, type SignedInRecipe, type SignedInRoleCheck } from "@agentx/contracts";
import { parseStandInServerConfig, type RunningStandIn } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import { supabaseCookieName } from "../../packages/verifier/src/hosted-auth/supabase/supabase-provider.js";
import { createChromiumSignedInDriver } from "../../packages/verifier/src/executor/signed-in-chromium.js";
import { createSignedInRunMaterial, createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import type { DockerCli } from "../../packages/verifier/src/host/docker-application-host.js";
import { runHostedSignedInCheck, type HostedDriverPart } from "../../packages/verifier/src/host/signed-in-hosted-auth.js";
import { sandboxFetch, type EgressWitness } from "../support/hosted-auth-world.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";
import { startStandInWhenFree } from "../support/signed-in-world.js";

chromiumMustBeInstalledOnCi();
const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" }, { profileId: "member", roleRef: "member", tenantRef: "tenant-a" }];
const recipeOf = (sessionPath: "a" | "c"): SignedInRecipe => SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath, secretEnv: "SESSION_SECRET",
  ...(sessionPath === "a" ? { form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" } } : { sessionCookieName: "sb-auth" }), signedInMarker: { path: "/orders", by: { role: "heading", name: "Orders" } }, roles, network: "internal", egress: "none",
});
const exportButton = { role: "button", name: "Export CSV" } as const;
const assertions: SignedInPageAssertion[] = [
  { id: "pc1.1", route: "/orders", kind: "visible", by: exportButton },
  { id: "pc1.2", route: "/orders", kind: "hidden", by: { text: "Access denied" } },
  { id: "pc2.1", route: "/orders", kind: "visible", by: { role: "heading", name: "Orders" } },
  { id: "pc2.2", route: "/orders", kind: "hidden", by: exportButton },
];
const roleChecks: SignedInRoleCheck[] = [{ profileId: "admin", positive: "pc1.1", negative: "pc1.2" }, { profileId: "member", positive: "pc2.1", negative: "pc2.2" }];
const CLAIM = 'Admins see an "Export CSV" button on the orders page and members do not.';
const ENV_NAMES = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"];

const roots: string[] = [];
const servers: RunningStandIn[] = [];
const apps: Server[] = [];
let browser: Browser | undefined;
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (apps.length > 0) { const app = apps.pop()!; await new Promise<void>((done) => { app.close(() => done()); app.closeAllConnections(); }); }
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** The docker CLI of the run: `run -d` starts the stand-in's own server from the mounted config file (as the container does), and writes the `.ready` file; `inspect` answers a running container on loopback. */
function scriptedDocker(options: { failRun?: boolean } = {}) {
  const calls: string[][] = [];
  const docker: DockerCli = {
    async run(args) {
      calls.push(args);
      if (args[0] === "run") {
        if (options.failRun === true) return { code: 125, stdout: "", stderr: "no" };
        const mount = (suffix: string) => args.find((value) => value.endsWith(suffix))!.slice(0, -suffix.length);
        const config = parseStandInServerConfig(readFileSync(mount(":/standin/config.json:ro"), "utf8"));
        servers.push(await startStandInWhenFree(config, { host: "127.0.0.1", record: () => undefined }));
        writeFileSync(join(mount(":/out/standin"), "supabase.ready"), "");
        return { code: 0, stdout: "container-id", stderr: "" };
      }
      if (args[0] === "inspect") return { code: 0, stdout: args.includes("{{.State.Status}}") ? "running" : "running 127.0.0.1", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { docker, calls };
}

const decodeSsr = (cookies: Record<string, string>, name: string): string | undefined => {
  const joined = [cookies[name], ...Array.from({ length: 8 }, (_, index) => cookies[`${name}.${index}`])].filter((part): part is string => part !== undefined).join("");
  if (!joined.startsWith("base64-")) return undefined;
  try { return (JSON.parse(Buffer.from(joined.slice("base64-".length), "base64url").toString("utf8")) as { access_token?: string }).access_token; } catch { return undefined; }
};

/** A customer-style app on hosted Supabase auth: it signs in with the provider's REST API and checks the user on every page. It reads only its env, and its `fetch` goes where the host's `--add-host` sends it. */
async function startApp(side: "base" | "candidate", env: Readonly<Record<string, string>>, route: Readonly<Record<string, string>>, witness: EgressWitness): Promise<Server> {
  const url = env["SUPABASE_URL"] ?? "";
  const key = env["SUPABASE_ANON_KEY"] ?? "";
  const mapped = sandboxFetch(route, witness);
  const api = (path: string, init: RequestInit) => mapped(`${url}/auth/v1${path}`, { ...init, headers: { apikey: key, "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } });
  const send = (res: ServerResponse, status: number, html: string, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "text/html", ...headers }); res.end(html); };
  const page = (title: string, body: string) => `<!doctype html><html><body><h1>${title}</h1>${body}</body></html>`;
  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const cookies = Object.fromEntries((req.headers.cookie ?? "").split(";").map((item) => item.trim()).filter(Boolean).map((item) => [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)]));
      if (path === "/health") return send(res, 200, "ok");
      if (path === "/login" && req.method === "GET") return send(res, 200, page("Sign in", `<form method=post><label>Email <input name=email></label><label>Password <input name=password type=password></label><button>Sign in</button></form>`));
      if (path === "/login") {
        let raw = ""; for await (const chunk of req) raw += chunk;
        const form = Object.fromEntries(new URLSearchParams(raw));
        try {
          const answer = await api("/token?grant_type=password", { method: "POST", body: JSON.stringify({ email: form["email"], password: form["password"] }) });
          if (answer.status !== 200) return send(res, 401, page("Sign in", "<p>Wrong email or password</p>"));
          return send(res, 303, "", { location: "/orders", "set-cookie": `sb-access-token=${((await answer.json()) as { access_token: string }).access_token}; HttpOnly; Path=/` });
        } catch { return send(res, 502, page("Sign in", "<p>Sign-in is unavailable</p>")); }
      }
      if (path === "/orders") {
        const token = cookies["sb-access-token"] ?? decodeSsr(cookies, supabaseCookieName(url));
        if (token === undefined) return send(res, 302, "", { location: "/login" });
        try {
          const answer = await api("/user", { method: "GET", headers: { authorization: `Bearer ${token}` } });
          if (answer.status !== 200) return send(res, 302, "", { location: "/login" });
          const user = (await answer.json()) as { app_metadata?: { role?: string } };
          const showExport = side === "candidate" && user.app_metadata?.role === "admin";
          return send(res, 200, page("Orders", `<p>Order 1</p>${showExport ? "<button>Export CSV</button>" : ""}`));
        } catch { return send(res, 302, "", { location: "/login" }); }
      }
      send(res, 404, page("Not found", ""));
    })();
  });
  // The OS chooses the port (listen on 0); the caller reads it from the server.
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  apps.push(server);
  return server;
}

async function runWired(sessionPath: "a" | "c") {
  const recipe = recipeOf(sessionPath);
  const material = createSignedInRunMaterial(recipe);
  const secrets = createSignedInSecrets(material);
  const runDir = await mkdtemp(join(tmpdir(), "signed-in-hosted-"));
  roots.push(runDir);
  const { docker, calls } = scriptedDocker();
  let port = 4317; // only the first guess: the app listens on a port the OS chose when it starts
  const witness: EgressWitness = { blocked: [] };
  const seen: { env: Record<string, string>; dockerArgs: readonly string[] } = { env: {}, dockerArgs: [] };
  const result = await runHostedSignedInCheck({
    hosted: { provider: "supabase", envNames: ENV_NAMES }, recipe, assertions, roleChecks, claimText: CLAIM, material, secrets,
    appEnv: { PORT: String(port), ROVARA_ACCOUNTS_FILE: "/app/.owned/rovara-accounts.json", ROVARA_DATA_DIR: "/data" },
    slot: { docker, runDir, executorImage: "rovara-executor:test", network: "rovara-e2e-test", labelArgs: ["--label", "rovara.run=test"] }, runId: "run-1", appOrigin: `http://127.0.0.1:${String(port)}`, signal: AbortSignal.timeout(100_000),
    makeDriver(part: HostedDriverPart) {
      return createChromiumSignedInDriver({
        browser: browser!, origin: `http://127.0.0.1:${String(port)}`, originOf: () => `http://127.0.0.1:${String(port)}`, accounts: material.accounts, signingSecret: material.signingSecret, hosted: part.standIn,
        app: {
          async start(side) {
            // What the host's `docker run` of the app gets: the env file of the stand-in, and the name of the stand-in on the run's network.
            seen.dockerArgs = part.appDockerArgs();
            seen.env = Object.fromEntries(readFileSync(seen.dockerArgs[seen.dockerArgs.indexOf("--env-file") + 1]!, "utf8").split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
            const alias = new URL(part.standIn.publicOrigin).host;
            port = ((await startApp(side, seen.env, { [alias]: "http://127.0.0.1:54321" }, witness)).address() as { port: number }).port;
            return "ready";
          },
          async stop() { const app = apps.pop(); if (app) await new Promise<void>((done) => { app.close(() => done()); app.closeAllConnections(); }); },
          egressAttempts: () => witness.blocked.length,
        },
      });
    },
  });
  return { result, secrets, seen, calls, material };
}

describe.skipIf(skipWithoutChromium)("a hosted-auth app, signed in through Rovara's Supabase stand-in", () => {
  it("path a: the app's own form signs in through the stand-in, and the change is proven for the admin and not the member", async () => {
    const { result, secrets, seen, calls, material } = await runWired("a");
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    // The proof words say a Rovara stand-in was signed in to, never the real provider.
    expect(result.proof.sentence).toContain("through a Rovara sandbox stand-in for Supabase, not the real Supabase service");
    expect(result.output.sentence).toBe(result.proof.sentence);
    expect(result.output.egressAttempts).toBe(0);
    // The stand-in ran on the run's internal network alone, with no value in any docker argument; the app was given its env by file and its address by --add-host.
    const standInRun = calls.find((args) => args[0] === "run")!;
    expect(standInRun[standInRun.indexOf("--network") + 1]).toBe("rovara-e2e-test");
    expect(standInRun).not.toContain("-p");
    expect(seen.dockerArgs).toEqual(expect.arrayContaining(["--env-file", "--add-host"]));
    expect(JSON.stringify(calls)).not.toContain(seen.env["SUPABASE_ANON_KEY"]);
    // The per-run keys were registered as session secrets, and nothing the run put out holds one, or an account.
    expect(secrets.scan(Buffer.from(seen.env["SUPABASE_ANON_KEY"]!))).toBe(true);
    const bytes = Buffer.from(JSON.stringify(result));
    expect(secrets.scan(bytes)).toBe(false);
    expect(bytes.includes(material.accounts[0]!.password)).toBe(false);
    // The stand-in was stopped and removed.
    expect(calls.map((args) => args[0])).toEqual(expect.arrayContaining(["kill", "rm"]));
  }, 120_000);

  it("path c: signs in with the stand-in's own session", async () => {
    const { result, secrets, seen } = await runWired("c");
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    expect(secrets.scan(Buffer.from(seen.env["SUPABASE_ANON_KEY"]!))).toBe(true);
    expect(secrets.scan(Buffer.from(JSON.stringify(result)))).toBe(false);
  }, 120_000);
});

describe("couldn't check, never a pass or a fail, when the stand-in cannot be used", () => {
  const input = (over: Partial<Parameters<typeof runHostedSignedInCheck>[0]> & { docker: DockerCli; runDir: string }) => {
    const recipe = recipeOf("a");
    const material = createSignedInRunMaterial(recipe);
    return { hosted: { provider: "supabase", envNames: ENV_NAMES }, recipe, assertions, roleChecks, claimText: CLAIM, material, secrets: createSignedInSecrets(material),
      appEnv: { PORT: "4317" }, slot: { docker: over.docker, runDir: over.runDir, executorImage: "rovara-executor:test", network: "rovara-e2e-test", labelArgs: [] }, runId: "run-2", appOrigin: "http://app:4317", signal: AbortSignal.timeout(20_000),
      makeDriver: () => { throw new Error("no driver is built for a run that did not start"); }, ...over } as Parameters<typeof runHostedSignedInCheck>[0];
  };

  it("no stand-in exists for the provider", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signed-in-hosted-")); roots.push(dir);
    const { docker, calls } = scriptedDocker();
    for (const provider of ["okta", "cognito", "stytch", "workos"]) {
      const result = await runHostedSignedInCheck(input({ docker, runDir: dir, hosted: { provider, envNames: [] } }));
      expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "stand_in_unavailable" });
      expect(result.proof.sentence).toBe(SIGNED_IN_WORDS.stand_in_unavailable);
    }
    expect(calls).toEqual([]);
  });

  it("the stand-in fails to start", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signed-in-hosted-")); roots.push(dir);
    const { docker, calls } = scriptedDocker({ failRun: true });
    const result = await runHostedSignedInCheck(input({ docker, runDir: dir }));
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "stand_in_failed" });
    expect(calls.some((args) => args[0] === "kill")).toBe(false);
  });

  it("the stand-in is not ready in time", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signed-in-hosted-")); roots.push(dir);
    const calls: string[][] = [];
    const docker: DockerCli = { async run(args) { calls.push(args); return { code: 0, stdout: args[0] === "inspect" ? "running 127.0.0.1" : "id", stderr: "" }; } };
    const result = await runHostedSignedInCheck(input({ docker, runDir: dir, slot: { docker, runDir: dir, executorImage: "x", network: "rovara-e2e-test", labelArgs: [], readyTimeoutMs: 100, sleep: async () => undefined, now: (() => { let t = 0; return () => (t += 60); })() } }));
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "stand_in_failed" });
    expect(calls.some((args) => args[0] === "rm")).toBe(true);
  });

  it("the app's environment holds a real provider's address: nothing starts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signed-in-hosted-")); roots.push(dir);
    const { docker, calls } = scriptedDocker();
    const result = await runHostedSignedInCheck(input({ docker, runDir: dir, appEnv: { PORT: "4317", SUPABASE_URL: "https://abcdefghijklmnop.supabase.co" } }));
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "recipe_refused" });
    expect(calls).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("abcdefghijklmnop");
  });
});
