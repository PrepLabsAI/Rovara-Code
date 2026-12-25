// Only the hosted worker path can issue a public machine hold. The reaper,
// reconciler, old dispatcher and Step Functions cannot mint or extend one.
import { agentXError, type WorkspaceSession } from "@agentx/contracts";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { isPublicCompany, PUBLIC_PAUSED, PUBLIC_POOL } from "../core/public-compute.js";
import { publicDeadline, publicWarning, readPublicPool, reconcilePublicPool, reservePublicMachine, STOP_MARGIN, type PublicLease, type PublicPool } from "../core/public-pool.js";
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
export async function publicGenerationItems(db: Table, machine: PublicMachine, now: number) {
  if (process.env["ROVARA_PUBLIC_RUNS"] !== "on" || !isPublicCompany(machine.companyId)) throw paused();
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

export async function checkPublicMachine(db: Table, machine: PublicMachine, now: number): Promise<number> {
  if (process.env["ROVARA_PUBLIC_RUNS"] !== "on") throw paused();
  return publicDeadline(readPublicPool(await read(db)), machine, now);
}

// Repeat the generation check immediately before issuing EC2 user data. The
// boot host arms its own watchdog even when the control plane is unreachable.
export async function guardedBoot(db: Table, workspaceId: string, generation: number, script: string, session: WorkspaceSession | undefined): Promise<string> {
  const meta = await readWorkspaceMeta(db.documentClient, db.tableName, workspaceId);
  const companyId = meta?.item["companyId"];
  if (typeof companyId !== "string" || (meta?.item["orgId"] !== undefined && meta.item["orgId"] !== companyId)) throw paused();
  if (!isPublicCompany(companyId)) return script;
  if (session?.state !== "PROVISIONING" || session.executionArn === undefined || session.generation !== generation || session.workspaceId !== workspaceId ||
      (meta?.item["publicStart"] !== "task" && meta?.item["publicStart"] !== "setup") || typeof meta.item["activeOperationId"] !== "string") throw paused();
  const until = await checkPublicMachine(db, { companyId, workspaceId, generation }, Date.now());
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
  confirmedAt?: () => number;
  session: (id: string) => Promise<WorkspaceSession | undefined>;
  // Confirm that no EC2 instance remains for the generation. A FAILED
  // provisioning or a lost READY session is not sufficient proof by itself.
  gone: (lease: PublicLease) => Promise<boolean>;
  stop: (session: WorkspaceSession) => Promise<void>;
  warn: () => void;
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

async function finishedLease(input: SweepInput, lease: PublicLease, enabled: boolean): Promise<boolean> {
  const session = await input.session(lease.workspaceId);
  if (session?.workspaceId !== lease.workspaceId || session.generation !== lease.generation) throw paused();
  switch (session.state) {
    case "FAILED":
    case "STOPPED":
    case "DELETED":
      return input.gone(lease);
    case "PROVISIONING":
      await checkProvisioning(input, session, lease, !enabled || input.now >= lease.until - STOP_MARGIN);
      break;
    case "READY":
      if (!enabled || input.now >= lease.until - STOP_MARGIN) await input.stop(session);
      break;
    case "STOPPING":
    case "DELETING":
      break; // The existing lifecycle owns termination. Keep the reservation.
    default:
      throw paused();
  }
  return false;
}

export async function sweepPublicMachines(db: Table, input: SweepInput): Promise<void> {
  const raw = await read(db);
  if (raw === undefined && process.env["ROVARA_PUBLIC_RUNS"] !== "on") return;
  const row = readPublicPool(raw);
  const finished = new Set<string>();
  if (publicWarning(row, input.now)) input.warn();
  const enabled = row.enabled && process.env["ROVARA_PUBLIC_RUNS"] === "on";
  let failed = false;
  for (const lease of row.leases) {
    try {
      if (await finishedLease(input, lease, enabled)) finished.add(lease.workspaceId);
    } catch { failed = true; }
  }
  let next = reconcilePublicPool(row, finished, input.confirmedAt?.() ?? input.now);
  if (next.leases.some((entry) => input.now >= entry.until)) failed = true;
  if (failed && row.enabled) next = { ...next, enabled: false, revision: row.revision + 1 };
  if (next !== row) await db.documentClient.send(new TransactWriteCommand({ TransactItems: [replace(db, row, next)] }));
  if (failed) throw paused();
}
