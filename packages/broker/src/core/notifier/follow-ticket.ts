// ONE-PLAN 1211: the ticket a task started from, as a place that follows the task (the Linear sink's comment mode). A task follows a ticket only when ALL of these hold (every other answer is "no ticket", and the task stands without it):
//   - intake itself started THIS task from the ticket (`originTicketOf`), the company's scope covers the task's own company, and the tracker is registered and can write;
//   - the project writes something: comments, or a status move (a project that turned both off is not written to);
//   - the level is the project's choice narrowed to what the tracker and the task allow (`effectiveLevel`, fail closed), and above `status_only` the ticket must name THIS task (the strict rule).
// A task that also has a Linear agent session is told by the session's activities: the ticket then gets only its status moves (`quiet`), so one change is one update, never a session activity and a ticket comment saying the same thing.
import { ticketUpdateLevelOf, type OrgId } from "@agentx/contracts";
import { effectiveLevel } from "../ticket-updates/level.js";
import { originTicketOf, type TicketUpdatesDependencies } from "../ticket-updates/origin.js";
import { scopeCoversCompany } from "../ticket-updates/claims.js";
import { readTicketUpdates } from "../ticket-updates/settings.js";
import type { Binding } from "./notifier.js";
import type { RenderContext } from "./render.js";

/** The binding of a task's ticket, or undefined when the task has none that Rovara writes to. */
export async function ticketBindingOf(
  deps: TicketUpdatesDependencies, input: { orgId: OrgId; taskId: string; project: string; sessionId: string; quiet: boolean; ctx: RenderContext },
): Promise<Extract<Binding, { kind: "ticket" }> | undefined> {
  const { orgId, taskId, project, sessionId } = input;
  if (!scopeCoversCompany(deps.scope, orgId)) return undefined;
  const origin = await originTicketOf(deps, { orgId, project, taskId, sessionId });
  if (origin === undefined) return undefined;
  const { settings, at } = await readTicketUpdates(deps, orgId, project);
  if (!settings.comments && !settings.changeStatus) return undefined;
  const tracker = deps.trackerFor(origin.tracker);
  if (tracker === undefined || (tracker.comment === undefined && tracker.setStatusByName === undefined)) return undefined;
  let level = settings.comments ? await effectiveLevel(deps, { tracker, orgId, taskId, level: ticketUpdateLevelOf(settings) }) : "status_only";
  const strict = level === "status_only" ? undefined : await originTicketOf(deps, { orgId, project, taskId, sessionId }, { strict: true });
  if (strict === undefined) level = "status_only";
  const ticket = level !== "status_only" && strict !== undefined ? strict : origin;
  const ticketFacts = { level, comments: settings.comments && tracker.comment !== undefined, changeStatus: settings.changeStatus && tracker.setStatusByName !== undefined, statuses: settings.statuses, quiet: input.quiet, ...(at === undefined ? {} : { since: at }) };
  return { kind: "ticket", ref: `${ticket.tracker}/${ticket.id}`, ticket, tracker, orgId, project, ctx: { ...input.ctx, ticket: { ...ticketFacts, title: "", entries: [] } } };
}
