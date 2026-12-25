import { readPublicPool, publicRoom, STOP_MARGIN } from "../core/public-pool.js";
import { isPublicCompany, PUBLIC_BACKGROUND, PUBLIC_PAUSED, PUBLIC_POOL } from "../core/public-compute.js";
// Engine host (lane E2, step 5): the security-list points a deployed install fills for the FIRST staging run, as adapter modules for BOTH roots (the broker's, aws/core-engine-root.ts, and the
// dispatcher's `extraModules`). None is ever `isDefault` (the registry's NEVER_DEFAULT rule refuses laptop defaults on these points), and none falls back to a laptop rule.
//
//   admission   An allow-list of company ids (the founders' test company on staging) and two dollar caps, per task and per company per UTC day, read from the core's own cost ledger
//               (core/cost/ledger.ts: the task's total and the company's day row) until the Cloud gateway holds money. Any other company is refused with fixed words.
//               The day cap is a HELD allowance (lane L8, core/cost/holds.ts): an admission that may spend takes a hold on the company's day in the same transaction as the change
//               (`stage()`, a task start: the path's planning allowance, never more than the task cap) or in its own (`admit()`: the estimate, or a fixed amount for a model call of
//               unknown cost), so concurrent starts see each other. Booked usage (core-host/usage-booking.ts, from the workers' usage reports) draws the task's hold down; `settle`
//               keeps the actual cost (all of the hold when the cost is unknown), `release` gives the rest back, and the hold sweep (`createHostedHoldSweep`) gives back a hold nobody
//               closed. The task cap is checked on the task's booked spend, in the same transaction. So the adapter declares `enforcesCost: true`.
//               Task ceiling (owner decision 2026-12-06): a task is held to the limit stored on it (the ceiling it started with, raised by an approved plan or an answer to "Keep going"), never above the
//               install's cap. A task with none yet has the ceiling: with a project task-cap reader (`projectTaskCap`, the project's own per-task limit `model_budget_usd`, which folds in the company's
//               default) the project's figure, else the bootstrap; a limit that cannot be read refuses (spend unknown), never falls back to the install's cap.
//   metering    The price table over the catalog's list prices (the capped price for a reservation). A model no table prices is charged a cautious fixed price, never $0
//               (`UNKNOWN_MODEL_PRICE`, DEC 172/216); a cost the provider reported that is higher than the table's is charged instead. No call is made on Rovara's account here:
//               metering only prices usage the company's own provider reported.
//   identity    Code's own sign-in decides who the caller is (the broker verifies the token); this point only names a person of a company, from MEMBERSHIP (R4's reader), never from a claim.
//               It authenticates no credential itself.
//   audit-sink  Code's audit records: the `AUDIT` rows of the company's own partition (the document audit sink), read back by lane AU's company audit read.
//
//   approvers   Switch-on lane L2a (core-host/hosted-approvers.ts): the task owner, as the broker's existing rule, with a proof of one act by the signed-in person, bound to its card, and
//               its one-time part claimed in the company's partition. Built after identity (it names people through that point). A host without the proof key (the dispatcher, which
//               decides nothing for a person) refuses every proof.
//
// Not here: `model-keys` (lane L2b). It stays empty, so the registry refuses the switch by name.
import { BROKER_UNKNOWN_MODEL_RATES } from "@preplabsai/rovara-gateway-client/pricing";
import { DocumentAuditSink } from "../plugins/audit-sink/document/sink.js";
import { bedrockProfileListPrice, listPricesPerMillion, rateQuoteUsageMicros } from "@agentx/model-runtime/catalog";
import {
  COMPANY_DAY_CAP_PREFIX, CORE_OUTBOX_STREAM_RELAY_VARIABLE, INSTALL_PAUSED_WORDS, companyLog, IMPLICIT_COMPANY_ID, TASK_CEILING_BOOTSTRAP_USD, OrgIdSchema, OrgRoleSchema, PROJECT_TASK_CAP_WORDS, change, spentOfLimitWords, when, withFigureWords,
  type Admission, type AdmissionDecision, type AdmissionRequest, type Cost, type DocumentStore, type IdentityProvider, type MeterEntry, type MeterResult, type Metering, type ModelPrice, type ModelUsage, type OrgId, type OrgRole, type Principal,
  type RateQuoteV1, type RunUsageCallV1, type StoredDocument, type TransactItem,
} from "@agentx/contracts";
import { admittedTaskSpend, companyDayKey, createCostLedger, estimatedTaskSpend, costPartition, recordPendingEstimate, resolvePendingEstimate, utcDayOf, type CostLedger, type TaskCost } from "../core/cost/ledger.js";
import { CALL_HOLD_SECONDS, TASK_HOLD_SECONDS, UNKNOWN_CALL_HOLD_MICROS, type HoldRequest, closeHold, createLedgerHolds, dayRoomCondition, companyOfReservation, holdItems, holdStateOf, openHoldRoom, planHoldClose, readDayLoad, reservationIdOf, sweepExpiredHolds } from "../core/cost/holds.js";
import type { NextCallReader } from "./next-call-bound.js";
import { isReadFailure } from "./gateway-read-retry.js";
import { RUN_START_ACTION, SPEND_READ_FAILED_STOP_REASON, type MoneyStop, type SpendFigures, type SpendStopCode } from "../core/task-flow/money-stop.js";
import { readTask, workspaceOperations } from "../core/task-flow/reads.js";
import type { CoreService } from "./core-runtime.js";
import type { OperationRecord } from "../core/task-flow/records.js";
import { costMicrosOf, createModelPrices, type ModelPrices } from "../core/cost/price-table.js";
import { createHostedApprovers, approvalProofKeyOf, type HostedChatApproval } from "./hosted-approvers.js";
import { GITHUB_LINK_PROVIDER, githubLinkReaderOver, type GithubLinkReader } from "../core/people/github-links.js";
import { answeredOrThrow, connectedGithubAccountOf, githubIdentityReader, resolveConnectedIdentity } from "../core/people/connected-identity.js";
import { coreAdapter, type CoreAdapterModule } from "./registry.js";

/** The identity adapter's name on a deployed install: the principals it names were signed in by Code's own sign-in. */
export const HOSTED_IDENTITY_PROVIDER = "rovara-sign-in";
const OWNER = "E2 step 5 (the first staging run)";

// ---- settings (the function's environment)

/** The install-wide per-task ceiling in whole dollars. Default 50: a safety net only; the working limit of a task is derived from its estimate (2 x up to), frozen at plan approval, and still capped by the company's and the project's own per-task maximum. */
export const CORE_TASK_CAP_VARIABLE = "ROVARA_CORE_TASK_SAFETY_CAP_USD";
/**
 * The STAFF-ONLY emergency stop (install parameter `CoreCompanyEmergencyStop`, `off` by default). On, no company on the install starts new work or a model run, and a run in flight is stopped at its next booking. It is
 * not a company setting and no screen shows it. Customers have no daily limit (pricing review owner decision 3, 2026-12-02): the retired per-company day cap `CoreCompanyDayCapUsd` is no longer read by anything.
 */
export const CORE_EMERGENCY_STOP_VARIABLE = "ROVARA_CORE_EMERGENCY_STOP";
export const DEFAULT_TASK_CAP_USD = 50;
/** The highest cap either setting may hold, in dollars: a typo of extra digits refuses instead of lifting the cap. */
const CAP_MAX_USD = 1_000;

export interface HostedAdmissionSettings {
  taskCapMicros: number;
  /**
   * An internal per-company UTC-day limit in micros, 0 (off) on every install: `readHostedAdmissionSettings` never sets it and no install parameter feeds it (the hidden customer day cap is gone). The held-day machinery
   * it drives is kept for its own tests until it is deleted in a follow-up; only tests give it a value.
   */
  companyDayCapMicros: number;
  /** The staff-only emergency stop is on (`CoreCompanyEmergencyStop`): nothing new starts and a run in flight stops. Absent or false: normal. */
  emergencyStop?: boolean | undefined;
}

/** The internal day limit is on (never true on an install: see `companyDayCapMicros`). */
export const emergencyStopOn = (settings: Pick<HostedAdmissionSettings, "companyDayCapMicros">): boolean => settings.companyDayCapMicros > 0;
/** The staff emergency stop is on for this install. */
export const installStopped = (settings: Pick<HostedAdmissionSettings, "emergencyStop">): boolean => settings.emergencyStop === true;

const wholeDollars = (raw: string | undefined, fallback: number): number | undefined => {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^[1-9][0-9]{0,3}$/u.test(raw.trim())) return undefined;
  const value = Number(raw.trim());
  return value <= CAP_MAX_USD ? value : undefined;
};

/** The admission's settings, or a fixed problem (never the value read). Every company with its own id may start work (DEC 229a; #1275 removed the allow-list), under the caps. */
export function readHostedAdmissionSettings(env: NodeJS.ProcessEnv): { settings: HostedAdmissionSettings } | { problem: string } {
  const task = wholeDollars(env[CORE_TASK_CAP_VARIABLE], DEFAULT_TASK_CAP_USD);
  const stop = env[CORE_EMERGENCY_STOP_VARIABLE]?.trim() ?? "off";
  if (task === undefined) return { problem: "a spend cap is not a whole number of dollars from 1 to 1000" };
  if (stop !== "off" && stop !== "on" && stop !== "") return { problem: "the emergency stop is not on or off" };
  return { settings: { taskCapMicros: task * 1_000_000, companyDayCapMicros: 0, ...(stop === "on" ? { emergencyStop: true } : {}) } };
}

// ---- admission

export const COMPANY_NOT_ALLOWED = "This company cannot start work on this install.";
/** The words of a refusal while the staff emergency stop is on (B3: code and stop kind `install_paused`, never the day's money refusal, so it is never worded as a spending limit). */
export const EMERGENCY_STOP_WORDS = INSTALL_PAUSED_WORDS;
export const COMPANY_DAY_CAP_REACHED = `${COMPANY_DAY_CAP_PREFIX} on this install. Try again tomorrow (UTC).`;
export const TASK_CAP_REACHED = "This task has reached its spending limit on this install.";
/** L2-5 (b): the task cap that bound was its project's own per-task limit: who can raise it. */
export const PROJECT_TASK_CAP_REACHED = PROJECT_TASK_CAP_WORDS;
export const SPEND_UNKNOWN = "Today's spending could not be worked out, so nothing new was started. Try again later, or ask whoever runs the install.";

/** B3: the typed stop reason each refusal that stops work carries beside its words (`AdmissionDecision.stop`), so no reader tells the day's cap from the month's, or the emergency stop from either, by the sentence. */
const REFUSAL_STOPS: Readonly<Record<string, string>> = { task_cap: "task", project_task_cap: "project_task", company_day_cap: "company_day", install_paused: "install_paused", spend_unknown: "spend_unknown", spend_read_failed: "spend_read_failed" };
const refuse = (code: string, message: string, figures?: SpendFigures): AdmissionDecision => ({ allowed: false, code, message, ...(figures === undefined ? {} : { figures }), ...(REFUSAL_STOPS[code] === undefined ? {} : { stop: { limit: REFUSAL_STOPS[code] } }) });
/** A refusal at a task's own limit, with what the task had spent and the limit it was held to in its words (the task's own figures only: a person may see their own task's, never the company's day). */
const taskCapRefusal = (project: boolean, figures: SpendFigures | undefined): AdmissionDecision =>
  refuse(project ? "project_task_cap" : "task_cap", withFigureWords(project ? PROJECT_TASK_CAP_REACHED : TASK_CAP_REACHED, figures === undefined ? undefined : spentOfLimitWords(figures.spentMicros, figures.limitMicros)), figures);

export interface HostedAdmissionOptions {
  publicRuns?: boolean;
  settings: HostedAdmissionSettings;
  /** The store the holds and the day rows live in (the registry's). */
  store: DocumentStore;
  /** The task totals, from a ledger that keeps holds (`createHostedLedger`). */
  ledger: Pick<CostLedger, "taskCost">;
  now: () => Date;
  /**
   * The per-run dollar stop is wired on this install (the root books usage as runs report it and stops a run at a cap, the flow's `moneyStop`, and the dispatcher gates each model run).
   * Only then does the adapter declare `enforcesCost: true`, so work with no one present starts only where a run is also stopped at its cap. Absent or false: `enforcesCost` is false and
   * `automation.run` is refused.
   */
  runStopWired?: boolean;
  /** L2-5 (b): the project's own per-task limit (see `ProjectTaskCap`). Absent: every task has the install's cap, exactly as before. */
  projectTaskCap?: ProjectTaskCap | undefined;
  /** LIMIT-001: the most the next model call can cost (`nextCallReaderOver`). With it a run is refused before a call that could carry its task past its limit. Absent: the cap is checked as it was, after each booking. */
  nextCallMicros?: NextCallReader | undefined;
}

/**
 * L2-5 (b): a project's own per-task limit in micros (the resolved `model_budget_usd`), or undefined when the project sets none. Throws when it cannot be read: the caller then refuses
 * (spend unknown), it never falls back to the install's cap alone.
 *
 * `hardCap` (owner decision 2026-12-06): the company's per-task hard cap in micros, the one the model gateway holds every task of the company to (its task row is the lower of this and the task's own limit, `tlim`), or undefined when
 * none is known. The broker's reader never throws (no figure known: undefined). The dispatcher's (company-task-cap-request.ts) THROWS when the helper's answer is unknown, and the caller refuses (spend unknown), exactly as for a project
 * limit that cannot be read. `taskId` is the task the figure is for (the dispatcher's reader asks the helper, which checks the task is the company's); the broker's readers ignore it. Where it is known it bounds the most any task's limit may be (`taskMaximumOf`), so an approved plan or an answer to "Keep going" never raises a limit the gateway would not honour.
 */
export type ProjectTaskCap = ((companyId: string, project: string, taskId?: string) => Promise<number | undefined>) & { hardCap?: ((companyId: string, project: string, taskId?: string) => Promise<number | undefined>) | undefined };
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;

/**
 * The cap a task has until it has a limit of its own, and the most any limit may be (owner decision 2026-12-06, "task ceiling"). A task with a limit stored on it (`taskLimitMicros`: the ceiling it started with, raised by an approved
 * plan or by an answer to "Keep going") is held to that limit, and the most it may ever be is the install's safety net (`taskCapMicros`): the answer here is the net. A task with none yet (a start the quote did not price, a task from
 * before the ceiling) has the CEILING: the project's own setting (the resolved `model_budget_usd`, which folds in the company's default), else the bootstrap, never above the net. The project is the request's (a start names it; the task
 * row may not exist yet), else the task's own row, which must be this company's. `project` is true only when the project's own setting is what binds. Throws when the project or its setting cannot be read.
 */
export async function taskMaximumOf(deps: { store: DocumentStore; settings: HostedAdmissionSettings; projectTaskCap?: ProjectTaskCap | undefined }, companyId: string, taskId: string, projectName?: string): Promise<{ micros: number; project: boolean }> {
  // The task's own row names its project; the request's name is used only for a start (its row is written in the same transaction), and must agree with the row when both exist.
  const task = await readTask({ store: deps.store }, taskId);
  const install = await safetyNetMicros(deps.settings.taskCapMicros, deps.projectTaskCap, companyId, task?.companyId === companyId ? task.project : projectName, taskId);
  const own = task?.companyId === companyId ? task.taskLimitMicros : undefined;
  if (own !== undefined && Number.isSafeInteger(own) && own >= 0) return { micros: install, project: false };
  const limit = deps.projectTaskCap === undefined ? undefined : await projectLimitOf(deps.projectTaskCap, companyId, task, projectName, taskId);
  const ceiling = limit ?? TASK_CEILING_BOOTSTRAP_USD * 1_000_000;
  return ceiling < install ? { micros: ceiling, project: limit !== undefined } : { micros: install, project: false };
}

/**
 * The most any limit of a task in this project may be, in micros: the install's cap, lowered to the company's per-task hard cap where the gateway says one (`ProjectTaskCap.hardCap`). A hard cap that is not known to the BROKER (no reader, an older
 * gateway, a gateway that does not answer) leaves the install's cap: the gateway still holds every call to its own cap, so that can only let a raise be shown that a call is then refused at, never let a task spend past a cap.
 * A reader that throws (the dispatcher's, when it cannot get the helper's answer) is not swallowed: the caller refuses, as for an unreadable project limit.
 */
async function safetyNetMicros(install: number, projectTaskCap: ProjectTaskCap | undefined, companyId: string, project: string | undefined, taskId?: string): Promise<number> {
  if (projectTaskCap?.hardCap === undefined || typeof project !== "string" || !PROJECT_NAME.test(project)) return install;
  const hard = await projectTaskCap.hardCap(companyId, project, taskId);
  return hard !== undefined && Number.isSafeInteger(hard) && hard >= 0 && hard < install ? hard : install;
}

/** A project's own per-task limit (micros) for a task or a start: the project is the task row's (which must be this company's and agree with a name the request gives), else the request's. Throws when it is unknown or the setting cannot be read. */
async function projectLimitOf(read: ProjectTaskCap, companyId: string, task: Awaited<ReturnType<typeof readTask>>, projectName: string | undefined, taskId?: string): Promise<number | undefined> {
  const project = task === undefined ? projectName : task.project;
  const agreed = task === undefined || (task.companyId === companyId && (projectName === undefined || projectName === task.project));
  if (!agreed || typeof project !== "string" || !PROJECT_NAME.test(project)) throw new Error("the task's project is unknown");
  const limit = await read(companyId, project, taskId);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error("the project's limit is not readable");
  return limit;
}

/**
 * THE cap one task is held to: its maximum (`taskMaximumOf`), lowered to the limit frozen on the task when its plan was approved (`taskLimitMicros`, derived from the approved plan's estimate: pricing review PR 12). The admission,
 * the per-run stop, the owner's round, automatic fixing, the reviewers, the task header and the plan tab all read this one figure, and the gateway's task row enforces the same number (the task token carries it). A task
 * whose plan is not yet approved, or whose plan has no estimate, has its maximum. `project` is true only when the project's own limit is what binds.
 */
export async function taskCapOf(deps: { store: DocumentStore; settings: HostedAdmissionSettings; projectTaskCap?: ProjectTaskCap | undefined }, companyId: string, taskId: string, projectName?: string): Promise<{ micros: number; project: boolean }> {
  const maximum = await taskMaximumOf(deps, companyId, taskId, projectName);
  const task = await readTask({ store: deps.store }, taskId);
  const limit = task?.companyId === companyId ? task.taskLimitMicros : undefined;
  return limit !== undefined && Number.isSafeInteger(limit) && limit >= 0 && limit < maximum.micros ? { micros: limit, project: false } : maximum;
}

/**
 * L4-TA6: the cap one task is held to now, in dollars, for the flow's `taskCapUsd` (automatic fixing holds its rounds to it): the very value Admission, the per-run stop and the owner's round read (`taskCapOf`: the install's
 * task cap lowered to the project's own per-task limit), read fresh on every call for ONE company. No caps on this install (`settings` undefined), a task of another company, or a project or limit that cannot be read: throws,
 * so the flow asks the owner; it never answers a larger or invented figure.
 */
export function hostedTaskCapUsd(deps: { store: DocumentStore; companyId: string; settings: HostedAdmissionSettings | undefined; projectTaskCap?: ProjectTaskCap | undefined }): (task: { companyId: string; taskId: string; project: string }) => Promise<number> {
  return async (task) => {
    if (deps.settings === undefined || task.companyId !== deps.companyId) throw new Error("the task cap is unavailable");
    const cap = await taskCapOf({ store: deps.store, settings: deps.settings, projectTaskCap: deps.projectTaskCap }, deps.companyId, task.taskId, task.project);
    return cap.micros / 1_000_000;
  };
}

/**
 * LIMIT-001: the figures the worker checks each model call against: the cap the task is held to (`taskCapOf`, whether it is the project's own limit) and the spend booked on it so far, read fresh for ONE company. A spend or a
 * cap that cannot be read, or a task of another company: throws (no limit is stated, and the call is left to the gateway and the per-run stop).
 */
export function hostedTaskLimitFigures(deps: { store: DocumentStore; ledger: Pick<CostLedger, "taskCost">; companyId: string; settings: HostedAdmissionSettings | undefined; projectTaskCap?: ProjectTaskCap | undefined }): (task: { companyId: string; taskId: string; project: string }) => Promise<{ capMicros: number; spentMicros: number; project: boolean }> {
  return async (task) => {
    if (deps.settings === undefined || task.companyId !== deps.companyId) throw new Error("the task limit is unavailable");
    const spent = estimatedTaskSpend(await deps.ledger.taskCost(deps.companyId, task.taskId));
    if (spent.unknown) throw new Error("the task's spend is unavailable");
    const cap = await taskCapOf({ store: deps.store, settings: deps.settings, projectTaskCap: deps.projectTaskCap }, deps.companyId, task.taskId, task.project);
    return { capMicros: cap.micros, spentMicros: spent.micros, project: cap.project };
  };
}

export { UNKNOWN_CALL_HOLD_MICROS };

/**
 * The most any task's limit may be, in dollars: the install's safety net (`taskCapMicros`), lowered to the company's per-task hard cap the gateway enforces when it is known (`ProjectTaskCap.hardCap`). An approved plan or an answer to
 * "Keep going" may raise a task's limit up to it and no further, so every raise is one the gateway honours.
 */
export function hostedTaskMaximumUsd(deps: { companyId: string; settings: HostedAdmissionSettings | undefined; projectTaskCap?: ProjectTaskCap | undefined }): (task: { companyId: string; taskId: string; project: string }) => Promise<number> {
  return async (task) => {
    if (deps.settings === undefined || task.companyId !== deps.companyId) throw new Error("the task cap is unavailable");
    return (await safetyNetMicros(deps.settings.taskCapMicros, deps.projectTaskCap, deps.companyId, task.project)) / 1_000_000;
  };
}

/**
 * The task ceiling of a task's project, in dollars, read fresh (owner decision 2026-12-06): the project's own setting (which folds in the company's default), else the bootstrap, never above the install's safety net. It is what a task
 * starts with, and what a queued task that has not started yet is held to if the project lowered it meanwhile. Throws when the project's setting cannot be read, or for a task of another company.
 */
export function hostedTaskCeilingUsd(deps: { companyId: string; settings: HostedAdmissionSettings | undefined; projectTaskCap?: ProjectTaskCap | undefined }): (task: { companyId: string; project: string }) => Promise<number> {
  return async (task) => {
    if (deps.settings === undefined || task.companyId !== deps.companyId || !PROJECT_NAME.test(task.project)) throw new Error("the task ceiling is unavailable");
    const limit = await deps.projectTaskCap?.(task.companyId, task.project);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error("the project's limit is not readable");
    return Math.min(deps.settings.taskCapMicros, limit ?? TASK_CEILING_BOOTSTRAP_USD * 1_000_000) / 1_000_000;
  };
}

/** The cost ledger a deployed install books into: it keeps holds, so a booked dollar is on the day's load once. */
export function createHostedLedger(deps: { store: DocumentStore; metering: Metering; now?: () => Date }): CostLedger {
  return createCostLedger({ ...deps, holds: createLedgerHolds(deps.store) });
}

/**
 * What a request holds on the company's day, in micros: its dollar estimate; for a task start, its path's planning allowance (a Quick path the small one, any other the full one), never
 * more than the task cap or the day cap; for a model call of unknown cost, `UNKNOWN_CALL_HOLD_MICROS`. Anything else (a machine start) holds nothing and is a gate: it needs the day below its cap.
 */
export function holdMicrosOf(request: AdmissionRequest, estimate: Cost | undefined, settings: HostedAdmissionSettings, taskCapMicros: number): number {
  // A call on the customer's own credential is checked after it runs: it holds one micro, so only a day or task already at its limit refuses it.
  if (request.action === "model.call" && request.ownKey === true) return 1;
  if (estimate !== undefined) return estimate.micros;
  const stop = emergencyStopOn(settings) ? settings.companyDayCapMicros : Number.MAX_SAFE_INTEGER;
  if (request.action === "task.start") {
    // The limit the task starts with (the start quote's `planningAllowanceMicros`, the task ceiling); the task's own cap (the ceiling) when the flow sent none.
    const allowance = request.taskStart?.planningAllowanceMicros;
    return Math.min(typeof allowance === "number" && Number.isSafeInteger(allowance) && allowance > 0 ? allowance : taskCapMicros, taskCapMicros, stop);
  }
  if (request.action === "model.call") return Math.min(UNKNOWN_CALL_HOLD_MICROS, stop);
  return 0;
}

/**
 * The condition a task's total must still meet at commit: room for what is asked above its priced floor AND the part of its spend counted at the unknown-call hold, with nothing unpriced added since it was read
 * (no held calls: no unpriced entry at all, exactly as before). No total yet is under any cap.
 */
function taskTotalUnderCap(task: Pick<TaskCost, "unpricedEntries" | "heldUnknownMicros" | "estimateMicros">, capMicros: number, asked: number) {
  // ADMISSION-SAFETY: a pending broker estimate is held against the cap too (`admittedTaskSpend`), and must be what it was when read (an estimate booked meanwhile is decided again).
  const pending = admittedTaskSpend({ micros: 0, currency: undefined, ...task }).pendingMicros;
  const held = task.heldUnknownMicros ?? 0, room = capMicros - held - pending;
  const floor = asked === 0 ? when.lt("micros", room) : when.lte("micros", room - asked);
  const samePending = pending === 0 ? when.or(when.notExists("estimateMicros"), when.eq("estimateMicros", 0)) : when.eq("estimateMicros", pending);
  return when.or(when.absent(), when.and(floor, samePending, held === 0 ? when.eq("unpricedEntries", 0) : when.and(when.eq("heldUnknownMicros", held), when.eq("unpricedEntries", task.unpricedEntries))));
}

/**
 * The staff emergency stop's refusal for a request that asks `asked` micros of the company's day, or undefined. Only an install with the stop on reads the day at all: with it off (the default) the day is
 * neither read (an unreadable day row cannot block a start) nor limited. A day that cannot be read as dollars refuses (spend unknown), never guesses.
 */
async function emergencyStopRefusal(store: DocumentStore, settings: HostedAdmissionSettings, companyId: string, day: string, asked: number): Promise<AdmissionDecision | undefined> {
  if (installStopped(settings)) return refuse("install_paused", EMERGENCY_STOP_WORDS);
  if (!emergencyStopOn(settings)) return undefined;
  const load = await readDayLoad(store, companyId, day);
  if (load === "unknown") return refuse("spend_unknown", SPEND_UNKNOWN);
  return load + asked <= settings.companyDayCapMicros ? undefined : refuse("company_day_cap", COMPANY_DAY_CAP_REACHED);
}

/** The steps that keep the company's day: the request's hold (a reservation id is given when it holds something) under the stop's cap, or a day check; with the stop off a hold is added to the day's load with no condition and a gate writes nothing. */
function dayItemsOf(settings: HostedAdmissionSettings, hold: Omit<HoldRequest, "reservationId" | "capMicros"> & { reservationId: string | undefined }): TransactItem[] {
  const stop = emergencyStopOn(settings) ? settings.companyDayCapMicros : undefined;
  if (hold.reservationId === undefined) return stop === undefined ? [] : [{ kind: "check", key: companyDayKey(hold.companyId, hold.day), condition: dayRoomCondition(stop, 0) }];
  return holdItems({ ...hold, reservationId: hold.reservationId, capMicros: stop });
}

/** The staging admission (see the file comment). */
export function createHostedAdmission(options: HostedAdmissionOptions): Admission {
  const { settings, ledger, store } = options;
  // Any well-formed company id of its own; the implicit laptop company never.
  const isAllowed = (companyId: string): boolean => OrgIdSchema.safeParse(companyId).success && companyId !== IMPLICIT_COMPANY_ID;

  /**
   * The decision and, when allowed, the steps that take its hold and keep both caps at commit, with the reservation id when it holds something. Any spend that cannot be read as dollars
   * refuses.
   */
  async function decide(request: AdmissionRequest): Promise<{ decision: AdmissionDecision; items: TransactItem[] }> {
    if (typeof request?.companyId !== "string" || !isAllowed(request.companyId)) return { decision: refuse("company_not_allowed", COMPANY_NOT_ALLOWED), items: [] };
    const companyId = request.companyId;
    const estimate: Cost | undefined = request.estimate?.cost;
    if (estimate !== undefined && (estimate === null || typeof estimate !== "object" || estimate.currency !== "USD" || !Number.isSafeInteger(estimate.micros) || estimate.micros < 0)) {
      return { decision: refuse("spend_unknown", SPEND_UNKNOWN), items: [] };
    }
    if (typeof request.idempotencyKey !== "string" || request.idempotencyKey === "") return { decision: refuse("spend_unknown", SPEND_UNKNOWN), items: [] };
    const taskId = request.subject?.type === "task" && typeof request.subject.id === "string" && request.subject.id !== "" ? request.subject.id : undefined;
    // L2-5 (b): the task's cap (the install's, or its project's own per-task limit when lower). A limit that cannot be read refuses.
    let taskCap: { micros: number; project: boolean } = { micros: settings.taskCapMicros, project: false };
    if (taskId !== undefined) {
      try { taskCap = await taskCapOf({ store, settings, projectTaskCap: options.projectTaskCap }, companyId, taskId, request.projectName); }
      catch { return { decision: refuse("spend_unknown", SPEND_UNKNOWN), items: [] }; }
    }
    const asked = holdMicrosOf(request, estimate, settings, taskCap.micros);
    // Within a cap: spend plus what is held AT MOST the cap. A task's booked spend holding nothing more needs it BELOW the task cap; the day holding nothing more (a machine start of work
    // already admitted, whose own hold may be what fills the day) needs it at most AT the day cap.
    const fits = (spent: number, cap: number): boolean => (asked === 0 ? spent < cap : spent + asked <= cap);
    const at = options.now();
    const day = utcDayOf(at);
    const dayRefusal = await emergencyStopRefusal(store, settings, companyId, day, asked);
    if (dayRefusal !== undefined) return { decision: dayRefusal, items: [] };
    // A task start's hold is the task's own: the task's booked usage draws it down (the total names it).
    const ownsHold = asked > 0 && request.action === "task.start" && taskId !== undefined;
    const reservationId = asked > 0 ? reservationIdOf(companyId, request.idempotencyKey) : undefined;
    const items = dayItemsOf(settings, { companyId, reservationId, action: request.action, taskId: ownsHold ? taskId : undefined, day, micros: asked, nowSeconds: Math.floor(at.getTime() / 1000), holdSeconds: ownsHold ? TASK_HOLD_SECONDS : CALL_HOLD_SECONDS });
    if (taskId !== undefined) {
      const task = await ledger.taskCost(companyId, taskId);
      // The task's spend as a cap reads it: its priced floor plus its unpriced calls counted at the unknown-call hold (an estimate). Only an unpriced entry no hold covers makes it unknown.
      // ADMISSION-SAFETY: a pending broker estimate (a run whose usage never arrived) is held against the cap as well, never shown as spent: the refusal's figures say only what was really spent.
      const spent = admittedTaskSpend(task);
      if (spent.unknown) return { decision: refuse("spend_unknown", SPEND_UNKNOWN), items: [] };
      if (!fits(spent.micros, taskCap.micros)) return { decision: taskCapRefusal(taskCap.project, shownFigures(spent, taskCap.micros)), items: [] };
      const totalKey = { pk: costPartition(companyId, taskId), sk: "TOTAL" };
      const underCap = taskTotalUnderCap(task, taskCap.micros, asked);
      items.push(ownsHold
        ? {
          kind: "update", key: totalKey, condition: underCap,
          ops: [
            change.setIfAbsent("entityType", "COST_TOTAL"), change.setIfAbsent("taskId", taskId), change.setIfAbsent("companyId", companyId),
            change.setIfAbsent("micros", 0), change.setIfAbsent("entries", 0), change.setIfAbsent("unpricedEntries", 0), change.set("holdId", reservationId!),
          ],
        }
        : { kind: "check", key: totalKey, condition: underCap });
    }
    return { decision: reservationId === undefined ? { allowed: true } : { allowed: true, reservationId }, items };
  }

  /**
   * An earlier ask with the same key took its hold: while it is open, the same decision and nothing held again. Once it was settled or given back, the key's allowance is spent: the ask is
   * refused (a new ask needs a new key), never answered "allowed" with nothing held.
   */
  const heldBefore = async (request: AdmissionRequest): Promise<AdmissionDecision | undefined> => {
    if (typeof request?.companyId !== "string" || !isAllowed(request.companyId) || typeof request.idempotencyKey !== "string" || request.idempotencyKey === "") return undefined;
    const reservationId = reservationIdOf(request.companyId, request.idempotencyKey);
    const held = await holdStateOf(store, reservationId);
    if (held === undefined) return undefined;
    return held.state === "open" ? { allowed: true, reservationId } : refuse("reservation_closed", RESERVATION_CLOSED);
  };

  const runStopWired = options.runStopWired === true;
  async function publicPoolRefusal(company: string, action: AdmissionRequest["action"]): Promise<AdmissionDecision | undefined> {
    try {
      const pool = readPublicPool(await store.get(PUBLIC_POOL));
      const room = publicRoom(pool, company, options.now().getTime());
      if ((action === "task.start" || action === "queue.start" || action === "machine.start") && room <= STOP_MARGIN && !pool.leases.some((hold) => hold.companyId === company)) {
        return refuse("machine_time_exceeded", "The daily public machine limit has been reached. Try again after midnight UTC.");
      }
    } catch {
      return refuse("install_paused", PUBLIC_PAUSED);
    }
    return undefined;
  }

  // Ask BEFORE replaying a live hold, including on a warm machine. A public cap
  // reader succeeds only on a fresh signed funding decision, even for BYOK.
  async function publicRefusal(request: AdmissionRequest): Promise<AdmissionDecision | undefined> {
    const company = request?.companyId;
    if (!isPublicCompany(company)) return undefined;
    if (request.action === "automation.run" || request.action === "autofix.base-merged") return refuse("forbidden", PUBLIC_BACKGROUND);
    const paused = refuse("install_paused", PUBLIC_PAUSED);
    if (!runStopWired || options.publicRuns !== true || options.projectTaskCap?.hardCap === undefined) return paused;
    const poolRefusal = await publicPoolRefusal(company, request.action);
    if (poolRefusal !== undefined) return poolRefusal;
    return publicFundingRefusal(request, options.projectTaskCap.hardCap);
  }

  async function publicFundingRefusal(request: AdmissionRequest, hardCap: NonNullable<ProjectTaskCap["hardCap"]>): Promise<AdmissionDecision | undefined> {
    const company = request.companyId;
    const paused = refuse("install_paused", PUBLIC_PAUSED);
    try {
      const taskId = request.subject?.type === "task" ? request.subject.id : undefined;
      let project = request.projectName;
      if (taskId !== undefined && project === undefined) {
        const task = await readTask({ store }, taskId);
        if (task?.companyId !== company) return paused;
        project = task.project;
      }
      if (project === undefined || !/^[a-z][a-z0-9-]{0,62}$/u.test(project)) return paused;
      const proof = request.action === "machine.start" && request.subject?.type === "workspace" ? `workspace:${request.subject.id}` : taskId;
      const cap = await hardCap(company, project, proof);
      if (cap !== undefined && (!Number.isSafeInteger(cap) || cap <= 0)) return paused;
      return undefined;
    } catch {
      return refuse("trial_locked", "Rovara could not confirm funding. Check the workspace AI balance or validate your own key.");
    }
  }

  return {
    // A held day cap with usage booking (see the file comment), and a run stopped at its cap: only when the per-run stop is wired.
    enforcesCost: runStopWired,
    async admit(request) {
      const refusal = await publicRefusal(request);
      if (refusal !== undefined) return refusal;
      // Work with no one present starts only where a run is also stopped at its cap (until then unattended triggers stay off).
      if (request?.action === "automation.run" && !runStopWired) return refuse("run_stop_not_wired", RUN_STOP_NOT_WIRED);
      // A model run about to be dispatched (the per-run stop's gate): holds nothing, refused where the stop would stop it at once.
      if (request?.action === RUN_START_ACTION) return runStartDecision({ store, ledger, settings, now: options.now, projectTaskCap: options.projectTaskCap, nextCallMicros: options.nextCallMicros }, request, isAllowed);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const earlier = await heldBefore(request);
        if (earlier !== undefined) return earlier;
        const { decision, items } = await decide(request);
        // A refusal, or a gate that holds nothing, writes nothing.
        if (!decision.allowed || decision.reservationId === undefined) return decision;
        if ((await store.transact(items)).applied) return decision;
        // Lost to the same key (its hold is there now: answered above on the next turn) or to another hold that filled the day (decided again).
      }
      throw new Error("the spend hold could not be taken");
    },
    async stage(request) {
      const refusal = await publicRefusal(request);
      if (refusal !== undefined) return { decision: refusal, items: [] };
      if (request?.action === "automation.run" && !runStopWired) return { decision: refuse("run_stop_not_wired", RUN_STOP_NOT_WIRED), items: [] };
      const earlier = await heldBefore(request);
      if (earlier !== undefined) return { decision: earlier, items: [] };
      const { decision, items } = await decide(request);
      return { decision, items: decision.allowed ? items : [] };
    },
    // What the work cost: a dollar figure is kept (less what booked usage drew already); anything else keeps the whole hold, never $0.
    async settle(reservationId, actual) {
      const cost = actual?.cost;
      const actualMicros = cost !== undefined && cost !== null && cost.currency === "USD" && Number.isSafeInteger(cost.micros) && cost.micros >= 0 ? cost.micros : undefined;
      await closeHold(store, reservationId, { kind: "settle", actualMicros }, options.now);
    },
    async release(reservationId) {
      await releaseOrKeep(store, reservationId, options.now);
    },
  };
}

export const RESERVATION_CLOSED = "This request's spending allowance was already used or given back. Ask again as a new request.";
export const RUN_STOP_NOT_WIRED = "This install does not stop a run at its spending limit yet, so nothing is started on its own.";

/** Where a task's run stands against the caps, for the per-run stop: `within`, or the cap it reached (or `spend_unknown` when its spend cannot be read as dollars). */
export type RunSpendState = "within" | SpendStopCode;

/**
 * The per-run stop's reading (lane core-money-stop), after each booking of a run's usage and before each model run is dispatched:
 *   - the task's booked spend at or past the task cap: `task_cap`, or `project_task_cap` when the cap that bound is the project's own per-task limit (W-STOP: its own stop and words);
 *   - the company's day at or past its cap (booked dollars, what settles kept and the open holds of the day): `company_day_cap`, unless the task's own open hold still has room (what it
 *     spends there was promised to it when it started, so another task's hold never stops it);
 *   - spend that cannot be read as dollars (the task's or the day's), or a read that fails: `spend_unknown` (fails closed).
 */
export async function runSpendState(deps: RunSpendDeps, companyId: string, taskId: string, projectName?: string): Promise<RunSpendState> {
  return (await runSpendReading(deps, companyId, taskId, projectName)).state;
}

type RunSpendDeps = { store: DocumentStore; ledger: Pick<CostLedger, "taskCost">; settings: HostedAdmissionSettings; now: () => Date; projectTaskCap?: ProjectTaskCap | undefined; nextCallMicros?: NextCallReader | undefined };
/** `runSpendState` and, when it is the task's own cap that was reached, what the task had spent and that cap (micro-dollars), so the stop can say them. */
export interface RunSpendReading {
  state: RunSpendState;
  /** Only with `spend_unknown`: the cause was a read of the gateway that FAILED (`isReadFailure`: no answer in time, a dropped connection, a 5xx), not a figure that was read and is unusable. Asked again; the money stays fail closed. */
  readFailed?: true;
  figures?: SpendFigures;
  /** A run within every limit also reports what the task had spent and the limit it is held to (the task's own: the project's when lower), so the 75% and 90% warnings can be said (money-warning.ts). */
  taskFigures?: SpendFigures;
}
/**
 * The most the task's NEXT call can cost, for the pre-call check (LIMIT-001): undefined where this install has no bound reader wired (it has no pre-call check; the backstop holds), "unknown" where the reader fails, says nothing, or the task's project cannot
 * be told (never a guess: the run then stops as unknown spend). The bound is read for the task's own project (the one it runs in), so that project's model choice and rates apply, with the task's own change of its models (a person's choice for it).
 */
async function nextCallOf(deps: RunSpendDeps, companyId: string, taskId: string, projectName: string | undefined): Promise<number | "unknown" | "read_failed" | undefined> {
  if (deps.nextCallMicros === undefined) return undefined;
  const record = await readTask({ store: deps.store }, taskId);
  const project = projectName ?? record?.project;
  // MONEY-READ: a bound whose gateway read got NO answer is a read failure (asked again when the run is redelivered); any other bound that cannot be had is unknown spend (stopped at once).
  const next = project === undefined ? undefined : await deps.nextCallMicros(companyId, project, record?.modelChange, taskId).catch((error: unknown) => (isReadFailure(error) ? "read_failed" as const : undefined));
  return next ?? "unknown";
}

export async function runSpendReading(deps: RunSpendDeps, companyId: string, taskId: string, projectName?: string): Promise<RunSpendReading> {
  const state = (value: RunSpendState): RunSpendReading => ({ state: value });
  try {
    const task = await deps.ledger.taskCost(companyId, taskId);
    // ADMISSION-SAFETY: the run-start check and the per-run stop hold a pending broker estimate against the limit (`admittedTaskSpend`); every figure shown is the real spend only (`shownFigures`).
    const spent = admittedTaskSpend(task);
    if (spent.unknown) return state("spend_unknown");
    // L2-5 (b): the task's cap is its project's own per-task limit when that is lower (read now, so a lowered limit stops the run at its next booking); unreadable is spend unknown.
    const taskCap = await taskCapOf(deps, companyId, taskId, projectName);
    // `nextMicros`: the pre-call check made the stop (the estimate of the next call, before anything more was spent), so the words say "before starting", never "reached".
    const shown = shownFigures(spent, taskCap.micros);
    const reached = (nextMicros?: number): RunSpendReading => ({ state: taskCap.project ? "project_task_cap" : "task_cap", ...(shown === undefined ? {} : { figures: { ...shown, ...(nextMicros === undefined || nextMicros <= 0 ? {} : { nextMicros }) } }) });
    const within = (): RunSpendReading => ({ state: "within", taskFigures: { spentMicros: spent.micros - spent.pendingMicros, limitMicros: taskCap.micros } });
    // The backstop: the booked spend is already at or past the limit.
    if (spent.micros >= taskCap.micros) return reached();
    // LIMIT-001, the pre-call check: the spend so far plus the most the NEXT call can cost would pass the limit, so the call is not made (a limit smaller than one call makes none). A bound that cannot be had is unknown spend and fails closed.
    const next = await nextCallOf(deps, companyId, taskId, projectName);
    if (next === "unknown") return state("spend_unknown");
    if (next === "read_failed") return { state: "spend_unknown", readFailed: true };
    if (next !== undefined && spent.micros + next > taskCap.micros) return reached(next);
    // No daily limit exists for a customer; the staff emergency stop stops every run. Off (the default), the day is not read at all.
    if (installStopped(deps.settings)) return state("install_paused");
    if (!emergencyStopOn(deps.settings)) return within();
    const load = await readDayLoad(deps.store, companyId, utcDayOf(deps.now()));
    if (load === "unknown") return state("spend_unknown");
    if (load < deps.settings.companyDayCapMicros) return within();
    // The task's own hold counts only when it is this company's and on today (a hold of an earlier day promised nothing on this one).
    const total = await deps.store.get({ pk: costPartition(companyId, taskId), sk: "TOTAL" });
    const holdId = total?.["holdId"];
    return companyOfReservation(holdId) === companyId && (await openHoldRoom(deps.store, holdId, utcDayOf(deps.now()))) > 0 ? within() : state("company_day_cap");
  } catch (error) {
    return isReadFailure(error) ? { state: "spend_unknown", readFailed: true } : state("spend_unknown");
  }
}

/**
 * ADMISSION-SAFETY: the figures a task-limit stop may SHOW: the real spend and the limit, and only when the real spend alone explains the stop. A stop that a pending broker estimate helped bring carries no figures (it reads
 * "reached this task's spending limit"; the page shows the estimate apart as "estimate pending"), so an estimate is never shown as spent and a stop never says "spent $0.29" against a $10 limit it calls reached.
 */
function shownFigures(spent: { micros: number; pendingMicros: number }, limitMicros: number): SpendFigures | undefined {
  const real = spent.micros - spent.pendingMicros;
  return spent.pendingMicros === 0 || real >= limitMicros ? { spentMicros: real, limitMicros } : undefined;
}

/** The run-start check (the per-run stop's gate): holds nothing, and refuses a model run the stop would stop at once. */
async function runStartDecision(deps: RunSpendDeps, request: AdmissionRequest, isAllowed: (companyId: string) => boolean): Promise<AdmissionDecision> {
  if (typeof request.companyId !== "string" || !isAllowed(request.companyId)) return refuse("company_not_allowed", COMPANY_NOT_ALLOWED);
  const taskId = request.subject?.type === "task" && typeof request.subject.id === "string" && request.subject.id !== "" ? request.subject.id : undefined;
  if (taskId === undefined) return refuse("spend_unknown", SPEND_UNKNOWN);
  const reading = await runSpendReading(deps, request.companyId, taskId, request.projectName);
  if (reading.state === "within") return { allowed: true };
  // A read of the gateway that FAILED (no answer in time) is its own refusal, so the dispatcher asks again before it stops the run (money-stop.ts `SPEND_READ_RETRIES`); a figure that was read and is unusable stays `spend_unknown` and stops at once.
  if (reading.state === "spend_unknown" && reading.readFailed === true) return refuse("spend_read_failed", SPEND_READ_FAILED_STOP_REASON);
  // The staff emergency stop has its own plain words and its own kind (`install_paused`), not the daily limit's.
  return runStopRefusal(reading.state, reading.figures);
}

/** The refusal of a model run the per-run stop would stop at once. */
const runStopRefusal = (state: SpendStopCode, figures?: SpendFigures): AdmissionDecision =>
  state === "task_cap" || state === "project_task_cap" ? taskCapRefusal(state === "project_task_cap", figures) : state === "company_day_cap" ? refuse("company_day_cap", COMPANY_DAY_CAP_REACHED) : state === "install_paused" ? refuse("install_paused", EMERGENCY_STOP_WORDS) : refuse("spend_unknown", SPEND_UNKNOWN);

/** The provider an estimate of a stopped run's unreported usage is booked under (its own meter charges the estimate itself). */
export const UNFLUSHED_ESTIMATE_PROVIDER = "rovara-unflushed-estimate";
/** The entry id of that estimate: one per run, so a second try books nothing more, and the run then counts as booked (`runsOwed`). */
export const unflushedEntryId = (operationId: string): string => `usage:${operationId}:unflushed`;

/** SPEND-UNREPORTED-RUN: the provider a $0 settlement of an ended run with no usage report is booked under (it adds nothing to the total; it makes the run count as booked). */
export const UNREPORTED_SETTLE_PROVIDER = "rovara-unreported-settle";
/** The model id of a settlement booked at the gateway's actual figure (`settleFromGateway`): a run with such an entry is closed to later worker reports. */
export const GATEWAY_ACTUAL_MODEL_ID = "gateway-actual";
/** NO-KEY-RUN-SETTLE: the model id of the $0 settlement of a run the broker never issued a model key for (`core/model-gateway/key-issues.ts`). */
export const NO_KEY_MODEL_ID = "no-key";
/**
 * The ONE entry id a run is settled under, whichever way (a $0 marker, the gateway's actual, or the hold's room as an estimate): the company's once-guard is then the mutual exclusion between the settlers, so a run is never
 * counted twice by two of them (never an estimate AND an actual). The run then counts as booked (`ENTRY#usage:<run>:`). `unflushedEntryId` is the id earlier releases booked an estimate under, still read.
 */
export const unreportedSettleEntryId = (operationId: string): string => `usage:${operationId}:settled`;

/** The entries of one task's partition under a sort prefix, every page (a run's own bookings are few; more than `ENTRY_PAGES_MAX` pages is an error, never a partial read). */
const ENTRY_PAGES_MAX = 20;
async function entriesUnder(store: DocumentStore, companyId: string, taskId: string, prefix: string): Promise<StoredDocument[]> {
  const found: StoredDocument[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < ENTRY_PAGES_MAX; page += 1) {
    const read = await store.query({ pk: costPartition(companyId, taskId), sk: { op: "beginsWith", prefix }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    found.push(...read.items);
    if (read.cursor === undefined) return found;
    cursor = read.cursor;
  }
  throw new Error("the task's entries could not be read in full");
}

/** ESTIMATE-PENDING: the entry id of the gateway's actual figure booked for a run whose settlement was a pending estimate (the settlement id is taken by the estimate, which is then taken out). */
export const resolvedActualEntryId = (operationId: string): string => `usage:${operationId}:resolved`;
/** Our own settlement entries of a run (never the worker's report): the settlement, an earlier release's estimate id, and the actual booked over a pending estimate. */
const ownEntryIds = (operationId: string): ReadonlySet<string> => new Set([unreportedSettleEntryId(operationId), unflushedEntryId(operationId), resolvedActualEntryId(operationId)]);

/** What the worker's own bookings for one run hold: how many there are (its end report(s) and checkpoints) and the dollars the total counts for them, before any settlement of ours. An unpriced entry adds no dollars. */
export async function workerReportOf(store: DocumentStore, companyId: string, taskId: string, operationId: string): Promise<{ entries: number; micros: number }> {
  const report = { entries: 0, micros: 0 };
  const own = ownEntryIds(operationId);
  for (const prefix of [`ENTRY#usage:${operationId}:`, `ENTRY#usage-checkpoint:${operationId}:`]) {
    for (const entry of await entriesUnder(store, companyId, taskId, prefix)) {
      if (typeof entry["entryId"] === "string" && own.has(entry["entryId"])) continue;
      report.entries += 1;
      report.micros += bookedMicrosOf(entry);
    }
  }
  return report;
}
/** What one booked entry holds in dollars: its USD figure, or (a call counted at the unknown-call hold: the gateway's actual figure includes that call too) what it was held at. */
function bookedMicrosOf(entry: StoredDocument): number {
  if (typeof entry["micros"] === "number" && entry["currency"] === "USD") return entry["micros"];
  const held = entry["heldMicros"];
  return typeof held === "number" && Number.isSafeInteger(held) && held > 0 ? held : 0;
}
/** The dollars of `workerReportOf`. */
export async function workerBookedMicros(store: DocumentStore, companyId: string, taskId: string, operationId: string): Promise<number> {
  return (await workerReportOf(store, companyId, taskId, operationId)).micros;
}

/**
 * The flow's money stop on a deployed install, for one company. A run that ended without its usage is settled by the ACTUAL spend the model gateway records for its calls (`settleFromGateway`); nothing is booked as
 * spend for it before that. Only where no actual figure can be had (no gateway reader on this install, or none within the wait) is the hold's room booked as a marked estimate (`keepHoldAsEstimate`,
 * `usage:<operation>:settled`, the same id as the actual's, so the two exclude each other), at most two runs per task (the second brings the task to its cap). A hold of another company is never touched; the booking is under this company.
 */
export function createHostedMoneyStop(deps: { store: DocumentStore; companyId: string; settings?: HostedAdmissionSettings | undefined; projectTaskCap?: ProjectTaskCap | undefined; now: () => Date }, timing: Pick<MoneyStop, "flushWaitMs" | "pollMs" | "sleep"> = {}): MoneyStop {
  // The estimate's own meter: it charges the figure the estimate carries, and nothing draws a hold (the run's hold is closed first).
  const estimates = createCostLedger({
    store: deps.store, now: deps.now, holds: createLedgerHolds(deps.store),
    metering: { async price() { return null; }, async record(entry) { return { cost: entry.usage.provider === UNFLUSHED_ESTIMATE_PROVIDER || entry.usage.provider === UNREPORTED_SETTLE_PROVIDER ? entry.reportedCost ?? null : null, source: "unknown" }; } },
  });
  /** ADMISSION-SAFETY: what the task has left under its limit now, its real spend and its pending estimates counted (0 when at or past it). A cap or spend that cannot be read throws (the settle is tried again later). */
  const roomUnderCap = async (taskId: string): Promise<number> => {
    const cap = (await taskCapOf({ store: deps.store, settings: deps.settings!, projectTaskCap: deps.projectTaskCap }, deps.companyId, taskId)).micros;
    const spent = admittedTaskSpend(await estimates.taskCost(deps.companyId, taskId));
    if (spent.unknown) throw new Error("the task's spend is unavailable");
    return Math.max(0, cap - spent.micros);
  };
  return {
    ...timing,
    async settleUnreported(mark, how, reservationId) {
      // The marker is the run's booked end. `no_call` is a proven $0. `gateway_record` follows the receipts rule: the gateway's own calls are in the total, but nothing proves its record COMPLETE, so the
      // marker is `awaiting_usage` (no dollar figure): the spend reads again when the gateway finalizes (the reader refuses it as unpriced until then). Neither touches a hold.
      // NO-KEY-RUN-SETTLE: `no_key` is a proven $0 (no key was ever issued, so the gateway served no call): the marker, under the one settlement id (so it excludes an estimate or an actual), then the hold is given back.
      const base = { companyId: deps.companyId, entryId: unreportedSettleEntryId(mark.operationId), at: deps.now().toISOString(), taskId: mark.taskId };
      const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      if (how === "gateway_record") await estimates.recordUsage({ ...base, usage: { provider: UNREPORTED_SETTLE_PROVIDER, modelId: "gateway-record", tokens } }, { status: "awaiting_usage" });
      else await estimates.recordUsage({ ...base, usage: { provider: UNREPORTED_SETTLE_PROVIDER, modelId: how === "no_key" ? NO_KEY_MODEL_ID : "no-call", tokens }, reportedCost: { micros: 0, currency: "USD" } });
      if (how === "no_key" && companyOfReservation(reservationId) === deps.companyId) await closeHold(deps.store, reservationId, { kind: "release" }, deps.now);
    },
    async planUnflushed(reservationId, mark) {
      const covered = (await deps.store.query({ pk: costPartition(deps.companyId, mark.taskId), sk: { op: "beginsWith", prefix: `ENTRY#usage-charge:${mark.operationId}:` }, limit: 1 })).items.length > 0;
      const ours = companyOfReservation(reservationId) === deps.companyId;
      const hold = await planHoldClose(deps.store, ours ? reservationId : undefined, covered ? { kind: "release" } : { kind: "settle", actualMicros: undefined, estimated: { operationId: mark.operationId } }, deps.now);
      return { items: hold.items, plan: { schemaVersion: 1, at: deps.now().toISOString(), covered, restMicros: 0 } };
    },
    async applyUnflushed(plan, mark) {
      // A task closed with a run lost: what the run spent is UNKNOWN, not a marked $0 (an `awaiting_usage` entry with no dollar figure, as a receipt-covered tail is), so the task's money view says it is not known and the run cost
      // it teaches is partial. The settler is its reconcile owner: a read of the task's spend settles the run when the gateway's actual figure arrives. A plan an earlier release stored with a dollar figure books it as a PENDING
      // estimate (ESTIMATE-PENDING: never spend, never against the task's limit).
      if (!plan.covered && plan.restMicros > 0) {
        await recordPendingEstimate(deps.store, { companyId: deps.companyId, taskId: mark.taskId, entryId: unflushedEntryId(mark.operationId), at: plan.at, provider: UNFLUSHED_ESTIMATE_PROVIDER, modelId: "estimate", micros: plan.restMicros });
        return;
      }
      await estimates.recordUsage({
        companyId: deps.companyId, entryId: unflushedEntryId(mark.operationId), at: plan.at, taskId: mark.taskId,
        usage: { provider: UNFLUSHED_ESTIMATE_PROVIDER, modelId: "unavailable", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      }, { status: "awaiting_usage" });
    },
    async settleFromGateway(reservationId, mark, charge) {
      // Only what the worker's bookings for the run do not hold yet is added: the gateway's record and the worker's reports describe the SAME calls, so adding both would count them twice.
      const added = Math.max(0, charge.actualMicros - await workerBookedMicros(deps.store, deps.companyId, mark.taskId, mark.operationId));
      await estimates.recordUsage({
        companyId: deps.companyId, entryId: unreportedSettleEntryId(mark.operationId), at: deps.now().toISOString(), taskId: mark.taskId,
        usage: { provider: UNREPORTED_SETTLE_PROVIDER, modelId: GATEWAY_ACTUAL_MODEL_ID, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        reportedCost: { micros: added, currency: "USD" },
      }, charge.final ? undefined : { status: "estimated" });
      // The actual figure is in: what the hold still holds goes back (what was booked above drew its share first).
      if (companyOfReservation(reservationId) === deps.companyId) await closeHold(deps.store, reservationId, { kind: "release" }, deps.now);
    },
    async keepHoldAsEstimate(reservationId, mark) {
      // ESTIMATE-PENDING (owner decision 4): only the hold's room, booked as a PENDING estimate under the run's one settlement id (so it excludes an actual, and the run counts as booked): never spend, never against the task's
      // limit, never on the company's day, drawn from no hold. The hold is then given back. It stays pending until the run's real figures arrive or the run is proven to have had no key (`resolveEstimate`).
      const ours = companyOfReservation(reservationId) === deps.companyId;
      const room = ours ? await openHoldRoom(deps.store, reservationId) : 0;
      // ADMISSION-SAFETY: the hold is given back below, so a LATER unknown run of the task finds no room to estimate. Pending $0 for it would let the task start run after run while each one's spend stays unknown (admission
      // counts pending estimates, `admittedTaskSpend`). A run with no hold room left is therefore estimated at what the task has left under its limit now (its real spend and the estimates already pending counted): the task
      // is then held at its limit until a real figure is known, or a person raises the limit. Pending, never spend (owner decision 4). An install with no caps (`settings` undefined) estimates the hold's room only.
      const micros = room > 0 || deps.settings === undefined ? room : await roomUnderCap(mark.taskId);
      await recordPendingEstimate(deps.store, { companyId: deps.companyId, taskId: mark.taskId, entryId: unreportedSettleEntryId(mark.operationId), at: deps.now().toISOString(), provider: UNFLUSHED_ESTIMATE_PROVIDER, modelId: "hold-estimate", micros });
      if (ours) await closeHold(deps.store, reservationId, { kind: "release" }, deps.now);
    },
    async resolveEstimate(mark, resolution) {
      // The gateway's own record of the run: what the worker's bookings do not hold yet is booked as spend (once, under its own id), then the estimate is taken out. A late worker report, or a run proven to have had no key,
      // only takes the estimate out (the report is already in the total; no key means no call).
      if (resolution.kind === "gateway_actual") {
        const added = Math.max(0, resolution.actualMicros - await workerBookedMicros(deps.store, deps.companyId, mark.taskId, mark.operationId));
        await estimates.recordUsage({
          companyId: deps.companyId, entryId: resolvedActualEntryId(mark.operationId), at: deps.now().toISOString(), taskId: mark.taskId,
          usage: { provider: UNREPORTED_SETTLE_PROVIDER, modelId: GATEWAY_ACTUAL_MODEL_ID, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
          reportedCost: { micros: added, currency: "USD" },
        }, resolution.final ? undefined : { status: "estimated" });
      }
      for (const entryId of [unreportedSettleEntryId(mark.operationId), unflushedEntryId(mark.operationId)]) {
        await resolvePendingEstimate(deps.store, { companyId: deps.companyId, taskId: mark.taskId, entryId, resolution: resolution.kind, at: deps.now().toISOString() });
      }
    },
  };
}

/** Whether the queue cancel path's fast relay (lane L9, the State table stream to the outbox relay) is deployed: the infra sets this variable to `on` with it (infra/lib/core-engine.ts, packed as `rl`). The name is the contracts' constant. */
export { CORE_OUTBOX_STREAM_RELAY_VARIABLE };
/**
 * Whether the per-run stop is wired on this function: the infrastructure sets `ROVARA_CORE_OUTBOX_STREAM_RELAY=on` (packed `rl`, infra/lib/core-engine.ts) on the broker and the dispatcher, because the whole path
 * that stops a run at its cap is deployed with it (the cancel staged in the outbox, relayed by the State stream through the developer task notifier and by the 1-minute backstop schedule, delivered to the worker by the
 * dispatcher; a silent worker is ended by the run-watch sweep). Absent or anything but `on`: false, so `automation.run` stays refused (`run_stop_not_wired`); Stop and close still mark a run whose end is late as unflushed, and its actual figure is settled from the
 * gateway's record on the next spend read (the hold stays open until then).
 */
export function runStopWiredFrom(env: NodeJS.ProcessEnv): boolean {
  return env[CORE_OUTBOX_STREAM_RELAY_VARIABLE]?.trim() === "on";
}

/**
 * Whether a model run of the task has its figure booked: an end report or an estimate (`usage:<run>:...`; a checkpoint is not an end, `usage-checkpoint:`). A run lost before its usage arrived
 * (`usageUnflushed`) is booked only by its own settlement (`usage:<run>:settled`: its actual spend, its estimate or a proven nothing) or an estimate an earlier release booked (`usage:<run>:unflushed`): a partial report that reached the broker
 * before it was lost does not make it reported in full.
 */
export async function runIsBooked(store: DocumentStore, companyId: string, taskId: string, run: Pick<OperationRecord, "id" | "usageUnflushed">): Promise<boolean> {
  if (run.usageUnflushed === true) {
    const [settled, kept] = await Promise.all([unreportedSettleEntryId(run.id), unflushedEntryId(run.id)].map((id) => store.get({ pk: costPartition(companyId, taskId), sk: `ENTRY#${id}` })));
    // The `unflushed` id is an estimate an earlier release booked, or the unknown marker a close left (`awaiting_usage`): the marker is no figure, so the run still owes its settlement.
    return settled !== undefined || (kept !== undefined && kept["chargeStatus"] !== "awaiting_usage");
  }
  return (await store.query({ pk: costPartition(companyId, taskId), sk: { op: "beginsWith", prefix: `ENTRY#usage:${run.id}:` }, limit: 1 })).items.length > 0;
}

/** The most of a task's runs `runsOwed` reads the ledger for; a task with more unfinished or failed runs is taken as owing. */
const OWED_RUNS_MAX = 50;

/**
 * Whether a run of the task may have spent without its usage being booked: a model run (any step but the checks) that did not succeed and has no booked usage entry. Its worker reports
 * usage only at the end of a run, so a run stopped, closed, lost or still going has none yet. Anything that cannot be read is taken as owing.
 */
export async function runsOwed(store: DocumentStore, companyId: string, taskId: string): Promise<boolean> {
  try {
    const task = await readTask({ store }, taskId);
    if (task === undefined) return false;
    if (task.companyId !== companyId) return true;
    const runs = (await workspaceOperations({ store, companyId }, task.workspaceId))
      .filter((operation) => operation.kind === "task" && operation.workflowMode !== "CHECKS" && operation.status !== "SUCCEEDED");
    if (runs.length > OWED_RUNS_MAX) return true;
    for (const run of runs) {
      if (!await runIsBooked(store, companyId, taskId, run)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Gives a hold back, except a task's own hold while a run of the task may have spent without its usage booked (`runsOwed`): that one is settled with the actual unknown, so it keeps what it
 * still holds (never $0 for a run whose spend was not reported).
 */
export async function releaseOrKeep(store: DocumentStore, reservationId: unknown, now: () => Date): Promise<void> {
  const held = await holdStateOf(store, reservationId);
  if (held === undefined || held.state !== "open") return;
  const keep = held.taskId !== undefined && await runsOwed(store, held.companyId, held.taskId);
  await closeHold(store, reservationId, keep ? { kind: "settle", actualMicros: undefined } : { kind: "release" }, now);
}

/** The admission's own sweep (the `admission-hold-sweep` job): gives back the company's holds that are past their time. */
export function createHostedHoldSweep(deps: { store: DocumentStore; companyId: OrgId; now: () => Date }): CoreService {
  return {
    async pass({ budgetMs }) {
      return await sweepExpiredHolds(deps.store, deps.companyId, { budgetMs, now: deps.now, close: (reservationId) => releaseOrKeep(deps.store, reservationId, deps.now) });
    },
  };
}

// ---- metering

/**
 * What a model no table prices is charged, per million tokens (USD micros): a cautious fixed price (a top-tier frontier model's list price; not the catalog's maximum). Never $0: an
 * unknown model is assumed expensive, so a cap holds back rather than letting it run free (DEC 172/216).
 */
export const UNKNOWN_MODEL_PRICE: ModelPrice = Object.freeze({
  inputMicrosPerMillionTokens: BROKER_UNKNOWN_MODEL_RATES.input,
  outputMicrosPerMillionTokens: BROKER_UNKNOWN_MODEL_RATES.output,
  cacheReadMicrosPerMillionTokens: BROKER_UNKNOWN_MODEL_RATES.cacheRead,
  cacheWriteMicrosPerMillionTokens: BROKER_UNKNOWN_MODEL_RATES.cacheWrite,
});

/** The rate quote of a company's source for one model, or undefined (no reader, no quote: the table prices). */
export type HostedRateQuote = (companyId: string, model: string) => Promise<RateQuoteV1 | undefined>;

/** The usages a booking names that are no model's: an unreadable report and an estimate of a stopped run. They have no gateway rate. */
const isInternalUsage = (provider: string): boolean => provider.startsWith("rovara-") && provider !== "rovara-route";

/**
 * What a CAP or hold must assume for a Claude model served through the gateway: never below the geography profile (`us.`) row the gateway can settle at, and cache writes at the 1 hour rate (twice the input
 * rate), which the catalog's single write rate (5 minutes) leaves out. Only holds and caps read this, and only because no company is known there to read a source-bound quote for; it is never a floor on a booked
 * usage, so it cannot raise a figure the worker priced exactly (a company's own key, say).
 */
function gatewayCapPrice(model: { provider: string; modelId: string }, price: ModelPrice): ModelPrice {
  if (!/claude/iu.test(model.modelId) || (model.provider !== "anthropic" && model.provider !== "amazon-bedrock")) return price;
  const profile = model.provider === "anthropic" ? bedrockProfileListPrice(model) : undefined;
  const input = Math.max(price.inputMicrosPerMillionTokens, profile === undefined ? 0 : Math.round(profile.input * 1_000_000));
  const read = price.cacheReadMicrosPerMillionTokens ?? price.inputMicrosPerMillionTokens;
  const write = price.cacheWriteMicrosPerMillionTokens ?? price.inputMicrosPerMillionTokens;
  return {
    inputMicrosPerMillionTokens: input,
    outputMicrosPerMillionTokens: Math.max(price.outputMicrosPerMillionTokens, profile === undefined ? 0 : Math.round(profile.output * 1_000_000)),
    cacheReadMicrosPerMillionTokens: Math.max(read, profile === undefined ? 0 : Math.round(profile.cacheRead * 1_000_000)),
    cacheWriteMicrosPerMillionTokens: Math.max(write, profile === undefined ? 0 : Math.round(profile.cacheWrite * 1_000_000), input * 2),
  };
}

/** No gateway actual, no quote and no table row: the cautious fallback, and a warning that says so (an offered model should never get here: tests/unit/broker-offered-model-prices.test.ts). */
function unknownModelBooking(entry: MeterEntry, warn: (entry: Record<string, unknown>) => void, cautious: (usage: ModelUsage) => Cost): MeterResult {
  warn({ event: "broker.usage_priced_at_fallback", reason: "no gateway actual cost and no price row for the model", provider: entry.usage.provider, modelId: entry.usage.modelId, entryId: entry.entryId, companyId: entry.companyId });
  return { cost: cautious(entry.usage), source: "unknown" };
}

/**
 * The staging meter: the catalog's prices; an unknown model at `UNKNOWN_MODEL_PRICE`. Stateless: the ledger counts each usage once.
 * Task cost truth: a booked usage is priced at the SOURCE-BOUND rate quote of the gateway when one can be read (`options.rateQuote`: the rates the gateway settles it at, with its bands and cache-write rates), else
 * at the table; the worker's own figure still wins when it is higher. Holds and caps (`price`) assume the dearer geography row (`gatewayCapPrice`).
 */
export function createHostedMetering(prices: ModelPrices = createModelPrices({ providers: () => [], catalog: listPricesPerMillion }), options: { rateQuote?: HostedRateQuote | undefined; log?: ((entry: Record<string, unknown>) => void) | undefined } = {}): Metering {
  // The caller's own log sink (the broker root's), never a console call of this file; the company's log helper owns the `companyId` field (a line never carries another company's id). No sink: no line.
  const sink = options.log;
  const warn = (entry: Record<string, unknown>): void => {
    const company = OrgIdSchema.safeParse(entry["companyId"]);
    if (sink !== undefined && company.success) companyLog(company.data, (line) => { sink({ level: "warn", component: "broker", ...line }); })(entry);
  };
  const cautious = (usage: ModelUsage): Cost => ({ micros: costMicrosOf(UNKNOWN_MODEL_PRICE, usage.tokens), currency: "USD" });
  return {
    async price(usage) {
      const found = prices.findCap({ provider: usage.provider, modelId: usage.modelId });
      return found === undefined ? cautious(usage) : { micros: costMicrosOf(found.currency === "USD" ? gatewayCapPrice(usage, found.price) : found.price, usage.tokens), currency: found.currency };
    },
    async record(entry) {
      // One source of price truth: the gateway's own actual cost for these calls (its receipts, priced from its exact catalog rows) is booked as it is, never the broker's table or fallback.
      const actual = (entry as { gatewayActualCost?: Cost }).gatewayActualCost;
      if (actual !== undefined && actual.currency === "USD" && Number.isSafeInteger(actual.micros) && actual.micros >= 0) return { cost: { micros: actual.micros, currency: "USD" }, source: "provider-reported" };
      const found = prices.find({ provider: entry.usage.provider, modelId: entry.usage.modelId });
      const quote = options.rateQuote === undefined || isInternalUsage(entry.usage.provider) ? undefined : await options.rateQuote(entry.companyId, entry.usage.modelId).catch(() => undefined);
      const calls = (entry as { runUsageCalls?: readonly RunUsageCallV1[] }).runUsageCalls?.flatMap((call) => call.usage.state === "available" ? [{ input: call.usage.value.input, output: call.usage.value.output, cacheRead: call.usage.value.cacheRead, cacheWrite: call.usage.value.cacheWrite5m + call.usage.value.cacheWrite1h + call.usage.value.cacheWriteUnknown }] : []);
      const table: MeterResult = quote !== undefined ? { cost: { micros: rateQuoteUsageMicros(quote, entry.usage.tokens, calls), currency: "USD" }, source: "price-table" }
        : found === undefined ? unknownModelBooking(entry, warn, cautious) : { cost: { micros: costMicrosOf(found.price, entry.usage.tokens), currency: found.currency }, source: "price-table" };
      // The provider's own figure is charged when it is the higher dollar amount: a price table that is behind never makes the cost smaller than what was billed.
      const reported = entry.reportedCost;
      const readable = reported !== undefined && reported !== null && reported.currency === "USD" && Number.isSafeInteger(reported.micros) && reported.micros >= 0;
      return readable && table.cost?.currency === "USD" && reported.micros > table.cost.micros ? { cost: { micros: reported.micros, currency: "USD" }, source: "provider-reported" } : table;
    },
  };
}

// ---- identity

/** What membership says about a person (R4's reader): their company and live role. Undefined: not a member of any company. */
export type MembershipOf = (personId: string) => Promise<{ companyId: string; role: OrgRole } | undefined>;

export interface HostedIdentityOptions {
  membershipOf: MembershipOf;
  /** The person's display name (the sign-in record). Undefined: the person is not known. */
  displayNameOf: (personId: string) => Promise<string | undefined>;
  /**
   * L4-GH: the GitHub accounts members linked to themselves (core/people/github-links.ts). With it, the identity point links code host accounts to people (`externalAccounts`): it resolves
   * `{ provider: "github", tenant: "" }` accounts under the asking company and a person's own account (`accountsOf`). Absent: it links none (as before).
   */
  githubLinks?: GithubLinkReader;
}

/** The deployed identity point: names a member of a company; authenticates nothing (Code's sign-in does). */
export function createHostedIdentity(options: HostedIdentityOptions): IdentityProvider {
  const links = options.githubLinks;
  async function getPrincipal(companyId: string, personId: string): Promise<Principal | undefined> {
    if (typeof personId !== "string" || personId === "" || !OrgIdSchema.safeParse(companyId).success) return undefined;
    const membership = await options.membershipOf(personId);
    if (membership === undefined || membership.companyId !== companyId || !OrgRoleSchema.safeParse(membership.role).success) return undefined;
    const displayName = await options.displayNameOf(personId);
    if (displayName === undefined) return undefined;
    return { companyId, personId, displayName, roles: [membership.role], provider: HOSTED_IDENTITY_PROVIDER };
  }
  const githubReaders = links === undefined ? {} : { github: githubIdentityReader({ links, principalOf: getPrincipal }) };
  return {
    capabilities: { interactiveSignIn: false, externalAccounts: links !== undefined },
    async authenticate() {
      return { ok: false, reason: "refused" };
    },
    // L4-GH: a GitHub account is a member only through a link row under THIS company, and the person is then read live in this company (a removed member, or one now in another company, is nobody).
    async resolveExternalAccount(companyId, account) {
      if (links === undefined || account.provider !== GITHUB_LINK_PROVIDER || account.tenant !== "") return undefined;
      const company = OrgIdSchema.safeParse(companyId);
      if (!company.success) return undefined;
      // The one resolver (core/people/connected-identity.ts); a failed read is thrown, as before.
      const identity = answeredOrThrow(await resolveConnectedIdentity(githubReaders, { tool: "github", company: company.data, account: account.accountId }));
      return identity.answer === "linked" ? identity.principal : undefined;
    },
    getPrincipal,
    ...(links === undefined ? {} : {
      async accountsOf(companyId: string, personId: string) {
        const company = OrgIdSchema.safeParse(companyId);
        if (!company.success) return [];
        const accountId = await connectedGithubAccountOf({ accountOf: (c, p) => links.accountOf(c, p), principalOf: getPrincipal }, company.data, personId);
        return accountId === undefined ? [] : [{ provider: GITHUB_LINK_PROVIDER, tenant: "", accountId }];
      },
    }),
  };
}

// ---- the modules

export interface HostedSecurityInputs {
  env: NodeJS.ProcessEnv;
  identity: HostedIdentityOptions;
  /** The meter's prices (tests). Absent: the catalog's. */
  prices?: ModelPrices;
  /** The gateway's rate quote for a company's source and model (task cost truth): the booking floor of a hosted usage. Absent: the table prices. */
  rateQuote?: HostedRateQuote | undefined;
  /** The install's callback signing key, from which the approval proof key is derived (the broker). Absent: the approvers point refuses every proof (the dispatcher). */
  callbackSigningKey?: string;
  /** The root wires the per-run stop (see `HostedAdmissionOptions.runStopWired`). */
  runStopWired?: boolean;
  /**
   * Who may decide a core task as its owner (web task channel C6): the deployment's live owner rule (the task's own person, or a People co-owner, each under the live proof) over this company's own
   * store. Absent: only the task's own person (the dispatcher decides nothing for a person).
   */
  taskOwner?: (input: { companyId: OrgId; store: DocumentStore; principal: Principal; task: { taskId: string; developerId: string; project: string } }) => Promise<boolean>;
  /**
   * Who may decide a core task's document (plan, requirements, design; owner decision 2026-12-11), for the approvers point's own re-check: the one plan rule (`planDeciderOf`, the asker or a co-owner, a maintainer of the project, or a company owner or admin) over this
   * company's own store. Absent: `taskOwner` decides every document.
   */
  planDecider?: (input: { companyId: OrgId; store: DocumentStore; principal: Principal; task: { taskId: string; developerId: string; project: string; ownerKey: string } }) => Promise<boolean>;
  /** L2-5 (b): the project's own per-task limit (see `HostedAdmissionOptions.projectTaskCap`). */
  projectTaskCap?: ProjectTaskCap | undefined;
  /** LIMIT-001: the pre-call bound over the registry's store (see `HostedAdmissionOptions.nextCallMicros`). */
  nextCall?: ((store: DocumentStore, env: NodeJS.ProcessEnv) => NextCallReader | undefined) | undefined;
  /** HW5b: the chat a press may approve a low or medium risk plan in (see `HostedChatApproval`). Absent (the dispatcher): the approvers point takes the page's proof alone. */
  chat?: HostedChatApproval | undefined;
  /** The caller's own log sink: the meter's warning when a usage is booked at the cautious fallback (no gateway actual, no price row). Absent: no line. */
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

/**
 * The step 5 modules, in build order (metering before admission, which reads the ledger over the registry's store and meter). The admission module refuses to build without an allow-list,
 * so the whole registry is refused (the switch then serves nothing) rather than run with every company let in.
 */
export function hostedSecurityModules(inputs: HostedSecurityInputs): CoreAdapterModule[] {
  return [
    coreAdapter({ point: "metering", name: "hosted-price-table", owner: OWNER, create: () => createHostedMetering(inputs.prices, { rateQuote: inputs.rateQuote, log: inputs.log }) }),
    coreAdapter({
      point: "admission", name: "hosted-allow-list", owner: OWNER,
      create: (context, registry) => {
        const read = readHostedAdmissionSettings(inputs.env);
        if ("problem" in read) throw new Error(`the core engine's admission cannot be built: ${read.problem}`);
        const store = registry.require("storage");
        const ledger = createHostedLedger({ store, metering: registry.require("metering"), now: context.now });
        const nextCall = inputs.nextCall?.(store, inputs.env);
        return createHostedAdmission({ settings: read.settings, store, ledger, now: context.now, publicRuns: inputs.env["ROVARA_PUBLIC_RUNS"] === "on", ...(inputs.runStopWired === true ? { runStopWired: true } : {}), ...(inputs.projectTaskCap === undefined ? {} : { projectTaskCap: inputs.projectTaskCap }), ...(nextCall === undefined ? {} : { nextCallMicros: nextCall }) });
      },
    }),
    coreAdapter({ point: "identity", name: HOSTED_IDENTITY_PROVIDER, owner: OWNER, create: (_context, registry) => createHostedIdentity({ ...inputs.identity, githubLinks: githubLinkReaderOver(registry.require("storage")) }) }),
    coreAdapter({
      point: "approvers", name: "hosted-step-up", owner: "switch-on lane L2a",
      create: (context, registry) => createHostedApprovers({
        store: registry.require("storage"), identity: registry.require("identity"), now: context.now,
        ...(inputs.callbackSigningKey === undefined ? {} : { key: approvalProofKeyOf(inputs.callbackSigningKey) }),
        ...(inputs.taskOwner === undefined ? {} : { taskOwner: (asked: { companyId: OrgId; principal: Principal; task: { taskId: string; developerId: string; project: string } }) => inputs.taskOwner!({ ...asked, store: registry.require("storage") }) }),
        ...(inputs.planDecider === undefined ? {} : { planDecider: (asked: { companyId: OrgId; principal: Principal; task: { taskId: string; developerId: string; project: string; ownerKey: string } }) => inputs.planDecider!({ ...asked, store: registry.require("storage") }) }),
        ...(inputs.chat === undefined ? {} : { chat: inputs.chat }),
      }),
    }),
    coreAdapter({
      point: "audit-sink", name: "document", owner: OWNER,
      // The sink takes the company from each event; it is built directly, with no install company (#1650).
      create: (_context, registry) => new DocumentAuditSink({ store: () => registry.require("storage") }),
    }),
  ];
}

/** Lane L2b (DEC 236): the model-keys point (the keys live in the model gateway), for the dispatcher's `extraModules` next to the step 5 points. */
export { gatewayModelKeysModules } from "./gateway-model-access.js";
