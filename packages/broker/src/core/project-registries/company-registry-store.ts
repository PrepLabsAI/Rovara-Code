// The company's package token SETTINGS (PRIVATE-PACKAGES P1b): what the company set for each supported host, kept as one small row per (company, host) beside the token's secret. A row holds who set it, when,
// the npm scopes it serves and a revision (a signed write names the revision it saw); it NEVER holds the token, a length, a hash or a fragment of one. The token itself is the secret named by
// `companyRegistrySecretName`, in the company's secret store; the exchange (P1a) is the only reader of it.
//
//   Row   `ORG#<company>#PACKAGE_REGISTRIES` / `HOST#<hostKey>`   { entityType, orgId, host, state: set | being_removed, scopes, revision, setAt, setBy, secretVersionId, requestId, removedAt?, removedBy? }
//
// A row that is not exactly this company's well-formed row for this host reads as "not set" (fail closed: nothing is handed to a worker on a guess). A removed token's row stays for the recovery window (the
// secret waits 7 days to be deleted) so a new save is refused with the same sentence until the secret is really gone; after the window the row reads as not set.
import {
  COMPANY_REGISTRY_RECOVERY_DAYS, CUSTOM_REGISTRIES_MAX, CUSTOM_REGISTRY_FORMATS, DEFAULT_AGENT_ALLOW_DOMAINS, OrgIdSchema, PRIVATE_REGISTRY_HOSTS, companyScoped, hostMatchesDomain, isPrivateRegistryHost, parseCustomRegistryUrl, queryAll, registryKeyOf, registryScopeSchemaOf,
  type CompanyRegistryEntry, type CompanyRegistryStatus, type DocumentKey, type DocumentStore, type RegistryFormat, type StoredDocument,
} from "@agentx/contracts";
import type { ConnectionSecrets } from "../../connections/org-secrets.js";
import { companyRegistryTokenReader } from "./company-token-reader.js";
import type { CompanyRegistryStore } from "./mint.js";

export const COMPANY_REGISTRY_ENTITY = "COMPANY_PACKAGE_REGISTRY";
export const COMPANY_REGISTRY_RECOVERY_MS = COMPANY_REGISTRY_RECOVERY_DAYS * 24 * 60 * 60 * 1000;

/** A registry named by its host and, for a Maven or Python registry, its format (a fixed host's format is the table's). */
export interface RegistryRef { host: string; format: RegistryFormat }
/** The ref of a host and an optional stated format: a fixed host takes the table's format (a different stated one is no registry), any other host needs a custom format. */
export function registryRefOf(host: string, format?: RegistryFormat): RegistryRef | undefined {
  if (isPrivateRegistryHost(host)) return format !== undefined && format !== PRIVATE_REGISTRY_HOSTS[host].format ? undefined : { host, format: PRIVATE_REGISTRY_HOSTS[host].format };
  return format !== undefined && registryKeyOf(host, format) !== undefined ? { host, format } : undefined;
}
const refKey = (ref: RegistryRef): string => registryKeyOf(ref.host, ref.format) ?? "invalid";
export const companyRegistryKey = (companyId: string, ref: RegistryRef | string): DocumentKey => ({ pk: companyScoped(OrgIdSchema.parse(companyId), "PACKAGE_REGISTRIES"), sk: `HOST#${refKey(typeof ref === "string" ? registryRefOf(ref) ?? { host: ref, format: "npm" } : ref)}` });
/** The sort-key prefix of every custom (Maven or Python, company-run) registry row. */
const CUSTOM_PREFIX = "HOST#c";

export interface CompanyRegistryRow {
  state: "set" | "being_removed";
  scopes: string[];
  /** Maven and Python registries: the repository's address (as kept, no trailing slash). */
  url: string | undefined;
  revision: number;
  setAt: string;
  setBy: string;
  secretVersionId: string | undefined;
  requestId: string | undefined;
  removedAt: string | undefined;
  removedBy: string | undefined;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** The address a Maven or Python row holds, if it is a well-formed one for this host (https, this exact host, the rules of `parseCustomRegistryUrl`; a fixed host's address may be a public one: GitHub Packages' Maven). */
function rowUrl(value: unknown, ref: RegistryRef): { ok: true; url: string | undefined } | { ok: false } {
  if (ref.format === "npm") return value === undefined ? { ok: true, url: undefined } : { ok: false };
  if (typeof value !== "string") return { ok: false };
  const parsed = parseCustomRegistryUrl(value);
  return parsed.ok && parsed.host === ref.host && parsed.url === value ? { ok: true, url: value } : { ok: false };
}

/** Whether a row is exactly this company's row for this registry (its keys, its kind, its owner, its host and, when stated, its format). */
function isOwnRow(row: StoredDocument, companyId: string, ref: RegistryRef, host: string): boolean {
  const key = companyRegistryKey(companyId, ref);
  // A row written before Maven and Python has no `format`: it is the fixed host's own.
  return row["pk"] === key.pk && row["sk"] === key.sk && row["entityType"] === COMPANY_REGISTRY_ENTITY && row["orgId"] === companyId && row["host"] === host && (row["format"] === undefined || row["format"] === ref.format);
}

/** This company's well-formed row for this registry, or undefined for no row and for anything else (a foreign orgId, another key, a damaged field). */
export function parseCompanyRegistryRow(row: StoredDocument | undefined, companyId: string, host: string, format?: RegistryFormat): CompanyRegistryRow | undefined {
  if (row === undefined) return undefined;
  const ref = registryRefOf(host, format ?? (typeof row["format"] === "string" ? row["format"] as RegistryFormat : undefined));
  if (ref === undefined || !isOwnRow(row, companyId, ref, host)) return undefined;
  const scopes = row["scopes"];
  const revision = row["revision"];
  const state = row["state"];
  if ((state !== "set" && state !== "being_removed") || typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) return undefined;
  const scopeSchema = registryScopeSchemaOf(ref.format);
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((scope) => typeof scope === "string" && scopeSchema.safeParse(scope).success)) return undefined;
  const address = rowUrl(row["url"], ref);
  const setAt = text(row["setAt"]);
  const setBy = text(row["setBy"]);
  if (!address.ok || setAt === undefined || setBy === undefined) return undefined;
  return { state, scopes: [...(scopes as string[])], url: address.url, revision, setAt, setBy, secretVersionId: text(row["secretVersionId"]), requestId: text(row["requestId"]), removedAt: text(row["removedAt"]), removedBy: text(row["removedBy"]) };
}

/** The row now: a removal older than the recovery window is over, and reads as no row (the secret is gone). `revision` still counts on, for the next signed write. */
export function effectiveState(row: CompanyRegistryRow | undefined, now: number): "not_set" | "set" | "being_removed" {
  if (row === undefined) return "not_set";
  if (row.state === "set") return "set";
  const removed = row.removedAt === undefined ? Number.NaN : Date.parse(row.removedAt);
  return Number.isFinite(removed) && now < removed + COMPANY_REGISTRY_RECOVERY_MS ? "being_removed" : "not_set";
}

export async function readCompanyRegistryRow(store: Pick<DocumentStore, "get">, companyId: string, ref: RegistryRef): Promise<CompanyRegistryRow | undefined> {
  return parseCompanyRegistryRow(await store.get(companyRegistryKey(companyId, ref)), companyId, ref.host, ref.format);
}

/** Whether a host is on Rovara's built-in list of reachable sites (the install's DNS firewall list). Another host works only when whoever runs the install has allowed it. */
export const onBuiltInAllowList = (host: string): boolean => hostMatchesDomain(host, DEFAULT_AGENT_ALLOW_DOMAINS);

/** One host's status line (the shape every route answer uses). Never a token. */
export function companyRegistryStatus(ref: RegistryRef, row: CompanyRegistryRow | undefined, now: number): CompanyRegistryStatus {
  const state = effectiveState(row, now);
  const { host, format } = ref;
  if (row === undefined || state === "not_set") return { host, format, state: "not_set", revision: row?.revision ?? 0, scopes: [] };
  return {
    host, format, state, revision: row.revision, scopes: row.scopes, ...(row.url === undefined ? {} : { url: row.url }), ...(format !== "npm" && !onBuiltInAllowList(host) ? { needsAllow: true } : {}), setAt: row.setAt, setBy: row.setBy,
    ...(state === "being_removed" && row.removedAt !== undefined ? { removedAt: row.removedAt } : {}),
  };
}

/** The fixed hosts, in the table's order. */
export const FIXED_REGISTRY_REFS: readonly RegistryRef[] = Object.entries(PRIVATE_REGISTRY_HOSTS).map(([host, entry]) => ({ host, format: entry.format }));

/** The company's custom (Maven or Python) rows, well-formed ones only, at most CUSTOM_REGISTRIES_MAX read (a row beyond that is ignored: fail closed). */
export async function readCustomRegistryRows(store: Pick<DocumentStore, "query">, companyId: string): Promise<Array<{ ref: RegistryRef; row: CompanyRegistryRow }>> {
  const items = await queryAll(store, { pk: companyKey(companyId), sk: { op: "beginsWith", prefix: CUSTOM_PREFIX } });
  const found: Array<{ ref: RegistryRef; row: CompanyRegistryRow }> = [];
  for (const item of items) {
    const format = item["format"];
    const host = item["host"];
    if (typeof host !== "string" || typeof format !== "string" || !(CUSTOM_REGISTRY_FORMATS as readonly string[]).includes(format) || isPrivateRegistryHost(host)) continue;
    const ref = registryRefOf(host, format as RegistryFormat);
    const row = ref === undefined ? undefined : parseCompanyRegistryRow(item, companyId, host, ref.format);
    if (ref !== undefined && row !== undefined) found.push({ ref, row });
  }
  return found.slice(0, CUSTOM_REGISTRIES_MAX + 4);
}
const companyKey = (companyId: string): string => companyRegistryKey(companyId, { host: "npm.pkg.github.com", format: "npm" }).pk;

/** The entries the exchange and the prepare payload use: every registry whose state is `set`, with its scopes (and, for Maven and Python, its format and address). Names no token; an unreadable row is no entry. */
export function companyRegistryEntries(store: Pick<DocumentStore, "get" | "query">, now: () => number): CompanyRegistryStore["entries"] {
  return async (companyId) => {
    const entries: CompanyRegistryEntry[] = [];
    const add = (ref: RegistryRef, row: CompanyRegistryRow | undefined): void => {
      if (row !== undefined && effectiveState(row, now()) === "set") entries.push({ host: ref.host, scopes: row.scopes, ...(ref.format === "npm" ? {} : { format: ref.format, url: row.url! }) });
    };
    for (const ref of FIXED_REGISTRY_REFS) add(ref, await readCompanyRegistryRow(store, companyId, ref));
    for (const { ref, row } of await readCustomRegistryRows(store, companyId)) add(ref, row);
    return entries;
  };
}

/** The company store P1a's dispatch and exchange read: the entries from the settings rows, the token from the company's secret at the version the row names (the ONE reader). */
export function companyRegistryStore(input: { env: string; store: Pick<DocumentStore, "get" | "query">; secrets: Pick<ConnectionSecrets, "read">; now?: () => number }): CompanyRegistryStore {
  const now = input.now ?? Date.now;
  const read = companyRegistryTokenReader({ env: input.env, secrets: input.secrets });
  return {
    entries: companyRegistryEntries(input.store, now),
    // The version the row names, and only while the row says `set`: a secret with no row (or a row being removed) is never served, and a version a losing save wrote is not the one in force.
    token: async (companyId, host, format) => {
      const ref = registryRefOf(host, format);
      if (ref === undefined) return undefined;
      const row = await readCompanyRegistryRow(input.store, companyId, ref);
      if (row === undefined || effectiveState(row, now()) !== "set" || row.secretVersionId === undefined) return undefined;
      return read(companyId, ref.host, row.secretVersionId, ref.format);
    },
  };
}

/** The same store held to ONE company (the runtime's own): a call that names another company reads as nothing, so a wrong id upstream can never read another company's settings or token. */
export function companyRegistryStoreOf(companyId: string, store: CompanyRegistryStore): CompanyRegistryStore {
  return {
    entries: async (id) => (id === companyId ? store.entries(id) : []),
    token: async (id, host, format) => (id === companyId ? store.token(id, host, format) : undefined),
  };
}

/** A company store that can only LIST (the root that builds the prepare payload never serves a token): it is given no secret reader, and its `token` is typed and built to answer nothing. */
export interface CompanyRegistryEntriesOnly extends CompanyRegistryStore {
  token(companyId: string, host: string, format?: RegistryFormat): Promise<undefined>;
}
export function companyRegistryEntriesOnly(input: { store: Pick<DocumentStore, "get" | "query">; now?: () => number }): CompanyRegistryEntriesOnly {
  return { entries: companyRegistryEntries(input.store, input.now ?? Date.now), token: async () => undefined };
}
