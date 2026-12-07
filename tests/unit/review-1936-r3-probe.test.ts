// Re-review probe (round 3) for #1936: doubts left after the round 2 fixes. `it.fails` marks a probe that shows a gap in the code as it is (it passes once the gap is closed and must then become `it`).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, WorkflowSnapshotSchema, createWorkflowSnapshot, agentModelIdentity, type OrgId, type Principal } from "@agentx/contracts";
import { setTaskModelChange } from "../../packages/broker/src/core/task-flow/model-change.js";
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

describe("owner decision: the task's owner and People co-owners change its model; an admin who is not on the task may not", () => {
  it("a People co-owner may", async () => {
    const h = await seeded();
    expect((await setTaskModelChange(h.deps, { principal: person("co-owner", "Cole Owner"), companyRole: "member" } as never, taskId, body)).modelChange).toMatchObject({ by: "Cole Owner" });
  });
  it.fails("GAP: a company admin who is not on the task is refused and nothing is written (today it is allowed)", async () => {
    const h = await seeded();
    await expect(setTaskModelChange(h.deps, { principal: person("an-admin", "Ada Admin"), companyRole: "admin" } as never, taskId, body)).rejects.toThrow();
  });
  it.fails("GAP: a project admin who is not on the task is refused (today it is allowed)", async () => {
    const h = await seeded();
    h.deps.access.projectAdministers = async (principal) => principal.personId === "proj-admin";
    await expect(setTaskModelChange(h.deps, { principal: person("proj-admin", "Pat Project"), companyRole: "member" } as never, taskId, body)).rejects.toThrow();
  });
});

describe("the lighter flow's reviewer calls and a person's change for the code review", () => {
  it.fails("GAP: the checking model of the lighter flow is chosen with the task's change for code_review (today the change is not passed)", async () => {
    const h = await seeded();
    await setTaskModelChange(h.deps, { principal: person("task-owner", "Tara Owner"), companyRole: "member" } as never, taskId, body);
    const asked: unknown[] = [];
    h.deps.stepModels = { choose: async (request) => { asked.push(request.change); return { ok: true, step: { model: agentModelIdentity("claude-sonnet-5-5"), thinkingLevel: null, reason: "COMPANY_DEFAULT", sameModelAsChecked: false, route: { alias: "claude-sonnet-5-5", api: "anthropic-messages", catalog: "claude-sonnet-5-5" } } } as never; } };
    await checkingModelOf(h.deps, workspaceId);
    expect(asked[0]).toMatchObject({ job: "code_review", model: { modelId: "claude-opus-5-5" } });
  });
});

describe("the next-call bound's memo across the broker's 60 second check", () => {
  const ORG = "org_probe19363000000000" as OrgId;
  const OPUS = agentModelIdentity("claude-opus-5-5");
  const change = { mode: "one_job" as const, job: "build" as const, model: { provider: OPUS.provider, modelId: OPUS.modelId }, by: "Sam", at: "2026-12-07T11:00:00.000Z" };
  const quote = (scale: number) => ({ model: { provider: "bedrock", modelId: "served" }, source: { kind: "company_key" as const, id: "k", name: "Company AI", provider: "bedrock", connectionRevision: "1" },
    ref: { authority: "gateway" as const, version: "1", hash: "a".repeat(64), fetchedAt: "2026-12-07T11:59:00.000Z" }, expiresAt: "2026-12-07T13:05:00.000Z",
    rates: { input: 3_000_000 * scale, output: 15_000_000 * scale, cacheRead: 300_000 * scale, cacheWrite: 3_750_000 * scale } });

  it("a bound read while the check is out of date leaves the changed job out; within the memo the same low bound is given after the check is fresh and the dispatcher runs the dearer model", async () => {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG, ["claude-sonnet-5-5", "claude-opus-5-5"]);
    let clock = Date.parse("2026-12-07T12:00:00.000Z");
    const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: ORG }), now: () => new Date(clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => clock });
    await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: DEFAULT_MODEL_RULES, pins: {}, by: "person-priya", at: "2026-12-06T00:00:00.000Z" }));
    await choice.stepModels.choose({ stage: "build" });
    const defaultRoute = async () => ({ alias: "claude-sonnet-5-5", api: "anthropic-messages" as const, catalog: "claude-sonnet-5-5" });
    const bound = nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (_c: string, alias: string) => quote(alias === "claude-opus-5-5" ? 5 : 1), defaultRoute })!;
    const fresh = (await nextCallReaderOver({ store, now: () => new Date(clock), rateQuote: async (_c: string, alias: string) => quote(alias === "claude-opus-5-5" ? 5 : 1), defaultRoute })!(ORG, "web", change))!;
    clock += 61_000; // the broker's check is now out of date (e.g. a retry or an after-booking reading)
    const stale = (await bound(ORG, "web", change))!;
    expect(stale).toBeLessThan(fresh);
    clock += 1_000;
    await choice.stepModels.choose({ stage: "build" }); // the broker checks again before its next hand-off
    const dispatcher = dispatcherStoredAgentModelChoice({ store, companyId: ORG, now: () => clock, defaultRoute, log: () => undefined });
    expect(await dispatcher.choose({ stage: "build", change })).toMatchObject({ ok: true, step: { model: { modelId: "claude-opus-5-5" } } });
    // The same reader, within its 60 second memo, still says the low bound: the pre-call check sees less than the call can cost.
    expect(await bound(ORG, "web", change)).toBe(stale);
  });
});
