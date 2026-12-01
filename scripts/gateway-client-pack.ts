// Packs packages/gateway-client into one tarball (`npm pack`) whose bytes depend only on the package's source, the Code commit named in it, the
// Node and TypeScript versions: build it twice, anywhere, and the sha256 is the same. The settings service vendors that tarball (it reads no Code
// at build time) and its CI rebuilds it from a public clone at the commit the tarball names and compares the bytes (`gateway-client:verify` there).
//
//   npx tsx scripts/gateway-client-pack.ts --out <empty dir> [--code-sha <40 hex>]
//
// Writes into --out:  preplabsai-rovara-gateway-client-<version>.tgz, gateway-client.sha256 (sha256sum format) and gateway-client.json (the record:
// name, version, Code sha, file, sha256, bytes, packed files, the Node and TypeScript versions). Without --code-sha it uses HEAD and refuses a tree that
// has uncommitted changes under the package (the sha inside the tarball must name what is in it).
//
// How the bytes stay the same: the package is copied (package.json, tsconfig.json, src, contracts, the base tsconfig) into a fresh folder and compiled there with
// the repository's TypeScript, with no project build state and no declaration maps (their paths would name the build folder); the manifest gets one
// added field, `rovaraCodeSha`; `npm pack` writes the files in sorted order with fixed times and owners.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const GATEWAY_CLIENT_DIRECTORY = "packages/gateway-client";
const CODE_SHA = /^[0-9a-f]{40}$/u;

export interface GatewayClientPackRecord {
  name: string;
  version: string;
  rovaraCodeSha: string;
  file: string;
  sha256: string;
  bytes: number;
  files: string[];
  node: string;
  typescript: string;
}

export class GatewayClientPackError extends Error {}

const sha256Of = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

/** The npm that belongs to the Node running this (the toolchain's, in CI the one setup-node installed). */
function npmCommand(): string {
  const beside = join(dirname(process.execPath), "npm");
  return existsSync(beside) ? beside : "npm";
}

function headSha(root: string): string {
  const git = (args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const sha = git(["rev-parse", "HEAD"]);
  // The sha inside the tarball must name what is in it: any change under the package (or the base tsconfig it extends) is refused.
  if (git(["status", "--porcelain", "--untracked-files=all", "--", GATEWAY_CLIENT_DIRECTORY, "tsconfig.base.json"]) !== "") throw new GatewayClientPackError("the gateway client package has uncommitted changes: commit them, or name the Code commit with --code-sha");
  return sha;
}

function copyPackage(root: string, work: string): void {
  const from = join(root, GATEWAY_CLIENT_DIRECTORY);
  const to = join(work, GATEWAY_CLIENT_DIRECTORY);
  mkdirSync(to, { recursive: true });
  cpSync(join(root, "tsconfig.base.json"), join(work, "tsconfig.base.json"));
  for (const file of ["package.json", "tsconfig.json"]) cpSync(join(from, file), join(to, file));
  cpSync(join(from, "src"), join(to, "src"), { recursive: true, filter: (path) => !path.endsWith(".test.ts") });
  // The contract files the package carries (the "pass" contract), copied as they are: the tarball holds the same bytes the repository does.
  if (existsSync(join(from, "contracts"))) cpSync(join(from, "contracts"), join(to, "contracts"), { recursive: true });
}

/** Builds and packs the package from `root` into the empty (or new) `outDir`. */
export function packGatewayClient(root: string, outDir: string, codeSha?: string): GatewayClientPackRecord {
  if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new GatewayClientPackError("the output directory is not empty");
  const sha = codeSha ?? headSha(root);
  if (!CODE_SHA.test(sha)) throw new GatewayClientPackError("the Code commit must be 40 lowercase hex characters");
  const work = mkdtempSync(join(tmpdir(), "gateway-client-pack-"));
  try {
    copyPackage(root, work);
    const pkg = join(work, GATEWAY_CLIENT_DIRECTORY);
    // @types/node comes from the checkout's install, linked where npm would put it; nothing else is linked.
    symlinkSync(resolve(root, "node_modules"), join(work, "node_modules"));
    const tsc = join(root, "node_modules/typescript/bin/tsc");
    const compiled = spawnSync(process.execPath, [tsc, "-p", join(pkg, "tsconfig.json"), "--composite", "false", "--incremental", "false", "--declarationMap", "false", "--pretty", "false"], { cwd: pkg, encoding: "utf8" });
    if (compiled.status !== 0) throw new GatewayClientPackError(`the package did not compile: ${compiled.stdout}${compiled.stderr}`);
    const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as Record<string, unknown>;
    if (typeof manifest.name !== "string" || typeof manifest.version !== "string") throw new GatewayClientPackError("the package manifest has no name or version");
    // `rovaraCodeSha` goes right after `version`, so the manifest's key order is fixed.
    const stamped = Object.fromEntries(Object.entries(manifest).flatMap(([key, value]) => (key === "version" ? [[key, value], ["rovaraCodeSha", sha]] : [[key, value]])));
    writeFileSync(join(pkg, "package.json"), `${JSON.stringify(stamped, null, 2)}\n`);
    mkdirSync(outDir, { recursive: true });
    const packed = spawnSync(npmCommand(), ["pack", "--json", "--ignore-scripts", "--pack-destination", resolve(outDir)], { cwd: pkg, encoding: "utf8", env: { ...process.env, npm_config_update_notifier: "false", npm_config_audit: "false", npm_config_fund: "false", npm_config_loglevel: "error" } });
    if (packed.status !== 0) throw new GatewayClientPackError(`npm pack failed: ${packed.stderr}`);
    const [entry] = JSON.parse(packed.stdout) as Array<{ filename: string; files: Array<{ path: string }> }>;
    if (entry === undefined) throw new GatewayClientPackError("npm pack named no file");
    const data = readFileSync(join(outDir, entry.filename));
    const record: GatewayClientPackRecord = {
      name: manifest.name, version: manifest.version, rovaraCodeSha: sha, file: entry.filename, sha256: sha256Of(data), bytes: data.byteLength,
      files: entry.files.map((file) => file.path).sort(), node: process.version, typescript: (JSON.parse(readFileSync(join(root, "node_modules/typescript/package.json"), "utf8")) as { version: string }).version,
    };
    writeFileSync(join(outDir, "gateway-client.sha256"), `${record.sha256}  ${record.file}\n`);
    writeFileSync(join(outDir, "gateway-client.json"), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function main(argv: readonly string[], root: string): number {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if ((key !== "--out" && key !== "--code-sha") || value === undefined || options.has(key)) { console.error("usage: gateway-client-pack.ts --out <empty dir> [--code-sha <40 hex>]"); return 2; }
    options.set(key, value);
  }
  const out = options.get("--out");
  if (out === undefined) { console.error("usage: gateway-client-pack.ts --out <empty dir> [--code-sha <40 hex>]"); return 2; }
  try {
    const record = packGatewayClient(root, out, options.get("--code-sha"));
    console.log(`${record.file} sha256 ${record.sha256} code ${record.rovaraCodeSha} (${statSync(join(out, record.file)).size} bytes)`);
    return 0;
  } catch (error) {
    console.error(error instanceof GatewayClientPackError ? error.message : "the gateway client could not be packed");
    return 1;
  }
}

if (process.argv[1] !== undefined && relative(fileURLToPath(import.meta.url), process.argv[1]) === "") process.exitCode = main(process.argv.slice(2), resolve(dirname(fileURLToPath(import.meta.url)), ".."));
