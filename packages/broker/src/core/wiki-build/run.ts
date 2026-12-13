// Wiki W3: the build run, broker side. A build is a task with purpose `wiki_build` (wired into the task flow and the worker by the follow-up PR); this module decides everything about it
// that is not the agent's reading: who may start, stop and continue it, what it costs at most, which commits it reads, which page comes next, and what is kept of each page.
//
// Shape (copied from the setup run, core/setup-agent/agent.ts):
//   - ONE run per project: the pointer (`RUN` row) is written in the task's start transaction and only while it is the one the start read (`seenTaskId`); two starts at once: one is refused.
//   - THE LIMITS are fixed at start (the project's setting cut to the company's lock) and kept on the pointer; nothing in a request body sets them.
//   - THE PAYER is the project (its monthly limit), never the person who pressed Build (review fix 3); the build cap is the run's own `budgetCents`.
//   - THE COMMITS are fixed at start: the default branch's head of each repository as the broker reads it. Every page is handed out and checked at those commits; a continued run keeps them.
//   - No AI key connected: the start is refused with "Connect an AI key" and nothing is written (review fix 9).
//
// The page loop (the worker's callback calls these; each page is one grant and one answer):
//   `nextWikiPage`   re-reads who started the run (must still be allowed), the stop, the clock, the page limit and the cap: a page is granted only when spend + the page's reserve fits under
//                    the cap (`wikiPageFits`). One page is out at a time; asking again while it is out answers the same page.
//   `submitWikiPage` takes the worker's answer for the granted page only, re-checks every citation (check.ts) and writes what survived through the page sink. A page is "done" only once the
//                    sink wrote it (or nothing on it survived), so a stop at any point keeps every finished page and a continue never writes them again.
import {
  StopLimitSchema, UpkeepPauseReasonSchema, WIKI_CLAIM_DROP_REASONS, WIKI_LIMITS, WikiPathSchema, WikiRepoSchema, WIKI_BUILD_PAYER_KIND, WIKI_BUILD_WORDS, WIKI_BUILD_WORKFLOW_MODE, WIKI_CONTROLS_WORDS, WikiBuildPinsSchema, WikiPageDraftSchema, agentXError, change, effectiveWikiBuildLimits, oneLineText, when, wikiPageFits,
  type DocumentStore, type JsonValue, type OrgId, type TransactItem, type WikiBuildEndWord, type WikiBuildLimits, type WikiBuildPins, type WikiBuildRecord, type WikiBuildSummary, type WikiFileMap,
  type WikiPagePlan, type WikiPageSink, type UpkeepPauseReason, type StopLimit, stopWords,
} from "@agentx/contracts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { CitationFileReader } from "../citations/citation-check.js";
import { checkWikiPage, storeCheckCache } from "./check.js";
import { wikiBuildNotesKey, wikiBuildPartition, wikiBuildRunKey, wikiExpiryOf, wikiPageDoneKey, type WikiRunScope } from "./keys.js";
import { WIKI_TOPIC_PLAN_ID, WikiTopicPlanDraftSchema } from "@agentx/contracts";
import { limitsWithMeasured, namedWikiLimits, type WikiMeasured } from "./measured.js";
import { acceptTopicPlan, planFolders, planWikiPages, topicPagePlan, type PlannedTopic } from "./plan.js";
import { releaseWikiBuildSlot, reserveWikiBuildSlot, type WikiCompanySlot } from "./company-cap.js";
import { cleanWikiNotes, frameWikiNotes, wikiPageInstructions } from "./prompt.js";

/** The operation mode of a build run's own step (defined in the contract so the worker and the broker read one definition). */
export { WIKI_BUILD_WORKFLOW_MODE };
/** Grace after the run's clock before a run that never reported an end reads as failed. */
const STALE_GRACE_MIN = 60;

// ---- bodies (strict: limits, payer, commits and goal never come from the client)

export const WikiBuildStartBodySchema = z.object({
  requestId: z.string().uuid(),
  /** "Tell Rovara what matters" (folded, optional). Steers order only. */
  notes: z.string().max(4_000).optional(),
  /** The chips a person turned on (ids from the file map). Absent: the map's defaults. */
  chipsOn: z.array(z.string().min(1).max(80)).max(200).optional(),
}).strict();
export const WikiBuildContinueBodySchema = z.object({ requestId: z.string().uuid() }).strict();
export const WikiBuildStopBodySchema = z.object({ requestId: z.string().uuid() }).strict();

/** The worker's answer for one page. `spentCents` is the run's spend so far (whole cents, never less than before). */
export const WikiPageAnswerSchema = z.object({
  pageId: z.string().min(1).max(420),
  spentCents: z.number().int().min(0).max(1_000_000),
  draft: z.unknown().optional(),
  /** The worker could not write the page: the run ends with this word (a model key refused, a repository unreadable at its commit, its own spend reached the gateway's limit (`budget_used`) or the page's own ceiling (`page_too_large`), anything else). The page is not done: a continue writes it again. */
  failure: z.enum(["needs_ai_key", "repo_unreadable", "budget_used", "page_too_large", "infrastructure", "upkeep_paused"]).optional(),
  /** W-STOP: the limit the gateway named when its refusal ended the run (only with the failure `budget_used`; absent when the run's own ceiling did). The end's words come from it. */
  limit: StopLimitSchema.optional(),
  /** Why the gateway paused nightly upkeep (only with the failure `upkeep_paused`, and only an unattended run takes it: a person's build reads it as `infrastructure`). */
  pause: UpkeepPauseReasonSchema.optional(),
}).strict().refine((answer) => answer.pause === undefined || answer.failure === "upkeep_paused", "a pause reason goes with the pause failure only")
  .refine((answer) => answer.limit === undefined || answer.failure === "budget_used", "a limit goes with the budget failure only");
export const WikiNextBodySchema = z.object({ spentCents: z.number().int().min(0).max(1_000_000) }).strict();

// ---- who may act

/** A person's standing on one project of their company, read live (the setup run's rule: company owners and admins, and the project's admins, manage; project users view). */
export type WikiBuildStanding = { access: "manage" } | { access: "view" | "none" };

// ---- the pointer

export interface WikiBuildPointer {
  /** Ownership of this run's slot on the existing company limit row. */
  companySlot?: WikiCompanySlot;
  orgId: OrgId;
  project: string;
  taskId: string;
  requestId: string;
  requestedBy: string;
  startedAt: string;
  limits: WikiBuildLimits;
  pins: WikiBuildPins;
  plan: WikiPagePlan[];
  /** Pages an earlier run of the same build (same commits) already finished; a continued run skips them. */
  keptFromEarlier: string[];
  continuedFrom?: string;
  /** Pages this run finished, in order. */
  doneIds: string[];
  pagesWritten: number;
  claimsKept: number;
  claimsDropped: number;
  /** What this run spent (the worker's metered session spend, never lowered). */
  spentCents: number;
  /** What earlier runs of the same build spent: a continue carries it, so the build cap holds across Stop and Continue. */
  spentEarlierCents: number;
  granted?: { pageId: string; at: string };
  stop?: { by: string; at: string };
  end?: { word: WikiBuildEndWord; at: string; /** W-STOP: the limit that stopped the run (a gateway refusal), when it is known. */ limit?: StopLimit };
  payer: { kind: typeof WIKI_BUILD_PAYER_KIND; project: string };
  /** The store's build kind: the project's first wiki, or a rebuild of one ("Refresh now"). A continue keeps the kind of the run it continues. */
  buildKind: "first" | "refresh";
  /**
   * Lead 4 N1: a NIGHTLY refresh nobody pressed (nightly upkeep, started through `startUnattendedRun`). `requestedBy` is then the project's system owner, not a person; the page loop asks whether upkeep is still ON
   * for the project instead of a person's standing (`WikiPageLoopDeps.upkeepOn`), and the store's record says `nightly` with no starter. Only `prepareUnattendedWikiRefresh` sets it.
   */
  unattended?: true;
  /** Rovara started this build by itself (a project connected, or gained a repository): the store's record says `auto`. Only the automatic starter sets it, and it always comes with `unattended`. */
  trigger?: "auto";
  /** The topics the wiki's planning step chose (they keep their pages from build to build). Undefined: never planned. */
  topics?: PlannedTopic[];
  /** The dearest single page of this build so far, in cents (cost per page, measured). */
  maxPageCents?: number;
  /** The task of the run this one re-started after that run's preparation found its pinned commit gone from the default branch (a rewrite): ONE automatic new snapshot per attempt, so a run that has this never starts another. */
  resnapshotOf?: string;
  /** The chips the person turned on with Build (only when the body had them): a new snapshot of a first build plans the same pages from them, never from the map's defaults. */
  chipsOn?: string[];
  /** Folders whose module pages did not fit the page limit (the plan's own list, at most `WIKI_LEFT_OUT_MAX`): the build report's "skipped". Absent on a pointer written before. */
  leftOut?: Array<{ repo: string; path: string }>;
  /** Pages this build (and the runs it continued) finished without writing a page: the model's answer could not be read, or nothing on it kept its source. `reason` is a fixed check word. Absent on a pointer written before. */
  notWritten?: Array<{ pageId: string; reason: string }>;
  /** Pages that hit their own per-page ceiling (`page_too_large`) once, in this build or a run it continued. A second hit on the same page skips it (recorded in `notWritten`), so a page cannot loop forever. */
  tooLarge?: string[];
}

/** The pointer's write for the build's start transaction: holds only while the pointer is the one the start read, so two starts cannot both win. */
export function wikiBuildPointerItem(pointer: WikiBuildPointer, seenTaskId: string | undefined): TransactItem {
  return {
    kind: "put",
    item: { ...wikiBuildRunKey(pointer), entityType: "WIKI_BUILD_RUN", ...(JSON.parse(JSON.stringify(pointer)) as Record<string, JsonValue>) },
    condition: seenTaskId === undefined ? when.absent() : when.eq("taskId", seenTaskId),
  };
}

/** Reads the pointer of this company's project. Anything that is not a well-formed pointer of exactly this company and project reads as none. */
export async function readWikiBuildPointer(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string): Promise<WikiBuildPointer | undefined> {
  const item = await store.get(wikiBuildRunKey({ orgId, project }));
  if (item === undefined || item["entityType"] !== "WIKI_BUILD_RUN" || item["orgId"] !== orgId || item["project"] !== project || typeof item["taskId"] !== "string") return undefined;
  if (!WikiBuildPinsSchema.safeParse(item["pins"]).success || !Array.isArray(item["plan"]) || !Array.isArray(item["doneIds"])) return undefined;
  const pointer = item as unknown as WikiBuildPointer;
  // Limits that do not read are held to the defaults (never looser).
  // An earlier spend that does not read is unknown, and an unknown spend never fits (`wikiPageFits`): the run stops rather than spend past the cap.
  const earlier = item["spentEarlierCents"] === undefined ? 0 : typeof item["spentEarlierCents"] === "number" && Number.isSafeInteger(item["spentEarlierCents"]) && item["spentEarlierCents"] >= 0 ? item["spentEarlierCents"] : Number.NaN;
  return { ...pointer, limits: effectiveWikiBuildLimits(pointer.limits), keptFromEarlier: Array.isArray(pointer.keptFromEarlier) ? pointer.keptFromEarlier : [], spentEarlierCents: earlier };
}

// ---- the view

export const WIKI_BUILD_STATUSES = ["none", "running", "built", "stopped"] as const;
export type WikiBuildStatus = (typeof WIKI_BUILD_STATUSES)[number];

export interface WikiBuildView {
  status: WikiBuildStatus;
  limits: WikiBuildLimits;
  taskId?: string;
  startedAt?: string;
  stop?: WikiBuildEndWord;
  /** The fixed sentence for how it ended (never a worker's or model's words). */
  message?: string;
  summary?: WikiBuildSummary;
  /** True when a stopped build has pages left AND a Continue would be accepted now (there is room under the build's own spending limit, read as it is now). */
  canContinue?: boolean;
  /** True when a stopped build has pages left but no room under its own spending limit: Continue is not offered, `nextStep` says what is true. */
  needsLimit?: true;
  nextStep?: string;
  /** Pages the build finished without writing (see the pointer's `notWritten`). */
  notWritten?: number;
  /** Which limit pays: always the project's monthly limit, with this build cap. */
  payer: "project";
  stoppedBy?: { name: string; at: string };
}

export interface WikiBuildReadDeps {
  store: DocumentStore;
  companyId: OrgId;
  now: () => number;
  /** The project's own build-limit setting (any shape) and the company's lock. */
  limitSetting?: ((project: string) => Promise<unknown>) | undefined;
  limitLock?: (() => Promise<unknown>) | undefined;
  displayName?: ((personId: string) => Promise<string | undefined>) | undefined;
  /**
   * What the task has cost so far in dollars, from the cost ledger (metered usage, never a reserve or an estimate); throws or answers undefined when that is not known. Used on Continue to charge a page that was out
   * when its run ended with what it really cost. Absent: such a page is charged at its reserve.
   */
  taskSpendUsd?: ((taskId: string) => Promise<number | undefined>) | undefined;
  /** What the project's finished builds measured (cost per page and the dearest page), or undefined: the placeholder limits stand (`limitsWithMeasured`). Throws or undefined: not measured. */
  measured?: ((project: string) => Promise<WikiMeasured | undefined>) | undefined;
}

/** What the whole build spent: earlier runs plus this one. NaN when an earlier spend did not read. */
function buildSpendOf(pointer: Pick<WikiBuildPointer, "spentCents" | "spentEarlierCents">): number {
  return pointer.spentEarlierCents + pointer.spentCents;
}

/**
 * What a page that was still out when its run ended (no answer reached the broker: a crash, a refused model call, a lost machine) is charged on Continue. Its metered cost is what the cost ledger holds for the
 * task beyond what the worker reported: a call the gateway refused, with no usage, is $0. When the ledger cannot say (no reader, a throw, a figure that is not a number) it is charged at its reserve: an unknown
 * spend is never read as nothing, so Stop and Continue cannot slip a page past the cap (review M2). Whole cents, rounded up.
 */
async function outPageCents(deps: Pick<WikiBuildReadDeps, "taskSpendUsd">, pointer: WikiBuildPointer): Promise<number> {
  if (pointer.granted === undefined) return 0;
  const reserve = pointer.limits.pageReserveCents;
  if (deps.taskSpendUsd === undefined) return reserve;
  try {
    const usd = await deps.taskSpendUsd(pointer.taskId);
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return reserve;
    return Math.max(0, Math.ceil(Math.round(usd * 1_000_000) / 10_000) - pointer.spentCents);
  } catch { return reserve; }
}

function remainingPages(pointer: WikiBuildPointer): WikiPagePlan[] {
  const done = new Set([...pointer.keptFromEarlier, ...pointer.doneIds]);
  return pointer.plan.filter((page) => !done.has(page.id));
}

function staleAt(pointer: WikiBuildPointer): number {
  return Date.parse(pointer.startedAt) + (pointer.limits.wallClockMin + STALE_GRACE_MIN) * 60_000;
}

/** The word a pointer ended with, including a run that never reported an end past its clock (stale: infrastructure). */
function endWordOf(pointer: WikiBuildPointer, now: number): WikiBuildEndWord | undefined {
  if (pointer.end !== undefined) return pointer.end.word;
  return Number.isFinite(staleAt(pointer)) && now > staleAt(pointer) ? (pointer.stop === undefined ? "infrastructure" : "stopped_by_person") : undefined;
}

/** The words a build's end is told in: the end word's own, except that a run a gateway refusal stopped for a limit names that limit (the company's month is not "the build's spending limit"). */
const wikiEndWords = (word: WikiBuildEndWord, limit: StopLimit | undefined): string => (word === "budget_used" && limit !== undefined ? stopWords({ limit }) : WIKI_BUILD_WORDS[word]);

/**
 * What a stopped build says about Continue: offered only when it would be accepted (the same room test `relaunch` makes, against the limits as they are now). Pages left and no room is said so, with the one true next step:
 * the build's own limit cannot be changed from the page yet, and the pages it finished are kept.
 */
async function continueOf(deps: WikiBuildReadDeps, pointer: WikiBuildPointer, project: string): Promise<Pick<WikiBuildView, "canContinue" | "needsLimit" | "nextStep">> {
  const left = remainingPages(pointer).length > 0;
  const limits = effectiveWikiBuildLimits(await deps.limitSetting?.(project), await deps.limitLock?.());
  const room = wikiPageFits(buildSpendOf(pointer) + await outPageCents(deps, pointer), limits);
  return { canContinue: left && room, ...(left && !room ? { needsLimit: true as const, nextStep: WIKI_BUILD_WORDS.raiseCap } : {}) };
}

export async function wikiBuildState(deps: WikiBuildReadDeps, project: string): Promise<WikiBuildView> {
  const pointer = await readWikiBuildPointer(deps.store, deps.companyId, project);
  if (pointer === undefined) return { status: "none", limits: effectiveWikiBuildLimits(await deps.limitSetting?.(project), await deps.limitLock?.()), payer: "project" };
  const summary: WikiBuildSummary = {
    pagesPlanned: pointer.plan.filter((page) => page.kind !== "topic_plan").length, pagesWritten: pointer.pagesWritten, pagesKeptFromEarlier: pointer.keptFromEarlier.length,
    claimsKept: pointer.claimsKept, claimsDropped: pointer.claimsDropped, spentCents: buildSpendOf(pointer),
  };
  const base = { limits: pointer.limits, taskId: pointer.taskId, startedAt: pointer.startedAt, summary, payer: "project" as const };
  const word = endWordOf(pointer, deps.now());
  if (word === undefined) return { status: "running", ...base };
  const stoppedBy = word === "stopped_by_person" && pointer.stop !== undefined
    ? { stoppedBy: { name: oneLineText(await deps.displayName?.(pointer.stop.by).catch(() => undefined), 100) || "Unknown", at: pointer.stop.at } } : {};
  // The message stays the one every Cloud already reads; pages finished without a page are carried in `notWritten` (a field an older Cloud ignores), never in a new sentence.
  const gaps = pointer.notWritten?.length ?? 0;
  if (word === "built") return { status: "built", ...base, stop: word, message: WIKI_BUILD_WORDS.built, ...(gaps > 0 ? { notWritten: gaps } : {}) };
  return { status: "stopped", ...base, stop: word, message: wikiEndWords(word, pointer.end?.limit), ...(await continueOf(deps, pointer, project)), ...(gaps > 0 ? { notWritten: gaps } : {}), ...stoppedBy };
}

// ---- start, continue, stop

/** The task flow's start and cancel, as a build run uses them (wired by the follow-up PR). */
export interface WikiBuildStarter {
  /**
   * Starts the run as a task of the caller with purpose `wiki_build`, paid by `payer` (the project), with the pointer's write (`pointerItemFor(taskId)`) in the start's own transaction.
   * A repeat of `requestId` answers the first run's task and starts nothing. A pointer that moved is `WORKSPACE_BUSY`. The task's preparation reads exactly `pins`.
   */
  start(request: {
    requestId: string; project: string; text: string; payer: { kind: typeof WIKI_BUILD_PAYER_KIND; project: string }; limits: WikiBuildLimits; pins: WikiBuildPins;
    pointerItemFor(taskId: string): TransactItem; notesItemFor(taskId: string): TransactItem | undefined;
  }): Promise<{ taskId: string; duplicate: boolean }>;
  cancel(request: { taskId: string; requestId: string }): Promise<void>;
}

export interface WikiBuildDeps extends WikiBuildReadDeps {
  starter: WikiBuildStarter | undefined;
  /** The caller's standing on the project, read live. Throws when it cannot be read (the action is refused). */
  standing(personId: string, project: string): Promise<WikiBuildStanding>;
  /** The install has a model gateway that meters and prices the run. False: refused ("Connect an AI key"). */
  modelAccessConfigured: boolean;
  /** Whether the company has an AI key connected, as the gateway says. "unknown": allowed (the gateway refuses at the first call and the run ends `needs_ai_key`). */
  aiKey(): Promise<"connected" | "missing" | "unknown">;
  /**
   * The project's latest file map (W0), or undefined when none was made. `remake`: make a new one even when one was kept or made a moment ago (the last run was pinned to a commit the branch no longer holds, so a kept map
   * would pin it again).
   */
  fileMap(project: string, options?: { remake?: boolean }): Promise<WikiFileMap | undefined>;
  /** The default branch's head of each repository of the project, as the code host says now. A repository that cannot be read is left out. */
  defaultBranchHeads(project: string): Promise<Array<{ repo: string; commit: string }>>;
  /** An archived project takes no new work. */
  requireNewWork?(project: string): Promise<void>;
  /** The wiki store's build record write (W2), so the Wiki tab shows a build is running. A failed write never undoes the start. */
  recordBuild?: ((record: WikiBuildRecord) => Promise<void>) | undefined;
}

async function recordNow(deps: WikiBuildDeps, project: string): Promise<void> {
  if (deps.recordBuild === undefined) return;
  try {
    const pointer = await readWikiBuildPointer(deps.store, deps.companyId, project);
    if (pointer !== undefined) await deps.recordBuild(wikiBuildRecordOf(pointer));
  } catch { /* a view for people only */ }
}

/** The sentence the run's task is asked: the project's own name and nothing from a repository. */
export function wikiBuildRequestText(project: string): string {
  return `Build the project wiki for ${project} from its code.`;
}

/** Fixed words: nothing of the body (not even a field name it sent) is echoed. */
const bodyError = () => agentXError("CONFIG_INVALID", "the request is not valid");

async function requireManager(deps: WikiBuildDeps, personId: string, project: string): Promise<void> {
  let standing: WikiBuildStanding;
  try { standing = await deps.standing(personId, project); } catch { throw agentXError("FORBIDDEN", WIKI_BUILD_WORDS.notAllowed); }
  if (standing.access === "none") throw agentXError("PROJECT_NOT_FOUND", "project not found");
  if (standing.access !== "manage") throw agentXError("FORBIDDEN", WIKI_BUILD_WORDS.notAllowed);
}

async function requireKey(deps: WikiBuildDeps): Promise<void> {
  if (!deps.modelAccessConfigured) throw agentXError("MODEL_PROXY_UNAVAILABLE", WIKI_BUILD_WORDS.connectKey);
  let key: "connected" | "missing" | "unknown";
  try { key = await deps.aiKey(); } catch { key = "unknown"; }
  if (key === "missing") throw agentXError("MODEL_PROXY_UNAVAILABLE", WIKI_BUILD_WORDS.connectKey);
}

async function launch(
  deps: WikiBuildDeps, personId: string, project: string, requestId: string,
  shape: {
    pins: WikiBuildPins; plan: WikiPagePlan[]; keptFromEarlier: string[]; continuedFrom?: string; notes: string | undefined; notesBy?: string; buildKind: "first" | "refresh"; spentEarlierCents: number; unattended?: true; trigger?: "auto"; topics?: PlannedTopic[]; maxPageCents?: number; resnapshotOf?: string; chipsOn?: string[];
    leftOut?: Array<{ repo: string; path: string }>; notWritten?: Array<{ pageId: string; reason: string }>; tooLarge?: string[];
  }, seenTaskId: string | undefined,
): Promise<string> {
  const starter = deps.starter!;
  const measured = await deps.measured?.(project).catch(() => undefined);
  const [setting, lock] = [await deps.limitSetting?.(project), await deps.limitLock?.()];
  const limits = limitsWithMeasured(effectiveWikiBuildLimits(setting, lock), measured, shape.plan.length, namedWikiLimits(setting, lock));
  const startedAt = new Date(deps.now()).toISOString();
  const companySlot = await reserveWikiBuildSlot(deps.store, deps.companyId, project, Date.parse(startedAt), Date.parse(startedAt) + (limits.wallClockMin + STALE_GRACE_MIN) * 60_000);
  const payer = { kind: WIKI_BUILD_PAYER_KIND, project };
  const pointerFor = (taskId: string): WikiBuildPointer => ({
    companySlot, orgId: deps.companyId, project, taskId, requestId, requestedBy: personId, startedAt, limits, pins: shape.pins, plan: shape.plan, keptFromEarlier: shape.keptFromEarlier,
    ...(shape.continuedFrom === undefined ? {} : { continuedFrom: shape.continuedFrom }), doneIds: [], pagesWritten: 0, claimsKept: 0, claimsDropped: 0, spentCents: 0, spentEarlierCents: shape.spentEarlierCents, payer, buildKind: shape.buildKind,
    ...(shape.unattended === true ? { unattended: true as const } : {}),
    ...(shape.trigger === undefined ? {} : { trigger: shape.trigger }),
    ...(shape.topics === undefined ? {} : { topics: shape.topics }),
    ...(shape.maxPageCents === undefined ? {} : { maxPageCents: shape.maxPageCents }),
    ...(shape.resnapshotOf === undefined ? {} : { resnapshotOf: shape.resnapshotOf }),
    ...(shape.chipsOn === undefined ? {} : { chipsOn: shape.chipsOn }),
    ...(shape.leftOut === undefined || shape.leftOut.length === 0 ? {} : { leftOut: shape.leftOut }),
    ...(shape.notWritten === undefined || shape.notWritten.length === 0 ? {} : { notWritten: shape.notWritten }),
    ...(shape.tooLarge === undefined || shape.tooLarge.length === 0 ? {} : { tooLarge: shape.tooLarge }),
  });
  try {
    const started = await starter.start({
      requestId, project, text: wikiBuildRequestText(project), payer, limits, pins: shape.pins,
      pointerItemFor: (taskId) => wikiBuildPointerItem(pointerFor(taskId), seenTaskId),
      notesItemFor: (taskId) => shape.notes === undefined ? undefined : {
        kind: "put", item: { ...wikiBuildNotesKey({ orgId: deps.companyId, project, taskId }), entityType: "WIKI_BUILD_NOTES", orgId: deps.companyId, project, taskId, by: shape.notesBy ?? personId, notes: shape.notes, ...wikiExpiryOf(deps.now()) },
        condition: when.absent(),
      },
    });
    if (started.duplicate) await releaseWikiBuildSlot(deps.store, deps.companyId, companySlot);
    return started.taskId;
  } catch (error) {
    // A failed response can follow a committed task start. The port's strongly
    // consistent read tells us whether the running task already owns this slot.
    const committed = await readWikiBuildPointer(deps.store, deps.companyId, project);
    if (committed?.companySlot?.token !== companySlot.token) await releaseWikiBuildSlot(deps.store, deps.companyId, companySlot);
    if (error instanceof Error && (error as { code?: unknown }).code === "WORKSPACE_BUSY") throw agentXError("WORKSPACE_BUSY", WIKI_BUILD_WORDS.busy);
    throw error;
  }
}

/**
 * Start a fresh build: plan from the file map, pin the default branches now, start the task. A repeat of the request id answers the first request. One run at a time.
 */
export async function startWikiBuild(
  deps: WikiBuildDeps, personId: string, project: string, rawBody: unknown,
  /** W4 "Refresh now": the run writes only the planned pages `include` accepts (the changed, the marked wrong and the not yet written), and is a refresh even when there was no earlier run. */
  options?: { refresh?: { include(page: WikiPagePlan): boolean } },
): Promise<{ status: 200 | 202; view: WikiBuildView }> {
  const parsed = WikiBuildStartBodySchema.safeParse(rawBody);
  if (!parsed.success) throw bodyError();
  await requireManager(deps, personId, project);
  if (deps.starter === undefined) throw agentXError("NOT_FOUND", "building the wiki is not set up in this deployment");
  await requireKey(deps);
  const before = await readWikiBuildPointer(deps.store, deps.companyId, project);
  if (before?.requestId === requestIdOf(parsed.data)) return { status: 200, view: await wikiBuildState(deps, project) };
  await deps.requireNewWork?.(project);
  if (before !== undefined && endWordOf(before, deps.now()) === undefined) throw agentXError("WORKSPACE_BUSY", WIKI_BUILD_WORDS.busy);
  // A run that ended because its pinned commit is gone from the branch is not planned again from the same kept map: the next Build reads the branches again and pins what it reads.
  const map = await deps.fileMap(project, { remake: before !== undefined && endWordOf(before, deps.now()) === "code_moved" });
  if (map === undefined) throw agentXError("CONFIG_INVALID", WIKI_BUILD_WORDS.noMap);
  const pins = pinsOf(await deps.defaultBranchHeads(project), map);
  if (pins === undefined) throw agentXError("CONFIG_INVALID", WIKI_BUILD_WORDS.noRepositories);
  const limits = effectiveWikiBuildLimits(await deps.limitSetting?.(project), await deps.limitLock?.());
  const notes = cleanWikiNotes(parsed.data.notes);
  const planResult = planWikiPages({ map, repositories: pins.map((pin) => pin.repo), pages: limits.pages, chipsOn: parsed.data.chipsOn, notes, topics: before?.topics });
  const planned = planResult.pages;
  const refresh = options?.refresh;
  const plan = refresh === undefined ? planned : planned.filter((page) => refresh.include(page));
  if (refresh !== undefined && plan.length === 0) throw agentXError("CONFIG_INVALID", WIKI_CONTROLS_WORDS.nothingToRefresh);
  await launch(deps, personId, project, parsed.data.requestId, { pins, plan, keptFromEarlier: [], notes, buildKind: before === undefined && refresh === undefined ? "first" : "refresh", spentEarlierCents: 0, leftOut: planResult.leftOut, ...(before?.topics === undefined ? {} : { topics: before.topics }), ...(parsed.data.chipsOn === undefined ? {} : { chipsOn: parsed.data.chipsOn }) }, before?.taskId);
  await recordNow(deps, project);
  return { status: 202, view: await wikiBuildState(deps, project) };
}

const requestIdOf = (body: { requestId: string }) => body.requestId;

/** Why a nightly refresh was not prepared (nothing was written). */
export type UnattendedRefreshSkip = "no_wiki" | "nothing_to_refresh" | "busy" | "needs_ai_key" | "no_map" | "no_repositories" | "unavailable";

/**
 * Lead 4 N1: prepares ONE nightly refresh for a project, with no person: the same plan as "Refresh now" (the pages that are flagged, have changed claims or no page yet) over fresh default-branch commits, the
 * project's own build limits, paid by the project. Nothing is started or written here. Answers why nothing is to be done, or `launch`, which starts the run through `deps.starter` (the host's SYSTEM-OWNER starter; a
 * person's starter is never used for it) with the pointer written in the start's own transaction, `requestedBy` the project's system owner and `unattended` set. The caller puts `launch` behind the one unattended
 * door (`startUnattendedRun`), so the switch, the cap, admission and the one-run-per-request rule all hold before anything starts. `requestId` is the night's own id: a repeat answers the first run.
 */
export async function prepareUnattendedWikiRefresh(
  deps: WikiBuildDeps, project: string, requestId: string, include: (page: WikiPagePlan) => boolean, owner: string,
  /** `auto`: Rovara's own build when a project connects or gains a repository (the record says `auto`; the run goes on while the company's automatic runs are on, not only while nightly upkeep is). */
  options?: { auto?: boolean },
): Promise<{ skip: UnattendedRefreshSkip } | { limits: WikiBuildLimits; launch(): Promise<{ taskId: string; duplicate: boolean }>; existing?: { taskId: string } }> {
  if (!z.string().uuid().safeParse(requestId).success) throw bodyError();
  if (deps.starter === undefined || !deps.modelAccessConfigured) return { skip: "needs_ai_key" };
  let key: "connected" | "missing" | "unknown";
  try { key = await deps.aiKey(); } catch { key = "unknown"; }
  if (key === "missing") return { skip: "needs_ai_key" };
  const before = await readWikiBuildPointer(deps.store, deps.companyId, project);
  const [setting, lock] = [await deps.limitSetting?.(project), await deps.limitLock?.()];
  const limits = effectiveWikiBuildLimits(setting, lock);
  if (before?.requestId === requestId) return { limits, launch: async () => ({ taskId: before.taskId, duplicate: true }), existing: { taskId: before.taskId } };
  try { await deps.requireNewWork?.(project); } catch { return { skip: "unavailable" }; }
  if (before !== undefined && endWordOf(before, deps.now()) === undefined) return { skip: "busy" };
  const map = await deps.fileMap(project);
  if (map === undefined) return { skip: "no_map" };
  const pins = pinsOf(await deps.defaultBranchHeads(project), map);
  if (pins === undefined) return { skip: "no_repositories" };
  const planResult = planWikiPages({ map, repositories: pins.map((pin) => pin.repo), pages: limits.pages, chipsOn: undefined, notes: undefined, topics: before?.topics });
  const plan = planResult.pages.filter((page) => include(page));
  if (plan.length === 0) return { skip: "nothing_to_refresh" };
  return {
    limits: limitsWithMeasured(limits, await deps.measured?.(project).catch(() => undefined), plan.length, namedWikiLimits(setting, lock)),
    launch: async () => {
      const taskId = await launch(deps, owner, project, requestId, { pins, plan, keptFromEarlier: [], notes: undefined, buildKind: options?.auto === true && before === undefined ? "first" : "refresh", spentEarlierCents: 0, unattended: true, ...(options?.auto === true ? { trigger: "auto" as const } : {}), ...(before?.topics === undefined ? {} : { topics: before.topics }), leftOut: planResult.leftOut }, before?.taskId);
      await recordNow(deps, project);
      return { taskId, duplicate: false };
    },
  };
}

/** The pins: one per readable repository the map lists, at the head the code host gave now. Undefined when none. */
function pinsOf(heads: ReadonlyArray<{ repo: string; commit: string }>, map: WikiFileMap): WikiBuildPins | undefined {
  const mapped = new Set(map.repositories.filter((repo) => repo.status !== "unavailable").map((repo) => repo.name));
  const seen = new Set<string>();
  const pins = heads.filter((head) => mapped.has(head.repo) && !seen.has(head.repo) && seen.add(head.repo) !== undefined).map((head) => ({ repo: head.repo, commit: head.commit }));
  const parsed = WikiBuildPinsSchema.safeParse(pins);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Continue a stopped build: the same commits and the same plan, skipping every page an earlier run finished. The build cap holds across runs: what earlier runs spent is carried, and the limits are read as they are now ("Raise cap and continue").
 */
export async function continueWikiBuild(deps: WikiBuildDeps, personId: string, project: string, rawBody: unknown): Promise<{ status: 200 | 202; view: WikiBuildView }> {
  const parsed = WikiBuildContinueBodySchema.safeParse(rawBody);
  if (!parsed.success) throw bodyError();
  await requireManager(deps, personId, project);
  if (deps.starter === undefined) throw agentXError("NOT_FOUND", "building the wiki is not set up in this deployment");
  await requireKey(deps);
  const before = await readWikiBuildPointer(deps.store, deps.companyId, project);
  if (before?.requestId === parsed.data.requestId) return { status: 200, view: await wikiBuildState(deps, project) };
  await deps.requireNewWork?.(project);
  if (before === undefined) throw agentXError("CONFIG_INVALID", WIKI_BUILD_WORDS.nothingToContinue);
  const word = endWordOf(before, deps.now());
  if (word === undefined) throw agentXError("WORKSPACE_BUSY", WIKI_BUILD_WORDS.busy);
  if (word === "built" || remainingPages(before).length === 0) throw agentXError("CONFIG_INVALID", WIKI_BUILD_WORDS.nothingToContinue);
  // A run that ended because its pinned commit is gone from the branch (a rewrite) is continued over a NEW snapshot: new pins, the same plan and the pages already finished.
  await relaunch(deps, personId, project, before, parsed.data.requestId, { repin: word === "code_moved" });
  await recordNow(deps, project);
  return { status: 202, view: await wikiBuildState(deps, project) };
}

/** A run's plan over a NEW snapshot: the branches are read again (a new file map, bypassing the kept one) and pinned; a first build with nothing finished is planned again, any other keeps its plan over the repositories still pinned. */
async function repinned(deps: WikiBuildDeps, project: string, before: WikiBuildPointer, limits: WikiBuildLimits, notes: string | undefined): Promise<{ pins: WikiBuildPins; plan: WikiPagePlan[]; leftOut: Array<{ repo: string; path: string }> | undefined }> {
  const map = await deps.fileMap(project, { remake: true });
  if (map === undefined) throw agentXError("CONFIG_INVALID", WIKI_BUILD_WORDS.noMap);
  const pins = pinsOf(await deps.defaultBranchHeads(project), map);
  if (pins === undefined) throw agentXError("CONFIG_INVALID", WIKI_BUILD_WORDS.noRepositories);
  const names = new Set(pins.map((pin) => pin.repo));
  const untouched = before.buildKind === "first" && before.keptFromEarlier.length === 0 && before.doneIds.length === 0;
  const replanned = untouched ? planWikiPages({ map, repositories: [...names], pages: limits.pages, chipsOn: before.chipsOn, notes, topics: before.topics }) : undefined;
  const plan = replanned?.pages ?? before.plan.filter((page) => page.repo === undefined || names.has(page.repo));
  if (plan.length === 0) throw agentXError("CONFIG_INVALID", WIKI_BUILD_WORDS.nothingToContinue);
  return { pins, plan, leftOut: replanned?.leftOut ?? before.leftOut?.filter((entry) => names.has(entry.repo)) };
}

/**
 * Starts the run that carries on from `before` (an ended run). The build cap holds across runs: what earlier runs spent is carried, and the limits are read as they are now ("Raise cap and continue"). A page that was out when
 * the run ended reported no spend: it is charged what the cost ledger holds for it (its reserve when that cannot be read), so Stop and Continue cannot slip a page past the cap. `repin`: read the branches again (a NEW file map, bypassing the kept one) and pin what they hold now, over the
 * same plan; a first build with nothing finished is planned again from the new map. Without it, the same commits as before. Returns the new run's task id.
 */
async function relaunch(
  deps: WikiBuildDeps, personId: string, project: string, before: WikiBuildPointer, requestId: string, options: { repin: boolean; resnapshotOf?: string },
): Promise<string> {
  const limits = effectiveWikiBuildLimits(await deps.limitSetting?.(project), await deps.limitLock?.());
  const spentEarlierCents = buildSpendOf(before) + await outPageCents(deps, before);
  if (!wikiPageFits(spentEarlierCents, limits)) throw agentXError("BUDGET_EXCEEDED", WIKI_BUILD_WORDS.raiseCap);
  const notesRow = await deps.store.get(wikiBuildNotesKey({ orgId: deps.companyId, project, taskId: before.taskId }));
  const ownNotes = notesRow?.["orgId"] === deps.companyId && notesRow["project"] === project;
  const notes = ownNotes ? cleanWikiNotes(notesRow["notes"]) : undefined;
  // The notes keep their author, so erasing that person removes every copy.
  const notesBy = ownNotes && typeof notesRow["by"] === "string" ? notesRow["by"] : undefined;
  const { pins, plan, leftOut } = options.repin ? await repinned(deps, project, before, limits, notes) : before;
  return await launch(deps, personId, project, requestId, {
    pins, plan, keptFromEarlier: [...new Set([...before.keptFromEarlier, ...before.doneIds])], continuedFrom: before.taskId, notes, ...(notesBy === undefined ? {} : { notesBy }), buildKind: before.buildKind === "refresh" ? "refresh" : "first", spentEarlierCents,
    ...(options.resnapshotOf === undefined ? {} : { resnapshotOf: options.resnapshotOf }),
    ...(before.chipsOn === undefined ? {} : { chipsOn: before.chipsOn }),
    ...(leftOut === undefined ? {} : { leftOut }), ...(before.notWritten === undefined ? {} : { notWritten: before.notWritten }),
    ...(before.tooLarge === undefined ? {} : { tooLarge: before.tooLarge }),
    ...carriedOver(before),
  }, before.taskId);
}

/** What a continued run keeps of the run before it: the planned topics, who started it (Rovara by itself) and its dearest page so far. */
function carriedOver(before: Pick<WikiBuildPointer, "topics" | "trigger" | "maxPageCents">): Pick<WikiBuildPointer, "topics" | "trigger" | "maxPageCents"> {
  return {
    ...(before.topics === undefined ? {} : { topics: before.topics }),
    ...(before.trigger === undefined ? {} : { trigger: before.trigger }),
    ...(before.maxPageCents === undefined ? {} : { maxPageCents: before.maxPageCents }),
  };
}

/** The request id of the one automatic new snapshot of a run: derived from the run's task, so a repeat of the hook answers the first (and starts nothing more). */
export function resnapshotRequestId(taskId: string): string {
  const hex = createHash("sha256").update(`wiki-build-resnapshot:${taskId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * A build run whose preparation found the commit it was pinned to gone from the default branch (a rewrite, a force-push) and so ended `code_moved`: takes ONE fresh snapshot (a new file map, bypassing the kept one) and starts the
 * run again over the new pins, with no person asked. Exactly one per attempt: a run that is itself such a retry (`resnapshotOf`), a nightly run, a run that has not ended `code_moved`, and a newer run of the project start nothing.
 * Never throws for a refusal (no key, archived, no room under the cap, no map): the run then stays ended `code_moved` and the next Build or Continue pins again. Returns the new run's task id.
 */
export async function resnapshotWikiBuild(deps: WikiBuildDeps, project: string, failedTaskId: string): Promise<string | undefined> {
  if (deps.starter === undefined) return undefined;
  const before = await readWikiBuildPointer(deps.store, deps.companyId, project);
  if (before === undefined || before.taskId !== failedTaskId || before.end?.word !== "code_moved" || before.resnapshotOf !== undefined || before.unattended === true) return undefined;
  try {
    await requireKey(deps);
    await deps.requireNewWork?.(project);
    return await relaunch(deps, before.requestedBy, project, before, resnapshotRequestId(failedTaskId), { repin: true, resnapshotOf: failedTaskId });
  } catch {
    return undefined;
  }
}

/** Stop the running build. Who pressed Stop is written BEFORE the cancel; every page already finished stays. */
export async function stopWikiBuild(deps: WikiBuildDeps, personId: string, project: string, rawBody: unknown): Promise<{ status: 200 | 202; view: WikiBuildView }> {
  const parsed = WikiBuildStopBodySchema.safeParse(rawBody);
  if (!parsed.success) throw bodyError();
  await requireManager(deps, personId, project);
  const pointer = await readWikiBuildPointer(deps.store, deps.companyId, project);
  if (pointer === undefined || pointer.end !== undefined) return { status: 200, view: await wikiBuildState(deps, project) };
  if (deps.starter === undefined) throw agentXError("NOT_FOUND", "building the wiki is not set up in this deployment");
  await deps.store.update({
    key: wikiBuildRunKey(pointer), ops: [change.setIfAbsent("stop", { by: personId, at: new Date(deps.now()).toISOString() })], condition: when.and(when.present(), when.eq("taskId", pointer.taskId)),
  });
  await deps.starter.cancel({ taskId: pointer.taskId, requestId: parsed.data.requestId });
  // A cancelled task reports no more pages: the run ends now, as stopped.
  await endWikiBuild(deps.store, { orgId: deps.companyId, project, taskId: pointer.taskId }, "stopped_by_person", deps.now);
  await recordNow(deps, project);
  return { status: 202, view: await wikiBuildState(deps, project) };
}

/**
 * Ends the run with a word (the first word stands). A page that is out stays granted, so the worker can still hand in a page it finished (a stop keeps finished pages); no new page is granted.
 */
/** A pointer's end: the word, when, and (W-STOP) the limit that stopped the run when a gateway refusal did. */
const endOf = (word: WikiBuildEndWord, at: string, limit: StopLimit | undefined): NonNullable<WikiBuildPointer["end"]> => (limit === undefined ? { word, at } : { word, at, limit });

export async function endWikiBuild(store: Pick<DocumentStore, "get" | "update">, scope: WikiRunScope, word: WikiBuildEndWord, now: () => number, limit?: StopLimit): Promise<boolean> {
  const pointer = await readWikiBuildPointer(store, scope.orgId, scope.project);
  const written = await store.update({
    key: wikiBuildRunKey(scope), ops: [change.setIfAbsent("end", endOf(word, new Date(now()).toISOString(), limit))],
    condition: when.and(when.present(), when.eq("taskId", scope.taskId), when.notExists("end")),
  });
  // Retry a failed release even when the first end write already succeeded.
  if (pointer?.taskId === scope.taskId && pointer.companySlot !== undefined) await releaseWikiBuildSlot(store, scope.orgId, pointer.companySlot);
  return written.applied;
}

/** Person erase (review fix 7): the build notes a person wrote in this project are removed. The wiki store's own erase step covers its rows. */
export async function eraseWikiBuildNotes(store: Pick<DocumentStore, "query" | "delete">, scope: { orgId: OrgId; project: string }, personId: string): Promise<number> {
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await store.query({ pk: wikiBuildPartition(scope), sk: { op: "beginsWith", prefix: "NOTES#" }, ...(cursor === undefined ? {} : { cursor }) });
    for (const row of page.items) {
      if (row["by"] !== personId || typeof row["taskId"] !== "string") continue;
      const done = await store.delete({ key: wikiBuildNotesKey({ ...scope, taskId: row["taskId"] }), condition: when.eq("by", personId) });
      if (done.applied) removed += 1;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return removed;
}

// ---- the page loop

export interface WikiPageLoopDeps {
  store: DocumentStore;
  companyId: OrgId;
  now: () => number;
  standing(personId: string, project: string): Promise<WikiBuildStanding>;
  /** The code host's file read at a commit (the project's own repositories only). */
  read: CitationFileReader | undefined;
  fileVersion?: ((repo: string, path: string, commit: string) => Promise<string | undefined>) | undefined;
  /** The wiki store's write seam for THIS company's project (W2 `WikiStore.pageSink(project)`). A sink of any other company or project is refused. */
  sink: WikiPageSink;
  /** The wiki store's build record write (W2 `WikiStore.writeBuild`), so the Wiki tab shows the last build. Absent: no record. A failed write never stops the run. */
  recordBuild?: ((record: WikiBuildRecord) => Promise<void>) | undefined;
  /**
   * Lead 4 N1: whether nightly upkeep is still ON for this company's project, read live before every page of an UNATTENDED run (its requester is the project's system owner, which has no standing as a person). Absent
   * or failing: not on, and the run ends `access_lost` (never a page without the switch).
   */
  upkeepOn?: ((project: string, options?: { auto?: boolean }) => Promise<boolean>) | undefined;
  /** Told once when an unattended run ends because the gateway paused upkeep (its reason): the admins' notice is written there. A failure here never changes the run's end. */
  onUpkeepPaused?: ((scope: WikiRunScope, reason: UpkeepPauseReason) => Promise<void>) | undefined;
}

/** The store's stop reason for an end word. */
const STOP_REASON: Readonly<Record<WikiBuildEndWord, WikiBuildRecord["stopReason"] | undefined>> = {
  built: undefined, budget_used: "cap", pages_used: "cap", time_used: "failed", stopped_by_person: "person", needs_ai_key: "no_ai_key", repo_unreadable: "repo_unreadable",
  access_lost: "failed", infrastructure: "failed", code_moved: "failed", upkeep_paused: "cap", page_too_large: "cap",
};

/** The record's word for a check's drop reason: the model's unreadable answer reads as `unreadable`; a reason the record has no word for is not listed (it is still counted in `notWritten`). */
function recordDropReason(reason: string): (typeof WIKI_CLAIM_DROP_REASONS)[number] | undefined {
  if (reason === "unreadable_draft") return "unreadable";
  return (WIKI_CLAIM_DROP_REASONS as readonly string[]).includes(reason) ? reason as (typeof WIKI_CLAIM_DROP_REASONS)[number] : undefined;
}

/** The build report's two lists: the pages finished without a page (with the record's word for why) and the folders left out for the page limit. Only values the record's own schema accepts go in. */
function reportListsOf(pointer: Pick<WikiBuildPointer, "notWritten" | "leftOut">): Pick<WikiBuildRecord, "dropped" | "skipped"> {
  const dropped = (pointer.notWritten ?? []).flatMap((entry) => { const reason = recordDropReason(entry.reason); return reason === undefined ? [] : [{ pageId: entry.pageId, reason }]; }).slice(0, WIKI_LIMITS.droppedPerBuild);
  const skipped = (pointer.leftOut ?? []).filter((entry) => WikiRepoSchema.safeParse(entry.repo).success && WikiPathSchema.safeParse(entry.path).success)
    .slice(0, WIKI_LIMITS.skippedPerBuild).map((entry) => ({ repo: entry.repo, path: entry.path, reason: "page_cap" as const }));
  return { dropped, skipped };
}

/** The pointer change that lists a page finished without a page (none for a page that was written). */
function notWrittenOps(pointer: Pick<WikiBuildPointer, "notWritten">, pageId: string, checked: { page: unknown; dropped: Record<string, number> }): Array<ReturnType<typeof change.set>> {
  return checked.page === undefined ? [change.set("notWritten", [...(pointer.notWritten ?? []), { pageId, reason: dominantDropReason(checked.dropped) }])] : [];
}

/** The reason a page was finished without a page: the check's most common drop reason (the first on a tie), or `uncited` when there was nothing to keep at all. */
function dominantDropReason(dropped: Record<string, number>): string {
  return Object.entries(dropped).sort(([, a], [, b]) => b - a)[0]?.[0] ?? "uncited";
}

/** The store's word for who started a build: Rovara by itself (`auto`), the nightly upkeep, or a person's first build or refresh. */
function recordKindOf(pointer: Pick<WikiBuildPointer, "unattended" | "trigger" | "buildKind">): WikiBuildRecord["kind"] {
  if (pointer.unattended === true) return pointer.trigger === "auto" ? "auto" : "nightly";
  return pointer.buildKind === "refresh" ? "refresh" : "first";
}

/** Cost per build, measured: what the build planned (the planning step is not a page) and its dearest page. */
function costOf(pointer: Pick<WikiBuildPointer, "plan" | "maxPageCents">): Pick<WikiBuildRecord, "pagesPlanned" | "maxPageCents"> {
  const pagesPlanned = Math.min(1_000, pointer.plan.filter((page) => page.kind !== "topic_plan").length);
  const max = pointer.maxPageCents;
  return max === undefined || !Number.isSafeInteger(max) ? { pagesPlanned } : { pagesPlanned, maxPageCents: Math.min(1_000_000, max) };
}

/** The store's build record of a run, as it stands. Pure. */
export function wikiBuildRecordOf(pointer: WikiBuildPointer): WikiBuildRecord {
  // The report's lists, from what the run kept: pages finished without a page (with the check's reason, when the store's record has a word for it) and the folders left out for the page limit. Only values the record's own schema accepts go in.
  const { dropped, skipped } = reportListsOf(pointer);
  const kind = recordKindOf(pointer);
  const word = pointer.end?.word;
  return {
    buildId: pointer.taskId, kind, state: word === undefined ? "running" : word === "built" ? "done" : word === "stopped_by_person" || word === "budget_used" || word === "pages_used" || word === "upkeep_paused" || word === "page_too_large" ? "stopped" : "failed",
    ...(pointer.unattended === true ? {} : { startedBy: pointer.requestedBy }), taskId: pointer.taskId, startedAt: pointer.startedAt, ...(pointer.end === undefined ? {} : { endedAt: pointer.end.at }),
    repos: pointer.pins.map((pin) => ({ repo: pin.repo, commit: pin.commit })),
    counts: { pagesWritten: pointer.pagesWritten, claimsKept: pointer.claimsKept, claimsDropped: pointer.claimsDropped, skipped: skipped.length },
    dropped, skipped, ...(Number.isSafeInteger(buildSpendOf(pointer)) ? { spentCents: buildSpendOf(pointer) } : {}),
    // Cost per build, measured: what the build planned and its dearest page (the estimate and the caps are derived from finished builds' figures).
    ...costOf(pointer),
    ...(word === undefined || STOP_REASON[word] === undefined ? {} : { stopReason: STOP_REASON[word] }),
  };
}

async function recordBuild(deps: WikiPageLoopDeps, scope: WikiRunScope): Promise<void> {
  if (deps.recordBuild === undefined) return;
  try {
    const pointer = await readWikiBuildPointer(deps.store, deps.companyId, scope.project);
    if (pointer?.taskId === scope.taskId) await deps.recordBuild(wikiBuildRecordOf(pointer));
  } catch { /* the record is a view for people; the run's own pointer is the truth */ }
}

export type WikiPageJob =
  /**
   * `spendCeilingCents`: the most this run's own metered spend (the `spentCents` the worker reports) may reach: what is left of the build cap, and at most one page's reserve above what the broker
   * already knows was spent. The worker stops its session there (a page that cannot finish inside its reserve ends the run `budget_used`); the broker grants no page whose reserve does not fit under the cap.
   */
  | { kind: "page"; page: WikiPagePlan; pins: WikiBuildPins; instructions: string; notes?: string; spendCeilingCents: number }
  | { kind: "end"; word: WikiBuildEndWord };

const CALLBACK_REFUSED = "this callback does not belong to the project's current wiki build";

async function runPointer(deps: WikiPageLoopDeps, scope: WikiRunScope): Promise<WikiBuildPointer> {
  if (scope.orgId !== deps.companyId || deps.sink.companyId !== scope.orgId || deps.sink.project !== scope.project) throw agentXError("CALLBACK_FORBIDDEN", CALLBACK_REFUSED);
  const pointer = await readWikiBuildPointer(deps.store, deps.companyId, scope.project);
  if (pointer === undefined || pointer.taskId !== scope.taskId) throw agentXError("CALLBACK_FORBIDDEN", CALLBACK_REFUSED);
  return pointer;
}

async function jobFor(deps: WikiPageLoopDeps, pointer: WikiBuildPointer, page: WikiPagePlan, spentCents: number): Promise<WikiPageJob> {
  const notesRow = await deps.store.get(wikiBuildNotesKey(pointer));
  const framed = notesRow?.["orgId"] === pointer.orgId && notesRow["project"] === pointer.project ? frameWikiNotes(cleanWikiNotes(notesRow["notes"])) : undefined;
  // The ceiling is the most this run's metered spend may reach: what is left of the build cap, and never more than what the broker KNOWS was spent plus ONE page's reserve. The worker reports its spend only between pages, so a page
  // that dies unreported (a Stop, a crash, a lost machine) cost at most its reserve, which is exactly what a continue charges for a page that was out: the cap cannot be slipped past by stopping and continuing (review M2).
  const capLeft = Math.max(0, pointer.limits.budgetCents - (Number.isSafeInteger(pointer.spentEarlierCents) ? pointer.spentEarlierCents : pointer.limits.budgetCents));
  const ceiling = Math.min(capLeft, Math.max(0, spentCents) + pointer.limits.pageReserveCents);
  const folders = page.kind === "topic_plan" ? pointer.plan.flatMap((entry) => (entry.kind === "module" && entry.repo !== undefined && entry.path !== undefined ? [{ repo: entry.repo, path: entry.path }] : [])) : undefined;
  return { kind: "page", page, pins: pointer.pins, instructions: wikiPageInstructions(page, pointer.pins, folders === undefined ? {} : { folders }), spendCeilingCents: ceiling, ...(framed === undefined ? {} : { notes: framed }) };
}

async function ended(deps: WikiPageLoopDeps, scope: WikiRunScope, word: WikiBuildEndWord): Promise<WikiPageJob> {
  await endWikiBuild(deps.store, scope, word, deps.now);
  await recordBuild(deps, scope);
  const after = await readWikiBuildPointer(deps.store, deps.companyId, scope.project);
  return { kind: "end", word: after?.end?.word ?? word };
}

/**
 * The next page of the run, or how it ends. `spentCents` is the run's spend so far as the worker's session counts it. Order of the checks: an end already recorded; the requester's
 * standing (read now); a stop; the clock; a page already out (answered again); no page left (built); the page limit; the cap with the next page's reserve.
 */
export async function nextWikiPage(deps: WikiPageLoopDeps, scope: WikiRunScope, rawBody: unknown): Promise<WikiPageJob> {
  const parsed = WikiNextBodySchema.safeParse(rawBody);
  const pointer = await runPointer(deps, scope);
  if (pointer.end !== undefined) return { kind: "end", word: pointer.end.word };
  // A spend the broker cannot read is a run that cannot tell what it spent: it stops.
  if (!parsed.success) return ended(deps, scope, "infrastructure");
  const spent = Math.max(pointer.spentCents, parsed.data.spentCents);
  if (spent !== pointer.spentCents) {
    await deps.store.update({ key: wikiBuildRunKey(scope), ops: [change.set("spentCents", spent)], condition: when.and(when.eq("taskId", scope.taskId), when.lte("spentCents", spent)) });
  }
  let standing: WikiBuildStanding["access"];
  try {
    // A nightly refresh was started by no person: it goes on only while upkeep is ON for this project (read now), and never on any person's standing.
    standing = pointer.unattended === true ? (deps.upkeepOn !== undefined && await deps.upkeepOn(pointer.project, { auto: pointer.trigger === "auto" }) ? "manage" : "none") : (await deps.standing(pointer.requestedBy, pointer.project)).access;
  } catch { standing = "none"; }
  if (standing !== "manage") return ended(deps, scope, "access_lost");
  if (pointer.stop !== undefined) return ended(deps, scope, "stopped_by_person");
  if (deps.now() - Date.parse(pointer.startedAt) > pointer.limits.wallClockMin * 60_000) return ended(deps, scope, "time_used");
  if (pointer.granted !== undefined) {
    const out = pointer.plan.find((page) => page.id === pointer.granted!.pageId);
    if (out !== undefined) return jobFor(deps, pointer, out, spent);
  }
  const next = remainingPages(pointer)[0];
  if (next === undefined) return ended(deps, scope, "built");
  if (pointer.doneIds.filter((id) => id !== WIKI_TOPIC_PLAN_ID).length >= pointer.limits.pages) return ended(deps, scope, "pages_used");
  if (!wikiPageFits(buildSpendOf({ spentCents: spent, spentEarlierCents: pointer.spentEarlierCents }), pointer.limits)) return ended(deps, scope, "budget_used");
  const grant = await deps.store.update({
    key: wikiBuildRunKey(scope), ops: [change.set("granted", { pageId: next.id, at: new Date(deps.now()).toISOString() })],
    condition: when.and(when.eq("taskId", scope.taskId), when.notExists("end"), when.notExists("granted"), when.notExists("stop")),
  });
  if (!grant.applied) {
    const now = await runPointer(deps, scope);
    if (now.end !== undefined) return { kind: "end", word: now.end.word };
    if (now.stop !== undefined) return ended(deps, scope, "stopped_by_person");
    const out = now.granted === undefined ? undefined : now.plan.find((page) => page.id === now.granted!.pageId);
    if (out === undefined) throw agentXError("CONFIG_INVALID", "the wiki build moved; ask again");
    return jobFor(deps, now, out, Math.max(now.spentCents, spent));
  }
  return jobFor(deps, pointer, next, spent);
}

/**
 * What a `page_too_large` answer is. `first`: the page hit its own ceiling for the first time in this build. `repeat`: it had already hit it in an earlier run. Undefined: not that answer, or the BUILD cap (not the page's
 * reserve) was what bound the ceiling, which is `budget_used` (the cap is what is used up).
 */
function pageCeilingHit(pointer: WikiBuildPointer, answer: z.infer<typeof WikiPageAnswerSchema>, pageId: string): "first" | "repeat" | undefined {
  const capLeft = pointer.limits.budgetCents - pointer.spentEarlierCents;
  if (answer.failure !== "page_too_large" || !(pointer.spentCents + pointer.limits.pageReserveCents <= capLeft)) return undefined;
  return pointer.tooLarge?.includes(pageId) === true ? "repeat" : "first";
}

/** The worker could not write the page: records the spend, releases the grant, ends the run with the failure's word (a `page_too_large` that is not the page's own ceiling is `budget_used`). */
async function endOnFailure(
  deps: WikiPageLoopDeps, scope: WikiRunScope, pointer: WikiBuildPointer, answer: z.infer<typeof WikiPageAnswerSchema>, pageId: string, spent: number, firstCeilingHit: boolean,
): Promise<WikiPageReceipt> {
  const failure = answer.failure === "page_too_large" && !firstCeilingHit ? "budget_used" : answer.failure!;
  const remembered = firstCeilingHit ? [change.set("tooLarge", [...new Set([...(pointer.tooLarge ?? []), pageId])])] : [];
  await deps.store.update({ key: wikiBuildRunKey(scope), ops: [change.set("spentCents", spent), change.remove("granted"), ...remembered], condition: when.and(when.eq("taskId", scope.taskId), when.lte("spentCents", spent)) });
  // Only an unattended run is ever paused by the upkeep limit; the same word from any other run is a fault.
  const paused = failure === "upkeep_paused" && pointer.unattended === true;
  const word: WikiBuildEndWord = failure === "upkeep_paused" && !paused ? "infrastructure" : failure;
  await endWikiBuild(deps.store, scope, word, deps.now, answer.limit);
  await recordBuild(deps, scope);
  if (paused) await deps.onUpkeepPaused?.(scope, answer.pause ?? "monthly_limit").catch(() => undefined);
  return { pageId, kept: false, claimsKept: 0, claimsDropped: 0, complete: false };
}

/** The citation check of a page's answer (or, for a page skipped at its second ceiling stop, nothing kept and the fixed reason). */
async function checkedPage(deps: WikiPageLoopDeps, scope: WikiRunScope, pointer: WikiBuildPointer, page: WikiPagePlan, rawDraft: unknown, skipped: boolean) {
  const none = (dropped: Record<string, number>) => ({ page: undefined, claimsKept: 0, claimsDropped: 0, dropped, complete: true });
  if (skipped) return none({ page_too_large: 1 });
  const draft = WikiPageDraftSchema.safeParse(rawDraft);
  if (!draft.success || draft.data.pageId !== page.id) return none({ unreadable_draft: 1 });
  return await checkWikiPage({
    read: deps.read, plan: page, draft: draft.data, pins: new Map(pointer.pins.map((pin) => [pin.repo, pin.commit])), taskId: scope.taskId,
    cache: storeCheckCache(deps.store, scope, deps.now), fileVersion: deps.fileVersion, now: deps.now,
  });
}

/** The pointer change that keeps the dearest page so far (cost per page, measured): what this page cost is the spend now less the spend the broker already knew. */
function maxPageOps(pointer: Pick<WikiBuildPointer, "spentCents" | "maxPageCents">, spent: number): Array<ReturnType<typeof change.set>> {
  const cost = Math.max(0, spent - pointer.spentCents);
  return cost > (pointer.maxPageCents ?? 0) ? [change.set("maxPageCents", cost)] : [];
}

/**
 * The planning step's answer: the topic pages it chose (`acceptTopicPlan`: cleaned, folders checked against the plan's own folders, capped) are appended to the plan, in one write with the step's done mark. A draft that
 * cannot be read leaves the wiki's topics unplanned, so a later build asks again; a plan with nothing usable is a plan of no topics.
 */
async function submitTopicPlan(deps: WikiPageLoopDeps, scope: WikiRunScope, pointer: WikiBuildPointer, page: WikiPagePlan, rawDraft: unknown, spent: number, skipped: boolean): Promise<WikiPageReceipt> {
  const readable = !skipped && WikiTopicPlanDraftSchema.safeParse(rawDraft).success;
  const room = pointer.limits.pages - pointer.plan.filter((entry) => entry.kind !== "topic_plan").length;
  const topics = readable ? acceptTopicPlan(rawDraft, { repositories: new Set(pointer.pins.map((pin) => pin.repo)), folders: planFolders(pointer.plan), room }) : [];
  const known = new Set(pointer.plan.map((entry) => entry.id));
  const fresh = topics.map((topic, index) => topicPagePlan(topic, index)).filter((entry) => !known.has(entry.id));
  await deps.store.update({ key: wikiBuildRunKey(scope), ops: [change.set("spentCents", spent)], condition: when.and(when.eq("taskId", scope.taskId), when.lte("spentCents", spent)) });
  const at = new Date(deps.now()).toISOString();
  const marked = await deps.store.transact([
    {
      kind: "update", key: wikiBuildRunKey(scope),
      ops: [
        change.set("doneIds", [...pointer.doneIds, page.id]), change.remove("granted"), ...maxPageOps(pointer, spent),
        ...(fresh.length === 0 ? [] : [change.set("plan", [...pointer.plan, ...fresh] as unknown as JsonValue)]),
        ...(readable ? [change.set("topics", topics as unknown as JsonValue)] : []),
      ],
      condition: when.and(when.eq("taskId", scope.taskId), when.eq("granted.pageId", page.id)),
    },
    {
      kind: "put",
      item: { ...wikiPageDoneKey(scope, page.id), entityType: "WIKI_BUILD_PAGE_DONE", orgId: scope.orgId, project: scope.project, taskId: scope.taskId, pageId: page.id, written: false, claimsKept: 0, claimsDropped: 0, dropped: {}, complete: readable, at, ...wikiExpiryOf(deps.now()) },
    },
  ]);
  if (!marked.applied) throw agentXError("CALLBACK_FORBIDDEN", "this page was not handed out, or the build has ended");
  await recordBuild(deps, scope);
  return { pageId: page.id, kept: false, claimsKept: 0, claimsDropped: 0, complete: readable };
}

export interface WikiPageReceipt { pageId: string; kept: boolean; claimsKept: number; claimsDropped: number; complete: boolean }

/**
 * The worker's answer for the page it was granted. Re-checks every citation at the pinned commits, writes what survived through the sink, then marks the page done (only after the write)
 * and releases the grant, in one conditional update that holds only while this page is the one granted.
 */
export async function submitWikiPage(deps: WikiPageLoopDeps, scope: WikiRunScope, rawBody: unknown): Promise<WikiPageReceipt> {
  const parsed = WikiPageAnswerSchema.safeParse(rawBody);
  if (!parsed.success) throw bodyError();
  const answer = parsed.data;
  const pointer = await runPointer(deps, scope);
  // Only the page that is out. A page finished after the run ended (a person's stop) is still taken: it was paid for, and a stop keeps finished pages.
  if (pointer.granted?.pageId !== answer.pageId) throw agentXError("CALLBACK_FORBIDDEN", "this page was not handed out, or the build has ended");
  const page = pointer.plan.find((entry) => entry.id === answer.pageId);
  if (page === undefined) throw agentXError("CALLBACK_FORBIDDEN", "this page was not handed out, or the build has ended");
  const spent = Math.max(pointer.spentCents, answer.spentCents);
  // A page's own ceiling: `first` ends the run (and is remembered), `repeat` (the same page again after a Continue) skips the page and the build goes on.
  const ceiling = pageCeilingHit(pointer, answer, page.id);
  if (answer.failure !== undefined && ceiling !== "repeat") return await endOnFailure(deps, scope, pointer, answer, page.id, spent, ceiling === "first");
  if (page.kind === "topic_plan") return await submitTopicPlan(deps, scope, pointer, page, answer.draft, spent, ceiling === "repeat");
  const checked = await checkedPage(deps, scope, pointer, page, answer.draft, ceiling === "repeat");
  if (checked.page !== undefined) {
    // The check can take a while: the page is written only if this run still holds this page (no new run replaced it meanwhile).
    const still = await readWikiBuildPointer(deps.store, deps.companyId, scope.project);
    if (still?.taskId !== scope.taskId || still.granted?.pageId !== page.id) throw agentXError("CALLBACK_FORBIDDEN", "this page was not handed out, or the build has ended");
    try {
      await deps.sink.putPage(checked.page);
    } catch {
      // Not written: the page is not done, the run ends, and a continue writes it again.
      await endWikiBuild(deps.store, scope, "infrastructure", deps.now);
      await recordBuild(deps, scope);
      return { pageId: page.id, kept: false, claimsKept: 0, claimsDropped: 0, complete: false };
    }
  }
  // Spend only ever goes up: written on its own, conditional on not lowering what a racing callback stored.
  await deps.store.update({ key: wikiBuildRunKey(scope), ops: [change.set("spentCents", spent)], condition: when.and(when.eq("taskId", scope.taskId), when.lte("spentCents", spent)) });
  const at = new Date(deps.now()).toISOString();
  const marked = await deps.store.transact([
    {
      kind: "update", key: wikiBuildRunKey(scope),
      ops: [
        change.set("doneIds", [...pointer.doneIds, page.id]), change.remove("granted"),
        ...notWrittenOps(pointer, page.id, checked), ...maxPageOps(pointer, spent),
        change.add("pagesWritten", checked.page === undefined ? 0 : 1), change.add("claimsKept", checked.claimsKept), change.add("claimsDropped", checked.claimsDropped),
      ],
      condition: when.and(when.eq("taskId", scope.taskId), when.eq("granted.pageId", page.id)),
    },
    {
      kind: "put",
      item: {
        ...wikiPageDoneKey(scope, page.id), entityType: "WIKI_BUILD_PAGE_DONE", orgId: scope.orgId, project: scope.project, taskId: scope.taskId, pageId: page.id,
        written: checked.page !== undefined, claimsKept: checked.claimsKept, claimsDropped: checked.claimsDropped, dropped: checked.dropped, complete: checked.complete, at, ...wikiExpiryOf(deps.now()),
      },
    },
  ]);
  if (!marked.applied) throw agentXError("CALLBACK_FORBIDDEN", "this page was not handed out, or the build has ended");
  await recordBuild(deps, scope);
  return { pageId: page.id, kept: checked.page !== undefined, claimsKept: checked.claimsKept, claimsDropped: checked.claimsDropped, complete: checked.complete };
}
