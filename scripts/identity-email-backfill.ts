// AUTH-IDENTITY #22: the operator's backfill of the verified-email index from the sign-in identities that already exist. New sign-ins index themselves (identity-email-index.ts); this covers everyone who signed
// in before. Idempotent (a row is written again with the same values), resumable (the cursor is saved after every page in `IDENTITY_EMAIL_BACKFILL`/`STATE`) and bounded (a time budget, checked before each page).
//
//   npx tsx scripts/identity-email-backfill.ts --profile <p> --region <r> --signin-table <t> [--oidc-issuer <install issuer>] [--budget-seconds 600] [--page-size 100] [--restart] [--apply]
//
// Without `--apply` it only reads (a few pages) and prints counts; it writes nothing. With `--apply` it indexes; run it again until it says `done`. It prints counts only, never an email, a hash or an id.
// It runs from an operator's machine (the sign-in role may not scan the table, and no scheduled job writes this table). Never run it from a loop that cannot stop: each pass ends inside its budget.
import { pathToFileURL } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { BACKFILL_STATE_KEY, runVerifiedEmailBackfill, verifiedEmailWrites, type BackfillIo, type BackfillState } from "../packages/broker/src/developer/identity-email-index.js";

type Client = { send(command: unknown): Promise<unknown> };

/** The backfill's reads and writes on one sign-in table. `apply` false: nothing is written and no state is kept. */
export function dynamoBackfillIo(client: Client, tableName: string, apply: boolean): BackfillIo {
  let kept: BackfillState | undefined;
  return {
    async scan(cursor, limit) {
      const answer = await client.send(new ScanCommand({ TableName: tableName, Limit: limit, ConsistentRead: true, ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }),
        FilterExpression: "begins_with(pk, :prefix) AND sk = :meta", ExpressionAttributeValues: { ":prefix": "DEVELOPER#", ":meta": "META" } })) as { Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: Record<string, unknown> };
      return { items: answer.Items ?? [], ...(answer.LastEvaluatedKey === undefined ? {} : { next: answer.LastEvaluatedKey }) };
    },
    async index(input) {
      if (!apply) return;
      await client.send(new TransactWriteCommand({ TransactItems: verifiedEmailWrites(tableName, input) }));
    },
    async loadState() {
      if (!apply) return kept;
      const answer = await client.send(new GetCommand({ TableName: tableName, Key: BACKFILL_STATE_KEY, ConsistentRead: true })) as { Item?: Record<string, unknown> };
      if (answer.Item === undefined) return undefined;
      const { pk: _pk, sk: _sk, entityType: _entity, ...state } = answer.Item;
      void _pk; void _sk; void _entity;
      return state as unknown as BackfillState;
    },
    async saveState(state) {
      kept = state;
      if (!apply) return;
      await client.send(new PutCommand({ TableName: tableName, Item: { ...BACKFILL_STATE_KEY, entityType: "IDENTITY_EMAIL_BACKFILL", ...state } }));
    },
  };
}

function flags(argv: readonly string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!flag.startsWith("--")) throw new Error(`unexpected argument ${flag}`);
    const next = argv[index + 1];
    if (flag === "--apply" || flag === "--restart") out[flag] = true;
    else if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value`);
    else { out[flag] = next; index += 1; }
  }
  return out;
}
const numberFlag = (value: string | true | undefined, fallback: number, min: number, max: number, name: string): number => {
  if (value === undefined) return fallback;
  const parsed = typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return parsed;
};

export async function main(argv: readonly string[], out: (line: string) => void = console.log, makeClient: (profile: string, region: string) => Client = (profile, region) => DynamoDBDocumentClient.from(new DynamoDBClient({ region, credentials: fromIni({ profile }) })), now: () => number = Date.now): Promise<number> {
  try {
    const values = flags(argv);
    for (const flag of ["--profile", "--region", "--signin-table"]) if (typeof values[flag] !== "string") throw new Error(`${flag} is required`);
    const apply = values["--apply"] === true;
    const budgetSeconds = numberFlag(values["--budget-seconds"], 600, 1, 3_000, "--budget-seconds");
    const pageSize = numberFlag(values["--page-size"], 100, 1, 500, "--page-size");
    const client = makeClient(values["--profile"] as string, values["--region"] as string);
    const result = await runVerifiedEmailBackfill(dynamoBackfillIo(client, values["--signin-table"] as string, apply), {
      budgetMs: budgetSeconds * 1000, pageSize, now, installOidcIssuer: typeof values["--oidc-issuer"] === "string" ? values["--oidc-issuer"] : undefined,
      restart: values["--restart"] === true, ...(apply ? {} : { maxPages: 5 }),
    });
    out(`${apply ? "applied" : "dry run (nothing written; at most 5 pages read)"}: ${result.done ? "done" : "not done, run again"}`);
    out(`this run: scanned ${result.scannedThisRun}, indexed ${result.indexedThisRun}, skipped ${JSON.stringify(result.skippedThisRun)}`);
    out(`total: scanned ${result.state.scanned}, indexed ${result.state.indexed}, runs ${result.state.runs}`);
    return 0;
  } catch (error) {
    out(`error: ${error instanceof Error ? error.message : "failed"}`);
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
