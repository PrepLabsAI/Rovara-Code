// ONE-PLAN 1210, M6b (PLAN.md 6.2 "Stored per project and re-verified when the repo's setup files change"): which capabilities a change to the repository's setup files puts in doubt. The drift check that already exists
// (`setupWatchClassOf`, `compareSetupSnapshot`, run at every task start) names the KINDS of file that moved; this file maps each kind to the capabilities it can break and marks them `stale`. A stale capability still reads
// as it was (the last proof is shown, flagged), and a re-run is queued by the caller. A change in a unit's files marks that unit (and the units that depend on it) only. Pure: it returns a new profile and never mutates.
import { setupWatchClassOf, type CapabilityName, type ProjectProfile, type SetupDriftClass, type SetupWatchClass, type UnitProfile } from "@agentx/contracts";
import { affectedUnits, type RepoUnit } from "./units.js";

/** What each kind of setup file can break. A lock file or a manifest changes what installs (so build, test and the app); a compose file changes the services the app and the tests need; and so on. */
export const DRIFT_BREAKS: Readonly<Record<SetupDriftClass, readonly CapabilityName[]>> = Object.freeze({
  marker: ["build", "test", "app"],
  lockfile: ["build", "test", "app"],
  version: ["build", "test", "app"],
  compose: ["test", "app"],
  dockerfile: ["build", "app"],
  devcontainer: ["build", "read"],
  env_example: ["app"],
  test_config: ["test"],
  ci: ["ci"],
  websites: ["build", "test"],
});

/** The capabilities a set of drifted file kinds puts in doubt, in page order. */
export function capabilitiesInDoubt(classes: readonly SetupDriftClass[]): CapabilityName[] {
  const named = new Set(classes.flatMap((name) => DRIFT_BREAKS[name]));
  return (["read", "build", "test", "app", "ci"] as const).filter((name) => named.has(name));
}

/** The drift classes of the files a change touched (a file that no class watches adds none). */
export function driftClassesOfFiles(files: readonly string[]): SetupWatchClass[] {
  return [...new Set(files.flatMap((file) => setupWatchClassOf(file) ?? []))];
}

/** One unit with the capabilities in doubt flagged `stale`. A capability the unit never had stays absent; a `not_needed` one is flagged too (a new manifest can make it needed). */
export function markUnitStale(unit: UnitProfile, names: readonly CapabilityName[]): UnitProfile {
  const next: UnitProfile = { ...unit };
  for (const name of names) {
    const capability = unit[name];
    if (capability !== undefined) (next as Record<CapabilityName, unknown>)[name] = { ...capability, stale: true };
  }
  return next;
}

export type ReverifyInput = {
  profile: ProjectProfile;
  /** The kinds of file the drift check named (from the snapshot comparison), or derived from `changedFiles`. */
  classes?: readonly SetupDriftClass[];
  /** The repository-relative files that changed, when known (a task's diff, a push): decides which units. */
  changedFiles?: readonly string[];
  /** The repository's units with their dependents (from `detectUnits`), so a change in a shared package reaches what uses it. Without it only the units the files are in are hit. */
  units?: readonly RepoUnit[];
  now: string;
};
export type ReverifyResult = { profile: ProjectProfile; stale: Array<{ unit: string; capabilities: CapabilityName[] }>; changed: boolean };

/**
 * The profile after a change to setup files. The units hit are the ones the changed files are in (and what depends on them); with only the drift classes known (no file list), every unit is. A lock file or CI file at the
 * top of a monorepo hits every unit (a root file belongs to all of them). Unchanged when no class puts any capability in doubt: the version then stays, so a no-op change never makes a new revision.
 */
export function reverifyProfile(input: ReverifyInput): ReverifyResult {
  const classes = input.classes ?? driftClassesOfFiles(input.changedFiles ?? []);
  const doubt = capabilitiesInDoubt(classes);
  if (doubt.length === 0) return { profile: input.profile, stale: [], changed: false };
  const units: readonly RepoUnit[] = input.units ?? input.profile.units.map((unit) => ({ path: unit.path, language: unit.language, dependents: [] }));
  const hit = new Set(input.changedFiles === undefined ? units.map((unit) => unit.path) : affectedUnits(units, input.changedFiles, { rootAffectsAll: true }));
  const stale: ReverifyResult["stale"] = [];
  const next = input.profile.units.map((unit) => {
    if (!hit.has(unit.path)) return unit;
    const named = doubt.filter((name) => unit[name] !== undefined && unit[name]?.stale !== true);
    if (named.length > 0) stale.push({ unit: unit.path, capabilities: named });
    return named.length === 0 ? unit : markUnitStale(unit, named);
  });
  if (stale.length === 0) return { profile: input.profile, stale: [], changed: false };
  return { profile: { ...input.profile, units: next, version: input.profile.version + 1, updatedAt: input.now }, stale, changed: true };
}

/** The capabilities of the profile that are stale, per unit (what a queued re-run has to prove again). */
export function staleCapabilities(profile: ProjectProfile): Array<{ unit: string; capabilities: CapabilityName[] }> {
  return profile.units.flatMap((unit) => {
    const names = (["read", "build", "test", "app", "ci"] as const).filter((name) => unit[name]?.stale === true);
    return names.length === 0 ? [] : [{ unit: unit.path, capabilities: names }];
  });
}
