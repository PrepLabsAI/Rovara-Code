/**
 * The seam between the signed-in check runner (lane R3-2, branch `m2/op-r3-2-1210`) and the hosted-auth stand-ins (lanes R3-9 and R3-10, this branch). One small file: types, the verdict rule and nothing
 * that runs. R3-2 needs only `PreparedStandIn` and `signedInVerdict`; a provider (Supabase here; Firebase, Auth0 and Clerk later) implements `StandInProvider`.
 *
 * WHERE THIS MUST BE RECONCILED WITH R3-2 (nothing below is wired into the host yet, so the two branches cannot conflict on a file):
 *  1. `host/docker-application-host.ts`, `execute()`: after `startMocks` and before the app starts, call `prepareStandIn(...)` then `.start(...)` when the recipe's profile names a hosted provider; add
 *     `prepared.appDockerArgs` to `appFlags` (and the build container's flags for `prepared.buildEnvFile`); pass `registerSecret` the run's `state.redactor.addSessionSecret` (the same register the
 *     accounts' passwords go to); call `prepared.stop()` before the mock ledgers are read and add its ledger to the outcome; remove its container in the run cleanup (it carries the run's labels).
 *  2. `executor/local-browser.ts` `onlyOwnOrigin` (and the e2e runner's own browser context): replace the abort-everything-else route with `prepared.browserBridge.install(context)`.
 *  3. The sign-in step: path (b), the app's own form, needs nothing from this lane; path (c), a minted session, calls `prepared.mintSignIn(roleRef)` and adds the cookies to the case's context.
 *  4. The account list: `StandInAccountInput` is the shape of one `rovara-accounts-file/v1` account (`accounts.ts` `createRunAccounts`); R3-2 maps its own account type onto it.
 *  5. The verdict: R3-2's own base-versus-candidate rule should call `signedInVerdict` (or replace it with the same inputs); a hosted-auth run is never `proven` when `observations.providerContact` is non-empty.
 *  6. The profile (R3-1): `envNames` is the app capability's `env[].name` list and `authLibrary: "supabase"` picks the provider.
 *  7. The image: `environments/e2e-executor/Dockerfile` already ships `packages/verifier/dist`, so `dist/hosted-auth/standin-main.js` is in the executor image with no change.
 */

/** The services Rovara has a stand-in for. The stand-in container's entry point imports this file and nothing but node built-ins (no contracts barrel), so the list is written here; a test holds it equal to the contracts' `HOSTED_SIGN_IN_PROVIDERS` (the mark of a result). */
export const HOSTED_PROVIDER_IDS = ["supabase", "firebase", "auth0", "clerk"] as const;
export type HostedProviderId = (typeof HOSTED_PROVIDER_IDS)[number];

/** One synthetic account of the run (a `rovara-accounts-file/v1` account): the password exists only in run-owned files and is registered as a session secret. */
export type StandInAccountInput = Readonly<{ accountId: string; roleRef: string; email: string; password: string }>;

export type StandInPlanInput = Readonly<{
  runId: string;
  accounts: readonly StandInAccountInput[];
  /** The environment names the app's profile says it reads. Only these are set; a name the provider does not know is left alone. */
  envNames: readonly string[];
  /** A cookie name the app's own code sets (`cookieOptions: { name }`), when it does; otherwise the library's derivation is used. */
  cookieName?: string;
  /**
   * Lane R3-12/13 hints from the profile (all optional; a provider that does not use one ignores it). `roleClaim` is where the app's own code reads the role: an exact claim name for Auth0 (often a URL),
   * a dotted path inside the session token for Clerk (`metadata.role`). `roleClaimShape` is whether the app reads a string or a list. `authFlavors` names the SDKs the app uses (Auth0:
   * `express-openid-connect`, `nextjs-auth0-v3`, `nextjs-auth0-v4`), so only their session cookies are minted; none given means every flavor. `appOrigin` is the app's own origin (a Clerk token's `azp`).
   */
  roleClaim?: string;
  roleClaimShape?: "string" | "array";
  authFlavors?: readonly string[];
  appOrigin?: string;
  /** The host name the app and the browser reach the stand-in by. Default: the provider's own alias (a name on the e2e host's run network). On the hosted worker the stand-in is a loopback service of the sandbox, so the caller gives `127.0.0.1`. */
  host?: string;
  /** The executor's session-secret register: every value the provider makes for the run is told to it the moment it exists. */
  register(value: string): void;
  /** Test seam: where the run's random bytes come from. */
  random?: (bytes: number) => Buffer;
}>;

export type BrowserCookie = Readonly<{ name: string; value: string; path: "/"; httpOnly: boolean; secure: false; sameSite: "Lax" }>;
/** What path (c) puts in the case's browser context: cookies, and local-storage entries for a client library that keeps its session there (applied to the app's origin). */
export type MintedSignIn = Readonly<{ cookies: readonly BrowserCookie[]; localStorage: readonly Readonly<{ name: string; value: string }>[] }>;
/** A provider that cannot serve this app in this sandbox says why; the check then ends "couldn't check" with that reason. Reasons are fixed words, never values. */
export class StandInPlanRefused extends Error {
  constructor(readonly reason: "no-address-env" | "no-accounts" | "unknown-account-role" | "unsafe-env-value") { super(`the stand-in cannot serve this app: ${reason}`); this.name = "StandInPlanRefused"; }
}

/** What a provider decides for one run. Every value in `secrets` was made for this run. */
export type StandInPlan = Readonly<{
  provider: HostedProviderId;
  /** The stand-in container's name on the run network, and the port it serves on. */
  alias: string;
  port: number;
  /** The one origin the app and the browser are told: `http://<alias>:<port>`. */
  publicOrigin: string;
  /** The container's config file: holds the run's secrets, so it is only ever written to a run-owned mount. */
  serverConfig: Readonly<Record<string, unknown>>;
  /** Environment for the app's start command (and nothing else). */
  runEnv: Readonly<Record<string, string>>;
  /** Environment for the sandbox build commands: the `NEXT_PUBLIC_*` family and the server URL and public key, never a signing or service secret. */
  buildEnv: Readonly<Record<string, string>>;
  /** Every key, password and token made for the run: all are registered as session secrets before anything starts. */
  secrets: readonly string[];
  /** Origins the browser bridge answers from the stand-in. */
  bridgeOrigins: readonly string[];
  /** DNS names a server SDK builds itself: served over TLS by the stand-in, and mapped to it with `--add-host`. Empty for Supabase (its URL is env). */
  fixedHostnames: readonly string[];
  /** The cookies path (c) sets for one account, or null when this provider cannot mint a session. */
  mintSignIn(roleRef: string): MintedSignIn | null;
  /** What the container needs when the small default (128 MB, 64 processes, half a CPU, 15 s to be ready) is not enough: a provider that runs a real emulator (Firebase) says so here. Every field is capped by the slot. */
  runtime?: StandInRuntime;
}>;
/** Container limits and the time to be ready. The slot refuses a value above its own cap, so a provider cannot ask for the machine. */
export type StandInRuntime = Readonly<{ memoryMb: number; pids: number; cpus: number; readyTimeoutMs: number }>;

export interface StandInProvider {
  readonly id: HostedProviderId;
  /** Host names of the real service. A request to one is never served: it ends the check as "couldn't check". */
  readonly realHosts: readonly RegExp[];
  plan(input: StandInPlanInput): StandInPlan;
}

/** What the run saw that the verdict must know. `providerContact` lists hosts (never URLs or values) of real provider services the app or the browser tried to reach. */
export type StandInObservations = Readonly<{ providerContact: readonly string[]; unservedPaths: number }>;

/** The slot R3-2 holds for the run. */
export type PreparedStandIn = Readonly<{
  provider: HostedProviderId;
  publicOrigin: string;
  /** Names only, for the report: which variables the sandbox set. Never values. */
  envNames: readonly string[];
  /** `--env-file`, `--add-host` and certificate flags to add to the app container's `docker run`. Contains no secret value: the values are in a run-owned file. Call after `start`. */
  appDockerArgs(): readonly string[];
  /** The provider's run environment for the app (the address, the keys and the names the profile listed). Values are stand-in values made for the run and already registered as session secrets. For an app that is started by the sandbox's own runner, which adds them to the start command's env. */
  appEnvironment(): Readonly<Record<string, string>>;
  /** The origins the browser bridge answers from the stand-in: the one the app is told and the provider's named ones. */
  bridgeOrigins: readonly string[];
  /** `--env-file` flag for the sandbox build commands (`NEXT_PUBLIC_*` and the server address and public key). */
  buildDockerArgs: readonly string[];
  browserBridge: ProviderBridge;
  mintSignIn(roleRef: string): MintedSignIn | null;
  /** Refuses a final environment (the recipe's and the stand-in's merged) that holds a real hosted service's address. Names and hosts only in the answer. */
  checkEnvironment(environment: Readonly<Record<string, string>>): StandInRefusal | null;
  /** Registers, as session secrets, the credentials the stand-in has issued so far (tokens, codes, cookie values) that the container noted; returns how many were new. The runner calls it between steps; `stop` calls it last. */
  registerIssued(): Promise<number>;
  /** Feeds a host the app tried to reach (from the sinkhole's ledger) into the observations; only a real provider's host counts. */
  recordAppEgress(host: string): void;
  start(signal: AbortSignal): Promise<StandInAddresses | { refused: StandInRefusal }>;
  stop(signal: AbortSignal): Promise<StandInLedger>;
  observations(): StandInObservations;
}>;

export type StandInAddresses = Readonly<{ ip: string }>;
export type StandInRefusal = "real-provider-address" | "stand-in-failed" | "stand-in-not-ready" | "forbidden-value" | "not-served-here";
/** `issuedRegistered` is false when the credentials the container issued could not all be read and registered (a file that could not be read whole): the run is then "couldn't check". */
export type StandInLedger = Readonly<{ requests: readonly { method: string; path: string; status: number }[]; ok: boolean; issuedRegistered?: boolean }>;

/** The browser side: R3-2 hands the bridge the case's context. Anything not the app's origin or a named provider origin is aborted. */
export interface ProviderBridge {
  install(context: BridgeContext, appOrigin: string): Promise<void>;
  /** Hosts of real provider services the page tried to reach (blocked): feeds `observations().providerContact`. */
  readonly blockedProviderHosts: () => readonly string[];
}
export type BridgeRoute = Readonly<{
  request(): Readonly<{ url(): string; method(): string; headers(): Readonly<Record<string, string>>; postDataBuffer(): Buffer | null }>;
  continue(): Promise<void>;
  abort(reason?: string): Promise<void>;
  fulfill(response: Readonly<{ status: number; headers: Readonly<Record<string, string>>; body: Buffer }>): Promise<void>;
}>;
export type BridgeContext = Readonly<{ route(url: string, handler: (route: BridgeRoute) => void | Promise<void>): Promise<void> }>;

// ---- the verdict -------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type SideObservation = Readonly<{
  admin: Readonly<{ signedIn: boolean; assertionHolds: boolean }>;
  member: Readonly<{ signedIn: boolean; assertionHolds: boolean }>;
}>;
/** How the sign-in behind a verdict was made. Always a Rovara stand-in: nothing downstream may label it a sign-in to the real provider. */
export type SignInMark = Readonly<{ by: "standin"; provider: HostedProviderId }>;
export type SignedInVerdict = Readonly<
  | { verdict: "proven"; signIn: SignInMark }
  | { verdict: "not_proven"; why: "already-true-on-base" | "not-true-on-candidate" | "member-also-passes" }
  | { verdict: "couldnt_check"; why: "sign-in-failed" | "provider-address-blocked" }>;

/**
 * The rule of the prototype and the plan: the change is proven only when, signed in as the admin, the assertion FAILS on base and HOLDS on the candidate, and the member does not get it on the candidate.
 * A sign-in that failed on any of the four sides, or any contact with a real provider address, is "couldn't check", whatever the assertions say: never a pass.
 */
export function signedInVerdict(input: { provider: HostedProviderId; base: SideObservation; candidate: SideObservation; observations: StandInObservations }): SignedInVerdict {
  if (input.observations.providerContact.length > 0) return { verdict: "couldnt_check", why: "provider-address-blocked" };
  const sides = [input.base.admin, input.base.member, input.candidate.admin, input.candidate.member];
  if (!sides.every((side) => side.signedIn)) return { verdict: "couldnt_check", why: "sign-in-failed" };
  if (input.base.admin.assertionHolds) return { verdict: "not_proven", why: "already-true-on-base" };
  if (!input.candidate.admin.assertionHolds) return { verdict: "not_proven", why: "not-true-on-candidate" };
  if (input.candidate.member.assertionHolds) return { verdict: "not_proven", why: "member-also-passes" };
  return { verdict: "proven", signIn: { by: "standin", provider: input.provider } };
}
