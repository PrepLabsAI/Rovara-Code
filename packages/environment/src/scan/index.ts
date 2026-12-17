// The free scan of one repository (SCAN): what its own files and CI say about how to install and test it, as ENVREC lines and checks with their sources. Pure over a bounded reader: it runs no command, reads only the
// paths it is given, and copies repository text into a line only through closed tables (an exact script name, a folder that passes the charset rule, a CI command that passes the install/check table and the
// Environment's own line rules). Every quote is run through the redactor; one that changes is dropped.
import { createHash } from "node:crypto";
import { canonicalJson, formatCommandLine, redactText, type ProjectCommand } from "@agentx/contracts";
import { SCAN_WORDS, type ScanRepo } from "@preplabsai/rovara-code-api";
import { LINE_PROBLEM_WORDS, lineProblem } from "../line-rules.js";
import type { DetectedSource, RepositoryReader } from "../reader.js";
import { readBrowsers, browserHosts } from "./browsers.js";
import { notReadCiFileNote, readWorkflows } from "./ci.js";
import { detectGoBuild } from "./go.js";
import { detectJavaBuild } from "./java.js";
import { detectNodeBuild } from "./node.js";
import { detectDotnetBuild, detectMakeTest, detectPhpBuild, detectRubyBuild, detectRustBuild } from "./other.js";
import { detectPythonBuild } from "./python.js";
import { readRegistries } from "./registries.js";
import type { BuildDetection, BuildDetector } from "./types.js";
import { readVersions } from "./versions.js";

/**
 * The version of the scan's output. A remembered scan (`ENVSCAN`, `ENVSCANLAST`) is read only at this version, so a change to what the scanner writes MUST bump it, or every scan remembered before the change keeps the old lines
 * (E2E-C r2 alarm 3: P4 changed the Composer line to install from source, the version stayed "1", and a PHP task ran the old `composer install` from a scan made the day before). Guarded by
 * tests/unit/environment-scanner-golden-1217.test.ts: CI fails when the output for its fixture set changes and this does not.
 */
export const SCANNER_VERSION = "2";
/** Bounds (constants, not settings). */
export const SCAN_LIMITS = { folders: 8, reads: 60, depth: 3, workflowFiles: 20, workflowBytes: 64 * 1024, install: 64, checks: 32 } as const;

type Line = ScanRepo["install"][number];
type Check = ScanRepo["checks"][number];

const ECOSYSTEMS: ReadonlyArray<{ id: string; manifests: readonly string[]; detect: BuildDetector }> = [
  { id: "node", manifests: ["package.json"], detect: detectNodeBuild },
  { id: "python", manifests: ["pyproject.toml", "requirements.txt", "setup.py"], detect: detectPythonBuild },
  { id: "java", manifests: ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"], detect: detectJavaBuild },
  { id: "go", manifests: ["go.mod", "go.work"], detect: detectGoBuild },
  { id: "rust", manifests: ["Cargo.toml"], detect: detectRustBuild },
  { id: "ruby", manifests: ["Gemfile"], detect: detectRubyBuild },
  { id: "php", manifests: ["composer.json"], detect: detectPhpBuild },
  { id: "dotnet", manifests: [], detect: detectDotnetBuild },
];
const SKIPPED = new Set(["node_modules", "vendor", "dist", "build", "target", "testdata", "fixtures", ".git", "third_party"]);
const SAFE_FOLDER = /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/u;
const RELATIVE_PATH = /^[A-Za-z0-9_@%+=:,./-]{1,256}$/u;
const KINDS = new Set(["test", "lint", "typecheck", "security", "migration", "build", "smoke", "other"]);
const NOT_READ_CI: readonly string[] = [".gitlab-ci.yml", ".circleci/config.yml", "Jenkinsfile", "azure-pipelines.yml", "bitbucket-pipelines.yml"];
const LOCK_FILE = /(?:\.lock|lock\.json|lock\.yaml|\.sum)$/u;

const safeRelative = (value: string | undefined): string | undefined => (value !== undefined && RELATIVE_PATH.test(value) && !value.startsWith("/") && !value.split("/").includes("..") ? value : undefined);
/** Text fit to show every member: no control or format character (a bidirectional override or a zero-width one could change what a line seems to say), and nothing the redactor would change. */
const shown = (text: string | undefined, max = 200): string | undefined => {
  const cut = text?.trim().slice(0, max);
  return cut !== undefined && cut !== "" && !/[\p{Cc}\p{Cf}]/u.test(cut) && redactText(cut) === cut ? cut : undefined;
};
const slug = (folder: string): string => folder.replace(/[^a-z0-9]+/giu, "-").replace(/^-|-$/gu, "").toLowerCase();

/** A reader that sees one folder as if it were the repository's top (paths cut, reads forwarded). */
function under(reader: RepositoryReader, folder: string): RepositoryReader {
  if (folder === ".") return reader;
  const prefix = `${folder}/`;
  return {
    paths: reader.paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length)),
    ...(reader.truncated === true ? { truncated: true } : {}),
    ...(reader.budgetExhausted === undefined ? {} : { budgetExhausted: () => reader.budgetExhausted!() }),
    read: (path) => reader.read(`${prefix}${path}`),
  };
}

/** The package folders worth looking at: the top, and any folder (at most 3 deep, outside dependency and build folders) that holds a manifest. */
function foldersOf(paths: readonly string[]): { folders: string[]; cut: boolean } {
  const manifests = new Set(ECOSYSTEMS.flatMap((item) => item.manifests));
  const found = new Set<string>(["."]);
  for (const path of paths) {
    const parts = path.split("/");
    const name = parts.pop()!;
    if (parts.length === 0 || parts.length > SCAN_LIMITS.depth || !(manifests.has(name) || /\.(?:sln|slnx|csproj|fsproj)$/u.test(name))) continue;
    if (parts.some((part) => SKIPPED.has(part) || part.startsWith("."))) continue;
    const folder = parts.join("/");
    if (SAFE_FOLDER.test(folder) && !folder.split("/").includes("..")) found.add(folder);
  }
  const sorted = [...found].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  return { folders: sorted.slice(0, SCAN_LIMITS.folders), cut: sorted.length > SCAN_LIMITS.folders };
}

/** A located source as the scan stores it: the file, the line's text as the quote (omitted for a lockfile or when redaction would change it) and the detector. */
async function sourceOf(reader: RepositoryReader, folder: string, located: DetectedSource, detector: string): Promise<Line["source"]> {
  if (typeof located === "string") return { kind: "scan", detector };
  const file = folder === "." ? located.path : `${folder}/${located.path}`;
  let quote: string | undefined;
  if (!LOCK_FILE.test(located.path)) {
    const text = await reader.read(file);
    quote = shown(text?.split("\n")[located.line - 1]);
  }
  return { kind: "scan", detector, file, ...(quote === undefined ? {} : { quote }) };
}

const lineText = (command: ProjectCommand, folder: string): string => (folder === "." ? formatCommandLine(command) : `cd ${folder} && ${formatCommandLine(command)}`);

type Out = { install: Line[]; checks: Check[]; notes: string[] };
type Detected = NonNullable<BuildDetection["checks"][number]["value"]>;

/** A check id that is valid and unused: the detector's own, with the folder when it is not the top. */
function freeCheckId(detected: string, folder: string, ids: Set<string>): string {
  const base = (detected.toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^[^a-z]+/u, "") || "check").slice(0, 40);
  let id = folder === "." ? base : `${base}-${slug(folder)}`.slice(0, 63);
  for (let n = 2; ids.has(id); n += 1) id = `${base}-${String(n)}`.slice(0, 63);
  ids.add(id);
  return id;
}

/** The report, coverage and SARIF paths of a check, under its folder, each only when it is a safe relative path; and its test selection only for one program (never a shell line) with the placeholder exactly once. */
function checkExtras(check: Detected, folder: string, text: string, kind: string): Partial<Check> {
  const prefix = folder === "." ? "" : `${folder}/`;
  const at = (path: string | undefined): string | undefined => safeRelative(path === undefined ? undefined : `${prefix}${path}`);
  const [report, coverage, sarif] = [at(check.reportPath), at(check.coveragePath), at(check.sarifPath)];
  const selectable = kind === "test" && !text.includes("&&") && check.selectArgs !== undefined && check.selectArgs.filter((arg) => arg === "{tests}").length === 1;
  return {
    ...(report === undefined ? {} : { reportPath: report }), ...(coverage === undefined ? {} : { coveragePath: coverage }), ...(sarif === undefined ? {} : { sarifPath: sarif }),
    ...(selectable ? { selectArgs: [...check.selectArgs!] } : {}),
  };
}

/** Everything one ecosystem detector found in one folder, as lines and checks. A line the Environment would refuse is left out, said in a note. */
async function convert(reader: RepositoryReader, folder: string, detector: string, found: Partial<BuildDetection>, out: Out, ids: Set<string>): Promise<void> {
  for (const item of found.setupCommands ?? []) {
    const text = lineText(item.value, folder);
    const refused = lineProblem(text, "repo", false);
    if ("problem" in refused) { out.notes.push(`A ${detector} install line was left out because ${LINE_PROBLEM_WORDS[refused.problem]}.`); continue; }
    out.install.push({ text, source: await sourceOf(reader, folder, item.source, detector) });
  }
  for (const item of found.checks ?? []) {
    const check = item.value;
    const text = lineText(check.command, folder);
    const refusedCheck = lineProblem(text, "repo", false);
    if ("problem" in refusedCheck) { out.notes.push(`A ${detector} check was left out because ${LINE_PROBLEM_WORDS[refusedCheck.problem]}.`); continue; }
    const kind = KINDS.has(check.kind) ? check.kind : "other";
    out.checks.push({ id: freeCheckId(check.id, folder, ids), label: check.label.slice(0, 80), text, kind, source: await sourceOf(reader, folder, item.source, detector), ...checkExtras(check, folder, text, kind) });
  }
  out.notes.push(...(found.notes ?? []));
}

const CI_KIND = (words: readonly string[]): "test" | "lint" | "typecheck" | "build" => {
  const program = (words[0] === "npx" || words[0] === "uv" ? words[1] === "run" ? words[2] : words[1] : words[0]) ?? "";
  if (/^(?:eslint|ruff|flake8|pylint|rubocop)$/u.test(program) || /\blint\b/u.test(words.join(" "))) return "lint";
  if (/^(?:tsc|mypy|pyright)$/u.test(program) || /\btype-?check\b/u.test(words.join(" "))) return "typecheck";
  if (/\bbuild\b/u.test(words.join(" ")) && !/\btest\b/u.test(words.join(" "))) return "build";
  return "test";
};

export interface ScanInput { repo: string; commit: string }

/** What one scan collects as it goes. */
interface Collected {
  reader: RepositoryReader;
  out: { install: Line[]; checks: Check[]; notes: string[] };
  ecosystems: ScanRepo["ecosystems"];
  versions: ScanRepo["versions"];
  browsers: ScanRepo["browserDownloads"];
  registries: ScanRepo["registries"];
  ids: Set<string>;
}

/** The reader under the file cap, which counts DIFFERENT files: reading one manifest again for each of its lines costs the host nothing (the reader caches). */
function limitedReader(base: RepositoryReader): { reader: RepositoryReader; hit: () => boolean } {
  const readPaths = new Set<string>();
  let hit = false;
  const reader: RepositoryReader = {
    paths: base.paths,
    ...(base.truncated === true ? { truncated: true } : {}),
    budgetExhausted: () => hit || base.budgetExhausted?.() === true,
    async read(path) {
      if (!readPaths.has(path)) {
        if (readPaths.size >= SCAN_LIMITS.reads) { hit = true; return undefined; }
        readPaths.add(path);
      }
      return base.read(path);
    },
  };
  return { reader, hit: () => hit };
}

const OWN_LOCK = /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|poetry\.lock|go\.mod|Cargo\.lock)$/u;
const managerOf = (id: string, paths: readonly string[]): string | undefined => {
  if (id === "node") return paths.includes("pnpm-lock.yaml") ? "pnpm" : paths.includes("yarn.lock") ? "yarn" : "npm";
  if (id === "python") return paths.includes("uv.lock") ? "uv" : paths.includes("poetry.lock") ? "poetry" : "pip";
  return undefined;
};

/** Every ecosystem's detector in one folder. A folder below the top gets its own install only when its ecosystem has no top-level setup, or it carries its own lockfile (one install at the top covers a workspace). */
async function scanFolder(state: Collected, folder: string, rootEcosystems: Set<string>): Promise<void> {
  const view = under(state.reader, folder);
  for (const eco of ECOSYSTEMS) {
    if (folder !== "." && rootEcosystems.has(eco.id) && !view.paths.some((path) => OWN_LOCK.test(path))) continue;
    let found: Partial<BuildDetection>;
    try { found = await eco.detect({ repo: view, cwd: folder }); } catch { state.out.notes.push(`The ${eco.id} reader could not finish.`); continue; }
    if ((found.setupCommands?.length ?? 0) + (found.checks?.length ?? 0) === 0) { state.out.notes.push(...(found.notes ?? [])); continue; }
    if (folder === ".") rootEcosystems.add(eco.id);
    const manager = managerOf(eco.id, view.paths);
    state.ecosystems.push({ id: eco.id, folder, ...(manager === undefined ? {} : { manager }) });
    await convert(state.reader, folder, eco.id, found, state.out, state.ids);
  }
  state.versions.push(...await readVersions(state.reader, folder));
  state.browsers.push(...await readBrowsers(state.reader, folder));
  state.registries.push(...await readRegistries(state.reader, folder));
}

/** The folder a CI command ran in, as a folder of this repository (in the listed tree, safe), or undefined. */
function ciFolderOf(paths: readonly string[], cwd: string): string | undefined {
  const rel = cwd === "repo" ? "." : cwd.startsWith("repo/") ? cwd.slice(5) : undefined;
  return rel !== undefined && (rel === "." || (SAFE_FOLDER.test(rel) && paths.some((path) => path.startsWith(`${rel}/`)))) ? rel : undefined;
}

const withQuote = (quote: string | undefined): { quote?: string } => (quote === undefined ? {} : { quote });

type Ci = ReturnType<typeof readWorkflows>;

function addCiLines(state: Collected, ci: Ci): void {
  const { out, reader, ids } = state;
  for (const item of ci.installs) {
    const folder = ciFolderOf(reader.paths, item.cwd);
    if (folder === undefined) continue;
    const [executable = "", ...args] = item.words;
    const text = lineText({ cwd: folder, executable, args, timeoutSeconds: 1800 }, folder);
    if ("problem" in lineProblem(text, "repo", false) || out.install.some((line) => line.text === text)) continue;
    out.install.push({ text, source: { kind: "ci", file: item.file, ...withQuote(shown(item.words.join(" "))) } });
  }
  for (const [index, check] of ci.checks.entries()) {
    const folder = ciFolderOf(reader.paths, check.cwd);
    if (folder === undefined) continue;
    const words = [check.executable, ...check.args];
    const text = lineText({ cwd: folder, executable: check.executable, args: [...check.args], timeoutSeconds: 1800 }, folder);
    if ("problem" in lineProblem(text, "repo", false) || out.checks.some((item) => item.text === text)) continue;
    let id = `ci-${String(index + 1)}`;
    for (let n = 2; ids.has(id); n += 1) id = `ci-${String(index + 1)}-${String(n)}`;
    ids.add(id);
    out.checks.push({ id, label: (shown(check.label, 80) ?? `CI: ${words.join(" ")}`).slice(0, 80), text, kind: CI_KIND(words), source: { kind: "ci", file: check.source, ...withQuote(shown(words.join(" "))) } });
  }
}

/** What the workflow files add: install lines and checks the manifests did not give, versions, browsers and notes. A CI line sits beside a manifest line with the same text only once. */
function addCi(state: Collected, ci: Ci): void {
  const { out, reader } = state;
  addCiLines(state, ci);
  for (const item of ci.versions) state.versions.push({ tool: item.tool, spec: item.spec, folder: ".", source: { kind: "ci", file: item.file, ...withQuote(shown(item.quote)) } });
  for (const item of ci.browsers) {
    const quote = shown(item.quote);
    if (!state.browsers.some((existing) => existing.tool === item.tool)) state.browsers.push({ tool: item.tool, how: "separate_step", file: item.file, ...withQuote(quote), hosts: [...browserHosts(item.tool)] });
    // The CI line adds a system-package flag the sandbox cannot use; the scan's own line is the browser alone, sourced as the scan's with the CI line as its quote.
    if (item.tool === "playwright" && !out.install.some((line) => line.text.includes("playwright install"))) out.install.push({ text: "npx playwright install chromium", source: { kind: "scan", detector: "browsers", file: item.file, ...withQuote(quote) } });
  }
  out.notes.push(...ci.notes);
  for (const file of NOT_READ_CI) if (reader.paths.includes(file)) out.notes.push(notReadCiFileNote(file));
}

/** The workflow files of the top of the repository (the first 20 of at most 64 KiB), through the ONE CI reader. */
async function workflowsOf(reader: RepositoryReader): Promise<Array<{ path: string; text: string }>> {
  const workflows: Array<{ path: string; text: string }> = [];
  for (const path of reader.paths.filter((item) => /^\.github\/workflows\/[^/]+\.ya?ml$/iu.test(item)).sort().slice(0, SCAN_LIMITS.workflowFiles)) {
    const text = await reader.read(path);
    if (text !== undefined && text.length <= SCAN_LIMITS.workflowBytes) workflows.push({ path, text });
  }
  return workflows;
}

/** The scan of one repository. Never throws on what a file holds. */
export async function scanRepository(base: RepositoryReader, input: ScanInput): Promise<ScanRepo> {
  const { reader, hit } = limitedReader(base);
  const state: Collected = { reader, out: { install: [], checks: [], notes: [] }, ecosystems: [], versions: [], browsers: [], registries: [], ids: new Set<string>() };
  const { folders, cut } = foldersOf(reader.paths);
  if (cut) state.out.notes.push(`This repository has more than ${String(SCAN_LIMITS.folders)} package folders; only the first ${String(SCAN_LIMITS.folders)} were read.`);
  const rootEcosystems = new Set<string>();
  for (const folder of folders) await scanFolder(state, folder, rootEcosystems);
  // A Makefile `test` target counts only when no toolchain gave a test check.
  if (!state.out.checks.some((check) => check.kind === "test")) {
    const found = await detectMakeTest({ repo: reader, cwd: "." });
    if ((found.checks?.length ?? 0) > 0) await convert(reader, ".", "make", found, state.out, state.ids);
  }
  addCi(state, readWorkflows(await workflowsOf(reader), "repo", { scan: true }));
  // Quotes of manifest versions and browsers go through the same filter as every other quote.
  for (const version of state.versions) if (version.source.quote !== undefined && shown(version.source.quote) !== version.source.quote) delete version.source.quote;
  for (const browser of state.browsers) if (browser.quote !== undefined && shown(browser.quote) !== browser.quote) delete browser.quote;
  return finished(state, input, base.truncated === true || base.budgetExhausted?.() === true || hit() || cut);
}

function finished(state: Collected, input: ScanInput, cutEarlier: boolean): ScanRepo {
  const { out } = state;
  const lineCut = out.install.length > SCAN_LIMITS.install || out.checks.length > SCAN_LIMITS.checks;
  if (lineCut) out.notes.push("Rovara found more install lines or checks than one repository can hold, so only the first ones are kept.");
  const partial = cutEarlier || lineCut;
  const body = {
    repo: input.repo, commit: input.commit, scannerVersion: SCANNER_VERSION, ecosystems: state.ecosystems,
    install: out.install.slice(0, SCAN_LIMITS.install), checks: out.checks.slice(0, SCAN_LIMITS.checks),
    versions: state.versions.slice(0, 40), browserDownloads: state.browsers.slice(0, 20), registries: state.registries.slice(0, 64),
  };
  const digest = createHash("sha256").update(canonicalJson({ ...body, state: partial ? "partial" : "read" })).digest("hex");
  return { ...body, state: partial ? "partial" : "read", ...(partial ? { words: SCAN_WORDS.partial } : {}), digest, notes: [...new Set(out.notes)].slice(0, 40) };
}

/** The texts a scan says a repository's files support: what SAVE compares a session's lines with (a line counts as from the repository only when its text is here). */
export function scanTexts(scan: Pick<ScanRepo, "install" | "checks">): ReadonlySet<string> {
  return new Set([...scan.install.map((line) => line.text), ...scan.checks.map((check) => check.text)]);
}
