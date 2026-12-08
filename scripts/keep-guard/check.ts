// KEEP-GUARD check: exports the company's keep-list again and compares it with a stored export.
//
//   npx tsx scripts/keep-guard/check.ts --company org_<id> --profile <p> --region <r> --against <export dir> [--out <dir to keep the new export>] [same options as export.ts]
//
// Besides the State table rows it compares Cloud's Companies rows, the gateway's product-key rows and the KMS key's state.
// PASS needs every old row to still exist and every old attribute to be equal, except the attributes in ATTRIBUTE_RULES that legitimately move. New rows and new attributes pass.
// A change a person makes (a role, a name, an archived project) is REPORTED, not failed. A DELETED row always fails, including a deletion a person meant (a member or channel link removed, a project
// unlinked): look at it, and take a fresh baseline after an intended removal. The output names keys (pk / sk) and attribute names only: never a value, an email or a name.
// Review ATTRIBUTE_RULES before the first production comparison: an attribute that moves in normal use and is not listed makes the check fail every time.
// Exit code: 0 PASS, 1 FAIL, 2 bad arguments or a stored export that does not match its own manifest.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CONNECTOR_SECRET_PREFIX, canonicalJson } from "../../packages/contracts/src/index.js";
import { CURRENT_STAGE } from "../../packages/model-gateway/src/product-keys.js";
import { DEFAULT_STACK, accountHint, awsCli, awsConnections, parseArguments, resolveTables, storedOptionsOf, takeSnapshot, tablesLine, withTables, writeToDisk, type Connections, type Options } from "./export.js";
import { FILES, keyIdOf, parseLines, rowId, rowSha256, sameDirectory, type Manifest, type Row, type SecretRow, type Snapshot, type StoredOptions } from "./rows.js";

/**
 * `moves`: legitimately changes in normal use (a webhook, a token refresh, a sign-in): silent. `person`: a person made the change: reported, never a failure.
 * The first rule that names the attribute (or `*`) and the record type decides; a more specific rule is listed before a general one.
 */
export interface AttributeRule {
  attr: string; kinds?: readonly string[]; as: "moves" | "person";
  /** Only a rise passes (a counter such as a revision number). */ onlyRises?: boolean;
  /** An attribute that existed and is gone fails, though a change of it passes. */ failsOnRemoval?: boolean;
  /** Only a removal passes: a changed value fails. */ onlyRemoval?: boolean;
}

const CLOUD_KINDS = ["CLOUD_SETTINGS", "CLOUD_PROFILE", "CLOUD_AGENT_AI", "CLOUD_TRIAL", "CLOUD_GITHUB_TRIAL", "CLOUD_SPEND_LIMIT", "CLOUD_INSTALL_PAUSE", "CLOUD_LEFT_OUT"] as const;
const rulesFor = (attrs: readonly string[], kinds: readonly string[] | undefined, as: "moves" | "person"): AttributeRule[] => attrs.map((attr): AttributeRule => ({ attr, ...(kinds === undefined ? {} : { kinds }), as }));

export const ATTRIBUTE_RULES: readonly AttributeRule[] = [
  { attr: "updatedAt", as: "moves" },
  // Who last updated a record: a re-link of the same project by someone else rewrites a channel binding's `updatedBy`; on any other record it is a person's change.
  { attr: "updatedBy", kinds: ["SLACK_CHANNEL_BINDING", "CHANNEL_BINDING"], as: "moves" }, { attr: "updatedBy", as: "person" },
  // A removed member keeps the row, marked revoked: reported.
  { attr: "revokedAt", as: "person" }, { attr: "revokedBy", as: "person" },
  // GitHub's webhooks write an installation's `state` (active, suspended, uninstalled; see `verdictOf`: only a state that is not active is reported) and when.
  { attr: "stateAt", kinds: ["GITHUB_INSTALLATION_BINDING"], as: "moves" },
  // A sign-in record is rewritten by every sign-in: the time, the Slack team, and the email and Slack users as the provider gave them (set or removed). A revoked or merged record still fails.
  ...rulesFor(["lastSignInAt", "sessionsEndedAt", "slackTeamId", "slackTeamName"], ["DEVELOPER"], "moves"),
  ...rulesFor(["email", "slackUserId", "linkedSlackUserId", "displayName", "displayNameChosen", "unlinkedAt", "unlinkedFrom", "unlinkedCompany", "companyless"], ["DEVELOPER"], "person"),
  // The Linear connection refreshes its sealed tokens (their hashes change) and holds a lease while it does. Its `status` and the presence of its tokens are decided in `verdictOf`.
  ...rulesFor(["statusAt", "version", "accessExpiresAt", "refreshedAt", "scope", "leaseId", "leaseUntil"], ["LINEAR_CONNECTION"], "moves"),
  // A reconnect rewrites who connected it and when; a Slack reconnect also the bot, the installer and the team name. (Slack `status` is decided in `verdictOf`.)
  ...rulesFor(["connectedAt", "connectedBy"], ["LINEAR_CONNECTION"], "person"),
  ...rulesFor(["connectedAt", "connectedBy", "botUserId", "installerSlackUserId", "teamName", "disconnectedAt", "disconnectedBy"], ["SLACK_COMPANY_INSTALL"], "person"),
  // Registering a project again writes the catalog row whole, without the attributes the first registration added.
  ...["name", "companyId", "firstRegisteredAt"].map((attr): AttributeRule => ({ attr, kinds: ["PROJECT_CATALOG"], as: "moves", onlyRemoval: true })),
  // A project's setup check is written by the check, the approval and the re-check, and is being cleaned out later: it may change or go. (A revision row is immutable and a new revision is a new row;
  // a setup candidate is handled in `isOpenCandidate`.)
  { attr: "setupCheck", kinds: ["PROJECT_META"], as: "moves" },
  // Setting up a project moves the catalog onto a newer revision.
  { attr: "latestRevision", kinds: ["PROJECT_CATALOG"], as: "moves", onlyRises: true },
  // Archive and restore.
  ...rulesFor(["lifecycleRevision", "lifecycleChangedAt", "lifecycleChangedBy", "status", "description"], ["PROJECT_META"], "person"),
  // Changes people make.
  { attr: "role", as: "person" }, { attr: "name", kinds: ["COMPANY"], as: "person" },
  { attr: "accountLogin", kinds: ["GITHUB_INSTALLATION_BINDING", "GITHUB_COMPANY_INSTALLATION"], as: "person" },
  ...rulesFor(["workspaceName", "urlKey"], ["LINEAR_CONNECTION"], "person"),
  ...rulesFor(["teamId", "teamKey", "teamName", "setBy", "setAt"], ["LINEAR_PROJECT_TEAM"], "person"),
  // Cloud's company rows (settings, AI choice, spend limits, profile, trial) are edited by company admins; the row must still exist.
  { attr: "*", kinds: [...CLOUD_KINDS, "COMPANY_RULES"], as: "person" },
  // A company's own AI-key record is edited by its admins (a connection added, rotated or removed) but never loses an attribute; a key row only changes stage when a key is rotated or removed. A
  // sealed key, its fingerprint and its creation time never change on an existing row, so they are not listed.
  { attr: "*", kinds: ["PRODUCT_KEY_DOC"], as: "person", failsOnRemoval: true },
  // The company's own limits, AI choice and lessons switch (COMPANY-MOVE) are saved by its admins and never lose an attribute (a removed limit keeps its item); the install pause is changed by the operator.
  { attr: "*", kinds: ["COMPANY_LIMIT", "COMPANY_AI_SOURCE", "COMPANY_LEARNING_SWITCH", "COMPANY_RECORD_OTHER"], as: "person", failsOnRemoval: true },
  // The gateway's own reachable-models records (C-DISCOVER: the company's snapshot and its day of model checks) are rewritten by the gateway at every refresh and every check, never by a person: an allowed move. They are
  // derived (the next refresh makes the snapshot again), but a row that is deleted still fails the check, like every row.
  { attr: "*", kinds: ["COMPANY_REACHABLE_MODELS", "COMPANY_REACHABLE_BUDGET"], as: "moves" },
  // The pause is present or absent as a fact; either way it is the operator's to change, and a change is the person's, never a loss.
  { attr: "*", kinds: ["COMPANY_RECORDS_PAUSE"], as: "person" },
  ...rulesFor(["v", "expiresAt", "f_stage", "f_purgeAfter"], ["PRODUCT_KEY"], "person"),
];

export interface Finding { table: string; pk: string; sk: string; kind: string; problem: string; attr?: string }
export interface Result { pass: boolean; failures: Finding[]; changedByAPerson: Finding[]; moved: number; newRows: number; checked: number }

const same = (before: unknown, after: unknown): boolean => canonicalJson(before) === canonicalJson(after);
const rises = (before: unknown, after: unknown): boolean => typeof before === "number" && typeof after === "number" && after >= before;

function ruleFor(kind: string, attr: string): AttributeRule | undefined {
  return ATTRIBUTE_RULES.find((rule) => (rule.attr === attr || rule.attr === "*") && (rule.kinds === undefined || rule.kinds.includes(kind)));
}

type Verdict = "fail" | "person" | "moves";

/** The attributes whose verdict depends on the value: a Linear connection must stay connected and keep its tokens; an installation that is not active is reported. */
function verdictOf(kind: string, attr: string, after: unknown, removed: boolean): Verdict | undefined {
  if ((kind === "LINEAR_CONNECTION" || kind === "SLACK_COMPANY_INSTALL") && attr === "status") return after === "connected" ? "moves" : "fail";
  if (kind === "LINEAR_CONNECTION" && (attr === "sealedAccess" || attr === "sealedRefresh")) return removed ? "fail" : "moves";
  if (kind === "GITHUB_INSTALLATION_BINDING" && attr === "state") return removed || after === "active" ? "moves" : "person";
  return undefined;
}

/** What one differing attribute is: a failure, a person's change, or an allowed move. */
function classify(row: Row, attr: string, before: unknown, after: unknown, removed: boolean): Verdict {
  const special = verdictOf(row.kind, attr, after, removed);
  if (special !== undefined) return special;
  const rule = ruleFor(row.kind, attr);
  if (rule === undefined) return "fail";
  if (rule.onlyRises === true && !rises(before, after)) return "fail";
  if (rule.failsOnRemoval === true && removed) return "fail";
  if (rule.onlyRemoval === true && !removed) return "fail";
  return rule.as;
}

/**
 * An attribute that is NEW on a row is judged only where it is a damage marker: a removal's `revokedAt`/`revokedBy`, a merged sign-in (`mergedInto`), an unlinked one, an installation that is not
 * active, a connection that is not connected. Any other new attribute passes. Returns undefined for the rest.
 */
const GITHUB_KINDS = ["GITHUB_INSTALLATION_BINDING", "GITHUB_COMPANY_INSTALLATION"];
const CONNECTION_KINDS = ["LINEAR_CONNECTION", "SLACK_COMPANY_INSTALL"];
const UNLINK_MARKERS = ["unlinkedAt", "unlinkedFrom", "unlinkedCompany", "companyless"];

function additionVerdict(kind: string, attr: string, value: unknown): Verdict | undefined {
  if (attr === "revokedAt" || attr === "revokedBy") return "person";
  if (kind === "DEVELOPER" && attr === "mergedInto") return "fail";
  if (kind === "DEVELOPER" && UNLINK_MARKERS.includes(attr)) return "person";
  if (GITHUB_KINDS.includes(kind) && attr === "state") return value === "active" ? undefined : "person";
  if (CONNECTION_KINDS.includes(kind) && attr === "status") return value === "connected" ? undefined : "fail";
  return undefined;
}

/** What the catalog said (`latestRevision`) for each project partition in the baseline, to tell a setup candidate from an approved revision. */
type Latest = ReadonlyMap<string, number>;

export function latestRevisions(rows: readonly Row[]): Latest {
  const latest = new Map<string, number>();
  for (const row of rows) {
    if (row.kind !== "PROJECT_CATALOG" || typeof row.attrs["latestRevision"] !== "number") continue;
    latest.set(`${row.pk.slice(0, -"PROJECT_CATALOG".length)}PROJECT#${row.sk.slice("PROJECT#".length)}`, row.attrs["latestRevision"]);
  }
  return latest;
}

/**
 * A setup candidate: a revision row marked `candidate: true` above the catalog's latest revision. A rejected one is deleted and the next proposal reuses the number with a new definition, so it may
 * vanish or change without notice. Once approved the catalog points at it and it is fixed like every other revision (the flag stays on the row).
 */
function isOpenCandidate(row: Row, latest: Latest): boolean {
  if (row.kind !== "PROJECT" || row.attrs["candidate"] !== true) return false;
  const revision = Number(row.sk.slice("REV#".length));
  return Number.isInteger(revision) && revision > (latest.get(row.pk) ?? 0);
}

function compareAttribute(at: Omit<Finding, "problem">, row: Row, after: Row, attr: string, result: Result): void {
  if (attr in after.attrs && same(row.attrs[attr], after.attrs[attr])) return;
  const removed = !(attr in after.attrs);
  const verdict = classify(row, attr, row.attrs[attr], after.attrs[attr], removed);
  if (verdict === "moves") result.moved += 1;
  else if (verdict === "person") result.changedByAPerson.push({ ...at, problem: removed ? "attribute removed by a person" : "attribute changed by a person", attr });
  else result.failures.push({ ...at, problem: removed ? "attribute removed" : "attribute changed", attr });
}

function compareRow(table: string, before: Row, after: Row | undefined, result: Result, latest: Latest): void {
  const at = { table, pk: before.pk, sk: before.sk, kind: before.kind };
  if (isOpenCandidate(before, latest)) {
    if (after === undefined || !same(before, after)) result.moved += 1;
    return;
  }
  if (after === undefined) {
    // an older version of a product key leaves by its time-to-live; the current one must stay
    if (before.kind === "PRODUCT_KEY" && before.attrs["f_stage"] !== CURRENT_STAGE) result.moved += 1;
    else result.failures.push({ ...at, problem: "row deleted" });
    return;
  }
  if (before.entityType !== after.entityType) result.failures.push({ ...at, problem: "entity type changed", attr: "entityType" });
  for (const attr of Object.keys(before.attrs).sort()) compareAttribute(at, before, after, attr, result);
  compareAdditions(at, before, after, result);
}

/** Attributes that are new on the row: judged only where they are a damage marker (see `additionVerdict`). */
function compareAdditions(at: Omit<Finding, "problem">, before: Row, after: Row, result: Result): void {
  for (const attr of Object.keys(after.attrs).sort()) {
    if (attr in before.attrs) continue;
    const verdict = additionVerdict(before.kind, attr, after.attrs[attr]);
    if (verdict === "person") result.changedByAPerson.push({ ...at, problem: "attribute appeared (changed by a person)", attr });
    else if (verdict === "fail") result.failures.push({ ...at, problem: "attribute appeared", attr });
  }
}

function compareRows(table: string, before: readonly Row[], after: readonly Row[], result: Result, latest: Latest = new Map()): void {
  const current = new Map(after.map((row) => [rowId(row), row] as const));
  for (const row of before) { result.checked += 1; compareRow(table, row, current.get(rowId(row)), result, latest); }
  const known = new Set(before.map(rowId));
  result.newRows += after.filter((row) => !known.has(rowId(row))).length;
}

/** A secret: it must still exist, not be scheduled for deletion and keep its key. A new version or last-changed time is a person's (or a rotation's) change: reported. */
function compareSecret(before: SecretRow, after: SecretRow | undefined, result: Result): void {
  if (!before.present) return;
  result.checked += 1;
  const at = { table: "secret", pk: before.name, sk: "", kind: "SECRET" };
  if (after === undefined || !after.present) { result.failures.push({ ...at, problem: "secret missing" }); return; }
  if (after.attrs["deletedDate"] !== undefined) result.failures.push({ ...at, problem: "secret scheduled for deletion" });
  if (!same(before.attrs["kmsKeyId"], after.attrs["kmsKeyId"])) result.failures.push({ ...at, problem: "secret key changed", attr: "kmsKeyId" });
  if (!same(before.attrs["versions"], after.attrs["versions"]) || !same(before.attrs["lastChangedDate"], after.attrs["lastChangedDate"])) result.changedByAPerson.push({ ...at, problem: "secret has a new version" });
}

/** A KMS key: it must still exist, stay enabled and keep its rotation on, and not be scheduled for deletion. */
function compareKmsKey(before: SecretRow, after: SecretRow | undefined, result: Result): void {
  if (!before.present) return;
  result.checked += 1;
  const at = { table: "kms", pk: before.name, sk: "", kind: "KMS_KEY" };
  if (after === undefined || !after.present) { result.failures.push({ ...at, problem: "key missing" }); return; }
  for (const attr of ["keyState", "enabled", "deletionDate", "keySpec", "keyUsage"]) {
    if (!same(before.attrs[attr], after.attrs[attr])) result.failures.push({ ...at, problem: "key state changed", attr });
  }
  if (before.attrs["rotationEnabled"] === true && after.attrs["rotationEnabled"] !== true) result.failures.push({ ...at, problem: "key rotation turned off", attr: "rotationEnabled" });
}

export function compareSnapshots(before: Snapshot, after: Snapshot): Result {
  const result: Result = { pass: true, failures: [], changedByAPerson: [], moved: 0, newRows: 0, checked: 0 };
  compareRows("state", before.state, after.state, result, latestRevisions(before.state));
  compareRows("signin", before.signIn, after.signIn, result);
  compareRows("companies", before.companies, after.companies, result);
  compareRows("product-keys", before.productKeys, after.productKeys, result);
  compareRows("company-records", before.companyRecords, after.companyRecords, result);
  const keys = new Map(after.kms.map((row) => [row.name, row] as const));
  for (const key of before.kms) compareKmsKey(key, keys.get(key.name), result);
  const current = new Map(after.secrets.map((row) => [row.name, row] as const));
  for (const secret of before.secrets) compareSecret(secret, current.get(secret.name), result);
  result.pass = result.failures.length === 0;
  return result;
}

const finding = (prefix: string, item: Finding): string => `${prefix} ${item.table} ${item.pk}${item.sk === "" ? "" : ` ${item.sk}`} ${item.problem}${item.attr === undefined ? "" : ` (${item.attr})`}`;

/** PASS or FAIL, then the findings. Keys and attribute names only. */
export function render(result: Result): string[] {
  const out = [result.pass ? "PASS" : "FAIL"];
  for (const item of result.failures) out.push(finding("FAIL", item));
  for (const item of result.changedByAPerson) out.push(finding("CHANGED-BY-A-PERSON", item));
  out.push(`checked ${result.checked} records; ${result.newRows} new; ${result.moved} allowed moves; ${result.changedByAPerson.length} changed by a person; ${result.failures.length} failures`);
  return out;
}

/** A stored export, checked against its own manifest (a changed or cut file is not a baseline). */
export type StoredExport = Snapshot & { options?: StoredOptions };

export function loadExport(directory: string): StoredExport {
  const read = (file: string): string => readFileSync(resolve(directory, file), "utf8");
  for (const file of Object.values(FILES).filter((name) => name !== FILES.companyRecords)) if (!existsSync(resolve(directory, file))) throw new Error(`${directory} has no ${file}`);
  const manifest = JSON.parse(read(FILES.manifest)) as Manifest;
  const snapshot: StoredExport = {
    state: parseLines<Row>(read(FILES.state)), signIn: parseLines<Row>(read(FILES.signIn)), companies: parseLines<Row>(read(FILES.companies)), productKeys: parseLines<Row>(read(FILES.productKeys)),
    // A baseline taken before the company records existed has no such file: it holds none.
    companyRecords: existsSync(resolve(directory, FILES.companyRecords)) ? parseLines<Row>(read(FILES.companyRecords)) : [],
    secrets: parseLines<SecretRow>(read(FILES.secrets)), kms: parseLines<SecretRow>(read(FILES.kms)), warnings: [], ...(manifest.options === undefined ? {} : { options: manifest.options }),
  };
  const stored = new Map(manifest.rows.map((row) => [`${row.table}\u0000${row.pk}\u0000${row.sk}`, row.sha256] as const));
  const rows = [...snapshot.state.map((row) => ["state", row] as const), ...snapshot.signIn.map((row) => ["signin", row] as const), ...snapshot.companies.map((row) => ["companies", row] as const), ...snapshot.productKeys.map((row) => ["product-keys", row] as const), ...snapshot.companyRecords.map((row) => ["company-records", row] as const)];
  const matches = rows.length === manifest.rows.length && rows.every(([table, row]) => stored.get(`${table}\u0000${row.pk}\u0000${row.sk}`) === rowSha256(row));
  const hashed = (rows: readonly SecretRow[], stored: Manifest["kms"]): boolean => rows.length === stored.length && rows.every((row, index) => stored[index]?.sha256 === rowSha256(row));
  if (!matches || !hashed(snapshot.secrets, manifest.secrets) || !hashed(snapshot.kms, manifest.kms)) throw new Error("the stored export does not match its manifest");
  return snapshot;
}

const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];

/**
 * The options of this run completed with the ones the baseline was taken with (the table names, issuer, workspace pointers, secret names and KMS keys decide what is exported, and a check that
 * forgot one would report rows as deleted). What the operator gives wins; lists are joined.
 */
export function withStoredOptions(options: Options, stored: StoredOptions | undefined): Options {
  if (stored === undefined) return options;
  if (stored.company !== options.company) throw new Error("the baseline is of another company");
  if (stored.region !== undefined && stored.region !== options.region) throw new Error(`the baseline was taken in region ${stored.region}; run the check with --region ${stored.region}`);
  const missing = <K extends "env" | "table" | "signInTable" | "companiesTable" | "productKeysTable" | "productKeysIssuer" | "companyRecordsTable" | "companyRecordsIssuer">(key: K): Partial<Pick<Options, K>> => (options[key] === undefined && stored[key] !== undefined ? { [key]: stored[key] } as Partial<Pick<Options, K>> : {});
  return {
    ...options, ...missing("env"), ...missing("table"), ...missing("signInTable"), ...missing("companiesTable"), ...missing("productKeysTable"), ...missing("productKeysIssuer"), ...missing("companyRecordsTable"), ...missing("companyRecordsIssuer"),
    stack: options.stack === DEFAULT_STACK && stored.stack !== undefined ? stored.stack : options.stack,
    connectorPrefix: options.connectorPrefix === CONNECTOR_SECRET_PREFIX ? stored.connectorPrefix : options.connectorPrefix,
    extraSecrets: union(options.extraSecrets, stored.extraSecrets), workspaceIds: union(options.workspaceIds, stored.workspaceIds), kmsKeyIds: union(options.kmsKeyIds.map(keyIdOf), stored.kmsKeyIds),
  };
}

/** Exports again (nothing written unless --out is given) and compares with `options.against`. */
export async function runCheck(connections: Connections, given: Options): Promise<{ result: Result; snapshot: Snapshot }> {
  if (given.against === undefined) throw new Error("--against is required");
  if (given.out !== undefined && sameDirectory(given.out, given.against)) throw new Error("--out is the baseline's own directory; the check never overwrites its baseline");
  const before = loadExport(given.against);
  const options = withStoredOptions(given, before.options);
  const secrets = union(options.extraSecrets, before.secrets.map((row) => row.name));
  const snapshot = await takeSnapshot(connections, { ...options, kmsKeyIds: union(options.kmsKeyIds, before.kms.map((row) => row.name)) }, secrets);
  if (options.out !== undefined) writeToDisk(options.out, snapshot, options.force, storedOptionsOf({ ...options, extraSecrets: secrets }));
  return { result: compareSnapshots(before, snapshot), snapshot };
}

export async function main(argv: readonly string[]): Promise<number> {
  const options = parseArguments(argv);
  if (typeof options === "string" || options.against === undefined) {
    console.error(`${typeof options === "string" ? options : "--against <export dir> is required"}\nUsage: npx tsx scripts/keep-guard/check.ts --company org_<id> --profile <p> --region <r> --against <export dir> [--out <dir>] [--force] [--env <name>] [--stack <stack>] [--table <table>] [--signin-table <table>] [--companies-table <table>] [--product-keys-table <t> --product-keys-issuer <iss>] [--kms-key-id <id>]...`);
    return 2;
  }
  try {
    const merged = withStoredOptions(options, loadExport(options.against).options);
    console.error(`credentials: ${accountHint(merged, awsCli)}`);
    const resolved = withTables(merged, resolveTables(merged, awsCli));
    console.error(`tables: ${tablesLine(resolved)}`);
    const { result, snapshot } = await runCheck(awsConnections(resolved), resolved);
    for (const warning of snapshot.warnings) console.error(`note: ${warning}`);
    for (const line of render(result)) console.log(line);
    return result.pass ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "the check could not run");
    return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main(process.argv.slice(2));
