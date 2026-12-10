// Q2 review (2026-12-09): the queue block (`taskQueue(taskId)`, read for a list row) names the tasks that hold the owner's places: their own task titles and ids, any project, shared or not. Only the task's owner reads it.
// Another member of the same company, an admin of that company and a person of another company read nothing, and the task read gives them neither the holders nor the owner's own sentence.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { orgProjectCatalogKey, projectRevisionKey, type JsonValue, type ProjectDefinition } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { createCoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { coreTaskEntryFrom } from "../../packages/broker/src/aws/engine-boundary.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const OTHER = "org_corehost00000000000b";
const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });
const WIRED: CoreDevWiring = { origin: () => "https://api.example", scriptTokens: { enabled: () => true } };
const HOLDER_TITLE = "Private payroll fix for the board";
const post = (path: string, body: unknown) => ({ method: "POST", path, headers: {}, body: JSON.stringify(body) });
const get = (path: string) => ({ method: "GET", path, headers: {}, body: "" });
const startBody = (instructions: string) => ({ requestId: randomUUID(), project: "payments", instructions, workflow: true, workflowPath: "QUICK" });

async function registerProject(world: FakeWorld, companyId: string): Promise<void> {
  await world.store.put({ item: { ...projectRevisionKey(companyId, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
  await world.store.put({ item: { ...orgProjectCatalogKey(companyId, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
}

/** One company whose owner has one open-task place: a first task holds it, a second waits in line. Plus a teammate, an admin and the owner of another company. */
async function queuedWorld() {
  const world = createFakeWorld();
  await registerProject(world, FAKE_COMPANY);
  await registerProject(world, OTHER);
  const app = createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access: createOwnerTaskAccess(), repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const }, flowOptions: { limits: { member: 1, organization: 5 } } }),
  });
  const member = new Map<string, CompanyMembership>();
  const companyOf = vi.fn(async (caller: DeployedCaller) => member.get(caller.principal.personId + caller.principal.companyId));
  const person = (companyId: string, role: CompanyMembership["role"], personId?: string): DeployedCaller => {
    const base: DeployedCaller = { principal: testOwnerPrincipal({ companyId }), client: "web", webApp: true };
    const caller = personId === undefined ? base : { ...base, principal: { ...base.principal, personId } };
    member.set(caller.principal.personId + companyId, { companyId, role });
    return caller;
  };
  const routes = createCoreDevRoutes({ app, companyOf, wiring: () => WIRED });
  const own = person(FAKE_COMPANY, "member");
  const teammate = person(FAKE_COMPANY, "member", "a-teammate-person");
  const admin = person(FAKE_COMPANY, "admin", "an-admin-person");
  const companyOwner = person(FAKE_COMPANY, "owner", "the-company-owner");
  const otherCompany = person(OTHER, "owner");
  const holder = JSON.parse((await routes.route(post("/v1/dev/tasks", startBody(HOLDER_TITLE)), own))!.body) as { task: { taskId: string }; queued?: unknown };
  const waiting = JSON.parse((await routes.route(post("/v1/dev/tasks", startBody("Has to wait for a place")), own))!.body) as { task: { taskId: string }; queued?: unknown };
  expect(holder.queued).toBeUndefined();
  expect(waiting.queued).toBe(true);
  return { routes, own, teammate, admin, companyOwner, otherCompany, holderId: holder.task.taskId, waitingId: waiting.task.taskId };
}

describe("the queue block of a waiting task", () => {
  it("is read by the task's owner, with the tasks that hold their places", async () => {
    const w = await queuedWorld();
    const block = (await w.routes.taskQueue(w.own, w.waitingId))!;
    expect(block).toMatchObject({ position: 1 });
    expect(block.holders.map((holder) => holder.taskId)).toEqual([w.holderId]);
    expect(JSON.stringify(block)).toContain(w.holderId);
  });

  it("is read by nobody else: not a teammate, not an admin or the owner of the company, not a person of another company", async () => {
    const w = await queuedWorld();
    for (const [name, caller] of [["teammate", w.teammate], ["admin", w.admin], ["company owner", w.companyOwner], ["another company", w.otherCompany]] as const) {
      expect(await w.routes.taskQueue(caller, w.waitingId), name).toBeUndefined();
    }
  });

  it("is nothing for a task that does not wait, even for its owner", async () => {
    const w = await queuedWorld();
    expect(await w.routes.taskQueue(w.own, w.holderId)).toBeUndefined();
    expect(await w.routes.taskQueue(w.own, randomUUID())).toBeUndefined();
  });

  it("goes through the engine boundary as the same person only: a caller the boundary maps to someone else reads nothing", async () => {
    const w = await queuedWorld();
    const entry = coreTaskEntryFrom(w.routes, async (caller) => (caller as unknown as { as: DeployedCaller }).as);
    expect(typeof entry.taskQueue).toBe("function");
    expect((await entry.taskQueue!({ as: w.own } as never, w.waitingId))?.holders.map((holder) => holder.taskId)).toEqual([w.holderId]);
    for (const caller of [w.teammate, w.admin, w.otherCompany]) expect(await entry.taskQueue!({ as: caller } as never, w.waitingId)).toBeUndefined();
    // A caller the boundary cannot map reads nothing.
    expect(await entry.taskQueue!({ as: undefined } as never, w.waitingId)).toBeUndefined();
  });

  it("is never in another reader's task read: no holder id or title, and the cause in words that say nothing of the owner's tasks", async () => {
    const w = await queuedWorld();
    for (const caller of [w.teammate, w.admin, w.companyOwner, w.otherCompany]) {
      const answer = await w.routes.route(get(`/v1/dev/tasks/${w.waitingId}`), caller);
      const body = answer?.body ?? "";
      expect(body).not.toContain(w.holderId);
      expect(body).not.toContain(HOLDER_TITLE);
      if (answer?.statusCode === 200) {
        const queue = (JSON.parse(body) as { task: { queue?: { holding?: unknown; aheadOf: unknown[]; words?: string } } }).task.queue;
        expect(queue?.holding).toBeUndefined();
        expect(queue?.aheadOf).toEqual([]);
        expect(queue?.words ?? "").not.toMatch(/\byour\b/iu);
      }
    }
    // The owner's own read carries the holders.
    const mine = JSON.parse((await w.routes.route(get(`/v1/dev/tasks/${w.waitingId}`), w.own))!.body) as { task: { queue?: { holding?: Array<{ taskId: string }> } } };
    expect(mine.task.queue?.holding?.map((holder) => holder.taskId)).toEqual([w.holderId]);
  });
});
