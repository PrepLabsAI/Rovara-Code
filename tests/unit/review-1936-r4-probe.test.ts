// Re-review probe (round 4) for #1936: the two gaps the review showed, now closed (they were `it.fails` before the fixes).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, modelDisplayName, WorkflowSnapshotSchema, createWorkflowSnapshot, agentModelIdentity, type MeterEntry, type OrgId, type Principal } from "@agentx/contracts";
import { MODEL_CHANGE_LOCKED, setTaskModelChange } from "../../packages/broker/src/core/task-flow/model-change.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { developerCharge, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { nextCallReaderOver } from "../../packages/broker/src/core-host/next-call-bound.js";
import { createHostedLedger, runSpendReading } from "../../packages/broker/src/core-host/hosted-modules.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { COMPANY, plain } from "../support/second-review-world.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const NOW = "2026-12-06T10:00:00.000Z";
const taskId = "6b2f2c3b-4a59-4687-8695-a4b3c2d1e0f4";
const workspaceId = "1f1d2c3b-4a59-4687-8695-a4b3c2d1e0fc";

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
  h.deps.access.ownerActing = async (principal, task) => (principal.personId === task.developerId ? { actorId: task.ownerKey } : undefined);
  h.deps.access.canAct = async (principal) => principal.companyId === COMPANY;
  return h;
}
const person = (personId: string, displayName: string): Principal => ({ ...testOwnerPrincipal({ companyId: COMPANY, personId, displayName }), roles: [] });

describe("R4-A: an unknown next-call bound must fail closed where it is read", () => {
  const ORG = "org_probe19364000000000" as OrgId;
  const OPUS = agentModelIdentity("claude-opus-5-5");
  const change = { mode: "one_job" as const, job: "build" as const, model: { provider: OPUS.provider, modelId: OPUS.modelId }, by: "Sam", at: "2026-12-07T11:00:00.000Z" };
  const quote = (scale: number) => ({ model: { provider: "bedrock", modelId: "served" }, source: { kind: "company_key" as const, id: "k", name: "Company AI", provider: "bedrock", connectionRevision: "1" },
    ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-07T11:59:00.000Z" }, expiresAt: "2026-12-07T13:05:00.000Z",
    rates: { input: 3_000_000 * scale, output: 15_000_000 * scale, cacheRead: 300_000 * scale, cacheWrite: 3_750_000 * scale } });
  const defaultRoute = async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages" as const, catalog: "claude-sonnet-5-5" });

  it("a person's change to an unquoted model, with the task 1 cent under its limit: the pre-call check must stop (or ask), not run the call", async () => {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG, ["claude-sonnet-5-5", "claude-opus-5-5"]);
    const clock = Date.parse("2026-12-07T12:00:00.000Z");
    const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG }), now: () => new Date(clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => clock });
    await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: DEFAULT_MODEL_RULES, pins: {}, by: "person-priya", at: "2026-12-06T00:00:00.000Z" }));
    await choice.stepModels.choose({ stage: "build" });
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (_c, alias) => (alias === "claude-opus-5-5" ? { state: "not_priced" as const } : quote(1)), defaultRoute })!;
    // The unquoted model is bounded at the dearest quoted model the company can use (never left out, never unknown).
    expect(await bound(ORG, "web", change)).toBe(210_000);
    const ledger = createHostedLedger({ store, metering: { async price() { return null; }, async record(e: MeterEntry) { return { cost: { micros: e.usage.tokens.input, currency: "USD" }, source: "price-table" as const }; } }, now: () => new Date(clock) });
    const id = randomUUID();
    await store.put({ item: { ...taskKey(id), entityType: "DEVELOPER_TASK", taskId: id, companyId: ORG, project: "web", modelChange: change } });
    await ledger.recordUsage({ companyId: ORG, entryId: randomUUID(), at: new Date(clock).toISOString(), taskId: id, usage: { provider: "anthropic", modelId: "m", tokens: { input: 4_990_000, output: 0, cacheRead: 0, cacheWrite: 0 } } });
    const reading = await runSpendReading({ store, ledger, settings: { taskCapMicros: 5_000_000, companyDayCapMicros: 0 }, now: () => new Date(clock), projectTaskCap: async () => undefined, nextCallMicros: bound }, ORG, id);
    // The bound stands in for the unquoted model, so the pre-call check stops the call (it is not "within").
    expect(reading.state).not.toBe("within");
  });
});

describe("R4-B: the lock refusal at change time", () => {
  it("a rule that cannot be read when the change is made (MODEL_STALE) no longer lets a locked step's change be written: the lock is read from the company's setting itself", async () => {
    const h = await seeded();
    const sonnet = agentModelIdentity("claude-sonnet-5-5");
    await h.store.transact(policyWrite({ orgId: COMPANY, seenRevision: 0, rules: DEFAULT_MODEL_RULES, pins: { code_review: { model: sonnet, source: "rovara", by: "person-priya", at: "2026-12-06T00:00:00.000Z", locked: true } }, by: "person-priya", at: "2026-12-06T00:00:00.000Z" }));
    h.deps.stepModels = { choose: async () => ({ ok: false, code: "MODEL_STALE", words: "could not be checked" }) };
    await expect(setTaskModelChange(h.deps, { principal: person("task-owner", "Tara Owner"), companyRole: "member" } as never, taskId, { mode: "one_job", job: "code_review", model: { provider: "anthropic", modelId: "claude-opus-5-5" } })).rejects.toThrow(MODEL_CHANGE_LOCKED(modelDisplayName("claude-sonnet-5-5")));
    expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
  });
});
