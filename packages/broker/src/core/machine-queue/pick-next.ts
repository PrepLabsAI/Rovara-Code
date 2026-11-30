// The task queue (TASK-QUEUE-DESIGN.md section 3.4): who gets the next free machine slot. Pure: no store, no clock of its own, so every ordering rule is tested on plain values.
//
// Order, from first to last: a person's own start (interactive) before system work (background); then the company using the smallest share of its own cap; then, inside a company, the person running
// the fewest machines; then the oldest request. A background request that has waited `BACKGROUND_AGING_MS` counts as interactive, so bulk work is never starved by people's starts.
// Every grant fits: the company's cap and the install's room are never exceeded, and a waiter that does not fit is reported with the cap that stopped it.

export type WaitClass = "interactive" | "background";
/** The cap that keeps a waiter waiting. AWS_CAPACITY is the install cap while EC2 refused a launch a moment ago (the cap is held down). */
export type WaitReason = "COMPANY" | "INSTALL" | "AWS_CAPACITY";

/** A background request that has waited this long is treated as interactive (design 3.4). */
export const BACKGROUND_AGING_MS = 30 * 60_000;

export interface Waiter {
  operationId: string;
  companyId: string;
  personId: string;
  class: WaitClass;
  /** When the request first asked for a machine (ms since the epoch). A run sent back by an EC2 shortage keeps its first time, so it keeps its place. */
  enqueuedAt: number;
  /** What the machine weighs against the install's room (its vCPUs). */
  weight: number;
}

export interface CompanyRoom {
  /** Machines running now. */
  running: number;
  /** The company's cap. */
  cap: number;
  /** Machines running now, by person. A person not listed runs none. */
  byPerson: Readonly<Record<string, number>>;
}

export interface InstallRoom {
  used: number;
  cap: number;
  /** The cap is held below its normal value because EC2 refused a launch a moment ago. */
  held: boolean;
}

export interface PickInput {
  waiters: readonly Waiter[];
  companies: Readonly<Record<string, CompanyRoom>>;
  install?: InstallRoom | undefined;
  now: number;
}

export interface PickResult {
  /** In the order they are to be granted. */
  grants: Waiter[];
  /** Each waiter not granted, with the cap that stopped it. */
  blocked: Array<{ waiter: Waiter; by: WaitReason }>;
}

const classRank = (waiter: Waiter, now: number): 0 | 1 => (waiter.class === "interactive" || now - waiter.enqueuedAt >= BACKGROUND_AGING_MS ? 0 : 1);
const oldest = (left: Waiter, right: Waiter): number => left.enqueuedAt - right.enqueuedAt || (left.operationId < right.operationId ? -1 : left.operationId > right.operationId ? 1 : 0);
const share = (room: CompanyRoom): number => (room.cap <= 0 ? Number.POSITIVE_INFINITY : room.running / room.cap);

/**
 * Grants as many waiters as fit, in fair order. A company missing from `companies` has no room (nothing is granted to it): a caller that cannot read a company's cap grants it nothing, never more than it should.
 */
export function pickNext(input: PickInput): PickResult {
  const rooms = new Map<string, { room: CompanyRoom; byPerson: Map<string, number> }>();
  for (const [id, room] of Object.entries(input.companies)) rooms.set(id, { room: { ...room, running: room.running }, byPerson: new Map(Object.entries(room.byPerson)) });
  let used = input.install?.used ?? 0;
  const grants: Waiter[] = [];
  let pending = input.waiters.filter((waiter) => waiter.weight > 0);
  const fits = (waiter: Waiter): boolean => {
    const company = rooms.get(waiter.companyId);
    if (company === undefined || company.room.running >= company.room.cap) return false;
    return input.install === undefined || used + waiter.weight <= input.install.cap;
  };
  for (;;) {
    const candidates = pending.filter(fits);
    if (candidates.length === 0) break;
    const best = Math.min(...candidates.map((waiter) => classRank(waiter, input.now)));
    const ofClass = candidates.filter((waiter) => classRank(waiter, input.now) === best);
    // The company using the smallest share of its own cap; a tie goes to the company whose oldest request waited longest.
    const byCompany = new Map<string, Waiter[]>();
    for (const waiter of ofClass) byCompany.set(waiter.companyId, [...(byCompany.get(waiter.companyId) ?? []), waiter]);
    const [companyId, ofCompany] = [...byCompany.entries()].sort(([leftId, left], [rightId, right]) =>
      share(rooms.get(leftId)!.room) - share(rooms.get(rightId)!.room) || oldest(left.slice().sort(oldest)[0]!, right.slice().sort(oldest)[0]!))[0]!;
    const company = rooms.get(companyId)!;
    // Inside the company, the person running the fewest machines; a tie goes to the oldest request.
    const pick = ofCompany.slice().sort((left, right) => (company.byPerson.get(left.personId) ?? 0) - (company.byPerson.get(right.personId) ?? 0) || oldest(left, right))[0]!;
    grants.push(pick);
    pending = pending.filter((waiter) => waiter !== pick);
    company.room.running += 1;
    company.byPerson.set(pick.personId, (company.byPerson.get(pick.personId) ?? 0) + 1);
    used += pick.weight;
  }
  const blocked = pending.map((waiter): { waiter: Waiter; by: WaitReason } => {
    const company = rooms.get(waiter.companyId);
    if (company === undefined || company.room.running >= company.room.cap) return { waiter, by: "COMPANY" };
    return { waiter, by: input.install?.held === true ? "AWS_CAPACITY" : "INSTALL" };
  });
  return { grants, blocked };
}
