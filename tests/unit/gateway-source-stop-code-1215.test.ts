// GATEWAY-LIMIT-1215, Code side: the model gateway now refuses a call on a project whose use of the company's OWN AI account it paused (a call there billed more than Rovara reserved for it) with its own limit,
// `customer_source` (answers: pause reason `source_stopped`), never the company's month. The runtime reads it as its own scope, the stop reads the gateway's words with Continue and no "Open spending limits" link (nobody
// raises anything: the pause ends by itself within 24 hours), and the answers and Slack chat say their own words for it.
import { describe, expect, it } from "vitest";
import { stopSentence as stopSentenceOf } from "@agentx/contracts";
import {
  ANSWER_WORDS, CUSTOMER_SOURCE_HELD_CAUSE, CUSTOMER_SOURCE_HELD_STATE, CUSTOMER_SOURCE_HELD_WORDS, CUSTOMER_SOURCE_SHORT, CUSTOMER_SOURCE_STATE, CUSTOMER_SOURCE_STOP_CAUSE, CUSTOMER_SOURCE_STOP_WORDS, OPEN_SPENDING_LIMITS_LABEL, SLACK_MODEL_WORDS, SOURCE_STOP_ASK_ADMIN, WorkflowSnapshotSchema, blockWorkflow, budgetExhaustedWords,
  createWorkflowSnapshot, limitStopOf, modelRefusalFor, stopFixLinkOf, stopWords, workflowStopOf, type ActionOffer, type WorkflowSnapshot,
} from "@agentx/contracts";
import { ModelBudgetExhaustedError } from "@agentx/model-runtime";
import { budgetScopeOfProxyBody } from "../../packages/model-runtime/src/budget.js";
import { projectTaskViewCore, stateOf, type StandingFacts } from "../../packages/broker/src/core/task-view/index.js";
import { legacyStopOfWords as limitStopOfWords } from "../../packages/broker/src/core/task-flow/step-stops.js";
import { CUSTOMER_SOURCE_HELD_MESSAGE, CUSTOMER_SOURCE_STOP_MESSAGE } from "../../packages/model-gateway/src/source-stop.js";

const NOW = "2026-12-15T12:00:00.000Z";
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const offerOf = (id: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 1 } }) as unknown as ActionOffer;
/** The gateway's refusal body for a stopped own AI account (model-gateway server.ts, PREFIX.customer_source). */
const GATEWAY_BODY = JSON.stringify({ type: "error", error: { type: "budget_exceeded", message: CUSTOMER_SOURCE_STOP_MESSAGE, limit: "customer_source" } });

function blocked(stage: "UNDERSTAND" | "PLAN" | "IMPLEMENT" = "PLAN"): WorkflowSnapshot {
  const running = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage, state: "RUNNING" });
  const error = new ModelBudgetExhaustedError("customer_source");
  return blockWorkflow(running, error.message, NOW, { stop: error.stop });
}
function coreOf(workflow: WorkflowSnapshot, who: { admin: boolean; owner: boolean }) {
  const facts = { workflow, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false } as unknown as StandingFacts;
  return projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [offerOf("step.retry"), offerOf("task.close")], readerIsAdmin: who.admin, readerIsOwner: who.owner, incidentSeed: TASK, project: "payments" });
}

describe("the runtime reads the gateway's customer_source refusal as its own scope", () => {
  it("error.limit customer_source is the customer_source scope, never the organisation's month", () => {
    expect(budgetScopeOfProxyBody(422, GATEWAY_BODY)).toBe("customer_source");
  });
  it("the run ends with the gateway's own sentence and a typed stop of that limit", () => {
    const error = new ModelBudgetExhaustedError("customer_source");
    expect(error.stop).toEqual({ limit: "customer_source" });
    expect(error.message).toBe(CUSTOMER_SOURCE_STOP_WORDS);
    expect(budgetExhaustedWords("customer_source")).toBe(CUSTOMER_SOURCE_STOP_WORDS);
    // The gateway's words first, then what to do: one sentence family, never the company's limit.
    expect(CUSTOMER_SOURCE_STOP_CAUSE.startsWith(CUSTOMER_SOURCE_STOP_MESSAGE)).toBe(true);
    expect(CUSTOMER_SOURCE_STOP_WORDS).not.toMatch(/monthly|raise it|Spending limits/u);
    expect(CUSTOMER_SOURCE_STOP_WORDS).toMatch(/Continue/u);
    // A step that ended with those words and no typed stop (an older worker) is still read as that stop.
    expect(limitStopOfWords(CUSTOMER_SOURCE_STOP_WORDS)).toEqual({ limit: "customer_source" });
  });
});

describe("the stop: the gateway's words, Continue, and no Spending limits link", () => {
  it("is COMPANY_LIMIT_REACHED with state customer_source, no incident reference, and no fix page", () => {
    const stop = limitStopOf({ limit: "customer_source" })!;
    expect(stop).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: CUSTOMER_SOURCE_STATE }, cause: CUSTOMER_SOURCE_STOP_CAUSE, fixer: "admin", action: { id: "step.retry", label: "Continue", allowed: true } });
    expect(stop.incidentRef).toBeUndefined();
    expect(stopFixLinkOf("COMPANY_LIMIT_REACHED", { project: "payments" }, { state: CUSTOMER_SOURCE_STATE })).toBeUndefined();
  });
  it.each([{ admin: true, owner: true }, { admin: false, owner: true }])("on the task page (admin %o) it reads the gateway's words with the step's Continue, never Open spending limits", (who) => {
    for (const stage of ["UNDERSTAND", "PLAN", "IMPLEMENT"] as const) {
      const workflow = blocked(stage);
      expect(workflowStopOf(workflow), stage).toEqual({ limit: "customer_source" });
      const core = coreOf(workflow, who);
      expect(core.status, stage).toBe("stopped");
      // B3 + B5-HOLDS: an owner's or admin's Continue clears the pause; a member who owns the task is told whom to ask.
      expect(core.stop, stage).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: CUSTOMER_SOURCE_STATE }, action: who.admin ? { id: "step.retry", label: "Continue", allowed: true } : { id: "step.retry", allowed: false, whyNot: SOURCE_STOP_ASK_ADMIN } });
      expect(core.stop!.cause).toContain(CUSTOMER_SOURCE_STOP_MESSAGE.slice(0, 60));
      expect(core.stop!.action.href).toBeUndefined();
      expect(core.stop!.action.label).not.toBe(OPEN_SPENDING_LIMITS_LABEL);
      expect(core.secondary.some((offer) => offer.label === OPEN_SPENDING_LIMITS_LABEL || offer.href !== undefined && offer.href.includes("ai-spending"))).toBe(false);
      expect(core.stop!.incidentRef).toBeUndefined();
      expect(core.headline).not.toMatch(/monthly|failed on Rovara|Rovara error/u);
      expect(core.stop!.short).toBe(CUSTOMER_SOURCE_SHORT);
    }
  });
  it("the stop's words are the stop words of the limit (so a blocked step is read back as this stop)", () => {
    expect(stopWords({ limit: "customer_source" })).toBe(CUSTOMER_SOURCE_STOP_WORDS);
  });
});

describe("answers and the Slack chat have their own words for source_stopped", () => {
  it("the Slack chat says the account is paused, not the month's limit", () => {
    expect(modelRefusalFor("source_stopped")).toBe("sourceStopped");
    expect(SLACK_MODEL_WORDS.sourceStopped).not.toMatch(/month|raise/u);
    expect(SLACK_MODEL_WORDS.sourceStopped).toMatch(/own AI account.*owner or admin chooses Continue/u);
  });
  it("an answer says the same, never 'paused for this month'", () => {
    expect(ANSWER_WORDS.sourceStopped).toMatch(/own AI account.*owner or admin chooses Continue/u);
    expect(ANSWER_WORDS.sourceStopped).not.toBe(ANSWER_WORDS.paused);
  });
});

it("the stop's cause is its words' own sentence (as every limit's is)", async () => {
  const { stopSentence } = await import("@agentx/contracts");
  expect(stopSentence(CUSTOMER_SOURCE_STOP_WORDS)).toBe(CUSTOMER_SOURCE_STOP_CAUSE);
});

describe("a stop only Rovara's team clears (OpenRouter, an unexpected write): honest words, never 24 hours", () => {
  const BODY = JSON.stringify({ type: "error", error: { type: "budget_exceeded", message: CUSTOMER_SOURCE_HELD_MESSAGE, limit: "customer_source_held" } });
  it("the runtime reads limit customer_source_held as its own scope, and the run ends with its own words", () => {
    expect(budgetScopeOfProxyBody(422, BODY)).toBe("customer_source_held");
    const error = new ModelBudgetExhaustedError("customer_source_held");
    expect(error.stop).toEqual({ limit: "customer_source_held" });
    expect(error.message).toBe(CUSTOMER_SOURCE_HELD_WORDS);
    expect(CUSTOMER_SOURCE_HELD_CAUSE.startsWith(CUSTOMER_SOURCE_HELD_MESSAGE)).toBe(true);
    expect(stopSentenceOf(CUSTOMER_SOURCE_HELD_WORDS)).toBe(CUSTOMER_SOURCE_HELD_CAUSE);
    expect(limitStopOfWords(CUSTOMER_SOURCE_HELD_WORDS)).toEqual({ limit: "customer_source_held" });
    for (const words of [CUSTOMER_SOURCE_HELD_MESSAGE, CUSTOMER_SOURCE_HELD_CAUSE, CUSTOMER_SOURCE_HELD_WORDS, SLACK_MODEL_WORDS.sourceHeld, ANSWER_WORDS.sourceHeld]) {
      expect(words).not.toMatch(/24 hours|monthly|raise it|Spending limits/u);
      expect(words).toMatch(/until Rovara's team clears it/u);
      expect(words).toMatch(/No spending limit was reached/u);
    }
    // B5-HOLDS: a project's stop promises no time either; it names who ends it.
    for (const words of [CUSTOMER_SOURCE_STOP_MESSAGE, CUSTOMER_SOURCE_STOP_CAUSE, SLACK_MODEL_WORDS.sourceStopped, ANSWER_WORDS.sourceStopped]) { expect(words).not.toMatch(/24 hours/u); expect(words).toMatch(/owner or admin chooses Continue/u); }
  });
  it("its stop is COMPANY_LIMIT_REACHED with its own state and cause, Continue, no fix page, and the same short words", () => {
    const stop = limitStopOf({ limit: "customer_source_held" })!;
    expect(stop).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: CUSTOMER_SOURCE_HELD_STATE }, cause: CUSTOMER_SOURCE_HELD_CAUSE, fixer: "requester", action: { id: "step.retry", label: "Continue", allowed: true } });
    expect(stopFixLinkOf("COMPANY_LIMIT_REACHED", { project: "payments" }, { state: CUSTOMER_SOURCE_HELD_STATE })).toBeUndefined();
    const running = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "PLAN", state: "RUNNING" });
    const error = new ModelBudgetExhaustedError("customer_source_held");
    const core = coreOf(blockWorkflow(running, error.message, NOW, { stop: error.stop }), { admin: true, owner: true });
    expect(core.stop).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: CUSTOMER_SOURCE_HELD_STATE }, cause: CUSTOMER_SOURCE_HELD_CAUSE, short: CUSTOMER_SOURCE_SHORT, action: { id: "step.retry", label: "Continue" } });
    expect(core.stop!.action.href).toBeUndefined();
    expect(core.secondary.some((offer) => offer.label === OPEN_SPENDING_LIMITS_LABEL)).toBe(false);
  });
  it("the Slack chat and answers read source_held as its own words", () => {
    expect(modelRefusalFor("source_held")).toBe("sourceHeld");
    expect(ANSWER_WORDS.sourceHeld).not.toBe(ANSWER_WORDS.sourceStopped);
  });
});
