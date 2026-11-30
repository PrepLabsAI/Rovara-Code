// The three deciders this lane fills into merge tracking's slots (conflict, ci_fix, sync), over plain inputs: what each hands back is data (the next workflow, the rows it owns, the dispatch it is due for and
// the milestones), committed by the tracking pass (lane L7a) with the task-flow core's dispatch row (L6a) and the notifications module's milestone rows (L6b).
import { describe, expect, it } from "vitest";
import {
  BRANCH_SYNCS_PER_DAY_MAX, CI_FAILED_JOBS_MAX, type BaseBranchState, CI_FIX_ROUNDS_MAX, CI_OUTPUT_BLOCK_HEADER, WorkflowSnapshotSchema, branchConflictAskMessage, branchConflictStopMessage, ciFixAskMessage, ciFixStopMessage,
  createCandidateManifest, createWorkflowSnapshot, type MergeTrackingItem, type OrgId, type WorkflowProgram, type WorkflowSnapshot,
} from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { conflictDecider, installBranchSyncDeciders, syncDecider, uninstallBranchSyncDeciders } from "../../packages/broker/src/core/branch-sync/branch-sync.js";
import { ciFixDecider, installCiFixDecider, readCiEvidence, readLatestCiEvidence, uninstallCiFixDecider } from "../../packages/broker/src/core/ci-fix/ci-fix.js";
import { WORKFLOW_NO_CANDIDATE_DIGEST, type MergeActionContext, type MergeActionDecider, type MergeActionInput, type MergeActionSlot } from "../../packages/broker/src/core/branch-sync/merge-action.js";

const at = "2026-10-25T12:00:00.000Z";
const NOW = Date.parse(at);
const TASK = "00000000-0000-4000-8000-0000000000a1";
const OTHER_TASK = "00000000-0000-4000-8000-0000000000b2";
const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const HEAD_A = "a".repeat(40);
const OWNER = "a".repeat(64);
const PROGRAM: WorkflowProgram = { steps: [
  { id: "plan", kind: "plan" }, { id: "plan_critic", kind: "plan_critic" }, { id: "build", kind: "build" }, { id: "check", kind: "check" },
  { id: "review", kind: "review", reviewers: ["code", "security"], onFindings: { backTo: "build", maxRounds: 3 } }, { id: "pull_request", kind: "pull_request" },
] };
const candidate = createCandidateManifest([{ repositoryId: "payments", commitSha: "d".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "e".repeat(40) }]);
const PULL_REQUEST = { repositoryId: "payments", number: 7, headSha: HEAD_A, candidateDigest: candidate.digest, required: true, state: "OPEN" as const, url: "https://github.com/acme/payments/pull/7" };

function waiting(extra: Record<string, unknown> = {}): WorkflowSnapshot {
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: TASK, ownerId: OWNER, now: at, definitionVersion: "1.1.0", program: PROGRAM }),
    revision: 9, stage: "WAIT_FOR_MERGE", state: "WAITING", programStepId: "pull_request", candidate,
    verification: { candidateDigest: candidate.digest, producer: "broker", environmentId: "test", recordedAt: at, results: [{ checkId: "unit", status: "PASS" }] },
    reviews: ["CRITIC", "SECURITY"].map((role) => ({ operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: candidate.digest, role, provider: "scripted", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: at })),
    pullRequests: [PULL_REQUEST], ...extra,
  });
}

const item = (overrides: Partial<MergeTrackingItem> = {}): MergeTrackingItem => ({
  orgId: ORG, taskId: TASK, repositoryId: "payments", number: 7, version: 1, headSha: HEAD_A, draft: false, state: "open", baseBranch: "main", ci: "passing", ciBasis: "required", checksEverSeen: true,
  failingChecks: [], review: "approved", approval: { hostUserId: "1", login: "maint", commitId: HEAD_A }, branch: "behind", headByRovara: true, nudges: { count: 0 },
  syncs: { day: "2026-10-25", count: 0 }, decisionDigest: "d".repeat(64), observedAt: at, ...overrides,
});

const GREEN_BASE: BaseBranchState = { headRevision: "f".repeat(40), committedAt: new Date(NOW - 3_600_000).toISOString(), checks: "passing", mergeQueue: false };
const context = (overrides: Partial<MergeActionContext> = {}): MergeActionContext => ({
  orgId: ORG, taskId: TASK, sessionId: "ses_aaaaaaaaaaaaaaaaaaaa", repositoryId: "payments", pullRequestNumber: 7, pullRequestUrl: PULL_REQUEST.url, headSha: HEAD_A, failing: [], behindRequired: true,
  // PR-SYNC-1: the rules read these only when a sync is about to start; the default is a green, quiet base and a pull request a person touched a minute ago.
  humanActivityAt: NOW - 60_000, readBase: async () => GREEN_BASE, countRunningSyncs: async () => 0, repositoryKey: "github:acme/payments", ...overrides,
});
const input = (overrides: Partial<MergeActionInput> & { itemOverrides?: Partial<MergeTrackingItem>; ctx?: Partial<MergeActionContext> } = {}): MergeActionInput => ({
  item: item(overrides.itemOverrides), workflow: overrides.workflow ?? waiting(), autonomy: overrides.autonomy ?? "prepare", now: NOW, context: context(overrides.ctx), ...("context" in overrides ? { context: overrides.context } : {}),
});

describe("the sync slot", () => {

  it("does nothing without an approval, with a base that does not require it, when the day's merges are used up, or with the agent set to suggest", async () => {
    expect(await syncDecider(input({ itemOverrides: { review: "requested", approval: undefined } }))).toBeUndefined();
    expect(await syncDecider(input({ ctx: { behindRequired: false } }))).toBeUndefined();
    expect(await syncDecider(input({ itemOverrides: { syncs: { day: "2026-10-25", count: BRANCH_SYNCS_PER_DAY_MAX } } }))).toBeUndefined();
    expect(await syncDecider(input({ autonomy: "suggest" }))).toBeUndefined();
    expect(await syncDecider(input({ context: undefined }))).toBeUndefined();
  });

  it("waits for a head the workflow has not recorded yet, and uses no merge of the day on it", async () => {
    expect(await syncDecider(input({ ctx: { headSha: "c".repeat(40) } }))).toBeUndefined();
  });

  it("does not start while another action holds the task, or a merge is under way", async () => {
    const busy = (await syncDecider(input()))!.workflow;
    expect(await syncDecider(input({ workflow: busy }))).toBeUndefined();
  });

  it("does not try a head the merge gave up on, nor one whose last failure's delay is not over; a new head starts from none", async () => {
    const gaveUp = waiting({ syncFailures: { headSha: HEAD_A, count: 2 } });
    expect(await syncDecider(input({ workflow: gaveUp }))).toBeUndefined();
    const delayed = waiting({ syncFailures: { headSha: HEAD_A, count: 1, retryAfter: new Date(NOW + 60_000).toISOString() } });
    expect(await syncDecider(input({ workflow: delayed }))).toBeUndefined();
    const over = waiting({ syncFailures: { headSha: HEAD_A, count: 1, retryAfter: new Date(NOW - 1).toISOString() } });
    expect(await syncDecider(input({ workflow: over }))).toBeDefined();
    expect(await syncDecider(input({ workflow: waiting({ syncFailures: { headSha: "9".repeat(40), count: 2 } }) }))).toBeDefined();
  });
});

describe("a task whose changes need browser or API checks (decision 70(c))", () => {
  const digests = { contractDigest: "1".repeat(64), policyDigest: "2".repeat(64), bundleDigest: "3".repeat(64), executionPlanDigest: "4".repeat(64) };
  const ROUND = "55555555-5555-4555-8555-555555555555";
  const GROUP = "66666666-6666-4666-8666-666666666666";
  /** A workflow the schema takes whose changes need the browser and API round (it stands at the wait for the merge, so its round qualified), or, with `required: false`, has the record but needs none. */
  const withE2E = (required: boolean): WorkflowSnapshot => waiting({
    e2e: required
      ? { ...digests, required, currentRoundId: ROUND, currentGroupRunIds: [GROUP], resultRefs: [], qualifiedRound: { ...digests, candidateDigest: candidate.digest, roundId: ROUND, groupRunIds: [GROUP], admissionSha256: "7".repeat(64), evidenceSha256: "8".repeat(64) } }
      : { ...digests, required, currentGroupRunIds: [], resultRefs: [] },
  });

  it("is not brought up to date by Rovara: its merged code could not be checked again, while the same task without that need is", async () => {
    expect(await syncDecider(input({ workflow: withE2E(true) })), "e2e required").toBeUndefined();
    expect((await syncDecider(input({ workflow: withE2E(false) })))?.slot, "e2e recorded, not required").toBe("sync");
    expect((await syncDecider(input()))?.slot, "no e2e").toBe("sync");
  });
});

describe("the conflict slot", () => {
  const conflicted = { branch: "conflicted" as const, review: "requested" as const, approval: undefined };

  it("two conflict rounds that did not help stop with the exact text and a stuck milestone, and start no machine", async () => {
    const used = waiting({ fixRounds: { ci: 0, conflict: 2, feedbackAuto: 0 } });
    const request = (await conflictDecider(input({ itemOverrides: { ...conflicted, syncs: { day: "2026-10-25", count: BRANCH_SYNCS_PER_DAY_MAX } }, workflow: used })))!;
    expect(request.dispatch).toBeUndefined();
    expect(request.syncs).toBeUndefined();
    expect(request.workflow).toMatchObject({ state: "BLOCKED", blockReason: branchConflictStopMessage("main") });
    expect(request.milestones).toEqual([{ n: request.workflow.revision, milestone: { kind: "stuck", orgId: ORG, taskId: TASK, sessionId: "ses_aaaaaaaaaaaaaaaaaaaa", at, text: branchConflictStopMessage("main"), pullRequests: [{ repository: "payments", number: 7, url: PULL_REQUEST.url }] } }]);
  });

  it("with the agent set to suggest, a conflict is asked about before any machine or paid round; a go-ahead for this head lets it go on", async () => {
    const asked = (await conflictDecider(input({ itemOverrides: conflicted, autonomy: "suggest" })))!;
    expect(asked.workflow).toMatchObject({ state: "BLOCKED", blockReason: branchConflictAskMessage("main") });
    expect(asked.dispatch).toBeUndefined();
    const approved = (await conflictDecider(input({ itemOverrides: conflicted, autonomy: "suggest", workflow: waiting({ conflictApproved: [HEAD_A] }) })))!;
    expect(approved.dispatch).toMatchObject({ kind: "SYNC" });
  });

  it("waits when the day's merges are used up, and is not stopped for it", async () => {
    expect(await conflictDecider(input({ itemOverrides: { ...conflicted, syncs: { day: "2026-10-25", count: BRANCH_SYNCS_PER_DAY_MAX } } }))).toBeUndefined();
  });
});

describe("the CI slot", () => {
  const failing = { branch: "up_to_date" as const, ci: "failing" as const, failingChecks: ["test"] };
  const check = { name: "test", conclusion: "failure", url: "https://github.com/acme/payments/actions/runs/1/job/4242", jobId: "4242", source: "15368", logReadable: true };

  it("keeps the block until the fix starts: written in the pass's transaction, read back for its task and company only, and only as a CI block", async () => {
    const store = new MemoryDocumentStore();
    const request = (await ciFixDecider(input({ itemOverrides: failing, ctx: { failing: [check], readJobLog: async () => "boom" } })))!;
    expect(await store.transact(request.steps)).toEqual({ applied: true });
    const revision = request.workflow.revision;
    const block = await readCiEvidence(store, TASK, ORG, revision);
    expect(block?.startsWith(CI_OUTPUT_BLOCK_HEADER)).toBe(true);
    expect(block).toContain("boom");
    expect(await readCiEvidence(store, TASK, "org_zzzzzzzzzzzzzzzzzzzz", revision)).toBeUndefined();
    expect(await readCiEvidence(store, TASK, ORG, revision + 1)).toBeUndefined();
    expect(await readCiEvidence(store, OTHER_TASK, ORG, revision)).toBeUndefined();
    // A repeated pass cannot write a second block for the same revision.
    expect(await store.transact(request.steps)).toMatchObject({ applied: false, reason: "condition_failed" });
    expect(await readLatestCiEvidence(store, TASK, ORG)).toBe(block);
    expect(await readLatestCiEvidence(store, OTHER_TASK, ORG)).toBeUndefined();
    await store.put({ item: { pk: `DEVTASK#${TASK}`, sk: "CI_EVIDENCE#999999999", entityType: "CI_EVIDENCE", orgId: ORG, taskId: TASK, block: "not a block" } });
    expect(await readLatestCiEvidence(store, TASK, ORG)).toBeUndefined();
  });

  it("with the rounds used up it stops with the exact text and the first line of the failing log, and starts no machine; a person's go-ahead is one round more, not counted", async () => {
    const used = waiting({ fixRounds: { ci: CI_FIX_ROUNDS_MAX, conflict: 0, feedbackAuto: 0 } });
    const stopped = (await ciFixDecider(input({ itemOverrides: failing, workflow: used, ctx: { failing: [check], readJobLog: async () => "\nError: boom\nmore" } })))!;
    expect(stopped.workflow).toMatchObject({ state: "BLOCKED", blockReason: ciFixStopMessage("test", "Error: boom") });
    expect(stopped.dispatch).toBeUndefined();
    expect(stopped.steps).toEqual([]);
    const approvedRound = (await ciFixDecider(input({ itemOverrides: failing, workflow: waiting({ fixRounds: { ci: CI_FIX_ROUNDS_MAX, conflict: 0, feedbackAuto: 0 }, ciFixApproved: [HEAD_A] }), ctx: { failing: [check], readJobLog: async () => "x" } })))!;
    expect(approvedRound.workflow.fixRounds?.ci).toBe(CI_FIX_ROUNDS_MAX);
    expect(approvedRound.milestones[0]!.milestone.text).toContain("trying once more because you asked");
  });

  it("with the agent set to suggest it asks first: a block and a stuck milestone, no log read, no machine", async () => {
    const read: string[] = [];
    const asked = (await ciFixDecider(input({ itemOverrides: failing, autonomy: "suggest", ctx: { failing: [check], readJobLog: async (id) => { read.push(id); return "x"; } } })))!;
    expect(read).toEqual([]);
    expect(asked.workflow).toMatchObject({ state: "BLOCKED", blockReason: ciFixAskMessage("test") });
    expect(asked.dispatch).toBeUndefined();
    expect(asked.milestones[0]!.milestone.kind).toBe("stuck");
  });

  it("decides nothing when nothing fails, without a context, and does not swallow the pass's own limits", async () => {
    expect(await ciFixDecider(input({ itemOverrides: { ci: "passing" } }))).toBeUndefined();
    expect(await ciFixDecider(input({ itemOverrides: failing, context: undefined }))).toBeUndefined();
    const cap = Object.assign(new Error("cap"), { name: "TrackingRequestCapError" });
    await expect(ciFixDecider(input({ itemOverrides: failing, ctx: { failing: [check], readJobLog: async () => { throw cap; } } }))).rejects.toBe(cap);
  });

  it("tells and reads the logs of at most CI_FAILED_JOBS_MAX failing checks, and writes the block's expiry under the attribute the store sweeps", async () => {
    const many = Array.from({ length: 14 }, (_, index) => ({ ...check, name: `job ${String(index)}`, jobId: String(index) }));
    const read: string[] = [];
    const request = (await ciFixDecider(input({ itemOverrides: { ...failing, failingChecks: many.map((entry) => entry.name).slice(0, 10) }, ctx: { failing: many, readJobLog: async (id) => { read.push(id); return "x"; } } })))!;
    expect(read).toHaveLength(CI_FAILED_JOBS_MAX);
    const row = request.steps[0] as { item: Record<string, unknown> };
    expect(row.item["indexExpiresAt"]).toBeTypeOf("number");
    const custom = (await ciFixDecider(input({ itemOverrides: failing, ctx: { failing: [check], readJobLog: async () => "x", ttlAttribute: "expiresAt" } })))!.steps[0] as { item: Record<string, unknown> };
    expect(custom.item["expiresAt"]).toBeTypeOf("number");
    expect(custom.item["indexExpiresAt"]).toBeUndefined();
  });

  it("uses the all-zero digest where the task has no candidate yet", async () => {
    expect(WORKFLOW_NO_CANDIDATE_DIGEST).toBe("0".repeat(64));
  });
});

describe("filling the slots", () => {
  function registry() {
    const slots = new Map<MergeActionSlot, MergeActionDecider>();
    return { slots, register: (slot: MergeActionSlot, decide: MergeActionDecider) => { if (slots.has(slot)) throw new Error("taken"); slots.set(slot, decide); return () => { slots.delete(slot); }; } };
  }

  it("fills the conflict, ci_fix and sync slots once through the registry it is given, and gives them back", async () => {
    const { slots, register } = registry();
    installBranchSyncDeciders(register);
    installBranchSyncDeciders(register);
    installCiFixDecider(register);
    installCiFixDecider(register);
    expect([...slots.keys()].sort()).toEqual(["ci_fix", "conflict", "sync"]);
    uninstallBranchSyncDeciders();
    uninstallCiFixDecider();
    expect(slots.size).toBe(0);
    installBranchSyncDeciders(register);
    expect(slots.size).toBe(2);
    uninstallBranchSyncDeciders();
  });
});

// ---- PR-SYNC-1: the rules that say "not now" (owner decisions 2026-11-30)

describe("PR-SYNC-1: when a sync may start", () => {
  const DAY_MS = 86_400_000;
  const conflicted = { branch: "conflicted" as const, review: "requested" as const, approval: undefined };
  const base = (over: Partial<BaseBranchState> = {}): MergeActionContext["readBase"] => async () => ({ ...GREEN_BASE, ...over });
  const logged = (): { log: (event: string, fields: Record<string, unknown>) => void; events: Array<{ event: string; fields: Record<string, unknown> }> } => {
    const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
    return { events, log: (event, fields) => { events.push({ event, fields }); } };
  };

  it("updates only onto a base whose own checks pass (none at all counts as passing), and says why it did not", async () => {
    expect((await syncDecider(input({ ctx: { readBase: base({ checks: "none" }) } })))?.slot).toBe("sync");
    const sink = logged();
    expect(await syncDecider(input({ ctx: { readBase: base({ checks: "failing" }), log: sink.log } }))).toBeUndefined();
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({ event: "branch_sync.held", fields: { hold: "base_failing", reason: "behind", message: "main is failing its checks." } });
    expect(await syncDecider(input({ ctx: { readBase: base({ checks: "pending" }) } })), "still running").toBeUndefined();
    expect(await syncDecider(input({ ctx: { readBase: base({ checks: "unknown" }) } })), "host could not tell").toBeUndefined();
    expect(await syncDecider(input({ ctx: { readBase: async () => { throw new Error("host down"); } } })), "read failed").toBeUndefined();
    expect(await syncDecider(input({ ctx: { readBase: async () => undefined } })), "host has no such read").toBeUndefined();
    expect(await syncDecider(input({ ctx: { readBase: undefined } })), "no reader").toBeUndefined();
    expect(await conflictDecider(input({ itemOverrides: conflicted, ctx: { readBase: base({ checks: "failing" }) } })), "a conflict is not merged onto a red base either").toBeUndefined();
  });

  it("a spent read allowance goes up to the pass, never read as a failing base", async () => {
    const spent = Object.assign(new Error("allowance"), { name: "GithubBudgetExhaustedError" });
    await expect(syncDecider(input({ ctx: { readBase: async () => { throw spent; } } }))).rejects.toBe(spent);
  });

  it("skips a branch that is only behind when the base uses a merge queue, but still fixes a conflict", async () => {
    const sink = logged();
    expect(await syncDecider(input({ ctx: { readBase: base({ mergeQueue: true }), log: sink.log } }))).toBeUndefined();
    expect(sink.events[0]?.fields).toMatchObject({ hold: "merge_queue" });
    expect((await conflictDecider(input({ itemOverrides: conflicted, ctx: { readBase: base({ mergeQueue: true }) } })))?.slot).toBe("conflict");
    // A queue the host could not tell about is not a queue.
    expect((await syncDecider(input({ ctx: { readBase: async () => ({ headRevision: GREEN_BASE.headRevision, checks: "passing" }) } })))?.slot).toBe("sync");
  });

  it("pauses a pull request nobody touched for 3 days, for both a sync and a conflict, and does nothing about a base it need not read", async () => {
    let reads = 0;
    const counted: MergeActionContext["readBase"] = async () => { reads += 1; return GREEN_BASE; };
    const sink = logged();
    expect(await syncDecider(input({ ctx: { humanActivityAt: NOW - 3 * DAY_MS, readBase: counted, log: sink.log } }))).toBeUndefined();
    expect(await conflictDecider(input({ itemOverrides: conflicted, ctx: { humanActivityAt: NOW - 3 * DAY_MS - 1, readBase: counted } }))).toBeUndefined();
    expect(sink.events[0]?.fields).toMatchObject({ hold: "idle" });
    expect(reads, "an idle pull request reads nothing about the base").toBe(0);
    // Just inside the 3 days, and with no touch known (never read as idle), a sync goes ahead.
    expect((await syncDecider(input({ ctx: { humanActivityAt: NOW - 3 * DAY_MS + 1_000 } })))?.slot).toBe("sync");
    expect((await syncDecider(input({ ctx: { humanActivityAt: undefined } })))?.slot).toBe("sync");
  });

  it("waits for 15 quiet minutes on the base before a conflict sync, but never before the sync a person's Merge press needs", async () => {
    const minutesAgo = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
    expect(await conflictDecider(input({ itemOverrides: conflicted, ctx: { readBase: base({ committedAt: minutesAgo(14) }) } })), "the base moved 14 minutes ago").toBeUndefined();
    expect((await conflictDecider(input({ itemOverrides: conflicted, ctx: { readBase: base({ committedAt: minutesAgo(15) }) } })))?.slot).toBe("conflict");
    expect((await conflictDecider(input({ itemOverrides: conflicted, ctx: { readBase: base({ committedAt: undefined }) } })))?.slot, "no commit time: nothing to wait for").toBe("conflict");
    // The behind sync is the one a person's press asks for: it has no quiet wait.
    expect((await syncDecider(input({ ctx: { readBase: base({ committedAt: minutesAgo(1) }) } })))?.slot).toBe("sync");
  });

  it("runs at most 2 updates in a repository, and counts only when one is about to start", async () => {
    let counts = 0;
    const running = (n: number): MergeActionContext["countRunningSyncs"] => async () => { counts += 1; return n; };
    expect(await syncDecider(input({ ctx: { countRunningSyncs: running(2) } }))).toBeUndefined();
    expect(await conflictDecider(input({ itemOverrides: conflicted, ctx: { countRunningSyncs: running(3) } }))).toBeUndefined();
    expect((await syncDecider(input({ ctx: { countRunningSyncs: running(1) } })))?.slot).toBe("sync");
    const before = counts;
    await syncDecider(input({ ctx: { readBase: base({ checks: "failing" }), countRunningSyncs: running(0) } }));
    expect(counts, "a red base is held before anything is counted").toBe(before);
  });

  it("keeps the day's count as a hidden backstop of ten, logged as a bug when it is reached", async () => {
    const sink = logged();
    const used = { syncs: { day: "2026-10-25", count: BRANCH_SYNCS_PER_DAY_MAX } };
    expect(BRANCH_SYNCS_PER_DAY_MAX).toBe(10);
    expect(await syncDecider(input({ itemOverrides: used, ctx: { log: sink.log } }))).toBeUndefined();
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({ event: "branch_sync.backstop_reached", fields: { bug: true, reason: "behind", count: 10 } });
    const nine = (await syncDecider(input({ itemOverrides: { syncs: { day: "2026-10-25", count: BRANCH_SYNCS_PER_DAY_MAX - 1 } } })))!;
    expect(nine.syncs).toEqual({ day: "2026-10-25", count: BRANCH_SYNCS_PER_DAY_MAX });
    // A pull request that is not asking for a sync never logs it.
    const quiet = logged();
    await syncDecider(input({ itemOverrides: { ...used, review: "requested", approval: undefined }, ctx: { log: quiet.log } }));
    expect(quiet.events).toEqual([]);
  });

  it("records where the update runs, in the transaction that starts it", async () => {
    const request = (await syncDecider(input()))!;
    expect(request.steps).toHaveLength(1);
    expect(request.steps[0]).toMatchObject({ kind: "put", item: { orgId: ORG, taskId: TASK, number: 7, syncStartedAt: NOW } });
    expect((await syncDecider(input({ ctx: { repositoryKey: undefined } })))!.steps).toEqual([]);
  });
});
