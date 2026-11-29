// MEASURE-READ: a read-only baseline of how long a task takes to start on a Rovara installation, how big its images are, what its machines cost and which egress setting it runs with. It changes nothing and reads no secret.
//
//   npx tsx scripts/measure/beta-baseline.ts --env <name> --region <region> --profile <aws profile> --account <12 digits> --out <path outside every git work tree>
//     [--beta-account <12 digits> | ROVARA_BETA_ACCOUNT] [--since-days 14] [--only operations,images,prices,settings,boot] [--repo <ecr name>] [--refuse-account <12 digits>] [--force]
//   add --legacy instead of --env for the one-installation stack names (AgentXControlPlane and so on).
//
// Account guard: `--profile` and `--account` are required. The first call is `sts get-caller-identity`; the run stops (exit 2, no other call) unless the account equals `--account`. The inherited AWS credential
// variables are removed from the CLI's environment, so only the named profile applies. `operations` and `boot` read the installation's own rows and logs: they run only when `--beta-account` (or
// ROVARA_BETA_ACCOUNT) equals `--account`. A production run passes its own `--account` and no beta account, so it can never read rows or logs. Only the last four digits of the account are ever printed or written.
// Writes `<out>.json` and `<out>.md` (mode 0600; an existing file is replaced only with --force) and prints the markdown. Exit 0: every section was read; 1: a section could not be read (the others are
// still written); 2: bad arguments or the account check failed. A failed call is reported as its verb and exit code only; the CLI's own text is never kept.
//
// What it reads, and only this (BASELINE_READ_VERBS; the reader refuses any other verb before it reaches the CLI):
//   operations  the State table's OPERATION rows of the last N days (one filtered, paged Scan; only the id, kind, workflow mode, status and four timestamps are kept) -> created -> delivered -> ended per kind
//   images      ECR image sizes of the worker and executor repositories the runtime stack points at
//   prices      the live on-demand hourly price of the standard size (2/8) and the 4/16 and 8/32 sizes, next to the pinned price table
//   settings    named stack parameters and outputs, and the egress variable of the control-plane Lambdas (no other value is copied)
//   boot        the worker log group's boot lines (Logs Insights), paired per log stream
// Not read here (it needs a launch; scripts/measure/beta-launch.ts does that): pull time of an x86 image and memory under load. Saved-environment size and spot prices are measured by neither.
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EnvironmentNameSchema, STACK_PARTS, environmentStackName } from "../../packages/contracts/src/environments.js";
import { SAVED_ENVIRONMENTS_PARAMETER } from "../../packages/contracts/src/broker-environment.js";
import { MACHINE_LAUNCH_TYPES } from "../../packages/contracts/src/machine-size-launch.js";
import { MACHINE_DEFAULT_ROW } from "../../packages/contracts/src/machine-pick.js";
import { MACHINE_HOURLY_USD } from "../../packages/contracts/src/machine-size-price.js";
import { WORKER_SANDBOX_EGRESS_PARAMETER, WORKER_SANDBOX_EGRESS_SETTING_VARIABLE } from "../../packages/contracts/src/worker-sandbox-egress.js";

// ---------------------------------------------------------------------------------------------
// The read-only reader
// ---------------------------------------------------------------------------------------------

export interface AwsRunner {
  /** One AWS CLI call: `args` are the service, the operation and its flags. Resolves to the parsed JSON output. */
  aws(args: readonly string[]): Promise<unknown>;
}

/** The only calls this script makes, as `<service> <operation>`. Every one reads: no secret, no KMS, no invoke, no item read by key, no write. */
export const BASELINE_READ_VERBS: ReadonlySet<string> = new Set([
  "sts get-caller-identity",
  "cloudformation describe-stacks", "cloudformation list-stack-resources",
  "lambda get-function-configuration",
  "dynamodb scan",
  "ecr describe-images",
  "pricing get-products",
  "logs start-query", "logs get-query-results",
]);

/** The reader every section goes through: it refuses any verb outside BASELINE_READ_VERBS, so a later edit cannot add a write or a secret read by accident. */
export function readOnlyAws(inner: AwsRunner): AwsRunner {
  return {
    aws(args) {
      const verb = `${args[0] ?? ""} ${args[1] ?? ""}`;
      if (!BASELINE_READ_VERBS.has(verb)) return Promise.reject(new Error(`beta-baseline is read-only and "aws ${verb.trim()}" is not a read it runs`));
      return inner.aws(args);
    },
  };
}

/** A failed CLI call: the verb and the exit code only. The CLI's own text (it can hold account ids and ARNs) is never kept. */
export class AwsCallError extends Error {
  constructor(readonly verb: string, readonly exitCode: number | undefined) {
    super(`aws ${verb} failed`);
  }
}

/** The credential variables a run must not inherit: only the named `--profile` may apply. */
export const SCRUBBED_ENVIRONMENT: readonly string[] = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_DEFAULT_PROFILE"];

type Exec = (file: string, args: string[], options: { maxBuffer: number; env: NodeJS.ProcessEnv }, callback: (error: Error | null, stdout: string, stderr: string) => void) => unknown;

/** The real runner: the AWS CLI with the named profile, the pager off and no inherited credential variables. `exec` is injectable for tests. */
export function cliRunner(profile: string, exec: Exec = (file, args, options, callback) => execFile(file, args, options, callback)): AwsRunner {
  const env: NodeJS.ProcessEnv = { ...process.env, AWS_PAGER: "" };
  for (const name of SCRUBBED_ENVIRONMENT) delete env[name];
  return {
    aws(args) {
      const verb = `${args[0] ?? ""} ${args[1] ?? ""}`.trim();
      const full = [...args, "--output", "json", "--profile", profile];
      return new Promise((resolvePromise, reject) => {
        exec("aws", full, { maxBuffer: 256 * 1024 * 1024, env }, (error, stdout) => {
          if (error) {
            const code = (error as { code?: unknown }).code;
            reject(new AwsCallError(verb, typeof code === "number" ? code : undefined));
            return;
          }
          try { resolvePromise(stdout.trim() === "" ? {} : JSON.parse(stdout)); } catch { reject(new AwsCallError(verb, undefined)); }
        });
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Pure aggregation
// ---------------------------------------------------------------------------------------------

export interface Summary { count: number; min: number | null; p50: number | null; p90: number | null; p95: number | null; max: number | null; mean: number | null }

/** The nearest-rank percentile (`p` from 0 to 100) of unsorted values; undefined for no values. */
export function percentile(values: readonly number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

export function summarize(values: readonly number[]): Summary {
  if (values.length === 0) return { count: 0, min: null, p50: null, p90: null, p95: null, max: null, mean: null };
  const at = (p: number): number => percentile(values, p) ?? 0;
  return { count: values.length, min: at(0), p50: at(50), p90: at(90), p95: at(95), max: at(100), mean: values.reduce((a, b) => a + b, 0) / values.length };
}

export interface OperationFact { id: string; kind: string; status: string; workflowMode?: string | undefined; machineId?: string | undefined; createdAt?: string | undefined; deliveredAt?: string | undefined; updatedAt?: string | undefined }

type DynamoValue = { S?: string; N?: string } | undefined;
const text = (value: DynamoValue): string | undefined => (typeof value?.S === "string" && value.S !== "" ? value.S : undefined);

/** The facts of one OPERATION row in DynamoDB's JSON form. Nothing else of the row is kept (no request, result, error text or hash). Undefined for any other row. */
export function parseOperationItem(item: Record<string, DynamoValue>): OperationFact | undefined {
  if (text(item["entityType"]) !== "OPERATION") return undefined;
  const id = text(item["id"]);
  const kind = text(item["kind"]);
  if (id === undefined || kind === undefined) return undefined;
  const fact: OperationFact = { id, kind, status: text(item["status"]) ?? "UNKNOWN" };
  for (const field of ["workflowMode", "machineId", "createdAt", "deliveredAt", "updatedAt"] as const) {
    const value = text(item[field]);
    if (value !== undefined) fact[field] = value;
  }
  return fact;
}

const TERMINAL: ReadonlySet<string> = new Set(["SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"]);

export interface KindTimings {
  key: string;
  rows: number;
  /** Seconds from the request being accepted to a machine being handed the work. */
  createdToDelivered: Summary;
  /** Seconds from the hand-over to the end, for delivered rows only. A redelivery overwrites the hand-over time, so wait includes redeliveries and run includes machine boot and prepare. */
  deliveredToEnded: Summary;
  createdToEnded: Summary;
  neverDelivered: number;
  notEnded: number;
  statusCounts: Record<string, number>;
}

const parsed = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
};

type Reject = "created-at-missing" | "timestamp-invalid" | "out-of-order" | "ended-at-missing";

interface RowTimes { wait?: number; run?: number; total?: number; neverDelivered: boolean; notEnded: boolean }

/** The three timestamps of a row as milliseconds, or the reason they cannot be trusted. */
function checkedStamps(row: OperationFact): { created: number; delivered: number | undefined; updated: number | undefined } | Reject {
  if (row.createdAt === undefined) return "created-at-missing";
  const created = parsed(row.createdAt);
  const delivered = parsed(row.deliveredAt);
  const updated = parsed(row.updatedAt);
  if (created === undefined) return "timestamp-invalid";
  if (row.deliveredAt !== undefined && delivered === undefined) return "timestamp-invalid";
  if (row.updatedAt !== undefined && updated === undefined) return "timestamp-invalid";
  return { created, delivered, updated };
}

function rowTimes(row: OperationFact): RowTimes | Reject {
  const stamps = checkedStamps(row);
  if (typeof stamps === "string") return stamps;
  const { created, delivered, updated } = stamps;
  if (delivered !== undefined && delivered < created) return "out-of-order";
  const times: RowTimes = { neverDelivered: delivered === undefined, notEnded: !TERMINAL.has(row.status) };
  if (delivered !== undefined) times.wait = (delivered - created) / 1000;
  if (times.notEnded) return times;
  if (updated === undefined) return "ended-at-missing";
  if (updated < (delivered ?? created)) return "out-of-order";
  if (delivered !== undefined) times.run = (updated - delivered) / 1000;
  times.total = (updated - created) / 1000;
  return times;
}

interface KindAccumulator { rows: number; wait: number[]; run: number[]; total: number[]; never: number; notEnded: number; statuses: Record<string, number> }

const groupKey = (row: OperationFact): string => (row.kind === "task" && row.workflowMode !== undefined ? `task/${row.workflowMode}` : row.kind);

function addRow(group: KindAccumulator, status: string, times: RowTimes): void {
  group.rows += 1;
  for (const [list, value] of [[group.wait, times.wait], [group.run, times.run], [group.total, times.total]] as const) if (value !== undefined) list.push(value);
  group.never += times.neverDelivered ? 1 : 0;
  group.notEnded += times.notEnded ? 1 : 0;
  group.statuses[status] = (group.statuses[status] ?? 0) + 1;
}

const kindTimings = (key: string, g: KindAccumulator): KindTimings => ({
  key, rows: g.rows, createdToDelivered: summarize(g.wait), deliveredToEnded: summarize(g.run), createdToEnded: summarize(g.total), neverDelivered: g.never, notEnded: g.notEnded, statusCounts: g.statuses,
});

/** Groups operations by kind (a task also by its workflow mode) and summarizes the waits and run times. A row whose times cannot be trusted is counted in `rejected`, never guessed at. */
export function timingsByKind(rows: readonly OperationFact[]): { groups: KindTimings[]; rejected: Partial<Record<Reject, number>> } {
  const rejected: Partial<Record<Reject, number>> = {};
  const acc = new Map<string, KindAccumulator>();
  for (const row of rows) {
    const times = rowTimes(row);
    if (typeof times === "string") { rejected[times] = (rejected[times] ?? 0) + 1; continue; }
    const key = groupKey(row);
    const group = acc.get(key) ?? { rows: 0, wait: [], run: [], total: [], never: 0, notEnded: 0, statuses: {} };
    addRow(group, row.status, times);
    acc.set(key, group);
  }
  return { groups: [...acc.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, g]) => kindTimings(key, g)), rejected };
}

export interface ImageSummary { repository: string; images: number; latest: { digest: string; sizeMiB: number; pushedAt: string | null; tags: string[] } | null; largestMiB: number | null }

const MIB = 1024 * 1024;
const roundTo = (value: number, places: number): number => Math.round(value * 10 ** places) / 10 ** places;

function pushedAtMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value * 1000;
  return typeof value === "string" ? parsed(value) : undefined;
}

/** `ecr describe-images` for one repository: how many images, the newest one (digest cut to 12 hex characters) and the largest size. */
export function imageSummary(repository: string, output: unknown): ImageSummary {
  const details = ((output as { imageDetails?: unknown } | null)?.imageDetails ?? []) as Array<Record<string, unknown>>;
  const sized = details.filter((d) => typeof d["imageSizeInBytes"] === "number");
  if (sized.length === 0) return { repository, images: details.length, latest: null, largestMiB: null };
  const newest = [...sized].sort((a, b) => (pushedAtMs(b["imagePushedAt"]) ?? 0) - (pushedAtMs(a["imagePushedAt"]) ?? 0))[0]!;
  const pushed = pushedAtMs(newest["imagePushedAt"]);
  const digest = typeof newest["imageDigest"] === "string" ? newest["imageDigest"] : "";
  const tags = Array.isArray(newest["imageTags"]) ? newest["imageTags"].filter((t): t is string => typeof t === "string") : [];
  return {
    repository, images: details.length,
    latest: { digest: digest.startsWith("sha256:") ? digest.slice(0, 19) : digest.slice(0, 12), sizeMiB: roundTo((newest["imageSizeInBytes"] as number) / MIB, 1), pushedAt: pushed === undefined ? null : new Date(pushed).toISOString(), tags },
    largestMiB: roundTo(Math.max(...sized.map((d) => d["imageSizeInBytes"] as number)) / MIB, 1),
  };
}

type PriceTerm = { priceDimensions?: Record<string, { unit?: unknown; pricePerUnit?: { USD?: unknown } }> };

/** The hourly USD prices in one price list entry (a JSON text); an entry that is not JSON has none. */
function hourlyPricesOf(entry: string): number[] {
  let product: { terms?: { OnDemand?: Record<string, PriceTerm> } } | null;
  try { product = JSON.parse(entry) as typeof product; } catch { return []; }
  const dimensions = Object.values(product?.terms?.OnDemand ?? {}).flatMap((term) => Object.values(term.priceDimensions ?? {}));
  return dimensions.flatMap((d) => { const usd = Number(d.pricePerUnit?.USD); return d.unit === "Hrs" && Number.isFinite(usd) && usd > 0 ? [usd] : []; });
}

/** The hourly on-demand USD price in a `pricing get-products` list; an empty, conflicting or non-hourly list is an error, never a choice. */
export function parsePriceList(priceList: readonly string[]): { usdPerHour: number } | { error: "no-price" | "conflicting-prices" } {
  const prices = new Set(priceList.flatMap(hourlyPricesOf));
  if (prices.size === 0) return { error: "no-price" };
  if (prices.size > 1) return { error: "conflicting-prices" };
  return { usdPerHour: [...prices][0]! };
}

export interface PriceRow { instanceType: string; liveUsdPerHour: number | null; pinnedUsdPerHour: number | null; timesStandard: number | null; drifted: boolean | null }

/** The standard size every other is compared with: the picker's default row. */
export const STANDARD_INSTANCE_TYPE = MACHINE_LAUNCH_TYPES[MACHINE_DEFAULT_ROW]!.instanceType;
const DRIFT_FRACTION = 0.01;

/** Each size's live price next to the pinned table's, and how many times the standard size's live price it is. `drifted`: the pinned price is more than 1 percent off the live one. */
export function priceComparison(live: Readonly<Record<string, number | undefined>>): PriceRow[] {
  const standard = live[STANDARD_INSTANCE_TYPE];
  return Object.entries(live).map(([instanceType, price]) => {
    const pinned = MACHINE_HOURLY_USD[instanceType] ?? null;
    return {
      instanceType, liveUsdPerHour: price ?? null, pinnedUsdPerHour: pinned,
      timesStandard: price !== undefined && standard !== undefined ? price / standard : null,
      drifted: price !== undefined && pinned !== null ? Math.abs(price - pinned) / pinned > DRIFT_FRACTION : null,
    };
  });
}

/** The stack parameters and outputs whose values this report copies (everything else in a stack is ignored). */
export const WATCHED_STACK_NAMES: readonly string[] = [SAVED_ENVIRONMENTS_PARAMETER, WORKER_SANDBOX_EGRESS_PARAMETER, "DnsFirewallMode", "ProjectAllowListId", "EgressAllowDomains", "WorkerImageUri", "ExecutorImageUri"];
/** The Lambda variables this report copies. */
export const WATCHED_LAMBDA_VARIABLES: readonly string[] = [WORKER_SANDBOX_EGRESS_SETTING_VARIABLE];

export interface StackFacts { StackName?: string; Parameters?: Array<{ ParameterKey?: string; ParameterValue?: string }>; Outputs?: Array<{ OutputKey?: string; OutputValue?: string }> }
export interface StackSetting { stack: string; kind: "parameter" | "output"; name: string; value: string }
export interface LambdaSetting { function: string; name: string; value: string }

const IMAGE_URI_NAMES: ReadonlySet<string> = new Set(["WorkerImageUri", "ExecutorImageUri"]);

/** An image URI without its registry host: `<repository>@sha256:<12 hex>`. The host holds the account id, which a report does not need. */
function imageUriWords(uri: string): string {
  const slash = uri.indexOf("/");
  const at = uri.indexOf("@");
  if (slash < 0 || at < slash) return uri;
  const digest = uri.slice(at + 1);
  return `${uri.slice(slash + 1, at)}@${digest.startsWith("sha256:") ? digest.slice(0, 19) : digest.slice(0, 12)}`;
}

/** The value a report shows: an image URI without its registry host, and the extra allowed domains as a count only (they can name an installation's own services). */
function shownValue(key: string, value: string): string {
  if (IMAGE_URI_NAMES.has(key)) return imageUriWords(value);
  if (key === "EgressAllowDomains") return `${String(value.split(",").filter((d) => d.trim() !== "").length)} domains (not listed)`;
  return value;
}

function watched(stack: string, kind: StackSetting["kind"], key: string | undefined, value: string | undefined): StackSetting[] {
  if (key === undefined || value === undefined || !WATCHED_STACK_NAMES.includes(key)) return [];
  return [{ stack, kind, name: key, value: shownValue(key, value) }];
}

export function settingsFromStacks(stacks: readonly StackFacts[]): StackSetting[] {
  return stacks.flatMap((stack) => {
    const name = stack.StackName ?? "";
    return [
      ...(stack.Parameters ?? []).flatMap((p) => watched(name, "parameter", p.ParameterKey, p.ParameterValue)),
      ...(stack.Outputs ?? []).flatMap((o) => watched(name, "output", o.OutputKey, o.OutputValue)),
    ];
  });
}

/** The client-side projection of a function's configuration to the watched variables, so no other value reaches memory or a log. */
export const LAMBDA_QUERY = `{Environment: {Variables: Environment.Variables.{${WATCHED_LAMBDA_VARIABLES.map((v) => `${v}: ${v}`).join(", ")}}}}`;

export function settingsFromLambda(functionName: string, configuration: unknown): LambdaSetting[] {
  const variables = (configuration as { Environment?: { Variables?: Record<string, unknown> } } | null)?.Environment?.Variables ?? {};
  return WATCHED_LAMBDA_VARIABLES.flatMap((name) => (typeof variables[name] === "string" ? [{ function: functionName, name, value: variables[name] }] : []));
}

export interface BootEvent { stream: string; timestampMs: number; message: string }
export interface BootTimings { paired: Summary; bootingLines: number; startedLines: number; failedLines: number; unpaired: number }

const BOOTING = "agentx-boot: booting workspace";
const STARTED = "agentx-boot: worker started";
const BOOT_FAILED = "agentx-boot: FAILED";

interface StreamBoot { durations: number[]; bootingLines: number; startedLines: number; failedLines: number }

/** One log stream's boot lines in time order: each `started` line closes the earliest open `booting` line before it. */
function streamBoot(list: readonly BootEvent[]): StreamBoot {
  const result: StreamBoot = { durations: [], bootingLines: 0, startedLines: 0, failedLines: 0 };
  let pending: number | undefined;
  for (const e of [...list].sort((a, b) => a.timestampMs - b.timestampMs)) {
    if (e.message.includes(BOOTING)) { result.bootingLines += 1; pending ??= e.timestampMs; }
    else if (e.message.includes(STARTED)) {
      result.startedLines += 1;
      if (pending !== undefined) { result.durations.push((e.timestampMs - pending) / 1000); pending = undefined; }
    } else if (e.message.includes(BOOT_FAILED)) result.failedLines += 1;
  }
  return result;
}

/** Seconds from `booting workspace` to `worker started` in the same log stream. A stream with a booting line and no later started line is `unpaired`. */
export function bootTimings(events: readonly BootEvent[]): BootTimings {
  const byStream = new Map<string, BootEvent[]>();
  for (const e of events) byStream.set(e.stream, [...(byStream.get(e.stream) ?? []), e]);
  const streams = [...byStream.values()].map(streamBoot);
  const sum = (pick: (s: StreamBoot) => number): number => streams.reduce((n, s) => n + pick(s), 0);
  return {
    paired: summarize(streams.flatMap((s) => s.durations)),
    bootingLines: sum((s) => s.bootingLines), startedLines: sum((s) => s.startedLines), failedLines: sum((s) => s.failedLines),
    unpaired: streams.filter((s) => s.bootingLines > 0 && s.durations.length === 0).length,
  };
}

// ---------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------

export const SECTIONS = ["operations", "images", "prices", "settings", "boot"] as const;
export type SectionName = (typeof SECTIONS)[number];

export interface OperationsSection { windowDays: number; scannedItems: number; truncated: boolean; groups: KindTimings[]; rejected: Partial<Record<Reject, number>> }
export interface SettingsSection { stacks: Array<{ name: string; read: boolean }>; stackValues: StackSetting[]; lambdasChecked: number; lambdasUnreadable: number; lambdaValues: LambdaSetting[]; variablesSetNowhere: string[] }
export interface BootSection extends BootTimings { windowDays: number; eventsReturned: number; cut: boolean }
export interface BaselineSections { operations: OperationsSection; images: ImageSummary[]; prices: PriceRow[]; settings: SettingsSection; boot: BootSection }
export type SectionFailure = { code: "aws-failed"; verb: string; exitCode?: number } | { code: "not-available"; reason: string };

export interface Baseline { generatedAt: string; env: string; region: string; accountEnding?: string; notes?: string[]; sections: Partial<BaselineSections>; failures: Partial<Record<SectionName, SectionFailure>> }

export function buildBaseline(input: { env: string; region: string; accountEnding?: string; notes?: string[]; now: Date; sections: Partial<BaselineSections>; failures: Partial<Record<SectionName, SectionFailure>> }): Baseline {
  return { generatedAt: input.now.toISOString(), env: input.env, region: input.region, ...(input.accountEnding === undefined ? {} : { accountEnding: input.accountEnding }), ...(input.notes === undefined || input.notes.length === 0 ? {} : { notes: input.notes }), sections: input.sections, failures: input.failures };
}

const cell = (value: number | null, places = 1): string => (value === null ? "-" : String(roundTo(value, places)));
const escapeCell = (value: string): string => value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
const table = (header: string[], rows: string[][]): string[] => [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(escapeCell).join(" | ")} |`)];

function operationsMarkdown(section: OperationsSection): string[] {
  const out: string[] = [];
    out.push(`## Start and run times, last ${String(section.windowDays)} days`, "", `Operation rows read: ${String(section.scannedItems)} items scanned${section.truncated ? " (stopped at the page limit; the window is not complete)" : ""}. Seconds. "wait" is created to handed to a machine; a redelivery overwrites the hand-over time, so wait includes redeliveries. "run" is handed over to ended, for delivered rows only, and includes machine boot and prepare; it is not pure agent time. The end time is the row's last update, so a task closed by recovery counts as ended at that time.`, "");
    out.push(...table(["kind", "rows", "wait p50", "wait p90", "wait p95", "run p50", "run p90", "total p50", "total p90", "never delivered", "not ended"], section.groups.map((g) => [g.key, String(g.rows), cell(g.createdToDelivered.p50), cell(g.createdToDelivered.p90), cell(g.createdToDelivered.p95), cell(g.deliveredToEnded.p50), cell(g.deliveredToEnded.p90), cell(g.createdToEnded.p50), cell(g.createdToEnded.p90), String(g.neverDelivered), String(g.notEnded)])), "");
    const rejected = Object.entries(section.rejected);
    if (rejected.length > 0) out.push(`Rows left out because their times cannot be trusted: ${rejected.map(([why, n]) => `${why}: ${String(n)}`).join(", ")}.`, "");
  
  return out;
}

function imagesMarkdown(section: ImageSummary[]): string[] {
  const out: string[] = [];
    out.push("## Image sizes", "", ...table(["repository", "images", "newest MiB", "newest pushed", "newest digest", "largest MiB"], section.map((i) => [i.repository, String(i.images), cell(i.latest?.sizeMiB ?? null), i.latest?.pushedAt ?? "-", i.latest?.digest ?? "-", cell(i.largestMiB)])), "");
  
  return out;
}

function pricesMarkdown(section: PriceRow[]): string[] {
  const out: string[] = [];
    out.push("## Machine section (USD per hour, on demand, Linux)", "", ...table(["instance type", "live", "pinned table", `times ${STANDARD_INSTANCE_TYPE}`, "pinned drifted"], section.map((p) => [`${p.instanceType}`, cell(p.liveUsdPerHour, 4), cell(p.pinnedUsdPerHour, 4), cell(p.timesStandard, 2), p.drifted === null ? "-" : p.drifted ? "YES" : "no"])), "");
  
  return out;
}

function settingsMarkdown(section: SettingsSection): string[] {
  const out: string[] = [];
    out.push("## Current section", "", `Stacks read: ${section.stacks.map((s) => `${s.name}${s.read ? "" : " (not read)"}`).join(", ")}. Lambdas checked: ${String(section.lambdasChecked)}, unreadable: ${String(section.lambdasUnreadable)}.`, "");
    out.push(...table(["where", "kind", "name", "value"], section.stackValues.map((s) => [s.stack, s.kind, s.name, s.value])), "");
    out.push(...table(["function", "variable", "value"], section.lambdaValues.map((l) => [l.function, l.name, l.value])), "");
    if (section.variablesSetNowhere.length > 0) out.push(`Not set on any checked Lambda (so the code default applies): ${section.variablesSetNowhere.join(", ")}.`, "");
  
  return out;
}

function bootMarkdown(section: BootSection): string[] {
  const out: string[] = [];
    out.push(`## Worker section, last ${String(section.windowDays)} days`, "", `Boot lines: ${String(section.bootingLines)} booting, ${String(section.startedLines)} started, ${String(section.failedLines)} failed; ${String(section.unpaired)} streams never reached "started". Seconds from booting to started over ${String(section.paired.count)} paired streams: p50 ${cell(section.paired.p50)}, p90 ${cell(section.paired.p90)}, max ${cell(section.paired.max)}.`, "");
    if (section.cut) out.push(`The query returned its ${String(section.eventsReturned)}-line limit, so the oldest section lines in the window are missing; the counts and times are incomplete.`, "");
    if (section.bootingLines === 0) out.push("No section lines were found in this log group, so no section time is reported (the section script's own output may not reach it).", "");
  
  return out;
}

function failuresMarkdown(failures: Baseline["failures"]): string[] {
  const failed = Object.entries(failures) as Array<[SectionName, SectionFailure]>;
  if (failed.length === 0) return [];
  return ["## Sections not read", "", ...failed.map(([name, f]) => (f.code === "aws-failed" ? `- ${name}: not read (aws ${f.verb} failed${f.exitCode === undefined ? "" : `, exit ${String(f.exitCode)}`})` : `- ${name}: not read (${f.reason})`)), ""];
}

export function renderMarkdown(baseline: Baseline): string {
  const out: string[] = [`# Beta baseline: ${baseline.env}`, "", `Region ${baseline.region}${baseline.accountEnding === undefined ? "" : `, ${baseline.accountEnding}`}, read at ${baseline.generatedAt}. Read-only: nothing was started, changed or invoked. An idle installation understates real queueing.`, ""];
  const { operations, images, prices, settings, boot } = baseline.sections;
  if (operations) out.push(...operationsMarkdown(operations));
  if (images) out.push(...imagesMarkdown(images));
  if (prices) out.push(...pricesMarkdown(prices));
  if (settings) out.push(...settingsMarkdown(settings));
  if (boot) out.push(...bootMarkdown(boot));
  out.push(...failuresMarkdown(baseline.failures));
  if (baseline.notes !== undefined) out.push("## Left out of this run", "", ...baseline.notes.map((n) => `- ${n}`), "");
  out.push("## Not measured here", "", "Pull time of an x86 image and memory under load need a launch: scripts/measure/beta-launch.ts measures them on beta. Saved-environment size and spot prices are not measured by either script.", "");
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

export interface Args {
  env: string | undefined; legacy: boolean; region: string; profile: string; out: string; sinceDays: number; only: SectionName[]; repos: string[]; maxPages: number; force: boolean;
  /** The account this run expects the profile to resolve to (checked by `sts get-caller-identity` before any other call). */
  account: string;
  /** Sections left out because this run has no `--beta-account` for its account. */
  dropped: SectionName[];
  refuseAccounts: string[];
}

/** The value after `name`, or undefined when the flag is absent. A flag with no value, or whose next token is another flag, is an error. */
export const flagValue = (argv: readonly string[], name: string): string | undefined => {
  const at = argv.indexOf(name);
  if (at < 0) return undefined;
  const value = argv[at + 1];
  if (value === undefined || value === "" || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
};

export const flagValues = (argv: readonly string[], name: string): string[] => argv.flatMap((a, i) => {
  if (a !== name) return [];
  const value = argv[i + 1];
  if (value === undefined || value === "" || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return [value];
});

export function requiredFlag(argv: readonly string[], name: string, shape: string): string {
  const value = flagValue(argv, name);
  if (value === undefined) throw new Error(`${name} ${shape} is required`);
  return value;
}

const ACCOUNT_PATTERN = /^\d{12}$/;
/** An account id given on the command line. The id is never echoed in a message. */
export function accountValue(value: string, flag: string): string {
  if (!ACCOUNT_PATTERN.test(value)) throw new Error(`${flag} must be a 12-digit account id`);
  return value;
}

export function environmentArg(argv: readonly string[], legacy: boolean): string | undefined {
  if (legacy) return flagValue(argv, "--env");
  const env = requiredFlag(argv, "--env", "<name> (or --legacy for the one-installation naming)");
  if (!EnvironmentNameSchema.safeParse(env).success) throw new Error(`invalid environment name ${JSON.stringify(env)}`);
  return env;
}

/** The real path of the nearest existing ancestor of `path`, with the missing tail appended. */
function realPathOfPlanned(path: string): string {
  let existing = resolve(path);
  const tail: string[] = [];
  while (!existsSync(existing) && dirname(existing) !== existing) { tail.unshift(basename(existing)); existing = dirname(existing); }
  return join(realpathSync(existing), ...tail);
}

/** Whether `dir` is inside any git work tree (this checkout, another checkout, a worktree). */
export function insideGitWorkTree(dir: string): boolean {
  try { execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { stdio: "ignore" }); return true; } catch { return false; }
}

/** `--out` must resolve (through symlinks, ignoring case) to somewhere outside the repository and outside every git work tree. */
export function outsideRepo(out: string, repoRoot: string): string {
  const planned = realPathOfPlanned(out);
  const lower = (path: string): string => path.toLowerCase();
  for (const root of [resolve(repoRoot), existsSync(repoRoot) ? realpathSync(repoRoot) : resolve(repoRoot)]) {
    if (lower(planned) === lower(root) || lower(planned).startsWith(lower(root + sep))) throw new Error("--out must be outside the repository");
  }
  let dir = dirname(planned);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  if (insideGitWorkTree(dir)) throw new Error("--out must be outside every git work tree (the report names stacks and functions)");
  return out;
}

function sinceDaysArg(argv: readonly string[]): number {
  const text = flagValue(argv, "--since-days");
  const days = text === undefined ? 14 : Number(text);
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error("--since-days must be a whole number from 1 to 30");
  return days;
}

const isSection = (value: string): value is SectionName => (SECTIONS as readonly string[]).includes(value);
const isCustomerData = (name: SectionName): boolean => name === "operations" || name === "boot";

/**
 * The sections to read. `operations` and `boot` read the installation's own rows and logs, and the one-installation names are shared by every installation, so they run only on the account named
 * by `--beta-account` (or ROVARA_BETA_ACCOUNT) when that is the account this run expects. Asked for by name without it: an error. Not asked for (no `--only`): left out, and the report says so.
 */
function sectionsArg(argv: readonly string[], allowCustomerData: boolean): { only: SectionName[]; dropped: SectionName[] } {
  const text = flagValue(argv, "--only");
  if (text === undefined) {
    const all = [...SECTIONS];
    return allowCustomerData ? { only: all, dropped: [] } : { only: all.filter((n) => !isCustomerData(n)), dropped: all.filter(isCustomerData) };
  }
  const only = text.split(",").map((s) => s.trim()).filter((s) => s !== "").map((name): SectionName => {
    if (!isSection(name)) throw new Error(`unknown section ${JSON.stringify(name)}; the sections are ${SECTIONS.join(", ")}`);
    return name;
  });
  const customerData = only.filter(isCustomerData);
  if (!allowCustomerData && customerData.length > 0) throw new Error(`${customerData.join(" and ")} read the installation's own rows and logs and run only on the account named by --beta-account (or ROVARA_BETA_ACCOUNT) when it is the same as --account`);
  return { only, dropped: [] };
}

export function parseArgs(argv: readonly string[], repoRoot: string, environment: Readonly<Record<string, string | undefined>> = {}): Args {
  const legacy = argv.includes("--legacy");
  const env = environmentArg(argv, legacy);
  const region = requiredFlag(argv, "--region", "<region>");
  const profile = requiredFlag(argv, "--profile", "<aws profile>");
  const account = accountValue(requiredFlag(argv, "--account", "<12-digit account id the profile must resolve to>"), "--account");
  const betaText = flagValue(argv, "--beta-account") ?? environment["ROVARA_BETA_ACCOUNT"];
  const betaAccount = betaText === undefined || betaText === "" ? undefined : accountValue(betaText, "--beta-account");
  const refuseAccounts = flagValues(argv, "--refuse-account").map((a) => accountValue(a, "--refuse-account"));
  if (refuseAccounts.includes(account)) throw new Error("--account is on the --refuse-account list");
  if (betaAccount !== undefined && refuseAccounts.includes(betaAccount)) throw new Error("--beta-account is on the --refuse-account list");
  const out = outsideRepo(requiredFlag(argv, "--out", "<path without extension>"), repoRoot);
  const { only, dropped } = sectionsArg(argv, betaAccount !== undefined && betaAccount === account);
  return { env, legacy, region, profile, account, out, sinceDays: sinceDaysArg(argv), only, dropped, repos: flagValues(argv, "--repo"), refuseAccounts, maxPages: 200, force: argv.includes("--force") };
}

// ---------------------------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------------------------

export const LEGACY_STACKS: readonly string[] = ["AgentXControlPlane", "AgentXProductionFoundation", "AgentXProductionRuntime"];
const PRICE_LOCATIONS: Readonly<Record<string, string>> = { "us-east-1": "US East (N. Virginia)", "us-west-2": "US West (Oregon)" };
/** The sizes compared: the standard 2/8 (the launch template size), the 4/16 a measured project moves up to and the 8/32 the picker may grow to. */
const PRICED_ROWS: readonly string[] = ["x86_64-2-8", "x86_64-4-16", "x86_64-8-32"];

export interface Context {
  reader: AwsRunner;
  region: string;
  /** Environment name, or undefined for the one-installation naming. */
  env: string | undefined;
  sinceDays: number;
  maxPages: number;
  extraRepos: readonly string[];
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  stackFacts?: Promise<{ stacks: Array<{ name: string; facts: StackFacts | undefined }> }>;
}

const stackNames = (ctx: Context): readonly string[] => (ctx.env === undefined ? LEGACY_STACKS : STACK_PARTS.map((part) => environmentStackName(ctx.env!, part)));
const controlPlaneStack = (ctx: Context): string => (ctx.env === undefined ? "AgentXControlPlane" : environmentStackName(ctx.env, "control-plane"));
const workerLogGroup = (ctx: Context): string => `/agentx/${ctx.env ?? "production"}/worker`;

/** Every stack of the installation, described once; a stack that cannot be read is kept as unread. */
function loadStacks(ctx: Context): NonNullable<Context["stackFacts"]> {
  ctx.stackFacts ??= Promise.all(stackNames(ctx).map(async (name) => {
    try {
      const described = (await ctx.reader.aws(["cloudformation", "describe-stacks", "--stack-name", name, "--region", ctx.region, "--query", "Stacks[0]"])) as StackFacts | null;
      return { name, facts: described ?? undefined };
    } catch { return { name, facts: undefined }; }
  })).then((stacks) => ({ stacks }));
  return ctx.stackFacts;
}

const outputOf = (facts: StackFacts | undefined, key: string): string | undefined => facts?.Outputs?.find((o) => o.OutputKey === key)?.OutputValue;

/** A pause between scan pages, so a long scan does not crowd out live traffic on the table. */
const SCAN_PAGE_PAUSE_MS = 200;

export async function collectOperations(ctx: Context): Promise<OperationsSection> {
  const { stacks } = await loadStacks(ctx);
  const table = outputOf(stacks.find((s) => s.name === controlPlaneStack(ctx))?.facts, "StateTableName");
  if (table === undefined) throw new NotAvailable("the control-plane stack has no StateTableName output");
  const since = new Date(ctx.now().getTime() - ctx.sinceDays * 86_400_000).toISOString();
  const rows: OperationFact[] = [];
  let scanned = 0;
  let startKey: unknown;
  let pages = 0;
  do {
    if (pages > 0) await ctx.sleep(SCAN_PAGE_PAUSE_MS);
    const page = (await ctx.reader.aws([
      "dynamodb", "scan", "--table-name", table, "--region", ctx.region, "--no-paginate", "--limit", "1000",
      "--filter-expression", "#e = :e AND #c >= :since",
      "--projection-expression", "#id, #k, #s, #c, #d, #u, #m, #w",
      "--expression-attribute-names", JSON.stringify({ "#e": "entityType", "#id": "id", "#k": "kind", "#s": "status", "#c": "createdAt", "#d": "deliveredAt", "#u": "updatedAt", "#m": "machineId", "#w": "workflowMode" }),
      "--expression-attribute-values", JSON.stringify({ ":e": { S: "OPERATION" }, ":since": { S: since } }),
      ...(startKey === undefined ? [] : ["--exclusive-start-key", JSON.stringify(startKey)]),
    ])) as { Items?: Array<Record<string, DynamoValue>>; ScannedCount?: number; LastEvaluatedKey?: unknown };
    scanned += page.ScannedCount ?? 0;
    // The projection drops `entityType`, which the filter already checked; put it back so parseOperationItem accepts the row.
    for (const item of page.Items ?? []) { const fact = parseOperationItem({ ...item, entityType: { S: "OPERATION" } }); if (fact) rows.push(fact); }
    startKey = page.LastEvaluatedKey;
    pages += 1;
  } while (startKey !== undefined && pages < ctx.maxPages);
  const { groups, rejected } = timingsByKind(rows);
  return { windowDays: ctx.sinceDays, scannedItems: scanned, truncated: startKey !== undefined, groups, rejected };
}

/** The repository name in an image URI (`<registry>/<repository>@<digest>`); undefined for `none` or any other shape. */
function repositoryOfImageUri(uri: string): string | undefined {
  const slash = uri.indexOf("/");
  const at = uri.indexOf("@");
  return slash >= 0 && at > slash ? uri.slice(slash + 1, at) : undefined;
}

export async function collectImages(ctx: Context): Promise<ImageSummary[]> {
  const { stacks } = await loadStacks(ctx);
  const uris = stacks.flatMap(({ facts }) => (facts?.Parameters ?? []).filter((p) => p.ParameterKey === "WorkerImageUri" || p.ParameterKey === "ExecutorImageUri").map((p) => p.ParameterValue ?? ""));
  const repositories = new Set<string>([...ctx.extraRepos, ...uris.flatMap((uri) => repositoryOfImageUri(uri) ?? [])]);
  if (repositories.size === 0) throw new NotAvailable("no worker or executor image repository could be read from the stacks (pass --repo <name>)");
  const summaries: ImageSummary[] = [];
  for (const repository of [...repositories].sort()) summaries.push(imageSummary(repository, await ctx.reader.aws(["ecr", "describe-images", "--repository-name", repository, "--region", ctx.region])));
  return summaries;
}

export async function collectPrices(ctx: Context): Promise<PriceRow[]> {
  const location = PRICE_LOCATIONS[ctx.region];
  if (location === undefined) throw new NotAvailable(`prices are checked for ${Object.keys(PRICE_LOCATIONS).join(" and ")} only`);
  const live: Record<string, number | undefined> = {};
  for (const row of PRICED_ROWS) {
    const instanceType = MACHINE_LAUNCH_TYPES[row]?.instanceType;
    if (instanceType === undefined) continue;
    live[instanceType] = undefined;
    try {
      const filters = [["instanceType", instanceType], ["location", location], ["operatingSystem", "Linux"], ["tenancy", "Shared"], ["preInstalledSw", "NA"], ["capacitystatus", "Used"]].map(([field, value]) => `Type=TERM_MATCH,Field=${field},Value=${value}`);
      const result = (await ctx.reader.aws(["pricing", "get-products", "--region", "us-east-1", "--service-code", "AmazonEC2", "--filters", ...filters, "--max-results", "10"])) as { PriceList?: unknown };
      const parsedPrice = parsePriceList(Array.isArray(result.PriceList) ? result.PriceList.filter((p): p is string => typeof p === "string") : []);
      if ("usdPerHour" in parsedPrice) live[instanceType] = parsedPrice.usdPerHour;
    } catch { /* this size stays unread; the row shows "-" */ }
  }
  return priceComparison(live);
}

export async function collectSettings(ctx: Context): Promise<SettingsSection> {
  const { stacks } = await loadStacks(ctx);
  const stackValues = settingsFromStacks(stacks.flatMap((s) => (s.facts ? [{ ...s.facts, StackName: s.name }] : [])));
  const lambdaValues: LambdaSetting[] = [];
  let checked = 0;
  let unreadable = 0;
  const control = stacks.find((s) => s.name === controlPlaneStack(ctx));
  if (control?.facts !== undefined) {
    const listing = (await ctx.reader.aws(["cloudformation", "list-stack-resources", "--stack-name", control.name, "--region", ctx.region])) as { StackResourceSummaries?: Array<{ ResourceType?: string; PhysicalResourceId?: string }> };
    const functions = (listing.StackResourceSummaries ?? []).filter((r) => r.ResourceType === "AWS::Lambda::Function" && r.PhysicalResourceId !== undefined).map((r) => r.PhysicalResourceId!);
    for (const name of functions) {
      try { lambdaValues.push(...settingsFromLambda(name, await ctx.reader.aws(["lambda", "get-function-configuration", "--function-name", name, "--region", ctx.region, "--query", LAMBDA_QUERY]))); checked += 1; } catch { unreadable += 1; }
    }
  }
  return { stacks: stacks.map((s) => ({ name: s.name, read: s.facts !== undefined })), stackValues, lambdasChecked: checked, lambdasUnreadable: unreadable, lambdaValues, variablesSetNowhere: WATCHED_LAMBDA_VARIABLES.filter((v) => !lambdaValues.some((l) => l.name === v)) };
}

const BOOT_QUERY_LIMIT = 10000;
const QUERY_POLLS = 90;
const QUERY_POLL_MS = 2000;

export async function collectBoot(ctx: Context): Promise<BootSection> {
  const end = Math.floor(ctx.now().getTime() / 1000);
  const query = `fields @timestamp, @logStream, @message | filter @message like /agentx-boot: (booting workspace|worker started|FAILED)/ | sort @timestamp asc | limit ${String(BOOT_QUERY_LIMIT)}`;
  const started = (await ctx.reader.aws(["logs", "start-query", "--log-group-name", workerLogGroup(ctx), "--start-time", String(end - ctx.sinceDays * 86_400), "--end-time", String(end), "--query-string", query, "--limit", String(BOOT_QUERY_LIMIT), "--region", ctx.region])) as { queryId?: string };
  if (started.queryId === undefined) throw new NotAvailable("the log query did not start");
  for (let poll = 0; poll < QUERY_POLLS; poll += 1) {
    const result = (await ctx.reader.aws(["logs", "get-query-results", "--query-id", started.queryId, "--region", ctx.region])) as { status?: string; results?: Array<Array<{ field?: string; value?: string }>> };
    if (result.status === "Complete") { const rows = result.results ?? []; return { windowDays: ctx.sinceDays, eventsReturned: rows.length, cut: rows.length >= BOOT_QUERY_LIMIT, ...bootTimings(eventsOfRows(rows)) }; }
    if (result.status === "Failed" || result.status === "Cancelled" || result.status === "Timeout") throw new NotAvailable(`the log query ended as ${result.status}`);
    await ctx.sleep(QUERY_POLL_MS);
  }
  throw new NotAvailable("the log query did not finish in time");
}

/** Logs Insights rows to events; a row without a readable time, stream or message is dropped. */
export function eventsOfRows(rows: ReadonlyArray<ReadonlyArray<{ field?: string; value?: string }>>): BootEvent[] {
  const events: BootEvent[] = [];
  for (const row of rows) {
    const get = (field: string): string | undefined => row.find((c) => c.field === field)?.value;
    const stamp = get("@timestamp");
    const ms = stamp === undefined ? undefined : parsed(`${stamp.replace(" ", "T")}Z`);
    const stream = get("@logStream");
    const message = get("@message");
    if (ms !== undefined && stream !== undefined && message !== undefined) events.push({ stream, timestampMs: ms, message });
  }
  return events;
}

/** A section that cannot be read for a reason that is not an AWS failure. */
class NotAvailable extends Error {
  constructor(readonly reason: string) { super(reason); }
}

export async function collect(ctx: Context, only: readonly SectionName[]): Promise<{ sections: Partial<BaselineSections>; failures: Partial<Record<SectionName, SectionFailure>> }> {
  const sections: Partial<BaselineSections> = {};
  const failures: Partial<Record<SectionName, SectionFailure>> = {};
  const collectors: { [K in SectionName]: (c: Context) => Promise<BaselineSections[K]> } = { operations: collectOperations, images: collectImages, prices: collectPrices, settings: collectSettings, boot: collectBoot };
  for (const name of only) {
    try {
      (sections as Record<string, unknown>)[name] = await collectors[name](ctx);
    } catch (error) {
      failures[name] = error instanceof AwsCallError ? { code: "aws-failed", verb: error.verb, ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }) } : error instanceof NotAvailable ? { code: "not-available", reason: error.reason } : { code: "not-available", reason: "unexpected failure" };
    }
  }
  return { sections, failures };
}

// ---------------------------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------------------------

/** Writes one report file: mode 0600, and an existing file is replaced only with `force`. */
export function writeReport(path: string, content: string, force: boolean): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o600, flag: force ? "w" : "wx" });
  chmodSync(path, 0o600);
}

export interface MainOverrides { reader?: AwsRunner; now?: () => Date; repoRoot?: string; write?: (path: string, content: string) => void; print?: (text: string) => void; sleep?: (ms: number) => Promise<void>; exists?: (path: string) => boolean; environment?: Readonly<Record<string, string | undefined>> }

const fail = (message: string): number => { process.stderr.write(`beta-baseline: ${message}\n`); return 2; };

/** The account the profile resolves to, checked against the account this run expects. Nothing of the identity but the account id is kept, and a failure says only which check failed. */
async function confirmAccount(reader: AwsRunner, args: Args): Promise<{ caller: string } | { error: string }> {
  let caller: unknown;
  try { caller = ((await reader.aws(["sts", "get-caller-identity", "--region", args.region])) as { Account?: unknown } | null)?.Account; } catch { caller = undefined; }
  if (typeof caller !== "string") return { error: "could not confirm which account the profile resolves to" };
  return caller === args.account ? { caller } : { error: "the profile's account does not match --account" };
}

/** Writes the JSON and markdown files and prints the markdown. */
function publish(args: Args, baseline: Baseline, targets: readonly string[], overrides: MainOverrides): void {
  const markdown = renderMarkdown(baseline);
  const write = overrides.write ?? ((path: string, content: string) => writeReport(path, content, args.force));
  write(targets[0]!, `${JSON.stringify(baseline, null, 2)}\n`);
  write(targets[1]!, markdown);
  (overrides.print ?? ((t: string) => process.stdout.write(`${t}\n`)))(markdown);
}

export async function main(argv: readonly string[], overrides: MainOverrides = {}): Promise<number> {
  const repoRoot = overrides.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  let args: Args;
  try { args = parseArgs(argv, repoRoot, overrides.environment ?? process.env); } catch (error) { return fail((error as Error).message); }
  const targets = [`${resolve(args.out)}.json`, `${resolve(args.out)}.md`];
  if (!args.force && targets.some((t) => (overrides.exists ?? existsSync)(t))) return fail("an output file already exists (--force replaces it)");
  const reader = readOnlyAws(overrides.reader ?? cliRunner(args.profile));
  // The first call, before any other: the profile must resolve to the account this run expects.
  const account = await confirmAccount(reader, args);
  if ("error" in account) return fail(account.error);
  const now = overrides.now ?? (() => new Date());
  const ctx: Context = { reader, region: args.region, env: args.legacy ? undefined : args.env, sinceDays: args.sinceDays, maxPages: args.maxPages, extraRepos: args.repos, now, sleep: overrides.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))) };
  const { sections, failures } = await collect(ctx, args.only);
  const notes = args.dropped.length === 0 ? [] : [`${args.dropped.join(", ")} not read: they read the installation's own rows and logs, and this run has no --beta-account equal to its account`];
  for (const note of notes) process.stderr.write(`beta-baseline: ${note}\n`);
  const baseline = buildBaseline({ env: args.legacy ? "legacy-installation" : args.env ?? "", region: args.region, accountEnding: `account ending ${account.caller.slice(-4)}`, notes, now: now(), sections, failures });
  publish(args, baseline, targets, overrides);
  return Object.keys(failures).length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: unknown) => { process.stderr.write(`beta-baseline: ${(error as Error).message}\n`); process.exitCode = 2; });
}
