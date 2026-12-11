// ONE-PLAN 1210 (release blockers for the web task page and the setup page): (1) the task view carries the task's PROOF RECORD (`proofSummaryOfTask`: the plan's requirements, the pictures, the candidate, each check by its name), with the proof from the
// record alone as the fallback, and its ETag moves when the proof does; (2) `GET /v1/dev/projects/{project}/profile` serves the stored project profile, scoped like the other project reads, "not checked yet" (404) when there is none, and never says
// Test "Works" without a stored baseline or that the bot may push when nobody checked.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ProjectProfileSchema, TaskViewSchema, WorkflowSnapshotSchema, orgProjectCatalogKey, projectRevisionKey, type JsonValue, type ProjectDefinition, type ProjectProfile, type ProofSummary, type WorkflowSnapshot } from "@agentx/contracts";
import { PROJECT_PROFILE_EXAMPLE, ProjectProfileReadSchema, ROUTES, routeIdOf } from "@preplabsai/rovara-code-api";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { developerIdOf } from "../../packages/broker/src/core/sessions/create.js";
import { writeProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import { proofSummaryOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";
import { blockedReview, plain } from "../support/task-actions-world.js";

vi.mock("../../packages/broker/src/core/build-step/requirement-proof.js", async (original) => {
  const actual = await original<{ proofSummaryOfTask: (...input: unknown[]) => unknown }>();
  return { ...actual, proofSummaryOfTask: vi.fn(actual.proofSummaryOfTask) };
});
const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });
const WIRED: CoreDevWiring = { origin: () => "https://api.example", webAppOrigin: () => "https://app.example", scriptTokens: { enabled: () => true }, taskActions: { roundCap: async () => undefined }, canReadProject: async (personId, project) => project === "payments" && !personId.startsWith("stranger") };
const request = (method: string, path: string, headers: Record<string, string> = {}) => ({ method, path, headers, body: "" });

async function hosted() {
  const world: FakeWorld = createFakeWorld();
  await world.store.put({ item: { ...projectRevisionKey(FAKE_COMPANY, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
  await world.store.put({ item: { ...orgProjectCatalogKey(FAKE_COMPANY, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
  const access: TaskFlowDeps["access"] = {
    ...createOwnerTaskAccess(),
    ownerActing: async (principal, task) => (principal.personId === task.developerId || developerIdOf(principal) === task.developerId ? { actorId: task.ownerKey } : undefined),
  };
  const app: CoreHostApp = createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access, repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const } }),
  });
  const member = new Map<string, CompanyMembership>();
  const companyOf = vi.fn(async (caller: DeployedCaller) => member.get(caller.principal.personId + caller.principal.companyId));
  const own: DeployedCaller = { principal: testOwnerPrincipal({ companyId: FAKE_COMPANY }), client: "web", webApp: true };
  const other = (personId: string, role: CompanyMembership["role"]): DeployedCaller => {
    const caller: DeployedCaller = { ...own, principal: { ...own.principal, personId, displayName: personId } };
    member.set(personId + FAKE_COMPANY, { companyId: FAKE_COMPANY, role });
    return caller;
  };
  member.set(own.principal.personId + FAKE_COMPANY, { companyId: FAKE_COMPANY, role: "owner" });
  const routes = createCoreDevRoutes({ app, companyOf, wiring: () => WIRED });
  const runtime = await app.runtimeFor(FAKE_COMPANY);
  const { task } = await runtime.flow.start({ principal: own.principal, client: "test", origin: "app" }, { requestId: randomUUID(), project: "payments", instructions: "Add a /health endpoint", workflow: true, workflowPath: "QUICK" });
  const put = async (workflow: WorkflowSnapshot) => {
    const record = (await world.store.get(taskKey(task.taskId))) as unknown as Record<string, unknown> & { workflow: WorkflowSnapshot };
    const next = WorkflowSnapshotSchema.parse({ ...workflow, taskId: task.taskId, ownerId: record.workflow.ownerId });
    await world.store.put({ item: { ...record, workflow: plain(next) as unknown as JsonValue } as never });
  };
  const call = (caller: DeployedCaller, path: string, headers: Record<string, string> = {}, method = "GET") => routes.route(request(method, path, headers), caller);
  const read = async (caller = own) => (JSON.parse((await call(caller, `/v1/dev/tasks/${task.taskId}`))!.body) as { task: Record<string, unknown> }).task;
  const viewRoute = (caller = own, headers: Record<string, string> = {}) => call(caller, `/v1/dev/tasks/${task.taskId}/view`, headers);
  return { world, routes, own, other, runtime, taskId: task.taskId, put, read, viewRoute, call };
}
const wf = (extra: Record<string, unknown>): WorkflowSnapshot => WorkflowSnapshotSchema.parse({ ...blockedReview(), blockReason: undefined, ...extra });
const LINK = "https://app.example/app/sessions/";
const proofRecord = (over: Partial<ProofSummary> = {}): ProofSummary => ({
  level: "proven",
  requirements: [{ id: "R1", text: "A /health endpoint answers 200", status: "proven", evidence: [{ kind: "check", label: "Unit tests", link: "https://app.example/app/sessions/x" }] }],
  checks: [{ name: "Unit tests", result: "pass", link: "https://app.example/app/sessions/x" }],
  pictures: [{ page: "/health", after: "https://example.com/after.png", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 } }],
  notChecked: [], candidate: { repos: ["demo"], files: 3, plus: 40, minus: 2, setupFilesExcluded: 0 },
  ...over,
});

describe("the task view carries the proof record", () => {
  it("serves the record proofSummaryOfTask makes (requirements, pictures, candidate, named checks), on the view route and the task read alike, with the task page as its link", async () => {
    const world = await hosted();
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    vi.mocked(proofSummaryOfTask).mockResolvedValue(proofRecord());
    const { view } = JSON.parse((await world.viewRoute())!.body) as { view: { proof: ProofSummary } };
    expect(TaskViewSchema.safeParse(view).success).toBe(true);
    expect(view.proof.level).toBe("proven");
    expect(view.proof.requirements.map((requirement) => [requirement.id, requirement.status])).toEqual([["R1", "proven"]]);
    expect(view.proof.checks.map((check) => check.name)).toEqual(["Unit tests"]);
    expect(view.proof.pictures).toHaveLength(1);
    expect(view.proof.candidate).toMatchObject({ files: 3, plus: 40 });
    expect(((await world.read())["view"] as { proof: ProofSummary }).proof).toEqual(view.proof);
    // the record is asked for with the task page's address as the proof link (the web app's origin, never the API's)
    const asked = vi.mocked(proofSummaryOfTask).mock.calls.at(-1)!;
    expect((asked[3] as { proofLink?: string }).proofLink).toContain(LINK);
    expect(JSON.stringify(asked[3])).not.toContain("api.example");
  });

  it("falls back to the proof the record alone can state when no proof record can be made; checks are named, never by internal id", async () => {
    const world = await hosted();
    await world.put(wf({
      stage: "IMPLEMENT", state: "RUNNING", revision: 4,
      verification: { candidateDigest: "a".repeat(64), producer: "agentx-broker", environmentId: "ci", recordedAt: "2026-12-10T12:00:00.000Z", results: [{ checkId: "readiness:0", status: "PASS" }, { checkId: "readiness:7", status: "FAILED" }] },
    }));
    vi.mocked(proofSummaryOfTask).mockResolvedValue(undefined);
    const { view } = JSON.parse((await world.viewRoute())!.body) as { view: { proof: ProofSummary } };
    expect(view.proof.level).not.toBe("proven");
    expect(view.proof.checks.map((check) => check.name)).toEqual(["Check 1", "Check 2"]);
    expect(JSON.stringify(view.proof)).not.toContain("readiness:");
  });

  it("the ETag moves when only the proof moves (same version, same status)", async () => {
    const world = await hosted();
    await world.put(wf({ stage: "IMPLEMENT", state: "RUNNING", revision: 4 }));
    vi.mocked(proofSummaryOfTask).mockResolvedValue(proofRecord());
    const first = (await world.viewRoute())!;
    expect((await world.viewRoute(world.own, { "if-none-match": first.headers["etag"]! }))!.statusCode).toBe(304);
    vi.mocked(proofSummaryOfTask).mockResolvedValue(proofRecord({ level: "partly_proven", requirements: [{ id: "R1", text: "A /health endpoint answers 200", status: "not_proven", evidence: [] }] }));
    const second = (await world.viewRoute(world.own, { "if-none-match": first.headers["etag"]! }))!;
    expect(second.statusCode).toBe(200);
    expect(second.headers["etag"]).not.toBe(first.headers["etag"]);
    expect(second.headers["etag"]).toMatch(/^"4-/u);
  });
});

const profile = (over: Partial<ProjectProfile["units"][number]> = {}): ProjectProfile => ({
  projectId: "payments", version: 1, updatedAt: "2026-12-10T12:00:00.000Z",
  units: [{
    path: ".", language: ["typescript"],
    read: { state: "verified", source: "repo_rules", value: { rules: ["AGENTS.md"], canPush: true }, evidence: { runId: "r1", commit: "a".repeat(40), at: "2026-12-10T12:00:00.000Z", logLink: "" } },
    build: { state: "verified", source: "scan", value: { toolchain: {}, install: ["npm ci"], build: ["npm run build"], resources: "small", docker: false } },
    test: { state: "verified", source: "scan", value: { command: "npm test", tests: 0, minutes: 2, baselineRef: "" }, evidence: { runId: "r1", commit: "a".repeat(40), at: "2026-12-10T12:00:00.000Z", logLink: "" } },
    ...over,
  }],
});
const profileOf = async (world: Awaited<ReturnType<typeof hosted>>, caller = world.own, project = "payments") => world.call(caller, `/v1/dev/projects/${project}/profile`);

describe("GET /v1/dev/projects/{project}/profile", () => {
  it("is 'not checked yet' (404, never a 500) while the project has no stored profile", async () => {
    const world = await hosted();
    const answer = (await profileOf(world))!;
    expect(answer.statusCode).toBe(404);
    expect(JSON.parse(answer.body)).toMatchObject({ error: { code: "NOT_FOUND", message: "Rovara has not checked this project yet." } });
  });

  it("serves the stored profile, reading with Code's own reader and the package's: Test is not 'Works' without a stored baseline, and push access nobody checked is left out", async () => {
    const world = await hosted();
    expect(await writeProjectProfile(world.world.store, FAKE_COMPANY, "payments", profile(), undefined)).toBe(true);
    const answer = (await profileOf(world))!;
    expect(answer.statusCode, answer.body).toBe(200);
    const served = JSON.parse(answer.body) as ProjectProfile;
    expect(ProjectProfileSchema.safeParse(served).success).toBe(true);
    expect(ProjectProfileReadSchema.safeParse(served).success).toBe(true);
    const unit = served.units[0]!;
    expect(unit.test?.state).toBe("missing");
    expect(unit.test?.value).toBeUndefined();
    expect(unit.test?.gap?.why).toMatch(/no baseline/u);
    expect(unit.read?.state).toBe("verified");
    expect(unit.read?.value?.rules).toEqual(["AGENTS.md"]);
    expect(unit.read?.value).not.toHaveProperty("canPush");
    expect(unit.build?.state).toBe("verified");
  });

  it("a Test with a stored baseline stays verified, and it is the stored row that is read, not a copy", async () => {
    const world = await hosted();
    const withBaseline = profile({ test: { state: "verified", source: "ci", value: { command: "npm test", tests: 120, minutes: 3, baselineRef: "baselines/c1" } } });
    await writeProjectProfile(world.world.store, FAKE_COMPANY, "payments", withBaseline, undefined);
    const served = JSON.parse((await profileOf(world))!.body) as ProjectProfile;
    expect(served.units[0]!.test).toMatchObject({ state: "verified", value: { tests: 120, baselineRef: "baselines/c1" } });
  });

  it("a person who may not read the project, and a project that does not exist, are told the same thing; the profile of another project is never read", async () => {
    const world = await hosted();
    await writeProjectProfile(world.world.store, FAKE_COMPANY, "payments", profile(), undefined);
    const stranger = world.other("stranger-1", "member");
    const refused = (await profileOf(world, stranger))!;
    const missing = (await profileOf(world, world.own, "no-such-project"))!;
    expect(refused.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    const words = (body: string) => (JSON.parse(body) as { error: { message: string } }).error.message;
    expect(words(refused.body)).toBe(words(missing.body));
    expect(refused.body).not.toContain("AGENTS.md");
  });

  it("is a read only: a write to the path is not the core's", async () => {
    const world = await hosted();
    expect(await world.call(world.own, "/v1/dev/projects/payments/profile", {}, "PUT")).toBeUndefined();
  });
});

describe("the route table row", () => {
  it("is a GET under the tasks read scope with the tolerant profile schema, an example that reads, and the 404 refusal", () => {
    const row = ROUTES.find((route) => routeIdOf(route) === "projects.profile")!;
    expect([row.method, row.path, row.requires]).toEqual(["GET", "/v1/dev/projects/{project}/profile", "tasks:read"]);
    expect(row.errors).toEqual([{ code: "NOT_FOUND", status: 404 }]);
    expect(row.response!.safeParse(PROJECT_PROFILE_EXAMPLE).success).toBe(true);
    expect(ProjectProfileSchema.safeParse(PROJECT_PROFILE_EXAMPLE).success).toBe(true);
    expect(row.response!.safeParse({}).success).toBe(true);
    expect(row.response!.safeParse({ ...PROJECT_PROFILE_EXAMPLE, aNewerMember: 1, units: [{ path: ".", read: { state: "a_newer_state", value: null } }] }).success).toBe(true);
  });
});
