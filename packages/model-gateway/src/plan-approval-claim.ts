// PLAN-APPROVAL-CLAIM: the approval behind a plan-keyed eval hold (AI behaviour checks, PROMPT-CHECKS-DESIGN-1213). A hold whose grant names a PLAN (`selection` "plan:<digest>") is not paid for by the project's stored eval spend
// approval (Cloud's table holds that one only). The approved plan and its approver live in the broker, so the broker tells the gateway, with a SIGNED, SHORT-LIVED claim it gives the worker for one task's checks step; the worker
// sends it with the hold (`claim`), and this module checks it. The trust is the one every broker-to-gateway call already uses: a token signed with the install's TASK key, verified against the install's pinned issuer and key ids
// (`createSignedTokenVerifier`), so no new key exists. A claim is a token of its own kind (header typ below, audience below), so a task token or any service token never opens it and it opens nothing else.
//
//   header  exactly { alg: "RS256", typ: "rovara-plan-approval+jwt", kid: <the task key's id> }
//   claims  exactly iss, aud "rovara-model-gateway-plan-approval", jti, iat, nbf = iat - 30, exp, cid (the company), pid (the project), tid (the task), dig (the approved plan's digest), calls, cost (the cap: whole calls and micro-dollars)
//
// The hold is granted only when (all checked HERE, in `verifiedPlanApproval`, against the hold's own token and grant, never against anything the claim says about itself):
//   - the signature, the install and the clock window verify (the verifier), and the claim has NOT expired (no slack: the verifier's 30 seconds of skew are for a token not yet valid, never for an expired one);
//   - the claim's install, company, project and task are the hold token's, and its digest is the grant's `inputsDigest` and the one the grant's `selection` names;
//   - the cap the claim carries is never above a task's prompt-check cap (PLAN_CLAIM_MAX_CALLS / PLAN_CLAIM_MAX_COST_MICROS, checked here, not only by the broker that signed it);
//   - the cap the claim carries is at least the grant (the hold's `grant.maxCalls`/`maxCostMicros` must EQUAL the approved spend, `ProductEvalStages.#hold`), so a hold is never larger than the claim's cap;
// and the stage then lives no longer than the claim (`EvalApproval.expiresAt`). Every other answer is "no approval": the hold is refused with the one fixed refusal (nothing says why).
import { COMPANY, PROJECT, record, whole } from "./model-gateway-token.js";
import { PLAN_SELECTION_PREFIX, type EvalApproval, type EvalApprovalWant } from "./product-eval.js";
import { createJwksReader, StaticInstallRegistry } from "./installs.js";
import { createSignedTokenVerifier, type SignedTokenKind } from "./token.js";

export const PLAN_APPROVAL_TOKEN_TYPE = "rovara-plan-approval+jwt";
export const PLAN_APPROVAL_AUDIENCE = "rovara-model-gateway-plan-approval";
/** The longest a claim may live: the broker issues one for the checks step it dispatches (about its time cap); the stage's own limit is the earlier of this and the claim's expiry. */
export const PLAN_APPROVAL_MAX_SECONDS = 2 * 60 * 60;
/** The most a claim may ever carry, whatever the broker signed: a task's AI behaviour checks cap (`PROMPT_CHECK_LIMITS.appCalls`/`appCostMicros` in @agentx/contracts; this package imports none, a test keeps them equal). Review 2134. */
export const PLAN_CLAIM_MAX_CALLS = 400;
export const PLAN_CLAIM_MAX_COST_MICROS = 4_000_000;
export const PLAN_CLAIM_NAMES = ["iss", "aud", "jti", "iat", "nbf", "exp", "cid", "pid", "tid", "dig", "calls", "cost"] as const;
/** The approver a plan claim stands for in the hold's approval record: the broker's own signature, not a person (the person's role was checked by the broker when the plan was approved). Never a stored approval's approver. */
export const PLAN_APPROVER_PROVIDER = "rovara-plan-approval";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DIGEST = /^[a-f0-9]{64}$/u;

export interface PlanApprovalClaims { iss: string; aud: typeof PLAN_APPROVAL_AUDIENCE; jti: string; iat: number; nbf: number; exp: number; cid: string; pid: string; tid: string; dig: string; calls: number; cost: number }

/** The claim's members, exactly: a missing, an extra or a wrongly shaped member is no claim. */
export function parsePlanApprovalClaims(value: unknown): PlanApprovalClaims | undefined {
  const c = record(value);
  if (c === undefined || Object.keys(c).length !== PLAN_CLAIM_NAMES.length || !PLAN_CLAIM_NAMES.every((name) => Object.hasOwn(c, name))) return undefined;
  if (typeof c.iss !== "string" || c.iss.length === 0 || c.iss.length > 2048 || c.aud !== PLAN_APPROVAL_AUDIENCE) return undefined;
  if (typeof c.jti !== "string" || !UUID.test(c.jti) || !whole(c.iat) || !whole(c.nbf) || !whole(c.exp)) return undefined;
  if (typeof c.cid !== "string" || !COMPANY.test(c.cid) || typeof c.pid !== "string" || !PROJECT.test(c.pid)) return undefined;
  if (typeof c.tid !== "string" || c.tid.length === 0 || c.tid.length > 256 || typeof c.dig !== "string" || !DIGEST.test(c.dig)) return undefined;
  if (!whole(c.calls) || c.calls < 1 || c.calls > PLAN_CLAIM_MAX_CALLS || !whole(c.cost) || c.cost < 1 || c.cost > PLAN_CLAIM_MAX_COST_MICROS) return undefined;
  return c as unknown as PlanApprovalClaims;
}
/** createSignedTokenVerifier(..., PLAN_APPROVAL_TOKEN_KIND): pinned issuer and task key ids, RS256, at most PLAN_APPROVAL_MAX_SECONDS of life. */
export const PLAN_APPROVAL_TOKEN_KIND: SignedTokenKind<PlanApprovalClaims> = { typ: PLAN_APPROVAL_TOKEN_TYPE, parse: parsePlanApprovalClaims, maxSeconds: PLAN_APPROVAL_MAX_SECONDS };

/** Verifies a claim token (the kind above, over this gateway's one install). */
export type PlanApprovalVerifier = (token: unknown) => Promise<PlanApprovalClaims | undefined>;

/**
 * The approval a verified claim stands for, or undefined. `iss`, `cid` and `project` are the hold token's own; `want` is what the hold asked about (its task and the grant's selection and digest).
 */
export async function verifiedPlanApproval(verify: PlanApprovalVerifier, iss: string, cid: string, project: string, want: EvalApprovalWant, now: number): Promise<EvalApproval | undefined> {
  if (want.claim === undefined) return undefined;
  const claims = await verify(want.claim);
  if (claims === undefined) return undefined;
  // Not a moment past its expiry (the verifier allows clock skew; a claim is never taken after its own end).
  if (!(claims.exp * 1000 > now) || claims.nbf * 1000 - 30_000 > now) return undefined;
  if (claims.iss !== iss || claims.cid !== cid || claims.pid !== project || claims.tid !== want.taskId) return undefined;
  if (claims.dig !== want.inputsDigest || want.selection !== `${PLAN_SELECTION_PREFIX}${claims.dig}`) return undefined;
  return {
    selection: want.selection, inputsDigest: claims.dig, maxCalls: claims.calls, maxCostMicros: claims.cost, expiresAt: claims.exp * 1000,
    approver: { personId: `task:${claims.tid}`, provider: PLAN_APPROVER_PROVIDER },
  };
}

/** The verifier over this gateway's one install (the install's task key, pinned like every service token). */
export function createPlanApprovalVerifier(install: ConstructorParameters<typeof StaticInstallRegistry>[0][number], fetchFn: typeof fetch | undefined, now: () => number): PlanApprovalVerifier {
  return createSignedTokenVerifier({ registry: new StaticInstallRegistry([install]), readJwks: createJwksReader(fetchFn ?? fetch), now }, PLAN_APPROVAL_TOKEN_KIND);
}
