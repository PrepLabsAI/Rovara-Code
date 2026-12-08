// What the answer service shows the model before its first lookup (G1205-244): each readable repository's name, the files at its top level, and its top-level manifests and README, read at the commit bound for the
// answer. Without it a project with no wiki yet gave the model nothing to open: it had no repository name and no path, so a plain question about the repository ("which packages are in this monorepo, and what runs the
// tests for one of them?") ended "I don't know" although the answer sits in package.json and pnpm-workspace.yaml.
//
//  - Read-only and bounded: at most three repositories, a fixed list of top-level file names, a few lines of each, the first few package manifests of the usual workspace folders, a byte cap on the whole, and a clock.
//  - The same refusals as a code lookup: a secret-shaped name or a file with a private key block is never shown, every line is redacted, and the text is framed as untrusted data.
//  - These reads are not the model's lookups: they do not use its eight calls or six files, and a citation is still checked by Code's own re-read at the commit (verify.ts), whoever opened the file.
//  - Never throws. `answered` says whether the code host answered at all (a read that found no file counts; a host that failed does not), so the service can say "couldn't read the code" instead of "I don't know".
import { isSafeCitedPath } from "../citations/citation-check.js";
import { frameUntrusted } from "./frame.js";
import type { AnswerCodeSource } from "./ports.js";
import { holdsPrivateKey, redactedLines, secretShapedPath } from "./secret-files.js";

export const OVERVIEW_LIMITS = {
  repositories: 3,
  /** Lines of one top-level manifest, of the README, and of one workspace package's manifest. */
  manifestLines: 80,
  readmeLines: 50,
  childLines: 40,
  /** How far into a package.json its `scripts` block is looked for, and the most lines of that block shown when it lies past the first lines. */
  scriptsScanLines: 400,
  scriptsLines: 40,
  /** Workspace folders listed, and package manifests read from them in all (per repository). */
  workspaceFolders: 3,
  childManifests: 6,
  /** Names shown for one folder. */
  names: 40,
  /** The whole overview, in UTF-8 bytes, as the model is shown it. */
  frameBytes: 14_000,
  readTimeoutMs: 6_000,
  /** The most an answer waits for the whole overview. */
  waitMs: 12_000,
} as const;

/** Top-level files that say what a repository is and how it is built and tested, in the order shown. */
export const OVERVIEW_ROOT_FILES = ["package.json", "pnpm-workspace.yaml", "lerna.json", "nx.json", "turbo.json", "deno.json", "Makefile", "justfile", "Taskfile.yml", "pyproject.toml", "tox.ini", "pytest.ini", "setup.cfg", "Pipfile", "Cargo.toml", "go.mod", "go.work", "pom.xml", "settings.gradle", "build.gradle", "composer.json", "Gemfile", "Rakefile", "README.md", "README", "README.rst", "CLAUDE.md", "AGENTS.md", "CONTRIBUTING.md"] as const;
/** Tried when the host cannot list a folder: only the names most repositories have. */
const BLIND_ROOT_FILES: readonly string[] = ["package.json", "pnpm-workspace.yaml", "Makefile", "pyproject.toml", "Cargo.toml", "go.mod", "README.md", "CLAUDE.md", "AGENTS.md"];
/** Where CI says how a repository is tested: only the names are listed, so the model can open one of them. */
const CI_FOLDER = ".github/workflows";
const WORKSPACE_FOLDERS: readonly string[] = ["packages", "apps", "libs", "services", "modules", "crates"];
const MANIFESTS_WITH_WORKSPACES: readonly string[] = ["package.json", "pnpm-workspace.yaml"];

export interface RepositoryOverview {
  /** The framed text for the model, or undefined when nothing could be shown. */
  text: string | undefined;
  /** The code host answered at least once (a file that was not there still counts). False: the code could not be read for this overview. */
  answered: boolean;
}
const NOTHING: RepositoryOverview = { text: undefined, answered: false };

type Entry = { name: string; kind: "file" | "dir" | "other" };

const isReadmeName = (path: string): boolean => /^readme/iu.test(path);

/** The line indexes (0-based, end exclusive) of the `"scripts": {` block of a package.json's lines, or undefined when there is none. */
function scriptsBlock(all: readonly string[]): { from: number; end: number } | undefined {
  const from = all.findIndex((line) => /^\s*"scripts"\s*:\s*\{/u.test(line));
  if (from < 0) return undefined;
  let depth = 0;
  for (let index = from; index < all.length; index += 1) {
    for (const character of all[index]!) { if (character === "{") depth += 1; else if (character === "}") depth -= 1; }
    if (depth <= 0) return { from, end: index + 1 };
  }
  return { from, end: all.length };
}

/** The folder names and file names of a listing, files plain and folders with a slash. */
const shownNames = (entries: readonly Entry[]): string => {
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const shown = sorted.slice(0, OVERVIEW_LIMITS.names).map((entry) => (entry.kind === "dir" ? `${entry.name}/` : entry.name));
  return `${shown.join(", ")}${sorted.length > shown.length ? `, and ${String(sorted.length - shown.length)} more` : ""}`;
};

/** The two reads one repository's part is made of, each counting that the host answered through `seen`. */
function readersOf(code: AnswerCodeSource, name: string, commit: string, seen: { answered: boolean }) {
  const timeoutMs = OVERVIEW_LIMITS.readTimeoutMs;
  const folder = async (path: string): Promise<Entry[] | undefined> => {
    if (code.list === undefined) return undefined;
    try {
      const read = await code.list(name, path, commit, { timeoutMs });
      if (read !== undefined) seen.answered = true;
      // A secret-shaped or unsafe name (.env, a key file, an odd character) is not listed either: its name is never shown to the model.
      return read === undefined ? undefined : read.filter((entry) => !secretShapedPath(entry.name));
    } catch { return undefined; }
  };
  /**
   * The numbered lines of one file as a lookup would show them, or undefined when it is not there, not text, or refused. A package.json whose `scripts` block lies past the lines shown also shows that block (its own
   * line numbers, so a citation of it is checked at the right line): the test command is in `scripts`, and a long manifest can put it far down.
   */
  const lines = async (path: string, count: number): Promise<string | undefined> => {
    if (secretShapedPath(path) || !isSafeCitedPath(path)) return undefined;
    const isPackageJson = path === "package.json" || path.endsWith("/package.json");
    let text: string | undefined;
    try { text = await code.read(name, path, commit, { untilLine: isPackageJson ? Math.max(count, OVERVIEW_LIMITS.scriptsScanLines) : count, timeoutMs }); seen.answered = true; } catch { return undefined; }
    if (typeof text !== "string" || text.includes("\u0000") || holdsPrivateKey(text)) return undefined;
    const all = redactedLines(text).split("\n");
    const numbered = (from: number, to: number): string => all.slice(from, to).map((line, index) => `${String(from + index + 1).padStart(5)}: ${line.length > 400 ? `${line.slice(0, 400)}…` : line}`).join("\n");
    const first = numbered(0, count);
    if (!isPackageJson || all.length <= count) return first;
    const block = scriptsBlock(all);
    if (block === undefined) return first;
    // The part of the block the first lines did not show, from where they stopped (or where the block starts, when that is later).
    const start = Math.max(block.from, count);
    const end = Math.min(block.end, start + OVERVIEW_LIMITS.scriptsLines);
    return end <= start ? first : `${first}\n    …\n${numbered(start, end)}`;
  };
  return { folder, lines };
}

/** The usual workspace folders: what is in them, and the first package manifests, so the packages and how they depend on each other can be told without spending the model's own lookups. */
async function workspaceParts(readers: ReturnType<typeof readersOf>, name: string, root: Entry[] | undefined, workspaceRoot: boolean): Promise<string[]> {
  const parts: string[] = [];
  const folders = (root ?? []).filter((entry) => entry.kind === "dir" && WORKSPACE_FOLDERS.includes(entry.name)).slice(0, OVERVIEW_LIMITS.workspaceFolders);
  const children: string[] = [];
  for (const entry of folders) {
    const inside = await readers.folder(entry.name);
    if (inside === undefined) continue;
    parts.push(`${entry.name}/: ${inside.length === 0 ? "(empty)" : shownNames(inside)}`);
    if (workspaceRoot) children.push(...inside.filter((child) => child.kind === "dir").map((child) => `${entry.name}/${child.name}/package.json`));
  }
  const manifests = await Promise.all(children.slice(0, OVERVIEW_LIMITS.childManifests).map(async (path) => ({ path, text: await readers.lines(path, OVERVIEW_LIMITS.childLines) })));
  for (const { path, text } of manifests) if (text !== undefined) parts.push(`--- ${name}/${path}\n${text}`);
  return parts;
}

/** One repository's part of the overview. Counts whether the host answered through `seen`. */
async function repositoryPart(code: AnswerCodeSource, name: string, commit: string, seen: { answered: boolean }): Promise<string> {
  const readers = readersOf(code, name, commit, seen);
  const parts: string[] = [`Repository "${name}" at commit ${commit.slice(0, 12)}. Its name, as code_read takes it, is "${name}".`];
  const root = await readers.folder("");
  if (root !== undefined) parts.push(`Top level: ${root.length === 0 ? "(empty)" : shownNames(root)}`);
  const present = new Set((root ?? []).filter((entry) => entry.kind === "file").map((entry) => entry.name));
  const wanted = root === undefined ? BLIND_ROOT_FILES : OVERVIEW_ROOT_FILES.filter((file) => present.has(file));
  const files = await Promise.all(wanted.map(async (file) => ({ file, text: await readers.lines(file, isReadmeName(file) ? OVERVIEW_LIMITS.readmeLines : OVERVIEW_LIMITS.manifestLines) })));
  for (const { file, text } of files) if (text !== undefined) parts.push(`--- ${name}/${file}\n${text}`);
  parts.push(...await workspaceParts(readers, name, root, wanted.some((file) => MANIFESTS_WITH_WORKSPACES.includes(file))));
  // BETA-ANSWERS-1208: "where is the test command defined" is often a CI file. Its folder is listed (names only), never read blind.
  if ((root ?? []).some((entry) => entry.kind === "dir" && entry.name === ".github")) {
    const ci = await readers.folder(CI_FOLDER);
    if (ci !== undefined && ci.length > 0) parts.push(`${CI_FOLDER}/: ${shownNames(ci)}`);
  }
  return parts.join("\n");
}

/** The text cut to whole lines within `maxBytes` (UTF-8). */
function cutToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split("\n")) {
    used += Buffer.byteLength(line, "utf8") + 1;
    if (used > maxBytes) break;
    kept.push(line);
  }
  return kept.join("\n");
}

/** The overview of the project's readable repositories at the commits bound for this answer. Never throws and never reads more than the limits above. */
export async function repositoryOverview(code: AnswerCodeSource, heads: ReadonlyMap<string, string>): Promise<RepositoryOverview> {
  try {
    const seen = { answered: false };
    const readable = code.repositories.filter((name) => heads.has(name)).slice(0, OVERVIEW_LIMITS.repositories);
    if (readable.length === 0) return NOTHING;
    // Each repository gets its own share of the frame, so a long first repository can never push a later one's manifests out of what the model is shown.
    const share = Math.floor((OVERVIEW_LIMITS.frameBytes - 600) / readable.length);
    const parts = await Promise.all(readable.map(async (name) => cutToBytes(await repositoryPart(code, name, heads.get(name)!, seen), share)));
    const body = parts.join("\n\n");
    const text = frameUntrusted({ from: "the project's code", item: "repository-overview", text: body, maxBytes: OVERVIEW_LIMITS.frameBytes });
    return { text, answered: seen.answered };
  } catch {
    return NOTHING;
  }
}

/** `repositoryOverview` under the overview's own clock: the answer never waits longer than `OVERVIEW_LIMITS.waitMs`, and a slow host reads as "not answered" (the model's own lookups still count). */
export async function repositoryOverviewWithin(code: AnswerCodeSource, heads: ReadonlyMap<string, string>, waitMs: number = OVERVIEW_LIMITS.waitMs): Promise<RepositoryOverview> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([repositoryOverview(code, heads), new Promise<RepositoryOverview>((resolve) => { timer = setTimeout(() => { resolve(NOTHING); }, waitMs); timer.unref?.(); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Whether the answer could read the project's code at all: no repository had a head (every host failed or the project has none), or the code host never answered a single read (the overview's or the model's). A
 * question that ends "not found" then says the code could not be read, never "I don't know".
 */
export const codeWasUnreadable = (input: { heads: ReadonlyMap<string, string>; overview: Pick<RepositoryOverview, "answered">; lookupsAnswered: number }): boolean =>
  input.heads.size === 0 || (!input.overview.answered && input.lookupsAnswered === 0);
