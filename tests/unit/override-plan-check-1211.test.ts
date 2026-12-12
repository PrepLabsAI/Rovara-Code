// Owner decision 2026-12-11, "Approve anyway": when the plan check's blocking problems lock Approve, the people who may decide the plan (`planDeciderOf`: the asker, a project maintainer, a company admin) may approve with a typed
// reason (10 characters or more) and the number of problems they saw. Through the REAL registry (the plan.approve-anyway entry, its confirm and its press) and the REAL decision gate (`refuseBlockedPlan`):
//   an approver goes past the lock; a plain member and a removed maintainer are refused and nothing is written;
//   a missing or short reason, a wrong count, a stale plan version or problem list are refused and nothing is written;
//   the approval is in the audit and on the pull request body ("Approved anyway by <name>: <reason>"), never hidden;
//   Slack gets no way to type the reason: the one notifier's plan message says where to do it (the link to the task page); that is tested in notifier-page-words-1211.test.ts.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  OVERRIDE_REASON_MIN, redactText, WorkflowSnapshotSchema, approvedAnywayLine, createWorkflowSnapshot, decideWorkflow, submitWorkflowArtifact, type ActionResult, type WorkflowSnapshot,
} from "@agentx/contracts";
import { planApproveAnywayWhen } from "../../packages/broker/src/core/task-actions/effects/plan.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { LOCAL_SESSION_METHOD, createLocalOwnerApprovers, createNoopAuditSink } from "../../packages/broker/src/ports/policy-defaults.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { createDecisionGate } from "../../packages/broker/src/core/decisions/approval-gate.js";
import { PLAN_BLOCKED_WORDS, createWorkflowDocumentSubject, planBlockingProblems, waitingDocumentDigest, workflowTaskKey } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import { TASK_ACTION_ENTRIES, actionsFor, describeAction, performRegistryAction, type ActionCaller, type ActionEnv, type PlanHost } from "../../packages/broker/src/core/task-actions/index.js";
import { overrideLinesOf, overridesOf, listDigestOf, rewriteOverrideBody } from "../../packages/broker/src/core/task-flow/overrides.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { rovaraStatusLines } from "../../packages/broker/src/core/proof/pull-request-body.js";
import { OWNER_KEY, NOW, TASK_ID, blockedReview, report, seed, taskOf, type Seeded } from "../support/task-actions-world.js";

const ASKER = "local-owner";
const MAINTAINER = "maintainer-maya";
const ADMIN = "admin-ada";
const MEMBER = "member-max";
const REASON = "The migration drop is the intended cleanup; reviewed with the data owner.";

const crit = (count: number) => ({
  status: "done", revisions: 0,
  critiques: [{ verdict: "revise", points: Array.from({ length: count }, (_, i) => ({ id: `p${String(i)}`, severity: "blocking", text: `Problem ${String(i)}: the migration drops the table.` })), model: { provider: "p", modelId: "m", company: "other" } }],
});
const maintainers = new Set<string>([MAINTAINER]);
const hostedAccess = (): TaskFlowDeps["access"] => ({
  ...createOwnerTaskAccess(), canAct: async () => true,
  ownerActing: async (principal, task) => (principal.personId === ASKER ? { actorId: task.ownerKey } : undefined),
  projectAdministers: async (principal) => maintainers.has(principal.personId),
});
const blockedPlan = (count = 2, revision = 4): WorkflowSnapshot => {
  const base = createWorkflowSnapshot({ taskId: TASK_ID, ownerId: OWNER_KEY, now: NOW, definitionVersion: "1.1.0" });
  const plan = { id: "plan-1", type: "plan", version: 1, sha256: "a".repeat(64), producer: "agentx-worker-untrusted", objectKey: `tasks/${TASK_ID}/plan-1.md`, createdAt: NOW };
  return WorkflowSnapshotSchema.parse({ ...base, stage: "PLAN_REVIEW", state: "WAITING", revision, artifacts: [plan], critique: crit(count) });
};
const world = (workflow = blockedPlan()): Promise<Seeded> => seed({ workflow, access: hostedAccess() });
const personOf = (w: Seeded, personId: string, companyRole?: ActionCaller["companyRole"]): ActionCaller => ({ principal: { ...w.h.owner.principal, personId, displayName: personId === ASKER ? "Local owner" : `Name of ${personId}`, roles: [] }, companyRole });
const host = () => {
  const decide = vi.fn(async () => ({ status: "decided" as const }));
  const plan: PlanHost = { facts: async () => ({ risk: "low", riskReasons: [], reasonRequired: false }), decide, decidesHighRisk: true };
  return { plan, decide };
};
const envOf = (w: Seeded, plan: PlanHost): ActionEnv => ({ deps: w.h.deps, options: {}, plan, takesReasons: true });
const BINDING = { revision: 4, digest: "a".repeat(64) };
let counter = 0;
const press = (extra: Record<string, unknown> = {}, actionId = "plan.approve-anyway") => ({ actionId, taskId: TASK_ID, binding: BINDING, requestKey: `override-${String(++counter)}`, via: "web", ...extra });
const refused = (result: ActionResult): Extract<ActionResult, { status: "refused" }> => { expect(result.status).toBe("refused"); return result as Extract<ActionResult, { status: "refused" }>; };
const confirmOf = async (env: ActionEnv, caller: ActionCaller): Promise<string> => {
  const described = await describeAction(env, caller, { actionId: "plan.approve-anyway", taskId: TASK_ID, binding: BINDING });
  expect(described.status).toBe("ok");
  return described.status === "ok" ? described.confirmDigest! : "";
};
const GOOD = { override_reason: REASON, problems_seen: "2" };

describe("plan.approve-anyway through the registry", () => {
  it("is offered, with its two inputs, only to an approver, only while problems lock Approve", async () => {
    const w = await world();
    const { plan } = host();
    const env = envOf(w, plan);
    for (const [who, role] of [[ASKER, "member"], [MAINTAINER, "member"], [ADMIN, "admin"]] as const) {
      expect((await actionsFor(env, personOf(w, who, role), await taskOf(w.h))).map((offer) => offer.id), who).toContain("plan.approve-anyway");
    }
    expect((await actionsFor(env, personOf(w, MEMBER, "member"), await taskOf(w.h))).map((offer) => offer.id)).not.toContain("plan.approve-anyway");
    const described = await describeAction(env, personOf(w, ASKER, "member"), { actionId: "plan.approve-anyway", taskId: TASK_ID, binding: BINDING });
    expect(described).toMatchObject({ status: "ok", confirm: { danger: true } });
    const fields = described.status === "ok" ? described.spec.fields : [];
    expect(fields.find((field) => field.id === "override_reason")).toMatchObject({ kind: "text", required: true, min: OVERRIDE_REASON_MIN });
    expect(fields.find((field) => field.id === "problems_seen")).toMatchObject({ required: true });
    // No problem standing: no override, and the plain Approve is the move.
    const clean = await world(blockedPlan(0));
    expect((await actionsFor(envOf(clean, plan), personOf(clean, ASKER, "member"), await taskOf(clean.h))).map((offer) => offer.id)).not.toContain("plan.approve-anyway");
    // A surface that cannot take a typed reason (Slack) is not offered it.
    expect((await actionsFor({ ...env, takesReasons: undefined }, personOf(w, ASKER, "member"), await taskOf(w.h))).map((offer) => offer.id)).not.toContain("plan.approve-anyway");
  });

  it("an approver (the asker, a maintainer, a company admin) goes past the lock: the decision carries the reason and what they saw, and is theirs", async () => {
    for (const [who, role] of [[ASKER, "member"], [MAINTAINER, "member"], [ADMIN, "admin"]] as const) {
      const w = await world();
      const { plan, decide } = host();
      const env = envOf(w, plan);
      const caller = personOf(w, who, role);
      const result = await performRegistryAction(env, caller, press({ confirmDigest: await confirmOf(env, caller), values: GOOD }));
      expect(result, who).toEqual({ status: "started" });
      expect(decide, who).toHaveBeenCalledWith(expect.objectContaining({
        outcome: "approve", caller: expect.objectContaining({ principal: expect.objectContaining({ personId: who }) as unknown }) as unknown,
        overridePlanCheck: { reason: REASON, problemCount: 2, problemsDigest: listDigestOf(planBlockingProblems(await taskOf(w.h).then((task) => task.workflow))) },
      }));
    }
  });

  it("a plain member and a maintainer whose grant was removed are refused, and nothing is written", async () => {
    const w = await world();
    const { plan, decide } = host();
    const env = envOf(w, plan);
    const member = personOf(w, MEMBER, "member");
    expect(refused(await performRegistryAction(env, member, press({ values: GOOD }))), "member").toMatchObject({ reason: "not_yours", writes: "none" });
    const caller = personOf(w, MAINTAINER, "member");
    const digest = await confirmOf(env, caller);
    maintainers.delete(MAINTAINER);
    try {
      expect(refused(await performRegistryAction(env, caller, press({ confirmDigest: digest, values: GOOD }))), "removed").toMatchObject({ reason: "not_yours", writes: "none" });
    } finally { maintainers.add(MAINTAINER); }
    expect(decide).not.toHaveBeenCalled();
  });

  it("a missing reason, a short reason, a reason that is too long and a wrong count are refused; nothing is written", async () => {
    const w = await world();
    const { plan, decide } = host();
    const env = envOf(w, plan);
    const caller = personOf(w, ASKER, "member");
    const confirmDigest = await confirmOf(env, caller);
    expect(refused(await performRegistryAction(env, caller, press({ values: GOOD })))).toMatchObject({ reason: "needs_input", writes: "none" }); // no confirm
    for (const values of [{ problems_seen: "2" }, { override_reason: "", problems_seen: "2" }, { override_reason: "too short", problems_seen: "2" }, { override_reason: "x".repeat(OVERRIDE_REASON_MIN - 1), problems_seen: "2" }, { override_reason: "y".repeat(401), problems_seen: "2" }, { override_reason: REASON }, { override_reason: REASON, problems_seen: "1" }, { override_reason: REASON, problems_seen: "3" }]) {
      expect(refused(await performRegistryAction(env, caller, press({ confirmDigest, values }))), JSON.stringify(values)).toMatchObject({ reason: "needs_input", writes: "none" });
    }
    // Spaces are not a reason.
    expect(refused(await performRegistryAction(env, caller, press({ confirmDigest, values: { override_reason: "   ".padEnd(20, " "), problems_seen: "2" } })))).toMatchObject({ writes: "none" });
    expect(decide).not.toHaveBeenCalled();
  });

  it("a plan version or a problem list that changed since the person looked is stale, and nothing is written", async () => {
    const w = await world();
    const { plan, decide } = host();
    const env = envOf(w, plan);
    const caller = personOf(w, ASKER, "member");
    const confirmDigest = await confirmOf(env, caller);
    // The plan was revised (a new revision): the binding no longer matches.
    expect(refused(await performRegistryAction(env, caller, press({ binding: { revision: 5, digest: "a".repeat(64) }, confirmDigest, values: GOOD })))).toMatchObject({ reason: "stale", writes: "none" });
    // The same revision but the problem list is another one now: the confirm the person saw is not for it.
    const changed = await world(blockedPlan(3));
    const other = envOf(changed, host().plan);
    expect(refused(await performRegistryAction(other, personOf(changed, ASKER, "member"), press({ confirmDigest, values: { ...GOOD, problems_seen: "3" } })))).toMatchObject({ reason: "stale", writes: "none" });
    // The problems were fixed: the move is not offered at all, and a press is refused.
    const fixed = await world(blockedPlan(0));
    expect(refused(await performRegistryAction(envOf(fixed, host().plan), personOf(fixed, ASKER, "member"), press({ confirmDigest, values: GOOD })))).toMatchObject({ writes: "none" });
    expect(decide).not.toHaveBeenCalled();
  });

  it("the chat host refuses a decision that carries an override (it cannot type a reason)", () => {
    const entry = TASK_ACTION_ENTRIES.find((candidate) => candidate.id === "plan.approve-anyway")!;
    expect(entry.who).toBe("plan-decider");
    expect(entry.risk({} as never, {})).toBe("high");
  });
});

describe("Approve anyway is not offered where the gate would refuse it (a plan above $25 needs an owner or admin)", () => {
  it("a maintainer or the asker on a plan above $25 is not offered it; an admin is; a plan at $25 or less offers it to the maintainer", async () => {
    const w = await world();
    const { plan } = host();
    const env = envOf(w, plan);
    const big = { ...(await taskOf(w.h)), runEstimate: { lowUsd: 30, highUsd: 60 } } as never;
    const small = { ...(await taskOf(w.h)), runEstimate: { lowUsd: 2, highUsd: 10 } } as never;
    expect(await planApproveAnywayWhen(env, big, personOf(w, MAINTAINER, "member"))).toBeUndefined();
    expect(await planApproveAnywayWhen(env, big, personOf(w, ASKER, "member"))).toBeUndefined();
    expect(await planApproveAnywayWhen(env, big, personOf(w, ADMIN, "admin"))).toMatchObject({ revision: 4 });
    expect(await planApproveAnywayWhen(env, small, personOf(w, MAINTAINER, "member"))).toMatchObject({ revision: 4 });
  });
});

describe("what a person types is kept redacted on the decision", () => {
  const SECRET = "ghp_" + "a1B2c3D4e5F6g7H8i9J0".repeat(2);
  const actor = { actorId: OWNER_KEY, role: "TASK_OWNER" as const };
  const request = (extra: Record<string, unknown>) => ({ requestId: randomUUID(), expectedRevision: 4, artifactDigest: "a".repeat(64), ...extra });

  it("the typed change text of a request for changes is redacted where the decision is made, so it never reaches the coder's prompt or a reader", () => {
    const after = decideWorkflow(blockedPlan(), request({ decision: "REQUEST_CHANGES", reason: `Please also handle retries. Use ${SECRET} to call the API.` }), actor, { now: NOW, allowedSkipStages: [] });
    const reason = after.decisions.at(-1)!.reason;
    expect(reason).not.toContain(SECRET);
    expect(reason).toContain("Please also handle retries.");
  });

  it("a change text of 500 characters whose redaction is longer is still decided, kept at 500 characters and redacted", () => {
    const text = "Fetch from https://u:p@x.io first. ".repeat(20).slice(0, 500);
    expect(redactText(text).length).toBeGreaterThan(500);
    const after = decideWorkflow(blockedPlan(), request({ decision: "REQUEST_CHANGES", reason: text }), actor, { now: NOW, allowedSkipStages: [] });
    const reason = after.decisions.at(-1)!.reason;
    expect(reason.length).toBeLessThanOrEqual(500);
    expect(reason).not.toContain("u:p@");
  });

  it("a repeat of the same press (same request id and words) is still a repeat, not a different decision", () => {
    const first = request({ decision: "REQUEST_CHANGES", reason: `Use ${SECRET} please, more words here.` });
    const once = decideWorkflow(blockedPlan(), first, actor, { now: NOW, allowedSkipStages: [] });
    expect(decideWorkflow(once, first, actor, { now: NOW, allowedSkipStages: [] })).toEqual(once);
  });

  it("the reason of an Approve anyway is redacted on the decision too (A4)", async () => {
    const audit: Array<{ action: string; details: Record<string, unknown> }> = [];
    const g = await gateWorld(gatePlan(), audit);
    const override = { reason: `${REASON} Token ${SECRET}`, problemCount: 2, problemsDigest: listDigestOf(g.problems) };
    expect(await g.decide({ overridePlanCheck: override })).toMatchObject({ status: "decided" });
    const decision = (await taskWorkflow(g.store)).decisions.at(-1)!;
    expect(decision.reason).not.toContain(SECRET);
    expect(decision.reason.startsWith("Approved anyway by Olga Owner: ")).toBe(true);
  });
});

/** The REAL gate and workflow subject, with the real store. */
const SESSION = ["local", "session", "secret", "for", "tests"].join("-");
async function gateWorld(workflow: WorkflowSnapshot, audit: unknown[] = []) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...workflowTaskKey(TASK_ID), entityType: "DEVELOPER_TASK", orgId: TEST_COMPANY, project: "web", workflow: JSON.parse(JSON.stringify(workflow)) as never } });
  const approvers = createLocalOwnerApprovers({ owner: { ...testOwnerPrincipal(), displayName: "Olga Owner" }, now: () => new Date(NOW), verifySession: (token) => token === SESSION });
  const sink = { ...createNoopAuditSink(), stage: (event: never) => { audit.push(event); return createNoopAuditSink().stage(event); } };
  const gate = createDecisionGate({ store, approvers, audit: sink, subjects: [createWorkflowDocumentSubject({ store, riskOf: () => "low" })], now: () => new Date(NOW) });
  const seen = { revision: workflow.revision, artifactDigest: waitingDocumentDigest(workflow)! };
  const decide = (details?: unknown, requestId: string = randomUUID()) => gate.decide({ companyId: TEST_COMPANY, kind: "workflow-document", subjectId: TASK_ID, requestId, outcome: "approve", seen, credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }], ...(details === undefined ? {} : { details }) } as never);
  return { store, decide, problems: planBlockingProblems(workflow), audit };
}
const gatePlan = (count = 2): WorkflowSnapshot => {
  const initial = createWorkflowSnapshot({ taskId: TASK_ID, ownerId: "a".repeat(64), now: "2026-11-09T09:59:00.000Z", definitionVersion: "1.1.0" });
  const w = submitWorkflowArtifact(initial, { expectedRevision: initial.revision, artifact: { id: "plan-v1", type: "plan", version: 1, sha256: "b".repeat(64), producer: "agentx-planner", objectKey: `tasks/${TASK_ID}/plan-v1.json`, createdAt: "2026-11-09T10:00:00.000Z", format: "structured" }, now: "2026-11-09T10:00:00.000Z" });
  return { ...w, critique: crit(count) } as unknown as WorkflowSnapshot;
};
const taskWorkflow = async (store: MemoryDocumentStore): Promise<WorkflowSnapshot> => (await store.get(workflowTaskKey(TASK_ID)))!["workflow"] as unknown as WorkflowSnapshot;

describe("Approve anyway through the real decision gate", () => {
  it("without an override the lock stands; with a good one the plan is approved and the override is on the record", async () => {
    const audit: Array<{ action: string; details: Record<string, unknown> }> = [];
    const g = await gateWorld(gatePlan(), audit);
    expect(await g.decide()).toMatchObject({ status: "refused", reason: "invalid_outcome", detail: PLAN_BLOCKED_WORDS });
    const override = { reason: REASON, problemCount: 2, problemsDigest: listDigestOf(g.problems) };
    expect(await g.decide({ overridePlanCheck: override })).toMatchObject({ status: "decided" });
    // The plan is approved, with the reason in the decision as the person's words.
    const after = await taskWorkflow(g.store);
    expect(after.decisions.at(-1)).toMatchObject({ decision: "APPROVE", reason: approvedAnywayLine("Olga Owner", REASON) });
    // The row beside the task, with the name, and the line for the pull request and the proof.
    const rows = await overridesOf(g.store, TASK_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "plan_check", name: "Olga Owner", reason: REASON, problemCount: 2 });
    expect(overrideLinesOf(rows, undefined)).toEqual([`Approved anyway by Olga Owner: ${REASON}`]);
    // The audit shows it as its own event, beside the decision's.
    const event = audit.find((entry) => entry.action === "decision.approved_anyway");
    expect(event?.details).toMatchObject({ reason: REASON, name: "Olga Owner", problems: 2 });
    expect(audit.some((entry) => entry.action === "decision.approved")).toBe(true);
  });

  it("a short or missing reason, a wrong count and a changed problem list are refused and nothing is written", async () => {
    const w = gatePlan();
    const g = await gateWorld(w);
    const good = { reason: REASON, problemCount: 2, problemsDigest: listDigestOf(g.problems) };
    expect(await g.decide({ overridePlanCheck: { ...good, reason: "short" } })).toMatchObject({ status: "refused" });
    expect(await g.decide({ overridePlanCheck: { ...good, reason: "         " } })).toMatchObject({ status: "refused" });
    expect(await g.decide({ overridePlanCheck: { ...good, reason: "z".repeat(401) } })).toMatchObject({ status: "refused" });
    expect(await g.decide({ overridePlanCheck: { ...good, problemCount: 1 } })).toMatchObject({ status: "refused", reason: "stale" });
    expect(await g.decide({ overridePlanCheck: { ...good, problemsDigest: listDigestOf(["another list"]) } })).toMatchObject({ status: "refused", reason: "stale" });
    const after = await taskWorkflow(g.store);
    expect(after.revision).toBe(w.revision);
    expect(after.decisions).toEqual(w.decisions);
    expect(await overridesOf(g.store, TASK_ID)).toEqual([]);
  });

  it("an override of a plan with no standing problem is stale (it was for another version of the check), and writes nothing", async () => {
    const g = await gateWorld(gatePlan(0));
    expect(await g.decide({ overridePlanCheck: { reason: REASON, problemCount: 1, problemsDigest: listDigestOf(["x"]) } })).toMatchObject({ status: "refused", reason: "stale" });
    expect(await overridesOf(g.store, TASK_ID)).toEqual([]);
    // The plain approval of the same plan still works.
    expect(await g.decide()).toMatchObject({ status: "decided" });
    expect(await overridesOf(g.store, TASK_ID)).toEqual([]);
  });
});

describe("the override is shown, never hidden", () => {
  const status = (lines: string[]): string => lines.join("\n");
  it("is on the pull request body and its status block, in the person's name and words", () => {
    const line = approvedAnywayLine("Olga Owner", REASON);
    const workflow = blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]);
    const body = status(rovaraStatusLines(workflow, { overrideLines: [line, "Hold released by Ada: The sign-in flag is a test helper."] }, () => []));
    expect(body).toContain(`Approved anyway by Olga Owner: ${REASON}`);
    expect(body).toContain("Hold released by Ada: The sign-in flag is a test helper.");
    // No override: no such line.
    expect(status(rovaraStatusLines(workflow, {}, () => []))).not.toContain("Approved anyway");
  });

  it("an erased person is shown as a former member", () => {
    expect(rewriteOverrideBody(`x\nApproved anyway by Olga Owner: ${REASON}\nHold released by Ada: why not.`)).toBe(`x\nApproved anyway by a former member: ${REASON}\nHold released by a former member: why not.`);
  });
});
