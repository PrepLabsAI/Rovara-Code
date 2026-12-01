// The gateway client package's version ledger. The release guard compares package versions (a Cloud build holds one, the live gateway runs one), so a
// version must move whenever the package's source does. `versions.json` lists every released version with the hash of the source it was cut from;
// tests/contract/gateway-client-version.test.ts fails when the source no longer matches the newest line, so a change cannot land without a new version.
//
//   npx tsx scripts/gateway-client-version.ts          prints the source hash, the package version and the ledger line to add
//
// The hash covers what a consumer receives: package.json without its version, tsconfig.json, src/** and contracts/**, each file's path and bytes, in path order.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const GATEWAY_CLIENT_PACKAGE = "packages/gateway-client";
export const VERSION_LEDGER = `${GATEWAY_CLIENT_PACKAGE}/versions.json`;

function files(directory: string, base: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).sort().flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path, base) : [relative(base, path)];
  });
}

/** The sha256 of the package's source (see the header), read from the checkout at `root`. */
export function gatewayClientSourceHash(root: string): string {
  const directory = join(root, GATEWAY_CLIENT_PACKAGE);
  const hash = createHash("sha256");
  const add = (path: string, bytes: Buffer | string): void => { hash.update(`${path}\0${createHash("sha256").update(bytes).digest("hex")}\n`); };
  const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as Record<string, unknown>;
  delete manifest.version;
  add("package.json", JSON.stringify(manifest));
  add("tsconfig.json", readFileSync(join(directory, "tsconfig.json")));
  for (const folder of ["src", "contracts"]) for (const path of files(join(directory, folder), directory)) add(path, readFileSync(join(directory, path)));
  return hash.digest("hex");
}

export function readLedger(root: string): Record<string, string> {
  return JSON.parse(readFileSync(join(root, VERSION_LEDGER), "utf8")) as Record<string, string>;
}

export function packageVersion(root: string): string {
  return (JSON.parse(readFileSync(join(root, GATEWAY_CLIENT_PACKAGE, "package.json"), "utf8")) as { version: string }).version;
}

export function main(root: string): number {
  const version = packageVersion(root);
  const hash = gatewayClientSourceHash(root);
  const ledger = readLedger(root);
  console.log(`package version ${version}, source sha256 ${hash}`);
  if (ledger[version] === hash) console.log("the ledger already has this version with this source: nothing to do");
  else console.log(`bump "version" in ${GATEWAY_CLIENT_PACKAGE}/package.json if the source changed, then add to ${VERSION_LEDGER}:\n  "<new version>": "${hash}"`);
  return 0;
}

if (process.argv[1] !== undefined && relative(fileURLToPath(import.meta.url), process.argv[1]) === "") process.exitCode = main(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
