import { workspaceKeys } from "../task-flow/workspace-location.js";
// The Get ready run's pointer and what it says now. A Get ready run is a task with `purpose: "setup_agent"` and `environmentRun` set (the stored words stay, so a release without this code still reads them); the
// start itself is the task flow's (`startTask`), so the person's access, the admission seam and the open-workspace limits apply as for any task.
//
// What is stored where:
//   `SETUP_DRAFT#<project>` / AGENT   the project's pointer: which task is the current run, who asked, when, and the limits it started with. One item, replaced by a new run once the last ended.
//   the task (`DEVTASK#<id>`)         `environmentRun*` and `agentRunEnd`, written when the run's operation ends.
// The status is never stored: `readState` derives it from the pointer and the task on every read. An older task row (the removed setup agent's) still reads: as ready, or as failed.
import { SETUP_HOST_WAIT_MAX_HOURS, SETUP_RUN_REFUSED_MESSAGES, agentXError, rovaraWords, effectiveSetupAgentLimits, oneLineText, when, type DocumentStore, type OrgId, type SetupAgentLimits, type SetupAgentWire, type SetupProposal, type SetupRunEndWord, type SetupRunRefusal, type SetupRunSummary, type SetupVerification, type StandInWriterCard, type StoredDocument, type TransactItem } from "@agentx/contracts";
import { taskKey } from "../task-flow/keys.js";
import type { TaskRecord } from "../task-flow/records.js";
import { setupAgentKey } from "./keys.js";
import { GATEWAY_STOP_FAILURES } from "@agentx/contracts";

/** The operation mode of a setup run's own step. */
export const SETUP_AGENT_WORKFLOW_MODE = "SETUP_AGENT" as const;

// ---- the words a person is told (fixed: never a model's, a worker's or a repository's)

export const SETUP_AGENT_BUSY = "Rovara is already setting up this project.";
export const SETUP_AGENT_FAILURES = {
  attempts_used: "Rovara used up its tries before the setup worked. The commands it ran are kept.",
  time_used: "Rovara ran out of time before the setup worked. The commands it ran are kept.",
  budget_used: "The setup run reached its spending limit before it finished. The commands it ran are kept.",
  hosts_waiting: `The setup run ended: it needs addresses an administrator has not allowed yet. It waits at most ${SETUP_HOST_WAIT_MAX_HOURS} hours for a decision. Allow them, then run the setup again.`,
  stopped_by_person: "The setup run was stopped.",
  needs_code_change: "The setup needs a change in the code. Ask Rovara to make it as a normal task.",
  changed_repository_files: "The setup changed files that are tracked in the repository. Rovara did not keep that change.",
  infrastructure: "The setup run could not go on. Try again.",
  machine: "Rovara couldn't set up a machine to run the setup. Try again.",
  unreadable: "Rovara ran the setup but couldn't read its answer. Try again.",
  // L4-T5: the run stopped reporting. Nothing says it is still going, so it reads as stopped, and starting it again is the way on.
  stale: "The setup run stopped before it finished. Start it again.",
  // L4-T5: the causes where trying again changes nothing. Each says what to fix, then to run setup again.
  noModelPrice: "Rovara can't run the setup with this model yet: it has no price on file. Pick another model in AI and spending, then run the setup again.",
  noSandboxImage: "This Rovara install has no sandbox to run the setup in. Ask whoever runs this Rovara install to set it up, then run the setup again.",
  noModelProxy: "This Rovara install can't count the AI spending of a setup run. Ask whoever runs this Rovara install to connect it, then run the setup again.",
  isolationUnavailable: "This Rovara install's machines can't run a setup safely yet. Ask whoever runs this Rovara install, then run the setup again.",
  company_off: "A company admin turned setup runs off, so this one was stopped. Ask a company admin to turn them back on, then run the setup again.",
  // DEC 254zzz491: the gateway's company stops (no monthly AI limit): the shared sentence, whole (Cloud matches it inside the failure to show its fix-it card).
  ...GATEWAY_STOP_FAILURES,
} as const;

// ---- the pointer item

export interface SetupAgentPointer {
  orgId: OrgId;
  project: string;
  taskId: string;
  requestId: string;
  /** The run's owner: the person who started it. */
  requestedBy: string;
  basedOnRevision: number;
  startedAt: string;
  /** The limits the run started with. */
  limits: SetupAgentLimits;
}

/**
 * The pointer's write, for the setup run's start transaction (the shared task start includes it). It holds only while the pointer is the one the route read (`seenTaskId`; none: no pointer yet), so two runs that
 * start together cannot both win. A refusal cancels the whole start; the route then tells the person a run is already going.
 */
export function setupAgentPointerItem(
  input: { orgId: OrgId; project: string; taskId: string; requestId: string; requestedBy: string; basedOnRevision: number; startedAt: string; limits: SetupAgentLimits; seenTaskId: string | undefined },
): TransactItem {
  return {
    kind: "put",
    item: {
      ...setupAgentKey(input.orgId, input.project), entityType: "SETUP_AGENT", orgId: input.orgId, project: input.project, taskId: input.taskId, requestId: input.requestId,
      requestedBy: input.requestedBy, basedOnRevision: input.basedOnRevision, startedAt: input.startedAt, limits: { ...input.limits },
    },
    condition: input.seenTaskId === undefined ? when.absent() : when.eq("taskId", input.seenTaskId),
  };
}

// ---- the view

export const SETUP_AGENT_STATUSES = ["none", "running", "ready", "failed"] as const;
export type SetupAgentStatus = (typeof SETUP_AGENT_STATUSES)[number];

/** What the routes answer. No owner, no raw worker answer. */
export interface SetupAgentView {
  status: SetupAgentStatus;
  basedOnRevision: number;
  /** The limits of the run (the ones it started with), or those a run would start with now when there is none. */
  limits: SetupAgentLimits;
  taskId?: string;
  startedAt?: string;
  /** The run's session, when it has one. */
  sessionId?: string;
  /** How the run ended. `proposed`, or a limit's word (a partial proposal), when `ready`. */
  stop?: SetupRunEndWord;
  summary?: SetupRunSummary;
  proposal?: SetupProposal;
  failure?: string;
  /** What re-reading the proposal's citations from the code host at the commits the run read found, per item (`holds`, `fails`, `unchecked`): the proposal is shown with these and never without them (`verifiedView`). `verified` says every verdict is final. */
  verification?: Record<string, SetupVerification>;
  /** For a command item that does not match the code: the first command no quote shows, per item id (additive; absent when nothing was found or the verdict was kept before this was recorded). */
  unmatched?: Record<string, string>;
  verified?: boolean;
  /** Who pressed Stop and when, on a run a person stopped. The proposal such a run keeps is partial, unproven and never applied. */
  stoppedBy?: { name: string; at: string };
  /** L4-E7: the sample-data writer's part of the run, before it starts: what it does, the most it can cost (inside the run's own limit, never on top), or that an AI must be connected first. */
  standInWriter?: StandInWriterCard;
}

/** The longest wait on the owner that the broker's run-gone backstop allows for (24 hours, as before the park limit). This is NOT the park limit (`SETUP_HOST_WAIT_MAX_HOURS`, 2 hours): that limit is enforced by the worker ENDING the run
 * (a recorded end the view then shows); the status view never turns a run into "failed" on a clock while its worker is still heard from, so this bound must not shrink with the park limit. */
const RUN_GONE_BACKSTOP_WAIT_HOURS = 24;

/** What a run may take at the longest before it reads as gone: its wall clock, the backstop wait above, and an hour of grace for the end to be reported. Past it with no result the run reads as failed. */
function staleAfterMs(limits: SetupAgentLimits): number {
  return (limits.wallClockMin + RUN_GONE_BACKSTOP_WAIT_HOURS * 60 + 60) * 60_000;
}

/**
 * L4-T5: a live worker talks to the broker every 3 seconds (every 15 while it waits on a website ask), and the broker notes the time on the task at most once a minute (`noteSetupRunSeen`). A run whose
 * worker has been silent this long is dead, so it reads as stopped and not "running": the 26-hour bound above only holds a run that never reports at all from being cut off early.
 */
export const SETUP_RUN_SILENT_MS = 10 * 60_000;
/** The longest a run may take from its start to the worker's first word: the machine is made, the repositories cloned and the sandbox started before it talks. */
export const SETUP_RUN_FIRST_WORD_MS = 60 * 60_000;

export interface SetupAgentReadDeps {
  store: Pick<DocumentStore, "get">;
  companyId: OrgId;
  now: () => number;
  /** A person's name, for "stopped by <person>". Absent or throwing: "Unknown". */
  stopperName?: ((developerId: string) => Promise<string | undefined>) | undefined;
}

export async function readState(deps: SetupAgentReadDeps, project: string, latestRevision: number): Promise<{ view: SetupAgentView; pointer?: SetupAgentPointer }> {
  const orgId = deps.companyId;
  const item = await deps.store.get(setupAgentKey(orgId, project));
  if (item === undefined || item["entityType"] !== "SETUP_AGENT" || item["orgId"] !== orgId) {
    return { view: { status: "none", basedOnRevision: latestRevision, limits: effectiveSetupAgentLimits(undefined) } };
  }
  const pointer = item as unknown as SetupAgentPointer;
  // The limits the run started with. A pointer whose limits do not read is held to the defaults (never looser).
  const limits = effectiveSetupAgentLimits(pointer.limits);
  const base: Pick<SetupAgentView, "basedOnRevision" | "limits" | "taskId" | "startedAt" | "sessionId"> = { basedOnRevision: pointer.basedOnRevision, limits, taskId: pointer.taskId, startedAt: pointer.startedAt };
  const task = (await deps.store.get(taskKey(pointer.taskId))) as (StoredDocument & Partial<TaskRecord>) | undefined;
  // A run a person stopped says who and when; the name is read now, the person's stop is the task's own record.
  const failed = async (stop: SetupRunEndWord, failure: string, extra: Partial<SetupAgentView> = {}): Promise<{ view: SetupAgentView; pointer: SetupAgentPointer }> => {
    const stopper = stop === "stopped_by_person" ? task?.setupAgentStop : undefined;
    const stoppedBy = stopper === undefined ? {} : { stoppedBy: { name: oneLineText(await deps.stopperName?.(stopper.by).catch(() => undefined), 100) || "Unknown", at: stopper.at } };
    return { view: { status: "failed", ...base, stop, failure, ...extra, ...stoppedBy }, pointer };
  };
  if (task === undefined || (task.orgId ?? task.companyId) !== orgId || task.purpose !== "setup_agent") return failed("infrastructure", SETUP_AGENT_FAILURES.stale);
  if (typeof task.sessionId === "string") base.sessionId = task.sessionId;
  const result = task.setupAgentResult;
  if (result?.status === "ready") return { view: { status: "ready", ...base, stop: result.stop, summary: result.summary, proposal: result.proposal }, pointer };
  if (result?.status === "failed") return failed(result.stop, result.failure, { ...(result.summary === undefined ? {} : { summary: result.summary }), ...(result.proposal === undefined ? {} : { proposal: result.proposal }) });
  // A person's stop only when one was recorded; a task closed or cancelled any other way is a run that could not go on.
  const cancelledWord = task.setupAgentStop === undefined ? ({ stop: "infrastructure", failure: SETUP_AGENT_FAILURES.infrastructure } as const) : ({ stop: "stopped_by_person", failure: SETUP_AGENT_FAILURES.stopped_by_person } as const);
  if (task.closedAt !== undefined) return failed(cancelledWord.stop, cancelledWord.failure);
  const location = await workspaceKeys(deps, task.workspaceId as string);
  const workspace = await deps.store.get(location.workspaceKey);
  if (workspace?.["status"] === "PREPARATION_FAILED") return failed("infrastructure", SETUP_AGENT_FAILURES.machine);
  if (workspace?.["status"] === "CLOSED") return failed(cancelledWord.stop, cancelledWord.failure);
  const taskPointer = await deps.store.get(location.taskPointerKey());
  if (taskPointer?.["cancelledAt"] !== undefined) return failed(cancelledWord.stop, cancelledWord.failure);
  if (setupRunGone({ startedAt: pointer.startedAt, seenAt: task.setupAgentSeenAt, now: deps.now(), limits })) return failed("infrastructure", SETUP_AGENT_FAILURES.stale);
  return { view: { status: "running", ...base }, pointer };
}

/**
 * Whether a run reads as gone: past the longest a run may take, or (L4-T5) a worker that has said nothing for 10 minutes. Before its first word the machine is still being made, so the run gets an hour from its
 * start. ONE rule for the page's view (`readState`) and for the broker's watchdog that ends the operation (`sweepLostRuns`, setup-run-hang): what the person reads and what the broker does never disagree.
 */
export function setupRunGone(input: { startedAt: string | undefined; seenAt: unknown; now: number; limits: SetupAgentLimits }): boolean {
  const started = typeof input.startedAt === "string" ? Date.parse(input.startedAt) : Number.NaN;
  if (Number.isFinite(started) && input.now - started > staleAfterMs(input.limits)) return true;
  const seen = typeof input.seenAt === "string" ? Date.parse(input.seenAt) : Number.NaN;
  return Number.isFinite(seen) ? input.now - seen > SETUP_RUN_SILENT_MS : Number.isFinite(started) && input.now - started > SETUP_RUN_FIRST_WORD_MS;
}

/** L4-T5: which refusal a worker's error is, when it is exactly one of the fixed sentences a worker refuses a setup run with (never a match on part of a text). */
export function refusalOf(error: string | undefined): SetupRunRefusal | undefined {
  // What the worker reports is the error's own text: the code, then the fixed sentence.
  // A worker not yet replaced words it with the old product name.
  const now = rovaraWords(error);
  return now === undefined ? undefined : (Object.keys(SETUP_RUN_REFUSED_MESSAGES) as SetupRunRefusal[]).find((name) => agentXError("RUNTIME_UNAVAILABLE", SETUP_RUN_REFUSED_MESSAGES[name]).message === now);
}

/**
 * What a setup run's invocation carries: the limits it started with, read again through the contract, and the commits the broker recorded when the preparation reported. Without a record there are no commits and the
 * worker refuses the run.
 */
export function setupAgentWireOf(task: Pick<TaskRecord, "setupAgentLimits" | "preparedBase"> & Partial<Pick<TaskRecord, "environmentRun">> | undefined): SetupAgentWire {
  const commits = task?.preparedBase?.map((entry) => ({ repository: entry.repositoryId, commit: entry.baseCommitSha }));
  return { limits: effectiveSetupAgentLimits(task?.setupAgentLimits), ...(commits === undefined || commits.length === 0 ? {} : { commits }),
    ...(task?.environmentRun === undefined ? {} : { environmentRun: { reason: task.environmentRun.reason, ...(task.environmentRun.ai === undefined ? {} : { ai: task.environmentRun.ai }), repos: task.environmentRun.repos.map((entry) => ({ repo: entry.repo, startedFrom: entry.startedFrom })), ...(task.environmentRun.note === undefined ? {} : { note: task.environmentRun.note }), ...(task.environmentRun.testServices === undefined ? {} : { testServices: task.environmentRun.testServices }) } }) };
}
