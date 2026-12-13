// JOURNEY-CODE process fix (FABLE-REVIEW-1213-JOURNEY section 4): a table over every task state and every kind of person (owner, teammate, admin, maintainer, someone not allowed). For each pair the one task view is built the way the page
// builds it (`taskStandingFor`, the real registry offers over a real seeded task) and the rule is asserted:
//   1. a view that says "Needs you" or "Stopped" for a reader holds a button that reader may press, never a bare headline;
//   2. every button of the view that is not a link is a move the action door accepts for that reader (it is among the reader's own offers);
//   3. in every open state at least one kind of person holds a move, and the task's owner always holds one (Close, at least);
//   4. nobody who may not read the task is given a view at all.
import { describe, expect, it } from "vitest";
import { InputFieldSchema, PlanCardApprovalFieldSchema, approvalFieldAsInputField, AlsoApprovingGroupSchema, OUTCOME_LABEL, STAGE_LABEL, STATUS_LABEL, TASK_STATUS_STATES, WorkflowSnapshotSchema, createWorkflowSnapshot, stepNameOfStage, stopWords, taskStatusInViewWords, WAIT_CODES, type ActionOffer, type TaskViewAction } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { actionsFor, type ActionCaller, type ActionEnv, type MergeHost, type PlanHost } from "../../packages/broker/src/core/task-actions/index.js";
import { projectTaskViewCore, stateOf, taskStandingFor, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { OWNER_KEY, PLAN_ARTIFACT, TASK_ID, NOW, code, blockedReview, report, PARSER, seed, taskOf, type Seeded } from "../support/task-actions-world.js";

const MAINTAINER = "maintainer-1";
const ADMIN = "admin-1";
const TEAMMATE = "teammate-1";
const STRANGER = "stranger-1";

const access = () => ({
  ...createOwnerTaskAccess(),
  canAct: async (principal: { personId: string }) => principal.personId !== STRANGER,
  canRead: async (principal: { personId: string }) => principal.personId !== STRANGER,
  ownerActing: async (principal: { personId: string }, task: { ownerKey: string }) => (principal.personId === "local-owner" ? { actorId: task.ownerKey } : undefined),
  projectAdministers: async (principal: { personId: string }) => principal.personId === MAINTAINER,
});

const READERS: Array<{ kind: string; personId: string; companyRole: "owner" | "admin" | "member" | undefined; reads: boolean }> = [
  { kind: "owner", personId: "local-owner", companyRole: "member", reads: true },
  { kind: "teammate", personId: TEAMMATE, companyRole: "member", reads: true },
  { kind: "admin", personId: ADMIN, companyRole: "admin", reads: true },
  { kind: "maintainer", personId: MAINTAINER, companyRole: "member", reads: true },
  { kind: "not allowed", personId: STRANGER, companyRole: "member", reads: false },
];

const planHost: PlanHost = {
  decidesHighRisk: true,
  facts: async () => ({ risk: "low", riskReasons: [], reasonRequired: false }),
  decide: async () => ({ status: "decided" }),
};
const unreadablePlanHost: PlanHost = { ...planHost, facts: async () => undefined };
const mergeHost: MergeHost = {
  standing: async (caller) => ({ may: caller.principal.personId === "local-owner" || caller.principal.personId === ADMIN || caller.principal.personId === MAINTAINER }),
  readiness: async () => ({ ready: false }),
  press: async () => undefined,
};

const base = (extra: Record<string, unknown>) => WorkflowSnapshotSchema.parse({
  ...createWorkflowSnapshot({ taskId: TASK_ID, ownerId: OWNER_KEY, now: NOW, definitionVersion: "1.1.0" }), revision: 6, artifacts: [PLAN_ARTIFACT], ...extra,
});
const withCandidate = { candidate: code, checkPolicy: { required: [{ id: "unit", label: "Unit", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [], proposed: [] } };
const passing = { verification: { candidateDigest: code.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "unit", status: "PASS" }] } };
const failing = { verification: { candidateDigest: code.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "unit", status: "FAILED" }] } };
const pullRequests = [{ repositoryId: "demo", number: 7, url: "https://github.com/acme/demo/pull/7", state: "OPEN", required: true, headSha: "1".repeat(40), candidateDigest: code.digest }];
const reviewed = { reviews: [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])] };

interface Row { name: string; workflow: ReturnType<typeof base> | null; task?: Record<string, unknown>; workspace?: Record<string, unknown>; plan?: PlanHost; done?: true; deps?: Partial<TaskFlowDeps> }
const atLimit = { stage: "IMPLEMENT", state: "BLOCKED", path: "QUICK", blockReason: stopWords({ limit: "keep_going" }), stop: { limit: "keep_going" }, ...withCandidate };

const ROWS: Row[] = [
  { name: "no workflow yet (a plain task)", workflow: null },
  { name: "queued for a place", workflow: null, task: { queued: { at: NOW } } },
  { name: "Understand is starting", workflow: base({ stage: "UNDERSTAND", state: "RUNNING" }) },
  { name: "Understand asks questions", workflow: base({ stage: "UNDERSTAND", state: "WAITING", intent: { rounds: 1, pathFrom: "understand", answers: [], assessment: { kind: "questions", restatement: "Add a flag.", questions: [{ id: "q1", text: "Which flag?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], recommended: "a" }] } } }) },
  { name: "planning", workflow: base({ stage: "PLAN", state: "RUNNING", path: "QUICK" }) },
  { name: "the plan waits for approval", workflow: base({ stage: "PLAN_REVIEW", state: "WAITING", path: "QUICK" }), plan: planHost },
  { name: "the plan waits and its details cannot be read", workflow: base({ stage: "PLAN_REVIEW", state: "WAITING", path: "QUICK" }), plan: unreadablePlanHost },
  { name: "building", workflow: base({ stage: "IMPLEMENT", state: "RUNNING", path: "QUICK", ...withCandidate }) },
  { name: "building is blocked", workflow: base({ stage: "IMPLEMENT", state: "BLOCKED", path: "QUICK", blockReason: "the coding run stopped" }) },
  { name: "stopped at its spending limit, with room to raise it", workflow: base(atLimit), deps: { taskCapUsd: async () => 10, taskMaximumUsd: async () => 100, taskSpendUsd: async () => 10 } },
  { name: "stopped at its spending limit, at the company's maximum", workflow: base(atLimit), deps: { taskCapUsd: async () => 10, taskMaximumUsd: async () => 10, taskSpendUsd: async () => 10 } },
  { name: "the checks run", workflow: base({ stage: "VERIFY", state: "RUNNING", path: "QUICK", ...withCandidate }) },
  { name: "a check failed", workflow: base({ stage: "VERIFY", state: "BLOCKED", path: "QUICK", blockReason: "a check failed", ...withCandidate, ...failing }) },
  { name: "the reviews found problems", workflow: blockedReview() },
  { name: "a review could not finish", workflow: blockedReview({}, [report("CRITIC", "FAILED", []), report("SECURITY", "PASS", [])]) },
  { name: "the pull request waits (nothing tracked yet)", workflow: base({ stage: "WAIT_FOR_MERGE", state: "WAITING", path: "QUICK", ...withCandidate, ...passing, ...reviewed, pullRequests }) },
  { name: "the pull request update failed", workflow: base({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", path: "QUICK", blockReason: "The pull request could not be updated.", ...withCandidate, ...passing, ...reviewed, pullRequests }) },
  { name: "stopped by a person", workflow: base({ stage: "IMPLEMENT", state: "BLOCKED", path: "QUICK", blockReason: "Stopped by the task's owner.", ...withCandidate }), task: { personStop: { at: NOW, revision: 5 } } },
  { name: "the preparation failed", workflow: base({ stage: "UNDERSTAND", state: "READY" }), workspace: { status: "PREPARATION_FAILED" } },
  { name: "closed", workflow: base({ stage: "IMPLEMENT", state: "RUNNING", path: "QUICK", ...withCandidate }), task: { closedAt: NOW }, done: true },
  { name: "merged", workflow: base({ stage: "MERGED", state: "COMPLETE", outcome: "MERGED", path: "QUICK", ...withCandidate, ...passing, ...reviewed, pullRequests: pullRequests.map((pr) => ({ ...pr, state: "MERGED" })) }), done: true },
];

const idsOf = (view: { action?: TaskViewAction | undefined; secondary: TaskViewAction[]; stop?: { action: TaskViewAction } | undefined }): TaskViewAction[] =>
  [view.action, ...view.secondary, view.stop?.action].filter((action): action is TaskViewAction => action !== undefined);
const pressable = (action: TaskViewAction): boolean => action.allowed && action.href === undefined;
/** Every gate a view of this file showed (any reader): the guard at the end fails when a planned gate has no row, so a new gate cannot reach a person untested. */
const gatesSeen = new Set<string>();
/** Gates Code never sets today (no producer in broker/src): named here so adding a producer without a row fails the guard below. */
const NOT_PRODUCED: ReadonlySet<string> = new Set(["RISK_ACCEPT", "TEAMMATE_REVIEW"]);

describe("every task state, for every kind of person: someone holds a move the door accepts", () => {
  for (const row of ROWS) {
    it(row.name, async () => {
      const world: Seeded = await seed({ workflow: row.workflow, ...(row.task === undefined ? {} : { task: row.task }), ...(row.workspace === undefined ? {} : { workspace: row.workspace }), access: access() });
      world.h.deps.access = access();
      Object.assign(world.h.deps, row.deps ?? {});
      const task = await taskOf(world.h);
      const env: ActionEnv = { deps: world.h.deps, options: {}, plan: row.plan ?? planHost, merge: mergeHost, takesReasons: true };
      const holders: string[] = [];
      for (const reader of READERS) {
        const caller: ActionCaller = { principal: { ...world.h.owner.principal, personId: reader.personId }, companyRole: reader.companyRole };
        const served = await taskStandingFor(env, caller, task, {}, { forms: true });
        if (!reader.reads) {
          expect(served, `${reader.kind} is given no view`).toBeUndefined();
          continue;
        }
        expect(served, `${reader.kind} reads the task`).toBeDefined();
        const view = served!.view;
        if (view.wait?.code !== undefined) gatesSeen.add(view.wait.code);
        const offers: ActionOffer[] = await actionsFor(env, caller, task);
        const offered = new Set<string>(offers.map((offer) => offer.id));
        const buttons = idsOf(view);
        // 2. every button that can be pressed is a move the door accepts for this reader.
        for (const button of buttons.filter(pressable)) expect(offered.has(button.id), `${reader.kind}: ${button.id} is not among the reader's own offers`).toBe(true);
        // 1. "Needs you" and "Stopped" are never a bare headline.
        if (view.status === "needs_you") expect(buttons.some((button) => pressable(button) || button.href !== undefined), `${reader.kind}: "needs_you" with no button (${view.headline})`).toBe(true);
        // A stop the reader may not lift keeps its button turned off WITH the reason (who to ask), never a bare headline.
        if (view.status === "stopped") expect(buttons.some((button) => pressable(button) || button.href !== undefined || (!button.allowed && button.whyNot !== undefined)), `${reader.kind}: "stopped" with no button or reason (${view.headline})`).toBe(true);
        if (buttons.some(pressable)) holders.push(reader.kind);
        // 3. the owner of an open task always holds a move.
        if (reader.kind === "owner" && row.done !== true) expect(buttons.some(pressable), `the owner of "${row.name}" holds no move`).toBe(true);
      }
      if (row.done !== true) expect(holders.length, `nobody holds a move in "${row.name}"`).toBeGreaterThan(0);
    });
  }
});

describe("the moves the review found missing are in the view", () => {
  const ownerView = async (row: Row) => {
    const world = await seed({ workflow: row.workflow, ...(row.task === undefined ? {} : { task: row.task }), access: access() });
    world.h.deps.access = access();
    Object.assign(world.h.deps, row.deps ?? {});
    const env: ActionEnv = { deps: world.h.deps, options: {}, plan: row.plan ?? planHost, merge: mergeHost, takesReasons: true };
    const served = await taskStandingFor(env, world.h.owner, await taskOf(world.h), {}, { forms: true });
    return served!.view;
  };
  const row = (name: string) => ROWS.find((entry) => entry.name === name)!;

  it("J1: the questions are answered with a form the view carries (a choice and a free-text box for each question)", async () => {
    const view = await ownerView(row("Understand asks questions"));
    expect(view.action?.id).toBe("task.answer");
    expect(view.action?.fields?.map((field) => `${field.kind}:${field.id}`)).toEqual(["choice:q1", "text:q1_text"]);
    expect(view.wait?.code).toBe("QUESTION");
  });

  it("J2: a running task offers Stop and Close; a task waiting in line offers them too", async () => {
    expect((await ownerView(row("building"))).secondary.map((action) => action.id)).toEqual(["task.stop", "task.close"]);
    expect((await ownerView(row("Understand is starting"))).secondary.map((action) => action.id)).toEqual(["task.stop", "task.close"]);
    expect((await ownerView(row("queued for a place"))).secondary.map((action) => action.id)).toContain("task.close");
  });

  it("J3: a spending-limit stop has a move: raise the limit with the amount on a ticked line, or Close when the company's maximum leaves no room", async () => {
    const room = await ownerView(row("stopped at its spending limit, with room to raise it"));
    expect(room.action?.id).toBe("task.keep-going");
    expect(room.action?.fields?.[0]).toMatchObject({ kind: "choice", id: "limit_ack", checkbox: true, required: true });
    expect(room.secondary.map((action) => action.id)).toContain("task.close");
    const none = await ownerView(row("stopped at its spending limit, at the company's maximum"));
    expect(none.action?.id).toBe("task.close");
    expect(none.status).toBe("needs_you");
  });

  it("J7: a plan whose details cannot be read keeps Ask for changes, Reject and Close, and says why Approve is off", async () => {
    const view = await ownerView(row("the plan waits and its details cannot be read"));
    expect([view.action, ...view.secondary].map((action) => action?.id)).toEqual(expect.arrayContaining(["plan.request-changes", "plan.reject", "task.close"]));
    expect([view.action, ...view.secondary].map((action) => action?.id)).not.toContain("plan.approve");
    expect(view.headline).toContain("Approve is off");
    expect(view.action?.fields?.[0]).toMatchObject({ kind: "text", id: "reason" });
  });

  it("J13: the discard choice of Close, per-item Fix or Accept and a retry's checks are forms the view or the door carries", async () => {
    const findings = await ownerView(row("the reviews found problems"));
    expect(findings.action?.id).toBe("findings.resolve");
    expect(findings.action?.fields?.[0]).toMatchObject({ kind: "per-item", id: "findings", noteRequiredFor: "ACCEPT" });
  });

  describe("J4 and J5, from the facts", () => {
    const offer = (id: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as ActionOffer;
    const waiting = { stage: "WAIT_FOR_MERGE", state: "WAITING", path: "QUICK", definitionVersion: "1.1.0", revision: 5 } as StandingWorkflow;
    const facts = (extra: Partial<StandingFacts>): StandingFacts => ({ closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, workflow: waiting, ...extra });
    it("J4: failed checks on an open pull request that nothing is fixing are the owner's to decide, with Close in hand", () => {
      const f = facts({ failedChecks: true, checksUnattended: true, pullRequestReady: false });
      const view = projectTaskViewCore({ facts: f, state: stateOf(f), needed: false, actions: [offer("task.close")] });
      expect(view.status).toBe("needs_you");
      expect(view.wait?.code).toBe("CHECKS_FAILING");
      gatesSeen.add("CHECKS_FAILING");
      expect(view.action?.id).toBe("task.close");
      expect(view.headline).toContain("message box");
    });
    it("a pull request ready to merge is the merger's gate, with Merge in hand (no seeded row reaches it: the tracking is a separate record)", () => {
      const f = facts({ pullRequestReady: true });
      const view = projectTaskViewCore({ facts: f, state: stateOf(f), needed: false, actions: [offer("task.merge"), offer("task.close")] });
      expect(view.wait?.code).toBe("READY_TO_MERGE");
      expect(view.action?.id).toBe("task.merge");
      gatesSeen.add("READY_TO_MERGE");
    });
    it("CI that has not finished is a wait on CI, never a person's gate", () => {
      const f = facts({ pullRequestReady: false });
      const view = projectTaskViewCore({ facts: f, state: stateOf(f), needed: false, actions: [offer("task.close")] });
      expect(view.wait?.code).toBe("CI_RUNNING");
      expect(view.status).not.toBe("needs_you");
      gatesSeen.add("CI_RUNNING");
    });
    it("J4: while Rovara is fixing CI itself nothing is asked of the person", () => {
      const f = facts({ failedChecks: true, pullRequestReady: false });
      const view = projectTaskViewCore({ facts: f, state: stateOf(f), needed: false, actions: [offer("task.close")] });
      expect(view.status).toBe("working");
    });
    it("J5: a feedback review that could not finish is Retry review, not a bare Needs you", () => {
      const f = facts({ needsPerson: true, workflow: { ...waiting, feedbackReview: { status: "PENDING", bundleRefs: [], reviewRef: { status: "FAILED", sha256: "a".repeat(64), findingRefs: [] } } } as never });
      const view = projectTaskViewCore({ facts: f, state: stateOf(f), needed: true, actions: [offer("feedback.retry-review"), offer("task.close")] });
      expect(view.status).toBe("needs_you");
      expect(view.action?.id).toBe("feedback.retry-review");
    });
  });
});

describe("the table covers every planned gate", () => {
  // Runs after the tables above (one file runs in order): a gate Code can set that no row reached would be a state nobody checked for a move.
  it("every wait code Code sets was shown by a row above, and the ones it never sets are named", () => {
    expect(WAIT_CODES.filter((code) => !gatesSeen.has(code) && !NOT_PRODUCED.has(code))).toEqual([]);
  });
});

describe("J14: one status vocabulary and one step-name set", () => {
  it("the notifier's tables are the contracts' own (Slack, Linear and the pull request cannot say another word)", async () => {
    const words = await import("../../packages/broker/src/core/notifier/words.js");
    expect(words.STATUS_LABEL).toBe(STATUS_LABEL);
    expect(words.OUTCOME_LABEL).toBe(OUTCOME_LABEL);
    expect(words.STAGE_LABEL).toBe(STAGE_LABEL);
  });
  it("the older status line (DM, email, inbox) starts with one of the six status words in every state", () => {
    const six = Object.values(STATUS_LABEL);
    for (const state of TASK_STATUS_STATES) {
      const line = taskStatusInViewWords({ state });
      expect(six.some((word) => line.startsWith(word)), `${state}: ${line}`).toBe(true);
    }
    expect(taskStatusInViewWords({ state: "ready_to_merge" })).toBe("Needs you: ready to merge");
    expect(taskStatusInViewWords({ state: "planning" })).toBe("Working: planning");
  });
  it("every workflow stage has one step name, from the same four", () => {
    const names = new Set(["Plan", "Build", "Proof", "Pull request"]);
    for (const stage of ["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "PLAN_REVIEW", "IMPLEMENT", "VERIFY", "REVIEW", "PULL_REQUEST", "WAIT_FOR_MERGE"]) expect(names.has(stepNameOfStage(stage)), stage).toBe(true);
  });
});

describe("integration check 1213: what approving also approves, and one form dialect", () => {
  it("the plan's Setup change section is the `setup_change` group, one line per item, and a plan with none has no group", async () => {
    const { alsoApprovingOf } = await import("../../packages/broker/src/core/task-view/also-approving.js");
    expect(alsoApprovingOf({ plan: {} })).toEqual([]);
    const groups = alsoApprovingOf({ plan: { setupChanges: [
      { id: "s1", kind: "command", area: "test", repo: "api", line: "npm run db:migrate", reason: "the tests need the table" },
      { id: "s2", kind: "variable", name: "STRIPE_WEBHOOK_SECRET", reason: "the webhook reads it" },
      { id: "s3", kind: "dependency", service: "Postgres", reason: "the new query" },
    ] as never } });
    expect(groups).toHaveLength(1);
    expect(AlsoApprovingGroupSchema.safeParse(groups[0]).success).toBe(true);
    expect(groups[0]).toMatchObject({ kind: "setup_change", title: "Setup changes in this plan" });
    expect(groups[0]!.lines).toEqual(expect.arrayContaining([expect.stringContaining("npm run db:migrate"), expect.stringContaining("STRIPE_WEBHOOK_SECRET"), expect.stringContaining("Postgres")]));
  });

  it("every plan-card and merge input reads as a registry InputField (one dialect), tick boxes keep their value", () => {
    const fields = [
      PlanCardApprovalFieldSchema.parse({ id: "reason", kind: "text", label: "A line on why", required: true }),
      PlanCardApprovalFieldSchema.parse({ id: "left_out_ack", kind: "tick", label: "I accept that these parts are left out", required: true, value: "yes", lines: ["Refunds"] }),
      PlanCardApprovalFieldSchema.parse({ id: "checks", kind: "pick_many", label: "Optional checks", required: false, max: 2, options: [{ value: "a", label: "A", selected: true }, { value: "b", label: "B", selected: false }] }),
      PlanCardApprovalFieldSchema.parse({ id: "accept_unchecked", kind: "tick", label: "2 requirements could not be checked", required: true, value: "2" }),
    ];
    const converted = fields.map(approvalFieldAsInputField);
    for (const field of converted) expect(InputFieldSchema.safeParse(field).success, JSON.stringify(field)).toBe(true);
    expect(converted[1]).toMatchObject({ kind: "choice", checkbox: true, options: [{ value: "yes" }], lines: ["Refunds"] });
    expect(converted[3]).toMatchObject({ options: [{ value: "2" }] });
    expect(converted[2]).toMatchObject({ kind: "pick-many", max: 2 });
  });

  it("the plan check's verdict never says no problems above a listed problem", async () => {
    const { planCheckVerdictOf } = await import("../../packages/broker/src/core/task-view/plan-card.js");
    expect(planCheckVerdictOf([{ blocking: true }, { blocking: false }])).toBe("1 blocking problem found, and 1 note.");
    expect(planCheckVerdictOf([{ blocking: false }])).toBe("No blocking problems, 1 note.");
    expect(planCheckVerdictOf([])).toBe("No problems found.");
  });
});
