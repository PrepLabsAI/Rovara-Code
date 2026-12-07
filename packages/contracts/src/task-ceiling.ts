// The task ceiling (owner decisions 2026-12-06, "cost controls"): ONE flat per-task figure that replaces "twice the estimate". A task starts with the ceiling, an approved plan whose up-to figure is higher raises that task's
// limit to twice the up-to figure, and a stop at the limit is a question to a person ("Keep going?"), never a dead end. The ceiling itself is DATA: the project's per-task setting (`model_budget_usd`), or the company's default,
// or, with neither set, the bootstrap below. Pure and browser-safe: nothing here reads a store, every function takes the facts it needs.
import { MAX_RUN_LIMIT_USD } from "./run-estimate.js";

/** The ceiling a task has when neither its project nor its company has set one (decision 2: a bootstrap, never a figure the code enforces beside the data). */
export const TASK_CEILING_BOOTSTRAP_USD = 10;
/** An approved plan whose up-to figure is above the task's limit raises the limit to this many times the up-to figure (decision 3). */
export const PLAN_CEILING_MULTIPLE = 2;
/** "Keep going" adds this share of the task's ceiling, never less than `KEEP_GOING_MIN_USD` (decision 4). */
export const KEEP_GOING_SHARE = 0.5;
export const KEEP_GOING_MIN_USD = 5;
/** The task's owner may keep going until the task's limit reaches this many times its ceiling; past it only an admin may: a company owner or admin, or the project's administrator (decision 4). */
export const KEEP_GOING_OWNER_MULTIPLE = 2;

/** Dollars rounded UP to a whole cent, with float noise taken off (a limit never says less than it is). */
export const ceilCents = (usd: number): number => Math.ceil(Math.round(usd * 1e8) / 1e6) / 100;
const isUsd = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * The ceiling a new task starts with, in dollars: the project's own setting, else the company's default, else the bootstrap. A figure that is not a positive amount of dollars is no setting (the next one stands), and a ceiling is never
 * above the hard maximum a run may have.
 */
export function taskCeilingUsd(settings: { projectUsd?: number | null | undefined; companyUsd?: number | null | undefined } = {}): number {
  for (const candidate of [settings.projectUsd, settings.companyUsd]) if (isUsd(candidate) && candidate > 0) return Math.min(MAX_RUN_LIMIT_USD, ceilCents(candidate));
  return TASK_CEILING_BOOTSTRAP_USD;
}

/**
 * The limit a task has once its plan is approved (decision 3): what it has already, or twice the plan's up-to figure when that is higher, never above `maximumUsd` (the install's safety net) nor the hard maximum. The limit is
 * never lowered by an approval, so what a person already allowed stays.
 */
export function limitAfterPlanApproval(input: { currentLimitUsd: number; upToUsd: number; maximumUsd?: number | undefined }): number {
  const raised = isUsd(input.upToUsd) ? ceilCents(input.upToUsd * PLAN_CEILING_MULTIPLE) : 0;
  return Math.min(Math.max(input.currentLimitUsd, raised), input.maximumUsd ?? Infinity, Math.max(input.currentLimitUsd, MAX_RUN_LIMIT_USD));
}

/** What "Keep going" adds, in dollars: half the task's ceiling, at least $5 (decision 4). */
export const keepGoingMoreUsd = (ceilingUsd: number): number => Math.max(KEEP_GOING_MIN_USD, ceilCents(ceilingUsd * KEEP_GOING_SHARE));

/**
 * Who has to answer "Keep going" (owner decision D4, 2026-12-07, which replaces the 2x-ceiling rule of 2026-12-06): the task's owner may approve ANY amount, unless it would take the company over its company budget (`companyMaxUsd`:
 * the most a task's limit may be where the company holds one); only a company owner or admin, or the project's administrator, may answer past that. With no company budget known (`companyMaxUsd` absent, or not a finite number)
 * the task's owner answers. `limitUsd` is the limit the task is held to now and `moreUsd` what answering adds.
 */
export type KeepGoingAnswerer = "task_owner" | "company_admin";
export function keepGoingAnswerer(input: { limitUsd: number; moreUsd: number; companyMaxUsd?: number | undefined }): KeepGoingAnswerer {
  const max = input.companyMaxUsd;
  return max !== undefined && Number.isFinite(max) && input.limitUsd + input.moreUsd > max + 1e-9 ? "company_admin" : "task_owner";
}

/**
 * The standing under which a person gave an answer, read live when they pressed: the task's owner (an ordinary answer only), or, for an answer past the company's budget, a company owner, a company admin or an administrator of the
 * task's project (who need not be the task's owner). Recorded with every answer.
 */
export type KeepGoingAnswerRole = "task_owner" | "org_owner" | "org_admin" | "project_admin";
/** What one answer to "Keep going" is for the audit trail: the facts a reader needs to see who allowed how much, under which rule (`answerer`) and with which standing (`answeredAs`). */
export interface KeepGoingAuditFacts { revision: number; limitBeforeMicros: number; limitAfterMicros: number; addedMicros: number; answerer: KeepGoingAnswerer; answeredAs: KeepGoingAnswerRole }
/** What a change of the ceiling setting is for the audit trail, at either scope. */
export interface CeilingChangeAuditFacts { scope: "project" | "company"; project?: string; beforeUsd: number | null; afterUsd: number | null }
export const ceilingChangeDetails = (facts: CeilingChangeAuditFacts): Record<string, string | number | null> => ({
  scope: facts.scope, ...(facts.project === undefined ? {} : { project: facts.project }), beforeUsd: facts.beforeUsd, afterUsd: facts.afterUsd,
});
