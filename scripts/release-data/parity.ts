// The parity check (plan section 12, M5a): renders beta's and production's release data from code, diffs them, and fails on any difference that is not on the short written allow-list
// (parity-allowlist.json). Release data here is what the release passes that CAN differ between the two: the gateway's CDK context (model hold lists, Rovara AI mode, AI source kinds),
// the control plane's stack parameters and context (test service images, verification results, the sign-in label), the model register (offered models, holds, defaults), and the Slack, sign-in and
// Linear settings (M5b, scripts/release-data/settings: sign-in methods, Slack switches and limits, the orchestrator's models, secret names, Linear's paths, the Slack app's slash commands). A value that
// tells the environments apart by construction (a user pool, a client id, a host) is not in the files at all: it is compared as set or not set, from the files' structure.
//
//   npx tsx scripts/release-data/parity.ts [--json]      exit 0: no difference outside the allow-list; 1: a difference, a stale allow-list row or a broken register; 2: usage
//
// The effective sandbox egress and the foundation's open phase are in it (the foundation's override included); the release refuses a foundation that records anything else (release-production.ts).
//
// Not covered here, and said so: the live probe (each qualified model callable, capabilities equal), the image digests a release builds (they are chosen per release, not written in code),
// what the Slack and Linear apps hold on their own side (their slash commands, redirect and webhook URLs are recorded here, and set in each app), and any value set by hand in an account (the hand-edit list).
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MODEL_GATEWAY_DEFAULT_REGION, modelGatewayCdkContext } from "../model-gateway-release/context.js";
import { signInEnvLabelContext } from "../release-production.js";
import { CONTROL_PLANE_RELEASE_CONTEXT, CONTROL_PLANE_RELEASE_PARAMETERS, EXECUTOR_IMAGE_RELEASE, FOUNDATION_RELEASE_OPEN_PHASE, effectiveWorkerSandboxEgress, parityParameterValue, type ReleaseEnvironment } from "./control-plane.js";
import { REGISTER_STEPS, heldModelList, loadModelRegister, offeredModelIds, type ModelRegister } from "./model-register.js";
import { settingsForParity } from "./settings.js";

export const ALLOWLIST_PATH = fileURLToPath(new URL("./parity-allowlist.json", import.meta.url));
const NONE = "(not set)";
/** Context keys that only say which environment or build this is: the name itself and the commit. They differ by construction and are not settings. */
const IDENTITY_KEYS: ReadonlySet<string> = new Set(["rovaraModelGateway", "rovaraCodeSha", "agentxReleaseEnvironment"]);
const BETA_ACCOUNT = "beta-account";
const PRODUCTION_ACCOUNT = "production-account";

export type ReleaseData = Readonly<Record<string, string>>;
export interface AllowRow { readonly key: string; readonly beta: string; readonly production: string; readonly reason: string; readonly owner: string; readonly until: string }
export interface Difference { readonly key: string; readonly beta: string; readonly production: string }
export interface ParityResult {
  readonly differences: readonly Difference[];
  readonly allowed: readonly (Difference & { readonly reason: string })[];
  readonly failures: readonly Difference[];
  readonly staleAllowRows: readonly string[];
  readonly badAllowRows: readonly string[];
}

/** One environment's release data as flat `key -> value` text, rendered from the same functions and tables the release uses. */
export function releaseDataFor(env: ReleaseEnvironment, register: ModelRegister = loadModelRegister()): ReleaseData {
  const data: Record<string, string> = {};
  for (const [name, value] of Object.entries(CONTROL_PLANE_RELEASE_PARAMETERS[env])) data[`controlPlane.parameter.${name}`] = parityParameterValue(name, value);
  for (const [key, value] of Object.entries(CONTROL_PLANE_RELEASE_CONTEXT[env])) if (!IDENTITY_KEYS.has(key)) data[`controlPlane.context.${key}`] = value;
  // EFFECTIVE values (owner 2026-12-13): what the install ends up running, after the live foundation's recorded open phase overrides the parameter, not the table row alone.
  data["effective.workerSandboxEgress"] = effectiveWorkerSandboxEgress(env);
  data["foundation.openPhase"] = FOUNDATION_RELEASE_OPEN_PHASE[env] ?? NONE;
  // The sign-in page label comes from the release script's own function, so the check sees what the release really passes.
  const label = signInEnvLabelContext(env === "beta" ? BETA_ACCOUNT : PRODUCTION_ACCOUNT, BETA_ACCOUNT);
  data["controlPlane.context.agentxSigninEnvLabel"] = label[1]?.split("=")[1] ?? NONE;
  for (const [key, value] of Object.entries(modelGatewayCdkContext(env, MODEL_GATEWAY_DEFAULT_REGION, "0".repeat(40)))) {
    if (!IDENTITY_KEYS.has(key)) data[`gateway.context.${key}`] = value;
  }
  data["runtime.executorImage"] = EXECUTOR_IMAGE_RELEASE[env];
  Object.assign(data, settingsForParity(env));
  data["models.registerVersion"] = register.version;
  data["models.offered"] = offeredModelIds(register).join(",");
  data["models.held"] = heldModelList(register) ?? NONE;
  for (const step of REGISTER_STEPS) data[`models.default.${step}`] = register.defaults[step];
  return data;
}

/** Every key whose value differs between beta and production (a key one side lacks counts), sorted by key. */
export function diffReleaseData(beta: ReleaseData, production: ReleaseData): Difference[] {
  const keys = [...new Set([...Object.keys(beta), ...Object.keys(production)])].sort();
  return keys.flatMap((key) => (beta[key] === production[key] ? [] : [{ key, beta: beta[key] ?? NONE, production: production[key] ?? NONE }]));
}

/** The written allow-list: each row names the key, why it may differ, who decided and until when it is expected to (a row without all four is refused). */
export function loadAllowList(path: string = ALLOWLIST_PATH): AllowRow[] {
  return (JSON.parse(readFileSync(path, "utf8")) as { allow: AllowRow[] }).allow;
}

export function checkParity(beta: ReleaseData, production: ReleaseData, allow: readonly AllowRow[]): ParityResult {
  const differences = diffReleaseData(beta, production);
  // A row allows ONE pair of values, written in it: the same key with any other value on either side (production ahead of beta, a new beta value nobody approved) is a failure, not an allowed difference.
  const rowOf = (d: Difference): AllowRow | undefined => allow.find((row) => row.key === d.key && row.beta === d.beta && row.production === d.production);
  const keys = new Set(differences.map((d) => d.key));
  const allowed = differences.flatMap((d) => { const row = rowOf(d); return row === undefined ? [] : [{ ...d, reason: row.reason }]; });
  const failures = differences.filter((d) => rowOf(d) === undefined);
  // A row that no longer matches a difference is stale: the list stays short and true, so it must be removed.
  const staleAllowRows = allow.filter((row) => !keys.has(row.key)).map((row) => row.key);
  const badAllowRows = allow.filter((row) => [row.key, row.beta, row.production, row.reason, row.owner, row.until].some((v) => typeof v !== "string" || v.trim() === "")).map((row) => String(row.key));
  return { differences, allowed, failures, staleAllowRows, badAllowRows };
}

export function parityOk(result: ParityResult): boolean {
  return result.failures.length === 0 && result.staleAllowRows.length === 0 && result.badAllowRows.length === 0;
}

/** The plain-text report: what differs without a reason, what is allowed and why, and what to fix. */
export function renderParity(result: ParityResult): string {
  const line = (d: Difference): string => `  ${d.key}\n    beta:       ${d.beta}\n    production: ${d.production}`;
  const out: string[] = [];
  if (result.failures.length > 0) out.push(`DIFFERENCES NOT ON THE ALLOW-LIST, OR WITH VALUES THE ROW DOES NOT ALLOW (${String(result.failures.length)}):`, ...result.failures.map(line));
  if (result.staleAllowRows.length > 0) out.push(`ALLOW-LIST ROWS WITH NO DIFFERENCE (remove them): ${result.staleAllowRows.join(", ")}`);
  if (result.badAllowRows.length > 0) out.push(`ALLOW-LIST ROWS MISSING key, beta, production, reason, owner or until: ${result.badAllowRows.join(", ")}`);
  if (result.allowed.length > 0) out.push(`allowed differences (${String(result.allowed.length)}):`, ...result.allowed.map((d) => `${line(d)}\n    why: ${d.reason}`));
  out.push(parityOk(result) ? "parity: OK" : "parity: FAILED");
  return out.join("\n");
}

export function runParity(argv: readonly string[], write: (text: string) => void = (text) => process.stdout.write(`${text}\n`)): number {
  if (argv.some((arg) => arg !== "--json")) { write("usage: npx tsx scripts/release-data/parity.ts [--json]"); return 2; }
  try {
    const result = checkParity(releaseDataFor("beta"), releaseDataFor("production"), loadAllowList());
    write(argv.includes("--json") ? JSON.stringify({ ok: parityOk(result), ...result }, null, 2) : renderParity(result));
    return parityOk(result) ? 0 : 1;
  } catch (error) {
    write(`parity: FAILED: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = runParity(process.argv.slice(2));
