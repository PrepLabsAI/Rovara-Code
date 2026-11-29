// KEEP-GUARD export: a read-only copy of ONE company's keep-list records, written to a directory outside every repository.
//
//   npx tsx scripts/keep-guard/export.ts --company org_<id> --profile <p> --out <dir> [--env <name>] [--region <r>] [--stack <control-plane stack>] [--table <State table>] [--signin-table <sign-in table>]
//        [--companies-table <Cloud Companies table>] [--product-keys-table <gateway table> --product-keys-issuer <issuer>] [--company-records-table <gateway table> --company-records-issuer <issuer>] [--kms-key-id <id>]... [--connector-prefix <prefix>] [--secret-name <name>]... [--workspace-pointer <workspace id>]...
//
// Reads: `aws cloudformation describe-stacks` through the AWS CLI (the State and sign-in table names, from the stack outputs `StateTableName` and `DeveloperSignInTableName`, unless --table / --signin-table;
// `list-stack-resources` only if the stack has no sign-in output), DynamoDB Query and GetItem (never Scan, never a write), and Secrets Manager
// DescribeSecret (names and metadata only; never GetSecretValue), KMS describe-key and get-key-rotation-status through the CLI (never Encrypt or Decrypt). Minimum grants: dynamodb:Query and dynamodb:GetItem on the State and sign-in tables (and the Companies table), cloudformation:DescribeStacks,
// secretsmanager:DescribeSecret on the connector secrets. Run it from an operator laptop after `aws login --profile <p>`; nothing runs from a deployed role.
//
// Files in --out: state-rows.jsonl, signin-rows.jsonl (the company record, members and sign-in records: the SIGN-IN table), companies-rows.jsonl, product-keys-rows.jsonl, company-records-rows.jsonl, kms.jsonl, secrets.jsonl (one canonical-JSON line per record, sorted by pk then sk), manifest.json (counts per record type, a SHA-256 per row,
// with its key) and hash-manifest.json (counts and digests only, no key or name: the one file that may leave the laptop). Sealed Linear tokens are never written, only their SHA-256.
// The rows hold emails, names and person ids: keep --out private and never commit it (the script refuses an --out inside a git work tree).
import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DescribeSecretCommand, ResourceNotFoundException, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { CONNECTOR_SECRET_PREFIX } from "../../packages/contracts/src/index.js";
import { COMPANY_ID, dynamoReader, keyIdOf, snapshotOf, writeSnapshot, type Describer, type KmsFacts, type Manifest, type Reader, type SecretDescriber, type SecretFacts, type Snapshot, type StoredOptions } from "./rows.js";

export interface Options {
  company: string; /** The AWS profile (`aws login --profile <p>`) and region the run uses; both are required, and the environment's AWS keys, profile and region are ignored. */ profile: string; region: string;
  /** Write into an existing non-empty (or symbolically linked) --out. */ force: boolean; out?: string; against?: string; env?: string; stack: string; table?: string; signInTable?: string; companiesTable?: string;
  connectorPrefix: string; extraSecrets: string[]; workspaceIds: string[];
  /** The gateway's product-keys table (the companies' own AI keys) and the issuer its `CO#[issuer, company]` partitions are keyed by. Both or neither. */
  productKeysTable?: string; productKeysIssuer?: string;
  /** The gateway's company-records table (limits, AI choice, lessons switch: COMPANY-MOVE) and the issuer its `CO#[issuer, company]` partitions are keyed by. Both or neither. */
  companyRecordsTable?: string; companyRecordsIssuer?: string;
  /** KMS keys whose metadata is recorded (the key that seals the Linear tokens). */
  kmsKeyIds: string[];
}

const VALUE_FLAGS = ["--company", "--profile", "--region", "--out", "--against", "--env", "--stack", "--table", "--signin-table", "--companies-table", "--connector-prefix", "--secret-name", "--workspace-pointer", "--product-keys-table", "--product-keys-issuer", "--company-records-table", "--company-records-issuer", "--kms-key-id"] as const;
const CLI_VALUE_FLAGS: readonly string[] = ["--stack", "--kms-key-id", "--profile", "--region"];
export const DEFAULT_STACK = "AgentXControlPlane";

/** Why a set of flag values is refused, or undefined. */
function refusalOf(values: Record<string, string[]>): string | undefined {
  if ((values["--secret-name"] ?? []).some((name) => !name.startsWith("agentx/") || name.length > 512)) return "--secret-name must be a Secrets Manager name that starts with agentx/";
  if ((values["--product-keys-table"] === undefined) !== (values["--product-keys-issuer"] === undefined)) return "--product-keys-table and --product-keys-issuer go together (the partition is keyed by the issuer)";
  if ((values["--company-records-table"] === undefined) !== (values["--company-records-issuer"] === undefined)) return "--company-records-table and --company-records-issuer go together (the partition is keyed by the issuer)";
  if ((values["--kms-key-id"] ?? []).some((id) => id.length > 2048 || /\s/u.test(id))) return "--kms-key-id must be a key id, key ARN or alias";
  return undefined;
}

/** Splits the arguments into flag values (a flag may repeat) and the one flag that takes none (`--force`); or says what is wrong. */
function collectFlags(argv: readonly string[]): { values: Record<string, string[]>; force: boolean } | string {
  const values: Record<string, string[]> = {};
  let force = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--force") { force = true; continue; }
    const value = argv[index + 1];
    if (!(VALUE_FLAGS as readonly string[]).includes(flag)) return `Unknown option ${flag}`;
    if (value === undefined || value.startsWith("--")) return `${flag} needs a value`;
    // the AWS CLI reads `file://` and URL parameter values: a value that goes to it must never be one (the product-keys issuer is a URL, and goes to DynamoDB only)
    if (CLI_VALUE_FLAGS.includes(flag) && value.includes("://")) return `${flag} must not be a file or URL`;
    (values[flag] ??= []).push(value);
    index += 1;
  }
  return { values, force };
}

/** The flags both tools take. `--out` (export) and `--against` (check) are required by the tool that needs them, not here. */
export function parseArguments(argv: readonly string[]): Options | string {
  const flags = collectFlags(argv);
  if (typeof flags === "string") return flags;
  const { values, force } = flags;
  const one = (flag: string): string | undefined => values[flag]?.[0];
  const company = one("--company");
  if (company === undefined || !COMPANY_ID.test(company)) return "--company org_<20 characters> is required";
  const profile = one("--profile"), region = one("--region");
  if (profile === undefined) return "--profile is required (the run uses that profile only, never the environment's AWS keys)";
  if (region === undefined) return "--region is required";
  const refusal = refusalOf(values);
  if (refusal !== undefined) return refusal;
  const extraSecrets = values["--secret-name"] ?? [], kmsKeyIds = (values["--kms-key-id"] ?? []).map(keyIdOf);
  const optional = <K extends string>(key: K, flag: string): { [P in K]?: string } => (one(flag) === undefined ? {} : { [key]: one(flag) } as { [P in K]?: string });
  return {
    company, profile, region, force, stack: one("--stack") ?? DEFAULT_STACK, connectorPrefix: one("--connector-prefix") ?? CONNECTOR_SECRET_PREFIX, extraSecrets, workspaceIds: values["--workspace-pointer"] ?? [], kmsKeyIds,
    ...optional("out", "--out"), ...optional("against", "--against"), ...optional("env", "--env"),
    ...optional("table", "--table"), ...optional("signInTable", "--signin-table"), ...optional("companiesTable", "--companies-table"), ...optional("productKeysTable", "--product-keys-table"), ...optional("productKeysIssuer", "--product-keys-issuer"),
    ...optional("companyRecordsTable", "--company-records-table"), ...optional("companyRecordsIssuer", "--company-records-issuer"),
  };
}

export interface Connections { state: Reader; signIn: Reader; companies?: Reader; productKeys?: Reader; companyRecords?: Reader; kms?: Describer; secrets: SecretDescriber }

/** The snapshot of the company's keep-list, read through `connections`. */
export function takeSnapshot(connections: Connections, options: Options, extraSecrets: readonly string[] = options.extraSecrets): Promise<Snapshot> {
  return snapshotOf({
    state: connections.state, signIn: connections.signIn, ...(connections.companies === undefined ? {} : { companies: connections.companies }), secrets: connections.secrets, company: options.company,
    ...(connections.productKeys === undefined || options.productKeysIssuer === undefined ? {} : { productKeys: { reader: connections.productKeys, issuer: options.productKeysIssuer } }),
    ...(connections.companyRecords === undefined || options.companyRecordsIssuer === undefined ? {} : { companyRecords: { reader: connections.companyRecords, issuer: options.companyRecordsIssuer } }),
    ...(connections.kms === undefined ? {} : { kms: { describer: connections.kms, keyIds: options.kmsKeyIds } }),
    ...(options.env === undefined ? {} : { env: options.env }), connectorPrefix: options.connectorPrefix, extraSecrets, options: { workspaceIds: options.workspaceIds },
  });
}

/** The options that decide what an export holds, for the baseline's manifest (never the profile, the output directory or the force flag). */
export function storedOptionsOf(options: Options): StoredOptions {
  return {
    company: options.company, region: options.region, stack: options.stack, connectorPrefix: options.connectorPrefix, extraSecrets: [...options.extraSecrets], workspaceIds: [...options.workspaceIds],
    kmsKeyIds: [...new Set(options.kmsKeyIds.map(keyIdOf))].sort(),
    ...(options.env === undefined ? {} : { env: options.env }), ...(options.table === undefined ? {} : { table: options.table }), ...(options.signInTable === undefined ? {} : { signInTable: options.signInTable }),
    ...(options.companiesTable === undefined ? {} : { companiesTable: options.companiesTable }),
    ...(options.productKeysTable === undefined ? {} : { productKeysTable: options.productKeysTable }), ...(options.productKeysIssuer === undefined ? {} : { productKeysIssuer: options.productKeysIssuer }),
    ...(options.companyRecordsTable === undefined ? {} : { companyRecordsTable: options.companyRecordsTable }), ...(options.companyRecordsIssuer === undefined ? {} : { companyRecordsIssuer: options.companyRecordsIssuer }),
  };
}

export type Write = (directory: string, snapshot: Snapshot, force: boolean, options: StoredOptions) => Manifest;

/** Reads the snapshot and writes it to `options.out`. */
export async function runExport(connections: Connections, options: Options, write: Write = writeToDisk): Promise<{ manifest: Manifest; snapshot: Snapshot }> {
  if (options.out === undefined) throw new Error("--out is required");
  const snapshot = await takeSnapshot(connections, options);
  return { manifest: write(options.out, snapshot, options.force, storedOptionsOf(options)), snapshot };
}

export const writeToDisk = (directory: string, snapshot: Snapshot, force = false, options?: StoredOptions): Manifest =>
  writeSnapshot(directory, snapshot, { mkdir: (path) => { mkdirSync(path, { recursive: true, mode: 0o700 }); }, write: (file, text) => { writeFileSync(file, text, { mode: 0o600 }); } }, { force, ...(options === undefined ? {} : { options }) });

/**
 * The real AWS connections for `options`. Credentials come from the named profile (`fromIni`) and the region is the one given; the environment's AWS keys, profile and region are not read, so the
 * SDK clients and the CLI calls below always act as the same identity in the same region.
 */
export function awsConnections(options: Options): Connections {
  const config = { region: options.region, credentials: fromIni({ profile: options.profile }) };
  const { state: table, signIn } = resolveTables(options, awsCli);
  const documents = DynamoDBDocumentClient.from(new DynamoDBClient(config));
  return {
    state: dynamoReader(documents, table), signIn: dynamoReader(documents, signIn),
    ...(options.companiesTable === undefined ? {} : { companies: dynamoReader(documents, options.companiesTable) }),
    ...(options.productKeysTable === undefined ? {} : { productKeys: dynamoReader(documents, options.productKeysTable) }),
    ...(options.companyRecordsTable === undefined ? {} : { companyRecords: dynamoReader(documents, options.companyRecordsTable) }),
    ...(options.kmsKeyIds.length === 0 ? {} : { kms: kmsDescriber(awsCli, options) }),
    secrets: secretsDescriber(new SecretsManagerClient(config)),
  };
}

/** The options with the resolved table names filled in, so they are stored in the baseline and a later check reads the same tables. */
export const withTables = (options: Options, tables: { state: string; signIn: string }): Options => ({ ...options, table: tables.state, signInTable: tables.signIn });
/** The table names for the operator to see next to the credentials line (table names are not secret). */
export const tablesLine = (options: Pick<Options, "table" | "signInTable">): string => `state ${options.table ?? "?"}, sign-in ${options.signInTable ?? "?"}`;

/** The environment a CLI call runs with: the AWS keys, session token, profile and region variables removed (the call names its own profile and region). */
export function cliEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dropped = new Set(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_DEFAULT_PROFILE"]);
  return Object.fromEntries(Object.entries(env).filter(([name]) => !dropped.has(name)));
}

/** Who the run is: the last four digits of the account, the region and the profile (`aws sts get-caller-identity`, read-only). For the terminal only; never written to a file. */
export function accountHint(options: Pick<Options, "profile" | "region">, run: CliRunner): string {
  const answer = run(["sts", "get-caller-identity", "--output", "json", ...regionAndProfile(options)]) as { Account?: string };
  const account = typeof answer.Account === "string" ? answer.Account : "";
  return `account ending ${account.slice(-4) || "????"}, region ${options.region}, profile ${options.profile}`;
}

/** Runs the AWS CLI (read-only calls only) and answers its JSON. */
export type CliRunner = (args: readonly string[]) => unknown;
/** The AWS error code in the CLI's error text: it prints a line `An error occurred (<Code>) when calling the <Operation> operation: ...`. */
export function errorCodeOf(text: string): string | undefined {
  return /^An error occurred \((\w+)\)/mu.exec(text)?.[1];
}

export const awsCli: CliRunner = (args) => {
  try { return JSON.parse(execFileSync("aws", [...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: cliEnvironment(process.env) })) as unknown; }
  catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const text = typeof stderr === "string" && stderr !== "" ? stderr : "the aws command failed";
    // the code is carried on the error, so no caller has to read the words
    throw Object.assign(new Error(text, { cause: error }), { code: errorCodeOf(text) });
  }
};

const regionAndProfile = (options: Pick<Options, "profile" | "region">): string[] => ["--region", options.region, "--profile", options.profile];

const errorCode = (error: unknown): string | undefined => (error as { code?: unknown } | undefined)?.code as string | undefined;

/** The facts of a key's `KeyMetadata` that the check compares (no ARN, no dates but a pending deletion). */
export function kmsFactsOf(metadata: Record<string, unknown>): KmsFacts {
  const facts: KmsFacts = { keyId: typeof metadata["KeyId"] === "string" ? metadata["KeyId"] : "" };
  for (const [attr, name] of [["keyState", "KeyState"], ["keyUsage", "KeyUsage"], ["keySpec", "KeySpec"], ["origin", "Origin"]] as const) {
    const value = metadata[name];
    if (typeof value === "string") facts[attr] = value;
  }
  if (typeof metadata["Enabled"] === "boolean") facts.enabled = metadata["Enabled"];
  const deletion = metadata["DeletionDate"];
  if (typeof deletion === "string" || typeof deletion === "number") facts.deletionDate = String(deletion);
  return facts;
}

/**
 * A KMS key's metadata with `aws kms describe-key` and `aws kms get-key-rotation-status` (read-only; no Encrypt, Decrypt or key policy call; the public repo imports no KMS client).
 * A key that does not exist reads as absent; a key type that has no rotation status (asymmetric) reads without one; any other fault stops the run. Minimum grants: kms:DescribeKey, kms:GetKeyRotationStatus.
 */
export function kmsDescriber(run: CliRunner, options: Pick<Options, "profile" | "region">): Describer {
  const call = (action: string, keyId: string): unknown => run(["kms", action, "--key-id", keyId, "--output", "json", ...regionAndProfile(options)]);
  return {
    async describe(keyId) {
      let metadata: Record<string, unknown>;
      try { metadata = (call("describe-key", keyId) as { KeyMetadata: Record<string, unknown> }).KeyMetadata; }
      catch (error) { if (errorCode(error) === "NotFoundException") return undefined; throw error; }
      const facts = kmsFactsOf(metadata);
      try { facts.rotationEnabled = (call("get-key-rotation-status", keyId) as { KeyRotationEnabled: boolean }).KeyRotationEnabled; }
      catch (error) { if (errorCode(error) !== "UnsupportedOperationException") throw error; }
      return facts;
    },
  };
}

/**
 * The State and sign-in table names, from ONE `aws cloudformation describe-stacks` answer (outputs `StateTableName` and `DeveloperSignInTableName`, infra/lib/control-plane.ts); a name given with
 * `--table` / `--signin-table` wins and is not looked up. When the stack has no sign-in output the stack's resources are searched (`signInTableOf`). Both calls are read-only.
 */
export function resolveTables(options: Pick<Options, "stack" | "profile" | "region" | "table" | "signInTable">, run: CliRunner): { state: string; signIn: string } {
  if (options.table !== undefined && options.signInTable !== undefined) return { state: options.table, signIn: options.signInTable };
  const answer = run(["cloudformation", "describe-stacks", "--stack-name", options.stack, "--output", "json", ...regionAndProfile(options)]) as { Stacks?: Array<{ Outputs?: Array<{ OutputKey?: string; OutputValue?: string }> }> };
  const output = (name: string): string | undefined => answer.Stacks?.[0]?.Outputs?.find((candidate) => candidate.OutputKey === name)?.OutputValue;
  const state = options.table ?? output("StateTableName");
  if (state === undefined) throw new Error(`the stack ${options.stack} has no StateTableName output`);
  return { state, signIn: options.signInTable ?? output("DeveloperSignInTableName") ?? signInTableOf(options, run) };
}

/**
 * The fallback for the sign-in table's name (the company record, members and sign-in records live there, not in the State table) when the stack has no `DeveloperSignInTableName` output: the one
 * DynamoDB table among the stack's resources whose logical id starts `DeveloperSignInTable` (`aws cloudformation list-stack-resources`, read-only, needs cloudformation:ListStackResources).
 * Says to pass `--signin-table` when it is not exactly one.
 */
export function signInTableOf(options: Pick<Options, "stack" | "profile" | "region">, run: CliRunner): string {
  const answer = run(["cloudformation", "list-stack-resources", "--stack-name", options.stack, "--output", "json", ...regionAndProfile(options)]) as { StackResourceSummaries?: Array<{ ResourceType?: string; LogicalResourceId?: string; PhysicalResourceId?: string }> };
  const tables = (answer.StackResourceSummaries ?? []).filter((resource) => resource.ResourceType === "AWS::DynamoDB::Table" && resource.LogicalResourceId?.startsWith("DeveloperSignInTable") === true);
  const name = tables.length === 1 ? tables[0]?.PhysicalResourceId : undefined;
  if (name === undefined) throw new Error(`could not find the sign-in table in the stack ${options.stack}; pass --signin-table <name>`);
  return name;
}

/** DescribeSecret only. A secret that does not exist reads as absent; any other fault (such as a denied grant) stops the run. */
export function secretsDescriber(client: Pick<SecretsManagerClient, "send">): SecretDescriber {
  return {
    async describe(name) {
      try {
        const answer = await client.send(new DescribeSecretCommand({ SecretId: name }));
        const facts: SecretFacts = { versions: Object.fromEntries(Object.entries(answer.VersionIdsToStages ?? {}).map(([id, stages]) => [id, [...stages].sort()])) };
        if (answer.LastChangedDate !== undefined) facts.lastChangedDate = answer.LastChangedDate.toISOString();
        if (answer.KmsKeyId !== undefined) facts.kmsKeyId = keyIdOf(answer.KmsKeyId);
        if (answer.DeletedDate !== undefined) facts.deletedDate = answer.DeletedDate.toISOString();
        return facts;
      } catch (error) {
        if (error instanceof ResourceNotFoundException) return undefined;
        throw error;
      }
    },
  };
}

export async function main(argv: readonly string[]): Promise<number> {
  const options = parseArguments(argv);
  if (typeof options === "string") { console.error(`${options}\nUsage: npx tsx scripts/keep-guard/export.ts --company org_<id> --profile <p> --region <r> --out <dir> [--force] [--env <name>] [--stack <stack>] [--table <table>] [--signin-table <table>] [--companies-table <table>] [--product-keys-table <t> --product-keys-issuer <iss>] [--kms-key-id <id>]...`); return 2; }
  if (options.out === undefined) { console.error("--out is required"); return 2; }
  try {
    console.error(`credentials: ${accountHint(options, awsCli)}`);
    const resolved = withTables(options, resolveTables(options, awsCli));
    console.error(`tables: ${tablesLine(resolved)}`);
    const { manifest, snapshot } = await runExport(awsConnections(resolved), resolved);
    for (const warning of snapshot.warnings) console.error(`note: ${warning}`);
    console.log(JSON.stringify({ exported: manifest.total, counts: manifest.counts, exportSha256: manifest.exportSha256 }));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "the export could not run");
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main(process.argv.slice(2));
