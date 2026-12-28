// OP-FIX-PROOFWORDS 1227 (item 6): the line on why a design is approved with an open blocker. The form took 500 characters and the gate (`blockerReasonLine`: it goes on the pull request's Proof line) 200, so a reason of 201 to 500
// characters was refused AFTER it was typed. Now the form stops at what the gate takes, and what the gate takes is unchanged (never loosened). A high risk reason with no blocker stays at 500, as the gate takes it.
import { describe, expect, it, vi } from "vitest";
import { WorkflowSnapshotSchema, createWorkflowSnapshot, approvalFieldAsInputField, type ActionDescription } from "@agentx/contracts";
import { actionsFor, approvalInputsOf, describeAction, performRegistryAction, type ActionCaller, type ActionEnv, type PlanHost } from "../../packages/broker/src/core/task-actions/index.js";
import { BLOCKER_REASON_MAX, APPROVAL_REASON_MAX, designApprovalReason } from "../../packages/broker/src/core/design-review/approval.js";
import { OWNER_KEY, NOW, TASK_ID, seed, taskOf, type Seeded } from "../support/task-actions-world.js";

const ownerCaller = (world: Seeded): ActionCaller => ({ ...world.h.owner, companyRole: undefined });
const waiting = () => {
  const base = createWorkflowSnapshot({ taskId: TASK_ID, ownerId: OWNER_KEY, now: NOW, definitionVersion: "1.1.0" });
  const plan = { id: "plan-1", type: "plan", version: 1, sha256: "a".repeat(64), producer: "agentx-worker-untrusted", objectKey: `tasks/${TASK_ID}/plan-1.md`, createdAt: NOW };
  return WorkflowSnapshotSchema.parse({ ...base, stage: "PLAN_REVIEW", state: "WAITING", revision: 4, artifacts: [plan] });
};
const hostOf = (facts: object) => {
  const decide = vi.fn(async () => ({ status: "decided" as const }));
  const plan: PlanHost = { facts: async () => ({ risk: "low", riskReasons: [], reasonRequired: false, ...facts }), decide };
  return { plan, decide };
};
const okOf = (description: ActionDescription) => { expect(description.status).toBe("ok"); return description as Extract<ActionDescription, { status: "ok" }>; };
const reasonOf = (description: Extract<ActionDescription, { status: "ok" }>) => description.spec.fields.find((field) => field.id === "reason");

describe("the form of an approval stops at the length the gate takes", () => {
  it("an open blocker's reason: the inputs, the registry's form and the card's form all say 200", async () => {
    const facts = { reasonRequired: true };
    expect(approvalInputsOf(undefined, facts as never).find((input) => input.id === "reason")).toMatchObject({ maxChars: BLOCKER_REASON_MAX });
    const world = await seed({ workflow: waiting() });
    const { plan } = hostOf(facts);
    const env: ActionEnv = { deps: world.h.deps, options: {}, plan };
    const binding = { revision: 4, digest: "a".repeat(64) };
    expect((await actionsFor(env, ownerCaller(world), await taskOf(world.h))).map((offer) => offer.id)).toContain("plan.approve");
    const field = reasonOf(okOf(await describeAction(env, ownerCaller(world), { actionId: "plan.approve", taskId: TASK_ID, binding })));
    expect(field).toMatchObject({ kind: "text", max: BLOCKER_REASON_MAX, required: true });
    const card = approvalInputsOf(undefined, facts as never).filter((input) => input.id === "reason").map((input) => approvalFieldAsInputField(input));
    expect(card[0]).toMatchObject({ kind: "text", max: BLOCKER_REASON_MAX });
  });

  it("the form's limit is the gate's: a line the form takes is a reason the gate takes, and one past it is refused by both", () => {
    const fits = "x".repeat(BLOCKER_REASON_MAX);
    expect(designApprovalReason({ openBlockers: 1, blockerReason: fits })).toMatchObject({ ok: true, proofReason: fits });
    expect(designApprovalReason({ openBlockers: 1, blockerReason: `${fits}x` })).toEqual({ ok: false, code: "reason_required" });
  });

  it("a high risk reason with no blocker open keeps what the gate takes there (500), and the other forms keep theirs", async () => {
    const facts = { risk: "high", reasonRequired: false };
    expect(approvalInputsOf({ decidesHighRisk: true }, facts as never).find((input) => input.id === "reason")).toMatchObject({ maxChars: APPROVAL_REASON_MAX });
    expect(designApprovalReason({ openBlockers: 0, risk: "high", blockerReason: "y".repeat(APPROVAL_REASON_MAX) })).toMatchObject({ ok: true });
    const world = await seed({ workflow: waiting() });
    const env: ActionEnv = { deps: world.h.deps, options: {}, plan: hostOf({}).plan };
    const changes = okOf(await describeAction(env, ownerCaller(world), { actionId: "plan.request-changes", taskId: TASK_ID, binding: { revision: 4, digest: "a".repeat(64) } }));
    expect(reasonOf(changes)).toMatchObject({ max: 500 });
  });

  it("a card's field with no limit of its own keeps the form's wide limit, and a typed reason at the limit is passed on whole", async () => {
    expect(approvalFieldAsInputField({ id: "reason", kind: "text", label: "A line on why", required: true })).toMatchObject({ max: 3_000 });
    const world = await seed({ workflow: waiting() });
    const { plan, decide } = hostOf({ reasonRequired: true });
    const env: ActionEnv = { deps: world.h.deps, options: {}, plan };
    const binding = { revision: 4, digest: "a".repeat(64) };
    const typed = "z".repeat(BLOCKER_REASON_MAX);
    const result = await performRegistryAction(env, ownerCaller(world), { actionId: "plan.approve", taskId: TASK_ID, binding, requestKey: "blocker-reason-1227", via: "slack", values: { reason: typed } });
    expect(result).toEqual({ status: "started" });
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ reason: typed }));
  });
});

