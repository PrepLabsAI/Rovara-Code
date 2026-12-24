// BV9 calibration, the key step, made INSIDE the broker (owner choice (c), 12-22 21:00 ET): `POST /v1/admin/vision-cal/token` mints ONE gateway task token for the BETA TEST company only and writes it straight into one Secrets
// Manager secret, so `scripts/vision-calibration.ts` can call the beta model gateway with `VISION_CAL_TOKEN` and the token is never in a response, a log, an error, a file or a command line.
//
// WHY IN THE BROKER: the beta task key's policy lets only the broker's own role sign (SignOnlyAsBroker), and no human can be that role. A laptop step needed that guard loosened; this route runs as the broker role already, so no IAM, KMS or
// role-trust statement changes. The only new grant is `secretsmanager:PutSecretValue` on the ONE secret this route writes, in the beta stack (infra/lib/vision-cal-secret.ts); production has neither the grant, nor the secret, nor the variable
// that turns this route on, so there the route answers "not served".
//
// THE TOKEN: the broker's own `mintTaskToken` (the same code that makes every real task's token), with a describer that answers the calibration's one description: company RovaraBeta, payer = the project `vision-cal`, the picture
// check's model only, step `vision_cal`, the task id `vision-cal-<UTC date>` (one gateway task row, so one $5, per day however many times it is minted), `tlim` $5 (5 000 000 micro-dollars; the gateway holds the task row to the lower
// of its own cap and `tlim`). It is signed with the broker's task key, 900 s. Because it is `mintTaskToken`, the token carries what a real task's does: the `srcs` pin read from RovaraBeta's "Use AI from" choice (an unreadable pin refuses
// the mint) and the signed `runPrice` of the model on that source (no price refuses the mint, with the closed reason code in the log). No live operation is needed: the gateway checks the signature, issuer, key id, clock window and claims;
// `ws` and `op` are fresh ids that only label the call's records.
//
// WHO MAY ASK (checked in this order, each refusal in fixed words, before any key, price or secret is touched):
//   1. the stage: only the BETA release (ROVARA_RELEASE_ENVIRONMENT = beta) with the secret's ARN given by infra as the declared setting `visionCalTokenSecret` (VISION_CAL_TOKEN_SECRET_ARN) and the gateway's origin set; anywhere else the route is "not served";
//   2. the administrator claim (the owner's admin sign-in, as every /v1/admin route);
//   3. the body names the company, and it is exactly the beta test company (never the pilot, never another);
//   4. the caller's LIVE membership of that company is owner or admin (the same capability row as choosing the company's model), read by the caller's own key: a person who is an administrator of the install but not of
//      RovaraBeta is refused.
//
// THE WEB APP'S WAY IN: app.beta's web origin passes only the developer routes to the broker, never /v1/admin, so the SAME route is also `POST /v1/dev/company/vision-cal/token { companyId }` (developer-routes.ts `visionCalWebRoute`),
// for the web app's own sign-in client only, as the signed-in person: the administrator claim is replaced by that person's live owner-or-admin membership of the beta test company (checked either way), and everything else, the
// mint, the one secret, the answer and the log, is the same function (`mintForMember`). Where this function has no wiring (production, a self-hosted install, a beta stack without the secret) the route is unknown (404) before
// anyone is authenticated. The browser's own origin rules (the CSRF header, the same-origin check, `x-amz-content-sha256` on a POST) are the web server's, in front of this route.
// THE ANSWER: `{ written: true, expiresAt }` (the broker adds its usual requestId). Nothing else. A refusal carries fixed words and, in the log, a closed reason code; no token, price body, key or cause text is ever echoed.
// EVERY MINT IS LOGGED: who (the caller's owner key, a hash), the company, the task id and when, never the token (`vision_cal.token_minted`).
//
// CALLING IT (beta only), with the owner's admin session token in $ADMIN_TOKEN (the same bearer `agentx` sends to /v1/admin routes) and the beta API address in $BETA_API:
//   curl -sS -X POST "$BETA_API/v1/admin/vision-cal/token" -H "authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"companyId":"org_88isms2r7kmihd3t3beq"}'
// It answers `{"written":true,"expiresAt":"<time>",...}`. The controller then runs the calibration within 15 minutes with VISION_CAL_TOKEN resolved from the secret by `asm-exec`
// (`{{resolve:secretsmanager:rovara/vision-cal/gateway-token:SecretString}}`), so the value never enters a transcript.
import { randomUUID } from "node:crypto";
import { PutSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { agentXError, hostedReleaseEnvironment, routeNotServed, VISION_CAL_TOKEN_SECRET_ARN_VARIABLE, VISION_REVIEW_MODEL_DEFAULT, type RunPrice } from "@agentx/contracts";
import { z } from "zod";
import type { AuthenticatedIdentity } from "../auth.js";
import { priceMissOf, type RunPriceMiss } from "../core/model-gateway/cx-a/run-price.js";
import { mintTaskToken, type TaskTokenDescriber, type TaskTokenDescription } from "../core/model-gateway/token.js";
import { readGatewayUrl } from "../core-host/gateway-model-access.js";
import type { TaskKeyTokens } from "../core-host/offered-models-http.js";
import { runPriceRead } from "../core-host/run-price-http.js";
import { roleMay } from "../developer/role-may.js";
import type { CompanyMembershipReader } from "./company-check.js";

/** The only company a calibration token is made for: the beta test company (never a pilot or a customer). */
export const BETA_TEST_COMPANY_ID = "org_88isms2r7kmihd3t3beq";
export const VISION_CAL_TOKEN_PATH = "/v1/admin/vision-cal/token";
/** The web app's path to the same route (a developer route: the web origin does not pass /v1/admin to the broker). */
export const VISION_CAL_WEB_PATH = "/v1/dev/company/vision-cal/token";
// The one secret the token is written to: created empty by the beta stack (infra/lib/vision-cal-secret.ts), which also gives this broker `PutSecretValue` on it alone. Its ARN is the declared setting
// `visionCalTokenSecret` (row core.visionCalTokenSecret, VISION_CAL_TOKEN_SECRET_ARN_VARIABLE in contracts): packed by infra in the beta stack only, hydrated into the broker's environment at start-up, unset anywhere else.
/** The task's own limit: $5 in whole micro-dollars. */
export const CAL_TASK_LIMIT_MICROS = 5_000_000;
export const CAL_PROJECT = "vision-cal";
export const CAL_STEP = "vision_cal";

/** Fixed refusal words. None names a value, a key or a cause. */
export const VISION_CAL_WORDS = {
  adminOnly: "administrator claim is required",
  badBody: "send { \"companyId\": \"<the beta test company id>\" }",
  wrongCompany: "this token is made only for the beta test company",
  notAdminOfCompany: "only an owner or admin of the beta test company may make this token",
  membershipUnreadable: "your membership could not be read just now; try again",
  gatewayUnconfirmed: "the gateway's health answer could not be read, or it does not report that it enforces a task limit; nothing was made",
  noSigner: "the install's task-token key is not available; nothing was made",
  notMade: "the token could not be made; nothing was written",
  notWritten: "the token could not be written to its secret; nothing was kept",
} as const;

const Body = z.object({ companyId: z.string() }).strict();

/** What the broker gives this route; built once, where the stage and the secret are known (`visionCalTokenFromEnvironment`). */
export interface VisionCalTokenWiring {
  env: NodeJS.ProcessEnv;
  /** The install's task-token signer and issuer with the company's source-pin reader (`withSourcePin`): the same tokens every real task's key mint uses. */
  taskTokens: () => TaskKeyTokens | undefined;
  /** PutSecretValue on the one secret: the only place the token goes. */
  putSecret: (secretId: string, value: string) => Promise<void>;
  /** The broker's log sink: event names, ids and closed reason codes only. */
  log: (entry: Record<string, unknown>) => void;
  /** The gateway's `/healthz` body, parsed (a failed read is a refusal). Default: fetch it. */
  gatewayHealth?: (origin: string) => Promise<unknown>;
  fetch?: typeof fetch;
  now?: () => number;
  /** The run price read for the company and model (default: the gateway's rate quote, signed with the task key). */
  runPrice?: (companyId: string, model: string) => Promise<RunPrice | RunPriceMiss>;
}

/** The claims' description: the beta test company, the project pays, the picture-check model only, the $5 limit; the task id is the UTC day's (one $5 row per day). */
export function calibrationDescription(nowMs: number): TaskTokenDescription {
  return { companyId: BETA_TEST_COMPANY_ID, project: CAL_PROJECT, payer: { kind: "project", project: CAL_PROJECT }, taskId: `vision-cal-${new Date(nowMs).toISOString().slice(0, 10)}`, step: CAL_STEP, models: [VISION_REVIEW_MODEL_DEFAULT], taskLimitMicros: CAL_TASK_LIMIT_MICROS };
}

/** Whether this function serves the route at all: the beta release, the secret named by infra, and the gateway's origin. */
export function visionCalEnabled(env: NodeJS.ProcessEnv): boolean {
  return hostedReleaseEnvironment(env) === "beta" && (env[VISION_CAL_TOKEN_SECRET_ARN_VARIABLE] ?? "").trim() !== "" && typeof readGatewayUrl(env) === "string";
}

const refuse = (code: "FORBIDDEN" | "CONFIG_INVALID" | "RUNTIME_UNAVAILABLE", words: string) => agentXError(code, words);

/** The person's LIVE membership: an owner or admin of the beta test company (the same capability row as choosing the company's model). `personId` is the caller's own key. */
async function checkCaller(personId: string, companies: CompanyMembershipReader | undefined): Promise<void> {
  if (companies?.membershipOf === undefined) throw refuse("FORBIDDEN", VISION_CAL_WORDS.notAdminOfCompany);
  let member: Awaited<ReturnType<NonNullable<CompanyMembershipReader["membershipOf"]>>>;
  try { member = await companies.membershipOf(personId); } catch { throw refuse("RUNTIME_UNAVAILABLE", VISION_CAL_WORDS.membershipUnreadable); }
  if (member === undefined || member.companyId !== BETA_TEST_COMPANY_ID || !roleMay(member.role, "company.model")) throw refuse("FORBIDDEN", VISION_CAL_WORDS.notAdminOfCompany);
}

async function gatewayEnforcesTaskLimit(wiring: VisionCalTokenWiring, origin: string): Promise<boolean> {
  try {
    const health = await (wiring.gatewayHealth ?? (async (base: string) => {
      const response = await (wiring.fetch ?? fetch)(`${base}/healthz`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error("health");
      return response.json();
    }))(origin);
    // The gateway sends `taskLimit: true` on every /healthz: a version check. A gateway that would ignore `tlim` is no place for a $5 cap.
    return (health as { taskLimit?: unknown } | null)?.taskLimit === true;
  } catch { return false; }
}

/** Mints one token with the broker's own `mintTaskToken` and stores it. Resolves to the expiry (ms) only; the token goes to `putSecret` and nowhere else. */
async function mintAndStore(wiring: VisionCalTokenWiring, secretId: string): Promise<number> {
  const origin = readGatewayUrl(wiring.env);
  if (typeof origin !== "string") throw refuse("RUNTIME_UNAVAILABLE", VISION_CAL_WORDS.gatewayUnconfirmed);
  if (!await gatewayEnforcesTaskLimit(wiring, origin)) throw refuse("RUNTIME_UNAVAILABLE", VISION_CAL_WORDS.gatewayUnconfirmed);
  let tokens: TaskKeyTokens | undefined;
  try { tokens = wiring.taskTokens(); } catch { tokens = undefined; }
  if (tokens === undefined || typeof tokens.issuer !== "string" || tokens.issuer === "" || typeof tokens.signer?.sign !== "function") throw refuse("RUNTIME_UNAVAILABLE", VISION_CAL_WORDS.noSigner);
  const now = wiring.now ?? Date.now;
  const readPrice = wiring.runPrice ?? runPriceRead({ gatewayUrl: origin, signer: tokens.signer, issuer: tokens.issuer, ...(tokens.sourcePin === undefined ? {} : { sourcePin: tokens.sourcePin }), now, ...(wiring.fetch === undefined ? {} : { fetch: wiring.fetch }) });
  const describer: TaskTokenDescriber = { describe: async () => calibrationDescription(now()) };
  let minted: Awaited<ReturnType<typeof mintTaskToken>>;
  try {
    minted = await mintTaskToken({ signer: tokens.signer, issuer: tokens.issuer, ...(tokens.sourcePin === undefined ? {} : { sourcePin: tokens.sourcePin }), describer, now, runPrice: (model) => readPrice(BETA_TEST_COMPANY_ID, model) },
      { workspaceId: randomUUID(), operationId: randomUUID(), fence: 0 });
  } catch (error) {
    // The closed reason code of a refused price is safe to log (a fixed list); nothing else about the failure is.
    wiring.log({ event: "vision_cal.token_refused", company: BETA_TEST_COMPANY_ID, reason: priceMissOf(error)?.priceMiss ?? "not_made" });
    throw refuse("RUNTIME_UNAVAILABLE", VISION_CAL_WORDS.notMade);
  }
  if (minted.companyId !== BETA_TEST_COMPANY_ID) throw refuse("RUNTIME_UNAVAILABLE", VISION_CAL_WORDS.notMade);
  // The write error is dropped (an SDK error could carry request text): the caller gets fixed words.
  try { await wiring.putSecret(secretId, minted.token); } catch {
    wiring.log({ event: "vision_cal.token_refused", company: BETA_TEST_COMPANY_ID, reason: "not_written" });
    throw refuse("RUNTIME_UNAVAILABLE", VISION_CAL_WORDS.notWritten);
  }
  return minted.expiresAt;
}

/** Steps 3 to 5 of the route, shared by the admin route and the web-session route (no second copy of the mint): the company named, the caller's live membership, the one mint and write, the log line. */
async function mintForMember(wiring: VisionCalTokenWiring, actor: string, companies: CompanyMembershipReader | undefined, body: unknown): Promise<{ written: true; expiresAt: string }> {
  // 3. The company named, and exactly the beta test company.
  const parsed = Body.safeParse(body);
  if (!parsed.success) throw refuse("CONFIG_INVALID", VISION_CAL_WORDS.badBody);
  if (parsed.data.companyId !== BETA_TEST_COMPANY_ID) throw refuse("FORBIDDEN", VISION_CAL_WORDS.wrongCompany);
  // 4. The caller's live membership: an owner or admin of that company.
  try { await checkCaller(actor, companies); } catch (error) {
    wiring.log({ event: "vision_cal.token_refused", company: BETA_TEST_COMPANY_ID, actor, reason: "not_admin_of_company" });
    throw error;
  }
  const secretId = (wiring.env[VISION_CAL_TOKEN_SECRET_ARN_VARIABLE] ?? "").trim();
  const expiresAt = await mintAndStore(wiring, secretId);
  // Who and when, never the token.
  wiring.log({ event: "vision_cal.token_minted", company: BETA_TEST_COMPANY_ID, actor, taskId: calibrationDescription((wiring.now ?? Date.now)()).taskId, at: new Date((wiring.now ?? Date.now)()).toISOString(), expiresAt: new Date(expiresAt).toISOString() });
  return { written: true, expiresAt: new Date(expiresAt).toISOString() };
}

/**
 * The route: `POST /v1/admin/vision-cal/token { companyId }`. `companies` is the caller's company membership reader (as the other /v1/admin routes read it). Answers `{ written, expiresAt }`; every refusal is fixed words.
 */
export async function routeVisionCalToken(wiring: VisionCalTokenWiring | undefined, identity: AuthenticatedIdentity, companies: CompanyMembershipReader | undefined, method: string, body: unknown): Promise<{ written: true; expiresAt: string }> {
  // 1. The stage: not served anywhere but the beta release with its secret (a production template carries neither).
  if (wiring === undefined || method !== "POST" || !visionCalEnabled(wiring.env)) throw routeNotServed();
  // 2. The administrator claim.
  if (!identity.isAdministrator) throw refuse("FORBIDDEN", VISION_CAL_WORDS.adminOnly);
  return await mintForMember(wiring, identity.ownerKey, companies, body);
}

/**
 * The same route for the signed-in web app: `POST /v1/dev/company/vision-cal/token { companyId }` (the web app's own client, a full-access developer token, checked where the caller is authenticated), because the web origin
 * reaches the broker only through the developer routes and never the /v1/admin ones. The stage, the body, the live owner-or-admin membership of the beta test company, the mint and the answer are the admin route's own
 * (`mintForMember`); only the caller's identity differs: the person's developer id instead of the administrator claim.
 */
export async function routeVisionCalTokenForPerson(wiring: VisionCalTokenWiring | undefined, personId: string, companies: CompanyMembershipReader | undefined, method: string, body: unknown): Promise<{ written: true; expiresAt: string }> {
  if (wiring === undefined || method !== "POST" || !visionCalEnabled(wiring.env)) throw routeNotServed();
  return await mintForMember(wiring, personId, companies, body);
}

/**
 * The wiring for the broker: only where this function is the beta release's, with the secret and the gateway's origin (otherwise undefined, and the route is not served). `secrets` is the broker's Secrets Manager client;
 * `taskTokens` the pinned task-token signer the broker's other gateway readers use.
 */
export function visionCalTokenFromEnvironment(env: NodeJS.ProcessEnv, inputs: { taskTokens: () => TaskKeyTokens | undefined; secrets: { send(command: PutSecretValueCommand): Promise<unknown> }; log: (entry: Record<string, unknown>) => void }): VisionCalTokenWiring | undefined {
  if (!visionCalEnabled(env)) return undefined;
  return { env, taskTokens: inputs.taskTokens, log: inputs.log, putSecret: async (secretId, value) => { await inputs.secrets.send(new PutSecretValueCommand({ SecretId: secretId, SecretString: value })); } };
}
