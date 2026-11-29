// The Get ready session, broker side (SESSION-1): start, read, stop, and the one row each repository ends with.
//
// The session is an ordinary `setup_agent` task (the callback gate, usage booking, steer and the activity read are all task-based), described by `TaskRecord.environmentRun`. Nothing here scans inside the start:
// the start only pins each repository's head (one host call each) and answers; the worker reads the repositories' own files at those commits.
//
// Records, in the project's setup partition, kept like the journal:
//   AGENT                       the project's pointer to its current run (unchanged: one run per project, a conditional write in the start's transaction);
//   REPO#<task>#<repo>          one row per repository, written ONCE by the worker's `repo_result` (the first stands, so a stopped run keeps the repositories that finished);
//   JOURNAL#<task>#<nnnn>       the commands the run ran (unchanged).
// A row's SOURCES are the broker's word, never the worker's: for each line the worker reports, the broker finds its text in the scan of that repository at the row's commit (SCAN's memo); a match takes the scan or
// CI source with its file and (redacted) quote, anything else is `agent`. A line that fails the Environment's own rules for a non-person line is dropped with a note and the row is not `verified`.
import { z } from "zod";
import { agentXError, change, queryAll, redactText, when, type DocumentStore, type OrgId, type StoredDocument } from "@agentx/contracts";
import { lineProblem } from "@agentx/environment";
import {
  ENVIRONMENT_LIMITS, ENVIRONMENT_TEST_PLACES, EnvironmentRunViewSchema, SESSION_ASK_KINDS, SESSION_BUDGET_CENTS, SESSION_OUTCOMES, SESSION_REASONS, SESSION_STARTED_FROM, SESSION_WORDS,
  EnvironmentSessionStartRequestSchema, EnvironmentSessionStopRequestSchema, repoReadiness, todosOf,
  type EnvironmentRunView, type EnvironmentSessionStarted, type ScanRepo, type SessionRepo,
} from "@preplabsai/rovara-code-api";
import { taskKey } from "../task-flow/keys.js";
import type { TaskRecord } from "../task-flow/records.js";
import { SETUP_AGENT_BUSY, SETUP_AGENT_FAILURES, readState, type SetupAgentReadDeps } from "../setup-agent/agent.js";
import { environmentRepoRowKey, environmentRepoRowPrefix, expiryOf, setupAgentKey, setupPartition, type RunScope } from "../setup-agent/keys.js";
import { environmentRepositoriesOf, readEnvironment } from "./store.js";
import { SETUP_AGENT_LIMITS_DEFAULT } from "@agentx/contracts";

/** The limits a session runs with: fixed numbers, not a setting. The run's AI total is `SESSION_BUDGET_CENTS.run` (the worker holds each repository to `repo`). */
export const SESSION_LIMITS = { ...SETUP_AGENT_LIMITS_DEFAULT, budgetCents: SESSION_BUDGET_CENTS.run } as const;

export const SESSION_REQUEST_TEXT = (project: string): string => `Get the project ${project} ready: find how each repository installs and checks, and prove it on a clean copy.`;

type Descriptor = NonNullable<TaskRecord["environmentRun"]>;

export interface EnvironmentSessionStarter {
  /** Starts the run as the person. A repeat of `requestId` answers the first run's task and starts nothing. A pointer that moved (another run began) is `WORKSPACE_BUSY`. */
  start(request: { requestId: string; project: string; text: string; seenTaskId: string | undefined; environment: Descriptor }): Promise<{ taskId: string; duplicate: boolean }>;
  /** Cancels the run's task (the task flow's own cancel). */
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
}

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
  const repos = await pinnedRepos(deps, project, latest.definition.repositories, parsed.data.repos);
  const environment: Descriptor = { reason: before.pointer === undefined ? "first" : "again", repos };
  let taskId: string;
  try {
    taskId = (await deps.starter.start({ requestId, project, text, seenTaskId: before.pointer?.taskId, environment })).taskId;
  } catch (error) {
    // The pointer moved between the read and the write: another run started first.
    if (error instanceof Error && "code" in error && (error as { code?: unknown }).code === "WORKSPACE_BUSY") throw agentXError("WORKSPACE_BUSY", SETUP_AGENT_BUSY);
    throw error;
  }
  return { status: 202, started: (await startedOf(deps, project, taskId))! };
}

/** The repositories the run covers (all code repositories, or the ones named), each pinned at its head now and marked by where it starts from. */
async function pinnedRepos(deps: EnvironmentSessionDeps, project: string, stored: unknown, asked: readonly string[] | undefined): Promise<Descriptor["repos"]> {
  const repositories = environmentRepositoriesOf(stored);
  const chosen = asked === undefined ? repositories : repositories.filter((repository) => asked.includes(repository.name));
  if (chosen.length === 0 || (asked !== undefined && chosen.length !== new Set(asked).size)) throw agentXError("CONFIG_INVALID", "repos: name repositories of this project");
  const unreadable = () => agentXError("RUNTIME_UNAVAILABLE", "Rovara could not read the project's repositories just now. Try again.");
  const heads = await deps.heads(project).catch(() => { throw unreadable(); });
  const pinned: Descriptor["repos"] = [];
  for (const repository of chosen) {
    const commit = heads.get(repository.name);
    if (commit === undefined || !/^[a-f0-9]{40,64}$/u.test(commit)) throw unreadable();
    const saved = await readEnvironment(deps.store, deps.companyId, project, repository);
    pinned.push({ repo: repository.name, commit, startedFrom: saved.state === "set_up" ? "record" : "scan" });
  }
  return pinned;
}

/** The run a task is, as the start answers it; undefined for a task that is not a session of this project (a request id used for something else is the start's own conflict). */
async function startedOf(deps: EnvironmentSessionDeps, project: string, taskId: string): Promise<EnvironmentSessionStarted | undefined> {
  const task = await readTaskRecord(deps, taskId);
  if (task?.environmentRun === undefined || task.project !== project) return undefined;
  return { sessionId: typeof task.sessionId === "string" ? task.sessionId : taskId, taskId, repos: task.environmentRun.repos.map((entry) => ({ repo: entry.repo, startedFrom: entry.startedFrom })) };
}

// ---- read

async function readTaskRecord(deps: Pick<EnvironmentSessionDeps, "store">, taskId: string): Promise<(StoredDocument & Partial<TaskRecord>) | undefined> {
  return (await deps.store.get(taskKey(taskId))) as (StoredDocument & Partial<TaskRecord>) | undefined;
}

const RowSchema = z.object({
  repo: z.string(), commit: z.string(), startedFrom: z.enum(SESSION_STARTED_FROM), outcome: z.enum(SESSION_OUTCOMES), reason: z.enum(SESSION_REASONS).optional(),
  install: z.array(z.unknown()), checks: z.array(z.unknown()), noAutomatedTests: z.object({ at: z.string(), looked: z.array(z.string()) }).passthrough().optional(),
  verified: z.boolean(), asks: z.array(z.unknown()), aiCents: z.number().int().min(0), notes: z.array(z.string()), at: z.string(),
}).passthrough();
type Row = z.infer<typeof RowSchema>;

async function readRows(deps: Pick<EnvironmentSessionDeps, "store">, scope: RunScope): Promise<Map<string, Row>> {
  const out = new Map<string, Row>();
  const items = await queryAll(deps.store, { pk: setupPartition(scope.orgId, scope.project), sk: { op: "beginsWith", prefix: environmentRepoRowPrefix(scope.taskId) } });
  for (const item of items) {
    if (item["taskId"] !== scope.taskId || item["orgId"] !== scope.orgId || item["project"] !== scope.project) continue;
    const row = RowSchema.safeParse(item["row"]);
    if (row.success) out.set(row.data.repo, row.data);
  }
  return out;
}

/** Where the run stands, from the task's own record first (an ended run keeps its word) and the existing run reading for a run that is still going or that could not go on. */
async function statusOf(deps: EnvironmentSessionDeps, project: string, task: StoredDocument & Partial<TaskRecord>, isCurrent: boolean): Promise<{ status: EnvironmentRunView["status"]; stop?: string; failure?: string }> {
  const end = task.environmentRunEnd;
  if (end !== undefined) return { status: end.status, ...(end.stop === undefined ? {} : { stop: end.stop }), ...(end.failure === undefined ? {} : { failure: end.failure }) };
  if (!isCurrent) return { status: "failed", stop: "infrastructure", failure: SETUP_AGENT_FAILURES.stale };
  const state = await readState(deps, project, 0);
  if (state.view.status === "running") return { status: "running" };
  const stopped = state.view.stop === "stopped_by_person";
  return { status: stopped ? "stopped" : "failed", ...(state.view.stop === undefined ? {} : { stop: state.view.stop }), ...(state.view.failure === undefined ? {} : { failure: state.view.failure }) };
}

/** `GET .../environment/session?task=<id>`: ONE read of a run (the current or last one when no task is named). */
export async function readEnvironmentSession(deps: EnvironmentSessionDeps, project: string, taskId?: string): Promise<EnvironmentRunView> {
  const orgId = deps.companyId;
  const pointer = await deps.store.get(setupAgentKey(orgId, project));
  const currentId = pointer?.["entityType"] === "SETUP_AGENT" && pointer["orgId"] === orgId && typeof pointer["taskId"] === "string" ? pointer["taskId"] : undefined;
  const id = taskId ?? currentId;
  const none: EnvironmentRunView = EnvironmentRunViewSchema.parse({ status: "none", failure: undefined, todos: [], repos: [], cost: { aiCents: 0 } });
  if (id === undefined) return none;
  const task = await readTaskRecord(deps, id);
  // Another project's, another company's or a non-session task reads as no run (never a hint that it exists).
  if (task === undefined || (task.companyId ?? task.orgId) !== orgId || task.project !== project || task.purpose !== "setup_agent" || task.environmentRun === undefined) return none;
  const standing = await statusOf(deps, project, task, id === currentId);
  const rows = await readRows(deps, { orgId, project, taskId: id });
  const running = standing.status === "running";
  const repos: SessionRepo[] = task.environmentRun.repos.map((entry) => {
    const row = rows.get(entry.repo);
    const readiness = repoReadiness({ row, running });
    return {
      repo: entry.repo, commit: entry.commit, startedFrom: row?.startedFrom ?? entry.startedFrom, readiness,
      ...(row === undefined ? {} : {
        outcome: row.outcome, ...(row.reason === undefined ? {} : { reason: row.reason }), verified: row.verified,
        draft: { install: row.install, checks: row.checks, ...(row.noAutomatedTests === undefined ? {} : { noAutomatedTests: row.noAutomatedTests }) },
      }),
      asks: (row?.asks ?? []) as SessionRepo["asks"], notes: row?.notes ?? [], aiCents: row?.aiCents ?? 0,
    } as SessionRepo;
  });
  const aiCents = [...rows.values()].reduce((sum, row) => sum + row.aiCents, 0);
  const todos = todosOf({ status: standing.status, repos: task.environmentRun.repos.map((entry) => ({ repo: entry.repo, hasRow: rows.has(entry.repo), fixed: (rows.get(entry.repo)?.aiCents ?? 0) > 0 })) });
  return EnvironmentRunViewSchema.parse({
    status: standing.status, sessionId: typeof task.sessionId === "string" ? task.sessionId : id, taskId: id, ...(task.createdAt === undefined ? {} : { startedAt: String(task.createdAt) }),
    reason: task.environmentRun.reason, ...(standing.stop === undefined ? {} : { stop: standing.stop }), ...(standing.failure === undefined ? {} : { failure: standing.failure }),
    todos, repos, promptLocations: [], cost: { aiCents },
  });
}

// ---- stop

/** `POST .../environment/session/stop`. A run that is not going is answered as it stands. */
export async function stopEnvironmentSession(deps: EnvironmentSessionDeps, project: string, rawBody: unknown, stoppedBy: string): Promise<{ status: 200 | 202; view: EnvironmentRunView }> {
  const parsed = EnvironmentSessionStopRequestSchema.safeParse(rawBody);
  if (!parsed.success) throw bodyError(parsed.error);
  const latest = await deps.latest(project);
  if (latest === undefined) throw agentXError("PROJECT_NOT_FOUND", `project \`${project}\` doesn't exist`);
  const state = await readState(deps, project, latest.revision);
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

const ReportedLine = z.object({ text: z.string().min(1).max(ENVIRONMENT_LIMITS.lineChars) }).strict();
const ReportedCheck = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u), label: z.string().min(1).max(ENVIRONMENT_LIMITS.labelChars), text: z.string().min(1).max(ENVIRONMENT_LIMITS.lineChars),
  kind: z.enum(["test", "lint", "typecheck", "security", "migration", "build", "smoke", "other"]).optional(),
  reportPath: z.string().max(256).optional(), coveragePath: z.string().max(256).optional(), sarifPath: z.string().max(256).optional(), selectArgs: z.array(z.string().max(256)).max(8).optional(),
  /** What the run saw when it ran the check once: only the status and seconds (a slow check reads `slow`). */
  result: z.object({ status: z.enum(["passed", "failed", "slow"]), seconds: z.number().int().min(0).max(100_000) }).strict().optional(),
}).strict();
// A name, host or reason that the redactor would change looks like a value: refused (an ask carries a NAME or a host, never a secret).
const unredacted = (text: string): boolean => redactText(text) === text;
const ReportedAsk = z.object({
  kind: z.enum(SESSION_ASK_KINDS), name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/u).refine(unredacted).optional(), host: z.string().max(253).regex(/^[a-z0-9.-]+$/iu).optional(),
  why: z.string().max(300).refine(unredacted).optional(),
}).strict();
/** The body of the worker's `repo_result` callback. Strict: nothing else is read. */
export const RepoResultBodySchema = z.object({
  kind: z.literal("repo_result"), repo: z.string().min(1).max(200), commit: z.string().regex(/^[a-f0-9]{40,64}$/u), startedFrom: z.enum(["scan", "none"]),
  outcome: z.enum(SESSION_OUTCOMES), reason: z.enum(SESSION_REASONS).optional(),
  install: z.array(ReportedLine).max(ENVIRONMENT_LIMITS.install), checks: z.array(ReportedCheck).max(ENVIRONMENT_LIMITS.checks),
  noAutomatedTests: z.object({ looked: z.array(z.enum(ENVIRONMENT_TEST_PLACES)).max(ENVIRONMENT_TEST_PLACES.length) }).strict().optional(),
  verified: z.boolean(), asks: z.array(ReportedAsk).max(10), aiCents: z.number().int().min(0).max(10_000), notes: z.array(z.string().max(300)).max(10),
}).strict();
export type RepoResultBody = z.infer<typeof RepoResultBodySchema>;

type Source = { kind: "scan" | "ci"; detector?: string; file?: string; quote?: string } | { kind: "agent" };

function sourceFrom(scan: ScanRepo | undefined, text: string, where: "install" | "checks"): Source {
  const found = (scan?.[where] as ReadonlyArray<{ text: string; source: unknown }> | undefined)?.find((line) => line.text === text);
  const source = found?.source as { kind?: unknown; detector?: unknown; file?: unknown; quote?: unknown } | undefined;
  if (source === undefined || (source.kind !== "scan" && source.kind !== "ci")) return { kind: "agent" };
  // The quote is repository text: it goes through the redactor again, and a quote that changes is dropped.
  const quote = typeof source.quote === "string" && redactText(source.quote) === source.quote ? source.quote : undefined;
  return { kind: source.kind, ...(typeof source.detector === "string" ? { detector: source.detector } : {}), ...(typeof source.file === "string" ? { file: source.file } : {}), ...(quote === undefined ? {} : { quote }) };
}

/** The scan of the row's repository through the memo; one of another commit, or not `read`, says nothing about this row's lines. */
async function scanOfRow(deps: Pick<RepoResultDeps, "scan">, run: RunScope, body: Pick<RepoResultBody, "repo" | "commit">): Promise<ScanRepo | undefined> {
  const scan = await Promise.resolve(deps.scan?.(run.project, body.repo)).catch(() => undefined);
  return scan !== undefined && scan.commit === body.commit && scan.state === "read" ? scan : undefined;
}

/** Each reported line with the broker's source (see the file header); a line a non-person source may not hold is dropped with a fixed note. */
function assignSources(scan: ScanRepo | undefined, body: RepoResultBody, repositoryPath: string) {
  const notes = [...body.notes.map((note) => redactText(note))];
  let refused = false;
  const keep = <T extends { text: string }>(line: T, where: "install" | "checks", left: string): Array<T & { source: Source }> => {
    const source = sourceFrom(scan, line.text, where);
    if (source.kind !== "agent" || !("problem" in lineProblem(line.text, repositoryPath, false))) return [{ ...line, source }];
    refused = true; notes.push(left); return [];
  };
  const install = body.install.flatMap((line) => keep(line, "install", "An install line was left out because it is not a plain command."));
  const checks = body.checks.flatMap((check) => keep(check, "checks", "A check was left out because it is not a plain command."));
  return { install, checks, notes, refused };
}

export interface RepoResultDeps { store: Pick<DocumentStore, "get" | "put" | "update">; now: () => number; scan?: ((project: string, repo: string) => Promise<ScanRepo | undefined>) | undefined }

/**
 * Keeps one repository's row of the run (the first write stands). The repository and its commit must be the ones the broker pinned for this run. Sources are assigned here (see the file header); a line that fails the
 * Environment's rules for a non-person line is dropped with a note and makes the row unverified (`line_refused`): a row never says verified for lines other than the ones that ran.
 */
export async function recordRepoResult(deps: RepoResultDeps, run: RunScope, rawBody: unknown): Promise<{ stored: boolean; repeated?: true }> {
  const parsed = RepoResultBodySchema.safeParse(rawBody);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "the repository result is not one of its shapes");
  const body = parsed.data;
  const task = (await deps.store.get(taskKey(run.taskId))) as (StoredDocument & Partial<TaskRecord>) | undefined;
  const pinned = task?.environmentRun?.repos.find((entry) => entry.repo === body.repo);
  if (pinned === undefined || pinned.commit !== body.commit) throw agentXError("CONFIG_INVALID", "the repository result is not for a repository this run was pinned to");
  // The first row stands: a repeat is answered before anything is scanned (a scan that is not `read` is not remembered, so a repeat would pay the host calls again).
  if (await deps.store.get(environmentRepoRowKey(run, body.repo)) !== undefined) return { stored: false, repeated: true };
  // A worker whose own scan was not `read` started from nothing: its lines are the agent's, and no scan is read for them.
  const scan = body.startedFrom === "scan" ? await scanOfRow(deps, run, body) : undefined;
  const { install, checks, notes, refused } = assignSources(scan, body, `repo/${body.repo}`);
  // A line the scan reported is plain by construction; the worker's own lines are checked again here.
  const verified = body.verified && !refused;
  const row = {
    repo: body.repo, commit: body.commit, startedFrom: pinned.startedFrom === "record" ? "record" : body.startedFrom, outcome: refused && body.outcome === "ok" ? "limits" : body.outcome,
    ...(refused ? { reason: "line_refused" } : body.reason === undefined ? {} : { reason: body.reason }),
    install, checks, ...(body.noAutomatedTests === undefined ? {} : { noAutomatedTests: { at: new Date(deps.now()).toISOString(), looked: body.noAutomatedTests.looked } }),
    verified, asks: body.asks, aiCents: body.aiCents, notes, at: new Date(deps.now()).toISOString(),
  };
  const written = await deps.store.put({
    item: { ...environmentRepoRowKey(run, body.repo), entityType: "ENV_SESSION_REPO", orgId: run.orgId, project: run.project, taskId: run.taskId, row: JSON.parse(JSON.stringify(row)) as never, ...expiryOf(deps.now()) },
    condition: when.absent(),
  });
  return written.applied ? { stored: true } : { stored: false, repeated: true };
}

export type { OrgId };
export const SESSION_WORDS_BUSY = SESSION_WORDS.busy;
