// PROD smoke 12-14, D1 (second half): an app whose contract declares a seed step (`agentx.e2e.recipe.seed`, `rovara-accounts-file/v1`) exits at startup without it. Get ready now runs the declared step before the app start, and the
// task-time browser run runs the same lines (`seedPrelude`) in front of its start command. Everything here is the one reading (`declaredSeedOf`) and the one way to run it:
//   1. only a seed the repository declares, read within bounds, ever runs; nothing declared, nothing added;
//   2. a real start of the fixture's shape: seed, then APP_PORT, then /health 200; and the run folder is gone afterwards;
//   3. a failing seed ends the run before the app starts, and the row says why (Run the app reads "could not start", with the seed's words);
//   4. the task-time script is the same prelude in front of the same start command.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boundedReader, declaredSeedOf, detectAppStart, seedFailureOf, seedPrelude, seedPreludeOfManifest } from "@agentx/environment";
import type { OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { RepoResultBodySchema } from "../../packages/broker/src/core/environment/session.js";
import { recordRunInProfile, type ProfileRow } from "../../packages/broker/src/core/environment/profile-run.js";
import { readProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import type { ScanRepositoryHandle } from "../../packages/broker/src/core/environment/scan.js";
import { appProbeCommand, proveAppStart } from "../../packages/worker/src/environment-run-app.js";
import { seededStartScript } from "../../packages/worker/src/browser-evidence-run.js";

const SEED = { program: "node", args: ["scripts/seed.mjs"], cwd: ".", timeoutMs: 30_000, env: {} };
const PROFILES = [
  { profileId: "orders-owner", scope: "synthetic-test", tenantRef: "tenant-a", roleRef: "owner" },
  { profileId: "orders-viewer", scope: "synthetic-test", tenantRef: "tenant-a", roleRef: "viewer" },
];
const contractOf = (over: { seed?: unknown; seedProfileId?: string; accountProfiles?: unknown; listenPort?: number } = {}) => ({
  agentx: { e2e: {
    schemaVersion: "e2e-application-project/v1",
    recipe: { schemaVersion: 1, launch: { kind: "service", start: { program: "node", args: ["server.mjs"], cwd: ".", timeoutMs: 60_000, env: {} }, health: { path: "/health", expectedStatus: 200 } },
      seedProfileId: over.seedProfileId ?? "rovara-accounts-file/v1", ...("seed" in over ? (over.seed === undefined ? {} : { seed: over.seed }) : { seed: SEED }) },
    service: { listenPort: over.listenPort ?? 4317, portEnv: "APP_PORT", originBindings: [] },
    accountProfiles: over.accountProfiles ?? PROFILES,
  } },
});
const manifestOf = (over: Parameters<typeof contractOf>[0] = {}) => ({ name: "orders", scripts: { start: "node server.mjs" }, ...contractOf(over) });
const startOf = async (manifest: unknown) => {
  const files: Record<string, string> = { "package.json": JSON.stringify(manifest), "package-lock.json": "{}" };
  return (await detectAppStart(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader))[0]!;
};

describe("only a seed the repository declares, read within bounds, ever runs", () => {
  it("the orders fixture's declaration: its program, arguments, folder, time limit and the accounts it declares", () => {
    expect(declaredSeedOf(manifestOf())).toEqual({ program: "node", args: ["scripts/seed.mjs"], cwd: ".", env: {}, timeoutSeconds: 30, profiles: [
      { profileId: "orders-owner", tenantRef: "tenant-a", roleRef: "owner" }, { profileId: "orders-viewer", tenantRef: "tenant-a", roleRef: "viewer" }] });
  });

  it("a time over the contract's limit is cut to it; a declared env is kept, Rovara's own variables are not replaceable", () => {
    const seed = declaredSeedOf(manifestOf({ seed: { ...SEED, timeoutMs: 300_000, env: { SEED_MODE: "orders", ROVARA_DATA_DIR: "/etc", ROVARA_SEED_DIR: "/etc", PORT: "1" } } }))!;
    expect(seed.timeoutSeconds).toBe(60);
    expect(seed.env).toEqual({ SEED_MODE: "orders" });
  });

  it("nothing is guessed: no seed, another seed profile, no declared account, or a step that does not read whole is no seed", () => {
    expect(declaredSeedOf(manifestOf({ seed: undefined }))).toBeUndefined();
    expect(declaredSeedOf(manifestOf({ seedProfileId: "orders-seed/v1" }))).toBeUndefined();
    expect(declaredSeedOf(manifestOf({ accountProfiles: [] }))).toBeUndefined();
    expect(declaredSeedOf(manifestOf({ accountProfiles: [{ ...PROFILES[0]!, scope: "external-test" }] }))).toBeUndefined();
    for (const bad of [
      { ...SEED, program: "sh" }, { ...SEED, program: "/bin/bash" }, { ...SEED, program: "node; rm -rf x" }, { ...SEED, args: ["a;b"] }, { ...SEED, args: ["$(id)"] }, { ...SEED, args: [1] },
      { ...SEED, cwd: "../x" }, { ...SEED, cwd: "/abs" }, { ...SEED, cwd: "a b" }, { ...SEED, timeoutMs: 0 }, { ...SEED, timeoutMs: "30" }, { ...SEED, env: { lower: "x" } }, { ...SEED, env: { AWS_REGION: "x" } },
      { ...SEED, env: { OK: "a b" } }, { ...SEED, args: Array.from({ length: 17 }, () => "a") }, { ...SEED, program: "-k" }, { ...SEED, cwd: "-" }, { ...SEED, cwd: "a/-P" },
    ]) expect(declaredSeedOf(manifestOf({ seed: bad })), JSON.stringify(bad)).toBeUndefined();
    for (const value of [undefined, null, "x", [], {}, { agentx: { e2e: { recipe: { seed: 1 } } } }]) expect(declaredSeedOf(value)).toBeUndefined();
  });

  it("the app start carries the seed it declares, and nothing else changes: the same start line, port and page; with none declared there is no seed and the probe is as before", async () => {
    const candidate = await startOf(manifestOf());
    expect(candidate).toMatchObject({ start: "APP_PORT=4317 npm run start", port: 4317, health: "/health", seed: { program: "node", args: ["scripts/seed.mjs"] } });
    const bare = await startOf(manifestOf({ seed: undefined }));
    expect(bare.seed).toBeUndefined();
    expect(appProbeCommand(bare)).not.toContain("rovara_seed_dir");
  });

  it("the probe runs the seed first, in plain view, with no password in its text, and the app starts only after it", async () => {
    const command = appProbeCommand(await startOf(manifestOf()))!;
    expect(command.indexOf("rovara_seed_dir=")).toBeGreaterThanOrEqual(0);
    expect(command.indexOf("node scripts/seed.mjs")).toBeGreaterThan(command.indexOf("rovara_seed_dir="));
    expect(command.indexOf("APP_PORT=4317 npm run start")).toBeGreaterThan(command.indexOf("node scripts/seed.mjs"));
    expect(command).toContain("http://127.0.0.1:4317/health");
    expect(command).not.toMatch(/"password":"|passwordDigest/u);
  });
});

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => { resolve(port); }); });
});

// The fixture's shape: a server that reads its users from ROVARA_DATA_DIR at startup (it exits without them), listens on APP_PORT only, and answers 200 on /health; a seed that reads the accounts file.
const SERVER = `import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.ROVARA_DATA_DIR;
if (!dir) throw new Error("ROVARA_DATA_DIR is not set; run scripts/seed.mjs first");
const users = JSON.parse(readFileSync(join(dir, "users.json"), "utf8"));
if (!users.accounts.length) throw new Error("no accounts");
createServer((q, r) => { r.writeHead(q.url === "/health" ? 200 : 404).end("ok"); }).listen(Number(process.env.APP_PORT ?? 4317), "127.0.0.1");
`;
const SEED_SCRIPT = (body: string) => `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
${body}
const file = process.env.ROVARA_ACCOUNTS_FILE; const directory = process.env.ROVARA_DATA_DIR;
if (!file || !directory) { console.error("the seed needs ROVARA_ACCOUNTS_FILE and ROVARA_DATA_DIR"); process.exit(2); }
const input = JSON.parse(readFileSync(file, "utf8"));
if (input.schemaVersion !== "rovara-accounts/v1" || !input.accounts.every((a) => a.email.endsWith("@example.test") && a.password.length >= 24 && a.tenantRef && a.roleRef && a.profileId)) { console.error("the accounts file is not rovara-accounts/v1"); process.exit(3); }
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, "users.json"), JSON.stringify({ accounts: input.accounts.map((a) => ({ email: a.email, role: a.roleRef })) }));
console.log("seeded " + input.accounts.length);
`;

async function fixtureIn(directory: string, port: number, seedBody = ""): Promise<Record<string, unknown>> {
  await mkdir(join(directory, "scripts"), { recursive: true });
  await writeFile(join(directory, "server.mjs"), SERVER);
  await writeFile(join(directory, "scripts/seed.mjs"), SEED_SCRIPT(seedBody));
  const manifest = { ...manifestOf({ listenPort: port }), type: "module" };
  await writeFile(join(directory, "package.json"), JSON.stringify(manifest));
  return manifest;
}

/** The app is stopped by the probe a moment before this runs; node may still be writing its compile cache into the temp folder, so the removal retries. */
const removeAll = async (...paths: string[]): Promise<void> => { for (const path of paths) await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); };

const run = (directory: string, tmp: string) => (command: string, seconds: number, onData: (data: Buffer) => void): Promise<number | null> => new Promise((resolve) => {
  const child = spawn("/bin/sh", ["-c", command], { cwd: directory, env: { ...process.env, TMPDIR: tmp }, stdio: ["ignore", "pipe", "pipe"] });
  const timer = setTimeout(() => { child.kill("SIGKILL"); }, seconds * 1000);
  child.stdout.on("data", (data: Buffer) => { onData(data); });
  child.on("close", (code) => { clearTimeout(timer); resolve(code); });
});

describe("a real start of the fixture's shape", () => {
  it("runs the seed, then starts on APP_PORT, and /health answers 200; the run folder is gone afterwards", async () => {
    const directory = await mkdtemp(join(tmpdir(), "app-seed-1214-"));
    const tmp = await mkdtemp(join(tmpdir(), "app-seed-tmp-1214-"));
    try {
      const port = await freePort();
      const manifest = await fixtureIn(directory, port);
      const candidate = await startOf(manifest);
      expect(candidate).toMatchObject({ port, health: "/health", seed: { program: "node" } });
      const failed: string[] = [];
      expect(await proveAppStart({ candidate, exec: run(directory, tmp), seedFailed: (why) => failed.push(why) })).toMatchObject({ port, health: "/health", status: 200 });
      expect(failed).toEqual([]);
      expect((await readdir(tmp)).filter((name) => name.startsWith("rovara-seed."))).toEqual([]);
    } finally { await removeAll(directory, tmp); }
  }, 60_000);

  it("without the seed the same app exits at startup (what Get ready did before), so nothing answers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "app-seed-1214-"));
    const tmp = await mkdtemp(join(tmpdir(), "app-seed-tmp-1214-"));
    try {
      const port = await freePort();
      const manifest = await fixtureIn(directory, port);
      const { seed: _seed, ...withoutSeed } = await startOf(manifest);
      void _seed;
      expect(await proveAppStart({ candidate: withoutSeed, exec: run(directory, tmp) })).toBeUndefined();
    } finally { await removeAll(directory, tmp); }
  }, 60_000);

  it("a seed that fails ends the run before the app starts, says why in one plain sentence, and leaves no folder", async () => {
    const directory = await mkdtemp(join(tmpdir(), "app-seed-1214-"));
    const tmp = await mkdtemp(join(tmpdir(), "app-seed-tmp-1214-"));
    try {
      const port = await freePort();
      const manifest = await fixtureIn(directory, port, 'console.error("cannot reach the seed database"); process.exit(7);');
      const failed: string[] = [];
      expect(await proveAppStart({ candidate: await startOf(manifest), exec: run(directory, tmp), seedFailed: (why) => failed.push(why) })).toBeUndefined();
      expect(failed).toEqual(["the seed step (node scripts/seed.mjs) did not pass (exit 7): cannot reach the seed database"]);
      expect((await readdir(tmp)).filter((name) => name.startsWith("rovara-seed."))).toEqual([]);
    } finally { await removeAll(directory, tmp); }
  }, 60_000);

  it("the failure sentence is redacted, cut, and free of control characters; a run with no failure marker says nothing", () => {
    const seed = { program: "node", args: ["scripts/seed.mjs"] };
    expect(seedFailureOf("ROVARA_SEED_FAILED=124\n", seed)).toBe("the seed step (node scripts/seed.mjs) did not pass (it ran out of time)");
    expect(seedFailureOf("ROVARA_SEED_FAILED=accounts\n", seed)).toContain("the test accounts could not be made");
    const secret = seedFailureOf(`ROVARA_SEED_FAILED=1\nROVARA_SEED_LAST=token=ghp_${"a".repeat(36)} \u0007bad\n`, seed)!;
    expect(secret).not.toContain("ghp_");
    expect(secret).not.toMatch(/\p{Cc}/u);
    expect(seedFailureOf("ROVARA_APP_STATUS=000\n", seed)).toBeUndefined();
  });

  it("the sentence always passes the broker's check, so the row is never refused over it: the repository's own words are redacted too, and a cut never leaves words the redactor would change", () => {
    const body = { kind: "repo_result", repo: "svc", commit: "a".repeat(40), startedFrom: "scan", outcome: "ok", install: [], checks: [], verified: true, asks: [], aiCents: 0, notes: [] };
    const cases: Array<[string, { program: string; args: string[] }]> = [
      ["ROVARA_SEED_FAILED=1\nROVARA_SEED_LAST=x\n", { program: "node", args: ["seed.mjs", "--token=abc123def"] }],
      [`ROVARA_SEED_FAILED=1\nROVARA_SEED_LAST=${"a".repeat(150)} api_key=sk_live_${"Z".repeat(40)}\n`, { program: "node", args: ["scripts/seed.mjs"] }],
      [`ROVARA_SEED_FAILED=1\nROVARA_SEED_LAST=${"b".repeat(240)} password: hunter2hunter2\n`, { program: "node", args: ["scripts/seed.mjs"] }],
      ["ROVARA_SEED_FAILED=1\nROVARA_SEED_LAST=postgres://u:pw@h/db\n", { program: "node", args: Array.from({ length: 16 }, () => "x".repeat(30)) }],
    ];
    for (const [output, seed] of cases) {
      const words = seedFailureOf(output, seed)!;
      expect(words, output).not.toMatch(/abc123def|sk_live|hunter2|:pw@/u);
      expect(RepoResultBodySchema.safeParse({ ...body, appFailure: words }).success, words).toBe(true);
    }
  });

  it("a run that is stopped (SIGTERM to its group, as the runners stop the app) still removes its run folder, under dash too", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "seed-stop-"));
    try {
      const prelude = seedPrelude({ program: "node", args: ["-e", "0"], cwd: ".", env: {}, timeoutSeconds: 10, profiles: [{ profileId: "p", tenantRef: "t", roleRef: "r" }] });
      // The "app" (a background sleep, then `wait`) is already running when the folder is printed: a signal sent between the print and a foreground start would wait for that foreground command (the shell's rule, not the trap's), and make the test race.
      for (const shell of ["/bin/sh", ...(existsSync("/bin/dash") ? ["/bin/dash"] : [])]) {
        const child = spawn(shell, ["-c", `${prelude}\nsleep 30 &\necho "$ROVARA_DATA_DIR"\nwait`], { detached: true, env: { ...process.env, TMPDIR: tmp } });
        await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
        expect((await readdir(tmp)).filter((name) => name.startsWith("rovara-seed.")), shell).toHaveLength(1);
        process.kill(-child.pid!, "SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
        expect((await readdir(tmp)).filter((name) => name.startsWith("rovara-seed.")), shell).toEqual([]);
      }
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }, 30_000);
});

describe("the row says why the app was not started", () => {
  const WORDS = "the seed step (node scripts/seed.mjs) did not pass (exit 7): cannot reach the seed database";
  const body = { kind: "repo_result", repo: "svc", commit: "a".repeat(40), startedFrom: "scan", outcome: "ok", install: [], checks: [], verified: true, asks: [], aiCents: 0, notes: [] };

  it("the broker reads the sentence strictly: one plain sentence, no secret, no control character", () => {
    expect(RepoResultBodySchema.safeParse({ ...body, appFailure: WORDS }).success).toBe(true);
    for (const bad of ["", "x".repeat(301), "a\nb", `token=ghp_${"a".repeat(36)}`]) expect(RepoResultBodySchema.safeParse({ ...body, appFailure: bad }).success, bad).toBe(false);
  });

  it("Run the app reads `could not start`, with the seed's words, and no start is proven; a row that also started the app ignores the words", async () => {
    const org = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
    const files: Record<string, string> = { "package.json": JSON.stringify(manifestOf()), "package-lock.json": "{}" };
    const handle: ScanRepositoryHandle = {
      name: "svc", defaultBranch: "main", repository: { url: "https://example.test/svc.git" }, scope: { orgId: org },
      host: { baseBranchHead: async () => "a".repeat(40), fileAtRevision: async (_repo: unknown, path: string) => files[path], repositoryTree: async () => ({ entries: Object.keys(files).map((path) => ({ path, kind: "file" as const })), complete: true }) },
    };
    const { scanRepository } = await import("@agentx/environment");
    const scan = await scanRepository(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader, { repo: "svc", commit: "a".repeat(40) });
    const record = async (row: ProfileRow) => {
      const store = new MemoryDocumentStore();
      await recordRunInProfile({ store, now: () => Date.parse("2026-12-14T12:00:00Z"), secretsStored: async () => new Set<string>() }, { orgId: org, project: "p1", taskId: "t1", handle, row, scan, repositoryCount: 1 });
      return (await readProjectProfile(store, org, "p1"))!.units[0]!.app;
    };
    const base: ProfileRow = { repo: "svc", commit: "a".repeat(40), outcome: "ok", verified: true, asks: [], checks: [] };
    expect(await record({ ...base, appFailure: WORDS })).toMatchObject({ state: "missing", gap: { why: `Could not start the app (${WORDS}).` } });
    expect(await record({ ...base, appFailure: WORDS, app: { start: "APP_PORT=4317 npm run start", port: 4317, health: "/health", status: 200 } })).toMatchObject({ state: "verified" });
    expect(await record({ ...base, verified: false, appFailure: WORDS })).toMatchObject({ state: "missing", gap: { why: "The app has not been started yet." } });
  });
});

describe("the task-time browser run starts the app the same way", () => {
  it("its script is the same prelude in front of the same start command, read from the manifest in the sandbox", async () => {
    const manifest = manifestOf();
    const prelude = seedPrelude(declaredSeedOf(manifest)!);
    expect(seedPreludeOfManifest(JSON.stringify(manifest))).toBe(prelude);
    const runners = { runProjectCommand: async () => ({ exitCode: 0, timedOut: false, stdout: JSON.stringify(manifest), stderr: "" }) };
    expect(await seededStartScript({ runners: runners, cwd: "svc", signal: new AbortController().signal }, "APP_PORT=4317 npm run start")).toBe(`${prelude}\nAPP_PORT=4317 npm run start`);
  });

  it("no seed declared, an unreadable manifest, or a command that fails: the start command alone, as before", async () => {
    const alone = (stdout: string, exitCode = 0) => seededStartScript({ runners: { runProjectCommand: async () => ({ exitCode, timedOut: false, stdout, stderr: "" }) }, cwd: "svc", signal: new AbortController().signal }, "npm run start");
    expect(await alone(JSON.stringify(manifestOf({ seed: undefined })))).toBe("npm run start");
    expect(await alone("not json")).toBe("npm run start");
    expect(await alone(JSON.stringify(manifestOf()), 1)).toBe("npm run start");
    const throwing = { runners: { runProjectCommand: async () => { throw new Error("gone"); } } as never, cwd: "svc", signal: new AbortController().signal };
    expect(await seededStartScript(throwing, "npm run start")).toBe("npm run start");
  });

  it("run as the browser run runs it (sh -c, only PORT in its env), the script seeds and the app answers on the declared port and page", async () => {
    const directory = await mkdtemp(join(tmpdir(), "app-seed-1214-"));
    const tmp = await mkdtemp(join(tmpdir(), "app-seed-tmp-1214-"));
    try {
      const port = await freePort();
      const manifest = await fixtureIn(directory, port);
      const candidate = await startOf(manifest);
      const script = await seededStartScript({ runners: { runProjectCommand: async () => ({ exitCode: 0, timedOut: false, stdout: JSON.stringify(manifest), stderr: "" }) }, cwd: "svc", signal: new AbortController().signal }, `${candidate.start}`);
      const child = spawn("/bin/sh", ["-c", script], { cwd: directory, env: { ...process.env, TMPDIR: tmp, PORT: String(port) }, stdio: "ignore", detached: true });
      try {
        let status = 0;
        for (let i = 0; i < 100 && status !== 200; i += 1) {
          status = await fetch(`http://127.0.0.1:${String(port)}/health`).then((response) => response.status, () => 0);
          if (status !== 200) await new Promise((done) => setTimeout(done, 200));
        }
        expect(status).toBe(200);
      } finally { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ } }
    } finally { await removeAll(directory, tmp); }
  }, 60_000);
});
