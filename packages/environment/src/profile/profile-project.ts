// ONE-PLAN 1210, M6b: the profile of a whole project (every unit of every repository), from what was read and what each unit's run proved. Units are found from the repository's own files and profiled on first touch:
// `only` limits a call to the units a task touches (the others keep what the previous profile says). Pure: the caller gives the reader, the scan, the proofs and the time.
import type { ProjectProfile, UnitProfile } from "@agentx/contracts";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import type { RepositoryReader } from "../reader.js";
import type { Detection } from "../env-detect/types.js";
import { buildUnitProfile, type ProfileContext, type UnitRun } from "./build-profile.js";
import { readUnit } from "./read-unit.js";
import { detectUnits } from "./units.js";

export type ProfileProjectInput = {
  projectId: string;
  /** The repository (one reader per repository; a project of several repositories is profiled once per repository and the units merged by the caller with `mergeUnits`). */
  reader: RepositoryReader;
  scan: Pick<ScanRepo, "ecosystems" | "install" | "checks" | "versions">;
  /** What each unit's run proved, by unit path. A unit with no entry has not been run: its capabilities read as missing with "run Get ready". */
  runs?: Readonly<Record<string, UnitRun>> | undefined;
  context: ProfileContext;
  now: string;
  previous?: ProjectProfile | undefined;
  /** Only these units (first touch). Without it, every unit. */
  only?: readonly string[] | undefined;
  servicesNeeded?: readonly string[] | undefined;
  /** AUTO-SERVICES: the guarded dependency detectors over a unit's view (see `readUnit`). Absent: the profile's services are left as they were. */
  detect?: ((view: RepositoryReader) => Promise<Detection | undefined>) | undefined;
};

/** Units the new profile replaces, kept in the previous profile's order; units it did not touch stay as they were. */
export function mergeUnits(previous: readonly UnitProfile[], fresh: readonly UnitProfile[]): UnitProfile[] {
  const byPath = new Map(fresh.map((unit) => [unit.path, unit] as const));
  const kept = previous.map((unit) => byPath.get(unit.path) ?? unit);
  return [...kept, ...fresh.filter((unit) => !previous.some((old) => old.path === unit.path))];
}

/** The project's profile. The version rises only when a unit's profile differs from the previous one (a re-run that proves the same things changes nothing). */
export async function profileProject(input: ProfileProjectInput): Promise<ProjectProfile> {
  const units = (await detectUnits(input.reader)).filter((unit) => input.only === undefined || input.only.includes(unit.path));
  const fresh: UnitProfile[] = [];
  for (const unit of units) {
    const reading = await readUnit({ reader: input.reader, unit, scan: input.scan, ...(input.servicesNeeded === undefined ? {} : { servicesNeeded: input.servicesNeeded }), ...(input.detect === undefined ? {} : { detect: input.detect }) });
    const before = input.previous?.units.find((entry) => entry.path === unit.path);
    fresh.push(buildUnitProfile(reading, input.runs?.[unit.path] ?? {}, input.context, before));
  }
  const merged = mergeUnits(input.previous?.units ?? [], fresh);
  const same = input.previous !== undefined && JSON.stringify(input.previous.units) === JSON.stringify(merged);
  return same ? input.previous! : { projectId: input.projectId, version: (input.previous?.version ?? 0) + 1, units: merged, updatedAt: input.now };
}
