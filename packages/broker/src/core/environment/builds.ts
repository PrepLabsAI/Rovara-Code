// The project's saved machines ("builds"), as the Environment tab lists them (SAVE). A build is a row of the saved-image registry that already exists (core/test-env/saved-env*.ts: the images it keeps, the rebuild that waits
// or runs, the last failure), shown in fixed words: nothing here builds, stores or invents a build. Rebuild now is the registry's own Reset, pressed by a project administrator.
// The registry still keys a build by the project's approved test environment; START re-keys it to each repository's saved revision (and adds the revision per repository to this row). Until then a project with no approved
// test environment has no build to make, and Rebuild now answers `nothing_to_do` (Code's word, shown as it is).
import { createHash } from "node:crypto";
import { SAVED_ENV_PANEL_FAILURES } from "@agentx/contracts";
import { ENVIRONMENT_BUILD_REASONS, type EnvironmentBuild, type EnvironmentBuildStarted, type EnvironmentBuilds } from "@preplabsai/rovara-code-api";
import { requestReset, type SavedEnvDeps, type SavedEnvState } from "../test-env/saved-env.js";

const word = (stored: string): string => SAVED_ENV_PANEL_FAILURES.find((known) => known === stored) ?? "failed";
const idOf = (...parts: string[]): string => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 12);
const reasonOf = (reason: string | undefined): EnvironmentBuild["reason"] => ENVIRONMENT_BUILD_REASONS.find((known) => known === reason);

/** The builds of a project, newest first. `state` is the registry's row (undefined: nothing was ever built). Pure. */
export function buildsOf(state: SavedEnvState | undefined, nowMs: number, canRebuild: boolean, enabled: boolean): EnvironmentBuilds {
  const rows: EnvironmentBuild[] = [];
  const job = state?.job;
  if (job !== undefined && Date.parse(job.leaseUntil) > nowMs) rows.push({ id: job.jobId, reason: reasonOf(job.reason), result: job.dispatchedAt === undefined ? "queued" : "building", at: job.createdAt, inUse: false });
  else if (state?.resetRequested === true) rows.push({ id: idOf("reset", state.lastResetAt ?? ""), reason: "reset", result: "queued", ...(state.lastResetAt === undefined ? {} : { at: state.lastResetAt }), inUse: false });
  (state?.images ?? []).forEach((image, index) => rows.push({ id: idOf(image.digest), ...(index === 0 && reasonOf(state?.lastRebuildReason) !== undefined ? { reason: reasonOf(state?.lastRebuildReason) } : {}), result: image.status, at: image.recordedAt, inUse: index === 0 && image.status === "ready" }));
  if (state?.lastFailureAt !== undefined && state.lastFailure !== undefined) rows.push({ id: idOf("failed", state.lastFailureAt), result: "failed", at: state.lastFailureAt, inUse: false, failure: word(state.lastFailure) });
  const newest = rows.sort((a, b) => Date.parse(b.at ?? "") - Date.parse(a.at ?? "") || 0);
  return { builds: newest, canRebuild: canRebuild && state?.archived !== true && state?.deleted !== true, enabled };
}

/** Rebuild now, for a person the route has already found to be a project administrator (or a company owner or admin). The same press sent again answers `queued`. Not on: `disabled`. */
export async function rebuildNow(deps: SavedEnvDeps, ids: { orgId: string; projectId: string }, actor: string, requestId: string): Promise<{ ok: true; status: EnvironmentBuildStarted["status"]; builds: EnvironmentBuilds } | { ok: false; reason: "disabled" | "stale_write" }> {
  // Nothing to build from: say so BEFORE anything is written (a remembered press would show as a queued build that can never start).
  if (deps.session.config.enabled && await deps.approved(ids.orgId, ids.projectId) === undefined) return { ok: true, status: "nothing_to_do", builds: buildsOf(await deps.store.get(ids.orgId, ids.projectId), deps.now(), true, true) };
  const checked = await requestReset(deps, ids, actor, requestId);
  if (!checked.ok) return { ok: false, reason: checked.reason === "disabled" ? "disabled" : "stale_write" };
  const status = checked.queued || checked.why === "duplicate" ? "queued" : checked.why === "in_flight" || checked.why === "cooldown" ? checked.why : "nothing_to_do";
  return { ok: true, status, builds: buildsOf(await deps.store.get(ids.orgId, ids.projectId), deps.now(), true, deps.session.config.enabled) };
}
