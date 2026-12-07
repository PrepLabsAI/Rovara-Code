// Opus round 5 (confirm) probes for #1936. `it` = a claim that holds (the round-5 gaps M1, M2 and S1 are fixed, so their probes are plain `it`); `it.fails` = a gap this PR leaves (S2, mainline before this PR: a follow-up).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, WorkflowSnapshotSchema, agentModelIdentity, createWorkflowSnapshot, type MeterEntry, type OrgId, type Principal } from "@agentx/contracts";
import { MODEL_CHANGE_UNCHECKED, setTaskModelChange } from "../../packages/broker/src/core/task-flow/model-change.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { developerCharge, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { dispatcherStoredAgentModelChoice } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { modelSelectionPolicyKey, policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { STAGE_OF_WORKFLOW_MODE } from "../../packages/broker/src/core/model-selection/service.js";
import { nextCallMaxMicros, nextCallReaderOver } from "../../packages/broker/src/core-host/next-call-bound.js";
import { nextCallReaderFromEnvironment } from "../../packages/broker/src/core-host/next-call-bound.js";
import { createHostedLedger, runSpendReading } from "../../packages/broker/src/core-host/hosted-modules.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";
import { COMPANY, plain } from "../support/second-review-world.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const ORG = COMPANY_A_ID as OrgId;
const OPUS = agentModelIdentity("claude-opus-5-5");
const SONNET_CALL = 210_000;
const quote = (scale: number) => ({ model: { provider: "bedrock", modelId: "served" }, source: { kind: "company_key" as const, id: "k", name: "Company AI", provider: "bedrock", connectionRevision: "1" },
  ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-07T11:59:00.000Z" }, expiresAt: "2026-12-07T13:05:00.000Z",
  rates: { input: 3_000_000 * scale, output: 15_000_000 * scale, cacheRead: 300_000 * scale, cacheWrite: 3_750_000 * scale } });
const defaultRoute = async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages" as const, catalog: "claude-sonnet-5-5" });
const AT = "2026-12-06T00:00:00.000Z";

/** A company offering Sonnet and Opus with its build step pinned (optionally locked) to Opus, the broker's check made now. */
async function opusBuildWorld(locked = false) {
  const store = new MemoryDocumentStore();
  const reader = createFakeOfferedModels();
  reader.set(ORG, ["claude-sonnet-5-5", "claude-opus-5-5"]);
  const clock = Date.parse("2026-12-07T12:00:00.000Z");
  const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG }), now: () => new Date(clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => clock });
  await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: DEFAULT_MODEL_RULES, by: "person-priya", at: AT, pins: { build: { model: OPUS, source: "rovara", by: "person-priya", at: AT, ...(locked ? { locked: true, thinkingLevel: null } : {}) } } }));
  const built = await choice.stepModels.choose({ stage: "build" });
  return { store, clock, built };
}

describe("R5-Q2: a failed quote read for the model a step RUNS on is not 'unpriced'", () => {
  it("control: with Opus quoted (5x Sonnet) the bound is Opus's call, and the build step does run on Opus", async () => {
    const { store, clock, built } = await opusBuildWorld();
    expect(built.ok && built.step.model.modelId).toBe("claude-opus-5-5");
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (_c, alias) => quote(alias === "claude-opus-5-5" ? 5 : 1), defaultRoute })!;
    expect(await bound(ORG, "web")).toBe(nextCallMaxMicros(quote(5).rates));
    expect(nextCallMaxMicros(quote(5).rates)).toBe(1_010_000);
    expect(nextCallMaxMicros(quote(1).rates)).toBe(SONNET_CALL);
  });

  it("the gateway answers Opus's quote with a 429/5xx/timeout (Sonnet's quote reads fine): the bound must be unknown, not Sonnet's price", async () => {
    const { store, clock } = await opusBuildWorld();
    // A failed read (non-200, timeout, signing failure) is "read_failed", not "not_priced": here the read of Opus fails, so the bound is unknown.
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (_c, alias) => (alias === "claude-opus-5-5" ? { state: "read_failed" as const } : quote(1)), defaultRoute })!;
    expect(await bound(ORG, "web")).toBeUndefined();
  });

  it("so a task $1.00 under a $5 limit runs an Opus call that can cost $1.01 (the pre-call check reads 'within')", async () => {
    const { store, clock } = await opusBuildWorld();
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (_c, alias) => (alias === "claude-opus-5-5" ? { state: "read_failed" as const } : quote(1)), defaultRoute })!;
    const ledger = createHostedLedger({ store, metering: { async price() { return null; }, async record(e: MeterEntry) { return { cost: { micros: e.usage.tokens.input, currency: "USD" }, source: "price-table" as const }; } }, now: () => new Date(clock) });
    const id = randomUUID();
    await store.put({ item: { ...taskKey(id), entityType: "DEVELOPER_TASK", taskId: id, companyId: ORG, project: "web" } });
    await ledger.recordUsage({ companyId: ORG, entryId: randomUUID(), at: new Date(clock).toISOString(), taskId: id, usage: { provider: "anthropic", modelId: "m", tokens: { input: 4_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } } });
    const reading = await runSpendReading({ store, ledger, settings: { taskCapMicros: 5_000_000, companyDayCapMicros: 0 }, now: () => new Date(clock), projectTaskCap: async () => undefined, nextCallMicros: bound }, ORG, id);
    // 4.00 + 1.01 (Opus) > 5.00: the call must not be admitted. The PR bounds it at Sonnet (4.00 + 0.21) and answers "within".
    expect(reading.state).not.toBe("within");
  });

  it("the same for a LOCKED job: a failed read of the locked model's quote falls back to the dearest of the price list, which can be cheaper than the lock", async () => {
    const { store, clock } = await opusBuildWorld(true);
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (_c, alias) => (alias === "claude-opus-5-5" ? { state: "read_failed" as const } : quote(1)), defaultRoute })!;
    expect(await bound(ORG, "web")).toBeUndefined();
  });
});

describe("R5-M1 (fixed): only a model the gateway has NO PRICE for gets a stand-in", () => {
  it("a not-priced model is bounded at the dearest quoted model of its job (the stand-in), as before", async () => {
    const { store, clock } = await opusBuildWorld();
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (_c, alias) => (alias === "claude-opus-5-5" ? { state: "not_priced" as const } : quote(1)), defaultRoute })!;
    expect(await bound(ORG, "web")).toBe(SONNET_CALL);
  });

  it("a stand-in whose own quote cannot be read is no bound: the dearest of what could be read may be lower than the one that could not", async () => {
    const { store, clock } = await opusBuildWorld();
    const seen = new Set<string>();
    // Opus has no price. Sonnet reads once (the steps' own reads), then fails when the stand-in asks for it again.
    const rateQuote = async (_c: string, alias: string) => { if (alias === "claude-opus-5-5") return { state: "not_priced" as const }; if (seen.has(alias)) return { state: "read_failed" as const }; seen.add(alias); return quote(1); };
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote, defaultRoute })!;
    expect(await bound(ORG, "web")).toBeUndefined();
  });

  it("a quote reader that answers nothing at all, or throws, is a failed read, never 'not priced'", async () => {
    const { store, clock } = await opusBuildWorld();
    for (const rateQuote of [async () => undefined as never, async () => { throw new Error("down"); }]) {
      expect(await nextCallReaderOver({ store, now: () => new Date(clock), rateQuote, defaultRoute })!(ORG, "web")).toBeUndefined();
    }
  });
});

describe("R5-Q1: the 'no bound reader wired' case", () => {
  it("a deployed root with the gateway configured always has a reader (the task key is a function; a key that fails reads as no quote, so fails closed); only a root with no gateway has none", () => {
    const store = new MemoryDocumentStore();
    const env = { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example.test", ROVARA_CORE_AGENT_MODEL: "claude-sonnet-5-5" };
    expect(nextCallReaderFromEnvironment(env, () => undefined, store, () => new Date())).toBeTypeOf("function");
    expect(nextCallReaderFromEnvironment({}, () => undefined, store, () => new Date())).toBeUndefined();
  });

  it("a reader whose task key cannot be had answers no bound at all (unknown), never a figure", async () => {
    const store = new MemoryDocumentStore();
    const env = { ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.example.test", ROVARA_CORE_AGENT_MODEL: "claude-sonnet-5-5" };
    const reader = nextCallReaderFromEnvironment(env, () => { throw new Error("no kms"); }, store, () => new Date())!;
    expect(await reader(ORG, "web")).toBeUndefined();
  });
});

describe("R5-Q5: the security review's model", () => {
  it("no workflow step chooses its model as the security review: the REVIEW step (code and security reviewers) runs on the code review's choice", () => {
    expect(Object.values(STAGE_OF_WORKFLOW_MODE)).not.toContain("security_review");
    expect(STAGE_OF_WORKFLOW_MODE["REVIEW"]).toBe("code_review");
  });
});

describe("R5-Q4: the lock at change time when the company's setting cannot be read", () => {
  const taskId = "6b2f2c3b-4a59-4687-8695-a4b3c2d1e0f9";
  const workspaceId = "1f1d2c3b-4a59-4687-8695-a4b3c2d1e0f9";
  const person = (personId: string, displayName: string): Principal => ({ ...testOwnerPrincipal({ companyId: COMPANY, personId, displayName }), roles: [] });
  const caller = { principal: person("task-owner", "Tara Owner"), companyRole: "member" } as never;
  async function seeded(): Promise<Harness> {
    const h = createHarness({ companyId: COMPANY, audit: "recording" });
    await h.registerProject();
    const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: AT, definitionVersion: "1.1.0" }), stage: "IMPLEMENT", state: "WAITING" });
    await h.store.put({ item: {
      ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: COMPANY, developerId: "task-owner", provider: "local-owner", developerName: "Task owner", client: "test", project: "payments", title: "Fix the route",
      workspaceId, ownerKey: "task-owner", conversationId: randomUUID(), startingRevision: 1, charge: plain(developerCharge({ companyId: COMPANY, developerId: "task-owner" })), shared: false, createdAt: AT, updatedAt: AT, workflow: plain(workflow),
    } });
    await h.store.put({ item: { ...workspaceKey(COMPANY, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: COMPANY, orgId: COMPANY, ownerKey: "task-owner", projectName: "payments", projectRevision: 1, status: "READY", activeOperationId: null, fence: 0,
      workspaceProject: "payments", workspaceCreatedAt: AT, createdAt: AT, updatedAt: AT } });
    h.deps.access.ownerActing = async (principal, task) => (principal.personId === task.developerId ? { actorId: task.ownerKey } : undefined);
    h.deps.access.canAct = async (principal) => principal.companyId === COMPANY;
    return h;
  }

  it("a locked step's change is refused ('could not be checked') when the setting cannot be read at that moment, and nothing is written", async () => {
    const h = await seeded();
    await h.store.transact(policyWrite({ orgId: COMPANY, seenRevision: 0, rules: DEFAULT_MODEL_RULES, by: "person-priya", at: AT, pins: { build: { model: agentModelIdentity("claude-sonnet-5-5"), source: "rovara", by: "person-priya", at: AT, locked: true } } }));
    const key = modelSelectionPolicyKey(COMPANY);
    const get = h.store.get.bind(h.store);
    h.store.get = async (at) => { if (at.pk === key.pk && at.sk === key.sk) throw new Error("throttled"); return get(at); };
    h.deps.stepModels = { choose: async () => ({ ok: false, code: "MODEL_STALE", words: "could not be checked" }) };
    await expect(setTaskModelChange(h.deps, caller, taskId, { mode: "one_job", job: "build", model: { provider: "anthropic", modelId: "claude-opus-5-5" } })).rejects.toThrow(MODEL_CHANGE_UNCHECKED);
    expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
  });
});

describe("R5-Q4 (on mainline before this PR, not added by it): the dispatcher's stored choice once the broker's check has run out", () => {
  // Left as is in this PR (it is on mainline before it): noted in the PR body as a follow-up.
  it.fails("a step LOCKED to Opus runs on the install default once the 60-second check has run out (the dispatcher's default path does not read the lock)", async () => {
    const { store, clock } = await opusBuildWorld(true);
    const chooser = dispatcherStoredAgentModelChoice({ store, companyId: ORG, now: () => clock + 120_000, defaultRoute, log: () => undefined });
    const chosen = await chooser.choose({ stage: "build" });
    expect(chosen.ok && chosen.step.model.modelId === "claude-sonnet-5-5").toBe(false);
  });
});
