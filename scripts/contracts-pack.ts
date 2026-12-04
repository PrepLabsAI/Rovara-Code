// Packs packages/contracts (with packages/code-api, which it imports) into ONE tarball (`npm pack`), the package `@preplabsai/rovara-contracts`, whose bytes depend only on the two packages'
// source, the Code commit named in it, the Node and TypeScript versions: build it twice, anywhere, and the sha256 is the same. It is NOT published (owner decision, 2026-12-03: the
// same method as the gateway client). The settings service (Rovara Cloud) vendors the unpacked tree and its CI rebuilds the tarball from a public clone at the commit the record names and compares
// every file (`contracts:verify` there). Same method as scripts/gateway-client-pack.ts.
//
//   npx tsx scripts/contracts-pack.ts --out <empty dir> [--code-sha <40 hex>]
//
// Writes into --out:  preplabsai-rovara-contracts-<version>.tgz, contracts.sha256 (sha256sum format) and contracts.json (the record: name, version, Code sha, file, sha256, bytes, packed files,
// the Node and TypeScript versions). Without --code-sha it uses HEAD and refuses a tree that has uncommitted changes under the two packages.
//
// What is in the package, and how the bytes stay the same:
//   - one tree: the contracts' modules are compiled to dist/<module>.js (+ .d.ts), code-api's to dist/code-api/. The source is copied into a fresh folder, the specifiers
//     "@preplabsai/rovara-code-api" and "@preplabsai/rovara-code-api/errors" become relative paths to that copy (so the package needs no second package), and the copy is compiled with the
//     repository's TypeScript, with no project build state and no declaration maps (their paths would name the build folder). Tests are not copied; neither is any non-TypeScript file.
//   - `exports`: the entries the contracts package has today (".", "./dns-helper", "./model-helper", ...), "./code-api" and "./code-api/errors", and "./*" (one module per file, by name), each with
//     types and default conditions. `sideEffects: false`. No `dependencies`: `zod` (a PEER, so the consumer's one zod, with its own configuration, builds every schema), `@aws-crypto/sha256-js` and
//     `typescript` (optional: only e2e-portable-source reads it) are peerDependencies.
//   - the manifest gets the name `@preplabsai/rovara-contracts` (Code's own workspace package keeps `@agentx/contracts`; the two names must not clash in a consumer that has both) and one added
//     field, `rovaraCodeSha`; `npm pack` writes the files in sorted order with fixed times and owners.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CONTRACTS_DIRECTORY = "packages/contracts";
export const CODE_API_DIRECTORY = "packages/code-api";
export const CONTRACTS_PACKAGE_NAME = "@preplabsai/rovara-contracts";
const CODE_API_SPECIFIER = /^@preplabsai\/rovara-code-api(\/errors)?$/u;
/** Where code-api's modules go inside the package's source (and so, dist). */
const CODE_API_FOLDER = "code-api";
const CODE_SHA = /^[0-9a-f]{40}$/u;
/** Peers the consumer installs once: the one zod matters most (see the header). */
const PEER_DEPENDENCIES = ["zod", "@aws-crypto/sha256-js", "typescript"] as const;

export interface ContractsPackRecord {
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

export class ContractsPackError extends Error {}

const sha256Of = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

/** The npm that belongs to the Node running this (the toolchain's, in CI the one setup-node installed). */
function npmCommand(): string {
  const beside = join(dirname(process.execPath), "npm");
  return existsSync(beside) ? beside : "npm";
}

function headSha(root: string): string {
  const git = (args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const sha = git(["rev-parse", "HEAD"]);
  // The sha inside the tarball must name what is in it: any change under the two packages (or the base tsconfig they extend) is refused.
  if (git(["status", "--porcelain", "--untracked-files=all", "--", CONTRACTS_DIRECTORY, CODE_API_DIRECTORY, "tsconfig.base.json"]) !== "") throw new ContractsPackError("the contracts or code-api package has uncommitted changes: commit them, or name the Code commit with --code-sha");
  return sha;
}

/** Every `.ts` file under `folder` that is not a test, by path relative to it (posix, sorted). */
function sourcesUnder(folder: string, prefix = ""): string[] {
  return readdirSync(join(folder, prefix), { withFileTypes: true }).flatMap((entry) => {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) return sourcesUnder(folder, path);
    return entry.isFile() && path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  }).sort();
}

/** `source` with the code-api specifiers turned into the relative path, from `file` (under src/), to the copy of code-api at src/code-api/. */
export function relinkCodeApi(file: string, source: string): string {
  return source.replace(/(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(["'])([^"']+)\2/gu, (whole, lead: string, quote: string, specifier: string) => {
    const match = CODE_API_SPECIFIER.exec(specifier);
    if (match === null) {
      if (specifier.startsWith("@preplabsai/rovara-code-api")) throw new ContractsPackError(`${file} imports ${specifier}, which the package does not carry`);
      return whole;
    }
    const target = posix.relative(posix.dirname(file), `${CODE_API_FOLDER}/${match[1] === undefined ? "index" : "errors"}.js`);
    return `${lead}${quote}${target.startsWith(".") ? target : `./${target}`}${quote}`;
  });
}

/** The merged source tree (contracts' src, code-api's under src/code-api/), written into `to` with the code-api specifiers relinked. */
function stageSources(root: string, to: string): string[] {
  const staged: string[] = [];
  for (const [directory, prefix] of [[CONTRACTS_DIRECTORY, ""], [CODE_API_DIRECTORY, `${CODE_API_FOLDER}/`]] as const) {
    const from = join(root, directory, "src");
    for (const file of sourcesUnder(from)) {
      const path = `${prefix}${file}`;
      if (staged.includes(path)) throw new ContractsPackError(`${path} is in both packages`);
      mkdirSync(dirname(join(to, path)), { recursive: true });
      writeFileSync(join(to, path), relinkCodeApi(path, readFileSync(join(from, file), "utf8")));
      staged.push(path);
    }
  }
  return staged;
}

/** The `exports` map: the contracts package's own named entries, code-api's two, and one module per file. */
function exportsMap(contracts: Record<string, unknown>): Record<string, unknown> {
  const entry = (target: string): { types: string; default: string } => ({ types: target.replace(/\.js$/u, ".d.ts"), default: target });
  const own = Object.entries(contracts.exports as Record<string, string>).map(([subpath, target]): [string, unknown] => [subpath, entry(target)]);
  const entries: Array<[string, unknown]> = [
    ...own,
    [`./${CODE_API_FOLDER}`, entry(`./dist/${CODE_API_FOLDER}/index.js`)],
    [`./${CODE_API_FOLDER}/errors`, entry(`./dist/${CODE_API_FOLDER}/errors.js`)],
    ["./*", { types: "./dist/*.d.ts", default: "./dist/*.js" }],
    ["./package.json", "./package.json"],
  ];
  return Object.fromEntries(entries);
}

/** The package's manifest: what a consumer reads. No scripts, no dependencies, the peers of the two source packages, and `rovaraCodeSha` right after `version`. */
function manifestFor(root: string, sha: string): Record<string, unknown> {
  const contracts = readJson(join(root, CONTRACTS_DIRECTORY, "package.json"));
  const codeApi = readJson(join(root, CODE_API_DIRECTORY, "package.json"));
  if (typeof contracts.version !== "string") throw new ContractsPackError("the contracts manifest has no version");
  const declared = { ...(contracts.dependencies as Record<string, string>), ...(codeApi.peerDependencies as Record<string, string>) };
  const peers = Object.fromEntries(PEER_DEPENDENCIES.map((name) => [name, declared[name] === undefined ? undefined : `^${declared[name].replace(/^\^/u, "")}`]));
  for (const [name, range] of Object.entries(peers)) if (range === undefined) throw new ContractsPackError(`neither package declares ${name}`);
  return {
    name: CONTRACTS_PACKAGE_NAME,
    version: contracts.version,
    rovaraCodeSha: sha,
    description: "The shared contracts of Rovara Code and Rovara Cloud: the schemas, constants and sentences both read, one module per file, with the Code API package's own contracts under code-api.",
    private: true,
    license: "MIT",
    homepage: "https://rovara-dev.github.io/",
    repository: { type: "git", url: "git+https://github.com/PrepLabsAI/Rovara-Code.git", directory: CONTRACTS_DIRECTORY },
    type: "module",
    exports: exportsMap(contracts),
    types: "./dist/index.d.ts",
    files: ["dist"],
    sideEffects: false,
    peerDependencies: peers,
    peerDependenciesMeta: { typescript: { optional: true } },
  };
}

/** Builds and packs the two packages from `root` into the empty (or new) `outDir`. */
export function packContracts(root: string, outDir: string, codeSha?: string): ContractsPackRecord {
  if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new ContractsPackError("the output directory is not empty");
  const sha = codeSha ?? headSha(root);
  if (!CODE_SHA.test(sha)) throw new ContractsPackError("the Code commit must be 40 lowercase hex characters");
  const work = mkdtempSync(join(tmpdir(), "contracts-pack-"));
  try {
    const pkg = join(work, "package");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(work, "tsconfig.base.json"), readFileSync(join(root, "tsconfig.base.json")));
    stageSources(root, join(pkg, "src"));
    // The compile needs to know the files are ES modules; the manifest a consumer reads is written after it.
    writeFileSync(join(pkg, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
    writeFileSync(join(pkg, "tsconfig.json"), `${JSON.stringify({ extends: "../tsconfig.base.json", compilerOptions: { rootDir: "src", outDir: "dist", types: ["node"] }, include: ["src/**/*.ts"] }, null, 2)}\n`);
    // The checkout's install, linked where npm would put it (zod, @types/node, typescript, @aws-crypto): the compile reads the same versions the repository does.
    symlinkSync(resolve(root, "node_modules"), join(work, "node_modules"));
    const tsc = join(root, "node_modules/typescript/bin/tsc");
    const compiled = spawnSync(process.execPath, [tsc, "-p", join(pkg, "tsconfig.json"), "--composite", "false", "--incremental", "false", "--declarationMap", "false", "--pretty", "false"], { cwd: pkg, encoding: "utf8" });
    if (compiled.status !== 0) throw new ContractsPackError(`the package did not compile: ${compiled.stdout}${compiled.stderr}`);
    rmSync(join(pkg, "src"), { recursive: true, force: true });
    rmSync(join(pkg, "tsconfig.json"));
    const manifest = manifestFor(root, sha);
    writeFileSync(join(pkg, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    mkdirSync(outDir, { recursive: true });
    const packed = spawnSync(npmCommand(), ["pack", "--json", "--ignore-scripts", "--pack-destination", resolve(outDir)], { cwd: pkg, encoding: "utf8", env: { ...process.env, npm_config_update_notifier: "false", npm_config_audit: "false", npm_config_fund: "false", npm_config_loglevel: "error" } });
    if (packed.status !== 0) throw new ContractsPackError(`npm pack failed: ${packed.stderr}`);
    const [entry] = JSON.parse(packed.stdout) as Array<{ filename: string; files: Array<{ path: string }> }>;
    if (entry === undefined) throw new ContractsPackError("npm pack named no file");
    const data = readFileSync(join(outDir, entry.filename));
    const record: ContractsPackRecord = {
      name: CONTRACTS_PACKAGE_NAME, version: manifest.version as string, rovaraCodeSha: sha, file: entry.filename, sha256: sha256Of(data), bytes: data.byteLength,
      files: entry.files.map((file) => file.path).sort(), node: process.version, typescript: (readJson(join(root, "node_modules/typescript/package.json")) as { version: string }).version,
    };
    writeFileSync(join(outDir, "contracts.sha256"), `${record.sha256}  ${record.file}\n`);
    writeFileSync(join(outDir, "contracts.json"), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const USAGE = "usage: contracts-pack.ts --out <empty dir> [--code-sha <40 hex>]";

export function main(argv: readonly string[], root: string): number {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if ((key !== "--out" && key !== "--code-sha") || value === undefined || options.has(key)) { console.error(USAGE); return 2; }
    options.set(key, value);
  }
  const out = options.get("--out");
  if (out === undefined) { console.error(USAGE); return 2; }
  try {
    const record = packContracts(root, out, options.get("--code-sha"));
    console.log(`${record.file} sha256 ${record.sha256} code ${record.rovaraCodeSha} (${statSync(join(out, record.file)).size} bytes)`);
    return 0;
  } catch (error) {
    console.error(error instanceof ContractsPackError ? error.message : "the contracts could not be packed");
    return 1;
  }
}

if (process.argv[1] !== undefined && relative(fileURLToPath(import.meta.url), process.argv[1]) === "") process.exitCode = main(process.argv.slice(2), resolve(dirname(fileURLToPath(import.meta.url)), ".."));
