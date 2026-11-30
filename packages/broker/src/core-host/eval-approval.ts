// L4-EVC: the hosted approval of a project's eval spend item (the only thing left of the old "Use this setup" approval, which is gone with the setup agent). Who decides is the eval subject's live rule
// (eval-spend.ts `roleFor`: a company owner or admin, or the project's maintainer), read from the person's LIVE membership and project grant inside the decision. The proof is the hosted approvers point's one
// method, a proof of this one act (hosted-approvers.ts `issueEvalSpendApprovalProof`), bound to the company, the person, the request id, the revision and digest, the answer and the card `eval_spend:<project>`.
import type { SessionMembers } from "../core/sessions/access.js";
import { agentXError, type AgentXError, type AuditSink, type Approvers, type IdentityProvider, type OrgId, type OrgRole, type DocumentStore } from "@agentx/contracts";
import { createDecisionGate, type Credential, type DecisionGate, type GateResult } from "../core/decisions/approval-gate.js";
import { EVAL_SPEND_KIND, createEvalSpendSubject } from "../core/eval-plan/eval-spend.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { deployedSessionMembers } from "./deployed-decisions.js";
import { issueEvalSpendApprovalProof, type SetupApprovalProofInput } from "./hosted-approvers.js";

/** The card an eval spend item is decided on, at the digest the person saw (L4-EVC; the hosted approvers point checks the proof was issued for it). */
export const evalSpendCardOf = (project: string, artifactDigest: string): { cardId: string; contentVersion: string } => ({ cardId: `eval_spend:${project}`, contentVersion: artifactDigest });

/** What a route needs to decide an eval spend item. */
export interface HostedEvalApproval {
  /** The approval gate over the company's approvers point, with the eval spend subject. */
  gate: DecisionGate;
  /** The approvers point's proof of one act on the project's eval spend item. Throws when it cannot be issued (the route refuses). */
  issueEval: (act: SetupApprovalProofInput) => Credential | Promise<Credential>;
  /** The company's live members as the eval seams read them. */
  evalMembers: SessionMembers;
}

/** The company's own records of its people, as the deployment reads them (aws/core-engine-root.ts `DeployedPeople`). */
export interface EvalApprovalPeople {
  membershipOf: (personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined>;
  projectGrantRole: (personId: string, project: string) => Promise<"developer" | "administrator" | undefined>;
}

export interface HostedEvalApprovalOptions {
  /** The company's flow (its store, clock and company). */
  flow: Pick<TaskFlowDeps, "store" | "now" | "companyId">;
  store: DocumentStore;
  /** The registry's approvers point (the hosted proof point, behind the policy hook's stricter-only wrapper when sealed so). */
  approvers: Approvers;
  audit: AuditSink;
  identity?: Pick<IdentityProvider, "capabilities">;
  people: EvalApprovalPeople;
  /** The install's approval proof key (`approvalProofKeyOf`). */
  proofKey: Buffer;
  now: () => Date;
}

/** The hosted eval spend approval for one company (see the file comment). */
export function createHostedEvalApproval(options: HostedEvalApprovalOptions): HostedEvalApproval {
  const companyId = options.flow.companyId;
  const evalMembers = deployedSessionMembers(companyId, options.people);
  const gate = createDecisionGate({
    store: options.store, approvers: options.approvers, audit: options.audit, subjects: [createEvalSpendSubject({ store: options.store, companyId, members: evalMembers })], now: options.now,
    ...(options.identity === undefined ? {} : { identity: options.identity }),
  });
  return { gate, evalMembers, issueEval: (act) => issueEvalSpendApprovalProof(options.proofKey, act, options.now().getTime()) };
}

/** The words when the approvers point cannot issue a proof for the act. */
export const EVAL_PROOF_UNAVAILABLE = "Your approval could not be proved just now, so nothing was decided. Try again.";

/** A gate's refusal as the route answers it: fixed words (the gate's own), the status by reason. */
function gateRefusal(result: Extract<GateResult, { status: "refused" }>): AgentXError {
  switch (result.reason) {
    case "stale": case "not_waiting": case "not_found": case "link_gone": return agentXError("CHANGE_STALE", result.detail);
    case "expired": return agentXError("REAUTH_REQUIRED", result.detail);
    case "proof_already_used": case "request_id_reused": return agentXError("IDEMPOTENCY_CONFLICT", result.detail);
    case "invalid": case "unsupported": case "invalid_outcome": return agentXError("CONFIG_INVALID", result.detail);
    default: return agentXError("FORBIDDEN", result.detail);
  }
}

/** Approve a project's waiting eval spend item as `principal`: the approvers point's proof for this one act, then the gate (which reads the person's live role again). Throws on any refusal; nothing is approved then. */
export async function approveEvalSpend(
  approval: HostedEvalApproval, companyId: OrgId, project: string,
  act: { requestId: string; revision: number; artifactDigest: string }, principal: { personId: string },
): Promise<void> {
  const card = evalSpendCardOf(project, act.artifactDigest);
  let credential: Credential;
  try {
    credential = await approval.issueEval({ companyId, personId: principal.personId, requestId: act.requestId, kind: EVAL_SPEND_KIND, project, revision: act.revision, artifactDigest: act.artifactDigest, outcome: "approve", card });
  } catch {
    throw agentXError("FORBIDDEN", EVAL_PROOF_UNAVAILABLE);
  }
  const result = await approval.gate.decide({
    companyId, kind: EVAL_SPEND_KIND, subjectId: project, requestId: act.requestId, outcome: "approve", seen: { revision: act.revision, artifactDigest: act.artifactDigest },
    credentials: [{ method: credential.method, token: credential.token }], card,
  });
  if (result.status === "refused") throw gateRefusal(result);
}
