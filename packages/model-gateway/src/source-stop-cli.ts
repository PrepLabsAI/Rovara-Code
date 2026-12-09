import { sourceSlotsUsed, sourceStopKey, validClear, validPromote, type RouteClass, type ClearSourceStop, type CustomerSource, type PromoteSourceStop, type SourceStop } from "./source-stop.js";
interface OperatorPorts {
  /** Resolved by STS with the SAME credentials as the meter client. Never supplied as a command-line actor string. */
  identity(): Promise<string>;
  interactive: boolean;
  preview(value: unknown): void;
  confirm(exactPhrase: string): Promise<boolean>;
}
interface OperatorClearPorts extends OperatorPorts {
  meter: { sourceStop(iss: string, cid: string, source: CustomerSource, routeClass?: RouteClass, pid?: string): Promise<SourceStop | undefined>; clearSourceStop(input: ClearSourceStop): Promise<boolean> };
}
interface OperatorPromotePorts extends OperatorPorts {
  meter: { projectSourceStops(iss: string, cid: string): Promise<SourceStop[]>; promoteSourceStop(input: PromoteSourceStop): Promise<boolean> };
}
/**
 * No server route calls this. Noninteractive callers and workload role identities cannot clear a stop. With `pid` it clears that project's row; without it,
 * an old company-wide row (a stop the versions before per-project stops wrote, or one `promote` copied).
 */
export async function runOperatorClear(input: Pick<ClearSourceStop, "iss" | "cid" | "source" | "routeClass" | "pid" | "reason">, ports: OperatorClearPorts): Promise<boolean> {
  if (!ports.interactive) throw new Error("operator clear requires a terminal");
  const actor = await ports.identity();
  if (!validClear({ ...input, actor, expectedStopId: "preview" })) throw new Error("operator clear refused");
  const routeClass = input.routeClass === "legacy" ? undefined : input.routeClass;
  const stop = await ports.meter.sourceStop(input.iss, input.cid, input.source, routeClass, input.pid);
  if (stop?.stopped !== true || stop.stopId === undefined || sourceSlotsUsed(stop)) return false;
  ports.preview({ ...input, ...stop, routeClass: input.routeClass, recordKey: sourceStopKey(input.source, routeClass, input.pid), actor, changes: "Clear only this route class stop; preserve spend, caps and in-flight calls." });
  if (!await ports.confirm(`CLEAR ${input.cid} ${input.source} ${input.routeClass}${input.pid === undefined ? "" : ` ${input.pid}`} ${stop.stopId}`)) return false;
  // CAS on the previewed stop; a new overage or in-flight call requires a fresh preview and confirmation.
  return ports.meter.clearSourceStop({ ...input, actor, expectedStopId: stop.stopId });
}
/**
 * Rollback runbook (the old gateway cannot close calls the new one opened): 1. drain customer-source traffic, 2. confirm no open per-project customer-source hold,
 * 3. run this, 4. roll back, 5. run this again. One company at a time: repeat per company (the stop rows of every company need a read-only scan first).
 * Rollback step, run BEFORE the gateway is rolled back to a version that does not read per-project rows: copies each stopped project row of the company to
 * the old company-wide class row, so the old version still refuses that source. An old row that is already stopped is skipped. After the roll-forward the
 * copies still stop every project until they are cleared with `runOperatorClear` (no project). Returns the number copied.
 */
export async function runOperatorPromote(input: { iss: string; cid: string; reason: string }, ports: OperatorPromotePorts): Promise<number> {
  if (!ports.interactive) throw new Error("operator promote requires a terminal");
  const actor = await ports.identity();
  const live = (await ports.meter.projectSourceStops(input.iss, input.cid)).filter(stop => stop.stopped && stop.stopId !== undefined && stop.pid !== undefined && stop.routeClass !== undefined);
  const wanted = live.map(stop => ({ iss: input.iss, cid: input.cid, source: stop.source, routeClass: stop.routeClass!, pid: stop.pid!, expectedStopId: stop.stopId!, actor, reason: input.reason }));
  if (wanted.some(item => !validPromote(item))) throw new Error("operator promote refused");
  if (wanted.length === 0) return 0;
  ports.preview({ ...input, actor, copies: wanted.map(item => ({ from: sourceStopKey(item.source, item.routeClass, item.pid), to: sourceStopKey(item.source, item.routeClass), stopId: item.expectedStopId })), changes: "Copy each live project stop to the old company-wide row; an old row already stopped is left as it is.", runbook: "Drain customer-source traffic before rolling back: the old gateway cannot close calls the new gateway opened. Run this, roll back, run this again." });
  if (!await ports.confirm(`PROMOTE ${input.cid} ${wanted.length}`)) return 0;
  let copied = 0;
  for (const item of wanted) if (await ports.meter.promoteSourceStop(item)) copied++;
  return copied;
}
