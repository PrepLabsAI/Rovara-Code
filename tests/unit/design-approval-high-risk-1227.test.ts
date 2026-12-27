// SMOKE-1227 (seen on prod): a HIGH risk design with no open blocker could not be approved on the web. The page asked for a REQUIRED line on why (the plan's rule for a high risk document the host decides) and the design's own rule then
// refused ANY typed reason when no blocker was open ("A reason is taken only when a blocker is open."), so blank was refused by the page and a reason by the server.
// ONE rule now (`designApprovalReason`), read by the gate (every door ends there) and, for the form, by the web's door:
//   - a blocker is open: a one-line reason is required and is the Proof line's (as before); at high risk the same line is also the approval's own reason;
//   - no blocker and the design is HIGH risk (the broker's own grade, never a client's): a typed reason is accepted and kept as the approval's reason, never as a blocker's, and no blocker line reaches the pull request's Proof section;
//   - no blocker and low or medium risk: a typed reason is still refused, and the web's fixed words are still ignored.
// These tests go through the REAL web door (describe, then press) on the real approval gate, on a design the design review ran for.
import { describe, expect, it } from "vitest";
import { agentXError, type ActionResult, type WorkflowSnapshot } from "@agentx/contracts";
import { designApprovalProofLine, designApprovalReason, typedApprovalReason, WEB_APPROVAL_REASON, DESIGN_REASON_NOT_ALLOWED_MESSAGE } from "../../packages/broker/src/core/design-review/approval.js";
import { designApprovalKey, designApprovalRecordItems } from "../../packages/broker/src/core/design-review/decision.js";
import { designApproveItem, designCardFactsOf } from "../../packages/broker/src/core/design-review/card-source.js";
import { loadDesignProof } from "../../packages/broker/src/core/design-review/design-proof.js";
import { designProofLine } from "../../packages/broker/src/core/design-review/proof-line.js";
import { webPlanHostFor } from "../../packages/broker/src/core-host/task-action-routes.js";
import type { CoreRuntime } from "../../packages/broker/src/core-host/core-runtime.js";
import type { CoreDevWiring } from "../../packages/broker/src/core-host/dev-routes.js";
import { describeAction, performRegistryAction, type ActionCaller, type ActionEnv } from "../../packages/broker/src/core/task-actions/index.js";
import { LOCAL_SESSION_METHOD } from "../../packages/broker/src/ports/policy-defaults.js";
import { COMPANY, newRequestId } from "../support/task-flow-harness.js";
import { SESSION, answerRound, makeGate, mintKeys, nextJob, taskOf, toRound, waitingWithBlocker, world, type World } from "../support/design-review-flow-world.js";

describe("the one rule on a typed reason when a design is approved", () => {
  it("high risk, no blocker: the reason is accepted and is the approval's own, never a blocker's", () => {
    expect(designApprovalReason({ openBlockers: 0, risk: "high", blockerReason: "Reviewed the auth change with the security lead." })).toEqual({ ok: true, approvalReason: "Reviewed the auth change with the security lead." });
    expect(designApprovalProofLine(0, "Reviewed the auth change with the security lead.")).toBeUndefined();
  });

  it("high risk, no blocker: the fixed web words are no reason (the gate takes a design without one, as it takes a high risk plan); an empty one is refused", () => {
    expect(designApprovalReason({ openBlockers: 0, risk: "high", blockerReason: WEB_APPROVAL_REASON })).toEqual({ ok: true });
    expect(designApprovalReason({ openBlockers: 0, risk: "high" })).toEqual({ ok: true });
    expect(designApprovalReason({ openBlockers: 0, risk: "high", blockerReason: "" })).toEqual({ ok: false, code: "reason_required" });
  });

  it("high risk, no blocker: whatever the form takes is taken (500 characters, several lines), kept as one line; a blocker's line stays within its 200", () => {
    expect(designApprovalReason({ openBlockers: 0, risk: "high", blockerReason: "x".repeat(500) })).toEqual({ ok: true, approvalReason: "x".repeat(500) });
    expect(designApprovalReason({ openBlockers: 0, risk: "high", blockerReason: " Read it twice.\r\n\nThe lead\u2028agrees.\u200b " })).toEqual({ ok: true, approvalReason: "Read it twice. The lead agrees." });
    expect(designApprovalReason({ openBlockers: 0, risk: "high", blockerReason: "x".repeat(501) })).toEqual({ ok: false, code: "reason_required" });
    expect(designApprovalReason({ openBlockers: 0, risk: "high", blockerReason: "\n\u200b" })).toEqual({ ok: false, code: "reason_required" });
    expect(designApprovalReason({ openBlockers: 1, risk: "high", blockerReason: "x".repeat(201) })).toEqual({ ok: false, code: "reason_required" });
  });

  it("low or medium risk (or a risk nobody gave), no blocker: a typed reason is still refused, so nothing is smuggled onto a clean approval", () => {
    for (const risk of ["low", "medium", undefined] as const) {
      expect(designApprovalReason({ openBlockers: 0, risk, blockerReason: "Looks fine to me" }), String(risk)).toEqual({ ok: false, code: "reason_not_allowed" });
      expect(designApprovalReason({ openBlockers: 0, risk, blockerReason: WEB_APPROVAL_REASON }), String(risk)).toEqual({ ok: true });
    }
  });

  it("a blocker open: as before, and at high risk one reason serves both (the blocker's line and the approval's)", () => {
    expect(designApprovalReason({ openBlockers: 2, risk: "medium", blockerReason: "Tracked in the follow-up." })).toEqual({ ok: true, proofReason: "Tracked in the follow-up." });
    expect(designApprovalReason({ openBlockers: 2, risk: "high", blockerReason: "Tracked in the follow-up." })).toEqual({ ok: true, proofReason: "Tracked in the follow-up.", approvalReason: "Tracked in the follow-up." });
    expect(designApprovalReason({ openBlockers: 2, risk: "high", blockerReason: WEB_APPROVAL_REASON })).toEqual({ ok: false, code: "reason_required" });
    expect(designApprovalReason({ openBlockers: 2, risk: "high" })).toEqual({ ok: false, code: "reason_required" });
  });

  it("the web's fixed words are the one thing that is no typed reason", () => {
    expect(typedApprovalReason(WEB_APPROVAL_REASON)).toBeUndefined();
    expect(typedApprovalReason("Approved.")).toBe("Approved.");
  });
});

// ── the real door ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const caller = (w: World): ActionCaller => ({ principal: w.h.owner.principal, companyRole: "owner" });

/** The web's own plan host (`webPlanHostFor`) over the real approval gate: its facts are the card's (read from the stored design review), its decision is the old workflow-decision call, which ends at the gate. */
async function doorOf(w: World): Promise<{ env: ActionEnv; workflow: WorkflowSnapshot; digest: string }> {
  const workflow = (await taskOf(w)).workflow;
  const digest = workflow.artifacts.filter((artifact) => artifact.type === "design").at(-1)!.sha256;
  const review = designCardFactsOf(workflow.designReview!, []);
  const item = designApproveItem({ subjectId: w.taskId, taskId: w.taskId, project: "payments", title: "Retry payments", createdAt: "2026-12-27T10:00:00.000Z", contentVersion: digest, binding: { revision: workflow.revision, artifactDigest: digest }, openPath: `/app/tasks/${w.taskId}`, revealMoney: true, files: [], review });
  const gate = makeGate(w);
  const wiring = {
    decisions: { sources: { list: async () => [item], locks: async () => ({}) } },
    workflowDecision: async (_caller: unknown, taskId: string, request: { requestId: string; decision: string; expectedRevision: number; artifactDigest?: string; reason?: string }) => {
      const outcome = request.decision === "APPROVE" ? "approve" : request.decision === "REJECT" ? "reject" : "request_changes";
      const result = await gate.decide({ companyId: COMPANY, kind: "workflow-document", subjectId: taskId, requestId: request.requestId, outcome, seen: { revision: request.expectedRevision, artifactDigest: request.artifactDigest! }, credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }], ...(request.reason === undefined ? {} : { reason: request.reason }), details: { via: "PAGE" } });
      if (result.status === "refused") throw agentXError("CONFIG_INVALID", result.detail, { said: result.detail });
    },
  } as unknown as CoreDevWiring;
  const runtime = { companyId: COMPANY, flow: { deps: w.h.deps } } as unknown as CoreRuntime;
  const plan = webPlanHostFor({ runtime, wiring, deployed: { principal: w.h.owner.principal, webApp: true } as never });
  return { env: { deps: w.h.deps, options: {}, plan: plan!, takesReasons: true }, workflow, digest };
}
const pressOf = (w: World, d: { workflow: WorkflowSnapshot; digest: string }, extra: Record<string, unknown> = {}) => ({ actionId: "plan.approve", taskId: w.taskId, binding: { revision: d.workflow.revision, digest: d.digest }, requestKey: newRequestId(), via: "web" as const, ...extra });
const refused = (result: ActionResult): Extract<ActionResult, { status: "refused" }> => { expect(result.status).toBe("refused"); return result as Extract<ActionResult, { status: "refused" }>; };

/** A design the review ran clean for (no blocker), about the given areas. */
async function cleanDesign(reasons: string[]): Promise<World> {
  const w = await world({ holdAnswerable: true });
  await toRound(w, reasons);
  const round = await nextJob(w);
  await mintKeys(w, round.operation);
  await answerRound(w, round.operation, () => []);
  const waiting = (await taskOf(w)).workflow;
  expect(waiting).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", reviewPhase: "DESIGN" });
  expect(designCardFactsOf(waiting.designReview!, []).blockers).toHaveLength(0);
  return w;
}
const stillWaiting = async (w: World): Promise<boolean> => { const workflow = (await taskOf(w)).workflow; return workflow.stage === "PLAN_REVIEW" && workflow.state === "WAITING"; };
const approvalRecord = async (w: World, digest: string) => await w.h.store.get(designApprovalKey(w.taskId, digest));

describe("a high risk design with no open blocker, on the web", () => {
  it("the page's form asks for the line on why in the design's own words and a yes to a confirm; a blank or fixed-words approval writes nothing; a typed line approves and is kept as the approval's reason", async () => {
    const w = await cleanDesign(["auth"]);
    const d = await doorOf(w);
    const described = await describeAction(d.env, caller(w), { actionId: "plan.approve", taskId: w.taskId, binding: pressOf(w, d).binding });
    if (described.status !== "ok") throw new Error(`not offered: ${JSON.stringify(described)}`);
    expect(described.spec.fields.filter((field) => field.id === "reason")).toEqual([expect.objectContaining({ kind: "text", required: true, label: "A line on why you approve this high risk design" })]);
    expect(described.confirm).toMatchObject({ title: "Approve a high risk design", danger: true });

    // The submit that follows the form: no line, a blank line and the web's own fixed words are each refused at the door, and the design still waits.
    for (const values of [undefined, { reason: "" }, { reason: "   " }, { reason: WEB_APPROVAL_REASON }]) {
      const result = await performRegistryAction(d.env, caller(w), pressOf(w, d, { confirmDigest: described.confirmDigest, ...(values === undefined ? {} : { values }) }));
      expect(refused(result), JSON.stringify(values)).toMatchObject({ reason: "needs_input", writes: "none" });
    }
    expect(await stillWaiting(w)).toBe(true);
    expect(await approvalRecord(w, d.digest)).toBeUndefined();

    // The line the form asked for is the line the server takes.
    const done = await performRegistryAction(d.env, caller(w), pressOf(w, d, { confirmDigest: described.confirmDigest, values: { reason: "Security lead read the auth change." } }));
    expect(done).toMatchObject({ status: "started" });
    expect(await stillWaiting(w)).toBe(false);
    const record = (await approvalRecord(w, d.digest))!;
    expect(record).toMatchObject({ openBlockers: 0, tier: "high", approvalReason: "Security lead read the auth change." });
    // Never a blocker's reason: nothing under `proofReason` or `proofLine`, and the Proof section reads no blocker line (nor the reason).
    expect(record["proofReason"]).toBeUndefined();
    expect(record["proofLine"]).toBeUndefined();
    const proof = await loadDesignProof({ store: w.h.store, artifacts: w.h.deps.artifacts }, w.taskId, (await taskOf(w)).workflow);
    expect(proof?.approval).toMatchObject({ openBlockers: 0, tier: "high" });
    expect(proof?.approval.reason).toBeUndefined();
    const line = designProofLine(proof!);
    expect(line).not.toMatch(/blocker/iu);
    expect(line).not.toContain("Security lead");
    // The decision record keeps the person's words as the approval's reason.
    expect((await taskOf(w)).workflow.decisions.at(-1)).toMatchObject({ decision: "APPROVE", reason: "Security lead read the auth change." });
  });

  it("the server works the risk out itself: nothing the client sends says high or not, and a reason sent for a design that is not high risk is refused", async () => {
    const w = await cleanDesign(["new_api"]);
    const d = await doorOf(w);
    const described = await describeAction(d.env, caller(w), { actionId: "plan.approve", taskId: w.taskId, binding: pressOf(w, d).binding });
    if (described.status !== "ok") throw new Error(`not offered: ${JSON.stringify(described)}`);
    // A clean medium design asks for nothing: no line on why, no confirm.
    expect(described.spec.fields.some((field) => field.id === "reason")).toBe(false);
    // A typed reason on it (a client that decided "high" for itself) is refused by the server, nothing is decided.
    const smuggled = await performRegistryAction(d.env, caller(w), pressOf(w, d, { values: { reason: "Looks fine to me" } }));
    expect(refused(smuggled).code).toBeDefined();
    expect(await stillWaiting(w)).toBe(true);
    expect(await approvalRecord(w, d.digest)).toBeUndefined();
    // One press with no reason approves (the page's one button), and the record carries no reason at all.
    expect(await performRegistryAction(d.env, caller(w), pressOf(w, d))).toMatchObject({ status: "started" });
    expect(await approvalRecord(w, d.digest)).toMatchObject({ openBlockers: 0, tier: "medium" });
    expect((await approvalRecord(w, d.digest))!["approvalReason"]).toBeUndefined();
  });

  it("the gate itself, as the Decisions page and the CLI reach it: a high risk design is taken with a typed line (kept) and with none (as a high risk plan is, the page asks for the line), a medium one only with none", async () => {
    const decide = async (w: World, reason: string | undefined) => {
      const workflow = (await taskOf(w)).workflow;
      const digest = workflow.artifacts.filter((artifact) => artifact.type === "design").at(-1)!.sha256;
      return makeGate(w).decide({ companyId: COMPANY, kind: "workflow-document", subjectId: w.taskId, requestId: newRequestId(), outcome: "approve", seen: { revision: workflow.revision, artifactDigest: digest }, credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }], ...(reason === undefined ? {} : { reason }), details: { via: "PAGE" } });
    };
    expect(await decide(await cleanDesign(["auth"]), "Checked with the owner of auth.")).toMatchObject({ status: "decided" });
    expect(await decide(await cleanDesign(["auth"]), undefined)).toMatchObject({ status: "decided" });
    expect(await decide(await cleanDesign(["new_api"]), "Checked with the owner.")).toMatchObject({ status: "refused", reason: "invalid", detail: expect.stringContaining(DESIGN_REASON_NOT_ALLOWED_MESSAGE) as string });
    expect(await decide(await cleanDesign(["new_api"]), undefined)).toMatchObject({ status: "decided" });
    expect(await decide(await cleanDesign(["auth"]), "")).toMatchObject({ status: "refused", reason: "invalid" });
  });

  it("the longest reason the form takes, on several lines, is taken by the server too (the page's box is a text area of 500 characters)", async () => {
    const w = await cleanDesign(["auth"]);
    const d = await doorOf(w);
    const described = await describeAction(d.env, caller(w), { actionId: "plan.approve", taskId: w.taskId, binding: pressOf(w, d).binding });
    if (described.status !== "ok") throw new Error(`not offered: ${JSON.stringify(described)}`);
    const field = described.spec.fields.find((entry) => entry.id === "reason") as { max?: number };
    const reason = `First line.\n${"y".repeat(field.max! - 12)}`;
    expect(reason).toHaveLength(500);
    expect(await performRegistryAction(d.env, caller(w), pressOf(w, d, { confirmDigest: described.confirmDigest, values: { reason } }))).toMatchObject({ status: "started" });
    expect((await approvalRecord(w, d.digest))!["approvalReason"]).toBe(reason.replace("\n", " "));
  });

  it("a blocker open at high risk: one line serves both (the Proof line's blocker words and the approval's reason), the form asks for one line only", async () => {
    const w = await world({ holdAnswerable: true });
    await waitingWithBlocker(w, ["auth"]);
    const d = await doorOf(w);
    const described = await describeAction(d.env, caller(w), { actionId: "plan.approve", taskId: w.taskId, binding: pressOf(w, d).binding });
    if (described.status !== "ok") throw new Error(`not offered: ${JSON.stringify(described)}`);
    expect(described.spec.fields.filter((field) => field.id === "reason")).toHaveLength(1);
    expect(refused(await performRegistryAction(d.env, caller(w), pressOf(w, d, { confirmDigest: described.confirmDigest })))).toMatchObject({ reason: "needs_input", writes: "none" });
    expect(await performRegistryAction(d.env, caller(w), pressOf(w, d, { confirmDigest: described.confirmDigest, values: { reason: "The retry limit is decided in the plan." } }))).toMatchObject({ status: "started" });
    expect(await approvalRecord(w, d.digest)).toMatchObject({ openBlockers: 1, tier: "high", proofReason: "The retry limit is decided in the plan.", approvalReason: "The retry limit is decided in the plan." });
    const proof = await loadDesignProof({ store: w.h.store, artifacts: w.h.deps.artifacts }, w.taskId, (await taskOf(w)).workflow);
    expect(designProofLine(proof!)).toContain("Design approved with 1 open blocker: The retry limit is decided in the plan.");
  });

  it("a plan keeps its own words: the label and the confirm of a high risk PLAN still say plan", async () => {
    const w = await cleanDesign(["auth"]);
    const d = await doorOf(w);
    // The same host with the facts of a plan (no `design` mark): the words are the plan's, as the plan card pins them.
    const plan = { ...d.env.plan!, facts: async () => { const facts = { ...(await d.env.plan!.facts(caller(w), (await taskOf(w))))! }; delete facts.design; return facts; } };
    const described = await describeAction({ ...d.env, plan }, caller(w), { actionId: "plan.approve", taskId: w.taskId, binding: pressOf(w, d).binding });
    if (described.status !== "ok") throw new Error("not offered");
    expect(described.spec.fields.find((field) => field.id === "reason")).toMatchObject({ label: "A line on why you approve this high risk plan" });
    expect(described.confirm).toMatchObject({ title: "Approve a high risk plan" });
  });
});

describe("the record an approved design leaves", () => {
  it("keeps a high risk design's own line apart from a blocker's, and none at all for a medium design", async () => {
    const w = await cleanDesign(["auth"]);
    const workflow = (await taskOf(w)).workflow;
    const attempt = (reason?: string) => ({ outcome: "approve" as const, requestId: newRequestId(), ...(reason === undefined ? {} : { reason }) });
    const items = (risk: "low" | "medium" | "high", reason?: string) => designApprovalRecordItems({ taskId: w.taskId, before: workflow, after: workflow, attempt: attempt(reason), approverId: "p1", approverLabel: "Priya", risk, at: "2026-12-27T10:00:00.000Z" });
    expect(items("high", "Read it with the lead.")[0]).toMatchObject({ item: { openBlockers: 0, tier: "high", approvalReason: "Read it with the lead." } });
    expect((items("high", "Read it with the lead.")[0] as { item: Record<string, unknown> }).item["proofReason"]).toBeUndefined();
    expect((items("medium", WEB_APPROVAL_REASON)[0] as { item: Record<string, unknown> }).item["approvalReason"]).toBeUndefined();
  });
});
