// Opus round 4 on #1936 (a person changing a task's model): an unknown spending bound fails closed (a stand-in for a step with no quote; the pre-call check stops as unknown spend; a model with no quote is refused at change time),
// the lock (and a lock that cannot be read) and the security review (on every task) are refused at change time, the next-call memo is bounded.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, WorkflowSnapshotSchema, agentModelIdentity, createWorkflowSnapshot, modelDisplayName, type MeterEntry, type OrgId, type Principal } from "@agentx/contracts";
import { MODEL_CHANGE_LOCKED, MODEL_CHANGE_NOT_QUOTED, MODEL_CHANGE_QUOTE_UNREAD, MODEL_CHANGE_SECURITY_SHARES_REVIEW, MODEL_CHANGE_UNCHECKED, setTaskModelChange } from "../../packages/broker/src/core/task-flow/model-change.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { developerCharge, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { modelSelectionPolicyKey, policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { nextCallMaxMicros, nextCallReaderOver } from "../../packages/broker/src/core-host/next-call-bound.js";
import { createHostedAdmission, createHostedLedger, runSpendReading } from "../../packages/broker/src/core-host/hosted-modules.js";
import { RUN_START_ACTION } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";
import { COMPANY, plain } from "../support/second-review-world.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const NOW = "2026-12-06T10:00:00.000Z";
const ONE_CALL = 210_000;
const ORG = COMPANY_A_ID as OrgId;
const OPUS = agentModelIdentity("claude-opus-5-5");
const SONNET = agentModelIdentity("claude-sonnet-5-5");
const change = { mode: "one_job" as const, job: "build" as const, model: { provider: OPUS.provider, modelId: OPUS.modelId }, by: "Sam", at: "2026-12-07T11:00:00.000Z" };
const quote = (scale: number) => ({ model: { provider: "bedrock", modelId: "served" }, source: { kind: "company_key" as const, id: "k", name: "Company AI", provider: "bedrock", connectionRevision: "1" },
  ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-07T11:59:00.000Z" }, expiresAt: "2026-12-07T13:05:00.000Z",
  rates: { input: 3_000_000 * scale, output: 15_000_000 * scale, cacheRead: 300_000 * scale, cacheWrite: 3_750_000 * scale } });
const defaultRoute = async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages" as const, catalog: "claude-sonnet-5-5" });

/** A company that offers Sonnet and Opus, its broker's check made now; `priced` says each model's quote (undefined: no quote). */
async function world(priced: (alias: string) => number | undefined, pins: Parameters<typeof policyWrite>[0]["pins"] = {}) {
  const store = new MemoryDocumentStore();
  const reader = createFakeOfferedModels();
  reader.set(ORG, ["claude-sonnet-5-5", "claude-opus-5-5"]);
  const w = { clock: Date.parse("2026-12-07T12:00:00.000Z"), reads: 0 };
  const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG }), now: () => new Date(w.clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => w.clock });
  await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: DEFAULT_MODEL_RULES, pins, by: "person-priya", at: "2026-12-06T00:00:00.000Z" }));
  await choice.stepModels.choose({ stage: "build" });
  const rateQuote = async (_company: string, alias: string) => { w.reads += 1; const scale = priced(alias); return scale === undefined ? { state: "not_priced" as const } : quote(scale); };
  const bound = nextCallReaderOver({ store, now: () => new Date(w.clock), rateQuote, defaultRoute })!;
  return { store, w, bound };
}

describe("a step with no quote is bounded at a stand-in, never left out and never unknown", () => {
  it("the unquoted model of a job is bounded at the dearest quoted model the company can use", async () => {
    const { bound } = await world((alias) => (alias === "claude-opus-5-5" ? undefined : 1));
    expect(await bound(ORG, "web", change)).toBe(ONE_CALL);
  });

  it("where the models every step runs on have no quote, the dearest quoted model of the company's list stands in (never the cheaper)", async () => {
    const { bound } = await world((alias) => (alias === "claude-opus-5-5" ? 5 : undefined));
    expect(await bound(ORG, "web")).toBe(nextCallMaxMicros(quote(5).rates));
  });

  it("a job locked to a model with no quote falls back to the dearest in the company's price list", async () => {
    const { bound } = await world((alias) => (alias === "claude-opus-5-5" ? undefined : 2), { build: { model: OPUS, source: "rovara", by: "person-priya", at: "2026-12-06T00:00:00.000Z", locked: true } });
    expect(await bound(ORG, "web")).toBe(nextCallMaxMicros(quote(2).rates));
  });

  it("is unknown (undefined) only where nothing at all is priced, or the quote reader fails; a reading that could not be had is not remembered", async () => {
    const none = await world(() => undefined);
    expect(await none.bound(ORG, "web", change)).toBeUndefined();
    const broken = nextCallReaderOver({ store: none.store, now: () => new Date(none.w.clock), rateQuote: async () => { throw new Error("gateway down"); }, defaultRoute })!;
    expect(await broken(ORG, "web")).toBeUndefined();
    // The gateway comes back inside the same minute: the next read is the real bound (the unknown one was not kept).
    let up = false;
    const flaky = nextCallReaderOver({ store: none.store, now: () => new Date(none.w.clock), rateQuote: async () => (up ? quote(1) : { state: "read_failed" as const }), defaultRoute })!;
    expect(await flaky(ORG, "web")).toBeUndefined();
    up = true;
    expect(await flaky(ORG, "web")).toBe(ONE_CALL);
  });
});

describe("an unknown bound stops the run as unknown spend", () => {
  const meter = { async price() { return null; }, async record(e: MeterEntry) { return { cost: { micros: e.usage.tokens.input, currency: "USD" as const }, source: "price-table" as const }; } };

  it("with nothing priced the run start is refused with spend_unknown and the reading says so; with a price it runs", async () => {
    for (const priced of [false, true]) {
      const { store, w, bound } = await world(priced ? () => 1 : () => undefined);
      const now = () => new Date(w.clock);
      const ledger = createHostedLedger({ store, metering: meter, now });
      const admission = createHostedAdmission({ settings: { taskCapMicros: 50_000_000, companyDayCapMicros: 0 }, store, ledger, now, runStopWired: true, nextCallMicros: bound });
      const taskId = randomUUID();
      await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: ORG, project: "web" } });
      const decision = await admission.admit({ companyId: ORG, idempotencyKey: `${RUN_START_ACTION}:${randomUUID()}`, action: RUN_START_ACTION, projectName: "web", subject: { type: "task", id: taskId } });
      expect(decision).toMatchObject(priced ? { allowed: true } : { allowed: false, code: "spend_unknown" });
      const reading = await runSpendReading({ store, ledger, settings: { taskCapMicros: 50_000_000, companyDayCapMicros: 0 }, now, projectTaskCap: async () => undefined, nextCallMicros: bound }, ORG, taskId);
      expect(reading.state).toBe(priced ? "within" : "spend_unknown");
    }
  });
});

describe("the next-call memo is bounded: the latest reading of each company and project, and a small number of them", () => {
  it("a project's reading is served for a minute, and is read again after many other projects have been read", async () => {
    const { bound, w } = await world(() => 1);
    await bound(ORG, "first");
    const afterFirst = w.reads;
    await bound(ORG, "first");
    expect(w.reads).toBe(afterFirst);
    for (let index = 0; index < 400; index += 1) await bound(ORG, `project-${String(index)}`);
    const before = w.reads;
    await bound(ORG, "first");
    expect(w.reads).toBeGreaterThan(before);
  });
});

describe("a change for a task, made now", () => {
  const taskId = "6b2f2c3b-4a59-4687-8695-a4b3c2d1e0f5";
  const workspaceId = "1f1d2c3b-4a59-4687-8695-a4b3c2d1e0fd";
  const person = (personId: string, displayName: string): Principal => ({ ...testOwnerPrincipal({ companyId: COMPANY, personId, displayName }), roles: [] });
  const caller = { principal: person("task-owner", "Tara Owner"), companyRole: "member" } as never;
  const job = (name: string) => ({ mode: "one_job", job: name, model: { provider: "anthropic", modelId: "claude-opus-5-5" } });

  async function seeded(flow?: object): Promise<Harness> {
    const h = createHarness({ companyId: COMPANY, audit: "recording" });
    await h.registerProject();
    const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "IMPLEMENT", state: "WAITING", ...(flow === undefined ? {} : { flow }) });
    await h.store.put({ item: {
      ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: COMPANY, developerId: "task-owner", provider: "local-owner", developerName: "Task owner", client: "test", project: "payments", title: "Fix the route",
      workspaceId, ownerKey: "task-owner", conversationId: randomUUID(), startingRevision: 1, charge: plain(developerCharge({ companyId: COMPANY, developerId: "task-owner" })), shared: false, createdAt: NOW, updatedAt: NOW, workflow: plain(workflow),
    } });
    await h.store.put({ item: { ...workspaceKey(COMPANY, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: COMPANY, orgId: COMPANY, ownerKey: "task-owner", projectName: "payments", projectRevision: 1, status: "READY", activeOperationId: null, fence: 0,
      workspaceProject: "payments", workspaceCreatedAt: NOW, createdAt: NOW, updatedAt: NOW } });
    h.deps.access.ownerActing = async (principal, task) => (principal.personId === task.developerId ? { actorId: task.ownerKey } : undefined);
    h.deps.access.canAct = async (principal) => principal.companyId === COMPANY;
    return h;
  }
  const lock = (h: Harness, stages: string[], model = SONNET) => h.store.transact(policyWrite({ orgId: COMPANY, seenRevision: 0, rules: DEFAULT_MODEL_RULES, by: "person-priya", at: "2026-12-06T00:00:00.000Z",
    pins: Object.fromEntries(stages.map((stage) => [stage, { model, source: "rovara", by: "person-priya", at: "2026-12-06T00:00:00.000Z", locked: true }])) }));

  it("a model the gateway has no quote for is refused with a clear sentence, and nothing is written or audited", async () => {
    const h = await seeded();
    h.deps.modelQuoted = async () => "not_priced";
    const audited = h.audit.length;
    await expect(setTaskModelChange(h.deps, caller, taskId, job("build"))).rejects.toThrow(MODEL_CHANGE_NOT_QUOTED(modelDisplayName("claude-opus-5-5")));
    expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
    expect(h.audit.length).toBe(audited);
    // A quote read that failed (or threw) is not "no price": the person is told to try again, and nothing is written.
    for (const failing of [async () => "read_failed" as const, async (): Promise<"read_failed"> => { throw new Error("gateway down"); }]) {
      h.deps.modelQuoted = failing;
      await expect(setTaskModelChange(h.deps, caller, taskId, job("build"))).rejects.toThrow(MODEL_CHANGE_QUOTE_UNREAD(modelDisplayName("claude-opus-5-5")));
      expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
      expect(h.audit.length).toBe(audited);
    }
    h.deps.modelQuoted = async () => "quoted";
    expect((await setTaskModelChange(h.deps, caller, taskId, job("build"))).modelChange).toMatchObject({ job: "build" });
  });

  it("a lock on the understand step holds a change for the plan job back, even where the rule cannot be asked (MODEL_STALE or POLICY_STALE)", async () => {
    for (const code of ["MODEL_STALE", "POLICY_STALE"] as const) {
      const h = await seeded();
      await lock(h, ["understand"]);
      h.deps.stepModels = { choose: async () => ({ ok: false, code, words: "could not be checked" }) };
      await expect(setTaskModelChange(h.deps, caller, taskId, job("plan"))).rejects.toThrow(MODEL_CHANGE_LOCKED(modelDisplayName("claude-sonnet-5-5")));
      expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
      // A job whose steps are not locked is still changed.
      expect((await setTaskModelChange(h.deps, caller, taskId, job("build"))).modelChange).toMatchObject({ job: "build" });
    }
  });

  it("the security review is refused on EVERY task (its reviewers run on the code review's model, so a choice for it would never take effect): on the full flow, on a task that skipped its planning and on an install with the lighter flow on; the code review is not", async () => {
    const full = await seeded();
    await expect(setTaskModelChange(full.deps, caller, taskId, job("security_review"))).rejects.toThrow(MODEL_CHANGE_SECURITY_SHARES_REVIEW);
    expect((await readTask(full.deps, taskId))!.modelChange).toBeUndefined();
    const skipped = await seeded({ rulesVersion: 1, skippedSteps: ["plan_check"] });
    await expect(setTaskModelChange(skipped.deps, caller, taskId, job("security_review"))).rejects.toThrow(MODEL_CHANGE_SECURITY_SHARES_REVIEW);
    expect((await readTask(skipped.deps, taskId))!.modelChange).toBeUndefined();
    expect((await setTaskModelChange(skipped.deps, caller, taskId, job("code_review"))).modelChange).toMatchObject({ job: "code_review" });
    const on = await seeded();
    on.deps.lighterFlow = true;
    await expect(setTaskModelChange(on.deps, caller, taskId, job("security_review"))).rejects.toThrow(MODEL_CHANGE_SECURITY_SHARES_REVIEW);
    // The sentence says what is true on every flow, and names the step to choose instead.
    expect(MODEL_CHANGE_SECURITY_SHARES_REVIEW).toContain("runs on the code review's model");
    expect(MODEL_CHANGE_SECURITY_SHARES_REVIEW).not.toContain("lighter flow");
  });

  it("a change is refused when the company's model setting cannot be read at that moment (the lock cannot be ruled out): nothing is written or audited", async () => {
    const h = await seeded();
    await lock(h, ["build"]);
    const key = modelSelectionPolicyKey(COMPANY);
    const get = h.store.get.bind(h.store);
    h.store.get = async (at) => { if (at.pk === key.pk && at.sk === key.sk) throw new Error("throttled"); return get(at); };
    h.deps.stepModels = { choose: async () => ({ ok: false, code: "MODEL_STALE", words: "could not be checked" }) };
    const audited = h.audit.length;
    await expect(setTaskModelChange(h.deps, caller, taskId, job("build"))).rejects.toThrow(MODEL_CHANGE_UNCHECKED);
    expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
    expect(h.audit.length).toBe(audited);
  });
});
