// R3-2, the host's side of a signed-in run: what the app is started with and what the executor is mounted, both made from the Rovara-derived recipe and the run's material, with no file of the customer's repo.
//
// The run keeps what the e2e host already gives every run: the per-run `--internal` network (`e2eRunNetworks(runId).internal`, created with `--internal --ipv6=false` by `createDockerApplicationHost`), the per-run accounts with random
// passwords in the read-only owned mount (`rovara-accounts-file/v1`), and the executor's session-secret register. This file adds two pure builders:
//   - `signedInAppEnv`: the whole environment of the app. Exactly the port, the accounts file and data directory of the accounts-file seed profile, and the one signing secret under the recipe's `secretEnv`. No inherited
//     variable, no proxy, no value from the repo. A name the recipe gave that would change how the process runs or is reached is refused by the recipe's own schema.
//   - `buildSignedInExecutorPlan`: the plan the host mounts read-only, checked by its schema before it is written.
// Wiring both into `createDockerApplicationHost` (its admission still reads a repo contract) is the follow-up listed in the pull request.
import { SignedInExecutorPlanSchema, SignedInRecipeSchema, E2E_EXECUTOR_APP_ORIGIN, type SignedInExecutorPlan, type SignedInPageAssertion, type SignedInRecipe, type SignedInRoleCheck } from "@agentx/contracts";
import type { SignedInRunMaterial } from "../executor/signed-in-secrets.js";

/** Where the accounts-file seed profile puts the accounts and the data (the paths `createDockerApplicationHost` mounts). */
export const SIGNED_IN_ACCOUNTS_FILE_PATH = "/app/.owned/rovara-accounts.json";
export const SIGNED_IN_DATA_DIR = "/data";

/** The environment of the app for one signed-in run. A name of the recipe that clashes with the three fixed ones is refused. */
export function signedInAppEnv(recipe: SignedInRecipe, material: Pick<SignedInRunMaterial, "signingSecret">, port: number): Record<string, string> {
  const parsed = SignedInRecipeSchema.parse(recipe);
  if (!Number.isInteger(port) || port < 1_024 || port > 65_535) throw new Error("the signed-in app port is not a plain port");
  const env: Record<string, string> = { PORT: String(port), ROVARA_ACCOUNTS_FILE: SIGNED_IN_ACCOUNTS_FILE_PATH, ROVARA_DATA_DIR: SIGNED_IN_DATA_DIR };
  if (parsed.secretEnv !== undefined) {
    if (material.signingSecret === undefined) throw new Error("the recipe signs with a secret and the run has none");
    if (parsed.secretEnv in env) throw new Error("the recipe's secret env is one the host sets itself");
    env[parsed.secretEnv] = material.signingSecret;
  }
  return env;
}

/** The plan the host mounts into the executor, from the derived recipe and the run's material. Throws for a plan its own schema refuses (a role without an account, a role without its two assertions). */
export function buildSignedInExecutorPlan(input: {
  runId: string; recipe: SignedInRecipe; assertions: readonly SignedInPageAssertion[]; roleChecks: readonly SignedInRoleCheck[]; claimText: string; material: SignedInRunMaterial; deadlineAt: number;
}): SignedInExecutorPlan {
  return SignedInExecutorPlanSchema.parse({
    schemaVersion: "signed-in-executor-plan/v1", runId: input.runId, recipe: input.recipe, assertions: input.assertions, roleChecks: input.roleChecks, claimText: input.claimText,
    app: { origin: E2E_EXECUTOR_APP_ORIGIN }, accounts: input.material.accounts,
    ...(input.material.signingSecret === undefined ? {} : { signingSecret: input.material.signingSecret }), deadlineAt: input.deadlineAt,
  });
}
