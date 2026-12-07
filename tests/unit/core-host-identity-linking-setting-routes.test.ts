// The company's "Recognise people by their work email" setting through the hosted dev routes (`createCoreDevRoutes`): the company and the live role are the caller's MEMBERSHIP, read for this request. An owner or admin
// reads and changes it; a member is refused on both; a person whose membership is gone is refused; one company never reads or changes another's; the audit event lands in the company's own audit trail.
import { describe, expect, it } from "vitest";
import { type OrgRole } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { IDENTITY_LINKING_SETTING_PATH } from "../../packages/broker/src/core-host/identity-linking-setting-routes.js";
import { readIdentityLinkingSetting } from "../../packages/broker/src/core/people/identity-linking-setting.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";

const OTHER = "org_corehost00000000000b";
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });

function appOver(world: FakeWorld): CoreHostApp {
  return createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access: createOwnerTaskAccess(), repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const } }),
  });
}
const get = () => ({ method: "GET", path: IDENTITY_LINKING_SETTING_PATH, headers: {}, body: "" });
const put = (body: unknown) => ({ method: "PUT", path: IDENTITY_LINKING_SETTING_PATH, headers: {}, body: JSON.stringify(body) });
const save = (autoLinkByEmail: boolean, expectedRevision = 0, n = 1) => ({ requestId: `request-${String(n).padStart(4, "0")}`, expectedRevision, autoLinkByEmail });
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

describe("Recognise people by their work email, through the hosted routes", () => {
  it("a company that never saved reads ON; an admin turns it off, the owner reads it off, and the next code to read it (the linking step) sees the same value; the audit event is in the company's trail", async () => {
    const t = setup();
    expect(parsed(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner")))).toEqual({ status: 200, body: { autoLinkByEmail: true, revision: 0 } });
    const off = parsed(await t.routes.route(put(save(false)), t.person(FAKE_COMPANY, "admin")));
    expect([off.status, off.body["autoLinkByEmail"], off.body["revision"]]).toEqual([200, false, 1]);
    expect(parsed(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).body).toEqual(off.body);
    const runtime = await t.app.runtimeFor(FAKE_COMPANY);
    expect(await readIdentityLinkingSetting(runtime.flow.deps.store, FAKE_COMPANY as never)).toMatchObject({ autoLinkByEmail: false, revision: 1 });
    expect(t.world.audit.filter((event) => event.action === "company.identity_linking_set").map((event) => [event.companyId, event.details?.["from"], event.details?.["to"]])).toEqual([[FAKE_COMPANY, true, false]]);
  });

  it("a stale revision is a 409 and changes nothing", async () => {
    const t = setup();
    await t.routes.route(put(save(false)), t.person(FAKE_COMPANY, "admin"));
    const stale = parsed(await t.routes.route(put(save(true, 0, 2)), t.person(FAKE_COMPANY, "owner")));
    expect([stale.status, (stale.body["error"] as { code: string }).code]).toEqual([409, "CHANGE_STALE"]);
    expect(parsed(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).body).toMatchObject({ autoLinkByEmail: false, revision: 1 });
  });

  it("a member of the company may neither read nor change it (403), and nothing is written or audited", async () => {
    const t = setup();
    for (const request of [get(), put(save(false))]) {
      const answer = parsed(await t.routes.route(request, t.person(FAKE_COMPANY, "member")));
      expect([answer.status, (answer.body["error"] as { code: string }).code], request.method).toEqual([403, "FORBIDDEN"]);
    }
    expect(parsed(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).body).toEqual({ autoLinkByEmail: true, revision: 0 });
    expect(t.world.audit.filter((event) => event.action === "company.identity_linking_set")).toEqual([]);
  });

  it("one company never reads or changes another's; a body naming another company is refused (strict), never followed", async () => {
    const t = setup();
    expect((await t.routes.route(put(save(false)), t.person(OTHER, "admin")))?.statusCode).toBe(200);
    expect(parsed(await t.routes.route(get(), t.person(FAKE_COMPANY, "admin"))).body).toEqual({ autoLinkByEmail: true, revision: 0 });
    expect((await t.routes.route(put({ ...save(false), companyId: OTHER }), t.person(FAKE_COMPANY, "admin")))?.statusCode).toBe(400);
    expect(parsed(await t.routes.route(get(), t.person(OTHER, "owner"))).body).toMatchObject({ autoLinkByEmail: false, revision: 1 });
  });

  it("a removed or suspended member (membership answers nothing) is refused on both, and a principal of another company is refused", async () => {
    const t = setup();
    const admin = t.person(FAKE_COMPANY, "admin");
    t.remove(admin);
    for (const request of [get(), put(save(false))]) expect((await t.routes.route(request, admin))?.statusCode, request.method).toBe(401);
    const crossed = t.person(OTHER, "admin");
    t.members.set(crossed.principal.personId + OTHER, { companyId: FAKE_COMPANY, role: "admin" });
    expect((await t.routes.route(put(save(false)), crossed))?.statusCode).toBe(401);
    expect(parsed(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).body).toEqual({ autoLinkByEmail: true, revision: 0 });
  });
});
