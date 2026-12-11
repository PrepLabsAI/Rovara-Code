// FABLE-E2E-REVIEW-1211b section 2, the Code must-fixes: one test group per fix.
//   M1 a locked Approve still leaves the reader a button; M2 the required approval inputs come first; M3 the one-line confirm never passes 300 characters;
//   M4 the refusal sentence and the registry agree on who may decide a plan; M5 "Ask for changes" hands the plan check's standing points to the planner; M6 a channel's spending stop shows no dollars.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  NOT_ALLOWED_WORDS, WorkflowSnapshotSchema, blockWorkflow, createWorkflowSnapshot, PLAN_CRITIC_BLOCK_HEADER, spentOfLimitWords, stopWords, withFigureWords, type TaskViewCore,
} from "@agentx/contracts";
import { projectTaskViewCore, stateOf, type StandingFacts } from "../../packages/broker/src/core/task-view/index.js";
import { planCardViewOf } from "../../packages/broker/src/core/task-view/plan-card.js";
import { approvalInputsOf } from "../../packages/broker/src/core/task-actions/effects/plan.js";
import { confirmWordsOf } from "../../packages/broker/src/core-host/task-action-routes.js";
import { changeRequestOf, changeRequestPointsOf, createDecisionService } from "../../packages/broker/src/services/decisions.js";
import { planFeedbackOf } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workflowMessage } from "../../packages/broker/src/developer/workflow-messages.js";
import { WORKFLOW_DOCUMENT_KIND } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import { LOCAL_SESSION_METHOD, createLocalOwnerApprovers, createNoopAuditSink } from "../../packages/broker/src/ports/policy-defaults.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { SESSION, approve, design, finish, nextJob, planned, plannedStructured, taskOf, world, REQUIREMENTS, BASE, type World } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";
import { planOneScreen } from "../../packages/broker/src/developer/plan-one-screen.js";

const NOW = "2026-12-11T12:00:00.000Z";
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const offer = (id: string) => ({ id, label: id, allowed: true }) as never;
const critiqueOf = (points: Array<{ severity: "blocking" | "note"; text: string }>, extra: Record<string, unknown> = {}) => ({
  status: "done", revisions: 0, ...extra,
  critiques: [{ verdict: "revise", points: points.map((point, index) => ({ id: `p${String(index)}`, ...point })), model: { provider: "p", modelId: "m", company: "other" } }],
});

describe("M1: a plan whose Approve is locked still has a button for the person who may decide", () => {
  const view = (actions: unknown[], points: Array<{ severity: "blocking" | "note"; text: string }>) => {
    const workflow = { path: "QUICK", reviewPhase: "IMPLEMENTATION_PLAN", stage: "PLAN_REVIEW", state: "WAITING", critique: critiqueOf(points) };
    const facts = { workflow, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false } as unknown as StandingFacts;
    return projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: actions as never[], readerIsOwner: true, project: "orders" });
  };

  it("with a blocking problem, the offers hold no Approve: Ask for changes is the primary button and Reject stays secondary", () => {
    const locked = view([offer("plan.request-changes"), offer("plan.reject")], [{ severity: "blocking", text: "The migration drops the table." }]);
    expect(locked.wait?.code).toBe("PLAN_APPROVAL");
    expect(locked.action).toMatchObject({ id: "plan.request-changes", allowed: true });
    expect(locked.secondary?.map((entry) => entry.id)).toEqual(["plan.reject"]);
    // The card the page draws is the reader's to decide, not "Waiting on ...".
    const card = planCardViewOf(planOneScreen(planDocument(), { kind: "plan", risk: "Low", problems: ["The migration drops the table."] }), locked);
    expect(card?.approval.state).toBe("needs_you");
  });

  it("a maintainer or admin who may decide but is not asked (status waiting, an action held) gets the card with its buttons; a reader with no action gets Waiting on", () => {
    const card = planOneScreen(planDocument(), { kind: "plan", risk: "Low" });
    const also = planCardViewOf(card, { status: "waiting", action: { id: "plan.approve", label: "Approve and build", allowed: true }, wait: { code: "PLAN_APPROVAL", role: "task owner" } } as unknown as TaskViewCore);
    expect(also?.approval.state).toBe("needs_you");
    const reader = planCardViewOf(card, { status: "waiting", wait: { code: "PLAN_APPROVAL", role: "task owner" } } as unknown as TaskViewCore);
    expect(reader?.approval.state).toBe("waiting_on");
  });

  it("with Approve offered, Approve is still the primary button", () => {
    const open = view([offer("plan.approve"), offer("plan.request-changes"), offer("plan.reject")], [{ severity: "note", text: "A shorter name." }]);
    expect(open.action?.id).toBe("plan.approve");
    expect(open.secondary?.map((entry) => entry.id)).toEqual(["plan.request-changes", "plan.reject"]);
  });
});

describe("M2: the approval inputs the door requires come before the pick-lists", () => {
  it("required inputs first (reason, left out, limit), then the optional checks and the doubted checks", () => {
    const task = { workflow: { path: "QUICK", reviewPhase: "IMPLEMENTATION_PLAN", checkPolicy: {
      optional: [{ id: "lint", label: "Lint" }], selectedOptionalIds: [], doubted: [{ checkId: "c1", label: "orders tests", text: "It only reads the page." }],
    } } };
    const facts = { risk: "high", riskReasons: ["Touches billing"], reasonRequired: true, notInPlan: ["Exports"], runLimit: { currentUsd: 5, proposedUsd: 12 } };
    const inputs = approvalInputsOf({ decidesHighRisk: true }, facts as never, task as never);
    expect(inputs.map((input) => input.id)).toEqual(["reason", "left_out_ack", "limit_ack", "checks", "trust_checks"]);
    // A client that keeps the first three fields keeps every required one.
    expect(inputs.slice(0, 3).every((input) => input.required)).toBe(true);
    expect(inputs.filter((input) => input.required).every((input) => inputs.indexOf(input) < inputs.findIndex((other) => other.kind === "pick_many"))).toBe(true);
  });

  it("with no facts the pick-lists are all there is; with no task there are none", () => {
    const task = { workflow: { path: "QUICK", reviewPhase: "IMPLEMENTATION_PLAN", checkPolicy: { optional: [{ id: "lint", label: "Lint" }], selectedOptionalIds: [] } } };
    expect(approvalInputsOf(undefined, undefined, task as never).map((input) => input.id)).toEqual(["checks"]);
    expect(approvalInputsOf(undefined, { risk: "low", riskReasons: [], reasonRequired: true } as never).map((input) => input.id)).toEqual(["reason"]);
  });
});

describe("M3: the one-line confirm is never longer than the cloud reads (300), and the lines are whole", () => {
  const reasons = Array.from({ length: 6 }, (_value, index) => `- Reason number ${String(index + 1)} says something quite long about why this change is risky for the product and its customers`);
  const confirm = { title: "Approve a high risk plan", lines: ["Risk: high.", ...reasons, "Files this plan touches: 12."], button: "Approve", danger: true };

  it("risk lines that alone pass 300 are cut at 300 with an ellipsis; the lines keep every reason", () => {
    const words = confirmWordsOf(confirm);
    expect(words.length).toBeLessThanOrEqual(300);
    expect(words.endsWith("…")).toBe(true);
    expect(words.startsWith("Approve a high risk plan Risk: high. - Reason number 1")).toBe(true);
    expect(confirm.lines).toHaveLength(8);
    expect(confirm.lines.filter((line) => line.startsWith("- Reason")).every((line) => line.endsWith("customers"))).toBe(true);
  });

  it("a sentence that fits is unchanged, and an exact 300 is not cut", () => {
    const short = { title: "Approve", lines: ["Risk: high.", "- One reason."], button: "Approve" };
    expect(confirmWordsOf(short as never)).toBe("Approve Risk: high. - One reason.");
    const exact = { title: "T", lines: ["Risk: high.", `- ${"a".repeat(300 - "T Risk: high. - ".length)}`], button: "Approve" };
    const words = confirmWordsOf(exact as never);
    expect(words).toHaveLength(300);
    expect(words.endsWith("…")).toBe(false);
  });
});

describe("M4: the refusal sentence says what the registry allows", () => {
  const entries = readFileSync("packages/broker/src/core/task-actions/entries.ts", "utf8");
  it("the three plan moves are the plan decider's, and the words name the same three people", () => {
    for (const id of ["plan.approve", "plan.request-changes", "plan.reject"]) expect(entries).toMatch(new RegExp(`id: "${id.replace(".", "\\.")}", who: "plan-decider"`, "u"));
    for (const id of ["plan.approve", "plan.request-changes", "plan.reject"] as const) expect(NOT_ALLOWED_WORDS[id]).toMatch(/the person who asked, a project maintainer or a company admin/iu);
    expect(NOT_ALLOWED_WORDS["plan.approve"]).toContain("approve");
    expect(NOT_ALLOWED_WORDS["plan.request-changes"]).toContain("ask for changes");
    expect(NOT_ALLOWED_WORDS["plan.reject"]).toContain("reject");
    expect(readFileSync("packages/broker/src/core/task-actions/standing.ts", "utf8")).toContain("planDeciderOf");
  });
});

describe("M5: asking for changes hands the plan check's standing points to the planner", () => {
  const blocking = [{ severity: "blocking" as const, text: "The migration drops the table." }, { severity: "note" as const, text: "A shorter name." }, { severity: "blocking" as const, text: "The retry loop never ends." }];

  it("changeRequestOf is the person's words alone; the standing blocking points are kept apart, notes stay out", () => {
    const attempt = { outcome: "request_changes", reason: "Please keep it small" };
    const before = { critique: critiqueOf(blocking) as never };
    expect(changeRequestOf(attempt, before)).toBe("Please keep it small");
    const points = changeRequestPointsOf(attempt, before);
    expect(points).toEqual(["The migration drops the table.", "The retry loop never ends."]);
  });

  it("no standing points, an approval or a revised plan add nothing", () => {
    const attempt = { outcome: "request_changes", reason: "Smaller" };
    expect(changeRequestOf(attempt, { critique: critiqueOf([{ severity: "note", text: "x" }]) as never })).toBe("Smaller");
    expect(changeRequestPointsOf(attempt, { critique: critiqueOf([{ severity: "note", text: "x" }]) as never })).toEqual([]);
    expect(changeRequestPointsOf(attempt, {})).toEqual([]);
    expect(changeRequestPointsOf({ outcome: "approve", reason: "ok" }, { critique: critiqueOf(blocking) as never })).toEqual([]);
    // The plan was revised for the points since: they are about an earlier version.
    expect(changeRequestPointsOf(attempt, { critique: critiqueOf(blocking, { revisions: 1 }) as never })).toEqual([]);
  });

  it("a point with a secret in it is redacted, and each point is cut to one short line", () => {
    const key = ["sk", "ant", "api03", "A".repeat(40)].join("-");
    const [text = ""] = changeRequestPointsOf({ outcome: "request_changes", reason: "" }, { critique: critiqueOf([{ severity: "blocking", text: `Prints ${key}\nand\n${"y".repeat(600)}` }]) as never });
    expect(text).not.toContain(key);
    expect(text).not.toContain("\n");
    expect(text.length).toBeLessThan(700);
  });

  const owner = (w: World) => testOwnerPrincipal({ companyId: w.company });
  const files = (n: number): string[] => Array.from({ length: n }, (_, i) => `src/file${String(i)}.ts`);
  async function toPlanReview(w: World) {
    const prepare = await nextJob(w);
    await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
    const understand = await nextJob(w);
    await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "FULL", restatement: "Add refunds.", assumptions: [] } });
    const requirements = await nextJob(w);
    await finish(w, requirements.operation, planned(w, requirements.operation, "requirements", REQUIREMENTS, 1));
    await approve(w);
    const designing = await nextJob(w);
    await finish(w, designing.operation, planned(w, designing.operation, "design", design(), 1));
    await approve(w);
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ filesChanged: files(3), claims: [{ id: "1", text: "x" }] }), 1));
    await finish(w, (await nextJob(w)).operation);
    return taskOf(w);
  }

  it("through the decision service: the revision the agent is given carries the points the plan check left standing", async () => {
    const w = await world({ mode: "never", quote: true });
    const waiting = await toPlanReview(w);
    expect(waiting.workflow.stage).toBe("PLAN_REVIEW");
    // The plan check left two blocking points on the plan the person reads.
    const stored = (await w.h.store.get(taskKey(w.taskId)))!;
    const workflow = JSON.parse(JSON.stringify({ ...(stored["workflow"] as object), critique: critiqueOf(blocking) })) as never;
    await w.h.store.put({ item: { ...stored, workflow } });
    const task = await taskOf(w);
    const service = createDecisionService({
      flow: w.h.deps, blobs: w.h.deps.artifacts as never, store: w.h.store, companyId: w.company, audit: createNoopAuditSink(),
      approvers: createLocalOwnerApprovers({ owner: owner(w), verifySession: (token) => token === SESSION }), now: () => new Date(w.h.clock.now),
    });
    const result = await service.gate.decide({
      companyId: w.company, kind: WORKFLOW_DOCUMENT_KIND, subjectId: w.taskId, requestId: crypto.randomUUID(), outcome: "request_changes",
      seen: { revision: task.workflow.revision, artifactDigest: task.workflow.artifacts.at(-1)!.sha256 }, credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }], reason: "Keep it small",
    });
    expect(result, JSON.stringify(result)).toMatchObject({ status: "decided" });
    // What is kept for the planner, and what the planner's next run is told.
    const feedback = await planFeedbackOf(w.h.deps, w.taskId);
    expect(feedback.join("\n")).toContain("Keep it small");
    // The plan check's points are never part of the owner's own stored words.
    expect(feedback.join("\n")).not.toContain("The migration drops the table.");
    await w.h.flow.sweepOnce();
    const revision = await nextJob(w);
    const prompt = JSON.stringify(revision.invocation);
    expect(prompt).toContain("Keep it small");
    // They reach the planner as the critic's advice, under its header, for this revision.
    expect(prompt).toContain(PLAN_CRITIC_BLOCK_HEADER);
    expect(prompt).toContain("The migration drops the table.");
    expect(prompt).toContain("The retry loop never ends.");
    expect(prompt).not.toContain("A shorter name.");
  });
});

describe("M6: a channel never prints dollars on a spending stop", () => {
  const stop = { limit: "task" as const, spentMicros: 4_980_000, limitMicros: 5_000_000 };
  const running = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW }), state: "RUNNING" });
  const blocked = { ...blockWorkflow(running, stopWords(stop), NOW, { stop }), stage: "IMPLEMENT" as const };

  it("the stored words carry the figures, the Slack text uses the limit's fixed words without them", () => {
    expect(blocked.blockReason).toMatch(/\$4\.98/u);
    const message = workflowMessage({ taskId: TASK, workflow: blocked, taskPageUrl: "https://app.rovara.example/s/ses_1" })!;
    expect(message.text).not.toMatch(/\$/u);
    expect(message.text).toContain("this task reached its own spending limit");
  });

  it("an over-limit stop reads the same way", () => {
    const over = { limit: "keep_going" as const, overMicros: 1_230_000 };
    const overBlocked = { ...blockWorkflow(running, stopWords(over), NOW, { stop: over }), stage: "IMPLEMENT" as const };
    expect(overBlocked.blockReason).toMatch(/\$1\.23/u);
    const message = workflowMessage({ taskId: TASK, workflow: overBlocked, taskPageUrl: "https://app.rovara.example/s/ses_1" })!;
    expect(message.text).not.toMatch(/\$/u);
    expect(message.text).toContain("Keep going?");
  });

  it("a task blocked by the words a task limit stop had before the one ceiling reads the same way, with no dollars", () => {
    const legacy = "Stopped: this task reached its own spending limit. A project admin, or a company owner or admin, can raise it on Spending limits; then choose Continue to resume.";
    const reason = withFigureWords(legacy, spentOfLimitWords(stop.spentMicros, stop.limitMicros));
    expect(reason).toMatch(/\$/u);
    const old = { ...running, state: "BLOCKED" as const, stage: "IMPLEMENT" as const, blockReason: reason, stop };
    const message = workflowMessage({ taskId: TASK, workflow: old, taskPageUrl: "https://app.rovara.example/s/ses_1" })!;
    expect(message.text).not.toMatch(/\$/u);
    expect(message.text).toContain("this task reached its own spending limit");
  });
});
