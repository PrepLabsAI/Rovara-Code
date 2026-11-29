// The free scan of one repository (SCAN): what its own files and CI say about how to install and test it, as ENVREC lines and checks with their sources. Pure over a bounded reader: it runs no command, reads only the
// paths it is given, and copies repository text into a line only through closed tables (an exact script name, a folder that passes the charset rule, a CI command that passes the install/check table and the
// Environment's own line rules). Every quote is run through the redactor; one that changes is dropped.
import { createHash } from "node:crypto";
import { canonicalJson, formatCommandLine, redactText, type ProjectCommand } from "@agentx/contracts";
import { SCAN_WORDS, type ScanRepo } from "@preplabsai/rovara-code-api";
import { lineProblem } from "../line-rules.js";
import type { DetectedSource, RepositoryReader } from "../reader.js";
import { readBrowsers, browserHosts } from "./browsers.js";
import { readWorkflows } from "./ci.js";
import { detectGoBuild } from "./go.js";
import { detectJavaBuild } from "./java.js";
import { detectNodeBuild } from "./node.js";
import { detectDotnetBuild, detectMakeTest, detectPhpBuild, detectRubyBuild, detectRustBuild } from "./other.js";
import { detectPythonBuild } from "./python.js";
import { readRegistries } from "./registries.js";
import type { BuildDetection, BuildDetector } from "./types.js";
import { readVersions } from "./versions.js";

export const SCANNER_VERSION = "1";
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
const NOT_READ_CI: ReadonlyArray<[string, string]> = [[".gitlab-ci.yml", "GitLab CI"], [".circleci/config.yml", "CircleCI"], ["Jenkinsfile", "Jenkins"], ["azure-pipelines.yml", "Azure Pipelines"], ["bitbucket-pipelines.yml", "Bitbucket Pipelines"]];
const LOCK_FILE = /(?:\.lock|lock\.json|lock\.yaml|\.sum)$/u;

const safeRelative = (value: string | undefined): string | undefined => (value !== undefined && RELATIVE_PATH.test(value) && !value.startsWith("/") && !value.split("/").includes("..") ? value : undefined);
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
    const raw = text?.split("\n")[located.line - 1]?.trim().slice(0, 200);
    quote = raw !== undefined && raw !== "" && redactText(raw) === raw ? raw : undefined;
  }
  return { kind: "scan", detector, file, ...(quote === undefined ? {} : { quote }) };
}

const lineText = (command: ProjectCommand, folder: string): string => (folder === "." ? formatCommandLine(command) : `cd ${folder} && ${formatCommandLine(command)}`);

/** Everything one ecosystem detector found in one folder, as lines and checks. A line the Environment would refuse is left out, said in a note. */
async function convert(reader: RepositoryReader, folder: string, detector: string, found: Partial<BuildDetection>, out: { install: Line[]; checks: Check[]; notes: string[] }, ids: Set<string>): Promise<void> {
  for (const item of found.setupCommands ?? []) {
    const text = lineText(item.value, folder);
    if ("problem" in lineProblem(text, "repo", false)) { out.notes.push(`A ${detector} install line was left out because it is not a plain command.`); continue; }
    out.install.push({ text, source: await sourceOf(reader, folder, item.source, detector) });
  }
  for (const item of found.checks ?? []) {
    const check = item.value;
    const text = lineText(check.command, folder);
    if ("problem" in lineProblem(text, "repo", false)) { out.notes.push(`A ${detector} check was left out because it is not a plain command.`); continue; }
    const prefix = folder === "." ? "" : `${folder}/`;
    const base = (check.id.toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^[^a-z]+/u, "") || "check").slice(0, 40);
    let id = folder === "." ? base : `${base}-${slug(folder)}`.slice(0, 63);
    for (let n = 2; ids.has(id); n += 1) id = `${base}-${String(n)}`.slice(0, 63);
    ids.add(id);
    const kind = KINDS.has(check.kind) ? check.kind : "other";
    const report = safeRelative(check.reportPath === undefined ? undefined : `${prefix}${check.reportPath}`);
    const coverage = safeRelative(check.coveragePath === undefined ? undefined : `${prefix}${check.coveragePath}`);
    const sarif = safeRelative(check.sarifPath === undefined ? undefined : `${prefix}${check.sarifPath}`);
    // Test selection only for a test check that is one program and its arguments (never a shell line), with the placeholder exactly once.
    const selectable = kind === "test" && !text.includes("&&") && check.selectArgs !== undefined && check.selectArgs.filter((arg) => arg === "{tests}").length === 1;
    out.checks.push({
      id, label: check.label.slice(0, 80), text, kind, source: await sourceOf(reader, folder, item.source, detector),
      ...(report === undefined ? {} : { reportPath: report }), ...(coverage === undefined ? {} : { coveragePath: coverage }), ...(sarif === undefined ? {} : { sarifPath: sarif }),
      ...(selectable ? { selectArgs: [...check.selectArgs!] } : {}),
    });
  }
  for (const note of found.notes ?? []) out.notes.push(note);
}

const CI_KIND = (words: readonly string[]): "test" | "lint" | "typecheck" | "build" => {
  const program = (words[0] === "npx" || words[0] === "uv" ? words[1] === "run" ? words[2] : words[1] : words[0]) ?? "";
  if (/^(?:eslint|ruff|flake8|pylint|rubocop)$/u.test(program) || /\blint\b/u.test(words.join(" "))) return "lint";
  if (/^(?:tsc|mypy|pyright)$/u.test(program) || /\btype-?check\b/u.test(words.join(" "))) return "typecheck";
  if (/\bbuild\b/u.test(words.join(" ")) && !/\btest\b/u.test(words.join(" "))) return "build";
  return "test";
};

export interface ScanInput { repo: string; commit: string }

/** The scan of one repository. Never throws on what a file holds. */
export async function scanRepository(base: RepositoryReader, input: ScanInput): Promise<ScanRepo> {
  let reads = 0;
  let readLimitHit = false;
  const reader: RepositoryReader = {
    paths: base.paths,
    ...(base.truncated === true ? { truncated: true } : {}),
    budgetExhausted: () => readLimitHit || base.budgetExhausted?.() === true,
    async read(path) {
      if (reads >= SCAN_LIMITS.reads) { readLimitHit = true; return undefined; }
      reads += 1;
      return base.read(path);
    },
  };
  const out = { install: [] as Line[], checks: [] as Check[], notes: [] as string[] };
  const ecosystems: ScanRepo["ecosystems"] = [];
  const versions: ScanRepo["versions"] = [];
  const browsers: ScanRepo["browserDownloads"] = [];
  const registries: ScanRepo["registries"] = [];
  const ids = new Set<string>();
  const { folders, cut } = foldersOf(reader.paths);
  if (cut) out.notes.push(`This repository has more than ${String(SCAN_LIMITS.folders)} package folders; only the first ${String(SCAN_LIMITS.folders)} were read.`);
  const rootEcosystems = new Set<string>();
  for (const folder of folders) {
    const view = under(reader, folder);
    for (const eco of ECOSYSTEMS) {
      // A folder below the top gets its own install only when its ecosystem has no top-level setup, or it carries its own lockfile (one install at the top covers a workspace).
      if (folder !== "." && rootEcosystems.has(eco.id) && !view.paths.some((path) => /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|poetry\.lock|go\.mod|Cargo\.lock)$/u.test(path))) continue;
      let found: Partial<BuildDetection>;
      try { found = await eco.detect({ repo: view, cwd: folder }); } catch { out.notes.push(`The ${eco.id} reader could not finish.`); continue; }
      if ((found.setupCommands?.length ?? 0) + (found.checks?.length ?? 0) === 0) { for (const note of found.notes ?? []) out.notes.push(note); continue; }
      if (folder === ".") rootEcosystems.add(eco.id);
      const manager = eco.id === "node" ? (view.paths.includes("pnpm-lock.yaml") ? "pnpm" : view.paths.includes("yarn.lock") ? "yarn" : "npm") : eco.id === "python" ? (view.paths.includes("uv.lock") ? "uv" : view.paths.includes("poetry.lock") ? "poetry" : "pip") : undefined;
      ecosystems.push({ id: eco.id, folder, ...(manager === undefined ? {} : { manager }) });
      await convert(reader, folder, eco.id, found, out, ids);
    }
    versions.push(...await readVersions(reader, folder));
    browsers.push(...await readBrowsers(reader, folder));
    registries.push(...await readRegistries(reader, folder));
  }
  // A Makefile `test` target counts only when no toolchain gave a test check.
  if (!out.checks.some((check) => check.kind === "test")) {
    const found = await detectMakeTest({ repo: reader, cwd: "." });
    if ((found.checks?.length ?? 0) > 0) await convert(reader, ".", "make", found, out, ids);
  }

  // CI: the workflow files of the top of the repository, through the ONE CI reader.
  const workflows: Array<{ path: string; text: string }> = [];
  for (const path of reader.paths.filter((item) => /^\.github\/workflows\/[^/]+\.ya?ml$/iu.test(item)).sort().slice(0, SCAN_LIMITS.workflowFiles)) {
    const text = await reader.read(path);
    if (text !== undefined && text.length <= SCAN_LIMITS.workflowBytes) workflows.push({ path, text });
  }
  const ci = readWorkflows(workflows, "repo");
  const folderOf = (cwd: string): string | undefined => {
    const rel = cwd === "repo" ? "." : cwd.startsWith("repo/") ? cwd.slice(5) : undefined;
    return rel !== undefined && (rel === "." || (SAFE_FOLDER.test(rel) && reader.paths.some((path) => path.startsWith(`${rel}/`)))) ? rel : undefined;
  };
  const quoteOf = (value: string): string | undefined => { const text = value.trim().slice(0, 200); return redactText(text) === text ? text : undefined; };
  for (const item of ci.installs) {
    const folder = folderOf(item.cwd);
    if (folder === undefined) continue;
    const [executable = "", ...args] = item.words;
    const text = lineText({ cwd: folder, executable, args, timeoutSeconds: 1800 }, folder);
    if ("problem" in lineProblem(text, "repo", false) || out.install.some((line) => line.text === text)) continue;
    const quote = quoteOf(item.words.join(" "));
    out.install.push({ text, source: { kind: "ci", file: item.file, ...(quote === undefined ? {} : { quote }) } });
  }
  for (const [index, check] of ci.checks.entries()) {
    const folder = folderOf(check.cwd);
    if (folder === undefined) continue;
    const text = lineText({ cwd: folder, executable: check.executable, args: [...check.args], timeoutSeconds: 1800 }, folder);
    if ("problem" in lineProblem(text, "repo", false) || out.checks.some((item) => item.text === text)) continue;
    const quote = quoteOf([check.executable, ...check.args].join(" "));
    let id = `ci-${String(index + 1)}`;
    for (let n = 2; ids.has(id); n += 1) id = `ci-${String(index + 1)}-${String(n)}`;
    ids.add(id);
    out.checks.push({ id, label: (redactText(check.label) === check.label ? check.label : `CI: ${[check.executable, ...check.args].join(" ")}`).slice(0, 80), text, kind: CI_KIND([check.executable, ...check.args]), source: { kind: "ci", file: check.source, ...(quote === undefined ? {} : { quote }) } });
  }
  for (const item of ci.versions) { const quote = quoteOf(item.quote); versions.push({ tool: item.tool, spec: item.spec, folder: ".", source: { kind: "ci", file: item.file, ...(quote === undefined ? {} : { quote }) } }); }
  for (const item of ci.browsers) {
    const quote = quoteOf(item.quote);
    if (!browsers.some((existing) => existing.tool === item.tool)) browsers.push({ tool: item.tool, how: "separate_step", file: item.file, ...(quote === undefined ? {} : { quote }), hosts: [...browserHosts(item.tool)] });
    // The CI line adds a system-package flag the sandbox cannot use; the scan's own line is the browser alone, sourced as the scan's with the CI line as its quote.
    if (item.tool === "playwright" && !out.install.some((line) => line.text.includes("playwright install"))) out.install.push({ text: "npx playwright install chromium", source: { kind: "scan", detector: "browsers", file: item.file, ...(quote === undefined ? {} : { quote }) } });
  }
  out.notes.push(...ci.notes);
  for (const [file, name] of NOT_READ_CI) if (reader.paths.includes(file)) out.notes.push(`CI file not read: ${name}.`);

  // Quotes of manifest versions and browsers go through the redactor too.
  for (const version of versions) if (version.source.quote !== undefined && redactText(version.source.quote) !== version.source.quote) delete version.source.quote;
  for (const browser of browsers) if (browser.quote !== undefined && redactText(browser.quote) !== browser.quote) delete browser.quote;

  const installCut = out.install.length > SCAN_LIMITS.install;
  const checksCut = out.checks.length > SCAN_LIMITS.checks;
  if (installCut || checksCut) out.notes.push("Rovara found more install lines or checks than one repository can hold, so only the first ones are kept.");
  const partial = base.truncated === true || base.budgetExhausted?.() === true || readLimitHit || cut || installCut || checksCut;
  const body = {
    repo: input.repo, commit: input.commit, scannerVersion: SCANNER_VERSION, ecosystems,
    install: out.install.slice(0, SCAN_LIMITS.install), checks: out.checks.slice(0, SCAN_LIMITS.checks),
    versions: versions.slice(0, 40), browserDownloads: browsers.slice(0, 20), registries: registries.slice(0, 64),
  };
  const digest = createHash("sha256").update(canonicalJson({ ...body, state: partial ? "partial" : "read" })).digest("hex");
  return { ...body, state: partial ? "partial" : "read", ...(partial ? { words: SCAN_WORDS.partial } : {}), digest, notes: [...new Set(out.notes)].slice(0, 40) };
}

/** The texts a scan says a repository's files support: what SAVE compares a session's lines with (a line counts as from the repository only when its text is here). */
export function scanTexts(scan: Pick<ScanRepo, "install" | "checks">): ReadonlySet<string> {
  return new Set([...scan.install.map((line) => line.text), ...scan.checks.map((check) => check.text)]);
}
