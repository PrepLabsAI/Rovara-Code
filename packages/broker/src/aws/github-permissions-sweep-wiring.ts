// The reconciler's side of the daily GitHub permission refresh (github-permissions-sweep.ts): the sweep wired to the State table, the bindings and the App's own installation read, from the
// reconciler's environment. Nothing is wired (the reconciler does as before) unless the stack gave it the table and the GitHub App's settings (GITHUB_APP_CREDENTIAL_REF and
// GITHUB_APP_PRIVATE_KEY_SECRET_ARN, which the reconciler's role may read: infra/lib/control-plane.ts).
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { GitHubAppCredentialProvider } from "../plugins/code-host/github/client.js";
import { createGitHubAppCredentials, GithubInstallationBindings } from "./github-credentials.js";
import { sweepGithubPermissions, type GithubPermissionsSweepResult } from "./github-permissions-sweep.js";

export type { GithubPermissionsSweepResult } from "./github-permissions-sweep.js";

/** The sweep as one step to run, or undefined where it is not wired. */
export type GithubPermissionsSweepStep = () => Promise<GithubPermissionsSweepResult>;

export function githubPermissionsSweepFromEnvironment(env: NodeJS.ProcessEnv, client: { send(command: unknown): Promise<unknown> }, tableName: string): GithubPermissionsSweepStep | undefined {
  if (tableName === "" || (env.GITHUB_APP_CREDENTIAL_REF ?? "") === "" || (env.GITHUB_APP_PRIVATE_KEY_SECRET_ARN ?? "") === "") return undefined;
  const bindings = new GithubInstallationBindings(client, tableName);
  let github: GitHubAppCredentialProvider | undefined;
  return () => sweepGithubPermissions({
    client, tableName, log: reconcilerLog,
    // The App's secret is read when the sweep first has something to ask, once per container.
    installation: (id) => (github ??= new GitHubAppCredentialProvider(createGitHubAppCredentials(new SecretsManagerClient(env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION }), reconcilerLog).clientOptions)).installation(id),
    record: (id, permissions, login, type) => bindings.recordPermissions(id, permissions, login, type),
  });
}

const reconcilerLog = (entry: Record<string, unknown>): void => console.log(JSON.stringify({ component: "session-reconciler", ...entry }));

/**
 * The reconciler's run, then (in the same invocation, whether the run ended well or threw) one bounded step of the daily permission refresh. The refresh is last and on its own: a failure in it is
 * logged by its error name and never changes the run's report or its error.
 */
export function withGithubPermissionsSweep<T>(run: () => Promise<T>, sweep: GithubPermissionsSweepStep | undefined, log: (entry: Record<string, unknown>) => void = reconcilerLog): () => Promise<T> {
  if (sweep === undefined) return run;
  return async () => {
    try { return await run(); }
    finally { await sweep().catch((error: unknown) => log({ event: "reconciler.github_permissions_sweep_failed", errorName: error instanceof Error ? error.name : "unknown" })); }
  };
}
