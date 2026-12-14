// ONE-PLAN 1210 mocks lane (12-11 boards): the fields the task page and Home read. What each is built from, and that a field with no data behind it is ABSENT, never a made-up value.
import { describe, expect, it } from "vitest";
import {
  ProofSummarySchema, TaskViewSchema, planCardApprovalCovers, planCardPlainLines, projectMemberRoleOf, proofSafeSentence, proofShownCounts, proofSummaryLineOf, stopOf, EMPTY_PROOF,
  type ActionOffer, type PlanDocument, type ProofRequirement, type ProofSummary, type TaskViewCore,
} from "@agentx/contracts";
import { projectTaskViewCore, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";
import { approvedByOf, decidersSentence, mergeApprovalOf, needsOf, taskPagePath } from "../../packages/broker/src/core/task-view/view-more.js";
import { costOf, spendBySourceOf } from "../../packages/broker/src/core/task-view/view-record.js";
import { browserPicturesOf } from "../../packages/broker/src/core/proof/proof-pictures.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { planOneScreen, planRequirementTotal } from "../../packages/broker/src/developer/plan-one-screen.js";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";

const req = (id: string, status: ProofRequirement["status"], state?: ProofRequirement["state"]): ProofRequirement => ({ id, text: `requirement ${id}`, status, evidence: status === "proven" ? [{ kind: "check" as const, label: "a test", link: "" }] : [], ...(status === "proven" ? { provenBy: "test" as const } : {}), ...(state === undefined ? {} : { state }) });
const proofOf = (requirements: ProofRequirement[], extra: Partial<ProofSummary> = {}): ProofSummary => ({ ...EMPTY_PROOF, requirements, ...extra });

describe("the proof summary counts every numbered line", () => {
  it("1, 1.1 and 2 are three requirements, in the counts and in the sentence", () => {
    const proof = proofOf([req("1", "proven"), req("1.1", "proven"), req("2", "not_proven")]);
    expect(proofShownCounts(proof)).toEqual({ total: 3, proven: 2, notProven: 1, couldNotCheck: 0, failed: 0 });
    expect(proofSafeSentence(proof)).toMatchObject({ tone: "check" });
    expect(proofSafeSentence(proof).sentence).toBe("Look before you merge: 2 of 3 requirements proven; 1 is not proven.");
  });
  it("the four counts add up to the total and a proven row with no evidence reads as not proven", () => {
    const proof = proofOf([req("1", "proven"), { ...req("2", "proven"), evidence: [] }, req("3", "not_checked", "could_not_check")]);
    const counts = proofShownCounts(proof);
    expect(counts.proven + counts.notProven + counts.couldNotCheck + counts.failed).toBe(counts.total);
    expect(counts.proven).toBe(1);
  });
  it("tone: safe only when every requirement is proven and nothing failed; blocked when a requirement or a check failed; and the sentence never comes from the record's own words", () => {
    expect(proofSummaryLineOf(proofOf([req("1", "proven"), req("1.1", "proven")]))).toMatchObject({ tone: "safe", safe: "Safe to merge as far as Rovara can check: all 2 requirements proven and no check failed." });
    expect(proofSummaryLineOf(proofOf([req("1", "proven")], { checks: [{ name: "lint", result: "fail", link: "" }] }))).toMatchObject({ tone: "blocked", safe: "Not safe to merge yet: 1 check failed." });
    expect(proofSafeSentence(proofOf([])).tone).toBe("check");
  });
  it("buildProofSummary carries the summary box, and a record read back keeps it; an older record with none reads without it", () => {
    const built = buildProofSummary({ table: { rows: [], notTested: [] }, checkResults: [] });
    expect(built.summary).toMatchObject({ counts: { total: 0 }, tone: "check" });
    expect(ProofSummarySchema.parse(JSON.parse(JSON.stringify(built))).summary).toEqual(built.summary);
    expect(ProofSummarySchema.parse({ level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }).summary).toBeUndefined();
  });
});

describe("the plan card counts every numbered line", () => {
  const plan: PlanDocument = {
    schemaVersion: 1, title: "Export orders", why: [{ text: "Ops wants a CSV.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
    claims: [{ id: "1", text: "A button exports orders", children: [{ id: "1.1", text: "The file has a header row", children: [{ id: "1.1.1", text: "Header names match the table" }] }] }, { id: "2", text: "Only admins see it" }],
    checks: { proposed: [], proves: {} },
  };
  it("planRequirementTotal counts the whole tree: 1, 1.1, 1.1.1 and 2 are four", () => {
    expect(planRequirementTotal(plan)).toBe(4);
  });
  it("the words say covers all N with the singular where it is one", () => {
    expect(planCardApprovalCovers(4)).toBe("Approving covers all 4 requirements.");
    expect(planCardApprovalCovers(1)).toBe("Approving covers all 1 requirement.");
  });
  it("the card carries the total of every numbered line, and the sub lines under their requirement", () => {
    const card = planOneScreen(plan, { kind: "plan", risk: "Low" });
    expect(card.requirementsTotal).toBe(4);
    expect(card.requirements[0]!.subs?.map((sub) => sub.id)).toEqual(["1.1", "1.1.1"]);
    expect(planCardPlainLines(card).join("\n")).toContain("A button exports orders");
  });
});

describe("the proof pictures carry what the run recorded and nothing else", () => {
  const trace = { consoleLines: [{ level: "error" as const, text: "boom", count: 1 }], requests: [{ method: "GET", path: "/api/x", status: 500, count: 2 }], consoleErrors: 1, consoleWarnings: 0, failedRequests: 2, truncated: false };
  const empty = { consoleLines: [], requests: [], consoleErrors: 0, consoleWarnings: 0, failedRequests: 0, truncated: false };
  it("a page with a trace has its failed request counts, the trace and the picture sizes; a page without one reports 0 and no trace", () => {
    const record = buildProofSummary({
      table: { rows: [], notTested: [] }, checkResults: [],
      pictures: [
        { page: "/orders", before: "evidence:a", after: "evidence:b", consoleErrors: { before: 0, after: 1 }, failedRequests: { before: 0, after: 2 }, bytes: { before: 100, after: 120 }, trace: { before: empty, after: trace } },
        { page: "/plain", after: "evidence:c", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 } },
      ],
    });
    expect(record.pictures[0]).toMatchObject({ failedRequests: { before: 0, after: 2 }, bytes: { before: 100, after: 120 }, trace: { after: { failedRequests: 2 } } });
    expect(record.pictures[1]).not.toHaveProperty("trace");
    expect(record.pictures[1]).not.toHaveProperty("bytes");
    expect(record.pictures[0]).not.toHaveProperty("capturedAt");
    expect(record.pictures[0]).not.toHaveProperty("signedInAs");
    expect(ProofSummarySchema.parse(JSON.parse(JSON.stringify(record))).pictures[0]!.trace?.after.failedRequests).toBe(2);
  });
  it("no evidence pack, no pictures", () => {
    expect(browserPicturesOf(undefined, "d")).toEqual([]);
  });
});

const OFFER = (id: string, risk: ActionOffer["risk"] = "routine"): ActionOffer => ({ id, label: id === "plan.approve" ? "Approve" : "Merge", risk, needsDialog: false, binding: { revision: 5 } }) as ActionOffer;
const core = (over: Partial<TaskViewCore>): Pick<TaskViewCore, "status" | "wait" | "stop" | "action"> => ({ status: "needs_you", ...over }) as never;

describe("Home's needs-you item", () => {
  const plan = core({ wait: { code: "PLAN_APPROVAL" } as never, action: { id: "plan.approve", label: "Approve", allowed: true } });
  it("a waiting plan is in the Home of the asker and the co-owners only (a maintainer or an admin decides it from the task page)", () => {
    for (const basis of ["project-maintainer", "company-admin", undefined] as const) expect(needsOf(plan, { taskId: "t1", planBasis: basis, offers: [OFFER("plan.approve")] })).toBeUndefined();
    expect(needsOf(plan, { taskId: "t1", planBasis: "task-owner", offers: [OFFER("plan.approve")] })).toMatchObject({ reason: "The plan is waiting for your approval." });
  });
  it("a low-risk plan approve carries its action id; a plan that raises the limit or is high risk carries the link to the task", () => {
    expect(needsOf(plan, { taskId: "t1", planBasis: "task-owner", offers: [OFFER("plan.approve", "routine")] })).toEqual({ reason: "The plan is waiting for your approval.", actionId: "plan.approve", actionLabel: "Approve" });
    for (const risk of ["money", "high"] as const) expect(needsOf(plan, { taskId: "t1", planBasis: "task-owner", offers: [OFFER("plan.approve", risk)] })).toEqual({ reason: "The plan is waiting for your approval.", href: taskPagePath("t1") });
  });
  it("a low-risk merge carries its action id; a medium or high one, or one with no level read, carries the link", () => {
    const merge = core({ wait: { code: "READY_TO_MERGE" } as never, action: { id: "task.merge", label: "Merge", allowed: true } });
    const offers = [OFFER("task.merge", "irreversible")];
    // The merge ask table (merge-honest 1213): only a fully proven pull request merges in one press from Home.
    expect(needsOf(merge, { taskId: "t1", mergeRisk: "low", mergeOneTap: true, offers })).toMatchObject({ actionId: "task.merge" });
    for (const mergeRisk of ["medium", "high", undefined] as const) expect(needsOf(merge, { taskId: "t1", mergeRisk, mergeOneTap: true, offers })).toMatchObject({ href: "/app/tasks/t1" });
    for (const mergeOneTap of [false, undefined]) expect(needsOf(merge, { taskId: "t1", mergeRisk: "low", mergeOneTap, offers })).toMatchObject({ href: "/app/tasks/t1" });
  });
  it("never both an action id and a link; nothing when the reader is not needed or holds no offer for the move", () => {
    expect(needsOf(core({ status: "waiting", wait: { code: "PLAN_APPROVAL" } as never }), { taskId: "t1", planBasis: "task-owner", offers: [] })).toBeUndefined();
    const found = needsOf(plan, { taskId: "t1", planBasis: "task-owner", offers: [] })!;
    expect(found.actionId).toBeUndefined();
    expect(found.href).toBe("/app/tasks/t1");
  });
  it("a stop that needs the reader says why with its short phrase", () => {
    const stop = stopOf("CHECK_FAILING_NEW");
    expect(needsOf(core({ stop }), { taskId: "t1", offers: [] })).toEqual({ reason: "Stopped: a check still fails.", href: "/app/tasks/t1" });
  });
});

describe("a stop carries its short phrase and what Rovara tried, only from what the record holds", () => {
  it("short for every code; tried only with the attempts", () => {
    expect(stopOf("PLATFORM_ERROR", {}, { incidentRef: "abc" }).short).toBe("a Rovara error");
    expect(stopOf("CHECK_FAILING_NEW").tried).toBeUndefined();
    expect(stopOf("CHECK_FAILING_NEW", {}, { attempts: 3 }).tried).toEqual(["Rovara tried 3 times."]);
    expect(stopOf("CHECK_FAILING_NEW", {}, { attempts: 1 }).tried).toEqual(["Rovara tried 1 time."]);
  });
});

describe("the merge asks, on the view", () => {
  const merge = core({ action: { id: "task.merge", label: "Merge", allowed: true } });
  it("lists the inputs of the proof now, with the existing send-back beside a failed requirement; nothing for another move or no proof", () => {
    const proof = proofOf([req("1", "proven"), req("2", "not_proven", "failed"), req("3", "not_proven", "could_not_check")]);
    const approval = mergeApprovalOf(merge, proof, [OFFER("work.send-back", "money")])!;
    expect(approval).toMatchObject({ couldNotCheck: 1, failed: 1, askToFix: { id: "work.send-back", label: "Ask Rovara to fix", allowed: true } });
    expect(approval.fields.map((field) => field.id)).toEqual(["accept_unchecked", "failed_reason"]);
    expect(mergeApprovalOf(merge, proof, [])!.askToFix).toBeUndefined();
    expect(mergeApprovalOf(core({ action: { id: "plan.approve", label: "x", allowed: true } }), proof, [])).toBeUndefined();
    expect(mergeApprovalOf(merge, undefined, [])).toBeUndefined();
    expect(mergeApprovalOf(merge, proofOf([req("1", "proven")]), [])!.fields).toEqual([]);
  });
});

describe("who approved, who may decide", () => {
  const record = (decisions: unknown[], over: Record<string, unknown> = {}) => ({ taskId: "11111111-1111-4111-8111-111111111111", developerId: "dev-1", developerName: "Dana", ownerKey: "k".repeat(64), workflow: { stage: "IMPLEMENT", state: "RUNNING", ownerId: "k".repeat(64), decisions, ...over } }) as never;
  const approve = (actorId: string) => ({ decision: "APPROVE", actorId, actorRole: "TASK_OWNER", at: "2026-12-11T10:00:00.000Z" });
  it("names the asker when the asker approved, and the reader when they did; leaves it out for a key it cannot name, before approval and for Rovara's own decisions", () => {
    expect(approvedByOf(record([approve("k".repeat(64))]), undefined)).toEqual({ by: { id: "dev-1", name: "Dana" }, at: "2026-12-11T10:00:00.000Z" });
    const reader = { id: "dev-9", name: "Maya" };
    const taskId = "11111111-1111-4111-8111-111111111111";
    expect(approvedByOf(record([approve(taskOwnerKey("dev-9", taskId))]), reader)).toMatchObject({ by: { id: "dev-9", name: "Maya" } });
    expect(approvedByOf(record([approve("z".repeat(64))]), reader)).toBeUndefined();
    expect(approvedByOf(record([approve("k".repeat(64))], { stage: "PLAN_REVIEW", state: "WAITING" }), undefined)).toBeUndefined();
    expect(approvedByOf(record([{ ...approve("k".repeat(64)), actorRole: "AGENTX" }]), undefined)).toBeUndefined();
    expect(approvedByOf(record([]), undefined)).toBeUndefined();
  });
  it("the deciders sentence names the asker and the three other roles", () => {
    expect(decidersSentence("Dana")).toBe("Dana (who asked), a co-owner, a project maintainer or a company admin");
    expect(decidersSentence(undefined)).toBe("The person who asked, a co-owner, a project maintainer or a company admin");
  });
});

describe("queue and starting come from the standing's own facts", () => {
  const base: Omit<StandingFacts, "workflow"> = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false };
  const wf = (stage: string, state: string, extra: Record<string, unknown> = {}): StandingWorkflow => ({ stage, state, path: "QUICK", definitionVersion: "1.1.0", revision: 5, ...extra }) as StandingWorkflow;
  const viewOf = (facts: Partial<StandingFacts>) => { const full: StandingFacts = { ...base, ...facts }; return projectTaskViewCore({ facts: full, state: stateOf(full), needed: false, actions: [], owner: { id: "d", name: "Ada" }, readerIsOwner: false }); };
  it("a queued task carries its place and its sentence and is not starting", () => {
    const view = viewOf({ queued: { position: 3 } });
    expect(view.status).toBe("queued");
    expect(view.queue).toMatchObject({ place: 3 });
    expect(view.starting).toBeUndefined();
  });
  it("a working task whose first step is due is starting (it counts under Running); one in its step, or queued, is not; only queued tasks carry a place", () => {
    const starting = viewOf({ workflow: wf("UNDERSTAND", "RUNNING"), stepDue: true });
    expect(starting.status).toBe("working");
    expect(starting.firstStepStarted).toBe(false);
    expect(starting.starting).toBe(true);
    expect(starting.queue).toBeUndefined();
    const running = viewOf({ workflow: wf("UNDERSTAND", "RUNNING") });
    expect(running.starting).toBeUndefined();
    expect(running.queue).toBeUndefined();
  });
});

describe("the spend is split only by what the money record says", () => {
  const field = (value: number) => ({ state: "available" as const, value });
  const money = (allocations: Array<{ billing: string; usage: number | undefined }>) => ({
    version: 1, taskId: "t", currency: "USD", revision: 1, asOf: "2026-12-11T10:00:00.000Z", state: "current", spentMicros: field(3_000_000), finalMicros: field(3_000_000), estimatedMicros: field(0), heldMicros: field(0),
    unpricedCalls: field(0), awaitingUsageCalls: field(0), awaitingUsageMicros: field(0), payer: { state: "unavailable", reason: "not_measured" },
    allocations: allocations.map((entry) => ({ payer: { state: "unavailable", reason: "not_measured" }, usageValueMicros: entry.usage === undefined ? { state: "unavailable", reason: "not_measured" } : field(entry.usage), rovaraChargeMicros: field(0), billing: entry.billing })),
    coverage: { expectedCalls: field(0), finalCalls: 0, estimatedCalls: 0, awaitingUsageCalls: 0, incompatibleCurrencyCalls: 0 },
    stop: { taskMaximumMicros: field(10_000_000), nextCallAvailableMicros: field(1), limits: [] }, terminal: false, finality: "provisional",
  }) as never;
  it("Rovara's own and the company's own key, biggest first; exempt and unreadable parts are left out; no allocation, no split", () => {
    expect(spendBySourceOf(money([{ billing: "customer", usage: 1_000_000 }, { billing: "external_provider", usage: 2_000_000 }, { billing: "exempt", usage: 5_000_000 }, { billing: "customer", usage: undefined }]))).toEqual([{ source: "own_key", usd: 2 }, { source: "rovara", usd: 1 }]);
    expect(spendBySourceOf(money([]))).toBeUndefined();
  });
  it("the cost carries the split and the plan's kept estimate when there are some, and neither otherwise", () => {
    expect(costOf(money([{ billing: "customer", usage: 1_000_000 }]), { lowUsd: 1, highUsd: 2 })).toEqual({ spentUsd: 3, limitUsd: 10, estimate: { lowUsd: 1, highUsd: 2 }, bySource: [{ source: "rovara", usd: 1 }] });
    expect(costOf(money([]))).toEqual({ spentUsd: 3, limitUsd: 10 });
  });
});

describe("the project role words (no new role store)", () => {
  it("the administrator grant is the Maintainer and the developer grant the Contributor", () => {
    expect(projectMemberRoleOf("administrator")).toBe("maintainer");
    expect(projectMemberRoleOf("developer")).toBe("contributor");
  });
});

describe("the full view reads the new members tolerantly", () => {
  it("a view with the new members reads them; a view without them still reads", () => {
    const view = { id: "t", version: 1, project: { id: "p", name: "p" }, source: { kind: "web", requestedBy: { id: "d", name: "Ada" } }, asked: "a", title: "t", stage: "plan", status: "needs_you", headline: "h", move: { who: "you" }, secondary: [], updatedAt: "2026-12-11T10:00:00.000Z", prs: [] };
    expect(TaskViewSchema.parse(view)).toMatchObject({ id: "t" });
    const full = TaskViewSchema.parse({ ...view, approvedBy: { by: { id: "d", name: "Ada" }, at: "x" }, deciders: "d", queue: { place: 2 }, starting: true, needs: { reason: "r", href: "/app/tasks/t" }, mergeApproval: { couldNotCheck: 1, failed: 0, fields: [] }, cost: { spentUsd: 1, limitUsd: 2, bySource: [{ source: "rovara", usd: 1 }] } }) as unknown as Record<string, unknown>;
    expect(full["approvedBy"]).toMatchObject({ by: { name: "Ada" } });
    expect(full["queue"]).toMatchObject({ place: 2 });
    expect(full["starting"]).toBe(true);
    expect(full["needs"]).toMatchObject({ reason: "r" });
  });
});
