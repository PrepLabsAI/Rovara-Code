// The Get ready session, broker side (SESSION-1): start, read, stop, and the one row each repository ends with.
//
// The session is an ordinary `setup_agent` task (the callback gate, usage booking, steer and the activity read are all task-based), described by `TaskRecord.environmentRun`. Nothing here scans inside the start:
// the start only pins each repository's head (one host call each) and answers; the worker reads the repositories' own files at those commits.
//
// Records, in the project's setup partition, kept like the journal:
//   AGENT                       the project's pointer to its current run (unchanged: one run per project, a conditional write in the start's transaction);
//   REPO#<task>#<repo>          one row per repository, written ONCE by the worker's `repo_result` (the first stands, so a stopped run keeps the repositories that finished);
//   JOURNAL#<task>#<nnnn>       the commands the run ran (unchanged).
// SESSION-2: a Continue (`continueOf`) keeps the earlier run's proved repositories (session-carry.ts) and runs the rest; a repository starts from the saved record, or the earlier run's newer draft, when there is one
// (session-lines.ts: the worker pulls the lines; they are never stored on the task). Each row carries the saved revision it was made against (`baseRevision`), how it compares with it (`change`) and the machine image.
// A row's SOURCES are the broker's word, never the worker's: for each line the worker reports, the broker finds its text in the scan of that repository at the row's commit (SCAN's memo); a match takes the scan or
// CI source with its file and (redacted) quote, anything else is `agent`. A line that fails the Environment's own rules for a non-person line is dropped with a note and the row is not `verified`.
import { z } from "zod";
import { SetupTestSummarySchema, TestServicesUsageRecordSchema, agentXError, change, queryAll, redactText, when, type DocumentStore, type OrgId, type StoredDocument, type TestServicesUsageRecord } from "@agentx/contracts";
import { leftOutWords, lineProblem } from "@agentx/environment";
import { ENVIRONMENT_LIMITS, ENVIRONMENT_TEST_PLACES, EnvironmentReviewSchema, EnvironmentRunViewSchema, SESSION_ASK_KINDS, SESSION_PACKAGE_KEY_DETAILS, SESSION_BUDGET_CENTS, SESSION_CHANGES, SESSION_OUTCOMES, SESSION_REASONS, SESSION_STARTED_FROM, EnvironmentSessionStartRequestSchema, EnvironmentSessionStopRequestSchema, continueFor, packageKeyWords, packageRegistryName, repoReadiness, reportOf, summaryOf, todosOf, type EnvironmentRunView, type EnvironmentSessionStarted, type ScanRepo, type SessionRepo } from "@preplabsai/rovara-code-api";
import { taskKey } from "../task-flow/keys.js";
import type { EnvironmentRunDescriptor, TaskRecord } from "../task-flow/records.js";
import { SETUP_AGENT_BUSY, SETUP_AGENT_FAILURES, readState, type SetupAgentReadDeps } from "./run-state.js";
import { queuedRunKey, queuedRunTaskId } from "./queued-run.js";
import { readGetReady, settlePendingStart } from "./pending-start.js";
import { queuePlaceOf } from "../task-flow/task-queue-read.js";
import { environmentRepoRowKey, environmentRepoRowPrefix, expiryOf, setupAgentKey, setupPartition, type RunScope } from "./keys.js";
import { environmentRepositoriesOf, readEnvironment, type EnvironmentRead } from "./store.js";
import { oneReason, reviewOf } from "./review.js";
import { baseRecordOf, changeOf, earlierLinesOf, sourceOf, startLinesOf, type LineSource, type SourceBasis, type StartLines } from "./session-lines.js";
import { earlierRowsOf, ownSpendOf, planCarry, type Carried } from "./session-carry.js";
import { readLocations } from "./session-locations.js";
import { pendingOf, readSkips } from "./session-skip.js";
import type { AutoSaveRow } from "./auto-save.js";
import { SETUP_AGENT_LIMITS_DEFAULT } from "@agentx/contracts";
import type { SetupBaselineOutcome } from "../test-env/setup-baseline.js";

/** The limits a session runs with: fixed numbers, not a setting. The run's AI total is `SESSION_BUDGET_CENTS.run` (the worker holds each repository to `repo`). */
export const SESSION_LIMITS = { ...SETUP_AGENT_LIMITS_DEFAULT, budgetCents: SESSION_BUDGET_CENTS.run } as const;

export const SESSION_REQUEST_TEXT = (project: string): string => `Get the project ${project} ready: find how each repository installs and checks, and prove it on a clean copy.`;

type Descriptor = EnvironmentRunDescriptor;
type RepoPin = Descriptor["repos"][number];

export interface EnvironmentSessionStarter {
  /** Starts the run as the person. A repeat of `requestId` answers the first run's task and starts nothing. A pointer that moved (another run began) is `WORKSPACE_BUSY`. */
  start(request: { requestId: string; project: string; text: string; seenTaskId: string | undefined; environment: Descriptor; /** The repositories a Continue keeps: their rows are copied under the new task in the start's own transaction (`carryItems`). */ carried: readonly Carried[] }): Promise<{ taskId: string; duplicate: boolean }>;
  /** Cancels the run's task (the task flow's own cancel); a run that still waits in line leaves the line. */
  cancel(request: { taskId: string; requestId: string }): Promise<void>;
}

export interface EnvironmentSessionDeps extends SetupAgentReadDeps {
  store: DocumentStore;
  starter: EnvironmentSessionStarter | undefined;
  /** The project's latest revision (its repositories as stored), or undefined for no such project. */
  latest(project: string): Promise<{ revision: number; definition: { repositories: unknown } } | undefined>;
  requireNewWork?(project: string): Promise<void>;
  /** The default branch head of each of the project's code repositories (the commits the run is pinned to). Throws when one cannot be read: the start refuses. */
  heads(project: string): Promise<ReadonlyMap<string, string>>;
  /** The scan of one repository through SCAN's memo (undefined when it cannot be read: lines then read as `agent`). */
  scan?: ((project: string, repo: string) => Promise<ScanRepo | undefined>) | undefined;
  /** The task a request id already started for this person (the start's idempotency record), if any. */
  earlier?: ((requestId: string) => Promise<string | undefined>) | undefined;
  /**
   * The image workers run on now (the install's worker image setting), or undefined when it is not known. A Continue keeps a proved row only when the machine that proved it ran on exactly this image, so an unknown image keeps
   * nothing (a repository that passes costs only machine minutes to run again).
   */
  image?: (() => Promise<string | undefined> | string | undefined) | undefined;
  /**
   * Who reads (the signed-in person). A run that waits in line waits in its STARTER's line: only the starter is told their place's words and the tasks that hold their places (titles, of any project). Anyone else who may read
   * the project's run (any project member) gets neutral words and no holders. Absent: nobody is the starter (neutral words).
   */
  reader?: { personId: string; provider: string } | undefined;
  /** The install's open-workspace limits, when the flow has them: a run that waits in line says whether the company is full. */
  limits?: Parameters<typeof queuePlaceOf>[0]["limits"];
  /** The fixed label the AI knows the person who pressed by (the same one a live message has). Needed only for a start with a `note`. */
  sender?: string | undefined;
  /**
   * GET READY LOCAL AWS: per repository of the run, the Rovara local AWS plan its test check runs against, pinned now (`TaskTestEnvironment.getReadyServices`). Absent, or nothing needed: the run carries none and is what it always was.
   * Never throws; a start waits for it at most `SERVICES_WAIT_MS` and goes on without it.
   */
  testServices?: ((project: string, definition: { repositories: readonly unknown[] }, repos: readonly string[]) => Promise<EnvironmentRunDescriptor["testServices"]>) | undefined;
}

/** The most a start waits for its services plan (the detectors read the default branch's files when the profile has no read of them). */
const SERVICES_WAIT_MS = 20_000;

const bodyError = (error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }) => {
  const issue = error.issues[0];
  return agentXError("CONFIG_INVALID", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`);
};

// ---- start

/** `POST .../environment/session`. 202 started; 200 a repeat of the request id. */
export async function startEnvironmentSession(deps: EnvironmentSessionDeps, project: string, rawBody: unknown): Promise<{ status: 200 | 202; started: EnvironmentSessionStarted }> {
  const parsed = EnvironmentSessionStartRequestSchema.safeParse(rawBody);
  if (!parsed.success) throw bodyError(parsed.error);
  const { requestId } = parsed.data;
  if (deps.starter === undefined) throw agentXError("NOT_FOUND", "getting a project ready with Rovara is not set up in this deployment");
  const latest = await deps.latest(project);
  if (latest === undefined) throw agentXError("PROJECT_NOT_FOUND", `project \`${project}\` doesn't exist`);
  const before = await readState(deps, project, latest.revision);
  const text = SESSION_REQUEST_TEXT(project);
  // A repeat of a request already made (the idempotency record, whichever run is current now) answers 200 with that run, whatever has started since.
  const earlier = await deps.earlier?.(requestId);
  const first = earlier === undefined ? undefined : await startedOf(deps, project, earlier);
  if (first !== undefined) return { status: 200, started: first };
  await deps.requireNewWork?.(project);
  if (before.view.status === "running") throw agentXError("WORKSPACE_BUSY", SETUP_AGENT_BUSY);
  // A run of this project already waits in line (owner decision 8): another press answers that run (a repeat, 200), never a second one. A marker whose task no longer waits is stale and goes.
  const waiting = await waitingRunOf(deps, project);
  if (waiting !== undefined) return { status: 200, started: waiting };
  const plan = await planRun(deps, project, latest.definition.repositories, parsed.data, before.pointer?.taskId);
  const services = await servicesPlanOf(deps, project, latest.definition, plan.descriptor.repos.map((entry) => entry.repo));
  const environment: Descriptor = { reason: before.pointer === undefined ? "first" : "again", ...plan.descriptor, ...(services === undefined ? {} : { testServices: services }) };
  let taskId: string;
  try {
    taskId = (await deps.starter.start({ requestId, project, text, seenTaskId: before.pointer?.taskId, environment, carried: plan.carried })).taskId;
  } catch (error) {
    // The pointer moved between the read and the write: another run started first.
    if (error instanceof Error && "code" in error && (error as { code?: unknown }).code === "WORKSPACE_BUSY") throw agentXError("WORKSPACE_BUSY", SETUP_AGENT_BUSY);
    throw error;
  }
  // The run exists: the project's owed start (or its "not started" record) is done with.
  await settlePendingStart(deps.store, deps.companyId, project);
  return { status: 202, started: (await startedOf(deps, project, taskId))! };
}

/** The run's services plan, or undefined (none asked for, none needed, too slow, or any failure): a start never waits long for it and never fails for it. */
async function servicesPlanOf(deps: EnvironmentSessionDeps, project: string, definition: { repositories: unknown }, repos: readonly string[]): Promise<Descriptor["testServices"]> {
  if (deps.testServices === undefined || !Array.isArray(definition.repositories)) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const found = await Promise.race([deps.testServices(project, { repositories: definition.repositories as readonly unknown[] }, repos), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), SERVICES_WAIT_MS); })]);
    return found === undefined || found.length === 0 ? undefined : found;
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const unreadable = () => agentXError("RUNTIME_UNAVAILABLE", "Rovara could not read the project's repositories just now. Try again.");
const NOT_LAST_RUN = "That is not the project's last run. Reload the page and try again.";
const NOTHING_TO_CONTINUE = "Every repository of the last run is already ready, so there is nothing to continue.";

/** What a person typed with the press, cleaned as a message to the agent is (redacted, control characters out), or the refusal for text that is nothing once cleaned. */
export const cleanNote = (text: string): string => [...redactText(text).replace(/(?![\t\n\r])[\p{Cc}\p{Cf}]/gu, "").trim()].slice(0, 500).join("");

interface RunPlan { descriptor: Pick<Descriptor, "repos"> & Partial<Pick<Descriptor, "continueOf" | "carried" | "earlierAiCents" | "note">>; carried: Carried[] }

/** What the run covers and where each repository starts from: all code repositories (or the ones named) pinned at their heads; for a Continue, the ones the earlier run proved are kept and only the rest are run. */
async function planRun(deps: EnvironmentSessionDeps, project: string, stored: unknown, body: { repos?: string[] | undefined; continueOf?: string | undefined; note?: string | undefined; only?: true | undefined }, lastTaskId: string | undefined): Promise<RunPlan> {
  const repositories = environmentRepositoriesOf(stored);
  const named = body.repos === undefined ? undefined : new Set(body.repos);
  if (repositories.length === 0 || (named !== undefined && (named.size === 0 || [...named].some((name) => !repositories.some((repository) => repository.name === name))))) throw agentXError("CONFIG_INVALID", "repos: name repositories of this project");
  if (body.only === true && (named === undefined || body.continueOf === undefined)) throw agentXError("CONFIG_INVALID", "only: needs continueOf and the repositories to run in repos");
  const image = await deps.image?.();
  const note = noteOf(deps, body.note);
  const now = await standingOfRepositories(deps, project, repositories.filter((entry) => body.continueOf !== undefined || named === undefined || named.has(entry.name)));
  const common = note === undefined ? {} : { note };
  if (body.continueOf === undefined) return { descriptor: { repos: [...now].map(([repo, entry]) => pinOf(repo, entry.head, entry.saved, undefined)), ...common }, carried: [] };
  const earlier = await lastRunOf(deps, project, body.continueOf, lastTaskId);
  const rows = await earlierRowsOf(deps.store, { orgId: deps.companyId, project, taskId: body.continueOf });
  // `only` (Try again for named repositories): the named ones run, every other repository is kept as its row stands, whatever its state; one that cannot be kept (no row, or past the copy bounds) is left out of the run, never run.
  const carried = planCarry({ repositories: [...now].map(([repo, entry]) => ({ repo, head: entry.head, revision: entry.saved.revision?.revision ?? 0 })), earlier: { taskId: body.continueOf, rows }, forced: named ?? new Set(), image, ...(body.only === true ? { keep: "any" as const } : {}) });
  const kept = new Set(carried.map((entry) => entry.repo));
  const toRun = [...now].filter(([repo]) => (body.only === true ? named!.has(repo) : !kept.has(repo)));
  if (toRun.length === 0) throw agentXError("CONFIG_INVALID", NOTHING_TO_CONTINUE);
  return {
    carried,
    descriptor: {
      repos: toRun.map(([repo, entry]) => pinOf(repo, entry.head, entry.saved, draftOf(rows.get(repo), body.continueOf!, entry.saved))), continueOf: body.continueOf,
      ...(carried.length === 0 ? {} : { carried: carried.map((entry) => ({ repo: entry.repo, commit: entry.commit, from: entry.from })) }),
      earlierAiCents: (earlier.environmentRun?.earlierAiCents ?? 0) + ownSpendOf(rows.values()), ...common,
    },
  };
}

/** Each repository the run may cover, with its head now and its saved Environment now (a head that cannot be read refuses the start). */
async function standingOfRepositories(deps: EnvironmentSessionDeps, project: string, repositories: ReadonlyArray<Parameters<typeof readEnvironment>[3]>): Promise<Map<string, { head: string; saved: EnvironmentRead }>> {
  const heads = await deps.heads(project).catch(() => { throw unreadable(); });
  const now = new Map<string, { head: string; saved: EnvironmentRead }>();
  for (const repository of repositories) {
    const head = heads.get(repository.name);
    if (head === undefined || !/^[a-f0-9]{40,64}$/u.test(head)) throw unreadable();
    now.set(repository.name, { head, saved: await readEnvironment(deps.store, deps.companyId, project, repository) });
  }
  return now;
}

function noteOf(deps: Pick<EnvironmentSessionDeps, "sender">, raw: string | undefined): Descriptor["note"] {
  if (raw === undefined) return undefined;
  const text = cleanNote(raw);
  if (text === "" || deps.sender === undefined) throw agentXError("CONFIG_INVALID", "note: a message to Rovara needs some text");
  return { text, sender: deps.sender };
}

/** The project's last run, which is the only one a Continue may name: the pointer's own task, an ended session of this project. */
async function lastRunOf(deps: EnvironmentSessionDeps, project: string, taskId: string, lastTaskId: string | undefined): Promise<Partial<TaskRecord>> {
  const task = taskId === lastTaskId ? await readTaskRecord(deps, taskId) : undefined;
  if (task?.environmentRun === undefined || task.project !== project || (task.companyId ?? task.orgId) !== deps.companyId || task.purpose !== "setup_agent") throw agentXError("CONFIG_INVALID", NOT_LAST_RUN);
  return task;
}

/** A repository pinned at its head: the saved record it was made against (when one reads), and where its first lines come from. */
function pinOf(repo: string, commit: string, saved: EnvironmentRead, draft: RepoPin["draftFrom"]): RepoPin {
  const base = saved.state === "set_up" && saved.revision !== undefined && saved.digest !== undefined ? { revision: saved.revision.revision, digest: saved.digest } : undefined;
  if (draft !== undefined) return { repo, commit, startedFrom: "draft", draftFrom: draft, ...(base === undefined ? {} : { base }) };
  return { repo, commit, startedFrom: base === undefined ? "scan" : "record", ...(base === undefined ? {} : { base }) };
}

/** The earlier run is where a repository starts from when its row has lines and is newer than the saved record (or nothing is saved). */
function draftOf(row: Record<string, unknown> | undefined, earlierTaskId: string, saved: EnvironmentRead): string | undefined {
  const lines = (Array.isArray(row?.["install"]) ? row["install"].length : 0) + (Array.isArray(row?.["checks"]) ? row["checks"].length : 0);
  if (row === undefined || lines === 0) return undefined;
  const at = typeof row["at"] === "string" ? Date.parse(row["at"]) : Number.NaN;
  const savedAt = saved.state === "set_up" && saved.revision !== undefined ? Date.parse(saved.revision.savedAt) : Number.NEGATIVE_INFINITY;
  return Number.isFinite(at) && at > savedAt ? earlierTaskId : undefined;
}

/** The run a task is, as the start answers it; undefined for a task that is not a session of this project (a request id used for something else is the start's own conflict). */
async function startedOf(deps: EnvironmentSessionDeps, project: string, taskId: string): Promise<EnvironmentSessionStarted | undefined> {
  const task = await readTaskRecord(deps, taskId);
  // The idempotency record is the person's alone (no company in its key), so a run another company holds is never this company's answer (C5 review: the repeat lookup is live now).
  if (task?.environmentRun === undefined || task.project !== project || (task.companyId ?? task.orgId) !== deps.companyId) return undefined;
  const carried = task.environmentRun.carried;
  const queued = await queuedOf(deps, task);
  return { sessionId: typeof task.sessionId === "string" ? task.sessionId : taskId, taskId, repos: task.environmentRun.repos.map((entry) => ({ repo: entry.repo, startedFrom: entry.startedFrom })), ...(carried === undefined ? {} : { carried: carried.map((entry) => ({ repo: entry.repo })) }), ...(queued === undefined ? {} : { queued }) };
}

/** What a reader who did not start a waiting Get ready run is told of it: no place's words of the starter's line, no reason, and none of the starter's tasks. */
export const QUEUED_RUN_NEUTRAL_WORDS = "Get ready is waiting for a free place.";

/** Whether the reader started this run (the line it waits in is theirs), as `readsOwnQueue` reads a queued task (core-host/app/task-view.ts). */
const readerStarted = (deps: Pick<EnvironmentSessionDeps, "reader">, task: Partial<TaskRecord>): boolean =>
  deps.reader !== undefined && task.developerId === deps.reader.personId && task.provider === deps.reader.provider;

/**
 * Where a run that waits in line stands, in the words the task's own line uses ("Queued (2nd in line). ..."): its place, why it waits and the tasks that hold the person's places. Undefined for a run that is not waiting.
 * Only the run's starter is told the words, the reason and the holders (their own tasks' titles, of any project); any other reader gets `QUEUED_RUN_NEUTRAL_WORDS` and no holders.
 */
async function queuedOf(deps: EnvironmentSessionDeps, task: StoredDocument & Partial<TaskRecord>): Promise<EnvironmentSessionStarted["queued"]> {
  if (task.queued === undefined || task.closedAt !== undefined || typeof task.taskId !== "string" || typeof task.developerId !== "string") return undefined;
  const place = await queuePlaceOf({ store: deps.store, companyId: deps.companyId, ...(deps.limits === undefined ? {} : { limits: deps.limits }) }, task as Parameters<typeof queuePlaceOf>[1]).catch(() => undefined);
  if (place === undefined) return undefined;
  if (!readerStarted(deps, task)) return { position: place.position, words: QUEUED_RUN_NEUTRAL_WORDS, holders: [] };
  return { position: place.position, words: place.words, reason: place.why.reason, holders: (place.holding ?? []).map((holder) => ({ taskId: holder.taskId, sessionId: holder.sessionId, title: holder.title, needsPerson: holder.needsPerson })) };
}

/** The project's Get ready run that waits in line, as the start answers it (a stale marker, whose task no longer waits, is taken away). */
async function waitingRunOf(deps: EnvironmentSessionDeps, project: string): Promise<EnvironmentSessionStarted | undefined> {
  const taskId = await queuedRunTaskId(deps.store, deps.companyId, project);
  if (taskId === undefined) return undefined;
  const task = await readTaskRecord(deps, taskId);
  if (task?.queued === undefined || task.closedAt !== undefined) {
    // Only the stale marker read here: a press that queued a new run meanwhile wrote a marker naming ITS task, and that one must stay (or the project could get two runs waiting).
    await deps.store.transact([{ kind: "delete", key: queuedRunKey(deps.companyId, project), condition: when.eq("taskId", taskId) }]).catch(() => undefined);
    return undefined;
  }
  return startedOf(deps, project, taskId);
}

// ---- read

async function readTaskRecord(deps: Pick<EnvironmentSessionDeps, "store">, taskId: string): Promise<(StoredDocument & Partial<TaskRecord>) | undefined> {
  return (await deps.store.get(taskKey(taskId))) as (StoredDocument & Partial<TaskRecord>) | undefined;
}

const RowSchema = z.object({
  // `.catch`: a broker one release behind reads a row a newer one wrote (a `draft` start) as one that started from nothing, instead of dropping the row.
  repo: z.string(), commit: z.string(), startedFrom: z.enum(SESSION_STARTED_FROM).catch("none"), outcome: z.enum(SESSION_OUTCOMES), reason: z.enum(SESSION_REASONS).optional(),
  baseRevision: z.number().int().min(0).optional().catch(undefined), change: z.enum(SESSION_CHANGES).optional().catch(undefined), carriedFrom: z.string().optional().catch(undefined), image: z.string().optional().catch(undefined),
  install: z.array(z.unknown()), checks: z.array(z.unknown()), noAutomatedTests: z.object({ at: z.string(), looked: z.array(z.string()) }).passthrough().optional(),
  verified: z.boolean(), asks: z.array(z.unknown()), aiCents: z.number().int().min(0), notes: z.array(z.string()), at: z.string(),
  // SAVE: set on the row's ITEM (not in the row the worker's report made) when the draft was saved, by a person or by Rovara itself.
  saved: z.object({ revision: z.number().int().min(1), via: z.enum(["auto_save", "session"]).catch("session"), at: z.string() }).optional().catch(undefined),
  review: EnvironmentReviewSchema.optional().catch(undefined),
}).passthrough();
export type Row = z.infer<typeof RowSchema>;

/** One run's repository rows by repository (a row that does not read is skipped). */
export async function readRows(deps: { store: Pick<DocumentStore, "query"> }, scope: RunScope): Promise<Map<string, Row>> {
  const out = new Map<string, Row>();
  const items = await queryAll(deps.store, { pk: setupPartition(scope.orgId, scope.project), sk: { op: "beginsWith", prefix: environmentRepoRowPrefix(scope.taskId) } });
  for (const item of items) {
    if (item["taskId"] !== scope.taskId || item["orgId"] !== scope.orgId || item["project"] !== scope.project) continue;
    const row = RowSchema.safeParse({ ...(item["row"] as object), saved: item["savedAs"] });
    if (row.success) out.set(row.data.repo, row.data);
  }
  return out;
}

/** Where the run stands, from the task's own record first (an ended run keeps its word) and the existing run reading for a run that is still going or that could not go on. */
async function statusOf(deps: EnvironmentSessionDeps, project: string, task: StoredDocument & Partial<TaskRecord>, isCurrent: boolean): Promise<{ status: EnvironmentRunView["status"]; stop?: string; failure?: string }> {
  const end = task.environmentRunEnd;
  if (end !== undefined) return { status: end.status, ...(end.stop === undefined ? {} : { stop: end.stop }), ...(end.failure === undefined ? {} : { failure: end.failure }) };
  // A run that left the line before it started: stopped by the person who pressed Stop, or by the queue with its reason in words (a project, a setting or a limit changed while it waited). It never ran, so it is not "stale".
  if (task.closedAt !== undefined && task.queuedFrom === undefined && task.setupAgentStop !== undefined) return { status: "stopped", stop: "stopped_by_person", failure: SETUP_AGENT_FAILURES.stopped_by_person };
  if (task.closedAt !== undefined && task.queuedFrom === undefined && typeof task.queueStopped === "string") return { status: "failed", stop: queueStopOf(task), failure: task.queueStopped };
  if (!isCurrent) return { status: "failed", stop: "infrastructure", failure: SETUP_AGENT_FAILURES.stale };
  const state = await readState(deps, project, 0);
  if (state.view.status === "running") return { status: "running" };
  const stopped = state.view.stop === "stopped_by_person";
  return { status: stopped ? "stopped" : "failed", ...(state.view.stop === undefined ? {} : { stop: state.view.stop }), ...(state.view.failure === undefined ? {} : { failure: state.view.failure }) };
}

/** B3: why the line stopped a run before it started: the refusal's typed stop reason (the emergency stop, a spending limit, spend that could not be read) when it carried one, never told as the machine's fault; else `infrastructure`. */
const queueStopOf = (task: Partial<TaskRecord>): string => (typeof task.queueStopKind === "string" ? task.queueStopKind : "infrastructure");

/** Where the run stands: a run that waits in line is running (its place is told beside it), any other is read from its own end or the project's pointer. */
const standingOfRun = async (deps: EnvironmentSessionDeps, project: string, task: StoredDocument & Partial<TaskRecord>, isCurrent: boolean, waiting: boolean): ReturnType<typeof statusOf> =>
  waiting ? { status: "running" } : statusOf(deps, project, task, isCurrent);

/** A project with no run says whether its Get ready is waiting to start by itself or was not started and why (`getReady`); a project with a run says nothing of it. */
const withGetReady = (view: EnvironmentRunView, getReady: Awaited<ReturnType<typeof readGetReady>>): EnvironmentRunView => (getReady === undefined ? view : { ...view, getReady: { ...getReady } });

/** `GET .../environment/session?task=<id>`: ONE read of a run (the current or last one when no task is named). */
export async function readEnvironmentSession(deps: EnvironmentSessionDeps, project: string, taskId?: string): Promise<EnvironmentRunView> {
  const orgId = deps.companyId;
  const pointer = await deps.store.get(setupAgentKey(orgId, project));
  const currentId = pointer?.["entityType"] === "SETUP_AGENT" && pointer["orgId"] === orgId && typeof pointer["taskId"] === "string" ? pointer["taskId"] : undefined;
  // A run waiting in line is the project's newest run: a read that names none reads it (the page then says where it stands).
  const id = taskId ?? (await waitingRunOf(deps, project))?.taskId ?? currentId;
  const none: EnvironmentRunView = EnvironmentRunViewSchema.parse({ status: "none", failure: undefined, todos: [], repos: [], cost: { aiCents: 0 } });
  if (id === undefined) return withGetReady(none, await readGetReady(deps.store, orgId, project).catch(() => undefined));
  const task = await readTaskRecord(deps, id);
  // Another project's, another company's or a non-session task reads as no run (never a hint that it exists).
  if (task === undefined || (task.companyId ?? task.orgId) !== orgId || task.project !== project || task.purpose !== "setup_agent" || task.environmentRun === undefined) return none;
  const queued = await queuedOf(deps, task);
  const standing = await standingOfRun(deps, project, task, id === currentId, queued !== undefined);
  const rows = await readRows(deps, { orgId, project, taskId: id });
  const running = standing.status === "running";
  const run = task.environmentRun;
  // The repositories kept from an earlier run come first (their copies are rows of this run), then the ones this run works on.
  const entries = [...(run.carried ?? []).map((entry) => ({ repo: entry.repo, commit: entry.commit, startedFrom: "scan" as const, carried: true })), ...run.repos.map((entry) => ({ ...entry, carried: false }))];
  const skips = await readSkips(deps.store, orgId, project).catch(() => new Map<string, string>());
  const repos: SessionRepo[] = entries.map((entry) => repoView(entry, rows.get(entry.repo), running, pendingOf(rows.get(entry.repo) as Record<string, unknown> | undefined, id, skips)));
  const own = [...rows.values()].filter((row) => row.carriedFrom === undefined);
  const aiCents = own.reduce((sum, row) => sum + row.aiCents, 0);
  const todos = todosOf({ status: standing.status, repos: entries.map((entry) => ({ repo: entry.repo, hasRow: rows.has(entry.repo), fixed: !entry.carried && (rows.get(entry.repo)?.aiCents ?? 0) > 0, carried: entry.carried })) });
  return EnvironmentRunViewSchema.parse({
    status: standing.status, sessionId: typeof task.sessionId === "string" ? task.sessionId : id, taskId: id, ...(task.createdAt === undefined ? {} : { startedAt: String(task.createdAt) }),
    reason: run.reason, ...(queued === undefined ? {} : { queued }), ...(standing.stop === undefined ? {} : { stop: standing.stop }), ...(standing.failure === undefined ? {} : { failure: standing.failure }),
    todos, repos, promptLocations: await readLocations(deps.store, { orgId, project, taskId: id }), summary: summaryOf(repos), ...reportPart(reportOf({ status: standing.status, repos })),
    continue: continueFor({ status: standing.status, repos: entries.map((entry) => ({ repo: entry.repo, row: rows.get(entry.repo) })) }),
    cost: { aiCents, ...(run.continueOf === undefined ? {} : { earlierAiCents: run.earlierAiCents ?? 0 }) },
  });
}

const reportPart = (report: ReturnType<typeof reportOf>): { report?: NonNullable<ReturnType<typeof reportOf>> } => (report === undefined ? {} : { report });

/** One repository of the run as the view shows it: its pin, its readiness and, once it has a row, the draft and what the row was made against. */
function repoView(entry: { repo: string; commit?: string | undefined; startedFrom: RepoPin["startedFrom"]; carried: boolean }, row: Row | undefined, running: boolean, pending: SessionRepo["pending"]): SessionRepo {
  return {
    repo: entry.repo, commit: entry.commit, startedFrom: row?.startedFrom ?? entry.startedFrom, readiness: repoReadiness({ row, running }),
    ...(row === undefined ? {} : rowPart(row)),
    asks: (row?.asks ?? []) as SessionRepo["asks"], pending, notes: row?.notes ?? [], aiCents: row?.aiCents ?? 0,
  } as SessionRepo;
}

/** What a stored row adds to its repository's view: the draft, how it compares with the saved record, what it was made against and whether it was saved since. */
function rowPart(row: Row) {
  return {
    outcome: row.outcome, ...(row.reason === undefined ? {} : { reason: row.reason }), verified: row.verified,
    draft: { install: row.install, checks: row.checks, ...(row.noAutomatedTests === undefined ? {} : { noAutomatedTests: row.noAutomatedTests }) },
    ...(row.baseRevision === undefined ? {} : { baseRevision: row.baseRevision }), ...(row.change === undefined ? {} : { change: row.change }), ...(row.carriedFrom === undefined ? {} : { carriedFrom: row.carriedFrom }),
    ...(row.saved === undefined ? {} : { saved: row.saved }), ...(row.review === undefined ? {} : { review: row.review }),
  };
}

// ---- stop

/** `POST .../environment/session/stop`. A run that is not going is answered as it stands. */
export async function stopEnvironmentSession(deps: EnvironmentSessionDeps, project: string, rawBody: unknown, stoppedBy: string): Promise<{ status: 200 | 202; view: EnvironmentRunView }> {
  const parsed = EnvironmentSessionStopRequestSchema.safeParse(rawBody);
  if (!parsed.success) throw bodyError(parsed.error);
  const latest = await deps.latest(project);
  if (latest === undefined) throw agentXError("PROJECT_NOT_FOUND", `project \`${project}\` doesn't exist`);
  const state = await readState(deps, project, latest.revision);
  // A run that still waits in line leaves the line (free: it started nothing).
  const waiting = await waitingRunOf(deps, project);
  if (waiting !== undefined) {
    if (deps.starter === undefined) throw agentXError("NOT_FOUND", "getting a project ready with Rovara is not set up in this deployment");
    await deps.store.update({ key: taskKey(waiting.taskId), ops: [change.setIfAbsent("setupAgentStop", { by: stoppedBy, at: new Date(deps.now()).toISOString() })], condition: when.present() });
    await deps.starter.cancel({ taskId: waiting.taskId, requestId: derivedStopId(waiting.taskId, parsed.data.requestId) });
    return { status: 202, view: await readEnvironmentSession(deps, project, waiting.taskId) };
  }
  const live = state.view.status === "running" && state.pointer !== undefined;
  if (!live) return { status: 200, view: await readEnvironmentSession(deps, project) };
  if (deps.starter === undefined) throw agentXError("NOT_FOUND", "getting a project ready with Rovara is not set up in this deployment");
  const taskId = state.pointer!.taskId;
  // Who pressed Stop is written BEFORE the cancel (the first stop stands), so the end can tell a person's stop from any other cancel.
  await deps.store.update({ key: taskKey(taskId), ops: [change.setIfAbsent("setupAgentStop", { by: stoppedBy, at: new Date(deps.now()).toISOString() })], condition: when.present() });
  await deps.starter.cancel({ taskId, requestId: derivedStopId(taskId, parsed.data.requestId) });
  return { status: 202, view: await readEnvironmentSession(deps, project) };
}

function derivedStopId(taskId: string, requestId: string): string {
  // The same request id gives the same cancel id (a repeat cancels the same way).
  let hash = 0n;
  for (const char of `${taskId}|${requestId}`) hash = (hash * 131n + BigInt(char.codePointAt(0)!)) % (1n << 120n);
  const hex = hash.toString(16).padStart(30, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 30)}${hex.slice(0, 2)}`;
}

// ---- the repository row (the worker's `repo_result`)

// `why`: the AI's one-line reason for a line it added or changed (shown to the person who reviews the draft); optional, and kept only when it reads as plain words (review.ts).
const ReportedLine = z.object({ text: z.string().min(1).max(ENVIRONMENT_LIMITS.lineChars), why: z.string().max(400).optional() }).strict();
const ReportedCheck = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u), label: z.string().min(1).max(ENVIRONMENT_LIMITS.labelChars), text: z.string().min(1).max(ENVIRONMENT_LIMITS.lineChars),
  kind: z.enum(["test", "lint", "typecheck", "security", "migration", "build", "smoke", "other"]).optional(),
  reportPath: z.string().max(256).optional(), coveragePath: z.string().max(256).optional(), sarifPath: z.string().max(256).optional(), selectArgs: z.array(z.string().max(256)).max(8).optional(),
  why: z.string().max(400).optional(),
  /** What the run saw when it ran the check once: only the status and seconds (a slow check reads `slow`). */
  result: z.object({ status: z.enum(["passed", "failed", "slow"]), seconds: z.number().int().min(0).max(100_000) }).strict().optional(),
  /** M6a: the tests this check ran, from its own report (a claim: counts and test ids). Read strictly in `recordSetupBaseline`, which checks the run, the commit, the branch and the arithmetic; never kept in the row. */
  tests: SetupTestSummarySchema.optional().catch(undefined),
}).strict();
// A name, host or reason that the redactor would change looks like a value: refused (an ask carries a NAME or a host, never a secret).
const unredacted = (text: string): boolean => redactText(text) === text;
const ReportedAsk = z.object({
  kind: z.enum(SESSION_ASK_KINDS), name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/u).refine(unredacted).optional(), host: z.string().max(253).regex(/^[a-z0-9.-]+$/iu).optional(),
  // A package-token ask (`detail` set) has its words rewritten from its members below, so the worker's `why` is read for its size only: one the redactor would change must not refuse the whole row.
  why: z.string().max(400).optional(),
  /** A package-token ask made by the worker's own check (additive): the npm scopes routed to the registry, and whether a token is missing, refused or stored but not usable here. */
  scopes: z.array(z.string().regex(/^@[a-z0-9][a-z0-9._-]{0,63}$/u)).max(8).optional(), detail: z.enum(SESSION_PACKAGE_KEY_DETAILS).optional(),
}).strict().refine((ask) => ask.detail !== undefined || ask.why === undefined || unredacted(ask.why), "why: words the redactor would change");
/**
 * A package-token ask the worker's own check made says its words in the broker's table, never the worker's. A scope or host the redactor would change reads like a value: it is left out of the words and the members,
 * so the row is stored (the asker's wrong guess never makes a repository read "could not record").
 */
export function askOf(ask: RepoResultBody["asks"][number]): RepoResultBody["asks"][number] {
  if (ask.kind !== "token" || ask.detail === undefined) return ask;
  const scopes = (ask.scopes ?? []).filter(unredacted);
  const host = ask.host !== undefined && unredacted(ask.host) ? ask.host : undefined;
  const { host: _host, scopes: _scopes, ...rest } = ask;
  void _host; void _scopes;
  return { ...rest, ...(host === undefined ? {} : { host }), scopes, why: packageKeyWords(ask.detail, packageRegistryName(host), scopes) };
}
/**
 * N3: what the run saw when it STARTED the repository's app on the clean copy: the start command it ran, the port, the ready path and the status the page answered (2xx only; a start that did not answer is not reported).
 * The profile accepts it only when the repository's own files name the same start (environment `appCapability`), so the command here is evidence, never a command Rovara will later run on the worker's word.
 */
export const REPORTED_APP_START = z.object({
  start: z.string().min(1).max(500).regex(/^[^\p{Cc}\p{Cf}]*$/u).refine(unredacted, "no secret in the command"),
  port: z.number().int().min(1_024).max(65_535),
  health: z.string().min(1).max(500).regex(/^\/[^\p{Cc}\p{Cf}\s?#]*$/u),
  status: z.number().int().min(200).max(299),
}).strict();
/** Why the app was not started: the repository's declared seed step failed. One plain sentence, redacted by the worker and checked again here. */
export const REPORTED_APP_FAILURE = z.string().min(1).max(300).regex(/^[^\p{Cc}\p{Cf}]*$/u).refine(unredacted, "no secret in the sentence");
/** PR-5: the tool versions the run's commands used, by tool (`{ node: "24", java: "17" }`). Short words and numbers only: a value is the worker's fixed table, never repository text, and is checked again here. */
export const REPORTED_TOOLCHAIN = z.record(z.string().regex(/^[a-z][a-z0-9-]{0,19}$/u), z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._;,<>= -]{0,63}$/u)).refine((used) => Object.keys(used).length <= 8, "at most 8 tools");
/** What the run saw, kept on the row: N3, an app start only on a row that is itself verified (the clean copy proved the install and the checks first); PR-5, the versions the run's commands used (the profile's `toolchainUsed`). */
function reportedFacts(body: Pick<RepoResultBody, "app" | "appFailure" | "verified" | "toolchain" | "testServicesUsage">, refused: boolean, plannedServices: readonly string[] | undefined): { app?: RepoResultBody["app"]; appFailure?: string; toolchain?: RepoResultBody["toolchain"]; testServicesUsage?: TestServicesUsageRecord } {
  const usage = usageOfRow(body.testServicesUsage, plannedServices);
  return { ...(body.app === undefined || !body.verified || refused ? {} : { app: body.app }), ...(body.appFailure === undefined || body.app !== undefined || !body.verified || refused ? {} : { appFailure: body.appFailure }), ...(body.toolchain === undefined ? {} : { toolchain: body.toolchain }), ...(usage === undefined ? {} : { testServicesUsage: usage }) };
}
/**
 * GET READY LOCAL AWS: what the repository's test services did, kept as the worker reported it only when it reads as the contract's record AND the run pinned a services plan for this repository AND every dependency the
 * record names is one of that plan's (a worker cannot claim services the broker never planned). Anything else is left out; the row stands without it.
 */
function usageOfRow(reported: unknown, plannedServices: readonly string[] | undefined): TestServicesUsageRecord | undefined {
  if (reported === undefined || plannedServices === undefined) return undefined;
  const usage = TestServicesUsageRecordSchema.safeParse(reported);
  return usage.success && usage.data.dependencies.every((dependency) => plannedServices.includes(dependency.id)) ? usage.data : undefined;
}
/** The ids of the services plan the run pinned for this repository at its start, or undefined (none). */
const plannedServicesOf = (task: Partial<TaskRecord> | undefined, repo: string): string[] | undefined =>
  task?.environmentRun?.testServices?.find((entry) => entry.repo === repo)?.dependencies.map((dependency) => dependency.id);
/** The body of the worker's `repo_result` callback. Strict: nothing else is read. */
export const RepoResultBodySchema = z.object({
  kind: z.literal("repo_result"), repo: z.string().min(1).max(200), commit: z.string().regex(/^[a-f0-9]{40,64}$/u), startedFrom: z.enum(["record", "draft", "scan", "none"]),
  outcome: z.enum(SESSION_OUTCOMES), reason: z.enum(SESSION_REASONS).optional(),
  install: z.array(ReportedLine).max(ENVIRONMENT_LIMITS.install), checks: z.array(ReportedCheck).max(ENVIRONMENT_LIMITS.checks),
  noAutomatedTests: z.object({ looked: z.array(z.enum(ENVIRONMENT_TEST_PLACES)).max(ENVIRONMENT_TEST_PLACES.length) }).strict().optional(),
  verified: z.boolean(), asks: z.array(ReportedAsk).max(10), aiCents: z.number().int().min(0).max(10_000), notes: z.array(z.string().max(400)).max(10),
  app: REPORTED_APP_START.optional(),
  appFailure: REPORTED_APP_FAILURE.optional(),
  toolchain: REPORTED_TOOLCHAIN.optional(),
  /** GET READY LOCAL AWS: what the repository's test services did (read again as the contract's usage record in `reportedFacts`; a value that does not read is dropped, the row is kept). */
  testServicesUsage: z.unknown().optional(),
}).strict();
export type RepoResultBody = z.infer<typeof RepoResultBodySchema>;

/** The AI's one-line reason per line or check text, for the lines it gave one (a reason that does not read as plain words is dropped). */
function whyOf(body: Pick<RepoResultBody, "install" | "checks">): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of [...body.install, ...body.checks]) { const reason = oneReason(line.why); if (reason !== undefined) out.set(line.text, reason); }
  return out;
}

/** The scan of the row's repository through the memo; one of another commit, or not `read`, says nothing about this row's lines. */
async function scanOfRow(deps: Pick<RepoResultDeps, "scan">, run: RunScope, body: Pick<RepoResultBody, "repo" | "commit">): Promise<ScanRepo | undefined> {
  const scan = await Promise.resolve(deps.scan?.(run.project, body.repo)).catch(() => undefined);
  return scan !== undefined && scan.commit === body.commit && scan.state === "read" ? scan : undefined;
}

/** Each reported line with the broker's source (see session-lines.ts); a line the agent alone vouches for that a non-person source may not hold is dropped with a fixed note. */
function assignSources(basis: SourceBasis, body: RepoResultBody, repositoryPath: string) {
  const notes = [...body.notes.map((note) => redactText(note))];
  let refused = false;
  const keep = <T extends { text: string }>(line: T, where: "install" | "checks"): Array<T & { source: LineSource }> => {
    const source = sourceOf(basis, where, line.text, (line as { id?: string }).id);
    const { why: _why, tests: _tests, ...plain } = line as T & { why?: unknown; tests?: unknown };
    void _why; void _tests;
    const problem = source.kind !== "agent" ? undefined : lineProblem(line.text, repositoryPath, false);
    if (problem === undefined || !("problem" in problem)) return [{ ...plain, source } as unknown as T & { source: LineSource }];
    // Each rule has its own words (line-rules.ts): a line that holds a secret is not reported as "not a plain command".
    refused = true; notes.push(leftOutWords(where === "install" ? "install" : "check", problem.problem, line.text)); return [];
  };
  const install = body.install.flatMap((line) => keep(line, "install"));
  const checks = body.checks.flatMap((check) => keep(check, "checks"));
  return { install, checks, notes, refused };
}

export interface RepoResultDeps {
  store: Pick<DocumentStore, "get" | "put" | "update">; now: () => number; scan?: ((project: string, repo: string) => Promise<ScanRepo | undefined>) | undefined;
  /** SAVE: called once with the row that was just stored; saves it as the repository's next revision when it is clean (auto-save.ts). Best effort: whatever it does or throws, the row stands and the report is answered. */
  autoSave?: ((run: RunScope, row: AutoSaveRow) => Promise<unknown>) | undefined;
  /** ONE-PLAN 1210 M6b: called once with the row just stored; folds what the run proved into the project's profile (profile-run.ts). Best effort: whatever it does or throws, the row stands and the report is answered. */
  profile?: ((run: RunScope, row: Record<string, unknown>, scan: ScanRepo | undefined, baseline?: SetupBaselineOutcome) => Promise<unknown>) | undefined;
  /**
   * ONE-PLAN 1210 M6a: THE ONLY CALLER OF `recordSetupBaseline` (the trust boundary is in test-env/setup-baseline.ts). Called once with the stored row's own words and the checks' test claims, and answers whether a baseline was
   * stored. It is wired only for the Get ready callback, which only a SETUP_AGENT operation reaches. Best effort: whatever it does or throws, the row stands and the report is answered.
   */
  baseline?: ((run: RunScope, input: { repo: string; commit: string; outcome: string; verified: boolean; checks: RepoResultBody["checks"] }) => Promise<SetupBaselineOutcome>) | undefined;
}

/**
 * Keeps one repository's row of the run (the first write stands). The repository and its commit must be the ones the broker pinned for this run. Sources are assigned here (see the file header); a line that fails the
 * Environment's rules for a non-person line is dropped with a note and makes the row unverified (`line_refused`): a row never says verified for lines other than the ones that ran.
 */
export async function recordRepoResult(deps: RepoResultDeps, run: RunScope, rawBody: unknown): Promise<{ stored: boolean; repeated?: true }> {
  const parsed = RepoResultBodySchema.safeParse(rawBody);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "the repository result is not one of its shapes");
  const body = parsed.data;
  const task = (await deps.store.get(taskKey(run.taskId))) as (StoredDocument & Partial<TaskRecord>) | undefined;
  const pinned = pinnedFor(task, body);
  // The first row stands: a repeat is answered before anything is scanned (a scan that is not `read` is not remembered, so a repeat would pay the host calls again).
  if (await deps.store.get(environmentRepoRowKey(run, body.repo)) !== undefined) return { stored: false, repeated: true };
  const row = await rowOf(deps, run, body, pinned, task?.environmentRunImage, plannedServicesOf(task, body.repo));
  const written = await deps.store.put({
    item: { ...environmentRepoRowKey(run, body.repo), entityType: "ENV_SESSION_REPO", orgId: run.orgId, project: run.project, taskId: run.taskId, row: JSON.parse(JSON.stringify(row)) as never, ...expiryOf(deps.now()) },
    condition: when.absent(),
  });
  if (!written.applied) return { stored: false, repeated: true };
  await Promise.resolve(deps.autoSave?.(run, row as unknown as AutoSaveRow)).catch(() => undefined);
  const baseline = await storeBaseline(deps, run, row, body);
  await foldIntoProfile(deps, run, row, body, baseline);
  return { stored: true };
}

/** ONE-PLAN 1210 M6b: hands the stored row (and the scan of its commit, from the memo) to the profile hook, when there is one. Best effort: a fault here never reaches the report. */
async function foldIntoProfile(deps: RepoResultDeps, run: RunScope, row: Record<string, unknown>, body: RepoResultBody, baseline: SetupBaselineOutcome | undefined): Promise<void> {
  if (deps.profile === undefined) return;
  try { await deps.profile(run, row, body.startedFrom === "none" ? undefined : await scanOfRow(deps, run, body), baseline); } catch { /* the row stands */ }
}

/**
 * M6a: hands the stored row's own words (outcome and verified AFTER the broker's checks, not the worker's) and the checks' test claims to the baseline hook, when there is one. The claims are in the body only: the stored
 * row never holds them. Best effort: a fault here never reaches the report, and no baseline is the same as one that was refused.
 */
async function storeBaseline(deps: RepoResultDeps, run: RunScope, row: Record<string, unknown>, body: RepoResultBody): Promise<SetupBaselineOutcome | undefined> {
  if (deps.baseline === undefined) return undefined;
  try { return await deps.baseline(run, { repo: body.repo, commit: body.commit, outcome: String(row["outcome"]), verified: row["verified"] === true, checks: body.checks }); } catch { return undefined; }
}

/** The repository's pin in this run. A repository the run kept from an earlier one is not in `repos`, so the worker can never overwrite or confirm it; a start the run did not pin is refused. */
function pinnedFor(task: (StoredDocument & Partial<TaskRecord>) | undefined, body: RepoResultBody): RepoPin {
  const pinned = task?.environmentRun?.repos.find((entry) => entry.repo === body.repo);
  if (pinned === undefined || pinned.commit !== body.commit) throw agentXError("CONFIG_INVALID", "the repository result is not for a repository this run was pinned to");
  // A worker may say it started from the saved record or draft only if the run pinned that start for this repository.
  if ((body.startedFrom === "record" || body.startedFrom === "draft") && body.startedFrom !== pinned.startedFrom) throw agentXError("CONFIG_INVALID", "the repository result names a start this run did not pin");
  return pinned;
}

const TEST_COMMAND_SHOWN_CHARS = 120;
/**
 * C10, the test-command step: a test command Get ready recorded is saved as VERIFIED only when it ran to the end. The worker runs each check once and reports `result`; here a `test` check counts as run when it passed, or when it
 * failed AND its own report counted tests (some tests failed: the command ran, and that is what the baseline is for). No result (never run) or a timeout is not verified. A failure with no test count (the runner is missing, the path
 * does not exist, the command stopped before any test) is not verified either, but ONLY for a command whose runner writes a report the run counts (the scan names a `reportPath` for this check's id and text: pytest, Maven, Gradle,
 * gotestsum). A command with no such report (npm test, cargo, make...) has no count to expect, so a failure there cannot be told from failing tests and stays a recorded result, as before. The row says so in plain words, and
 * everything that reads `verified` (auto-save, the baseline, the profile's Test step, so the planner's verified test commands) follows.
 */
export function testCommandProblems(checks: RepoResultBody["checks"], scanChecks?: ReadonlyArray<{ id: string; text: string; reportPath?: string | undefined }>): string[] {
  return checks.flatMap((check) => {
    if (check.kind !== "test") return [];
    const counted = SetupTestSummarySchema.safeParse(check.tests);
    const countExpected = scanChecks?.some((found) => found.id === check.id && found.text === check.text && found.reportPath !== undefined) === true;
    const ran = check.result?.status === "passed" || (check.result?.status === "failed" && (!countExpected || (counted.success && counted.data.total > 0 && counted.data.failed > 0)));
    if (ran) return [];
    const why = check.result === undefined ? "was not run" : check.result.status === "slow" ? "ran out of time" : "failed without running any tests (the test runner may not be installed)";
    const shown = redactText(check.text).replace(/\s+/gu, " ").slice(0, TEST_COMMAND_SHOWN_CHARS);
    return [`The test command \`${shown}\` ${why}, so it is not saved as verified. Make it run (install what it needs), then run Get ready again.`];
  });
}

/** The row to keep: the reported lines with the broker's sources, how they compare with the saved record the run was pinned to, and what the row was made against. */
async function rowOf(deps: RepoResultDeps, run: RunScope, body: RepoResultBody, pinned: RepoPin, image: string | undefined, plannedServices: readonly string[] | undefined): Promise<Record<string, unknown>> {
  // A worker whose own scan was not `read` started from nothing: its lines are the agent's, and no scan is read for them.
  const scan = body.startedFrom === "none" ? undefined : await scanOfRow(deps, run, body);
  const base = await baseRecordOf(deps.store, run, body.repo, pinned.base);
  const earlier = pinned.draftFrom === undefined ? undefined : await earlierLinesOf(deps.store, { ...run, taskId: pinned.draftFrom }, body.repo);
  const { install, checks, notes, refused } = assignSources({ scan, base, earlier }, body, `repo/${body.repo}`);
  // A test command that did not run is not verified (the notes say which): only a row the worker called verified is turned down, so a failed install keeps its own words.
  const testProblems = body.verified ? testCommandProblems(body.checks, scan?.checks) : [];
  notes.push(...testProblems);
  const change = changeOf(base, install, checks);
  const review = reviewOf({ scan, base, install, checks, noAutomatedTests: body.noAutomatedTests !== undefined, why: whyOf(body) });
  const at = new Date(deps.now()).toISOString();
  return {
    repo: body.repo, commit: body.commit, startedFrom: body.startedFrom, outcome: refused && body.outcome === "ok" ? "limits" : body.outcome,
    ...(refused ? { reason: "line_refused" } : body.reason === undefined ? {} : { reason: body.reason }),
    install, checks, ...(body.noAutomatedTests === undefined ? {} : { noAutomatedTests: { at, looked: body.noAutomatedTests.looked } }),
    // A line the scan reported is plain by construction; the worker's own lines are checked again here, and a row never says verified for lines other than the ones that ran.
    verified: body.verified && !refused && testProblems.length === 0, asks: body.asks.map(askOf), aiCents: body.aiCents, notes, at,
    ...reportedFacts(body, refused, plannedServices),
    ...(pinned.base === undefined ? {} : { baseRevision: pinned.base.revision }), ...(change === undefined ? {} : { change }), ...(review === undefined ? {} : { review }), ...(image === undefined ? {} : { image }),
  };
}

/** The `lines` callback: the lines a repository of the run starts from (the pinned saved record's, or the earlier run's row), never a source. A repository that is not one of the run's, or that starts from the scan, has none. */
export async function startLinesFor(deps: Pick<RepoResultDeps, "store">, run: RunScope, repo: string): Promise<StartLines> {
  const task = (await deps.store.get(taskKey(run.taskId))) as (StoredDocument & Partial<TaskRecord>) | undefined;
  const pinned = task?.environmentRun?.repos.find((entry) => entry.repo === repo);
  if (pinned === undefined) throw agentXError("CONFIG_INVALID", "the lines are for a repository this run was pinned to");
  return startLinesOf(deps.store, run, pinned);
}

export type { OrgId };
