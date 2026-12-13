// The plan of a step with the project's APPROVED fakes in it (owner decision 12-13). The fixture store holds the sets a person approved; the services the project's code calls were recorded when they were seen
// (`readSeenServices`, fixture-autodraft.ts). At each step this backs a seen outside service with its newest approved set, through the same proposal the setup draft uses (`proposeDependencies`: the chooser, the
// company's "fakes" setting, a base-address variable the code already reads) and the same pinning every dependency gets (`taskDependencyPlansOf`: the set must be approved for THIS company and project).
//   - Only an APPROVED, digest-pinned set is ever named; a pending, rejected or withdrawn set, a store that cannot be asked and a service with no set add nothing. A request the set has no answer for fails.
//   - A service the plan already starts (an approved environment's own dependency, or one derived from the project's files) is left as it is: this adds only the services the plan does not name.
//   - With no environment plan at all, the plan is the safest one that carries the fakes and the run's own commands as its checks (the shape AUTO-SERVICES gives a derived plan).
//   - Never throws: a step whose fakes cannot be planned goes out as it would have without them.
// ONE SEAM, not two: this calls the shared `proposeDependencies` with its `fixtures` argument, the same call AUTO-SERVICES' `autoDependenciesOf` (PR #2112, not merged when this was written) makes for derived services. Until
// #2112 lands there is no `autoDependenciesOf` to give the argument to, so this stands in for it. When it lands: pass `fixtures: await approvedFixturesForDependencies(recordsOf(deps.fixtureStore), orgId, project,
// fakeDependencyIdsOf(candidates))` into its `proposeDependencies` call (its candidates already include the outside-API detector's), and delete `withApprovedFakes` and its one call in seam.ts.
import { TestEnvironmentBodySchema, outsideDocsSourceOf, testEnvDependencyIdFromName, testEnvDigest, type OrgId, type ProjectCommand, type TestEnvDependency, type TestEnvDependencyCandidate, type TestEnvTaskPlan } from "@agentx/contracts";
import { taskDependencyPlansOf } from "./dependency-plan.js";
import { projectUsesDevcontainer } from "./devcontainer-check.js";
import { proposeDependencies } from "./dependency-proposal.js";
import { readSeenServices, type SeenService } from "./fixture-autodraft.js";
import { approvedFixturesForDependencies, approvedFixturesOf, recordsOf } from "./fixture-lookup.js";
import type { TestEnvPlanDeps } from "./task-plan.js";
import { testEnvironmentEnabled } from "./switch.js";
import { testServicesEnabled } from "./test-services-switch.js";

/** The id a service's fixture sets are filed under: its name on the documentation table, else its host. The drafter and this lookup agree through this one function. */
export const fixtureDependencyIdOf = (host: string): string => testEnvDependencyIdFromName(outsideDocsSourceOf(host)?.name ?? host);

/** The seen service as a dependency candidate (`http:<host>`, kind http_api): the places it was seen and the names of the base-address variables the code reads. */
export const candidateOfSeen = (service: SeenService): TestEnvDependencyCandidate => ({
  family: `http:${service.host}`, kind: "http_api", evidence: service.evidence.slice(0, 8), strength: "used", hints: { seenBy: ["outside-api"], ...(service.envNames.length === 0 ? {} : { envNames: service.envNames.slice(0, 4) }) },
});

const derivedBodyOf = (dependencies: readonly TestEnvDependency[]) => TestEnvironmentBodySchema.parse({
  tier: "sandbox", repos: [{ repositoryId: "auto", setupCommands: [], checks: [] }], roundBudgetMin: 30, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] },
  nightly: { enabled: false, cronUtc: "0 3 * * *", branch: "main" }, services: [], dependencies: [...dependencies], data: { seeds: [], generator: "faker_seeded", seed: 0 },
  accounts: [], prodDeny: { accountIds: [], hosts: [], arnPrefixes: [] }, capture: { screenshots: "failed", video: false, traces: false },
});

export async function withApprovedFakes(deps: TestEnvPlanDeps, input: { orgId: OrgId; project: string; mode: "IMPLEMENT" | "CHECKS"; readiness?: readonly ProjectCommand[] }, env: NodeJS.ProcessEnv, plan: TestEnvTaskPlan | undefined): Promise<TestEnvTaskPlan | undefined> {
  if (deps.fixtureStore === undefined || !testEnvironmentEnabled(env) || !testServicesEnabled(env)) return plan;
  try {
    const seen = await readSeenServices(deps.store, input.orgId, input.project);
    const planned = new Set((plan?.dependencies ?? []).map((dependency) => dependency.family));
    const candidates = seen.map(candidateOfSeen).filter((candidate) => !planned.has(candidate.family));
    if (candidates.length === 0) return plan;
    const records = recordsOf(deps.fixtureStore);
    const fixtures = await approvedFixturesForDependencies(records, input.orgId, input.project, seen.filter((service) => !planned.has(`http:${service.host}`)).map((service) => fixtureDependencyIdOf(service.host)));
    if (fixtures.length === 0) return plan;
    const catalog = await Promise.resolve(deps.serviceCatalog?.()).catch(() => undefined);
    const proposal = proposeDependencies(candidates, { catalog, edition: "public", projectId: input.project, prodDeny: { accountIds: [], hosts: [], arnPrefixes: [] }, fixtures });
    const fakes = proposal.dependencies.filter((dependency) => dependency.backing.kind === "fake");
    if (fakes.length === 0 || await projectUsesDevcontainer(deps, input.orgId, input.project)) return plan;
    const body = derivedBodyOf(fakes);
    const approved = await approvedFixturesOf(records, input.orgId, input.project, body);
    const pinned = taskDependencyPlansOf({ body, catalog, edition: "public", projectId: input.project, fixtures: approved });
    if (!pinned.ok) return plan;
    if (plan !== undefined) return { ...plan, dependencies: [...(plan.dependencies ?? []), ...pinned.dependencies] };
    const commands = input.readiness ?? [];
    const checks = commands.length === 0 ? [{ id: "project-check", kind: "other" as const }] : commands.slice(0, 32).map((_, index) => ({ id: `check-${String(index + 1)}`, kind: "other" as const }));
    return { revision: 1, digest: testEnvDigest(body), roundBudgetMin: body.roundBudgetMin, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] }, checks, dependencies: pinned.dependencies };
  } catch {
    return plan;
  }
}
