import { readTask } from "../core/task-flow/reads.js";
import { propagatePrFeedbackDecisions } from "../core-host/pr-feedback-routes.js";
import { AsyncLocalStorage } from "node:async_hooks";
// Deployed job composition. No provider or policy store lives here.
import { INDEX_EXPIRY_ATTRIBUTE, OrgIdSchema, agentSessionKey, orgScoped, POLICY_ORIGINS, policyDataObject, createDefaultPolicySource, DEFAULT_CODE_SETTINGS, type OrgId, type AdapterRegistry, type PolicySource, type DocumentStore, type StoredDocument } from "@agentx/contracts";
import { CI_MODE_UNREADABLE_WORDS, checkedCiReporting, type CiReporting } from "../core-host/core-wiring-guard.js";

import type { CoreService } from "../core-host/core-runtime.js";
import type { TaskFlow } from "../core/task-flow/flow.js";
import { createStoreProjectSource } from "../core/task-flow/project-source.js";
import { createTaskFactsSource } from "../core-host/app/facts.js";
import { createCostLedger, costUsdOf } from "../core/cost/ledger.js";
import { createSessionService } from "../services/sessions.js";
import { createNoticeService, type NoticeServiceOptions } from "../services/notices.js";
import { sweepModelRetirement } from "../core/notify/model-retirement-notice.js";
import { offeredEngineModelList, readCompanyEngineModel, type EngineModelOfferedReader } from "../core-host/company-engine-model.js";
import { createMergeTrackingService, createMilestoneService, SWEEP_ROW_LANES } from "../services/merge-tracking.js";
import { rovaraCheckSource } from "../services/rovara-check.js";
import type { MergePeople } from "../core/merge/people.js";
import { createHostedMergePeople, type HostedTaskPeopleSource } from "./hosted-merge-people.js";
import { fixedCodeSettings } from "../core/merge/defaults.js";
import type { CodeSettingsReader, HumanEditSink } from "../core/merge/seams.js";
import type { SummaryCheckSource } from "../core/merge/summary-check.js";
import type { RepositoryResolver } from "../core/merge/host-port.js";
import type { SessionChangeHook, SummaryDependencies } from "../core/sessions/summary.js";
import { settleSteerDeliveriesFor } from "../core/sessions/steer.js";
import { threadFollows } from "../core/channel/thread-notices.js";
import { ticketMomentsOnChange } from "../core/ticket-updates/moments.js";
import type { WebDrainDeps } from "../core/notifier/index.js";
import { boundedCorePass } from "./core-job-pass.js";
import { rowTaskReads } from "../core/merge/row-task-read.js";
import { coreTaskMarkKey } from "../core-host/core-task-mark.js";
import { evalCheckEvidencePort } from "../core/ci-evidence/eval-check-setting.js";
import { createTaskRepositoryEdgesSeam } from "../core/merge/repository-edges.js";
import { hostedEvidenceBlobs } from "../core-host/hosted-evidence.js";
import { installCiFixDecider } from "../core/ci-fix/ci-fix.js";
import { installBranchSyncDeciders } from "../core/branch-sync/branch-sync.js";
import { registerMergeActionDecider } from "../core/merge/merge-tracking.js";
import { withGithubRequestContext } from "../plugins/code-host/github/request-context.js";

// One invocation shares recovery pages and ownership reads across all company passes. No cache survives a scheduled run.
const recoveryPass = new AsyncLocalStorage<{
  pages: Map<string, Promise<Awaited<ReturnType<DocumentStore["query"]>>>>;
  owners: Map<string, Promise<string | undefined>>;
}>();
export function withSharedMergeRecovery<T>(work: () => Promise<T>): Promise<T> {
  return recoveryPass.run({ pages: new Map(), owners: new Map() }, work);
}
/**
 * The company of each task of a page of the shared recovery index, from the core's mark on the task (`coreTaskMarkItem`: a small item that names the company), in ONE batch read per hundred tasks. Never the task's own record:
 * on beta (2026-12-13) a task record is 30 to 50 KB, and one read per row of the page spent most of the merge pass's 4 MiB allowance before any pull request was read (the pass read one row a minute, often running out inside
 * it). A task with no mark is the retired workflow's: no company here (the merge service never touches it). A mark that names no company (no release writes one) is decided by the task record.
 */
function readOwners(target: DocumentStore, owners: Map<string, Promise<string | undefined>>, taskIds: readonly string[]): void {
  const unknown = [...new Set(taskIds)].filter((taskId) => !owners.has(taskId));
  for (let at = 0; at < unknown.length; at += 100) {
    const ids = unknown.slice(at, at + 100);
    const marks = target.getMany(ids.map(coreTaskMarkKey));
    ids.forEach((taskId, index) => {
      const owner = marks.then(async (found) => {
        const mark = found[index];
        if (mark === undefined) return undefined;
        if (typeof mark["orgId"] === "string") return mark["orgId"];
        const task = await target.get({ pk: `DEVTASK#${taskId}`, sk: "META" });
        return typeof task?.["companyId"] === "string" ? task["companyId"] : undefined;
      });
      // A read that failed (the pass that made it ran out, the store refused) fails the query that awaits it, and is not kept: the next pass, or another company's, reads it again. Never an unhandled rejection.
      owner.catch(() => { if (owners.get(taskId) === owner) owners.delete(taskId); });
      owners.set(taskId, owner);
    });
  }
}
function recoveryStore(store: DocumentStore, companyId: string): DocumentStore {
  return new Proxy(store, { get(target, property) {
    if (property === "query") return async (query: Parameters<DocumentStore["query"]>[0]) => {
      const pass = recoveryPass.getStore();
      if (pass === undefined || query.pk !== "WORKFLOW_MERGE_RECOVERY") return await target.query(query);
      const key = JSON.stringify(query);
      let pending = pass.pages.get(key);
      if (pending === undefined) { pending = target.query(query); pass.pages.set(key, pending); }
      const page = await pending;
      readOwners(target, pass.owners, page.items.flatMap((row) => typeof row["taskId"] === "string" ? [row["taskId"]] : []));
      const rows = page.items.map((row) => ({ row, owner: typeof row["taskId"] === "string" ? pass.owners.get(row["taskId"]) : undefined }));
      const items: StoredDocument[] = [];
      for (const { row, owner } of rows) if (owner !== undefined && await owner === companyId) items.push(row);
      return { ...page, items };
    };
    const value = Reflect.get(target, property, target) as unknown;
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) as unknown : value;
  } });
}

/** PolicySource scopes are adapter-issued, unambiguous company/project pairs. No cache: policy is read live. */
export function policyCiReporting(source: PolicySource = createDefaultPolicySource()): CiReporting {
  return {
    honest: true,
    async ciMode(task) {
      try {
        if (!OrgIdSchema.safeParse(task?.orgId).success || typeof task.project !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u.test(task.project)) throw new Error();
        const result = await source.resolve({ key: `company/${task.orgId}/project/${task.project}` }, {});
        if (!policyDataObject(result) || result.status !== "resolved" || !policyDataObject(result.values) || !policyDataObject(result.values["real_check"])) throw new Error();
        const value = result.values["real_check"];
        if (!POLICY_ORIGINS.some((origin) => origin === value["origin"])) throw new Error();
        if (!Array.isArray(result.issues) || result.issues.length > 10 || !result.issues.every((issue) => ["invalid_input", "invalid_pattern", "not_measured", "not_ceilinged", "not_raisable", "not_upward", "no_ceiling", "conflicting_bounds", "work_limit"].includes(issue))) throw new Error();
        const mode = value["value"];
        if (mode !== "sandbox_only" && mode !== "their_ci_watch" && mode !== "their_ci_fix" && mode !== "rovara_real_run") throw new Error();
        return mode;
      } catch { throw new Error(CI_MODE_UNREADABLE_WORDS); }
    },
  };
}

export interface BrokerCoreServicesOptions {
  companyId: OrgId;
  flow: TaskFlow;
  registry: AdapterRegistry;
  ciMode: NonNullable<CiReporting["ciMode"]>;
  repository?: RepositoryResolver;
  people?: MergePeople;
  /** The task People list source the merge requesters are read from (see `createHostedMergePeople`). Needed unless `people` is given. */
  taskPeople?: HostedTaskPeopleSource;
  settings?: CodeSettingsReader;
  /** The "Rovara" Check's source (its gate, facts and address). Absent: no Check. The merge tracking service adds the verdict that the description's words come from. */
  summaryCheck?: SummaryCheckSource;
  /** L4-LM1c: the company's lessons' notice of a person's push to a Rovara pull request (the core engine gives it with the company's own lessons). Absent: nothing is told. */
  humanEdit?: HumanEditSink | undefined;
  summary?: Pick<SummaryDependencies, "facts" | "cost">;
  /** `adminNotice` (L4-AK1H): whether a person may be told an admin notice now (an owner or admin of the company, read at delivery). Absent: no one is, and a queued admin notice is dropped (fail closed). */
  notification?: Pick<WebDrainDeps, "companyOf" | "access" | "address" | "link" | "emailLinks" | "upkeep" | "adminNotice" | "taskMoved"> & { registry?: WebDrainDeps["registry"] | undefined };
  /**
   * Model retirement notices: each notify-deliver pass also checks the model the company's agents are pinned to against the gateway's offered answer (`offered`, the provider's own dates) and queues the 30-day,
   * 7-day and on-the-day admin notices (core/notify/model-retirement-notice.ts), each once. `admins` is the company's owners and admins now. Absent: none is told (a host with no gateway list).
   */
  modelRetirement?: { offered: EngineModelOfferedReader; admins(companyId: OrgId): Promise<readonly string[]> };
  /** HW5: write the chat thread's moments (the plan waits for review, the task was closed) when a session that follows a thread changes, on the company's milestones. Needs `flow.deps.milestones` (lessons built); else none. */
  threadMoments?: boolean;
  /** R1 + L1 6.2: write a ticket's own moments (the plan waits for review, the task was closed) for a session bound to a tracker ticket, on the company's milestones, so the ticket write-back hears them. Needs `flow.deps.milestones`. */
  ticketMoments?: boolean;
  /**
   * ONE-PLAN 1210 (PLAN.md 5.6): the ONE notifier. Told of a task each time its session's summary changes (the one place task changes are already fanned out: the change-triggered refresh and the sweep both end here), it reads the
   * task's view once and tells each place that follows the task what it is owed, once (`aws/hosted-notifier.ts`). It never throws.
   */
  notifier?: { notify(taskId: string): Promise<unknown> } | undefined;
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
}

/** The merge requesters are read from the task People list; without that source nothing is built (never a guess). */
function failNoTaskPeople(): never { throw new Error("the core jobs need the task People source for the merge requesters"); }

/**
 * The session-change hooks that write the plan-ready and closed moments of a session, in this pass's store, on the company's milestones: a chat thread's (`threadMoments`) and a tracker ticket's (`ticketMoments`, which
 * is only where the ticket write-back is wired, so a company without Linear writes none). None without the company's milestones.
 */
function sessionMomentHooks(input: { threadMoments: boolean; ticketMoments: boolean; milestones: TaskFlow["deps"]["milestones"]; store: TaskFlow["deps"]["store"]; now: () => number; companyId: OrgId; log: () => void }): readonly SessionChangeHook[] {
  if ((!input.threadMoments && !input.ticketMoments) || input.milestones === undefined) return [];
  const { store, now, companyId, log } = input;
  return [ticketMomentsOnChange({ store, milestones: input.milestones, now, ...(input.threadMoments ? { follows: threadFollows({ store }) } : {}), ticketBindings: input.ticketMoments, companyId, log })];
}

/** Where a company's owed notices are remembered, one item per task: a task the notifier still owes something to (a send failed, a place is waiting out its backoff). Kept a week, so one nobody clears is gone. */
const owedPartition = (orgId: OrgId): string => orgScoped(orgId, "NOTIFY_OWED");
const OWED_KEPT_SECONDS = 7 * 86_400;
const OWED_PASS_MAX = 20;
const owedOf = (told: unknown): boolean => ((told as { owed?: number } | undefined)?.owed ?? (told as { failed?: number } | undefined)?.failed ?? 0) > 0;

/**
 * The one notifier's turn after EVERY refresh of a session (the sweep, the change-triggered refresh), changed or not: a task session is told to it (the notifier decides whether anyone is owed anything). When something is still owed
 * (a send failed, or a place is waiting out its backoff) the task is written down as OWED and the refresh is NOT failed: the notices pass (`redeliverOwed`) comes back for it, with the notifier's own backoff and attempt limit, so a
 * failed notice is retried even after the session has ended (a session that ended is no longer swept), and a refusal that never passes is dropped after its attempts and does not make the sweep re-send for ever.
 */
function notifierAfterRefresh(notifier: BrokerCoreServicesOptions["notifier"], store: TaskFlow["deps"]["store"], now: () => number): ((orgId: OrgId, sessionId: string) => Promise<void>) | undefined {
  if (notifier === undefined) return undefined;
  return async (orgId, sessionId) => {
    const session = await store.get(agentSessionKey(orgId, sessionId, "META"));
    const subject = session?.["subject"] as { kind?: unknown; taskId?: unknown } | undefined;
    if (subject?.kind !== "task" || typeof subject.taskId !== "string") return;
    await tellNotifier(notifier, store, orgId, subject.taskId, now);
  };
}

/** The one notifier's turn for one task, and the OWED mark when something is still owed (a send failed, a place waits out its backoff): shared by the session refresh and the merge tracking's change. */
async function tellNotifier(notifier: NonNullable<BrokerCoreServicesOptions["notifier"]>, store: TaskFlow["deps"]["store"], orgId: OrgId, taskId: string, now: () => number): Promise<void> {
  if (owedOf(await notifier.notify(taskId))) {
    await store.put({ item: { pk: owedPartition(orgId), sk: taskId, entityType: "NOTIFY_OWED", orgId, taskId, at: new Date(now()).toISOString(), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(now() / 1000) + OWED_KEPT_SECONDS } });
  }
}

/** The notices pass's turn for the tasks the notifier still owes something to: each is told to the notifier again (it waits out its own backoff), and forgotten once nothing is owed for it or it was given up. */
async function redeliverOwed(notifier: NonNullable<BrokerCoreServicesOptions["notifier"]>, store: TaskFlow["deps"]["store"], orgId: OrgId): Promise<number> {
  const page = await store.query({ pk: owedPartition(orgId), limit: OWED_PASS_MAX });
  let told = 0;
  for (const item of page.items) {
    const taskId = item["sk"];
    if (typeof taskId !== "string" || item["orgId"] !== orgId) continue;
    told += 1;
    if (!owedOf(await notifier.notify(taskId).catch(() => ({ owed: 1 })))) await store.delete({ key: { pk: owedPartition(orgId), sk: taskId } });
  }
  return told;
}

type JobServices = Record<"merge-tracking" | "tier-checks" | "session-sweep" | "session-refresh" | "notify-deliver", CoreService>;

/**
 * L4-RC: the deployed broker's job services, with the "Rovara" Check on for every company's tasks (owner decision 2026-11-17). The Check's "Details" has no link here: Code has no address for a core task's page (a core task's
 * pull request description carries none either), and the old `/review/<task>/task` page is for the first workflow's tasks only. The company's own code host writes it (aws/core-code-host.ts keeps the company rules).
 */
export function createHostedBrokerCoreServices(options: Omit<BrokerCoreServicesOptions, "summaryCheck">): JobServices {
  const { flow, companyId } = options;
  const notification: BrokerCoreServicesOptions["notification"] & Pick<NoticeServiceOptions, "e2e"> = { ...options.notification,
    e2e: async (session) => {
      if (session.subject.kind !== "task") return undefined;
      const task = await readTask(flow.deps, session.subject.taskId);
      return task?.companyId !== companyId || task.workflow === undefined ? undefined : flow.deps.applicationE2E?.results.notice({ ...task, workflow: task.workflow });
    } };
  return createBrokerCoreServices({ ...options, summaryCheck: rovaraCheckSource(), notification });
}

/** The sweep's events that count as a failed pass. */
const SWEEP_FAILURE_EVENTS: ReadonlySet<string> = new Set(["sweep.read_failed", "sweep.row_failed", "sweep.settle_failed", "sweep.pass_failed"]);
/**
 * The most open sessions one session pass looks at (the sweep's probe window moves on each minute, so every session is still looked at within ceil(open / this) minutes; a task's own change is refreshed at once by the
 * `session-refresh` pass). A session that did not change costs two items of the pass's 1000, but its task record is 30 to 50 KB of the pass's 4 MiB: at 300, the probe of 127 open sessions read about 3.5 MB on beta (2026-12-13), so
 * the pass had room to refresh one or two sessions a minute and a session went about 70 minutes between refreshes. At 40 the probe reads about 1.5 MB and leaves room for the refreshes.
 */
export const SESSION_PASS_SCAN_MAX = 40;
/** MARK-READY: why a draft was not taken out of draft (autonomy, a head that is not Rovara's, GitHub refusing a step): fixed words, the pull request number and an error code only (merge-tracking.ts `refusalDetailOf`: never GitHub's own text). */
const MARK_READY_LOG_EVENTS = ["merge_tracking.ready_held_autonomy", "merge_tracking.ready_held_head", "merge_tracking.step_refused", "merge_tracking.autonomy_unreadable"] as const;
/** The sweep lines a deployed job logs, and the only fields of them it keeps (fixed words, numbers and class names: never a message, an id of GitHub's, a path or a token). */
/**
 * Batch A L1 (DEEP-CHECK-1215 issue 37): the head's merge standing and its "Rovara" Check: what was stored, what was written and whether GitHub was confirmed to show it, a drift that was repaired, a record write the store refused, a
 * standing that could not be read. They were dropped from the deployed logs, so NC2 (record success, GitHub neutral) could not be proven from them. Each names the task, the pull request and the head.
 */
const STANDING_LOG_EVENTS = ["merge_standing.stored", "merge_standing.unread", "merge_standing.demoted", "merge_standing.moved_on", "merge_standing.record_conflict", "merge_standing.record_refused", "summary_check.written", "summary_check.drift_repaired", "summary_check.left_unread", "summary_check.no_permission", "summary_check.failed", "summary_check.stop_failed"] as const;
const SWEEP_LOG_EVENTS: ReadonlySet<string> = new Set([...SWEEP_FAILURE_EVENTS, "sweep.feedback_failed", "sweep.rows_deferred", "sweep.rate_reserve", "sweep.allowance_spent", "sweep.claim_failed", "sweep.pass", "sweep.row_reads", "github.request", ...MARK_READY_LOG_EVENTS, ...STANDING_LOG_EVENTS]);
const SWEEP_LOG_FIELDS = ["component", "event", "taskId", "error", "method", "pathTemplate", "status", "ms", "page", "remaining", "limit", "resetAt", "outcome", "deferred", "number", "reason", "step", "code", "detail", "autonomy", "scope", "attempts", "readState", "sliceMs", "candidates", "fresh", "slots", "lanes", "attempted",
  "repositoryId", "headSha", "state", "conclusion", "wantStatus", "wantConclusion", "sawStatus", "sawConclusion", "storeReads", "keptReads", "storeBytes", "ready", "confirmed", "saved", "applied"] as const;
export function sweepLogEntryOf(entry: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!SWEEP_LOG_EVENTS.has(String(entry["event"]))) return undefined;
  const kept: Record<string, unknown> = {};
  for (const name of SWEEP_LOG_FIELDS) {
    const value = entry[name];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") kept[name] = value;
  }
  return kept;
}

/** Built once for one company's runtime. Each pass binds all internal store work to ONE allowance. */
export function createBrokerCoreServices(options: BrokerCoreServicesOptions): JobServices {
  const { companyId, flow, registry } = options;
  if (!OrgIdSchema.safeParse(companyId).success || flow.deps.companyId !== companyId) throw new Error("the core job company does not match its flow");
  const ci = checkedCiReporting({ honest: true, ciMode: options.ciMode });
  if (ci === undefined) throw new Error("the core jobs need a CI mode reader");
  // The same action slots as the laptop: existing paid IMPLEMENT/SYNC paths and round limits.
  // Installers are process-idempotent; deciders take the company from each pass's context.
  installCiFixDecider(registerMergeActionDecider);
  installBranchSyncDeciders(registerMergeActionDecider);
  const clock = options.now ?? (() => new Date());
  const now = () => clock().getTime();
  // Existing helpers may log error class names supplied by adapters. Deployed job evidence uses fixed words only.
  const log = () => options.log?.({ event: "core_job.notice", companyId });
  const people = options.people ?? (options.taskPeople === undefined ? failNoTaskPeople() : createHostedMergePeople(registry.require("identity"), options.taskPeople));
  const settings = options.settings ?? fixedCodeSettings(DEFAULT_CODE_SETTINGS);
  const pass = (work: Parameters<typeof boundedCorePass>[2]) => boundedCorePass(flow.deps.store, now, work);
  const depsFor = (store: TaskFlow["deps"]["store"]): TaskFlow["deps"] => ({ ...flow.deps, store, projects: createStoreProjectSource(store, companyId) });
  const mergeScan = { cursor: undefined as string | undefined, complete: false };
  // L4-HW7: the merge's milestones (`merged`, `stuck`, the order warning) are the COMPANY's own milestone service, the one that has the handlers registered on it (the chat thread, the ticket write-back, the lessons
  // and team-record capture, as on the laptop's one `milestones`), so each is told once and a handler that failed is told again by the lessons pass's `deliverDue`. Read at pass time: the company's lessons attach it to the
  // flow before the first pass. A company whose lessons are not built has no milestone handler anywhere (nothing could be registered), so the rows and session lines are written as before and there is nobody to tell.
  const mergeMilestones = (store: TaskFlow["deps"]["store"]): NonNullable<TaskFlow["deps"]["milestones"]> => flow.deps.milestones ?? createMilestoneService({ store, now });
  const noticesFor = (store: TaskFlow["deps"]["store"]) => createNoticeService({ store, now: clock, log, ...options.notification, registry: options.notification?.registry ?? registry });
  // The session service over one pass's store: the sweep (a timer) and the change-triggered refresh (a stream record) build it the same way, so a session refreshed by either gets the same notices, moments and settled messages.
  const sessionsIn = (store: TaskFlow["deps"]["store"]) => {
    const deps = depsFor(store);
    const ledger = options.summary === undefined ? createCostLedger({ store, metering: registry.require("metering"), now: clock }) : undefined;
    const summary = options.summary ?? { facts: createTaskFactsSource(deps), cost: { async costUsd(_orgId: string, taskId: string) {
      const value = costUsdOf(await ledger!.taskCost(companyId, taskId));
      if (value === undefined) throw new Error("the session cost is unavailable");
      return value;
    } } };
    // HW5: a session that follows a chat thread gets its `plan_ready` and `closed` moments (the thread's plan card and end line). Written in THIS pass's store; the items and the delivery are the company's milestones (handlers
    // registered). A company with no milestones (no lessons) writes none. A ticket's own moments are written here only where the ticket write-back is wired (`ticketMoments`, R1 + L1 6.2): `ticketBindings` follows it.
    const moments = [...sessionMomentHooks({ threadMoments: options.threadMoments === true, ticketMoments: options.ticketMoments === true, milestones: deps.milestones, store, now, companyId, log }) ];
    const notifyAfter = notifierAfterRefresh(options.notifier, store, now);
    const afterRefresh: SummaryDependencies["afterRefresh"] = async (orgId, sessionId) => {
      await settleSteerDeliveriesFor({ store, now: clock, log }, orgId, sessionId);
      await notifyAfter?.(orgId, sessionId);
    };
    return createSessionService({ store, ...summary, afterRefresh, onChange: moments, now: clock, log });
  };
  // The merge-tracking service over one pass's store: the sweep and the tier checks are two passes of their own, built the same way. `failed()` counts the sweep's failure lines.
  const trackingIn = (store: TaskFlow["deps"]["store"]) => {
    let failedCount = 0;
    const trackingLog = (entry: Record<string, unknown>) => {
      if (SWEEP_FAILURE_EVENTS.has(String(entry["event"]))) failedCount += 1;
      // The pass logger says only that something happened; the sweep's own fixed-word lines (what ran, how long, what failed) go out as they are, field by field from a fixed list.
      const fixed = sweepLogEntryOf(entry);
      if (fixed === undefined) log(); else options.log?.({ ...fixed, companyId });
    };
    const trackingDeps = depsFor(recoveryStore(store, companyId));
    propagatePrFeedbackDecisions(flow.deps, trackingDeps);
    const tracking = createMergeTrackingService({ flow: trackingDeps, registry, companyId, scan: mergeScan, paidStore: flow.deps.store, people, settings, milestones: mergeMilestones(store), now, log: trackingLog, requestScope: withGithubRequestContext, rowLanes: SWEEP_ROW_LANES,
      ciMode: ci.ciMode,
      // L4-EVCI2: the customer's confirmed eval check, kept per company and project (core/ci-evidence/eval-check-setting.ts); nothing confirmed: a pass is what it was.
      ciEvidence: evalCheckEvidencePort({ store, companyId }),
      repositoryEdges: createTaskRepositoryEdgesSeam({ flow: depsFor(recoveryStore(store, companyId)), blobs: hostedEvidenceBlobs({ blobs: registry.require("object-storage"), store, companyId }), companyId }),
      // The merge wait ("Ready to merge", CI settled) is read from the tracking items, which change no task record: the one notifier is told of the task the moment its tracking changed, the same event the web page reads.
      ...(options.notifier === undefined ? {} : { onChanged: (taskId: string) => tellNotifier(options.notifier!, store, companyId, taskId, now) }),
      ...(options.repository === undefined ? {} : { repository: options.repository }), ...(options.summaryCheck === undefined ? {} : { summaryCheck: options.summaryCheck }), ...(options.humanEdit === undefined ? {} : { humanEdit: options.humanEdit }),
    });
    return { tracking, failed: () => failedCount };
  };
  return {
    "session-sweep": pass(async (store, deadlineMs, hasRoom) => {
      const sessions = sessionsIn(store);
      const swept = await sessions.sweep({ companyId, hasRoom, maxItems: SESSION_PASS_SCAN_MAX, budgetMs: Math.max(0, deadlineMs - now()) });
      // The pass's own words, counts and the time of the oldest refresh only: the core job's `log` says no more than that something happened, so without this a sweep that reached few of the open sessions looked the same as one that reached all.
      options.log?.({ event: "agent_session.sweep_pass", companyId, open: swept.open, refreshed: swept.visited, updated: swept.updated, failed: swept.failed, deferred: swept.deferred, skipped: swept.skipped, due: swept.due, neverSwept: swept.neverSwept, resumedFrom: swept.resumedFrom, complete: swept.complete });
      return { ...swept };
    }),
    // A task record changed (the State table's stream, through the broker's per-company feed): the sessions of the changes this company was handed are refreshed at once, so a plan or a finish is not a minute behind. Only this
    // company's changes (the batch is filtered again here), within the pass's allowance; what the pass has no room for is left to the sweep, which stays the backstop.
    "session-refresh": { async pass({ budgetMs, changes }) {
      if (changes === undefined || changes.length === 0) return { skipped: "no_changes" };
      return await pass(async (store, _deadlineMs, hasRoom) => {
        const projected = await sessionsIn(store).project(changes, { companyId, hasRoom, concurrency: 1, recordStamp: true, skipUnchanged: true });
        options.log?.({ event: "agent_session.change_pass", companyId, refreshed: projected.refreshed, failed: projected.failed, deferred: projected.deferred ?? 0, skipped: projected.skipped ?? 0 });
        return { ...projected };
      }).pass({ budgetMs });
    } },
    "notify-deliver": pass(async (store, deadlineMs) => {
      const notices = noticesFor(store);
      // A deployed chat needs its tenant/company mapping. Do not consume the queue using the laptop's one-company default.
      if ((options.notification?.registry ?? registry).names("channel").length > 0 && options.notification?.companyOf === undefined) throw new Error("the notification company mapping is unavailable");
      // A model the company's agents are set to is being retired: told once per moment (never a reason for the delivery to fail).
      const retirement = options.modelRetirement;
      if (retirement !== undefined) await sweepModelRetirement({ store, pinned: (company) => readCompanyEngineModel(store, company), list: (company) => offeredEngineModelList(retirement.offered, company), adminsOf: (company) => retirement.admins(company), tellAdmins: (notice) => notices.tellAdmins(notice), now, log: (entry) => options.log?.({ ...entry, companyId }) }, companyId);
      const report = await notices.deliver({ deadlineMs, companyId, resume: true, maxItems: 100 });
      // The one notifier's owed notices (a failed send, a backoff): told again here.
      const owedTold = options.notifier === undefined ? 0 : await redeliverOwed(options.notifier, store, companyId).catch(() => 0);
      return report === undefined ? (owedTold > 0 ? { skipped: "no_notification_transport", owedTold } : { skipped: "no_notification_transport" }) : { ...report, ...(owedTold > 0 ? { owedTold } : {}) };
    }),
    "merge-tracking": pass(async (store, deadlineMs, hasRoom) => {
      // Task records are read once per row and passed down (`rowTaskReads`: the row is the read's lifetime, not a clock), not about fourteen times: the reads of six rows in flight no longer run the pass's allowance out mid-read.
      const { tracking, failed: failedOf } = trackingIn(rowTaskReads(store));
      // `hasRoom`: rows past the planned ones are read only while the pass's store allowance has room for a whole row.
      const report = await tracking.sweep({ budgetMs: Math.max(0, deadlineMs - now()), hasRoom });
      const failed = failedOf();
      return { ...report, complete: mergeScan.complete && failed === 0, failed };
    }),
    // The tier checks have a pass of their own (core-host/jobs.ts `tier-checks`): the sweep, whatever it has due, neither starves them nor is cut short by them.
    "tier-checks": pass(async (store, deadlineMs) => ({ tierChecked: await trackingIn(rowTaskReads(store)).tracking.tierChecks({ endsAt: deadlineMs }) })),
  };
}
