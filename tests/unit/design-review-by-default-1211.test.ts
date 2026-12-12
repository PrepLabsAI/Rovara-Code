// Design review is ON BY DEFAULT for big tasks (owner 2026-12-11), the same on beta and production. A project that never chose a mode gets a design review when the task is large or high-risk (`big-task.ts`) and none when it is small;
// a project that chose Off or Always keeps exactly that; a person who types "design first" gets one on any task; a company that forbade design review, or an environment where the stage does not exist, gets none. Then the whole way:
// the design is written, checked, approved by a person, and the build starts.
import { describe, expect, it } from "vitest";
import { DESIGN_REASONS, type IntentAssessment, type WorkflowSnapshot } from "@agentx/contracts";
import { BIG_TASK_REASONS, bigTaskReasons, isBigTask } from "../../packages/broker/src/core/design-review/big-task.js";
import { resolveDesignMode } from "../../packages/broker/src/core/design-review/mode.js";
import { markEffective } from "../../packages/broker/src/core/design-review/effective-setting.js";
import { effectiveDesignReviewSetting } from "../../packages/broker/src/core/design-review/lock.js";
import { readEffectiveDesignReview, readEffectiveWhenAllowed } from "../../packages/broker/src/core/design-review/setting.js";
import { writeDesignReviewSetting } from "../../packages/broker/src/core/design-review/playbook-store.js";
import { runDueDispatches } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { COMPANY, newRequestId } from "../support/task-flow-harness.js";
import { projectPlaybookKey } from "@agentx/contracts";
import { LOCAL_SESSION_METHOD } from "../../packages/broker/src/ports/policy-defaults.js";
import { BASE, SESSION, answerRound, approve, design, finish, makeGate, mintKeys, nextJob, planned, plannedStructured, taskOf, world, REQUIREMENTS, type World } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";

const NOW = "2026-12-11T12:00:00.000Z";
const ready = (patch: Partial<Extract<IntentAssessment, { kind: "ready" }>> = {}): IntentAssessment => ({ kind: "ready", path: "QUICK", restatement: "Retry timed-out payments once.", assumptions: [], ...patch });
const workflowOf = async (w: World): Promise<WorkflowSnapshot> => (await taskOf(w)).workflow;

/** The task prepared and understood with this reading: what the workflow is after Understand. */
async function understood(w: World, assessment: IntentAssessment): Promise<WorkflowSnapshot> {
  const prepare = await nextJob(w);
  await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
  const understand = await nextJob(w);
  await finish(w, understand.operation, { kind: "understood", assessment });
  return workflowOf(w);
}

describe("what a big task is", () => {
  it("is each closed signal on its own: design needed, a high-risk reason, a risky change; and nothing for a small one, the Full path included", () => {
    const at = NOW;
    expect(bigTaskReasons({ assessment: ready(), at })).toEqual([]);
    expect(bigTaskReasons({ assessment: ready({ design: { needed: true, reasons: ["new_api"], note: "A new API" } }), at })).toEqual(["design_needed"]);
    // A high-risk reason counts even when Understand said the design is not needed (code reads the closed list, never the model's say-so).
    expect(bigTaskReasons({ assessment: ready({ design: { needed: false, reasons: ["money"], note: "Money" } }), at })).toEqual(["high_risk_reason"]);
    // The Full path alone is not a signal (owner 2026-12-11).
    expect(bigTaskReasons({ assessment: ready({ path: "FULL" }), at })).toEqual([]);
    expect(bigTaskReasons({ assessment: ready(), requestText: "Fix the typo in README.md", at })).toEqual([]);
    expect(bigTaskReasons({ assessment: ready(), requestText: "Change .github/hooks/pre-push and infra/lib/app.ts", at })).toEqual(["risky_change"]);
    expect(bigTaskReasons({ assessment: { kind: "questions", restatement: "x", questions: [{ id: "q1", text: "Which one?" }] }, at })).toEqual([]);
    expect(BIG_TASK_REASONS).toEqual(["design_needed", "high_risk_reason", "risky_change"]);
    for (const reason of DESIGN_REASONS) expect(isBigTask({ assessment: ready({ design: { needed: false, reasons: [reason], note: "x" } }), at }), reason).toBe(["data_model", "auth", "money", "pii", "cross_repo_or_service", "infrastructure"].includes(reason));
  });

  it("the table: a project with no setting runs Auto with the big-task default; one that chose keeps its choice", () => {
    const small = ready();
    const none = markEffective({ mode: "auto", tier: "standard", allowSkip: true, capUsdPerTask: 15, highRiskApprover: { kind: "maintainers" } });
    expect(resolveDesignMode({ setting: none, assessment: small, byDefault: { big: true } })).toMatchObject({ on: true, decidedBy: "auto", forceFull: true });
    expect(resolveDesignMode({ setting: none, assessment: small, byDefault: { big: false } })).toMatchObject({ on: false, decidedBy: "auto", offBecause: "not_needed" });
    // Without `byDefault` (a project that chose Auto) only Understand's own `design.needed` turns it on, as ever.
    expect(resolveDesignMode({ setting: none, assessment: ready({ path: "FULL" }) })).toMatchObject({ on: false });
    expect(resolveDesignMode({ setting: none, assessment: ready({ path: "FULL" }), byDefault: { big: false } })).toMatchObject({ on: false, offBecause: "not_needed" });
    const never = markEffective({ ...none, mode: "never" });
    const always = markEffective({ ...none, mode: "always" });
    expect(resolveDesignMode({ setting: never, assessment: small, byDefault: { big: true } })).toMatchObject({ on: false, decidedBy: "never" });
    expect(resolveDesignMode({ setting: always, assessment: small })).toMatchObject({ on: true, decidedBy: "always" });
    // A person's "design first" works on a small task, and beats the default being off.
    expect(resolveDesignMode({ setting: none, assessment: small, byDefault: { big: false }, designFirst: true })).toMatchObject({ on: true, decidedBy: "person" });
    // A quick: choice still turns the default off, with its reason.
    expect(resolveDesignMode({ setting: none, assessment: small, byDefault: { big: true }, quick: true })).toMatchObject({ on: false, offBecause: "quick_chosen" });
  });

  it("a project with no setting reads Auto; one whose stored setting cannot be read reads Off, never looser; a project that chose reads as chosen", async () => {
    expect(effectiveDesignReviewSetting({}, { kind: "none" }).mode).toBe("auto");
    expect(effectiveDesignReviewSetting({}, { kind: "none" }, { unreadable: true }).mode).toBe("never");
    const w = await world({ noSetting: true });
    expect(await readEffectiveDesignReview(w.h.store, COMPANY, "payments")).toMatchObject({ byDefault: true, allowed: true, settingUnreadable: false, setting: { mode: "auto" } });
    await w.h.store.put({ item: { ...projectPlaybookKey(COMPANY, "other"), entityType: "PROJECT_PLAYBOOK", orgId: COMPANY, revision: 1, defaultProcess: { kind: "builtin" }, designReview: { mode: "sometimes" } } });
    expect(await readEffectiveDesignReview(w.h.store, COMPANY, "other")).toMatchObject({ byDefault: false, settingUnreadable: true, setting: { mode: "never" } });
    await writeDesignReviewSetting({ get: (key) => w.h.store.get(key), transact: (items) => w.h.store.transact(items), now: () => w.h.clock.now }, { orgId: COMPANY, project: "payments", actorId: "local-owner", expectedRevision: 0, designReview: { mode: "never", tier: "light", allowSkip: true, capUsdPerTask: 10, highRiskApprover: { kind: "maintainers" } } });
    expect(await readEffectiveDesignReview(w.h.store, COMPANY, "payments")).toMatchObject({ byDefault: false, setting: { mode: "never" } });
    expect(await readEffectiveWhenAllowed(w.h.store, COMPANY, "payments")).toBeDefined();
  });
});

describe("at Understand, on the task flow", () => {
  it("a BIG task of a project that never chose gets a design review by default, on the Full path", async () => {
    const w = await world({ noSetting: true });
    const after = await understood(w, ready({ design: { needed: true, reasons: ["new_api"], note: "A new API" } }));
    expect(after).toMatchObject({ path: "FULL", stage: "PLAN", designReview: { status: "estimating", decidedBy: "auto" } });
  });

  it("a HIGH-RISK task gets one even on the Quick path, when Understand named a high-risk area", async () => {
    const w = await world({ noSetting: true });
    const after = await understood(w, ready({ design: { needed: false, reasons: ["money"], note: "Charges a card" } }));
    expect(after).toMatchObject({ path: "FULL", designReview: { decidedBy: "auto" } });
  });

  it("a task on the Full path alone is not big: it gets none by default", async () => {
    const w = await world({ noSetting: true });
    const after = await understood(w, ready({ path: "FULL", design: { needed: false, reasons: [], note: "Spans two areas" } }));
    expect(after.designReview).toBeUndefined();
  });

  it("a SMALL task gets none: it stays Quick and goes straight to its plan", async () => {
    const w = await world({ noSetting: true });
    const after = await understood(w, ready({ design: { needed: false, reasons: [], note: "A small change in one module" } }));
    expect(after.designReview).toBeUndefined();
    expect(after).toMatchObject({ path: "QUICK", stage: "PLAN" });
    expect((await nextJob(w)).invocation.payload).toMatchObject({ workflowMode: "PLAN" });
  });

  it("a project set to Off keeps it Off for a big task, and one set to Always gets one for a small task", async () => {
    const off = await world({ mode: "never" });
    expect((await understood(off, ready({ path: "FULL", design: { needed: true, reasons: ["money"], note: "x" } }))).designReview).toBeUndefined();
    const always = await world({ mode: "always" });
    expect(await understood(always, ready())).toMatchObject({ designReview: { decidedBy: "always" } });
  });

  it("a person who types design first gets one on a small task of a project that never chose", async () => {
    const w = await world({ noSetting: true, instructions: "design first: Retry timed-out payments" });
    const after = await understood(w, ready());
    expect(after).toMatchObject({ designReview: { decidedBy: "person" } });
  });

  it("a project whose stored setting cannot be read gets none, even for a big task", async () => {
    const w = await world({ noSetting: true });
    await w.h.store.put({ item: { ...projectPlaybookKey(COMPANY, "payments"), entityType: "PROJECT_PLAYBOOK", orgId: COMPANY, revision: 1, defaultProcess: { kind: "builtin" }, designReview: { mode: "sometimes" } } });
    expect((await understood(w, ready({ path: "FULL", design: { needed: true, reasons: ["money"], note: "x" } }))).designReview).toBeUndefined();
  });

  it("a company that forbade design review gets none, and design first is not taken for an ask", async () => {
    const w = await world({ noSetting: true, instructions: "design first: Retry timed-out payments" });
    await w.h.store.put({ item: { pk: `ORG#${COMPANY}`, sk: "DESIGNREVIEW#LOCK", revision: 1, lock: {}, policy: { allowed: false } } });
    // The request was started before the company forbade it; the review is refused at Understand, whatever the person typed.
    const after = await understood(w, ready({ path: "FULL", design: { needed: true, reasons: ["money"], note: "x" } }));
    expect(after.designReview).toBeUndefined();
  });

  it("an environment where the stage does not exist (the switch is not exactly 1) gets none", async () => {
    const w = await world({ noSetting: true, flag: false });
    expect((await understood(w, ready({ path: "FULL", design: { needed: true, reasons: ["money"], note: "x" } }))).designReview).toBeUndefined();
  });
});

describe("the whole way, by default", () => {
  it("a big task: the design is written, checked, approved by a person, and the build starts", async () => {
    const w = await world({ noSetting: true });
    expect(await understood(w, ready({ design: { needed: true, reasons: ["new_api"], note: "A new API" } }))).toMatchObject({ designReview: { decidedBy: "auto" } });
    // Requirements first, approved by a person.
    const requirements = await nextJob(w);
    await finish(w, requirements.operation, planned(w, requirements.operation, "requirements", REQUIREMENTS, 1));
    expect(await workflowOf(w)).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", reviewPhase: "REQUIREMENTS" });
    await approve(w);
    // The design is written, then fresh reviewers check it.
    const planning = await nextJob(w);
    await finish(w, planning.operation, planned(w, planning.operation, "design", design(), 1));
    const round1 = await nextJob(w);
    expect(round1.operation).toMatchObject({ workflowMode: "PLAN_CRITIQUE" });
    await mintKeys(w, round1.operation);
    await answerRound(w, round1.operation, () => []);
    const waiting = await workflowOf(w);
    expect(waiting).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", reviewPhase: "DESIGN", designReview: { status: "done" } });
    // A person approves the design, through the gate.
    const gate = makeGate(w);
    const digest = waiting.artifacts.filter((artifact) => artifact.type === "design").at(-1)!.sha256;
    expect(await gate.decide({
      companyId: COMPANY, kind: "workflow-document", subjectId: w.taskId, requestId: newRequestId(), outcome: "approve", seen: { revision: waiting.revision, artifactDigest: digest },
      credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }], details: { via: "PAGE" },
    })).toMatchObject({ status: "decided" });
    await runDueDispatches(w.h.deps);
    // The coding plan is the next document, checked on its own; its approval starts the build.
    const plan = await nextJob(w);
    expect(plan.invocation.payload).toMatchObject({ workflowMode: "PLAN" });
    await finish(w, plan.operation, plannedStructured(w, plan.operation, planDocument({ claims: [{ id: "1", text: "A timed-out payment is retried once." }] }), 1));
    const critique = await nextJob(w);
    await finish(w, critique.operation, undefined, "FAILED", "The check could not run.");
    const checked = await workflowOf(w);
    expect(checked).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING" });
    expect(await gate.decide({
      companyId: COMPANY, kind: "workflow-document", subjectId: w.taskId, requestId: newRequestId(), outcome: "approve", seen: { revision: checked.revision, artifactDigest: checked.artifacts.filter((artifact) => artifact.type === "plan").at(-1)!.sha256 },
      credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }], details: { via: "PAGE" },
    })).toMatchObject({ status: "decided" });
    await runDueDispatches(w.h.deps);
    expect((await nextJob(w)).invocation.payload).toMatchObject({ workflowMode: "IMPLEMENT" });
    expect(await workflowOf(w)).toMatchObject({ stage: "IMPLEMENT", state: "RUNNING" });
  });
});
