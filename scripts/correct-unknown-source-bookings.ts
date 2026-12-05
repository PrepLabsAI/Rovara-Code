// ONE-OFF correction of usage bookings the broker priced at its cautious fallback (ledger entries with source "unknown") for a model that has a real price now, using the model gateway's own record of the
// run as the truth. Before the fix a model the broker's price table lacked (Amazon Ergo 1.0) was booked at the Opus-rate fallback, so the task's spend and header ran far above what the gateway charged.
//
//   node scripts/correct-unknown-source-bookings.ts --table <state table> --company <org id> --task <task id> --gateway-charges <file> [--region <r>] [--profile <p>] [--apply]
//
// DRY RUN BY DEFAULT: without --apply nothing is written (only Get and Query are used) and one JSON line per entry says what would change. --apply is the controller's, with approval; it writes ONLY the entries
// listed, one transaction each.
//
// The gateway truth: --gateway-charges is a JSON file `{ "<operation id>": <the gateway's run-charges answer for it> }`, each answer exactly the 200 body of
// GET /v1/service/companies/<company>/runs/<operation id>/charges?task=<task id> (gateway-run-charges-http.ts documents it; the controller reads it with the broker's signed reader, or from the gateway's ledger table,
// rovara-cloud-beta-gateway-Ledger, `CALL#<id>` rows' `receipt`, wrapped in the same body shape). An answer that is not complete, not indexed from the run's start, or whose receipts for the model are not all final, corrects nothing.
//
// What is corrected: an entry (`usage:<operation>:...`) with source "unknown", USD, whose model now has a price (the model runtime's catalog, `listPricesPerMillion`), and that is the ONLY entry of its operation and model that is
// not already at the gateway's figure: its amount becomes the gateway's actual for the model less what the run's other entries on that model hold, source "provider-reported", with the old amount kept (`correctedFromMicros`).
// The task's total and the company day's `usdMicros` move by the same difference. The day's `loadMicros` (what admission reads) is left as it is: it can only hold more back, never less. An entry whose gateway
// figure is not lower than what it holds is left alone (never raised here). IDEMPOTENT: every write is conditioned on the entry still being "unknown" at the amount that was read, so a second run finds nothing to do.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDocumentStore } from "../packages/aws-adapters/src/index.js";
import { OrgIdSchema, companyScoped, when, type DocumentStore, type TransactItem } from "../packages/contracts/src/index.js";
import { companyDayKey, costPartition } from "../packages/broker/src/core/cost/ledger.js";
import { readRunCharges, usageModelKey } from "../packages/broker/src/core-host/gateway-run-charges-http.js";
import { listPricesPerMillion } from "../packages/model-runtime/src/catalog.js";
import { readOnlyStore } from "./spend-unreported-count.js";

export interface Options { table: string; company: string; task: string; chargesFile: string; apply: boolean; region?: string; profile?: string }
const USAGE = "Usage: node scripts/correct-unknown-source-bookings.ts --table <state table> --company <org id> --task <task id> --gateway-charges <file> [--region <r>] [--profile <p>] [--apply]";

export function parseArguments(argv: readonly string[]): Options | string {
  const values: Record<string, string> = {};
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--apply") { apply = true; continue; }
    const value = argv[index + 1];
    if (!["--table", "--company", "--task", "--gateway-charges", "--region", "--profile"].includes(flag)) return `Unknown option ${flag}. ${USAGE}`;
    if (value === undefined || value.startsWith("--")) return `${flag} needs a value`;
    values[flag.slice(2)] = value;
    index += 1;
  }
  const { table, company, task, "gateway-charges": chargesFile, region, profile } = values;
  if (table === undefined || company === undefined || task === undefined || chargesFile === undefined) return `--table, --company, --task and --gateway-charges are required. ${USAGE}`;
  if (!OrgIdSchema.safeParse(company).success) return "--company is not a company id";
  return { table, company, task, chargesFile, apply, ...(region === undefined ? {} : { region }), ...(profile === undefined ? {} : { profile }) };
}

export interface Correction { entryId: string; operationId: string; modelId: string; fromMicros: number; toMicros: number; day: string }
export interface Skipped { entryId: string; reason: string }

interface EntryRow { entryId: string; modelId: string; provider: string; source: unknown; micros: unknown; currency: unknown; at: string }
const OPERATION = /^usage(?:-checkpoint)?:([^:]+):/u;

async function entriesOf(store: DocumentStore, companyId: string, taskId: string): Promise<EntryRow[]> {
  const rows: EntryRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.query({ pk: costPartition(companyId, taskId), sk: { op: "beginsWith", prefix: "ENTRY#usage" }, ...(cursor === undefined ? {} : { cursor }) });
    for (const item of page.items) if (typeof item["entryId"] === "string" && typeof item["modelId"] === "string" && typeof item["provider"] === "string" && typeof item["at"] === "string") rows.push(item as unknown as EntryRow);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return rows;
}

/** What to correct and what to leave, by the rules in the file comment. Pure over the rows and the gateway's answers (`charges`: operation id to the route's 200 body). */
export function planCorrections(input: { companyId: string; taskId: string; rows: readonly EntryRow[]; charges: Readonly<Record<string, unknown>>; priced: (provider: string, modelId: string) => boolean }): { corrections: Correction[]; skipped: Skipped[] } {
  const corrections: Correction[] = [];
  const skipped: Skipped[] = [];
  for (const row of input.rows) {
    if (row.source !== "unknown") continue;
    const skip = (reason: string): void => { skipped.push({ entryId: row.entryId, reason }); };
    const operationId = OPERATION.exec(row.entryId)?.[1];
    if (operationId === undefined) { skip("not a usage entry of a run"); continue; }
    if (row.currency !== "USD" || typeof row.micros !== "number") { skip("not a USD amount"); continue; }
    if (!input.priced(row.provider, row.modelId)) { skip("the model has no price yet"); continue; }
    const body = input.charges[operationId] as { complete?: unknown } | undefined;
    const read = body === undefined ? undefined : readRunCharges(body, { companyId: input.companyId, taskId: input.taskId, operationId });
    if (read === undefined || !read.complete) { skip("the gateway's record of the run is missing, unreadable or not complete"); continue; }
    const key = usageModelKey(row.modelId);
    const figure = read.byModel?.get(key);
    if (figure === undefined || !figure.final) { skip("the gateway has no final figure for the model in this run"); continue; }
    const same = input.rows.filter((other) => OPERATION.exec(other.entryId)?.[1] === operationId && usageModelKey(other.modelId) === key);
    if (same.filter((other) => other.source === "unknown").length !== 1) { skip("several unknown entries of this run and model: the figure cannot be split"); continue; }
    const others = same.filter((other) => other.entryId !== row.entryId).reduce((sum, other) => sum + (typeof other.micros === "number" && other.currency === "USD" ? other.micros : 0), 0);
    const toMicros = Math.max(0, figure.micros - others);
    if (toMicros >= row.micros) { skip("already at or under the gateway's figure"); continue; }
    corrections.push({ entryId: row.entryId, operationId, modelId: row.modelId, fromMicros: row.micros, toMicros, day: row.at.slice(0, 10) });
  }
  return { corrections, skipped };
}

/** One correction as one transaction, conditioned on the entry still being unknown at the amount that was read (so a repeat changes nothing). Returns whether it was applied. */
export async function applyCorrection(store: DocumentStore, companyId: string, taskId: string, correction: Correction, now: () => Date = () => new Date()): Promise<boolean> {
  const delta = correction.toMicros - correction.fromMicros;
  const items: TransactItem[] = [
    { kind: "update", key: { pk: costPartition(companyId, taskId), sk: `ENTRY#${correction.entryId}` }, condition: when.and(when.eq("source", "unknown"), when.eq("micros", correction.fromMicros)),
      ops: [{ op: "set", path: ["micros"], value: correction.toMicros }, { op: "set", path: ["source"], value: "provider-reported" }, { op: "set", path: ["correctedFromMicros"], value: correction.fromMicros }, { op: "set", path: ["correctedAt"], value: now().toISOString() }] },
    { kind: "update", key: { pk: companyScoped(companyId, "COST_ENTRY"), sk: correction.entryId }, ops: [{ op: "set", path: ["micros"], value: correction.toMicros }, { op: "set", path: ["source"], value: "provider-reported" }] },
    { kind: "update", key: { pk: costPartition(companyId, taskId), sk: "TOTAL" }, ops: [{ op: "add", path: ["micros"], amount: delta }, { op: "add", path: ["revision"], amount: 1 }], condition: when.present() },
    { kind: "update", key: companyDayKey(companyId, correction.day), ops: [{ op: "add", path: ["usdMicros"], amount: delta }], condition: when.present() },
  ];
  return (await store.transact(items)).applied;
}

export async function main(argv: readonly string[]): Promise<number> {
  const options = parseArguments(argv);
  if (typeof options === "string") { console.error(options); return 2; }
  if (options.profile !== undefined) process.env["AWS_PROFILE"] = options.profile;
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(options.region === undefined ? {} : { region: options.region }));
  const charges = JSON.parse(readFileSync(options.chargesFile, "utf8")) as Record<string, unknown>;
  const reader = readOnlyStore(client, options.table);
  const rows = await entriesOf(reader, options.company, options.task);
  const plan = planCorrections({ companyId: options.company, taskId: options.task, rows, charges, priced: (provider, modelId) => listPricesPerMillion({ provider, modelId }) !== undefined });
  for (const skipped of plan.skipped) console.log(JSON.stringify({ skipped }));
  const writer = options.apply ? new DynamoDocumentStore({ client, tableName: options.table }) : undefined;
  for (const correction of plan.corrections) {
    const applied = writer === undefined ? undefined : await applyCorrection(writer, options.company, options.task, correction);
    console.log(JSON.stringify({ correction, mode: writer === undefined ? "dry-run" : applied === true ? "applied" : "not-applied" }));
  }
  console.log(JSON.stringify({ total: { corrections: plan.corrections.length, skipped: plan.skipped.length, mode: options.apply ? "apply" : "dry-run" } }));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main(process.argv.slice(2));
