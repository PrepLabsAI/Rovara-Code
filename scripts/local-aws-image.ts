// Rovara local AWS (the emulator image): the one step after the build, switching the image ON. The build (infra/lib/local-aws-image-build.ts) prints the image's index digest; this writes it into the starter list
// (packages/contracts/src/owner-starter-images.ts `HOSTED_AWS_EMULATOR_DIGEST`, a guard file: the change is reviewed). With a digest set, the hosted starter list holds the emulator in EVERY stage (beta and production
// share the constant): the mirror's repository, the worker's boot pull, the hosted catalog and the proof lines are all made from it.
//
//   npx tsx scripts/local-aws-image.ts pin <64 lower-case hex characters, no sha256: prefix>
//   npx tsx scripts/local-aws-image.ts pin --check        (exit 0 when a digest is pinned, 1 when not)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export const STARTER_IMAGES_FILE = fileURLToPath(new URL("../packages/contracts/src/owner-starter-images.ts", import.meta.url));
const DIGEST_LINE = /^export const HOSTED_AWS_EMULATOR_DIGEST: string \| undefined = (undefined|"[a-f0-9]{64}");$/mu;

/** The source with the digest set. Throws on a digest that is not 64 lower-case hex characters, or a file whose digest line is not the one this reads. */
export function pinDigestSource(source: string, digest: string): string {
  if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("the digest must be 64 lower-case hex characters, with no sha256: prefix");
  if (!DIGEST_LINE.test(source)) throw new Error("owner-starter-images.ts has no HOSTED_AWS_EMULATOR_DIGEST line in the form this script reads");
  return source.replace(DIGEST_LINE, `export const HOSTED_AWS_EMULATOR_DIGEST: string | undefined = "${digest}";`);
}

/** The digest the source pins, or undefined. */
export function pinnedDigestOf(source: string): string | undefined {
  const found = DIGEST_LINE.exec(source)?.[1];
  return found === undefined || found === "undefined" ? undefined : found.slice(1, -1);
}

export function main(argv: readonly string[], file: string = STARTER_IMAGES_FILE): number {
  const [command, value] = argv;
  try {
    if (command !== "pin" || value === undefined || argv.length !== 2) throw new Error("usage: local-aws-image.ts pin <digest> | pin --check");
    const source = readFileSync(file, "utf8");
    if (value === "--check") return pinnedDigestOf(source) === undefined ? 1 : 0;
    writeFileSync(file, pinDigestSource(source, value));
    console.log(`pinned ${value}: review the change (a guard file), then copy the image into the other account (scripts/test-services-mirror.ts --from-registry)`);
    return 0;
  } catch (error) {
    console.error(`local-aws-image: ${error instanceof Error ? error.message : "bad arguments"}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
