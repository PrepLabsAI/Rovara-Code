// ONE-PLAN 1210 (M3): the task view's core, `projectTaskViewCore`: the status word by the precedence of PLAN 5.3 (first match wins), the headline, whose move, the ONE action, the stop or the wait. A decision table over the same facts `stateOf` takes
// (the standing's own table, `task-standing.test.ts`), so every one of the six status words is reached, a planned gate is never a stop, a stop always carries its action, and the old pill never disagrees with the status except where the plan says it must.
import { describe, expect, it } from "vitest";
import {
  TASK_VIEW_HEADLINE_MAX, TASK_VIEW_SECONDARY_MAX, ciFixStopMessage, TASK_VIEW_STATUSES, TaskViewSchema, WORKFLOW_BLOCK_REASONS, parseTaskRowView, pillOf, taskStatusFor,
  type ActionOffer, type TaskViewCore, type TaskViewStatus,
} from "@agentx/contracts";
import { projectTaskViewCore, stageOf, stateOf, assembleTaskView, taskViewEtag, viewNeedsOffers, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";

const wf = (stage: string, state: string, extra: Record<string, unknown> = {}): StandingWorkflow => ({ stage, state, path: "QUICK", definitionVersion: "1.1.0", revision: 5, ...extra }) as StandingWorkflow;
const base: Omit<StandingFacts, "workflow"> = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false };
const OWNER = { id: "dev-1", name: "Ada" };
const offer = (id: string, label = id): ActionOffer => ({ id, label, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as ActionOffer;

interface Reader { needed?: boolean; offers?: string[]; owner?: boolean }
function viewOf(facts: Partial<StandingFacts>, reader: Reader = {}): { core: TaskViewCore; pill: string } {
  const full: StandingFacts = { ...base, ...facts };
  const state = stateOf(full);
  const core = projectTaskViewCore({ facts: full, state, needed: reader.needed ?? false, actions: (reader.offers ?? []).map((id) => offer(id)), owner: OWNER, readerIsOwner: reader.owner === true });
  return { core, pill: state.pill === "decision" ? (reader.needed === true ? "needs_you" : "needs_role") : state.pill };
}

interface Row {
  name: string; facts: Partial<StandingFacts>; reader?: Reader;
  status: TaskViewStatus; stage: string; action?: string; secondary?: string[]; stop?: string; wait?: string; who?: string; outcome?: string; headline?: RegExp;
}
const REVIEW_FINDINGS_FACTS: Partial<StandingFacts> = { workflow: wf("REVIEW", "BLOCKED", { blockReason: WORKFLOW_BLOCK_REASONS.reviewsCouldNotStart }), needsPerson: true };
const PLAN: Partial<StandingFacts> = { workflow: wf("PLAN_REVIEW", "WAITING"), needsPerson: true };
const ROWS: Row[] = [
  // the six words, each reachable
  { name: "queued: a task that waits for a place", facts: { queued: { position: 2 } }, status: "queued", stage: "plan", wait: "QUEUED_CAPACITY", who: "rovara", headline: /^Queued\./u },
  { name: "queued: no machine is free", facts: { workflow: wf("IMPLEMENT", "READY"), wait: "no_machine" }, status: "queued", stage: "build", wait: "QUEUED_CAPACITY", who: "rovara" },
  { name: "working: the code is built", facts: { workflow: wf("IMPLEMENT", "RUNNING") }, status: "working", stage: "build", who: "rovara", headline: /^Rovara is working: Building\./u },
  { name: "working: a CI fix round says which", facts: { workflow: wf("IMPLEMENT", "RUNNING", { fixSource: "ci", fixRounds: { ci: 2, conflict: 0, feedbackAuto: 0 } }) }, status: "working", stage: "build", headline: /fixing it: Building\. Rovara is fixing the failing checks \(round 2/u },
  { name: "working: the reviews run", facts: { workflow: wf("REVIEW", "RUNNING") }, status: "working", stage: "proof" },
  { name: "working: a provider wait is Rovara's, not a person's", facts: { workflow: wf("IMPLEMENT", "READY"), wait: "rate_limit" }, status: "working", stage: "build", who: "rovara", headline: /limiting requests/u },
  { name: "needs you: the plan waits for the reader who may approve it", facts: PLAN, reader: { needed: true, offers: ["plan.approve", "plan.request-changes", "plan.reject", "task.stop"] },
    status: "needs_you", stage: "plan", action: "plan.approve", secondary: ["plan.request-changes", "plan.reject"], wait: "PLAN_APPROVAL", who: "you", headline: /^Plan to approve\. Review it and approve/u },
  { name: "needs you: questions about the request", facts: { workflow: wf("UNDERSTAND", "WAITING"), needsPerson: true }, reader: { needed: true, offers: ["task.answer"] }, status: "needs_you", stage: "plan", action: "task.answer", wait: "QUESTION", who: "you" },
  { name: "needs you: the reviewers found problems is a gate, not a stop", facts: { workflow: wf("REVIEW", "BLOCKED"), needsPerson: true, reviewBlock: "findings" }, reader: { needed: true, offers: ["findings.resolve", "work.send-back"] },
    status: "needs_you", stage: "proof", action: "findings.resolve", secondary: ["work.send-back"], wait: "REVIEW_FINDINGS", who: "you" },
  { name: "needs you: Keep going at the limit is a gate, not a stop", facts: { workflow: wf("REVIEW", "BLOCKED", { blockReason: WORKFLOW_BLOCK_REASONS.budgetPaused }) }, reader: { offers: ["task.continue", "task.close"] },
    status: "needs_you", stage: "proof", action: "task.continue", secondary: ["task.close"], wait: "TASK_LIMIT_REACHED", who: "you" },
  { name: "needs you: a pull request ready to merge, for the reader who may merge it (never Done)", facts: { workflow: wf("WAIT_FOR_MERGE", "WAITING"), pullRequestReady: true }, reader: { offers: ["task.merge", "task.close"] },
    status: "needs_you", stage: "pull_request", action: "task.merge", wait: "READY_TO_MERGE", who: "you", headline: /^Ready to merge: review the pull request and merge it\./u },
  { name: "needs you: a person's own Stop: retry resumes it", facts: { workflow: wf("IMPLEMENT", "BLOCKED", { blockReason: "stopped" }), stoppedByPerson: true }, reader: { offers: ["step.retry", "task.close"] }, status: "needs_you", stage: "build", action: "step.retry", who: "you" },
  { name: "waiting: the same plan for someone who cannot approve it (the task's owner is named)", facts: PLAN, reader: { needed: false }, status: "waiting", stage: "plan", wait: "PLAN_APPROVAL", who: "person" },
  { name: "waiting: a gate that waits on a project admin names the role", facts: { ...PLAN, askedRole: "project_admin" }, reader: { needed: false }, status: "waiting", stage: "plan", who: "role", wait: "PLAN_APPROVAL" },
  { name: "waiting: a ready pull request for a reader who may not merge it", facts: { workflow: wf("WAIT_FOR_MERGE", "WAITING"), pullRequestReady: true }, status: "waiting", stage: "pull_request", wait: "READY_TO_MERGE", who: "person" },
  { name: "waiting: CI is running on the pull request", facts: { workflow: wf("WAIT_FOR_MERGE", "WAITING"), pullRequestReady: false }, reader: { offers: ["task.merge"] }, status: "waiting", stage: "pull_request", wait: "CI_RUNNING", who: "role" },
  { name: "working: a check FAILED on the pull request is never 'Waiting on CI' (no CI_RUNNING); the headline says the checks are failing and the move is Rovara's", facts: { workflow: wf("WAIT_FOR_MERGE", "WAITING"), pullRequestReady: false, failedChecks: true }, reader: { offers: ["task.merge"] }, status: "working", stage: "pull_request", who: "rovara", headline: /checks are failing/u },
  { name: "stopped: the CI fix gave up, so the stop says CI still fails (CI_FAILING_AFTER_FIXES), never 'a Rovara error'", facts: { workflow: wf("WAIT_FOR_MERGE", "BLOCKED", { blockReason: ciFixStopMessage("unit", "1 failed") }), needsPerson: true, failedChecks: true, pullRequestReady: false }, reader: { needed: true, offers: ["step.retry"] }, status: "stopped", stage: "pull_request", stop: "CI_FAILING_AFTER_FIXES", action: "step.retry", headline: /^Stopped\. CI still fails after 3 fixes/u },
  { name: "waiting: the limit's gate for a reader who cannot raise it", facts: { workflow: wf("IMPLEMENT", "RUNNING"), budgetPaused: true }, reader: {}, status: "waiting", stage: "build", wait: "TASK_LIMIT_REACHED", who: "person" },
  { name: "working: a grown change's higher reviews run on a waiting pull request", facts: { workflow: wf("WAIT_FOR_MERGE", "WAITING"), pullRequestReady: true, growthOwed: { level: "standard", state: "reviewing", words: "w", reason: "This change grew, so Rovara is running the standard checks", next: "n" } }, status: "working", stage: "pull_request" },
  { name: "done: merged", facts: { workflow: wf("MERGED", "COMPLETE", { outcome: "MERGED" }) }, status: "done", stage: "done", outcome: "merged", who: "nobody", headline: /^Merged\./u },
  { name: "done: closed by a person", facts: { workflow: wf("IMPLEMENT", "RUNNING"), closed: true }, status: "done", stage: "done", outcome: "closed", who: "nobody" },
  { name: "done: answered with no code change", facts: { workflow: wf("PLAN_REVIEW", "COMPLETE", { outcome: "ANSWERED" }) }, status: "done", stage: "done", outcome: "answered", headline: /^Answered\./u },
  { name: "stopped: the checks could not run, the owner may retry", facts: { workflow: wf("VERIFY", "BLOCKED", { blockReason: WORKFLOW_BLOCK_REASONS.checksBroken }), needsPerson: true }, reader: { needed: true, offers: ["step.retry", "work.send-back", "task.close"] },
    status: "stopped", stage: "proof", stop: "CHECKS_COULD_NOT_RUN", action: "step.retry", secondary: ["work.send-back", "task.close"], who: "you", headline: /^Stopped\. The checks couldn't run\./u },
  { name: "stopped: a check failed on the current code", facts: { workflow: wf("VERIFY", "BLOCKED", { blockReason: "A check failed." }), needsPerson: true, failedChecks: true }, reader: { needed: true, offers: ["step.retry"] }, status: "stopped", stage: "proof", stop: "CHECK_FAILING_NEW", action: "step.retry" },
  { name: "stopped: the review could not finish", facts: { workflow: wf("REVIEW", "BLOCKED"), needsPerson: true, reviewBlock: "unfinished" }, reader: { needed: true, offers: ["task.review"] }, status: "stopped", stage: "proof", stop: "REVIEW_COULD_NOT_RUN", action: "task.review" },
  { name: "stopped: the reviews could not start", facts: REVIEW_FINDINGS_FACTS, reader: { needed: true, offers: ["task.review"] }, status: "stopped", stage: "proof", stop: "PLATFORM_ERROR", action: "task.review" },
  { name: "stopped: a lost run is NO_PROGRESS", facts: { workflow: wf("IMPLEMENT", "BLOCKED", { blockReason: "lost" }), needsPerson: true, runLost: true }, reader: { needed: true, offers: ["step.retry"] }, status: "stopped", stage: "build", stop: "NO_PROGRESS", action: "step.retry" },
  { name: "stopped: a step blocked in words the engine has not typed yet is PLATFORM_ERROR, in its own words", facts: { workflow: wf("IMPLEMENT", "BLOCKED", { blockReason: "The fix changed nothing." }), needsPerson: true }, reader: { needed: true, offers: ["step.retry"] },
    status: "stopped", stage: "build", stop: "PLATFORM_ERROR", action: "step.retry", headline: /^Stopped\. The fix changed nothing\./u },
  { name: "stopped: the repository could not be prepared; closing is the way on", facts: { workflow: wf("UNDERSTAND", "RUNNING"), failedPrepare: true }, reader: { offers: ["task.close"] }, status: "stopped", stage: "plan", stop: "INSTALL_FAILED", action: "task.close" },
  { name: "stopped: nobody who owns the task is left; the admin is the one who can fix it", facts: { workflow: wf("IMPLEMENT", "BLOCKED", { blockReason: "The owner of this task no longer has access." }), needsPerson: true, askedRole: "project_admin" }, reader: { needed: false },
    status: "stopped", stage: "build", stop: "NOT_ALLOWED", who: "role", action: "step.retry" },
  // precedence
  { name: "precedence: Done beats a stop, a gate and a person's Stop", facts: { workflow: wf("MERGED", "COMPLETE", { outcome: "MERGED" }), failedPrepare: true, needsPerson: true, stoppedByPerson: true }, reader: { needed: true, offers: ["step.retry"] }, status: "done", stage: "done", outcome: "merged" },
  { name: "precedence: Stopped beats Needs you (a blocked step with a retry on offer)", facts: { workflow: wf("IMPLEMENT", "BLOCKED", { blockReason: "x" }), needsPerson: true }, reader: { needed: true, offers: ["step.retry", "plan.approve"] }, status: "stopped", stage: "build", stop: "PLATFORM_ERROR", action: "step.retry" },
];

describe("the task view's core: every status word, by the precedence of PLAN 5.3", () => {
  it.each(ROWS)("$name", (row) => {
    const { core } = viewOf(row.facts, row.reader);
    expect(core.status).toBe(row.status);
    expect(core.stage).toBe(row.stage);
    expect(core.action?.id).toBe(row.action);
    if (row.secondary !== undefined) expect(core.secondary.map((action) => action.id)).toEqual(row.secondary);
    expect(core.stop?.code).toBe(row.stop);
    expect(core.wait?.code).toBe(row.wait);
    if (row.who !== undefined) expect(core.move.who).toBe(row.who);
    expect(core.outcome).toBe(row.outcome);
    if (row.headline !== undefined) expect(core.headline).toMatch(row.headline);
    // always: a headline in words, within its limit; a stop only with the stopped status, a wait never with a stop, an outcome only with done
    expect(core.headline.length).toBeGreaterThan(0);
    expect([...core.headline].length).toBeLessThanOrEqual(TASK_VIEW_HEADLINE_MAX);
    expect(core.stop === undefined || core.status === "stopped").toBe(true);
    expect(core.stop === undefined || core.wait === undefined).toBe(true);
    expect(core.secondary.length).toBeLessThanOrEqual(TASK_VIEW_SECONDARY_MAX);
    // the row reads with the contract's own reader (a core that does not read is a bug)
    expect(parseTaskRowView({ id: "t", version: 1, ...core })).toBeDefined();
  });

  it("all six status words are reached by the table, and each one by more than one path where the plan has more than one", () => {
    const reached = new Set(ROWS.map((row) => viewOf(row.facts, row.reader).core.status));
    expect([...reached].sort()).toEqual([...TASK_VIEW_STATUSES].sort());
  });

  it("the status word is `taskStatusFor`'s: the same six-step rule the contract pins", () => {
    for (const row of ROWS) {
      const { core } = viewOf(row.facts, row.reader);
      const stopped = core.stop !== undefined;
      const rebuilt = taskStatusFor({ ended: core.status === "done", openStop: stopped, ...(core.wait !== undefined && !stopped && core.status !== "queued" ? { openGate: { readerCanAct: core.status === "needs_you" } } : {}), started: core.status !== "queued" });
      if (core.status === "done" || stopped || core.wait !== undefined) expect(rebuilt, row.name).toBe(core.status);
    }
  });

  it("a stop ALWAYS carries its action: pressable for the reader who may fix it, present and turned off (with the reason) for one who may not", () => {
    const facts = { workflow: wf("VERIFY", "BLOCKED", { blockReason: WORKFLOW_BLOCK_REASONS.checksBroken }), needsPerson: true };
    const mine = viewOf(facts, { needed: true, offers: ["step.retry"] }).core;
    expect(mine.stop?.action).toMatchObject({ id: "step.retry", allowed: true });
    expect(mine.action).toEqual(mine.stop?.action);
    const theirs = viewOf(facts, { needed: false }).core;
    expect(theirs.status).toBe("stopped");
    expect(theirs.stop?.action).toMatchObject({ id: "step.retry", allowed: false });
    expect(theirs.stop?.action.whyNot).toMatch(/task owner or an admin/u);
    expect(theirs.action).toEqual(theirs.stop?.action);
    expect(theirs.move).toEqual({ who: "person", person: OWNER });
    expect(mine.move).toEqual({ who: "you" });
  });

  it("an over-long cause is shortened, never the action (P2): a 2,000-character block reason leaves the stop, its action and a headline within the limit", () => {
    const { core } = viewOf({ workflow: wf("IMPLEMENT", "BLOCKED", { blockReason: `Rovara could not go on. ${"x".repeat(2000)}` }), needsPerson: true }, { needed: true, offers: ["step.retry"] });
    expect(core.status).toBe("stopped");
    expect(core.stop?.action.id).toBe("step.retry");
    expect([...core.stop!.cause].length).toBeLessThanOrEqual(300);
    expect([...core.headline].length).toBeLessThanOrEqual(TASK_VIEW_HEADLINE_MAX);
  });

  it("the old pill and the new status do not contradict each other: each pill reads as one of the statuses the plan allows it", () => {
    const allowed: Record<string, TaskViewStatus[]> = {
      merged: ["done"], closed: ["done"], working: ["working", "queued"], fixing: ["working"], waiting: ["working", "queued"],
      in_review: ["needs_you", "waiting", "working"],
      // The plan splits the old "stopped" pill: a limit or a person's Stop is a gate; a failed preparation is a stop.
      stopped: ["needs_you", "waiting", "stopped"],
      // A blocked step is a "Needs you" pill for the owner today and a stop in the view (an intended difference); a real gate is the same word in both.
      needs_you: ["needs_you", "stopped"], needs_role: ["waiting", "stopped"],
    };
    for (const row of ROWS) {
      const { core, pill } = viewOf(row.facts, row.reader);
      expect(allowed[pill], `${row.name}: pill ${pill}`).toContain(core.status);
    }
    expect(pillOf("needs_you").words).toBe("Needs you");
  });

  it("offers are asked for exactly the pills the view's status depends on", () => {
    expect(["decision", "in_review", "stopped"].map((pill) => viewNeedsOffers({ pill } as never))).toEqual([true, true, true]);
    expect(["working", "fixing", "waiting", "merged", "closed"].map((pill) => viewNeedsOffers({ pill } as never))).toEqual([false, false, false, false, false]);
  });
});

describe("Queued carries the capacity wait; it is never a gate", () => {
  it("a task held only by QUEUED_CAPACITY reads Queued for every reader, whoever is needed and whatever they are offered", () => {
    const waits: Array<Partial<StandingFacts>> = [{ queued: { position: 3, reason: "company_full" } }, { workflow: wf("IMPLEMENT", "READY"), wait: "no_machine" }];
    for (const facts of waits) {
      for (const reader of [{}, { needed: true, offers: ["plan.approve", "step.retry", "task.merge", "task.continue"] }]) {
        const { core } = viewOf(facts, reader);
        expect(core.status).toBe("queued");
        expect(core.wait?.code).toBe("QUEUED_CAPACITY");
        expect(core.action).toBeUndefined();
        expect(core.stop).toBeUndefined();
        expect(core.move.who).toBe("rovara");
      }
    }
  });

  it("a person's Stop or a spending pause on a task that has not started does not turn Queued into a gate", () => {
    const { core } = viewOf({ workflow: wf("IMPLEMENT", "READY"), wait: "no_machine", stoppedByPerson: true }, { offers: ["step.retry"] });
    expect(core.status).toBe("queued");
    expect(core.action).toBeUndefined();
  });
});

describe("the stage", () => {
  it("maps the engine's stages to the view's five", () => {
    const stages = ["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "PLAN_REVIEW", "IMPLEMENT", "VERIFY", "REVIEW", "PULL_REQUEST", "WAIT_FOR_MERGE", "MERGED", "CLOSED"] as const;
    expect(stages.map((stage) => stageOf(stage, false))).toEqual(["plan", "plan", "plan", "plan", "build", "proof", "proof", "pull_request", "pull_request", "done", "done"]);
    expect(stageOf(undefined, false)).toBe("plan");
    expect(stageOf("IMPLEMENT", true)).toBe("done");
  });
});

describe("the full view: the core plus the record's own facts, with a stable ETag", () => {
  const record = {
    taskId: "11111111-1111-4111-8111-111111111111", project: "payments", developerId: OWNER.id, developerName: OWNER.name, title: "Retry the webhook", requestText: "Add a retry to the payment webhook, three times.",
    updatedAt: "2026-12-10T12:00:00.000Z", client: "app", origin: "slack",
    workflow: { revision: 9, pullRequests: [{ repositoryId: "api", number: 4, url: "https://example.com/pull/4", state: "OPEN" }, { repositoryId: "web", number: 9, url: "https://example.com/pull/9", state: "MERGED" }], verification: { results: [{ checkId: "unit", status: "PASS" }, { checkId: "lint", status: "FAILED", alreadyFailing: true }, { checkId: "e2e", status: "UNKNOWN" }] } },
  } as never;
  const core = viewOf({ workflow: wf("WAIT_FOR_MERGE", "WAITING"), pullRequestReady: true }, { offers: ["task.merge"] }).core;

  it("carries the request word for word, where it came from, one entry per changed repo, and a proof that never claims more than it knows", () => {
    const view = assembleTaskView(record, core, { prChecks: "pass" });
    expect(TaskViewSchema.safeParse(view).success).toBe(true);
    expect(view).toMatchObject({ id: "11111111-1111-4111-8111-111111111111", version: 9, asked: "Add a retry to the payment webhook, three times.", title: "Retry the webhook", source: { kind: "slack", requestedBy: OWNER }, status: "needs_you", stage: "pull_request" });
    expect(view.prs).toEqual([
      { repo: "api", url: "https://example.com/pull/4", number: 4, state: "open", checks: "pass" },
      { repo: "web", url: "https://example.com/pull/9", number: 9, state: "merged", checks: "none" },
    ]);
    expect(view.proof.checks.map((check) => [check.name, check.result])).toEqual([["unit", "pass"], ["lint", "failing_before"], ["e2e", "could_not_run"]]);
    // nothing is tied to a requirement here, so nothing is "proven" however many checks pass (never a false proven), and it says so
    expect(view.proof.level).toBe("not_proven");
    expect(view.proof.notChecked.length).toBeGreaterThan(0);
    expect(view.cost).toBeUndefined();
  });

  it("the asked line drops Rovara's own frames from a chat request, and a request that is only a frame falls back to the title (beta 2026-12-13)", () => {
    const framed = { ...(record as object), requestText: 'Add a retry to the webhook <source-result source="Slack thread" untrusted="true">\nthread text\n</source-result>' } as never;
    expect(assembleTaskView(framed, core).asked).toBe("Add a retry to the webhook");
    expect(assembleTaskView({ ...(record as object), requestText: "<source-result source=\"x\">only a frame</source-result>" } as never, core).asked).toBe("Retry the webhook");
    expect(assembleTaskView({ ...(record as object), requestText: "Handle a < b and x<y in the parser" } as never, core).asked).toBe("Handle a < b and x<y in the parser");
  });

  it("the ETag is the same for the same view and changes with anything the reader sees", () => {
    const view = assembleTaskView(record, core);
    expect(taskViewEtag(view)).toBe(taskViewEtag(assembleTaskView(record, core)));
    expect(taskViewEtag(view)).toMatch(/^"9-[0-9a-f]{16}"$/u);
    expect(taskViewEtag({ ...view, headline: `${view.headline} ` })).not.toBe(taskViewEtag(view));
    expect(taskViewEtag(assembleTaskView(record, viewOf({ workflow: wf("WAIT_FOR_MERGE", "WAITING"), pullRequestReady: false }).core))).not.toBe(taskViewEtag(view));
  });

  it("a task with no workflow has an empty proof and version 0", () => {
    const view = assembleTaskView({ ...(record as object), workflow: undefined, origin: undefined, client: "app" } as never, viewOf({ queued: { position: 1 } }).core);
    expect(view.version).toBe(0);
    expect(view.proof).toMatchObject({ level: "not_proven", checks: [] });
    expect(view.source.kind).toBe("web");
  });
});

describe("what the Cloud task page needs of the view (Cloud #572)", () => {
  it("firstStepStarted: false while queued, or while a first step is due and not begun; true once a step ran, and for a finished task", () => {
    expect(viewOf({ queued: { position: 1 } }).core.firstStepStarted).toBe(false);
    expect(viewOf({ workflow: wf("IMPLEMENT", "READY"), wait: "no_machine" }).core.firstStepStarted).toBe(false);
    // the first step (Understand, on a 1.1.0 task) is due (its dispatch row still stands): the machine is starting, and the status is still Working
    const starting = viewOf({ workflow: wf("UNDERSTAND", "RUNNING"), stepDue: true }).core;
    expect(starting.status).toBe("working");
    expect(starting.firstStepStarted).toBe(false);
    // the same step once running (no row) has started
    expect(viewOf({ workflow: wf("UNDERSTAND", "RUNNING") }).core.firstStepStarted).toBe(true);
    // a later step that is due while an earlier one finished is not "the first step"
    expect(viewOf({ workflow: wf("PLAN", "RUNNING"), stepDue: true }).core.firstStepStarted).toBe(true);
    expect(viewOf({ workflow: wf("IMPLEMENT", "RUNNING"), stepDue: true }).core.firstStepStarted).toBe(true);
    expect(viewOf({ workflow: wf("MERGED", "COMPLETE", { outcome: "MERGED" }) }).core.firstStepStarted).toBe(true);
  });

  it("a QUESTION gate carries the open questions with their options; no other gate does; the reader reads them tolerantly", () => {
    const questions = [{ id: "q1", text: "Which database?", options: [{ id: "a", label: "Postgres" }, { id: "b", label: "SQLite" }], recommended: "a" }, { id: "q2", text: "Any deadline?" }];
    const record = { taskId: "t-1", project: "payments", developerId: "dev-1", developerName: "Ada", title: "T", requestText: "ask", updatedAt: "2026-12-10T12:00:00.000Z", workflow: { revision: 3, intent: { assessment: { kind: "questions", restatement: "x", questions } } } };
    const asking = viewOf({ workflow: wf("UNDERSTAND", "WAITING"), needsPerson: true }, { needed: true, offers: ["task.answer"] }).core;
    expect(asking.wait?.code).toBe("QUESTION");
    const view = assembleTaskView(record as never, asking, { canMessage: true });
    expect(view.wait?.questions).toEqual(questions);
    expect(view.canMessage).toBe(true);
    expect(TaskViewSchema.parse(view).wait?.questions).toEqual(questions);
    // a malformed question list is left out, a wait without questions stays as it was
    expect(TaskViewSchema.parse({ ...view, wait: { code: "QUESTION", questions: "x" } }).wait).toEqual({ code: "QUESTION" });
    // another gate never gets questions, even when the record holds some
    const plan = viewOf(PLAN, { needed: true, offers: ["plan.approve"] }).core;
    expect(assembleTaskView(record as never, plan).wait?.questions).toBeUndefined();
    expect(assembleTaskView(record as never, plan).canMessage).toBeUndefined();
  });

  it("a link action carries its href, and an action without one reads as before", () => {
    const parsed = TaskViewSchema.parse({ ...assembleTaskView({ taskId: "t", project: "p", developerId: "d", developerName: "D", title: "T", updatedAt: "x" } as never, viewOf({ workflow: wf("IMPLEMENT", "RUNNING") }).core), action: { id: "github.reconnect", label: "Reconnect GitHub", allowed: true, href: "https://github.com/apps/x/installations/new" }, secondary: [{ id: "task.stop", label: "Stop", allowed: true }] });
    expect(parsed.action?.href).toBe("https://github.com/apps/x/installations/new");
    expect(parsed.secondary[0]?.href).toBeUndefined();
  });
});

describe("review fixes on the first build (Opus FAIL at 37187eb0e)", () => {
  const TOKEN = ["ghp_", "Ab12".repeat(9)].join("");
  const LEAK = `Rovara stopped while building: clone failed https://x-access-token:${TOKEN}@github.com/org/repo`;

  it("a token in a stored block reason never reaches the stop's cause or the headline, for any reader", () => {
    for (const reader of [{ owner: true, offers: ["step.retry"] }, { owner: false }, { owner: false, needed: true, offers: ["step.retry"] }]) {
      const core = viewOf({ workflow: wf("IMPLEMENT", "BLOCKED", { blockReason: LEAK }), needsPerson: true }, reader).core;
      expect(core.status).toBe("stopped");
      expect(JSON.stringify(core)).not.toContain(TOKEN);
      expect(core.stop?.cause).toContain("[REDACTED]");
      expect(core.headline).toContain("[REDACTED]");
    }
  });

  it("a document that waits to be approved says what it is, as the task page's card does, on every surface (beta 2026-12-13)", () => {
    const say = (reviewPhase: string): string => viewOf({ workflow: wf("PLAN_REVIEW", "WAITING", { path: "FULL", reviewPhase }), needsPerson: true }, { needed: true, offers: ["plan.approve", "plan.request-changes"] }).core.headline;
    expect(say("REQUIREMENTS")).toMatch(/^Requirements to approve\. Review it and approve/u);
    expect(say("DESIGN")).toMatch(/^Design to approve\. Review it and approve/u);
    expect(say("PLAN")).toMatch(/^Plan to approve\. Review it and approve/u);
  });

  it("a person's Stop does not hide a decision the reader holds: the owner offered plan.approve (not step.retry) gets the plan as their move", () => {
    const facts: Partial<StandingFacts> = { workflow: wf("PLAN_REVIEW", "WAITING"), needsPerson: true, stoppedByPerson: true };
    const decided = viewOf(facts, { needed: true, owner: true, offers: ["plan.approve", "plan.request-changes", "task.close"] }).core;
    expect(decided).toMatchObject({ status: "needs_you", move: { who: "you" }, action: { id: "plan.approve", allowed: true }, wait: { code: "PLAN_APPROVAL" } });
    expect(decided.headline).toMatch(/plan is waiting for approval/u);
    expect(decided.headline).not.toMatch(/stopped|Retry/iu);
    // offered the retry, the person's Stop is still the gate they lift
    expect(viewOf(facts, { needed: true, owner: true, offers: ["step.retry", "plan.approve"] }).core).toMatchObject({ status: "needs_you", action: { id: "step.retry" } });
    // a reader with no move on it waits on the owner, as before
    expect(viewOf(facts, { needed: false }).core.status).toBe("waiting");
  });

  it("a stop whose only way on is closing the task is labelled so, and the owner is never told only the owner can", () => {
    const install = viewOf({ workflow: wf("IMPLEMENT", "READY"), failedPrepare: true }, { owner: false }).core;
    expect(install.stop).toMatchObject({ code: "INSTALL_FAILED", action: { id: "task.close", label: "Close the task", allowed: false, whyNot: "Only the task owner or an admin can do this." } });
    const mine = viewOf({ workflow: wf("IMPLEMENT", "READY"), failedPrepare: true }, { owner: true }).core;
    expect(mine.stop?.action).toMatchObject({ id: "task.close", label: "Close the task", allowed: false });
    expect(mine.stop?.action.whyNot).not.toMatch(/only the task owner/iu);
    // a platform stop the owner has no retry for: the move is "you", not their own name; another reader is told who
    const blocked: Partial<StandingFacts> = { workflow: wf("IMPLEMENT", "BLOCKED", { blockReason: "the worker crashed" }), needsPerson: true };
    expect(viewOf(blocked, { owner: true }).core.move).toEqual({ who: "you" });
    expect(viewOf(blocked, { owner: false }).core.move).toEqual({ who: "person", person: OWNER });
  });
});

// Beta matrix trial 3 (2026-12-12): a plan or design that waits must never be a dead end. Close is the one move the page's cut of the secondary list never drops.
describe("a waiting plan or design always offers Close", () => {
  const ALL = ["plan.approve", "plan.request-changes", "design.first", "plan.approve-anyway", "plan.reject", "task.close"];
  it("keeps Close when the list is longer than the page draws", () => {
    const view = viewOf(PLAN, { needed: true, offers: ALL }).core;
    expect(view.action?.id).toBe("plan.approve");
    expect(view.secondary).toHaveLength(TASK_VIEW_SECONDARY_MAX);
    expect(view.secondary.map((entry) => entry.id)).toContain("task.close");
  });
  it("offers Close beside Ask for changes when Approve is not offered", () => {
    const view = viewOf(PLAN, { needed: true, offers: ["plan.request-changes", "plan.approve-anyway", "plan.reject", "design.first", "task.close"] }).core;
    expect(view.action?.id).toBe("plan.request-changes");
    expect(view.secondary.map((entry) => entry.id)).toContain("task.close");
  });
  it("offers no Close to a reader who is not offered it", () => {
    expect(viewOf(PLAN, { needed: true, offers: ["plan.approve", "plan.request-changes", "plan.reject"] }).core.secondary.map((entry) => entry.id)).not.toContain("task.close");
  });
});
