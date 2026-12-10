// infra/lib/release-environment.ts
/**
 * Which Rovara environment this release is for (beta or production): the release's context (scripts/release-data/control-plane.ts) becomes ROVARA_RELEASE_ENVIRONMENT on the broker and the dispatcher.
 * The model register's install default (packages/broker/src/aws/install-default-model.ts) acts only where this is set, so a self-hosted install of public Code, which never passes it, keeps its operator's model.
 * Read from the merged context app.ts already holds (no tryGetContext); absent, no variable at all, so a template without the context is unchanged.
 */
import type { aws_lambda as lambda } from "aws-cdk-lib";

export const RELEASE_ENVIRONMENT_CONTEXT_KEY = "agentxReleaseEnvironment";
/** The variable the broker and the dispatcher read (the same name as contracts RELEASE_ENVIRONMENT_VARIABLE; tests/contract keeps them in step). */
export const RELEASE_ENVIRONMENT_VARIABLE = "ROVARA_RELEASE_ENVIRONMENT";
const ENVIRONMENTS = ["beta", "production"] as const;
export type ReleaseEnvironmentName = (typeof ENVIRONMENTS)[number];

/** The environment the context names; absent is none; anything but beta or production is refused. */
export function releaseEnvironmentFromContext(value: unknown): ReleaseEnvironmentName | undefined {
  if (value === undefined) return undefined;
  const found = ENVIRONMENTS.find((name) => name === value);
  if (found === undefined) throw new Error(`${RELEASE_ENVIRONMENT_CONTEXT_KEY} must be beta or production`);
  return found;
}

/** The control plane's prop: present only when the release names its environment. */
export function releaseEnvironmentProps(contextValue: unknown): { releaseEnvironment?: ReleaseEnvironmentName } {
  const name = releaseEnvironmentFromContext(contextValue);
  return name === undefined ? {} : { releaseEnvironment: name };
}

/** Puts the variable on the functions that read it: nothing at all when the release names no environment. */
export function addReleaseEnvironment(name: ReleaseEnvironmentName | undefined, ...functions: readonly lambda.Function[]): void {
  if (name === undefined) return;
  for (const fn of functions) fn.addEnvironment(RELEASE_ENVIRONMENT_VARIABLE, name);
}
