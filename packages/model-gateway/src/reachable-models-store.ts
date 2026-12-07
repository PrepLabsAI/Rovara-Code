// The per-company reachable-models snapshot (C-DISCOVER), kept in the gateway's company-records table under the company's own partition (`CO#[issuer, company]`, sort key `REACHABLE#models`): the same table, key shape and serving-role
// grant as the company's limits and AI choice, so no new table or permission. One item per company: the snapshot as one JSON text (a snapshot is at most ~200 models, far under the 400 KB item limit) with its time and version.
// A read is strict: an item that does not parse as exactly this company's snapshot reads as none (the next refresh rewrites it), never as a partial list.
import { GATEWAY_COMPANY_KEY_PREFIX } from "./deploy.js";
import type { Dynamo } from "./dynamo.js";
import { COMPANY, whole } from "./model-gateway-token.js";
import { parseReachableSnapshot, REACHABLE_VERSION, type ReachableSnapshot } from "@preplabsai/rovara-gateway-client/reachable-models";

export const REACHABLE_SORT_KEY = "REACHABLE#models";
const partition = (iss: string, cid: string): string => `${GATEWAY_COMPANY_KEY_PREFIX}${JSON.stringify([iss, cid])}`;
/** The stored text is never larger than this (DynamoDB's item limit is 400 KB; a snapshot of REACHABLE_MODELS_MAX models is about a third of that). */
const SNAPSHOT_TEXT_MAX = 300_000;

export interface ReachableStore {
  read(iss: string, cid: string, signal?: AbortSignal): Promise<ReachableSnapshot | undefined>;
  write(iss: string, cid: string, snapshot: ReachableSnapshot, signal?: AbortSignal): Promise<void>;
}
export class DynamoReachableStore implements ReachableStore {
  constructor(private readonly db: Dynamo, private readonly table: string) {}
  async read(iss: string, cid: string, signal?: AbortSignal): Promise<ReachableSnapshot | undefined> {
    if (!COMPANY.test(cid)) return undefined;
    const pk = partition(iss, cid);
    const item = await this.db.get(this.table, { pk, sk: REACHABLE_SORT_KEY }, { consistent: true, ...(signal === undefined ? {} : { signal }) });
    if (item === undefined || item.pk !== pk || item.sk !== REACHABLE_SORT_KEY || item.v !== REACHABLE_VERSION || typeof item.snapshot !== "string" || item.snapshot.length > SNAPSHOT_TEXT_MAX) return undefined;
    let value: unknown;
    try { value = JSON.parse(item.snapshot) as unknown; } catch { return undefined; }
    const snapshot = parseReachableSnapshot(value);
    return snapshot !== undefined && snapshot.companyId === cid ? snapshot : undefined;
  }
  async write(iss: string, cid: string, snapshot: ReachableSnapshot, signal?: AbortSignal): Promise<void> {
    if (!COMPANY.test(cid) || snapshot.companyId !== cid || !whole(snapshot.takenAt)) throw new Error("not this company's snapshot");
    const text = JSON.stringify(snapshot);
    if (text.length > SNAPSHOT_TEXT_MAX) throw new Error("snapshot too large");
    await this.db.put(this.table, { pk: partition(iss, cid), sk: REACHABLE_SORT_KEY, v: REACHABLE_VERSION, companyId: cid, takenAt: snapshot.takenAt, snapshot: text }, undefined, signal === undefined ? {} : { signal });
  }
}
/** An in-memory store (tests and a gateway with no records table). */
export class MemoryReachableStore implements ReachableStore {
  readonly #items = new Map<string, string>();
  async read(iss: string, cid: string): Promise<ReachableSnapshot | undefined> {
    const text = this.#items.get(partition(iss, cid));
    return text === undefined ? undefined : parseReachableSnapshot(JSON.parse(text) as unknown);
  }
  async write(iss: string, cid: string, snapshot: ReachableSnapshot): Promise<void> { this.#items.set(partition(iss, cid), JSON.stringify(snapshot)); }
}
