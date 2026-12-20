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
import { APP_SIGN_IN, signedInStandInWords, type SignedInPageAssertion, type SignedInRecipe, type SignedInRoleCheck, type SignedInRoleMeasureAssertion, type SignInMark } from "@agentx/contracts";
import { HOSTED_PROVIDER_IDS, type HostedProviderId, type SignedInVerdict, type PreparedStandIn, type StandInAccountInput } from "../hosted-auth/standin-contract.js";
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
  /** What the run signs in with: the recipe and the run's accounts (the caller's driver signs in with them, or with the stand-in's own session for path c). */
  recipe: SignedInRecipe;
  material: SignedInRunMaterial;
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
  /** BVW2: the unit's signed-in measure assertions, read after the page assertions of each role. Absent: none. */
  measures?: readonly SignedInRoleMeasureAssertion[] | undefined;
  claimText: string;
  material: SignedInRunMaterial;
  secrets: SignedInSecrets;
  /** The recipe's own env for the app (the port, the accounts file): checked for a real provider's address, merged by the host with the stand-in's. */
  appEnv: Readonly<Record<string, string>>;
  slot: Pick<StandInSlotInput, "docker" | "runDir" | "executorImage" | "network" | "labelArgs" | "lifetimeMs" | "runAsUser" | "readyTimeoutMs" | "now" | "sleep">;
  runId: string;
  /** The app's own origin on the run's network (`http://app:4317`): Auth0 accepts a redirect or return only there, and a Clerk token names it. */
  appOrigin: string;
  /** The host name the stand-in is reached by, when it is not the provider's alias (the hosted worker: `127.0.0.1`, a loopback service of the sandbox). */
  standInHost?: string;
  makeDriver(part: HostedDriverPart): SignedInDriver<Session>;
  signal: AbortSignal;
}>;

/** The words a proof carries for a "proven" verdict: it says a stand-in was used, never that the real provider was signed in to (the contracts' words, from the mark). */
export const signedInProofWords = (verdict: Extract<SignedInVerdict, { verdict: "proven" }>): string => signedInStandInWords(verdict.signIn.provider);

const isProviderId = (id: string): id is HostedProviderId => (HOSTED_PROVIDER_IDS as readonly string[]).includes(id);

/** The accounts of the run as the stand-in takes them: each role's account, with the role's own name. */
function standInAccounts(recipe: SignedInRecipe, material: SignedInRunMaterial): StandInAccountInput[] {
  return recipe.roles.flatMap((role) => {
    const account = material.accounts.find((item) => item.profileId === role.profileId);
    return account === undefined ? [] : [{ accountId: role.profileId, roleRef: role.roleRef, email: account.email, password: account.password }];
  });
}

/** A stand-in that did not start or was not ready is `stand_in_failed`; every other refusal (a real provider's address, a value the plan refused) is the recipe's. */
function refusalReason(reason: string): "stand_in_failed" | "stand_in_unavailable" | "recipe_refused" {
  if (reason === "not-served-here") return "stand_in_unavailable";
  return reason === "stand-in-failed" || reason === "stand-in-not-ready" ? "stand_in_failed" : "recipe_refused";
}

/**
 * The mark every result of this run carries: it signed in through the stand-in for this service (or, for a service Rovara has no stand-in for, through nothing of Rovara's: the app's mark, with the reason "stand-in unavailable").
 * Every surface that words the result reads the stand-in from this data, not from a sentence.
 */
const markOf = (provider: HostedProviderId | undefined): SignInMark => (provider === undefined ? APP_SIGN_IN : { by: "standin", provider });

/** What the finished run is, once the stand-in has stopped: a credential that was issued and not registered, a real provider's address reached (never a pass, whatever the sides said), or a value of the run in the output each end it "couldn't check". */
function afterTheRun(result: SignedInCheckResult, seen: { unregistered: boolean; counts: { blocked: number; egress: number }; leaked: boolean; refuse: (reason: Parameters<typeof signedInCouldntCheck>[1], counts?: { blocked: number; egress: number }) => SignedInCheckResult }): SignedInCheckResult {
  if (seen.unregistered) return seen.refuse("issued_not_registered", seen.counts);
  if (seen.counts.egress > 0 && result.proof.status === "proven") return seen.refuse("egress_attempted", seen.counts);
  return seen.leaked ? seen.refuse("output_leak", seen.counts) : result;
}

export async function runHostedSignedInCheck<Session>(input: HostedSignedInInput<Session>): Promise<SignedInCheckResult> {
  const path = input.recipe.sessionPath;
  const providerId = isProviderId(input.hosted.provider) ? input.hosted.provider : undefined;
  const signIn = markOf(providerId);
  const provider = providerId === undefined ? null : standInProviderFor(providerId);
  const refuse = (reason: Parameters<typeof signedInCouldntCheck>[1], counts?: { blocked: number; egress: number }) => signedInCouldntCheck(path, reason, counts, signIn);
  if (provider === null) return refuse("stand_in_unavailable");

  // A real hosted service's address in the app's environment never gets as far as a file or a container.
  if (checkStandInEnvironment(input.appEnv) !== null) return refuse("recipe_refused");
  const prepared = await prepareStandIn({
    ...input.slot, provider,
    planInput: { runId: input.runId, accounts: standInAccounts(input.recipe, input.material), envNames: input.hosted.envNames, appOrigin: input.appOrigin, ...(input.standInHost === undefined ? {} : { host: input.standInHost }),
      ...(input.hosted.cookieName === undefined ? {} : { cookieName: input.hosted.cookieName }), ...(input.hosted.roleClaim === undefined ? {} : { roleClaim: input.hosted.roleClaim }),
      ...(input.hosted.roleClaimShape === undefined ? {} : { roleClaimShape: input.hosted.roleClaimShape }), ...(input.hosted.authFlavors === undefined ? {} : { authFlavors: input.hosted.authFlavors }) },
    // The run's session-secret register: the plan's keys, passwords and tokens are told to it before anything exists.
    register: (value) => input.secrets.registry.register(value),
  });
  if (!prepared.ok) return refuse(refusalReason(prepared.reason));
  const standIn = prepared.standIn;

  const stopped = new AbortController();
  let stopAsked = false;
  // A credential the stand-in issued that could not be registered is a value the run's output scans do not know: the run is "couldn't check" (never swallowed).
  let registrationFailed = false;
  const registerIssued = async (): Promise<void> => { try { await standIn.registerIssued(); } catch { registrationFailed = true; } };
  try {
    const started = await standIn.start(input.signal);
    if ("refused" in started) return refuse("stand_in_failed");
    const serviceHosts = [new URL(standIn.publicOrigin).hostname];
    const inner = input.makeDriver({ recipe: input.recipe, material: input.material, standIn, appDockerArgs: () => standIn.appDockerArgs(), serviceHosts });
    // The credentials the container issued are registered between steps (after each sign-in and each side), and `stop` registers the last ones.
    const driver: SignedInDriver<Session> = {
      ...inner,
      async signIn(arg) { const done = await inner.signIn(arg); await registerIssued(); return done; },
      async stopApp(side) { await inner.stopApp(side); await registerIssued(); },
    };
    const result = await runSignedInCheck<Session>({ recipe: input.recipe, assertions: input.assertions, roleChecks: input.roleChecks, ...(input.measures === undefined ? {} : { measures: input.measures }), claimText: input.claimText, appEnv: input.appEnv, serviceHosts, secrets: input.secrets, driver, signal: input.signal, signIn });
    // Stopped here (not only in `finally`) so that the last credentials are registered and the output is scanned once more with them before it is returned.
    stopAsked = true;
    const ledger = await standIn.stop(stopped.signal).catch(() => undefined);
    const counts = { blocked: result.output.blockedBrowserRequests, egress: standIn.observations().providerContact.length };
    const unregistered = registrationFailed || ledger === undefined || ledger.issuedRegistered === false;
    return afterTheRun(result, { unregistered, counts, leaked: input.secrets.scan(new TextEncoder().encode(JSON.stringify({ output: result.output, diagnostics: result.diagnostics }))), refuse });
  } finally {
    // Whatever happened, the stand-in is killed, its ledger read and its container and files removed. A stop that fails is not the check's verdict when the run ended another way.
    if (!stopAsked) await standIn.stop(stopped.signal).catch(() => undefined);
  }
}
