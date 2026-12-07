// KEEP-GUARD: the keep-list records of ONE company, read without writing anything and without a Scan.
//
// The State table has no prefix scan (`pk` is an exact-match key), so the export walks the partitions the key builders define, with `Query` (one partition, paged, consistent) and `GetItem` only.
// Every function here takes a `Reader`; the DynamoDB reader (`dynamoReader`) can send nothing but GetCommand and QueryCommand, and a test pins that no Scan is ever sent.
// Output goes to an operator's disk outside any repository (`assertOutsideRepository`): it holds emails, names and person ids. Sealed values are never written, only their SHA-256.
//
// Keys and their sources (Code unless said): see briefs M1-READY section 1. The families found beyond that table: DEVELOPER (`DEVELOPER#<person>` / META, aws/ and developer/store.ts),
// PROJECT_CATALOG (contracts/org-scoped-keys.ts), GITHUB_COMPANY_INSTALLATION (aws/github-credentials.ts), SLACK_COMPANY_WORKSPACE (aws/slack-workspace-binding.ts, entityType
// COMPANY_SLACK_WORKSPACE_VIEW), LINEAR_PROJECT_TEAM (aws/linear-connections.ts) and ACCOUNT_LINK / ACCOUNT_OF and the GitHub account links (core/people/*-links.ts).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  PROJECT_REVISION_SK_PREFIX, SLACK_BINDING_SK_PREFIX, canonicalJson, channelBindingPartition, channelBindingSortPrefix, channelLinkKey, memberGrantsPk, orgChannelLinkKey, orgDeveloperChannelLinkKey, orgPk,
  orgProjectCatalogPk, orgScoped, orgSettingsKey, projectMetaKey, projectPk, projectSelectionKey, slackBindingPk, developerChannelLinkKey, type OrgId,
} from "../../packages/contracts/src/index.js";
import { ROVARA_AI_SETTING } from "../../packages/model-gateway/src/rovara-ai-stop.js";
import { GATEWAY_COMPANY_AGENT_AI, GATEWAY_COMPANY_KEY_PREFIX, GATEWAY_COMPANY_RECORDS, GATEWAY_COMPANY_SETTINGS, GATEWAY_COMPANY_SPEND_LIMITS } from "../../packages/model-gateway/src/deploy.js";
import { membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { projectMembersPkFor } from "../../packages/broker/src/aws/company-layout.js";
import { companyInstallationKey } from "../../packages/broker/src/aws/github-credentials.js";
import { developerOrgPointerKey, installCompanyBanKey, installCompanyKey } from "../../packages/broker/src/aws/install-company.js";
import { linearConnectionKey, linearTeamsPk, linearWorkspaceKey } from "../../packages/broker/src/aws/linear-connections.js";
import { companyInstallKey } from "../../packages/broker/src/aws/slack-company-install.js";
import { companyWorkspaceKey, teamKey } from "../../packages/broker/src/aws/slack-workspace-binding.js";
import { accountLinksPk, accountOfPk } from "../../packages/broker/src/core/people/account-links.js";
import { githubAccountsPk, githubPeoplePk } from "../../packages/broker/src/core/people/github-links.js";
import { companyKey } from "../../packages/broker/src/developer/company-membership.js";
import { INSTALL_COMPANY_KEY } from "../../packages/broker/src/developer/install-company.js";

export type Item = Record<string, unknown>;
export interface Key { pk: string; sk: string }
/** The two reads the export may make. Nothing else is implemented, so nothing can write or scan through it. */
export interface Reader {
  get(key: Key): Promise<Item | undefined>;
  /** Every item of one partition (optionally with a sort-key prefix), all pages, in sort-key order. */
  query(pk: string, prefix?: string): Promise<Item[]>;
}

/** One exported record: its key, which keep-list record type it is, the stored entity type, and every other attribute (sealed values replaced by their SHA-256). */
export interface Row { pk: string; sk: string; kind: string; entityType: string; attrs: Record<string, unknown> }
/** What `describe-secret` says about a secret, never its value: the version ids with their stages, the last-changed time, the key, a pending deletion. */
export interface SecretRow { name: string; present: boolean; attrs: Record<string, unknown> }
export interface SecretFacts { versions: Record<string, string[]>; lastChangedDate?: string; kmsKeyId?: string; deletedDate?: string }
/** What a key's `describe-key` and `get-key-rotation-status` say: state and rotation, never key material. */
export interface KmsFacts { keyId: string; keyState?: string; enabled?: boolean; keyUsage?: string; keySpec?: string; origin?: string; rotationEnabled?: boolean; deletionDate?: string }
/** Reads the metadata of one named thing (a secret, a KMS key); undefined when it does not exist. */
export interface Describer { describe(name: string): Promise<object | undefined> }
export type SecretDescriber = Describer;
export type KmsDescriber = Describer;

/** The non-secret options that decide what an export holds, kept in the baseline's manifest so a check run repeats them (never the profile). */
export interface StoredOptions {
  company: string; env?: string; region?: string; stack?: string; table?: string; signInTable?: string; companiesTable?: string; productKeysTable?: string; productKeysIssuer?: string; companyRecordsTable?: string; companyRecordsIssuer?: string;
  connectorPrefix: string; extraSecrets: string[]; workspaceIds: string[]; kmsKeyIds: string[];
}

export interface Snapshot { state: Row[]; signIn: Row[]; companies: Row[]; productKeys: Row[]; companyRecords: Row[]; secrets: SecretRow[]; kms: SecretRow[]; warnings: string[] }

export const COMPANY_ID = /^org_[0-9a-z]{20}$/u;
/** A person id, project name, team id or installation id as a key part: no `#`, no whitespace, never empty. */
const KEY_PART = /^[^#\s/]{1,200}$/u;
/** The most rows one export holds; more refuses the whole export instead of writing a part. */
export const ROWS_MAX = 100_000;
const TABLE_STATE = "state";
const TABLE_SIGNIN = "signin";
const TABLE_COMPANIES = "companies";
const TABLE_PRODUCT_KEYS = "product-keys";
const TABLE_COMPANY_RECORDS = "company-records";

/**
 * What is never written as itself, only as its SHA-256 (it is still compared, by hash): an attribute whose NAME says it holds a secret (`sealed*`, `f_sealed`, `f_fingerprint`, token, secret, password,
 * credential, cipher, api key, private key), and a string VALUE that looks like one (a GitHub, Slack or `sk-` token, an AWS access key id, a PEM block, or a long base64 or hex run). An AWS ARN is hashed
 * too (see `AWS_ARN`). A 64-character hex id is not long enough to match: person ids and digests stay readable.
 */
const SECRET_NAME = /(sealed|fingerprint|token|secret|password|credential|cipher|apikey|api_key|privatekey)/iu;
const SECRET_VALUE = /^(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abeprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]+-----[\s\S]*|[A-Za-z0-9+/_-]{100,}={0,2})$/u;
/** An AWS ARN anywhere in a string (a customer's role ARN carries their account id). */
const AWS_ARN = /arn:aws[a-z-]*:[^\s"']+/u;
export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const hashed = (value: unknown): { $sha256: string } => ({ $sha256: sha256(canonicalJson(value)) });

/** The id of a KMS key or alias from whatever the operator typed (an ARN carries the account id; the id alone does not). */
export function keyIdOf(value: string): string {
  if (!value.startsWith("arn:")) return value;
  const alias = value.indexOf(":alias/");
  return alias >= 0 ? value.slice(alias + 1) : value.slice(value.lastIndexOf("/") + 1);
}

/** JSON-plain copy of a stored value: a DynamoDB set or binary value becomes tagged JSON, secret-looking attributes and values become `{ $sha256 }`, undefined is dropped. */
export function plain(value: unknown, name?: string): unknown {
  if (name !== undefined && SECRET_NAME.test(name) && value !== undefined && value !== null) return hashed(plain(value));
  if (typeof value === "string" && (SECRET_VALUE.test(value) || AWS_ARN.test(value))) return hashed(value);
  if (value instanceof Set) return { $set: [...value].map((member) => plain(member)).sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))) };
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("base64") };
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (Array.isArray(value)) return value.map((member) => plain(member));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value as Item).filter(([, member]) => member !== undefined).map(([key, member]) => [key, plain(member, key)]));
  }
  return value;
}

export function rowOf(kind: string, item: Item): Row {
  const { pk, sk, entityType, ...rest } = item;
  if (typeof pk !== "string" || typeof sk !== "string") throw new Error("a stored item has no string key");
  return { pk, sk, kind, entityType: typeof entityType === "string" ? entityType : kind, attrs: plain(rest) as Record<string, unknown> };
}

export const rowSha256 = (row: Row | SecretRow): string => sha256(canonicalJson(row));
export const rowId = (row: Row): string => `${row.pk}\u0000${row.sk}`;
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byKey = (a: Row, b: Row): number => compareText(a.pk, b.pk) || compareText(a.sk, b.sk);

/** Collects rows once per key, in one table; every read is checked against the key it asked for. */
class Collector {
  readonly rows = new Map<string, Row>();
  readonly warnings: string[] = [];
  constructor(readonly reader: Reader) {}

  private add(kind: string, item: Item): Row {
    const row = rowOf(kind, item);
    if (this.rows.size >= ROWS_MAX && !this.rows.has(rowId(row))) throw new Error(`more than ${ROWS_MAX} rows: the export stops instead of writing a part`);
    if (!this.rows.has(rowId(row))) this.rows.set(rowId(row), row);
    return row;
  }

  /** GetItem. The row is returned (and kept) only when it names the key asked for. */
  async get(kind: string, key: Key): Promise<Item | undefined> {
    const item = await this.reader.get(key);
    if (item === undefined) return undefined;
    if (item.pk !== key.pk || item.sk !== key.sk) throw new Error("a read returned a different key than it asked for");
    this.add(kind, item);
    return item;
  }

  /** A GetItem whose row is kept only when its `companyId` is this company (a shared key must never export another company's row). */
  async getOwn(kind: string, key: Key, company: string, attrs: readonly string[] = ["companyId"]): Promise<Item | undefined> {
    const item = await this.reader.get(key);
    if (item === undefined) return undefined;
    if (item.pk !== key.pk || item.sk !== key.sk) throw new Error("a read returned a different key than it asked for");
    if (!attrs.some((attr) => item[attr] === company)) { this.warnings.push(`a ${kind} row names another company and was left out`); return undefined; }
    this.add(kind, item);
    return item;
  }

  /** Query one partition. Every item must sit in it. With `owns`, an item it refuses is left out (and noted). */
  async partition(kind: string | ((item: Item) => string), pk: string, prefix?: string, owns?: (item: Item) => boolean): Promise<Item[]> {
    const items = await this.reader.query(pk, prefix);
    const kept: Item[] = [];
    for (const item of items) {
      if (item.pk !== pk || typeof item.sk !== "string" || (prefix !== undefined && !item.sk.startsWith(prefix))) throw new Error("a query returned an item outside its partition");
      const named = typeof kind === "string" ? kind : kind(item);
      if (owns !== undefined && !owns(item)) { this.warnings.push(`a ${named} row names another company and was left out`); this.leftOut(named, item); continue; }
      this.add(named, item);
      kept.push(item);
    }
    return kept;
  }

  /** A channel link row, kept only when it belongs to the person whose reverse row led to it (a stale reverse row must not export another person's link). */
  async getLink(kind: string, key: Key, person: string): Promise<Item | undefined> {
    const item = await this.reader.get(key);
    if (item === undefined) return undefined;
    if (item.pk !== key.pk || item.sk !== key.sk) throw new Error("a read returned a different key than it asked for");
    if (item.developerId !== person) { this.warnings.push(`a ${kind} row belongs to another person and was left out`); return undefined; }
    this.add(kind, item);
    return item;
  }

  /**
   * A GetItem on Cloud's Companies table: kept when its `companyId` is this company, or when it has none and its key is the company's own partition (`COMPANY#<c>`); an item that names another
   * company, or a shared-key item (`GITHUBTRIAL#...`) with no company at all, is left out. An absent item is simply absent.
   */
  async getCloud(kind: string, key: Key, company: string): Promise<Item | undefined> {
    const item = await this.reader.get(key);
    if (item === undefined) return undefined;
    if (item.pk !== key.pk || item.sk !== key.sk) throw new Error("a read returned a different key than it asked for");
    if (!cloudOwns(item, company)) { this.warnings.push(`a ${kind} row names another company and was left out`); this.leftOut(kind, item); return undefined; }
    this.add(kind, item);
    return item;
  }

  /**
   * A Cloud row of a kind the company move copies (settings, AI choice, a spending-limit override) that names ANOTHER company is left out of the export, but its KEY is kept as a fact (kind and key only, nothing else of it):
   * the old gateway refused the calls such a row governed, so the copy must refuse this company too, never read the row as "no limit".
   */
  private leftOut(kind: string, item: Item): void {
    if (kind === "CLOUD_SETTINGS" || kind === "CLOUD_AGENT_AI" || kind === "CLOUD_SPEND_LIMIT") this.add("CLOUD_LEFT_OUT", { pk: item.pk, sk: item.sk, was: kind });
  }

  /** An item that is not there, kept as a row of its own so "absent" is a recorded fact (the install-wide pause: absent means Rovara's AI is on). */
  absent(kind: string, key: Key): void { this.add(kind, { ...key, absent: true }); }

  /** The key part after `prefix` in each item's sort key, only when it is a plain key part. */
  parts(items: Item[], prefix: string, what: string): string[] {
    const found: string[] = [];
    for (const item of items) {
      const part = typeof item.sk === "string" && item.sk.startsWith(prefix) ? item.sk.slice(prefix.length) : "";
      if (KEY_PART.test(part)) found.push(part);
      else this.warnings.push(`a ${what} row has a sort key that is not a plain key part and was not followed`);
    }
    return found;
  }

  sorted(): Row[] { return [...this.rows.values()].sort(byKey); }
}

/** Whether a Cloud Companies row is this company's: it names the company, or names none and sits in `COMPANY#<company>`. */
export const cloudOwns = (item: Item, company: string): boolean => item.companyId === company || (item.companyId === undefined && item.pk === `${GATEWAY_COMPANY_SETTINGS.partitionPrefix}${company}`);

export interface WalkOptions {
  /** Workspace ids whose `WORKSPACE#<id>` / META company pointer is also exported (WORKSPACE_COMPANY_POINTER; optional, left out by default). */
  workspaceIds?: readonly string[];
}

/**
 * Keys come from the code's own builders (contracts/org-scoped-keys.ts, channel-adapter.ts and the broker modules named in the imports), so a key change in the code is a change here. Three are not
 * exported by the code and are written out by hand, each matching its writer: `DEVELOPER#<person>` / `META` (developer/store.ts), `GITHUB_INSTALLATION#<id>` / `BINDING` (aws/github-credentials.ts
 * `bindingKey`, module-private) and the person's reverse channel-link partition's placeholder actor below. Where a builder makes a row key and the walk needs its PARTITION, the builder is called
 * with a placeholder and `.pk` is taken.
 */
const PLACEHOLDER_ACTOR = { channel: "example", tenant: "t", userId: "u" } as const;
const PLACEHOLDER_PERSON = "0".repeat(64);
const asCompany = (company: string): OrgId => company;

/**
 * What the SIGN-IN table holds for the company (its own table: the sign-in role is the only writer; developer/company-membership.ts, install-company.ts, developer/store.ts): the company record, the
 * install-company setting, the member view `ORG#<c>#MEMBERS` (the only way to list a company's people without a Scan), and for each member the membership `COMPANY_MEMBER#<p>` and the sign-in record
 * `DEVELOPER#<p>`. Returns the members' person ids, which the State-table walk follows.
 */
async function walkSignIn(c: Collector, company: string): Promise<string[]> {
  await c.getOwn("COMPANY", companyKey(company), company);
  const members = await c.partition("COMPANY_MEMBER_VIEW", orgScoped(asCompany(company), "MEMBERS"), "MEMBER#");
  const install = await c.getOwn("INSTALL_COMPANY", INSTALL_COMPANY_KEY, company);
  const people = new Set(c.parts(members, "MEMBER#", "company member"));
  if (typeof install?.ownerClaimedBy === "string" && KEY_PART.test(install.ownerClaimedBy)) people.add(install.ownerClaimedBy);
  for (const person of [...people].sort()) {
    await c.getOwn("COMPANY_MEMBERSHIP", membershipKey(person), company);
    // `DEVELOPER#<person>` / `META` (developer/store.ts; the key is not exported by the code)
    await c.get("DEVELOPER", { pk: `DEVELOPER#${person}`, sk: "META" });
  }
  return [...people];
}

/** A project's META row (PROJECT_META) and SELECTION row (PROJECT_SELECTION) by GetItem, and its revisions (PROJECT, `REV#` rows) by Query: nothing else in the partition is a keep-list record. */
async function walkProject(c: Collector, company: string, name: string): Promise<void> {
  await c.get("PROJECT_META", projectMetaKey(asCompany(company), name));
  await c.get("PROJECT_SELECTION", projectSelectionKey(asCompany(company), name));
  await c.partition("PROJECT", projectPk(asCompany(company), name), PROJECT_REVISION_SK_PREFIX);
}

async function walkProjects(c: Collector, company: string, people: Set<string>): Promise<string[]> {
  const catalog = await c.partition("PROJECT_CATALOG", orgProjectCatalogPk(asCompany(company)), "PROJECT#");
  const names = new Set(c.parts(catalog, "PROJECT#", "project catalog"));
  for (const person of people) {
    const grants = await c.partition("MEMBERSHIP", memberGrantsPk(asCompany(company), person), "PROJECT#");
    for (const name of c.parts(grants, "PROJECT#", "membership")) names.add(name);
  }
  for (const name of [...names].sort()) {
    await walkProject(c, company, name);
    const members = await c.partition("PROJECT_MEMBER", projectMembersPkFor(asCompany(company), name), "DEVELOPER#");
    for (const person of c.parts(members, "DEVELOPER#", "project member")) people.add(person);
  }
  return [...names];
}

/** The forward channel-link key a reverse row (`DEVELOPER_CHANNEL_LINKS`, sk `<channel>/<tenant>/<user>`) points at, from its actor or, failing that, its sort key. */
export function channelActorOf(item: Item): { channel: string; tenant: string; userId: string } | undefined {
  const actor = item.actor as Item | undefined;
  const parts = typeof item.sk === "string" ? item.sk.split("/") : [];
  const channel = typeof actor?.channel === "string" ? actor.channel : parts[0];
  const tenant = typeof actor?.tenant === "string" ? actor.tenant : parts[1];
  const userId = typeof actor?.userId === "string" ? actor.userId : parts.slice(2).join("/");
  return channel && tenant && userId ? { channel, tenant, userId } : undefined;
}

type Actor = { channel: string; tenant: string; userId: string };

/** The forward link key of an actor: company-scoped, or the registered adapters' unscoped one (which the code refuses for Slack, so none is looked up). */
function forwardLinkKey(company: string, actor: Actor, scoped: boolean): Key | undefined {
  if (scoped) return orgChannelLinkKey(asCompany(company), actor);
  return actor.channel === "slack" ? undefined : channelLinkKey(actor);
}

async function walkPerson(c: Collector, company: string, person: string): Promise<Actor[]> {
  const scoped = await c.partition("CHANNEL_LINK_OF", orgDeveloperChannelLinkKey(asCompany(company), person, PLACEHOLDER_ACTOR).pk);
  const unscoped = await c.partition("CHANNEL_LINK_OF", developerChannelLinkKey(person, PLACEHOLDER_ACTOR).pk);
  const actors: Actor[] = [];
  for (const [item, isScoped] of [...scoped.map((i) => [i, true] as const), ...unscoped.map((i) => [i, false] as const)]) {
    const actor = channelActorOf(item);
    let key: Key | undefined;
    try { key = actor === undefined ? undefined : forwardLinkKey(company, actor, isScoped); }
    catch { c.warnings.push("a channel link reverse row names an actor the code refuses and was not followed"); continue; }
    if (actor === undefined) { c.warnings.push("a channel link reverse row names no actor and was not followed"); continue; }
    if (key !== undefined) await c.getLink("CHANNEL_LINK", key, person);
    actors.push(actor);
  }
  return actors;
}

/** The install's old company layout, read only where it exists: the person's pointer (`DEVELOPER_ORG#<p>`), and the company's own record, member records and ban list (`ORG#<c>` ...). */
async function walkLegacy(c: Collector, company: string, people: readonly string[]): Promise<void> {
  for (const person of people) {
    if (/^[a-f0-9]{64}$/u.test(person)) await c.getOwn("DEVELOPER_ORG_POINTER", developerOrgPointerKey(person), company, ["orgId", "companyId"]);
  }
  await c.get("LEGACY_COMPANY", installCompanyKey(asCompany(company)));
  await c.partition("LEGACY_MEMBER", orgPk(asCompany(company)), "MEMBER#");
  await c.partition("LEGACY_BAN", installCompanyBanKey(asCompany(company), PLACEHOLDER_PERSON).pk);
}

/**
 * The project-to-channel links (the pilot's most important record): every Slack workspace the company has, its own partition `ORG#<c>#SLACK_BINDING#<team>` (`CHANNEL#<channel>` rows), and the
 * bindings of another adapter's tenants seen in the company's channel links (`ORG#<c>#BINDING#<channel>/<tenant>`, `SPACE#<space>` rows). Also the company's connected-workspace record and, for
 * each team, the claim `SLACK_TEAM#<team>` / `ORG` the old layout wrote.
 */
async function walkChannelBindings(c: Collector, company: string, teams: readonly string[], bound: readonly string[], actors: readonly Actor[]): Promise<void> {
  await c.getOwn("SLACK_COMPANY_INSTALL", companyInstallKey(company), company);
  const slackTeams = new Set([...teams, ...actors.filter((actor) => actor.channel === "slack").map((actor) => actor.tenant)].filter((team) => KEY_PART.test(team)));
  for (const team of [...slackTeams].sort()) {
    await c.partition("SLACK_CHANNEL_BINDING", slackBindingPk(asCompany(company), team), SLACK_BINDING_SK_PREFIX);
    await c.getOwn("SLACK_TEAM_COMPANY_CLAIM", { pk: `SLACK_TEAM#${team}`, sk: "ORG" }, company, ["orgId", "companyId"]);
  }
  // The bindings written before companies had their own partitions (`SLACK_BINDING#<team>`, unscoped) carry no company attribute, so nothing in a row says whose it is: they are read only for the
  // workspaces whose binding (`SLACK_TEAM#<team>` / BINDING) names THIS company. A team taken from a member's link, or listed in the company's view but bound elsewhere, is not looked up, and other
  // adapters' unscoped partitions are not read at all.
  for (const team of [...new Set(bound)].sort()) await c.partition("SLACK_CHANNEL_BINDING_LEGACY", channelBindingPartition("slack", team), channelBindingSortPrefix("slack"));
  const others = new Map(actors.filter((actor) => actor.channel !== "slack").map((actor) => [`${actor.channel}/${actor.tenant}`, actor] as const));
  for (const [, actor] of [...others].sort(([x], [y]) => compareText(x, y))) {
    let pk: string;
    try { pk = orgScoped(asCompany(company), channelBindingPartition(actor.channel, actor.tenant)); }
    catch { c.warnings.push("a channel link names a tenant the code refuses; its bindings were not looked up"); continue; }
    await c.partition("CHANNEL_BINDING", pk, channelBindingSortPrefix(actor.channel));
  }
  const found = [...c.rows.values()].some((row) => row.kind.startsWith("SLACK_CHANNEL_BINDING"));
  if (slackTeams.size > 0 && !found) c.warnings.push(`no Slack channel binding was found for the company's ${slackTeams.size} Slack workspace(s)`);
}

async function walkGithub(c: Collector, company: string): Promise<void> {
  const installs = await c.partition("GITHUB_COMPANY_INSTALLATION", companyInstallationKey(company, 0).pk, "INSTALLATION#");
  // the binding key is `GITHUB_INSTALLATION#<id>` / `BINDING` (github-credentials.ts bindingKey, module-private)
  for (const id of c.parts(installs, "INSTALLATION#", "GitHub installation")) await c.getOwn("GITHUB_INSTALLATION_BINDING", { pk: `GITHUB_INSTALLATION#${id}`, sk: "BINDING" }, company);
  await c.partition("GITHUB_ACCOUNT_LINK", githubAccountsPk(company));
  await c.partition("GITHUB_ACCOUNT_OF", githubPeoplePk(company));
}

/** The Slack team ids the company lists (all of them) and those whose binding names this company (their secret names are built from those). */
async function walkSlack(c: Collector, company: string): Promise<{ teams: string[]; bound: string[] }> {
  const views = await c.partition("SLACK_COMPANY_WORKSPACE", companyWorkspaceKey(company, "T").pk, "TEAM#");
  const teams = c.parts(views, "TEAM#", "Slack workspace");
  const bound: string[] = [];
  for (const team of teams) if (await c.getOwn("SLACK_WORKSPACE_BINDING", teamKey(team), company) !== undefined) bound.push(team);
  return { teams, bound };
}

async function walkLinear(c: Collector, company: string): Promise<void> {
  const connection = await c.getOwn("LINEAR_CONNECTION", linearConnectionKey(company), company);
  const organization = connection?.organizationId;
  if (typeof organization === "string" && KEY_PART.test(organization)) await c.getOwn("LINEAR_WORKSPACE_BINDING", linearWorkspaceKey(organization), company);
  await c.partition("LINEAR_PROJECT_TEAM", linearTeamsPk(company), "PROJECT#");
}

async function walkAccountLinks(c: Collector, company: string): Promise<void> {
  await c.partition("ACCOUNT_LINK", accountLinksPk(company), "ACCT#");
  await c.partition("ACCOUNT_OF", accountOfPk(company), "PERSON#");
}

/** Everything of the company's keep-list in the State table and in the sign-in table, and the Slack team ids (for the secret names). */
export async function walkState(state: Reader, signIn: Reader, company: string, options: WalkOptions = {}): Promise<{ rows: Row[]; signInRows: Row[]; warnings: string[]; slackTeams: string[] }> {
  if (!COMPANY_ID.test(company)) throw new Error("--company is not a company id");
  const ci = new Collector(signIn);
  const people = new Set(await walkSignIn(ci, company));
  const c = new Collector(state);
  await walkProjects(c, company, people);
  // The company's rules (COMPANY-MOVE): one row, written only by the company-records route and the operator copy.
  await c.get("COMPANY_RULES", orgSettingsKey(asCompany(company), "COMPANY_RULES"));
  const actors: Actor[] = [];
  for (const person of [...people].sort()) actors.push(...await walkPerson(c, company, person));
  await walkLegacy(c, company, [...people].sort());
  await walkGithub(c, company);
  const slack = await walkSlack(c, company);
  await walkChannelBindings(c, company, slack.teams, slack.bound, actors);
  await walkLinear(c, company);
  await walkAccountLinks(c, company);
  for (const id of options.workspaceIds ?? []) {
    if (KEY_PART.test(id)) await c.getOwn("WORKSPACE_COMPANY_POINTER", { pk: `WORKSPACE#${id}`, sk: "META" }, company);
  }
  return { rows: c.sorted(), signInRows: ci.sorted(), warnings: [...ci.warnings, ...c.warnings], slackTeams: slack.bound };
}

/**
 * Cloud's Companies table, for the later company-data copy: settings, agent AI choice and spend-limit overrides (the gateway reads these: model-gateway/deploy.ts constants), and PROFILE and TRIAL /
 * GITHUBTRIAL (Cloud's own, private: their keys are as Cloud's company-dynamo.ts documents them; each is exported only if present). A GetItem per key and one Query per spend-limit kind.
 */
export async function walkCompanies(reader: Reader, company: string): Promise<{ rows: Row[]; warnings: string[] }> {
  if (!COMPANY_ID.test(company)) throw new Error("--company is not a company id");
  const c = new Collector(reader);
  const pk = `${GATEWAY_COMPANY_SETTINGS.partitionPrefix}${company}`;
  await c.getCloud("CLOUD_SETTINGS", { pk, sk: GATEWAY_COMPANY_SETTINGS.sortKey }, company);
  await c.getCloud("CLOUD_AGENT_AI", { pk, sk: GATEWAY_COMPANY_AGENT_AI.sortKey }, company);
  await c.getCloud("CLOUD_PROFILE", { pk, sk: "PROFILE" }, company);
  const trial = await c.getCloud("CLOUD_TRIAL", { pk, sk: "TRIAL" }, company);
  const githubUser = trial?.githubUserId;
  if (typeof githubUser === "string" || typeof githubUser === "number") await c.getCloud("CLOUD_GITHUB_TRIAL", { pk: `GITHUBTRIAL#${String(githubUser)}`, sk: "TRIAL" }, company);
  for (const limit of GATEWAY_COMPANY_SPEND_LIMITS.kinds) await c.partition("CLOUD_SPEND_LIMIT", pk, limit.sortPrefix, (item) => cloudOwns(item, company));
  // The install-wide pause of Rovara's AI (one item in a reserved partition, not a company's): present or absent is recorded either way, because the company move copies it and a pause that appears later is a change.
  if (await c.get("CLOUD_INSTALL_PAUSE", { ...ROVARA_AI_SETTING }) === undefined) c.absent("CLOUD_INSTALL_PAUSE", { ...ROVARA_AI_SETTING });
  return { rows: c.sorted(), warnings: c.warnings };
}

/** The partition of one company's rows in the gateway's product-keys table: `CO#` + JSON [issuer, company] (model-gateway/product-keys.ts). */
export const productKeysPk = (issuer: string, company: string): string => `${GATEWAY_COMPANY_KEY_PREFIX}${JSON.stringify([issuer, company])}`;

/** The company's own AI-key records in the gateway's product-keys table: its key document (`doc#`) and key rows (`key#`, sealed; each only as hashes). Receipts, audits and role claims are left out. */
export async function walkProductKeys(reader: Reader, issuer: string, company: string): Promise<{ rows: Row[]; warnings: string[] }> {
  if (!COMPANY_ID.test(company)) throw new Error("--company is not a company id");
  const c = new Collector(reader);
  const pk = productKeysPk(issuer, company);
  await c.partition("PRODUCT_KEY_DOC", pk, "doc#");
  await c.partition("PRODUCT_KEY", pk, "key#");
  return { rows: c.sorted(), warnings: c.warnings };
}

/** The kind of each fixed sort key in the company-records partition (a limit is any `LIMIT#...` key; every other key is `COMPANY_RECORD_OTHER`). */
const COMPANY_RECORD_KINDS: ReadonlyMap<string, string> = new Map([
  ["AI_SOURCE", "COMPANY_AI_SOURCE"], ["LEARNING_SWITCH", "COMPANY_LEARNING_SWITCH"],
  [GATEWAY_COMPANY_RECORDS.reachableModels, "COMPANY_REACHABLE_MODELS"], [GATEWAY_COMPANY_RECORDS.reachableBudget, "COMPANY_REACHABLE_BUDGET"],
]);

/**
 * The company's own records in the gateway's company-records table (COMPANY-MOVE: limits, AI choice, lessons switch; and the gateway's own reachable-models snapshot and day budget, which it rewrites by itself), one Query of its `CO#[issuer, company]` partition, and the install pause (one item of a reserved partition, present or
 * absent, recorded either way). Values are exported as stored (they hold amounts, a source name and a switch: no secret). After the move this is the backup of what the company set, and what `check` compares.
 */
export async function walkCompanyRecords(reader: Reader, issuer: string, company: string): Promise<{ rows: Row[]; warnings: string[] }> {
  if (!COMPANY_ID.test(company)) throw new Error("--company is not a company id");
  const c = new Collector(reader);
  const kindOf = (item: Item): string => (typeof item.sk !== "string" ? "COMPANY_RECORD_OTHER" : item.sk.startsWith("LIMIT#") ? "COMPANY_LIMIT" : COMPANY_RECORD_KINDS.get(item.sk) ?? "COMPANY_RECORD_OTHER");
  await c.partition(kindOf, productKeysPk(issuer, company));
  if (await c.get("COMPANY_RECORDS_PAUSE", { ...ROVARA_AI_SETTING }) === undefined) c.absent("COMPANY_RECORDS_PAUSE", { ...ROVARA_AI_SETTING });
  return { rows: c.sorted(), warnings: c.warnings };
}

/** The secret names whose metadata is recorded: each bound Slack team's token, the Linear app's settings, and any name the operator adds. Names only, never values. */
export function secretNames(input: { company: string; env?: string; slackTeams: readonly string[]; connectorPrefix: string; extra: readonly string[] }): string[] {
  const names = new Set<string>();
  if (input.env !== undefined) for (const team of input.slackTeams) names.add(`agentx/${input.env}/slack-workspaces/${input.company}/${team}`);
  names.add(`${input.connectorPrefix}linear-oauth-app`);
  for (const name of input.extra) names.add(name);
  return [...names].sort();
}

export async function describeSecrets(describer: Describer, names: readonly string[]): Promise<SecretRow[]> {
  const rows: SecretRow[] = [];
  for (const name of names) {
    const facts = await describer.describe(name);
    rows.push(facts === undefined ? { name, present: false, attrs: {} } : { name, present: true, attrs: plain(facts) as Record<string, unknown> });
  }
  return rows;
}

/** KMS keys by id: an ARN is reduced to the key id first (it carries the account id), and a key that exists is recorded under the id KMS reports. */
export async function describeKeys(describer: Describer, keyIds: readonly string[]): Promise<SecretRow[]> {
  const rows = await describeSecrets(describer, [...new Set(keyIds.map(keyIdOf))].sort());
  return rows.map((row) => (row.present && typeof row.attrs["keyId"] === "string" ? { ...row, name: keyIdOf(row.attrs["keyId"]) } : row));
}

export async function snapshotOf(input: {
  state: Reader; signIn: Reader; companies?: Reader; productKeys?: { reader: Reader; issuer: string }; companyRecords?: { reader: Reader; issuer: string }; kms?: { describer: KmsDescriber; keyIds: readonly string[] };
  secrets: SecretDescriber; company: string; env?: string; connectorPrefix: string; extraSecrets: readonly string[]; options?: WalkOptions;
}): Promise<Snapshot> {
  const state = await walkState(input.state, input.signIn, input.company, input.options);
  const companies = input.companies === undefined ? { rows: [], warnings: [] } : await walkCompanies(input.companies, input.company);
  const productKeys = input.productKeys === undefined ? { rows: [], warnings: [] } : await walkProductKeys(input.productKeys.reader, input.productKeys.issuer, input.company);
  const companyRecords = input.companyRecords === undefined ? { rows: [], warnings: [] } : await walkCompanyRecords(input.companyRecords.reader, input.companyRecords.issuer, input.company);
  const kms = input.kms === undefined ? [] : await describeKeys(input.kms.describer, input.kms.keyIds);
  const names = secretNames({ company: input.company, ...(input.env === undefined ? {} : { env: input.env }), slackTeams: state.slackTeams, connectorPrefix: input.connectorPrefix, extra: input.extraSecrets });
  return { state: state.rows, signIn: state.signInRows, companies: companies.rows, productKeys: productKeys.rows, companyRecords: companyRecords.rows, secrets: await describeSecrets(input.secrets, names), kms, warnings: [...state.warnings, ...companies.warnings, ...productKeys.warnings] };
}

// ---- the files ----

export const FILES = { state: "state-rows.jsonl", signIn: "signin-rows.jsonl", companies: "companies-rows.jsonl", productKeys: "product-keys-rows.jsonl", companyRecords: "company-records-rows.jsonl", secrets: "secrets.jsonl", kms: "kms.jsonl", manifest: "manifest.json", hashes: "hash-manifest.json" } as const;

const lines = (rows: readonly (Row | SecretRow)[]): string => rows.map((row) => `${canonicalJson(row)}\n`).join("");

export interface Manifest { version: 1; counts: Record<string, number>; total: number; rows: Array<{ table: string; pk: string; sk: string; sha256: string }>; secrets: Array<{ name: string; sha256: string }>; kms: Array<{ name: string; sha256: string }>; exportSha256: string; options?: StoredOptions }

/** The manifest: counts per record type, a SHA-256 per row (with its key), and one digest of all of them. */
export function manifestOf(snapshot: Snapshot, options?: StoredOptions): Manifest {
  const counts: Record<string, number> = {};
  for (const row of [...snapshot.state, ...snapshot.signIn, ...snapshot.companies, ...snapshot.productKeys, ...snapshot.companyRecords]) counts[row.kind] = (counts[row.kind] ?? 0) + 1;
  const rows = [
    ...snapshot.state.map((row) => ({ table: TABLE_STATE, pk: row.pk, sk: row.sk, sha256: rowSha256(row) })),
    ...snapshot.signIn.map((row) => ({ table: TABLE_SIGNIN, pk: row.pk, sk: row.sk, sha256: rowSha256(row) })),
    ...snapshot.companies.map((row) => ({ table: TABLE_COMPANIES, pk: row.pk, sk: row.sk, sha256: rowSha256(row) })),
    ...snapshot.productKeys.map((row) => ({ table: TABLE_PRODUCT_KEYS, pk: row.pk, sk: row.sk, sha256: rowSha256(row) })),
    ...snapshot.companyRecords.map((row) => ({ table: TABLE_COMPANY_RECORDS, pk: row.pk, sk: row.sk, sha256: rowSha256(row) })),
  ];
  const secrets = snapshot.secrets.map((row) => ({ name: row.name, sha256: rowSha256(row) }));
  const kms = snapshot.kms.map((row) => ({ name: row.name, sha256: rowSha256(row) }));
  counts["SECRET_DESCRIBED"] = snapshot.secrets.filter((row) => row.present).length;
  counts["KMS_DESCRIBED"] = snapshot.kms.filter((row) => row.present).length;
  const exportSha256 = sha256([...rows.map((row) => row.sha256), ...secrets.map((row) => row.sha256), ...kms.map((row) => row.sha256)].join("\n"));
  return { version: 1, counts, total: rows.length, rows, secrets, kms, exportSha256, ...(options === undefined ? {} : { options }) };
}

/** The same counts and digests with no key, name or person id in it: the one file that may be committed or pasted into a message. */
export function hashManifestOf(manifest: Manifest): { version: 1; counts: Record<string, number>; total: number; rowSha256: string[]; exportSha256: string } {
  return { version: 1, counts: manifest.counts, total: manifest.total, rowSha256: manifest.rows.map((row) => row.sha256).sort(), exportSha256: manifest.exportSha256 };
}

/** The real path of `directory` as far as it exists (symbolic links followed), with the part that does not exist yet put back. */
export function realPathOf(directory: string): string {
  const target = resolve(directory);
  const missing: string[] = [];
  let existing = target;
  while (!existsSync(existing) && dirname(existing) !== existing) { missing.unshift(existing.slice(dirname(existing).length + 1)); existing = dirname(existing); }
  return join(realpathSync.native(existing), ...missing);
}

/** Whether two paths are the same directory: the same real path (symbolic links followed, the disk's own letter case), or the same device and inode when both exist. */
export function sameDirectory(a: string, b: string): boolean {
  if (realPathOf(a) === realPathOf(b)) return true;
  if (!existsSync(a) || !existsSync(b)) return false;
  const [first, second] = [statSync(a), statSync(b)];
  return first.dev === second.dev && first.ino === second.ino;
}

/** Throws when `directory` is inside a git work tree (a `.git` entry in it or any parent, after following symbolic links), so an export can never be committed by accident. */
export function assertOutsideRepository(directory: string): void {
  let current = realPathOf(directory);
  for (;;) {
    if (existsSync(resolve(current, ".git"))) throw new Error("--out is inside a git repository; the export holds emails and names and must stay outside every repository");
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/** Before anything is written: outside every repository, and (unless `force`) not a symbolic link and not an existing directory that holds something. */
export function prepareOutput(directory: string, force: boolean): void {
  assertOutsideRepository(directory);
  const target = resolve(directory);
  if (!existsSync(target)) return;
  if (lstatSync(target).isSymbolicLink() && !force) throw new Error("--out is a symbolic link; give the real directory (or --force)");
  if (!statSync(target).isDirectory()) throw new Error("--out exists and is not a directory");
  if (readdirSync(target).length > 0 && !force) throw new Error("--out is not empty; use a new directory (or --force to write into it)");
}

export interface FileWriter { mkdir(directory: string): void; write(file: string, text: string): void }

export interface WriteOptions { force?: boolean; options?: StoredOptions }

/** Writes the export: a new (or empty) directory at mode 0700, files at 0600 (tightened even when --force wrote into a directory that was looser). */
export function writeSnapshot(directory: string, snapshot: Snapshot, writer: FileWriter, how: WriteOptions = {}): Manifest {
  prepareOutput(directory, how.force === true);
  writer.mkdir(directory);
  const manifest = manifestOf(snapshot, how.options);
  const files: Array<[string, string]> = [
    [FILES.state, lines(snapshot.state)], [FILES.signIn, lines(snapshot.signIn)], [FILES.companies, lines(snapshot.companies)], [FILES.productKeys, lines(snapshot.productKeys)], [FILES.companyRecords, lines(snapshot.companyRecords)], [FILES.secrets, lines(snapshot.secrets)], [FILES.kms, lines(snapshot.kms)],
    [FILES.manifest, `${JSON.stringify(manifest, null, 2)}\n`], [FILES.hashes, `${JSON.stringify(hashManifestOf(manifest), null, 2)}\n`],
  ];
  for (const [file, text] of files) {
    writer.write(resolve(directory, file), text);
    chmodSync(resolve(directory, file), 0o600);
  }
  chmodSync(resolve(directory), 0o700);
  return manifest;
}

export function parseLines<T>(text: string): T[] {
  return text.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as T);
}

// ---- DynamoDB ----

type Client = { send(command: unknown): Promise<unknown> };

/** The DynamoDB reader: GetCommand and QueryCommand only, both consistent; a query follows `LastEvaluatedKey` to the end. */
export function dynamoReader(client: Client, table: string): Reader {
  return {
    async get(key) {
      const answer = await client.send(new GetCommand({ TableName: table, Key: { pk: key.pk, sk: key.sk }, ConsistentRead: true })) as { Item?: Item };
      return answer.Item;
    },
    async query(pk, prefix) {
      const items: Item[] = [];
      let start: Item | undefined;
      do {
        const answer = await client.send(new QueryCommand({
          TableName: table, ConsistentRead: true,
          KeyConditionExpression: prefix === undefined ? "pk = :pk" : "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: { ":pk": pk, ...(prefix === undefined ? {} : { ":prefix": prefix }) },
          ...(start === undefined ? {} : { ExclusiveStartKey: start }),
        })) as { Items?: Item[]; LastEvaluatedKey?: Item };
        items.push(...(answer.Items ?? []));
        if (items.length > ROWS_MAX) throw new Error(`one partition holds more than ${ROWS_MAX} items`);
        start = answer.LastEvaluatedKey;
      } while (start !== undefined);
      return items;
    },
  };
}
