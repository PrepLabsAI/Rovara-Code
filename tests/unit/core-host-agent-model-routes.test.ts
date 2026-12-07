
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, agentModelIdentity, type OrgRole } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { NOT_ON_THE_CORE_YET, createCoreDevRoutes, type CompanyMembership, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { AGENT_MODELS_PATH, AGENT_MODEL_CHANGE_NOT_ALLOWED, MODEL_POLICY_NOT_ALLOWED, MODEL_POLICY_PATH, MODEL_POLICY_PREVIEW_PATH } from "../../packages/broker/src/core-host/agent-model-routes.js";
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
  it("a checking step on the model of the step it checks, and a weaker model for a check, are ordinary changes (no refusal, no second person); only a change that sends data to another AI company can need one", async () => {
    const t = setup();
    const owner = t.person(FAKE_COMPANY, "owner");
    expect((await t.routes.route(post(SET_BUILD("claude-opus-5-5")), owner))?.statusCode).toBe(200);
    const same = await t.routes.route(post({ action: "set", stage: "code_review", choice: { model: agentModelIdentity("claude-opus-5-5") }, expectedRevision: 1 }), owner);
    expect([same?.statusCode, bodyOf(same).error]).toEqual([200, undefined]);
    const strict = setup({ approvers: { async requirement() { return { methods: ["local-session"], minApprovers: 2, selfApprovalAllowed: false }; }, async verify() { return { approved: false, reason: "no" }; } } as never });
    const strictOwner = strict.person(FAKE_COMPANY, "owner");
    expect((await strict.routes.route(post({ action: "set", stage: "plan_check", choice: { model: agentModelIdentity("claude-opus-5-5") }, expectedRevision: 0 }), strictOwner))?.statusCode).toBe(200);
    const weaker = await strict.routes.route(post({ action: "set", stage: "plan_check", choice: { model: agentModelIdentity("claude-haiku-4-5") }, expectedRevision: 1 }), strictOwner);
    expect([weaker?.statusCode, bodyOf(weaker).error]).toEqual([200, undefined]);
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

// ---- The company record's own routes: Preview (any member) and Save (owner or admin), on the dev/company family ----
const previewAt = (draft: unknown) => ({ method: "GET", path: `${MODEL_POLICY_PREVIEW_PATH}?draft=${encodeURIComponent(typeof draft === "string" ? draft : JSON.stringify(draft))}`, headers: {}, body: "" });
const savePolicy = (body: unknown) => ({ method: "PUT", path: MODEL_POLICY_PATH, headers: {}, body: typeof body === "string" ? body : JSON.stringify(body) });
const draftOf = (pins: Record<string, unknown>, expectedRevision = 0) => ({ expectedRevision, rules: DEFAULT_MODEL_RULES, pins });
const pin = (name: string, extra: Record<string, unknown> = {}) => ({ model: agentModelIdentity(name), ...extra });
type PolicyAnswer = { error?: { code: string; message: string; reason?: string }; ok?: boolean; revision?: number; changes?: Array<{ what: string; before: string; after: string; effects: string[] }>; lessSafe?: string[];
  preview?: { revision: number; before: { revision: number; pins: Record<string, { model?: unknown; by: string; keptFromBefore?: boolean }> }; after: { revision: number; pins: Record<string, { model?: { modelId: string }; by: string }> }; changes: Array<{ what: string; before: string; after: string; effects: string[] }> } };
const policyBody = (answer: { body: string } | undefined) => JSON.parse(answer!.body) as PolicyAnswer;

describe("the company record: Preview and Save on the dev/company routes", () => {
  it("owns exactly GET preview, GET record and PUT save, and leaves every other method to the old broker", async () => {
    const t = setup();
    const owner = t.person(FAKE_COMPANY, "owner");
    for (const method of ["PUT", "POST", "DELETE"]) expect(await t.routes.route({ ...previewAt(draftOf({})), method }, owner)).toBeUndefined();
    for (const method of ["POST", "DELETE", "PATCH"]) expect(await t.routes.route({ ...savePolicy({}), method }, owner)).toBeUndefined();
  });

  it("GET record is any member's, writes nothing, and before the first Save shows what that Save's migration would write (an unknown own key on never)", async () => {
    const t = setup();
    const member = t.person(FAKE_COMPANY, "member");
    const answer = await t.routes.route({ method: "GET", path: MODEL_POLICY_PATH, headers: {}, body: "" }, member);
    expect(answer?.statusCode).toBe(200);
    const record = (JSON.parse(answer!.body) as { record: { revision: number; migratesOnSave: boolean; rules: { rovaraAi: string }; pins: Record<string, { keptFromBefore?: boolean; by: string }> } }).record;
    expect(record).toMatchObject({ revision: 0, migratesOnSave: true, rules: { rovaraAi: "never" } });
    expect(record.pins["build"]).toMatchObject({ keptFromBefore: true, by: "migration" });
    expect(t.world.audit.filter((event) => event.action === "model.policy.changed")).toEqual([]);
    expect(bodyOf(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).state!.revision).toBe(0);
    // After a Save the read is the stored record, and a Save that names one job keeps every other pin (the draft is a merge).
    const owner = t.person(FAKE_COMPANY, "owner");
    expect(policyBody(await t.routes.route(savePolicy({ expectedRevision: 0, pins: { code_review: pin("claude-opus-5-5") } }), owner)).revision).toBe(1);
    expect(policyBody(await t.routes.route(savePolicy({ expectedRevision: 1, pins: { security_review: pin("claude-opus-5-5") } }), owner)).revision).toBe(2);
    const after = (JSON.parse((await t.routes.route({ method: "GET", path: MODEL_POLICY_PATH, headers: {}, body: "" }, member))!.body) as { record: { revision: number; migratesOnSave: boolean; pins: Record<string, { model?: unknown; keptFromBefore?: boolean }> } }).record;
    expect(after).toMatchObject({ revision: 2, migratesOnSave: false });
    expect(after.pins["code_review"]?.model).toEqual(agentModelIdentity("claude-opus-5-5"));
    expect(after.pins["build"]).toMatchObject({ keptFromBefore: true });
  });

  it("Preview is any member's, changes nothing (no revision, no audit), and shows before, after and each change in fixed words", async () => {
    const t = setup();
    const answer = await t.routes.route(previewAt(draftOf({ build: pin("claude-opus-5-5") })), t.person(FAKE_COMPANY, "member"));
    expect(answer?.statusCode).toBe(200);
    const body = policyBody(answer);
    expect(body.preview!.revision).toBe(0);
    expect(body.preview!.after.pins["build"]?.model).toEqual(agentModelIdentity("claude-opus-5-5"));
    expect(body.preview!.changes.find((change) => change.what === "Build")?.effects.length).toBeGreaterThan(0);
    expect(t.world.audit.filter((event) => event.action === "model.policy.changed")).toEqual([]);
    expect(policyBody(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner")) ).error).toBeUndefined();
    expect(bodyOf(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).state!.revision).toBe(0);
  });

  it("Preview refuses a missing, oversized or malformed draft in fixed words that echo nothing", async () => {
    const t = setup();
    const member = t.person(FAKE_COMPANY, "member");
    for (const draft of ["", "not json", "[]", "null", JSON.stringify({ ...draftOf({}), companyId: OTHER }), "x".repeat(20_000)]) {
      const answer = await t.routes.route(previewAt(draft), member);
      expect(answer?.statusCode, draft.slice(0, 40)).toBe(400);
      expect(answer!.body).not.toContain("not json");
      expect(answer!.body).not.toContain(OTHER);
    }
    expect((await t.routes.route({ method: "GET", path: MODEL_POLICY_PREVIEW_PATH, headers: {}, body: "" }, member))?.statusCode).toBe(400);
  });

  it("Save is an owner's or an administrator's, never a member's (the live role), with the same rule as the engine-model PUT", async () => {
    const t = setup();
    const refused = await t.routes.route(savePolicy(draftOf({ build: pin("claude-opus-5-5") })), t.person(FAKE_COMPANY, "member"));
    expect(refused?.statusCode).toBe(403);
    expect(policyBody(refused).error).toEqual({ code: "FORBIDDEN", message: MODEL_POLICY_NOT_ALLOWED, reason: "not_admin" });
    for (const role of ["admin", "owner"] as const) {
      const fresh = setup();
      const answer = await fresh.routes.route(savePolicy(draftOf({ build: pin("claude-opus-5-5") })), fresh.person(FAKE_COMPANY, role));
      expect([role, answer?.statusCode, policyBody(answer).revision]).toEqual([role, 200, 1]);
    }
    expect(bodyOf(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).state!.revision).toBe(0);
  });

  it("Save agrees with Preview, writes the revision, and is audited with before and after naming the person", async () => {
    const t = setup();
    const admin = t.person(FAKE_COMPANY, "admin");
    const draft = draftOf({ build: pin("claude-opus-5-5") });
    const previewed = policyBody(await t.routes.route(previewAt(draft), admin)).preview!;
    const saved = policyBody(await t.routes.route(savePolicy(draft), admin));
    expect(saved).toMatchObject({ ok: true, revision: 1 });
    expect(saved.changes).toEqual(previewed.changes);
    const events = t.world.audit.filter((event) => event.action === "model.policy.changed");
    expect(events).toHaveLength(1);
    const details = events[0]!.details as { revision: number; before: unknown; after: { pins: Record<string, unknown> }; migrated: boolean };
    expect(details).toMatchObject({ revision: 1, migrated: true });
    expect(Object.keys(details.after.pins)).toContain("build");
    expect(JSON.stringify(events[0])).toContain(admin.principal.personId);
    // The row now at revision 1 is the one the choice reads.
    expect(bodyOf(await t.routes.route(get(), admin)).state!.steps.find((step) => step.stage === "build")?.setting?.model).toEqual(agentModelIdentity("claude-opus-5-5"));
  });

  it("a Save against a stale revision is refused (409) and writes nothing; a draft that is not a draft is 400", async () => {
    const t = setup();
    const owner = t.person(FAKE_COMPANY, "owner");
    expect((await t.routes.route(savePolicy(draftOf({ build: pin("claude-opus-5-5") })), owner))?.statusCode).toBe(200);
    const stale = await t.routes.route(savePolicy(draftOf({ build: pin("claude-sonnet-5-5") }, 0)), owner);
    expect(stale?.statusCode).toBe(409);
    expect(bodyOf(await t.routes.route(get(), owner)).state!.revision).toBe(1);
    for (const body of ["", "not json", "[]", { expectedRevision: 1 }, { ...draftOf({}, 1), companyId: OTHER }]) {
      const answer = await t.routes.route(savePolicy(body), owner);
      expect(answer?.statusCode, JSON.stringify(body)).toBe(400);
      expect(answer!.body).not.toContain(OTHER);
    }
    expect(t.world.audit.filter((event) => event.action === "model.policy.changed")).toHaveLength(1);
  });

  it("an accept of an unrated blocker is an owner's: an administrator is refused by reason, a Preview as a member too, and nothing is written", async () => {
    const t = setup();
    const accept = draftOf({ plan_check: pin("claude-haiku-4-5", { accept: true }) });
    const admin = await t.routes.route(savePolicy(accept), t.person(FAKE_COMPANY, "admin"));
    expect([admin?.statusCode, policyBody(admin).error?.code, policyBody(admin).error?.reason]).toEqual([403, "FORBIDDEN", "owner_only"]);
    const member = await t.routes.route(previewAt(accept), t.person(FAKE_COMPANY, "member"));
    expect([member?.statusCode, policyBody(member).error?.reason]).toEqual([403, "owner_only"]);
    expect(bodyOf(await t.routes.route(get(), t.person(FAKE_COMPANY, "owner"))).state!.revision).toBe(0);
    expect(t.world.audit.filter((event) => event.action === "model.policy.changed")).toEqual([]);
    // The host reads the gate's ratings (GATE_RATINGS): a model nobody rated is below the bar, so an owner's accept of it is a real accept, and is made.
    const owner = await t.routes.route(savePolicy(accept), t.person(FAKE_COMPANY, "owner"));
    expect([owner?.statusCode, policyBody(owner).ok]).toEqual([200, true]);
  });

  // The hosted service reads the review gate's ratings (the gateway's, else the stop-gap rows), never "no rating data": the words, the accept and the less-safe check agree with the gate.
  it("a below-the-bar checker (GLM for plan check) is said to give notes only, is less safe, and an owner's accept of it is made and audited", async () => {
    const t = setup();
    const owner = t.person(FAKE_COMPANY, "owner");
    const flagged = policyBody(await t.routes.route(previewAt(draftOf({ plan_check: pin("zai.glm-5") })), owner));
    const effects = flagged.preview!.changes.find((change) => change.what === "Plan check")!.effects;
    expect(effects.some((line) => line.includes("is not rated for plan check. Plan check will give notes only and cannot block."))).toBe(true);
    // Only an owner may accept it.
    const admin = await t.routes.route(savePolicy(draftOf({ plan_check: pin("zai.glm-5", { accept: true }) })), t.person(FAKE_COMPANY, "admin"));
    expect([admin?.statusCode, policyBody(admin).error?.reason]).toEqual([403, "owner_only"]);
    const saved = policyBody(await t.routes.route(savePolicy(draftOf({ plan_check: pin("zai.glm-5", { accept: true }) })), owner));
    expect(saved.ok).toBe(true);
    // No guessed order of models decides a Save (D13): the weaker-model line is gone; what is said is data going to another AI company.
    expect(saved.lessSafe).not.toContain("Moves the company plan_check default to a weaker model");
    expect(saved.changes!.find((change) => change.what === "Plan check")!.effects.some((line) => line.includes("accepts that GLM"))).toBe(true);
    const audited = t.world.audit.filter((event) => event.action === "model.policy.changed");
    expect(audited).toHaveLength(1);
    expect((audited[0]!.details as { accepts: Array<{ stage: string; model: string; by: string }> }).accepts).toEqual([expect.objectContaining({ stage: "plan_check", by: owner.principal.personId })]);
  });

  it("a checker rated full (Opus for plan check) needs no accept: no notes-only words, and an accept of it is refused as nothing to accept", async () => {
    const t = setup();
    const owner = t.person(FAKE_COMPANY, "owner");
    const preview = policyBody(await t.routes.route(previewAt(draftOf({ plan_check: pin("claude-opus-5-5") })), owner));
    expect(preview.preview!.changes.find((change) => change.what === "Plan check")!.effects.some((line) => line.includes("not rated"))).toBe(false);
    const accepted = await t.routes.route(savePolicy(draftOf({ plan_check: pin("claude-opus-5-5", { accept: true }) })), owner);
    expect([accepted?.statusCode, policyBody(accepted).error?.code]).toEqual([400, "CONFIG_INVALID"]);
    const saved = policyBody(await t.routes.route(savePolicy(draftOf({ plan_check: pin("claude-opus-5-5") })), owner));
    expect(saved.ok).toBe(true);
  });

  it("a pin on security review does not move code review, and the old web's one-step `set` of code review does not overwrite a separate security pin", async () => {
    const t = setup();
    const owner = t.person(FAKE_COMPANY, "owner");
    const saved = policyBody(await t.routes.route(savePolicy(draftOf({ build: pin("claude-sonnet-5-5"), security_review: pin("claude-opus-5-5") })), owner));
    expect(saved.ok).toBe(true);
    const effects = saved.changes!.find((change) => change.what === "Security review")!.effects;
    expect(effects).toContain("Code review is not changed.");
    const read = async () => bodyOf(await t.routes.route(get(), owner)).state!.steps;
    const before = await read();
    expect(before.find((step) => step.stage === "security_review")?.setting?.model).toEqual(agentModelIdentity("claude-opus-5-5"));
    expect(before.find((step) => step.stage === "code_review")?.setting).toBeNull();
    // The old web saves a "code review" pair through the one-step route: only code review moves.
    const old = await t.routes.route(post({ action: "set", stage: "code_review", choice: { model: agentModelIdentity("claude-fable-5-2") }, expectedRevision: 1 }), owner);
    expect(old?.statusCode).toBe(200);
    const after = await read();
    expect(after.find((step) => step.stage === "code_review")?.setting?.model).toEqual(agentModelIdentity("claude-fable-5-2"));
    expect(after.find((step) => step.stage === "security_review")?.setting?.model).toEqual(agentModelIdentity("claude-opus-5-5"));
    // And clearing code review leaves the security pin.
    expect((await t.routes.route(post({ action: "clear", stage: "code_review", expectedRevision: 2 }), owner))?.statusCode).toBe(200);
    expect((await read()).find((step) => step.stage === "security_review")?.setting?.model).toEqual(agentModelIdentity("claude-opus-5-5"));
  });

  it("a script token is refused all three routes", async () => {
    const t = setup();
    const token = t.person(FAKE_COMPANY, "owner", { scriptToken: { tokenId: "tok_1" } });
    expect((await t.routes.route(previewAt(draftOf({})), token))?.statusCode).toBe(403);
    expect((await t.routes.route(savePolicy(draftOf({})), token))?.statusCode).toBe(403);
    expect((await t.routes.route({ method: "GET", path: MODEL_POLICY_PATH, headers: {}, body: "" }, token))?.statusCode).toBe(403);
  });
});

// ---- The setup's proposal follows the company's "Use AI from" choice (owner decision 2026-12-07) ----
// A list that carries prices (the gateway's own, with Rovara's AI's open-weight Converse models among the Claude and the OpenAI ones). The call mix prices a call at 54,000 x the input price when a model lists no cached price, so
// prices of 64, 34, 17 and 0.95 dollars per million keep the doc's ratios exactly (Fable, Opus, Sonnet, Haiku).
const priced = (model: string, call: number) => ({ model, price: { inputUsdPerMillion: call * 500, outputUsdPerMillion: call * 2_500 } });
const LIST = [
  priced("claude-fable-5-2", 0.128), priced("claude-opus-5-5", 0.068), priced("claude-sonnet-5-5", 0.034), priced("claude-haiku-5-5", 0.0019),
  priced("gpt-6.2-astra", 0.128), priced("gpt-6.2-sol", 0.032), priced("gpt-6.1-terra", 0.016), priced("gpt-6-luna", 0.0018),
  priced("openai.gpt-oss-20b-1:0", 0.004), priced("moonshotai.kimi-k2.5", 0.02), priced("zai.glm-5", 0.012), priced("mistral.devstral-2-123b", 0.01), priced("us.amazon.ergo-1-0-v1:0", 0.015),
];
const asList = (names: readonly string[]) => ({ version: 1, models: LIST.filter((entry) => names.includes(entry.model)) });
const setupOf = (answer: { body: string } | undefined) => (JSON.parse(answer!.body) as { setup?: { pattern: string | null; slots?: { strong: { modelId: string }; fast: { modelId: string } }; proposal?: { slots: { strong: { modelId: string }; fast: { modelId: string } }; was?: { strong?: { modelId: string }; fast?: { modelId: string } } }; health?: { proposals: Array<{ slot: string; state: string; instead: { modelId: string }; replacement?: { modelId: string } }>; banner?: string } } }).setup;
const stateSetupOf = (answer: { body: string } | undefined) => (JSON.parse(answer!.body) as { state: { setup?: ReturnType<typeof setupOf> } }).state.setup;
const names = (slots: { strong: { modelId: string }; fast: { modelId: string } } | undefined) => slots === undefined ? undefined : [slots.strong.modelId, slots.fast.modelId];
const sourcesDraft = (sources: "all" | string[], extra: Record<string, unknown> = {}, expectedRevision = 0) => ({ expectedRevision, rules: { ...DEFAULT_MODEL_RULES, sources }, pins: {}, ...extra });

describe("the setup's proposal follows the company's 'Use AI from' choice", () => {
  it("Rovara's AI with Claude reachable proposes Opus + Sonnet, and the open-weight models on the same list (gpt-oss, Kimi, GLM, Devstral, Ergo) are never the default Fast, however cheap", async () => {
    const t = setup();
    t.reader.answer({ version: 1, models: LIST.filter((entry) => !entry.model.startsWith("gpt-")) });
    const read = stateSetupOf(await t.routes.route(get(), t.person(FAKE_COMPANY, "member")));
    expect(names(read?.proposal?.slots)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  });

  it("a draft that changes 'Use AI from' returns a fresh proposal made from what that choice leaves on, beside the preview (additive; nothing else about the answer changes)", async () => {
    const t = setup();
    t.reader.answer({ version: 1, models: LIST });
    const member = t.person(FAKE_COMPANY, "member");
    const everything = await t.routes.route(previewAt(sourcesDraft("all")), member);
    expect(names(setupOf(everything)?.proposal?.slots)).toEqual(["claude-opus-5-5", "gpt-6.1-terra"]);
    const openai = await t.routes.route(previewAt(sourcesDraft(["openai_key"])), member);
    expect(names(setupOf(openai)?.proposal?.slots)).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
    const anthropic = await t.routes.route(previewAt(sourcesDraft(["anthropic_key"])), member);
    expect(names(setupOf(anthropic)?.proposal?.slots)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    // The old fields of the answer are still there.
    expect(policyBody(openai)).toMatchObject({ preview: { revision: 0 }, lessSafe: expect.any(Array) });
  });

  it("a slot model the draft's source turns off is marked, the proposal replaces it and says 'Was X'; the same draft with the same source leaves the slots alone", async () => {
    const t = setup();
    t.reader.answer({ version: 1, models: LIST });
    const owner = t.person(FAKE_COMPANY, "owner");
    const slots = { strong: agentModelIdentity("claude-opus-5-5"), fast: agentModelIdentity("claude-sonnet-5-5") };
    expect(policyBody(await t.routes.route(savePolicy(sourcesDraft("all", { setup: { pattern: "balanced", slots } })), owner)).ok).toBe(true);
    const same = setupOf(await t.routes.route(previewAt(sourcesDraft("all", {}, 1)), owner));
    expect(same?.health?.proposals).toEqual([]);
    expect(same?.proposal?.was).toBeUndefined();
    const off = setupOf(await t.routes.route(previewAt(sourcesDraft(["openai_key"], {}, 1)), owner));
    expect(off?.slots && names(off.slots)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(off?.health?.proposals.map((entry) => [entry.slot, entry.state, entry.instead.modelId, entry.replacement?.modelId])).toEqual([["strong", "source_off", "claude-opus-5-5", "gpt-6.2-sol"], ["fast", "source_off", "claude-sonnet-5-5", "gpt-6.1-terra"]]);
    expect(names(off?.proposal?.slots)).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
    expect(off?.proposal?.was).toEqual({ strong: agentModelIdentity("claude-opus-5-5"), fast: agentModelIdentity("claude-sonnet-5-5") });
    expect(off?.health?.banner).toContain("is turned off by your Use AI from choice");
  });

  it("the saved record's own read draws the same proposal: it is made from the rules as saved", async () => {
    const t = setup();
    t.reader.answer({ version: 1, models: LIST });
    const owner = t.person(FAKE_COMPANY, "owner");
    const slots = { strong: agentModelIdentity("gpt-6.2-sol"), fast: agentModelIdentity("gpt-6.1-terra") };
    expect(policyBody(await t.routes.route(savePolicy(sourcesDraft(["openai_key"], { setup: { pattern: "balanced", slots } })), owner)).ok).toBe(true);
    const read = stateSetupOf(await t.routes.route(get(), owner));
    expect(names(read?.proposal?.slots)).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
    expect(read?.health?.proposals).toEqual([]);
  });
});
