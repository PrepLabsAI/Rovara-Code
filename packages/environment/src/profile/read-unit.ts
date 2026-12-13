// ONE-PLAN 1210, M6b: what one unit's own files say, gathered into the `UnitReading` the profile is built from. Pure over the bounded reader: it runs nothing. The scan of the whole repository is filtered to the unit
// (a line or check is the unit's when its text is `cd <unit> && ...`; the top's own are the ones with no `cd`), the app start candidates and the repository's rules are read, the example env names are sorted three ways, and the
// unit is classed as an app, a library, a docs site or unknown. A service the unit needs is read from the compose files (the families of its images) and from what a caller already detected.
import { setupWatchClassOf } from "@agentx/contracts";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import { ownEntries, ownGet, parseSafeYaml } from "../safe-yaml.js";
import { readInOrder, type RepositoryReader } from "../reader.js";
import { readAppEnv, serviceMadeNames } from "./app-env.js";
import { readAuth, withAuthEnv } from "./auth-scan.js";
import { detectAppStart, type AppStartCandidate } from "./app-start.js";
import type { UnitReading } from "./build-profile.js";
import { readRepoRules, type RepoRules } from "./repo-rules.js";
import { readUnitServices } from "./services.js";
import type { Detection } from "../env-detect/types.js";
import { underFolder, type RepoUnit } from "./units.js";

type Scan = Pick<ScanRepo, "ecosystems" | "install" | "checks" | "versions">;

const cdPrefix = (folder: string): string => `cd ${folder} && `;
/** The scan of the whole repository as the unit's: its ecosystems, lines, checks and versions. The top keeps what has no `cd`; a folder keeps what runs in it. */
export function scanOfUnit(scan: Scan, folder: string): Scan {
  const mine = (text: string): boolean => (folder === "." ? !text.startsWith("cd ") : text.startsWith(cdPrefix(folder)));
  return {
    ecosystems: scan.ecosystems.filter((eco) => eco.folder === folder),
    install: scan.install.filter((line) => mine(line.text)),
    checks: scan.checks.filter((check) => mine(check.text)),
    versions: scan.versions.filter((version) => version.folder === folder),
  };
}

const IMAGE_FAMILIES: ReadonlyArray<{ family: string; image: RegExp }> = [
  { family: "postgres", image: /(?:^|\/)(?:postgres|postgis|timescaledb|pgvector)(?::|$|\/)/iu }, { family: "mysql", image: /(?:^|\/)(?:mysql|mariadb)(?::|$)/iu }, { family: "redis", image: /(?:^|\/)(?:redis|valkey)(?::|$)/iu },
  { family: "mongodb", image: /(?:^|\/)mongo(?:db)?(?::|$)/iu }, { family: "rabbitmq", image: /(?:^|\/)rabbitmq(?::|$)/iu }, { family: "kafka", image: /(?:^|\/)(?:kafka|redpanda)(?::|$|\/)/iu },
  { family: "elasticsearch", image: /(?:^|\/)(?:elasticsearch|opensearch)(?::|$|\/)/iu },
];
const COMPOSE_FILE = /^(?:docker-compose|compose)(?:\.[A-Za-z0-9_-]+)*\.ya?ml$/u;

/** The families of the databases and queues the compose files of the unit start (from the images). Rovara does not run compose as written; this only says what the unit depends on. */
export async function composeServiceFamilies(reader: RepositoryReader): Promise<string[]> {
  const families = new Set<string>();
  const files = reader.paths.filter((path) => COMPOSE_FILE.test(path)).slice(0, 4);
  for (const text of await readInOrder(reader, files)) {
    const parsed = parseSafeYaml(text ?? "");
    if (!parsed.ok) continue;
    for (const [, service] of ownEntries(ownGet(parsed.value.toPlain(parsed.value.document.contents), "services"))) {
      const image = ownGet(service, "image");
      const found = typeof image === "string" ? IMAGE_FAMILIES.find((entry) => entry.image.test(image)) : undefined;
      if (found !== undefined) families.add(found.family);
    }
  }
  return [...families].sort();
}

const DOCS_MARKERS: readonly RegExp[] = [/^mkdocs\.ya?ml$/u, /^docusaurus\.config\.[cm]?[jt]s$/u, /^\.vitepress\//u, /^\.vuepress\//u, /^antora\.ya?ml$/u, /^(?:hugo|config)\.(?:toml|ya?ml)$/u, /^_config\.ya?ml$/u];
const WEB_DEPENDENCIES = ["express", "fastify", "koa", "next", "nuxt", "@nestjs/core", "hono", "@remix-run/dev", "vite", "react-scripts", "astro", "@sveltejs/kit"];
const PY_WEB = /(?:fastapi|flask|django|starlette|uvicorn|aiohttp|tornado|sanic|gunicorn)/iu;
const JAVA_WEB = /(?:spring-boot|springframework\.boot|quarkus|micronaut|ktor|dropwizard|javalin|vertx)/iu;

async function nodeLooksLikeLibrary(reader: RepositoryReader): Promise<boolean> {
  if (!reader.paths.includes("package.json")) return false;
  try {
    const manifest = JSON.parse((await reader.read("package.json")) ?? "null") as unknown;
    const entry = ["main", "module", "exports", "types", "bin"].some((key) => ownGet(manifest, key) !== undefined);
    const deps = new Set([...ownEntries(ownGet(manifest, "dependencies")), ...ownEntries(ownGet(manifest, "devDependencies"))].map(([name]) => name));
    return entry && !WEB_DEPENDENCIES.some((name) => deps.has(name));
  } catch { return false; }
}

async function textOf(reader: RepositoryReader, files: readonly string[]): Promise<string> {
  return (await Promise.all(files.filter((file) => reader.paths.includes(file)).map((file) => reader.read(file)))).join("\n");
}

async function looksLikeLibrary(reader: RepositoryReader): Promise<boolean> {
  if (await nodeLooksLikeLibrary(reader)) return true;
  const python = await textOf(reader, ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"]);
  if (python !== "" && !PY_WEB.test(python) && ["pyproject.toml", "setup.py"].some((file) => reader.paths.includes(file))) return true;
  if (reader.paths.includes("go.mod") || reader.paths.includes("Cargo.toml")) return true;
  const java = await textOf(reader, ["build.gradle", "build.gradle.kts", "pom.xml"]);
  return java !== "" && !JAVA_WEB.test(java);
}

/** App, library, docs site, or unknown. A docs site has a site to start (it is an app for the loop) and needs no tests of its own. */
export async function classifyUnit(reader: RepositoryReader, appStart: readonly AppStartCandidate[]): Promise<UnitReading["kind"]> {
  if (appStart.some((entry) => entry.framework === "docusaurus") || reader.paths.some((path) => DOCS_MARKERS.some((marker) => marker.test(path)))) return "docs_site";
  if (appStart.length > 0) return "app";
  return (await looksLikeLibrary(reader)) ? "library" : "unknown";
}

export type ReadUnitInput = {
  /** The whole repository (the unit's folder is cut from it). */
  reader: RepositoryReader;
  unit: Pick<RepoUnit, "path" | "language">;
  scan: Scan;
  /** Service families a caller already found (the worker's detectors read compose, CI and the code); compose files are read here too. */
  servicesNeeded?: readonly string[];
  /** AUTO-SERVICES: runs the dependency detectors over the unit's view (guarded); undefined when they could not finish. Absent: the unit's services are not read. */
  detect?: ((view: RepositoryReader) => Promise<Detection | undefined>) | undefined;
};

/** A unit's rules: the repository's own (they apply to every unit) and the unit's, the unit's files named from the repository's top. The unit's commands come first. */
function mergedRules(root: RepoRules, own: RepoRules, folder: string): RepoRules {
  return {
    files: [...new Set([...root.files, ...own.files.map((file) => `${folder}/${file}`)])],
    commands: [...own.commands, ...root.commands.filter((command) => !own.commands.some((mine) => mine.command === command.command))],
    truncated: root.truncated || own.truncated,
  };
}

/** Everything one unit's own files say. Never throws on what a file holds. */
export async function readUnit(input: ReadUnitInput): Promise<UnitReading> {
  const { reader, unit } = input;
  const view = underFolder(reader, unit.path);
  const [appStart, ownRules, rootRules, composed] = await Promise.all([detectAppStart(view), readRepoRules(view), unit.path === "." ? undefined : readRepoRules(reader), composeServiceFamilies(view)]);
  const servicesNeeded = [...new Set([...(input.servicesNeeded ?? []), ...composed])].sort();
  const exampleEnv = await readAppEnv(view, { madeBy: serviceMadeNames(servicesNeeded) });
  const auth = await readAuth(view, exampleEnv);
  const env = withAuthEnv(exampleEnv, auth);
  const services = input.detect === undefined ? undefined : await readUnitServices(view, await input.detect(view).catch(() => undefined));
  const rules = rootRules === undefined ? ownRules : mergedRules(rootRules, ownRules, unit.path);
  return {
    path: unit.path,
    language: [...unit.language],
    scan: scanOfUnit(input.scan, unit.path),
    rules, appStart, env, servicesNeeded, ...(auth === undefined ? {} : { auth }), ...(services === undefined ? {} : { services }),
    kind: await classifyUnit(view, appStart),
    hasCiConfig: reader.paths.some((path) => setupWatchClassOf(path) === "ci"),
  };
}
