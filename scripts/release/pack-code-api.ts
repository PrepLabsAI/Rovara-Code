import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// scripts/release/pack-code-api.ts -> repo root is two levels up, same as pack-cli.ts.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_PACKAGE_DIR = join(REPO_ROOT, "packages/code-api");
// The same licence files the CLI package carries (pack-cli.ts), copied byte for byte from the repository root.
const LICENSE_FILES = ["LICENSE", "LICENSE-APACHE", "RELICENSED.md"] as const;
// The release tag's shape (release.yml triggers on v[0-9]+.[0-9]+.[0-9]+): a plain version, no pre-release or build part.
// The only name this script may pack. The repository's npm Trusted Publisher also covers the CLI's name, so a manifest whose name drifted must stop here, not publish under another name.
const PACKAGE_NAME = "@preplabsai/rovara-code-api";
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;

export interface PackCodeApiInput {
  /** The release version, from the tag without its leading v. */
  version: string;
  out: string;
  /** The package folder; defaults to packages/code-api. A test passes a copy it built itself. */
  packageDir?: string;
  /** List what would be packed and write no tarball. */
  dryRun?: boolean;
}

export interface PackCodeApiResult {
  /** The tarball path; undefined for a dry run. */
  tarball?: string;
  /** Every path in the tarball, as `npm pack --json` lists them. */
  files: string[];
}

interface SourceManifest {
  name?: string;
  description?: string;
  type?: string;
  license?: string;
  homepage?: string;
  repository?: unknown;
  publishConfig?: unknown;
  sideEffects?: boolean;
  exports?: unknown;
  types?: string;
  files?: string[];
  peerDependencies?: Record<string, string>;
}

/** Every path under `dir` (files only, folders walked), relative to `dir` with `/` separators, sorted. */
async function walk(dir: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...(await walk(dir, relative)));
    else found.push(relative);
  }
  return found.sort();
}

/** Every built .js and .d.ts of dist/ that has a source file in src/ (dist/index.js for src/index.ts, dist/events/index.js for src/events/index.ts), relative to dist/. A file left in dist/ by a deleted source, or a declaration map (src/ is not shipped) or the build-info file, is not listed. */
async function builtFiles(packageDir: string): Promise<string[]> {
  const names = new Set((await walk(join(packageDir, "src"))).filter((file) => file.endsWith(".ts")).map((file) => file.slice(0, -".ts".length)));
  return (await walk(join(packageDir, "dist")))
    .filter((file) => {
      const match = /^(.+?)(?:\.d\.ts|\.js)$/u.exec(file);
      return match !== null && names.has(match[1]!);
    })
    .sort();
}

/**
 * Builds the publishable npm package for the Code API: the package's own manifest with the release version, its built dist/ (JavaScript and types only), its README and the
 * repository's licence files, then packs it with `npm pack` (or lists what it would pack, for a dry run). The version comes from the release tag, as the CLI's does; the
 * folder's own package.json keeps 0.1.0 because the workspace links the package at that exact version, and stays `private` so a hand `npm publish` in the folder cannot work: the manifest written here never carries that flag.
 */
export async function packCodeApi(input: PackCodeApiInput): Promise<PackCodeApiResult> {
  if (!VERSION_PATTERN.test(input.version)) throw new Error(`version must be a plain x.y.z version, got "${input.version}"`);
  const packageDir = resolve(input.packageDir ?? DEFAULT_PACKAGE_DIR);
  const out = resolve(input.out);
  const stageDir = join(out, "package");
  const source = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as SourceManifest;
  if (source.name !== PACKAGE_NAME) throw new Error(`packages/code-api/package.json is named "${source.name}"; this script packs only ${PACKAGE_NAME}`);
  const dist = join(packageDir, "dist");
  const built = await stat(join(dist, "index.js")).then(() => true, () => false);
  if (!built) throw new Error(`${dist} has no index.js: run npm run build first`);

  // Rerunning into the same --out must not leave files of an earlier attempt in the new package.
  await rm(stageDir, { recursive: true, force: true });
  await mkdir(join(stageDir, "dist"), { recursive: true });
  // The declaration maps are not shipped, so the comment that names one (`//# sourceMappingURL=index.d.ts.map`) is stripped: it would point at nothing.
  for (const file of await builtFiles(packageDir)) {
    const text = await readFile(join(dist, file), "utf8");
    await mkdir(dirname(join(stageDir, "dist", file)), { recursive: true });
    await writeFile(join(stageDir, "dist", file), text.replace(/^\/\/# sourceMappingURL=.*(?:\r?\n|$)/gmu, ""), "utf8");
  }
  // Named fields, not a spread of the source manifest: nothing a workspace adds later (scripts, dev dependencies, a private flag) reaches npm unless it is listed here.
  const manifest = {
    name: source.name,
    version: input.version,
    description: source.description,
    type: source.type,
    license: source.license,
    homepage: source.homepage,
    repository: source.repository,
    publishConfig: source.publishConfig,
    sideEffects: source.sideEffects,
    exports: source.exports,
    types: source.types,
    files: source.files,
    peerDependencies: source.peerDependencies,
  };
  await writeFile(join(stageDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await copyFile(join(packageDir, "README.md"), join(stageDir, "README.md"));
  // copyFile, not read-and-write, so each licence file is byte for byte the repository root's.
  for (const file of LICENSE_FILES) await copyFile(join(REPO_ROOT, file), join(stageDir, file));

  // --json puts the file list on stdout; the human summary goes to stderr. --ignore-scripts: nothing in the staged folder runs.
  const { stdout } = await execFileAsync("npm", ["pack", "--json", "--ignore-scripts", ...(input.dryRun === true ? ["--dry-run"] : ["--pack-destination", out])], { cwd: stageDir });
  const [listing] = JSON.parse(stdout) as Array<{ filename?: string; files?: Array<{ path: string }> }>;
  if (listing?.files === undefined) throw new Error("npm pack did not print its file list");
  const files = listing.files.map((file) => file.path).sort();
  if (input.dryRun === true) return { files };
  if (!listing.filename) throw new Error("npm pack did not print a tarball filename");
  return { tarball: join(out, listing.filename), files };
}

function usage(): string {
  return "Usage: tsx scripts/release/pack-code-api.ts --version <x.y.z> --out <dir>\n";
}

export interface PackCodeApiArgs {
  version: string;
  out: string;
}

export function parsePackCodeApiArgs(argv: readonly string[]): PackCodeApiArgs {
  const consumed = new Set<number>();
  const valueAfter = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    if (index < 0) return undefined;
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    consumed.add(index);
    consumed.add(index + 1);
    return value;
  };
  const known = new Set(["--version", "--out", "--help"]);
  for (const argument of argv) {
    if (argument.startsWith("--") && !known.has(argument)) throw new Error(`unknown option ${argument}`);
  }
  const version = valueAfter("--version");
  const out = valueAfter("--out");
  if (version === undefined) throw new Error("--version is required");
  if (out === undefined) throw new Error("--out is required");
  const stray = argv.filter((argument, index) => !consumed.has(index) && argument !== "--help");
  if (stray.length > 0) throw new Error(`unexpected argument ${stray[0]}`);
  return { version, out };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--help")) {
    process.stdout.write(usage());
  } else {
    try {
      const args = parsePackCodeApiArgs(process.argv.slice(2));
      packCodeApi({ version: args.version, out: resolve(args.out) })
        .then((result) => {
          process.stdout.write(`wrote ${result.tarball}\n`);
        })
        .catch((error: unknown) => {
          process.stderr.write(`release pack-code-api failed: ${error instanceof Error ? error.message : String(error)}\n`);
          process.exitCode = 1;
        });
    } catch (error) {
      process.stderr.write(`release pack-code-api failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
}
