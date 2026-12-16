// B5-HOLDS: how close the gateway's holds are to what customer-paid calls (own Bedrock, OpenRouter) really billed. READ ONLY: it scans the gateway Ledger table's CALL# items (one per settled call) and prints,
// per source and route class, the share of calls whose bill was at or under the hold (the fair estimate the task's limit is held at) and at or under the ceiling (the provable worst case a source stop
// latches above, packages/model-gateway/src/server.ts `ceilingOf`), and the bill-to-hold ratio's spread. A call settled before the ceiling existed has none: its hold was the ceiling then.
//
//   node scripts/gateway-hold-accuracy.ts --table <gateway Ledger table> [--region <r>] [--profile <p>] [--company <org id>] [--days <n, default 30>] [--now <iso>]
//
// Beta only through the beta read-only profile; production only by the owner or the production session. Output: one JSON line per source + route class, then a total line.
import { pathToFileURL } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";

/** One settled customer-paid call as the replay reads it (micro-dollars). */
export interface HoldRecord { source: "bedrock_byo" | "openrouter"; routeClass: string; heldMicros: number; billedMicros: number; ceilingMicros?: number }
export interface HoldAccuracy { source: string; routeClass: string; calls: number; billAtOrUnderHold: number; billAtOrUnderCeiling: number; shareUnderHold: number; shareUnderCeiling: number; ratio: { p50: number; p90: number; p99: number; max: number } }

const share = (part: number, whole: number): number => whole === 0 ? 1 : Math.round((part / whole) * 10_000) / 10_000;
const quantile = (sorted: readonly number[], q: number): number => sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)]!;
const round = (value: number): number => Math.round(value * 10_000) / 10_000;

/** The accuracy of one group of calls. The ceiling of a call that has none is its hold. A hold of 0 (a free OpenRouter model) is compared as 1 micro, so a charge on it reads as the overage it is. */
function accuracyOf(source: string, routeClass: string, records: readonly HoldRecord[]): HoldAccuracy {
  const ratios = records.map((r) => r.billedMicros / Math.max(1, r.heldMicros)).sort((a, b) => a - b);
  const underHold = records.filter((r) => r.billedMicros <= r.heldMicros).length;
  const underCeiling = records.filter((r) => r.billedMicros <= Math.max(r.heldMicros, r.ceilingMicros ?? 0)).length;
  return { source, routeClass, calls: records.length, billAtOrUnderHold: underHold, billAtOrUnderCeiling: underCeiling, shareUnderHold: share(underHold, records.length), shareUnderCeiling: share(underCeiling, records.length),
    ratio: { p50: round(quantile(ratios, 0.5)), p90: round(quantile(ratios, 0.9)), p99: round(quantile(ratios, 0.99)), max: round(ratios.at(-1) ?? 0) } };
}

/** Per source and route class, then the total. */
export function summarizeHoldAccuracy(records: readonly HoldRecord[]): { groups: HoldAccuracy[]; total: HoldAccuracy } {
  const groups = new Map<string, HoldRecord[]>();
  for (const record of records) { const key = JSON.stringify([record.source, record.routeClass]); groups.set(key, [...(groups.get(key) ?? []), record]); }
  return { groups: [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, rows]) => { const [source, routeClass] = JSON.parse(key) as [string, string]; return accuracyOf(source, routeClass, rows); }), total: accuracyOf("all", "all", records) };
}

const natural = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const available = (field: unknown): number | undefined => { const f = field as { state?: unknown; value?: unknown } | undefined; return f?.state === "available" && natural(f.value) ? f.value : undefined; };

/** A Ledger CALL# item as a replay record, or undefined (not customer-paid, no amounts, or another company). */
export function holdRecordOf(item: Record<string, unknown>, company?: string): HoldRecord | undefined {
  const receipt = item["receipt"] as { billing?: unknown; companyId?: unknown; model?: { provider?: unknown } } | undefined;
  if (receipt === undefined || receipt.billing !== "external_provider" || (company !== undefined && receipt.companyId !== company)) return undefined;
  const source = receipt.model?.provider === "bedrock" ? "bedrock_byo" : receipt.model?.provider === "openrouter" ? "openrouter" : undefined;
  const held = available((receipt as Record<string, unknown>)["originalReservationMicros"]), billed = available((receipt as Record<string, unknown>)["amountMicros"]);
  if (source === undefined || held === undefined || billed === undefined) return undefined;
  const ceiling = item["ceilingMicros"];
  return { source, routeClass: typeof item["routeClass"] === "string" ? item["routeClass"] : "legacy", heldMicros: held, billedMicros: billed, ...(natural(ceiling) ? { ceilingMicros: ceiling } : {}) };
}

interface Options { table: string; region?: string; profile?: string; company?: string; days: number; now?: string }
const USAGE = "Usage: node scripts/gateway-hold-accuracy.ts --table <gateway Ledger table> [--region <r>] [--profile <p>] [--company <org id>] [--days <n>] [--now <iso>]";
const FLAGS = ["--table", "--region", "--profile", "--company", "--days", "--now"] as const;

export function parseArguments(argv: readonly string[]): Options | string {
  const options: Partial<Options> = { days: 30 };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!, value = argv[index + 1];
    if (!(FLAGS as readonly string[]).includes(flag)) return `Unknown option ${flag}. ${USAGE}`;
    if (value === undefined || value.startsWith("--")) return `${flag} needs a value`;
    if (flag === "--days") { const days = Number(value); if (!Number.isInteger(days) || days < 1 || days > 365) return "--days is a whole number from 1 to 365"; options.days = days; continue; }
    options[flag.slice(2) as "table" | "region" | "profile" | "company" | "now"] = value;
  }
  if (options.table === undefined) return "--table is required";
  if (options.now !== undefined && !Number.isFinite(Date.parse(options.now))) return "--now is not a timestamp";
  return options as Options;
}

export async function main(argv: readonly string[], injected?: DynamoDBDocumentClient): Promise<number> {
  const options = parseArguments(argv);
  if (typeof options === "string") { console.error(options); return 2; }
  if (options.profile !== undefined) process.env["AWS_PROFILE"] = options.profile;
  const client = injected ?? DynamoDBDocumentClient.from(new DynamoDBClient(options.region === undefined ? {} : { region: options.region }));
  const since = Date.parse(options.now ?? new Date().toISOString()) - options.days * 86_400_000;
  const records: HoldRecord[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new ScanCommand({ TableName: options.table, FilterExpression: "begins_with(sk, :call) AND settledAt >= :since", ExpressionAttributeValues: { ":call": "CALL#", ":since": since }, ...(start === undefined ? {} : { ExclusiveStartKey: start }) }));
    for (const item of page.Items ?? []) { const record = holdRecordOf(item, options.company); if (record !== undefined) records.push(record); }
    start = page.LastEvaluatedKey;
  } while (start !== undefined);
  const { groups, total } = summarizeHoldAccuracy(records);
  for (const group of groups) console.log(JSON.stringify(group));
  console.log(JSON.stringify({ total, since: new Date(since).toISOString() }));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main(process.argv.slice(2));
