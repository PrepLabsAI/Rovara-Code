// The Ask card contract (`packages/contracts/src/ask-card.ts`, `ask-open.ts`): one question shape, one rule for who may answer, one default rule, one audit fact, and the one answer to "what is this task waiting on".
import { describe, expect, it } from "vitest";
import {
  ASK_NO_DEFAULT_KINDS, ASK_RISKS, AskPolicySchema, ASK_SURFACES, DECISION_RISKS, DesignQuestionSchema, TASK_LOG_SURFACES, askAuditFact, askCardProblems, askMayAnswer, askPolicyProblems, askWhoOfRisk, designAskPolicy, openAskOf,
  type DesignQuestion, type WorkflowDesignReview,
} from "@agentx/contracts";

const QUESTION: DesignQuestion = {
  id: "q1", unclear: "How many retries?", evidence: [], recommended: "a", why: "Most payments recover.",
  options: [{ id: "a", label: "Three", consequence: "Most payments recover." }, { id: "b", label: "One", consequence: "Faster, fewer recoveries." }],
};
const review = (patch: Partial<WorkflowDesignReview> = {}, answered = false): WorkflowDesignReview => ({
  decidedBy: "always", reasons: ["small_change"], status: "waiting_answers", tier: "light", spentUsd: 0, waiting: { since: "2026-12-06T10:00:00.000Z" },
  rounds: [{ round: 1, designDigest: "a".repeat(64), reviewers: [], findings: [], resolutions: [], questions: [QUESTION],
    ...(answered ? { answers: { by: { actorId: "b".repeat(64) }, at: "2026-12-06T11:00:00.000Z", answers: [{ questionId: "q1", optionId: "a" }] } } : {}) }],
  ...patch,
});

describe("the Ask card's lists are the ones the card and the log already use", () => {
  it("pins its risk classes and surfaces to the decision card's and the task log's", () => {
    expect([...ASK_RISKS]).toEqual([...DECISION_RISKS]);
    expect([...ASK_SURFACES]).toEqual([...TASK_LOG_SURFACES]);
  });
});

describe("an Ask card's rules", () => {
  it("needs unique option ids and a recommended option that is one of them", () => {
    expect(askCardProblems(QUESTION)).toEqual([]);
    expect(askCardProblems({ ...QUESTION, options: [QUESTION.options[0]!, QUESTION.options[0]!] })).toEqual(["option ids are used once"]);
    expect(askCardProblems({ ...QUESTION, recommended: "z" })).toEqual(["the recommended answer must be one of the options"]);
    expect(DesignQuestionSchema.safeParse(QUESTION).success).toBe(true);
    expect(DesignQuestionSchema.safeParse({ ...QUESTION, recommended: "z" }).success).toBe(false);
    expect(DesignQuestionSchema.safeParse({ ...QUESTION, risk: "low" }).success).toBe(false);
  });

  it("allows a default only for a low-risk choice, after at least 4 hours, never for a merge, a risk, money or a deletion", () => {
    const ok = { kind: "choice" as const, risk: "low" as const, defaultAfter: { optionId: "a", afterHours: 4 } };
    expect(askPolicyProblems(ok, ["a", "b"])).toEqual([]);
    expect(askPolicyProblems({ kind: "choice", risk: "low" }, ["a", "b"])).toEqual([]);
    expect(askPolicyProblems({ ...ok, defaultAfter: { optionId: "z", afterHours: 4 } }, ["a", "b"])).toEqual(["the default must be one of the options"]);
    expect(askPolicyProblems({ ...ok, risk: "medium" }, ["a"])).toEqual(["only a low-risk ask may have a default"]);
    for (const kind of ASK_NO_DEFAULT_KINDS) expect(askPolicyProblems({ ...ok, kind }, ["a"]), kind).toEqual(["a merge, a risk, money or a deletion never has a default"]);
    expect([...ASK_NO_DEFAULT_KINDS].sort()).toEqual(["delete", "merge", "risk", "spend"]);
    // The policy as read refuses what the problems list names: a stored or built policy cannot carry a default for a risk.
    expect(AskPolicySchema.safeParse({ kind: "choice", risk: "low", who: "task_owner", defaultAfter: { optionId: "a", afterHours: 4 } }).success).toBe(true);
    expect(AskPolicySchema.safeParse({ kind: "choice", risk: "high", who: "task_owner", defaultAfter: { optionId: "a", afterHours: 4 } }).success).toBe(false);
    expect(AskPolicySchema.safeParse({ kind: "risk", risk: "low", who: "task_owner", defaultAfter: { optionId: "a", afterHours: 4 } }).success).toBe(false);
    expect(AskPolicySchema.safeParse({ kind: "choice", risk: "low", who: "task_owner", defaultAfter: { optionId: "a", afterHours: 3 } }).success).toBe(false);
  });

  it("lets the task's owner answer any Ask, and a project administrator only where the rule says so", () => {
    expect(askMayAnswer(undefined, { taskOwner: true, projectAdmin: false })).toBe(true);
    expect(askMayAnswer("task_owner", { taskOwner: false, projectAdmin: true })).toBe(false);
    expect(askMayAnswer(undefined, { taskOwner: false, projectAdmin: true })).toBe(false);
    // Owner decision G1206-256: only the people on the task answer, whatever rule an ask was stored with.
    expect(askMayAnswer("task_owner_or_admins", { taskOwner: false, projectAdmin: true })).toBe(false);
    expect(askMayAnswer("task_owner_or_admins", { taskOwner: true, projectAdmin: false })).toBe(true);
    expect(askMayAnswer("task_owner_or_admins", { taskOwner: false, projectAdmin: false })).toBe(false);
    expect(askWhoOfRisk("high")).toBe("task_owner");
    expect(askWhoOfRisk("low")).toBe("task_owner");
  });

  it("leaves the same audit fact on every surface: which Ask, what was picked, who, where, when, under which rule", () => {
    const answers = [{ optionId: "a" }, { text: "words only" }];
    const made = (facts: { taskOwner: boolean; projectAdmin: boolean; coOwner?: boolean }) => askAuditFact({ askId: "design:1", family: "design", answers, by: "b".repeat(64), surface: "slack", at: "2026-12-06T11:00:00.000Z", facts });
    const base = { askId: "design:1", family: "design", optionIds: ["a"], by: "b".repeat(64), surface: "slack", at: "2026-12-06T11:00:00.000Z", answeredByRule: "task_owner" };
    // Who answered, as the owner or as a co-owner: the only two (owner decision G1206-256).
    expect(made({ taskOwner: true, projectAdmin: false })).toEqual({ ...base, answeredAs: "owner" });
    expect(made({ taskOwner: true, projectAdmin: false, coOwner: true })).toEqual({ ...base, answeredAs: "co_owner" });
  });
});

describe("the one open Ask of a task", () => {
  const base = { stage: "PLAN", state: "WAITING" };
  it("is Understand's questions at UNDERSTAND/WAITING, the task owner's, with no default", () => {
    expect(openAskOf({ stage: "UNDERSTAND", state: "WAITING", intent: { rounds: 2, assessment: { kind: "questions", questions: [{ id: "q1", text: "Which route?" }] } } })).toEqual({ family: "understand", round: 2, questions: [{ id: "q1", text: "Which route?" }], policy: { kind: "clarify", risk: "low", who: "task_owner" } });
    expect(openAskOf({ stage: "UNDERSTAND", state: "WAITING", intent: { rounds: 1, assessment: { kind: "ready" } } })).toBeUndefined();
    expect(openAskOf({ stage: "UNDERSTAND", state: "RUNNING", intent: { rounds: 1, assessment: { kind: "questions", questions: [{ id: "q1", text: "Which route?" }] } } })).toBeUndefined();
  });

  it("is the design review's question card while it waits for answers, with the rule its risk gives", () => {
    expect(openAskOf({ ...base, designReview: review() })).toEqual({ family: "design", round: 1, questions: [QUESTION], policy: { kind: "clarify", risk: "low", who: "task_owner" } });
    expect(openAskOf({ ...base, designReview: review({ reasons: ["auth"] }) })?.policy).toEqual({ kind: "clarify", risk: "high", who: "task_owner" });
    expect(designAskPolicy({ reasons: ["money", "bug_fix"] }).risk).toBe("high");
    expect(designAskPolicy({ reasons: ["bug_fix"] }).risk).toBe("low");
  });

  it("never carries a default in this slice: no flow's Ask may be decided for a person (the default rule has no executor yet)", () => {
    expect(openAskOf({ ...base, designReview: review() })?.policy.defaultAfter).toBeUndefined();
    expect(openAskOf({ ...base, designReview: review({ reasons: ["auth"] }) })?.policy.defaultAfter).toBeUndefined();
    expect(openAskOf({ stage: "UNDERSTAND", state: "WAITING", intent: { rounds: 1, assessment: { kind: "questions", questions: [{ id: "q1", text: "Which route?" }] } } })?.policy.defaultAfter).toBeUndefined();
  });

  it("is closed once answered, and is not an Ask in any other state", () => {
    expect(openAskOf({ ...base, designReview: review({}, true) })).toBeUndefined();
    expect(openAskOf({ ...base, designReview: review({ status: "resolving" }) })).toBeUndefined();
    expect(openAskOf({ stage: "PLAN", state: "RUNNING", designReview: review({ status: "running" }) })).toBeUndefined();
    expect(openAskOf({ stage: "BUILD", state: "WAITING" })).toBeUndefined();
  });
});
