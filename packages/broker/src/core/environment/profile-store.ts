// ONE-PLAN 1210, M6b: the project's PROFILE as the broker stores it (`ENVPROFILE`, one row per project in its partition), and the two things that change it: a Get ready run's end (what the run proved, with its evidence) and a drift
// of the repository's setup files (the capabilities that drift can break are flagged `stale`, and the project is re-proved by the next run). Reads are tolerant (a row that does not read is "no profile", never an error), and
// every write is a version check, so two writers cannot overwrite each other: the loser reads again and applies its change to the winner's profile once.
//
// Nothing here blocks a task (P7): every function answers or returns undefined, and the callers ignore a failure. No secret value is ever stored: the profile holds names, commands, counts and links to the run's log.
import { ProjectProfileSchema, when, type DocumentStore, type OrgId, type ProjectProfile, type SetupDrift, type SetupDriftClass } from "@agentx/contracts";
import { reverifyProfile, type ReverifyResult } from "@agentx/environment";
import { environmentProfileKey } from "./store.js";

type Store = Pick<DocumentStore, "get" | "put">;
/** A profile larger than this is not stored (the row limit is 400 KiB); the project keeps its last profile. */
export const PROFILE_BYTES_MAX = 300 * 1024;

/** The stored profile, read tolerantly; undefined when there is none or it does not read. */
export async function readProjectProfile(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string): Promise<ProjectProfile | undefined> {
  try {
    const row = await store.get(environmentProfileKey(orgId, project));
    if (row === undefined) return undefined;
    const read = ProjectProfileSchema.safeParse(row["profile"]);
    return read.success && read.data.projectId === project ? read.data : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the profile when the stored one is still the version the caller read (`seen`: undefined for none). False when someone else wrote first, or the profile is too large. */
export async function writeProjectProfile(store: Store, orgId: OrgId, project: string, profile: ProjectProfile, seen: number | undefined): Promise<boolean> {
  const body = JSON.parse(JSON.stringify(profile)) as never;
  if (JSON.stringify(profile).length > PROFILE_BYTES_MAX) return false;
  const result = await store.put({
    item: { ...environmentProfileKey(orgId, project), entityType: "ENV_PROFILE", orgId, project, version: profile.version, profile: body },
    condition: seen === undefined ? when.absent() : when.eq("version", seen),
  });
  return result.applied;
}

/** Reads, changes and writes the profile; one retry when another writer got in first. `change` answers the next profile, or undefined to leave it. */
export async function changeProjectProfile(store: Store, orgId: OrgId, project: string, change: (current: ProjectProfile | undefined) => ProjectProfile | undefined): Promise<ProjectProfile | undefined> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await readProjectProfile(store, orgId, project);
    const next = change(current);
    if (next === undefined || next === current) return current;
    if (await writeProjectProfile(store, orgId, project, next, current?.version)) return next;
  }
  return undefined;
}

/**
 * The setup files of the project's repository moved (the drift check named their kinds): flags the capabilities they can break as stale. A project with no profile has nothing to flag. Never throws; a fault leaves the
 * profile as it was (the next run proves it again anyway).
 */
export async function markProfileStale(deps: { store: Store; now: () => number }, input: { orgId: OrgId; project: string; classes: readonly SetupDriftClass[]; changedFiles?: readonly string[] }): Promise<ReverifyResult["stale"]> {
  try {
    let stale: ReverifyResult["stale"] = [];
    await changeProjectProfile(deps.store, input.orgId, input.project, (current) => {
      if (current === undefined) return undefined;
      const result = reverifyProfile({ profile: current, classes: input.classes, ...(input.changedFiles === undefined ? {} : { changedFiles: input.changedFiles }), now: new Date(deps.now()).toISOString() });
      stale = result.stale;
      return result.changed ? result.profile : undefined;
    });
    return stale;
  } catch {
    return [];
  }
}

/** The drift check's answer, applied: only a change that was told apart (it names its classes) flags anything; "none" and "unknown" leave the profile as it is. */
export async function markProfileStaleOnDrift(deps: { store: Store; now: () => number }, input: { orgId: OrgId; project: string; drift: SetupDrift }): Promise<void> {
  if (input.drift.drift === "changed") await markProfileStale(deps, { orgId: input.orgId, project: input.project, classes: input.drift.classes });
}
