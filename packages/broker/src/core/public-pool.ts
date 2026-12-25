// One bounded compare-and-swap row for the pilot cohort. All machine generations,
// including failed boots and restarts, hold their full remaining budget up front.
// Only a proven end can release time. Midnight alone never frees a running machine.
import { z } from "zod";
import { agentXError, type DocumentStore } from "@agentx/contracts";
import { PUBLIC_COMPANY, PUBLIC_PAUSED, PUBLIC_POOL, PUBLIC_WORKERS } from "./public-compute.js";

const MINUTE = 60_000;
const COMPANY_MS = 60 * MINUTE;
const POOL_MS = 600 * MINUTE;
// Leave time for the minute reaper, an orderly host shutdown and a slow termination: the stop starts this long before the end of a hold.
export const STOP_MARGIN = 5 * MINUTE;
// A machine already stopping when its hold ends is given this long past the end before the pool is paused (an alarm sounds meanwhile).
export const STOP_GRACE = 10 * MINUTE;
const number = z.number().int().nonnegative().safe();
const lease = z.object({
  companyId: z.string().regex(PUBLIC_COMPANY), workspaceId: z.string().uuid(), generation: number.positive(),
  from: number, until: number,
}).strict();
const pool = z.object({
  pk: z.literal(PUBLIC_POOL.pk), sk: z.literal(PUBLIC_POOL.sk),
  version: z.literal(1), enabled: z.boolean(), revision: number,
  day: z.iso.date(), spentMs: z.record(z.string().regex(PUBLIC_COMPANY), number.max(COMPANY_MS)),
  leases: z.array(lease).max(PUBLIC_WORKERS),
}).strict();

export type PublicPool = z.infer<typeof pool>;
export type PublicLease = z.infer<typeof lease>;
type Machine = Pick<PublicLease, "companyId" | "workspaceId" | "generation">;

export const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);
const total = (row: PublicPool): number => Object.values(row.spentMs).reduce((sum, used) => sum + used, 0);
const committed = (row: PublicPool): number => row.leases.reduce((sum, hold) => sum + (hold.until - hold.from), total(row));
const stop = () => agentXError("RUNTIME_UNAVAILABLE", PUBLIC_PAUSED);

export function readPublicPool(value: unknown): PublicPool {
  const parsed = pool.safeParse(value);
  if (!parsed.success) throw stop();
  const row = parsed.data;
  if (new Set(row.leases.map((hold) => hold.companyId)).size !== row.leases.length ||
      new Set(row.leases.map((hold) => hold.workspaceId)).size !== row.leases.length || committed(row) > POOL_MS) throw stop();
  for (const hold of row.leases) {
    if (hold.until <= hold.from + STOP_MARGIN || utcDay(hold.from) !== row.day || utcDay(hold.until - 1) !== row.day ||
        (row.spentMs[hold.companyId] ?? 0) + (hold.until - hold.from) > COMPANY_MS) throw stop();
  }
  return row;
}

export function publicRoom(row: PublicPool, companyId: string, now: number): number {
  const day = utcDay(now);
  // An overdue machine holds new starts. It never ends a company whose own hold is still running.
  const holding = row.leases.some((entry) => entry.companyId === companyId && now < entry.until);
  if (!row.enabled || row.day > day || row.leases.some((entry) => (now >= entry.until && !holding) || now < entry.from)) throw stop();
  const used = row.day === day ? row.spentMs[companyId] ?? 0 : 0;
  return Math.min(COMPANY_MS - used, POOL_MS - (row.day === day ? committed(row) : 0), Date.parse(day) + 86_400_000 - now);
}

// A task slot can be returned while its host is still being terminated. Keep
// the next run in line, without consuming its delivery retry allowance.
export async function occupiedPublicHost(store: Pick<DocumentStore, "get">, company: string): Promise<string | undefined> {
  if (!PUBLIC_COMPANY.test(company)) return undefined;
  const row = readPublicPool(await store.get(PUBLIC_POOL));
  return row.leases.find((hold) => hold.companyId === company)?.workspaceId;
}

export function reservePublicMachine(row: PublicPool, machine: Machine, now: number): PublicPool {
  const remaining = publicRoom(row, machine.companyId, now);
  if (row.leases.length >= PUBLIC_WORKERS || row.leases.some((hold) => hold.companyId === machine.companyId || hold.workspaceId === machine.workspaceId)) {
    throw agentXError("WORKSPACE_BUSY", "Waiting for a public worker to become available.");
  }
  if (remaining <= STOP_MARGIN) throw agentXError("MACHINE_TIME_EXCEEDED", "There is not enough public machine time left today. Try again after midnight UTC.");
  const day = utcDay(now);
  return readPublicPool({ ...row, revision: row.revision + 1, day, spentMs: row.day === day ? row.spentMs : {},
    leases: [...row.leases, { ...machine, from: now, until: now + remaining }] });
}

export function publicDeadline(row: PublicPool, machine: Machine, now: number): number {
  publicRoom(row, machine.companyId, now);
  const hold = row.leases.find((entry) => entry.companyId === machine.companyId && entry.workspaceId === machine.workspaceId && entry.generation === machine.generation);
  if (hold === undefined || now >= hold.until - STOP_MARGIN) throw stop();
  return hold.until - STOP_MARGIN;
}

// Charge elapsed wall time through confirmed cleanup, including provisioning,
// retries and idle time. Never credit an uncertain interval.
export function reconcilePublicPool(row: PublicPool, finished: ReadonlySet<string>, now: number): PublicPool {
  const spentMs = { ...row.spentMs };
  for (const hold of row.leases) {
    if (now < hold.from) throw stop();
    if (finished.has(hold.workspaceId)) spentMs[hold.companyId] = (spentMs[hold.companyId] ?? 0) + (Math.min(hold.until, now) - hold.from);
  }
  const leases = row.leases.filter((hold) => !finished.has(hold.workspaceId));
  return leases.length === row.leases.length ? row : readPublicPool({ ...row, revision: row.revision + 1, spentMs, leases });
}

export function publicWarning(row: PublicPool, now: number): boolean {
  if (row.day < utcDay(now) && row.leases.length === 0) return false;
  const elapsed = (hold: PublicLease) => Math.min(now, hold.until) - hold.from;
  return total(row) + row.leases.reduce((n, hold) => n + elapsed(hold), 0) >= POOL_MS * 0.8 ||
    Object.values(row.spentMs).some((used) => used >= COMPANY_MS * 0.8) ||
    row.leases.some((hold) => (row.spentMs[hold.companyId] ?? 0) + elapsed(hold) >= COMPANY_MS * 0.8);
}
