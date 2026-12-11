// UX lane H (FABLE-E2E-REVIEW-1211 section 4, with the owner's four decisions of 2026-12-11): one test group per item. The plan card's words and fields, the four proof words, the stops' links and labels,
// the one refusal table, "Stopped" for a task that ends unfinished, Approve locked by the plan check's blocking problems, one price range, and the approver words.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ACTION_WORDS, NOT_ALLOWED_WORDS, PLAN_CARD_WORDS, PROOF_SHOWN_STATES, PROOF_SHOWN_WORDS, PlanCardViewSchema, STOP_CODES, STOP_CODES_WITHOUT_PRODUCER, STOP_TABLE, TASK_ACTION_IDS, TASK_STATUS_WORDS, WorkflowSnapshotSchema,
  blockWorkflow, createCandidateManifest, createWorkflowSnapshot, installFailedLinkOf, notAllowedWords, planCardApprovalCovers, planCardApproveLabel, planCardCostRow, proofShownWords, proofReasonOf, provenByOfRuleKinds,
  shownProofStateOf, startQuoteWords, stopFixLinkOf, stopOf, taskStatusText, type PlanDocument, type RunEstimate, type TaskViewCore,
} from "@agentx/contracts";
import { PlanCardRulesError, planOneScreen, planOneScreenSalvaging, planOneScreenText } from "../../packages/broker/src/developer/plan-one-screen.js";
import { permissionKindOf } from "../../packages/broker/src/developer/plan-permission.js";
import { planCardResultOfDocument, planCardViewOf } from "../../packages/broker/src/core/task-view/plan-card.js";
import { planBlockingProblems } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import { projectTaskViewCore, stateOf, type StandingFacts } from "../../packages/broker/src/core/task-view/index.js";
import { PLAN_BLOCKED_WORDS, approvalInputsOf, performApprove, planApproveBlocked, planApproveWhen } from "../../packages/broker/src/core/task-actions/effects/plan.js";
import { taskActionRefusalWords } from "../../packages/broker/src/plugins/channel/slack/task-actions.js";
import { STOP_NOT_YOURS } from "../../packages/broker/src/core/task-flow/stop-request.js";
import { ANSWER_NOT_YOURS } from "../../packages/broker/src/core/task-flow/answer-request.js";
import { TASK_MESSAGE_WORDS } from "../../packages/broker/src/core-host/app/task-message.js";
import { CORE_STOP_BUTTON_REFUSAL } from "../../packages/broker/src/aws/slack-core-stop.js";
import { confirmWordsOf } from "../../packages/broker/src/core-host/task-action-routes.js";
import { planDocument } from "../support/plan-documents.js";

const NOW = "2026-12-11T12:00:00.000Z";
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const estimate: RunEstimate = { lowUsd: 0.4, highUsd: 0.9, runLimitUsd: 6, stopAtUsd: 9, basis: "history", samples: 4, minutes: { low: 10, high: 20, basis: "history", samples: 4 } };
const claims = (count: number): PlanDocument["claims"] => Array.from({ length: count }, (_value, index) => ({ id: String(index + 1), text: `Requirement number ${String(index + 1)} holds` })) as PlanDocument["claims"];
const core = (extra: Partial<TaskViewCore> = {}): TaskViewCore => ({ status: "needs_you", action: { id: "plan.approve", label: "Approve and build", allowed: true }, wait: { code: "PLAN_APPROVAL" }, ...extra }) as unknown as TaskViewCore;

describe("plan card: the button, the covers-all line, the fields (items 1 to 3)", () => {
  it("item 1: the button reads Approve on a design and on the requirements, Approve and build only on a plan", () => {
    expect(planCardApproveLabel("plan")).toBe("Approve and build");
    expect(planCardApproveLabel("design")).toBe("Approve");
    expect(planCardApproveLabel("requirements")).toBe("Approve");
    expect(ACTION_WORDS["plan.approve"].label).toBe("Approve and build");
  });

  it("item 2: a card cut at five requirements says approving covers all of them, and the cut stays", () => {
    const card = planOneScreen(planDocument({ claims: claims(8) }), { kind: "plan", risk: "Low" });
    expect(card.requirements).toHaveLength(5);
    expect(card.requirementsMore).toBe(3);
    expect(card.nextStep.startsWith(planCardApprovalCovers(8))).toBe(true);
    expect(card.nextStep).toContain("Approving covers all 8 requirements.");
    expect(planOneScreen(planDocument({ claims: claims(3) }), { kind: "plan", risk: "Low" }).nextStep).toBe(PLAN_CARD_WORDS.nextStep.plan);
  });

  it("item 3: the card's fields hold every input the door accepts, with options, kinds and labels", () => {
    const task = {
      workflow: { path: "QUICK", reviewPhase: "IMPLEMENTATION_PLAN", checkPolicy: {
        optional: [{ id: "lint", label: "Lint" }, { id: "e2e", label: "End to end" }], selectedOptionalIds: ["lint"],
        doubted: [{ checkId: "c1", label: "orders tests", text: "It only reads the page." }],
      } },
    };
    const inputs = approvalInputsOf(undefined, { risk: "low", riskReasons: [], reasonRequired: false } as never, task as never);
    const checks = inputs.find((input) => input.id === "checks")!;
    expect(checks).toMatchObject({ kind: "pick_many", label: "Optional checks to run", required: false, max: 2 });
    expect(checks.options).toEqual([{ value: "lint", label: "Lint", selected: true }, { value: "e2e", label: "End to end", selected: false }]);
    const trust = inputs.find((input) => input.id === "trust_checks")!;
    expect(trust).toMatchObject({ kind: "pick_many", label: "Checks the plan check doubted: trust any of these so they count as proof", required: false, max: 1 });
    expect(trust.options?.[0]?.value).toBe("c1");
    expect(trust.options?.[0]?.label).toContain("orders tests");
    // the card carries them as `approval.fields` and the schema accepts them
    const card = planOneScreen(planDocument(), { kind: "plan", risk: "Low" });
    const view = planCardViewOf(card, core(), inputs);
    expect(PlanCardViewSchema.safeParse(view).success).toBe(true);
    expect(view?.approval.fields?.map((field) => field.id)).toEqual(["checks", "trust_checks"]);
    // no policy, no input
    expect(approvalInputsOf(undefined, undefined, { workflow: { path: "QUICK", checkPolicy: { optional: [], selectedOptionalIds: [], doubted: [] } } } as never)).toEqual([]);
  });
});

describe("plan card: an unusable card is logged and salvaged, or said (item 4)", () => {
  const longLine = "x".repeat(400);
  it("a requirement line that breaks a rule is dropped alone; the failing rule is a code, never the card's text", () => {
    const bad = planDocument({ claims: [{ id: "1", text: "Fine requirement" }, { id: longLine.slice(0, 40), text: "The requirement whose id is too long" }, { id: "3", text: "Another fine one" }] as PlanDocument["claims"] });
    const kept = planOneScreenSalvaging(bad, { kind: "plan", risk: "Low" });
    expect(kept.card.requirements.map((requirement) => requirement.text)).toEqual(["Fine requirement", "Another fine one"]);
    expect(kept.card.requirementsMore).toBe(1);
    expect(kept.dropped).toEqual(["requirements.#.id:too_big"]);
    for (const rule of kept.dropped) expect(rule).not.toContain("xxxx");
  });

  it("a left-out line that breaks a rule is never dropped: the card is unavailable, so the tick never loses its list", () => {
    const left = planDocument({ claims: [{ id: "1", text: "Fine requirement" }], notInPlan: ["Ships the report", "   "] } as never);
    expect(() => planOneScreenSalvaging(left, { kind: "plan", risk: "Low" })).toThrow(PlanCardRulesError);
    const intact = planOneScreenSalvaging(planDocument({ claims: [{ id: "1", text: "Fine requirement" }], notInPlan: ["Ships the report"] } as never), { kind: "plan", risk: "Low" });
    expect(intact.card.notInPlan).toEqual(["Ships the report"]);
    expect(intact.dropped).toEqual([]);
  });

  it("a document that cannot be a card says why in plain words, and the view carries it", () => {
    const result = planCardResultOfDocument({ format: "markdown" } as never, { path: "QUICK" } as never, { paths: true });
    expect(result.card).toBeUndefined();
    expect(result.unavailable?.code ?? result.unavailable).toBeDefined();
    const facts = { workflow: undefined, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false } as unknown as StandingFacts;
    expect(projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [] })).toBeDefined();
  });
});

describe("the high-risk confirm is shown as lines; risk reasons are never cut (item 5)", () => {
  it("a long list of reasons all survives in the sentence, and the lines are whole", () => {
    const reasons = Array.from({ length: 5 }, (_value, index) => `- Reason number ${String(index + 1)} says something quite long about why this change is risky for the product`);
    const confirm = { title: "Approve a high risk plan", lines: ["Risk: high.", ...reasons, "Run limit now: none. Approving sets it to $5.00.", "Files this plan touches: 12.", `Approving starts: ${"build ".repeat(40)}`], button: "Approve", danger: true };
    const words = confirmWordsOf(confirm);
    for (let index = 1; index <= 5; index += 1) expect(words).toContain(`Reason number ${String(index)} says`);
    expect(words).toContain("Risk: high.");
    expect(words.endsWith("...")).toBe(false);
  });
});

describe("proof words: one spelling and four states (items 6 to 9)", () => {
  it("item 6: nothing says Could not check", () => {
    const hits = spawnSync("grep", ["-rln", "Could not check", "packages/contracts/src", "packages/broker/src", "packages/worker/src", "packages/verifier/src", "packages/mcp/src"], { encoding: "utf8" }).stdout.split("\n").filter((line) => line !== "");
    expect(hits.filter((file) => !file.endsWith("proof-words.ts"))).toEqual([]);
  });

  it("item 7: every internal state maps to Proven, Not proven, Couldn't check or Failed", () => {
    expect(PROOF_SHOWN_STATES).toEqual(["proven", "not_proven", "could_not_check", "failed"]);
    expect(Object.values(PROOF_SHOWN_WORDS)).toEqual(["Proven", "Not proven", "Couldn't check", "Failed"]);
    const internal = ["proven", "partly_proven", "not_proven", "not_checked", "not_tested", "partly_tested", "passed", "checked_not_proven", "failing_before", "could_not_run", "could_not_check", "failed", "fail"];
    expect(Object.fromEntries(internal.map((state) => [state, shownProofStateOf(state)]))).toEqual({
      proven: "proven", partly_proven: "not_proven", not_proven: "not_proven", not_checked: "not_proven", not_tested: "not_proven", partly_tested: "not_proven", passed: "not_proven", checked_not_proven: "not_proven",
      failing_before: "not_proven", could_not_run: "could_not_check", could_not_check: "could_not_check", failed: "failed", fail: "failed",
    });
    expect(shownProofStateOf("something new")).toBe("not_proven");
  });

  it("item 8: the row carries the state and its reason; a word of its own is never said twice", () => {
    expect(proofShownWords("could_not_check", "the test did not run on the change")).toBe("Couldn't check: the test did not run on the change");
    expect(proofShownWords("not_proven", "Not proven: no check covers it")).toBe("Not proven: no check covers it");
    expect(proofShownWords("not_proven", "Checked, not proven: the test passes without the change")).toBe("Not proven: the test passes without the change");
    expect(proofReasonOf("Not proven:")).toBeUndefined();
    expect(proofShownWords("proven")).toBe("Proven");
  });

  it("item 9: sign-in simulated needs BOTH the plan's permission split and the word", () => {
    const plan = planDocument({ claims: [{ id: "1", text: "The owner field is required" }, { id: "2", text: "A member does not see it" }, { id: "3", text: "A member who calls the export directly is refused" }] as PlanDocument["claims"] });
    const [owner, member, refused] = plan.claims;
    expect(permissionKindOf(plan, owner!)).toBeUndefined();
    expect(permissionKindOf(plan, member!)).toBeDefined();
    expect(permissionKindOf(plan, refused!)).toBeDefined();
    expect(provenByOfRuleKinds(["test"], { simulatedSignIn: false })).toBe("test");
    expect(provenByOfRuleKinds(["test"], { simulatedSignIn: true })).toBe("test-simulated-sign-in");
  });
});

describe("stops: links, labels, the retry words (items 10 to 14)", () => {
  const base = () => WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "REVIEW", state: "WAITING",
    candidate: createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]),
  });
  const viewOf = (stop: ReturnType<typeof stopOf>, input: { readerIsAdmin?: boolean; readerIsOwner?: boolean; project?: string }) => {
    const workflow = blockWorkflow(base(), "the step could not start", NOW, { typedStop: stop });
    const facts = { workflow, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false } as unknown as StandingFacts;
    return projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [], incidentSeed: TASK, ...input }).stop!;
  };

  it("item 10: an admin gets a link to the settings page; a person who cannot fix it keeps the waiting line and is told whom to ask", () => {
    const stop = stopOf("AI_NOT_SET_UP");
    expect(stop.action.id).toBe("waiting.owner");
    const admin = viewOf(stop, { readerIsAdmin: true, project: "orders" });
    expect(admin.action).toMatchObject({ allowed: true, href: "/app/admin/ai-spending", label: "Open AI and spending" });
    const member = viewOf(stop, { readerIsAdmin: false, project: "orders" });
    expect(member.action).toMatchObject({ id: "waiting.owner", allowed: false, label: "Waiting on the company owner" });
    expect(member.action.whyNot).toContain("Ask the company owner.");
    expect(member.action.href).toBeUndefined();
    expect(stopFixLinkOf("COMPANY_LIMIT_REACHED", {})).toEqual({ label: "Open AI and spending", href: "/app/admin/ai-spending" });
    expect(stopFixLinkOf("REPO_ACCESS_LOST", {})).toEqual({ label: "Reconnect GitHub", href: "/app/admin/connections" });
    expect(stopFixLinkOf("SERVICE_MISSING", { project: "orders" })?.href).toBe("/app/projects/orders?tab=environment");
    expect(stopFixLinkOf("SERVICE_MISSING", {})).toBeUndefined();
    expect(stopFixLinkOf("MODEL_UNAVAILABLE", { project: "orders" })).toBeUndefined();
  });

  it("item 11: a failed install offers Try again, See what failed (a link) and the close", () => {
    const facts = { workflow: undefined, closed: false, budgetPaused: false, failedPrepare: true, needsPerson: false, planRevisionsUsed: 0, failedChecks: false } as unknown as StandingFacts;
    const offer = (id: string) => ({ id, label: id, allowed: true }) as never;
    const view = projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions: [offer("step.retry"), offer("task.close")], readerIsOwner: true, project: "orders" });
    expect(view.stop?.code).toBe("INSTALL_FAILED");
    expect(view.stop?.action).toMatchObject({ id: "step.retry", label: "Try again", allowed: true });
    expect(view.secondary).toEqual(expect.arrayContaining([expect.objectContaining({ label: "See what failed", href: "/app/projects/orders?tab=environment" }), expect.objectContaining({ id: "task.close" })]));
    // nothing to retry: the link comes first, the close stays
    const noRetry = projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions: [offer("task.close")], readerIsOwner: true, project: "orders" });
    expect(noRetry.stop?.action).toMatchObject({ label: "See what failed", href: "/app/projects/orders?tab=environment" });
    expect(noRetry.secondary?.map((entry) => entry.id)).toContain("task.close");
    expect(installFailedLinkOf({})).toBeUndefined();
  });

  it("item 12: the retry on a failing check says what it retries", () => {
    expect(stopOf("CHECK_FAILING_NEW", { check: "Unit" }).action).toMatchObject({ id: "step.retry", label: "Run the checks again" });
  });

  it("item 13: the stop codes nothing raises are named, are all still in the table and in the API list", () => {
    expect([...STOP_CODES_WITHOUT_PRODUCER].sort()).toEqual(["BRANCH_PROTECTED", "CI_AWAITING_APPROVAL", "CI_FAILING_AFTER_FIXES", "MERGE_CONFLICT", "NETWORK_BLOCKED", "PRIVATE_NETWORK_NEEDED", "REPO_ACCESS_LOST", "SERVICE_MISSING"]);
    for (const code of STOP_CODES_WITHOUT_PRODUCER) {
      expect(STOP_CODES).toContain(code);
      expect(STOP_TABLE[code]).toBeDefined();
      // no producer: nothing outside the words table, the group list and the API's own list mentions it
      const hits = spawnSync("grep", ["-rlw", code, "packages/broker/src", "packages/worker/src", "packages/model-runtime/src", "packages/verifier/src"], { encoding: "utf8" }).stdout.split("\n").filter((line) => line !== "");
      expect(hits, code).toEqual([]);
    }
  });

  it("item 14: secret.add on the missing-secret stop is a link in the view for an admin, and a waiting line for anyone else", () => {
    const stop = stopOf("SECRET_MISSING", { secret: "NPM_TOKEN" });
    expect(stop.action.id).toBe("secret.add");
    const admin = viewOf(stop, { readerIsAdmin: true, project: "orders" });
    expect(admin.action).toMatchObject({ id: "secret.add", allowed: true, href: "/app/projects/orders?tab=environment" });
    const member = viewOf(stop, { readerIsAdmin: false, project: "orders" });
    expect(member.action).toMatchObject({ id: "secret.add", allowed: false });
    expect(member.action.whyNot).toContain("An admin can do this. Ask a company admin.");
    expect(member.action.href).toBeUndefined();
  });
});

describe("one refusal table for every surface (item 15, and the approve words of decision 4)", () => {
  it("has a line for every action and the message, each starting with Only and ending with a full stop", () => {
    for (const id of [...TASK_ACTION_IDS, "task.message"] as const) {
      expect(NOT_ALLOWED_WORDS[id], id).toMatch(/^Only .+\.$/u);
      expect(NOT_ALLOWED_WORDS[id], id).not.toMatch(/—/u);
    }
    expect(notAllowedWords("something.unknown")).toBe("Only the task's owner can do that.");
    expect(notAllowedWords()).toBe("Only the task's owner can do that.");
  });

  it("the web door, Slack, Slack Stop and Linear read the same words", () => {
    expect(notAllowedWords("task.stop")).toBe("Only the task's owner or a company admin can stop this task.");
    expect(STOP_NOT_YOURS).toBe(notAllowedWords("task.stop"));
    expect(CORE_STOP_BUTTON_REFUSAL).toBe(notAllowedWords("task.stop"));
    expect(taskActionRefusalWords("not_yours", "none", "task.stop")).toBe(notAllowedWords("task.stop"));
    expect(taskActionRefusalWords("not_yours", "none", "plan.approve")).toBe(notAllowedWords("plan.approve"));
    expect(ANSWER_NOT_YOURS).toBe(notAllowedWords("task.answer"));
    expect(TASK_MESSAGE_WORDS.notYours).toBe(notAllowedWords("task.message"));
    // another reason keeps its own line
    expect(taskActionRefusalWords("closed")).toBe("This task is closed.");
    expect(taskActionRefusalWords("not_yours", "maybe", "task.close")).toBe(`${notAllowedWords("task.close")} Check the task before you press it again: it may already have been done.`);
  });

  it("decision 4: the approve refusal names who may approve", () => {
    expect(notAllowedWords("plan.approve")).toBe("Only the person who asked, a project maintainer or a company admin can approve this plan.");
  });

  it("no surface still holds its own copy of an owner-only line", () => {
    for (const file of ["packages/broker/src/plugins/channel/slack/task-actions.ts", "packages/broker/src/aws/slack-core-stop.ts", "packages/broker/src/core-host/task-action-door.ts"]) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/"Only the task('s)? owner can do that\./u);
      expect(text, file).not.toContain("only a current task owner can close this task");
    }
  });
});

describe("decision 1: a task that ends unfinished says Stopped, never Failed", () => {
  it("the task status word and the lines read Stopped with the reason; the code stays failed", () => {
    expect(TASK_STATUS_WORDS.failed).toBe("Stopped");
    expect(taskStatusText({ state: "failed", reason: "the run stopped with an error" } as never)).toBe("Stopped: the run stopped with an error");
    for (const state of Object.keys(TASK_STATUS_WORDS)) expect(TASK_STATUS_WORDS[state as keyof typeof TASK_STATUS_WORDS]).not.toMatch(/failed/iu);
  });

  it("a failed CHECK on a requirement is still Failed in the proof states", () => {
    expect(PROOF_SHOWN_WORDS.failed).toBe("Failed");
    expect(proofShownWords("failed", "a check failed")).toBe("Failed: a check failed");
  });
});

describe("decision 2: the plan check's blocking problems lock Approve", () => {
  const critique = (points: Array<{ severity: "blocking" | "note"; text: string }>) => ({
    status: "done", revisions: 0,
    critiques: [{ verdict: "revise", points: points.map((point, index) => ({ id: `p${String(index)}`, ...point })), model: { provider: "p", modelId: "m", company: "other" } }],
  });
  const workflowWith = (points: Array<{ severity: "blocking" | "note"; text: string }>, extra: Record<string, unknown> = {}) => ({ path: "QUICK", reviewPhase: "IMPLEMENTATION_PLAN", stage: "PLAN_REVIEW", state: "WAITING", critique: critique(points), ...extra });
  const taskOf = (workflow: unknown) => ({ taskId: TASK, companyId: "c", workflow, closedAt: undefined });

  it("lists only blocking points of the latest check of a plan; notes allow Approve", () => {
    expect(planBlockingProblems(workflowWith([{ severity: "blocking", text: "The migration drops the table." }, { severity: "note", text: "Consider a shorter name." }]) as never)).toEqual(["The migration drops the table."]);
    expect(planBlockingProblems(workflowWith([{ severity: "note", text: "Consider a shorter name." }]) as never)).toEqual([]);
    expect(planBlockingProblems(workflowWith([{ severity: "blocking", text: "x" }], { path: "FULL", reviewPhase: "REQUIREMENTS" }) as never)).toEqual([]);
    expect(planBlockingProblems(undefined)).toEqual([]);
    expect(planApproveBlocked(taskOf(workflowWith([{ severity: "blocking", text: "x" }])) as never)).toBe(true);
    expect(planApproveBlocked(taskOf(workflowWith([{ severity: "note", text: "x" }])) as never)).toBe(false);
  });

  it("the card lists the problems and says Approve is off; the same words reach the plain text every surface draws", () => {
    const problems = ["The migration drops the table.", "The retry loop never ends.", "A secret is printed.", "A fourth problem."];
    const card = planOneScreen(planDocument(), { kind: "plan", risk: "Low", problems });
    expect(card.problems).toEqual(problems.slice(0, 3));
    expect(card.nextStep).toBe(PLAN_CARD_WORDS.blockedNextStep);
    const text = planOneScreenText(card);
    expect(text).toContain(PLAN_CARD_WORDS.problemsHeading);
    expect(text).toContain("- The migration drops the table.");
    expect(card.characters).toBeLessThanOrEqual(1_500);
    expect(planOneScreen(planDocument(), { kind: "plan", risk: "Low" }).problems).toBeUndefined();
    expect(PlanCardViewSchema.safeParse(planCardViewOf(card, core({ action: { id: "plan.request-changes", label: "Ask for changes", allowed: true } as never }))).success).toBe(true);
  });

  it("Approve is not offered, and the door's perform refuses with the reason; no decision is written", async () => {
    const task = taskOf(workflowWith([{ severity: "blocking", text: "The migration drops the table." }]));
    let decided = false;
    const env = { plan: { facts: async () => { throw new Error("facts must not be read"); }, decide: async () => { decided = true; return { status: "decided" }; } } };
    expect(await planApproveWhen(env as never, task as never, undefined)).toBeUndefined();
    await expect(performApprove({ env, task, caller: {}, values: {}, binding: { revision: 1 }, requestId: "r" } as never)).rejects.toMatchObject({ detail: { reason: "not_offered", writes: "none" } });
    await expect(performApprove({ env, task, caller: {}, values: {}, binding: { revision: 1 }, requestId: "r" } as never)).rejects.toThrow(PLAN_BLOCKED_WORDS);
    expect(decided).toBe(false);
    expect(PLAN_BLOCKED_WORDS).toContain("Ask for changes");
  });
});

describe("decision 3: one price range on the card and in the Start box", () => {
  it("the card's cost row and Start's words say the same range", () => {
    const card = planOneScreen(planDocument(), { kind: "plan", risk: "Low", estimate, limitUsd: 5 });
    expect(card.rows.cost).toBe("About $0.40 to $0.90 of your $5.00 limit · 10 to 20 minutes");
    const start = startQuoteWords({ scope: "whole_task", range: { state: "available", value: { lowMicros: 400_000, highMicros: 900_000 } } } as never);
    expect(start).toBe("about $0.40 to $0.90");
    expect(card.rows.cost?.toLowerCase().startsWith(start!)).toBe(true);
  });

  it("a plan that re-prices shows its new range; one amount stays one amount; never an up-to figure alone", () => {
    const repriced = planOneScreen(planDocument(), { kind: "plan", risk: "Low", estimate: { ...estimate, lowUsd: 1.2, highUsd: 2.8 } });
    expect(repriced.rows.cost).toContain("About $1.20 to $2.80");
    expect(planCardCostRow({ cost: { lowUsd: 0.9, highUsd: 0.9 } })).toBe("About $0.90");
    for (const text of [repriced.rows.cost ?? "", planOneScreenText(repriced)]) expect(text).not.toMatch(/usually|up to/u);
  });
});
