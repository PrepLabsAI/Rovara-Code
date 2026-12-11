// R3-2 with R3-9 and R3-10: a signed-in check of an app that signs in through a hosted provider (the profile's auth names one), served by Rovara's stand-in on the run's internal network.
//
// What `runHostedSignedInCheck` does, in order (the wiring points of `hosted-auth/standin-contract.ts`):
//   1. Looks the provider up in the registry. None registered: "couldn't check" (`stand_in_unavailable`), and nothing starts.
//   2. Refuses an app environment that holds a real hosted service's address (`findRealProviderAddresses`): "couldn't check" (`recipe_refused`), and nothing starts.
//   3. Prepares the slot (`prepareStandIn`): every key the provider makes is registered as a session secret through the run's register BEFORE any file or container exists.
//   4. Starts the stand-in container on the run's internal network alone. A stand-in that cannot start or is not ready: "couldn't check" (`stand_in_failed`).
//   5. Builds the run's driver with the stand-in's browser bridge (the browser loads the app and the provider's named origins, answered by the stand-in, and nothing else), and signs in through the stand-in:
//      path `a`/`b` through the app's own form (whose server side calls the stand-in), path `c` with the stand-in's own session. A real provider's address reached by the app or the browser ends the check
//      "couldn't check" (`egress_attempted`), never a pass.
//   6. Stops the stand-in whatever happened and removes its files.
// The app container's own docker flags (`--env-file`, `--add-host`, the CA) are `handle.appDockerArgs()`, for the host to add to the app's `docker run`; the build commands' are `handle.buildDockerArgs`.
// Nothing is written outside the run's own directory, and nothing to the customer's repo.
import type { SignedInPageAssertion, SignedInRecipe, SignedInRoleCheck } from "@agentx/contracts";
import { HOSTED_PROVIDER_IDS, signedInProofWords, type HostedProviderId, type PreparedStandIn, type StandInAccountInput } from "../hosted-auth/standin-contract.js";
import { standInProviderFor } from "../hosted-auth/standin-registry.js";
import { checkStandInEnvironment, prepareStandIn, type StandInSlotInput } from "../hosted-auth/standin-slot.js";
import { runSignedInCheck, signedInCouldntCheck, type SignedInCheckResult, type SignedInDriver } from "../executor/signed-in-check.js";
import type { SignedInRunMaterial, SignedInSecrets } from "../executor/signed-in-secrets.js";

/** What the profile's auth (R3-1: `app.auth.library`, and the app's `env[].name` list) says about the hosted provider. */
export type HostedAuthFacts = Readonly<{
  provider: string; envNames: readonly string[]; cookieName?: string;
  /** Where the app's own code reads the role (R3-12, R3-13): an Auth0 claim name, or a dotted path in a Clerk token. */
  roleClaim?: string; roleClaimShape?: "string" | "array"; authFlavors?: readonly string[];
}>;

/** What the caller's driver factory is given for a hosted run: the started stand-in, and the docker flags the host adds to the app's `docker run`. */
export type HostedDriverPart = Readonly<{
  standIn: PreparedStandIn;
  /** The host adds these to the app container's `docker run` (`--env-file`, `--add-host`, the CA): read after the stand-in started. */
  appDockerArgs(): readonly string[];
  serviceHosts: readonly string[];
}>;

export type HostedSignedInInput<Session> = Readonly<{
  hosted: HostedAuthFacts;
  recipe: SignedInRecipe;
  assertions: readonly SignedInPageAssertion[];
  roleChecks: readonly SignedInRoleCheck[];
  claimText: string;
  material: SignedInRunMaterial;
  secrets: SignedInSecrets;
  /** The recipe's own env for the app (the port, the accounts file): checked for a real provider's address, merged by the host with the stand-in's. */
  appEnv: Readonly<Record<string, string>>;
  slot: Pick<StandInSlotInput, "docker" | "runDir" | "executorImage" | "network" | "labelArgs" | "readyTimeoutMs" | "now" | "sleep">;
  runId: string;
  /** The app's own origin on the run's network (`http://app:4317`): Auth0 accepts a redirect or return only there, and a Clerk token names it. */
  appOrigin: string;
  makeDriver(part: HostedDriverPart): SignedInDriver<Session>;
  signal: AbortSignal;
}>;

const isProviderId = (id: string): id is HostedProviderId => (HOSTED_PROVIDER_IDS as readonly string[]).includes(id);

/** The accounts of the run as the stand-in takes them: each role's account, with the role's own name. */
function standInAccounts(recipe: SignedInRecipe, material: SignedInRunMaterial): StandInAccountInput[] {
  return recipe.roles.flatMap((role) => {
    const account = material.accounts.find((item) => item.profileId === role.profileId);
    return account === undefined ? [] : [{ accountId: role.profileId, roleRef: role.roleRef, email: account.email, password: account.password }];
  });
}

/** A stand-in that did not start or was not ready is `stand_in_failed`; every other refusal (a real provider's address, a value the plan refused) is the recipe's. */
function refusalReason(reason: string): "stand_in_failed" | "recipe_refused" {
  return reason === "stand-in-failed" || reason === "stand-in-not-ready" ? "stand_in_failed" : "recipe_refused";
}

/** A proven result says, in the stand-in's own words, that a Rovara stand-in was signed in to, never the real provider. */
function withStandInWords(result: SignedInCheckResult, provider: HostedProviderId): SignedInCheckResult {
  if (result.proof.status !== "proven") return result;
  const sentence = signedInProofWords({ verdict: "proven", signIn: { by: "standin", provider } });
  return { ...result, proof: { ...result.proof, sentence }, output: { ...result.output, sentence } };
}

export async function runHostedSignedInCheck<Session>(input: HostedSignedInInput<Session>): Promise<SignedInCheckResult> {
  const path = input.recipe.sessionPath;
  const provider = isProviderId(input.hosted.provider) ? standInProviderFor(input.hosted.provider) : null;
  if (provider === null) return signedInCouldntCheck(path, "stand_in_unavailable");

  // A real hosted service's address in the app's environment never gets as far as a file or a container.
  if (checkStandInEnvironment(input.appEnv) !== null) return signedInCouldntCheck(path, "recipe_refused");
  const prepared = await prepareStandIn({
    ...input.slot, provider,
    planInput: { runId: input.runId, accounts: standInAccounts(input.recipe, input.material), envNames: input.hosted.envNames, appOrigin: input.appOrigin,
      ...(input.hosted.cookieName === undefined ? {} : { cookieName: input.hosted.cookieName }), ...(input.hosted.roleClaim === undefined ? {} : { roleClaim: input.hosted.roleClaim }),
      ...(input.hosted.roleClaimShape === undefined ? {} : { roleClaimShape: input.hosted.roleClaimShape }), ...(input.hosted.authFlavors === undefined ? {} : { authFlavors: input.hosted.authFlavors }) },
    // The run's session-secret register: the plan's keys, passwords and tokens are told to it before anything exists.
    register: (value) => input.secrets.registry.register(value),
  });
  if (!prepared.ok) return signedInCouldntCheck(path, refusalReason(prepared.reason));
  const standIn = prepared.standIn;

  const stopped = new AbortController();
  try {
    const started = await standIn.start(input.signal);
    if ("refused" in started) return signedInCouldntCheck(path, "stand_in_failed");
    const serviceHosts = [new URL(standIn.publicOrigin).hostname];
    const inner = input.makeDriver({ standIn, appDockerArgs: () => standIn.appDockerArgs(), serviceHosts });
    // The credentials the container issued are registered between steps (after each sign-in and each side), and `stop` registers the last ones.
    const driver: SignedInDriver<Session> = {
      ...inner,
      async signIn(arg) { const done = await inner.signIn(arg); await standIn.registerIssued().catch(() => 0); return done; },
      async stopApp(side) { await inner.stopApp(side); await standIn.registerIssued().catch(() => 0); },
    };
    const result = await runSignedInCheck<Session>({ recipe: input.recipe, assertions: input.assertions, roleChecks: input.roleChecks, claimText: input.claimText, appEnv: input.appEnv, serviceHosts, secrets: input.secrets, driver, signal: input.signal });
    // A real provider's address reached by the app or the browser is never a pass, whatever the sides said.
    if (standIn.observations().providerContact.length > 0 && result.proof.status === "proven") return signedInCouldntCheck(path, "egress_attempted", { blocked: result.output.blockedBrowserRequests, egress: standIn.observations().providerContact.length });
    return withStandInWords(result, input.hosted.provider as HostedProviderId);
  } finally {
    // Whatever happened, the stand-in is killed, its ledger read and its container and files removed. A stop that fails is not the check's verdict.
    await standIn.stop(stopped.signal).catch(() => undefined);
  }
}
