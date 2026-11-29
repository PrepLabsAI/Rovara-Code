// COMPANY-MOVE part A, the operator's one-time copy of a company's settings from Cloud into Code's records, and the check that it is right. Reads a KEEP-GUARD export (never Cloud's table); writes nothing unless `--apply`.
//
//   npx tsx scripts/company-move.ts copy   --export <dir>... [--apply --profile <p> --region <r> --gateway-stack <s> [--control-stack <s>] [--side-limit-reset-go <ref>]]
//   npx tsx scripts/company-move.ts verify --export <dir>...   --profile <p> --region <r> --gateway-stack <s> [--control-stack <s>] [--cloud-companies-table <t>]
//   npx tsx scripts/company-move.ts pause  stop|resume         --profile <p> --region <r> --gateway-stack <s>
// The issuer and the two table names are read from the deployed stacks (a value also typed must equal the stack's), never taken from the command line alone.
//
// `copy` (dry run by default) prints, per company, which records would be written and from which exported row, which Cloud values are NOT copied (the three side limits are reset to their defaults: it says whether
// each is at, below or above its default, and zero, without amounts), and which companies it will not copy because something the old reader would have refused does not read (named, never dropped). `--apply`
// needs the owner's go and a named profile, and refuses while a company has a side limit below its default or at zero unless `--side-limit-reset-go <ref>` names the owner's go for that reset.
// A record is written when it is absent, or while it is still the copy's own (`updatedBy` begins `copy:`): a record a person changed through the routes is a refusal, never overwritten. One audit event per record written.
// `verify` compares what Code now holds with what the export says it should hold (records and the install pause); it prints keys and attribute names only, never a value.
// `pause` stops or resumes Rovara's AI for the whole install in Code's own record (until Cloud's script is retired, run Cloud's too).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import type { AuditSink } from "@agentx/contracts";
import { COMPANY_RULE_LIMITS, foldInstruction } from "@preplabsai/rovara-code-api";
import { DynamoDocumentStore } from "../packages/aws-adapters/src/dynamodb/document-store.js";
import { DocumentAuditSink } from "../packages/broker/src/plugins/audit-sink/document/sink.js";
import { companyRecordsCopiedEvent } from "../packages/broker/src/core/company-records/copy-audit.js";
import { readCompanyRules, saveCompanyRules } from "../packages/broker/src/core/company-records/rules.js";
import { aiChoiceOf } from "../packages/model-gateway/src/agent-ai.js";
import { ANSWERS_DEFAULT_MONTH_MICROS } from "../packages/model-gateway/src/answers-route.js";
import { CompanyRecords, limitSortKey, type LimitRead, type LimitTarget } from "../packages/model-gateway/src/company-records.js";
import { aiView, learningView } from "../packages/model-gateway/src/company-records-route.js";
import { GATEWAY_COMPANY_BUDGET_FIELDS, GATEWAY_COMPANY_BUDGET_MAX, GATEWAY_COMPANY_LEARNING_BUDGET_FIELD, GATEWAY_COMPANY_LESSONS_GATE, GATEWAY_COMPANY_RECORDS, GATEWAY_COMPANY_SPEND_LIMITS } from "../packages/model-gateway/src/deploy.js";
import { Dynamo } from "../packages/model-gateway/src/dynamo.js";
import { LEARNING_DEFAULT_MONTH_MICROS } from "../packages/model-gateway/src/learning-route.js";
import { COMPANY, PERSON, PROJECT, record, whole } from "../packages/model-gateway/src/model-gateway-token.js";
import { UPKEEP_DEFAULT_MONTH_MICROS } from "../packages/model-gateway/src/upkeep-cap.js";
import { awsCli, type CliRunner } from "./keep-guard/export.js";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { ROVARA_AI_SETTING } from "../packages/model-gateway/src/rovara-ai-stop.js";
import { FILES, dynamoReader, parseLines, type Item, type Row } from "./keep-guard/rows.js";

export const COPY_BY = "copy:company-move";
export type SideLimitState = "zero" | "below_default" | "at_or_above_default";
export interface SideLimit { name: "learning" | "upkeep" | "answers"; id?: string; state: SideLimitState }
export interface PlannedLimit { target: LimitTarget; amountMicros: number; from: string }
export interface Plan {
  company: string;
  limits: PlannedLimit[];
  ai?: { source: string; fallback: string[]; from: string };
  learningOn: boolean;
  rules?: { version: number; rules: Array<{ text: string; priority: "required" | "preferred" }> };
  pause: { enabled: boolean } | "absent";
  sideLimits: SideLimit[];
  /** Why the company is NOT copied (a source the old readers would have refused does not read). Empty: it is copied. */
  refusals: string[];
}

const stateOf = (amount: number, fallback: number): SideLimitState => (amount === 0 ? "zero" : amount < fallback ? "below_default" : "at_or_above_default");
const itemOf = (row: Row): Item => ({ ...row.attrs, pk: row.pk, sk: row.sk });

/**
 * What the export says Code must hold, read exactly as the old gateway readers read it (company-caps.ts, agent-ai.ts, company-instructions.ts, rovara-ai-stop.ts): whatever one of them would have refused is a named refusal here,
 * never "no record" (which would read as no limit, no rules or Rovara's AI on). Pure.
 */
export function mapCompanyRows(rows: readonly Row[], company: string): Plan {
  const plan: Plan = { company, limits: [], learningOn: false, pause: "absent", sideLimits: [], refusals: [] };
  const refuse = (why: string): void => { plan.refusals.push(why); };
  const pk = `${GATEWAY_COMPANY_SETTINGS_PK}${company}`;
  const find = (kind: string, sk: string): Row | undefined => rows.find((row) => row.kind === kind && row.pk === pk && row.sk === sk);

  const settings = find("CLOUD_SETTINGS", "SETTINGS");
  if (settings !== undefined) mapSettings(plan, settings, refuse);

  const agentAi = find("CLOUD_AGENT_AI", GATEWAY_COMPANY_RECORDS_AI_LEGACY_SK);
  if (agentAi !== undefined) {
    try {
      const order = aiChoiceOf(itemOf(agentAi) as never, company);
      if (order !== undefined) plan.ai = { source: order.source, fallback: order.fallback, from: `${agentAi.pk} ${agentAi.sk}` };
    } catch { refuse("the AI choice does not read"); }
  }

  for (const row of rows.filter((candidate) => candidate.kind === "CLOUD_SPEND_LIMIT" && candidate.pk === pk)) mapOverride(plan, row, company, refuse);

  // A Cloud row that names another company was left out of the export (key only): the old gateway refused the calls it governed, so this company is refused too, never read as "no limit".
  for (const row of rows.filter((candidate) => candidate.kind === "CLOUD_LEFT_OUT" && candidate.pk === pk)) refuse(`a Cloud row (${String(row.attrs["was"])}) names another company`);
  const pause = rows.find((row) => row.kind === "CLOUD_INSTALL_PAUSE");
  if (pause === undefined) refuse("the export says nothing about the install pause; take a fresh export");
  else if (pause.attrs["absent"] === true) plan.pause = "absent";
  else if (typeof pause.attrs["enabled"] === "boolean") plan.pause = { enabled: pause.attrs["enabled"] };
  else refuse("the install pause does not read");
  plan.limits.sort((a, b) => limitSortKey(a.target).localeCompare(limitSortKey(b.target)));
  return plan;
}
const GATEWAY_COMPANY_SETTINGS_PK = "COMPANY#";
const GATEWAY_COMPANY_RECORDS_AI_LEGACY_SK = "AGENT_AI";

function mapSettings(plan: Plan, settings: Row, refuse: (why: string) => void): void {
  const company = plan.company;
  const from = `${settings.pk} ${settings.sk}`;
  const attrs = settings.attrs;
  const body = record(attrs["settings"]);
  if (attrs["companyId"] !== company || body === undefined) { refuse("the company's settings do not read"); return; }
  const budgets = record(body["budgets"]);
  if (budgets === undefined) { refuse("the company's budgets do not read"); return; }
  const amounts = GATEWAY_COMPANY_BUDGET_FIELDS.map((name) => {
    const value = budgets[name];
    return value === null ? null : whole(value) && value <= GATEWAY_COMPANY_BUDGET_MAX ? value : undefined;
  });
  if (amounts.some((value) => value === undefined)) refuse("a budget field is missing or not a valid amount");
  const learning = budgets[GATEWAY_COMPANY_LEARNING_BUDGET_FIELD];
  if (learning !== undefined && !(whole(learning) && learning <= GATEWAY_COMPANY_BUDGET_MAX)) refuse("the learning limit is not a valid amount");
  if (typeof learning === "number" && whole(learning)) plan.sideLimits.push({ name: "learning", state: stateOf(learning, LEARNING_DEFAULT_MONTH_MICROS) });
  const [company$, member, project, task] = amounts;
  const add = (kind: LimitTarget["kind"], period: LimitTarget["period"], amount: number | null | undefined): void => {
    if (typeof amount === "number") plan.limits.push({ target: { kind, period }, amountMicros: amount, from });
  };
  add("company", "month", company$); add("person", "month", member); add("project", "month", project); add("each_task", "task", task);
  const gates = record(body["featureGates"]);
  plan.learningOn = gates !== undefined && Object.hasOwn(gates, GATEWAY_COMPANY_LESSONS_GATE) && gates[GATEWAY_COMPANY_LESSONS_GATE] === true;
  mapRules(plan, body["instructions"], attrs["version"], refuse);
}

function mapRules(plan: Plan, list: unknown, version: unknown, refuse: (why: string) => void): void {
  if (!whole(version) || version < 1 || !Array.isArray(list) || list.length > COMPANY_RULE_LIMITS.maxRules) { refuse("the company's rules do not read"); return; }
  const rules: Array<{ text: string; priority: "required" | "preferred" }> = [];
  let total = 0;
  for (const entry of list as unknown[]) {
    const rule = record(entry);
    if (rule === undefined || Object.keys(rule).length !== 2 || typeof rule["text"] !== "string" || (rule["priority"] !== "required" && rule["priority"] !== "preferred") || rule["text"].length > COMPANY_RULE_LIMITS.maxRuleCharacters * 4) { refuse("the company's rules do not read"); return; }
    const text = foldInstruction(rule["text"]);
    const length = Array.from(text).length;
    if (length === 0 || length > COMPANY_RULE_LIMITS.maxRuleCharacters) { refuse("the company's rules do not read"); return; }
    total += length;
    rules.push({ text, priority: rule["priority"] });
  }
  if (total > COMPANY_RULE_LIMITS.maxTotalCharacters) { refuse("the company's rules do not read"); return; }
  if (rules.length > 0) plan.rules = { version, rules };
}

function mapOverride(plan: Plan, row: Row, company: string, refuse: (why: string) => void): void {
  const def = GATEWAY_COMPANY_SPEND_LIMITS.kinds.find((kind) => row.sk.startsWith(kind.sortPrefix));
  const id = def === undefined ? "" : row.sk.slice(def.sortPrefix.length);
  const format = def === undefined ? undefined : def.scope === "project" ? PROJECT : def.scope === "person" ? PERSON : COMPANY;
  const a = row.attrs;
  const readable = def !== undefined && format?.test(id) === true && a["companyId"] === company && a["kind"] === def.kind && a["id"] === id
    && whole(a["monthlyUsdMicros"]) && a["monthlyUsdMicros"] <= GATEWAY_COMPANY_BUDGET_MAX && whole(a["version"]) && a["version"] >= 1 && typeof a["updatedAt"] === "string" && typeof a["updatedBy"] === "string";
  if (!readable || def === undefined) { refuse("a spending-limit override does not read"); return; }
  const amount = a["monthlyUsdMicros"] as number;
  const from = `${row.pk} ${row.sk}`;
  if (def.kind === "project_month") plan.limits.push({ target: { kind: "project", id, period: "month" }, amountMicros: amount, from });
  else if (def.kind === "person_month") plan.limits.push({ target: { kind: "person", id, period: "month" }, amountMicros: amount, from });
  else plan.sideLimits.push(def.kind === "upkeep_month" ? { name: "upkeep", id, state: stateOf(amount, UPKEEP_DEFAULT_MONTH_MICROS) } : { name: "answers", state: stateOf(amount, ANSWERS_DEFAULT_MONTH_MICROS) });
}

/** Whether `--apply` needs the owner's go for the side-limit reset: some side limit is below its default or at zero. */
export const sideLimitRisk = (plan: Plan): boolean => plan.sideLimits.some((limit) => limit.state !== "at_or_above_default");

/** The plan as lines for the operator: keys and states only, never an amount or a rule's words. */
export function renderPlan(plan: Plan): string[] {
  const out = [`company ${plan.company}: ${plan.refusals.length > 0 ? "NOT COPIED" : "copied"}`];
  for (const why of plan.refusals) out.push(`  NOT COPIED: ${why}`);
  for (const limit of plan.limits) out.push(`  limit ${limitSortKey(limit.target)} <- ${limit.from}`);
  if (plan.ai !== undefined) out.push(`  AI_SOURCE <- ${plan.ai.from}`);
  out.push(`  LEARNING_SWITCH ${plan.learningOn ? "on" : "none"}`);
  out.push(plan.rules === undefined ? "  COMPANY_RULES none" : `  COMPANY_RULES ${String(plan.rules.rules.length)} rules from version ${String(plan.rules.version)}`);
  out.push(`  install pause ${plan.pause === "absent" ? "absent" : plan.pause.enabled ? "present, on" : "present, STOPPED"}`);
  for (const side of plan.sideLimits) out.push(`  RESET to default (not copied): ${side.name}${side.id === undefined ? "" : ` ${side.id}`} is ${side.state.replaceAll("_", " ")}`);
  if (sideLimitRisk(plan)) out.push("  side limit below its default or zero: --apply needs --side-limit-reset-go <ref>");
  return out;
}

// ---- copy

export interface CopyDeps {
  records: CompanyRecords;
  /** The company's rules: the State table's store and the audit sink the broker writes with. */
  rules: { store: Parameters<typeof saveCompanyRules>[0]["store"]; audit: Parameters<typeof saveCompanyRules>[0]["audit"] };
  audit: Pick<AuditSink, "record">;
  issuer: string;
  now(): number;
}
export interface CopyReport { written: string[]; unchanged: string[]; refused: string[] }
const copyOwned = (updatedBy: unknown): boolean => typeof updatedBy === "string" && updatedBy.startsWith("copy:");

/** Writes a plan: absent records are created; a record that is still the copy's own is brought to the plan; anything else that differs is refused and left alone. */
export async function copyCompany(deps: CopyDeps, plan: Plan, runId: string): Promise<CopyReport> {
  const report: CopyReport = { written: [], unchanged: [], refused: [] };
  const { company } = plan;
  const audited = async (what: string, version: number, from: string): Promise<void> => { await deps.audit.record(companyRecordsCopiedEvent({ company, record: what, version, source: from, at: new Date(deps.now()).toISOString() })); };
  await copyLimits(deps, plan, runId, report, audited);
  await copyRecord(deps, plan, runId, report, audited, GATEWAY_COMPANY_RECORDS.aiSource);
  await copyRecord(deps, plan, runId, report, audited, GATEWAY_COMPANY_RECORDS.learningSwitch);
  await copyRules(deps, plan, runId, report);
  await copyPause(deps, plan, report);
  return report;
}

type Audited = (what: string, version: number, from: string) => Promise<void>;
interface LimitChangePlan { target: LimitTarget; amountMicros: number | null; expectedVersion: number; from: string }
const limitKeyOf = (read: LimitRead): string => (read.state === "unreadable" ? read.key : limitSortKey(read.state === "live" ? read.row.target : read.target));
const limitVersionOf = (read: LimitRead | undefined): number => (read === undefined || read.state === "unreadable" ? 0 : read.state === "live" ? read.row.version : read.version);
const limitOwnerOf = (read: LimitRead): unknown => (read.state === "live" ? read.row.updatedBy : read.state === "removed" ? read.updatedBy : undefined);

/** What the copy would do to the stored limits: create the absent, bring the copy's own to the plan, remove the copy's own that left the export, and refuse to touch the rest. */
function planLimitChanges(plan: Plan, stored: readonly LimitRead[], report: CopyReport): LimitChangePlan[] {
  const byKey = new Map(stored.map((read) => [limitKeyOf(read), read] as const));
  const changes: LimitChangePlan[] = [];
  const wanted = new Set<string>();
  for (const limit of plan.limits) {
    const key = limitSortKey(limit.target);
    wanted.add(key);
    const current = byKey.get(key);
    if (current?.state === "unreadable") report.refused.push(`${key} does not read`);
    else if (current?.state === "live" && current.row.amountMicros === limit.amountMicros) report.unchanged.push(key);
    else if (current !== undefined && !copyOwned(limitOwnerOf(current))) report.refused.push(`${key} was changed through the routes`);
    else changes.push({ target: limit.target, amountMicros: limit.amountMicros, expectedVersion: limitVersionOf(current), from: limit.from });
  }
  for (const read of stored) {
    if (read.state === "live" && !wanted.has(limitSortKey(read.row.target)) && copyOwned(read.row.updatedBy)) changes.push({ target: read.row.target, amountMicros: null, expectedVersion: read.row.version, from: "no longer in the export" });
  }
  return changes;
}

async function copyLimits(deps: CopyDeps, plan: Plan, runId: string, report: CopyReport, audited: Audited): Promise<void> {
  const changes = planLimitChanges(plan, await deps.records.listLimits(deps.issuer, plan.company), report);
  for (let start = 0; start < changes.length; start += 20) {
    const chunk = changes.slice(start, start + 20);
    const result = await deps.records.writeLimits({ iss: deps.issuer, cid: plan.company, by: COPY_BY, requestId: `copy-${runId}-${String(start)}`, changes: chunk.map(({ target, amountMicros, expectedVersion }) => ({ target, amountMicros, expectedVersion })) });
    if (result.outcome !== "applied" && result.outcome !== "replayed") { report.refused.push(`${chunk.map((change) => limitSortKey(change.target)).join(", ")} was not written (${result.outcome})`); continue; }
    for (const [index, read] of result.rows.entries()) {
      const key = limitSortKey(chunk[index]!.target);
      report.written.push(key);
      await audited(key, limitVersionOf(read), chunk[index]!.from);
    }
  }
}

/** The fields a plan wants in the AI choice (`undefined`: none) or the lessons switch record. */
function wantedFields(plan: Plan, isAi: boolean, item: Item | undefined): Record<string, string | boolean | string[]> | undefined {
  if (isAi) return plan.ai === undefined ? undefined : { source: plan.ai.source, ...(plan.ai.fallback.length === 0 ? {} : { fallback: plan.ai.fallback }) };
  return plan.learningOn || item !== undefined ? { on: plan.learningOn } : undefined;
}

async function copyRecord(deps: CopyDeps, plan: Plan, runId: string, report: CopyReport, audited: Audited, sk: string): Promise<void> {
  const { company } = plan;
  const item = await deps.records.getRecord(deps.issuer, company, sk);
  const isAi = sk === GATEWAY_COMPANY_RECORDS.aiSource;
  const wanted = wantedFields(plan, isAi, item);
  if (wanted === undefined) return;
  const same = item !== undefined && Object.entries(wanted).every(([name, value]) => JSON.stringify(item[name]) === JSON.stringify(value)) && (!isAi || (item["fallback"] === undefined) === (wanted["fallback"] === undefined));
  if (same) { report.unchanged.push(sk); return; }
  if (item !== undefined && !copyOwned(item["updatedBy"])) { report.refused.push(`${sk} was changed through the routes`); return; }
  const result = await deps.records.writeRecord({ iss: deps.issuer, cid: company, sk, by: COPY_BY, requestId: `copy-${runId}-${sk}`, expectedVersion: item === undefined ? 0 : (item["version"] as number), fields: wanted });
  if (result.outcome === "stale") { report.refused.push(`${sk} changed while it was being written`); return; }
  report.written.push(sk);
  await audited(sk, result.item["version"] as number, isAi ? plan.ai?.from ?? "" : "the lessons gate");
}

async function copyRules(deps: CopyDeps, plan: Plan, runId: string, report: CopyReport): Promise<void> {
  const current = await readCompanyRules(deps.rules.store, plan.company).catch(() => "unreadable" as const);
  if (current === "unreadable") { report.refused.push("COMPANY_RULES does not read"); return; }
  const wanted = plan.rules?.rules ?? [];
  if (JSON.stringify(current?.rules ?? []) === JSON.stringify(wanted)) { report.unchanged.push("COMPANY_RULES"); return; }
  if (current !== undefined && !copyOwned(current.updatedBy)) { report.refused.push("COMPANY_RULES was changed through the routes"); return; }
  await saveCompanyRules({ store: deps.rules.store, now: () => deps.now(), audit: deps.rules.audit }, {
    orgId: plan.company, by: COPY_BY, basis: "operator", actorType: "system", firstVersion: plan.rules?.version ?? 1,
    body: { requestId: `copy-${runId}-rules`, expectedVersion: current?.version ?? 0, rules: wanted },
  });
  report.written.push("COMPANY_RULES");
}

async function copyPause(deps: CopyDeps, plan: Plan, report: CopyReport): Promise<void> {
  const current = await deps.records.readPause();
  const wanted = plan.pause === "absent" ? undefined : plan.pause.enabled;
  const stored = current === undefined ? undefined : current["enabled"];
  if ((wanted === undefined && (current === undefined || stored === true)) || wanted === stored) { report.unchanged.push("INSTALL#ROVARA_AI"); return; }
  if (current !== undefined && !copyOwned(current["updatedBy"])) { report.refused.push("INSTALL#ROVARA_AI was changed through Code's pause script"); return; }
  await deps.records.writePause({ enabled: wanted ?? true, by: COPY_BY });
  report.written.push("INSTALL#ROVARA_AI");
}

// ---- verify

/** `cloudPause`: Cloud's pause row read LIVE, right before the gateway deploy (a pause made in Cloud since the export would otherwise not be seen). */
type VerifyDeps = Pick<CopyDeps, "records" | "rules" | "issuer"> & { cloudPause?: () => Promise<Item | undefined> };

async function verifyLimits(deps: VerifyDeps, plan: Plan): Promise<string[]> {
  const problems: string[] = [];
  const stored = await deps.records.listLimits(deps.issuer, plan.company);
  const wanted = new Map(plan.limits.map((limit) => [limitSortKey(limit.target), limit.amountMicros] as const));
  const have = new Map(stored.map((read) => [limitKeyOf(read), read] as const));
  for (const read of stored) {
    if (read.state === "unreadable") problems.push(`${read.key} does not read`);
    else if (read.state === "live" && !wanted.has(limitKeyOf(read)) && copyOwned(read.row.updatedBy)) problems.push(`${limitKeyOf(read)} is a copied record the export does not have`);
  }
  for (const [key, amount] of wanted) {
    const read = have.get(key);
    if (read === undefined || read.state !== "live") problems.push(`${key} is missing`);
    else if (read.row.amountMicros !== amount) problems.push(`${key} differs`);
  }
  return problems;
}

async function verifyChoices(deps: VerifyDeps, plan: Plan): Promise<string[]> {
  const problems: string[] = [];
  const { company } = plan;
  const ai = aiView(await deps.records.getRecord(deps.issuer, company, GATEWAY_COMPANY_RECORDS.aiSource), company);
  const aiDiffers = plan.ai === undefined ? ai.state === "chosen" || ai.state === "unreadable" : ai.state !== "chosen" || ai.source !== plan.ai.source || JSON.stringify(ai.fallback ?? []) !== JSON.stringify(plan.ai.fallback);
  if (aiDiffers) problems.push("AI_SOURCE differs");
  const learning = learningView(await deps.records.getRecord(deps.issuer, company, GATEWAY_COMPANY_RECORDS.learningSwitch), company);
  if (learning.state === "unreadable" || learning.on !== plan.learningOn) problems.push("LEARNING_SWITCH differs");
  return problems;
}

async function verifyRulesAndPause(deps: VerifyDeps, plan: Plan): Promise<string[]> {
  const problems: string[] = [];
  const rules = await readCompanyRules(deps.rules.store, plan.company).catch(() => "unreadable" as const);
  if (rules === "unreadable" || JSON.stringify(rules?.rules ?? []) !== JSON.stringify(plan.rules?.rules ?? [])) problems.push("COMPANY_RULES differs");
  else if (plan.rules !== undefined && (rules?.version ?? 0) < plan.rules.version) problems.push("COMPANY_RULES starts below the version Cloud had");
  const pause = await deps.records.readPause();
  const paused = pause !== undefined && pause["enabled"] === false;
  const shouldBePaused = plan.pause !== "absent" && !plan.pause.enabled;
  if (paused !== shouldBePaused) problems.push("INSTALL#ROVARA_AI differs");
  if (deps.cloudPause !== undefined) {
    const live = await deps.cloudPause();
    if ((live !== undefined && live["enabled"] === false) !== paused) problems.push("Cloud's pause row (read now) differs from Code's");
  }
  return problems;
}

/** What differs between the plan and what Code now holds: keys and words only. Empty: PASS. */
export async function verifyCompany(deps: VerifyDeps, plan: Plan): Promise<string[]> {
  return [...await verifyLimits(deps, plan), ...await verifyChoices(deps, plan), ...await verifyRulesAndPause(deps, plan)];
}

// ---- the command line

export function loadExport(directory: string): { company: string; rows: Row[] } {
  const manifest = JSON.parse(readFileSync(resolve(directory, FILES.manifest), "utf8")) as { options?: { company?: string } };
  const company = manifest.options?.company;
  if (company === undefined || !COMPANY.test(company)) throw new Error(`${directory} names no company in its manifest`);
  return { company, rows: parseLines<Row>(readFileSync(resolve(directory, FILES.companies), "utf8")) };
}

function flags(argv: readonly string[]): { values: Record<string, string[]>; apply: boolean } {
  const values: Record<string, string[]> = {}; let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--apply") { apply = true; continue; }
    if (!flag.startsWith("--") || argv[index + 1] === undefined || argv[index + 1]!.startsWith("--")) throw new Error(`${flag} needs a value`);
    (values[flag] ??= []).push(argv[index + 1]!); index += 1;
  }
  return { values, apply };
}

export interface Targets { issuer: string; recordsTable: string; stateTable: string }
const outputsOf = (run: CliRunner, stack: string, profile: string, region: string): Record<string, string> => {
  const answer = run(["cloudformation", "describe-stacks", "--stack-name", stack, "--output", "json", "--region", region, "--profile", profile]) as { Stacks?: Array<{ Outputs?: Array<{ OutputKey?: string; OutputValue?: string }> }> };
  return Object.fromEntries((answer.Stacks?.[0]?.Outputs ?? []).flatMap((output) => (typeof output.OutputKey === "string" && typeof output.OutputValue === "string" ? [[output.OutputKey, output.OutputValue] as const] : [])));
};

/**
 * The install's issuer and the two table names, READ FROM THE DEPLOYED STACKS (the gateway stack's `Issuer` and `CompanyRecordsTableName`, the control plane's `StateTableName`), never typed. A value the operator also gives must equal
 * the stack's: an issuer one character off would write the records into a partition the gateway never reads, and a wrong State table would read as "no rules".
 */
export function resolveTargets(values: Record<string, string[]>, run: CliRunner): Targets {
  for (const flag of ["--profile", "--region", "--gateway-stack"]) if (values[flag]?.[0] === undefined) throw new Error(`${flag} is required`);
  const profile = values["--profile"]![0]!, region = values["--region"]![0]!;
  const gateway = outputsOf(run, values["--gateway-stack"]![0]!, profile, region);
  const control = outputsOf(run, values["--control-stack"]?.[0] ?? "AgentXControlPlane", profile, region);
  const found = { issuer: gateway["Issuer"], recordsTable: gateway["CompanyRecordsTableName"], stateTable: control["StateTableName"] };
  if (found.issuer === undefined || found.recordsTable === undefined || found.stateTable === undefined) throw new Error("the stacks do not name the issuer, the company records table and the State table (is the gateway released with the company records?)");
  for (const [flag, value] of [["--issuer", found.issuer], ["--records-table", found.recordsTable], ["--state-table", found.stateTable]] as const) {
    const given = values[flag]?.[0];
    if (given !== undefined && given !== value) throw new Error(`${flag} ${given} is not the stack's ${value}`);
  }
  return { issuer: found.issuer, recordsTable: found.recordsTable, stateTable: found.stateTable };
}

function connect(values: Record<string, string[]>, run: CliRunner = awsCli): { dynamo: Dynamo; records: CompanyRecords; stateStore: DynamoDocumentStore; issuer: string; profile: string; region: string } {
  const targets = resolveTargets(values, run);
  const profile = values["--profile"]![0]!, region = values["--region"]![0]!;
  const provider = fromIni({ profile });
  const dynamo = new Dynamo({ region, credentials: async () => { const c = await provider(); return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, ...(c.sessionToken === undefined ? {} : { sessionToken: c.sessionToken }) }; } });
  const stateStore = new DynamoDocumentStore({ client: new DynamoDBClient({ region, credentials: provider }), tableName: targets.stateTable });
  return { dynamo, records: new CompanyRecords(dynamo, targets.recordsTable), stateStore, issuer: targets.issuer, profile, region };
}

async function runPause(rest: readonly string[], out: (line: string) => void): Promise<number> {
  const [what, ...more] = rest;
  if (what !== "stop" && what !== "resume") throw new Error("pause takes stop or resume");
  const { records } = connect(flags(more).values);
  out(`install pause written, version ${String(await records.writePause({ enabled: what === "resume", by: "operator:pause" }))}`);
  return 0;
}

/** One company's turn of `copy --apply` or `verify`: whether it failed. */
async function runOne(command: "copy" | "verify", deps: CopyDeps & VerifyDeps, plan: Plan, runId: string, out: (line: string) => void): Promise<boolean> {
  if (command === "verify") {
    const problems = plan.refusals.length > 0 ? plan.refusals.map((why) => `not copied: ${why}`) : await verifyCompany(deps, plan);
    out(`${problems.length === 0 ? "PASS" : "FAIL"} ${plan.company}`);
    for (const problem of problems) out(`  ${problem}`);
    return problems.length > 0;
  }
  if (plan.refusals.length > 0) { out(`skipped ${plan.company}: not copied`); return false; }
  const report = await copyCompany(deps, plan, runId);
  out(`copied ${plan.company}: ${String(report.written.length)} written, ${String(report.unchanged.length)} unchanged, ${String(report.refused.length)} refused`);
  for (const line of report.refused) out(`  REFUSED ${line}`);
  return report.refused.length > 0;
}

/** Cloud's pause row read live (`--cloud-companies-table`): Cloud's table is read here for this one item only, and never written. */
function cloudPauseReader(values: Record<string, string[]>): (() => Promise<Item | undefined>) | undefined {
  const table = values["--cloud-companies-table"]?.[0];
  if (table === undefined) return undefined;
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: values["--region"]![0]!, credentials: fromIni({ profile: values["--profile"]![0]! }) }));
  return () => dynamoReader(client, table).get({ ...ROVARA_AI_SETTING });
}

/** The live stores and the audit sink of a run that writes or compares (the stacks name them; see `resolveTargets`). */
function liveDeps(values: Record<string, string[]>): CopyDeps & VerifyDeps {
  const { records, stateStore, issuer } = connect(values);
  const rules = { store: stateStore, audit: new DocumentAuditSink({ store: () => stateStore }) };
  const cloudPause = cloudPauseReader(values);
  return { records, rules, audit: rules.audit, issuer, now: Date.now, ...(cloudPause === undefined ? {} : { cloudPause }) };
}

async function runCopyOrVerify(command: "copy" | "verify", rest: readonly string[], out: (line: string) => void): Promise<number> {
  const { values, apply } = flags(rest);
  const exports = (values["--export"] ?? []).map(loadExport);
  if (exports.length === 0) throw new Error("--export <dir> is required");
  const plans = exports.map((one) => mapCompanyRows(one.rows, one.company));
  if (command === "copy") for (const plan of plans) for (const line of renderPlan(plan)) out(line);
  if (command === "copy" && !apply) { out("dry run: nothing written"); return 0; }
  if (apply && plans.some(sideLimitRisk) && values["--side-limit-reset-go"]?.[0] === undefined) { out("REFUSED: a side limit is below its default or zero; give --side-limit-reset-go <ref> once the owner has seen the list above"); return 2; }
  const deps = liveDeps(values);
  const runId = createHash("sha256").update(String(Date.now())).digest("hex").slice(0, 12);
  let failed = false;
  for (const plan of plans) failed = await runOne(command, deps, plan, runId, out) || failed;
  return failed ? 1 : 0;
}

export async function main(argv: readonly string[], out: (line: string) => void = console.log): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === "pause") return await runPause(rest, out);
    if (command !== "copy" && command !== "verify") throw new Error("usage: company-move.ts copy|verify|pause ...");
    return await runCopyOrVerify(command, rest, out);
  } catch (error) {
    out(`error: ${error instanceof Error ? error.message : "failed"}`);
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
