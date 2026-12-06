// A task on a project with NO saved setup still prepares its own workspace (owner, 2026-12-06: Rovara never refuses or blocks a task because of project setup). For each repository with no saved setup, the install lines
// Get ready itself would detect (the free scan: lockfiles and package.json, `scanRepositoryOf`) become the task's setup steps, best effort: the preparation runs them in its best-effort mode, so a failed step is recorded as
// "Setup couldn't finish" and the task goes on. A repository whose package manager is pnpm or yarn first gets its package manager enabled through corepack (a failure of that line is a failed setup step like any other: recorded and shown, and the install lines after it do not run).
// Nothing here throws: a scan that cannot be made (no code host, a fault) adds no step, and the task starts and runs as it did before. Nothing is saved: the next task detects again (the scan is remembered by commit).
//
// A code host that cannot answer is not a reason to install nothing (beta 2026-12-06: the host's quota was spent at that second, the scan said "unavailable" and the task ran with no install while a good scan of the same repository
// was in the store). So: the scan is asked once more, with the minute's guard row skipped; if the host still cannot answer, the repository's LAST GOOD scan stands in for it when it was made at the base commit the host shows now,
// or when every lockfile and manifest (the set, and each one's content) is the same at both commits. When the host cannot even name the base commit, nothing on the host can confirm it, so the checkout confirms it: each install
// line runs behind a guard that compares the checkout's own lockfiles and manifests (paths and git content ids, `git ls-files -s`) with those the last good read recorded, and runs nothing, failing visibly with its reason, when
// they differ. A last good read that recorded no such list installs nothing. Otherwise nothing is installed and the row says why. Every outcome is kept as a `DetectedInstallRow` that the pull request's "Test setup" line prints: what was installed, or why nothing was.
import { parseCommandLine, type ProjectCommand, type RegistryView, type DocumentStore, type OrgId } from "@agentx/contracts";
import { codeHostForRecord } from "../../plugins/routing.js";
import { createHash } from "node:crypto";
import { INSTALL_DECIDING_NAMES, installFileVersionsAt, lastGoodScanOf, sameInstallFiles, scanRepositoryOf, type InstallFileVersion, type ScanDeps, type ScanRepositoryHandle } from "./scan.js";
import { ENVIRONMENT_STEP_SECONDS, environmentRepositoriesOf } from "./store.js";
import type { DetectedInstallRow, EnvironmentUse } from "./derive.js";
import type { ScanRepo } from "@preplabsai/rovara-code-api";

/**
 * The line that makes `pnpm` and `yarn` available where Node ships corepack. The task sandbox runs as the image's non-root `node` user, which cannot write the folder `corepack enable` links into by default (/usr/local/bin): the plain
 * `corepack enable || true` failed there without a word, and the install line after it died with exit 127 (`pnpm: command not found`), so nothing was installed and the check `pnpm test` could not run either (beta 2026-12-06).
 * So the links go into `bin` of the sandbox's Python user base (PYTHONUSERBASE, under the workspace, kept between the setup, the agent and the checks, and on PATH after the image's own folders: a tool the image has is never replaced), which
 * must exist first (`corepack enable --install-directory` refuses a folder that is not there). Outside a sandbox, with no PYTHONUSERBASE, it is the user's own `~/.local/bin`.
 * Its failure is NOT swallowed: the line is a setup step of its own, so when it fails the preparation records "Setup step N failed (exit E)" with this command, and the pull request's "Test setup" line says so. (`|| true` hid the real
 * reason: the install after it failed with 127 and the report named the install, not the missing package manager.) The install lines after a failed step do not run, as for any failed setup step.
 */
export const ENABLE_PACKAGE_MANAGER_LINE = 'mkdir -p "${PYTHONUSERBASE:-$HOME/.local}/bin" && corepack enable pnpm yarn --install-directory "${PYTHONUSERBASE:-$HOME/.local}/bin"';
const COMMIT = /^[a-f0-9]{40,64}$/u;
const NEEDS_COREPACK = /(?:^|[\s;&|])(?:pnpm|yarn)(?=\s|$)/u;

export interface DetectedInstallDeps {
  store: Pick<DocumentStore, "get" | "put">;
  companyId: OrgId;
  codeHosts?: RegistryView | undefined;
  now?: (() => Date) | undefined;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

type Definition = { repositories: readonly unknown[] };
type HostedRepository = { name: string; url: string; defaultBranch?: string; host?: { kind: string } };

/** The setup steps detected for one repository's install lines, with the package manager enabled first when a line needs it. Lines that do not read as commands are left out. */
export function stepsOfInstallLines(lines: readonly string[], cwd: string): ProjectCommand[] {
  return installPlanOf(lines, cwd).steps;
}

/** The awk pattern of the install-deciding file names (fixed words, never repository text). */
const DECIDING_NAME_PATTERN = `^(${[...INSTALL_DECIDING_NAMES].map((name) => name.replaceAll(".", "\\.")).join("|")})$`;
/** What the checkout guard says when the checkout's lockfiles differ from the last good read (fixed words: no quote, no shell character). */
const GUARD_SKIPPED_WORDS = "Rovara did not run this install: the lockfiles or manifests in this checkout are not the same as at its last good read of the repository";

/** What the checkout guard says when the environment lacks a tool it needs to read the checkout (fixed words: no quote, no shell character). */
const GUARD_TOOLS_WORDS = "Rovara did not run this install: this environment has no git, awk or sha256sum to confirm the lockfiles with";

/** The sha256 of the install-deciding files as `git ls-files -s` lists them in a checkout: one `<content id> <path>` line each, sorted byte by byte. */
export function installFilesDigest(files: readonly InstallFileVersion[]): string {
  const lines = files.map((file) => `${file.id} ${file.path}\n`).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(lines.join("")).digest("hex");
}

/**
 * An install line that runs only when the checkout's install-deciding files (every lockfile and manifest git tracks, paths and content ids) hash to `digest`, the last good read's; otherwise it runs nothing and fails with
 * plain words. No repository text is in the line: the digest is hex, the names and words are fixed.
 */
export function guardedInstallLine(line: string, digest: string): string {
  if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("the digest is not a sha256");
  // sha256sum is GNU's (the image has it); a host without it (macOS) has `shasum -a 256`, which prints the same digest.
  const listed = `git ls-files -s | awk '{ split($0, part, "\\t"); name = part[2]; sub(/.*\\//, "", name); if (name ~ /${DECIDING_NAME_PATTERN}/) print $2 " " part[2] }' | LC_ALL=C sort | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64`;
  // A tool the guard needs that is missing is said as that, never as "the lockfiles differ": the pipeline's status is its last command's, so a missing git, awk or hash tool would otherwise read as a mismatch.
  const tools = `{ command -v git >/dev/null 2>&1 && command -v awk >/dev/null 2>&1 && { command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1; }; } || { echo "${GUARD_TOOLS_WORDS}" >&2; exit 1; }`;
  return `${tools}; [ "$(${listed})" = "${digest}" ] || { echo "${GUARD_SKIPPED_WORDS}" >&2; exit 1; }; ${line}`;
}

/** The steps and, one for one, the lines they run (what the pull request says was installed). With `guard`, each install line runs behind the checkout guard (the line shown is the install line itself). */
function installPlanOf(lines: readonly string[], cwd: string, guard?: string): { steps: ProjectCommand[]; run: string[] } {
  const steps: ProjectCommand[] = [];
  const run: string[] = [];
  for (const line of lines) {
    try { steps.push(parseCommandLine(guard === undefined ? line : guardedInstallLine(line, guard), cwd, ENVIRONMENT_STEP_SECONDS)); run.push(line); } catch { /* a line that does not read is not run */ }
  }
  if (steps.length === 0) return { steps: [], run: [] };
  return lines.some((line) => NEEDS_COREPACK.test(line)) ? { steps: [parseCommandLine(ENABLE_PACKAGE_MANAGER_LINE, cwd, 120), ...steps], run: [ENABLE_PACKAGE_MANAGER_LINE, ...run] } : { steps, run };
}

/** The plain words a row carries for why a repository got no install step, or why its steps came from an earlier read. Fixed words, never repository text. */
export const DETECTED_INSTALL_WORDS = {
  nothingToInstall: "the repository has no install file Rovara knows (a lockfile or a package manifest)",
  unreadable: "Rovara could not read the repository just now, and had no earlier read of it to use",
  baseMoved: "Rovara could not read the repository just now, and its lockfile could not be confirmed unchanged since the last read",
  baseUnknown: "Rovara could not read the repository just now or name its base commit, and its last read did not record the lockfiles needed to confirm it in the checkout",
  noHost: "the repository's code host is not connected",
  partial: "Rovara could only read part of the repository",
  lastRead: (commit: string) => `Rovara could not read the repository just now, so this is from its last good read (${commit.slice(0, 7)}) of the same lockfile`,
  lastReadCheckout: (commit: string) => `Rovara could not read the repository just now, so this is from its last good read (${commit.slice(0, 7)}); it runs only if the checkout's lockfiles and manifests are the same as at that read`,
} as const;

type InstallLine = ScanRepo["install"][number];

/** The files the install lines came from (the lockfile or manifest each was read from), each once. */
const sourceFilesOf = (install: readonly InstallLine[]): string[] => [...new Set(install.flatMap((line) => { const file = (line.source as { file?: unknown } | undefined)?.file; return typeof file === "string" && file !== "" ? [file] : []; }))];

/** The most files one fallback may read at two commits: a longer list is "not confirmed" (the call count of a host that is already failing stays small). */
const LOCKFILE_COMPARE_MAX = 8;

/** The paths of the install-deciding files in a repository at one commit, sorted; undefined when the host cannot list it or the list was cut. */
async function installFilesAt(handle: ScanRepositoryHandle, revision: string): Promise<string[] | undefined> {
  if (handle.host.repositoryTree === undefined) return undefined;
  const tree = await handle.host.repositoryTree(handle.repository, revision, handle.scope, { timeoutMs: 8_000 });
  if (!tree.complete) return undefined;
  return tree.entries.filter((entry) => entry.kind === "file" && INSTALL_DECIDING_NAMES.has(entry.path.split("/").at(-1) ?? "")).map((entry) => entry.path).sort();
}

/**
 * Whether the install lines of the last good scan still hold at the base now: every file they came from reads the same at the commit it was made at and at the base now, AND the set of install-deciding files (lockfiles and
 * manifests) is the same at both commits, so a lockfile added or removed since (a package manager switched) is not missed. Any read that fails, a list that was cut, or any difference is "not confirmed".
 */
async function lockfilesUnchanged(handle: ScanRepositoryHandle, last: { scan: ScanRepo; commit: string; installFiles?: InstallFileVersion[] }, head: string): Promise<boolean> {
  // The last good read recorded every lockfile and manifest with its content id: one tree read at the base now confirms them all, whatever their size.
  if (last.installFiles !== undefined && handle.host.setupFileVersions !== undefined) {
    const now = await installFileVersionsAt(handle, head);
    return now !== undefined && sameInstallFiles(last.installFiles, now);
  }
  const files = sourceFilesOf(last.scan.install);
  if (files.length === 0 || files.length > LOCKFILE_COMPARE_MAX) return false;
  try {
    for (const file of files) {
      const options = { maxBytes: 256 * 1024, timeoutMs: 8_000 };
      const [before, now] = await Promise.all([handle.host.fileAtRevision(handle.repository, file, last.commit, handle.scope, options), handle.host.fileAtRevision(handle.repository, file, head, handle.scope, options)]);
      if (before === undefined || before !== now) return false;
    }
    const [thenFiles, nowFiles] = await Promise.all([installFilesAt(handle, last.commit), installFilesAt(handle, head)]);
    return thenFiles !== undefined && nowFiles !== undefined && thenFiles.length === nowFiles.length && thenFiles.every((path, index) => path === nowFiles[index]);
  } catch {
    return false;
  }
}

/** The base commit the host shows now, or undefined when it cannot be asked or answers something that is not a commit. */
async function baseHeadOf(handle: ScanRepositoryHandle): Promise<string | undefined> {
  try {
    const head = await handle.host.baseBranchHead(handle.repository, handle.defaultBranch, handle.scope);
    return COMMIT.test(head) ? head : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The scan whose install lines a task with no saved setup runs, and the words about where it came from. A live scan stands. When the host cannot answer (`unavailable`): ask once more, skipping the guard row; if it still
 * cannot, the repository's last good scan stands in under the rules at the top of this file. Never throws.
 */
export async function installScanOf(deps: ScanDeps, handle: ScanRepositoryHandle): Promise<{ scan: ScanRepo; why?: string; guard?: string }> {
  let scan = await scanRepositoryOf(deps, handle);
  if (scan.state === "unavailable") {
    deps.log?.({ event: "detected_install.scan_unavailable_retry", repository: handle.name });
    scan = await scanRepositoryOf(deps, handle, { fresh: true });
  }
  if (scan.state !== "unavailable") return { scan, ...(scan.state === "partial" ? { why: DETECTED_INSTALL_WORDS.partial } : {}) };
  const last = await lastGoodScanOf(deps, handle);
  if (last === undefined) {
    deps.log?.({ event: "detected_install.unavailable", repository: handle.name, lastGood: false });
    return { scan, why: DETECTED_INSTALL_WORDS.unreadable };
  }
  const head = await baseHeadOf(handle);
  if (head === undefined) {
    // Nothing on the host can confirm the last read: the checkout does, before each install line runs. A last read that recorded no lockfile list installs nothing.
    if (last.installFiles === undefined) {
      deps.log?.({ event: "detected_install.unavailable", repository: handle.name, lastGood: true, baseKnown: false });
      return { scan, why: DETECTED_INSTALL_WORDS.baseUnknown };
    }
    deps.log?.({ event: "detected_install.used_last_good", repository: handle.name, commit: last.commit, baseConfirmed: false, checkoutGuard: true });
    return { scan: last.scan, why: DETECTED_INSTALL_WORDS.lastReadCheckout(last.commit), guard: installFilesDigest(last.installFiles) };
  }
  if (head === last.commit || await lockfilesUnchanged(handle, last, head)) {
    deps.log?.({ event: "detected_install.used_last_good", repository: handle.name, commit: last.commit, baseConfirmed: true, sameCommit: head === last.commit });
    return { scan: last.scan, why: DETECTED_INSTALL_WORDS.lastRead(last.commit) };
  }
  deps.log?.({ event: "detected_install.unavailable", repository: handle.name, lastGood: true, baseMoved: true });
  return { scan, why: DETECTED_INSTALL_WORDS.baseMoved };
}

/** What the row says about one repository: the lines run, and the words that go with them (why none, or where they came from). */
function rowOf(repo: string, lines: readonly string[], why: string | undefined, scan: ScanRepo | undefined): DetectedInstallRow {
  const reason = why ?? (lines.length === 0 ? (scan === undefined ? DETECTED_INSTALL_WORDS.noHost : DETECTED_INSTALL_WORDS.nothingToInstall) : undefined);
  return { repo, installed: [...lines], ...(reason === undefined ? {} : { why: reason }) };
}

/**
 * The environment with the detected install steps added for every repository that has no saved setup (`not_set_up`), and one `DetectedInstallRow` for each of them saying what was installed or why nothing was.
 * Repositories that are set up, unreadable or too large are left exactly as they were (a saved setup, even a broken one, is the person's to mend, never replaced by a guess). Never throws.
 */
export async function withDetectedInstall(deps: DetectedInstallDeps, project: string, definition: Definition, environment: EnvironmentUse): Promise<EnvironmentUse> {
  const missing = new Set(environment.pins.filter((pin) => pin.state === "not_set_up").map((pin) => pin.repo));
  if (missing.size === 0) return environment;
  const hosted = (definition.repositories as readonly HostedRepository[]).filter((repository) => missing.has(repository.name));
  const paths = new Map(environmentRepositoriesOf(definition.repositories).map((repository) => [repository.name, repository.path]));
  const added: ProjectCommand[] = [];
  const detected: DetectedInstallRow[] = [];
  for (const repository of hosted) {
    if (deps.codeHosts === undefined) { detected.push(rowOf(repository.name, [], undefined, undefined)); continue; }
    try {
      const handle: ScanRepositoryHandle = {
        name: repository.name, defaultBranch: repository.defaultBranch ?? "main", repository: { url: repository.url }, scope: { orgId: deps.companyId },
        host: codeHostForRecord(deps.codeHosts, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }),
      };
      const found = await installScanOf({ store: deps.store, orgId: deps.companyId, project, now: () => (deps.now?.() ?? new Date()).getTime(), log: deps.log }, handle);
      const plan = installPlanOf(found.scan.install.map((line) => line.text), paths.get(repository.name) ?? `repo/${repository.name}`, found.guard);
      added.push(...plan.steps);
      detected.push(rowOf(repository.name, plan.run, found.why, found.scan));
    } catch {
      deps.log?.({ event: "detected_install.not_read", repository: repository.name });
      detected.push(rowOf(repository.name, [], DETECTED_INSTALL_WORDS.unreadable, undefined));
    }
  }
  return { ...environment, ...(added.length === 0 ? {} : { setup: [...environment.setup, ...added] }), detected };
}
