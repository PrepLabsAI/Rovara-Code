// MARK-READY round 2 (owner 2026-11-30):
//  1. a company that never saved its guardrails is on the default "prepare" (not "suggest"); the merge-tracking deciders now read the same autonomy as the flow does;
//  2. under "suggest" a conflict is ASKED about in plain words ("This pull request conflicts with develop. Fix it?") and the person's press ("Fix conflict") starts the existing resolution;
//  3. hosted Merge works where the repository has no CI once Rovara's own checks and reviews passed.
import { afterEach, describe, expect, it } from "vitest";
import {
  BRANCH_CONFLICT_ASK_LEGACY_PREFIX, CI_STATE_WORDS, MERGE_NOT_READY_MESSAGES as M, agentGuardrailsKey, branchConflictAskMessage, branchSyncGiveUpMessage, createCandidateManifest, isBranchConflictAskReason,
  mergeWaitRetryLabel, workflowMergeWaitRetryOffered, workflowStepRetryOffered, type JsonValue,
} from "@agentx/contracts";
import { DEFAULT_AGENT_GUARDRAILS } from "@agentx/contracts";
import { mergeReadiness, ownChecksOf, ownChecksPassed, type MergePullRequestFacts, type ReadinessInput, type ReadinessWorkflow } from "../../packages/broker/src/core/merge/merge.js";
import { hostedAutonomy } from "../../packages/broker/src/core-host/reviewer-authority.js";
import { installBranchSyncDeciders, uninstallBranchSyncDeciders } from "../../packages/broker/src/core/branch-sync/branch-sync.js";
import { registerMergeActionDecider } from "../../packages/broker/src/core/merge/merge-tracking.js";
import { createHarness } from "../support/task-flow-harness.js";
import { createMergeTrackingService, createMilestoneService } from "../../packages/broker/src/services/merge-tracking.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { retryBlockedStep } from "../../packages/broker/src/core/task-flow/retry.js";
import { TASK_ACTION_ENTRIES } from "../../packages/broker/src/core/task-actions/index.js";
import { retryKindOf, stepRetryWhen } from "../../packages/broker/src/core/task-actions/effects/moves.js";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa";

describe("1. a company that never saved its guardrails is on the default autonomy", () => {
  const save = async (maxAutonomy: string) => {
    const h = createHarness();
    await h.store.put({ item: { ...agentGuardrailsKey(A), revision: 1, guardrails: JSON.parse(JSON.stringify({ ...DEFAULT_AGENT_GUARDRAILS, maxAutonomy })) as JsonValue } });
    return hostedAutonomy({ store: h.store, companyId: A });
  };
  it("revision 0 reads as the stored default (prepare), with no 'unreadable' mark", async () => {
    const never = hostedAutonomy({ store: createHarness().store, companyId: A });
    expect(DEFAULT_AGENT_GUARDRAILS.maxAutonomy).toBe("prepare");
    expect(await never({ companyId: A } as never)).toEqual({ autonomy: "prepare" });
  });
  it("a company that saved suggest, prepare or run gets exactly that", async () => {
    for (const saved of ["suggest", "prepare", "run"] as const) expect(await (await save(saved))({ companyId: A } as never)).toEqual({ autonomy: saved });
  });
  it("a read that fails, a malformed document and another company's task are still suggest", async () => {
    const h = createHarness();
    const autonomy = hostedAutonomy({ store: h.store, companyId: A });
    expect(await autonomy({ companyId: "org_bbbbbbbbbbbbbbbbbbbb" } as never)).toEqual({ autonomy: "suggest", noCompany: true });
    h.deps.store.get = async () => { throw new Error("private-canary"); };
    expect(await autonomy({ companyId: A } as never)).toEqual({ autonomy: "suggest", unreadable: true });
  });
});

/** The host world with one conflicted pull request, tracked by a service whose flow answers `autonomy` as given. */
afterEach(() => uninstallBranchSyncDeciders());

async function conflicted(autonomy: (() => Promise<{ autonomy: "suggest" | "prepare" | "run"; unreadable?: true }>) | undefined) {
  installBranchSyncDeciders(registerMergeActionDecider);
  const w = await host();
  w.world.prs[0]!.model.getChangeRequest(String(w.world.prs[0]!.number)).conflicts = true;
  const flow = autonomy === undefined ? w.h.deps : { ...w.h.deps, autonomy } as never;
  const tracking = createMergeTrackingService({
    flow, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), people: w.people,
    settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now: () => w.clock.ms,
  });
  const task = async () => (await w.h.store.get({ pk: `DEVTASK#${TASK_ID}`, sk: "META" }))!["workflow"] as { state: string; stage: string; revision: number; blockReason?: string; branchSync?: unknown; conflictApproved?: string[] };
  const sweep = async () => { w.clock.ms += 6 * 60_000; await tracking.sweep({ budgetMs: 5_000 }); };
  return { w, task, sweep };
}

describe("2. a conflict under suggest is asked about, in plain words, and a person's press starts the fix", () => {
  it("the ask says it plainly and offers the one action; the legacy words still read as the same ask", () => {
    expect(branchConflictAskMessage("develop")).toBe("This pull request conflicts with develop. Fix it?");
    expect(isBranchConflictAskReason(branchConflictAskMessage("develop"))).toBe(true);
    expect(isBranchConflictAskReason(`${BRANCH_CONFLICT_ASK_LEGACY_PREFIX}main. Rovara is set to suggest, so it won't change the branch on its own. Retry to let it resolve the conflict, or update the branch on GitHub.`)).toBe(true);
    expect(mergeWaitRetryLabel(branchConflictAskMessage("develop"))).toBe("Fix conflict");
    expect(mergeWaitRetryLabel(branchSyncGiveUpMessage("other"))).toBe("Update the branch again");
  });

  it("at suggest the tracking pass asks, pushes nothing and starts no merge", async () => {
    const { task, sweep } = await conflicted(async () => ({ autonomy: "suggest" }));
    await sweep();
    expect(await task()).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: branchConflictAskMessage("main") });
    expect((await task()).branchSync).toBeUndefined();
  });

  it("at prepare (and where the install gives the flow no autonomy) the same conflict starts the resolution without asking", async () => {
    for (const autonomy of [async () => ({ autonomy: "prepare" as const }), undefined]) {
      const { task, sweep } = await conflicted(autonomy);
      await sweep();
      expect(await task()).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "READY", branchSync: { reason: "conflict" } });
    }
  });

  it("a setting that cannot be read fails closed for that decision only: it asks, starts nothing, and the item is still written", async () => {
    const { w, task, sweep } = await conflicted(async () => ({ autonomy: "suggest", unreadable: true }));
    await sweep();
    expect(await task()).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: branchConflictAskMessage("main") });
    expect((await task()).branchSync).toBeUndefined();
    expect(await w.h.store.get({ pk: `DEVTASK#${TASK_ID}`, sk: "MERGE_TRACKING#app#1" })).toMatchObject({ branch: "conflicted" });
  });

  it("malformed guardrails do not stop the pass: a merge on GitHub is still recorded", async () => {
    const w = await host();
    await w.h.store.put({ item: { ...agentGuardrailsKey(ORG), revision: 1, guardrails: { maxAutonomy: "no-such-level" } } });
    const flow = { ...w.h.deps, autonomy: hostedAutonomy({ store: w.h.store, companyId: ORG }) } as never;
    const tracking = createMergeTrackingService({
      flow, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), people: w.people,
      settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now: () => w.clock.ms,
    });
    const pr = w.world.prs[0]!;
    expect(pr.model.merge(String(pr.number), { revision: pr.head, method: "squash" }, "octocat")).toMatchObject({ outcome: "merged" });
    w.clock.ms += 6 * 60_000;
    await tracking.sweep({ budgetMs: 5_000 });
    const workflow = (await w.h.store.get({ pk: `DEVTASK#${TASK_ID}`, sk: "META" }))!["workflow"] as { stage: string };
    expect(workflow.stage).toBe("MERGED");
  });

  it("the person's press (Retry) records the go-ahead, wakes tracking, and the next pass starts the conflict resolution even at suggest", async () => {
    const { w, task, sweep } = await conflicted(async () => ({ autonomy: "suggest" }));
    await sweep();
    const asked = await task();
    const task_ = (await w.h.store.get({ pk: `DEVTASK#${TASK_ID}`, sk: "META" }))!;
    // The button is offered, with the plain label, and only for the ask.
    const record = task_ as never;
    expect(stepRetryWhen(record)).toEqual({ revision: asked.revision });
    expect(retryKindOf((task_["workflow"] as never))).toBe("step");
    expect(TASK_ACTION_ENTRIES.find((entry) => entry.id === "step.retry")!.label(record)).toBe("Fix conflict");
    await retryBlockedStep({ ...w.h.deps, now: () => new Date(w.clock.ms) }, TASK_ID, asked.revision);
    const retried = await task();
    expect(retried).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", conflictApproved: [expect.stringMatching(/^[a-f0-9]{40}$/u)] });
    expect(retried.blockReason).toBeUndefined();
    await sweep();
    expect(await task()).toMatchObject({ state: "READY", branchSync: { reason: "conflict", approved: true } });
  });

  it("\"Update the branch again\" is a person's ask for a sync (PR-SYNC-1): it records syncAskedAt so automatic holds do not delay it; a Fix conflict press does not", async () => {
    const { w, task, sweep } = await conflicted(async () => ({ autonomy: "suggest" }));
    await sweep();
    const metaKey = { pk: `DEVTASK#${TASK_ID}`, sk: "META" };
    const trackingKey = { pk: "WORKFLOW_MERGE_RECOVERY", sk: `TASK#${TASK_ID}` };
    const asked = await task();
    const head = (await w.h.store.get(metaKey) as unknown as { workflow: { pullRequests: Array<{ headSha: string }> } }).workflow.pullRequests[0]!.headSha;
    // Fix conflict (the ask) is not a sync ask.
    await retryBlockedStep({ ...w.h.deps, now: () => new Date(w.clock.ms) }, TASK_ID, asked.revision);
    expect((await w.h.store.get(trackingKey))?.["syncAskedAt"]).toBeUndefined();
    // The give-up block: Rovara tried to bring the branch up to date and stopped.
    const meta = (await w.h.store.get(metaKey))!;
    const current = await task();
    await w.h.store.put({ item: { ...meta, workflow: { ...current, state: "BLOCKED", blockReason: branchSyncGiveUpMessage("other"), syncFailures: { headSha: head, count: 2 } } } as never });
    const before = await task();
    const pressedAt = w.clock.ms;
    await retryBlockedStep({ ...w.h.deps, now: () => new Date(pressedAt) }, TASK_ID, before.revision);
    expect(await task()).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    expect((await w.h.store.get(trackingKey))?.["syncAskedAt"]).toBe(pressedAt);
    expect((await w.h.store.get(trackingKey))?.["humanAt"]).toBe(pressedAt);
  });

  it("a press that is out of date is refused, and a block that is nobody's to retry offers no button", async () => {
    const { w, task, sweep } = await conflicted(async () => ({ autonomy: "suggest" }));
    await sweep();
    const asked = await task();
    await expect(retryBlockedStep(w.h.deps, TASK_ID, asked.revision + 1)).rejects.toThrow(/changed since you read it/u);
    // Only the asks Rovara can go on from have a button: the others (rounds used up, workflow files) are the person's to resolve on GitHub.
    const blocked = (reason: string) => ({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: reason, revision: 9 });
    expect(workflowStepRetryOffered(blocked(branchConflictAskMessage("main")))).toBe(true);
    expect(workflowStepRetryOffered(blocked(branchSyncGiveUpMessage("checks")))).toBe(true);
    expect(workflowStepRetryOffered(blocked("The branch still conflicts with main after 3 tries. Resolve it on GitHub or close the task."))).toBe(false);
    expect(workflowStepRetryOffered(blocked("The base branch changed CI workflow files, which Rovara can't push. Update the branch on GitHub."))).toBe(false);
    expect(workflowMergeWaitRetryOffered("something else")).toBe(false);
  });
});

describe("3. hosted Merge where the repository has no CI", () => {
  const SHA = "a".repeat(40);
  const facts = (overrides: Partial<MergePullRequestFacts> = {}): MergePullRequestFacts => ({ repositoryId: "app", number: 1, headSha: SHA, state: "open", draft: false, baseBranch: "main", ci: "none", branch: "up_to_date", behindRequired: false, ...overrides });
  const candidate = createCandidateManifest([{ repositoryId: "app", commitSha: "d".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "e".repeat(40) }]);
  const review = (role: string, over: Record<string, unknown> = {}) => ({ operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: candidate.digest, role, provider: "scripted", version: "1", status: "PASS", findings: [], ...over }) as never;
  const evidence = (over: Record<string, unknown> = {}): ReadinessWorkflow => ({
    stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: { digest: candidate.digest },
    verification: { candidateDigest: candidate.digest, results: [{ status: "PASS" }] }, reviews: [review("CRITIC"), review("SECURITY")],
    // The pull request as Rovara recorded it: the head it pushed, published from the checked candidate.
    pullRequests: [{ repositoryId: "app", number: 1, headSha: SHA, candidateDigest: candidate.digest }], ...over,
  });
  const input = (pr: MergePullRequestFacts, workflow: ReadinessWorkflow, more: Partial<ReadinessInput> = {}): ReadinessInput => ({
    pullRequests: [pr], approvals: new Map([["app#1", { approved: true as const, commitId: SHA, by: { hostUserId: "1", login: "priya" }, approvers: [{ hostUserId: "1", login: "priya" }] }]]),
    workflow, recordedBases: new Map([["app#1", "main"]]), presser: { hostUserId: "2" }, allowSelfApproval: true, requesterName: "Priya", requirePassingCi: true, ...more,
  });

  it("is ready when Rovara's own checks and reviews passed on this code (the person still presses it)", () => {
    expect(mergeReadiness(input(facts(), evidence()))).toEqual({ ready: true });
    // No check was selected for the task: its reviews are the evidence.
    expect(mergeReadiness(input(facts(), evidence({ verification: { candidateDigest: candidate.digest, results: [], reviewOnly: true } })))).toEqual({ ready: true });
    expect(mergeReadiness(input(facts(), evidence({ verification: { candidateDigest: candidate.digest, results: [], reviewOnly: true, agentRerun: [{ command: "pytest -q", status: "PASS" }] } })))).toEqual({ ready: true });
    expect(CI_STATE_WORDS.none).toBe("No CI on this repository");
  });

  it("is refused when Rovara's checks failed, did not run, or ran on other code", () => {
    const refusals: Array<[string, ReadinessWorkflow]> = [
      ["a check failed", evidence({ verification: { candidateDigest: candidate.digest, results: [{ status: "PASS" }, { status: "FAILED" }] } })],
      ["a check's result is unknown", evidence({ verification: { candidateDigest: candidate.digest, results: [{ status: "UNKNOWN" }] } })],
      ["no checks recorded", evidence({ verification: undefined })],
      ["empty results that are not review-only", evidence({ verification: { candidateDigest: candidate.digest, results: [] } })],
      ["the checks were of other code", evidence({ verification: { candidateDigest: "f".repeat(64), results: [{ status: "PASS" }] } })],
      ["no candidate", evidence({ candidate: undefined })],
      ["a review-only rerun of the builder's own tests failed", evidence({ verification: { candidateDigest: candidate.digest, results: [], reviewOnly: true, agentRerun: [{ command: "pytest -q", status: "FAILED" }] } })],
      ["a review-only rerun of the builder's own tests partly passed", evidence({ verification: { candidateDigest: candidate.digest, results: [], reviewOnly: true, agentRerun: [{ command: "pytest -q", status: "PASS" }, { command: "go test ./...", status: "UNKNOWN" }] } })],
    ];
    for (const [label, workflow] of refusals) {
      expect(ownChecksPassed(workflow), label).toBe(false);
      expect(mergeReadiness(input(facts(), workflow)), label).toEqual({ ready: false, message: M.noCi });
    }
  });

  it("is refused when a review blocked, did not finish, or the task is not waiting for the merge", () => {
    const blocking = review("CRITIC", { status: "FINDINGS", findings: [{ text: "SQL is built from input", origin: "INTRODUCED" }] });
    for (const [label, workflow, message] of [
      ["a review found a blocking issue", evidence({ reviews: [blocking, review("SECURITY")] }), M.noCi],
      ["a review did not finish", evidence({ reviews: [review("CRITIC", { status: "UNKNOWN", failureReason: "TIMEOUT" })] }), M.noCi],
      ["the review stage is blocked", evidence({ stage: "REVIEW", state: "BLOCKED" }), M.changing],
      ["the task is being changed", evidence({ state: "RUNNING" }), M.changing],
    ] as const) expect(mergeReadiness(input(facts(), workflow)), label).toEqual({ ready: false, message });
  });

  it("is refused for code Rovara's checks never ran on: a head a person pushed after the checks, or one not published from the checked candidate", () => {
    const pushed = mergeReadiness(input(facts({ headSha: "9".repeat(40) }), evidence()));
    expect(pushed).toEqual({ ready: false, message: M.noCiNewHead });
    expect(M.noCiNewHead).toContain("did not run on the latest code");
    expect(mergeReadiness(input(facts(), evidence({ pullRequests: [{ repositoryId: "app", number: 1, headSha: SHA, candidateDigest: "f".repeat(64) }] })))).toEqual({ ready: false, message: M.noCiNewHead });
    // Nothing recorded for the pull request at all is the same: no head was checked.
    expect(mergeReadiness(input(facts(), evidence({ pullRequests: [] })))).toEqual({ ready: false, message: M.noCiNewHead });
    // Evidence that did not pass stays the plain refusal, whatever the head.
    expect(mergeReadiness(input(facts({ headSha: "9".repeat(40) }), evidence({ verification: undefined })))).toEqual({ ready: false, message: M.noCi });
    expect(ownChecksOf(evidence(), facts())).toBe("passed");
    expect(ownChecksOf(evidence(), facts({ headSha: "9".repeat(40) }))).toBe("other_head");
    // A pull request with real CI is not judged by this at all.
    expect(mergeReadiness(input(facts({ ci: "passing", headSha: "9".repeat(40) }), { stage: "WAIT_FOR_MERGE", state: "WAITING" }))).toEqual({ ready: true });
  });

  it("is refused for a draft, whatever Rovara's own checks say", () => {
    expect(mergeReadiness(input(facts({ draft: true }), evidence()))).toEqual({ ready: false, message: M.draftNoCi });
  });

  it("changes nothing for any other CI state: failing, pending and unreadable are still refused; passing is still ready", () => {
    for (const ci of ["failing", "pending"] as const) expect(mergeReadiness(input(facts({ ci }), evidence()))).toEqual({ ready: false, message: M.checks });
    expect(mergeReadiness(input(facts({ ci: "unreadable" }), evidence()))).toMatchObject({ ready: false, message: M.ciNotReadable });
    expect(mergeReadiness(input(facts({ ci: "passing" }), { stage: "WAIT_FOR_MERGE", state: "WAITING" }))).toEqual({ ready: true });
  });

  it("the other merge rules still hold at no CI: a counted approval, the base, a conflict-free branch", () => {
    expect(mergeReadiness(input(facts(), evidence(), { approvals: new Map() })).ready).toBe(false);
    expect(mergeReadiness(input(facts({ branch: "conflicted" }), evidence()))).toEqual({ ready: false, message: M.conflicted("main") });
    expect(mergeReadiness(input(facts({ baseBranch: "develop" }), evidence()))).toEqual({ ready: false, message: M.baseChanged("develop") });
  });
});
