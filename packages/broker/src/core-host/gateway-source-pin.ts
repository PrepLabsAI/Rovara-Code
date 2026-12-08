// SOURCE-PIN (Code side): the company's "Use AI from" choice, signed into what Code sends the model gateway so the gateway never serves a call from a source the company did not choose.
//
// WHAT IS SIGNED  `srcs` on the task token (every agent call, the reviewers' grants and the tier reviews) and on the two service calls that pick a source (the offered list and the rate quote the run price comes from), as the
//                 sources the choice allows, derived by the ONE derivation the hosted resolver, the Preview and the Save read (`allowedAgentSources`, over `effectiveModelRules`). The claim is signed with the install's task key like
//                 the rest of the token, so the caller of the gateway cannot widen it.
// LEGACY          A company with no saved setup (its old rules keep their own lines), or whose choice is "everything connected", gets no claim: the gateway picks from its own saved order, as it always did.
// UNREADABLE      A policy row that cannot be read is no answer, never "no pin": the token or call is refused.
// FAIL CLOSED     A pinned company's token or call is never sent without its claim. Before this process has seen the gateway say yes (every task reads the claim), it is REFUSED with a clear reason (a fresh process
//                 whose first probe met one slow health answer, or a gateway older than the claim). Once a yes has been seen, a later no or timeout never unpins it either: the last yes is kept for a bounded time
//                 (SOURCE_PIN_YES_KEPT_MS, covering a health flap or a rolling deploy; the claim is still signed, and a gateway task that truly could not read it refuses the token, which is also closed), and after that the
//                 token or call is REFUSED. Companies with no pin are never affected.
// ROLLOUT         Task-token claims are strict, so a gateway that does not know `srcs` refuses a token that carries it. The claim is therefore signed only where EVERY gateway task says on `/healthz` that it reads it
//                 (`sourcePin: true`, gateway-capabilities.ts); a pinned company's work waits for that (owner rule: the setting is enforced, never sent unpinned). Deploy the gateway first, then Code.
import { allowedAgentSources, OrgIdSchema, type DocumentStore } from "@agentx/contracts";
import { readModelSelectionPolicy } from "../core/model-selection/policy-store.js";
import type { SourcePinReader } from "../core/model-gateway/token.js";
import { gatewaySourcePinProbeFromEnvironment } from "./gateway-capabilities.js";

export interface HostedSourcePinOptions {
  /** The store holding the company's policy row (read per call, so a change of "Use AI from" applies to the very next token). */
  store: () => Promise<Pick<DocumentStore, "get">>;
  /** Whether every gateway task reads the claim (gateway-capabilities.ts). */
  supported: () => Promise<boolean>;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  now?: (() => number) | undefined;
}

/** How long the last yes of the gateway probe still holds a pinned company's claim once the probe says no or does not answer (one probe answer is a minute; this is a deploy's worth of flapping). Then the call is refused. */
export const SOURCE_PIN_YES_KEPT_MS = 15 * 60_000;
/** The refusal of a pinned company's token or call before this process has ever seen the gateway confirm that it reads the pin (never sent unpinned). */
export const SOURCE_PIN_NOT_CONFIRMED = "source pin: the model gateway has not yet confirmed that it enforces this company's AI sources, so the call is refused rather than sent without them";
/** The refusal of a pinned company's token or call after the gateway has stopped confirming that it reads the pin for longer than that (never sent unpinned). */
export const SOURCE_PIN_UNCONFIRMED = "source pin: the model gateway has stopped confirming that it enforces this company's AI sources, so the call is refused rather than sent without them";

/** The allowed sources of one company, or undefined for the legacy behaviour (no pin). Throws when the policy cannot be read, or when the company is pinned and the gateway is not confirmed to read the claim (the caller refuses the call). */
export function hostedSourcePin(options: HostedSourcePinOptions): SourcePinReader {
  const now = options.now ?? Date.now;
  /** When this process last saw the gateway say yes (every task reads the claim). Undefined: never. */
  let lastYes: number | undefined;
  return async (companyId) => {
    const org = OrgIdSchema.safeParse(companyId);
    if (!org.success) throw new Error("source pin: not a company");
    const policy = await readModelSelectionPolicy(await options.store(), org.data);
    const pin = allowedAgentSources(policy.rules, policy.setup);
    if (pin === undefined) return undefined;
    if (await options.supported().catch(() => false)) { lastYes = now(); return pin; }
    if (lastYes === undefined) {
      // No yes seen yet in this process (a fresh process whose probe met a slow answer, or a gateway older than the claim): refused, never sent unpinned. The probe remembers a no for ten seconds only.
      options.log?.({ event: "source_pin_refused", companyId: org.data, reason: "gateway_not_confirmed" });
      throw new Error(SOURCE_PIN_NOT_CONFIRMED);
    }
    // A yes was seen, so the gateway can carry the claim: a flap or a slow answer never unpins a company. Kept for a bounded time, then refused.
    if (now() - lastYes <= SOURCE_PIN_YES_KEPT_MS) {
      options.log?.({ event: "source_pin_gateway_unconfirmed", companyId: org.data, reason: "last_yes_kept" });
      return pin;
    }
    options.log?.({ event: "source_pin_refused", companyId: org.data, reason: "gateway_unconfirmed" });
    throw new Error(SOURCE_PIN_UNCONFIRMED);
  };
}

/**
 * The install's task-token signer and issuer with the pin reader attached, so everything built from them (task tokens, the answers and Slack chat tokens, learning, the offered lists, the rate quotes, the model test)
 * signs the company's allowed sources. Without a reader (no gateway configured) the tokens are returned as they are. Every Code-side reader of the gateway takes its tokens through this, never from `taskTokensFromEnvironment` alone.
 */
export function withSourcePin<T extends { signer: unknown; issuer: string }>(tokens: () => T | undefined, sourcePin: SourcePinReader | undefined): () => (T & { sourcePin?: SourcePinReader | undefined }) | undefined;
export function withSourcePin<T extends { signer: unknown; issuer: string }>(tokens: (() => T | undefined) | undefined, sourcePin: SourcePinReader | undefined): (() => (T & { sourcePin?: SourcePinReader | undefined }) | undefined) | undefined;
export function withSourcePin<T extends { signer: unknown; issuer: string }>(tokens: (() => T | undefined) | undefined, sourcePin: SourcePinReader | undefined): (() => (T & { sourcePin?: SourcePinReader | undefined }) | undefined) | undefined {
  if (tokens === undefined) return undefined;
  return () => { const base = tokens(); return base === undefined || sourcePin === undefined ? base : { ...base, sourcePin }; };
}

/** The pin reader of an install: over its own gateway's capability probe (none where no gateway is configured: nothing to pin) and the policy store it is given. */
export function hostedSourcePinFromEnvironment(env: NodeJS.ProcessEnv, options: Omit<HostedSourcePinOptions, "supported">): SourcePinReader | undefined {
  const supported = gatewaySourcePinProbeFromEnvironment(env);
  return supported === undefined ? undefined : hostedSourcePin({ ...options, supported });
}

/** What a reader outside the root says before the root that owns the pin reader is built (never read as "no pin"). */
export const SOURCE_PIN_NOT_READY = "source pin: the AI sources of this company cannot be read yet";
/** A pin reader that asks `root` each time (the root is built on the first request, after the readers that need it are made): refuses until it exists, then answers as the root's reader (undefined where no gateway is configured). */
export function lateSourcePin(root: () => { sourcePin?: SourcePinReader | undefined } | undefined): SourcePinReader {
  return async (companyId) => {
    const built = root();
    if (built === undefined) throw new Error(SOURCE_PIN_NOT_READY);
    return await built.sourcePin?.(companyId);
  };
}
