// Access and quota (Rovara's own Bedrock only): the facts that keep a model out of the offered list when this account cannot call it, whatever the list shows. Two reads, both free and read-only:
//
//   access  GetFoundationModelAvailability for the model's foundation id: the account's authorization, the model's entitlement and the Region's availability. Anything that says "not here"
//           (not authorized, not entitled, not in this Region) is `no_access`. The AGREEMENT is read and never decides: a Marketplace model subscribes on its first call, so one never called in this account reads
//           NOT_AVAILABLE or PENDING and must still be probed (the probe, not this read, finds out). A word Bedrock does not give, or a read that fails, concludes nothing.
//   quota   Service Quotas for Bedrock: the on-demand tokens- or requests-per-minute rows whose name carries the model's own name. When there is at least one such row and every one is 0, the model is `no_quota`.
//           A model with no matching row concludes nothing (many models have no per-model row). The match is by NAME, because Service Quotas has no model id: a row it cannot attach to a model never blocks one.
//
// Nothing here fails the job: a read that fails leaves the model's earlier verdict as it was (and says so in one fixed log line); a model with a verdict is not offered and its row says which (`no_access`, `no_quota`).
import type { AccessReason, CatalogAccess, CatalogModel } from "./gateway-model-catalog.js";
import { record } from "./model-gateway-token.js";

/** What GetFoundationModelAvailability says, each word as Bedrock gives it (null: not given). */
export interface Availability { agreement: string | null; authorization: string | null; entitlement: string | null; region: string | null }
export interface QuotaRow { name: string; value: number }
export interface AccessPorts {
  availability(foundationModelId: string): Promise<Availability>;
  quotas(): Promise<readonly QuotaRow[]>;
}
/** The most availability reads one run makes (a few dozen candidates; the list is bounded by the catalog's own size). */
export const ACCESS_READS_MAX = 200;

/** The foundation model id behind a call id: a `us.` (or other geography) profile id without its geography word, any other id as it is. */
export const foundationIdOf = (id: string): string => id.replace(/^(?:us|eu|apac|jp|au|ca|us-gov|global)\./u, "");

/** Whether the availability says the account cannot call the model now. Only a word that says so counts; an unknown or missing word is no verdict. */
export function accessMissing(a: Availability): boolean {
  return a.authorization === "NOT_AUTHORIZED" || a.entitlement === "NOT_AVAILABLE" || a.region === "NOT_AVAILABLE";
}

const words = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();
/** The model's own name as a quota row would carry it: the list's display name without its maker word or any Region word in brackets, in words. Undefined when there is none to match. */
function quotaKeyOf(model: Pick<CatalogModel, "displayName">): string | undefined {
  if (model.displayName === undefined) return undefined;
  const key = words(model.displayName.replace(/\([^)]*\)/gu, ""));
  return key.length >= 3 ? key : undefined;
}
/** Whether the model's quota is zero: at least one per-minute row ends in the model's own name (the whole name, so `kimi k2` is not the row of `kimi k2 thinking`) and every such row is 0. */
export function quotaMissing(model: Pick<CatalogModel, "displayName">, rows: readonly QuotaRow[]): boolean {
  const key = quotaKeyOf(model);
  if (key === undefined) return false;
  const matching = rows.filter((row) => { const name = words(row.name); return /per minute/u.test(name) && (name === key || name.endsWith(` ${key}`)); });
  return matching.length > 0 && matching.every((row) => row.value === 0);
}

/** Whether a model is worth reading: a seed or a priced model (an unpriced discovered model is not offered whatever its access is). */
const worthReading = (m: CatalogModel): boolean => m.goneAt === undefined && (m.origin === "seed" || m.price !== undefined);

export interface AccessRun { models: CatalogModel[]; read: number; missing: number; unread: boolean }
/** One model's verdict: no_access when Bedrock says so, else no_quota when its quota is zero, else none. `access` and `noQuota` are undefined where that read failed or was not made. */
function verdictOf(model: CatalogModel, access: boolean | undefined, noQuota: boolean | undefined, now: number): CatalogAccess | undefined {
  const state: AccessReason | undefined = access === true ? "no_access" : noQuota === true ? "no_quota" : undefined;
  if (state !== undefined) return { state, at: model.access?.state === state ? model.access.at : now };
  // A check that could not be read this run leaves its earlier verdict standing; one that was read and found fine takes it off.
  const unreadNoAccess = access === undefined && model.access?.state === "no_access";
  const unreadNoQuota = noQuota === undefined && model.access?.state === "no_quota";
  return unreadNoAccess || unreadNoQuota ? model.access : undefined;
}
/** Whether the account cannot call the model (one availability read, counted in `run`); undefined when the read failed. */
async function readAvailability(model: CatalogModel, ports: AccessPorts, run: AccessRun): Promise<boolean | undefined> {
  run.read++;
  try { return accessMissing(await ports.availability(foundationIdOf(model.id))); } catch { return undefined; }
}
/**
 * The models with their access verdicts: `access` set where the account cannot call the model, taken off where it can. A verdict whose read failed stays as it was. Never throws.
 */
export async function checkAccess(models: readonly CatalogModel[], ports: AccessPorts, now: number): Promise<AccessRun> {
  let quotas: readonly QuotaRow[] | undefined;
  try { quotas = await ports.quotas(); } catch { quotas = undefined; }
  const run: AccessRun = { models: [], read: 0, missing: 0, unread: quotas === undefined };
  for (const model of models) {
    if (!worthReading(model)) { run.models.push(model); continue; }
    const access = run.read < ACCESS_READS_MAX ? await readAvailability(model, ports, run) : undefined;
    if (access === undefined) run.unread = true;
    const next = verdictOf(model, access, quotas === undefined ? undefined : quotaMissing(model, quotas), now);
    if (next !== undefined) run.missing++;
    const { access: _before, ...rest } = model; // eslint-disable-line @typescript-eslint/no-unused-vars -- replaced here
    run.models.push(next === undefined ? rest : { ...rest, access: next });
  }
  return run;
}

const word = (value: unknown): string | null => (typeof value === "string" && /^[A-Z_]{1,40}$/u.test(value) ? value : null);
/** GetFoundationModelAvailability's answer as the four words it gives (a word that is not plain upper case is null: no verdict from it). */
export function availabilityOf(answer: unknown): Availability {
  const a = record(answer);
  return { agreement: word(record(a?.agreementAvailability)?.status), authorization: word(a?.authorizationStatus), entitlement: word(a?.entitlementAvailability), region: word(a?.regionAvailability) };
}
/** Service Quotas' rows as name and value (a row with neither is dropped). */
export function quotaRowsOf(rows: readonly unknown[]): QuotaRow[] {
  return rows.flatMap((row) => { const r = record(row); return r !== undefined && typeof r.QuotaName === "string" && typeof r.Value === "number" && Number.isFinite(r.Value) ? [{ name: r.QuotaName, value: r.Value }] : []; });
}
