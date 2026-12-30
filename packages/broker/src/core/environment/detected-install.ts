// A task on a project with NO saved setup still prepares its own workspace (owner, 2026-12-06: Rovara never refuses or blocks a task because of project setup). For each repository with no saved setup, the install lines
// Get ready itself would detect (the free scan: lockfiles and package.json, `scanRepositoryOf`) become the task's setup steps, best effort: the preparation runs them in its best-effort mode, so a failed step is recorded as
// "Setup couldn't finish" and the task goes on. A repository whose package manager is pnpm or yarn first gets its package manager enabled through corepack (that line never fails: when corepack cannot enable it, it says so plainly and the install lines still run with whatever is on PATH).
// Nothing here throws: a scan that cannot be made (no code host, a fault) adds no step, and the task starts and runs as it did before. Nothing is saved: the next task detects again (the scan is remembered by commit).
//
// A code host that cannot answer is not a reason to install nothing (beta 2026-12-06: the host's quota was spent at that second, the scan said "unavailable" and the task ran with no install while a good scan of the same repository
// was in the store). So: the scan is asked once more, with the minute's guard row skipped; if the host still cannot answer, the repository's LAST GOOD scan stands in for it when it was made at the base commit the host shows now,
// or when every lockfile and manifest (the set, and each one's content) is the same at both commits. When the host cannot even name the base commit, nothing on the host can confirm it, so the checkout confirms it: each install
// line runs behind a guard that compares the checkout's own lockfiles and manifests (paths and git content ids, `git ls-files -s`) with those the last good read recorded, and runs nothing, failing visibly with its reason, when
// they differ. A last good read that recorded no such list installs nothing. Otherwise nothing is installed and the row says why. Every outcome is kept as a `DetectedInstallRow` that the pull request's "Test setup" line prints: what was installed, or why nothing was.
import { parseCommandLine, type ProjectCommand, type RegistryView, type DocumentStore, type OrgId } from "@agentx/contracts";
import { handleOfRepository, type HostedRepository } from "./repository-handle.js";
import { createHash } from "node:crypto";
import { INSTALL_DECIDING_NAMES, hostFailureOf, installFileVersionsAt, lastGoodScanOf, sameInstallFiles, scanRepositoryOf, type InstallFileVersion, type ScanDeps, type ScanRepositoryHandle } from "./scan.js";
import { ENVIRONMENT_STEP_SECONDS, environmentRepositoriesOf } from "./store.js";
import type { DetectedInstallRow, EnvironmentUse } from "./derive.js";
import type { ScanRepo } from "@preplabsai/rovara-code-api";

/**
 * The line that makes `pnpm` and `yarn` available where Node ships corepack. The task sandbox runs as the image's non-root `node` user, which cannot write the folder `corepack enable` links into by default (/usr/local/bin): the plain
 * `corepack enable || true` failed there without a word, and the install line after it died with exit 127 (`pnpm: command not found`), so nothing was installed and the check `pnpm test` could not run either (beta 2026-12-06).
 * So the commands go into `bin` of the sandbox's Python user base (PYTHONUSERBASE, under the workspace, kept between the setup, the agent and the checks, and on PATH after the image's own folders: a tool the image has is never replaced
 * there). Outside a sandbox, with no PYTHONUSERBASE, it is the user's own `~/.local/bin`.
 * They are small scripts (`exec corepack pnpm "$@"`), never links: `corepack enable --install-directory` links them to corepack's own files outside the workspace, and the preparation refuses a workspace holding a link that leaves it
 * (prepare.ts `assertContainedSymlinks`), so every task with pnpm or yarn and no saved setup failed its preparation in 4 seconds (beta 2026-12-06, "workspace path escapes its root"). A link left there by an older run is removed first.
 * The corepack shim and `corepack pnpm` are the same program: both read `packageManager` and run the pinned version.
 *
 * Owner rule (2026-12-06): setup never stops a task, and an environment failure is reported, not hidden and not a stop. So this line never fails:
 * - When corepack is missing or the commands cannot be written, it says so in plain words ("Rovara couldn't enable pnpm or yarn: <reason>") and the install lines still run, with whatever pnpm or yarn is already on PATH. (A failed setup step would end
 *   the setup: the install AND the checks after it would not run.)
 * - When the commands are written, that folder goes FIRST on PATH for the rest of the SETUP only (the setup lines share one shell session that carries exported variables; the checks and the agent start from the sandbox's own PATH). The image's
 *   yarn is yarn classic and comes first on the sandbox's PATH, so without this a repository that pins yarn berry (`packageManager: "yarn@4..."`) would install with yarn 1; the corepack shim reads `packageManager` and runs the pinned one.
 * - A command the later setup lines cannot find is named in fixed words (`command not found: pnpm`), with the reason pnpm or yarn could not be enabled when there is one, through bash's `command_not_found_handle` (a function the
 *   session carries to the next lines). That is the end of the failed step's output the preparation records, so an exit 127 says which command and why.
 */
export const ENABLE_PACKAGE_MANAGER_LINE = [
  'B="${PYTHONUSERBASE:-$HOME/.local}/bin"',
  'command_not_found_handle() { echo "command not found: $1${ROVARA_PACKAGE_MANAGER_NOTE:+ ($ROVARA_PACKAGE_MANAGER_NOTE)}" >&2; return 127; }',
  'if ! command -v corepack >/dev/null 2>&1; then export ROVARA_PACKAGE_MANAGER_NOTE="Rovara couldn\'t enable pnpm or yarn: this environment has no corepack"; '
    + `elif why="$(mkdir -p "$B" 2>&1 && for t in pnpm pnpx yarn yarnpkg; do rm -f "$B/$t" && printf '#!/bin/sh\\nexec corepack %s "$@"\\n' "$t" > "$B/$t" && chmod 755 "$B/$t" || exit 1; done 2>&1)"; then export PATH="$B:$PATH"; `
    + 'else export ROVARA_PACKAGE_MANAGER_NOTE="Rovara couldn\'t enable pnpm or yarn: $(printf \'%s\' "$why" | tail -n 2 | tr -s \'\\n\\t\' \'  \' | cut -c1-200)"; fi',
  'if [ -n "${ROVARA_PACKAGE_MANAGER_NOTE:-}" ]; then echo "$ROVARA_PACKAGE_MANAGER_NOTE. The install still runs, with any pnpm or yarn already on PATH." >&2; fi',
].join("; ");

/** What the pull request says the line above did (the line itself is long shell; what it does is this). */
export const ENABLE_PACKAGE_MANAGER_SHOWN = "corepack enable pnpm yarn";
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
 * The checkout guard, a setup step of its own that comes before the install lines: it passes only when the checkout's install-deciding files (every lockfile and manifest git tracks, paths and content ids) hash to `digest`, the
 * last good read's; otherwise it fails with plain words, and the setup's install lines after it do not run (a failed setup step ends the setup). No repository text is in the line: the digest is hex, the names and words are fixed.
 * It is its own step so that a failed install step's headline names the install line itself ("Setup step 3 failed: `pnpm install --frozen-lockfile` (exit 127)"): a step's shown command is cut at 120 characters, and the guard in
 * front of the install line used all of them. The step starts with a no-op (`:`) that says what it is, so its own headline reads as that.
 */
export function installGuardLine(digest: string): string {
  if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("the digest is not a sha256");
  // sha256sum is GNU's (the image has it); a host without it (macOS) has `shasum -a 256`, which prints the same digest.
  const listed = `git ls-files -s | awk '{ split($0, part, "\\t"); name = part[2]; sub(/.*\\//, "", name); if (name ~ /${DECIDING_NAME_PATTERN}/) print $2 " " part[2] }' | LC_ALL=C sort | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64`;
  // A tool the guard needs that is missing is said as that, never as "the lockfiles differ": the pipeline's status is its last command's, so a missing git, awk or hash tool would otherwise read as a mismatch.
  const tools = `{ command -v git >/dev/null 2>&1 && command -v awk >/dev/null 2>&1 && { command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1; }; } || { echo "${GUARD_TOOLS_WORDS}" >&2; exit 1; }`;
  return `: Rovara checks the lockfiles are the ones of its last read; ${tools}; [ "$(${listed})" = "${digest}" ] || { echo "${GUARD_SKIPPED_WORDS}" >&2; exit 1; }`;
}

/** The guard and an install line as one shell line, in the order setup runs them (the guard first, then the line only when it passed). */
export const guardedInstallLine = (line: string, digest: string): string => `${installGuardLine(digest)}; ${line}`;

/**
 * The steps, and the lines the pull request says ran (the install lines, after the package manager line when one needs it). With `guard`, the checkout guard is the first step, and the install lines run only when it passed (the
 * guard is not one of the lines shown as installed: the row's words say the install ran only if the checkout's lockfiles were the same).
 */
function installPlanOf(lines: readonly string[], cwd: string, guard?: string): { steps: ProjectCommand[]; run: string[] } {
  const steps: ProjectCommand[] = [];
  const run: string[] = [];
  for (const line of lines) {
    try { steps.push(parseCommandLine(line, cwd, ENVIRONMENT_STEP_SECONDS)); run.push(line); } catch { /* a line that does not read is not run */ }
  }
  if (steps.length === 0) return { steps: [], run: [] };
  const enable = lines.some((line) => NEEDS_COREPACK.test(line));
  return {
    steps: [...(guard === undefined ? [] : [parseCommandLine(installGuardLine(guard), cwd, 120)]), ...(enable ? [parseCommandLine(ENABLE_PACKAGE_MANAGER_LINE, cwd, 120)] : []), ...steps],
    run: [...(enable ? [ENABLE_PACKAGE_MANAGER_SHOWN] : []), ...run],
  };
}

/** The words of a row whose install runs behind the checkout guard; the row keeps no other mark of it (`runsBehindGuard`). */
const ONLY_IF_SAME = "it runs only if the checkout's lockfiles and manifests are the same as at that read";
/** Whether a stored row's install lines run only when the checkout's lockfiles and manifests are the ones Rovara last read. */
export const runsBehindGuard = (row: Pick<DetectedInstallRow, "why">): boolean => row.why?.endsWith(ONLY_IF_SAME) === true;

/** The plain words a row carries for why a repository got no install step, or why its steps came from an earlier read. Fixed words, never repository text. */
export const DETECTED_INSTALL_WORDS = {
  nothingToInstall: "the repository has no install file Rovara knows (a lockfile or a package manifest)",
  unreadable: "Rovara could not read the repository just now, and had no earlier read of it to use",
  baseMoved: "Rovara could not read the repository just now, and its lockfile could not be confirmed unchanged since the last read",
  baseUnknown: "Rovara could not read the repository just now or name its base commit, and its last read did not record the lockfiles needed to confirm it in the checkout",
  notReadYet: "Rovara had not read the repository before this task started",
  lastReadUnrecorded: "Rovara's last read of the repository did not record the lockfiles needed to confirm it in the checkout",
  noHost: "the repository's code host is not connected",
  partial: "Rovara could only read part of the repository",
  lastRead: (commit: string) => `Rovara could not read the repository just now, so this is from its last good read (${commit.slice(0, 7)}) of the same lockfile`,
  lastReadHere: (commit: string) => `from Rovara's last read of the repository (${commit.slice(0, 7)}), taken when the task started; ${ONLY_IF_SAME}`,
  lastReadCheckout: (commit: string) => `Rovara could not read the repository just now, so this is from its last good read (${commit.slice(0, 7)}); ${ONLY_IF_SAME}`,
} as const;

type InstallLine = ScanRepo["install"][number];

/** The plain npm install line (alone, or in a repository folder) that writes a `package-lock.json` when there is none. Only npm: the scan reads a pnpm or yarn repository from its own lockfile, so it never plain-installs one. */
const NO_LOCKFILE_LINE = /^(?:cd [^\s&;|<>$`'"\\]+ && )?npm install$/u;
const LOCKFILE_SOURCE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/u;

/**
 * The line a task with no saved setup runs for one detected install line. A repository with no lockfile has its `npm install` read from `package.json` alone (the scan reads a lockfile's own line, `npm ci`, when there is one): that
 * line would CREATE `package-lock.json` in the checkout, a file the repository never had, so it runs with the option that does not write it. A line from a lockfile (a frozen install), or one that came from CI, is untouched, and
 * so is every line of a repository where the scan found a lockfile in any folder (an npm workspace's member is installed against the root's lockfile; the option would ignore it).
 */
export function detectedInstallLineOf(line: InstallLine, all: readonly InstallLine[] = [line]): string {
  const source = line.source as { kind?: unknown; detector?: unknown; file?: unknown } | undefined;
  const fromManifest = source?.kind === "scan" && source.detector === "node" && typeof source.file === "string" && /(?:^|\/)package\.json$/u.test(source.file);
  const lockfileSeen = all.some((other) => { const file = (other.source as { file?: unknown } | undefined)?.file; return typeof file === "string" && LOCKFILE_SOURCE.test(file); });
  return NO_LOCKFILE_LINE.test(line.text) && fromManifest && !lockfileSeen ? `${line.text} --no-package-lock` : line.text;
}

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

/**
 * The base commit the host shows now, or undefined when it cannot be asked or answers something that is not a commit. `notHere`: the code host of this process refuses every call (the dispatcher holds none, where a task's
 * preparation is sent from), so the repository was never read here and the words say that, not "could not read just now". A failure is logged with its class and code, never its message.
 */
export async function baseHeadOf(handle: ScanRepositoryHandle, log: ScanDeps["log"]): Promise<{ head?: string; notHere?: true }> {
  try {
    const head = await handle.host.baseBranchHead(handle.repository, handle.defaultBranch, handle.scope);
    return COMMIT.test(head) ? { head } : {};
  } catch (error) {
    const failure = hostFailureOf(error);
    log?.({ event: "detected_install.head_unavailable", repository: handle.name, ...failure });
    return failure.notReachedHere === true ? { notHere: true } : {};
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
  return installFromLastGood(deps, handle, scan);
}

/** The fields a log line adds when the code host of this process was never asked (see `baseHeadOf`). */
const notHereFields = (notHere: true | undefined): { notReachedHere?: true } => (notHere === true ? { notReachedHere: true } : {});

/**
 * The scan could not be made: the repository's last good scan stands in for it under the rules at the top of this file. `notHere` (the dispatcher's refusing code host) is worded as what it is, a read taken when the task started,
 * not "could not read just now".
 */
async function installFromLastGood(deps: ScanDeps, handle: ScanRepositoryHandle, scan: ScanRepo): Promise<{ scan: ScanRepo; why?: string; guard?: string }> {
  const { head, notHere } = await baseHeadOf(handle, deps.log);
  const last = await lastGoodScanOf(deps, handle);
  const here = notHere === true;
  if (last === undefined) {
    deps.log?.({ event: "detected_install.unavailable", repository: handle.name, lastGood: false, ...notHereFields(notHere) });
    return { scan, why: here ? DETECTED_INSTALL_WORDS.notReadYet : DETECTED_INSTALL_WORDS.unreadable };
  }
  if (head === undefined) {
    // Nothing on the host can confirm the last read: the checkout does, before each install line runs. A last read that recorded no lockfile list installs nothing.
    if (last.installFiles === undefined) {
      deps.log?.({ event: "detected_install.unavailable", repository: handle.name, lastGood: true, baseKnown: false, ...notHereFields(notHere) });
      return { scan, why: here ? DETECTED_INSTALL_WORDS.lastReadUnrecorded : DETECTED_INSTALL_WORDS.baseUnknown };
    }
    deps.log?.({ event: "detected_install.used_last_good", repository: handle.name, commit: last.commit, baseConfirmed: false, checkoutGuard: true, ...notHereFields(notHere) });
    return { scan: last.scan, why: here ? DETECTED_INSTALL_WORDS.lastReadHere(last.commit) : DETECTED_INSTALL_WORDS.lastReadCheckout(last.commit), guard: installFilesDigest(last.installFiles) };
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

/** The most a task's start waits for the repositories' reads: the start answers a person, and a read that is not in by then is only a missed head start. */
export const WARM_SCAN_WAIT_MS = 20_000;

/**
 * A task's preparation is sent from the dispatcher, which holds no code host and so cannot read the repository itself (beta 2026-12-06: "Rovara could not read the repository just now" on every task, and for a repository nobody had
 * opened before, nothing installed at all). The broker, which does hold the code host, reads each repository that has no saved setup when the task STARTS: the scan is remembered by commit, and its last good row (with the lockfiles'
 * content ids) is what the preparation then runs behind the checkout's own lockfile guard. Best effort and bounded: it never throws, never delays a start past `WARM_SCAN_WAIT_MS`, and writes only what a scan always writes.
 */
export async function warmInstallScans(deps: DetectedInstallDeps, project: string, definition: Definition, environment: Pick<EnvironmentUse, "pins">): Promise<void> {
  const missing = new Set(environment.pins.filter((pin) => pin.state === "not_set_up").map((pin) => pin.repo));
  if (missing.size === 0 || deps.codeHosts === undefined) return;
  const scans = (definition.repositories as readonly HostedRepository[]).filter((repository) => missing.has(repository.name)).map(async (repository) => {
    try {
      const handle = handleOfRepository(deps, repository);
      if (handle === undefined) return;
      const scan = await scanRepositoryOf({ store: deps.store, orgId: deps.companyId, project, now: () => (deps.now?.() ?? new Date()).getTime(), log: deps.log }, handle);
      deps.log?.({ event: "detected_install.warm_scan", repository: repository.name, state: scan.state });
    } catch (error) {
      deps.log?.({ event: "detected_install.warm_scan_failed", repository: repository.name, ...hostFailureOf(error) });
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.all(scans), new Promise<void>((resolve) => { timer = setTimeout(resolve, WARM_SCAN_WAIT_MS); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
      const handle = handleOfRepository(deps, repository)!;
      const found = await installScanOf({ store: deps.store, orgId: deps.companyId, project, now: () => (deps.now?.() ?? new Date()).getTime(), log: deps.log }, handle);
      const plan = installPlanOf(found.scan.install.map((line) => detectedInstallLineOf(line, found.scan.install)), paths.get(repository.name) ?? `repo/${repository.name}`, found.guard);
      added.push(...plan.steps);
      detected.push(rowOf(repository.name, plan.run, found.why, found.scan));
    } catch {
      deps.log?.({ event: "detected_install.not_read", repository: repository.name });
      detected.push(rowOf(repository.name, [], DETECTED_INSTALL_WORDS.unreadable, undefined));
    }
  }
  return { ...environment, ...(added.length === 0 ? {} : { setup: [...environment.setup, ...added] }), detected };
}
