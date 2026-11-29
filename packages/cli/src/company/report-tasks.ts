// #1706: `rovara company report tasks` — the signed-in company owner or admin's task cost and time report (`GET /v1/app/org/report/tasks`, cost-report.ts).
// Uses `--project-name <name>` so it never clashes with the root CLI's global `--project` option (#1610).
// One row per task, oldest start first; cost in whole millionths shown as currency (a floor/minimum when `unpricedCalls > 0`, never zero);
// optional time split and send-back counts shown only when known (blank when absent, never zero); titles printed strictly as plain text.
import {
  AgentXNameSchema, CLI_COMMAND_NAME, COMPANY_REPORT_TASKS_PATH, REPORT_ORIGINS, REPORT_PAGE_MAX, REPORT_PATHS, REPORT_STATES, ReportTasksResponseSchema, agentXError, formatUsdMicrodollars,
  type ReportTaskRow, type ReportTasksQuery, type ReportTasksResponse,
} from "@agentx/contracts";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { appRequest, result, terminalSafe, type AppResult, type Body } from "../session/app-request.js";

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/u;
const RELATIVE_DURATION = /^(\d{1,4})([mhd])$/u;
const RELATIVE_UNIT_MS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const WHOLE_NUMBER = /^\d+$/u;
const CURSOR_MAX = 1_024;
const MILLION = 1_000_000n;

export interface ReportTasksFlags {
  from?: string;
  to?: string;
  projectName?: string;
  origin?: string;
  state?: string;
  path?: string;
  limit?: string;
  cursor?: string;
}

function validCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Parses an ISO date (`2026-11-01`), ISO timestamp (`2026-11-01T00:00:00Z`), or relative duration (`7d`, `24h`, `30m`) into the exact millisecond ISO instant the route requires. */
export function parseReportTime(value: string, flag: "--from" | "--to", now = Date.now()): string {
  const trimmed = value.trim();
  const rel = RELATIVE_DURATION.exec(trimmed);
  if (rel !== null) {
    const amount = Number(rel[1]);
    const unitMs = RELATIVE_UNIT_MS[rel[2]!]!;
    if (amount <= 0) throw agentXError("CONFIG_INVALID", `${flag} must be a valid ISO time (such as 2026-11-01 or 2026-11-01T00:00:00.000Z) or positive duration (such as 7d or 24h)`);
    return new Date(now - amount * unitMs).toISOString();
  }
  const dateOnly = ISO_DATE.exec(trimmed);
  if (dateOnly !== null) {
    const [year, month, day] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    if (!validCalendarDate(year, month, day)) throw agentXError("CONFIG_INVALID", `${flag} ${terminalSafe(trimmed)} is not a valid calendar date`);
    return `${trimmed}T00:00:00.000Z`;
  }
  const instant = ISO_INSTANT.exec(trimmed);
  if (instant !== null) {
    const [year, month, day, hour, minute, second] = [Number(instant[1]), Number(instant[2]), Number(instant[3]), Number(instant[4]), Number(instant[5]), Number(instant[6])];
    const offsetValid = instant[8] === "Z" || (Number(instant[10]) <= 23 && Number(instant[11]) <= 59);
    if (!validCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59 || !offsetValid) {
      throw agentXError("CONFIG_INVALID", `${flag} ${terminalSafe(trimmed)} is not a valid ISO timestamp`);
    }
    const ms = Date.parse(trimmed);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  throw agentXError("CONFIG_INVALID", `${flag} must be an ISO time (such as 2026-11-01 or 2026-11-01T00:00:00.000Z) or duration (such as 7d or 24h)`);
}

function parseEnum<T extends string>(value: string | undefined, allowed: readonly T[], flag: string): T | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!(allowed as readonly string[]).includes(normalized)) throw agentXError("CONFIG_INVALID", `${flag} must be one of ${allowed.join(", ")}`);
  return normalized as T;
}

function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!WHOLE_NUMBER.test(trimmed)) throw agentXError("CONFIG_INVALID", `--limit must be a whole number from 1 to ${REPORT_PAGE_MAX}`);
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > REPORT_PAGE_MAX) {
    throw agentXError("CONFIG_INVALID", `--limit must be a whole number from 1 to ${REPORT_PAGE_MAX}`);
  }
  return parsed;
}

function parseCursor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > CURSOR_MAX) {
    throw agentXError("CONFIG_INVALID", `--cursor must be a non-empty cursor of at most ${CURSOR_MAX} characters`);
  }
  return trimmed;
}

function parseProjectName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = AgentXNameSchema.safeParse(value.trim());
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "--project-name must be a project name: a lowercase letter, then up to 62 lowercase letters, digits or hyphens");
  return parsed.data;
}

function validateRange(from: string | undefined, to: string | undefined, cursor: string | undefined): void {
  if (from !== undefined && cursor !== undefined) throw agentXError("CONFIG_INVALID", "give --from or --cursor, not both");
  if (from === undefined && cursor === undefined) {
    throw agentXError("CONFIG_INVALID", "give --from <time> (for example 2026-11-01 or 2026-11-01T00:00:00.000Z), or --cursor <cursor> to continue a report");
  }
  if (from !== undefined && to !== undefined && Date.parse(from) > Date.parse(to)) {
    throw agentXError("CONFIG_INVALID", "--from must not be after --to");
  }
}

function omitUndefined<T extends Record<string, unknown>>(entries: T): Partial<T> {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** Validates CLI flags locally before any network call and builds the route's query object. */
export function parseReportTasksQuery(flags: ReportTasksFlags, now = Date.now()): ReportTasksQuery {
  const from = flags.from === undefined ? undefined : parseReportTime(flags.from, "--from", now);
  const to = flags.to === undefined ? undefined : parseReportTime(flags.to, "--to", now);
  const cursor = parseCursor(flags.cursor);
  validateRange(from, to, cursor);
  return omitUndefined({
    from,
    to,
    project: parseProjectName(flags.projectName),
    origin: parseEnum(flags.origin, REPORT_ORIGINS, "--origin"),
    state: parseEnum(flags.state, REPORT_STATES, "--state"),
    path: parseEnum(flags.path, REPORT_PATHS, "--path"),
    limit: parseLimit(flags.limit),
    cursor,
  });
}

/** #1708: the broker adds its request's id to every answer; the response schema is strict and holds only the route's own fields. */
function parsedResponse(body: Body): ReportTasksResponse {
  const { requestId: _requestId, ...fields } = body;
  void _requestId;
  const parsed = ReportTasksResponseSchema.safeParse(fields);
  if (!parsed.success) throw agentXError("RUNTIME_UNAVAILABLE", "Rovara answered the task report with something unexpected; try again, or upgrade the CLI");
  return parsed.data;
}

/** Formats whole millionths of `currency` using exact BigInt arithmetic (never floating point). */
export function formatCurrencyMicros(micros: number, currency: string | undefined): string {
  if (currency === undefined || currency === "USD") return formatUsdMicrodollars(micros);
  const amount = BigInt(micros);
  const whole = (amount / MILLION).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (amount % MILLION).toString().padStart(6, "0").replace(/0+$/u, "").padEnd(2, "0");
  return `${terminalSafe(currency)} ${whole}.${fraction}`;
}

/**
 * Formats a row's cost from whole millionths. When `unpricedCalls > 0`, the cost is marked as a minimum and is NEVER shown as zero
 * (when `costMicros === 0` with unpriced calls, no zero amount is printed).
 */
export function formatReportCost(costMicros: number, currency: string | undefined, unpricedCalls: number): string {
  if (unpricedCalls > 0) {
    const calls = `${unpricedCalls} unpriced ${unpricedCalls === 1 ? "call" : "calls"}`;
    if (costMicros === 0) return `unknown (minimum; ${calls})`;
    return `at least ${formatCurrencyMicros(costMicros, currency)} (${calls})`;
  }
  return formatCurrencyMicros(costMicros, currency);
}

/** Formats a known duration in milliseconds as a concise human-readable string (e.g. `0s`, `500ms`, `40m`, `1h 30m`). */
export function formatDurationMs(ms: number): string {
  if (ms === 0) return "0s";
  if (ms < 1_000) return `${ms}ms`;
  const totalSeconds = Math.floor(ms / 1_000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

const formatUtcTime = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

const hasKnownTimes = (row: ReportTaskRow): boolean =>
  row.timesComplete === true && row.workingMs !== undefined && row.waitingPeopleMs !== undefined
  && row.waitingSystemMs !== undefined && row.sendBacksRovara !== undefined && row.sendBacksPeople !== undefined;

function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => row[column]!.length)));
  const last = headers.length - 1;
  const line = (cells: readonly string[]): string => cells.map((cell, column) => (column === last ? cell : cell.padEnd(widths[column]!))).join("  ").trimEnd();
  return [line(headers), ...rows.map(line)];
}

function continuationFlags(query: ReportTasksQuery): string {
  const parts: string[] = [];
  if (query.to !== undefined) parts.push(`--to ${query.to}`);
  if (query.project !== undefined) parts.push(`--project-name ${query.project}`);
  if (query.origin !== undefined) parts.push(`--origin ${query.origin}`);
  if (query.state !== undefined) parts.push(`--state ${query.state}`);
  if (query.path !== undefined) parts.push(`--path ${query.path}`);
  if (query.limit !== undefined) parts.push(`--limit ${query.limit}`);
  return parts.length === 0 ? "" : ` ${parts.join(" ")}`;
}

function formatReportText(report: ReportTasksResponse, query: ReportTasksQuery): string {
  const lines: string[] = [];
  if (report.tasks.length === 0) {
    lines.push(report.hasMore ? "No matching tasks in this scan." : "No tasks found.");
  } else {
    const showTimes = report.tasks.some(hasKnownTimes);
    const headers = [
      "Started", "Project", "Origin", "State", "First PR", "Feature", "Cost",
      ...(showTimes ? ["Working", "Wait decisions", "Wait PR", "Wait system", "Send-backs (Rovara)", "Send-backs (people)"] : []),
      "Title",
    ];
    const rows = report.tasks.map((row): string[] => {
      const known = hasKnownTimes(row);
      return [
        formatUtcTime(row.startedAt),
        terminalSafe(row.project),
        terminalSafe(row.origin),
        terminalSafe(row.state),
        row.firstPrAt === undefined ? "" : formatUtcTime(row.firstPrAt),
        row.feature === undefined ? "No feature" : terminalSafe(row.feature.id),
        formatReportCost(row.costMicros, row.currency, row.unpricedCalls),
        ...(showTimes
          ? known
            ? [
              formatDurationMs(row.workingMs!),
              formatDurationMs(row.waitingPeopleMs!.decisionsMs),
              formatDurationMs(row.waitingPeopleMs!.prReviewMs),
              formatDurationMs(row.waitingSystemMs!),
              String(row.sendBacksRovara!),
              String(row.sendBacksPeople!),
            ]
            : ["", "", "", "", "", ""]
          : []),
        terminalSafe(row.title),
      ];
    });
    lines.push(...renderTable(headers, rows));
  }
  if (report.unreadable > 0) {
    lines.push(`${report.unreadable} unreadable ${report.unreadable === 1 ? "row was" : "rows were"} left out.`);
  }
  if (report.hasMore) {
    const cursor = terminalSafe(report.next);
    lines.push(`More rows available. Next cursor: ${cursor}`);
    lines.push(`Continue: ${CLI_COMMAND_NAME} company report tasks${continuationFlags(query)} --cursor ${cursor}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function companyReportTasks(deps: DeveloperSessionDeps, env: string | undefined, flags: ReportTasksFlags, now = Date.now()): Promise<AppResult> {
  const query = parseReportTasksQuery(flags, now);
  const params = new URLSearchParams();
  if (query.from !== undefined) params.set("from", query.from);
  if (query.to !== undefined) params.set("to", query.to);
  if (query.project !== undefined) params.set("project", query.project);
  if (query.origin !== undefined) params.set("origin", query.origin);
  if (query.state !== undefined) params.set("state", query.state);
  if (query.path !== undefined) params.set("path", query.path);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.cursor !== undefined) params.set("cursor", query.cursor);
  const answer = await appRequest(deps, env, `${COMPANY_REPORT_TASKS_PATH}?${params.toString()}`);
  const report = parsedResponse(answer.body);
  return result(answer, report, formatReportText(report, query));
}
