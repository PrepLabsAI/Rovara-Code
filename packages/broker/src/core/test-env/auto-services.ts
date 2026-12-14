// AUTO-SERVICES: a task's checks get the databases, caches and AWS services the project's own files say they need, with no setup agent and no person step.
//
// WHERE THE FACTS COME FROM. The project's profile (`unit.services`, read by the dependency detectors at Get ready) or, for a task that starts WITHOUT setup (or whose setup failed), the same detectors run once over the repository's
// default-branch files at the task's start (`repositoryServicesAtHead`). Either way the candidates are what a detector found in the repository's files (names, never values).
//
// WHAT HAPPENS TO THEM. At the task's START they become the task's own dependencies (the existing `proposeDependencies`: only real software the signed catalog offers, or Rovara local AWS for a service of the emulator's table;
// a fake is never made here) and are kept for the task under `TESTENV#AUTO#<task>`, so every step of one task starts the same services. At each STEP the plan pins them from the signed catalog by digest
// (`taskDependencyPlansOf`, unchanged: the catalog, the digest pin, the edition and the pre-pull checks all apply). The worker starts them with its own generated credentials, redacted from every log, and sets the connection
// variables (DATABASE_URL and the rest) from the catalog's templates. A unit's migration command rides as the database's seed: it runs inside the run's sealed round, after the services are up and before the checks.
//
// WHY NO APPROVAL STEP. The approval of a test environment guards what reaches OUTSIDE the sandbox or what a person must vouch for: pre-prod and shared targets, test accounts, recordings, fakes (approved fixtures), command seeds
// from a repository, the production deny list. What is derived here can reach none of those: the sandbox tier, a catalog image or the local emulator on the run's own sealed network, no outside address, no account, no fake,
// and one migration command that is a known tool's plain form run in the sealed round (it refuses what `seedCommandProblem` refuses).
// OWNER DECISION 2026-12-13: the derived migration command runs WITHOUT a plan-card approval. It runs ONLY inside a sealed check round (a coding step's plan carries no command seed, so the working sandbox never runs it),
// against the round's throwaway database, with no outside network and no secret but the round's generated credentials; the same command runs in the base and the candidate rounds. It is kept, as plain words, in the
// task's record (`migrate`), so what ran before the checks is visible. Anything beyond that (a fake, an account, a preview, a company image) still needs the
// approved environment, which still wins: when a task pinned one with its own dependencies, nothing here is added.
//
// DEGRADES, never blocks by itself: a task whose services cannot be derived or pinned (no catalog, a dev container, a service Rovara cannot start) runs its checks as it always did, and the record says what was left out.
import { approvedFixturesForDependencies, approvedFixturesOf, fakeDependencyIdsOf, recordsOf, type ApprovedFixture } from "./fixture-lookup.js";
import {
  TestEnvDependenciesSchema, TestEnvDependencyCandidateSchema, TestEnvironmentBodySchema, formatCommandLine, projectPk, testEnvDigest,
  type DocumentKey, type OrgId, type ProjectCommand, type ProjectProfile, type TestEnvDependency, type TaskDependencyPlan, type TestEnvDependencyCandidate, type TestEnvTaskPlan, type TestEnvironmentBody, type TransactItem, type UnitServices, type VerifiedCatalog,
} from "@agentx/contracts";
import { STARTS_ON_ITS_OWN } from "@agentx/environment";
import { z } from "zod";
import { readProjectProfile } from "../environment/profile-store.js";
import { environmentRepositoriesOf, type EnvironmentRepository } from "../environment/store.js";
import { documentOf, expiryOf, type TestEnvDeps } from "./deps.js";
import { taskDependencyPlansOf } from "./dependency-plan.js";
import { proposeDependencies } from "./dependency-proposal.js";
import { DEPENDENCIES_WITH_DEVCONTAINER_WORDS, projectUsesDevcontainer } from "./devcontainer-check.js";
import { seedCommandProblem } from "./refused-command.js";
import { testEnvironmentEnabled } from "./switch.js";
import { testServicesEnabled } from "./test-services-switch.js";
import type { TestEnvPlanDeps } from "./task-plan.js";

const AUTO_TTL_SECONDS = 400 * 86_400;
const autoKey = (orgId: OrgId, project: string, taskId: string): DocumentKey => ({ pk: projectPk(orgId, project), sk: `TESTENV#AUTO#${taskId}` });

export const AUTO_NOTES = {
  noCatalog: "Dependencies were found, but Rovara's image list could not be read, so none were started for this task.",
  noDatabaseForMigrate: "A migration command was found, but no database service is started, so it was not run.",
  migrateRefused: "A migration command was found, but it could not be carried, so it was not run.",
  oneMigrate: "More than one unit has a migration command; only the first one runs.",
  devcontainer: DEPENDENCIES_WITH_DEVCONTAINER_WORDS,
} as const;

/** A unit's services, with where the unit sits in the task's workspace (`cwd`, workspace-relative; `.` is the workspace root). */
export interface PlacedServices { cwd: string; services: UnitServices }

/** The facts a task starts with: what the profile read, or what the detectors read at the start (`checkout`). */
export type AutoSource = "profile" | "checkout";

/** The migration command a task carries, as it is recorded: the folder it runs in, its line as shown, and the file that named the tool. */
const AutoMigrateSchema = z.object({ cwd: z.string().max(1024), line: z.string().max(2_000), file: z.string().max(512) }).strict();
export type AutoMigrate = z.infer<typeof AutoMigrateSchema>;

const AutoRecordSchema = z.object({
  source: z.enum(["profile", "checkout"]),
  dependencies: TestEnvDependenciesSchema,
  notes: z.array(z.string().max(400)).max(40),
  migrate: AutoMigrateSchema.optional(),
  /** FAKES-PROD: the outside services the project calls (`http:<host>` candidates), so each STEP backs them with the fakes approved by then (a fake approved with the plan is used by this task's coding and check steps). */
  outside: z.array(TestEnvDependencyCandidateSchema).max(8).optional(),
}).strict();
export type AutoRecord = z.infer<typeof AutoRecordSchema>;

const joinPath = (base: string, sub: string): string => (base === "." || base === "" ? sub : sub === "." || sub === "" ? base : `${base}/${sub}`).replace(/^\.\//u, "");

/** The units of a project's profile that carry a read of their services, placed in the workspace (a repository's path, then the unit's folder; a project of several repositories keeps each unit under its repository's name). */
export function placedUnitsOf(profile: ProjectProfile | undefined, repositories: readonly EnvironmentRepository[]): { read: boolean; placed: PlacedServices[] } {
  const units = (profile?.units ?? []).filter((unit) => unit.services !== undefined);
  if (units.length === 0) return { read: false, placed: [] };
  const placed = units.flatMap((unit): PlacedServices[] => {
    const services = unit.services!;
    if (repositories.length <= 1) return [{ cwd: joinPath(repositories[0]?.path ?? ".", unit.path), services }];
    const repository = repositories.find((entry) => unit.path === entry.name || unit.path.startsWith(`${entry.name}/`));
    return repository === undefined ? [] : [{ cwd: joinPath(repository.path, unit.path === repository.name ? "." : unit.path.slice(repository.name.length + 1)), services }];
  });
  return { read: true, placed };
}

/** The candidates of every unit that a task may start on its own, each path moved to where its unit sits, one per family (the first sighting wins; later sightings add their evidence). */
function candidatesOf(placed: readonly PlacedServices[]): TestEnvDependencyCandidate[] {
  const byFamily = new Map<string, TestEnvDependencyCandidate>();
  for (const unit of placed) {
    for (const item of unit.services.candidates) {
      if (!STARTS_ON_ITS_OWN.has(item.strength) || item.hints.fakedByTests === true || item.hints.testcontainers === true) continue;
      const moved: TestEnvDependencyCandidate = {
        ...item,
        evidence: item.evidence.map((entry) => ({ ...entry, path: joinPath(unit.cwd, entry.path) })),
        hints: { ...item.hints, ...(item.hints.initFiles === undefined ? {} : { initFiles: item.hints.initFiles.map((path) => joinPath(unit.cwd, path)) }) },
      };
      const known = byFamily.get(item.family);
      if (known === undefined) byFamily.set(item.family, moved);
      else byFamily.set(item.family, { ...known, evidence: [...known.evidence, ...moved.evidence].slice(0, 8) });
    }
  }
  return [...byFamily.values()];
}

/** The first database Rovara starts for real: where a migration command runs (it runs against the test database, never anywhere else). */
const migrationTarget = (dependencies: readonly TestEnvDependency[]): number => dependencies.findIndex((dependency) => dependency.kind === "database" && dependency.backing.kind === "local");

/** The dependencies a task starts, and the fixed notes about what was left out, from the units' services. Pure apart from the catalog. */
export function autoDependenciesOf(placed: readonly PlacedServices[], context: { catalog: VerifiedCatalog | undefined; projectId: string; /** The approved fixture sets of this company and project, for the outside services the project calls (`approvedFixturesForDependencies`): an outside API with one is backed by it (a fake that fails on a request the set has no answer for). */ fixtures?: readonly ApprovedFixture[] | undefined }): { dependencies: TestEnvDependency[]; notes: string[]; migrate?: AutoMigrate } {
  const notes: string[] = placed.flatMap((unit) => unit.services.notes);
  const candidates = candidatesOf(placed);
  if (candidates.length === 0) return { dependencies: [], notes };
  const proposal = proposeDependencies(candidates, { catalog: context.catalog, edition: "public", projectId: context.projectId, prodDeny: { accountIds: [], hosts: [], arnPrefixes: [] }, ...(context.fixtures === undefined ? {} : { fixtures: context.fixtures }) });
  notes.push(...proposal.notes);
  let dependencies = proposal.dependencies;
  let carried: AutoMigrate | undefined;
  const migrations = placed.flatMap((unit) => (unit.services.migrate === undefined ? [] : [{ cwd: unit.cwd, ...unit.services.migrate }]));
  const migrate = migrations[0];
  if (migrations.length > 1) notes.push(AUTO_NOTES.oneMigrate);
  if (migrate !== undefined && dependencies.length > 0) {
    const target = migrationTarget(dependencies);
    const command: ProjectCommand = { ...migrate.command, cwd: migrate.cwd };
    if (target < 0) notes.push(AUTO_NOTES.noDatabaseForMigrate);
    // A command runs in a folder of the workspace, never in its root: a repository that sits at the root cannot carry one.
    else if (command.cwd === "." || command.cwd === "" || seedCommandProblem(command) !== undefined) notes.push(AUTO_NOTES.migrateRefused);
    else {
      const seeded = dependencies.map((dependency, index) => (index === target ? { ...dependency, seeds: [{ command }] } : dependency));
      if (TestEnvDependenciesSchema.safeParse(seeded).success) { dependencies = seeded; carried = { cwd: command.cwd, line: formatCommandLine(command).slice(0, 2_000), file: joinPath(migrate.cwd, migrate.file).slice(0, 512) }; }
      else notes.push(AUTO_NOTES.migrateRefused);
    }
  }
  return { dependencies, notes, ...(carried === undefined ? {} : { migrate: carried }) };
}

/** The approved-environment body a derived plan is pinned through: the safest one (sandbox, nothing outside) that holds only these dependencies. */
export function derivedBodyOf(dependencies: readonly TestEnvDependency[]): TestEnvironmentBody {
  return TestEnvironmentBodySchema.parse({
    tier: "sandbox", repos: [{ repositoryId: "auto", setupCommands: [], checks: [] }], roundBudgetMin: 30, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] },
    nightly: { enabled: false, cronUtc: "0 3 * * *", branch: "main" }, services: [], dependencies: [...dependencies], data: { seeds: [], generator: "faker_seeded", seed: 0 },
    accounts: [], prodDeny: { accountIds: [], hosts: [], arnPrefixes: [] }, capture: { screenshots: "failed", video: false, traces: false },
  });
}

/** Reads what the detectors found at the start, for a project with no profile read. Absent: nothing is read at the start. */
export type DetectAtStart = (input: { project: string; definition: { repositories: readonly unknown[] } }) => Promise<Array<{ path: string; services: UnitServices }>>;

/**
 * The item that keeps a task's derived services, for the task's start transaction: from the profile when it has read the services, else from the detectors run over the repository now. None when the services are off, the
 * task needs none, or nothing was found. Never throws: a start never fails for it.
 */
export async function autoServicesItem(deps: TestEnvPlanDeps, options: { detectAtStart?: DetectAtStart | undefined }, input: { orgId: OrgId; project: string; taskId: string; definition?: { repositories: readonly unknown[] } | undefined }, env: NodeJS.ProcessEnv = process.env): Promise<TransactItem | undefined> {
  try {
    if (!testEnvironmentEnabled(env) || !testServicesEnabled(env)) return undefined;
    const repositories = environmentRepositoriesOf(input.definition?.repositories);
    const fromProfile = placedUnitsOf(await readProjectProfile(deps.store, input.orgId, input.project).catch(() => undefined), repositories);
    let source: AutoSource = "profile";
    let placed = fromProfile.placed;
    if (!fromProfile.read && options.detectAtStart !== undefined && input.definition !== undefined) {
      source = "checkout";
      placed = (await options.detectAtStart({ project: input.project, definition: input.definition })).map((entry) => ({ cwd: entry.path, services: entry.services }));
    }
    if (placed.length === 0) return undefined;
    const catalog = await Promise.resolve(deps.serviceCatalog?.()).catch(() => undefined);
    // The approved fakes of the outside services the project calls (the one `fixtures` argument of the shared proposal; a store that cannot be asked gives none).
    const fixtures = await approvedFixturesForDependencies(recordsOf(deps.fixtureStore), input.orgId, input.project, fakeDependencyIdsOf(candidatesOf(placed)));
    const derived = autoDependenciesOf(placed, { catalog, projectId: input.project, fixtures });
    const notes = catalog === undefined && derived.dependencies.length === 0 && candidatesOf(placed).length > 0 ? [...derived.notes, AUTO_NOTES.noCatalog] : derived.notes;
    const outside = candidatesOf(placed).filter((candidate) => candidate.family.startsWith("http:")).slice(0, 8);
    if (derived.dependencies.length === 0 && derived.notes.length === 0 && outside.length === 0) return undefined;
    return { kind: "put", item: documentOf({ ...autoKey(input.orgId, input.project, input.taskId), entityType: "TEST_ENV_AUTO", orgId: input.orgId, project: input.project, taskId: input.taskId, source, dependencies: derived.dependencies, ...(derived.migrate === undefined ? {} : { migrate: derived.migrate }), ...(outside.length === 0 ? {} : { outside }), notes: [...new Set(notes)].map((note) => note.slice(0, 400)).slice(0, 40), ...expiryOf(deps.now() + AUTO_TTL_SECONDS * 1000) }) };
  } catch {
    return undefined;
  }
}

/** The derived services of a task, or undefined (none kept, another task's, or damaged). Never throws. */
export async function readAutoServices(deps: Pick<TestEnvDeps, "store">, orgId: OrgId, project: string, taskId: string): Promise<AutoRecord | undefined> {
  try {
    const stored = (await deps.store.get(autoKey(orgId, project, taskId))) as Record<string, unknown> | undefined;
    if (stored === undefined || stored["orgId"] !== orgId || stored["project"] !== project || stored["taskId"] !== taskId) return undefined;
    const parsed = AutoRecordSchema.safeParse({ source: stored["source"], dependencies: stored["dependencies"], notes: stored["notes"], ...(stored["migrate"] === undefined ? {} : { migrate: stored["migrate"] }), ...(stored["outside"] === undefined ? {} : { outside: stored["outside"] }) });
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * FAKES-PROD: the task's derived dependencies with each outside service backed by the fake approved for it NOW (approved with the plan by its approver, or on the company card since the start), never by a pending one.
 * A fake approved at the start and since withdrawn is left out on its own; the other services stay. A list the contract would refuse keeps the start's dependencies without fakes.
 */
async function withFakesApprovedNow(deps: TestEnvPlanDeps, input: { orgId: OrgId; project: string }, kept: AutoRecord, catalog: VerifiedCatalog | undefined): Promise<TestEnvDependency[]> {
  const others = kept.dependencies.filter((dependency) => dependency.backing.kind !== "fake");
  const outside = kept.outside ?? [];
  if (outside.length === 0) return others;
  const fixtures = await approvedFixturesForDependencies(recordsOf(deps.fixtureStore), input.orgId, input.project, fakeDependencyIdsOf(outside));
  if (fixtures.length === 0) return others;
  const fakes = proposeDependencies(outside, { catalog, edition: "public", projectId: input.project, prodDeny: { accountIds: [], hosts: [], arnPrefixes: [] }, fixtures }).dependencies.filter((dependency) => dependency.backing.kind === "fake");
  const merged = [...others, ...fakes.filter((fake) => !others.some((other) => other.id === fake.id))];
  return TestEnvDependenciesSchema.safeParse(merged).success ? merged : others;
}

/**
 * The plan of a step with the task's derived services in it. `plan` is what the approved environment made (or undefined: the task has none). An environment plan that already starts dependencies is the person's, and stands.
 * Otherwise the derived dependencies are pinned from the signed catalog exactly as an approved environment's are (`taskDependencyPlansOf`); if they cannot be pinned, or a dev container is in use, the step goes out as it
 * would have without them. With no environment plan the derived plan carries the run's own commands as its checks and runs them in full (selection `full`, no narrowing, nothing for the evidence to say about it).
 * A CODING step (`IMPLEMENT`) gets the services WITHOUT the migration command: the working sandbox is the agent's, with its network, and the owner's decision lets the derived command run only in a sealed round. The
 * CHECKS step's sealed rounds (base and candidate) run it.
 */
export async function withAutoServices(deps: TestEnvPlanDeps, input: { orgId: OrgId; project: string; taskId: string; mode: "IMPLEMENT" | "CHECKS"; readiness?: readonly ProjectCommand[] }, env: NodeJS.ProcessEnv, plan: TestEnvTaskPlan | undefined): Promise<TestEnvTaskPlan | undefined> {
  if (plan?.dependencies !== undefined || !testEnvironmentEnabled(env) || !testServicesEnabled(env)) return plan;
  const kept = await readAutoServices(deps, input.orgId, input.project, input.taskId);
  if (kept === undefined || (kept.dependencies.length === 0 && (kept.outside ?? []).length === 0)) return plan;
  try {
    if (await projectUsesDevcontainer(deps, input.orgId, input.project)) return plan;
    const catalog = await Promise.resolve(deps.serviceCatalog?.()).catch(() => undefined);
    const current = await withFakesApprovedNow(deps, input, kept, catalog);
    if (current.length === 0) return plan;
    const dependencies = input.mode === "CHECKS" ? current : current.map((dependency) => ({ ...dependency, seeds: dependency.seeds.filter((seed) => !("command" in seed)) }));
    const body = derivedBodyOf(dependencies);
    const planned = taskDependencyPlansOf({ body, catalog, edition: "public", projectId: input.project, fixtures: await approvedFixturesOf(recordsOf(deps.fixtureStore), input.orgId, input.project, body) });
    if (!planned.ok) return plan;
    // The plan's `autoDerived` says never-block of every dependency here; no dependency carries its own `neverBlock` (that mark is for one added beside a person's own), so the plan is byte-identical to what a worker
    // that knows `autoDerived` but not `neverBlock` (the same feature, task.testServices.autoDerived.v1) parses.
    const marked = planned.dependencies;
    if (plan !== undefined) return { ...plan, dependencies: marked, autoDerived: true };
    const commands = input.readiness ?? [];
    const checks = commands.length === 0 ? [{ id: "project-check", kind: "other" as const }] : commands.slice(0, 32).map((_, index) => ({ id: `check-${String(index + 1)}`, kind: "other" as const }));
    return { revision: 1, digest: testEnvDigest(body), roundBudgetMin: body.roundBudgetMin, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] }, checks, dependencies: marked, autoDerived: true };
  } catch {
    return plan;
  }
}

/** The units of one repository (their folder is the repository's own or under it), without any migration command: a Get ready run runs the repository's own checks and nothing else of the services' seeds. */
function unitsOfRepository(placed: readonly PlacedServices[], repository: EnvironmentRepository): PlacedServices[] {
  return placed.filter((unit) => unit.cwd === repository.path || unit.cwd.startsWith(`${repository.path}/`) || repository.path === ".").map((unit) => { const { migrate: _migrate, ...services } = unit.services; void _migrate; return { ...unit, services }; });
}

/** The facts a Get ready start reads: the profile's, or the detectors run over the default-branch files now when the profile has no read of them. */
async function placedAtGetReady(deps: TestEnvPlanDeps, options: { detectAtStart?: DetectAtStart | undefined }, input: { orgId: OrgId; project: string; definition: { repositories: readonly unknown[] } }, repositories: readonly EnvironmentRepository[]): Promise<PlacedServices[]> {
  const fromProfile = placedUnitsOf(await readProjectProfile(deps.store, input.orgId, input.project).catch(() => undefined), repositories);
  if (fromProfile.read || options.detectAtStart === undefined) return fromProfile.placed;
  return (await options.detectAtStart({ project: input.project, definition: input.definition })).map((entry) => ({ cwd: entry.path, services: entry.services }));
}

/**
 * GET READY LOCAL AWS (12-13): the services a Get ready run's test check of each repository runs against, pinned at the run's start. Only Rovara local AWS (backing `emulated`) is carried: that is what a Get ready run starts
 * for a repository whose own files show AWS services (the facts are the profile's, or the detectors run over the default-branch files now, exactly as a task's start reads them). Every other dependency is left out, so a
 * repository that needs no AWS has no entry and its run is byte for byte what it was. The plan is pinned by digest from the install's catalog (`deps.serviceCatalog`; hosted: the owner starter list compiled into the release, `HOSTED_AWS_EMULATOR_DIGEST` in the install's private registry) exactly like any task's (`taskDependencyPlansOf`); a catalog that cannot pin it, a dev container
 * and any failure give nothing. Never throws.
 */
export async function getReadyServicesOf(
  deps: TestEnvPlanDeps, options: { detectAtStart?: DetectAtStart | undefined }, input: { orgId: OrgId; project: string; definition: { repositories: readonly unknown[] }; repos: readonly string[] }, env: NodeJS.ProcessEnv = process.env,
): Promise<Array<{ repo: string; dependencies: TaskDependencyPlan[] }> | undefined> {
  try {
    if (!testEnvironmentEnabled(env) || !testServicesEnabled(env)) return undefined;
    const repositories = environmentRepositoriesOf(input.definition.repositories);
    const placed = await placedAtGetReady(deps, options, input, repositories);
    const catalog = placed.length === 0 ? undefined : await Promise.resolve(deps.serviceCatalog?.()).catch(() => undefined);
    if (catalog === undefined || await projectUsesDevcontainer(deps, input.orgId, input.project)) return undefined;
    const covered: Array<{ repo: string; dependencies: TaskDependencyPlan[] }> = [];
    for (const repository of repositories.filter((entry) => input.repos.includes(entry.name))) {
      const own = unitsOfRepository(placed, repository);
      const emulated = autoDependenciesOf(own, { catalog, projectId: input.project }).dependencies.filter((dependency) => dependency.backing.kind === "emulated");
      const planned = own.length === 0 || emulated.length === 0 ? undefined : taskDependencyPlansOf({ body: derivedBodyOf(emulated), catalog, edition: "public", projectId: input.project });
      if (planned?.ok === true && planned.dependencies.length > 0) covered.push({ repo: repository.name, dependencies: planned.dependencies });
    }
    return covered.length === 0 ? undefined : covered;
  } catch {
    return undefined;
  }
}
