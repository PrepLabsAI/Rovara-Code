// ONE-PLAN 1210, M6b (PLAN.md section 6.3 "units on first touch", Appendix B.5 "Monorepo"): the UNITS of a repository, read from its own files. A small repository is one unit (its top). A monorepo has one unit per package folder
// that holds a manifest, found from the workspace declarations (JS workspaces and pnpm, go.work, Cargo, Gradle `include`, uv) and from the manifests themselves (at most 3 deep, outside dependency and build folders).
// Pure over the bounded reader; nothing runs. A unit's DEPENDENTS (the other packages of a JS workspace that depend on it) are read from the manifests, so a change in a shared package affects what uses it.
import { ownEntries, ownGet, parseSafeYaml } from "../safe-yaml.js";
import type { RepositoryReader } from "../reader.js";

export const UNITS_MAX = 24;
const SKIPPED = new Set(["node_modules", "vendor", "dist", "build", "target", "testdata", "fixtures", ".git", "third_party", "__pycache__"]);
const SAFE_FOLDER = /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/u;

/** manifest file -> the language it says. */
const MANIFEST_LANGUAGE: ReadonlyArray<{ test: RegExp; language: string }> = [
  { test: /^package\.json$/u, language: "javascript" }, { test: /^(?:pyproject\.toml|requirements\.txt|setup\.py|Pipfile)$/u, language: "python" }, { test: /^go\.mod$/u, language: "go" },
  { test: /^(?:pom\.xml|build\.gradle|build\.gradle\.kts)$/u, language: "java" }, { test: /^Cargo\.toml$/u, language: "rust" }, { test: /^Gemfile$/u, language: "ruby" }, { test: /^composer\.json$/u, language: "php" },
  { test: /\.(?:csproj|fsproj)$/u, language: "dotnet" },
];

export type RepoUnit = {
  /** "." for the repository's top, else the folder below it. */
  path: string;
  language: string[];
  /** The other units that depend on this one (JS workspaces): a change here affects them. */
  dependents: string[];
};

const join = (folder: string, name: string): string => (folder === "." ? name : `${folder}/${name}`);

function manifestFolders(paths: readonly string[]): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const path of paths) {
    const parts = path.split("/");
    const name = parts.pop() ?? "";
    const folder = parts.length === 0 ? "." : parts.join("/");
    const entry = MANIFEST_LANGUAGE.find((candidate) => candidate.test.test(name));
    if (entry === undefined || parts.length > 3 || parts.some((part) => SKIPPED.has(part) || part.startsWith(".")) || (folder !== "." && !SAFE_FOLDER.test(folder))) continue;
    const languages = found.get(folder) ?? new Set<string>();
    languages.add(entry.language);
    found.set(folder, languages);
  }
  return found;
}

/** A workspace glob (`packages/*`, `apps/web`, `libs/**`) as the folders of `known` it names. A folder outside the manifests that were found is never invented. */
function expandGlob(glob: string, known: readonly string[]): string[] {
  const cleaned = glob.replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (cleaned === "" || cleaned.startsWith("!") || cleaned.includes("..")) return [];
  const pattern = new RegExp(`^${cleaned.split("/").map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]+" : part.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, "[^/]*"))).join("/")}$`, "u");
  return known.filter((folder) => pattern.test(folder));
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 60) : []);

async function goWorkMembers(reader: RepositoryReader): Promise<string[]> {
  if (!reader.paths.includes("go.work")) return [];
  const text = (await reader.read("go.work")) ?? "";
  return [...text.matchAll(/^\s*(?:use\s+)?(\.\/[\w./@+-]+)\s*$/gmu)].map((match) => match[1] ?? "");
}

/** The `members = [...]` of a Cargo.toml or pyproject.toml (uv). */
async function manifestMembers(reader: RepositoryReader): Promise<string[]> {
  const out: string[] = [];
  for (const file of ["Cargo.toml", "pyproject.toml"].filter((path) => reader.paths.includes(path))) {
    const text = (await reader.read(file)) ?? "";
    const members = /^\s*members\s*=\s*\[([^\]]*)\]/mu.exec(text)?.[1] ?? "";
    out.push(...[...members.matchAll(/"([^"]+)"/gu)].map((match) => match[1] ?? ""));
  }
  return out;
}

async function gradleMembers(reader: RepositoryReader): Promise<string[]> {
  const settings = reader.paths.find((path) => path === "settings.gradle" || path === "settings.gradle.kts");
  if (settings === undefined) return [];
  return [...((await reader.read(settings)) ?? "").matchAll(/["']:([\w:-]+)["']/gu)].map((match) => (match[1] ?? "").replace(/:/gu, "/"));
}

/** The workspace folders a package.json, pnpm-workspace.yaml, go.work, Cargo.toml, settings.gradle or uv table declares, as globs or paths. */
async function declaredWorkspaces(reader: RepositoryReader): Promise<string[]> {
  const out: string[] = [];
  if (reader.paths.includes("package.json")) {
    try {
      const workspaces = ownGet(JSON.parse((await reader.read("package.json")) ?? "null") as unknown, "workspaces");
      out.push(...strings(Array.isArray(workspaces) ? workspaces : ownGet(workspaces, "packages")));
    } catch { /* a package.json that does not read declares nothing */ }
  }
  if (reader.paths.includes("pnpm-workspace.yaml")) {
    const parsed = parseSafeYaml((await reader.read("pnpm-workspace.yaml")) ?? "");
    if (parsed.ok) out.push(...strings(ownGet(parsed.value.toPlain(parsed.value.document.contents), "packages")));
  }
  out.push(...(await goWorkMembers(reader)), ...(await manifestMembers(reader)), ...(await gradleMembers(reader)));
  return out;
}

async function packageNameAndDeps(reader: RepositoryReader, folder: string): Promise<{ name?: string; deps: string[] }> {
  const file = join(folder, "package.json");
  if (!reader.paths.includes(file)) return { deps: [] };
  try {
    const manifest = JSON.parse((await reader.read(file)) ?? "null") as unknown;
    const name = ownGet(manifest, "name");
    const deps = ["dependencies", "devDependencies", "peerDependencies"].flatMap((key) => ownEntries(ownGet(manifest, key)).map(([dependency]) => dependency));
    return { ...(typeof name === "string" ? { name } : {}), deps };
  } catch { return { deps: [] }; }
}

/** Who depends on whom among the JS packages of the repository: unit path -> the unit paths that list its package name as a dependency. */
async function dependentsOf(reader: RepositoryReader, folders: readonly string[]): Promise<Map<string, string[]>> {
  const read = await Promise.all(folders.map(async (folder) => ({ folder, ...await packageNameAndDeps(reader, folder) })));
  const byName = new Map(read.flatMap((entry) => (entry.name === undefined ? [] : [[entry.name, entry.folder] as const])));
  const dependents = new Map<string, string[]>();
  for (const entry of read) {
    for (const dependency of entry.deps) {
      const target = byName.get(dependency);
      if (target !== undefined && target !== entry.folder) dependents.set(target, [...new Set([...(dependents.get(target) ?? []), entry.folder])]);
    }
  }
  return dependents;
}

/**
 * The units of the repository. The top is always one (even with no manifest: a docs folder is still a repository). When a workspace is declared, its members are the units; otherwise every folder that holds a manifest is one.
 * At most `UNITS_MAX`, the top first. A repository with no sub-manifests is one unit.
 */
export async function detectUnits(reader: RepositoryReader): Promise<RepoUnit[]> {
  const manifests = manifestFolders(reader.paths);
  const known = [...manifests.keys()].filter((folder) => folder !== ".");
  const declared = (await declaredWorkspaces(reader)).flatMap((glob) => expandGlob(glob, known));
  const folders = [...new Set(declared.length > 0 ? declared : known)].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)).slice(0, UNITS_MAX - 1);
  const all = [".", ...folders];
  const dependents = await dependentsOf(reader, all);
  return all.map((path) => ({ path, language: [...(manifests.get(path) ?? [])].sort(), dependents: (dependents.get(path) ?? []).sort() }));
}

/** The unit a repository-relative path belongs to: the deepest unit folder that contains it, else the top. */
export function unitOfPath(units: readonly Pick<RepoUnit, "path">[], file: string): string {
  const inside = units.filter((unit) => unit.path !== "." && (file === unit.path || file.startsWith(`${unit.path}/`))).sort((a, b) => b.path.length - a.path.length);
  return inside[0]?.path ?? ".";
}

/**
 * The units a change AFFECTS: the units its files are in, and everything that depends on them, however far (a shared package's dependents, theirs in turn). A file of the top that no unit owns affects the top only: root files
 * (a lock file, the CI folder) are named by the caller as `rootAffectsAll`, which then adds every unit.
 */
export function affectedUnits(units: readonly RepoUnit[], changedFiles: readonly string[], options: { rootAffectsAll?: boolean } = {}): string[] {
  const affected = new Set(changedFiles.map((file) => unitOfPath(units, file)));
  if (options.rootAffectsAll === true && affected.has(".")) for (const unit of units) affected.add(unit.path);
  const byPath = new Map(units.map((unit) => [unit.path, unit] as const));
  const queue = [...affected];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const dependent of byPath.get(next)?.dependents ?? []) if (!affected.has(dependent)) { affected.add(dependent); queue.push(dependent); }
  }
  return [...affected].sort();
}

/** A reader that sees one folder as if it were the repository's top (paths cut, reads forwarded). */
export function underFolder(reader: RepositoryReader, folder: string): RepositoryReader {
  if (folder === ".") return reader;
  const prefix = `${folder}/`;
  return {
    paths: reader.paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length)),
    ...(reader.truncated === true ? { truncated: true } : {}),
    ...(reader.budgetExhausted === undefined ? {} : { budgetExhausted: () => reader.budgetExhausted!() }),
    read: (path) => reader.read(`${prefix}${path}`),
    ...(reader.prefetch === undefined ? {} : { prefetch: (paths: readonly string[]) => reader.prefetch!(paths.map((path) => `${prefix}${path}`)) }),
  };
}
