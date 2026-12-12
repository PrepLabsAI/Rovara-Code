// Rung 3: the app a signed-in check runs against, read from the project's profile (read through `ProjectProfileSchema`, which keeps only the fields it names; never from the task or the plan): the first unit whose app capability is VERIFIED (Get ready proved the start and the ready path answered) and whose scan read
// how it signs in. An app that did not start, or whose sign-in the scan did not read, gives none: the signed-in checks then read "Couldn't check", never a guess.
import { type ProjectProfile, type SignedInDispatchApp } from "@agentx/contracts";

export function signedInAppOf(profile: Pick<ProjectProfile, "units"> | undefined): SignedInDispatchApp | undefined {
  for (const unit of profile?.units ?? []) {
    const app = unit.app;
    if (app === undefined || app.state !== "verified" || app.value === undefined || app.auth === undefined) continue;
    const { start, port, health, pages, services, env, framework } = app.value;
    return { app: { start, port, health, pages, services, env: env.map((entry) => ({ name: entry.name, kind: entry.kind })), ...(framework === undefined ? {} : { framework }) }, auth: app.auth };
  }
  return undefined;
}
