// Issue #1705: `rovara admin usage` — reads GET /v1/admin/usage with the install admin's sign-in.
// Local validation enforces the server's 30-day window rule before any HTTP call; --json prints
// the route's answer as is, and refusals propagate the server's own words and exit code.
import {
  ADMIN_INDEX_RETENTION_DAYS,
  ADMIN_USAGE_READ_MAX,
  AdminUsageGroupBySchema,
  AdminUsageResponseSchema,
  agentXError,
  type AdminUsageGroupBy,
  type AdminUsageResponse,
} from "@agentx/contracts";
import { terminalSafe } from "../session/app-request.js";
import { adminResponseBody } from "./http.js";

const DAY_MS = 86_400_000;
const DEFAULT_WINDOW_MS = 7 * DAY_MS;
const RETENTION_MS = ADMIN_INDEX_RETENTION_DAYS * DAY_MS;
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: DAY_MS, w: 7 * DAY_MS } as const;
const RELATIVE_TIME = /^(\d+)([smhdw])$/;
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

const GROUP_HEADERS: Record<AdminUsageGroupBy, string> = {
  project: "Project",
  requester: "Requester",
  origin: "Origin",
  day: "Day",
};

type UsageGroup = AdminUsageResponse["groups"][number];

/** Validates `--group-by`, defaulting to `project`. */
export function parseUsageGroupBy(value: string | undefined): AdminUsageGroupBy {
  const candidate = value === undefined ? "project" : value.trim();
  const parsed = AdminUsageGroupBySchema.safeParse(candidate);
  if (!parsed.success) {
    throw agentXError("CONFIG_INVALID", "--group-by must be project, requester, origin or day");
  }
  return parsed.data;
}

/**
 * Parses an ISO 8601 instant that names a real calendar date and time (matching the broker's
 * `validTime`: February 31 or hour 24 is refused, never rolled over).
 */
function parseIsoTimeMs(value: string): number | undefined {
  const match = ISO_TIME.exec(value);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return undefined;
  const written = new Date(Date.UTC(year, month - 1, day));
  if (written.getUTCFullYear() !== year || written.getUTCMonth() !== month - 1 || written.getUTCDate() !== day) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** Parses a positive relative duration (`24h`, `7d`, `30m`, etc.) as an instant before `now`. */
function parseRelativeTimeMs(value: string, now: number): number | undefined {
  const match = RELATIVE_TIME.exec(value);
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) return undefined;
  const unit = match[2] as keyof typeof UNIT_MS;
  // Cap huge counts above retention so Date arithmetic cannot overflow while still failing the 30-day rule.
  const ms = amount > 100_000 ? RETENTION_MS + DAY_MS : amount * UNIT_MS[unit];
  return now - ms;
}

/** Parses `--since` or `--until` as either an ISO 8601 time or a relative duration before `now`. */
export function parseUsageTime(value: string, flag: "since" | "until", now = Date.now()): number {
  const trimmed = value.trim();
  const parsed = parseIsoTimeMs(trimmed) ?? parseRelativeTimeMs(trimmed, now);
  if (parsed === undefined) {
    throw agentXError(
      "CONFIG_INVALID",
      `--${flag} must be an ISO 8601 time (such as 2026-09-30T00:00:00.000Z) or a relative duration (such as 24h or 7d)`,
    );
  }
  return parsed;
}

/**
 * Resolves `--since` and `--until` (default: last 7 days) and enforces the server's 30-day rule
 * locally before any HTTP call.
 */
export function resolveUsageWindow(
  options: { since?: string; until?: string },
  now = Date.now(),
): { since: string; until: string } {
  const until = options.until === undefined ? now : parseUsageTime(options.until, "until", now);
  const since = options.since === undefined ? until - DEFAULT_WINDOW_MS : parseUsageTime(options.since, "since", now);
  if (since > until) {
    throw agentXError("CONFIG_INVALID", "--since must be before --until");
  }
  if (since < now - RETENTION_MS) {
    throw agentXError("CONFIG_INVALID", "Rovara keeps these records 30 days; ask for at most the last 30 days");
  }
  if (until - since > RETENTION_MS) {
    throw agentXError(
      "CONFIG_INVALID",
      "a window spans at most 30 days; ask for at most the last 30 days and move --since or --until closer together",
    );
  }
  return { since: new Date(since).toISOString(), until: new Date(until).toISOString() };
}

export interface FetchAdminUsageInput {
  controlPlaneUrl: string;
  accessToken: string;
  groupBy: AdminUsageGroupBy;
  since: string;
  until: string;
}

export async function fetchAdminUsage(
  input: FetchAdminUsageInput,
  fetchImplementation: typeof fetch = fetch,
): Promise<{ usage: AdminUsageResponse; raw: unknown }> {
  const url = new URL(`${input.controlPlaneUrl.replace(/\/$/, "")}/v1/admin/usage`);
  url.searchParams.set("group_by", input.groupBy);
  url.searchParams.set("since", input.since);
  url.searchParams.set("until", input.until);
  let response: Response;
  try {
    response = await fetchImplementation(url.toString(), {
      method: "GET",
      headers: { authorization: `Bearer ${input.accessToken}` },
    });
  } catch {
    throw agentXError("RUNTIME_UNAVAILABLE", "could not reach AgentX to read usage; try again");
  }
  const raw = await adminResponseBody(response);
  const parsed = AdminUsageResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw agentXError("RUNTIME_UNAVAILABLE", "control plane returned an invalid usage response");
  }
  return { usage: parsed.data, raw };
}

export function formatDurationMs(ms: number): string {
  if (ms === 0) return "0s";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.round(ms / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

export function formatCostUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const formatCount = (value: number): string => value.toLocaleString("en-US");

function usageTotals(groups: readonly UsageGroup[]): UsageGroup {
  let turns = 0;
  let tasks = 0;
  let taskDurationMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let costUnknown = 0;
  for (const group of groups) {
    turns += group.turns;
    tasks += group.tasks;
    taskDurationMs += group.taskDurationMs;
    inputTokens += group.inputTokens;
    outputTokens += group.outputTokens;
    costUsd = Math.round((costUsd + group.costUsd) * 1e6) / 1e6;
    costUnknown += group.costUnknown;
  }
  return { key: "Total", turns, tasks, taskDurationMs, inputTokens, outputTokens, costUsd, costUnknown };
}

function rowCells(group: UsageGroup): string[] {
  return [
    terminalSafe(group.key),
    formatCount(group.turns),
    formatCount(group.tasks),
    formatDurationMs(group.taskDurationMs),
    formatCount(group.inputTokens),
    formatCount(group.outputTokens),
    formatCostUsd(group.costUsd),
    formatCount(group.costUnknown),
  ];
}

function alignRow(cells: readonly string[], widths: readonly number[]): string {
  return cells
    .map((cell, index) => (index === 0 ? cell.padEnd(widths[index]!) : cell.padStart(widths[index]!)))
    .join("  ");
}

function formatUsageTable(groupBy: AdminUsageGroupBy, groups: readonly UsageGroup[]): string[] {
  const headers = [GROUP_HEADERS[groupBy], "Turns", "Tasks", "Task time", "Input tokens", "Output tokens", "Cost (USD)", "Unpriced"];
  const bodyRows = groups.map(rowCells);
  const totalRow = rowCells(usageTotals(groups));
  const widths = headers.map((header, index) =>
    Math.max(header.length, totalRow[index]!.length, ...bodyRows.map((row) => row[index]!.length)),
  );
  const divider = widths.map((width) => "-".repeat(width)).join("  ");
  return [
    alignRow(headers, widths),
    divider,
    ...bodyRows.map((row) => alignRow(row, widths)),
    divider,
    alignRow(totalRow, widths),
  ];
}

function formatUsageWarnings(usage: AdminUsageResponse): string[] {
  const warnings: string[] = [];
  if (usage.truncated) {
    warnings.push(
      `Warning: results were truncated at ${formatCount(ADMIN_USAGE_READ_MAX)} records per source; narrow --since/--until for complete totals.`,
    );
  }
  if (usage.skipped !== undefined && usage.skipped > 0) {
    warnings.push(
      `Warning: ${formatCount(usage.skipped)} unreadable ${usage.skipped === 1 ? "item was" : "items were"} skipped and left out of these totals.`,
    );
  }
  return warnings;
}

export function formatUsageText(usage: AdminUsageResponse): string {
  const lines = [`Usage by ${usage.groupBy} (${terminalSafe(usage.since)} to ${terminalSafe(usage.until)})`];
  if (usage.groups.length === 0) {
    lines.push("No usage recorded in this window.");
  } else {
    lines.push("", ...formatUsageTable(usage.groupBy, usage.groups));
  }
  const warnings = formatUsageWarnings(usage);
  if (warnings.length > 0) {
    lines.push("", ...warnings);
  }
  return `${lines.join("\n")}\n`;
}
