// Beta 2026-12-15, three stop-word defects:
//   1. A spending-limit refusal (the company's month, its day, the project's, a person's, upkeep's; the used-up Rovara AI allowance) stopped the task and the view said "Something failed on Rovara's side" with a Retry that fails again.
//      It is now that limit's own stop: which limit, how it is raised, a link to Spending limits (or to the company's own AI key), the step's Continue beside it, and no incident reference.
//   2. "Stopped: see the message below." stood in a Slack thread for a task that had only started, with the reply minutes later: a pointer is never drawn for a task that is not stopped, and a run that does not hold the reply sends none.
//   3. The company's DAY cap came back as ORG_BUDGET_EXCEEDED and was worded as the monthly limit: it has its own words.
import { describe, expect, it } from "vitest";
import {
  COMPANY_DAY_CAP_PREFIX, OPEN_SPENDING_LIMITS_LABEL, ROVARA_ALLOWANCE_REASON, SPEND_LIMIT_CAUSE, SPEND_LIMIT_SHORT, SPEND_LIMIT_STATES, WorkflowSnapshotSchema, blockWorkflow, budgetExhaustedWords, createWorkflowSnapshot, limitStopOf, stopSentence, stopWords, workflowStopOf,
  type ActionOffer, type StopLimit, type TaskView, type WorkflowSnapshot,
} from "@agentx/contracts";
import { projectTaskViewCore, stateOf, type StandingFacts } from "../../packages/broker/src/core/task-view/index.js";
import { renderLinearActivity, renderMessage, renderWebLine } from "../../packages/broker/src/core/notifier/index.js";
import { ticketStopOf, ticketStopText } from "../../packages/broker/src/core/ticket-updates/stop-notice.js";
import { admissionRefusal, admissionStopOf } from "../../packages/broker/src/core/task-flow/admission.js";
import { COMPANY_DAY_CAP_REACHED, EMERGENCY_STOP_WORDS } from "../../packages/broker/src/core-host/hosted-modules.js";
import { ModelBudgetExhaustedError, ModelNotAllowedError } from "@agentx/model-runtime";
import { refuseModelAccess } from "../../packages/worker/src/cx-c/model-access-response.js";

const NOW = "2026-12-15T12:00:00.000Z";
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const offerOf = (id: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 1 } }) as unknown as ActionOffer;

function blockedAt(limit: StopLimit, stage: "UNDERSTAND" | "PLAN" | "IMPLEMENT" = "PLAN"): WorkflowSnapshot {
  const running = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage, state: "RUNNING" });
  return blockWorkflow(running, stopWords({ limit }), NOW, { stop: { limit } });
}

function coreOf(workflow: WorkflowSnapshot, who: { admin: boolean; owner: boolean }, project = "payments") {
  const facts = { workflow, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false } as unknown as StandingFacts;
  return projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [offerOf("step.retry"), offerOf("task.close")], readerIsAdmin: who.admin, readerIsOwner: who.owner, incidentSeed: TASK, project });
}

describe("a spending-limit stop is that limit's own stop, never a Rovara error (defect 1)", () => {
  it("the typed stop's words are the limit's own words, for every limit that has one", () => {
    for (const limit of SPEND_LIMIT_STATES) {
      expect(SPEND_LIMIT_CAUSE[limit], limit).toBe(stopSentence(budgetExhaustedWords(limit)));
      expect(limitStopOf({ limit }), limit).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: limit }, cause: SPEND_LIMIT_CAUSE[limit] });
      expect(limitStopOf({ limit })!.incidentRef).toBeUndefined();
    }
    expect(limitStopOf({ limit: "rovara_allowance" })).toMatchObject({ code: "AI_NOT_SET_UP", params: { reason: ROVARA_ALLOWANCE_REASON } });
    // The task's own limit is the "Keep going?" question: no stop. B3: a limit nobody sets (`other`) is a typed budget stop with the generic budget words, never a Rovara error.
    for (const limit of ["task", "keep_going", "project_task", "planning"]) expect(limitStopOf({ limit }), limit).toBeUndefined();
    expect(limitStopOf({ limit: "other" })).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: "budget" }, cause: stopSentence(budgetExhaustedWords(undefined)) });
  });

  it.each(SPEND_LIMIT_STATES.filter((limit) => limit !== "company_day"))("the %s limit, reached at the first step, reads as that limit with a link to Spending limits and Continue beside it", (limit) => {
    const core = coreOf(blockedAt(limit, "UNDERSTAND"), { admin: true, owner: true });
    expect(core.status).toBe("stopped");
    expect(core.stop).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: limit }, fixer: "admin", cause: SPEND_LIMIT_CAUSE[limit] });
    expect(core.stop!.incidentRef).toBeUndefined();
    expect(core.headline).not.toMatch(/failed on Rovara|Rovara error/u);
    expect(core.headline).toContain(SPEND_LIMIT_CAUSE[limit].slice(0, 40));
    expect(core.stop!.action).toMatchObject({ id: "link.fix", label: OPEN_SPENDING_LIMITS_LABEL, href: "/app/admin/ai-spending", allowed: true });
    expect(core.secondary.some((offer) => offer.id === "step.retry" && offer.label === "Continue")).toBe(true);
  });

  it.each(SPEND_LIMIT_STATES)("the %s limit's few words (the kicker, the Today row) name that limit, never 'the company limit' for another one", (limit) => {
    const short = coreOf(blockedAt(limit), { admin: true, owner: true }).stop!.short!;
    expect(short).toBe(SPEND_LIMIT_SHORT[limit]);
    if (limit !== "org") expect(short).not.toMatch(/company/u);
    expect(short.length).toBeLessThanOrEqual(80);
  });

  it("a reader who cannot raise the limit is told whom to ask, and is given no link", () => {
    const stop = coreOf(blockedAt("org"), { admin: false, owner: true }).stop!;
    expect(stop.code).toBe("COMPANY_LIMIT_REACHED");
    expect(stop.action).toMatchObject({ allowed: false });
    expect(stop.action.href).toBeUndefined();
    expect(stop.action.whyNot).toMatch(/Ask a company admin/u);
  });

  it("the company's day limit says it starts again tomorrow and who raises it, and has no company page to link to", () => {
    const core = coreOf(blockedAt("company_day"), { admin: true, owner: true });
    expect(core.stop).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: "company_day" }, fixer: "rovara" });
    expect(core.stop!.cause).toMatch(/today's AI spending limit.*tomorrow \(UTC\).*whoever runs the install/u);
    expect(core.stop!.cause).not.toMatch(/monthly/u);
    expect(core.stop!.action.href).toBeUndefined();
    expect(core.secondary.some((offer) => offer.id === "step.retry" && offer.label === "Continue")).toBe(true);
  });

  it("the used-up Rovara AI allowance asks the admin to connect the company's own AI key, with Continue beside it, at any step", () => {
    for (const stage of ["UNDERSTAND", "PLAN", "IMPLEMENT"] as const) {
      const core = coreOf(blockedAt("rovara_allowance", stage), { admin: true, owner: true });
      expect(core.stop, stage).toMatchObject({ code: "AI_NOT_SET_UP", params: { reason: ROVARA_ALLOWANCE_REASON } });
      expect(core.stop!.incidentRef).toBeUndefined();
      expect(core.stop!.cause).toMatch(/Rovara AI allowance.*own AI key/u);
      expect(core.stop!.action).toMatchObject({ label: "Connect your own AI", href: "/app/admin/ai-spending" });
      expect(core.secondary.some((offer) => offer.id === "step.retry" && offer.label === "Continue")).toBe(true);
    }
  });

  it("a block with no recorded limit is still a Rovara error (nothing is guessed from words)", () => {
    const running = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "PLAN", state: "RUNNING" });
    const core = coreOf(blockWorkflow(running, "Rovara stopped while planning", NOW), { admin: true, owner: true });
    expect(core.stop).toMatchObject({ code: "PLATFORM_ERROR" });
  });

  describe("the same words in Slack, Linear, the web notice and a ticket", () => {
    const view = (limit: StopLimit): TaskView => {
      const core = coreOf(blockedAt(limit), { admin: true, owner: true });
      return {
        id: TASK, version: 3, project: { id: "p_1", name: "payments" }, source: { kind: "slack", requestedBy: { id: "u_1", name: "Dana" } }, asked: "x", title: "x", ...core,
        proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, cost: { spentUsd: 0, limitUsd: 5 }, prs: [], proofHere: "Proof here: tests and pictures. Not CI.", updatedAt: NOW,
      };
    };

    it("Slack's message and the thread's reply say which limit, how it is raised and offer the link, never a platform error", () => {
      const stopped = view("org");
      const slack = renderMessage(stopped, { taskUrl: "https://app.rovara.example/s/ses_1" });
      expect(slack.text).toContain("Stopped:");
      expect(slack.text).toContain("monthly AI spending limit");
      expect(slack.text).toMatch(/raise it on Spending limits/u);
      expect(slack.text).not.toMatch(/failed on Rovara|INC-/u);
      expect(JSON.stringify(slack.parts)).toContain(OPEN_SPENDING_LIMITS_LABEL);
    });

    it("Linear's error activity and the web line say the same", () => {
      const stopped = view("org");
      const linear = renderLinearActivity(stopped, { taskUrl: "https://app.rovara.example/s/ses_1" });
      expect(linear.type).toBe("error");
      expect("body" in linear ? linear.body : "").toContain("monthly AI spending limit");
      expect("body" in linear ? linear.body : "").not.toMatch(/failed on Rovara/u);
      const line = renderWebLine(stopped);
      expect(line.status).toBe("Stopped");
      expect(line.headline).toContain("monthly AI spending limit");
    });

    it("the day limit is worded as the day's, in every place", () => {
      const stopped = view("company_day");
      for (const text of [renderMessage(stopped).text, (renderLinearActivity(stopped) as { body: string }).body, renderWebLine(stopped).headline]) {
        expect(text).toMatch(/today's AI spending limit/u);
        expect(text).not.toMatch(/monthly|failed on Rovara/u);
      }
    });

    it("a ticket is told the limit's fixed words, with the task's page, and no figure", () => {
      const workflow = blockedAt("company_day");
      const found = ticketStopOf(workflow);
      // B3: the ticket reads the one stop of the block (`stopOfWorkflow`): the day cap's typed stop, whose cause is the limit's own words.
      expect(found).toMatchObject({ kind: "typed", stop: { code: "COMPANY_LIMIT_REACHED", params: { state: "company_day" }, cause: stopSentence(budgetExhaustedWords("company_day")) } });
      expect(ticketStopText(found!, "https://app.rovara.example/s/ses_1")).toContain("today's AI spending limit");
      expect(ticketStopText(found!, "https://app.rovara.example/s/ses_1")).not.toMatch(/\$\d/u);
    });
  });
});

describe("the company's day cap has its own words (defect 3)", () => {
  const body = (message: string) => new Response(JSON.stringify({ error: { code: "ORG_BUDGET_EXCEEDED", message } }), { status: 402 });

  it("admission's day cap carries the prefix the worker tells it by, and the emergency stop does not", () => {
    expect(COMPANY_DAY_CAP_REACHED.startsWith(COMPANY_DAY_CAP_PREFIX)).toBe(true);
    expect(EMERGENCY_STOP_WORDS.startsWith(COMPANY_DAY_CAP_PREFIX)).toBe(false);
  });

  it("the worker words the day cap's refusal as today's limit, not the monthly one", async () => {
    const error = await refuseModelAccess(body(COMPANY_DAY_CAP_REACHED), undefined).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelBudgetExhaustedError);
    expect((error as ModelBudgetExhaustedError).scope).toBe("company_day");
    expect((error as ModelBudgetExhaustedError).stop).toEqual({ limit: "company_day" });
    expect((error as ModelBudgetExhaustedError).message).toBe(budgetExhaustedWords("company_day"));
    expect((error as ModelBudgetExhaustedError).message).toMatch(/today's AI spending limit/u);
    expect((error as ModelBudgetExhaustedError).message).not.toMatch(/monthly/u);
  });

  it("the company's month still comes back as the month's limit", async () => {
    const error = await refuseModelAccess(body("This company has used its monthly AI budget."), undefined).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelBudgetExhaustedError);
    expect((error as ModelBudgetExhaustedError).scope).toBe("org");
    expect((error as ModelBudgetExhaustedError).message).toBe(budgetExhaustedWords("org"));
  });

  it("an admission refused by the day cap ends the run with the day's stop, read from its TYPED stop (B3), never from its words; any other refusal names none", () => {
    expect(admissionStopOf({ detail: { stop: { limit: "company_day" } } })).toEqual({ limit: "company_day" });
    expect(admissionStopOf({ detail: { stop: { limit: "install_paused" } } })).toEqual({ limit: "install_paused" });
    // The day's words without the typed stop name no stop: nothing reads the sentence.
    expect(admissionStopOf({ detail: {} })).toBeUndefined();
    expect(admissionStopOf(admissionRefusal({ allowed: false, code: "company_day_cap", message: COMPANY_DAY_CAP_REACHED }))).toBeUndefined();
    expect(admissionStopOf(admissionRefusal({ allowed: false, code: "company_day_cap", message: COMPANY_DAY_CAP_REACHED, stop: { limit: "company_day" } }))).toEqual({ limit: "company_day" });
    // The emergency stop is no money refusal: a 503, never ORG_BUDGET_EXCEEDED, and its own kind.
    const paused = admissionRefusal({ allowed: false, code: "install_paused", message: EMERGENCY_STOP_WORDS, stop: { limit: "install_paused" } });
    expect(paused.code).toBe("RUNTIME_UNAVAILABLE");
    expect(admissionStopOf(paused)).toEqual({ limit: "install_paused" });
  });

  it("a refusal that is not a budget one stays a refusal of the model", () => {
    expect(new ModelNotAllowedError("x").text).toBe("x");
  });
});

describe("the stop's recorded limit is read back only while the block is its own words", () => {
  it("a workflow blocked later for another reason has no limit stop", () => {
    const workflow = { ...blockedAt("org"), blockReason: "Rovara stopped while planning" };
    expect(workflowStopOf(workflow)).toBeUndefined();
    expect(coreOf(workflow as WorkflowSnapshot, { admin: true, owner: true }).stop).toMatchObject({ code: "PLATFORM_ERROR" });
  });
});
