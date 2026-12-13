import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { createAuth0IssuerHandler, parseAuth0Section, type Auth0IssuerConfig } from "./auth0/auth0-issuer-standin.js";
import { createClerkBackendHandler, parseClerkSection, type ClerkBackendConfig } from "./clerk/clerk-backend-standin.js";
import { FIREBASE_TOOLS_CLI, startAuthEmulator, type EmulatorProcess } from "./firebase/firebase-emulator-process.js";
import { createFirebaseProxyHandler, seedFirebaseAccounts, type FirebaseAccount } from "./firebase/firebase-standin.js";
import { issuedCredentials } from "./standin-issued.js";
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
/** Firebase (lane R3-11): the container runs the official Auth emulator on loopback at `emulatorPort`, creates `accounts` in it, and serves the front (`firebase-standin.ts`) on `port`. */
export type FirebaseServerSection = Readonly<{ projectId: string; emulatorPort: number; accounts: readonly FirebaseAccount[] }>;
/** One section per provider (lanes R3-10, R3-11, R3-12, R3-13): one discriminated union, one `handlerFor` switch. */
export type StandInServerConfig = StandInServerBase & (
  | Readonly<{ provider: "supabase"; supabase: Readonly<{ jwtSecret: string; accounts: readonly GoTrueAccount[] }> }>
  | Readonly<{ provider: "auth0"; auth0: Omit<Auth0IssuerConfig, "record" | "now" | "accessTtlSeconds" | "issued"> }>
  | Readonly<{ provider: "clerk"; clerk: Omit<ClerkBackendConfig, "record" | "now"> }>
  | Readonly<{ provider: "firebase"; firebase: FirebaseServerSection }>
);
export type FirebaseServerConfig = Extract<StandInServerConfig, { provider: "firebase" }>;
export type StandInLedgerWriter = (line: GoTrueLedgerLine) => void;

/** The container's request handler for the configured provider. A provider adds one `case` here when it runs a server of its own. */
function handlerFor(config: StandInServerConfig, record: StandInLedgerWriter, issued: ((value: string) => void) | undefined): GoTrueHandler {
  const noted = issued === undefined ? {} : { issued };
  switch (config.provider) {
    case "supabase": return createGoTrueHandler({ jwtSecret: config.supabase.jwtSecret, publicOrigin: config.publicOrigin, accounts: config.supabase.accounts, record, ...noted });
    case "auth0": return createAuth0IssuerHandler({ ...config.auth0, record, ...noted });
    case "clerk": return createClerkBackendHandler({ ...config.clerk, record });
    case "firebase": return createFirebaseProxyHandler(config.firebase, record);
  }
}

const text = (value: unknown, label: string): string => { if (typeof value !== "string" || value === "") throw new Error(`stand-in config: ${label} is missing`); return value; };
function parseSupabaseSection(supabase: { jwtSecret?: unknown; accounts?: unknown } | undefined): { jwtSecret: string; accounts: readonly GoTrueAccount[] } {
  if (typeof supabase !== "object" || supabase === null || !Array.isArray(supabase.accounts) || supabase.accounts.length === 0) throw new Error("stand-in config: no accounts");
  const accounts = supabase.accounts.map((item: GoTrueAccount) => ({ id: text(item.id, "account id"), email: text(item.email, "account email"), password: text(item.password, "account password"), role: text(item.role, "account role") }));
  return { jwtSecret: text(supabase.jwtSecret, "jwt secret"), accounts };
}
function parseFirebaseSection(firebase: { projectId?: unknown; emulatorPort?: unknown; accounts?: unknown } | undefined, servedPort: number): FirebaseServerSection {
  if (typeof firebase !== "object" || firebase === null || !Array.isArray(firebase.accounts) || firebase.accounts.length === 0) throw new Error("stand-in config: no accounts");
  const emulatorPort = firebase.emulatorPort;
  if (typeof emulatorPort !== "number" || !Number.isInteger(emulatorPort) || emulatorPort < 1 || emulatorPort > 65535 || emulatorPort === servedPort) throw new Error("stand-in config: emulator port is not valid");
  const accounts = firebase.accounts.map((item: FirebaseAccount) => ({ localId: text(item.localId, "account id"), email: text(item.email, "account email"), password: text(item.password, "account password"), claims: typeof item.claims === "object" && item.claims !== null ? item.claims : {} }));
  return { projectId: text(firebase.projectId, "project id"), emulatorPort, accounts };
}
export function parseStandInServerConfig(raw: string): StandInServerConfig {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("stand-in config is not JSON"); }
  const config = value as (Partial<StandInServerBase> & { provider?: unknown; supabase?: { jwtSecret?: unknown; accounts?: unknown }; auth0?: unknown; clerk?: unknown; firebase?: { projectId?: unknown; emulatorPort?: unknown; accounts?: unknown } }) | null;
  if (typeof config !== "object" || config === null || config.schema !== STANDIN_CONFIG_SCHEMA) throw new Error("stand-in config has the wrong schema");
  if (config.provider !== "supabase" && config.provider !== "auth0" && config.provider !== "clerk" && config.provider !== "firebase") throw new Error("stand-in config names a provider this image does not serve");
  if (!Number.isInteger(config.port) || (config.port as number) < 1 || (config.port as number) > 65535) throw new Error("stand-in config: port is not valid");
  const tls = config.tls === null || config.tls === undefined ? null : { certFile: text(config.tls.certFile, "tls certificate"), keyFile: text(config.tls.keyFile, "tls key") };
  const base = { schema: STANDIN_CONFIG_SCHEMA, port: config.port as number, publicOrigin: text(config.publicOrigin, "public origin"), tls } as const;
  switch (config.provider) {
    case "supabase": return { ...base, provider: "supabase", supabase: parseSupabaseSection(config.supabase) };
    case "auth0": return { ...base, provider: "auth0", auth0: parseAuth0Section(config.auth0) };
    case "clerk": return { ...base, provider: "clerk", clerk: parseClerkSection(config.clerk) };
    case "firebase": return { ...base, provider: "firebase", firebase: parseFirebaseSection(config.firebase, base.port) };
  }
}

const ISSUED_SCAN_BYTES = 256 * 1024;
/** Watches one answer on its way out (without changing it) and gives `issued` the credentials in it. Only the first 256 KB of the body are read. */
function noteIssued(response: ServerResponse, issued: (value: string) => void): void {
  const chunks: Buffer[] = []; let size = 0;
  let setCookie: string | readonly string[] | undefined; let location: string | undefined;
  const take = (chunk: unknown): void => { if (size >= ISSUED_SCAN_BYTES) return; const piece = typeof chunk === "string" ? Buffer.from(chunk) : chunk instanceof Uint8Array ? Buffer.from(chunk) : null; if (piece !== null) { chunks.push(piece); size += piece.length; } };
  const originalWriteHead = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;
  response.writeHead = ((...args: unknown[]): ServerResponse => {
    const headers = args.find((arg) => typeof arg === "object" && arg !== null && !Array.isArray(arg)) as Record<string, unknown> | undefined;
    for (const [name, value] of Object.entries(headers ?? {})) { if (name.toLowerCase() === "set-cookie") setCookie = value as string | string[]; if (name.toLowerCase() === "location") location = String(value); }
    return originalWriteHead(...args);
  });
  const originalWrite = response.write.bind(response) as (...args: unknown[]) => boolean;
  response.write = ((chunk: unknown, ...rest: unknown[]): boolean => { take(chunk); return originalWrite(chunk, ...rest); }) as typeof response.write;
  const originalEnd = response.end.bind(response) as (...args: unknown[]) => ServerResponse;
  response.end = ((chunk?: unknown, ...rest: unknown[]): ServerResponse => {
    if (typeof chunk !== "function") take(chunk);
    try {
      const header = (name: string): string | string[] | undefined => { const value = response.getHeader(name); return typeof value === "number" ? String(value) : value; };
      for (const value of issuedCredentials({ body: Buffer.concat(chunks).toString("utf8"), setCookie: setCookie ?? header("set-cookie"), location: location ?? (header("location") as string | undefined) })) issued(value);
    } catch { /* noting what was issued never changes the answer */ }
    return originalEnd(chunk, ...rest);
  }) as typeof response.end;
}

export type RunningStandIn = Readonly<{ server: Server; port: number; close(): Promise<void> }>;
/**
 * Starts the stand-in. `record` gets one line per request (method, path, status: never a body or a token). `host` is `0.0.0.0` in the container (its only network is the run's internal one) and
 * `127.0.0.1` in a test. `port: 0` picks a free one.
 */
export async function startStandInServer(config: StandInServerConfig, options: { host: string; /** A test's free port (0); the container always uses the config's. */ port?: number; record: (line: GoTrueLedgerLine) => void; readFile?: (path: string) => Buffer;
  /** Gets every credential the stand-in issues (a token, a code, a cookie value), as the answer leaves. The container writes them to a run-owned file so the host registers them as session secrets. */
  issued?: (value: string) => void }): Promise<RunningStandIn> {
  const handler = handlerFor(config, options.record, options.issued);
  const read = options.readFile ?? ((path: string) => readFileSync(path));
  const serve = (request: IncomingMessage, response: ServerResponse): void => { if (options.issued !== undefined) noteIssued(response, options.issued); void handler(request, response); };
  const server = config.tls === null ? createHttpServer(serve)
    : createHttpsServer({ cert: read(config.tls.certFile), key: read(config.tls.keyFile), minVersion: "TLSv1.2" }, serve);
  server.headersTimeout = 10_000; server.requestTimeout = 15_000; server.keepAliveTimeout = 5_000; server.maxHeadersCount = 50;
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(options.port ?? config.port, options.host, () => { server.off("error", fail); done(); }); });
  const address = server.address();
  return { server, port: typeof address === "object" && address !== null ? address.port : config.port, close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }) };
}

/** At most this many distinct credentials are written to `<provider>.issued` (a run signs a handful of accounts in a handful of times). */
const ISSUED_FILE_VALUES = 2000;
const EMULATOR_READY_TIMEOUT_MS = 60_000;
const EMULATOR_WATCH_MS = 1000;

/** Firebase's container main: the emulator first, then the run's accounts in it, then the front; the host sees `.ready` only when all three are up. If the emulator dies later the whole container exits, so the host reads "stand-in failed". */
async function startFirebase(config: FirebaseServerConfig, options: { out: string; host: string; record: StandInLedgerWriter; issued: (value: string) => void }): Promise<RunningStandIn> {
  const emulator: EmulatorProcess = await startAuthEmulator({ cli: FIREBASE_TOOLS_CLI, projectId: config.firebase.projectId, port: config.firebase.emulatorPort, workDir: join(options.out, "firebase"), timeoutMs: EMULATOR_READY_TIMEOUT_MS });
  try {
    await seedFirebaseAccounts(config.firebase);
    const running = await startStandInServer(config, { host: options.host, record: options.record, issued: options.issued });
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
  const record: StandInLedgerWriter = (line) => appendFileSync(ledger, `${JSON.stringify(line)}\n`);
  // A stand-in that outlives its run (a worker killed before it removed the container) ends itself: `ROVARA_STANDIN_LIFETIME_MS`, when the host gives one. Counted from the start, so one that never gets ready ends too.
  const lifetime = Number(environment.ROVARA_STANDIN_LIFETIME_MS);
  if (Number.isInteger(lifetime) && lifetime >= 1_000) setTimeout(() => process.exit(0), lifetime).unref();
  const issuedFile = join(out, `${config.provider}.issued`);
  const seen = new Set<string>();
  const issued = (value: string): void => { if (seen.size < ISSUED_FILE_VALUES && !seen.has(value)) { seen.add(value); appendFileSync(issuedFile, `${JSON.stringify(value)}\n`); } };
  // `0.0.0.0` on the e2e host (the container's only network is the run's internal one). On the hosted worker the container shares the task sandbox's network namespace, so it listens on loopback only (`ROVARA_STANDIN_HOST`).
  const host = environment.ROVARA_STANDIN_HOST === undefined ? "0.0.0.0" : text(environment.ROVARA_STANDIN_HOST, "ROVARA_STANDIN_HOST");
  const running = config.provider === "firebase" ? await startFirebase(config, { out, host, record, issued }) : await startStandInServer(config, { host, record, issued });
  writeFileSync(join(out, `${config.provider}.ready`), "ready\n");
  return running;
}
