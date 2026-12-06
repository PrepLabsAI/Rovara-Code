// The company's monthly limit, as a person is told about it (owner decisions 2026-12-06, "cost controls", decision 6): an alert at 80% and again at 100% of the month's limit, each written ONCE per company per month, and a forecast of
// where the month is heading. The limit itself is enforced at the gateway; this is only the arithmetic the alerts and the spending page share, so Cloud's alert path and its spending data read one rule. Pure: no clock, no store.

/** The share of the monthly limit at which each alert is written, and the level word the alert's key carries. */
export const MONTHLY_ALERT_LEVELS = Object.freeze([
  Object.freeze({ level: "80", ratio: 0.8 }),
  Object.freeze({ level: "100", ratio: 1 }),
] as const);
export type MonthlyAlertLevel = (typeof MONTHLY_ALERT_LEVELS)[number]["level"];

/** The month an instant belongs to, in UTC ("2026-12"): the month the gateway's monthly counters turn over on. */
export const monthOf = (at: Date): string => at.toISOString().slice(0, 7);
/** The one-per-month key of an alert: written with a condition that the key is absent, so a second pass over the same crossing writes nothing. */
export const monthlyAlertKey = (companyId: string, month: string, level: MonthlyAlertLevel): string => `MONTHLY_ALERT#${companyId}#${month}#${level}`;

/**
 * The alerts a company's spend has earned this month and not yet been told: every level whose share of the limit is reached (at or above it) and whose key is not in `sent`. A limit of nothing or less has no alerts (no limit is
 * no month to run out of). A jump past both levels earns both, each once; a level already sent is never earned again, however many times the spend is read.
 */
export function monthlyAlertsDue(input: { spentMicros: number; limitMicros: number; sent: ReadonlySet<MonthlyAlertLevel> | readonly MonthlyAlertLevel[] }): MonthlyAlertLevel[] {
  const { spentMicros, limitMicros } = input;
  if (!Number.isFinite(spentMicros) || !Number.isFinite(limitMicros) || limitMicros <= 0 || spentMicros < 0) return [];
  const sent = new Set<MonthlyAlertLevel>(input.sent);
  return MONTHLY_ALERT_LEVELS.filter((alert) => spentMicros >= limitMicros * alert.ratio && !sent.has(alert.level)).map((alert) => alert.level);
}

const DAY_MS = 86_400_000;
/** The days of the month an instant is in (UTC). */
const daysInMonth = (at: Date): number => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();

export interface MonthlyForecast {
  /** What is spent each day so far this month, in micro-dollars (the rate the forecast carries forward). */
  dailyRateMicros: number;
  /** The days of the month still to come. */
  daysLeft: number;
  /** Spent so far plus the rate times the days left: where the month ends if nothing changes. */
  projectedMicros: number;
  /** The day the limit is reached at this rate ("2026-12-19"), when that is before the month ends; today when it is already reached; none otherwise. */
  runsOutOn?: string;
}

/**
 * The month's forecast (decision 6): the spend rate (spent over the days of the month gone, at least one day so the first hours of a month do not read as a runaway) times the days left in the month, added to what is spent.
 * `limitMicros` is optional: without it there is no run-out date. Undefined when the spend is not a figure.
 */
export function monthlyForecast(input: { spentMicros: number; now: Date; limitMicros?: number | undefined }): MonthlyForecast | undefined {
  const { spentMicros, now } = input;
  if (!Number.isFinite(spentMicros) || spentMicros < 0 || Number.isNaN(now.getTime())) return undefined;
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const length = daysInMonth(now);
  const gone = Math.max(1, (now.getTime() - start) / DAY_MS);
  const daysLeft = Math.max(0, length - (now.getTime() - start) / DAY_MS);
  const dailyRateMicros = spentMicros / gone;
  const projectedMicros = Math.round(spentMicros + dailyRateMicros * daysLeft);
  const limit = input.limitMicros;
  let runsOutOn: string | undefined;
  if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
    if (spentMicros >= limit) runsOutOn = now.toISOString().slice(0, 10);
    else if (dailyRateMicros > 0) {
      const daysToLimit = (limit - spentMicros) / dailyRateMicros;
      if (daysToLimit <= daysLeft) runsOutOn = new Date(now.getTime() + daysToLimit * DAY_MS).toISOString().slice(0, 10);
    }
  }
  return { dailyRateMicros: Math.round(dailyRateMicros), daysLeft, projectedMicros, ...(runsOutOn === undefined ? {} : { runsOutOn }) };
}
