// NETWORK-B slice 2: the machine's egress gate, set per invocation (replaces the S3-only sandbox-egress-allow.ts).
//
// The gateway (contracts egress-gateway-source.ts, host mode) judges every name a sandbox asks for by ONE small file it reads on every decision: `egress-policy.json` in /var/lib/rovara-egress, a folder only this worker can write (sandbox-egress.sh makes it,
// owned by the worker's user, read-only in the gateway; no sandbox mounts it). This keeper is the file's only writer. What it writes comes from the invocation (`egressPolicy`, which the broker computed from the invocation's kind and the project's list):
// `open` for a Get ready run's own invocations, `restricted` (the base list plus the project's own addresses) for everything else.
//
//   - BEFORE any agent command of an invocation runs, `begin` has put that invocation's policy in place (written, renamed, read back). When it cannot, it throws and the invocation does not run: the file would be unknown, and it might still say `open`.
//   - The machine is open only while EVERY invocation running on it is open. A task that starts beside a Get ready run closes the machine for both; when an open policy is closed, `begin` also waits a moment so the gateway has cut the tunnels that
//     were opened under it (it sweeps twice a second) before the new invocation's first command.
//   - `end` takes the invocation's policy back: with nothing left running the file says restricted, no project hosts. A restarted worker does the same at boot (`reset`), and an `open` file carries a `notAfter`, so a worker that died cannot leave the
//     machine open either.
//   - A host that is not on a gateway-mode EC2 worker (a laptop, `bridge`) has no gate: nothing here does anything.
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { EGRESS_OPEN_HEARTBEAT_MS, agentXError, normalizeEgressPolicy, policyFileOf, RESTRICTED_NO_HOSTS, type EgressPolicy, type WorkerInvocation } from "@agentx/contracts";
import { createDockerCli, type DockerCli } from "./docker-cli.js";
import { gatewayEgressFromEnvironment, sandboxNetworkFromEnvironment } from "./task-sandbox.js";
import { EGRESS_GATEWAY_LABEL, isPinnedEgressGateway, pinnedEgressGatewayId } from "./workspace-containers.js";

/** Fixed: the gateway reads exactly this folder; nothing in the environment or the project can name another. */
export const EGRESS_POLICY_DIRECTORY = "/var/lib/rovara-egress";
export const EGRESS_POLICY_FILE_NAME = "egress-policy.json";
export const EGRESS_POLICY_FILE = `${EGRESS_POLICY_DIRECTORY}/${EGRESS_POLICY_FILE_NAME}`;
/** After an open policy is closed: the gateway sweeps its live tunnels twice a second, so a pause of two sweeps means none opened under `open` is left. */
export const EGRESS_SWITCH_SETTLE_MS = 1000;
export const EGRESS_POLICY_WRITE_FAILED = "this machine's network rules could not be set, so Rovara did not run this step";

/** The invocation kinds that run code (and so may start a command in a sandbox): the policy is set for these and for nothing else. A cancel, a close or a resume must never change what a running invocation was given. */
const POLICY_KINDS: ReadonlySet<string> = new Set(["project-setup-smoke", "prepare", "task", "publish", "maintain"]);

/** The policy an invocation carries; none (an older broker, a kind that carries none) is closed with no project addresses. */
export function egressPolicyOf(invocation: Pick<WorkerInvocation, "payload">): EgressPolicy {
  const payload = invocation.payload as { egressPolicy?: unknown };
  return normalizeEgressPolicy(payload.egressPolicy);
}

/** What the machine gets while the given invocations run: open only when there is at least one and every one is open; the project addresses of all of them (one machine serves one project). */
export function combineEgressPolicies(policies: readonly EgressPolicy[]): EgressPolicy {
  if (policies.length === 0) return RESTRICTED_NO_HOSTS;
  const hosts = [...new Set(policies.flatMap((policy) => policy.hosts))].sort();
  const blocked = [...new Set(policies.flatMap((policy) => policy.blocked ?? []))].sort();
  return { phase: policies.every((policy) => policy.phase === "open") ? "open" : "restricted", hosts, ...(blocked.length === 0 ? {} : { blocked }) };
}

/** What the keeper needs to know about a container attached to the sandbox network. `createdMs` is when it was created (undefined: unknown, which counts as before). `gatewayLabel` is the value of the gateway's creation label (`rovara.sandbox-egress`), empty when it has none. */
export interface SandboxMember { readonly id: string; readonly name: string; readonly task: string; readonly createdMs: number | undefined; readonly gatewayLabel?: string }
const DOCKER_TIMEOUT_MS = 20_000;

/** The running containers attached to the sandbox network, with the `agentx.task` and gateway labels and their creation time. Throws when Docker cannot say (the caller then does not open). */
export async function listSandboxNetworkMembers(docker: DockerCli, network: string): Promise<SandboxMember[]> {
  const listed = await docker.run(["ps", "--no-trunc", "--filter", `network=${network}`, "--format", `{{.ID}}\t{{.Names}}\t{{.Label "agentx.task"}}\t{{.Label "${EGRESS_GATEWAY_LABEL}"}}`], { timeoutMs: DOCKER_TIMEOUT_MS });
  if (listed.exitCode !== 0) throw new Error("docker ps failed");
  const rows = listed.stdout.split("\n").map((line) => line.trimEnd()).filter((line) => line !== "").map((line) => line.split("\t"));
  if (rows.length === 0) return [];
  const inspected = await docker.run(["inspect", "--format", "{{.Id}}\t{{.Created}}", ...rows.map(([id]) => id!)], { timeoutMs: DOCKER_TIMEOUT_MS });
  if (inspected.exitCode !== 0) throw new Error("docker inspect failed");
  const created = new Map(inspected.stdout.split("\n").filter((line) => line.trim() !== "").map((line) => { const [id, at] = line.trim().split("\t"); return [id!, Date.parse(at ?? "")] as const; }));
  return rows.map(([id, name, task, gatewayLabel]) => ({ id: id!, name: name ?? "", task: task ?? "", gatewayLabel: gatewayLabel ?? "", createdMs: Number.isFinite(created.get(id!)) ? created.get(id!) : undefined }));
}

export interface EgressPolicyKeeperOptions {
  /** Test seam: who is on the sandbox network. Production asks Docker (`listSandboxNetworkMembers`). */
  sandboxMembers?: () => Promise<readonly SandboxMember[]>;
  environment?: NodeJS.ProcessEnv;
  /** Test seam; production uses the fixed folder. */
  directory?: string;
  now?: () => number;
  /** Test seam: the pause after an open policy is closed. */
  settle?: (milliseconds: number) => Promise<void>;
  onDiagnostic?: (event: string) => void;
  /** Test seam: the timer that renews an open lease. */
  timer?: { start(run: () => void, milliseconds: number): () => void };
  /** Test seam: the full container ID of the gateway this worker pinned at boot (main.ts `pinEgressGateway`); production reads that pin. None pinned: nothing counts as the gateway. */
  gatewayId?: () => string | undefined;
}

export class EgressPolicyKeeper {
  private readonly active = new Map<string, EgressPolicy>();
  private lastPhase: EgressPolicy["phase"] | undefined;
  private queue: Promise<void> = Promise.resolve();
  private readonly environment: NodeJS.ProcessEnv;
  private readonly directory: string;
  private readonly now: () => number;
  private readonly settle: (milliseconds: number) => Promise<void>;
  private readonly onDiagnostic: (event: string) => void;
  private readonly timer: { start(run: () => void, milliseconds: number): () => void };
  private stopHeartbeat: (() => void) | undefined;
  /** The operation ids of the invocations running now (a container labelled with one of them is the run's own). The workspace id is NOT here: a sandbox of an earlier invocation of this workspace carries it too (round 4, N1). */
  private readonly owners = new Map<string, string>();
  /** Containers the Get ready session itself made (seen while it was open, even after an invocation ended), so a dev container made by its first invocation is still its own in its second (round 4, N2). Cleared by any restricted invocation and by another workspace. */
  private readonly knownOwn = new Set<string>();
  private sessionWorkspace: string | undefined;
  /** When the machine first wanted to be open (an open invocation began): what the guard measures "created before" against; cleared when no open invocation runs. */
  private intentSince: number | undefined;
  private readonly sandboxMembers: () => Promise<readonly SandboxMember[]>;
  private readonly gatewayId: () => string | undefined;

  constructor(options: EgressPolicyKeeperOptions = {}) {
    this.environment = options.environment ?? process.env;
    this.directory = options.directory ?? EGRESS_POLICY_DIRECTORY;
    this.now = options.now ?? Date.now;
    this.settle = options.settle ?? ((milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); }));
    this.gatewayId = options.gatewayId ?? pinnedEgressGatewayId;
    this.onDiagnostic = options.onDiagnostic ?? (() => undefined);
    this.sandboxMembers = options.sandboxMembers ?? (() => listSandboxNetworkMembers(createDockerCli(), sandboxNetworkFromEnvironment(this.environment) ?? "rovara-snet"));
    this.timer = options.timer ?? { start: (run, milliseconds) => { const handle = setInterval(run, milliseconds); handle.unref(); return () => { clearInterval(handle); }; } };
  }

  /** Whether this worker has a gate to set (a gateway-mode EC2 worker). */
  get enabled(): boolean { return gatewayEgressFromEnvironment(this.environment); }

  private get file(): string { return `${this.directory}/${EGRESS_POLICY_FILE_NAME}`; }

  /** Writes the file (temporary file, rename, read back) or throws. The folder must be a real directory, never a link. */
  private async write(policy: EgressPolicy): Promise<void> {
    const folder = await lstat(this.directory);
    if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error("the egress folder is not a directory");
    const text = `${JSON.stringify(policyFileOf(policy, this.now()))}\n`;
    const temporary = `${this.file}.${String(process.pid)}.tmp`;
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, this.file);
    if ((await readFile(this.file, "utf8")) !== text) throw new Error("the egress policy file did not read back");
  }

  /** Puts the combined policy of everything now running in place; serialised, so two writes never interleave. */
  private apply(): Promise<void> {
    const run = async (): Promise<void> => {
      const wanted = combineEgressPolicies([...this.active.values()]);
      if (wanted.phase === "open") this.intentSince ??= this.now(); else this.intentSince = undefined;
      // The machine opens only when nothing foreign is on the sandbox network (rechecked at every renewal); otherwise it stays restricted with the same project hosts.
      const policy = wanted.phase === "open" && await this.foreignOnSandboxNetwork() ? { ...wanted, phase: "restricted" as const } : wanted;
      const closing = this.lastPhase === "open" && policy.phase !== "open";
      try {
        await this.write(policy);
      } catch (error) {
        // The file may still say something older: take it away (a missing file reads as closed) and say it did not work.
        this.lastPhase = undefined;
        this.keepLease(false);
        await rm(this.file, { force: true }).catch(() => undefined);
        throw error;
      }
      this.lastPhase = policy.phase;
      // The lease keeps being renewed while an open invocation runs, even when a foreign container holds the machine restricted: the renewal is where it opens again once the container is gone.
      this.keepLease(wanted.phase === "open");
      if (closing) await this.settle(EGRESS_SWITCH_SETTLE_MS);
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * M1 guard (owner 2026-11-30, PER-SANDBOX-POOLING-DESIGN "now"): the policy is per machine, so the open phase may apply only when every container on the sandbox network belongs to the Get ready run itself. A container that is not the
   * gateway, carries no label of an invocation that is running, and was created before the machine opened (a dev container an earlier invocation left, a process that outlived its step) keeps the machine restricted. If Docker cannot say,
   * the answer is "foreign": fail closed. Containers the open invocation makes itself are created after it began, so they pass.
   */
  private async foreignOnSandboxNetwork(): Promise<boolean> {
    let members: readonly SandboxMember[];
    try { members = await this.sandboxMembers(); } catch { this.onDiagnostic("egress.policy.sandbox_network_unreadable"); return true; }
    const foreign = members.filter((member) => !this.isOwn(member));
    if (foreign.length > 0) this.onDiagnostic("egress.policy.open_refused_foreign_container");
    else members.forEach((member) => { if (!this.isGateway(member)) this.knownOwn.add(member.id); });
    return foreign.length > 0;
  }

  /**
   * Whether a container on the sandbox network is the Get ready run's own: the gateway (`isGateway`: the pinned ID, never the name alone; with no pin nothing is the gateway, so the machine stays restricted); one the session already made (`knownOwn`); one labelled with the operation id of an invocation that is running (the workspace id does not count: an earlier
   * invocation's sandbox carries it); or one created after the machine first wanted to open. A label on a container made before that moment proves nothing, so a label is checked together with the creation time when there is one.
   */
  private isOwn(member: SandboxMember): boolean {
    if (this.isGateway(member) || this.knownOwn.has(member.id)) return true;
    const since = this.intentSince ?? this.now();
    const created = member.createdMs !== undefined && member.createdMs >= since;
    const labelled = member.task !== "" && [...this.owners.keys()].some((operation) => member.task.includes(operation));
    return created || (labelled && member.createdMs === undefined);
  }

  /** The gateway this worker pinned at boot: the exact full container ID, the creation label and the exact name (the same test the container sweep uses). No pin: false, so nothing is trusted as the gateway (fail closed). */
  private isGateway(member: SandboxMember): boolean {
    return isPinnedEgressGateway({ id: member.id, names: [`/${member.name}`], labels: { [EGRESS_GATEWAY_LABEL]: member.gatewayLabel ?? "" }, state: "running" }, this.gatewayId());
  }

  /** At the end of an open invocation: the containers that are its own now are remembered for the session's next invocation (N2). Best effort: a Docker answer that does not come only means the next invocation starts without them. */
  private async rememberOwn(): Promise<void> {
    try { for (const member of await this.sandboxMembers()) if (this.isOwn(member) && !this.isGateway(member)) this.knownOwn.add(member.id); } catch { /* the guard of the next invocation decides on what it sees */ }
  }

  /**
   * The open lease (round 2, F2): while the machine is open the file is rewritten every EGRESS_OPEN_HEARTBEAT_MS, and the gateway reads an open file only until its `notAfter` (EGRESS_OPEN_MAX_MS ahead). A worker that dies, hangs or
   * reboots stops renewing, and the machine is restricted within the lease. A renewal that cannot be written removes the file (closed) and stops.
   */
  private keepLease(open: boolean): void {
    if (!open) { this.stopHeartbeat?.(); this.stopHeartbeat = undefined; return; }
    if (this.stopHeartbeat !== undefined) return;
    this.stopHeartbeat = this.timer.start(() => {
      this.apply().catch(() => { this.onDiagnostic("egress.policy.lease_failed"); });
    }, EGRESS_OPEN_HEARTBEAT_MS);
  }

  /**
   * Sets this invocation's policy before anything of it runs. Resolves with the function that takes it back. Throws (the invocation must not run) when the file cannot be written; the file is then removed, which reads as closed.
   * A kind that runs no code, and a worker without a gate, get a no-op.
   */
  async begin(invocation: Pick<WorkerInvocation, "kind" | "operationId" | "payload"> & { workspaceId?: string }): Promise<() => Promise<void>> {
    if (!this.enabled || !POLICY_KINDS.has(invocation.kind)) return async () => undefined;
    const id = invocation.operationId;
    this.active.set(id, egressPolicyOf(invocation));
    this.owners.set(id, id);
    const mine = this.active.get(id)!;
    if (mine.phase === "open") {
      // Another workspace's Get ready starts from nothing. (Same workspace: the session goes on.)
      if (this.sessionWorkspace !== invocation.workspaceId) this.knownOwn.clear();
      this.sessionWorkspace = invocation.workspaceId;
    } else {
      // A restricted invocation may leave anything on the network: nothing is remembered across it.
      this.knownOwn.clear();
      this.sessionWorkspace = undefined;
    }
    try {
      await this.apply();
    } catch {
      this.active.delete(id);
      this.owners.delete(id);
      this.onDiagnostic("egress.policy.write_failed");
      throw agentXError("RUNTIME_UNAVAILABLE", EGRESS_POLICY_WRITE_FAILED);
    }
    return async () => {
      if (this.active.get(id)?.phase === "open") await this.rememberOwn();
      this.owners.delete(id);
      if (!this.active.delete(id)) return;
      await this.apply().catch(() => { this.onDiagnostic("egress.policy.release_failed"); });
    };
  }

  /** At boot: nothing runs yet, so the machine is closed with no project addresses, whatever an earlier worker left. A folder that cannot be written is removed's problem: the gateway reads a missing or unreadable file as closed. */
  async reset(): Promise<"reset" | "skipped" | "failed"> {
    if (!this.enabled) return "skipped";
    this.active.clear();
    this.owners.clear();
    this.knownOwn.clear();
    this.sessionWorkspace = undefined;
    try {
      await this.apply();
      return "reset";
    } catch {
      this.onDiagnostic("egress.policy.reset_failed");
      return "failed";
    }
  }
}

/** Runs `run` under the invocation's policy: set before, taken back after (also when it throws). */
export async function withEgressPolicy<T>(keeper: EgressPolicyKeeper, invocation: Pick<WorkerInvocation, "kind" | "operationId" | "payload"> & { workspaceId?: string }, run: () => Promise<T>): Promise<T> {
  const end = await keeper.begin(invocation);
  try {
    return await run();
  } finally {
    await end();
  }
}
