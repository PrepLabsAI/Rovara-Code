// OP 1228 (review of 1404a0457): the reply format goes out in the review PASS too (a call of at most 47 s) and in the publication's own verify (120 s), through the REAL `runTestReviewPass` / `verifyPublishedChanges` / `runKindReviews`,
// the real rule and the kept row. A request that carried the format and got no answer is kept as `format_unanswered` (NOT final); the next ask of the same requirement goes out plain, so a requirement can never use its attempts on the
// format alone; a claim taken over from an asker that never ended is asked plain. (The ten-minute pause per model is the transport's: `hosted-tier-review-format-1228.test.ts`.) Fixtures are those of `test-review-pass-1217.test.ts`.
import { randomUUID } from "node:crypto";
import { TierReviewAnswerCut, TierReviewNoRetry, type SchemaTrace } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { TEST_REVIEW_FORMAT, KIND_REVIEW_FORMAT } from "../../packages/broker/src/core/build-step/review-reply-schemas.js";
import { describe, expect, it, vi } from "vitest";
import { PROOF_RULES_VERSION, queryAll, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { replyForEach } from "../support/test-review-replies.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { readKeptTestRules, runTestReviews, TEST_REVIEW_ATTEMPTS_MAX, testReviewsState } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { runKindReviews } from "../../packages/broker/src/core/build-step/kind-review-run.js";
import { publishedDiffKey, TEST_REVIEW_QUIET_MS, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { markTestReviewDue, runTestReviewPass, testReviewDueKey, TEST_REVIEW_PASS_MAX_MS, type TestReviewPassPorts } from "../../packages/broker/src/core/build-step/test-review-pass.js";
import { formatOffFor, formatOffForAny } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { REVIEW_TIMEOUT_MS } from "../../packages/broker/src/core/decisions/tier-reviewer.js";
import { TEST_REVIEW_CLAIM_STALE_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { judgeRiskAtOnce } from "../../packages/broker/src/core/build-step/publish.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { KIND_REVIEW_CHECK_ID, kindReviewKeyFor } from "../../packages/broker/src/core/proof/row-kind.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { ORG } from "../support/service-host.js";

const now = "2026-12-17T10:00:00.000Z";
const HEAD = "e".repeat(40);
const CODE = createCandidateManifest([{ repositoryId: "fx-node", commitSha: HEAD, treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The new route test passes", command: { cwd: "fx-node", executable: "npx", args: ["vitest", "run", "test/route.test.ts"], timeoutSeconds: 120 } };
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Route", why: [{ text: "Clients need the route.", author: "Owner" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: "GET /status answers 200" }, { id: "2", text: "GET /status names the service" }],
  checks: { proposed: [SUITE], proves: { "proposed-1": ["1", "2"] }, expectOnBase: { "proposed-1": "fail" } },
};
const IDS = ["1", "2"];
const TEST_PATCH = ["@@ -0,0 +1,5 @@", "+import { app } from '../src/app';", "+test('status', async () => {", "+  const response = await app.inject('/status');", "+  expect(response.statusCode).toBe(200);", "+});"].join("\n");
const PATCHED = [{ path: "test/route.test.ts", status: "added", patch: TEST_PATCH }, { path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+app.get('/status', () => ({ service: 'fx' }))" }];
const files = { files: [{ repository: "fx-node", path: "src/app.ts", added: 1, removed: 0 }, { repository: "fx-node", path: "test/route.test.ts", added: 5, removed: 0 }], complete: true };
const testProof = {
  schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }],
} as never;
const proof: ProofContext = { plan: PLAN, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "failed" } };
const pullRequest = { repositoryId: "fx-node", number: 49, url: "https://github.com/acme/fx-node/pull/49", headSha: HEAD, candidateDigest: CODE.digest, required: true, state: "OPEN" };
function workflowOf(taskId: string): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
    pullRequests: [pullRequest],
  });
}
const rowsOf = (taskId: string, context: ProofContext) => proofParts(workflowOf(taskId), context, files)!.table.rows;
const idOf = (n: number): string => `4f0c1d2e-3b4a-4c5d-8e6f-${String(n).padStart(12, "0")}`;

/**
 * A company's world: `tasks` tasks, each verified at its own code with its own workspace, the real reviewer (a reply per requirement) and a meter that counts. `host`: the code host answers for the pull request (else the project
 * names no repository and nothing can be read from the host).
 */
function world(options: { host?: boolean; tasks?: number; testPatch?: string } = {}) {
  const store = new MemoryDocumentStore();
  // Batch TR: the test file's patch can be given (a large one makes the reviewer's prompt as large as X11's on beta).
  const patched = options.testPatch === undefined ? PATCHED : [{ ...PATCHED[0]!, patch: options.testPatch }, PATCHED[1]!];
  const prompts: string[] = [];
  const metered: string[] = [];
  const reads: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const calls: Array<{ format: unknown }> = [];
  const meterFormats: unknown[] = [];
  /** What the reviewer does with the next call: answers it, or (as the transport does for a request that carried the format and got no answer) marks the trace and fails; `first` calls are outages. */
  let mode: "answer" | "cold" | "outage" = "answer";
  const behave = async (input: { format?: unknown; trace?: SchemaTrace }, answer: (prompt: string) => string): Promise<string> => {
    if (mode === "outage") throw new Error("down");
    if (mode === "cold" && input.format !== undefined) { if (input.trace !== undefined) input.trace.schemaSent = true; throw new TierReviewNoRetry(); }
    return answer((input as { prompt: string }).prompt);
  };
  let clock = Date.parse(now);
  const reply = replyForEach({ checks: { pass: true, reason: "asserts the status" }, failsForRightReason: { pass: true, reason: "the route was missing" }, real: { pass: true, reason: "calls the app" }, members: [], conditions: [] });
  const registry = createAdapterRegistry();
  let hostFails: Error | undefined;
  registry.register("code-host", "fake", {
    kind: "fake",
    getChangeRequest: async () => { reads.push("pull"); return { state: "open", headRevision: HEAD, body: "", sourceBranch: "rovara/x", targetBranch: "main", ref: { url: pullRequest.url } }; },
    changedFiles: async () => { reads.push("files"); if (hostFails !== undefined) throw hostFails; return { files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })) }; },
    updateChangeRequest: async () => undefined,
  } as never);
  const definition = { repositories: [{ name: "fx-node", url: "https://github.com/acme/fx-node", host: { kind: "fake" } }] };
  const deps: Record<string, unknown> = {
    store, companyId: ORG, now: () => new Date(clock), log: (entry: Record<string, unknown>) => { logs.push(entry); },
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    codeHosts: registry, projects: { revision: async () => (options.host === true ? { definition } : undefined) },
    designReview: { proofContext: async () => proof },
    tierReviewCall: async (input: { prompt: string; format?: unknown; trace?: SchemaTrace }) => { prompts.push(input.prompt); calls.push({ format: input.format }); return behave(input, reply); },
    tierReviewMeter: async (input: { taskId: string; purpose: string; format?: unknown }) => { metered.push(input.taskId); meterFormats.push(input.format); return true; },
  };
  const ids = Array.from({ length: options.tasks ?? 1 }, (_, n) => idOf(n));
  const taskOf = (taskId: string, n: number) => ({ taskId, companyId: ORG, workspaceId: `ws-${String(n)}`, project: "fx-node", startingRevision: 1, title: "Add a status route", workflow: workflowOf(taskId) });
  const wakes: string[] = [];
  const pauses: number[] = [];
  const budgets: Array<{ requests: number; ms: number }> = [];
  let requests = 0;
  let pausedUntil: number | undefined;
  const ports = (endsAt = clock + TEST_REVIEW_PASS_MAX_MS, extra: Partial<TestReviewPassPorts> = {}): TestReviewPassPorts => ({
    flow: deps as never, paidStore: store, companyId: ORG, now: () => clock, endsAt, log: (entry) => { logs.push(entry); },
    readBudget: (limits) => { budgets.push(limits); return { beforeRequest: () => { requests += 1; }, stop: () => undefined }; },
    wake: async (taskId) => { wakes.push(taskId); }, pausedUntil: async () => pausedUntil, pause: async (until) => { pauses.push(until); pausedUntil = until; }, ...extra,
  });
  return {
    deps: deps as never, store, calls, meterFormats, setMode: (next: typeof mode) => { mode = next; }, prompts, metered, reads, logs, ids, wakes, pauses, budgets, ports, patched,
    task: (n = 0) => taskOf(ids[n]!, n) as never,
    requests: () => requests,
    failHost: (error: Error | undefined) => { hostFails = error; },
    pauseUntil: (until: number | undefined) => { pausedUntil = until; },
    advance: (ms: number) => { clock += ms; },
    clock: () => clock,
    /** Every task verified (its files kept), its own pass having noted the reviews owed and asked none; `byPass`: verified by the merge job (`testReviewsByPass`). `diff`: the publication's diff is kept. */
    async verified(options: { byPass?: boolean; diff?: boolean; notYet?: boolean } = {}) {
      for (const [n, taskId] of ids.entries()) {
        const task = taskOf(taskId, n);
        await store.put({ item: { ...taskKey(taskId), ...task } as never });
        const workspace = (await workspaceKeys(deps as never, task.workspaceId)).workspaceKey;
        // `notYet`: published (its diff kept) but not verified yet: the first verify is still to come.
        if (options.notYet === true) { await store.put({ item: { ...publishedDiffKey(workspace, CODE.digest, "fx-node"), entityType: "PUBLISHED_DIFF", candidateDigest: CODE.digest, repositoryId: "fx-node", number: 49, headSha: HEAD, complete: true, files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })), facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } }); continue; }
        await store.put({ item: { ...verifiedFilesKey(workspace, CODE.digest), entityType: "VERIFIED_FILES", candidateDigest: CODE.digest, complete: true, verifiedAt: new Date(clock).toISOString(), files: files.files, ...(options.byPass === true ? { testReviewsByPass: true } : {}) } });
        expect(await runTestReviews(deps as never, task as never, { workflow: task.workflow, proof, read: files, files: patched, endsAt: clock })).toBe("waiting");
        if (options.diff === true) await store.put({ item: { ...publishedDiffKey(workspace, CODE.digest, "fx-node"), entityType: "PUBLISHED_DIFF", candidateDigest: CODE.digest, repositoryId: "fx-node", number: 49, headSha: HEAD, complete: true, files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })), facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } });
      }
    },
    workspace: async (n = 0) => (await workspaceKeys(deps as never, `ws-${String(n)}`)).workspaceKey,
  };
}
type World = ReturnType<typeof world>;
const dueRow = (w: World, n = 0) => w.store.get(testReviewDueKey(ORG, w.ids[n]!));
const provenRows = async (w: World, n = 0) => rowsOf(w.ids[n]!, { ...proof, testRules: await readKeptTestRules(w.deps, await w.workspace(n), CODE.digest) }).map((row) => [row.claimId, row.result]);

const FORMAT_WORD = "format_unanswered";
const keptOf = async (w: World, n = 0) => (await readKeptTestRules(w.deps, await w.workspace(n), CODE.digest))!;
const reviewKey = (id: string) => testReviewKeyForRequirement("proposed-1", id);

describe("OP 1228: the reply format in the review pass and in the publication", () => {
  // Kills: the 120 s condition (`timeoutMs >= REVIEW_TIMEOUT_MS`): a pass call gets at most 47 s, so no review of the pass was ever sent the format.
  it("the pass (a call of under REVIEW_TIMEOUT_MS) sends the test review's format, and the meter is told the same", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    expect(TEST_REVIEW_PASS_MAX_MS).toBeLessThan(REVIEW_TIMEOUT_MS);
    await runTestReviewPass(w.ports());
    expect(w.calls).toEqual([{ format: TEST_REVIEW_FORMAT }]);
    expect(w.meterFormats).toEqual([TEST_REVIEW_FORMAT]);
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
  });

  // Kills: the publication's own verify (no pass end: the whole 120 s) losing the format, or a cold compile there kept as the final "sent, not answered".
  it("the publication's own verify sends it too; a cold compile is kept as `format_unanswered` (not final), and the publication's next ask is plain and answers", async () => {
    const w = world({ host: true });
    await w.verified({ notYet: true });
    w.setMode("cold");
    expect(await verifyPublishedChanges(w.deps, w.task())).toBe("verified");
    expect(w.calls).toEqual([{ format: TEST_REVIEW_FORMAT }]);
    const first = await keptOf(w);
    for (const id of IDS) expect(first.reviews[reviewKey(id)]).toEqual({ ran: false, failure: FORMAT_WORD });
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest), "not settled: asked again").toBe("unsettled");
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    await verifyPublishedChanges(w.deps, w.task());
    expect(w.calls.map((call) => call.format), "the next ask of the same requirements is plain").toEqual([TEST_REVIEW_FORMAT, undefined]);
    expect(w.meterFormats).toEqual([TEST_REVIEW_FORMAT, undefined]);
  });

  // Kills: a cold compile in the pass kept as `cut_short` (the same schema asked again), final, or lost; the plain re-ask not answered; the next item not sent the schema again.
  it("the pass: a cold compile is kept as `format_unanswered`, the same requirements are asked again plain and answered, and the next item (another task) is sent the schema again", async () => {
    const w = world({ host: true, tasks: 2 });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    w.setMode("cold");
    expect(await runTestReviewPass(w.ports())).toMatchObject({ looked: 1 });
    expect(w.calls).toEqual([{ format: TEST_REVIEW_FORMAT }]);
    const cold = await keptOf(w);
    for (const id of IDS) expect(cold.reviews[reviewKey(id)]).toEqual({ ran: false, failure: FORMAT_WORD });
    expect(await dueRow(w), "kept on the list: asked again").toBeDefined();
    w.advance(60_000);
    expect(await runTestReviewPass(w.ports())).toMatchObject({ looked: 1 });
    expect(w.calls.map((call) => call.format), "the item's own second ask is plain").toEqual([TEST_REVIEW_FORMAT, undefined]);
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
    // Another item: it has no history, so the schema again.
    w.setMode("answer");
    await markTestReviewDue(w.store, ORG, w.ids[1]!, w.clock());
    await runTestReviewPass(w.ports());
    expect(w.calls.map((call) => call.format)).toEqual([TEST_REVIEW_FORMAT, undefined, TEST_REVIEW_FORMAT]);
    expect(await provenRows(w, 1)).toEqual(IDS.map((id) => [id, "proven"]));
  });

  // Kills: an item that can use all its attempts on the format: its last allowed attempt must always be plain, whatever the earlier ones were.
  it("no item can use its attempts up on the schema alone: the last allowed ask is always plain, and a schema that never answers costs one ask", async () => {
    // (a) a schema that never answers: one ask with it, then plain for good.
    const cold = world({ host: true });
    await cold.verified({ byPass: true, diff: true });
    await markTestReviewDue(cold.store, ORG, cold.ids[0]!, cold.clock());
    cold.setMode("cold");
    for (let pass = 0; pass < TEST_REVIEW_ATTEMPTS_MAX; pass += 1) { await runTestReviewPass(cold.ports()); cold.advance(60_000); }
    expect(cold.calls.map((call) => call.format)).toEqual([TEST_REVIEW_FORMAT, undefined]);
    expect(await provenRows(cold)).toEqual(IDS.map((id) => [id, "proven"]));
    // (b) outages first: the asks are counted whatever they were; the TEST_REVIEW_ATTEMPTS_MAX-th ask is plain.
    const outage = world({ host: true });
    await outage.verified({ byPass: true, diff: true });
    await markTestReviewDue(outage.store, ORG, outage.ids[0]!, outage.clock());
    outage.setMode("outage");
    for (let pass = 0; pass < TEST_REVIEW_ATTEMPTS_MAX; pass += 1) { await runTestReviewPass(outage.ports()); outage.advance(60_000); }
    // (a call that provably never went out is tried once more inside the ask: two calls an ask)
    expect(outage.calls.map((call) => call.format)).toEqual([TEST_REVIEW_FORMAT, TEST_REVIEW_FORMAT, TEST_REVIEW_FORMAT, TEST_REVIEW_FORMAT, undefined, undefined]);
    // (c) one outage, then a schema that never answers, then plain: the third ask is plain too, with the attempts at their end.
    const mixed = world({ host: true });
    await mixed.verified({ byPass: true, diff: true });
    await markTestReviewDue(mixed.store, ORG, mixed.ids[0]!, mixed.clock());
    mixed.setMode("outage");
    await runTestReviewPass(mixed.ports()); mixed.advance(60_000);
    mixed.setMode("cold");
    await runTestReviewPass(mixed.ports()); mixed.advance(60_000);
    await runTestReviewPass(mixed.ports());
    expect(mixed.calls.map((call) => call.format)).toEqual([TEST_REVIEW_FORMAT, TEST_REVIEW_FORMAT, TEST_REVIEW_FORMAT, undefined]);
  });

  // Kills: a claim taken over from an asker that never ended (a function frozen in the middle of its call, nothing kept, attempts not counted) asked with the schema again.
  it("a claim taken over from an asker that never ended is asked plain; a claim that was given back is not a takeover", async () => {
    const asked = async (frozen: boolean): Promise<unknown[]> => {
      const w = world({ host: true });
      await w.verified({ byPass: true, diff: true });
      await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
      // The first ask is an outage (attempts 1, no format word): the next would carry the schema.
      w.setMode("outage");
      await runTestReviewPass(w.ports());
      const claims = (await queryAll(w.store, { pk: (await w.workspace()).pk, sk: { op: "beginsWith", prefix: "TEST_REVIEW_CLAIM#" } })).length;
      expect(claims, "every claim is given back").toBe(0);
      if (frozen) {
        // The asker's claim, left behind and gone stale.
        const key = { ...(await w.workspace()), sk: `TEST_REVIEW_CLAIM#${CODE.digest}#proposed-1` };
        await w.store.put({ item: { ...key, entityType: "TEST_REVIEW_CLAIM", taskId: "gone", token: "old", claimedAt: w.clock() - TEST_REVIEW_CLAIM_STALE_MS - 1 } });
      }
      w.setMode("answer");
      w.advance(60_000);
      await runTestReviewPass(w.ports());
      return w.calls.map((call) => call.format);
    };
    expect(await asked(false)).toEqual([TEST_REVIEW_FORMAT, TEST_REVIEW_FORMAT, TEST_REVIEW_FORMAT]);
    expect(await asked(true)).toEqual([TEST_REVIEW_FORMAT, TEST_REVIEW_FORMAT, undefined]);
  });

  // Kills: the takeover forgotten when the asker that took the claim over has no time left for the call: it gave the claim back, and the next ask carried the format again.
  it("a taken-over claim whose new asker has no time for the call stays a takeover: the next ask is still plain", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    const key = { ...(await w.workspace()), sk: `TEST_REVIEW_CLAIM#${CODE.digest}#proposed-1` };
    await w.store.put({ item: { ...key, entityType: "TEST_REVIEW_CLAIM", taskId: "gone", token: "old", claimedAt: w.clock() - TEST_REVIEW_CLAIM_STALE_MS - 1 } });
    const task = w.task();
    const workflow = (task as { workflow: WorkflowSnapshot }).workflow;
    expect(await runTestReviews(w.deps, task, { workflow, proof, read: files, files: w.patched, endsAt: w.clock() + 11_000 })).toBe("waiting");
    expect(w.calls, "too little time: nothing asked").toEqual([]);
    expect((await w.store.get(key))?.["claimedAt"], "left, already stale").toBe(0);
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    await runTestReviewPass(w.ports());
    expect(w.calls.map((call) => call.format)).toEqual([undefined]);
    expect(await w.store.get(key), "asked and kept: given back").toBeUndefined();
  });

  // Kills: the claim given back when the only requirements left are cut ones held for a later pass: the next ask would carry the format again.
  it("a taken-over claim whose requirements are all held (cut, something else owed) stays a takeover: the next ask is plain", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    const key = { ...(await w.workspace()), sk: `TEST_REVIEW_CLAIM#${CODE.digest}#proposed-1` };
    const task = w.task();
    const run = (extra: object = {}) => runTestReviews(w.deps, task, { workflow: (task as { workflow: WorkflowSnapshot }).workflow, proof, read: files, files: w.patched, endsAt: w.clock() + TEST_REVIEW_PASS_MAX_MS, ...extra });
    const deps = w.deps as unknown as { tierReviewCall: unknown };
    const answering = deps.tierReviewCall;
    deps.tierReviewCall = async () => { throw new TierReviewAnswerCut('{"answers":['); };
    await run();
    expect((await keptOf(w)).reviews[reviewKey("1")]).toEqual({ ran: false, failure: "answer_cut" });
    deps.tierReviewCall = answering;
    await w.store.put({ item: { ...key, entityType: "TEST_REVIEW_CLAIM", taskId: "gone", token: "old", claimedAt: w.clock() - TEST_REVIEW_CLAIM_STALE_MS - 1 } });
    await run({ othersOwed: true });
    expect(w.calls, "held: nothing asked").toEqual([]);
    expect((await w.store.get(key))?.["claimedAt"], "left, already stale").toBe(0);
    await run();
    expect(w.calls.map((call) => call.format)).toEqual([undefined]);
    expect(await w.store.get(key), "given back").toBeUndefined();
  });

  // Kills: the kind review forgetting that it took its claim over.
  it("the kind review: a claim taken over from an asker that never ended is asked plain", async () => {
    const claims = [...PLAN.claims, { id: "3", text: "The route handler lives in src/app.ts", kind: "detail" as const }];
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    const task = w.task();
    await w.store.put({ item: { ...(await w.workspace()), sk: `TEST_REVIEW_CLAIM#${CODE.digest}#${KIND_REVIEW_CHECK_ID}`, entityType: "TEST_REVIEW_CLAIM", taskId: "gone", token: "old", claimedAt: w.clock() - TEST_REVIEW_CLAIM_STALE_MS - 1 } });
    await runKindReviews(w.deps, task, { workflow: (task as { workflow: WorkflowSnapshot }).workflow, proof: { ...proof, plan: { ...PLAN, claims } }, read: files, files: w.patched, endsAt: w.clock() + TEST_REVIEW_PASS_MAX_MS });
    expect(w.calls.map((call) => call.format)).toEqual([undefined]);
  });

  // Kills: the kind review's call left at the reviewer's own 120 seconds in a pass that ends in 50, inside a function that lives 60: a first compile froze the whole pass (every lane's call lost, the claims left behind for 5 minutes).
  it.each([["with the format", undefined, "format_unanswered"], ["plain", true, "cut_short"]] as const)("the kind review: a call with no answer is cut before the pass ends (%s) and is asked again", async (_name, takenOver, failure) => {
    const claims = [...PLAN.claims, { id: "3", text: "The route handler lives in src/app.ts", kind: "detail" as const }];
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    const task = w.task();
    if (takenOver === true) await w.store.put({ item: { ...(await w.workspace()), sk: `TEST_REVIEW_CLAIM#${CODE.digest}#${KIND_REVIEW_CHECK_ID}`, entityType: "TEST_REVIEW_CLAIM", taskId: "gone", token: "old", claimedAt: w.clock() - TEST_REVIEW_CLAIM_STALE_MS - 1 } });
    let asked = 0;
    (w.deps as unknown as { tierReviewCall: unknown }).tierReviewCall = (input: { format?: unknown; trace?: SchemaTrace; signal: AbortSignal }) => new Promise<string>((_resolve, reject) => {
      asked += 1;
      if (input.format !== undefined && input.trace !== undefined) input.trace.schemaSent = true;
      input.signal.addEventListener("abort", () => { reject(new TierReviewNoRetry()); });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let over = false;
      const run = runKindReviews(w.deps, task, { workflow: (task as { workflow: WorkflowSnapshot }).workflow, proof: { ...proof, plan: { ...PLAN, claims } }, read: files, files: w.patched, endsAt: w.clock() + TEST_REVIEW_PASS_MAX_MS }).finally(() => { over = true; });
      for (let step = 0; step < 100 && asked === 0; step += 1) await vi.advanceTimersByTimeAsync(0);
      expect(asked).toBe(1);
      await vi.advanceTimersByTimeAsync(TEST_REVIEW_PASS_MAX_MS - 1);
      expect(over, "ended inside the pass").toBe(true);
      await run;
    } finally { vi.useRealTimers(); }
    expect((await keptOf(w)).reviews[kindReviewKeyFor("3")]).toEqual({ ran: false, failure });
  });

  // Kills: `some` read as `every`: one call asks several requirements together, so one that calls for plain makes the call plain; and the three rules each alone.
  it("`formatOffFor`: each rule alone, and a call that asks several requirements is plain when any one of them calls for it", () => {
    const outage = { ran: false as const, failure: "unavailable" };
    const word = { ran: false as const, failure: FORMAT_WORD };
    expect(formatOffFor(undefined, undefined, false), "a first ask").toBe(false);
    expect(formatOffFor(outage, 1, false), "one ask before").toBe(false);
    expect(formatOffFor(outage, TEST_REVIEW_ATTEMPTS_MAX - 1, false), "the last allowed ask").toBe(true);
    expect(formatOffFor(outage, TEST_REVIEW_ATTEMPTS_MAX - 2, false)).toBe(false);
    expect(formatOffFor(word, 1, false), "its earlier ask carried the format and got no answer").toBe(true);
    expect(formatOffFor(outage, 1, true), "a taken-over claim").toBe(true);
    expect(formatOffFor(outage, undefined, false), "a row kept without a count was asked once").toBe(false);
    const fresh = { rules: { reviews: { a: outage, b: word } }, attempts: { a: 1, b: 1 } } as never;
    expect(formatOffForAny(fresh, ["a", "b"], false)).toBe(true);
    expect(formatOffForAny(fresh, ["b", "a"], false)).toBe(true);
    expect(formatOffForAny(fresh, ["a"], false)).toBe(false);
    expect(formatOffForAny(fresh, ["a", "b"], false) && formatOffForAny(fresh, ["a", "c"], false), "an item with no history does not call for it").toBe(false);
    expect(formatOffForAny(undefined, [], false), "nothing asked").toBe(false);
  });

  it("the kind review: the format goes out in a window of the pass; a cold compile is `format_unanswered`; the next ask is plain", async () => {
    const claims = [...PLAN.claims, { id: "3", text: "The route handler lives in src/app.ts", kind: "detail" as const }];
    const kindProof: ProofContext = { ...proof, plan: { ...PLAN, claims } };
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    const task = w.task();
    const run = () => runKindReviews(w.deps, task, { workflow: (task as { workflow: WorkflowSnapshot }).workflow, proof: kindProof, read: files, files: w.patched, endsAt: w.clock() + TEST_REVIEW_PASS_MAX_MS });
    w.setMode("cold");
    await run();
    expect(w.calls).toEqual([{ format: KIND_REVIEW_FORMAT }]);
    expect((await keptOf(w)).reviews[kindReviewKeyFor("3")]).toEqual({ ran: false, failure: FORMAT_WORD });
    w.advance(60_000);
    await run();
    expect(w.calls.map((call) => call.format)).toEqual([KIND_REVIEW_FORMAT, undefined]);
  });
});

describe("OP 1228: a model that is sent a format has its reviews left to the pass by the publication (`judgeRiskAtOnce`, no end time of its own)", () => {
  const publish = (w: World, n = 0) => judgeRiskAtOnce(w.deps, w.ids[n]!, { stage: "WAIT_FOR_MERGE", state: "WAITING" });
  const takes = (w: World, answer: boolean | Error) => { (w.deps as unknown as { tierReviewTakesFormat: unknown }).tierReviewTakesFormat = async () => { if (answer instanceof Error) throw answer; return answer; }; };
  const rowWords = async (w: World, n = 0) => rowsOf(w.ids[n]!, { ...proof, testRules: await readKeptTestRules(w.deps, await w.workspace(n), CODE.digest) }).map((row) => [row.result, row.ruleVerdict?.reason, row.ruleVerdict?.words]);

  // Kills: the publication asking with the format inside a 60 second function (a first compile froze it: nothing kept, the claim left behind); a deferred review the pass does not find, or words that claim a result.
  it("publication asks nothing and leaves no claim; the task is due at once; the pass asks with the format; cold, then answered", async () => {
    const w = world({ host: true });
    await w.verified({ notYet: true });
    takes(w, true);
    await publish(w);
    expect(w.calls, "nothing asked at publication: the test review and the kind review").toEqual([]);
    expect(await queryAll(w.store, { pk: (await w.workspace()).pk, sk: { op: "beginsWith", prefix: "TEST_REVIEW_CLAIM#" } })).toEqual([]);
    expect(await dueRow(w)).toMatchObject({ entityType: "TEST_REVIEWS_DUE", lastRunAt: 0, dueAt: w.clock() });
    expect(await w.store.get(verifiedFilesKey(await w.workspace(), CODE.digest)), "no quiet time: the pass owns it").toMatchObject({ testReviewsByPass: true });
    for (const [result, reason, words] of await rowWords(w)) { expect(result, "no early Ready").not.toBe("proven"); expect(reason, "the merge hold's own reason: never \"couldn't check\"").toBe("review_not_asked"); expect(words).toBe("Rovara's test is being reviewed"); }
    w.setMode("cold");
    expect(await runTestReviewPass(w.ports()), "the very next pass takes it").toMatchObject({ looked: 1 });
    expect(w.calls).toEqual([{ format: TEST_REVIEW_FORMAT }]);
    for (const [result] of await rowWords(w)) expect(result).not.toBe("proven");
    w.advance(60_000);
    await runTestReviewPass(w.ports());
    expect(w.calls.map((call) => call.format)).toEqual([TEST_REVIEW_FORMAT, undefined]);
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
  });

  // Kills: the kind review asked by the publication, or lost by leaving it to the pass.
  it("the kind review is left to the pass too", async () => {
    const claims = [...PLAN.claims, { id: "3", text: "The route handler lives in src/app.ts", kind: "detail" as const }];
    const w = world({ host: true });
    (w.deps as unknown as { designReview: unknown }).designReview = { proofContext: async () => ({ ...proof, plan: { ...PLAN, claims } }) };
    await w.verified({ notYet: true });
    takes(w, true);
    await publish(w);
    expect(w.calls).toEqual([]);
    await runTestReviewPass(w.ports());
    expect(w.calls.map((call) => call.format)).toEqual([TEST_REVIEW_FORMAT, KIND_REVIEW_FORMAT]);
  });

  it("a model sent no format is asked by the publication as before; a model that cannot be read is left to the pass", async () => {
    const plain = world({ host: true });
    await plain.verified({ notYet: true });
    takes(plain, false);
    await publish(plain);
    expect(plain.calls).toHaveLength(1);
    expect(await dueRow(plain)).toBeUndefined();
    const unread = world({ host: true });
    await unread.verified({ notYet: true });
    takes(unread, new Error("down"));
    await publish(unread);
    expect(unread.calls).toEqual([]);
    expect(await dueRow(unread)).toBeDefined();
  });

  // The process dies in the middle of the pass's call: nothing is kept, the claim stays, and the ask that takes it over is plain.
  it("the process dies mid-call: the next pass past the claim's life asks plain and answers", async () => {
    const w = world({ host: true });
    await w.verified({ notYet: true });
    takes(w, true);
    await publish(w);
    const deps = w.deps as unknown as { tierReviewCall: unknown };
    const answering = deps.tierReviewCall;
    let reached: () => void = () => undefined;
    const inFlight = new Promise<void>((resolve) => { reached = resolve; });
    deps.tierReviewCall = () => { reached(); return new Promise<string>(() => undefined); };
    void runTestReviewPass(w.ports());
    await inFlight;
    deps.tierReviewCall = answering;
    w.advance(TEST_REVIEW_CLAIM_STALE_MS + 1);
    await runTestReviewPass(w.ports());
    expect(w.calls).toEqual([{ format: undefined }]);
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
  });

  // Kills: two tasks of one pass sharing a claim, a kept row or the plain rule.
  it("two tasks at once: both are asked with the format in one pass, in flight together; both cold, both asked again plain", async () => {
    const w = world({ host: true, tasks: 2 });
    await w.verified({ notYet: true });
    takes(w, true);
    await publish(w, 0);
    await publish(w, 1);
    expect(w.calls).toEqual([]);
    const deps = w.deps as unknown as { tierReviewCall: (input: unknown) => Promise<string> };
    const stub = deps.tierReviewCall;
    let arrived = 0;
    let release: () => void = () => undefined;
    const both = new Promise<void>((resolve) => { release = resolve; });
    deps.tierReviewCall = async (input) => { arrived += 1; if (arrived === 2) release(); await both; return stub(input); };
    w.setMode("cold");
    expect(await runTestReviewPass(w.ports())).toMatchObject({ looked: 2 });
    expect(w.calls).toEqual([{ format: TEST_REVIEW_FORMAT }, { format: TEST_REVIEW_FORMAT }]);
    deps.tierReviewCall = stub;
    w.advance(60_000);
    await runTestReviewPass(w.ports());
    expect(w.calls.slice(2)).toEqual([{ format: undefined }, { format: undefined }]);
    for (const n of [0, 1]) expect(await provenRows(w, n)).toEqual(IDS.map((id) => [id, "proven"]));
  });
});
