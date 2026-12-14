// The test environment as the task flow sees it: three questions, answered from what the project approved.
//   - `forStart`: which approved revision a starting task pins (the pin item joins the start's transaction). A later approval changes the NEXT task, never one that is running.
//   - `stepPlan`: what a coding or verification run is told about the environment the task pinned (the plan: its checks, selection, budget, and the dependencies to start), plus the worker features the run needs.
//   - `prepareTestServices`: the dependencies a preparation (a candidate check) starts.
// Nothing here is a second rule: the pin, the usable check and the plan are `usable.ts` and `task-plan.ts`. The seam only exists so `core/task-flow` and `core/build-step` do not import the environment's modules.
import {
  TASK_FLAKY_RERUN_FEATURE, TEST_ENV_COVERAGE_PATH_FEATURE, TEST_ENV_PLAN_FEATURE, TEST_SERVICES_AWS_ALL_SERVICES_FEATURE, TEST_SERVICES_AWS_PLAN_FEATURE, awsPlanNeedsAllServices, TEST_SERVICES_FAKE_PLAN_FEATURE, TEST_SERVICES_FILE_SEED_FEATURE, TEST_SERVICES_PLAN_FEATURE, TEST_SERVICES_SEED_LOCK_FEATURE, TEST_SERVICES_AUTO_DERIVED_FEATURE, TEST_ENV_BASELINE_FEATURE, TEST_ENV_MULTI_REPO_FEATURE,
  type OrgId, type ProjectCommand, type TaskDependencyPlan, type TestEnvTaskPlan, type TestEnvironmentBody, type TransactItem,
} from "@agentx/contracts";
import type { TestEnvDeps } from "./deps.js";
import { fixtureDigestsOfPlan } from "./fixture-lookup.js";
import { testEnvImplementPlanFor, testEnvPlanFor } from "./task-plan.js";
import type { FixtureDrafting } from "./fixture-drafting.js";
import { autoServicesItem, getReadyServicesOf, withAutoServices, type DetectAtStart } from "./auto-services.js";
import { testEnvironmentForStart } from "./usable.js";
import { TEST_SERVICES_UNAVAILABLE_WORDS } from "./test-services-switch.js";

/** The worker features a plan needs: the run is never sent to a worker that does not list them (it would run the checks with no database and say nothing), and the field is never dropped. */
export function featuresForTestPlan(dependencies: readonly TaskDependencyPlan[] | undefined, plan?: TestEnvTaskPlan): string[] {
  const features = new Set<string>();
  if (plan !== undefined) features.add(TEST_ENV_PLAN_FEATURE);
  if (plan?.checks.some((check) => check.coveragePath !== undefined) === true) features.add(TEST_ENV_COVERAGE_PATH_FEATURE);
  if (plan?.flakyRerun === true) features.add(TASK_FLAKY_RERUN_FEATURE);
  // TE-C1: candidates go only to a worker that checks them against the base commit; one that does not list it is refused the run, never sent a plan with a field it cannot read.
  if (plan?.baselineCandidates !== undefined) features.add(TEST_ENV_BASELINE_FEATURE);
  // TE-MR2b: a repository on a check, or a repository-qualified map, goes only to a worker that reads them (its strict parse would refuse the plan).
  if (plan?.repositoryCoverageMap !== undefined || plan?.repositoryBaselines === true || plan?.checks.some((check) => check.repositoryId !== undefined) === true) features.add(TEST_ENV_MULTI_REPO_FEATURE);
  const planned = dependencies ?? plan?.dependencies ?? [];
  if (planned.length > 0) features.add(TEST_SERVICES_PLAN_FEATURE);
  if (planned.some((dependency) => dependency.backing === "emulated")) features.add(TEST_SERVICES_AWS_PLAN_FEATURE);
  if (planned.some((dependency) => dependency.aws !== undefined && awsPlanNeedsAllServices(dependency.aws.services))) features.add(TEST_SERVICES_AWS_ALL_SERVICES_FEATURE);
  if (planned.some((dependency) => dependency.backing === "fake")) features.add(TEST_SERVICES_FAKE_PLAN_FEATURE);
  if (planned.some((dependency) => dependency.seeds.some((seed) => "fixturePath" in seed))) features.add(TEST_SERVICES_FILE_SEED_FEATURE);
  if (planned.some((dependency) => dependency.seeds.some((seed) => "command" in seed && seed.lock !== undefined))) features.add(TEST_SERVICES_SEED_LOCK_FEATURE);
  if (plan?.autoDerived === true || planned.some((dependency) => dependency.neverBlock === true)) features.add(TEST_SERVICES_AUTO_DERIVED_FEATURE);
  return [...features];
}

/**
 * AUTO-SERVICES: what a step REQUIRES of its worker. An auto-derived plan's test-services features are not required: a worker that lacks one is sent the step without the derived dependencies (`withoutUnsupportedAutoServices`),
 * never refused it, because no person asked for those services and a task is never blocked on setup. Every other plan requires all of them, as before.
 */
export function requiredFeaturesForTestPlan(plan: TestEnvTaskPlan): string[] {
  const features = featuresForTestPlan(undefined, plan);
  if (plan.autoDerived === true) return features.filter((feature) => !feature.startsWith(TEST_SERVICES_FEATURE_PREFIX));
  // NEVER-BLOCK per dependency: the plan a person approved still requires what ITS dependencies need; a dependency marked `neverBlock` (a fake or the emulator added beside them) requires nothing of the worker.
  if (!plan.dependencies?.some((dependency) => dependency.neverBlock === true)) return features;
  const needed = new Set(featuresForTestPlan(undefined, { ...plan, dependencies: plan.dependencies.filter((dependency) => dependency.neverBlock !== true) }));
  return features.filter((feature) => !feature.startsWith(TEST_SERVICES_FEATURE_PREFIX) || needed.has(feature));
}

/**
 * AUTO-SERVICES, at dispatch: a task payload whose plan is auto-derived keeps its dependencies only for a worker that lists every test-services feature the plan needs (the auto-derived one included); for any other worker
 * the dependencies (and the mark) are taken out and the step runs as it did before them. Logged as a fixed event. Mutates `payload`.
 */
export function withoutUnsupportedAutoServices(kind: string, payload: Record<string, unknown>, listed: readonly string[], log: (entry: { event: string }) => void): void {
  const plan = payload["testEnvironment"] as TestEnvTaskPlan | undefined;
  if (kind !== "task" || plan === undefined) return;
  const optional = plan.dependencies?.some((dependency) => dependency.neverBlock === true) === true;
  if (plan.autoDerived !== true && !optional) return;
  const served = (candidate: TestEnvTaskPlan): boolean => featuresForTestPlan(undefined, candidate).filter((feature) => feature.startsWith(TEST_SERVICES_FEATURE_PREFIX)).every((feature) => listed.includes(feature));
  if (served(plan)) return;
  if (plan.autoDerived === true) {
    // FAKES-PROD, per dependency: a worker that cannot serve a fake still gets the other derived services; only the fakes are left out.
    const withoutFakes = (plan.dependencies ?? []).filter((dependency) => dependency.backing !== "fake");
    if (withoutFakes.length > 0 && withoutFakes.length < (plan.dependencies ?? []).length && served({ ...plan, dependencies: withoutFakes })) {
      payload["testEnvironment"] = { ...plan, dependencies: withoutFakes };
      log({ event: "test_services.auto_fakes_dropped_unsupported_worker" });
      return;
    }
    const { dependencies: _dependencies, autoDerived: _auto, ...rest } = plan;
    void _dependencies; void _auto;
    payload["testEnvironment"] = rest;
  } else {
    // A plan a person approved keeps its own dependencies (the worker lists what they need: `requiredFeaturesForTestPlan`); only the ones nobody asked for are taken out.
    const kept = plan.dependencies!.filter((dependency) => dependency.neverBlock !== true);
    const { dependencies: _dependencies, ...rest } = plan;
    void _dependencies;
    payload["testEnvironment"] = kept.length === 0 ? rest : { ...rest, dependencies: kept };
  }
  log({ event: "test_services.auto_dropped_unsupported_worker" });
}

/** Every worker feature a test-services plan can need starts with this (contracts test-environment-wire.ts). */
const TEST_SERVICES_FEATURE_PREFIX = "task.testServices.";

/**
 * DEC 254zm: a worker that lacks the base test-services feature (`task.testServices.v1`) and nothing but test-services features offers no test services at all: it could not start them (on Code's AWS workers: the
 * boot's test-services stage or its pulls failed), it is not old (a worker with a test-services configuration always lists the base feature). The step then ends with the fixed "not available here" words for the
 * reason `workers`, never a value from the worker. A worker that lists the base feature but lacks a newer one (the AWS all-services feature, say) IS too old: undefined, and the caller keeps its own words.
 */
export function testServicesMissingWords(missing: readonly string[]): string | undefined {
  return missing.includes(TEST_SERVICES_PLAN_FEATURE) && missing.every((feature) => feature.startsWith(TEST_SERVICES_FEATURE_PREFIX)) ? TEST_SERVICES_UNAVAILABLE_WORDS.workers : undefined;
}

export interface StepTestPlan {
  plan: TestEnvTaskPlan;
  /** The digests of the fixture sets the plan names (kept on the operation so only those sets are delivered). */
  fixtureDigests: string[];
  /** The worker features the step needs (add them to the step's `requires`). */
  requires: string[];
}

export interface TaskTestEnvironment {
  /** `pin` joins the start's transaction; `environment` is the approved body the task uses, which the task's check policy is built from (its checks come first). */
  forStart(input: { project: string; taskId: string; /** The project's stored definition: where its repositories sit, for the services the task's checks need (AUTO-SERVICES). */ definition?: { repositories: readonly unknown[] } }): Promise<{ pin?: TransactItem; environment?: TestEnvironmentBody; /** More items for the start's transaction: the services the task's checks start. */ extra?: TransactItem[] }>;
  /** `CHECKS` runs get the full plan (their first commands must be the environment's checks); `IMPLEMENT` gets only the dependency plan, and only when the environment has dependencies. A plan that cannot be built throws a fixed sentence (the caller blocks the step with it). */
  stepPlan(input: { project: string; taskId: string; mode: "IMPLEMENT" | "CHECKS"; readiness?: readonly ProjectCommand[] }): Promise<StepTestPlan | undefined>;
  /** GET READY LOCAL AWS: per repository of the run, the Rovara local AWS plan its test check runs against (pinned now by digest from the install's catalog, the same source a task's plan uses), or undefined when no repository of the run needs it. Never throws. */
  getReadyServices?(input: { project: string; definition: { repositories: readonly unknown[] }; repos: readonly string[] }): Promise<Array<{ repo: string; dependencies: TaskDependencyPlan[] }> | undefined>;
}

export function createTaskTestEnvironment(deps: TestEnvDeps, options: { orgId: OrgId; /** Reads the repositories' services at the start when the project's profile has none (a task that starts without setup). Only the broker holds a code host. */ detectAtStart?: DetectAtStart | undefined; /** Drafts fakes of the outside APIs the project calls (fixture-drafting.ts). Absent: nothing is drafted. A start waits for it at most `FIXTURE_START_WAIT_MS`, and it never fails a start. */ fixtureDrafting?: FixtureDrafting | undefined }): TaskTestEnvironment {
  const env = deps.env ?? process.env;
  return {
    async forStart(input) {
      const { pin, used } = await testEnvironmentForStart(deps, { orgId: options.orgId, project: input.project, taskId: input.taskId }, env);
      // Fakes drafted from public API documentation: a project whose code calls an outside API with no fake gets a pending one (a person approves it on its card). Never blocks, never fails the start.
      if (options.fixtureDrafting !== undefined && input.definition !== undefined) await options.fixtureDrafting.atStart({ project: input.project, definition: input.definition }).catch(() => undefined);
      // AUTO-SERVICES: what the task's checks need (from the profile, or read now when it has none). The approved environment, when it starts services of its own, still wins at each step.
      const auto = await autoServicesItem(deps, options, { orgId: options.orgId, project: input.project, taskId: input.taskId, definition: input.definition }, env);
      return { ...(pin === undefined ? {} : { pin }), ...(used === undefined ? {} : { environment: used.environment }), ...(auto === undefined ? {} : { extra: [auto] }) };
    },
    async stepPlan(input) {
      const scope = { orgId: options.orgId, project: input.project, taskId: input.taskId };
      const environmentPlan = input.mode === "CHECKS"
        ? input.readiness === undefined ? undefined : await testEnvPlanFor(deps, { ...scope, readiness: input.readiness }, env)
        : await testEnvImplementPlanFor(deps, { ...scope, ...(input.readiness === undefined ? {} : { readiness: input.readiness }) }, env);
      const plan = await withAutoServices(deps, { ...scope, mode: input.mode, ...(input.readiness === undefined ? {} : { readiness: input.readiness }) }, env, environmentPlan);
      return plan === undefined ? undefined : { plan, fixtureDigests: fixtureDigestsOfPlan(plan), requires: requiredFeaturesForTestPlan(plan) };
    },
    getReadyServices: (input) => getReadyServicesOf(deps, options, { orgId: options.orgId, ...input }, env),
  };
}
