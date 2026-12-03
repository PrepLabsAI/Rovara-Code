// PRICING PR8: the weekly estimate-accuracy report (PRICING-REVIEW-1202 section 4.5). READ ONLY: it scans the ESTIMATE_ACTUAL rows (core/cost/estimate-actual.ts) of tasks that ended in the last N days and prints
// the accuracy measures per provider and model. It reuses the read-only store of scripts/spend-unreported-count.ts, so nothing can write through it.
//
//   node scripts/estimate-accuracy-report.ts --table <state table> [--region <r>] [--profile <p>] [--company <org id>] [--days <n, default 7>] [--now <iso>]
//
// Beta only through the beta read-only wrapper; production only by the owner or the production session. Output: one JSON line per provider+model, then a total line. "typical" is the median and "up to" the high figure the person was shown; each group says which percentile that was (`upToPercentile`: 80 today, 90 once the estimate service ships, per the owner decision).
import { pathToFileURL } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { OrgIdSchema } from "../packages/contracts/src/index.js";
import { ESTIMATE_ACTUAL_ENTITY, EstimateActualV1Schema, summarizeEstimateAccuracy, type EstimateActualV1 } from "../packages/broker/src/core/cost/estimate-actual.js";

interface Options { table: string; region?: string; profile?: string; company?: string; days: number; now?: string }
const USAGE = "Usage: node scripts/estimate-accuracy-report.ts --table <state table> [--region <r>] [--profile <p>] [--company <org id>] [--days <n>] [--now <iso>]";

const VALUE_FLAGS = ["--table", "--region", "--profile", "--company", "--days", "--now"] as const;
/** One `--flag value` into the options, or the problem with it. */
function applyFlag(options: Partial<Options>, flag: string, value: string | undefined): string | undefined {
  if (!(VALUE_FLAGS as readonly string[]).includes(flag)) return `Unknown option ${flag}. ${USAGE}`;
  if (value === undefined || value.startsWith("--")) return `${flag} needs a value`;
  if (flag !== "--days") { options[flag.slice(2) as "table" | "region" | "profile" | "company" | "now"] = value; return undefined; }
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 365) return "--days is a whole number from 1 to 365";
  options.days = days;
  return undefined;
}

export function parseArguments(argv: readonly string[]): Options | string {
  const options: Partial<Options> = { days: 7 };
  for (let index = 0; index < argv.length; index += 2) {
    const problem = applyFlag(options, argv[index]!, argv[index + 1]);
    if (problem !== undefined) return problem;
  }
  if (options.table === undefined) return "--table is required";
  if (options.company !== undefined && !OrgIdSchema.safeParse(options.company).success) return "--company is not a company id";
  if (options.now !== undefined && !Number.isFinite(Date.parse(options.now))) return "--now is not a timestamp";
  return options as Options;
}

/** The rows of tasks that ended on or after `since` (a Scan, read only; a row that does not read as the current shape is skipped, never guessed). */
async function* rowsSince(client: DynamoDBDocumentClient, table: string, since: string, company: string | undefined): AsyncGenerator<EstimateActualV1> {
  let start: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new ScanCommand({ TableName: table, FilterExpression: "entityType = :t AND endedAt >= :since", ExpressionAttributeValues: { ":t": ESTIMATE_ACTUAL_ENTITY, ":since": since }, ...(start === undefined ? {} : { ExclusiveStartKey: start }) }));
    for (const item of page.Items ?? []) {
      const parsed = EstimateActualV1Schema.safeParse(item["row"]);
      if (parsed.success && (company === undefined || parsed.data.companyId === company)) yield parsed.data;
    }
    start = page.LastEvaluatedKey;
  } while (start !== undefined);
}

export async function main(argv: readonly string[], injected?: DynamoDBDocumentClient): Promise<number> {
  const options = parseArguments(argv);
  if (typeof options === "string") { console.error(options); return 2; }
  if (options.profile !== undefined) process.env["AWS_PROFILE"] = options.profile;
  const client = injected ?? DynamoDBDocumentClient.from(new DynamoDBClient(options.region === undefined ? {} : { region: options.region }));
  const since = new Date(Date.parse(options.now ?? new Date().toISOString()) - options.days * 86_400_000).toISOString();
  const rows: EstimateActualV1[] = [];
  for await (const row of rowsSince(client, options.table, since, options.company)) rows.push(row);
  const { groups, total } = summarizeEstimateAccuracy(rows);
  for (const group of groups) console.log(JSON.stringify(group));
  console.log(JSON.stringify({ total, since }));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main(process.argv.slice(2));
