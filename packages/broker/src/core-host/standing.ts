// The hosted setup routes' shared standing and audit pieces (moved out of setup-run-routes.ts by SETUP-AGENT-REMOVAL): who may manage a project's Get ready run, the wiring a hosted route is given,
// and the audit record of one act. Used by the Get ready routes (environment-session-routes.ts, environment-scan-routes.ts) and by the other hosted routes that read a project's standing.
import type { CodeAuditAction } from "@preplabsai/rovara-code-api";
import { agentXError, type AuditEvent, type AuditSink, type OrgId, type OrgRole } from "@agentx/contracts";
import type { BrokerRequest } from "../handler.js";
import type { TaskFlowDeps, TaskStartCaller } from "../core/task-flow/deps.js";
import type { EvalDiscoveryConfirmDeps } from "../core/eval-plan/eval-discovery.js";
import type { EvalWrapperDeps } from "../core/setup-agent/eval-wrapper.js";
import type { SetupAgentDeps } from "../core/environment/run-state.js";
import type { HostedSetupApproval } from "./setup-approval.js";
import { standingMay } from "./setup-run-standing.js";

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
  /** The code host's file read at a commit, for re-reading a proposal's citations. Absent: every item is `unchecked`. */
  readFile?: SetupAgentDeps["readFile"];
  /** L4-D: the hosted approval of a setup candidate (setup-approval.ts). Absent: confirm, discard and decide are not served. */
  approval?: HostedSetupApproval | undefined;
  /**
   * L4-EVC: the eval card (DEC 254zzz20). The company's monthly eval cap (the bound `eval-reservation` adapter's source; absent: no eval can be confirmed here) and the code host's file read for the
   * broker's own hashing of the confirmed files. Served only together with `approval` (whose gate decides the eval spend item and whose members read the live roles).
   */
  eval?: { monthlyCap?: EvalDiscoveryConfirmDeps["monthlyCap"];
    /** L4-T3: whether the project's own AI provider is connected (the bound adapter's answer). Absent: the card says neither, as before. */
    providerConnected?: (scope: { company: string; project: string }) => Promise<boolean | undefined>; readFile?: EvalDiscoveryConfirmDeps["readFile"];
    /** L4-EVW4: the project's repositories as code host targets (`createEvalWrapperTargets`), for the wrapper file's detection on the default branch and the pull request a person asks for. Absent: nothing is read from or written to a host. */
    wrapperTargets?: EvalWrapperDeps["targets"];
    /** D5: true only where a health runner reads the person's yes (`readEvalHealthRequest`). Absent: the card shows no health button and `eval-health` is not served. The hosted engine wires it (core-engine-root.ts). */
    healthRuns?: boolean;
    /** L4-E12: whether this install's test services are off right now (the hosted broker's `!testServicesEnabled(env)`), for the free dry run's words. Absent: read as on. */
    testServicesOff?: () => boolean;
    /** L4-EVH: starts the health run for the project's waiting yes (the broker claims it and hands it to a worker). Best effort; never throws, and the person's answer does not wait on the worker. Absent: nothing starts here (the card shows no button). */
    healthRun?: (project: string) => Promise<unknown> } | undefined;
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
export function auditEvent(input: HostedSetupRunInput, action: CodeAuditAction, eventId: string, project: string, basis: SetupRunBasis, details: Record<string, string | boolean>): AuditEvent {
  return {
    eventId, companyId: input.companyId, at: new Date(input.now()).toISOString(), actor: { type: "person", id: input.principal.personId }, action,
    subject: { type: "project", id: project }, details: { project, basis, ...details },
  };
}
