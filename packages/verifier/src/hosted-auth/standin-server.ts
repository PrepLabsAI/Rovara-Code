import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { FIREBASE_TOOLS_CLI, startAuthEmulator, type EmulatorProcess } from "./firebase/firebase-emulator-process.js";
import { createFirebaseProxyHandler, seedFirebaseAccounts, type FirebaseAccount } from "./firebase/firebase-standin.js";
import { createGoTrueHandler, type GoTrueAccount, type GoTrueHandler, type GoTrueLedgerLine } from "./supabase/gotrue-standin.js";

// Package-free (node built-ins and sibling package-free files only): this runs in the stand-in container.

/**
 * The stand-in container's config file (`rovara-standin/v1`), written by the host into a run-owned directory and mounted read-only. It holds the run's secrets, which is why the container is started with
 * a path and never with the values: no key is in any docker argument or in the container's environment. One server per container; a provider adds one entry to `HANDLERS`.
 */
export const STANDIN_CONFIG_SCHEMA = "rovara-standin/v1" as const;
type StandInServerBase = Readonly<{
  schema: typeof STANDIN_CONFIG_SCHEMA;
  port: number;
  /** The origin the app and the browser know it by: it names the token issuer. */
  publicOrigin: string;
  /** Where the leaf key and certificate are mounted when the stand-in answers a fixed provider hostname over TLS; null for plain HTTP on the run's internal network. */
  tls: Readonly<{ certFile: string; keyFile: string }> | null;
}>;
export type SupabaseServerConfig = StandInServerBase & Readonly<{ provider: "supabase"; supabase: Readonly<{ jwtSecret: string; accounts: readonly GoTrueAccount[] }> }>;
/** Firebase (lane R3-11): the container runs the official Auth emulator on loopback at `emulatorPort`, creates `accounts` in it, and serves the front (`firebase-standin.ts`) on `port`. */
export type FirebaseServerConfig = StandInServerBase & Readonly<{ provider: "firebase"; firebase: Readonly<{ projectId: string; emulatorPort: number; accounts: readonly FirebaseAccount[] }> }>;
export type StandInServerConfig = SupabaseServerConfig | FirebaseServerConfig;
const handlerOf = (config: StandInServerConfig, record: (line: GoTrueLedgerLine) => void): GoTrueHandler =>
  config.provider === "firebase" ? createFirebaseProxyHandler(config.firebase, record)
    : createGoTrueHandler({ jwtSecret: config.supabase.jwtSecret, publicOrigin: config.publicOrigin, accounts: config.supabase.accounts, record });

const text = (value: unknown, label: string): string => { if (typeof value !== "string" || value === "") throw new Error(`stand-in config: ${label} is missing`); return value; };
const PROVIDERS = ["supabase", "firebase"] as const;
function parseSupabase(base: StandInServerBase, supabase: Partial<SupabaseServerConfig["supabase"]> | undefined): SupabaseServerConfig {
  if (typeof supabase !== "object" || supabase === null || !Array.isArray(supabase.accounts) || supabase.accounts.length === 0) throw new Error("stand-in config: no accounts");
  const accounts = supabase.accounts.map((item: GoTrueAccount) => ({ id: text(item.id, "account id"), email: text(item.email, "account email"), password: text(item.password, "account password"), role: text(item.role, "account role") }));
  return { ...base, provider: "supabase", supabase: { jwtSecret: text(supabase.jwtSecret, "jwt secret"), accounts } };
}
function parseFirebase(base: StandInServerBase, firebase: Partial<FirebaseServerConfig["firebase"]> | undefined): FirebaseServerConfig {
  if (typeof firebase !== "object" || firebase === null || !Array.isArray(firebase.accounts) || firebase.accounts.length === 0) throw new Error("stand-in config: no accounts");
  if (!Number.isInteger(firebase.emulatorPort) || (firebase.emulatorPort as number) < 1 || (firebase.emulatorPort as number) > 65535 || firebase.emulatorPort === base.port) throw new Error("stand-in config: emulator port is not valid");
  const accounts = firebase.accounts.map((item: FirebaseAccount) => ({ localId: text(item.localId, "account id"), email: text(item.email, "account email"), password: text(item.password, "account password"), claims: typeof item.claims === "object" && item.claims !== null ? item.claims : {} }));
  return { ...base, provider: "firebase", firebase: { projectId: text(firebase.projectId, "project id"), emulatorPort: firebase.emulatorPort as number, accounts } };
}
export function parseStandInServerConfig(raw: string): StandInServerConfig {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("stand-in config is not JSON"); }
  const config = value as Readonly<{ schema?: unknown; provider?: unknown; port?: number; publicOrigin?: string; tls?: Readonly<{ certFile: string; keyFile: string }> | null; supabase?: Partial<SupabaseServerConfig["supabase"]>; firebase?: Partial<FirebaseServerConfig["firebase"]> }> | null;
  if (typeof config !== "object" || config === null || config.schema !== STANDIN_CONFIG_SCHEMA) throw new Error("stand-in config has the wrong schema");
  if (!(PROVIDERS as readonly unknown[]).includes(config.provider)) throw new Error("stand-in config names a provider this image does not serve");
  if (!Number.isInteger(config.port) || (config.port as number) < 1 || (config.port as number) > 65535) throw new Error("stand-in config: port is not valid");
  const tls = config.tls === null || config.tls === undefined ? null : { certFile: text(config.tls.certFile, "tls certificate"), keyFile: text(config.tls.keyFile, "tls key") };
  const base: StandInServerBase = { schema: STANDIN_CONFIG_SCHEMA, port: config.port as number, publicOrigin: text(config.publicOrigin, "public origin"), tls };
  return config.provider === "firebase" ? parseFirebase(base, config.firebase) : parseSupabase(base, config.supabase);
}

export type RunningStandIn = Readonly<{ server: Server; port: number; close(): Promise<void> }>;
/**
 * Starts the stand-in. `record` gets one line per request (method, path, status: never a body or a token). `host` is `0.0.0.0` in the container (its only network is the run's internal one) and
 * `127.0.0.1` in a test. `port: 0` picks a free one.
 */
export async function startStandInServer(config: StandInServerConfig, options: { host: string; /** A test's free port (0); the container always uses the config's. */ port?: number; record: (line: GoTrueLedgerLine) => void; readFile?: (path: string) => Buffer }): Promise<RunningStandIn> {
  const handler = handlerOf(config, options.record);
  const read = options.readFile ?? ((path: string) => readFileSync(path));
  const server = config.tls === null ? createHttpServer((request, response) => { void handler(request, response); })
    : createHttpsServer({ cert: read(config.tls.certFile), key: read(config.tls.keyFile), minVersion: "TLSv1.2" }, (request, response) => { void handler(request, response); });
  server.headersTimeout = 10_000; server.requestTimeout = 15_000; server.keepAliveTimeout = 5_000; server.maxHeadersCount = 50;
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(options.port ?? config.port, options.host, () => { server.off("error", fail); done(); }); });
  const address = server.address();
  return { server, port: typeof address === "object" && address !== null ? address.port : config.port, close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }) };
}

const EMULATOR_READY_TIMEOUT_MS = 60_000;
const EMULATOR_WATCH_MS = 1000;

/** Firebase's container main: the emulator first, then the run's accounts in it, then the front; the host sees `.ready` only when all three are up. If the emulator dies later the whole container exits, so the host reads "stand-in failed". */
async function startFirebase(config: FirebaseServerConfig, options: { out: string; record: (line: GoTrueLedgerLine) => void }): Promise<RunningStandIn> {
  const emulator: EmulatorProcess = await startAuthEmulator({ cli: FIREBASE_TOOLS_CLI, projectId: config.firebase.projectId, port: config.firebase.emulatorPort, workDir: join(options.out, "firebase"), timeoutMs: EMULATOR_READY_TIMEOUT_MS });
  try {
    await seedFirebaseAccounts(config.firebase);
    const running = await startStandInServer(config, { host: "0.0.0.0", record: options.record });
    const watch = setInterval(() => { if (emulator.exited()) process.exit(1); }, EMULATOR_WATCH_MS);
    watch.unref();
    return { ...running, close: async () => { clearInterval(watch); await running.close(); await emulator.stop(); } };
  } catch (error) { await emulator.stop(); throw error; }
}

/** The container's main: config from `ROVARA_STANDIN_CONFIG`, a ledger and the `.ready` file (written last, as the mocks do) in `ROVARA_STANDIN_OUT`. */
export async function runStandInFromEnvironment(environment: NodeJS.ProcessEnv): Promise<RunningStandIn> {
  const configPath = text(environment.ROVARA_STANDIN_CONFIG, "ROVARA_STANDIN_CONFIG");
  const out = text(environment.ROVARA_STANDIN_OUT, "ROVARA_STANDIN_OUT");
  const config = parseStandInServerConfig(readFileSync(configPath, "utf8"));
  const ledger = join(out, `${config.provider}.jsonl`);
  const record = (line: GoTrueLedgerLine): void => appendFileSync(ledger, `${JSON.stringify(line)}\n`);
  const running = config.provider === "firebase" ? await startFirebase(config, { out, record }) : await startStandInServer(config, { host: "0.0.0.0", record });
  writeFileSync(join(out, `${config.provider}.ready`), "ready\n");
  return running;
}
