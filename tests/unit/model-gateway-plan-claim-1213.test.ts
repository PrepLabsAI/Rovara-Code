// PLAN-APPROVAL-CLAIM (AI behaviour checks, PROMPT-CHECKS-HOSTED-1213): the approval source behind a plan-keyed eval hold. The broker signs a short-lived claim (company, project, task, plan digest, cap, expiry) with the install's task key; the
// worker sends it with the hold; the gateway verifies it and grants a hold no larger than the claim's cap and no longer than its expiry. The signing here is the BROKER's own (`signPlanApprovalClaim`), the verifying the gateway's own, over
// the real stages, so the two halves cannot drift. Every forgery, an expired claim and every mismatch is the one fixed refusal.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { PROMPT_CHECK_LIMITS, TASK_KEY_PURPOSE } from "@agentx/contracts";
import type { TokenSigner } from "../../packages/broker/src/developer/tokens.js";
import { PLAN_APPROVAL_AUDIENCE as BROKER_AUDIENCE, PLAN_APPROVAL_TOKEN_TYPE as BROKER_TYPE, PLAN_CLAIM_SECONDS, PLAN_SELECTION_PREFIX as BROKER_PREFIX, signPlanApprovalClaim } from "../../packages/broker/src/core-host/prompt-checks-access-http.js";
import { FixedCapsSource } from "../../packages/model-gateway/src/caps.js";
import { storedEvalApprovals, storedEvalBudget } from "../../packages/model-gateway/src/eval-approvals.js";
import { StaticInstallRegistry } from "../../packages/model-gateway/src/installs.js";
import { PLAN_APPROVAL_AUDIENCE, PLAN_APPROVAL_MAX_SECONDS, PLAN_APPROVAL_TOKEN_KIND, PLAN_APPROVAL_TOKEN_TYPE, PLAN_APPROVER_PROVIDER, PLAN_CLAIM_MAX_CALLS, PLAN_CLAIM_MAX_COST_MICROS, verifiedPlanApproval, type PlanApprovalClaims } from "../../packages/model-gateway/src/plan-approval-claim.js";
import { EVAL_HOLD_PATH, PLAN_SELECTION_PREFIX, ProductEvalStages } from "../../packages/model-gateway/src/product-eval.js";
import { createSignedTokenVerifier } from "../../packages/model-gateway/src/token.js";
import { handleGateway, type GatewayDependencies } from "../../packages/model-gateway/src/server.js";
import { claims, jwk, keys, kid, MemorySink, mint, now } from "./model-gateway-fixture.js";
import { cid, pid, productGateway } from "./model-gateway-product-fixture.js";

const DIGEST = "e".repeat(64);
const SELECTION = `${PLAN_SELECTION_PREFIX}${DIGEST}`;
const OTHER_COMPANY = `org_${"b".repeat(20)}`;
const secs = now / 1000;
const clock = { at: now };

/** The broker's signer: the fixture's task key, stamped as the task key (the key the broker signs every gateway call with). */
const brokerSigner = (pair = keys, keyId = kid): TokenSigner => ({
  publicJwk: async () => ({ ...(pair.publicKey.export({ format: "jwk" }) as object), kid: keyId, alg: "RS256", use: "sig", rovara_purpose: TASK_KEY_PURPOSE }) as never,
  sign: async (input) => sign("sha256", input, pair.privateKey),
});
const claimOf = (over: Partial<{ company: string; project: string; taskId: string; digest: string; maxCalls: number; maxCostMicros: number }> = {}, at = now, signer = brokerSigner()) =>
  signPlanApprovalClaim({ issuer: claims.iss, signer, now: () => at }, { company: cid, project: pid, taskId: claims.tid, digest: DIGEST, maxCalls: 400, maxCostMicros: 4_000_000, ...over });
const grant = (over: Record<string, unknown> = {}) => ({ company: cid, project: pid, selection: SELECTION, role: "maintainer", inputsDigest: DIGEST, provider: "customer", connected: true, maxCalls: 400, maxCostMicros: 4_000_000, ...over });
const parts = (token: string) => token.split(".") as [string, string, string];
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString()) as Record<string, unknown>;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A claim whose payload was changed after it was signed (the signature no longer matches). */
const tampered = (token: string, change: Record<string, unknown>) => { const [h, p, s] = parts(token); return `${h}.${encode({ ...decode(p), ...change })}.${s}`; };
/** A claim signed by the install's key but built by hand (any member, any header). */
function forged(payload: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const input = `${encode({ alg: "RS256", typ: PLAN_APPROVAL_TOKEN_TYPE, kid, ...header })}.${encode(payload)}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), keys.privateKey).toString("base64url")}`;
}
const goodPayload = (over: Record<string, unknown> = {}) => ({ iss: claims.iss, aud: PLAN_APPROVAL_AUDIENCE, jti: randomUUID(), iat: secs, nbf: secs - 30, exp: secs + 600, cid, pid, tid: claims.tid, dig: DIGEST, calls: 400, cost: 4_000_000, ...over });

interface Stored { selection: string; approver?: { personId: string; provider: string } }
async function kitOf(options: { stored?: Stored; budget?: { calls: number; costMicros: number }; verifyWith?: ReturnType<typeof createSignedTokenVerifier<never>> } = {}) {
  const store = { evalFor: async () => ({
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    ...(options.stored === undefined ? {} : { approval: { selection: options.stored.selection, inputsDigest: DIGEST, maxCalls: 400, maxCostMicros: 4_000_000, approver: options.stored.approver ?? { personId: "p1", provider: "rovara-code" }, role: "maintainer" as const, approvedAt: clock.at }, approvalState: "current" as const }),
  }) };
  const verify = createSignedTokenVerifier({ registry: new StaticInstallRegistry([{ issuer: claims.iss, jwksUrl: `${claims.iss}/.well-known/jwks.json`, taskKids: [kid] }]), readJwks: async () => [jwk], now: () => clock.at }, PLAN_APPROVAL_TOKEN_KIND);
  const stages = new ProductEvalStages({ approvals: storedEvalApprovals(store, () => clock.at, { verify }), budget: storedEvalBudget(store), now: () => clock.at });
  const g = await productGateway({ evalStages: stages, companyCaps: new FixedCapsSource({ task: 1_000_000_000, projectMonth: 1_000_000_000, companyMonth: 1_000_000_000 }) });
  return { g, stages };
}
async function hold(deps: GatewayDependencies, body: unknown, token = mint()) {
  const sink = new MemorySink();
  const bytes = Buffer.from(JSON.stringify(body));
  await handleGateway(deps, { method: "POST", url: EVAL_HOLD_PATH, headers: { "content-type": "application/json", "x-api-key": token }, body: (async function* () { yield bytes; })() }, sink);
  return { status: sink.status, json: (() => { try { return JSON.parse(sink.text()) as Record<string, unknown>; } catch { return {}; } })() };
}
const planHold = (k: { g: { deps: GatewayDependencies } }, claim: string | undefined, over: { grant?: Record<string, unknown>; calls?: number; costMicros?: number; token?: string } = {}) =>
  hold(k.g.deps, { grant: grant(over.grant), calls: over.calls ?? 10, costMicros: over.costMicros ?? 100_000, ...(claim === undefined ? {} : { claim }) }, over.token);

describe("the two halves agree on the claim's words", () => {
  it("the broker's token kind, audience and selection are the gateway's", () => {
    expect(BROKER_TYPE).toBe(PLAN_APPROVAL_TOKEN_TYPE);
    expect(BROKER_AUDIENCE).toBe(PLAN_APPROVAL_AUDIENCE);
    expect(BROKER_PREFIX).toBe(PLAN_SELECTION_PREFIX);
    expect(PLAN_CLAIM_SECONDS).toBeLessThanOrEqual(PLAN_APPROVAL_MAX_SECONDS);
  });
  it("the claim the broker signs names exactly the members the gateway reads, with the company in `cid` and a life of the step's time", async () => {
    const [h, p] = parts(await claimOf());
    expect(decode(h)).toEqual({ alg: "RS256", typ: PLAN_APPROVAL_TOKEN_TYPE, kid });
    expect(decode(p)).toMatchObject({ iss: claims.iss, aud: PLAN_APPROVAL_AUDIENCE, cid, pid, tid: claims.tid, dig: DIGEST, calls: 400, cost: 4_000_000, iat: secs, nbf: secs - 30, exp: secs + PLAN_CLAIM_SECONDS });
    expect(Object.keys(decode(p)).sort()).toEqual(["aud", "calls", "cid", "cost", "dig", "exp", "iat", "iss", "jti", "nbf", "pid", "tid"]);
  });
});

describe("a plan-keyed hold is approved by the broker's signed claim", () => {
  it("is held when the claim is the broker's, for this company, project, task and plan, and the stage lasts no longer than the claim", async () => {
    const k = await kitOf();
    const r = await planHold(k, await claimOf());
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ calls: 10, costMicros: 100_000, expiresAt: (secs + PLAN_CLAIM_SECONDS) * 1000 });
    expect((r.json.expiresAt as number)).toBeLessThan(now + 4 * 60 * 60_000);
  });

  // Kills: a hold paid for by the project's stored approval, or by nothing.
  it("is refused with no claim, even when the project's own stored approval names the same plan", async () => {
    const k = await kitOf({ stored: { selection: SELECTION } });
    expect((await planHold(k, undefined)).status).toBe(422);
  });

  it("a stored approval of the claim's stand-in approver is no approval at all (only a verified claim ever produces that approver)", async () => {
    const ordinary = { grant: grant({ selection: "all-questions" }), calls: 10, costMicros: 100_000 };
    expect((await hold((await kitOf({ stored: { selection: "all-questions" } })).g.deps, ordinary)).status).toBe(200);
    expect((await hold((await kitOf({ stored: { selection: "all-questions", approver: { personId: "task:x", provider: PLAN_APPROVER_PROVIDER } } })).g.deps, ordinary)).status).toBe(422);
  });

  // Kills: a hold larger than the claim's cap.
  it("a hold is capped by the claim: more calls or more dollars than the claim allows are refused", async () => {
    const k = await kitOf();
    const small = await claimOf({ maxCalls: 50, maxCostMicros: 1_000_000 });
    expect((await planHold(k, small, { calls: 10, costMicros: 100_000 })).status).toBe(422);
    // The grant must equal the cap the claim carries (more is refused, and so is less: nothing the grant names exceeds the claim).
    expect((await planHold(k, small, { grant: { maxCalls: 50, maxCostMicros: 4_000_000 } })).status).toBe(422);
    expect((await planHold(k, small, { grant: { maxCalls: 400, maxCostMicros: 1_000_000 } })).status).toBe(422);
    expect((await planHold(k, small, { grant: { maxCalls: 50, maxCostMicros: 1_000_000 }, calls: 60, costMicros: 100_000 })).status).toBe(422);
    expect((await planHold(k, small, { grant: { maxCalls: 50, maxCostMicros: 1_000_000 }, calls: 10, costMicros: 1_000_001 })).status).toBe(422);
    expect((await planHold(k, small, { grant: { maxCalls: 50, maxCostMicros: 1_000_000 }, calls: 50, costMicros: 1_000_000 })).status).toBe(200);
  });

  it("the project's own eval budget still caps a hold the claim allows", async () => {
    const k = await kitOf({ budget: { calls: 5, costMicros: 50_000 } });
    expect((await planHold(k, await claimOf())).status).toBe(422);
  });

  // Kills: a forged claim.
  it("refuses a claim whose signature is not the install's task key, or whose payload was changed after signing", async () => {
    const k = await kitOf();
    const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
    expect((await planHold(k, await claimOf({}, now, brokerSigner(stranger as never)))).status).toBe(422);
    const real = await claimOf({ maxCalls: 50, maxCostMicros: 1_000_000 });
    for (const change of [{ calls: 400 }, { cost: 4_000_000 }, { exp: secs + 7_000 }, { tid: "task_other" }, { dig: "f".repeat(64) }, { cid: OTHER_COMPANY }, { pid: "other" }]) {
      expect((await planHold(k, tampered(real, change), { grant: { maxCalls: 400, maxCostMicros: 4_000_000 } })).status, JSON.stringify(change)).toBe(422);
    }
    expect((await planHold(k, `${parts(real)[0]}.${parts(real)[1]}.${"A".repeat(342)}`)).status).toBe(422);
    expect((await planHold(k, "not-a-token")).status).toBe(422);
  });

  it("refuses a token of another kind used as the claim: a task token, a service token, a claim of another audience or header", async () => {
    const k = await kitOf();
    expect((await planHold(k, mint())).status).toBe(422);
    expect((await planHold(k, forged(goodPayload(), { typ: "rovara-service+jwt" }))).status).toBe(422);
    expect((await planHold(k, forged(goodPayload({ aud: "rovara-model-gateway-eval-cap" })))).status).toBe(422);
    expect((await planHold(k, forged(goodPayload(), { kid: "A".repeat(16) }))).status).toBe(422);
    // The hand-built claim is accepted only when it is exactly the contract (the control of this test).
    expect((await planHold(k, forged(goodPayload()))).status).toBe(200);
  });

  it("refuses a claim with a member missing, an extra member, or a member of the wrong shape", async () => {
    const k = await kitOf();
    for (const payload of [goodPayload({ extra: 1 }), { ...goodPayload(), calls: undefined }, goodPayload({ calls: 0 }), goodPayload({ cost: 1.5 }), goodPayload({ dig: "xyz" }), goodPayload({ tid: "" }), goodPayload({ pid: "../x" }), goodPayload({ cid: "x" })]) {
      expect((await planHold(k, forged(payload))).status, JSON.stringify(payload)).toBe(422);
    }
  });

  // Kills: an expired claim.
  it("refuses an expired claim (not a second past its expiry), and a claim not yet valid, and holds nothing", async () => {
    const k = await kitOf();
    const claim = await claimOf();
    clock.at = (secs + PLAN_CLAIM_SECONDS) * 1000 + 5_000; // past the expiry, inside the clock-skew allowance of the verifier
    try {
      expect((await planHold(k, claim)).status).toBe(422);
      clock.at = now - 120_000; // before the claim's own start
      expect((await planHold(k, claim)).status).toBe(422);
    } finally { clock.at = now; }
    expect((await planHold(k, claim)).status).toBe(200);
  });

  // Review 2134: each expiry guard on its own. The verifier lets an expired token through for 30 seconds of skew, so the claim check must refuse it by itself; and a stage's approval whose `expiresAt` is past holds nothing even
  // from a source that did not check (the stages' own guard).
  it("the claim check alone refuses a claim inside the verifier's skew allowance: at its expiry, and 5 seconds past it", async () => {
    const at = now;
    const base: PlanApprovalClaims = { iss: claims.iss, aud: PLAN_APPROVAL_AUDIENCE, jti: randomUUID(), iat: secs - 600, nbf: secs - 630, exp: secs + 60, cid, pid, tid: claims.tid, dig: DIGEST, calls: 400, cost: 4_000_000 };
    const want = { taskId: claims.tid, selection: SELECTION, inputsDigest: DIGEST, claim: "x" };
    const verifyAs = (c: PlanApprovalClaims) => async () => c;
    expect(await verifiedPlanApproval(verifyAs(base), claims.iss, cid, pid, want, at)).toMatchObject({ maxCalls: 400, maxCostMicros: 4_000_000, expiresAt: (secs + 60) * 1000 });
    expect(await verifiedPlanApproval(verifyAs({ ...base, exp: secs }), claims.iss, cid, pid, want, at)).toBeUndefined();
    expect(await verifiedPlanApproval(verifyAs({ ...base, exp: secs - 5 }), claims.iss, cid, pid, want, at)).toBeUndefined();
  });

  it("the stages refuse an approval whose expiresAt has passed, even when the source returned it", async () => {
    const approval = (expiresAt: number) => ({ selection: SELECTION, inputsDigest: DIGEST, maxCalls: 400, maxCostMicros: 4_000_000, expiresAt, approver: { personId: `task:${claims.tid}`, provider: PLAN_APPROVER_PROVIDER } });
    const stagesWith = (expiresAt: number) => new ProductEvalStages({ approvals: { current: async () => approval(expiresAt), roleOf: async () => "maintainer" as const }, now: () => clock.at });
    const at = async (expiresAt: number) => {
      const g = await productGateway({ evalStages: stagesWith(expiresAt), companyCaps: new FixedCapsSource({ task: 1_000_000_000, projectMonth: 1_000_000_000, companyMonth: 1_000_000_000 }) });
      return (await planHold({ g }, "x")).status;
    };
    expect(await at(now + 60_000)).toBe(200);
    expect(await at(now)).toBe(422);
    expect(await at(now - 5_000)).toBe(422);
  });

  // Review 2134: the gateway's own ceiling on a claim (not only the broker's): a task's prompt-check cap.
  it("refuses a claim above a task's prompt-check cap even when signed by the broker and matched by the grant; the ceiling equals the contracts' limits", async () => {
    expect(PLAN_CLAIM_MAX_CALLS).toBe(PROMPT_CHECK_LIMITS.appCalls);
    expect(PLAN_CLAIM_MAX_COST_MICROS).toBe(PROMPT_CHECK_LIMITS.appCostMicros);
    const k = await kitOf({ budget: { calls: 100_000, costMicros: 1_000_000_000 } });
    expect((await planHold(k, await claimOf({ maxCalls: 401 }), { grant: { maxCalls: 401 } })).status).toBe(422);
    expect((await planHold(k, await claimOf({ maxCostMicros: 4_000_001 }), { grant: { maxCostMicros: 4_000_001 } })).status).toBe(422);
    expect((await planHold(k, await claimOf())).status).toBe(200);
  });

  it("a claim too long for its kind is refused unread: a lifetime past the longest, or a body member past the bound", async () => {
    const k = await kitOf();
    expect((await planHold(k, forged(goodPayload({ exp: secs + PLAN_APPROVAL_MAX_SECONDS + 1 })))).status).toBe(422);
    expect((await planHold(k, "A".repeat(5_001))).status).toBe(422);
    expect((await hold(k.g.deps, { grant: grant(), calls: 10, costMicros: 100_000, claim: 5 })).status).toBe(422);
    expect((await hold(k.g.deps, { grant: grant(), calls: 10, costMicros: 100_000, claim: "" })).status).toBe(422);
    expect((await hold(k.g.deps, { grant: grant(), calls: 10, costMicros: 100_000, claim: await claimOf(), other: 1 })).status).toBe(422);
  });

  // Kills: a claim for another company, project, task or plan.
  it("refuses a claim made for another company, project, task or plan (each checked against the hold's own token and grant)", async () => {
    const k = await kitOf();
    expect((await planHold(k, await claimOf({ company: OTHER_COMPANY }))).status).toBe(422);
    expect((await planHold(k, await claimOf({ project: "other-project" }))).status).toBe(422);
    expect((await planHold(k, await claimOf({ taskId: "task_other" }))).status).toBe(422);
    expect((await planHold(k, await claimOf({ digest: "f".repeat(64) }))).status).toBe(422);
    // The task token is another task's: the claim of this task does not open it.
    expect((await planHold(k, await claimOf(), { token: mint({ tid: "task_2" }) })).status).toBe(422);
    // The grant names another plan than the claim: the digest and the selection must both be the claim's.
    const other = "f".repeat(64);
    expect((await planHold(k, await claimOf(), { grant: { inputsDigest: other } })).status).toBe(422);
    expect((await planHold(k, await claimOf(), { grant: { selection: `${PLAN_SELECTION_PREFIX}${other}` } })).status).toBe(422);
    expect((await planHold(k, await claimOf(), { grant: { selection: "all-questions" } })).status).toBe(422);
    // Another company's token with this company's claim.
    expect((await planHold(k, await claimOf(), { token: mint({ cid: OTHER_COMPANY }) })).status).toBe(422);
  });

  it("an ordinary eval grant is unchanged by a claim riding along: it is judged by the stored approval alone", async () => {
    const k = await kitOf({ stored: { selection: "all-questions" } });
    expect((await hold(k.g.deps, { grant: grant({ selection: "all-questions" }), calls: 10, costMicros: 100_000, claim: await claimOf() })).status).toBe(200);
    const none = await kitOf();
    expect((await hold(none.g.deps, { grant: grant({ selection: "all-questions" }), calls: 10, costMicros: 100_000, claim: await claimOf() })).status).toBe(422);
  });

  it("with no verifier wired (a gateway older than the claim), every plan hold is refused as it was", async () => {
    const stages = new ProductEvalStages({ approvals: storedEvalApprovals({ evalFor: async () => ({}) }, () => now), now: () => now });
    const g = await productGateway({ evalStages: stages, companyCaps: new FixedCapsSource({ task: 1_000_000_000, projectMonth: 1_000_000_000, companyMonth: 1_000_000_000 }) });
    expect((await planHold({ g }, await claimOf())).status).toBe(422);
  });

  it("two holds of one claim are two holds, each within its cap and the stage's room (a claim is not a one-shot, the gateway's own open-stage and meter limits bound it)", async () => {
    const k = await kitOf();
    const claim = await claimOf();
    expect((await planHold(k, claim)).status).toBe(200);
    expect((await planHold(k, claim)).status).toBe(200);
  });

  it("holds nothing at the meter for a refused claim", async () => {
    const k = await kitOf();
    expect((await planHold(k, tampered(await claimOf(), { calls: 1 }))).status).toBe(422);
    const rows = await k.g.productMeter.read({ iss: claims.iss, cid, pid, tid: claims.tid });
    expect(rows.every((row) => row.reservedMicros === 0)).toBe(true);
  });
});

describe("what the cap answer says of the project's AI source", () => {
  it("is built from the stages' product row and the project's eval budget, and never from a key", async () => {
    const k = await kitOf({ budget: { calls: 100, costMicros: 2_000_000 } });
    const found = await k.stages.access({ iss: claims.iss, cid, pid }, new AbortController().signal);
    expect(found).toEqual({ row: "gemini", budget: { calls: 100, costMicros: 2_000_000 } });
    const defaults = await (await kitOf()).stages.access({ iss: claims.iss, cid, pid }, new AbortController().signal);
    expect(defaults).toEqual({ row: "gemini", budget: { calls: 400, costMicros: 4_000_000 } });
  });
  it("is nothing for a project with no connected source", async () => {
    const stages = new ProductEvalStages({ approvals: storedEvalApprovals({ evalFor: async () => ({}) }, () => now), now: () => now });
    await productGateway({ evalStages: stages, connect: false, companyCaps: new FixedCapsSource({ task: 1_000_000_000, projectMonth: 1_000_000_000, companyMonth: 1_000_000_000 }) });
    expect(await stages.access({ iss: claims.iss, cid, pid }, new AbortController().signal)).toBeUndefined();
  });
});
