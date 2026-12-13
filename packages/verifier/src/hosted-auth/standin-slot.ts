import { mkdir, writeFile, chmod, chown, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DockerCli } from "../host/docker-application-host.js";
import { openRegularFile } from "../host/regular-file.js";
import { createProviderBridge, type ProviderBridgeInput } from "./provider-bridge.js";
import { findRealProviderAddresses, realProviderOfHost } from "./provider-origins.js";
import { MIN_REGISTERABLE_SECRET_LENGTH, registerStandInSecrets } from "./standin-secrets.js";
import { mintStandInTls, type StandInTls } from "./standin-tls.js";
import { StandInPlanRefused, type PreparedStandIn, type StandInAddresses, type StandInLedger, type StandInPlan, type StandInPlanInput, type StandInProvider, type StandInRefusal, type StandInRuntime } from "./standin-contract.js";

/**
 * Lane R3-9: the stand-in slot on the e2e host. One Rovara container per provider, started from the executor image on the run's internal network ALONE (no default network, no published port, no
 * host mount but run-owned ones), with every capability dropped and the same limits as a mock. It is generic: a provider supplies a plan, this file does everything that is not Supabase.
 *
 * What it guarantees:
 *  - every key is made for the run and registered as a session secret before any container exists;
 *  - no secret is in any docker argument or in the stand-in's environment: values live in run-owned files, and the docker arguments name the files;
 *  - nothing is written outside the run's own directory (never the customer's tree), and the CA's private key is never written at all;
 *  - a real hosted service's address in the environment the PLAN sets (the app's and the build's) is refused before anything starts. The recipe's OWN environment is not seen here: the runner (R3-2)
 *    MUST call `checkStandInEnvironment` (or `PreparedStandIn.checkEnvironment`) on the merged recipe environment before it starts the app, and refuse the run when it answers;
 *  - every credential the stand-in issues (ID, access and refresh tokens, codes, session cookies) is registered as a session secret here: from the browser's answers as they are given, and from the
 *    container's own `<provider>.issued` file when `registerIssued` runs (the runner calls it between steps; `stop` calls it last). The executor's browser-storage registration is not relied on;
 *  - the run's config file (it holds the JWT secret and passwords) is deleted when the stand-in stops, and also when it never started or failed to start.
 */
const STANDIN_ENTRY_POINT = "/opt/agentx/packages/verifier/dist/hosted-auth/standin-main.js";
const CONFIG_MOUNT = "/standin/config.json";
const TLS_MOUNT = "/standin/tls";
const OUT_MOUNT = "/out/standin";
const TLS_PORT = 443;
const CA_MOUNT = "/etc/rovara/standin-ca.pem";
const LEDGER_READ_BYTES = 1024 * 1024;
const ISSUED_READ_BYTES = 4 * 1024 * 1024;
const READY_POLL_MS = 50;
const READY_TIMEOUT_MS = 15_000;
const ADMIN_TIMEOUT_MS = 30_000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const LOOPBACK = "127.0.0.1";
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export type StandInSlotInput = Readonly<{
  provider: StandInProvider;
  planInput: Omit<StandInPlanInput, "register">;
  docker: Pick<DockerCli, "run">;
  /** The run's own directory (the host's workspace for the run). Everything this slot writes is under `<runDir>/standin`. */
  runDir: string;
  executorImage: string;
  /**
   * Where the stand-in runs. A name: the run's `--internal` network (the e2e host: the app is a container on it and reaches the stand-in by its alias). `{ joins }`: the container of a task sandbox whose network namespace the stand-in
   * shares and nothing else (the hosted worker: the app is a process of that sandbox). The stand-in then listens on loopback only, and the caller gives the plan `host: "127.0.0.1"`; a plan that needs a fixed provider name
   * over TLS is refused (`not-served-here`: no name or certificate authority can be given to a sandbox process from here).
   */
  network: string | Readonly<{ joins: string }>;
  /** The stand-in ends itself after this long, whatever the host did (a worker killed before it removed the container). */
  lifetimeMs?: number;
  /** The run's labels as `--label` flag pairs, so the host's cleanup and stale sweep remove this container with the rest. */
  labelArgs: readonly string[];
  /** The executor's session-secret register. */
  register(value: string): void;
  readyTimeoutMs?: number;
  /**
   * The user the container runs as (docker's `--user`). Default `node`, the image's own user, which suits a host that is root (the run's files are handed to it) or runs as uid 1000. A host that runs as any other user
   * passes its own `uid:gid`, because the run's files are readable by their owner alone (0600 in a 0700 folder).
   */
  runAsUser?: string;
  /** Test seam: the bridge's transport (the executor uses the bridge's own: global fetch for http, the run-CA-only https request for a TLS stand-in). */
  bridgeFetch?: ProviderBridgeInput["fetchImpl"];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}>;
export type PrepareStandInResult = Readonly<{ ok: true; standIn: PreparedStandIn; plan: Pick<StandInPlan, "provider" | "alias" | "port" | "publicOrigin"> }> | Readonly<{ ok: false; reason: StandInRefusal | StandInPlanRefused["reason"] }>;

const DEFAULT_RUNTIME: StandInRuntime = { memoryMb: 128, pids: 64, cpus: 0.5, readyTimeoutMs: READY_TIMEOUT_MS };
/** The most a provider may ask for (R3-11: an emulator beside a node front needs about 200 MB). */
const MAX_RUNTIME: StandInRuntime = { memoryMb: 512, pids: 256, cpus: 1, readyTimeoutMs: 90_000 };
/** The provider's runtime, each field clamped between the default and the cap. */
export function runtimeOf(plan: Pick<StandInPlan, "runtime">): StandInRuntime {
  const pick = (name: keyof StandInRuntime): number => { const asked = plan.runtime?.[name]; return typeof asked === "number" && Number.isFinite(asked) && asked > 0 ? Math.min(Math.max(asked, DEFAULT_RUNTIME[name]), MAX_RUNTIME[name]) : DEFAULT_RUNTIME[name]; };
  return { memoryMb: Math.floor(pick("memoryMb")), pids: Math.floor(pick("pids")), cpus: pick("cpus"), readyTimeoutMs: Math.floor(pick("readyTimeoutMs")) };
}
const limitsOf = (plan: StandInPlan): string[] => { const runtime = runtimeOf(plan); return ["--memory", `${runtime.memoryMb}m`, "--memory-swap", `${runtime.memoryMb}m`, "--pids-limit", String(runtime.pids), "--cpus", String(runtime.cpus)]; };

/** The name the stand-in's certificate carries for a bridged origin: the origin's own host when the leaf names it, else the leaf's first name (every name on it is the same stand-in). */
const tlsServerNameFor = (origin: string, tls: StandInTls): string => { const host = new URL(origin).hostname.toLowerCase(); return tls.hostnames.includes(host) ? host : tls.hostnames[0]!; };

/** `NAME=value` lines for `docker run --env-file`. Names are plain identifiers and a value has no line break, so a line is exactly one variable and nothing is interpreted. */
function envFileText(environment: Readonly<Record<string, string>>): string {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(environment)) {
    if (!ENV_NAME.test(name) || /[\r\n\0]/.test(value)) throw new Error("a stand-in environment entry is not a plain NAME=value line");
    lines.push(`${name}=${value}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

type Layout = Readonly<{ dir: string; outDir: string; tlsDir: string; configPath: string; appEnvPath: string; buildEnvPath: string; caPath: string }>;
const layoutOf = (runDir: string): Layout => {
  const dir = join(runDir, "standin");
  return { dir, outDir: join(dir, "out"), tlsDir: join(dir, "tls"), configPath: join(dir, "config.json"), appEnvPath: join(dir, "app.env"), buildEnvPath: join(dir, "build.env"), caPath: join(dir, "ca.pem") };
};

/** The container's user in the stand-in image (`node`): the owner of the run's files when the host runs as root, so that the container can read them. */
const NODE_UID = 1000;
const NODE_GID = 1000;

/**
 * Writes the run's files, all under `<runDir>/standin`: the container's config (with the signing secret and the passwords), the app's and the build's env files, the TLS leaf key and certificates when a fixed name is served.
 * Every file is 0600 and every folder 0700, owned by whoever runs the container (a host that is root hands them to the image's `node` user; any other host runs the container as its own user, `runAsUser`): no other user of
 * the host reads a secret of the run.
 */
async function writeRunFiles(layout: Layout, plan: StandInPlan, tls: StandInTls | null, owner: Owner): Promise<void> {
  const secretFile = async (path: string, content: string): Promise<void> => { await writeFile(path, content, { mode: 0o600 }); await chmod(path, 0o600); await give(path, owner); };
  const folder = async (path: string): Promise<void> => { await mkdir(path, { recursive: true, mode: 0o700 }); await chmod(path, 0o700); await give(path, owner); };
  await folder(layout.dir); await folder(layout.outDir);
  const serverConfig = tls === null ? plan.serverConfig : { ...plan.serverConfig, port: TLS_PORT, tls: { certFile: `${TLS_MOUNT}/leaf.pem`, keyFile: `${TLS_MOUNT}/leaf.key` } };
  await secretFile(layout.configPath, JSON.stringify(serverConfig));
  await secretFile(layout.appEnvPath, envFileText(tls === null ? plan.runEnv : { ...plan.runEnv, NODE_EXTRA_CA_CERTS: CA_MOUNT }));
  await secretFile(layout.buildEnvPath, envFileText(plan.buildEnv));
  if (tls === null) return;
  await folder(layout.tlsDir);
  await secretFile(join(layout.tlsDir, "leaf.pem"), tls.leafCertificatePem);
  await secretFile(join(layout.tlsDir, "leaf.key"), tls.leafKeyPem);
  await secretFile(layout.caPath, tls.caCertificatePem);
}

type Owner = Readonly<{ uid: number; gid: number }> | null;
/** Hands a path to the container's user, when the host is root (a non-root host runs the container as itself, so the files are already its own). */
async function give(path: string, owner: Owner): Promise<void> { if (owner !== null) await chown(path, owner.uid, owner.gid); }
/** The owner the run's files are given: the image's `node` user when this process is root and the container runs as `node`; else nobody (the files stay this process's own). */
const ownerOf = (runAsUser: string): Owner => (typeof process.getuid === "function" && process.getuid() === 0 && runAsUser === "node" ? { uid: NODE_UID, gid: NODE_GID } : null);

/** The `docker run` of the stand-in: the run's internal network alone, every capability dropped, a read-only root, small limits, the node user, mounts only from the run's own directory, and a path (never a value) in the environment. */
function standInRunArgs(input: StandInSlotInput, plan: StandInPlan, layout: Layout, name: string, withTls: boolean): string[] {
  const joined = typeof input.network === "string" ? undefined : input.network.joins;
  // On the sandbox's own namespace there is no network of the container's own: no alias, no sysctl (docker refuses one), loopback only.
  const placement = joined === undefined
    ? ["--network", input.network as string, "--network-alias", plan.alias]
    : ["--network", `container:${joined}`, "-e", "ROVARA_STANDIN_HOST=127.0.0.1", ...(input.lifetimeMs === undefined ? [] : ["-e", `ROVARA_STANDIN_LIFETIME_MS=${String(Math.floor(input.lifetimeMs))}`])];
  return ["run", "-d", ...(joined === undefined ? [] : ["--rm"]), "--name", name, "--pull=never", "--cap-drop=ALL", "--security-opt", "no-new-privileges", ...input.labelArgs, ...placement,
    "--read-only", "--init", ...limitsOf(plan), "--user", input.runAsUser ?? "node", ...(joined === undefined ? ["--sysctl", "net.ipv6.conf.all.disable_ipv6=1", ...(withTls ? ["--sysctl", "net.ipv4.ip_unprivileged_port_start=0"] : [])] : []),
    "-v", `${layout.configPath}:${CONFIG_MOUNT}:ro`, ...(withTls ? ["-v", `${layout.tlsDir}:${TLS_MOUNT}:ro`] : []), "-v", `${layout.outDir}:${OUT_MOUNT}`,
    "-e", `ROVARA_STANDIN_CONFIG=${CONFIG_MOUNT}`, "-e", `ROVARA_STANDIN_OUT=${OUT_MOUNT}`, input.executorImage, "node", STANDIN_ENTRY_POINT];
}

type LedgerRow = { method: string; path: string; status: number };
/** The ledger the container wrote, read from an open regular file and bounded. `readable` is false when it could not be read whole. */
async function readLedger(path: string): Promise<{ requests: LedgerRow[]; readable: boolean }> {
  try {
    const { handle, size } = await openRegularFile(path);
    try {
      const length = Math.min(size, LEDGER_READ_BYTES); const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, 0);
      const requests = buffer.subarray(0, bytesRead).toString("utf8").split("\n").flatMap((line): LedgerRow[] => {
        try { const row = JSON.parse(line) as Partial<LedgerRow>; return typeof row.method === "string" && typeof row.path === "string" && typeof row.status === "number" ? [{ method: row.method, path: row.path, status: row.status }] : []; } catch { return []; }
      });
      return { requests, readable: size <= LEDGER_READ_BYTES };
    } finally { await handle.close(); }
  } catch { return { requests: [], readable: false }; }
}

/** What `docker inspect` of the stand-in says: its status and its address (a container on the sandbox's own namespace has none of its own: it is on loopback), or "gone" when it is not there or not running. */
function containerSeen(network: StandInSlotInput["network"], state: { code: number; stdout: string }): "gone" | { status: string; ip: string | undefined } {
  const [status, ip] = state.stdout.trim().split(" ");
  if (state.code !== 0 || (status !== "running" && status !== "created")) return "gone";
  return { status, ip: typeof network === "string" ? ip : LOOPBACK };
}

/** Waits for the container's `.ready` file (written last) and an address on the run network; refuses when it died or the time ran out. */
async function waitUntilReady(input: StandInSlotInput, layout: Layout, plan: StandInPlan, name: string, signal: AbortSignal): Promise<StandInAddresses | { refused: StandInRefusal }> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = input.now ?? (() => Date.now());
  const readyBy = now() + (input.readyTimeoutMs ?? runtimeOf(plan).readyTimeoutMs);
  for (;;) {
    if (signal.aborted) return { refused: "stand-in-not-ready" };
    const ready = await openRegularFile(join(layout.outDir, `${plan.provider}.ready`)).then(async ({ handle }) => { await handle.close(); return true; }, () => false);
    const state = await input.docker.run(["inspect", "-f", "{{.State.Status}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name], { signal, timeoutMs: ADMIN_TIMEOUT_MS });
    const seen = containerSeen(input.network, state);
    // A container that is gone (the hosted one is removed as it exits) or not running is a stand-in that failed.
    if (seen === "gone") return { refused: "stand-in-failed" };
    if (ready && seen.status === "running" && seen.ip !== undefined && IPV4.test(seen.ip)) return { ip: seen.ip };
    if (now() >= readyBy) return { refused: "stand-in-not-ready" };
    await sleep(READY_POLL_MS);
  }
}

const refusedEnvironment = (environment: Readonly<Record<string, string>>): StandInRefusal | null => (findRealProviderAddresses(environment).length > 0 ? "real-provider-address" : null);
/** The check the runner calls on the recipe's merged environment, before anything starts: `"real-provider-address"` when a value names a real hosted service (a name and a host are reported by `findRealProviderAddresses`, never a value). */
export const checkStandInEnvironment = refusedEnvironment;

/**
 * The credentials the container noted (`<provider>.issued`, one JSON string per line), read from an open regular file. No file is "nothing issued"; a file that cannot be read whole (too large, not a regular file, not readable)
 * THROWS: a credential that was issued and could not be registered is a value the run's output scans would not know, so the caller fails the run ("couldn't check") instead of carrying on.
 */
async function readIssued(path: string): Promise<string[]> {
  let opened: Awaited<ReturnType<typeof openRegularFile>>;
  try { opened = await openRegularFile(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const { handle, size } = opened;
  try {
    if (size > ISSUED_READ_BYTES) throw new Error("the issued-credentials file is larger than can be read whole");
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    return buffer.subarray(0, bytesRead).toString("utf8").split("\n").flatMap((line): string[] => { try { const value: unknown = JSON.parse(line); return typeof value === "string" ? [value] : []; } catch { return []; } });
  } finally { await handle.close(); }
}

/** The leaf key of the run's TLS, whole and line by line (a line printed alone is still the key's own bytes). */
function registerLeafKey(register: (value: string) => void, leafKeyPem: string): void {
  register(leafKeyPem);
  for (const line of leafKeyPem.split("\n")) if (line.length >= 8 && !line.startsWith("-----")) register(line);
}

export async function prepareStandIn(input: StandInSlotInput): Promise<PrepareStandInResult> {
  if (!SAFE_NAME.test(input.planInput.runId)) throw new Error("the run id is not a safe container name part");
  let plan: StandInPlan;
  try { plan = input.provider.plan({ ...input.planInput, register: input.register }); }
  catch (error) { if (error instanceof StandInPlanRefused) return { ok: false, reason: error.reason }; throw error; }
  // Everything made for the run is registered before a file or a container exists.
  registerStandInSecrets(input.register, plan.secrets);
  if (refusedEnvironment(plan.runEnv) !== null || refusedEnvironment(plan.buildEnv) !== null) return { ok: false, reason: "real-provider-address" };

  // A fixed provider name over TLS needs a name and a certificate authority the app trusts: not something a process of the sandbox can be given from here.
  if (typeof input.network !== "string" && plan.fixedHostnames.length > 0) return { ok: false, reason: "not-served-here" };

  const layout = layoutOf(input.runDir);
  const name = `rovara-standin-${input.planInput.runId}-${plan.provider}`;
  const tls = plan.fixedHostnames.length > 0 ? mintStandInTls({ hostnames: plan.fixedHostnames }) : null;
  if (tls !== null) registerLeafKey(input.register, tls.leafKeyPem);
  await writeRunFiles(layout, plan, tls, ownerOf(input.runAsUser ?? "node"));

  let address: string | null = null;
  let started = false;
  const contact = new Set<string>();
  let unservedPaths = 0;
  // A stand-in that serves a fixed provider name does it over TLS on 443 (see `writeRunFiles`): the bridge then speaks https to its address and trusts the run's authority alone, for the name the leaf carries.
  const issuedSeen = new Set<string>();
  const registerIssued = (value: string): void => { if (value.length >= MIN_REGISTERABLE_SECRET_LENGTH && !issuedSeen.has(value)) { issuedSeen.add(value); input.register(value); } };
  const bridge = createProviderBridge({ onIssued: registerIssued, ...(input.bridgeFetch === undefined ? {} : { fetchImpl: input.bridgeFetch }), origins: plan.bridgeOrigins.map((origin) => tls === null ? ({ origin, target: () => (address === null ? null : `http://${address}:${plan.port}`) })
    : ({ origin, target: () => (address === null ? null : `https://${address}:${TLS_PORT}`), trust: { caPem: tls.caCertificatePem, serverName: tlsServerNameFor(origin, tls) } })) });
  const standIn: PreparedStandIn = {
    provider: plan.provider, publicOrigin: plan.publicOrigin,
    envNames: Object.keys(plan.runEnv).sort(),
    appEnvironment: () => ({ ...plan.runEnv }),
    bridgeOrigins: plan.bridgeOrigins,
    buildDockerArgs: Object.keys(plan.buildEnv).length === 0 ? [] : ["--env-file", layout.buildEnvPath],
    appDockerArgs: () => {
      if (address === null) throw new Error("the stand-in has not started");
      return ["--env-file", layout.appEnvPath, "--add-host", `${plan.alias}:${address}`, ...plan.fixedHostnames.flatMap((host) => ["--add-host", `${host}:${address}`]), ...(tls === null ? [] : ["-v", `${layout.caPath}:${CA_MOUNT}:ro`])];
    },
    browserBridge: bridge,
    mintSignIn: (roleRef) => plan.mintSignIn(roleRef),
    checkEnvironment: refusedEnvironment,
    // Rejects when the container's issued credentials cannot be read whole: the caller fails the run, it never carries on with values the scans do not know.
    registerIssued: async () => { const before = issuedSeen.size; for (const value of await readIssued(join(layout.outDir, `${plan.provider}.issued`))) registerIssued(value); return issuedSeen.size - before; },
    recordAppEgress: (host) => { if (realProviderOfHost(host) !== null || input.provider.realHosts.some((pattern) => pattern.test(host))) contact.add(host.toLowerCase()); },
    async start(signal): Promise<StandInAddresses | { refused: StandInRefusal }> {
      const created = await input.docker.run(standInRunArgs(input, plan, layout, name, tls !== null), { signal, timeoutMs: ADMIN_TIMEOUT_MS });
      if (created.code !== 0) {
        // A `docker run -d` that timed out or was stopped may still have made the container: it is removed by its name, so a stand-in the run never saw start is not left running.
        await input.docker.run(["rm", "-f", name], { signal: new AbortController().signal, timeoutMs: ADMIN_TIMEOUT_MS }).catch(() => undefined);
        await rm(layout.configPath, { force: true }).catch(() => undefined);
        return { refused: "stand-in-failed" };
      }
      started = true;
      const ready = await waitUntilReady(input, layout, plan, name, signal);
      if ("ip" in ready) address = ready.ip;
      return ready;
    },
    async stop(signal): Promise<StandInLedger> {
      if (!started) { await rm(layout.dir, { recursive: true, force: true }).catch(() => undefined); return { requests: [], ok: false }; }
      const state = await input.docker.run(["inspect", "-f", "{{.State.Status}}", name], { signal, timeoutMs: ADMIN_TIMEOUT_MS });
      const wasRunning = state.code === 0 && state.stdout.trim() === "running";
      // Killed before the ledger is read, so nothing is appended while it is read; then removed (the host's own cleanup would too).
      await input.docker.run(["kill", name], { signal, timeoutMs: ADMIN_TIMEOUT_MS });
      const { requests, readable } = await readLedger(join(layout.outDir, `${plan.provider}.jsonl`));
      const issuedRegistered = await readIssued(join(layout.outDir, `${plan.provider}.issued`)).then((values) => { for (const value of values) registerIssued(value); return true; }, () => false);
      unservedPaths = requests.filter((row) => row.status === 404).length;
      await input.docker.run(["rm", "-f", name], { signal, timeoutMs: ADMIN_TIMEOUT_MS });
      await rm(layout.dir, { recursive: true, force: true }).catch(() => undefined);
      return { requests, ok: wasRunning && readable, issuedRegistered };
    },
    observations: () => ({ providerContact: [...new Set([...contact, ...bridge.blockedProviderHosts()])].sort(), unservedPaths }),
  };
  return { ok: true, standIn, plan: { provider: plan.provider, alias: plan.alias, port: plan.port, publicOrigin: plan.publicOrigin } };
}
