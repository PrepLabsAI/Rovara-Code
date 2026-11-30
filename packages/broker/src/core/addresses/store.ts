// A project's allowed addresses (NETWORK-B): the one record a person's "Allow" of an address, or a typed address, writes, and the one function every reader calls for the project's whole list.
//
// Row, in the project's own partition (`projectPk`), beside the project's revisions and its Environment (their prefixes are `REV#`, `ENV#`, so this never collides):
//   ADDRESSES   { revision, addresses: [{ host, via, by, at }] }   one row per project, at most PROJECT_ADDRESSES_LIMIT hosts, exact lower-case host names.
// A NEW record beside the project's own (the keep-list is never changed): the project's file keeps its `network.allowedDomains`, read tolerantly, and `effectiveProjectAddresses` is the union. Nothing stores the union.
// Nothing here (or anywhere) writes the install's one DNS firewall list from it: the list is per project and per read, never merged into a VPC-wide list (owner decision 2026-11-30; tests/unit/project-addresses-no-firewall-write.test.ts).
//
// The ONE writer is `stageAllow`/`stageRemove` below (the approval gate's Allow and the person's route both call them), so every address passes the same checks (`host-rules.ts`: the fixed never-allowed kinds, AI model hosts,
// the project's production deny list read here, public suffixes, shared cloud names, the pattern rules), a limit, an active project, and an audit record in the same transaction. A damaged row reads as `unreadable`: readers then see only the project file's addresses (fewer, never more) and a write is refused.
import { z } from "zod";
import { agentXError, projectMetaKey, projectPk, when, type AuditSink, type DocumentKey, type DocumentStore, type OrgId, type TestEnvProdDeny, type TransactItem } from "@agentx/contracts";
import { PROJECT_ADDRESSES_LIMIT, PROJECT_ADDRESSES_WORDS, PROJECT_ADDRESS_VIAS, PROJECT_WILDCARDS_LIMIT, type ProjectAddress, type ProjectAddressesView } from "@preplabsai/rovara-code-api";
import { readApprovedTestEnvironment } from "../test-env/environment.js";
import { checkAddress, normalAddress, type AddressCheck } from "./host-rules.js";

export const addressesKey = (orgId: OrgId, project: string): DocumentKey => ({ pk: projectPk(orgId, project), sk: "ADDRESSES" });

const EntrySchema = z.object({ host: z.string().min(1).max(253), via: z.enum(PROJECT_ADDRESS_VIAS), by: z.string().min(1).max(200), at: z.string().datetime() });
const RowSchema = z.object({ revision: z.number().int().min(1), addresses: z.array(EntrySchema).max(PROJECT_ADDRESSES_LIMIT) });
export type AddressEntry = z.infer<typeof EntrySchema>;

export interface AddressesRead { revision: number; addresses: readonly AddressEntry[]; unreadable: boolean }

type Reader = Pick<DocumentStore, "get">;

/** The record as stored; a missing row is revision 0 with nothing; a row that does not read is `unreadable` (revision kept when it can be seen, so nothing is overwritten blindly). */
export async function readAddresses(store: Reader, orgId: OrgId, project: string): Promise<AddressesRead> {
  const row = await store.get(addressesKey(orgId, project));
  if (row === undefined) return { revision: 0, addresses: [], unreadable: false };
  const parsed = RowSchema.safeParse(row);
  if (!parsed.success) return { revision: 0, addresses: [], unreadable: true };
  return { revision: parsed.data.revision, addresses: parsed.data.addresses, unreadable: false };
}

const isPattern = (host: string): boolean => host.startsWith("*.");

/**
 * The project's whole list: the addresses its own file names plus the ones allowed here, lower-cased, without duplicates, sorted. A wildcard in the file stays as written (a reader that matches names knows
 * `*.`); an allowed address is an exact host or `*.` and a name. The ONLY function a reader calls for "what may this project reach beyond the built-in sites".
 * `exactOnly: true` leaves out the patterns of the ALLOWED record: a reader that must name one host (the registry credential check) is never satisfied by a pattern a person typed.
 */
export function effectiveProjectAddresses(fileDomains: readonly string[] | undefined, allowed: Pick<AddressesRead, "addresses"> | undefined, options: { exactOnly?: boolean } = {}): string[] {
  const found = new Set<string>();
  for (const domain of fileDomains ?? []) if (typeof domain === "string" && domain !== "") found.add(domain.toLowerCase());
  for (const entry of allowed?.addresses ?? []) if (options.exactOnly !== true || !isPattern(entry.host)) found.add(entry.host);
  return [...found].sort();
}

/** The project's effective list from the store (a store that cannot be read is an error, never "no addresses": a caller that needs an answer must not guess). */
export async function readEffectiveAddresses(store: Reader, orgId: OrgId, project: string, fileDomains: readonly string[] | undefined, options: { exactOnly?: boolean } = {}): Promise<string[]> {
  return effectiveProjectAddresses(fileDomains, await readAddresses(store, orgId, project), options);
}

/** The project's production deny list: the one its newest approved test environment holds, or undefined when it has none. A damaged record throws (a caller that is about to allow an address must not guess). */
export async function readProjectProdDeny(store: DocumentStore, orgId: OrgId, project: string, nowMs: number): Promise<TestEnvProdDeny | undefined> {
  return (await readApprovedTestEnvironment({ store, now: () => nowMs }, orgId, project))?.environment.prodDeny;
}

/** What a client reads: the file's addresses first (read only), then the allowed ones in the order they were allowed. */
export function addressesView(fileDomains: readonly string[] | undefined, read: AddressesRead): ProjectAddressesView {
  const allowedHosts = new Set(read.addresses.map((entry) => entry.host));
  const flags = (host: string): { pattern?: true; international?: true } => ({ ...(isPattern(host) ? { pattern: true as const } : {}), ...(host.split(".").some((label) => label.startsWith("xn--")) ? { international: true as const } : {}) });
  const file: ProjectAddress[] = [...new Set((fileDomains ?? []).map((domain) => domain.toLowerCase()))].filter((host) => !allowedHosts.has(host)).sort().map((host) => ({ host, source: "project_file", ...flags(host) }));
  const allowed: ProjectAddress[] = read.addresses.map((entry) => ({ host: entry.host, source: "allowed", via: entry.via, by: entry.by, at: entry.at, ...flags(entry.host) }));
  return { revision: read.revision, limit: PROJECT_ADDRESSES_LIMIT, addresses: [...file, ...allowed], ...(read.unreadable ? { unreadable: true } : {}) };
}

export interface AddressWriteDeps { store: DocumentStore; audit?: AuditSink | undefined }

/** Why an address may not be added, in fixed words; undefined when it may (host-rules.ts: the fixed kinds, AI model hosts and the public-suffix and shared-name rules always apply; `prodDeny` is the project's list). */
export function addressRefusal(host: string, prodDeny?: TestEnvProdDeny, sandboxDenied?: readonly string[]): string | undefined {
  const checked = checkAddress(host, prodDeny, sandboxDenied);
  return checked.ok ? undefined : checked.words;
}

/** The project's META must not say archived or deleted, read now and again at commit (a project whose META carries no status yet is active: this never refuses a project the others still serve). */
async function activeCondition(store: Reader, orgId: OrgId, project: string) {
  const meta = await store.get(projectMetaKey(orgId, project));
  if (meta?.["status"] === "archived" || meta?.["status"] === "deleted") throw agentXError("PROJECT_NOT_FOUND", PROJECT_ADDRESSES_WORDS.projectGone);
  return when.not(when.or(when.eq("status", "archived"), when.eq("status", "deleted")));
}

export interface StagedAddressChange {
  /** Steps to add to the caller's one transaction (empty when nothing changes). */
  items: TransactItem[];
  /** The revision the record has once the steps commit (the one it has now when nothing changes). */
  revision: number;
  changed: boolean;
  /** The host is a pattern (`*.name`) / has a punycode label (the route says so in its answer). Absent for a removal. */
  pattern?: boolean;
  international?: boolean;
}

interface ChangeInput { orgId: OrgId; project: string; host: string; by: string; at: string; /** The revision the person read; absent for a decision that reads the record itself (the gate's Allow). */ expectedRevision?: number | undefined }

/**
 * The steps that put `host` on the project's list: the row (guarded by the revision read here, so a second writer loses), a check that the project is still active, and the audit record. `via: "ask"` is the
 * approval gate's Allow of an address a session asked for; `via: "person"` is a typed address. An address already on the list (this record or the project's file, when given) changes nothing. Throws fixed words.
 */
export async function stageAllow(deps: AddressWriteDeps, input: ChangeInput & { via: AddressEntry["via"]; alsoCovered?: readonly string[] | undefined; prodDeny?: TestEnvProdDeny | undefined; sandboxDenied?: readonly string[] | undefined }): Promise<StagedAddressChange> {
  // The project's production deny list is read HERE (every door passes through this function), unless the caller already holds it.
  const prodDeny = input.prodDeny ?? await readProjectProdDeny(deps.store, input.orgId, input.project, Date.parse(input.at));
  const checked: AddressCheck = checkAddress(input.host, prodDeny, input.sandboxDenied);
  if (!checked.ok) throw agentXError("CONFIG_INVALID", checked.words);
  const host = checked.host;
  const current = await readAddresses(deps.store, input.orgId, input.project);
  if (current.unreadable) throw agentXError("RUNTIME_UNAVAILABLE", PROJECT_ADDRESSES_WORDS.unreadable);
  if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) throw agentXError("CHANGE_STALE", PROJECT_ADDRESSES_WORDS.stale);
  if (current.addresses.some((entry) => entry.host === host) || (input.alsoCovered ?? []).some((domain) => domain.toLowerCase() === host)) return { items: [], revision: current.revision, changed: false, pattern: checked.pattern, international: checked.international };
  if (current.addresses.length >= PROJECT_ADDRESSES_LIMIT) throw agentXError("CONFIG_INVALID", PROJECT_ADDRESSES_WORDS.full);
  if (checked.pattern && current.addresses.filter((entry) => isPattern(entry.host)).length >= PROJECT_WILDCARDS_LIMIT) throw agentXError("CONFIG_INVALID", PROJECT_ADDRESSES_WORDS.wildcardsFull);
  const revision = current.revision + 1;
  const addresses = [...current.addresses, { host, via: input.via, by: input.by, at: input.at }];
  const details = { host, via: input.via, ...(checked.pattern ? { pattern: true } : {}), ...(checked.international ? { international: true } : {}) };
  return { items: await rowItems(deps, input, current.revision, revision, addresses, "address.allowed", details), revision, changed: true, pattern: checked.pattern, international: checked.international };
}

/** The steps that take `host` off the project's list (only an address allowed here: the project's own file is changed there). Nothing to remove changes nothing. */
export async function stageRemove(deps: AddressWriteDeps, input: ChangeInput & { fileDomains?: readonly string[] | undefined }): Promise<StagedAddressChange> {
  const host = normalAddress(input.host);
  const current = await readAddresses(deps.store, input.orgId, input.project);
  if (current.unreadable) throw agentXError("RUNTIME_UNAVAILABLE", PROJECT_ADDRESSES_WORDS.unreadable);
  if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) throw agentXError("CHANGE_STALE", PROJECT_ADDRESSES_WORDS.stale);
  if (!current.addresses.some((entry) => entry.host === host)) {
    if ((input.fileDomains ?? []).some((domain) => domain.toLowerCase() === host)) throw agentXError("CONFIG_INVALID", PROJECT_ADDRESSES_WORDS.notFromHere);
    throw agentXError("NOT_FOUND", PROJECT_ADDRESSES_WORDS.notThere);
  }
  const revision = current.revision + 1;
  return { items: await rowItems(deps, input, current.revision, revision, current.addresses.filter((entry) => entry.host !== host), "address.removed", { host }), revision, changed: true };
}

async function rowItems(deps: AddressWriteDeps, input: ChangeInput, currentRevision: number, revision: number, addresses: readonly AddressEntry[], action: "address.allowed" | "address.removed", details: { host: string; via?: string; pattern?: boolean; international?: boolean }): Promise<TransactItem[]> {
  const active = await activeCondition(deps.store, input.orgId, input.project);
  return [
    { kind: "put", item: { ...addressesKey(input.orgId, input.project), entityType: "PROJECT_ADDRESSES", orgId: input.orgId, project: input.project, revision, addresses: [...addresses], updatedAt: input.at }, condition: currentRevision === 0 ? when.absent() : when.eq("revision", currentRevision) },
    { kind: "check", key: projectMetaKey(input.orgId, input.project), condition: active },
    ...(deps.audit?.stage({ eventId: `${action}:${input.project}:${revision}`, companyId: input.orgId, at: input.at, actor: { type: "person", id: input.by }, action, subject: { type: "project", id: input.project }, details }) ?? []),
  ];
}

/** A person's change, committed on its own (the route's door): one transaction, a lost race is CHANGE_STALE. */
export async function commitAddressChange(deps: AddressWriteDeps, staged: StagedAddressChange, host: string): Promise<{ host: string; revision: number; changed: boolean; pattern?: true; international?: true }> {
  const flags = { ...(staged.pattern === true ? { pattern: true as const } : {}), ...(staged.international === true ? { international: true as const } : {}) };
  if (!staged.changed) return { host, revision: staged.revision, changed: false, ...flags };
  const written = await deps.store.transact(staged.items);
  if (!written.applied) throw agentXError("CHANGE_STALE", PROJECT_ADDRESSES_WORDS.stale);
  return { host, revision: staged.revision, changed: true, ...flags };
}
