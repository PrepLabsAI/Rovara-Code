// AUTH-IDENTITY #28: the support command that releases an unused identity (a company made from the wrong sign-in method). See packages/broker/src/developer/identity-release.ts for exactly what it checks and removes.
//
//   npx tsx scripts/identity-release.ts --profile <p> --region <r> --signin-table <t> --state-table <t> --identity <64-hex id> --operator <name> --reason "<why>" [--apply --cloud-checked]
//
// Dry run by default: it prints the plan, or EVERY reason it refuses (one reason refuses the whole release), and writes nothing. `--apply` removes the company, the membership and its mirror, ends the person's
// sessions and writes one IDENTITY_RELEASE_LOG row, in one transaction. It prints ids and names of rows only, never an email. Cloud's own
// records for the company (its web tasks, billing, settings) are NOT visible here: `--apply` is refused unless the operator also passes `--cloud-checked`, saying they looked in Cloud and found
// nothing of the company's there. The log row records that they said so.
import { pathToFileURL } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { applyIdentityRelease, planIdentityRelease, type ReleaseReader } from "../packages/broker/src/developer/identity-release.js";

type Client = { send(command: unknown): Promise<unknown> };
type Row = Record<string, unknown>;

/** The planner's reads on the sign-in table and the State table (a bounded scan, stopping at `limit` matches). */
export function dynamoReleaseReader(client: Client, signInTable: string, stateTable: string): ReleaseReader {
  const scan = async (table: string, filter: string, names: Record<string, string> | undefined, values: Record<string, unknown>, limit: number, project?: string): Promise<Row[]> => {
    const found: Row[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await client.send(new ScanCommand({ TableName: table, FilterExpression: filter, ExpressionAttributeValues: values, ConsistentRead: true, ...(names === undefined ? {} : { ExpressionAttributeNames: names }),
        ...(project === undefined ? {} : { ProjectionExpression: project }), ...(start === undefined ? {} : { ExclusiveStartKey: start }) })) as { Items?: Row[]; LastEvaluatedKey?: Record<string, unknown> };
      found.push(...(page.Items ?? []));
      start = found.length >= limit ? undefined : page.LastEvaluatedKey;
    } while (start !== undefined);
    return found.slice(0, limit);
  };
  return {
    async get(key) { return ((await client.send(new GetCommand({ TableName: signInTable, Key: key, ConsistentRead: true }))) as { Item?: Row }).Item; },
    async queryPartition(pk, limit) {
      return ((await client.send(new QueryCommand({ TableName: signInTable, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": pk }, ConsistentRead: true, Limit: limit }))) as { Items?: Row[] }).Items ?? [];
    },
    scanPrefix: (prefix, limit) => scan(signInTable, "begins_with(pk, :prefix)", undefined, { ":prefix": prefix }, limit),
    async countTasks(input, limit) {
      const owner = await scan(stateTable, "ownerKey = :person", undefined, { ":person": input.personId }, limit, "pk, sk");
      if (owner.length > 0 || input.companyId === undefined) return owner.length;
      return (await scan(stateTable, "orgId = :company OR companyId = :company", undefined, { ":company": input.companyId }, limit, "pk, sk")).length;
    },
  };
}

function flags(argv: readonly string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!flag.startsWith("--")) throw new Error(`unexpected argument ${flag}`);
    const next = argv[index + 1];
    if (flag === "--apply" || flag === "--cloud-checked") out[flag] = true;
    else if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value`);
    else { out[flag] = next; index += 1; }
  }
  return out;
}

function requireFlags(values: Record<string, string | true>, names: readonly string[]): void {
  for (const flag of names) if (typeof values[flag] !== "string") throw new Error(`${flag} is required`);
}

export async function main(argv: readonly string[], out: (line: string) => void = console.log, makeClient: (profile: string, region: string) => Client = (profile, region) => DynamoDBDocumentClient.from(new DynamoDBClient({ region, credentials: fromIni({ profile }) })), now: () => number = Date.now): Promise<number> {
  try {
    const values = flags(argv);
    requireFlags(values, ["--profile", "--region", "--signin-table", "--state-table", "--identity", "--operator", "--reason"]);
    const client = makeClient(values["--profile"] as string, values["--region"] as string);
    const plan = await planIdentityRelease(dynamoReleaseReader(client, values["--signin-table"] as string, values["--state-table"] as string), {
      identityId: values["--identity"] as string, operator: values["--operator"] as string, reason: values["--reason"] as string, at: new Date(now()).toISOString(),
      ...(values["--cloud-checked"] === true ? { cloudChecked: true as const } : {}),
    });
    if (!plan.ok) {
      out("refused, nothing changed:");
      for (const reason of plan.reasons) out(`  - ${reason}`);
      return 2;
    }
    for (const line of plan.summary) out(`${values["--apply"] === true ? "do" : "would"}: ${line}`);
    if (values["--apply"] !== true) { out("dry run: nothing written (check the company has nothing in Cloud, then add --apply --cloud-checked to release)"); return 0; }
    if (values["--cloud-checked"] !== true) { out("refused, nothing changed: Cloud's records for this company are not visible here; check Cloud, then add --cloud-checked"); return 2; }
    await applyIdentityRelease(client, values["--signin-table"] as string, plan);
    out("released; one IDENTITY_RELEASE_LOG row written");
    return 0;
  } catch (error) {
    out(`error: ${error instanceof Error ? error.name === "TransactionCanceledException" ? "the records changed while releasing; nothing was removed, run it again" : error.message : "failed"}`);
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
