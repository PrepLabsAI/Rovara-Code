// Only the hosted worker path can issue a public machine hold. The reaper,
// reconciler, old dispatcher and Step Functions cannot mint or extend one.
import { agentXError, type WorkspaceSession } from "@agentx/contracts";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { isPublicCompany, PUBLIC_PAUSED, PUBLIC_POOL } from "../core/public-compute.js";
import { publicDeadline, publicWarning, readPublicPool, reconcilePublicPool, reservePublicMachine, STOP_GRACE, STOP_MARGIN, type PublicLease, type PublicPool } from "../core/public-pool.js";
import { MACHINE_VCPUS, slotMarkerKey } from "../core/machine-queue/ledger.js";
import { workspaceKey } from "../core/task-flow/keys.js";
import { readWorkspaceMeta } from "./worker-machines/workspace-company.js";

interface Table {
  tableName: string;
  documentClient: Pick<DynamoDBDocumentClient, "send">;
}
const paused = () => agentXError("RUNTIME_UNAVAILABLE", PUBLIC_PAUSED);
const read = async (db: Table) => (await db.documentClient.send(new GetCommand({ TableName: db.tableName, Key: PUBLIC_POOL, ConsistentRead: true }))).Item;

const replace = (db: Table, before: PublicPool, next: PublicPool) => ({
  Put: { TableName: db.tableName, Item: next,
    ConditionExpression: "#revision = :revision AND #enabled = :enabled AND #version = :version",
    ExpressionAttributeNames: { "#revision": "revision", "#enabled": "enabled", "#version": "version" },
    ExpressionAttributeValues: { ":revision": before.revision, ":enabled": before.enabled, ":version": before.version },
  },
});

export type PublicMachine = Pick<PublicLease, "companyId" | "workspaceId" | "generation">;

// The SESSION condition and these items are ONE transaction. A lost reply or
// race cannot install a hold for a generation that was never accepted.
export async function publicGenerationItems(db: Table, machine: PublicMachine, now: number, publicRuns: boolean) {
  if (!publicRuns || !isPublicCompany(machine.companyId)) throw paused();
  const row = readPublicPool(await read(db));
  const next = reservePublicMachine(row, machine, now);
  return [
    replace(db, row, next),
    { ConditionCheck: { TableName: db.tableName, Key: slotMarkerKey(machine.companyId, machine.workspaceId),
      ConditionExpression: "entityType = :slot AND #state = :running AND companyId = :company AND workspaceId = :workspace AND vcpu = :vcpu",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":slot": "MACHINE_SLOT", ":running": "running", ":company": machine.companyId, ":workspace": machine.workspaceId, ":vcpu": MACHINE_VCPUS } } },
    { ConditionCheck: { TableName: db.tableName, Key: workspaceKey(machine.companyId, machine.workspaceId),
      ConditionExpression: "companyId = :company AND orgId = :company AND #id = :workspace AND (publicStart = :task OR publicStart = :setup) AND attribute_type(activeOperationId, :string)",
      ExpressionAttributeNames: { "#id": "id" },
      ExpressionAttributeValues: { ":company": machine.companyId, ":workspace": machine.workspaceId, ":task": "task", ":setup": "setup", ":string": "S" } } },
  ];
}

export async function checkPublicMachine(db: Table, machine: PublicMachine, now: number, publicRuns: boolean): Promise<number> {
  if (!publicRuns) throw paused();
  return publicDeadline(readPublicPool(await read(db)), machine, now);
}

// A workspace's record says whose it is. An ordinary company's boot is never refused here: a record that is missing, unreadable, without a company or naming two ordinary companies boots as it did before public runs.
async function workspaceMeta(db: Table, workspaceId: string) {
  try { return await readWorkspaceMeta(db.documentClient, db.tableName, workspaceId); } catch { return undefined; }
}
// A record we cannot read, or one that names no company, does not hide a public workspace: its accepted generation holds a lease in the pool (the accept transaction writes both). Read leniently; a row that is absent or unreadable names nobody.
async function holdsLease(db: Table, workspaceId: string): Promise<boolean> {
  const row: { leases?: unknown } | undefined = await read(db);
  const leases = row?.leases;
  return Array.isArray(leases) && leases.some((entry) => (entry as { workspaceId?: unknown } | null)?.workspaceId === workspaceId);
}

const publicId = (value: unknown): value is string => typeof value === "string" && isPublicCompany(value);
// The public company a workspace belongs to, or undefined for an ordinary one. A record that names a public company inconsistently refuses.
async function publicCompanyOf(db: Table, workspaceId: string, meta: Awaited<ReturnType<typeof workspaceMeta>>): Promise<string | undefined> {
  const companyId = meta?.item["companyId"];
  const orgId = meta?.item["orgId"];
  if (!publicId(companyId) && !publicId(orgId)) {
    if (typeof companyId !== "string" && await holdsLease(db, workspaceId)) throw paused();
    return undefined;
  }
  if (!publicId(companyId) || (orgId !== undefined && orgId !== companyId)) throw paused();
  return companyId;
}

// Repeat the generation check immediately before issuing EC2 user data. The
// boot host arms its own watchdog even when the control plane is unreachable.
export async function guardedBoot(db: Table, workspaceId: string, generation: number, script: string, session: WorkspaceSession | undefined, publicRuns: boolean): Promise<string> {
  const meta = await workspaceMeta(db, workspaceId);
  const companyId = await publicCompanyOf(db, workspaceId, meta);
  if (companyId === undefined) return script;
  if (session?.state !== "PROVISIONING" || session.executionArn === undefined || session.generation !== generation || session.workspaceId !== workspaceId ||
      (meta?.item["publicStart"] !== "task" && meta?.item["publicStart"] !== "setup") || typeof meta.item["activeOperationId"] !== "string") throw paused();
  const until = await checkPublicMachine(db, { companyId, workspaceId, generation }, Date.now(), publicRuns);
  return [
    "#!/bin/bash",
    `remaining=$((${Math.floor(until / 1000)} - $(date -u +%s)))`,
    'if ((remaining <= 0)) || ! systemd-run --unit=rovara-public-cutoff --timer-property=AccuracySec=1s --on-active="${remaining}s" /usr/bin/systemctl poweroff; then',
    "  systemctl poweroff",
    "  exit 1",
    "fi",
    script.replace(/^#!.*\n/u, ""),
  ].join("\n");
}

export interface SweepInput {
  now: number;
  // The PublicRuns switch, read once by the function that calls the sweep (publicRunsOn).
  publicRuns: boolean;
  confirmedAt?: () => number;
  session: (id: string) => Promise<WorkspaceSession | undefined>;
  // Confirm that no EC2 instance remains for the generation. A FAILED
  // provisioning or a lost READY session is not sufficient proof by itself.
  gone: (lease: PublicLease) => Promise<boolean>;
  stop: (session: WorkspaceSession) => Promise<void>;
  warn: () => void;
  // A machine is still stopping after the end of its hold (inside the grace period, the pool stays open).
  slow: () => void;
  abandoned: (lease: PublicLease) => Promise<void>;
}

// A lost StartExecution reply can leave the generation without an ARN. Boot
// requires that ARN. Abandonment's conditional update must also see it absent.
async function checkProvisioning(input: SweepInput, session: WorkspaceSession, lease: PublicLease, stop: boolean): Promise<void> {
  if (session.instanceId !== undefined) {
    if (stop) await input.stop(session);
    return;
  }
  if (session.executionArn === undefined && input.now >= lease.from + 5 * 60_000) await input.abandoned(lease);
}

async function finishedLease(input: SweepInput, lease: PublicLease, enabled: boolean, ending: Set<string>): Promise<boolean> {
  const session = await input.session(lease.workspaceId);
  if (session?.workspaceId !== lease.workspaceId || session.generation !== lease.generation) throw paused();
  switch (session.state) {
    case "FAILED":
    case "STOPPED":
    case "DELETED": {
      // `gone` ends an instance that is still there. Until EC2 says it is, the machine is ending, not lost: the host's own cutoff often ends the session before the sweep does.
      const gone = await input.gone(lease);
      if (!gone) ending.add(lease.workspaceId);
      return gone;
    }
    case "PROVISIONING":
      await checkProvisioning(input, session, lease, !enabled || input.now >= lease.until - STOP_MARGIN);
      ending.add(lease.workspaceId); // Past its cutoff the machine was ended just above (or ends itself at boot); the provisioner needs up to its ten-minute probe window to say so.
      break;
    case "READY":
      if (!enabled || input.now >= lease.until - STOP_MARGIN) await input.stop(session);
      break;
    case "STOPPING":
    case "DELETING":
      ending.add(lease.workspaceId); // The existing lifecycle owns termination. Keep the reservation.
      break;
    default:
      throw paused();
  }
  return false;
}

// One failed read is retried once at once. Two in a row are a fault and page.
async function readPool(db: Table): Promise<Awaited<ReturnType<typeof read>>> {
  try { return await read(db); } catch { return read(db); }
}

// Past its end a hold is a fault, except a machine that is already ending: that one alarms and gets the grace period before the pool pauses.
function overdueFault(input: SweepInput, next: PublicPool, ending: ReadonlySet<string>): boolean {
  const overdue = next.leases.filter((entry) => input.now >= entry.until);
  const slow = overdue.filter((entry) => ending.has(entry.workspaceId) && input.now < entry.until + STOP_GRACE);
  if (slow.length > 0) input.slow();
  return overdue.length > slow.length;
}

export async function sweepPublicMachines(db: Table, input: SweepInput): Promise<void> {
  const raw = await readPool(db);
  if (raw === undefined && !input.publicRuns) return;
  const row = readPublicPool(raw);
  const finished = new Set<string>();
  const ending = new Set<string>();
  if (publicWarning(row, input.now)) input.warn();
  const enabled = row.enabled && input.publicRuns;
  let failed = false;
  for (const lease of row.leases) {
    try {
      if (await finishedLease(input, lease, enabled, ending)) finished.add(lease.workspaceId);
    } catch { failed = true; }
  }
  let next = reconcilePublicPool(row, finished, input.confirmedAt?.() ?? input.now);
  if (overdueFault(input, next, ending)) failed = true;
  if (failed && row.enabled) next = { ...next, enabled: false, revision: row.revision + 1 };
  if (next !== row) await db.documentClient.send(new TransactWriteCommand({ TransactItems: [replace(db, row, next)] }));
  if (failed) throw paused();
}
