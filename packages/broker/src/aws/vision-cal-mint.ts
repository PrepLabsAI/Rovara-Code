// BV9 calibration, the key step: mints ONE gateway task token for the BETA TEST company only and writes it straight into one Secrets Manager secret, so `scripts/vision-calibration.ts` can call the beta model gateway
// with `VISION_CAL_TOKEN` and nothing is ever printed, kept in a file or handed over on a command line.
//
// WHY A SEPARATE STEP: the gateway takes only a task token (an RS256 JWT of the install's `task` KMS key, 900 s, claims in `contracts/model-gateway-token.ts`). The broker signs it on `/v1/internal/model-access` for a live operation; a
// calibration has no task, so this signs the same claims with the same signer (`taskKeySigner` over `kmsTokenSigner`) and the same signing path (`signTaskToken`: claims built by `taskTokenClaimsFor`, header and size checks, RS256 over the exact bytes). No new crypto.
//
// DOES THE GATEWAY NEED A LIVE OPERATION? No. It checks the token's signature, issuer and key id, the clock window, that the task is not recorded as ended (by issuer, company and task id: a new id is never ended) and the company's caps. The
// claims `ws` and `op` are only carried into the call's records (`run.operationId`); the gateway never reads Code's operation rows. So the minted claims use fresh ids and no operation record is opened.
//
// THE $5 LIMIT: the `tlim` claim (5 000 000 micro-dollars). The gateway holds the task row to the LOWER of the company's per-task cap and `tlim`, so the limit is the gateway's own. A gateway that does not report `taskLimit: true` on
// `/healthz` would refuse the claim, or ignore it: the mint reads `/healthz` first and refuses unless it says so (a cap that is not enforced is not a cap). The company's own caps still bound the total.
// ONE $5 PER DAY (review 2324): the task id is `vision-cal-<UTC date>`, so every mint of a day shares ONE task row and its $5 (a run split into chunks re-mints; a fresh id per mint would give each chunk its own $5).
//
// REFUSALS (checked in this order, before any key is used): any company other than the beta test company; any AWS account other than the beta one (the prod account is named and refused); a task key in another account or region; a
// gateway address that is not an https origin; a gateway that does not enforce a task limit. The secret's name is fixed here, never an argument.
//
// The command line is scripts/vision-cal-mint.ts. It prints one line: `written, expires at <time>`. Nothing else leaves it, on success or on failure.
import { createHash, randomUUID } from "node:crypto";
import { KMSClient } from "@aws-sdk/client-kms";
import { PutSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { TASK_TOKEN_SECONDS, VISION_REVIEW_MODEL_DEFAULT } from "@agentx/contracts";
import { kmsTokenSigner, type TokenSigner } from "../developer/tokens.js";
import { signTaskToken } from "../core/model-gateway/cx-a/sign-token.js";
import { readGatewayUrl, taskKeySigner } from "../core-host/gateway-model-access.js";
import type { TaskTokenDeps, TaskTokenDescription } from "../core/model-gateway/token.js";

/** The only company a calibration token is made for: the beta test company (never a pilot or a customer). */
export const BETA_TEST_COMPANY_ID = "org_88isms2r7kmihd3t3beq";
/**
 * The only account this runs in (`beta`), and the release account it names and refuses (`release`). The ids are kept as salted SHA-256 hashes, never written out: this file is in the public repository (the port guard refuses an account id).
 * `accountHash(<12-digit id>)` gives the value; a test checks the logic with placeholder ids, and the first run under the beta profile checks the real one.
 */
export interface AccountPins { beta: string; release: string }
export const accountHash = (id: string): string => createHash("sha256").update(`vision-cal-account:${id}`).digest("hex");
export const ACCOUNT_PINS: AccountPins = { beta: "6bcc00359289409e4991d95ac65b2343f1fce0458c5d1ca6bd4a8041868c9a7b", release: "47f0d429661220229350179e2d033fba35fcca28e9f49bce8377d22e77bd7b05" };
export const CAL_REGION = "us-east-1";
/** The one secret the token is written to (created empty by the owner; this step only puts a value into it). */
export const GATEWAY_TOKEN_SECRET_ID = "rovara/vision-cal/gateway-token";
/** The task's own limit: $5 in whole micro-dollars. */
export const CAL_TASK_LIMIT_MICROS = 5_000_000;
export const CAL_PROJECT = "vision-cal";
export const CAL_STEP = "vision_cal";

/** A refusal carries fixed words only: never a value, a key, a token or a cause's own text. */
export class MintRefused extends Error {
  constructor(reason: string) { super(`refused: ${reason}`); this.name = "MintRefused"; }
}

export interface MintDeps {
  /** The account the credentials in use belong to (STS GetCallerIdentity). */
  accountId(): Promise<string>;
  signer: TokenSigner;
  /** The install's task-token issuer (`DEVELOPER_TOKEN_ISSUER`). */
  issuer: string;
  /** The task key's ARN: its account and region are checked. */
  keyArn: string;
  /** The gateway's https origin as the broker reads it (`ROVARA_CORE_MODEL_GATEWAY_URL`). */
  gatewayUrl: string | undefined;
  /** The gateway's `/healthz` body, parsed (a failed read is a refusal). */
  gatewayHealth(origin: string): Promise<unknown>;
  /** PutSecretValue on the fixed secret: the only place the token goes. */
  putSecret(secretId: string, value: string): Promise<void>;
  now?: () => number;
  /** The hashes of the beta and release accounts; tests pass placeholder accounts. */
  accounts?: AccountPins;
}

/** Checks everything that needs no key, in the stated order. `company` is the first check: a wrong company never reaches an AWS call. */
async function checkWhere(deps: MintDeps, company: string): Promise<string> {
  if (company !== BETA_TEST_COMPANY_ID) throw new MintRefused("this key is made only for the beta test company");
  const account = await deps.accountId().catch(() => { throw new MintRefused("the AWS account could not be read"); });
  const pins = deps.accounts ?? ACCOUNT_PINS;
  if (accountHash(account) === pins.release) throw new MintRefused("this is the release account; the key is made in the beta account only");
  if (accountHash(account) !== pins.beta) throw new MintRefused("this is not the beta account");
  const key = /^arn:aws:kms:([a-z0-9-]+):(\d{12}):key\/[A-Za-z0-9-]+$/u.exec(deps.keyArn);
  if (key === null || accountHash(key[2]!) !== pins.beta || key[1] !== CAL_REGION) throw new MintRefused("the task key is not a key of the beta account in us-east-1");
  if (deps.issuer.trim() === "") throw new MintRefused("the install issuer is not set");
  const origin = deps.gatewayUrl === undefined ? undefined : readGatewayUrl({ ROVARA_CORE_MODEL_GATEWAY_URL: deps.gatewayUrl });
  if (typeof origin !== "string") throw new MintRefused("the gateway address is not set or is not an https origin");
  return origin;
}

/** The claims' description: the beta test company, the company pays, the product's picture-check model only, the $5 limit; the task id is the UTC day's (one $5 row per day), the operation ids are fresh and no operation is opened. */
export function calibrationDescription(company: string, nowMs: number = Date.now()): TaskTokenDescription {
  return { companyId: company, project: CAL_PROJECT, payer: { kind: "project", project: CAL_PROJECT }, taskId: `vision-cal-${new Date(nowMs).toISOString().slice(0, 10)}`, step: CAL_STEP, models: [VISION_REVIEW_MODEL_DEFAULT], taskLimitMicros: CAL_TASK_LIMIT_MICROS };
}

/** Mints and stores one token. Resolves to the expiry (ms) only; the token goes to `putSecret` and nowhere else. */
export async function mintCalibrationToken(deps: MintDeps, company: string): Promise<number> {
  const origin = await checkWhere(deps, company);
  const health = await deps.gatewayHealth(origin).catch(() => { throw new MintRefused("the gateway's health answer could not be read"); });
  if ((health as { taskLimit?: unknown } | null)?.taskLimit !== true) throw new MintRefused("the gateway does not report that it enforces a task limit");
  const tokenDeps: TaskTokenDeps = { signer: deps.signer, issuer: deps.issuer, describer: { describe: async () => undefined }, ...(deps.now === undefined ? {} : { now: deps.now }) };
  const operation = { workspaceId: randomUUID(), operationId: randomUUID(), fence: 0 };
  const signed = await signTaskToken(tokenDeps, operation, calibrationDescription(company, deps.now?.() ?? Date.now()), undefined).catch(() => { throw new MintRefused("the token could not be signed"); });
  if (signed.expiresAt - (deps.now?.() ?? Date.now()) > (TASK_TOKEN_SECONDS + 30) * 1000) throw new MintRefused("the token's life is longer than the contract's");
  // The write error is dropped (an SDK error could carry request text): the caller gets fixed words.
  await deps.putSecret(GATEWAY_TOKEN_SECRET_ID, signed.token).catch(() => { throw new MintRefused("the secret could not be written (does it exist in the beta account?)"); });
  return signed.expiresAt;
}

/** The deployed wiring: the beta profile's clients (region fixed), the broker's KMS signer. */
function awsDeps(env: NodeJS.ProcessEnv): MintDeps {
  // The broker's own name for the task key (TASK_TOKEN_KEY_ARN, `taskTokensFromEnvironment`); never DEVELOPER_TOKEN_KEY_ARN, the sign-in key, which `taskKeySigner` would stamp `task` all the same.
  const keyArn = env["TASK_TOKEN_KEY_ARN"] ?? "";
  const sts = new STSClient({ region: CAL_REGION });
  const secrets = new SecretsManagerClient({ region: CAL_REGION });
  return {
    accountId: async () => { const who = await sts.send(new GetCallerIdentityCommand({})); if (who.Account === undefined) throw new Error("no account"); return who.Account; },
    // The broker's own wrapper: the key is published and checked with purpose `task`, as `signTaskToken` demands.
    signer: taskKeySigner(kmsTokenSigner({ kms: new KMSClient({ region: CAL_REGION }), keyId: keyArn })),
    issuer: env["DEVELOPER_TOKEN_ISSUER"] ?? "",
    keyArn,
    gatewayUrl: env["ROVARA_CORE_MODEL_GATEWAY_URL"],
    gatewayHealth: async (origin) => { const response = await fetch(`${origin}/healthz`, { redirect: "manual", signal: AbortSignal.timeout(10_000) }); if (!response.ok) throw new Error("health"); return response.json(); },
    putSecret: async (secretId, value) => { await secrets.send(new PutSecretValueCommand({ SecretId: secretId, SecretString: value })); },
  };
}

/** The command line: one `written, expires at <time>` line, or one `refused: ...` / `failed` line on stderr; never a token. Returns the exit code. */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, deps: MintDeps = awsDeps(env), out: { write(text: string): unknown } = process.stdout, err: { write(text: string): unknown } = process.stderr): Promise<number> {
  const at = argv.indexOf("--company");
  const company = at >= 0 ? argv[at + 1] : undefined;
  if (company === undefined) { err.write("usage: --company <the beta test company id>\n"); return 2; }
  try {
    const expiresAt = await mintCalibrationToken(deps, company);
    out.write(`written, expires at ${new Date(expiresAt).toISOString()}\n`);
    return 0;
  } catch (error) {
    err.write(error instanceof MintRefused ? `${error.message}\n` : "failed: no token was written\n");
    return 1;
  }
}
