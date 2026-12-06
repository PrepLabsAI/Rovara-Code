// The reconciler's side of the daily GitHub permission refresh (github-permissions-sweep.ts): the sweep wired to the State table, the bindings and the App's own installation read, from the
// reconciler's environment. Nothing is wired (the reconciler does as before) unless the stack gave it the table and the GitHub App's settings (GITHUB_APP_CREDENTIAL_REF and
// GITHUB_APP_PRIVATE_KEY_SECRET_ARN, which the reconciler's role may read: infra/lib/control-plane.ts).
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { agentXError } from "@agentx/contracts";
import { appIdFromSecret, GitHubAppCredentialProvider, privateKeyFromSecret } from "../plugins/code-host/github/client.js";
import { GithubInstallationBindings } from "./github-credentials.js";
import { sweepGithubPermissions, type GithubPermissionsSweepDependencies, type GithubPermissionsSweepResult } from "./github-permissions-sweep.js";

export type { GithubPermissionsSweepResult } from "./github-permissions-sweep.js";

/** The sweep as one step to run, or undefined where it is not wired. */
export type GithubPermissionsSweepStep = () => Promise<GithubPermissionsSweepResult>;

/** For tests: the Secrets Manager client and the fetch the sweep's GitHub reader uses. */
export interface GithubPermissionsSweepOverrides { secrets?: Pick<SecretsManagerClient, "send">; fetchImplementation?: typeof fetch }

/** The one GitHub request the sweep may make: the App's own read of one installation (`GET /app/installations/{id}`, App JWT). */
const INSTALLATION_READ = /^https:\/\/api\.github\.com\/app\/installations\/[1-9][0-9]{0,18}$/u;

/**
 * The sweep's fetch: it passes ONLY `GET https://api.github.com/app/installations/{id}` and refuses anything else before it leaves the process: no installation token
 * (`POST /app/installations/{id}/access_tokens`), no repository, no write. The reconciler holds the App's key for this one read, so the key can sign nothing else here.
 */
export function installationReadOnlyFetch(inner: typeof fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "GET" || !INSTALLATION_READ.test(url)) throw agentXError("CONFIG_INVALID", "the GitHub permission refresh reads one installation and nothing else");
    return inner(input, init);
  });
}

/**
 * The sweep's GitHub reader for ONE run: the App's installation read and nothing else (the sweep's dependencies take only `installation`, and its fetch passes only that request). The App's
 * secret is read when the run first has an installation to ask about, at most once in the run, and is dropped with the reader when the run ends: never kept for the next run, never logged.
 */
export function githubInstallationReader(env: NodeJS.ProcessEnv, overrides: GithubPermissionsSweepOverrides = {}): Pick<GithubPermissionsSweepDependencies, "installation"> {
  const secretId = env.GITHUB_APP_PRIVATE_KEY_SECRET_ARN ?? "";
  const appIdSetting = env.GITHUB_APP_ID ?? "";
  let secret: Promise<string> | undefined;
  const readSecret = (): Promise<string> => (secret ??= (async () => {
    const secrets = overrides.secrets ?? new SecretsManagerClient(env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION });
    const answer = await secrets.send(new GetSecretValueCommand({ SecretId: secretId }) as never) as { SecretString?: string; SecretBinary?: Uint8Array };
    const text = answer.SecretString ?? (answer.SecretBinary === undefined ? undefined : Buffer.from(answer.SecretBinary).toString("utf8"));
    if (text === undefined || text === "") throw agentXError("RUNTIME_UNAVAILABLE", "GitHub App private-key secret is empty");
    return text;
  })());
  const provider = new GitHubAppCredentialProvider({
    credentialRef: env.GITHUB_APP_CREDENTIAL_REF ?? "",
    appId: appIdSetting !== "" ? appIdSetting : async () => appIdFromSecret(await readSecret()),
    getPrivateKey: async () => privateKeyFromSecret(await readSecret()),
    fetchImplementation: installationReadOnlyFetch(overrides.fetchImplementation ?? fetch),
  });
  return { installation: (id) => provider.installation(id) };
}

export type ReconcilerLog = (entry: Record<string, unknown>) => void;

/** The reconciler's log line is passed in (session-reconciler.ts owns the one console sink), so this module adds no console call. */
export function githubPermissionsSweepFromEnvironment(env: NodeJS.ProcessEnv, client: { send(command: unknown): Promise<unknown> }, tableName: string, log: ReconcilerLog, overrides: GithubPermissionsSweepOverrides = {}): GithubPermissionsSweepStep | undefined {
  if (tableName === "" || (env.GITHUB_APP_CREDENTIAL_REF ?? "") === "" || (env.GITHUB_APP_PRIVATE_KEY_SECRET_ARN ?? "") === "") return undefined;
  const bindings = new GithubInstallationBindings(client, tableName);
  return () => sweepGithubPermissions({
    client, tableName, log,
    // A new reader each run: the App's key lives only as long as the run.
    ...githubInstallationReader(env, overrides),
    record: (id, permissions, login, type) => bindings.recordPermissions(id, permissions, login, type),
  });
}

/**
 * The reconciler's run, then (in the same invocation, whether the run ended well or threw) one bounded step of the daily permission refresh. The refresh is last and on its own: a failure in it is
 * logged by its error name and never changes the run's report or its error.
 */
export function withGithubPermissionsSweep<T>(run: () => Promise<T>, sweep: GithubPermissionsSweepStep | undefined, log: ReconcilerLog): () => Promise<T> {
  if (sweep === undefined) return run;
  return async () => {
    try { return await run(); }
    finally { await sweep().catch((error: unknown) => log({ event: "reconciler.github_permissions_sweep_failed", errorName: error instanceof Error ? error.name : "unknown" })); }
  };
}
