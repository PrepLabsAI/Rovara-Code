// The one-minute job that starts Get ready for projects a create made (Batch C, lane C5; the rows and the rules are core/environment/pending-start.ts). Each start is the ordinary Get ready start route
// (`routeHostedEnvironmentSession`), made as the person who created the project with their company role read now, so the person's standing on the project, the admission, the open-workspace limits (a start at the limit
// queues in the person's line) and the audit row apply exactly as for a press of the button. A person who is no longer a member of the company, or whose sign-in was revoked, starts nothing (the project is recorded as not
// started, with that reason). Every audit event of a start made here carries the mark `system:get-ready-starts`, so the record shows a system pass started it for the person and not the person at a screen.
import type { AuditSink, OrgId } from "@agentx/contracts";
import type { BrokerRequest } from "../handler.js";
import type { TaskFlowDeps, TaskStartCaller } from "../core/task-flow/deps.js";
import { auditViaCaller } from "../core/audit-read/via-caller.js";
import { pendingAnswerOf, runPendingStarts, type NotStartedReason, type PendingStartAnswer } from "../core/environment/pending-start.js";
import type { CoreService } from "./core-runtime.js";
import { routeHostedEnvironmentSession, type HostedSessionWiring } from "./environment-session-routes.js";
import type { HostedSetupRunWiring } from "./standing.js";

/** The audit mark of a start a system pass made for a person. */
export const GET_READY_STARTS_AUDIT_VIA = "system:get-ready-starts";

/** The reasons that mean the person who made the projects is gone from the company (no longer a member, or their sign-in revoked): they cannot be told, so the company's admins are. */
export const MAKER_GONE_REASONS: readonly NotStartedReason[] = ["not_a_member", "revoked"];

/** The admin notice that projects were not started, as the host tells it (the one notifier's `tellAdminNotice`). */
export interface NotStartedNotice { developerIds: readonly string[]; noticeId: string; kind: "get_ready_not_started" }

/**
 * The pass's `tell`: who hears that a person's projects were recorded as not started. Normally the person who made them. When any reason says that person is gone (`MAKER_GONE_REASONS`), their inbox reaches nobody, so the
 * company's live owners and admins are told instead (never the gone person); with no admin reader nobody is told and the project page still says why. One notice per maker (`noticeId` is made from them), so a repeat replaces it.
 */
export function notStartedTeller(input: {
  /** The id notices are addressed by for a person of this company (`developerIdOf`). */
  noticeIdOf(personId: string): string;
  /** The company's live owners and admins, read when a notice is told. A throw is the pass's "untold". */
  admins: (() => Promise<readonly { noticeId: string }[]>) | undefined;
  tell(notice: NotStartedNotice): Promise<unknown>;
}): (personId: string, count: number, reasons: readonly NotStartedReason[]) => Promise<void> {
  return async (personId, _count, reasons) => {
    const maker = input.noticeIdOf(personId);
    const makerGone = reasons.some((reason) => MAKER_GONE_REASONS.includes(reason));
    const developerIds = !makerGone ? [maker] : input.admins === undefined ? [] : (await input.admins()).map((admin) => admin.noticeId).filter((id) => id !== maker);
    await input.tell({ developerIds, noticeId: `grns-${maker.slice(0, 32)}`, kind: "get_ready_not_started" });
  };
}

export interface GetReadyStartsInput {
  companyId: OrgId;
  flow: TaskFlowDeps;
  wiring: HostedSetupRunWiring;
  session: HostedSessionWiring;
  audit: AuditSink;
  now: () => number;
  /** The person as the core knows them in this company now (live membership), or undefined when they are not a member. */
  principalOf(personId: string): Promise<TaskStartCaller["principal"] | undefined>;
  /** Whether the person's sign-in is still in force (it exists and is not revoked), read now. A throw is a failure a retry may fix. */
  signInActive(personId: string): Promise<boolean>;
  /** Tells, once, that projects a person connected were recorded as not started (`notStartedTeller`: the person, or the company's admins when that person is gone). */
  tell?(personId: string, count: number, reasons: readonly NotStartedReason[]): Promise<void>;
  log: (entry: Record<string, unknown>) => void;
}

export function createGetReadyStarts(input: GetReadyStartsInput): CoreService {
  const audit = auditViaCaller(input.audit, GET_READY_STARTS_AUDIT_VIA);
  return {
    async pass({ budgetMs }) {
      const report = await runPendingStarts({
        store: input.flow.store, orgId: input.companyId, now: input.now, budgetMs, log: input.log, ...(input.tell === undefined ? {} : { tell: (personId: string, count: number, reasons: readonly NotStartedReason[]) => input.tell!(personId, count, reasons) }),
        async start(row): Promise<PendingStartAnswer> {
          let principal: TaskStartCaller["principal"] | undefined;
          let active: boolean;
          try { [principal, active] = await Promise.all([input.principalOf(row.personId), input.signInActive(row.personId)]); } catch { return { kind: "retry", reason: "membership_unreadable" }; }
          if (principal === undefined || principal.companyId !== input.companyId) return { kind: "gone", reason: "not_a_member" };
          if (!active) return { kind: "gone", reason: "revoked" };
          const path = `/v1/dev/projects/${encodeURIComponent(row.project)}/environment/session`;
          const request: BrokerRequest = { method: "POST", path, headers: {}, body: JSON.stringify({ requestId: row.requestId }), requestId: row.requestId };
          return pendingAnswerOf(await routeHostedEnvironmentSession({ request, path, principal, client: "app", companyId: input.companyId, flow: input.flow, wiring: input.wiring, session: input.session, audit, now: input.now, log: input.log }));
        },
      });
      return { ...report };
    },
  };
}
