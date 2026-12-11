// Gap lane 1 "proof truth" (FABLE-GAP-TRIAGE-1211, rows 145, 146, 207, 209): a failed pull request check never reads "Waiting on CI"; a stop only the company can fix (a rejected key, a model not offered, a used-up quota) names the
// company admin and carries the AI and spending link; the full view's proof sentence is worked out from the one proof record it carries.
import { describe, expect, it } from "vitest";
import {
  STOP_ASK_WORDS, WorkflowSnapshotSchema, ciFixAskMessage, ciFixUnrelatedMessage, blockWorkflow, createCandidateManifest, createWorkflowSnapshot, stopOf, type ActionOffer, type ProofSummary, type StopCode,
} from "@agentx/contracts";
import { modelCallStopOf } from "../../packages/model-runtime/src/provider-failure.js";
import { proofHereOf } from "../../packages/broker/src/core/task-view/view-record.js";
import { projectTaskViewCore, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";

const NOW = "2026-12-11T12:00:00.000Z";
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const wf = (stage: string, state: string, extra: Record<string, unknown> = {}): StandingWorkflow => ({ stage, state, path: "QUICK", definitionVersion: "1.1.0", revision: 5, ...extra }) as StandingWorkflow;
const factsOf = (over: Partial<StandingFacts>): StandingFacts => ({ closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, ...over });
const offer = (id: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as ActionOffer;

describe("row 145: a pull request whose check failed does not wait on CI", () => {
  const view = (over: Partial<StandingFacts>) => {
    const facts = factsOf({ workflow: wf("WAIT_FOR_MERGE", "WAITING"), ...over });
    return projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions: [offer("task.merge")] });
  };
  it("a failed check is not CI_RUNNING: no CI wait, the status says the checks are failing, and the move is Rovara's, never 'CI'", () => {
    const failed = view({ pullRequestReady: false, failedChecks: true });
    expect(failed.wait?.code).not.toBe("CI_RUNNING");
    expect(failed.wait).toBeUndefined();
    expect(failed.headline).toMatch(/checks are failing/u);
    expect(failed.headline).not.toMatch(/waiting on CI/iu);
    expect(failed.move).toEqual({ who: "rovara" });
  });
  it("a check that is still running is still CI_RUNNING, held by CI", () => {
    const running = view({ pullRequestReady: false, failedChecks: false });
    expect(running.wait?.code).toBe("CI_RUNNING");
    expect(running.move).toEqual({ who: "role", role: "CI" });
  });
  it("when the CI fix has stopped, the task is Stopped with CI_FAILING_AFTER_FIXES, in the block's own words", () => {
    const workflow = wf("WAIT_FOR_MERGE", "BLOCKED", { blockReason: "CI still fails after 3 fixes. The last failure: unit: 1 failed. Retry the fix, take over, or close the task." });
    const facts = factsOf({ workflow, needsPerson: true, failedChecks: true, pullRequestReady: false });
    const core = projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [offer("step.retry")] });
    expect(core.status).toBe("stopped");
    expect(core.stop).toMatchObject({ code: "CI_FAILING_AFTER_FIXES", action: { id: "step.retry", allowed: true } });
    expect(core.stop?.cause).toContain("CI still fails after 3 fixes");
    expect(core.wait).toBeUndefined();
  });
});

describe("row 145: only a CI fix that tried and gave up says so", () => {
  const stopOfBlock = (blockReason: string) => {
    const facts = factsOf({ workflow: wf("WAIT_FOR_MERGE", "BLOCKED", { blockReason }), needsPerson: true, failedChecks: true, pullRequestReady: false });
    return projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [offer("step.retry")] }).stop;
  };
  it("the ask ('set to suggest, won't change code') and the 'looks unrelated' stop tried no fix, so they are not CI_FAILING_AFTER_FIXES and keep their own words", () => {
    for (const reason of [ciFixAskMessage("unit"), ciFixUnrelatedMessage("unit")]) {
      const stop = stopOfBlock(reason);
      expect(stop?.code, reason).not.toBe("CI_FAILING_AFTER_FIXES");
      expect(stop?.cause, reason).not.toContain("after Rovara's fixes");
    }
    expect(stopOfBlock(ciFixAskMessage("unit"))?.cause).toContain("Rovara is set to suggest");
  });
});

describe("row 207: a stop only the company can fix names the company admin", () => {
  const base = () => WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "REVIEW", state: "WAITING",
    candidate: createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]),
  });
  const coreOf = (stop: ReturnType<typeof stopOf>, input: { readerIsAdmin: boolean }) => {
    const workflow = blockWorkflow(base(), "the step could not start", NOW, { typedStop: stop });
    const facts = { workflow, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false } as unknown as StandingFacts;
    return projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [offer("step.retry"), offer("task.close")], incidentSeed: TASK, readerIsOwner: true, project: "orders", ...input });
  };
  const FIXED_BY_COMPANY: Array<[string, Parameters<typeof modelCallStopOf>[0]]> = [
    ["a rejected company key", { class: "key-rejected", signal: "AccessDeniedException", model: "Claude Sonnet 5.5" }],
    ["a model the company's account has not enabled", { class: "key-rejected", signal: "ModelNotEnabled", model: "Claude Sonnet 5.5" }],
    ["a model the gateway does not offer", { class: "model-not-found", signal: "ModelNotOffered", model: "Claude Sonnet 5.5" }],
    ["a model the provider does not know", { class: "model-not-found", signal: null, model: "Claude Sonnet 5.5" }],
    ["a used-up quota", { class: "limit-or-rate-limited", signal: "QuotaExhausted", model: "Claude Sonnet 5.5" }],
  ];
  for (const [what, facts] of FIXED_BY_COMPANY) {
    it(`${what}: the fixer is the admin, the cause says a company admin and the page, and an admin is sent to AI and spending`, () => {
      const stop = modelCallStopOf(facts);
      expect(stop.code).toBe("MODEL_UNAVAILABLE");
      expect(stop.fixer).toBe("admin");
      expect(stop.cause).toContain("A company admin can");
      expect(stop.cause).toContain("Admin, AI and spending");
      expect(stop.cause).not.toMatch(/Rovara/u);
      expect(stop.action).toMatchObject({ id: "waiting.admin", allowed: false });
      const admin = coreOf(stop, { readerIsAdmin: true });
      expect(admin.stop?.action).toMatchObject({ allowed: true, href: "/app/admin/ai-spending", label: "Open AI and spending" });
      const member = coreOf(stop, { readerIsAdmin: false });
      expect(member.stop?.action).toMatchObject({ id: "waiting.admin", allowed: false });
      expect(member.stop?.action.whyNot).toContain(STOP_ASK_WORDS.admin);
      // the step's own Try again stays beside the admin's link: the person presses it once the admin has fixed it
      expect(member.secondary.map((action) => action.id)).toContain("step.retry");
    });
  }
  it("a model that is merely unavailable (no company reason) is still Rovara's retry, as before", () => {
    const stop = stopOf("MODEL_UNAVAILABLE" satisfies StopCode, { model: "Claude Sonnet 5.5" });
    expect(stop).toMatchObject({ fixer: "rovara", action: { id: "step.retry", allowed: true }, cause: "Claude Sonnet 5.5 is not available to your company right now." });
  });
});

describe("row 209: proofHere is the sentence the proof record supports", () => {
  const record = (over: Partial<ProofSummary>): ProofSummary => ({ level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [], ...over });
  const picture = { page: "/health", after: "a".repeat(64), consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 } } as unknown as ProofSummary["pictures"][number];
  it("tests, pictures, both, or nothing the record does not hold", () => {
    expect(proofHereOf(record({ checks: [{ name: "unit", result: "pass", link: "" }] }))).toBe("Proof here: tests.");
    expect(proofHereOf(record({ pictures: [picture] }))).toBe("Proof here: pictures.");
    expect(proofHereOf(record({ checks: [{ name: "unit", result: "pass", link: "" }], pictures: [picture] }))).toBe("Proof here: tests and pictures.");
    expect(proofHereOf(record({}))).toBe("");
  });
  it("a check that failed, was already failing or could not run is no proof: only a check that ran and passed counts as tests", () => {
    const failed = record({ checks: [{ name: "a", result: "fail", link: "" }, { name: "b", result: "could_not_run", link: "" }, { name: "c", result: "failing_before", link: "" }] });
    expect(proofHereOf(failed)).toBe("");
    expect(proofHereOf({ ...failed, pictures: [picture] })).toBe("Proof here: pictures.");
    expect(proofHereOf({ ...failed, checks: [...failed.checks, { name: "d", result: "pass", link: "" }] })).toBe("Proof here: tests.");
  });
});
