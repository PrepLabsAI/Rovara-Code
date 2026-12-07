// Guided onboarding PR 14 (DEC 254n item 1): the per-company engine model in the core (core-host/company-engine-model.ts) and its task-start refusal (TaskFlowDeps.startModelCheck).
// Two companies on one store throughout: A sets its own model; B's tasks still resolve the install default and B's start never reads the gateway for A.
import { describe, expect, it, vi } from "vitest";
import { ENGINE_MODEL_NOT_OFFERED, ENGINE_MODEL_UNCHECKED, legacyEngineModelKey, type OrgId } from "@agentx/contracts";
import {
  COMPANY_ENGINE_MODEL_UNREADABLE, companyEngineModelRoute, companyEngineModelStartCheck, installEngineModel, offeredEngineModelList, offeredEngineModels, readCompanyEngineModel,
  type EngineModelOfferedReader,
} from "../../packages/broker/src/core-host/company-engine-model.js";
import { storedOfferedList } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { modelSelectionPolicyKey } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { MemoryQueueService } from "../../packages/broker/src/ports/memory-queue.js";
import { TASK_FLOW_INDEXES } from "../../packages/broker/src/core/task-flow/flow.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { offeredAnswer } from "../support/offered-models-fake.js";
import { COMPANY_A_ID, COMPANY_B_ID } from "../../packages/testing/src/isolation/two-company.js";

const A = COMPANY_A_ID as OrgId;
const B = COMPANY_B_ID as OrgId;
const row = (companyId: string, model: string, extra: Record<string, unknown> = {}) => ({ ...legacyEngineModelKey(companyId), entityType: "COMPANY_ENGINE_MODEL", orgId: companyId, version: 1, model, updatedAt: "2026-11-17T00:00:00.000Z", updatedBy: "d".repeat(64), ...extra });

describe("the offered list carries the gateway's retirement data", () => {
  it("keeps the shut-down models and the still-offered models' days as read (never typed in Code), and a list with none has none", async () => {
    const list = await offeredEngineModelList(async () => offeredAnswer(["gpt-6.2-sol", "gpt-5"], { retired: [{ model: "gpt-4.1", on: "2026-12-03", replacement: "gpt-6.1-terra" }], retiring: { "gpt-5": { on: "2026-12-11", replacement: "gpt-6.2-sol" } } }), A);
    expect(list.retired).toEqual([{ model: "gpt-4.1", on: "2026-12-03", replacement: "gpt-6.1-terra" }]);
    expect(list.retiring).toEqual([{ model: "gpt-5", on: "2026-12-11", replacement: "gpt-6.2-sol" }]);
    const plain = await offeredEngineModelList(async () => offeredAnswer(["gpt-6.2-sol"]), A);
    expect(plain).not.toHaveProperty("retired"); expect(plain).not.toHaveProperty("retiring");
    await expect(offeredEngineModelList(async () => ({ version: 1, models: [{ model: "gpt-5", retiring: { on: "soon" } }] }), A)).rejects.toThrow();
  });
});

describe("the company's engine model setting", () => {

  it.each([
    ["another company's id in the row", { orgId: B }],
    ["another entity type", { entityType: "MODEL_SELECTION_POLICY" }],
    ["another version", { version: 2 }],
    ["a malformed model", { model: "has space" }],
    ["a Claude name that is not an engine name", { model: "anthropic-claude" }],
    ["a model that is not a string", { model: 7 }],
  ])("refuses a row with %s (fail closed, never the install default)", async (_label, extra) => {
    const store = new MemoryDocumentStore();
    await store.put({ item: row(A, "zai.glm-5", extra) });
    await expect(readCompanyEngineModel(store, A)).rejects.toThrow(COMPANY_ENGINE_MODEL_UNREADABLE);
  });

  it("refuses a read that fails, and a company id that is not one", async () => {
    await expect(readCompanyEngineModel({ get: async () => { throw new Error("db host down"); } }, A)).rejects.toThrow(COMPANY_ENGINE_MODEL_UNREADABLE);
    await expect(readCompanyEngineModel(new MemoryDocumentStore(), "ORG#x")).rejects.toThrow(COMPANY_ENGINE_MODEL_UNREADABLE);
  });

  it("the install default is ROVARA_CORE_AGENT_MODEL with its gateway, else none", () => {
    expect(installEngineModel({ ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example.test", ROVARA_CORE_AGENT_MODEL: "claude-sonnet-5-5" })).toBe("claude-sonnet-5-5");
    expect(installEngineModel({})).toBeUndefined();
    expect(installEngineModel({ ROVARA_CORE_AGENT_MODEL: "claude-sonnet-5-5" })).toBeUndefined();
  });
});

describe("the start check", () => {
  const reader = (lists: Record<string, string[]>) => vi.fn(async (companyId: OrgId) => {
    const list = lists[companyId];
    if (list === undefined) throw new Error("https://gateway.internal refused");
    return offeredAnswer(list);
  });

  it("a company model the gateway offers THAT company now: let through (asked for that company only)", async () => {
    const store = new MemoryDocumentStore();
    await store.put({ item: row(A, "zai.glm-5") });
    const offered = reader({ [A]: ["claude-sonnet-5-5", "zai.glm-5"], [B]: ["claude-sonnet-5-5"] });
    expect(await companyEngineModelStartCheck({ store, companyId: A, offered })()).toBeUndefined();
    expect(offered.mock.calls).toEqual([[A]]);
  });

  it.each([
    ["the read fails", (async () => { throw new Error("https://gateway.internal 500"); }) as never],
    ["the answer is not the contract", (async () => ({ version: 2, models: [] })) as never],
    ["no reader is wired", undefined],
  ])("refused (fixed words, never a guess) when %s", async (_label, offered) => {
    const store = new MemoryDocumentStore();
    await store.put({ item: row(A, "zai.glm-5") });
    const refusal = await companyEngineModelStartCheck({ store, companyId: A, offered })();
    expect(refusal).toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringContaining(ENGINE_MODEL_UNCHECKED) as string });
    expect(refusal!.message).not.toMatch(/gateway\.internal|500|glm/u);
  });

  describe("the model in use when the company chose none (its route, as the start reads it)", () => {
    const installRoute = async () => ({ alias: "zai.glm-5", api: "anthropic-messages" as const, catalog: "zai.glm-5" });
    const install = { route: installRoute } as never;
    const effective = (store: MemoryDocumentStore, offered: EngineModelOfferedReader | undefined) => companyEngineModelRoute({ store, companyId: A, install, offered });
    it("an explicit choice the sources do not offer is MODEL_NOT_ALLOWED (the company's words) and is never rewritten", async () => {
      const store = new MemoryDocumentStore();
      await store.put({ item: row(A, "zai.glm-5") });
      const offered = reader({ [A]: ["gpt-5", "gpt-5-mini"] });
      expect(await companyEngineModelStartCheck({ store, companyId: A, offered, effective: effective(store, offered) })()).toMatchObject({ code: "MODEL_NOT_ALLOWED", message: expect.stringContaining(ENGINE_MODEL_NOT_OFFERED) as string });
      expect((await effective(store, offered).route())?.alias).toBe("zai.glm-5");
      expect(await readCompanyEngineModel(store, A)).toBe("zai.glm-5");
    });
    it("a saved model its maker has retired and the gateway no longer offers is refused with the replacement named, not the generic words; the row is never rewritten", async () => {
      const store = new MemoryDocumentStore();
      await store.put({ item: row(A, "gpt-5-mini") });
      const offered = async () => offeredAnswer(["gpt-6.2-sol", "gpt-6.1-terra"], { retired: [{ model: "gpt-5-mini", on: "2026-12-11", replacement: "gpt-6.1-terra" }] });
      const refused = await companyEngineModelStartCheck({ store, companyId: A, offered, effective: effective(store, offered) })();
      expect(refused).toMatchObject({ code: "MODEL_NOT_ALLOWED", message: expect.stringContaining("Switch to gpt-6.1-terra in Company settings, AI and spending.") as string });
      expect(refused?.message).toContain("gpt-5-mini");
      expect(refused?.message).not.toContain(ENGINE_MODEL_NOT_OFFERED);
      expect(await readCompanyEngineModel(store, A)).toBe("gpt-5-mini");
    });
    it("never chosen, default not offered: the best offered model (the gateway's first) is the route and the start goes on; nothing is stored", async () => {
      const store = new MemoryDocumentStore();
      const before = store.size;
      const offered = reader({ [A]: ["gpt-5", "gpt-5-mini"] });
      const route = effective(store, offered);
      expect((await route.route())?.alias).toBe("gpt-5");
      expect(await companyEngineModelStartCheck({ store, companyId: A, offered, effective: route })()).toBeUndefined();
      expect(store.size).toBe(before);
      expect(await readCompanyEngineModel(store, A)).toBeUndefined();
    });
    it("never chosen, default offered: the install's route, unchanged", async () => {
      const store = new MemoryDocumentStore();
      const offered = reader({ [A]: ["gpt-5", "zai.glm-5"] });
      expect((await effective(store, offered).route())?.alias).toBe("zai.glm-5");
      expect(await companyEngineModelStartCheck({ store, companyId: A, offered, effective: effective(store, offered) })()).toBeUndefined();
    });
    it("the list is remembered for a minute (a step asks for its route on every dispatch) and read again after", async () => {
      const store = new MemoryDocumentStore();
      const offered = reader({ [A]: ["gpt-5"] });
      let now = 1_000;
      const route = companyEngineModelRoute({ store, companyId: A, install, offered, now: () => now });
      await route.route(); await route.route();
      expect(offered).toHaveBeenCalledTimes(1);
      now += 61_000;
      await route.route();
      expect(offered).toHaveBeenCalledTimes(2);
    });
    it("a list that cannot be read, or no list wired, leaves the install default and does not stop the start (the signed price read after it is the gateway's readiness check)", async () => {
      const store = new MemoryDocumentStore();
      for (const offered of [reader({}), undefined]) {
        expect((await effective(store, offered).route())?.alias).toBe("zai.glm-5");
        expect(await companyEngineModelStartCheck({ store, companyId: A, offered, effective: effective(store, offered) })()).toBeUndefined();
      }
    });
    it("the dispatcher, which cannot ask the gateway, resolves the same default from the list the broker last validated (whatever its age)", async () => {
      const store = new MemoryDocumentStore();
      const policy = { ...modelSelectionPolicyKey(A), entityType: "MODEL_SELECTION_POLICY", orgId: A, version: 1, revision: 0, rankingVersion: "g3-v1", stepOverrides: {}, agentModelValidation: { choice: { revision: 0, stepOverrides: {}, reviewDefault: "install-model", defaultModel: "gpt-5" }, offered: offeredAnswer(["gpt-5", "gpt-5-mini"]), validatedAt: 1, expiresAt: 2 } };
      await store.put({ item: policy });
      const route = companyEngineModelRoute({ store, companyId: A, install, defaultList: storedOfferedList({ store, companyId: A }) });
      expect((await route.route())?.alias).toBe("gpt-5");
      const empty = new MemoryDocumentStore();
      expect((await companyEngineModelRoute({ store: empty, companyId: A, install, defaultList: storedOfferedList({ store: empty, companyId: A }) }).route())?.alias).toBe("zai.glm-5");
    });
  });

  it("an unreadable setting refuses too", async () => {
    const store = new MemoryDocumentStore();
    await store.put({ item: row(A, "zai.glm-5", { orgId: B }) });
    const offered = reader({ [A]: ["zai.glm-5"] });
    expect(await companyEngineModelStartCheck({ store, companyId: A, offered })()).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(offered).not.toHaveBeenCalled();
  });
});

describe("a task start (the core's startTask with the check wired)", () => {
  /** Two companies' flows on one store, as a deployment has; each with its own check. */
  function world(lists: Record<string, string[] | undefined>) {
    const shared = { store: undefined as MemoryDocumentStore | undefined, queues: undefined as MemoryQueueService | undefined };
    const backend = (clock: { now: number }) => {
      shared.store ??= new MemoryDocumentStore({ indexes: TASK_FLOW_INDEXES, nowSeconds: () => Math.floor(clock.now / 1_000) });
      shared.queues ??= new MemoryQueueService({ now: () => clock.now });
      return { store: shared.store, queues: shared.queues };
    };
    const offered = vi.fn(async (companyId: OrgId) => {
      const list = lists[companyId];
      if (list === undefined) throw new Error("down");
      return offeredAnswer(list);
    });
    const harness = (companyId: OrgId) => createHarness({ companyId, backend, audit: "recording", extra: () => ({ startModelCheck: companyEngineModelStartCheck({ store: shared.store!, companyId, offered }) }) });
    const a = harness(A);
    const b = harness(B);
    return { a, b, store: shared.store!, offered };
  }
  const start = (h: ReturnType<typeof createHarness>) => h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a /health endpoint" });

  it("refuses BEFORE start when the gateway doesn't offer A's model: no task, no charge, no machine, nothing queued; the refusal is audited; B (no own model) starts as before", async () => {
    const { a, b, store, offered } = world({ [A]: ["claude-sonnet-5-5"], [B]: ["claude-sonnet-5-5"] });
    await a.registerProject();
    await b.registerProject();
    await store.put({ item: row(A, "zai.glm-5") });
    const before = store.size;
    await expect(start(a)).rejects.toMatchObject({ code: "MODEL_NOT_ALLOWED", message: expect.stringContaining(ENGINE_MODEL_NOT_OFFERED) as string });
    // Nothing was written (no task, workspace, charge or idempotency record) and nothing was queued for a machine.
    expect(store.size).toBe(before);
    expect(await a.flow.dispatchOnce({ maxMessages: 10 })).toMatchObject({ received: 0 });
    expect(a.machines.answered).toHaveLength(0);
    expect(a.audit.map((event) => event.action)).toEqual(["task.start_refused"]);
    // B: no own model, the gateway is not asked for B, and its task starts.
    await expect(start(b)).resolves.toMatchObject({ duplicate: false });
    expect(offered.mock.calls).toEqual([[A]]);
  });
});

describe("the models a company may pick as its engine model", () => {
  const routed = (modelId: string) => ({ model: modelId, identity: { provider: "openrouter", sourceId: "src-1", connectionRevision: "rev-1", modelId } });
  it("leaves out an OpenRouter variant name (vendor/model:free): the stack's own model pattern cannot hold it, so it would be offered and then refused", async () => {
    const list = { version: 1, models: [{ model: "claude-sonnet-5-5" }, routed("vendor/plain"), routed("vendor/m:free"), routed("openrouter/auto"), routed("vendor/m:thinking")] };
    expect(await offeredEngineModels(async () => list, A)).toEqual(["claude-sonnet-5-5", "vendor/plain", "openrouter/auto"]);
  });
});
