// infra/lib/signin-env-label.ts
/**
 * What the sign-in page calls the environment when the stack is the legacy deployment (no agentxEnv), which is `production` to the API, the token claim and the secret paths even in the beta
 * account. app.ts reads the context from the merged context object it already holds (no tryGetContext: the settings lint's count is unchanged) and gives it to the control plane as a prop. scripts/release-production.ts passes the context in the beta account only (tests/contract/signin-environment-label.test.ts keeps the two names in step); production gets none, so its
 * template is the one it was. Wording only: AGENTX_ENV is never changed by it.
 */
export const SIGNIN_ENV_LABEL_CONTEXT_KEY = "agentxSigninEnvLabel";

/** The page label from the context value: absent is no label; anything but a short lowercase name (the page prints it) is refused. */
export function signInEnvLabelFromContext(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,31}$/u.test(value)) throw new Error(`${SIGNIN_ENV_LABEL_CONTEXT_KEY} must be a short lowercase name (letters, digits, hyphens)`);
  return value;
}

/** The control plane's prop: a named environment says its own name already, so only the legacy deployment takes the label. */
export function signInEnvLabelProps(namedEnvironment: string | undefined, contextValue: unknown): { signInEnvLabel?: string } {
  const label = signInEnvLabelFromContext(contextValue);
  return label === undefined || namedEnvironment !== undefined ? {} : { signInEnvLabel: label };
}

/** The sign-in function's variable for the label: none when there is no label, so a template without one is unchanged. */
export function signInEnvLabelVariables(label: string | undefined): Record<string, string> {
  return label === undefined ? {} : { DEVELOPER_SIGNIN_ENV_LABEL: label };
}
