// "What Rovara may do" through the hosted dev routes (`createCoreDevRoutes`): the company and the live role are the caller's MEMBERSHIP, read for this request. A person whose membership is gone (removed or suspended:
// the reader answers nothing) is refused; a person of one company never reads or changes another company's setting, whatever the body says; and merge tracking reads what was saved on its next call.
import { describe, expect, it } from "vitest";
import { type OrgRole } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { AGENT_GUARDRAILS_PATH } from "../../packages/broker/src/core-host/agent-guardrails-routes.js";
import { hostedAutonomy } from "../../packages/broker/src/core-host/reviewer-authority.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";

const OTHER = "org_corehost00000000000b";
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });

function appOver(world: FakeWorld): CoreHostApp {
  return createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access: createOwnerTaskAccess(), repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const } }),
  });
}
const get = () => ({ method: "GET", path: AGENT_GUARDRAILS_PATH, headers: {}, body: "" });
const put = (body: unknown) => ({ method: "PUT", path: AGENT_GUARDRAILS_PATH, headers: {}, body: JSON.stringify(body) });
const save = (maxAutonomy: string, expectedRevision = 0, n = 1) => ({ requestId: `request-${String(n).padStart(4, "0")}`, expectedRevision, maxAutonomy });
const parsed = (answer: { statusCode: number; body: string } | undefined) => ({ status: answer?.statusCode, body: JSON.parse(answer!.body) as Record<string, unknown> });

function setup() {
  const world = createFakeWorld();
  const app = appOver(world);
  const members = new Map<string, CompanyMembership>();
  const routes = createCoreDevRoutes({ app, companyOf: async (caller) => members.get(caller.principal.personId + caller.principal.companyId), wiring: () => ({ origin: () => "https://api.example" }) });
  const person = (companyId: string, role: OrgRole): DeployedCaller => {
    const principal = testOwnerPrincipal({ companyId });
    const personId = `${role}-${companyId}`.padEnd(64, "0").slice(0, 64);
    members.set(personId + companyId, { companyId, role });
    return { principal: { ...principal, personId }, client: "web" };
  };
  const remove = (caller: DeployedCaller) => { members.delete(caller.principal.personId + caller.principal.companyId); };
  return { world, app, routes, person, remove, members };
}

describe("What Rovara may do, through the hosted routes", () => {
  it("an admin's change is the company's; a member of the company reads it and merge tracking reads it on its next call", async () => {
    const t = setup();
    expect(parsed(await t.routes.route(put(save("suggest")), t.person(FAKE_COMPANY, "admin")))).toEqual({ status: 200, body: { maxAutonomy: "suggest", revision: 1, canChange: true } });
    expect(parsed(await t.routes.route(get(), t.person(FAKE_COMPANY, "member"))).body).toEqual({ maxAutonomy: "suggest", revision: 1, canChange: false });
    const runtime = await t.app.runtimeFor(FAKE_COMPANY);
    const autonomy = hostedAutonomy({ store: runtime.flow.deps.store, companyId: FAKE_COMPANY });
    expect(await autonomy({ companyId: FAKE_COMPANY } as never)).toEqual({ autonomy: "suggest" });
    expect((await t.routes.route(put(save("run", 1, 2)), t.person(FAKE_COMPANY, "owner")))?.statusCode).toBe(200);
    expect(await autonomy({ companyId: FAKE_COMPANY } as never)).toEqual({ autonomy: "run" });
    expect(t.world.audit.filter((event) => event.action === "company.guardrails_set").map((event) => [event.companyId, event.details?.["from"], event.details?.["to"]])).toEqual([[FAKE_COMPANY, "prepare", "suggest"], [FAKE_COMPANY, "suggest", "run"]]);
  });

  it("a member of the company may not change it (403), and nothing is written", async () => {
    const t = setup();
    const answer = parsed(await t.routes.route(put(save("run")), t.person(FAKE_COMPANY, "member")));
    expect([answer.status, (answer.body["error"] as { code: string }).code]).toEqual([403, "FORBIDDEN"]);
    expect(parsed(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).body).toMatchObject({ maxAutonomy: "prepare", revision: 0 });
  });

  it("one company never reads or changes another's: each admin sees and changes only their own", async () => {
    const t = setup();
    expect((await t.routes.route(put(save("suggest")), t.person(OTHER, "admin")))?.statusCode).toBe(200);
    expect(parsed(await t.routes.route(get(), t.person(FAKE_COMPANY, "admin"))).body).toEqual({ maxAutonomy: "prepare", revision: 0, canChange: true });
    // A body naming another company is refused (strict), never followed.
    expect((await t.routes.route(put({ ...save("run"), companyId: OTHER }), t.person(FAKE_COMPANY, "admin")))?.statusCode).toBe(400);
    expect((await t.routes.route(put(save("run")), t.person(FAKE_COMPANY, "admin")))?.statusCode).toBe(200);
    expect(parsed(await t.routes.route(get(), t.person(OTHER, "member"))).body).toEqual({ maxAutonomy: "suggest", revision: 1, canChange: false });
  });

  it("a removed or suspended member (membership answers nothing) is refused on both, and a principal of another company is refused", async () => {
    const t = setup();
    const admin = t.person(FAKE_COMPANY, "admin");
    t.remove(admin);
    for (const request of [get(), put(save("run"))]) expect((await t.routes.route(request, admin))?.statusCode, request.method).toBe(401);
    // Membership in one company, a sign-in that names another: refused, never the membership's company.
    const crossed = t.person(OTHER, "admin");
    t.members.set(crossed.principal.personId + OTHER, { companyId: FAKE_COMPANY, role: "admin" });
    expect((await t.routes.route(put(save("run")), crossed))?.statusCode).toBe(401);
    expect(parsed(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).body).toMatchObject({ maxAutonomy: "prepare", revision: 0 });
  });
});
