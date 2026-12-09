// packages/broker/src/developer/environment-label.ts
/** What the sign-in page says the environment is: the label the deployment gave it, else the environment's own name (the deployment that predates named environments is `production`, beta included). */
export function environmentLabel(config: { env: string; envLabel?: string }): string {
  return config.envLabel ?? config.env;
}
