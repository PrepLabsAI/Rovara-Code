// ONE-OFF, AUDITED repair of broker estimate rows of runs that never had a model key (owner decision 5, 2026-12-15). Before ESTIMATE-PENDING, the unreported-run settler booked the task hold's room as SPEND
// (`rovara-unflushed-estimate` / `hold-estimate`) for a run whose key mint was refused (HTTP 503 at the run price) before any model call. On beta that put two tasks at their $10.00 limit:
//   task a487b1ce (run 59995161, W9 1215c)   $9.21
//   UAT-22 (LIN3, 1215d, INC-1B7209B5)       $9.71
//
//   node scripts/repair-estimate-rows.ts --table <state table> --company <org id> --task <task id> --run <operation id> --expect-micros <n> --gateway-charges <file> --expect-account <12-digit id> [--region <r>] [--profile <p>] [--apply]
//
// ACCOUNT GUARD: before anything is read or written, the account the AWS profile resolves to (STS GetCallerIdentity) must equal --expect-account, else the script stops with exit 2.
// DRY RUN BY DEFAULT: without --apply nothing is written (only Get and Query are used) and one JSON line says what would change and why, or why nothing will. --apply is the controller's, after the release is deployed.
//
// The row is repaired ONLY when every one of these holds (each is printed):
//   - the run's settlement entry (`usage:<run>:settled`, or the older `usage:<run>:unflushed`) is a broker estimate (provider `rovara-unflushed-estimate`), in USD, of exactly --expect-micros, not repaired before;
//   - the run has NO key: no `KEYISSUED#<run>` mark, and no run key record that says `issued`;
//   - the run has NO worker report (no `usage:<run>:...` entry of the worker's, no checkpoint) and NO gateway charge receipt (`usage-charge:<run>:...`);
//   - the gateway has no record of calls for the run: --gateway-charges is a JSON file `{ "<run>": "not_served" | <the 200 body of GET .../runs/<run>/charges?task=<task>> }` (the controller reads it with the broker's
//     signed reader, or from the gateway's ledger table); "not_served" (a 404), a body with `seen: false`, or a complete body with no receipts passes; anything else stops.
// What is written, in ONE transaction (all or nothing, every step conditioned on what was read, so a second run finds nothing to do; nothing is deleted):
//   - the entry: `micros` 0, `estimatePending` false, `estimateResolution` "repair_no_key", `estimateMicros` and `repairedFromMicros` the old amount, `repairedAt`; its once-guard row the same `micros` 0;
//   - the task's total: `micros` less the amount (only while it holds at least that), `revision` + 1;
//   - the booking day's `usdMicros` less the amount (the day the ledger booked the entry: from the entry's expiry, else its `at`); the day's `loadMicros` is left as it is (it can only hold more back, never less);
//   - an audit row `ORG#<c>#COST#<task>` / `REPAIR#<entry id>` (entity COST_REPAIR): the decision, the amount, the evidence and the time.
// An entry the current release booked as a PENDING estimate is never in the total: it is only marked resolved (the same `estimateResolution`), with the audit row.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDocumentStore } from "../packages/aws-adapters/src/index.js";
import { INDEX_EXPIRY_ATTRIBUTE, OrgIdSchema, companyScoped, when, type DocumentStore, type StoredDocument, type TransactItem, type UpdateOp } from "../packages/contracts/src/index.js";
import { ENTRY_KEPT_SECONDS, companyDayKey, costPartition } from "../packages/broker/src/core/cost/ledger.js";
import { modelKeyIssuedKey, runKeyRecordKey } from "../packages/broker/src/core/model-gateway/key-issues.js";
import { UNFLUSHED_ESTIMATE_PROVIDER, unflushedEntryId, unreportedSettleEntryId } from "../packages/broker/src/core-host/hosted-modules.js";
import { accountGuard, stsAccount } from "./correct-unknown-source-bookings.js";
import { readOnlyStore } from "./spend-unreported-count.js";

export interface Options { table: string; company: string; task: string; run: string; expectMicros: number; chargesFile: string; expectAccount: string; apply: boolean; region?: string; profile?: string }
const USAGE = "Usage: node scripts/repair-estimate-rows.ts --table <state table> --company <org id> --task <task id> --run <operation id> --expect-micros <n> --gateway-charges <file> --expect-account <12-digit account id> [--region <r>] [--profile <p>] [--apply]";
const ID = /^[A-Za-z0-9_.:-]{1,200}$/u;
const FLAGS = ["--table", "--company", "--task", "--run", "--expect-micros", "--gateway-charges", "--expect-account", "--region", "--profile"];
/** The decision the repair carries on its audit row. */
export const REPAIR_DECISION = "owner decision 5 (2026-12-15): beta estimate rows of runs that never had a model key";

export function parseArguments(argv: readonly string[]): Options | string {
  const values: Record<string, string> = {};
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--apply") { apply = true; continue; }
    const value = argv[index + 1];
    if (!FLAGS.includes(flag)) return `Unknown option ${flag}. ${USAGE}`;
    if (value === undefined || value.startsWith("--")) return `${flag} needs a value`;
    values[flag.slice(2)] = value;
    index += 1;
  }
  return optionsOf(values, apply);
}

/** The parsed flags as options, or the reason they are not. */
function optionsOf(values: Record<string, string>, apply: boolean): Options | string {
  const { table, company, task, run, "expect-micros": micros, "gateway-charges": chargesFile, "expect-account": expectAccount, region, profile } = values;
  if (table === undefined || company === undefined || task === undefined || run === undefined || micros === undefined || chargesFile === undefined || expectAccount === undefined) return `every option but --region, --profile and --apply is required. ${USAGE}`;
  if (!OrgIdSchema.safeParse(company).success) return "--company is not a company id";
  if (!ID.test(task) || !ID.test(run)) return "--task and --run are ids";
  if (!/^[1-9]\d{0,14}$/u.test(micros)) return "--expect-micros is a whole number above zero";
  if (!/^\d{12}$/u.test(expectAccount)) return "--expect-account is not a 12-digit AWS account id";
  return { table, company, task, run, expectMicros: Number(micros), chargesFile, expectAccount, apply, ...(region === undefined ? {} : { region }), ...(profile === undefined ? {} : { profile }) };
}

export type RepairPlan =
  | { repair: true; kind: "legacy_spend" | "pending"; entryId: string; micros: number; day: string; evidence: Record<string, unknown> }
  | { repair: false; reason: string; evidence: Record<string, unknown> };

/** Whether the gateway's answer for the run says it has no record of calls (a 404, `seen: false`, or a complete record with no receipts). */
export function gatewayHasNoCalls(answer: unknown): boolean {
  if (answer === "not_served") return true;
  if (answer === null || typeof answer !== "object") return false;
  const body = answer as { seen?: unknown; complete?: unknown; receipts?: unknown };
  return body.seen === false || (body.complete === true && Array.isArray(body.receipts) && body.receipts.length === 0);
}

/** The day the ledger booked an entry: its expiry less the kept time, else its `at`. */
const bookedDay = (entry: StoredDocument): string => {
  const expiry = entry[INDEX_EXPIRY_ATTRIBUTE];
  const at = typeof expiry === "number" ? new Date((expiry - ENTRY_KEPT_SECONDS) * 1000) : new Date(typeof entry["at"] === "string" ? entry["at"] : Number.NaN);
  return at.toISOString().slice(0, 10);
};

async function hasAny(store: DocumentStore, pk: string, prefix: string, except: ReadonlySet<string>): Promise<boolean> {
  const page = await store.query({ pk, sk: { op: "beginsWith", prefix }, limit: 20 });
  return page.items.some((item) => !except.has(String(item["sk"])));
}

/** Reads (only) what the repair needs and decides it (see the file comment). */
export async function planEstimateRepair(store: DocumentStore, input: { companyId: string; taskId: string; runId: string; expectMicros: number; gatewayAnswer: unknown }): Promise<RepairPlan> {
  const pk = costPartition(input.companyId, input.taskId);
  const ids = [unreportedSettleEntryId(input.runId), unflushedEntryId(input.runId)];
  const rows = await Promise.all(ids.map((id) => store.get({ pk, sk: `ENTRY#${id}` })));
  const index = rows.findIndex((row) => row?.["provider"] === UNFLUSHED_ESTIMATE_PROVIDER);
  const entry = index < 0 ? undefined : rows[index]!;
  const [keyMark, keyRecord] = await Promise.all([store.get(modelKeyIssuedKey({ companyId: input.companyId, taskId: input.taskId, operationId: input.runId })), store.get(runKeyRecordKey(input.companyId, input.runId))]);
  const own = new Set(ids.map((id) => `ENTRY#${id}`));
  const reported = await hasAny(store, pk, `ENTRY#usage:${input.runId}:`, own) || await hasAny(store, pk, `ENTRY#usage-checkpoint:${input.runId}:`, own);
  const receipts = await hasAny(store, pk, `ENTRY#usage-charge:${input.runId}:`, new Set());
  const amount = entry?.["estimatePending"] === true ? entry["estimateMicros"] : entry?.["micros"];
  const evidence = { entryId: entry?.["entryId"], provider: entry?.["provider"], modelId: entry?.["modelId"], micros: amount, currency: entry?.["currency"], keyMark: keyMark !== undefined, keyRecord: keyRecord?.["state"] ?? null, workerReport: reported, gatewayReceipts: receipts, gatewayNoCalls: gatewayHasNoCalls(input.gatewayAnswer) };
  const refuse = (reason: string): RepairPlan => ({ repair: false, reason, evidence });
  if (entry === undefined) return refuse("no broker estimate entry for the run");
  if (entry["estimateResolution"] !== undefined) return refuse("already resolved");
  if (entry["currency"] !== "USD" || amount !== input.expectMicros) return refuse("the amount is not the expected one");
  if (keyMark !== undefined || keyRecord?.["state"] === "issued") return refuse("the run had a model key");
  if (reported || receipts) return refuse("the run has a worker report or a gateway receipt");
  if (!gatewayHasNoCalls(input.gatewayAnswer)) return refuse("the gateway's answer does not show that it has no calls for the run");
  return { repair: true, kind: entry["estimatePending"] === true ? "pending" : "legacy_spend", entryId: typeof entry["entryId"] === "string" ? entry["entryId"] : ids[index]!, micros: input.expectMicros, day: bookedDay(entry), evidence };
}

/** Writes one planned repair in ONE transaction (see the file comment). True when it was written; false when anything changed since it was read (nothing is written then). */
export async function applyEstimateRepair(store: DocumentStore, input: { companyId: string; taskId: string }, plan: Extract<RepairPlan, { repair: true }>, now: () => Date = () => new Date()): Promise<boolean> {
  const pk = costPartition(input.companyId, input.taskId);
  const at = now().toISOString();
  const audit: TransactItem = { kind: "put", condition: when.absent(), item: { pk, sk: `REPAIR#${plan.entryId}`, entityType: "COST_REPAIR", companyId: input.companyId, taskId: input.taskId, entryId: plan.entryId, decision: REPAIR_DECISION, resolution: "repair_no_key", fromMicros: plan.micros, kind: plan.kind, evidence: JSON.parse(JSON.stringify(plan.evidence)) as never, at } };
  const resolved: UpdateOp[] = [{ op: "set", path: ["estimatePending"], value: false }, { op: "set", path: ["estimateResolution"], value: "repair_no_key" }, { op: "set", path: ["repairedAt"], value: at }];
  const items: TransactItem[] = plan.kind === "pending"
    ? [
      { kind: "update", key: { pk, sk: `ENTRY#${plan.entryId}` }, condition: when.and(when.eq("estimatePending", true), when.eq("estimateMicros", plan.micros)), ops: resolved },
      { kind: "update", key: { pk, sk: "TOTAL" }, condition: when.present(), ops: [{ op: "add", path: ["estimateMicros"], amount: -plan.micros }, { op: "add", path: ["estimateEntries"], amount: -1 }, { op: "add", path: ["revision"], amount: 1 }] },
      audit,
    ]
    : [
      { kind: "update", key: { pk, sk: `ENTRY#${plan.entryId}` }, condition: when.and(when.eq("provider", UNFLUSHED_ESTIMATE_PROVIDER), when.eq("micros", plan.micros), when.notExists("estimatePending")), ops: [...resolved, { op: "set", path: ["micros"], value: 0 }, { op: "set", path: ["estimateMicros"], value: plan.micros }, { op: "set", path: ["repairedFromMicros"], value: plan.micros }] },
      { kind: "update", key: { pk: companyScoped(input.companyId, "COST_ENTRY"), sk: plan.entryId }, condition: when.present(), ops: [{ op: "set", path: ["micros"], value: 0 }] },
      { kind: "update", key: { pk, sk: "TOTAL" }, condition: when.gte("micros", plan.micros), ops: [{ op: "add", path: ["micros"], amount: -plan.micros }, { op: "add", path: ["revision"], amount: 1 }, { op: "set", path: ["updatedAt"], value: at }] },
      { kind: "update", key: companyDayKey(input.companyId, plan.day), condition: when.present(), ops: [{ op: "add", path: ["usdMicros"], amount: -plan.micros }] },
      audit,
    ];
  return (await store.transact(items)).applied;
}

export async function main(argv: readonly string[], callerAccount?: () => Promise<string | undefined>): Promise<number> {
  const options = parseArguments(argv);
  if (typeof options === "string") { console.error(options); return 2; }
  if (options.profile !== undefined) process.env["AWS_PROFILE"] = options.profile;
  const refused = await accountGuard(options.expectAccount, callerAccount ?? (() => stsAccount(options.region)));
  if (refused !== undefined) { console.error(refused); return 2; }
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(options.region === undefined ? {} : { region: options.region }));
  const charges = JSON.parse(readFileSync(options.chargesFile, "utf8")) as Record<string, unknown>;
  const plan = await planEstimateRepair(readOnlyStore(client, options.table), { companyId: options.company, taskId: options.task, runId: options.run, expectMicros: options.expectMicros, gatewayAnswer: charges[options.run] });
  if (!plan.repair) { console.log(JSON.stringify({ plan, mode: options.apply ? "apply" : "dry-run", written: false })); return 1; }
  const written = options.apply ? await applyEstimateRepair(new DynamoDocumentStore({ client, tableName: options.table }), { companyId: options.company, taskId: options.task }, plan) : undefined;
  console.log(JSON.stringify({ plan, mode: options.apply ? "apply" : "dry-run", written: written ?? false }));
  return written === false ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main(process.argv.slice(2));
