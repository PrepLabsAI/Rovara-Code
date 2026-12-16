// The one-minute pass that starts Get ready for projects a create made (Batch C, lane C5; the rows and the rules are core/environment/pending-start.ts). Each start is the ordinary Get ready start route
// (`routeHostedEnvironmentSession`), made as the person who created the project with their company role read now, so the person's standing on the project, the admission, the open-workspace limits (a start at the limit
// queues in the person's line) and the audit row apply exactly as for a press of the button. A person who is no longer a member of the company starts nothing.
import type { AuditSink, OrgId } from "@agentx/contracts";
import type { BrokerRequest } from "../handler.js";
import type { TaskFlowDeps, TaskStartCaller } from "../core/task-flow/deps.js";
import { pendingAnswerOf, runPendingStarts, type PendingStartAnswer } from "../core/environment/pending-start.js";
import type { CoreService } from "./core-runtime.js";
import { routeHostedEnvironmentSession, type HostedSessionWiring } from "./environment-session-routes.js";
import type { HostedSetupRunWiring } from "./standing.js";

export interface GetReadyStartsInput {
  companyId: OrgId;
  flow: TaskFlowDeps;
  wiring: HostedSetupRunWiring;
  session: HostedSessionWiring;
  audit: AuditSink;
  now: () => number;
  /** The person as the core knows them in this company now (live membership), or undefined when they are not a member. */
  principalOf(personId: string): Promise<TaskStartCaller["principal"] | undefined>;
  log: (entry: Record<string, unknown>) => void;
}

export function createGetReadyStarts(input: GetReadyStartsInput): CoreService {
  return {
    async pass({ budgetMs }) {
      const report = await runPendingStarts({
        store: input.flow.store, orgId: input.companyId, now: input.now, budgetMs, log: input.log,
        async start(row): Promise<PendingStartAnswer> {
          let principal: TaskStartCaller["principal"] | undefined;
          try { principal = await input.principalOf(row.personId); } catch { return { kind: "retry", reason: "membership_unreadable" }; }
          if (principal === undefined || principal.companyId !== input.companyId) return { kind: "gone", reason: "not_a_member" };
          const path = `/v1/dev/projects/${encodeURIComponent(row.project)}/environment/session`;
          const request: BrokerRequest = { method: "POST", path, headers: {}, body: JSON.stringify({ requestId: row.requestId }), requestId: row.requestId };
          return pendingAnswerOf(await routeHostedEnvironmentSession({ request, path, principal, client: "app", companyId: input.companyId, flow: input.flow, wiring: input.wiring, session: input.session, audit: input.audit, now: input.now, log: input.log }));
        },
      });
      return { ...report };
    },
  };
}
