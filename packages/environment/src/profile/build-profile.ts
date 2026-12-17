// ONE-PLAN 1210, M6b (PLAN.md sections 6.2 to 6.5 and Appendix B): the PROFILE of one unit, built from what was READ (the scan, the repository's own rules, the app start candidates, the example env) and what was PROVEN BY
// RUNNING (the Get ready run's install, build and test, the app probe, the services, the CI read), each proof with its evidence. A capability is `verified` only when a run says so, `missing` with one gap and one fix when
// it could not be, and `not_needed` when the repository does not call for it (a library has no app, a docs site may have no tests). A missing capability LOWERS PROOF and is listed as "Not checked"; it never blocks a task (P7).
// Pure: no clock, no store, no network. `now` and every proof come in as arguments.
import type { AppCapability, AppCapabilityEntry, AuthFacts, BuildCapability, Capability, CapabilityEvidence, CapabilitySource, CiCapability, ReadCapability, TaskViewAction, TestCapability, UnitProfile, UnitServices } from "@agentx/contracts";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import { missingSecretNames, type AppEnvName } from "./app-env.js";
import type { AppStartCandidate } from "./app-start.js";
import type { RepoRules, RuleCommand } from "./repo-rules.js";

/** The actions a gap offers (ids are the plan's; a client takes any well-formed id). */
export const PROFILE_FIX = Object.freeze({
  runSetup: { id: "profile.run_setup", label: "Run Get ready" },
  fixSetup: { id: "profile.fix_setup", label: "Fix setup" },
  addTest: { id: "profile.add_test_command", label: "Add a test command" },
  setStart: { id: "profile.set_start_command", label: "Set start command" },
  addSecret: { id: "profile.add_secret", label: "Add a secret" },
  addService: { id: "profile.add_service", label: "Add a database" },
  connectGithub: { id: "profile.connect_github", label: "Reconnect GitHub" },
  readCi: { id: "profile.connect_ci", label: "Connect CI" },
});
/** A gap no person can close (the supported envelope); the fix is a labelled no-op so the gap keeps its shape. */
export const NO_FIX: TaskViewAction = { id: "profile.none", label: "Nothing to do", allowed: false, whyNot: "No action closes this gap." };
const fix = (row: { id: string; label: string }): TaskViewAction => ({ ...row, allowed: true });

/** One step of a run, with the evidence the run left. `ok` is "exit 0" (or the step's own pass). */
export type StepProof = { ok: boolean; evidence: CapabilityEvidence; /** Fixed words about why it did not pass. Never program output, with one exception: an app start or declared seed failure may end with one line of the step's own output, redacted and bounded (`seedFailureOf`, at most 300 characters in all). */ why?: string | undefined };
export type TestProof = StepProof & {
  tests: number; minutes: number; /** The object-store key of the baseline of failing and flaky tests, by commit. Never the baseline itself. */ baselineRef: string;
  /** The test command that ran: the Get ready row's own test check text (it can differ from the scan's when the run changed it). The profile's Test step names this one. */
  command?: string | undefined;
};
/** The app probe: the start command was run, answered 2xx on the health path, and a picture of at least one page was taken. */
export type AppProof = StepProof & { start: string; port: number; health: string; pages: string[]; /** The started app's sign-in surface answered as the files say (a sign-in or sign-up page, or a redirect to one). Only a run sets it. */ authConfirmed?: boolean | undefined };
export type ServiceFact = { name: string; family: string; healthy: boolean };
export type CiFact = { required: string[]; statusesReadable: boolean; logsReadable: boolean; medianMinutes?: number | undefined; evidence?: CapabilityEvidence | undefined; /** The provider's workflow or check names seen, even when none is required. */ seen?: string[] | undefined };

export type UnitRun = {
  install?: StepProof | undefined;
  build?: StepProof | undefined;
  test?: TestProof | undefined;
  app?: AppProof | undefined;
  services?: ServiceFact[] | undefined;
  ci?: CiFact | undefined;
  /** The clean re-run of install, build and test on a new clone gave the same result. */
  cleanCopy?: boolean | undefined;
  /** What the repository host says about the bot's access (read from the host, not guessed). */
  access?: { canPush: boolean; evidence: CapabilityEvidence } | undefined;
  /** Versions the run actually used, by tool. */
  toolchainUsed?: Record<string, string> | undefined;
  resources?: "small" | "medium" | "large" | undefined;
  docker?: boolean | undefined;
};

/** What was read of one unit, before any run. */
export type UnitReading = {
  path: string;
  language: string[];
  scan: Pick<ScanRepo, "ecosystems" | "install" | "checks" | "versions">;
  rules: RepoRules;
  appStart: AppStartCandidate[];
  env: AppEnvName[];
  /** What the unit's sign-in is made of (RUNG 3, R3-1), read from its files. Absent when no sign-in was found. */
  auth?: AuthFacts | undefined;
  /** The unit is a library, a CLI or a docs-only folder: no web page to start. */
  kind: "app" | "library" | "docs_site" | "unknown";
  /** A compose file or a CI service names a database or queue the unit's tests or app need (family names, e.g. postgres). */
  servicesNeeded: string[];
  hasCiConfig: boolean;
  /** What the unit's files say its checks need (AUTO-SERVICES), from the dependency detectors; absent when they were not run or could not finish. */
  services?: UnitServices | undefined;
};

export type ProfileContext = { secretsStored: ReadonlySet<string> };

const withGap = <T>(capability: Capability<T>, why: string, fixAction: TaskViewAction): Capability<T> => ({ ...capability, gap: { why, fix: fixAction } });
const missing = <T>(source: CapabilitySource, why: string, fixAction: TaskViewAction): Capability<T> => withGap({ state: "missing", source }, why, fixAction);
const notNeeded = <T>(source: CapabilitySource): Capability<T> => ({ state: "not_needed", source });

const ruleCommand = (reading: UnitReading, kind: RuleCommand["kind"]): RuleCommand | undefined => reading.rules.commands.find((command) => command.kind === kind);

// ---- Read

/** Read: the repository's own rules were read and the host says whether the bot may push. Missing when the host was not asked. */
export function readCapability(reading: UnitReading, run: UnitRun): Capability<ReadCapability> {
  if (run.access === undefined) return missing("repo_rules", "Repository access was not confirmed.", fix(PROFILE_FIX.runSetup));
  return { state: "verified", source: reading.rules.files.length > 0 ? "repo_rules" : "scan", evidence: run.access.evidence, value: { rules: reading.rules.files, canPush: run.access.canPush } };
}

// ---- Build

const RESOURCE_BY_LANGUAGE: Record<string, "small" | "medium" | "large"> = { java: "large", dotnet: "medium", rust: "medium", javascript: "small", python: "small", go: "small" };
function resourcesOf(reading: UnitReading, run: UnitRun): "small" | "medium" | "large" {
  if (run.resources !== undefined) return run.resources;
  const sizes = reading.language.map((language) => RESOURCE_BY_LANGUAGE[language] ?? "small");
  return sizes.includes("large") ? "large" : sizes.includes("medium") ? "medium" : "small";
}
const toolchainOf = (reading: UnitReading, run: UnitRun): Record<string, string> => ({
  ...Object.fromEntries(reading.scan.versions.filter((version) => version.folder === "." || reading.path === ".").map((version) => [version.tool, version.spec])),
  ...(run.toolchainUsed ?? {}),
});

/** Build: install exits 0 (and the build or type check does, when the unit has one), on a clean copy. A unit with no manifest has nothing to build. */
export function buildCapability(reading: UnitReading, run: UnitRun): Capability<BuildCapability> {
  if (reading.scan.ecosystems.length === 0 && reading.scan.install.length === 0) return notNeeded("scan");
  const buildLines = reading.scan.checks.filter((check) => check.kind === "build" || check.kind === "typecheck").map((check) => check.text);
  if (run.install === undefined) return missing("scan", "Install has not been run yet.", fix(PROFILE_FIX.runSetup));
  if (!run.install.ok) return missing("scan", `Install failed${run.install.why === undefined ? "" : `: ${run.install.why}`}`, fix(PROFILE_FIX.fixSetup));
  if (buildLines.length > 0 && run.build === undefined) return missing("scan", "The build has not been run yet.", fix(PROFILE_FIX.runSetup));
  if (run.build !== undefined && !run.build.ok) return missing("scan", `The build failed${run.build.why === undefined ? "" : `: ${run.build.why}`}`, fix(PROFILE_FIX.fixSetup));
  const stepEvidence = run.build?.evidence ?? run.install.evidence;
  return {
    state: "verified", source: "scan", evidence: stepEvidence,
    value: { toolchain: toolchainOf(reading, run), install: reading.scan.install.map((line) => line.text), build: buildLines, resources: resourcesOf(reading, run), docker: run.docker ?? false },
  };
}

// ---- Test

/**
 * Where the unit's test command comes from: the scan's own test check, else a plain command the repository's rules name. P5 review: the command the profile names is the one that RAN (the Get ready row's own test check, `run.test.command`)
 * when the run says it, so a verified Test step never names a command other than the one its proof is for; the source stays where the scan or the rules found a test command (a command only the run names reads as the scan's).
 */
function testCommandOf(reading: UnitReading, run: UnitRun): { command: string; source: CapabilitySource } | undefined {
  const ran = run.test?.command?.trim() === "" ? undefined : run.test?.command;
  const scanned = reading.scan.checks.find((check) => check.kind === "test");
  if (scanned !== undefined) return { command: ran ?? scanned.text, source: scanned.source.kind === "ci" ? "ci" : "scan" };
  const named = ruleCommand(reading, "test");
  if (named !== undefined) return { command: ran ?? named.command, source: "repo_rules" };
  return ran === undefined ? undefined : { command: ran, source: "scan" };
}

/** Test: the command ran, and the baseline of failing and flaky tests is stored (by reference). A docs site needs no tests. */
export function testCapability(reading: UnitReading, run: UnitRun): Capability<TestCapability> {
  const found = testCommandOf(reading, run);
  if (found === undefined) return reading.kind === "docs_site" ? notNeeded("scan") : missing("scan", "No test command was found.", fix(PROFILE_FIX.addTest));
  if (run.test === undefined) return missing(found.source, "The tests have not been run yet.", fix(PROFILE_FIX.runSetup));
  if (!run.test.ok) return missing(found.source, `The tests could not run${run.test.why === undefined ? "" : `: ${run.test.why}`}`, fix(PROFILE_FIX.fixSetup));
  // Verified means the run proved the tests: either a stored baseline (a reference to it and a real count), or a CLEAN Get ready run whose test command passed (exit 0 on a new copy) with no report to count from (`ranClean`): nothing
  // fails, so nothing is excused, and the capability is recorded with no count and no baseline (`tests` 0, `baselineRef` ""). Beta 2026-12-14: a project whose `npm run test` writes no test report read "Not checked" after a clean Get ready.
  // A run with a count but no reference (or a reference and no count) is inconsistent, and a run that is not clean (or did not pass) proves nothing: those stay missing.
  const ranClean = run.cleanCopy === true && run.test.tests === 0 && run.test.baselineRef === "";
  if (!ranClean && (run.test.baselineRef === "" || run.test.tests < 1)) return missing(found.source, "The tests ran, but the failing tests were not saved as a baseline.", fix(PROFILE_FIX.runSetup));
  return { state: "verified", source: found.source, evidence: run.test.evidence, value: { command: found.command, tests: run.test.tests, minutes: run.test.minutes, baselineRef: run.test.baselineRef } };
}

// ---- App

const familyWords = (families: readonly string[]): string => families.map((family) => family.split(":")[0] ?? family).join(", ");

/** The names and services standing between the unit and a started app, in the order the "Not checked" line says them. */
function appBlocker(reading: UnitReading, run: UnitRun, context: ProfileContext): { why: string; fix: TaskViewAction } | undefined {
  const secrets = missingSecretNames(reading.env, context.secretsStored);
  if (secrets.length > 0) return { why: `App not run: needs ${secrets.slice(0, 3).join(", ")}${secrets.length > 3 ? ` and ${String(secrets.length - 3)} more` : ""}.`, fix: fix(PROFILE_FIX.addSecret) };
  const healthy = new Set((run.services ?? []).filter((service) => service.healthy).map((service) => service.family.split(":")[0]));
  const absent = reading.servicesNeeded.filter((family) => !healthy.has(family.split(":")[0]));
  if (absent.length > 0) return { why: `App not run: needs ${familyWords(absent)}.`, fix: fix(PROFILE_FIX.addService) };
  return undefined;
}

/** The app capability when nothing runnable names a start command and the app was not run: a library needs none, a compose-only repository is told apart. */
function noStartCommand(reading: UnitReading): Capability<AppCapability> {
  if (reading.kind === "library") return notNeeded("scan");
  const composeOnly = reading.appStart.some((entry) => !entry.runnable);
  return missing(composeOnly ? "compose" : "scan", composeOnly ? "Could not start the app: only a compose file names it, and Rovara does not run those as written." : "Could not start the app (no start command found).", fix(PROFILE_FIX.setStart));
}

/** Run the app: a start command answered 2xx and a page was pictured, with its services and secrets in place. A library has no app. */
export function appCapability(reading: UnitReading, run: UnitRun, context: ProfileContext): AppCapabilityEntry {
  const capability = appState(reading, run, context);
  if (reading.auth === undefined) return capability;
  return { ...capability, auth: { ...reading.auth, confirmed: capability.state === "verified" && run.app?.authConfirmed === true } };
}

function appState(reading: UnitReading, run: UnitRun, context: ProfileContext): Capability<AppCapability> {
  const candidate = reading.appStart.find((entry) => entry.runnable);
  if (candidate === undefined && run.app === undefined) return noStartCommand(reading);
  const blocker = appBlocker(reading, run, context);
  if (blocker !== undefined) return missing("scan", blocker.why, blocker.fix);
  if (run.app === undefined) return missing(candidate?.confidence === "low" ? "compose" : "scan", "The app has not been started yet.", fix(PROFILE_FIX.runSetup));
  if (!run.app.ok) return missing("scan", `Could not start the app${run.app.why === undefined ? "" : ` (${run.app.why})`}.`, fix(PROFILE_FIX.setStart));
  // N3: the framework the repository's own files name for this start (a browser recipe maps page files to routes by it); none when the run's start is not one of the detector's.
  const named = reading.appStart.find((entry) => entry.runnable && entry.start === run.app!.start && entry.port === run.app!.port && entry.health === run.app!.health);
  const services = (run.services ?? []).filter((service) => service.healthy).map((service) => service.name);
  return { state: "verified", source: "scan", evidence: run.app.evidence, value: { start: run.app.start, port: run.app.port, health: run.app.health, pages: run.app.pages, services, env: reading.env.map((entry) => ({ ...entry })), ...(named === undefined ? {} : { framework: named.framework }) } };
}

// ---- CI

/** See CI: the required checks are known and their pass or fail is readable as commit statuses. No CI at all is a gap nobody can close from here. */
export function ciCapability(reading: UnitReading, run: UnitRun): Capability<CiCapability> {
  if (run.ci === undefined) return reading.hasCiConfig ? missing("ci", "CI has not been read yet.", fix(PROFILE_FIX.runSetup)) : missing("ci", "No CI was found, so proof stays in the sandbox.", NO_FIX);
  if (!run.ci.statusesReadable || run.ci.evidence === undefined) return missing("ci", "CI results could not be read.", fix(PROFILE_FIX.readCi));
  return {
    state: "verified", source: "ci", evidence: run.ci.evidence,
    value: { required: run.ci.required, statusesReadable: true, logsReadable: run.ci.logsReadable, ...(run.ci.medianMinutes === undefined ? {} : { medianMinutes: run.ci.medianMinutes }) },
  };
}

// ---- The unit

/** The profile of one unit. A capability the run did not prove is missing with its gap, never absent (a page then shows it as "not checked", never as unknown). */
export function buildUnitProfile(reading: UnitReading, run: UnitRun, context: ProfileContext, previous?: UnitProfile): UnitProfile {
  return {
    path: reading.path,
    language: reading.language,
    read: readCapability(reading, run),
    build: buildCapability(reading, run),
    test: testCapability(reading, run),
    app: appCapability(reading, run, context),
    ci: ciCapability(reading, run),
    // A read that was not made keeps what the last one said, so a run whose detectors could not finish never erases a unit's services.
    ...(reading.services !== undefined ? { services: reading.services } : previous?.services === undefined ? {} : { services: previous.services }),
    ...(previous?.snapshot === undefined ? {} : { snapshot: previous.snapshot }),
  };
}
