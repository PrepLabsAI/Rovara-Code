// PROD smoke 12-14, D1: Get ready never verified "Run the app" for an app that does not listen on PORT/3000. The repository's own application contract (`agentx.e2e` in package.json) says where the app listens
// (`service.listenPort`), which variable carries it (`service.portEnv`) and which page answers (`recipe.launch.health.path`); the app start now reads that, and everything built from it (the probe, the profile's verified
// start, the browser run that starts the proven app at task time) follows, because they all hold the same start line, port and ready page.
//   1. a declared port, variable and health page are honoured, in the candidate and in the probe;
//   2. a start that really listens on the declared variable answers 2xx in the probe (and the old `PORT=3000` probe did not);
//   3. with nothing declared (or nothing that reads) today's start is unchanged;
//   4. the profile's proven start and the task-time recipe derived from it match.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boundedReader, declaredListenOf, detectAppStart, scanRepository } from "@agentx/environment";
import type { OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { recordRunInProfile, type ProfileRow } from "../../packages/broker/src/core/environment/profile-run.js";
import { readProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import type { ScanRepositoryHandle } from "../../packages/broker/src/core/environment/scan.js";
import { deriveBrowserRecipe } from "../../packages/broker/src/core/proof/browser-evidence-derived.js";
import { appProbeCommand, proveAppStart } from "../../packages/worker/src/environment-run-app.js";

const E2E = (service: unknown, health: unknown = { path: "/health", expectedStatus: 200 }) => ({
  agentx: { e2e: { schemaVersion: "e2e-application-project/v1", recipe: { schemaVersion: 1, launch: { kind: "service", start: { program: "node", args: ["server.mjs"], cwd: ".", timeoutMs: 60_000, env: {} }, health }, allowedOrigins: ["orders-api"] }, service } },
});
const ORDERS = { listenPort: 4317, portEnv: "APP_PORT", originBindings: [{ originRef: "orders-api", envName: "ORDERS_SERVICE_ORIGIN" }] };
const filesOf = (extra: Record<string, unknown>): Record<string, string> => ({ "package.json": JSON.stringify({ name: "orders", scripts: { start: "node server.mjs" }, ...extra }), "package-lock.json": "{}" });
const startOf = async (files: Record<string, string>) => (await detectAppStart(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader))[0];

describe("a declared listen port, port variable and health page are honoured", () => {
  it("the orders fixture's contract: its variable is set on the start line, its port and its /health page are the candidate's", async () => {
    expect(await startOf(filesOf(E2E(ORDERS)))).toMatchObject({ start: "APP_PORT=4317 npm run start", port: 4317, health: "/health", runnable: true, confidence: "high", file: "package.json" });
  });

  it("the probe sets the declared variable and polls the declared port and page (PORT is still set, harmlessly)", async () => {
    const candidate = (await startOf(filesOf(E2E(ORDERS))))!;
    const command = appProbeCommand(candidate)!;
    expect(command).toContain("PORT=4317 HOST=0.0.0.0 APP_PORT=4317 npm run start");
    expect(command).toContain("http://127.0.0.1:4317/health");
  });

  it("the declared port wins over a port in the script and over the framework's own", async () => {
    const files = filesOf({ scripts: { start: "node server.mjs --port 5555" }, dependencies: { express: "4" }, ...E2E(ORDERS) });
    expect(await startOf(files)).toMatchObject({ start: "APP_PORT=4317 npm run start", port: 4317, framework: "express" });
  });

  it("a variable that is PORT needs no prefix, and an app that reads no variable keeps the declared port alone", async () => {
    expect(await startOf(filesOf(E2E({ ...ORDERS, portEnv: "PORT" })))).toMatchObject({ start: "npm run start", port: 4317, health: "/health" });
    expect(await startOf(filesOf(E2E({ ...ORDERS, portEnv: null })))).toMatchObject({ start: "npm run start", port: 4317, health: "/health" });
  });

  it("the start goes through the manager the repository's lock file names, with the variable in front", async () => {
    const { "package-lock.json": _npmLock, ...rest } = filesOf(E2E(ORDERS));
    void _npmLock;
    const files = { ...rest, "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" };
    expect((await startOf(files))!.start).toMatch(/^APP_PORT=4317 pnpm /u);
  });
});

describe("what does not read is left out, and the guess stands", () => {
  it("a port Rovara cannot hold, a reserved or secret-shaped or lower-case variable, a health path with a query and a health status that is not 2xx are each ignored", () => {
    expect(declaredListenOf(E2E({ ...ORDERS, listenPort: 80 }))).toEqual({ portEnv: "APP_PORT", health: "/health" });
    for (const portEnv of ["AWS_REGION", "GIT_DIR", "API_TOKEN", "app_port", "NODE_OPTIONS", "A B", 7, "ROVARA_DATA_DIR", "ROVARA_ACCOUNTS_FILE", "ROVARA_ANY", "HOST"]) expect(declaredListenOf(E2E({ ...ORDERS, portEnv })).portEnv, String(portEnv)).toBeUndefined();
    expect(declaredListenOf(E2E(ORDERS, { path: "/health?full=1", expectedStatus: 200 })).health).toBeUndefined();
    expect(declaredListenOf(E2E(ORDERS, { path: "/health", expectedStatus: 401 })).health).toBeUndefined();
    expect(declaredListenOf(E2E(ORDERS, { path: "/health" })).health).toBe("/health");
    expect(declaredListenOf({ agentx: { e2e: { ...E2E(ORDERS).agentx.e2e, recipe: { launch: { kind: "command", health: { path: "/health" } } } } } }).health).toBeUndefined();
  });

  it("a declared variable with no declared port is set to the port the start would use anyway", async () => {
    expect(await startOf(filesOf(E2E({ portEnv: "APP_PORT", originBindings: [] })))).toMatchObject({ start: "APP_PORT=3000 npm run start", port: 3000, health: "/health" });
  });

  it("nothing declared, or something that is not an object: today's start, byte for byte", async () => {
    expect(await startOf(filesOf({}))).toMatchObject({ start: "npm run start", port: 3000, health: "/", confidence: "medium" });
    expect(await startOf(filesOf({ dependencies: { next: "15" }, scripts: { dev: "next dev" } }))).toMatchObject({ start: "npm run dev", port: 3000, health: "/", framework: "nextjs", confidence: "high" });
    for (const agentx of ["x", null, [], { e2e: "x" }, { e2e: { service: [] } }]) expect(await startOf(filesOf({ agentx }))).toMatchObject({ start: "npm run start", port: 3000, health: "/" });
    expect(declaredListenOf(undefined)).toEqual({});
    expect(appProbeCommand((await startOf(filesOf({})))!)).toContain("PORT=3000 HOST=0.0.0.0 npm run start >/dev/null 2>&1 &");
  });
});

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => { resolve(port); }); });
});

describe("a real start that listens only on the declared variable", () => {
  const exec = (cwd: string) => (command: string, seconds: number, onData: (data: Buffer) => void): Promise<number | null> => new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { cwd, env: { ...process.env, PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, seconds * 1000);
    child.stdout.on("data", (data: Buffer) => { onData(data); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code); });
  });

  it("answers 2xx on the declared port and page (an app that reads only APP_PORT, which the old PORT-only start never reached)", async () => {
    const port = await freePort();
    const directory = await mkdtemp(join(tmpdir(), "app-start-1214-"));
    try {
      // The app reads APP_PORT only (like the orders fixture) and answers 200 on /health, 404 elsewhere.
      await writeFile(join(directory, "server.mjs"), `import { createServer } from "node:http";\ncreateServer((q, r) => { r.writeHead(q.url === "/health" ? 200 : 404).end("ok"); }).listen(Number(process.env.APP_PORT ?? 4317), "127.0.0.1");\n`);
      const manifest = { name: "orders", scripts: { start: "node server.mjs" }, ...E2E({ ...ORDERS, listenPort: port }) };
      await writeFile(join(directory, "package.json"), JSON.stringify(manifest));
      const candidate = (await startOf({ "package.json": JSON.stringify(manifest), "package-lock.json": "{}" }))!;
      expect(candidate).toMatchObject({ port, health: "/health" });
      expect(await proveAppStart({ candidate, exec: exec(directory) })).toMatchObject({ port, health: "/health", status: 200 });
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 60_000);
});

describe("the task-time browser run starts the same line, on the same port and page", () => {
  const org = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
  const handleOf = (files: Record<string, string>): ScanRepositoryHandle => ({
    name: "svc", defaultBranch: "main", repository: { url: "https://example.test/svc.git" }, scope: { orgId: org },
    host: { baseBranchHead: async () => "a".repeat(40), fileAtRevision: async (_repo: unknown, path: string) => files[path], repositoryTree: async () => ({ entries: Object.keys(files).map((path) => ({ path, kind: "file" as const })), complete: true }) },
  });

  it("Get ready's reported start is the profile's verified start, and the recipe derived from it holds that start line, port and ready page", async () => {
    const files = filesOf(E2E(ORDERS));
    const candidate = (await startOf(files))!;
    const store = new MemoryDocumentStore();
    const row: ProfileRow = { repo: "svc", commit: "a".repeat(40), outcome: "ok", verified: true, asks: [], checks: [], app: { start: candidate.start, port: candidate.port, health: candidate.health, status: 200 } };
    const scan = await scanRepository(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader, { repo: "svc", commit: "a".repeat(40) });
    expect(await recordRunInProfile({ store, now: () => Date.parse("2026-12-14T12:00:00Z"), secretsStored: async () => new Set<string>() }, { orgId: org, project: "p1", taskId: "t1", handle: handleOf(files), row, scan, repositoryCount: 1 })).toBe(true);
    const profile = (await readProjectProfile(store, org, "p1"))!;
    expect(profile.units[0]!.app).toMatchObject({ state: "verified", value: { start: "APP_PORT=4317 npm run start", port: 4317, health: "/health" } });
    expect(deriveBrowserRecipe({ profile, pages: ["/"] })).toMatchObject({ status: "derived", recipe: { startCommand: "APP_PORT=4317 npm run start", port: 4317, readyPath: "/health" } });
  });
});
