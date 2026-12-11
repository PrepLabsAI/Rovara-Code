// N4 / R3-6: the login-bypass judge (login-bypass.ts) run over a range of commits through any Git runner, so the worker's push check (worker/src/login-bypass-guard.ts) and the local loop's (cli/src/loop/publish.ts) read a change the same way.
// Git does the diffing, with the caller's runner (which isolates Git from the repository's own configuration). The scan reads names first (a file's name is judged without its content), then the patches of the files whose content can
// hold a sign-in check: source files outside the test paths. A patch too large to read is not skipped: it throws `LoginBypassUnreadableError`, and the caller stops the push with the fixed unreadable words.
import { findLoginBypasses, type LoginBypassFinding } from "./login-bypass.js";

/** Runs one Git command in the repository (arguments after `git`) and returns its output. */
export type LoginBypassGit = (args: string[]) => Promise<string>;

/** The words a push is stopped with when the change cannot be read to judge it. */
export const LOGIN_BYPASS_UNREADABLE_WORDS = "Rovara could not read this change to check it for a way to skip sign-in, so it did not push";

export class LoginBypassUnreadableError extends Error {
  constructor() { super(LOGIN_BYPASS_UNREADABLE_WORDS); this.name = "LoginBypassUnreadableError"; }
}

/** The empty tree: what a root commit is compared with. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** Source files whose content can hold a sign-in check (settings files are read too: CONFIG_FILE); a lockfile, an image, a minified bundle or a snapshot cannot. */
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|go|php|java|kt|cs|rs|ex|exs|vue|svelte|erb|haml|scala|swift|sh)$/iu;
/** Files that hold settings, not code (`.env*`, config, CI, a Dockerfile, a compose file, a manifest): read for the stand-in switches (login-bypass.ts `stand_in_switch`). */
const CONFIG_FILE = /(?:(?:^|\/)(?:\.env[^/]*|Dockerfile[^/]*|[^/]*docker-compose[^/]*|Makefile|Procfile|Justfile)|\.(?:ya?ml|json|jsonc|toml|ini|cfg|conf|properties|env|tf|tfvars|hcl|plist|xml|gradle|mk)|\.github\/.*)$/iu;
const GENERATED_FILE = /(?:\.min\.[cm]?js|\.d\.ts|\.map|\.snap|\.generated\.\w+|-lock\.\w+)$/iu;
/** Paths to a `git diff` call, so no command line grows past what an environment allows. */
const PATCH_CHUNK = 50;
const literal = (path: string): string => `:(top,literal)${path}`;

const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--ignore-submodules=none", "-M", "--diff-filter=ACMR"];

interface Changed { path: string; added: boolean }

/** The files `from..to` adds, changes or renames (added: the file is new at this path, a rename's target included). */
async function changedFiles(git: LoginBypassGit, from: string, to: string): Promise<Changed[]> {
  const tokens = (await git(["diff", "--name-status", "-z", ...DIFF_FLAGS, from, to])).split("\0");
  const files: Changed[] = [];
  for (let at = 0; at < tokens.length; at += 1) {
    const status = tokens[at]!;
    if (status === "") continue;
    const letter = status[0]!;
    if (letter === "R" || letter === "C") { const path = tokens[at + 2]; at += 2; if (path !== undefined && path !== "") files.push({ path, added: true }); }
    else { const path = tokens[at + 1]; at += 1; if (path !== undefined && path !== "") files.push({ path, added: letter === "A" }); }
  }
  return files;
}

/** The patches of the files, in chunks; a chunk too large for one read is read file by file, and a file too large alone is unreadable. */
async function patches(git: LoginBypassGit, from: string, to: string, paths: readonly string[]): Promise<string> {
  const parts: string[] = [];
  for (let at = 0; at < paths.length; at += PATCH_CHUNK) {
    const chunk = paths.slice(at, at + PATCH_CHUNK);
    try {
      parts.push(await git(["diff", "-U3", ...DIFF_FLAGS, from, to, "--", ...chunk.map(literal)]));
    } catch {
      for (const path of chunk) {
        try { parts.push(await git(["diff", "-U3", ...DIFF_FLAGS, from, to, "--", literal(path)])); } catch { throw new LoginBypassUnreadableError(); }
      }
    }
  }
  return parts.join("\n");
}

/** The login bypasses `to` adds on top of `from` (two commits or trees). Throws `LoginBypassUnreadableError` when the change cannot be read. */
export async function loginBypassesBetween(git: LoginBypassGit, from: string, to: string, isTestPath: (path: string) => boolean): Promise<LoginBypassFinding[]> {
  let files: Changed[];
  try { files = await changedFiles(git, from, to); } catch { throw new LoginBypassUnreadableError(); }
  // A name is judged without its content: a new file is announced to the judge by a header alone.
  const names = files.filter((file) => file.added).map((file) => `diff --git a/${file.path} b/${file.path}\nnew file mode 100644`);
  const readable = files.filter((file) => !isTestPath(file.path) && (SOURCE_FILE.test(file.path) || CONFIG_FILE.test(file.path)) && !GENERATED_FILE.test(file.path)).map((file) => file.path);
  const content = readable.length === 0 ? "" : await patches(git, from, to, readable);
  return findLoginBypasses(`${names.join("\n")}\n${content}`, isTestPath);
}

/**
 * The login bypasses a commit adds, for a push: against `base` when the caller knows where the change started (a publication), else against the commit's parents. A path and kind is flagged only when the commit adds it
 * against EVERY parent, so a clean merge of the base (another person's bypass that came in with it), or a bypass an earlier push already put on the branch, is not flagged again. A root commit is compared with the empty tree.
 */
export async function loginBypassesAdded(git: LoginBypassGit, commit: string, isTestPath: (path: string) => boolean, base?: string): Promise<LoginBypassFinding[]> {
  if (base !== undefined) return loginBypassesBetween(git, base, commit, isTestPath);
  let parents: string[];
  try { parents = (await git(["rev-list", "--parents", "-n", "1", commit])).trim().split(/\s+/u).slice(1); } catch { throw new LoginBypassUnreadableError(); }
  const against = parents.length === 0 ? [EMPTY_TREE] : parents;
  const counts = new Map<string, { finding: LoginBypassFinding; parents: number }>();
  for (const parent of against) {
    for (const finding of await loginBypassesBetween(git, parent, commit, isTestPath)) {
      const key = `${finding.kind}\u0000${finding.path}`;
      const seen = counts.get(key);
      counts.set(key, { finding, parents: (seen?.parents ?? 0) + 1 });
    }
  }
  return [...counts.values()].filter((entry) => entry.parents === against.length).map((entry) => entry.finding);
}
