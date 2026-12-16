// B3 + B5-HOLDS: the Continue a company owner or admin chooses at a project's paused own AI account (the typed stop COMPANY_LIMIT_REACHED / `customer_source`). The model gateway keeps the pause until it is cleared; this is the
// broker's side of clearing it:
//   1. only a live company owner or admin (`mayContinueSourceStop`); anyone else is told to ask one (`SOURCE_STOP_ASK_ADMIN`), and nothing is called;
//   2. for each live stop of the task's project (`sourcestops.read`): the broker's OWN audit record first (a refused write changes nothing), then `sourcestop.continue` with a request id made from the press and the stop
//      (a fresh id per click, the same id when the same press is sent again);
//   3. `settling`: asked again shortly with the same id, a bounded number of times; `conflict`: the stops are read again: a stop that is gone was cleared (go on), a NEW stop on the same row latched since (it is shown, nothing
//      is retried);
//   4. then the step is retried as any Continue is.
// The held pause (`customer_source_held`, an old company-wide row) is never sent here: only Rovara's team clears it.
import { createHash } from "node:crypto";
import { SOURCE_STOP_ASK_ADMIN, agentXError, isProjectSourceStop, stopOfWorkflow } from "@agentx/contracts";
import type { TaskRecord } from "../../task-flow/records.js";
import { readTask } from "../../task-flow/reads.js";
import { retryActorOf } from "../../task-flow/retry.js";
import type { OwnerLoad } from "../../task-flow/owner-round.js";
import type { PressContext, SourceStopHost, SourceStopRow, Standing } from "../types.js";

/** How many times a `settling` answer is asked again, and how long between (the calls of the project still in flight usually settle within seconds). */
export const SOURCE_STOP_SETTLING_TRIES = 3;
export const SOURCE_STOP_SETTLING_WAIT_MS = 2_000;
/** What a person is told when the calls are still settling after every try. */
export const SOURCE_STOP_STILL_SETTLING = "Calls on this project are still finishing, so the pause was not cleared yet. Choose Continue again in a minute.";
/** What a person is told when a new call went past what Rovara reserved while they chose Continue (a new pause latched). */
export const SOURCE_STOP_NEW_PAUSE = "Another call on your company's own AI account cost more than Rovara reserved for it, so the pause is on again. Choose Continue again to clear it.";
/** What a person is told when the stop is one only Rovara's team clears (the gateway's 409 `held`: an OpenRouter or unexpected-write stop): no retry. */
export const SOURCE_STOP_HELD = "Only Rovara's team can clear this pause on your company's own AI account. Ask Rovara's team to clear it, then choose Continue.";
/** What a person is told when the gateway cannot be asked to clear the pause. */
export const SOURCE_STOP_UNREACHABLE = "Rovara could not clear the pause on your company's own AI account just now. Try again in a minute.";

/** Whether the task is blocked at its project's paused own AI account (the one stop an owner's or admin's Continue clears). */
export const atProjectSourceStop = (task: TaskRecord): boolean => task.workflow !== undefined && isProjectSourceStop(stopOfWorkflow(task.workflow));

/** A live company owner or admin, whatever their relation to the task. */
const companyAdmin = (standing: Standing | undefined): boolean => standing !== undefined && (standing.kind === "admin" || (standing.kind === "owner" && standing.admin));

/**
 * Who may press the step's Continue at a project's paused own AI account: a live company owner or admin only (it clears the pause for the whole project, audited). Undefined when the task is not at that stop (the entry's own rule
 * then decides, as before).
 */
export const mayContinueSourceStop = (entryId: string, standing: Standing | undefined, task: TaskRecord): boolean | undefined =>
  entryId === "step.retry" && atProjectSourceStop(task) ? companyAdmin(standing) : undefined;

/** The refusal of a person who may not clear the pause: whom to ask. */
export const askAdminRefusal = () => agentXError("FORBIDDEN", SOURCE_STOP_ASK_ADMIN, { reason: "not_yours", writes: "none", said: SOURCE_STOP_ASK_ADMIN });

/** The gateway request id of one press for one stop: the same press and stop always give the same id (a retry is a duplicate there), a new press a new one. Fits the gateway's `[A-Za-z0-9_.:-]{8,100}`. */
export const continueRequestIdOf = (pressRequestId: string, stop: SourceStopRow): string =>
  `srcstop:${createHash("sha256").update(`${pressRequestId}\n${stop.source}\n${stop.routeClass}\n${stop.project}\n${stop.stopId}`).digest("hex").slice(0, 40)}`;

const sameRow = (left: SourceStopRow, right: SourceStopRow): boolean => left.source === right.source && left.routeClass === right.routeClass && left.project === right.project;

/**
 * After a `conflict`, the stop read again: gone, it was cleared already (by another request) and the step may go on (true). Another stop id: a new pause latched since; it is shown, nothing is retried (throws). The SAME stop still on:
 * it was not cleared (a call of it was in flight when the gateway looked), never read as cleared: false, so it is asked again like `settling`, a bounded number of times.
 */
async function clearedSince(host: SourceStopHost, stop: SourceStopRow): Promise<boolean> {
  const now = (await host.list()).find((row) => sameRow(row, stop));
  if (now === undefined) return true;
  if (now.stopId !== stop.stopId) throw agentXError("CHANGE_STALE", SOURCE_STOP_NEW_PAUSE, { reason: "stale", writes: "maybe", said: SOURCE_STOP_NEW_PAUSE });
  return false;
}

/** Clears one stop: `settling` is asked again (same id), `conflict` is read again. Throws with fixed words when it cannot be cleared now. */
async function continueOne(host: SourceStopHost, stop: SourceStopRow, by: string, requestId: string): Promise<void> {
  const wait = host.wait ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await host.continue({ ...stop, by, requestId });
    if (outcome === "continued" || outcome === "duplicate") return;
    // Operator-only (B5 e0610bc40): never asked again here.
    if (outcome === "held") throw agentXError("FORBIDDEN", SOURCE_STOP_HELD, { reason: "not_yours", writes: "none", said: SOURCE_STOP_HELD });
    if (outcome === "conflict" && await clearedSince(host, stop)) return;
    if (attempt >= SOURCE_STOP_SETTLING_TRIES) throw agentXError("RUNTIME_UNAVAILABLE", SOURCE_STOP_STILL_SETTLING, { said: SOURCE_STOP_STILL_SETTLING });
    await wait(SOURCE_STOP_SETTLING_WAIT_MS);
  }
}

/** Clears every live stop of the task's project, each after the broker's own audit record. Called by the step's Continue before it retries the step. */
export async function continueSourceStops(ctx: PressContext): Promise<void> {
  if (!companyAdmin(ctx.standing)) throw askAdminRefusal();
  const host = ctx.env.sourceStops;
  if (host === undefined) throw agentXError("RUNTIME_UNAVAILABLE", SOURCE_STOP_UNREACHABLE, { said: SOURCE_STOP_UNREACHABLE });
  const by = ctx.caller.principal.personId;
  const stops = (await host.list()).filter((row) => row.project === ctx.task.project);
  for (const stop of stops) {
    const requestId = continueRequestIdOf(ctx.requestId, stop);
    // The broker's own record first, as for a limit save (its id comes from the request id, so a retry of the same press adds none): a refused write throws and nothing is cleared.
    await ctx.deps.audit.record({
      eventId: `company.source_stop_continued:${ctx.task.companyId}:${requestId}`, companyId: ctx.task.companyId, at: new Date(ctx.deps.now?.() ?? Date.now()).toISOString(),
      actor: { type: "person", id: by }, action: "company.source_stop_continued", subject: { type: "task", id: ctx.task.taskId },
      details: { requestId, outcome: "requested", source: stop.source, routeClass: stop.routeClass, project: stop.project, stopId: stop.stopId, basis: ctx.caller.companyRole === "owner" ? "company-owner" : "company-admin" },
    });
    await continueOne(host, stop, by, requestId);
  }
}

/**
 * Owner decision 2026-12-16: a live company owner or admin who does not own the task restarts the step at a project's paused own AI account. The step's retry then reads the task with THIS loader in place of the owner's: only while
 * the caller's live standing for this press is a company owner's or admin's, only while the task (read again now) is still at that stop, never with a script token, and the step runs as the task's owner's (the acting key is the
 * owner's, as the broker's own retries use: `retryActorOf`). Any other retry keeps `loadTaskAsOwner`.
 */
export const sourceStopAdminLoad = (ctx: PressContext): OwnerLoad => async (deps, caller, taskId) => {
  const task = await readTask(deps, taskId);
  if (!companyAdmin(ctx.standing) || caller.scriptToken !== undefined || caller.principal.companyId !== deps.companyId || task === undefined || task.companyId !== deps.companyId || !atProjectSourceStop(task)) throw askAdminRefusal();
  return { task, acting: { actorId: await retryActorOf(deps, task) } };
};

/** The audit record of a company owner's or admin's restart of a step that is not theirs (the actor is the person who pressed), written before the step is started; a refused write starts nothing. */
export async function recordSourceStopRestart(ctx: PressContext): Promise<void> {
  if (!companyAdmin(ctx.standing)) throw askAdminRefusal();
  const by = ctx.caller.principal.personId;
  await ctx.deps.audit.record({
    eventId: `company.source_stop_continued:${ctx.task.companyId}:restart:${ctx.requestId}`, companyId: ctx.task.companyId, at: new Date(ctx.deps.now?.() ?? Date.now()).toISOString(),
    actor: { type: "person", id: by }, action: "company.source_stop_continued", subject: { type: "task", id: ctx.task.taskId },
    details: { requestId: ctx.requestId, outcome: "step_restarted", project: ctx.task.project, basis: ctx.caller.companyRole === "owner" ? "company-owner" : "company-admin" },
  });
}
