// SOURCE-PIN (Code side): the company's "Use AI from" choice, signed into what Code sends the model gateway so the gateway never serves a call from a source the company did not choose.
//
// WHAT IS SIGNED  `srcs` on the task token (every agent call, the reviewers' grants and the tier reviews) and on the two service calls that pick a source (the offered list and the rate quote the run price comes from), as the
//                 sources the choice allows, derived by the ONE derivation the hosted resolver, the Preview and the Save read (`allowedAgentSources`, over `effectiveModelRules`). The claim is signed with the install's task key like
//                 the rest of the token, so the caller of the gateway cannot widen it.
// LEGACY          A company with no saved setup (its old rules keep their own lines), or whose choice is "everything connected", gets no claim: the gateway picks from its own saved order, as it always did.
// UNREADABLE      A policy row that cannot be read is no answer, never "no pin": the token or call is refused.
// ROLLOUT         Task-token claims are strict, so a gateway that does not know `srcs` refuses a token that carries it. The claim is therefore signed only where EVERY gateway task says on `/healthz` that it reads it
//                 (`sourcePin: true`, gateway-capabilities.ts). Until then a pinned company's calls go out unpinned (the gateway behaves as before): that is the rollout gap, closed by deploying the gateway first, then Code.
import { allowedAgentSources, OrgIdSchema, type DocumentStore } from "@agentx/contracts";
import { readModelSelectionPolicy } from "../core/model-selection/policy-store.js";
import type { SourcePinReader } from "../core/model-gateway/token.js";

export interface HostedSourcePinOptions {
  /** The store holding the company's policy row (read per call, so a change of "Use AI from" applies to the very next token). */
  store: () => Promise<Pick<DocumentStore, "get">>;
  /** Whether every gateway task reads the claim (gateway-capabilities.ts). */
  supported: () => Promise<boolean>;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

/** The allowed sources of one company, or undefined for the legacy behaviour. Throws when the policy cannot be read (the caller refuses the call). */
export function hostedSourcePin(options: HostedSourcePinOptions): SourcePinReader {
  return async (companyId) => {
    const org = OrgIdSchema.safeParse(companyId);
    if (!org.success) throw new Error("source pin: not a company");
    const policy = await readModelSelectionPolicy(await options.store(), org.data);
    const pin = allowedAgentSources(policy.rules, policy.setup);
    if (pin === undefined) return undefined;
    if (!(await options.supported().catch(() => false))) {
      // The rollout gap, said once per read: a pinned company's call goes out as before until every gateway task understands the claim.
      options.log?.({ event: "source_pin_not_signed", companyId: org.data, reason: "gateway_not_ready" });
      return undefined;
    }
    return pin;
  };
}
