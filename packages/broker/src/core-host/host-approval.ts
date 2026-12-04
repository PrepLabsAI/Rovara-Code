// NETWORK-B / L4-SF (d): the hosted approval of an address a Get ready run asked for (Allow or refuse). Who decides is the host-ask subject's live rule: a company owner or admin, or the project's own
// administrator (`addressesChangeAllows`, the row `project.addresses.change`), read from the person's LIVE membership and project grant inside the decision. The proof is the hosted approvers point's one
// method, a proof of this one act (hosted-approvers.ts `issueSetupHostApprovalProof`), bound to the company, the person, the request id, the ask's revision and digest, the answer and the card
// `setup_host:<subjectId>`. (Moved out of the deleted setup-approval.ts by SETUP-AGENT-REMOVAL; the rule and the words are unchanged.)
import { type Approvers, type AuditSink, type DocumentStore, type IdentityProvider, type OrgId, type OrgRole } from "@agentx/contracts";
import { createDecisionGate, type Credential, type DecisionGate } from "../core/decisions/approval-gate.js";
import { createSetupHostSubject } from "../core/environment/host-ask.js";
import { addressesChangeAllows, type SetupApproverStanding } from "../core/environment/host-approver.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { issueSetupHostApprovalProof, type SetupHostApprovalProofInput } from "./hosted-approvers.js";

// Cloud passes this sentence on only when it exact-matches its own list (setup-checklist-routes.ts `SETUP_HOST_CODE_WORDS`); until Cloud lists this wording, Cloud says its generic refusal for it. Change the two together.
export const SETUP_HOST_NEEDS_ADMIN = "An address for a setup run changes what the project's code can reach, so only a company owner or admin, or the project's administrator, can allow or refuse it.";

/** The card a website ask is decided on, at the digest the person saw (the host and when it was asked): the hosted approvers point checks the proof was issued for it. */
export const setupHostCardOf = (subjectId: string, artifactDigest: string): { cardId: string; contentVersion: string } => ({ cardId: `setup_host:${subjectId}`, contentVersion: artifactDigest });

/** What the host-decide route needs to decide an address ask. */
export interface HostedHostApproval {
  /** The approval gate over the company's approvers point, with the host-ask subject. */
  gate: DecisionGate;
  /** The approvers point's proof of one act on an address ask (bound to the ask's id, digest, answer and card). Throws when it cannot be issued (the route refuses). */
  issueHost: (act: SetupHostApprovalProofInput) => Credential | Promise<Credential>;
  /** The person's live standing in THIS company on the project. Undefined: not a live member here. Throws when it cannot be read (the route refuses). */
  standing: (personId: string, project: string) => Promise<SetupApproverStanding | undefined>;
}

/** The company's own records of its people, as the deployment reads them (aws/core-engine-root.ts `DeployedPeople`). */
export interface HostApprovalPeople {
  membershipOf: (personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined>;
  projectGrantRole: (personId: string, project: string) => Promise<"developer" | "administrator" | undefined>;
}

/** The person's live standing in `companyId`, from membership and the project grant. A membership of another company, or a role it does not know, is none. */
export function setupApproverStandingFrom(people: HostApprovalPeople, companyId: OrgId): HostedHostApproval["standing"] {
  return async (personId, project) => {
    const membership = await people.membershipOf(personId);
    if (membership === undefined || membership === null || membership.companyId !== companyId) return undefined;
    if (membership.role !== "owner" && membership.role !== "admin" && membership.role !== "member") return undefined;
    const grant = await people.projectGrantRole(personId, project);
    return { companyRole: membership.role, ...(grant === "administrator" || grant === "developer" ? { projectGrant: grant } : {}) };
  };
}

export interface HostedHostApprovalOptions {
  /** The company's flow (its store, clock and company). */
  flow: Pick<TaskFlowDeps, "store" | "now" | "companyId">;
  store: DocumentStore;
  /** The registry's approvers point (the hosted proof point, behind the policy hook's stricter-only wrapper when sealed so). */
  approvers: Approvers;
  audit: AuditSink;
  identity?: Pick<IdentityProvider, "capabilities">;
  people: HostApprovalPeople;
  /** The install's approval proof key (`approvalProofKeyOf`). */
  proofKey: Buffer;
  now: () => Date;
}

/** The hosted address approval for one company (see the file comment). */
export function createHostedHostApproval(options: HostedHostApprovalOptions): HostedHostApproval {
  const companyId = options.flow.companyId;
  const standing = setupApproverStandingFrom(options.people, companyId);
  // L4-SF (d), NETWORK-B: an address ask is high risk always, so a company owner or admin, or the project's own administrator, decides it (either answer), on their live standing read inside the decision. The ask's own
  // checks (no private, paste or tunnel names; the refusal list read again on approval) are the host-ask subject's, unchanged.
  const hostSubject = createSetupHostSubject({
    store: options.store, audit: options.audit,
    approval: { mayDecide: async (approver, input) => approver.companyId === companyId && addressesChangeAllows(await standing(approver.personId, input.project)), refusal: SETUP_HOST_NEEDS_ADMIN },
  });
  const gate = createDecisionGate({
    store: options.store, approvers: options.approvers, audit: options.audit, subjects: [hostSubject], now: options.now,
    ...(options.identity === undefined ? {} : { identity: options.identity }),
  });
  return { gate, standing, issueHost: (act) => issueSetupHostApprovalProof(options.proofKey, act, options.now().getTime()) };
}
