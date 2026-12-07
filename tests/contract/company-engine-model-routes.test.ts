// Guided onboarding PR 14 (DEC 254n item 1): GET/PUT /v1/dev/company/engine-model through the real developer dispatcher, the real membership reader and the SDK double.
// DEPRECATED route (model system slice 3): it is an adapter over the company record, and these tests hold that the answers are the ones the prod web and the CLI always read, with no engine-model row of its own.
// Two companies throughout: the company is always the caller's live membership; the list is the gateway's for THAT company; refusals are fixed words with no echo.
import { eventsOf } from "../support/staged-events.js";
import { describe, expect, it, vi } from "vitest";
import { CompanyEngineModelViewSchema, legacyEngineModelKey, orgSettingsKey, type OrgId } from "@agentx/contracts";
import { companyRouteHarness, PERSON, TIME } from "../support/company-route-harness.js";
import { companyMembershipFromDynamo, membershipKey } from "../../packages/broker/src/aws/company-check.js";
import {
  ENGINE_MODEL_ADMIN_ONLY, ENGINE_MODEL_BODY_INVALID, ENGINE_MODEL_LIST_UNAVAILABLE, ENGINE_MODEL_NOT_OFFERED_TO_COMPANY, ENGINE_MODEL_SETTING_UNAVAILABLE,
} from "../../packages/broker/src/aws/company-engine-model-routes.js";
import { readCompanyEngineModel } from "../../packages/broker/src/core-host/company-engine-model.js";
import { readModelSelectionPolicy } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { offeredAnswer } from "../support/offered-models-fake.js";
import { COMPANY_A_ID as A, COMPANY_B_ID as B } from "../../packages/testing/src/isolation/two-company.js";

const PERSON_B = "e".repeat(64);
const PATH = "/v1/dev/company/engine-model";
type Answer = Record<string, unknown> & { error: { code: string; message: string } };

function world(options: { lists?: Record<string, string[] | "fail" | "malformed">; install?: string | undefined; wired?: boolean; retired?: Array<{ model: string; on: string; replacement?: string }> } = {}) {
  const h = companyRouteHarness();
  const lists: Record<string, string[] | "fail" | "malformed"> = options.lists ?? { [A]: ["claude-sonnet-5-5", "zai.glm-5", "qwen.qwen3-coder-480b-a35b-v1:0"], [B]: ["claude-haiku-5-5", "claude-sonnet-5-5"] };
  const offered = vi.fn(async (companyId: OrgId) => {
    const list = lists[companyId];
    if (list === undefined || list === "fail") throw new Error("https://gateway.internal/v1/service refused");
    if (list === "malformed") return { version: 1, models: [] };
    return offeredAnswer(list, options.retired === undefined ? {} : { retired: options.retired });
  });
  const logs: Array<Record<string, unknown>> = [];
  h.deps.companies = companyMembershipFromDynamo(h.db, "SignIn");
  if (options.wired !== false) h.deps.developer.companyEngineModel = { offered, installModel: () => ("install" in options ? options.install : "claude-sonnet-5-5"), log: (entry) => logs.push(entry) };
  const as = (personId: string, companyId: string, role: "owner" | "admin" | "member" = "owner", extra: Record<string, unknown> = {}) => {
    h.db.set({ ...membershipKey(personId), entityType: "COMPANY_MEMBERSHIP", personId, companyId, role, joinedAt: TIME, ...extra });
    h.db.set({ pk: `SESSION#session-${personId}`, sk: "META", developerId: personId, amr: "slack", startedAt: TIME, endsAt: Date.parse(TIME) / 1000 + 86_400 });
    h.db.set({ pk: `DEVELOPER#${personId}`, sk: "META", displayName: personId === PERSON ? "Ada Owner" : "Bea Admin" });
    h.claims.sub = personId; h.claims.sid = `session-${personId}`;
  };
  as(PERSON, A);
  const call = async (method: string, body?: unknown, path = PATH) => {
    const answer = await h.read(path, { method, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Answer, raw: answer.body };
  };
  /** The audit events of the model setting (an outbox row each, in the setting's own transaction). */
  const audits = () => eventsOf(h.db).filter((event) => event.action === "model.policy.changed");
  const settingOf = (companyId: string) => readCompanyEngineModel({ get: async (key) => h.db.get(key.pk, key.sk) }, companyId);
  return { h, as, call, offered, logs, audits, settingOf };
}

const fullViewOf = (body: Answer) => { const { requestId: _r, ...rest } = body; void _r; return CompanyEngineModelViewSchema.parse(rest); };
/** The view without its `displayNames` (the names are held by their own tests below, so each exact-shape check still says what the ids are). */
const viewOf = (body: Answer) => { const { displayNames: _names, ...rest } = fullViewOf(body); void _names; return rest; };

describe("GET /v1/dev/company/engine-model", () => {
  it("names every id of the view in displayNames (the id stays the key): the model, the install default it replaced, every offered model and the preselect", async () => {
    const w = world({ lists: { [A]: ["zai.glm-5", "claude-haiku-5-5", "qwen.qwen3-coder-480b-a35b-v1:0"] } });
    const view = fullViewOf((await w.call("GET")).body);
    expect(view.displayNames).toEqual({ "zai.glm-5": "GLM 5", "claude-haiku-5-5": "Claude Haiku 5.5", "qwen.qwen3-coder-480b-a35b-v1:0": "Qwen3 Coder 480B", "claude-sonnet-5-5": "Claude Sonnet 5.5" });
    for (const id of [view.model, view.defaultNotOffered, view.preselect, ...view.offered]) expect(view.displayNames![id!], String(id)).toBeTruthy();
  });


  it("a company that chose none, whose sources do not offer the install default, runs on the best offered (the gateway's first) and the view says what it replaced; nothing is saved", async () => {
    const w = world({ lists: { [A]: ["zai.glm-5", "claude-haiku-5-5"] } });
    expect(viewOf((await w.call("GET")).body)).toEqual({ model: "zai.glm-5", source: "install", defaultNotOffered: "claude-sonnet-5-5", offered: ["zai.glm-5", "claude-haiku-5-5"], preselect: "zai.glm-5" });
    expect(await w.settingOf(A)).toBeUndefined();
    expect(w.audits()).toEqual([]);
    // The default offered: the view is exactly what it was (no new member).
    const same = world({ lists: { [A]: ["zai.glm-5", "claude-sonnet-5-5"] } });
    expect(viewOf((await same.call("GET")).body)).toEqual({ model: "claude-sonnet-5-5", source: "install", offered: ["zai.glm-5", "claude-sonnet-5-5"], preselect: "claude-sonnet-5-5" });
    expect(Object.hasOwn((await same.call("GET")).body, "defaultNotOffered")).toBe(false);
    const none = world({ install: undefined, lists: { [A]: ["zai.glm-5"] } });
    expect(viewOf((await none.call("GET")).body)).toEqual({ model: null, source: "install", offered: ["zai.glm-5"], preselect: "zai.glm-5" });
  });

  it("a company whose saved model its maker has retired (and the gateway no longer offers) is told what happened and which model to switch to; any other unoffered model, and an offered one, carry no note", async () => {
    // The shutdown days and replacements are the gateway's data (the provider's own list, or an operator's entry from the vendor's page), not a table in Code.
    const w = world({ lists: { [A]: ["gpt-6.2-sol", "gpt-6.1-terra"] }, retired: [{ model: "gpt-5", on: "2026-12-11", replacement: "gpt-6.2-sol" }] });
    const save = (model: string) => w.h.db.set({ ...legacyEngineModelKey(A), entityType: "COMPANY_ENGINE_MODEL", orgId: A, version: 1, model, updatedAt: TIME, updatedBy: PERSON });
    save("gpt-5");
    const retired = viewOf((await w.call("GET")).body);
    expect(retired).toMatchObject({ model: "gpt-5", source: "company", offered: ["gpt-6.2-sol", "gpt-6.1-terra"], preselect: "gpt-6.2-sol" });
    expect(retired.modelNote).toMatch(/^gpt-5 (was|will be) shut down by its maker on 11 December 2026\. Switch to gpt-6\.2-sol in Company settings, AI and spending\.$/u);
    save("zai.glm-5");
    expect(viewOf((await w.call("GET")).body).modelNote).toBeUndefined();
    save("gpt-6.2-sol");
    expect(viewOf((await w.call("GET")).body).modelNote).toBeUndefined();
  });

  it("any member reads; a list that cannot be read, or is not the contract, is a fixed 503 (never a guess)", async () => {
    const w = world({ lists: { [A]: "fail" } });
    w.as(PERSON, A, "member");
    const failed = await w.call("GET");
    expect(failed.status).toBe(503);
    expect(failed.body.error.message).toBe(ENGINE_MODEL_LIST_UNAVAILABLE);
    expect(failed.raw).not.toMatch(/gateway\.internal|refused/u);
    const malformed = world({ lists: { [A]: "malformed" } });
    expect((await malformed.call("GET")).body.error.message).toBe(ENGINE_MODEL_LIST_UNAVAILABLE);
  });

  it("an unreadable setting row (not exactly this company's) is a fixed 503", async () => {
    const w = world();
    w.h.db.set({ ...legacyEngineModelKey(A), entityType: "COMPANY_ENGINE_MODEL", orgId: B, version: 1, model: "zai.glm-5", updatedAt: TIME, updatedBy: PERSON });
    const read = await w.call("GET");
    expect(read.status).toBe(503);
    expect(read.body.error.message).toBe(ENGINE_MODEL_SETTING_UNAVAILABLE);
  });

  it("is unknown where the model gateway is not wired, and needs a live, unrevoked membership", async () => {
    expect((await world({ wired: false }).call("GET")).status).toBe(404);
    const w = world();
    w.as(PERSON, A, "owner", { revokedAt: TIME });
    expect((await w.call("GET")).status).toBe(401);
    expect(w.offered).not.toHaveBeenCalled();
  });

  it("refuses other methods", async () => {
    const w = world();
    for (const method of ["POST", "DELETE"]) expect((await w.call(method, {})).status).toBe(404);
  });
});

describe("PUT /v1/dev/company/engine-model", () => {

  it("an admin may set it; a member may not (fixed 403, nothing read from the gateway or written)", async () => {
    const admin = world();
    admin.as(PERSON, A, "admin");
    expect((await admin.call("PUT", { model: "zai.glm-5" })).status).toBe(200);
    const member = world();
    member.as(PERSON, A, "member");
    const refused = await member.call("PUT", { model: "zai.glm-5" });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe(ENGINE_MODEL_ADMIN_ONLY);
    expect(member.offered).not.toHaveBeenCalled();
    expect(await member.settingOf(A)).toBeUndefined();
    expect(member.audits()).toEqual([]);
  });

  it("a model the gateway does not offer THIS company is refused (fixed words, no echo), even when another company is offered it; nothing is written", async () => {
    const w = world();
    const refused = await w.call("PUT", { model: "claude-haiku-5-5" });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe(ENGINE_MODEL_NOT_OFFERED_TO_COMPANY);
    expect(refused.raw).not.toContain("haiku");
    expect(w.offered.mock.calls).toEqual([[A]]);
    expect(await w.settingOf(A)).toBeUndefined();
    expect(w.audits()).toEqual([]);
  });

  it.each([
    ["no body", undefined],
    ["not JSON", "{not json"],
  ])("refuses %s in fixed words, without echoing it, before the gateway is asked", async (_label, body) => {
    const w = world();
    const refused = await w.call("PUT", body);
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe(ENGINE_MODEL_BODY_INVALID);
    expect(refused.raw).not.toMatch(/script|org_bbbb|anthropic-opus/u);
    expect(w.offered).not.toHaveBeenCalled();
    expect(await w.settingOf(B)).toBeUndefined();
  });

});

describe("two companies", () => {
  it("A sets X; B's read still shows the install default with B's own list; A's read never shows B's; A's admin cannot reach B's setting", async () => {
    const w = world();
    expect((await w.call("PUT", { model: "zai.glm-5" })).status).toBe(200);
    // B's admin: B's list, the install default, nothing of A's.
    w.as(PERSON_B, B, "admin");
    const b = await w.call("GET");
    expect(viewOf(b.body)).toEqual({ model: "claude-sonnet-5-5", source: "install", offered: ["claude-haiku-5-5", "claude-sonnet-5-5"], preselect: "claude-sonnet-5-5" });
    expect(b.raw).not.toContain("glm");
    // B sets its own; A's stays A's.
    expect((await w.call("PUT", { model: "claude-haiku-5-5" })).status).toBe(200);
    expect(await w.settingOf(A)).toBe("zai.glm-5");
    expect(await w.settingOf(B)).toBe("claude-haiku-5-5");
    // Back to A: A's read is A's, never B's; a body naming B is refused, and the query string names nothing.
    w.as(PERSON, A, "admin");
    const a = await w.call("GET", undefined, `${PATH}?companyId=${B}`);
    expect(viewOf(a.body)).toEqual({ model: "zai.glm-5", source: "company", offered: ["claude-sonnet-5-5", "zai.glm-5", "qwen.qwen3-coder-480b-a35b-v1:0"], preselect: "zai.glm-5" });
    expect((await w.call("PUT", { model: "claude-haiku-5-5", companyId: B })).status).toBe(400);
    expect(await w.settingOf(B)).toBe("claude-haiku-5-5");
    // A GET whose body or header names B still answers A's own view (the company is only ever the membership's).
    const sneaky = await w.h.read(PATH, { method: "GET", body: JSON.stringify({ companyId: B }), headers: { "x-company-id": B } });
    expect(viewOf(JSON.parse(sneaky.body) as Answer)).toMatchObject({ model: "zai.glm-5", source: "company" });
    expect(sneaky.body).not.toContain("haiku");
    // Every gateway read named the caller's own company.
    expect(w.offered.mock.calls.map(([company]) => company)).toEqual([A, B, B, A, A]);
    expect(w.audits().map((event) => event.company)).toEqual(expect.arrayContaining([A, B]));
    expect(w.audits().every((event) => event.action === "model.policy.changed")).toBe(true);
  });
});

describe("the company record is the one source of truth", () => {
  const recordOf = (w: ReturnType<typeof world>, company: string) => readModelSelectionPolicy({ get: async (key: { pk: string; sk: string }) => w.h.db.get(key.pk, key.sk) } as never, company);

  it("the first write folds the old ENGINE_MODEL row into pins by the person who set it, deletes the row, and records before and after in one audit event", async () => {
    const w = world();
    w.h.db.set({ ...legacyEngineModelKey(A), entityType: "COMPANY_ENGINE_MODEL", orgId: A, version: 1, model: "zai.glm-5", updatedAt: TIME, updatedBy: PERSON_B });
    // Before any write the old row still answers (nothing moves) and reads as pins by that person.
    expect(viewOf((await w.call("GET")).body)).toMatchObject({ model: "zai.glm-5", source: "company" });
    expect((await w.call("PUT", { model: "claude-sonnet-5-5" })).status).toBe(200);
    expect(w.h.db.get(legacyEngineModelKey(A).pk, legacyEngineModelKey(A).sk)).toBeUndefined();
    const record = await recordOf(w, A);
    expect(record).toMatchObject({ stored: "v2", revision: 1 });
    for (const stage of ["understand", "plan", "build", "pull_request"] as const) expect(record.pins[stage]).toMatchObject({ model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, by: PERSON });
    expect(await w.settingOf(A)).toBe("claude-sonnet-5-5");
    expect(w.audits()).toHaveLength(1);
    expect(w.audits()[0]).toMatchObject({ action: "model.policy.changed", company: A, changes: [{ key: "model", before: "zai.glm-5", after: "claude-sonnet-5-5" }] });
  });

  it("the row has the record's key and version 2; a company known to run on Rovara's AI starts on fallback, an own-key one, or one the gateway says nothing about, on never", async () => {
    // The gateway attests nothing about the company's key (no reviewer row): not known, so never (an own-key company is never moved onto Rovara's AI by a missing field).
    const w = world();
    expect((await w.call("PUT", { model: "zai.glm-5" })).status).toBe(200);
    expect(w.h.db.get(`ORG#${A}#SETTINGS`, "MODEL_SELECTION_POLICY")).toMatchObject({
      entityType: "MODEL_SELECTION_POLICY", orgId: A, version: 2, revision: 1, rules: { sources: "all", rovaraAi: "never", makersAllowed: "all", minimumTier: "small" },
    });
    const rovara = world();
    rovara.h.deps.developer.companyEngineModel!.offered = async () => ({ ...offeredAnswer(["claude-sonnet-5-5", "zai.glm-5"]), reviewerAccess: { companyId: A, companyLimitUsd: 10, models: [{ model: "zai.glm-5", provider: "bedrock" }, { model: "claude-sonnet-5-5", provider: "bedrock" }] } });
    expect((await rovara.call("PUT", { model: "zai.glm-5" })).status).toBe(200);
    expect(rovara.h.db.get(`ORG#${A}#SETTINGS`, "MODEL_SELECTION_POLICY")).toMatchObject({ rules: { sources: "all", rovaraAi: "fallback", makersAllowed: "all", minimumTier: "small" } });
    const own = world();
    own.h.deps.developer.companyEngineModel!.offered = async () => ({ ...offeredAnswer(["claude-sonnet-5-5", "zai.glm-5"]), reviewerAccess: { companyId: A, companyLimitUsd: 10, models: [{ model: "zai.glm-5", provider: "openai", ownKey: true }, { model: "claude-sonnet-5-5", provider: "anthropic", ownKey: true }] } });
    expect((await own.call("PUT", { model: "zai.glm-5" })).status).toBe(200);
    expect(own.h.db.get(`ORG#${A}#SETTINGS`, "MODEL_SELECTION_POLICY")).toMatchObject({ rules: { rovaraAi: "never" } });
  });

  it("clearing removes the pins the engine model stood for and leaves a step the company pinned on its own; setting the same model again writes nothing", async () => {
    const w = world();
    await w.call("PUT", { model: "zai.glm-5" });
    const row = w.h.db.get(`ORG#${A}#SETTINGS`, "MODEL_SELECTION_POLICY")!;
    const pins = row["pins"] as Record<string, unknown>;
    w.h.db.set({ ...row, revision: 2, pins: { ...pins, plan: { source: "rovara", by: PERSON_B, at: TIME, model: { provider: "anthropic", modelId: "claude-haiku-5-5" } } } });
    const before = w.audits().length;
    expect((await w.call("PUT", { model: "zai.glm-5" })).status).toBe(200);
    expect(w.audits()).toHaveLength(before);
    expect((await w.call("PUT", { model: null })).status).toBe(200);
    const record = await recordOf(w, A);
    expect(Object.keys(record.pins)).toEqual(["plan"]);
    expect(await w.settingOf(A)).toBeUndefined();
    expect(record.revision).toBe(3);
  });

  it("the old web's engine-model PUT never overwrites a separate pin: a person's security-review and code-review pins survive it, and a pin a person made on build is not the engine model (the view reads 'install', safe)", async () => {
    const w = world();
    const pin = (modelId: string) => ({ source: "rovara", by: PERSON_B, at: TIME, model: { provider: "anthropic", modelId } });
    const row = { ...orgSettingsKey(A, "MODEL_SELECTION_POLICY"), entityType: "MODEL_SELECTION_POLICY", orgId: A, version: 2, revision: 3, rankingVersion: "g3-v1",
      rules: { sources: "all", rovaraAi: "never", makersAllowed: "all", minimumTier: "small" }, updatedAt: TIME, updatedBy: PERSON_B,
      pins: { build: pin("claude-haiku-5-5"), security_review: pin("claude-opus-5-5"), code_review: pin("claude-fable-5-2") } };
    w.h.db.set(row);
    // The record's own pin on build is a setting of that step, not "the company's model": the old view reads the install default.
    expect(viewOf((await w.call("GET")).body)).toMatchObject({ model: "claude-sonnet-5-5", source: "install" });
    expect((await w.call("PUT", { model: "zai.glm-5" })).status).toBe(200);
    const record = await recordOf(w, A);
    expect(record).toMatchObject({ revision: 4, rules: { rovaraAi: "never" } });
    expect(record.pins.build).toMatchObject({ model: { modelId: "claude-haiku-5-5" }, by: PERSON_B });
    expect(record.pins.security_review).toMatchObject({ model: { modelId: "claude-opus-5-5" }, by: PERSON_B });
    expect(record.pins.code_review).toMatchObject({ model: { modelId: "claude-fable-5-2" }, by: PERSON_B });
    expect(record.pins.understand).toMatchObject({ model: { modelId: "zai.glm-5" }, via: "engine-model" });
    expect(record.pins.plan_check).toBeUndefined();
    // Clearing it takes back only what it stood for.
    expect((await w.call("PUT", { model: null })).status).toBe(200);
    expect(Object.keys((await recordOf(w, A)).pins).sort()).toEqual(["build", "code_review", "security_review"]);
  });

  // The deprecated engine-model PUT rewrites the whole company record (it builds the row itself, not through the record's Save). A company's saved model SETUP (a pattern and its two models) lives on that same row, so the PUT must carry it
  // across; as written (`policyRow` without `setup`) the first engine-model write erases the setup, and every step silently falls back to its own pin. Remove `.fails` when `routeCompanyEngineModel` keeps `record.setup`.
  it.fails("BUG: the old web's engine-model PUT keeps the company's saved model setup (it rewrites the row and today drops `setup`)", async () => {
    const w = world();
    const setup = { pattern: "balanced", slots: { strong: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, fast: { provider: "amazon-bedrock", modelId: "zai.glm-5" } }, stepUp: true, by: PERSON_B, at: TIME };
    w.h.db.set({ ...orgSettingsKey(A, "MODEL_SELECTION_POLICY"), entityType: "MODEL_SELECTION_POLICY", orgId: A, version: 2, revision: 3, rankingVersion: "g3-v1",
      rules: { sources: "all", rovaraAi: "never", makersAllowed: "all", minimumTier: "small" }, updatedAt: TIME, updatedBy: PERSON_B, pins: {}, setup });
    expect((await w.call("PUT", { model: "zai.glm-5" })).status).toBe(200);
    expect(w.h.db.get(`ORG#${A}#SETTINGS`, "MODEL_SELECTION_POLICY")).toMatchObject({ revision: 4, setup });
  });

  it("a row under the company's key that names another company is unreadable: a fixed 503, nothing echoed, the row untouched", async () => {
    const w = world();
    const foreign = { pk: `ORG#${A}#SETTINGS`, sk: "MODEL_SELECTION_POLICY", entityType: "MODEL_SELECTION_POLICY", orgId: B, revision: 1, agentModelValidation: { choice: {} } };
    w.h.db.set(foreign);
    const refused = await w.call("PUT", { model: "zai.glm-5" });
    expect(refused.status).toBe(503);
    expect(refused.body.error.message).toBe(ENGINE_MODEL_SETTING_UNAVAILABLE);
    expect(w.h.db.get(`ORG#${A}#SETTINGS`, "MODEL_SELECTION_POLICY")).toEqual(foreign);
  });

  it("a write that fails is a fixed 503 that echoes nothing, and nothing is half written", async () => {
    const failing = world();
    failing.h.db.injectFault({ command: "TransactWriteCommand", error: { name: "InternalServerError", message: "https://dynamodb.internal down" } });
    const failed = await failing.call("PUT", { model: "zai.glm-5" });
    expect(failed.status).toBe(503);
    expect(failed.body.error.message).toBe(ENGINE_MODEL_SETTING_UNAVAILABLE);
    expect(failed.raw).not.toContain("dynamodb.internal");
    expect(await failing.settingOf(A)).toBeUndefined();
    expect(failing.audits()).toEqual([]);
  });
});

// ---- Final review (Opus): the adapter's first write is the same migration as the Save; the old row with no updatedAt is still deleted ----
describe("the engine-model adapter's first write", () => {
  const recordOf = (w: ReturnType<typeof world>, company: string) => readModelSelectionPolicy({ get: async (key: { pk: string; sk: string }) => w.h.db.get(key.pk, key.sk) } as never, company);
  it("runs the 2.4 migration: a job it does not set that runs on the default today is pinned keptFromBefore on that model, so the pick rule cannot move it", async () => {
    const w = world();
    // A company that saved its build step on its own (the hosted version 1 shape), and nothing else.
    w.h.db.set({ ...orgSettingsKey(A, "MODEL_SELECTION_POLICY"), entityType: "MODEL_SELECTION_POLICY", orgId: A, version: 1, revision: 3, rankingVersion: "g3-v1",
      stepOverrides: { build: { model: { provider: "amazon-bedrock", modelId: "zai.glm-5" }, locked: false } }, updatedAt: TIME, updatedBy: PERSON_B });
    const saved = await readModelSelectionPolicy({ get: async (key: { pk: string; sk: string }) => w.h.db.get(key.pk, key.sk) } as never, A);
    const buildModel = saved.pins.build!.model!;
    expect((await w.call("PUT", { model: "claude-sonnet-5-5" })).status).toBe(200);
    const record = await recordOf(w, A);
    expect(record.revision).toBe(4);
    // The steps the engine model stands for that were not set on their own: the engine model, by the person.
    for (const stage of ["understand", "plan", "pull_request"] as const) expect(record.pins[stage], stage).toMatchObject({ via: "engine-model", by: PERSON });
    // The build step stays the person's own.
    expect(record.pins.build).toMatchObject({ model: buildModel, by: PERSON_B });
    // The reviews checked a build on another model and ran on the default (the install's, offered): kept from before, on that model, by the migration.
    for (const stage of ["code_review", "security_review"] as const) expect(record.pins[stage], stage).toMatchObject({ model: { modelId: "claude-sonnet-5-5" }, keptFromBefore: true, by: "migration" });
    // The plan check follows the plan step's model (a rule, not a default), exactly as the Save's migration treats it.
    expect(record.pins.plan_check).toBeUndefined();
    // A second write is not a migration: nothing more is kept.
    expect((await w.call("PUT", { model: "zai.glm-5" })).status).toBe(200);
    const again = await recordOf(w, A);
    expect(again.pins.code_review).toEqual(record.pins.code_review);
    expect(again.pins.plan_check).toBeUndefined();
  });

  it("deletes an old engine-model row that has no updatedAt (attribute_not_exists), instead of refusing every write forever", async () => {
    const w = world();
    w.h.db.set({ ...legacyEngineModelKey(A), entityType: "COMPANY_ENGINE_MODEL", orgId: A, version: 1, model: "claude-sonnet-5-5", updatedBy: PERSON });
    expect((await w.call("PUT", { model: "zai.glm-5" })).status).toBe(200);
    expect(w.h.db.get(legacyEngineModelKey(A).pk, legacyEngineModelKey(A).sk)).toBeUndefined();
    expect(await w.settingOf(A)).toBe("zai.glm-5");
    expect((await recordOf(w, A)).revision).toBe(1);
  });
});
