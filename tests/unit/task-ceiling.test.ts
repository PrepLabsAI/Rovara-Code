// The task ceiling and the month's limit (owner decisions 2026-12-06, "cost controls"): the one flat per-task figure and where it comes from, who may change it, an approved plan's raise, the keep-going amounts and who answers, the alerts at 80% and 100%
// of the month's limit (each once a month), and the forecast. The flows that use these are tested where they run (`task-limit`, `keep-going`); these are the rules themselves.
import { describe, expect, it } from "vitest";
import {
  KEEP_GOING_MIN_USD, KEEP_GOING_SHARE, MAX_RUN_LIMIT_USD, MONTHLY_ALERT_LEVELS, PLAN_CEILING_MULTIPLE, TASK_CEILING_BOOTSTRAP_USD,
  ceilingChangeDetails, keepGoingAnswerer, keepGoingMoreUsd, limitAfterPlanApproval, monthOf, monthlyAlertKey, monthlyAlertsDue, monthlyForecast, taskCeilingUsd,
  type MonthlyAlertLevel,
} from "@agentx/contracts";
import { CAPABILITIES } from "@preplabsai/rovara-code-api";
import { grantMay, roleMay } from "../../packages/broker/src/developer/role-may.js";

describe("the ceiling a task starts with", () => {
  it("is $10 when neither the project nor the company has set one, and the figures are named once", () => {
    expect(TASK_CEILING_BOOTSTRAP_USD).toBe(10);
    expect(taskCeilingUsd()).toBe(10);
    expect([PLAN_CEILING_MULTIPLE, KEEP_GOING_SHARE, KEEP_GOING_MIN_USD]).toEqual([2, 0.5, 5]);
  });

  it("is the project's own setting, else the company's default, else the bootstrap; a figure that is no positive amount is no setting", () => {
    expect(taskCeilingUsd({ projectUsd: 7, companyUsd: 20 })).toBe(7);
    expect(taskCeilingUsd({ projectUsd: null, companyUsd: 20 })).toBe(20);
    expect(taskCeilingUsd({ companyUsd: 20.004 })).toBe(20.01);
    expect(taskCeilingUsd({ projectUsd: 0, companyUsd: 0 })).toBe(10);
    expect(taskCeilingUsd({ projectUsd: Number.NaN, companyUsd: -3 })).toBe(10);
    expect(taskCeilingUsd({ projectUsd: 1e9 })).toBe(MAX_RUN_LIMIT_USD);
  });
});

describe("an approved plan raises the limit to twice its up-to figure, only when that is higher", () => {
  it("keeps the limit under half of it, raises above it, and never lowers or passes the maximum", () => {
    const limit = (upToUsd: number, currentLimitUsd = 10, maximumUsd?: number) => limitAfterPlanApproval({ currentLimitUsd, upToUsd, maximumUsd });
    expect(limit(3)).toBe(10);
    expect(limit(5)).toBe(10);
    expect(limit(5.01)).toBe(10.02);
    expect(limit(12.5)).toBe(25);
    expect(limit(12.5, 40)).toBe(40);
    expect(limit(30, 10, 50)).toBe(50);
    expect(limit(Number.NaN)).toBe(10);
  });
});

describe("keep going: the amount and who answers", () => {
  it("adds half the ceiling and at least $5", () => {
    expect([2, 10, 11, 40].map(keepGoingMoreUsd)).toEqual([5, 5, 5.5, 20]);
  });

  it("D4: the task's owner may approve ANY amount, unless it would take the company over its company budget; then a company owner or admin", () => {
    // No company budget known: the owner answers, however far past the ceiling the limit is.
    expect(keepGoingAnswerer({ limitUsd: 10, moreUsd: 5 })).toBe("task_owner");
    expect(keepGoingAnswerer({ limitUsd: 500, moreUsd: 250 })).toBe("task_owner");
    expect(keepGoingAnswerer({ limitUsd: 10, moreUsd: 5, companyMaxUsd: Number.POSITIVE_INFINITY })).toBe("task_owner");
    // The company's maximum is the only line: exactly at it the owner still answers, a cent over it is an admin's.
    expect(keepGoingAnswerer({ limitUsd: 10, moreUsd: 5, companyMaxUsd: 15 })).toBe("task_owner");
    expect(keepGoingAnswerer({ limitUsd: 10, moreUsd: 5.01, companyMaxUsd: 15 })).toBe("company_admin");
    expect(keepGoingAnswerer({ limitUsd: 10, moreUsd: 5, companyMaxUsd: 14.99 })).toBe("company_admin");
  });

  it("D4 at the ceilings of $0.01, $3, $10 and $50: the owner takes the task to ten times its ceiling (the old rule stopped at twice, and never let the owner answer under $5)", () => {
    for (const ceiling of [0.01, 3, 10, 50]) {
      const more = keepGoingMoreUsd(ceiling);
      let limit = ceiling;
      // Ten answers in a row, each the amount the card asks, none past a company budget of a hundred times the ceiling plus the amounts: all the owner's.
      for (let answer = 0; answer < 10; answer += 1) {
        expect(keepGoingAnswerer({ limitUsd: limit, moreUsd: more, companyMaxUsd: ceiling * 100 + more * 100 }), `ceiling ${String(ceiling)}, answer ${String(answer + 1)}`).toBe("task_owner");
        limit += more;
      }
      // The answer that would pass the company's budget is the admin's.
      expect(keepGoingAnswerer({ limitUsd: limit, moreUsd: more, companyMaxUsd: limit })).toBe("company_admin");
    }
    // The old rule at a $3 ceiling: $3 + $5 = $8 is over twice the ceiling ($6), so the owner could never answer.
    expect(keepGoingAnswerer({ limitUsd: 3, moreUsd: 5, companyMaxUsd: 1000 })).toBe("task_owner");
    expect(keepGoingAnswerer({ limitUsd: 0.01, moreUsd: 5, companyMaxUsd: 1000 })).toBe("task_owner");
  });
});

describe("who may change the ceiling, and what the audit trail keeps", () => {
  const own = (role: string | undefined, projectRole?: string) => roleMay(role, "project.settings.budget", { name: "web", role: projectRole });

  it("a project's own figure: the company's owner and admin, and the project's administrators and maintainers; no other member, viewer or stranger", () => {
    expect(["owner", "admin"].map((role) => own(role))).toEqual([true, true]);
    expect(own("member")).toBe(false);
    expect(own("member", "developer")).toBe(false);
    expect(own("member", "administrator")).toBe(true);
    expect(own("member", "maintainer")).toBe(true);
    expect(own("member", "contributor")).toBe(false);
    expect(own(undefined)).toBe(false);
    expect(grantMay(undefined, "project.settings.budget", { name: "web", role: "administrator" })).toBe(true);
  });

  it("the company's default for projects that set none: the company owner alone", () => {
    expect(["owner", "admin", "member", undefined, "auditor"].map((role) => roleMay(role, "company.task_limit_default"))).toEqual([true, false, false, false, false]);
    expect(CAPABILITIES["company.task_limit_default"]).toBeDefined();
  });

  it("a task over the company's budget: a company owner or admin; the task's owner as a member cannot", () => {
    expect(["owner", "admin", "member", undefined].map((role) => roleMay(role, "task.keep_going_beyond"))).toEqual([true, true, false, false]);
  });

  it("a change of the ceiling is audited with the scope, the project and the figures before and after", () => {
    expect(ceilingChangeDetails({ scope: "project", project: "web", beforeUsd: 10, afterUsd: 15 })).toEqual({ scope: "project", project: "web", beforeUsd: 10, afterUsd: 15 });
    expect(ceilingChangeDetails({ scope: "company", beforeUsd: null, afterUsd: 20 })).toEqual({ scope: "company", beforeUsd: null, afterUsd: 20 });
  });
});

describe("the month's limit: an alert at 80% and again at 100%, each once a month", () => {
  const LIMIT = 1_000_000_000;
  const sent = (...levels: MonthlyAlertLevel[]) => new Set(levels);

  it("the levels are 80% and 100%, and the key names the company, the month and the level", () => {
    expect(MONTHLY_ALERT_LEVELS.map((alert) => [alert.level, alert.ratio])).toEqual([["80", 0.8], ["100", 1]]);
    expect(monthOf(new Date("2026-12-31T23:59:59.000Z"))).toBe("2026-12");
    expect(monthlyAlertKey("org_a", "2026-12", "80")).toBe("MONTHLY_ALERT#org_a#2026-12#80");
    expect(monthlyAlertKey("org_a", "2026-12", "80")).not.toBe(monthlyAlertKey("org_a", "2027-01", "80"));
  });

  it("nothing under 80%, the 80% alert at 80%, and the 100% alert at 100%", () => {
    expect(monthlyAlertsDue({ spentMicros: 799_999_999, limitMicros: LIMIT, sent: sent() })).toEqual([]);
    expect(monthlyAlertsDue({ spentMicros: 800_000_000, limitMicros: LIMIT, sent: sent() })).toEqual(["80"]);
    expect(monthlyAlertsDue({ spentMicros: 999_999_999, limitMicros: LIMIT, sent: sent("80") })).toEqual([]);
    expect(monthlyAlertsDue({ spentMicros: 1_000_000_000, limitMicros: LIMIT, sent: sent("80") })).toEqual(["100"]);
  });

  it("each is earned once: reading the same spend again earns nothing, and a jump past both earns both, once", () => {
    expect(monthlyAlertsDue({ spentMicros: 1_200_000_000, limitMicros: LIMIT, sent: sent() })).toEqual(["80", "100"]);
    expect(monthlyAlertsDue({ spentMicros: 1_200_000_000, limitMicros: LIMIT, sent: sent("80", "100") })).toEqual([]);
    const sentSoFar = new Set<MonthlyAlertLevel>();
    const fired: MonthlyAlertLevel[] = [];
    for (const spent of [100, 800, 800, 850, 990, 1000, 1000, 1500].map((m) => m * 1_000_000)) {
      for (const level of monthlyAlertsDue({ spentMicros: spent, limitMicros: LIMIT, sent: sentSoFar })) { sentSoFar.add(level); fired.push(level); }
    }
    expect(fired).toEqual(["80", "100"]);
  });

  it("a new month has new keys, so the alerts fire again; no limit, or a spend that is not a figure, has no alerts", () => {
    const december = monthlyAlertKey("org_a", "2026-12", "80"), january = monthlyAlertKey("org_a", "2027-01", "80");
    const stored = new Set([december]);
    expect(stored.has(january)).toBe(false);
    expect(monthlyAlertsDue({ spentMicros: 900_000_000, limitMicros: 0, sent: sent() })).toEqual([]);
    expect(monthlyAlertsDue({ spentMicros: Number.NaN, limitMicros: LIMIT, sent: sent() })).toEqual([]);
    expect(monthlyAlertsDue({ spentMicros: -1, limitMicros: LIMIT, sent: sent() })).toEqual([]);
  });
});

describe("the month's forecast: the spend rate times the days left", () => {
  it("ten days in, $100 spent: $10 a day, so $310 for a 31-day month, and the limit runs out on the day the rate reaches it", () => {
    const now = new Date("2026-12-11T00:00:00.000Z");
    const forecast = monthlyForecast({ spentMicros: 100_000_000, now, limitMicros: 250_000_000 })!;
    expect(forecast.dailyRateMicros).toBe(10_000_000);
    expect(forecast.daysLeft).toBe(21);
    expect(forecast.projectedMicros).toBe(310_000_000);
    expect(forecast.runsOutOn).toBe("2026-12-26");
  });

  it("no run-out date when the month ends under the limit, today when the limit is already reached, none without a limit", () => {
    const now = new Date("2026-12-11T00:00:00.000Z");
    expect(monthlyForecast({ spentMicros: 100_000_000, now, limitMicros: 400_000_000 })!.runsOutOn).toBeUndefined();
    expect(monthlyForecast({ spentMicros: 300_000_000, now, limitMicros: 250_000_000 })!.runsOutOn).toBe("2026-12-11");
    expect(monthlyForecast({ spentMicros: 100_000_000, now })!.runsOutOn).toBeUndefined();
    expect(monthlyForecast({ spentMicros: 0, now, limitMicros: 1 })).toMatchObject({ dailyRateMicros: 0, projectedMicros: 0 });
  });

  it("the first hours of a month count as a whole day, so a first-hour spend is not a runaway; an unreadable spend or date is no forecast", () => {
    const forecast = monthlyForecast({ spentMicros: 50_000_000, now: new Date("2026-12-01T01:00:00.000Z") })!;
    expect(forecast.dailyRateMicros).toBe(50_000_000);
    expect(forecast.projectedMicros).toBeLessThan(50_000_000 * 32);
    expect(monthlyForecast({ spentMicros: Number.NaN, now: new Date() })).toBeUndefined();
    expect(monthlyForecast({ spentMicros: 1, now: new Date("nope") })).toBeUndefined();
  });

  it("a short month: February has 28 days left to count from", () => {
    const forecast = monthlyForecast({ spentMicros: 14_000_000, now: new Date("2027-02-15T00:00:00.000Z") })!;
    expect(forecast.daysLeft).toBe(14);
    expect(forecast.projectedMicros).toBe(28_000_000);
  });
});
