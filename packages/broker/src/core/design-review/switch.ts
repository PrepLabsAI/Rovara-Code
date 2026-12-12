// Design review stage: the switch. Three things decide whether a project runs design review:
//   `dr`  (BROKER_SETTINGS.coreDesignReview, variable DESIGN_REVIEW_ENABLED)   the environment-wide switch; the stage exists in this environment only when the value is exactly "1". The infrastructure sets it to "1" on EVERY install
//         (infra/lib/core-engine.ts, a constant: beta and production alike; owner 2026-12-11), and `rovara up` reads ROVARA_DESIGN_REVIEW;
//   the company's `allowed` (design-review/company-setting.ts, set by a company owner or admin)   whether the company allows design review at all: ALLOWED until an admin forbids it;
//   the project's effective mode (its How we work setting, or Auto with the big-task default when it has none, held to the company's lock)   not Off (`never`).
// The old per-environment project list `dp` is gone.
// Fail closed: a value that is not "1" in `dr` is OFF with NO table read at all, so with `dr` off nothing else runs, `resolveDesignMode` is never called, and no task ever carries a `designReview`. A company item or a project
// setting that cannot be read gives OFF here (the caller of a read that must not guess uses `readEffectiveDesignReview`, which throws).
// The switch is read at every step, not only when a task enters the stage: `dr` at 0, the company no longer allowing it, or the project set to Off, ends a review under way at its next round or planner run, as not run
// (`switched_off`). A run already working finishes; nothing is approved for anyone. A review the PERSON asked for (design first) keeps going while the stage exists, whatever the project's mode: see `designReviewStillOn`.
import { CORE_DESIGN_REVIEW_VARIABLE, liveInteractionFlagOn, type OrgId } from "@agentx/contracts";
import type { ProjectPlaybookReader } from "./playbook-store.js";
import { readDesignReviewCompany } from "./lock.js";
import { readEffectiveWhenAllowed } from "./setting.js";

/** The operator switch (`dr`): the environment variable that turns the stage on. Cloud calls it `DESIGN_REVIEW_ENABLED`; `rovara up` reads `ROVARA_DESIGN_REVIEW` too. */
export const DESIGN_REVIEW_SWITCH = CORE_DESIGN_REVIEW_VARIABLE;
export const DESIGN_REVIEW_SWITCH_LOCAL = "ROVARA_DESIGN_REVIEW";

/** Whether the design review stage exists in this environment at all. Anything but exactly "1" is off. It says nothing about any company or project: use `designReviewAvailableFor` or `designReviewEnabledFor`. */
export const designReviewEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => liveInteractionFlagOn(env[DESIGN_REVIEW_SWITCH]) || liveInteractionFlagOn(env[DESIGN_REVIEW_SWITCH_LOCAL]);

/** Whether the stage exists for this company: `dr` on AND the company allows it AND its lock reads (an unreadable company item is OFF, never Always). `dr` off reads nothing. */
export async function designReviewAvailableFor(deps: ProjectPlaybookReader, orgId: OrgId, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!designReviewEnabled(env)) return false;
  try { const company = await readDesignReviewCompany(deps, orgId, { allowedWhenAbsent: deps.allowedWhenAbsent !== false }); return company.policy.allowed && company.lock.kind !== "unreadable"; } catch { return false; }
}

/** Whether design review runs for this project: `dr` on AND the company allows it AND the project's effective mode is not Off. `dr` off reads nothing. A read that fails is OFF. */
export async function designReviewEnabledFor(deps: ProjectPlaybookReader, orgId: OrgId, project: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!designReviewEnabled(env)) return false;
  try {
    const effective = await readEffectiveWhenAllowed(deps, orgId, project);
    return effective !== undefined && effective.setting.mode !== "never";
  } catch { return false; }
}

/**
 *, for a review under way: whether it may take its next step. A review the person asked for (`decidedBy: "person"`) goes on while the stage exists for the company, even in a project that is Off (the person asked);
 * any other review needs the project to be on, as `designReviewEnabledFor`.
 */
export async function designReviewStillOn(deps: ProjectPlaybookReader, orgId: OrgId, project: string, decidedBy: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return decidedBy === "person" ? designReviewAvailableFor(deps, orgId, env) : designReviewEnabledFor(deps, orgId, project, env);
}
