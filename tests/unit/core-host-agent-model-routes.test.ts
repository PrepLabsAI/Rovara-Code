
import { describe, expect, it } from "vitest";
import { agentModelIdentity, type OrgRole } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { NOT_ON_THE_CORE_YET, createCoreDevRoutes, type CompanyMembership, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { AGENT_MODELS_PATH, AGENT_MODEL_CHANGE_NOT_ALLOWED } from "../../packages/broker/src/core-host/agent-model-routes.js";
import { HOSTED_MODEL_WORDS, OFFERED_MODELS_UNAVAILABLE, createAgentModelChoice, type AgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { FAKE_COMPANY, createFakeWorld, type FakeWorld } from "../support/core-host-fakes.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";

const OTHER = "org_corehost00000000000b";
const DEFAULT = "claude-sonnet-5-5";
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });
const HONEST_CI = { honest: true as const, ciMode: () => "their_ci_fix" as const };

function appOver(world: FakeWorld): CoreHostApp {
  return createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access: createOwnerTaskAccess(), repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: HONEST_CI }),
  });
}
const get = (path = AGENT_MODELS_PATH) => ({ method: "GET", path, headers: {}, body: "" });
const post = (body: unknown, path = AGENT_MODELS_PATH) => ({ method: "POST", path, headers: {}, body: typeof body === "string" ? body : JSON.stringify(body) });
const bodyOf = (answer: { body: string } | undefined) => JSON.parse(answer!.body) as { error?: { code: string; message: string; reason?: string }; state?: { revision: number; steps: Array<{ stage: string; setting: { model?: unknown } | null }> }; offered?: { models: Array<{ model: string }> }; ok?: boolean; revision?: number };

function setup(options: { approvers?: ReturnType<typeof createLocalOwnerApprovers> } = {}) {
  const world = createFakeWorld();
  const app = appOver(world);
  const reader = createFakeOfferedModels();
  const members = new Map<string, CompanyMembership>();
  const choices = new Map<string, AgentModelChoice>();
  const wiring = (runtime: { companyId: string; flow: { deps: { store: never; audit: never } } }): CoreDevWiring => {
    const companyId = runtime.companyId as never;
    if (!choices.has(companyId)) choices.set(companyId, createAgentModelChoice({ store: runtime.flow.deps.store, companyId, audit: runtime.flow.deps.audit, approvers: options.approvers ?? createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId }), now: () => new Date(world.clock.now) }), reader, defaultModel: async () => DEFAULT, now: () => world.clock.now, readTimeoutMs: 25 }));
    return { origin: () => "https://api.example", modelChoice: choices.get(companyId)!, scriptTokens: {} };
  };
  const routes = createCoreDevRoutes({ app, companyOf: async (caller) => members.get(caller.principal.personId + caller.principal.companyId), wiring: (runtime) => wiring(runtime as never) });
  const person = (companyId: string, role: OrgRole, extra: Partial<DeployedCaller> = {}): DeployedCaller => {
    const principal = testOwnerPrincipal({ companyId });
    const personId = `${role}-${companyId}`.padEnd(64, "0").slice(0, 64);
    const caller: DeployedCaller = { principal: { ...principal, personId }, client: "web", ...extra };
    members.set(personId + companyId, { companyId, role });
    return caller;
  };
  return { world, app, reader, routes, person, choices };
}
const SET_BUILD = (name: string, expectedRevision = 0) => ({ action: "set", stage: "build", choice: { model: agentModelIdentity(name) }, expectedRevision });

describe("reading the company's agent model choice", () => {
  it("says 'not on the core yet' where the deployment wired no choice, and nothing is read for a path it does not own", async () => {
    const t = setup();
    const bare = createCoreDevRoutes({ app: t.app, companyOf: async () => ({ companyId: FAKE_COMPANY, role: "owner" }), wiring: () => ({ origin: () => "https://api.example" }) });
    const answer = await bare.route(get(), t.person(FAKE_COMPANY, "owner"));
    expect(answer?.statusCode).toBe(404);
    expect(bodyOf(answer).error?.message).toBe(NOT_ON_THE_CORE_YET);
    // Other methods are the old broker's.
    for (const method of ["PUT", "DELETE", "PATCH"]) expect(await t.routes.route({ ...get(), method }, t.person(FAKE_COMPANY, "owner"))).toBeUndefined();
  });
  it("answers fixed words (no cause) when the gateway's list cannot be read", async () => {
    const t = setup();
    t.reader.fail();
    const answer = await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"));
    expect(answer?.statusCode).toBeGreaterThanOrEqual(500);
    expect(bodyOf(answer).error?.message).toBe(OFFERED_MODELS_UNAVAILABLE);
    expect(bodyOf(answer).error?.reason).toBe("models_unavailable");
    expect(answer!.body).not.toMatch(/ECONNREFUSED|gateway\.internal/u);
  });
});

describe("changing the company's agent model choice (an owner or administrator; no step-up)", () => {
  it("is made by a signed-in administrator with no step-up, from the gateway's list, and is the next step's model", async () => {
    const t = setup();
    const admin = t.person(FAKE_COMPANY, "admin");
    const answer = await t.routes.route(post(SET_BUILD("qwen.qwen3-coder-480b-a35b-v1:0")), admin);
    expect(answer?.statusCode).toBe(200);
    expect(bodyOf(answer)).toMatchObject({ ok: true, revision: 1 });
    const read = bodyOf(await t.routes.route(get(), t.person(FAKE_COMPANY, "member")));
    expect(read.state!.revision).toBe(1);
    expect(read.state!.steps.find((step) => step.stage === "build")?.setting?.model).toEqual({ provider: "amazon-bedrock", modelId: "qwen.qwen3-coder-480b-a35b-v1:0" });
    const runtime = await t.app.runtimeFor(FAKE_COMPANY);
    expect(runtime.companyId).toBe(FAKE_COMPANY);
    // The audit event names the company and the caller it came through.
    expect(t.world.audit.map((event) => event.action)).toContain("model.policy.changed");
  });

  it("is refused for a member (the live role from membership), with no step-up asked", async () => {
    const t = setup();
    const answer = await t.routes.route(post(SET_BUILD("claude-opus-5-5")), t.person(FAKE_COMPANY, "member"));
    expect(answer?.statusCode).toBe(403);
    expect(bodyOf(answer).error).toEqual({ code: "FORBIDDEN", message: AGENT_MODEL_CHANGE_NOT_ALLOWED, reason: "not_admin" });
    expect(bodyOf(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).state!.revision).toBe(0);
  });

  it("refuses a model the gateway does not offer, a body that is not a change, and a stale revision, each in fixed words that echo nothing", async () => {
    const t = setup();
    const owner = t.person(FAKE_COMPANY, "owner");
    const offered = await t.routes.route(post({ action: "set", stage: "build", choice: { model: { provider: "amazon-bedrock", modelId: "meta.llama3-1-405b-instruct-v1:0" } }, expectedRevision: 0 }), owner);
    expect(offered?.statusCode).toBe(400);
    expect(bodyOf(offered).error?.message).toBe(HOSTED_MODEL_WORDS.unavailable("amazon-bedrock/meta.llama3-1-405b-instruct-v1:0"));
    expect(bodyOf(offered).error?.reason).toBe("model_not_offered");
    for (const body of ["", "not json", "[]", "null", { action: "set" }, { action: "nuke" }, { ...SET_BUILD("claude-opus-5-5"), companyId: OTHER }]) {
      const answer = await t.routes.route(post(body), owner);
      expect(answer?.statusCode, JSON.stringify(body)).toBe(400);
      expect(answer!.body).not.toContain("not json");
      expect(answer!.body).not.toContain(OTHER);
    }
    expect((await t.routes.route(post(SET_BUILD("claude-opus-5-5", 5)), owner))?.statusCode).toBe(409);
    expect(bodyOf(await t.routes.route(get(), owner)).state!.revision).toBe(0);
  });
  it("tells apart, by reason and not by its words, a checking step on the model of the step it checks, and a change that needs a second person", async () => {
    const t = setup();
    const owner = t.person(FAKE_COMPANY, "owner");
    expect((await t.routes.route(post(SET_BUILD("claude-opus-5-5")), owner))?.statusCode).toBe(200);
    const same = await t.routes.route(post({ action: "set", stage: "code_review", choice: { model: agentModelIdentity("claude-opus-5-5") }, expectedRevision: 1 }), owner);
    expect([same?.statusCode, bodyOf(same).error?.code, bodyOf(same).error?.reason]).toEqual([400, "CONFIG_INVALID", "same_model"]);
    const strict = setup({ approvers: { async requirement() { return { methods: ["local-session"], minApprovers: 2, selfApprovalAllowed: false }; }, async verify() { return { approved: false, reason: "no" }; } } as never });
    const strictOwner = strict.person(FAKE_COMPANY, "owner");
    expect((await strict.routes.route(post({ action: "set", stage: "plan_check", choice: { model: agentModelIdentity("claude-opus-5-5") }, expectedRevision: 0 }), strictOwner))?.statusCode).toBe(200);
    const weaker = await strict.routes.route(post({ action: "set", stage: "plan_check", choice: { model: agentModelIdentity("claude-haiku-4-5") }, expectedRevision: 1 }), strictOwner);
    expect([weaker?.statusCode, bodyOf(weaker).error?.code, bodyOf(weaker).error?.reason]).toEqual([403, "FORBIDDEN", "second_person_required"]);
  });

  it("says models_unavailable (same code and words) when the list could not be read, and model_not_offered only when it was read and the model is not on it", async () => {
    const t = setup();
    const owner = t.person(FAKE_COMPANY, "owner");
    t.reader.fail();
    const unread = await t.routes.route(post(SET_BUILD("claude-opus-5-5")), owner);
    expect([unread?.statusCode, bodyOf(unread).error?.code, bodyOf(unread).error?.reason]).toEqual([400, "CONFIG_INVALID", "models_unavailable"]);
    expect(bodyOf(unread).error?.message).toContain("could not be read just now");
  });
});
