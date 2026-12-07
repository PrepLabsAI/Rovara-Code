// Re-review probe (round 3) for #1936: doubts left after the round 2 fixes. `it.fails` marks a probe that shows a gap in the code as it is (none is left: each became an `it` once its gap was closed).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, modelDisplayName, WorkflowSnapshotSchema, createWorkflowSnapshot, agentModelIdentity, type OrgId, type Principal } from "@agentx/contracts";
import { MODEL_CHANGE_LOCKED, setTaskModelChange } from "../../packages/broker/src/core/task-flow/model-change.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { developerCharge, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { checkingModelOf } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { dispatcherStoredAgentModelChoice } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { nextCallReaderOver } from "../../packages/broker/src/core-host/next-call-bound.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { DISPATCH_ATTEMPTS_MAX, runDispatchOnce } from "../../packages/broker/src/core/task-flow/dispatch.js";
import { reviewedFeedbackWorld } from "../support/pr-feedback-world.js";
import { decidePrFeedback } from "../../packages/broker/src/core/pr-feedback/decide.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { COMPANY, plain } from "../support/second-review-world.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const NOW = "2026-12-06T10:00:00.000Z";
const taskId = "6b2f2c3b-4a59-4687-8695-a4b3c2d1e0f3";
const workspaceId = "1f1d2c3b-4a59-4687-8695-a4b3c2d1e0fb";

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
  // Owner rule: the task's own person and a People co-owner act as owners. Anyone of the company may read it.
  h.deps.access.ownerActing = async (principal, task) => (principal.personId === task.developerId || principal.personId === "co-owner" ? { actorId: task.ownerKey } : undefined);
  h.deps.access.canAct = async (principal) => principal.companyId === COMPANY;
  return h;
}
const person = (personId: string, displayName: string): Principal => ({ ...testOwnerPrincipal({ companyId: COMPANY, personId, displayName }), roles: [] });
const body = { mode: "one_job", job: "code_review", model: { provider: "anthropic", modelId: "claude-opus-5-5" } };

describe("owner decision: the task's owner, People co-owners and company and project admins may change its model", () => {
  it("a People co-owner may", async () => {
    const h = await seeded();
    expect((await setTaskModelChange(h.deps, { principal: person("co-owner", "Cole Owner"), companyRole: "member" } as never, taskId, body)).modelChange).toMatchObject({ by: "Cole Owner" });
  });
  it("a company admin who is not on the task may, and it is audited", async () => {
    const h = await seeded();
    expect((await setTaskModelChange(h.deps, { principal: person("an-admin", "Ada Admin"), companyRole: "admin" } as never, taskId, body)).modelChange).toMatchObject({ by: "Ada Admin" });
    expect(h.audit.at(-1)).toMatchObject({ action: "task.model_changed" });
  });
  it("a project admin who is not on the task may", async () => {
    const h = await seeded();
    h.deps.access.projectAdministers = async (principal) => principal.personId === "proj-admin";
    expect((await setTaskModelChange(h.deps, { principal: person("proj-admin", "Pat Project"), companyRole: "member" } as never, taskId, body)).modelChange).toMatchObject({ by: "Pat Project" });
  });
});

describe("the lighter flow's reviewer calls and a person's change for the code review", () => {
  it("the checking model of the lighter flow is chosen with the task's change for code_review", async () => {
    const h = await seeded();
    await setTaskModelChange(h.deps, { principal: person("task-owner", "Tara Owner"), companyRole: "member" } as never, taskId, body);
    const asked: unknown[] = [];
    h.deps.stepModels = { choose: async (request) => { asked.push(request.change); return { ok: true, step: { model: agentModelIdentity("claude-sonnet-5-5"), thinkingLevel: null, reason: "COMPANY_DEFAULT", sameModelAsChecked: false, route: { alias: "claude-sonnet-5-5", api: "anthropic-messages", catalog: "claude-sonnet-5-5" } } } as never; } };
    await checkingModelOf(h.deps, workspaceId);
    expect(asked[0]).toMatchObject({ job: "code_review", model: { modelId: "claude-opus-5-5" } });
  });
});

describe("the next-call bound across the broker's 60 second check", () => {
  const ORG = "org_probe19363000000000" as OrgId;
  const OPUS = agentModelIdentity("claude-opus-5-5");
  const change = { mode: "one_job" as const, job: "build" as const, model: { provider: OPUS.provider, modelId: OPUS.modelId }, by: "Sam", at: "2026-12-07T11:00:00.000Z" };
  const quote = (scale: number) => ({ model: { provider: "bedrock", modelId: "served" }, source: { kind: "company_key" as const, id: "k", name: "Company AI", provider: "bedrock", connectionRevision: "1" },
    ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-07T11:59:00.000Z" }, expiresAt: "2026-12-07T13:05:00.000Z",
    rates: { input: 3_000_000 * scale, output: 15_000_000 * scale, cacheRead: 300_000 * scale, cacheWrite: 3_750_000 * scale } });
  const defaultRoute = async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages" as const, catalog: "claude-sonnet-5-5" });

  async function world(priced: (alias: string) => number | undefined = (alias) => (alias === "claude-opus-5-5" ? 5 : 1)) {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG, ["claude-sonnet-5-5", "claude-opus-5-5"]);
    const w = { clock: Date.parse("2026-12-07T12:00:00.000Z") };
    const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG }), now: () => new Date(w.clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => w.clock });
    await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: DEFAULT_MODEL_RULES, pins: {}, by: "person-priya", at: "2026-12-06T00:00:00.000Z" }));
    await choice.stepModels.choose({ stage: "build" });
    const rateQuote = async (_c: string, alias: string) => { const scale = priced(alias); return scale === undefined ? { state: "not_priced" as const } : quote(scale); };
    const bound = nextCallReaderOver({ store, now: () => new Date(w.clock), rateQuote, defaultRoute })!;
    return { store, choice, w, bound };
  }

  it("a bound read while the check is out of date still counts the dearer model (the changed job is bounded at the dearest quoted model, never left out), and it is not served again once the check is made: the dearer model is counted", async () => {
    const { store, choice, w, bound } = await world();
    const fresh = (await bound(ORG, "web", change))!;
    expect(fresh).toBeGreaterThan(210_000 * 4);
    w.clock += 61_000; // the broker's check is out of date
    // The step the change names has no answer now: it is bounded at the dearest quoted model the company can use, so the dearer model is counted even while the check is out of date.
    expect(await bound(ORG, "web", change)).toBeGreaterThan(210_000 * 4);
    w.clock += 1_000;
    await choice.stepModels.choose({ stage: "build" }); // the broker checks again before its next hand-off
    const dispatcher = dispatcherStoredAgentModelChoice({ store, companyId: ORG, now: () => w.clock, defaultRoute, log: () => undefined });
    expect(await dispatcher.choose({ stage: "build", change })).toMatchObject({ ok: true, step: { model: { modelId: "claude-opus-5-5" } } });
    // Within the same minute as the unknown reading, the check state has changed, so the bound is read again, and it is the dearer model's.
    expect(await bound(ORG, "web", change)).toBeGreaterThan(210_000 * 4);
  });

  it("a step whose model has no quote is bounded at the dearest quoted model the company can use: it never drops out of the dearest (round 4: the bound is no longer unknown)", async () => {
    const { bound } = await world((alias) => (alias === "claude-opus-5-5" ? undefined : 1));
    expect(await bound(ORG, "web")).toBe(210_000);
    expect(await bound(ORG, "web", change)).toBe(210_000);
  });
});

describe("a model change the company has locked the step against", () => {
  it("is refused with the locked model named, and nothing is written", async () => {
    const h = await seeded();
    const sonnet = agentModelIdentity("claude-sonnet-5-5");
    h.deps.stepModels = { choose: async () => ({ ok: true, step: { model: sonnet, thinkingLevel: null, reason: "COMPANY_LOCK", sameModelAsChecked: false, route: { alias: "claude-sonnet-5-5", api: "anthropic-messages", catalog: "claude-sonnet-5-5" } } }) };
    const audited = h.audit.length;
    await expect(setTaskModelChange(h.deps, { principal: person("task-owner", "Tara Owner"), companyRole: "member" } as never, taskId, body)).rejects.toThrow(MODEL_CHANGE_LOCKED(modelDisplayName("claude-sonnet-5-5")));
    expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
    expect(h.audit.length).toBe(audited);
  });
});

describe("a step whose model could not be checked just now is tried again, and ends only when the tries run out", () => {
  async function dispatchWorld(code: "MODEL_STALE" | "MODEL_NOT_VERIFIED", retry?: true) {
    const w = await reviewedFeedbackWorld();
    await decidePrFeedback(w.h.deps, w.h.owner, w.task.taskId, w.request);
    const approved = (await readTask(w.h.deps, w.task.taskId))!;
    expect(await startImplementation(w.h.deps, { taskId: w.task.taskId, workflowRevision: approved.workflow!.revision })).toBe("STARTED");
    const operation = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find((op) => op.workflowMode === "IMPLEMENT")!;
    w.h.deps.stepModels = { choose: async () => ({ ok: false, code, words: "could not be checked", ...(retry === undefined ? {} : { retry }) }) };
    return { w, status: async () => (await workspaceOperations(w.h.deps, w.task.workspaceId)).find((op) => op.id === operation.id)! };
  }

  it("a change that could not be checked is not a failed step on the first tries; one the company cannot use ends the step at once, with the words", async () => {
    const stale = await dispatchWorld("MODEL_STALE", true);
    expect(await runDispatchOnce(stale.w.h.deps)).toMatchObject({ retried: 1, failed: 0 });
    expect((await stale.status()).status).not.toBe("FAILED");
    const refused = await dispatchWorld("MODEL_NOT_VERIFIED");
    expect(await runDispatchOnce(refused.w.h.deps)).toMatchObject({ failed: 1 });
    expect(await refused.status()).toMatchObject({ status: "FAILED", error: "could not be checked" });
  });

  it("a stored choice that cannot be read (a malformed row, a revision that does not match) is not tried again: the step ends at once, as it did before a person could change a task's model", async () => {
    const generic = await dispatchWorld("MODEL_STALE");
    expect(await runDispatchOnce(generic.w.h.deps)).toMatchObject({ failed: 1 });
    expect(await generic.status()).toMatchObject({ status: "FAILED", error: "could not be checked" });
  });

  it("the tries are bounded: after the last the step ends with the sentence", async () => {
    const stale = await dispatchWorld("MODEL_STALE", true);
    for (let attempt = 0; attempt < DISPATCH_ATTEMPTS_MAX + 20 && (await stale.status()).status !== "FAILED"; attempt += 1) { stale.w.h.clock.advance(3600); await runDispatchOnce(stale.w.h.deps); }
    expect(await stale.status()).toMatchObject({ status: "FAILED", error: "could not be checked" });
  });
});
