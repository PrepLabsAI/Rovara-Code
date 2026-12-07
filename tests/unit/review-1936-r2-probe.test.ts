// Review probe for the per-task model change and the removal of the owner-accept gate: who may change a task's model (the task's owner or an admin), the company's makers rule and offered list on every job
// (the plan check and the reviews included), what the audit row says (from and to, nothing else), old saved pins that carry an accept, an old pick record of the removed reason, and the person-name lookup per company.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, WorkflowSnapshotSchema, createWorkflowSnapshot, modelCompany, agentModelIdentity, pickLine, type ModelPick, type ModelRules, type OrgId, type Principal } from "@agentx/contracts";
import { MODEL_CHANGE_NOT_YOURS, MODEL_CHANGE_SECURITY_SHARES_REVIEW, setTaskModelChange } from "../../packages/broker/src/core/task-flow/model-change.js";
import { picksOfTask } from "../../packages/broker/src/core/task-flow/model-picks.js";
import { developerCharge, operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { TASK_CHANGE_MAKER_NOT_ALLOWED, TASK_CHANGE_NOT_OFFERED } from "../../packages/broker/src/core/model-selection/service.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { STORED_TASK_CHANGE_UNCHECKED, dispatcherStoredAgentModelChoice, storedAgentModelChoice } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { policyWrite, readModelSelectionPolicy } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { PERSON_UNNAMED, personNameFor, usePersonNames } from "../../packages/broker/src/core/model-selection/person-names.js";
import { nextCallReaderOver } from "../../packages/broker/src/core-host/next-call-bound.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { COMPANY, plain } from "../support/second-review-world.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const NOW = "2026-12-06T10:00:00.000Z";
const taskId = "6b2f2c3b-4a59-4687-8695-a4b3c2d1e0f2";
const workspaceId = "1f1d2c3b-4a59-4687-8695-a4b3c2d1e0fa";

async function seeded(): Promise<Harness> {
  const h = createHarness({ companyId: COMPANY, audit: "recording" });
  await h.registerProject();
  const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "IMPLEMENT", state: "WAITING" });
  await h.store.put({ item: {
    ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: COMPANY, developerId: "task-owner", provider: "local-owner", developerName: "Task owner", client: "test", project: "payments", title: "Fix the route",
    workspaceId, ownerKey: "task-owner", conversationId: randomUUID(), startingRevision: 1, charge: plain(developerCharge({ companyId: COMPANY, developerId: "task-owner" })), shared: false, createdAt: NOW, updatedAt: NOW, workflow: plain(workflow),
  } });
  await h.store.put({ item: { ...workspaceKey(COMPANY, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: COMPANY, orgId: COMPANY, ownerKey: "task-owner", projectName: "payments", projectRevision: 1, status: "READY", activeOperationId: null, fence: 0,
    workspaceProject: "payments", workspaceCreatedAt: NOW, createdAt: NOW, updatedAt: NOW } });
  await h.store.put({ item: { pk: workspaceKey(COMPANY, workspaceId).pk, sk: "DEVELOPER_TASK", entityType: "DEVELOPER_TASK_POINTER", taskId, companyId: COMPANY } });
  // The company's owner rule: only the task's own person acts as its owner. Anyone of the company may read it.
  h.deps.access.ownerActing = async (principal, task) => (principal.personId === task.developerId ? { actorId: task.ownerKey } : undefined);
  h.deps.access.canAct = async (principal) => principal.companyId === COMPANY;
  return h;
}

const person = (personId: string, displayName: string): Principal => ({ ...testOwnerPrincipal({ companyId: COMPANY, personId, displayName }), roles: [] });
const body = { mode: "one_job", job: "code_review", model: { provider: "anthropic", modelId: "claude-opus-5-5" } };

describe("who may change a task's model (owner decision: the task's owner or an admin, for any job)", () => {
  it("the task's own owner, who is no admin, may change any job, the plan check and the reviews included", async () => {
    const h = await seeded();
    const owner = { principal: person("task-owner", "Tara Owner"), companyRole: "member" } as never;
    for (const job of ["plan", "plan_check", "build", "code_review"] as const) {
      const task = await setTaskModelChange(h.deps, owner, taskId, { ...body, job });
      expect(task.modelChange).toMatchObject({ job, by: "Tara Owner" });
    }
    // The security review runs on the code review's model (round 5): a choice for it is refused, never accepted and ignored.
    await expect(setTaskModelChange(h.deps, owner, taskId, { ...body, job: "security_review" })).rejects.toThrow(MODEL_CHANGE_SECURITY_SHARES_REVIEW);
  });
  it("a company admin who is not the task's owner may; a project's admin may; a plain member who can read the task may not, and nothing is written or audited", async () => {
    const h = await seeded();
    expect((await setTaskModelChange(h.deps, { principal: person("an-admin", "Ada Admin"), companyRole: "admin" } as never, taskId, body)).modelChange).toMatchObject({ by: "Ada Admin" });
    h.deps.access.projectAdministers = async (principal) => principal.personId === "proj-admin";
    expect((await setTaskModelChange(h.deps, { principal: person("proj-admin", "Pat Project"), companyRole: "member" } as never, taskId, { ...body, job: "plan_check" })).modelChange).toMatchObject({ job: "plan_check", by: "Pat Project" });
    const audited = h.audit.length;
    const stored = (await readTask(h.deps, taskId))!.modelChange;
    await expect(setTaskModelChange(h.deps, { principal: person("a-member", "Mo Member"), companyRole: "member" } as never, taskId, { ...body, job: "code_review" })).rejects.toThrow(MODEL_CHANGE_NOT_YOURS);
    expect((await readTask(h.deps, taskId))!.modelChange).toEqual(stored);
    expect(h.audit.length).toBe(audited);
  });
  it("the audit row says from and to and the actor's id only: no display name, no route, nothing the body did not name; a long model id is cut", async () => {
    const h = await seeded();
    const owner = { principal: person("task-owner", "Tara Owner"), companyRole: "member" } as never;
    await setTaskModelChange(h.deps, owner, taskId, body);
    const first = h.audit.at(-1)!;
    expect(first).toMatchObject({ action: "task.model_changed", subject: { type: "task", id: taskId } });
    expect(first.details).toEqual({ mode: "one_job", job: "code_review", model: "anthropic/claude-opus-5-5", from: "company settings" });
    expect(JSON.stringify(first)).not.toMatch(/Tara Owner|route|alias|catalog|token|secret|key/iu);
    const long = "m".repeat(200);
    await setTaskModelChange(h.deps, owner, taskId, { mode: "one_job", job: "plan_check", model: { provider: "anthropic", modelId: long } });
    const second = h.audit.at(-1)!.details as Record<string, string>;
    expect(Object.keys(second).sort()).toEqual(["from", "job", "mode", "model"]);
    expect(second["from"]).toBe("code_review: anthropic/claude-opus-5-5");
    expect(second["model"]!.length).toBe(200);
    await setTaskModelChange(h.deps, owner, taskId, { clear: true });
    const cleared = h.audit.at(-1)!.details as Record<string, string>;
    expect(cleared["cleared"]).toBe(true);
    expect(cleared["from"]!.length).toBe(200);
    expect(cleared["from"]!.startsWith("plan_check: anthropic/mmm")).toBe(true);
  });
});

describe("a per-task change on the hosted (gateway) path never goes past the company's rules, for any job", () => {
  const ORG = "org_probe19360000000000" as OrgId;
  const GLM = agentModelIdentity("zai.glm-5");
  const OPUS = agentModelIdentity("claude-opus-5-5");
  const STAGE_OF = { plan: "plan", plan_check: "plan_check", build: "build", code_review: "code_review", security_review: "security_review" } as const;
  const change = (job: keyof typeof STAGE_OF, model: { provider: string; modelId: string }) => ({ mode: "one_job" as const, job, model: { provider: model.provider, modelId: model.modelId }, by: "Sam", at: "2026-12-07T11:00:00.000Z" });

  async function world(rules: ModelRules = { ...DEFAULT_MODEL_RULES, makersAllowed: ["anthropic"] }) {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG, ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "zai.glm-5"]);
    const clock = Date.parse("2026-12-07T12:00:00.000Z");
    const owner = testOwnerPrincipal({ companyId: ORG });
    const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner, now: () => new Date(clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => clock });
    // The company allows only Anthropic and has pinned its code review to Sonnet.
    await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules, pins: { code_review: { model: agentModelIdentity("claude-sonnet-5-5"), source: "rovara", by: "person-priya", at: "2026-12-06T00:00:00.000Z" } }, by: "person-priya", at: "2026-12-06T00:00:00.000Z" }));
    await choice.stepModels.choose({ stage: "build" });
    return { store, choice, clock, dispatcher: storedAgentModelChoice({ store, companyId: ORG, now: () => clock }) };
  }

  it("the offered non-Anthropic model is of another maker (the probe is real)", () => {
    expect(modelCompany(GLM)).not.toBe("anthropic");
    expect(modelCompany(OPUS)).toBe("anthropic");
  });

  it("a model of a maker the company does not allow is refused on every job, on the broker (with the maker words) and the dispatcher, and never falls back to the pin", async () => {
    const w = await world();
    for (const choose of [w.choice.stepModels.choose, w.dispatcher.choose]) {
      for (const job of Object.keys(STAGE_OF) as Array<keyof typeof STAGE_OF>) {
        const refused = await choose({ stage: STAGE_OF[job], change: change(job, GLM) });
        expect(refused, job).toMatchObject({ ok: false });
        expect(refused, job).toEqual({ ok: false, code: "maker_not_allowed", words: TASK_CHANGE_MAKER_NOT_ALLOWED });
        const allowed = await choose({ stage: STAGE_OF[job], change: change(job, OPUS) });
        expect(allowed, job).toMatchObject({ ok: true, step: { model: { modelId: "claude-opus-5-5" }, pick: { rule: "CHANGED_FOR_TASK", who: { by: "Sam" } } } });
      }
    }
  });

  it("the dispatcher says the maker words for a maker refusal, and never drops the person's change once the broker's validation is over 60 seconds old: the step stops with plain words and runs on no other model", async () => {
    const w = await world();
    expect(await w.dispatcher.choose({ stage: "build", change: change("build", GLM) })).toEqual({ ok: false, code: "maker_not_allowed", words: TASK_CHANGE_MAKER_NOT_ALLOWED });
    const later = dispatcherStoredAgentModelChoice({ store: w.store, companyId: ORG, now: () => w.clock + 61_000, defaultRoute: async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages", catalog: "claude-sonnet-5-5" }), log: () => undefined });
    for (const model of [OPUS, GLM]) {
      expect(await later.choose({ stage: "build", change: change("build", model) })).toEqual({ ok: false, code: "MODEL_STALE", words: STORED_TASK_CHANGE_UNCHECKED, retry: true });
    }
    // A change for another job does not stop this step; a step with no change still runs on the install default after the 60 seconds, as it did.
    expect(await later.choose({ stage: "build", change: change("code_review", OPUS) })).toMatchObject({ ok: true, step: { model: { modelId: "claude-sonnet-5-5" }, reason: "INSTALL_MODEL" } });
    expect(await later.choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: { modelId: "claude-sonnet-5-5" }, reason: "INSTALL_MODEL" } });
  });

  it("a model the company's sources do not offer is said so in plain words, on the broker and on the dispatcher, on every job", async () => {
    const w = await world({ ...DEFAULT_MODEL_RULES });
    for (const choose of [w.choice.stepModels.choose, w.dispatcher.choose]) {
      for (const job of Object.keys(STAGE_OF) as Array<keyof typeof STAGE_OF>) {
        expect(await choose({ stage: STAGE_OF[job], change: change(job, { provider: "anthropic", modelId: "claude-not-offered-9" }) }), job).toEqual({ ok: false, code: "model_not_offered", words: TASK_CHANGE_NOT_OFFERED });
      }
    }
  });

  it("with every maker allowed, the same offered model runs; a model not on the company's list is refused on a checking job, never swapped", async () => {
    const w = await world({ ...DEFAULT_MODEL_RULES });
    expect(await w.choice.stepModels.choose({ stage: "security_review", change: change("security_review", GLM) })).toMatchObject({ ok: true, step: { model: GLM, pick: { rule: "CHANGED_FOR_TASK" } } });
    for (const choose of [w.choice.stepModels.choose, w.dispatcher.choose]) {
      for (const job of ["plan_check", "code_review", "security_review"] as const) {
        expect(await choose({ stage: STAGE_OF[job], change: change(job, { provider: "anthropic", modelId: "claude-not-offered-9" }) }), job).toMatchObject({ ok: false });
      }
    }
  });
});

describe("old records still read after the accept gate is gone", () => {
  const ORG = "org_probe19361000000000" as OrgId;
  it("a saved pin that carries an owner's accept (any words version) is read and runs as the pin, in the pin's own words", async () => {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG, ["claude-sonnet-5-5", "claude-haiku-5-5"]);
    const clock = Date.parse("2026-12-07T12:00:00.000Z");
    const owner = testOwnerPrincipal({ companyId: ORG });
    const haiku = agentModelIdentity("claude-haiku-5-5");
    await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: DEFAULT_MODEL_RULES, by: "person-priya", at: "2026-12-06T00:00:00.000Z", pins: {
      code_review: { model: haiku, source: "rovara", by: "person-priya", at: "2026-12-03T09:00:00.000Z", accept: { by: "person-owner", at: "2026-12-04T09:00:00.000Z", wordsVersion: 1 } },
      plan_check: { model: haiku, source: "rovara", by: "person-priya", at: "2026-12-03T09:00:00.000Z", accept: { by: "person-owner", at: "2026-12-04T09:00:00.000Z", wordsVersion: 7 } },
    } }));
    const policy = await readModelSelectionPolicy(store, ORG);
    expect(policy.pins.code_review?.accept).toEqual({ by: "person-owner", at: "2026-12-04T09:00:00.000Z", wordsVersion: 1 });
    expect(policy.pins.plan_check?.model).toEqual(haiku);
    const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner, now: () => new Date(clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => clock });
    for (const stage of ["code_review", "plan_check"] as const) {
      const step = await choice.stepModels.choose({ stage });
      expect(step, stage).toMatchObject({ ok: true, step: { model: haiku, pick: { rule: "PINNED", who: { by: "person-priya", at: "2026-12-03T09:00:00.000Z" } } } });
      expect(step.ok && pickLine(step.step.pick!)).not.toMatch(/bar|accept|person-owner/u);
    }
  });

  it("an operation's pick recorded with the removed reason reads as no pick; the task's other picks still show", async () => {
    const h = await seeded();
    const good: ModelPick = { job: "build", model: { provider: "anthropic", modelId: "claude-opus-5-5" }, source: "rovara", rule: "CHANGED_FOR_TASK", by: "task_override", who: { by: "Sam", at: NOW }, ruleVersion: 1 };
    const old = { job: "code_review", model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, source: "rovara", rule: "BELOW_BAR_ACCEPTED", by: "pin", who: { by: "person-owner", at: NOW }, ruleVersion: 1 };
    let n = 0;
    for (const [mode, pick] of [["REVIEW", old], ["IMPLEMENT", good]] as const) {
      n += 1;
      const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      await h.store.put({ item: { ...operationKey(COMPANY, workspaceId, id), entityType: "OPERATION", companyId: COMPANY, eventSequence: 0, id, workspaceId, requestId: "r", payloadHash: "h", status: "ACCEPTED", fence: n,
        createdAt: new Date(Date.UTC(2026, 11, 6, 10, 0, n)).toISOString(), updatedAt: NOW, dispatch: { kind: "task", payload: {} }, workflowMode: mode,
        modelChoice: { stage: mode === "REVIEW" ? "code_review" : "build", model: pick.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "x", pick } } as never });
    }
    expect(await picksOfTask(h.deps, (await readTask(h.deps, taskId))!)).toEqual([good]);
  });
});

describe("the name a company shows for a person", () => {
  const A = "org_probenamesa00000000", B = "org_probenamesb00000000";
  afterEach(() => { usePersonNames(A, undefined); usePersonNames(B, undefined); });

  it("each company asks only its own lookup: another company's lookup is never asked, and a company with none keeps the record's id", async () => {
    const askedA: string[] = [];
    usePersonNames(A, async (id) => { askedA.push(id); return id === "p1" ? "Priya Rao" : undefined; });
    expect(await personNameFor(A, "p1")).toBe("Priya Rao");
    expect(await personNameFor(B, "p1")).toBe("p1");
    expect(askedA).toEqual(["p1"]);
    usePersonNames(B, async () => "Bob of B");
    expect(await personNameFor(B, "p1")).toBe("Bob of B");
    expect(await personNameFor(A, "p1")).toBe("Priya Rao");
    expect(askedA).toEqual(["p1", "p1"]);
  });

  it("a lookup that fails, finds nobody or an empty name says 'a company owner', never the id; a name is one line of at most 80 characters", async () => {
    usePersonNames(A, async (id) => {
      if (id === "boom") throw new Error("table person-secret-id unreachable");
      if (id === "blank") return " \n\t ";
      if (id === "long") return `Line one\nline two ${"x".repeat(200)}`;
      return undefined;
    });
    for (const id of ["boom", "blank", "nobody"]) expect(await personNameFor(A, id)).toBe(PERSON_UNNAMED);
    const long = await personNameFor(A, "long");
    expect(long).not.toMatch(/\n/u);
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.startsWith("Line one line two x")).toBe(true);
  });
});

describe("a change is refused when it is made, and its audit row says what it really replaced", () => {
  const owner = { principal: person("task-owner", "Tara Owner"), companyRole: "member" } as never;

  it("a model of a maker the company does not allow, or one the company's sources do not offer, is refused at the time of the change: nothing is written or audited", async () => {
    const h = await seeded();
    for (const [code, words] of [["maker_not_allowed", TASK_CHANGE_MAKER_NOT_ALLOWED], ["model_not_offered", TASK_CHANGE_NOT_OFFERED]] as const) {
      h.deps.stepModels = { choose: async (request) => (request.change?.model.modelId === "claude-opus-5-5" ? { ok: false, code, words } : { ok: false, code: "MODEL_STALE", words: "could not be checked" }) };
      const audited = h.audit.length;
      await expect(setTaskModelChange(h.deps, owner, taskId, body)).rejects.toThrow(words);
      expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
      expect(h.audit.length).toBe(audited);
    }
    // A step that could not be checked just now (any other refusal) is not a refusal of the change; the step says so when it runs.
    expect((await setTaskModelChange(h.deps, owner, taskId, { ...body, model: { provider: "anthropic", modelId: "claude-haiku-5-5" } })).modelChange).toMatchObject({ job: "code_review" });
  });

  it("the check is made for the job the change names, with the change", async () => {
    const h = await seeded();
    const asked: unknown[] = [];
    h.deps.stepModels = { choose: async (request) => { asked.push([request.stage, request.change?.model.modelId]); return { ok: false, code: "MODEL_STALE", words: "x" }; } };
    await setTaskModelChange(h.deps, owner, taskId, { ...body, job: "plan" });
    await setTaskModelChange(h.deps, owner, taskId, { ...body, job: "code_review" });
    expect(asked).toEqual([["plan", "claude-opus-5-5"], ["code_review", "claude-opus-5-5"]]);
  });

  it("two changes at the same moment: each audit row says what its change replaced, and the second never says 'company settings' for a task the first had already changed", async () => {
    const h = await seeded();
    const other = { principal: person("an-admin", "Ada Admin"), companyRole: "admin" } as never;
    await Promise.all([
      setTaskModelChange(h.deps, owner, taskId, body),
      setTaskModelChange(h.deps, other, taskId, { ...body, job: "build", model: { provider: "anthropic", modelId: "claude-haiku-5-5" } }),
    ]);
    const froms = h.audit.filter((entry) => entry.action === "task.model_changed").map((entry) => (entry.details as { from: string }).from);
    const last = (await readTask(h.deps, taskId))!.modelChange!;
    // The change that landed second was written against what the first had left (the audit sink here records what is staged, so the first try of the second change shows as well).
    const first = last.job === "build" ? "code_review: anthropic/claude-opus-5-5" : "build: anthropic/claude-haiku-5-5";
    expect(froms.at(-1)).toBe(first);
    expect(froms).toContain("company settings");
  });
});

describe("the next call is counted on the model a person's change names", () => {
  const ORG = "org_probe19362000000000" as OrgId;
  const OPUS = agentModelIdentity("claude-opus-5-5");
  const change = (job: "build", model: { provider: string; modelId: string }) => ({ mode: "one_job" as const, job, model, by: "Sam", at: "2026-12-07T11:00:00.000Z" });
  const quote = (scale: number) => ({ model: { provider: "bedrock", modelId: "served" }, source: { kind: "company_key" as const, id: "k", name: "Company AI", provider: "bedrock", connectionRevision: "1" },
    ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-07T11:59:00.000Z" }, expiresAt: "2026-12-07T12:05:00.000Z",
    rates: { input: 3_000_000 * scale, output: 15_000_000 * scale, cacheRead: 300_000 * scale, cacheWrite: 3_750_000 * scale } });

  it("a dearer model for one job raises the bound before the call, and the bound without a change is not touched by one that was asked for", async () => {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG, ["claude-sonnet-5-5", "claude-opus-5-5"]);
    const clock = Date.parse("2026-12-07T12:00:00.000Z");
    const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG }), now: () => new Date(clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => clock });
    await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: DEFAULT_MODEL_RULES, pins: {}, by: "person-priya", at: "2026-12-06T00:00:00.000Z" }));
    await choice.stepModels.choose({ stage: "build" });
    const rateQuote = async (_company: string, alias: string) => quote(alias === "claude-opus-5-5" ? 5 : 1);
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote, defaultRoute: async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages", catalog: "claude-sonnet-5-5" }) })!;
    const plain = (await bound(ORG, "web"))!;
    const dearer = (await bound(ORG, "web", change("build", OPUS)))!;
    expect(plain).toBe(210_000);
    expect(dearer).toBeGreaterThan(plain * 4);
    expect(await bound(ORG, "web")).toBe(plain);
  });
});
