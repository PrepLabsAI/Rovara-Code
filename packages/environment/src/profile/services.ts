// AUTO-SERVICES: what a unit's own files say it needs to run its checks (a database, a cache, AWS services), from the SAME dependency detectors the setup draft runs (`env-detect`: compose, CI, env files, ORM and
// framework settings, SDK calls, drivers, test fixtures, infrastructure files), plus the unit's migration command. Pure over the detection it is given: the caller runs the detectors (guarded) and passes the result.
// Candidates are kept as the contract lists them; whether Rovara can start each is the broker's question at dispatch (the signed catalog). Notes are fixed words, never repository text.
import type { UnitServices } from "@agentx/contracts";
import type { Detection } from "../env-detect/types.js";
import { listableDependencies } from "../env-detect/wire.js";
import type { RepositoryReader } from "../reader.js";
import { detectMigrate } from "./migrate.js";

const FAMILY_WORDS = (family: string): string => family.replace(/^aws:/u, "AWS ");

/** Only a dependency a file declares or the code uses is started on its own: a driver listed in a manifest, with nothing that configures or reaches it, is not (a false start would only make a check fail on a service it never used). */
export const STARTS_ON_ITS_OWN: ReadonlySet<string> = new Set(["declared", "used"]);

/** The unit's services as the profile keeps them: undefined when the detectors could not run (nothing is known, so nothing is said). */
export async function readUnitServices(view: RepositoryReader, detection: Detection | undefined): Promise<UnitServices | undefined> {
  if (detection === undefined) return undefined;
  const listed = listableDependencies(detection.dependencies ?? [], 0);
  const notes: string[] = [];
  for (const item of listed.dependencies) {
    if (item.hints.fakedByTests === true) notes.push(`${FAMILY_WORDS(item.family)}: the tests fake it themselves, so Rovara does not start it.`);
    else if (item.hints.testcontainers === true) notes.push(`${FAMILY_WORDS(item.family)}: the tests start it themselves with Testcontainers, which cannot run inside Rovara.`);
    else if (!STARTS_ON_ITS_OWN.has(item.strength)) notes.push(`${FAMILY_WORDS(item.family)}: only a driver in a manifest names it, with nothing that configures it, so Rovara does not start it.`);
  }
  if (listed.note !== undefined) notes.push(listed.note);
  const migrate = await detectMigrate(view);
  notes.push(...migrate.notes);
  return { candidates: listed.dependencies, notes: [...new Set(notes)].slice(0, 20), ...(migrate.migrate === undefined ? {} : { migrate: migrate.migrate }) };
}
