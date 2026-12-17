// ONE-PLAN 1210, M6b: a Get ready run's end becomes proof in the project's profile. The run's repository row says what ran (install, the checks with their pass or fail and seconds, whether the clean copy proved it, the asks a
// person still has to answer); this file turns it into the `UnitRun` the profile builder reads, with the run as evidence, then reads the repository at the run's commit through its code host (one tree read, the bounded reader
// the scan uses) and builds the profile of the unit the run covered. Best effort: the run's report never waits on, or fails because of, this.
//
// What the run did NOT prove stays missing and is listed as "Not checked" (P5). N3: a Get ready run also STARTS the app on its clean copy (worker `environment-run-app.ts`) and reports the start, the port, the ready path and the 2xx
// status in the row's `app`; that is what makes Run-the-app verified. A row with no `app` (the start was not tried, did not answer, or the run was an older worker) leaves it missing with its fix.
// M6a: a stored baseline (core/test-env/setup-baseline.ts, the trusted writer) gives Test its real number of tests and `baselineRef` names where the baseline is kept. TODAY-SPEED 1214: a test check that PASSED on a clean copy with
// no baseline stored (a project whose test command writes no report that could be counted, or a refused baseline) is verified too, with no count and no reference (the profile builder's `testCapability`): nothing failed, so nothing
// is excused. A check that failed or ran out of time with no baseline, or a row that is not a clean copy, is not verified: it says so and its fix is to run Get ready again.
import { boundedReader, detectAppStart, detectDependenciesGuarded, gradleMajorOf, profileProject, type Detection, type RepositoryReader, type StepProof, type UnitRun } from "@agentx/environment";
import type { CapabilityEvidence, DocumentStore, OrgId } from "@agentx/contracts";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import { changeProjectProfile } from "./profile-store.js";
import type { ScanRepositoryHandle } from "./scan.js";
import type { SetupBaselineOutcome } from "../test-env/setup-baseline.js";

const FILE_MAX_BYTES = 256 * 1024;
const HOST_TIMEOUT_MS = 8_000;

/** The part of a repository's row that the profile reads. */
export interface ProfileRow {
  repo: string;
  commit: string;
  outcome: string;
  reason?: string | undefined;
  verified: boolean;
  /** The install lines the run proved (read from the full row; absent in an older caller). */
  install?: ReadonlyArray<{ text: string }> | undefined;
  checks: ReadonlyArray<{ id: string; text: string; kind?: string | undefined; result?: { status: "passed" | "failed" | "slow"; seconds: number } | undefined }>;
  asks: ReadonlyArray<{ kind?: string | undefined; name?: string | undefined }>;
  /** N3: the app start the run saw answer 2xx on its clean copy (only on a verified row). */
  app?: { start: string; port: number; health: string; status: number } | undefined;
  /** Why the app was not started when the repository's declared seed step failed (only on a verified row); Run-the-app then reads "could not start" with these words. */
  appFailure?: string | undefined;
  /** PR-5: the tool versions the run's commands used (`{ node: "24" }`), reported by the worker and checked on arrival. */
  toolchain?: Readonly<Record<string, string>> | undefined;
}

const WORDS: Readonly<Record<string, string>> = Object.freeze({
  install_failed: "install failed", needs_token: "needs a package token", needs_secret: "needs a secret", needs_address: "needs an address", needs_version: "needs a newer language version", needs_code_change: "needs a code change", slow: "ran out of time",
});

const stepOf = (check: ProfileRow["checks"][number] | undefined, evidence: CapabilityEvidence): StepProof | undefined =>
  check?.result === undefined ? undefined : { ok: check.result.status === "passed", evidence, ...(check.result.status === "passed" ? {} : { why: check.result.status === "slow" ? "it ran out of time" : "a check failed" }) };

/**
 * The Test step the run proved. A stored baseline means the suite ran and its tests were counted, so old failures are told apart: Test is proven even when some of those tests fail. Without one it is never proven from the exit
 * code alone (`tests` 0, no `baselineRef`: the profile builder verifies that only for a passing check on a clean copy, as "ran clean, not counted"; any other run reads as "the failing tests were not saved").
 */
function testProofOf(test: ProfileRow["checks"][number] | undefined, evidence: CapabilityEvidence, baseline: SetupBaselineOutcome | undefined): UnitRun["test"] {
  if (test?.result === undefined) return undefined;
  const stored = baseline?.stored === true && test.result.status !== "slow" ? baseline : undefined;
  const step = stored === undefined ? stepOf(test, evidence) : { ok: true, evidence };
  // P5 review: the profile's Test step names the command that ran here (the row's own test check), not the scan's.
  return step === undefined ? undefined : { ...step, tests: stored?.tests ?? 0, minutes: Math.ceil(test.result.seconds / 60), baselineRef: stored?.baselineRef ?? "", ...(test.text.trim() === "" ? {} : { command: test.text }) };
}

/**
 * The Gradle major the run's lines used, when one of them runs the image's own Gradle (`gradle` is 8, `gradle9` is 9; a Get ready line is swapped to the other major when the first one's output said the version was the
 * problem, so the saved line is the one that passed). A wrapper or Maven line says nothing here.
 */
export function toolchainUsedOf(row: Pick<ProfileRow, "install" | "checks">): Record<string, string> | undefined {
  const lines = [...(row.install ?? []).map((line) => line.text), ...row.checks.map((check) => check.text)];
  const major = lines.map(gradleMajorOf).find((found) => found !== undefined);
  return major === undefined ? undefined : { gradle: major };
}

/** What the run proved, as the profile builder reads it. Install is proven by the run's own `ok` (the clean copy ran), a check by its own result. Fixed words for a failure, never output. */
export function unitRunOfRow(row: ProfileRow, evidence: CapabilityEvidence, now: string, baseline?: SetupBaselineOutcome): UnitRun {
  const failedInstall = row.outcome !== "ok" && row.reason === "install_failed";
  const build = row.checks.find((check) => check.kind === "build") ?? row.checks.find((check) => check.kind === "typecheck");
  const test = testProofOf(row.checks.find((check) => check.kind === "test"), evidence, baseline);
  const installRan = row.outcome === "ok" || failedInstall || row.checks.some((check) => check.result !== undefined);
  return {
    ...(installRan ? { install: { ok: !failedInstall, evidence, ...(failedInstall ? { why: WORDS["install_failed"]! } : {}) } } : {}),
    ...(stepOf(build, evidence) === undefined ? {} : { build: stepOf(build, evidence)! }),
    ...(test === undefined ? {} : { test }),
    // N3: only a verified row's start counts, and only a 2xx answer (the row schema holds both; checked again here, the profile is what a browser run later reads).
    ...(row.app === undefined || !row.verified || row.app.status < 200 || row.app.status > 299 ? {} : { app: { ok: true, evidence, start: row.app.start, port: row.app.port, health: row.app.health, pages: [row.app.health] } }),
    // A seed step that failed: the app was never started. Only the words are read (`appCapability` returns before it reads the rest).
    ...(row.app !== undefined || !row.verified || row.appFailure === undefined ? {} : { app: { ok: false, evidence, why: row.appFailure, start: "", port: 0, health: "/", pages: [] } }),
    // The Gradle the run's lines used and the versions the worker's commands used (runtime-select.ts); a tool in both says what the worker's selection says.
    ...(toolchainUsedOf(row) === undefined && row.toolchain === undefined ? {} : { toolchainUsed: { ...toolchainUsedOf(row), ...row.toolchain } }),
    cleanCopy: row.verified,
    access: { canPush: true, evidence: { ...evidence, at: now } },
  };
}

/** The repository at the run's commit as a detector sees it: the files' paths from one tree read, and the bounded reader over its host. Undefined when the host cannot list (nothing is guessed). */
export async function readerAt(handle: ScanRepositoryHandle, commit: string) {
  if (handle.host.repositoryTree === undefined) return undefined;
  const tree = await handle.host.repositoryTree(handle.repository, commit, handle.scope, { timeoutMs: HOST_TIMEOUT_MS });
  const paths = tree.entries.filter((entry) => entry.kind === "file").map((entry) => entry.path);
  const bounded = boundedReader(paths, (path) => handle.host.fileAtRevision(handle.repository, path, commit, handle.scope, { maxBytes: FILE_MAX_BYTES, timeoutMs: HOST_TIMEOUT_MS }));
  return tree.complete ? bounded.reader : { ...bounded.reader, truncated: true };
}

/**
 * N3: a row's app start counts only when the repository's OWN files name it (the detector's runnable candidate with the same command, port and page): the profile's start later runs in a sandbox, so it is never text a report alone
 * brought. A row whose start is not one of the candidates is read as a row with no app start (Run-the-app stays missing).
 */
async function rowWithNamedApp(row: ProfileRow, reader: RepositoryReader): Promise<ProfileRow> {
  const app = row.app;
  if (app === undefined) return row;
  const named = (await detectAppStart(reader).catch(() => [])).some((entry) => entry.runnable && entry.start === app.start && entry.port === app.port && entry.health === app.health);
  if (named) return row;
  const { app: _app, ...rest } = row;
  void _app;
  return rest;
}

export interface RecordProfileDeps {
  store: Pick<DocumentStore, "get" | "put">; now: () => number; secretsStored: (project: string) => Promise<ReadonlySet<string>>;
  /** AUTO-SERVICES: the guarded dependency detectors over a unit (the default); a test gives its own. */
  detect?: ((view: RepositoryReader) => Promise<Detection | undefined>) | undefined;
}

/**
 * The run's repository row, folded into the project's profile. Units are the repository's own; a project of several repositories keeps each unit's path under its repository's name. A run covers the repository's top, so
 * only the top unit takes this run's proof; the others are profiled on first touch with no run and read as "not checked yet". Returns whether the profile changed. Never throws.
 */
export async function recordRunInProfile(deps: RecordProfileDeps, input: { orgId: OrgId; project: string; taskId: string; handle: ScanRepositoryHandle; row: ProfileRow; scan: ScanRepo | undefined; repositoryCount: number; baseline?: SetupBaselineOutcome | undefined }): Promise<boolean> {
  try {
    if (input.scan === undefined || input.scan.state === "unavailable") return false;
    const reader = await readerAt(input.handle, input.row.commit);
    if (reader === undefined) return false;
    const at = new Date(deps.now()).toISOString();
    const evidence: CapabilityEvidence = { runId: input.taskId, commit: input.row.commit, at, logLink: `/projects/${input.project}/setup/runs/${input.taskId}` };
    const secretsStored = await deps.secretsStored(input.project).catch(() => new Set<string>());
    const qualify = (path: string): string => (input.repositoryCount <= 1 ? path : path === "." ? input.row.repo : `${input.row.repo}/${path}`);
    const profile = await profileProject({ projectId: input.project, reader, scan: input.scan, runs: { ".": unitRunOfRow(await rowWithNamedApp(input.row, reader), evidence, at, input.baseline) }, context: { secretsStored }, now: at, only: ["."], detect: deps.detect ?? ((view) => detectDependenciesGuarded(view)) });
    const mine = profile.units.map((unit) => ({ ...unit, path: qualify(unit.path) }));
    const next = await changeProjectProfile(deps.store, input.orgId, input.project, (current) => {
      const kept = (current?.units ?? []).filter((unit) => !mine.some((fresh) => fresh.path === unit.path));
      const units = [...kept, ...mine];
      return JSON.stringify(units) === JSON.stringify(current?.units) ? undefined : { projectId: input.project, version: (current?.version ?? 0) + 1, units, updatedAt: at };
    });
    return next !== undefined;
  } catch {
    return false;
  }
}
