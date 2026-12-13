// TASK-STATE2 (beta matrix trial 2, 12-12): a grown change's reviews that need a person say so in the headline's room and carry an action; a task whose machine is starting offers the existing Stop; a refusal that
// misses something says exactly what; the plan's Reject says what it needs.
import { describe, expect, it } from "vitest";
import { GROWTH_WORDS, TASK_VIEW_HEADLINE_MAX, agentXError, type ActionOffer } from "@agentx/contracts";
import { growthOwedOf } from "../../packages/broker/src/core/merge/grown-owed.js";
import { refusalOfError } from "../../packages/broker/src/core/task-actions/judge.js";
import { projectTaskViewCore, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";

const H = "a".repeat(40);
const AT = "2026-12-12T12:00:00.000Z";
const open = [{ repositoryId: "app", number: 1, headSha: H, state: "open" as const }];
const flowWith = (level: "standard" | "risky", detail: string) => ({ tier: { level, headSha: H, reasons: [{ code: "lines" }], kinds: ["code"], source: "diff" }, grewAfterBuild: { from: "small", to: level, at: AT },
  quickChecks: [{ kind: "code_config", outcome: "failed", at: AT, detail: `review level=${level} head=${H} ${detail}` }] });
const offer = (id: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as ActionOffer;
const waiting = { stage: "WAIT_FOR_MERGE", state: "WAITING", path: "QUICK", definitionVersion: "1.1.0", revision: 5 } as StandingWorkflow;

describe("a grown change whose reviews need a person", () => {
  const cases: Array<[string, "standard" | "risky", string]> = [
    ["problems found", "risky", "2 findings, 1 must be fixed"],
    ["the reviewer asked as often as it will for this version", "standard", "0 findings, 0 must be fixed; did not run (call_limit); runs=1"],
    ["the reviewer asked as often as it will for this task", "standard", "0 findings, 0 must be fixed; did not run (task_call_limit); runs=1"],
    ["cannot run after three tries", "standard", "0 findings, 0 must be fixed; did not run (unavailable); runs=3; why=reviews"],
    ["a model the gateway cannot serve", "risky", "0 findings, 0 must be fixed; did not run (unsupported); runs=1"],
    ["no reviewer", "standard", "0 findings, 0 must be fixed; did not run (no_reviewer); runs=1"],
    ["the day's limit", "standard", "0 findings, 0 must be fixed; did not run (cap); runs=0; limit=day"],
    ["the project's limit", "standard", "0 findings, 0 must be fixed; did not run (cap); runs=0; limit=project"],
    ["a spend that could not be read", "standard", "0 findings, 0 must be fixed; did not run (cap); runs=0; limit=spend_unknown"],
    ["no room left", "risky", "0 findings, 0 must be fixed; did not run (cap); runs=0; limit=no_room"],
    ["room is short", "risky", "0 findings, 0 must be fixed; did not run (cap); runs=0; limit=room_short"],
    ["the task's own limit", "standard", "0 findings, 0 must be fixed; did not run (cap); runs=0"],
  ];
  it.each(cases)("%s: the whole reason and the next step fit the headline (never cut off mid-sentence), and the page has Close", (_name, level, detail) => {
    const growth = growthOwedOf({ flow: flowWith(level, detail) } as never, open)!;
    expect(growth.state).toBe("needs_you");
    const facts: StandingFacts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false, workflow: waiting, growthOwed: growth };
    const view = projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [offer("task.close")] });
    expect(view.status).toBe("needs_you");
    expect(view.headline.length).toBeLessThanOrEqual(TASK_VIEW_HEADLINE_MAX);
    expect(view.headline).not.toContain("…");
    expect(view.headline).toContain(growth.next);
    expect(view.action?.id).toBe("task.close");
    // The merge view and the press keep the full sentence.
    expect(growth.words.length).toBeGreaterThan(growth.reason.length);
  });
  it("a reader who is offered no close still sees the words (the reason and the next step), never a blank", () => {
    const growth = growthOwedOf({ flow: flowWith("risky", "1 findings, 1 must be fixed") } as never, open)!;
    const facts: StandingFacts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false, workflow: waiting, growthOwed: growth };
    const view = projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions: [] });
    expect(view.headline).toContain(GROWTH_WORDS.short.foundProblems("risky"));
  });
});

describe("a task whose machine is still starting", () => {
  const starting = (extra: Partial<StandingFacts>, actions: ActionOffer[]) => {
    const facts: StandingFacts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, workflow: { stage: "UNDERSTAND", state: "RUNNING", path: "QUICK", definitionVersion: "1.1.0", revision: 1 }, stepDue: true, ...extra };
    return projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions });
  };
  it("offers the existing Stop while the first step has not begun", () => {
    const view = starting({}, [offer("task.stop")]);
    expect(view.starting).toBe(true);
    expect(view.secondary.map((action) => action.id)).toEqual(["task.stop"]);
  });
  it("offers nothing the reader does not hold, and Stop for as long as the task works (J2: not only until the first step began)", () => {
    expect(starting({}, []).secondary).toEqual([]);
    expect(starting({ stepDue: false }, [offer("task.stop")]).secondary.map((action) => action.id)).toEqual(["task.stop"]);
  });
});

describe("a refusal that is missing something says exactly what", () => {
  it("uses the throw site's words as a sentence, never the one line that names nothing", () => {
    expect(refusalOfError(agentXError("TASK_ACTION_NEEDS_INPUT", "say why you are rejecting this plan", { reason: "needs_input", writes: "none" })).said).toBe("Say why you are rejecting this plan.");
    expect(refusalOfError(agentXError("TASK_ACTION_NEEDS_INPUT", "accept that the parts left out of this plan are left out first", { reason: "needs_input", writes: "none" })).said).toBe("Accept that the parts left out of this plan are left out first.");
  });
  it("leaves a said sentence and every other refusal as they were", () => {
    expect(refusalOfError(agentXError("TASK_ACTION_NEEDS_INPUT", "x", { reason: "needs_input", writes: "none", said: "Say so." })).said).toBe("Say so.");
    expect(refusalOfError(agentXError("TASK_ACTION_STALE", "stale", { reason: "stale", writes: "none" })).said).toBeUndefined();
  });
});
