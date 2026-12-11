import { mkdir, writeFile, chmod, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DockerCli } from "../host/docker-application-host.js";
import { openRegularFile } from "../host/regular-file.js";
import { createProviderBridge } from "./provider-bridge.js";
import { findRealProviderAddresses, realProviderOfHost } from "./provider-origins.js";
import { registerStandInSecrets } from "./standin-secrets.js";
import { mintStandInTls } from "./standin-tls.js";
import { StandInPlanRefused, type PreparedStandIn, type StandInAddresses, type StandInLedger, type StandInPlan, type StandInPlanInput, type StandInProvider, type StandInRefusal } from "./standin-contract.js";

/**
 * Lane R3-9: the stand-in slot on the e2e host. One Rovara container per provider, started from the executor image on the run's internal network ALONE (no default network, no published port, no
 * host mount but run-owned ones), with every capability dropped and the same limits as a mock. It is generic: a provider supplies a plan, this file does everything that is not Supabase.
 *
 * What it guarantees:
 *  - every key is made for the run and registered as a session secret before any container exists;
 *  - no secret is in any docker argument or in the stand-in's environment: values live in run-owned files, and the docker arguments name the files;
 *  - nothing is written outside the run's own directory (never the customer's tree), and the CA's private key is never written at all;
 *  - a real hosted service's address in the app's or the build's environment is refused before anything starts.
 */
const STANDIN_ENTRY_POINT = "/opt/agentx/packages/verifier/dist/hosted-auth/standin-main.js";
const CONFIG_MOUNT = "/standin/config.json";
const TLS_MOUNT = "/standin/tls";
const OUT_MOUNT = "/out/standin";
const CA_MOUNT = "/etc/rovara/standin-ca.pem";
const LEDGER_READ_BYTES = 1024 * 1024;
const READY_POLL_MS = 50;
const READY_TIMEOUT_MS = 15_000;
const ADMIN_TIMEOUT_MS = 30_000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export type StandInSlotInput = Readonly<{
  provider: StandInProvider;
  planInput: Omit<StandInPlanInput, "register">;
  docker: Pick<DockerCli, "run">;
  /** The run's own directory (the host's workspace for the run). Everything this slot writes is under `<runDir>/standin`. */
  runDir: string;
  executorImage: string;
  /** The run's `--internal` network. */
  network: string;
  /** The run's labels as `--label` flag pairs, so the host's cleanup and stale sweep remove this container with the rest. */
  labelArgs: readonly string[];
  /** The executor's session-secret register. */
  register(value: string): void;
  readyTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}>;
export type PrepareStandInResult = Readonly<{ ok: true; standIn: PreparedStandIn; plan: Pick<StandInPlan, "provider" | "alias" | "port" | "publicOrigin"> }> | Readonly<{ ok: false; reason: StandInRefusal | StandInPlanRefused["reason"] }>;

const limits = ["--memory", "128m", "--memory-swap", "128m", "--pids-limit", "64", "--cpus", "0.5"];

/** `NAME=value` lines for `docker run --env-file`. Names are plain identifiers and a value has no line break, so a line is exactly one variable and nothing is interpreted. */
function envFileText(environment: Readonly<Record<string, string>>): string {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(environment)) {
    if (!ENV_NAME.test(name) || /[\r\n\0]/.test(value)) throw new Error("a stand-in environment entry is not a plain NAME=value line");
    lines.push(`${name}=${value}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

export async function prepareStandIn(input: StandInSlotInput): Promise<PrepareStandInResult> {
  if (!SAFE_NAME.test(input.planInput.runId)) throw new Error("the run id is not a safe container name part");
  let plan: StandInPlan;
  try { plan = input.provider.plan({ ...input.planInput, register: input.register }); }
  catch (error) { if (error instanceof StandInPlanRefused) return { ok: false, reason: error.reason }; throw error; }
  // Everything made for the run is registered before a file or a container exists.
  registerStandInSecrets(input.register, plan.secrets);
  const sandboxed = (environment: Readonly<Record<string, string>>): StandInRefusal | null => (findRealProviderAddresses(environment).length > 0 ? "real-provider-address" : null);
  if (sandboxed(plan.runEnv) !== null || sandboxed(plan.buildEnv) !== null) return { ok: false, reason: "real-provider-address" };

  const dir = join(input.runDir, "standin");
  const outDir = join(dir, "out");
  const tlsDir = join(dir, "tls");
  const configPath = join(dir, "config.json");
  const appEnvPath = join(dir, "app.env");
  const buildEnvPath = join(dir, "build.env");
  const caPath = join(dir, "ca.pem");
  const name = `rovara-standin-${input.planInput.runId}-${plan.provider}`;
  const tls = plan.fixedHostnames.length > 0 ? mintStandInTls({ hostnames: plan.fixedHostnames }) : null;
  if (tls !== null) { input.register(tls.leafKeyPem); for (const line of tls.leafKeyPem.split("\n")) if (line.length >= 8 && !line.startsWith("-----")) input.register(line); }

  await mkdir(outDir, { recursive: true, mode: 0o777 });
  await chmod(dir, 0o755); await chmod(outDir, 0o777);
  const serverConfig = tls === null ? plan.serverConfig : { ...plan.serverConfig, port: 443, tls: { certFile: `${TLS_MOUNT}/leaf.pem`, keyFile: `${TLS_MOUNT}/leaf.key` } };
  await writeFile(configPath, JSON.stringify(serverConfig), { mode: 0o644 });
  const appEnvironment = tls === null ? plan.runEnv : { ...plan.runEnv, NODE_EXTRA_CA_CERTS: CA_MOUNT };
  await writeFile(appEnvPath, envFileText(appEnvironment), { mode: 0o644 });
  await writeFile(buildEnvPath, envFileText(plan.buildEnv), { mode: 0o644 });
  if (tls !== null) {
    await mkdir(tlsDir, { recursive: true, mode: 0o755 }); await chmod(tlsDir, 0o755);
    await writeFile(join(tlsDir, "leaf.pem"), tls.leafCertificatePem, { mode: 0o644 });
    await writeFile(join(tlsDir, "leaf.key"), tls.leafKeyPem, { mode: 0o644 });
    await writeFile(caPath, tls.caCertificatePem, { mode: 0o644 });
  }

  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = input.now ?? (() => Date.now());
  let address: string | null = null;
  let started = false;
  const contact = new Set<string>();
  let unservedPaths = 0;
  const bridge = createProviderBridge({ origins: plan.bridgeOrigins.map((origin) => ({ origin, target: () => `http://${address ?? "0.0.0.0"}:${plan.port}` })) });
  const standIn: PreparedStandIn = {
    provider: plan.provider, publicOrigin: plan.publicOrigin,
    envNames: Object.keys(plan.runEnv).sort(),
    buildDockerArgs: Object.keys(plan.buildEnv).length === 0 ? [] : ["--env-file", buildEnvPath],
    appDockerArgs: () => {
      if (address === null) throw new Error("the stand-in has not started");
      return ["--env-file", appEnvPath, "--add-host", `${plan.alias}:${address}`, ...plan.fixedHostnames.flatMap((host) => ["--add-host", `${host}:${address}`]),
        ...(tls === null ? [] : ["-v", `${caPath}:${CA_MOUNT}:ro`])];
    },
    browserBridge: bridge,
    mintSignIn: (roleRef) => plan.mintSignIn(roleRef),
    checkEnvironment: sandboxed,
    recordAppEgress: (host) => { if (realProviderOfHost(host) !== null || input.provider.realHosts.some((pattern) => pattern.test(host))) contact.add(host.toLowerCase()); },
    async start(signal): Promise<StandInAddresses | { refused: StandInRefusal }> {
      const created = await input.docker.run(["run", "-d", "--name", name, "--pull=never", "--cap-drop=ALL", "--security-opt", "no-new-privileges", ...input.labelArgs, "--network", input.network, "--network-alias", plan.alias,
        "--read-only", "--init", ...limits, "--user", "node", "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", ...(tls === null ? [] : ["--sysctl", "net.ipv4.ip_unprivileged_port_start=0"]),
        "-v", `${configPath}:${CONFIG_MOUNT}:ro`, ...(tls === null ? [] : ["-v", `${tlsDir}:${TLS_MOUNT}:ro`]), "-v", `${outDir}:${OUT_MOUNT}`,
        "-e", `ROVARA_STANDIN_CONFIG=${CONFIG_MOUNT}`, "-e", `ROVARA_STANDIN_OUT=${OUT_MOUNT}`, input.executorImage, "node", STANDIN_ENTRY_POINT], { signal, timeoutMs: ADMIN_TIMEOUT_MS });
      if (created.code !== 0) return { refused: "stand-in-failed" };
      started = true;
      const readyBy = now() + (input.readyTimeoutMs ?? READY_TIMEOUT_MS);
      for (;;) {
        if (signal.aborted) return { refused: "stand-in-not-ready" };
        const ready = await openRegularFile(join(outDir, `${plan.provider}.ready`)).then(async ({ handle }) => { await handle.close(); return true; }, () => false);
        const state = await input.docker.run(["inspect", "-f", "{{.State.Status}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name], { signal, timeoutMs: ADMIN_TIMEOUT_MS });
        const [status, ip] = state.stdout.trim().split(" ");
        if (state.code === 0 && status !== "running" && status !== "created") return { refused: "stand-in-failed" };
        if (ready && state.code === 0 && status === "running" && ip !== undefined && IPV4.test(ip)) { address = ip; return { ip }; }
        if (now() >= readyBy) return { refused: "stand-in-not-ready" };
        await sleep(READY_POLL_MS);
      }
    },
    async stop(signal): Promise<StandInLedger> {
      if (!started) return { requests: [], ok: false };
      const state = await input.docker.run(["inspect", "-f", "{{.State.Status}}", name], { signal, timeoutMs: ADMIN_TIMEOUT_MS });
      const wasRunning = state.code === 0 && state.stdout.trim() === "running";
      // Killed before the ledger is read, so nothing is appended while it is read; then removed (the host's own cleanup would too).
      await input.docker.run(["kill", name], { signal, timeoutMs: ADMIN_TIMEOUT_MS });
      let requests: { method: string; path: string; status: number }[] = []; let readable = true;
      try {
        const { handle, size } = await openRegularFile(join(outDir, `${plan.provider}.jsonl`));
        try {
          const length = Math.min(size, LEDGER_READ_BYTES); const buffer = Buffer.alloc(length);
          const { bytesRead } = await handle.read(buffer, 0, length, 0);
          requests = buffer.subarray(0, bytesRead).toString("utf8").split("\n").flatMap((line) => {
            try { const row = JSON.parse(line) as { method?: unknown; path?: unknown; status?: unknown }; return typeof row.method === "string" && typeof row.path === "string" && typeof row.status === "number" ? [{ method: row.method, path: row.path, status: row.status }] : []; }
            catch { return []; }
          });
          if (size > LEDGER_READ_BYTES) readable = false;
        } finally { await handle.close(); }
      } catch { readable = false; }
      unservedPaths = requests.filter((row) => row.status === 404).length;
      await input.docker.run(["rm", "-f", name], { signal, timeoutMs: ADMIN_TIMEOUT_MS });
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return { requests, ok: wasRunning && readable };
    },
    observations: () => ({ providerContact: [...new Set([...contact, ...bridge.blockedProviderHosts()])].sort(), unservedPaths }),
  };
  return { ok: true, standIn, plan: { provider: plan.provider, alias: plan.alias, port: plan.port, publicOrigin: plan.publicOrigin } };
}
