import { request } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { agentXError } from "@agentx/contracts";
import { isMaskVolumeName } from "./workspace-state.js";
import { workspaceProcessScope, type WorkspaceProcessScope } from "./workspace-processes.js";
import { gatewayEgressFromEnvironment, sandboxNetworkFromEnvironment } from "./task-sandbox.js";

/**
 * Before a push token exists, every container other than the worker's own is removed (stopped and deleted).
 *
 * On EC2 workers task code runs in a container: the project's dev container, or the task sandbox (task-sandbox.ts, R56)
 * for a project without one. Stopping the worker's processes (workspace-processes.ts) does not reach a container. The
 * sandbox is removed when its operation ends; this sweep is the backstop. The instance serves this one workspace, and
 * boot.sh starts exactly one container, the worker (`agentx-worker`). So the only container allowed to stay is the worker's own, known by its container ID
 * as the worker itself reads it from /proc (never by a name or label, which any container can copy). Everything else
 * goes: the workspace's dev containers (the devcontainer CLI labels each with `devcontainer.local_folder`, the
 * repository folder in this workspace, and finds or recreates it on the next `devcontainer up`) and any other container,
 * running or stopped (a stopped one can be restarted).
 *
 * The one exception is the sandbox egress gateway of a gateway-mode EC2 worker (sandbox-egress.sh): it is the task network's only name server and only exit, so a sweep that removed it would leave every later step with no DNS (INFRA-BETA-1202,
 * `uv sync` exit 2). It is kept by an identity a task cannot copy: the worker pins the gateway's full container ID at boot, before any task code runs (`pinEgressGateway`), and the sweep keeps only the container with that exact ID that also carries
 * Rovara's creation label and the gateway's exact name. A container made by a task with the same name or label has another ID and is removed; the name cannot be reused while the real gateway lives, and if it is gone the check below fails. After
 * the sweep the worker checks, from a fresh listing, that the pinned gateway is running on exactly its two networks, that the task network is still internal (no route but the gateway), and that nothing else is attached to it: any other
 * answer fails closed.
 *
 * Fails closed (RUNTIME_UNAVAILABLE), so nothing is pushed, when the socket is mounted but Docker does not answer, when
 * the worker cannot tell which container is its own, or when a container cannot be removed. Outside the worker
 * container (a developer machine, tests) it does nothing: the containers there are not the worker's to remove. In the
 * worker container without a Docker socket (no dev container support), it logs that it skipped.
 */

/** The devcontainer CLI's label for the folder a dev container was started for. */
export const WORKSPACE_FOLDER_LABEL = "devcontainer.local_folder";
export const DOCKER_SOCKET_PATH = "/var/run/docker.sock";
/** The egress gateway as sandbox-egress.sh creates it: this exact name and this label (`docker create --name rovara-egw --label rovara.sandbox-egress=gateway`). Neither proves identity alone: the pinned container ID does. */
export const EGRESS_GATEWAY_NAME = "/rovara-egw";
export const EGRESS_GATEWAY_LABEL = "rovara.sandbox-egress";
export const EGRESS_GATEWAY_LABEL_VALUE = "gateway";
/** The gateway's second network (sandbox-egress.sh SE_OUTER_NET); the task network is `AGENTX_SANDBOX_NETWORK`. */
export const EGRESS_OUTER_NETWORK = "rovara-xnet";
const DOCKER_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface DockerContainer {
  id: string;
  names: string[];
  labels: Record<string, string>;
  state: string;
  /** The names of the networks it is attached to, when Docker's list says (the gateway check reads it). */
  networks?: string[];
}

/** What the gateway check needs of a network. */
export interface DockerNetwork {
  /** Docker's `Internal`: no route out of the network but through a container attached to both it and another. */
  internal: boolean;
  /** The full IDs of the containers attached to it. */
  containerIds: string[];
}

export interface DockerApi {
  /** Every container, stopped ones included. */
  listContainers(): Promise<DockerContainer[]>;
  /** Stops (SIGKILL) and deletes a container; one already gone counts as removed. */
  removeContainer(id: string): Promise<void>;
  /** One network, for the gateway check. */
  inspectNetwork?(name: string): Promise<DockerNetwork>;
  /** The names of the volumes. */
  listVolumes?(): Promise<string[]>;
  /** Deletes a volume; one already gone counts as removed. */
  removeVolume?(name: string): Promise<void>;
}

export interface SweepWorkspaceContainersOptions {
  rootPath: string;
  scope?: WorkspaceProcessScope;
  /** Test seams. */
  docker?: DockerApi;
  socketMounted?: () => Promise<boolean>;
  selfContainerId?: () => Promise<string | undefined>;
  log?: (event: Record<string, unknown>) => void;
  rounds?: number;
  /** Whether this process is inside the worker's container (workspace-processes.ts). */
  inContainer?: () => boolean;
  /** Test seam: the egress gateway this worker keeps; production reads the environment and the ID pinned at boot. */
  egressGateway?: EgressGatewaySetting;
}

/** `enabled`: a gateway-mode EC2 worker (the sweep must keep and check the gateway). `id`: the full container ID pinned at boot. */
export interface EgressGatewaySetting {
  enabled: boolean;
  id?: string | undefined;
  innerNetwork?: string | undefined;
  outerNetwork?: string | undefined;
}

let pinnedGatewayId: string | undefined;

/** Whether a listed container is the gateway this worker pinned: the exact full ID, plus Rovara's label and the exact name (all three, never one). */
export function isPinnedEgressGateway(entry: DockerContainer, gatewayId: string | undefined): boolean {
  return gatewayId !== undefined && entry.id === gatewayId
    && entry.labels[EGRESS_GATEWAY_LABEL] === EGRESS_GATEWAY_LABEL_VALUE
    && entry.names.length === 1 && entry.names[0] === EGRESS_GATEWAY_NAME;
}

/**
 * At worker boot (main.ts), before any task code can run: reads the gateway's container ID from Docker and keeps it for the sweeps of this process. Exactly one container may look like the gateway (name, label, running, on exactly the two networks);
 * none, or more than one, pins nothing, and a sweep then fails closed instead of guessing.
 */
export async function pinEgressGateway(options: { docker?: DockerApi; innerNetwork?: string; outerNetwork?: string } = {}): Promise<"pinned" | "none" | "ambiguous"> {
  const docker = options.docker ?? dockerSocketApi(DOCKER_SOCKET_PATH);
  const wanted = [options.innerNetwork ?? sandboxNetworkFromEnvironment() ?? "rovara-snet", options.outerNetwork ?? EGRESS_OUTER_NETWORK].sort();
  const candidates = (await docker.listContainers()).filter((entry) => entry.labels[EGRESS_GATEWAY_LABEL] === EGRESS_GATEWAY_LABEL_VALUE && entry.names.length === 1 && entry.names[0] === EGRESS_GATEWAY_NAME
    && entry.state === "running" && sameNetworks(entry.networks, wanted));
  pinnedGatewayId = candidates.length === 1 ? candidates[0]!.id : undefined;
  return candidates.length === 1 ? "pinned" : candidates.length === 0 ? "none" : "ambiguous";
}

/** The ID this process pinned (for tests and diagnostics). */
export function pinnedEgressGatewayId(): string | undefined { return pinnedGatewayId; }
export function resetPinnedEgressGatewayForTest(): void { pinnedGatewayId = undefined; }

function sameNetworks(networks: readonly string[] | undefined, wanted: readonly string[]): boolean {
  return networks !== undefined && networks.length === wanted.length && [...networks].sort().every((name, index) => name === wanted[index]);
}

function gatewaySetting(options: SweepWorkspaceContainersOptions): EgressGatewaySetting {
  if (options.egressGateway !== undefined) return options.egressGateway;
  return { enabled: gatewayEgressFromEnvironment(), id: pinnedGatewayId, innerNetwork: sandboxNetworkFromEnvironment() ?? "rovara-snet", outerNetwork: EGRESS_OUTER_NETWORK };
}

/** The pinned gateway is gone from Docker's list (removed or re-created under a new ID), or this worker never pinned one: only a restart pins the new one. */
const GATEWAY_REPLACED = "Rovara stopped here: the internet gateway was replaced; restart needed";
const GATEWAY_LOST = "Rovara could not confirm the sandbox egress gateway is still running with the task network behind it, so it did not continue";

/** After the sweep: the pinned gateway is running on exactly its two networks, the task network is still internal, and only the gateway (or the worker itself) is attached to it. Anything else throws. */
async function assertEgressGateway(docker: DockerApi, containers: readonly DockerContainer[], setting: EgressGatewaySetting, selfId: string): Promise<void> {
  const inner = setting.innerNetwork ?? "rovara-snet";
  const wanted = [inner, setting.outerNetwork ?? EGRESS_OUTER_NETWORK].sort();
  const gateway = containers.find((entry) => isPinnedEgressGateway(entry, setting.id));
  if (gateway === undefined) throw agentXError("RUNTIME_UNAVAILABLE", GATEWAY_REPLACED);
  if (gateway.state !== "running" || !sameNetworks(gateway.networks, wanted) || docker.inspectNetwork === undefined) throw agentXError("RUNTIME_UNAVAILABLE", GATEWAY_LOST);
  let network: DockerNetwork;
  try { network = await docker.inspectNetwork(inner); } catch { throw agentXError("RUNTIME_UNAVAILABLE", GATEWAY_LOST); }
  if (!network.internal || network.containerIds.some((id) => id !== gateway.id && id !== selfId)) throw agentXError("RUNTIME_UNAVAILABLE", GATEWAY_LOST);
}

/** The containers to remove: all but the worker's own, each marked when the devcontainer CLI started it for this workspace. */
export function containersToRemove(
  containers: readonly DockerContainer[],
  input: { selfId: string; rootPath: string; gatewayId?: string | undefined },
): Array<DockerContainer & { workspace: boolean }> {
  const root = resolve(input.rootPath);
  return containers.filter((entry) => entry.id !== input.selfId && !isPinnedEgressGateway(entry, input.gatewayId)).map((entry) => {
    const folder = entry.labels[WORKSPACE_FOLDER_LABEL];
    const fromRoot = folder === undefined ? ".." : relative(root, resolve(folder));
    return { ...entry, workspace: fromRoot === "" || (!fromRoot.startsWith("..") && !isAbsolute(fromRoot)) };
  });
}

/**
 * Removes every container but the worker's own, then lists again until none is left: a container may start another as
 * it is removed. Returns how many it removed.
 */
export async function sweepWorkspaceContainers(options: SweepWorkspaceContainersOptions): Promise<{ removed: number }> {
  const scope = options.scope ?? workspaceProcessScope(process.env, options.inContainer);
  const log = options.log ?? ((event: Record<string, unknown>) => console.log(JSON.stringify({ component: "worker", ...event })));
  if (scope !== "container") return { removed: 0 };
  if (!(await (options.socketMounted ?? (() => socketMounted(DOCKER_SOCKET_PATH)))())) {
    log({ event: "publish.containers.skipped", reason: "no Docker socket is mounted in the worker container" });
    return { removed: 0 };
  }
  const docker = options.docker ?? dockerSocketApi(DOCKER_SOCKET_PATH);
  const selfId = await (options.selfContainerId ?? ownContainerId)().catch(() => undefined);
  if (selfId === undefined) {
    throw agentXError("RUNTIME_UNAVAILABLE", "Rovara could not identify its own container in Docker, so it could not check for containers left from the workspace and did not push");
  }
  const gateway = gatewaySetting(options);
  if (gateway.enabled && gateway.id === undefined) throw agentXError("RUNTIME_UNAVAILABLE", GATEWAY_REPLACED);
  const rounds = options.rounds ?? 6;
  let removed = 0;
  for (let round = 0; round < rounds; round += 1) {
    const containers = await listWithSelf(docker, selfId);
    const found = containersToRemove(containers, { selfId, rootPath: options.rootPath, gatewayId: gateway.enabled ? gateway.id : undefined });
    if (found.length === 0) {
      if (gateway.enabled) await assertEgressGateway(docker, containers, gateway, selfId);
      await removeMaskVolumes(docker, log);
      return { removed };
    }
    await removeAll(docker, found);
    removed += found.length;
    log({
      event: "publish.containers.removed",
      workspace: found.filter((entry) => entry.workspace).length,
      other: found.filter((entry) => !entry.workspace).length,
      containers: found.map((entry) => ({ id: entry.id.slice(0, 12), name: entry.names[0], state: entry.state })),
    });
  }
  throw agentXError("RUNTIME_UNAVAILABLE", "Rovara kept finding new containers started from the workspace, so it did not push");
}

/** Every container, which must include the worker's own: Docker not answering, or the worker's container missing, fails closed. */
async function listWithSelf(docker: DockerApi, selfId: string): Promise<DockerContainer[]> {
  let containers: DockerContainer[];
  try {
    containers = await docker.listContainers();
  } catch (error) {
    throw agentXError("RUNTIME_UNAVAILABLE", `Rovara could not reach Docker to check for containers left from the workspace, so it did not push: ${errorMessage(error)}`.slice(0, 512));
  }
  if (!containers.some((entry) => entry.id === selfId)) {
    throw agentXError("RUNTIME_UNAVAILABLE", "Rovara could not find its own container in Docker's list, so it did not push");
  }
  return containers;
}

/** Removes each, stopping at the first that cannot be removed. */
async function removeAll(docker: DockerApi, found: readonly DockerContainer[]): Promise<void> {
  for (const entry of found) {
    try {
      await docker.removeContainer(entry.id);
    } catch (error) {
      const name = entry.names[0]?.replace(/^\//u, "") ?? entry.id.slice(0, 12);
      throw agentXError("RUNTIME_UNAVAILABLE", `Rovara could not remove the container ${name} left from the workspace (${errorMessage(error)}), so it did not push`.slice(0, 512));
    }
  }
}

/**
 * Once no container but the worker's is left, nothing uses a dev container's mask volumes (workspace-state.ts), so they go
 * too. A volume that cannot be removed is logged and left: the next sweep and the worker's startup try again.
 */
async function removeMaskVolumes(docker: DockerApi, log: (event: Record<string, unknown>) => void): Promise<void> {
  if (docker.listVolumes === undefined || docker.removeVolume === undefined) return;
  let names: string[];
  try {
    names = (await docker.listVolumes()).filter(isMaskVolumeName);
  } catch (error) {
    log({ event: "publish.volumes.remove.failed", reason: errorMessage(error).slice(0, 200) });
    return;
  }
  let removed = 0;
  for (const name of names) {
    try {
      await docker.removeVolume(name);
      removed += 1;
    } catch (error) {
      log({ event: "publish.volumes.remove.failed", volume: name, reason: errorMessage(error).slice(0, 200) });
    }
  }
  if (removed > 0) log({ event: "publish.volumes.removed", volumes: removed });
}

/**
 * The worker's own container ID: Docker bind-mounts the container's resolv.conf, hostname and hosts files from
 * `<data root>/containers/<ID>/`, which /proc/self/mountinfo shows; a cgroup v1 host also names it in /proc/self/cgroup.
 * Undefined unless exactly one ID is found.
 */
export function containerIdFromProcFiles(files: { mountinfo: string; cgroup: string }): string | undefined {
  const ids = new Set<string>();
  for (const line of files.mountinfo.split("\n")) {
    // Field 4 is the mount's root within its filesystem.
    const root = line.split(" ")[3];
    const match = root === undefined ? null : /\/containers\/([0-9a-f]{64})\/(?:resolv\.conf|hostname|hosts)$/u.exec(root);
    if (match?.[1] !== undefined) ids.add(match[1]);
  }
  if (ids.size === 0) {
    for (const match of files.cgroup.matchAll(/\/docker[/-]([0-9a-f]{64})(?:\.scope)?$/gmu)) if (match[1] !== undefined) ids.add(match[1]);
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

async function ownContainerId(): Promise<string | undefined> {
  const [mountinfo, cgroup] = await Promise.all([
    readFile("/proc/self/mountinfo", "utf8").catch(() => ""),
    readFile("/proc/self/cgroup", "utf8").catch(() => ""),
  ]);
  return containerIdFromProcFiles({ mountinfo, cgroup });
}

async function socketMounted(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isSocket() === true;
}

/** Docker's Engine API over its Unix socket. */
export function dockerSocketApi(socketPath: string, timeoutMs = DOCKER_TIMEOUT_MS): DockerApi {
  return {
    async listContainers() {
      const response = await dockerRequest(socketPath, "GET", "/containers/json?all=1", timeoutMs);
      if (response.status !== 200) throw new Error(`Docker answered ${response.status}: ${dockerMessage(response.body)}`);
      const parsed: unknown = JSON.parse(response.body);
      if (!Array.isArray(parsed)) throw new Error("Docker's container list is not a list");
      return parsed.map((entry: unknown) => {
        const value = entry as { Id?: unknown; Names?: unknown; Labels?: unknown; State?: unknown };
        if (typeof value.Id !== "string") throw new Error("Docker listed a container without an ID");
        return {
          id: value.Id,
          names: Array.isArray(value.Names) ? value.Names.filter((name): name is string => typeof name === "string") : [],
          labels: value.Labels !== null && typeof value.Labels === "object"
            ? Object.fromEntries(Object.entries(value.Labels).filter((label): label is [string, string] => typeof label[1] === "string"))
            : {},
          state: typeof value.State === "string" ? value.State : "",
          ...networksOf((entry as { NetworkSettings?: unknown }).NetworkSettings),
        };
      });
    },
    async inspectNetwork(name) {
      const response = await dockerRequest(socketPath, "GET", `/networks/${encodeURIComponent(name)}`, timeoutMs);
      if (response.status !== 200) throw new Error(`Docker answered ${response.status}: ${dockerMessage(response.body)}`);
      const parsed = JSON.parse(response.body) as { Internal?: unknown; Containers?: unknown };
      const members = parsed.Containers !== null && typeof parsed.Containers === "object" ? Object.keys(parsed.Containers) : [];
      return { internal: parsed.Internal === true, containerIds: members };
    },
    async listVolumes() {
      const response = await dockerRequest(socketPath, "GET", `/volumes?filters=${encodeURIComponent(JSON.stringify({ name: ["agentx-"] }))}`, timeoutMs);
      if (response.status !== 200) throw new Error(`Docker answered ${response.status}: ${dockerMessage(response.body)}`);
      const parsed = JSON.parse(response.body) as { Volumes?: unknown };
      return Array.isArray(parsed.Volumes)
        ? parsed.Volumes.flatMap((entry: unknown) => (typeof (entry as { Name?: unknown } | null)?.Name === "string" ? [(entry as { Name: string }).Name] : []))
        : [];
    },
    async removeVolume(name) {
      const response = await dockerRequest(socketPath, "DELETE", `/volumes/${encodeURIComponent(name)}`, timeoutMs);
      if (response.status === 204 || response.status === 200 || response.status === 404) return;
      throw new Error(`Docker answered ${response.status}: ${dockerMessage(response.body)}`);
    },
    async removeContainer(id) {
      const response = await dockerRequest(socketPath, "DELETE", `/containers/${encodeURIComponent(id)}?force=1`, timeoutMs);
      if (response.status === 204 || response.status === 200 || response.status === 404) return;
      throw new Error(`Docker answered ${response.status}: ${dockerMessage(response.body)}`);
    },
  };
}

/** The network names of a listed container, when Docker's list carries them (absent: no `networks` key at all). */
function networksOf(settings: unknown): { networks?: string[] } {
  const networks = settings !== null && typeof settings === "object" ? (settings as { Networks?: unknown }).Networks : undefined;
  return networks !== null && typeof networks === "object" ? { networks: Object.keys(networks) } : {};
}

function dockerRequest(socketPath: string, method: string, path: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolveRequest, reject) => {
    const outgoing = request({ socketPath, method, path, headers: { host: "docker" }, timeout: timeoutMs }, (incoming) => {
      const chunks: Buffer[] = [];
      let size = 0;
      incoming.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          incoming.destroy(new Error("Docker's answer is too large"));
          return;
        }
        chunks.push(chunk);
      });
      incoming.on("error", reject);
      incoming.on("end", () => resolveRequest({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    outgoing.on("timeout", () => outgoing.destroy(new Error(`Docker did not answer within ${timeoutMs / 1_000} s`)));
    outgoing.on("error", reject);
    outgoing.end();
  });
}

function dockerMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed.message === "string") return parsed.message.slice(0, 300);
  } catch {
    // Not JSON: the body itself.
  }
  return body.slice(0, 300);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
