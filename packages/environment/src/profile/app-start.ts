// ONE-PLAN 1210, M6b (PLAN.md section 6.3 and Appendix B.2 step 7): how a repository's app STARTS, read from its own files. Pure over the bounded reader: it runs nothing and reads only the paths it is given.
// A candidate is a guess with its source, never a proof: the profile run starts it and only a 2xx page makes the Run-the-app capability verified.
//
// Stacks: package.json scripts (and the framework's default port), Python (uvicorn, Flask, Django), Go (an HTTP server in a `main` package), Java and Kotlin with Gradle or Maven (Spring Boot, Quarkus, Micronaut), a Procfile
// `web:` line, and a docker-compose service that publishes a port. Rovara never runs a compose file as written, so a compose candidate only says the port and the service, and is `runnable: false`.
import { isE2EServiceEnvName } from "@agentx/contracts";
import { ownEntries, ownGet, parseSafeYaml } from "../safe-yaml.js";
import { readInOrder, type RepositoryReader } from "../reader.js";
import { declaredSeedOf, isHostSetEnvName, type DeclaredSeed } from "./app-seed.js";
import { gradleExecutable, mavenWrapperComplete } from "../scan/java.js";
import { nodeManagerOf } from "../scan/node.js";

export type AppStartConfidence = "high" | "medium" | "low";
export type AppStartCandidate = {
  /** The command that starts the app, run in the unit's folder. A plain command line, never text copied from a file beyond a script name. */
  start: string;
  port: number;
  /** The path that answers 2xx when the app is up. */
  health: string;
  framework: string;
  confidence: AppStartConfidence;
  /** False for a compose service: Rovara reads it for the port and the service name, and never runs it as written. */
  runnable: boolean;
  /** The file the candidate was read from (relative to the unit). */
  file: string;
  /** The seed step the repository declares for this app (`declaredSeedOf`): run before the start, here and at task time. Absent: none declared. */
  seed?: DeclaredSeed;
};

const SAFE_SCRIPT = /^[A-Za-z0-9:_-]{1,60}$/u;
const PORT_FLAG = /(?:--port[= ]|-p[= ]|\bPORT=)(\d{2,5})\b/u;
const validPort = (port: number): boolean => Number.isInteger(port) && port >= 1_024 && port <= 65_535;
const portIn = (text: string): number | undefined => { const found = PORT_FLAG.exec(text)?.[1]; return found !== undefined && validPort(Number(found)) ? Number(found) : undefined; };

// ---- Node

/** Frameworks by dependency name, with the port the framework's own dev or start script listens on, and the page that is up when it does. */
const NODE_FRAMEWORKS: ReadonlyArray<{ dependency: string; framework: string; port: number; health?: string }> = [
  { dependency: "next", framework: "nextjs", port: 3000 }, { dependency: "nuxt", framework: "nuxt", port: 3000 }, { dependency: "@remix-run/dev", framework: "remix", port: 3000 },
  { dependency: "astro", framework: "astro", port: 4321 }, { dependency: "@sveltejs/kit", framework: "sveltekit", port: 5173 }, { dependency: "vite", framework: "vite", port: 5173 },
  { dependency: "react-scripts", framework: "create-react-app", port: 3000 }, { dependency: "@angular/cli", framework: "angular", port: 4200 }, { dependency: "gatsby", framework: "gatsby", port: 8000 },
  { dependency: "@docusaurus/core", framework: "docusaurus", port: 3000 }, { dependency: "express", framework: "express", port: 3000 }, { dependency: "fastify", framework: "fastify", port: 3000 },
  { dependency: "koa", framework: "koa", port: 3000 }, { dependency: "@nestjs/core", framework: "nestjs", port: 3000 }, { dependency: "hono", framework: "hono", port: 3000 },
];
const NODE_SCRIPT_ORDER = ["dev", "start", "serve", "preview"] as const;
const depsOf = (manifest: unknown): Set<string> => new Set([...ownEntries(ownGet(manifest, "dependencies")), ...ownEntries(ownGet(manifest, "devDependencies"))].map(([name]) => name));

async function packageJsonOf(reader: RepositoryReader): Promise<unknown> {
  if (!reader.paths.includes("package.json")) return undefined;
  try { return JSON.parse((await reader.read("package.json")) ?? "null") as unknown; } catch { return undefined; }
}

/** The line that runs a script with the manager the repository's lock file (or its `packageManager`) names: the scan's own reading, so an install line and a start line agree. */
async function runLine(reader: RepositoryReader, manifest: unknown, script: string): Promise<string> {
  const declared = ownGet(manifest, "packageManager");
  return (await nodeManagerOf(reader, typeof declared === "string" ? { packageManager: declared } : {})).run(script);
}

/** How the repository says its app listens: the port, the variable the app reads it from (absent: the app does not read one) and the page that answers 2xx when it is up. Any part may be absent. */
export type DeclaredListen = { port?: number; portEnv?: string; health?: string };
const DECLARED_HEALTH = /^\/[A-Za-z0-9_./~-]{0,200}$/u;

/**
 * What a package.json declares about how its app listens, from the repository's own application contract (`agentx.e2e`, the one the task-time browser and API checks start the app from): `service.listenPort`,
 * `service.portEnv` and `recipe.launch.health.path`. Read leniently (a part that does not read is left out, never a reason to drop the others) and bounded: a port Rovara may hold, a variable name the contract itself accepts
 * (`isE2EServiceEnvName`), a plain path whose declared status is a 2xx (the app-start probe only accepts a 2xx page). Nothing is run and nothing is guessed.
 */
export function declaredListenOf(manifest: unknown): DeclaredListen {
  const contract = ownGet(ownGet(manifest, "agentx"), "e2e");
  const service = ownGet(contract, "service");
  const port = ownGet(service, "listenPort");
  const portEnv = ownGet(service, "portEnv");
  const launch = ownGet(ownGet(contract, "recipe"), "launch");
  const health = ownGet(ownGet(launch, "health"), "path");
  const status = ownGet(ownGet(launch, "health"), "expectedStatus");
  return {
    ...(typeof port === "number" && validPort(port) ? { port } : {}),
    // Never a variable Rovara sets itself (the seed's `ROVARA_ACCOUNTS_FILE`, `ROVARA_DATA_DIR`) or HOST, which the probe sets: the start line would replace it. PORT is the probe's own and reads as no extra variable.
    ...(isE2EServiceEnvName(portEnv) && portEnv !== "HOST" && (portEnv === "PORT" || !isHostSetEnvName(portEnv)) ? { portEnv } : {}),
    ...(ownGet(launch, "kind") === "service" && typeof health === "string" && DECLARED_HEALTH.test(health) && (status === undefined || (typeof status === "number" && status >= 200 && status <= 299)) ? { health } : {}),
  };
}

/**
 * The start line with the declared port variable in front (`APP_PORT=4317 npm run start`), so the app listens where the repository says it does. The probe, and the browser run that starts the proven app later, set `PORT`
 * themselves; a declared variable other than `PORT` is set as well, never instead. The line stays plain words (`NAME=digits` then the command).
 */
function withDeclaredPortEnv(start: string, declared: DeclaredListen, port: number): string {
  return declared.portEnv === undefined || declared.portEnv === "PORT" ? start : `${declared.portEnv}=${String(port)} ${start}`;
}

/** A package.json whose scripts start something: the first of dev, start, serve, preview. A library (no such script) gives nothing. A declared listen port, port variable and health page (`declaredListenOf`) win over the guesses. */
export async function nodeAppStart(reader: RepositoryReader): Promise<AppStartCandidate[]> {
  const manifest = await packageJsonOf(reader);
  const scripts = ownGet(manifest, "scripts");
  const script = NODE_SCRIPT_ORDER.find((name) => typeof ownGet(scripts, name) === "string" && SAFE_SCRIPT.test(name));
  if (script === undefined) return [];
  const body = ownGet(scripts, script) as string;
  const deps = depsOf(manifest);
  const known = NODE_FRAMEWORKS.find((entry) => deps.has(entry.dependency));
  const declared = declaredListenOf(manifest);
  const seed = declaredSeedOf(manifest);
  const port = declared.port ?? portIn(body) ?? known?.port ?? 3000;
  const start = withDeclaredPortEnv(await runLine(reader, manifest, script), declared, port);
  return [{ start, port, health: declared.health ?? known?.health ?? "/", framework: known?.framework ?? "node", confidence: known === undefined && declared.port === undefined ? "medium" : "high", runnable: true, file: "package.json", ...(seed === undefined ? {} : { seed }) }];
}

// ---- Procfile

/** A Procfile `web:` line is the app's own statement of how it starts; the port comes in the PORT variable, which Rovara sets. */
export async function procfileAppStart(reader: RepositoryReader): Promise<AppStartCandidate[]> {
  if (!reader.paths.includes("Procfile")) return [];
  const line = ((await reader.read("Procfile")) ?? "").split("\n").map((row) => row.trim()).find((row) => /^web\s*:/u.test(row));
  const command = line?.replace(/^web\s*:\s*/u, "").trim();
  if (command === undefined || command === "" || command.length > 500 || /[\p{Cc}\p{Cf}]/u.test(command)) return [];
  return [{ start: command, port: portIn(command) ?? 5000, health: "/", framework: "procfile", confidence: "high", runnable: true, file: "Procfile" }];
}

// ---- Python

const PY_MANIFESTS = ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"] as const;
const mentions = (text: string, word: string): boolean => new RegExp(`(?:^|[\\s"'=<>~^\\[(,])${word}(?:[\\s"'=<>~^\\]),;\\[]|$)`, "imu").test(text);

async function pythonManifestText(reader: RepositoryReader): Promise<string> {
  return (await readInOrder(reader, PY_MANIFESTS.filter((file) => reader.paths.includes(file)))).map((text) => text ?? "").join("\n");
}

const PY_ENTRY_FILES = ["main.py", "app.py", "server.py", "api.py", "wsgi.py", "asgi.py", "src/main.py", "app/main.py", "src/app.py", "app/app.py", "app/__init__.py"] as const;
const moduleOf = (file: string): string => file.replace(/\.py$/u, "").replace(/\/__init__$/u, "").replace(/\//gu, ".");

async function pythonEntry(reader: RepositoryReader, marker: RegExp): Promise<{ file: string; variable: string } | undefined> {
  for (const file of PY_ENTRY_FILES.filter((path) => reader.paths.includes(path))) {
    const found = marker.exec((await reader.read(file)) ?? "");
    if (found?.[1] !== undefined) return { file, variable: found[1] };
  }
  return undefined;
}

/**
 * What the install makes the app's program available through, as the scan's Python install does (`scan/python.ts`): `uv run ` for a uv.lock, `poetry run ` for a poetry.lock, else the project's virtual environment `.venv/bin/`.
 * A system `uvicorn` or `python` is not the project's (Debian has `python3` only, and none of the project's packages), so a start line never runs a bare one when the project is installed.
 */
function pythonPrefix(paths: readonly string[]): string {
  return paths.includes("uv.lock") ? "uv run " : paths.includes("poetry.lock") ? "poetry run " : ".venv/bin/";
}

async function djangoStart(reader: RepositoryReader): Promise<AppStartCandidate[]> {
  if (!reader.paths.includes("manage.py")) return [];
  const installed = PY_MANIFESTS.some((file) => reader.paths.includes(file));
  return [{ start: `${installed ? `${pythonPrefix(reader.paths)}python` : "python3"} manage.py runserver 0.0.0.0:8000`, port: 8000, health: "/", framework: "django", confidence: "high", runnable: true, file: "manage.py" }];
}

async function fastapiStart(reader: RepositoryReader, manifest: string): Promise<AppStartCandidate[]> {
  if (!mentions(manifest, "fastapi") && !mentions(manifest, "uvicorn") && !mentions(manifest, "starlette")) return [];
  const entry = await pythonEntry(reader, /^(\w+)\s*(?::\s*\w+\s*)?=\s*(?:fastapi\.)?(?:FastAPI|Starlette)\(/mu);
  if (entry === undefined) return [];
  return [{ start: `${pythonPrefix(reader.paths)}uvicorn ${moduleOf(entry.file)}:${entry.variable} --host 0.0.0.0 --port 8000`, port: 8000, health: "/docs", framework: "fastapi", confidence: "high", runnable: true, file: entry.file }];
}

async function flaskStart(reader: RepositoryReader, manifest: string): Promise<AppStartCandidate[]> {
  if (!mentions(manifest, "flask")) return [];
  const entry = await pythonEntry(reader, /^(\w+)\s*=\s*(?:flask\.)?Flask\(/mu);
  if (entry === undefined) return [];
  return [{ start: `${pythonPrefix(reader.paths)}flask --app ${moduleOf(entry.file)}:${entry.variable} run --host 0.0.0.0 --port 5000`, port: 5000, health: "/", framework: "flask", confidence: "high", runnable: true, file: entry.file }];
}

/** Django (`manage.py`), FastAPI or Starlette under uvicorn, and Flask: the framework named in the manifests and the application object found in an entry file. */
export async function pythonAppStart(reader: RepositoryReader): Promise<AppStartCandidate[]> {
  if (!PY_MANIFESTS.some((file) => reader.paths.includes(file)) && !reader.paths.includes("manage.py")) return [];
  const manifest = await pythonManifestText(reader);
  return [...await djangoStart(reader), ...await fastapiStart(reader, manifest), ...await flaskStart(reader, manifest)];
}

// ---- Go

const GO_SERVER = /\b(?:http\.ListenAndServe(?:TLS)?|\.ListenAndServe|gin\.(?:Default|New)\(|echo\.New\(|fiber\.New\(|chi\.NewRouter\(|mux\.NewRouter\(|\.Run\(\s*":\d+")/u;
const GO_PORT = /Listen(?:AndServe)?\(\s*"[^"]*?:(\d{4,5})"|\.(?:Run|Start)\(\s*"[^"]*?:(\d{4,5})"/u;

/** A `main` package that serves HTTP: `go run` of the folder that holds it. The port is the literal one in the listen call, or 8080. */
export async function goAppStart(reader: RepositoryReader): Promise<AppStartCandidate[]> {
  if (!reader.paths.includes("go.mod") && !reader.paths.includes("go.work")) return [];
  const mains = ["main.go", ...reader.paths.filter((path) => /^cmd\/[A-Za-z0-9._-]+\/main\.go$/u.test(path)).sort().slice(0, 6)];
  for (const file of mains.filter((path) => reader.paths.includes(path))) {
    const text = (await reader.read(file)) ?? "";
    if (!/^package main\b/mu.test(text) || !GO_SERVER.test(text)) continue;
    const found = GO_PORT.exec(text);
    const port = Number(found?.[1] ?? found?.[2] ?? 8080);
    const folder = file === "main.go" ? "." : `./${file.slice(0, file.lastIndexOf("/"))}`;
    return [{ start: `go run ${folder}`, port: validPort(port) ? port : 8080, health: "/", framework: "go-http", confidence: "medium", runnable: true, file }];
  }
  return [];
}

// ---- Rust

const RUST_SERVER = /\b(?:actix_web|axum|rocket|warp|poem|tide|salvo|hyper)\b/u;
const RUST_PORT = /(?:bind|listen|TcpListener::bind)[^\n"]{0,40}\(\s*(?:\(\s*\[[^\]\n]{0,40}\]\s*,\s*(\d{4,5})\s*\)|"[^"\n]{0,60}:(\d{4,5})")/u;

/** A Cargo package with one binary (`src/main.rs`) that serves HTTP (actix-web, axum, rocket, warp, poem, tide, salvo or hyper): `cargo run`. The port is the literal one in its bind call, or 8080. A workspace or a library gives nothing. */
export async function rustAppStart(reader: RepositoryReader): Promise<AppStartCandidate[]> {
  if (!reader.paths.includes("Cargo.toml") || !reader.paths.includes("src/main.rs")) return [];
  const manifest = (await reader.read("Cargo.toml")) ?? "";
  if (!/^\[package\]/mu.test(manifest) || /^\[workspace\]/mu.test(manifest) || !RUST_SERVER.test(manifest)) return [];
  const source = (await reader.read("src/main.rs")) ?? "";
  const found = RUST_PORT.exec(source);
  const port = Number(found?.[1] ?? found?.[2] ?? 8080);
  return [{ start: "cargo run", port: validPort(port) ? port : 8080, health: "/", framework: "rust-http", confidence: "medium", runnable: true, file: "src/main.rs" }];
}

// ---- Java and Kotlin

const JAVA_MANIFESTS = ["build.gradle", "build.gradle.kts", "pom.xml"] as const;
const JAVA_FRAMEWORKS: ReadonlyArray<{ framework: string; marker: RegExp; gradle: string; maven: string }> = [
  { framework: "spring-boot", marker: /org\.springframework\.boot|spring-boot/u, gradle: "bootRun", maven: "spring-boot:run" },
  { framework: "quarkus", marker: /io\.quarkus|quarkus-maven-plugin/u, gradle: "quarkusDev", maven: "quarkus:dev" },
  { framework: "micronaut", marker: /io\.micronaut|micronaut-maven-plugin/u, gradle: "run", maven: "mn:run" },
];

async function javaServerPort(reader: RepositoryReader): Promise<number> {
  for (const file of ["src/main/resources/application.properties", "src/main/resources/application.yml", "src/main/resources/application.yaml"].filter((path) => reader.paths.includes(path))) {
    const text = (await reader.read(file)) ?? "";
    const found = /^\s*server\.port\s*[=:]\s*(\d{4,5})\b/mu.exec(text) ?? /^\s*port\s*:\s*(\d{4,5})\b/mu.exec(text);
    if (found?.[1] !== undefined && validPort(Number(found[1]))) return Number(found[1]);
  }
  return 8080;
}

/** Spring Boot, Quarkus and Micronaut under Gradle (the wrapper when there is one) or Maven. A build with no web framework (a library, a CLI) gives nothing. */
export async function javaAppStart(reader: RepositoryReader): Promise<AppStartCandidate[]> {
  const manifest = JAVA_MANIFESTS.find((file) => reader.paths.includes(file));
  if (manifest === undefined) return [];
  const text = (await Promise.all(JAVA_MANIFESTS.filter((file) => reader.paths.includes(file)).map((file) => reader.read(file)))).join("\n");
  const known = JAVA_FRAMEWORKS.find((entry) => entry.marker.test(text));
  if (known === undefined) return [];
  const gradle = manifest !== "pom.xml";
  // The same test as the scan's: a wrapper script with no properties or jar cannot run, and a build that names Gradle 9 starts with gradle9.
  const tool = gradle ? gradleExecutable(reader.paths, text) : mavenWrapperComplete(reader.paths) ? "./mvnw" : "mvn";
  const health = known.framework === "spring-boot" && /actuator/u.test(text) ? "/actuator/health" : "/";
  return [{ start: `${tool} ${gradle ? known.gradle : known.maven}`, port: await javaServerPort(reader), health, framework: known.framework, confidence: "high", runnable: true, file: manifest }];
}

// ---- docker-compose

const COMPOSE_FILE = /^(?:docker-compose|compose)(?:\.[A-Za-z0-9_-]+)*\.ya?ml$/u;
const WEB_NAME = /^(?:web|app|api|frontend|front|server|backend|site|www)$/iu;
const HOST_PORT = /^(?:\d{1,3}(?:\.\d{1,3}){3}:)?(\d{2,5}):(\d{2,5})(?:\/\w+)?$/u;

function publishedPort(value: unknown): number | undefined {
  if (typeof value === "number" && validPort(value)) return value;
  if (typeof value === "string") { const found = HOST_PORT.exec(value.trim()); return found?.[1] === undefined ? undefined : validPort(Number(found[1])) ? Number(found[1]) : undefined; }
  const published = ownGet(value, "published");
  return typeof published === "number" || typeof published === "string" ? publishedPort(Number(published)) : undefined;
}

/** A service that publishes a port and is named like a web front (or has no sibling that is). Reported, never run: Rovara does not run a compose file as written. */
export async function composeAppStart(reader: RepositoryReader): Promise<AppStartCandidate[]> {
  const file = reader.paths.find((path) => COMPOSE_FILE.test(path));
  if (file === undefined) return [];
  const parsed = parseSafeYaml((await reader.read(file)) ?? "");
  if (!parsed.ok) return [];
  const services = ownEntries(ownGet(parsed.value.toPlain(parsed.value.document.contents), "services"));
  const published = services.flatMap(([name, service]) => {
    const port = (Array.isArray(ownGet(service, "ports")) ? (ownGet(service, "ports") as unknown[]) : []).map(publishedPort).find((value) => value !== undefined);
    return port === undefined || !/^[A-Za-z0-9._-]{1,63}$/u.test(name) ? [] : [{ name, port }];
  });
  const chosen = published.find((entry) => WEB_NAME.test(entry.name)) ?? (published.length === 1 ? published[0] : undefined);
  return chosen === undefined ? [] : [{ start: `docker compose up ${chosen.name}`, port: chosen.port, health: "/", framework: "docker-compose", confidence: "low", runnable: false, file }];
}

const RANK: Record<AppStartConfidence, number> = { high: 0, medium: 1, low: 2 };

/** Every way the unit's files say the app starts, the most trusted first: a Procfile, then a framework the manifests name, then a guess, then a compose service (which is never run). */
export async function detectAppStart(reader: RepositoryReader): Promise<AppStartCandidate[]> {
  const found = [...await procfileAppStart(reader), ...await nodeAppStart(reader), ...await pythonAppStart(reader), ...await goAppStart(reader), ...await rustAppStart(reader), ...await javaAppStart(reader), ...await composeAppStart(reader)];
  const seen = new Set<string>();
  const unique = found.filter((entry) => { const key = entry.start; if (seen.has(key)) return false; seen.add(key); return true; });
  return unique.map((entry, index) => ({ entry, index })).sort((a, b) => Number(!a.entry.runnable) - Number(!b.entry.runnable) || RANK[a.entry.confidence] - RANK[b.entry.confidence] || a.index - b.index).map((item) => item.entry);
}
