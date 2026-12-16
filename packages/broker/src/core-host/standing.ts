// The hosted setup routes' shared standing and audit pieces (moved out of setup-run-routes.ts by SETUP-AGENT-REMOVAL): who may manage a project's Get ready run, the wiring a hosted route is given,
// and the audit record of one act. Used by the Get ready routes (environment-session-routes.ts, environment-scan-routes.ts) and by the other hosted routes that read a project's standing.
import type { CodeAuditAction } from "@preplabsai/rovara-code-api";
import { agentXError, type AuditEvent, type AuditSink, type OrgId, type OrgRole } from "@agentx/contracts";
import type { BrokerRequest } from "../handler.js";
import type { TaskFlowDeps, TaskStartCaller } from "../core/task-flow/deps.js";
import { standingMay } from "./setup-run-standing.js";
import type { HostedHostApproval } from "./host-approval.js";

export const SETUP_RUN_PROJECT_NOT_FOUND = "project not found";
export const SETUP_RUN_NOT_ALLOWED = "Only company owners and admins, or this project's admins, can run the project's setup.";
export const SETUP_RUN_UNREADABLE = "The project's setup could not be read just now. Try again.";


/** Why a person may manage a project's setup run, as the audit record names it. */
export type SetupRunBasis = "company-owner" | "company-admin" | "project-admin";
/**
 * A person's standing on one project of their company, read live: `manage` (with its basis), `view`, or `none`. A `manage` standing made by the wiring carries the live facts it was made from, the person's company
 * role and project grant (`companyRole`, `grant`): the consumers ask the capability table from those (`standingMay`), and the basis word is the audit word only. A standing without them (a hand-built one) is read through its basis.
 */
export type SetupRunStanding = { access: "manage"; basis: SetupRunBasis; companyRole?: OrgRole; grant?: "developer" | "administrator" | undefined } | { access: "view" | "none" };

/** What the deployment wires for the hosted setup run (aws/core-engine-root.ts). */
export interface HostedSetupRunWiring {
  /**
   * The person's standing on the project in THIS company, read live (membership and the project grant; PR 16's `lifecycleAccess`). A person who is not a live member of the company
   * is `none`. Throws when it cannot be read (the route then refuses in fixed words; a start refuses).
   */
  standing(personId: string, companyId: OrgId, project: string): Promise<SetupRunStanding>;
  /** Whether the install's model gateway is configured (it meters and prices a run). False: a start is refused. */
  modelAccessConfigured(): boolean;
  /** NETWORK-B: the hosted approval of an address a Get ready run asked for (host-approval.ts). Absent: the address routes answer the journal without a decision and host-decide is not served. */
  hostApproval?: HostedHostApproval | undefined;
  /** A person's display name, for "stopped by". Absent or unknown: "Unknown". */
  displayName?: ((personId: string) => Promise<string | undefined>) | undefined;
}

export interface HostedSetupRunInput {
  request: BrokerRequest;
  /** The request's path without its query. */
  path: string;
  principal: TaskStartCaller["principal"];
  client?: string | undefined;
  /** Set only by the broker's sign-in for the Rovara website's own client (DEC 254zzz91): a change that raises a setup limit needs it. */
  webApp?: boolean | undefined;
  companyId: OrgId;
  flow: TaskFlowDeps;
  wiring: HostedSetupRunWiring;
  /** The audit sink for this request (the dev routes' `auditFor`, else the runtime's). */
  audit: AuditSink;
  now: () => number;
}

export async function standingOf(input: HostedSetupRunInput, project: string): Promise<SetupRunStanding> {
  let standing: SetupRunStanding;
  try { standing = await input.wiring.standing(input.principal.personId, input.companyId, project); } catch { throw agentXError("RUNTIME_UNAVAILABLE", SETUP_RUN_UNREADABLE); }
  // Anything but the three answers is no answer: read as none (never as manage).
  if (standingMay(standing, "project.manage")) return standing;
  if (standing?.access === "view") return { access: "view" };
  return { access: "none" };
}

/** The audit record of one act, naming the person and why they were allowed. */
export function auditEvent(input: Pick<HostedSetupRunInput, "companyId" | "now" | "principal">, action: CodeAuditAction, eventId: string, project: string, basis: SetupRunBasis, details: Record<string, string | boolean>): AuditEvent {
  return {
    eventId, companyId: input.companyId, at: new Date(input.now()).toISOString(), actor: { type: "person", id: input.principal.personId }, action,
    subject: { type: "project", id: project }, details: { project, basis, ...details },
  };
}
