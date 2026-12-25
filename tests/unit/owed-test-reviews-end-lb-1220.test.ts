// DEEP-CHECK-FU-1220 Issue 5 (beta 12-20, BV-17 stuck on "Checking the tests"): the test review joins BV9W's invariant. The kept TEST_REVIEWS row read "settled" (its 5 answers were all `malformed`, a final failure), but the
// proof still held 2 requirements on a test review under keys that were never asked nor noted owed (a page check proved them after the ask, which took them past the naming rule to the review). The test review was no owed-review
// kind, so the merge job never put the task on the reviews pass's due list, and W9's 2-hour end, which runs only from that list, never ran: Merge was refused until the Check went stale.
// Now, over every state of the test reviews:
//   - a row the table holds on a test review (`review_not_asked`, kind test) always has its task due (the merge job's note reads the held rows from the proof every surface reads);
//   - every hold ends: an answer, a final failure (`malformed` stays final: a paid answer is never paid for again), its attempts, or W9's own time, the end a final "couldn't check" (`gave_up`) with NO paid call;
//   - the BV-17 shape (5 final `malformed` answers, 2 held keys never asked nor noted, verified more than 2 hours ago) ends at its first look, with no call.
// The whole Code path runs: the merge job's verify with a due list (`verifyPublishedChanges`), the reviews pass (`reviewOwedTestsOfTask`) and the proof every surface reads (`descriptionInputsOf` -> the Proof table -> the record).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { mergeProofStandingOf, PROOF_RULES_VERSION, reviewPendingCount, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { replyForEach } from "../support/test-review-replies.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { keepReview, noteOwed, readKeptRow, requirementTextDigest, TEST_REVIEW_ATTEMPTS_MAX, TEST_REVIEW_GAVE_UP, testReviewsState } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { descriptionInputsOf, publishedDiffKey, reviewOwedTestsOfTask, TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_SWEEPS_MAX, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { TierReviewNoRetry } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { ORG } from "../support/service-host.js";

const now = "2026-12-20T21:12:11.000Z";
const HEAD = "e".repeat(40);
const CODE = createCandidateManifest([{ repositoryId: "fx-web", commitSha: HEAD, treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The status tests pass", command: { cwd: "fx-web", executable: "npm", args: ["test"], timeoutSeconds: 120 } };
/** BV-17's shape: 7 requirements carried by one test check. 5 were asked at the publication; 2 (`HELD`) came to the review only after it. */
const CLAIMS = [
  { id: "1", text: "GET /status answers 200" }, { id: "1.1", text: "GET /status names the service" }, { id: "1.2", text: "GET /status answers with JSON" },
  { id: "2", text: "GET /status answers 200 twice" }, { id: "2.1", text: "GET /status names the service once" }, { id: "2.2", text: "GET /status answers fast" }, { id: "3", text: "GET /status is tested" },
];
const IDS = CLAIMS.map((claim) => claim.id);
const HELD = ["1", "1.2"];
const ASKED = IDS.filter((id) => !HELD.includes(id));
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Status", why: [{ text: "Clients need the route.", author: "Owner" }], notChanging: [], risks: [], decisions: [],
  claims: CLAIMS, checks: { proposed: [SUITE], proves: { "proposed-1": IDS }, expectOnBase: { "proposed-1": "fail" } },
};
const TEST_PATCH = ["@@ -0,0 +1,6 @@", "+import { app } from '../src/app';", "+test('GET /status', async () => {", "+  const response = await app.inject('/status');", "+  expect(response.statusCode).toBe(200);", "+  expect(response.json().service).toBe('fx');", "+});"].join("\n");
const PATCHED = [{ path: "test/status.test.ts", status: "added", patch: TEST_PATCH, additions: 6, deletions: 0 }, { path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+app.get('/status', () => ({ service: 'fx' }))", additions: 1, deletions: 0 }];
const FILES = { files: [{ repository: "fx-web", path: "src/app.ts", added: 1, removed: 0 }, { repository: "fx-web", path: "test/status.test.ts", added: 6, removed: 0 }], complete: true };
const TEST_PROOF = {
  schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }],
} as never;
const PROOF: ProofContext = { plan: PLAN, planOnly: true, testProof: TEST_PROOF, checkBaseRuns: { "proposed-1": "failed" } };
const keyOf = (id: string): string => testReviewKeyForRequirement("proposed-1", id);
const textOf = (id: string): string => CLAIMS.find((claim) => claim.id === id)!.text;
const PASSING = { checks: { pass: true, reason: "asserts the status" }, failsForRightReason: { pass: true, reason: "the route was missing" }, real: { pass: true, reason: "calls the app" }, members: [], conditions: [] };

function workflowOf(taskId: string): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: CODE, checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
    pullRequests: [{ repositoryId: "fx-web", number: 1, url: "https://github.com/acme/fx-web/pull/1", headSha: HEAD, candidateDigest: CODE.digest, required: true, state: "OPEN" }],
  });
}

/** What the test reviewer answers: a passing answer for each requirement shown, an answer that does not read (paid, final), or an outage before any request (unpaid, asked again within its attempts). */
type Reply = "passes" | "malformed" | "host_down";

/** One task at a verified, open code, its reviews left to the reviews pass (Lane R), with the diff the publication kept. */
async function world(reply: Reply, options: { diff?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const taskId = randomUUID();
  const calls = { review: 0 };
  let clock = Date.parse(now);
  const answer = replyForEach(PASSING);
  const registry = createAdapterRegistry();
  // The pull request's text as the host keeps it, and every write to it (OP-TICK 1225: the end must leave the text in the words the proof has now).
  const text = { body: "", writes: [] as string[] };
  registry.register("code-host", "fake", {
    kind: "fake",
    getChangeRequest: async () => ({ state: "open", headRevision: HEAD, body: text.body, sourceBranch: "rovara/x", targetBranch: "main", ref: { url: "https://github.com/acme/fx-web/pull/1" } }),
    changedFiles: async () => ({ files: PATCHED }),
    updateChangeRequest: async (_ref: unknown, input: { body: string }) => { text.body = input.body; text.writes.push(input.body); },
  } as never);
  const definition = { repositories: [{ name: "fx-web", url: "https://github.com/acme/fx-web", host: { kind: "fake" } }] };
  const deps = {
    store, companyId: ORG, now: () => new Date(clock), log: () => undefined,
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    // No diff (`diff: false`): none kept, and the project names no repository, so the host cannot be read either.
    codeHosts: registry, projects: { revision: async () => (options.diff === false ? undefined : { definition }) },
    designReview: { proofContext: async () => PROOF },
    tierReviewCall: async ({ prompt }: { prompt: string }) => {
      calls.review += 1;
      // An outage the call layer does not retry: each attempt is one call.
      if (reply === "host_down") throw new TierReviewNoRetry();
      return reply === "malformed" ? "not json" : answer(prompt);
    },
    tierReviewMeter: async () => true,
  } as never;
  const task = { taskId, companyId: ORG, workspaceId: "ws-lb", project: "fx-web", startingRevision: 1, title: "Status route", workflow: workflowOf(taskId) };
  await store.put({ item: { ...workspaceKey(ORG, task.workspaceId), entityType: "WORKSPACE", companyId: ORG } });
  const workspace = (await workspaceKeys(deps, task.workspaceId)).workspaceKey;
  await store.put({ item: { ...verifiedFilesKey(workspace, CODE.digest), entityType: "VERIFIED_FILES", candidateDigest: CODE.digest, complete: true, verifiedAt: now, files: FILES.files, testReviewsByPass: true } });
  if (options.diff !== false) await store.put({ item: { ...publishedDiffKey(workspace, CODE.digest, "fx-web"), entityType: "PUBLISHED_DIFF", candidateDigest: CODE.digest, repositoryId: "fx-web", number: 1, headSha: HEAD, complete: true, files: PATCHED, facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } });

  /** What every surface reads now: the rows held (the record's pending flag, as Merge reads it) and each row's rule reason. */
  const surfaces = async () => {
    const proof = (await descriptionInputsOf(deps, task as never, task.workflow, CODE.digest)).proof;
    const table = proofParts(task.workflow, proof, FILES)!.table;
    const summary = buildProofSummary({ table, checkResults: [] });
    return { held: reviewPendingCount(summary), standing: mergeProofStandingOf(summary), reasons: Object.fromEntries(table.rows.map((row) => [row.claimId, row.ruleVerdict?.reason])) };
  };
  /** The merge job's verify: how many times it put the task on the reviews pass's due list. */
  const mergeJob = async (): Promise<number> => {
    let due = 0;
    await verifyPublishedChanges(deps, task as never, undefined, { reviewsOwed: async () => { due += 1; } });
    return due;
  };
  const pass = () => reviewOwedTestsOfTask(deps, task as never, {});
  return { deps, task, store, workspace, calls, surfaces, mergeJob, pass, text, advance: (ms: number) => { clock += ms; } };
}
type World = Awaited<ReturnType<typeof world>>;

/** A kept answer for these requirements, as an earlier ask kept it (with the words it was asked in). */
async function kept(w: World, ids: readonly string[], outcome: { ran: false; failure: string }, attempts = 1): Promise<void> {
  if (ids.length === 0) return;
  await keepReview(w.deps, w.workspace, CODE.digest, { answers: ids.map((id) => ({ key: keyOf(id), outcome, attempts, asked: requirementTextDigest(textOf(id)) })), testSources: [] });
}

/**
 * The states of the held requirements' test review, beside the 5 the publication asked and kept as `malformed` (final):
 *   - `unasked`: no answer kept and never noted owed (BV-17: the row reads "settled");
 *   - `noted`: noted owed by an asker that stopped before it kept the answer (beta 1214);
 *   - `ended`: as `unasked`, on a code whose test reviews W9 already ended (an older end that read only the picture and measure holds).
 */
type HeldState = "unasked" | "noted" | "ended";
async function seed(w: World, state: HeldState): Promise<void> {
  await kept(w, ASKED, { ran: false, failure: "malformed" });
  if (state === "noted") await noteOwed(w.deps, w.workspace, CODE.digest, [], HELD.map(keyOf));
  if (state === "ended") await w.store.update({ key: verifiedFilesKey(w.workspace, CODE.digest), ops: [{ op: "set", path: ["testReviewGaveUp"], value: true }] as never });
}

describe("Issue 5: a row held on a test review always has its task due, and every hold ends", () => {
  for (const reply of ["passes", "malformed", "host_down"] as const) {
    it(`test reviewer: ${reply}`, async () => {
      for (const state of ["unasked", "noted", "ended"] as const) for (const late of [false, true]) {
        const label = `held ${state} / ${late ? "past" : "within"} W9's time`;
        const w = await world(reply);
        await seed(w, state);
        if (late) w.advance(TEST_REVIEW_GIVE_UP_MS);
        const start = await w.surfaces();
        expect(HELD.map((id) => start.reasons[id]), `${label}: the held rows wait on a test review`).toEqual(HELD.map(() => "review_not_asked"));
        expect(ASKED.map((id) => start.reasons[id]), `${label}: the malformed answers are final ("couldn't check")`).toEqual(ASKED.map(() => "review_not_checked"));
        expect(start.held, label).toBe(HELD.length);
        let passes = 0;
        for (;;) {
          const held = (await w.surfaces()).held;
          const due = await w.mergeJob();
          if (held > 0) expect(due, `${label}: a held row puts the task on the due list`).toBe(1);
          // An outage leaves the review "couldn't check" (not held) and asked again within its attempts: still due, never held.
          if (due === 0) break;
          const look = await w.pass();
          if (held > 0) expect(look, `${label}: the pass never drops a task with a held row`).not.toBe("settled");
          passes += 1;
          // Bounded by the looks W9 counts, then one end with no call.
          expect(passes, `${label}: every hold ends`).toBeLessThanOrEqual(TEST_REVIEW_SWEEPS_MAX + 1);
        }
        const end = await w.surfaces();
        expect(end.held, label).toBe(0);
        expect(end.standing.reviewPending ?? 0, `${label}: Merge is no longer refused as pending`).toBe(0);
        // An honest end, never "Checking" for good: a passing answer, a final malformed answer, or a final "couldn't check" given up with no call.
        const row = await readKeptRow(w.deps, w.workspace, CODE.digest);
        const outcomes = HELD.map((id) => row!.rules.reviews[keyOf(id)]);
        const askable = !late && state !== "ended";
        if (!askable) expect(outcomes, `${label}: past its time, ended with no call`).toEqual(HELD.map(() => ({ ran: false, failure: TEST_REVIEW_GAVE_UP })));
        else if (reply === "passes") expect(outcomes.every((outcome) => outcome?.ran === true), label).toBe(true);
        else if (reply === "malformed") expect(outcomes, label).toEqual(HELD.map(() => ({ ran: false, failure: "malformed" })));
        else expect(outcomes.every((outcome) => outcome?.ran === false), label).toBe(true);
        // The reviewer is paid at most its attempts for the held rows (one review asks them together); the end itself makes no call.
        expect(w.calls.review, label).toBeLessThanOrEqual(askable ? TEST_REVIEW_ATTEMPTS_MAX : 0);
        // Nothing held, nothing due for it; the 5 final answers are never asked again.
        expect(await w.mergeJob(), `${label}: nothing held, nothing due`).toBe(0);
        for (const id of ASKED) expect(row!.rules.reviews[keyOf(id)], label).toEqual({ ran: false, failure: "malformed" });
        expect(await testReviewsState(w.deps, w.workspace, CODE.digest), label).toBe("settled");
      }
    }, 120_000);
  }

  it("the BV-17 shape (5 final malformed answers, 2 held keys never asked nor noted, verified over 2 hours ago) ends at its first look, with no call", async () => {
    const w = await world("passes");
    await seed(w, "unasked");
    // Beta: verified 21:12:11Z, still "Checking the tests" at 22:02Z and after; the deploy lands later still.
    w.advance(TEST_REVIEW_GIVE_UP_MS + 30 * 60_000);
    expect(await testReviewsState(w.deps, w.workspace, CODE.digest)).toBe("settled");
    expect((await w.surfaces()).standing.reviewPending).toBe(HELD.length);
    expect(await w.mergeJob()).toBe(1);
    expect(await w.pass()).toBe("ended");
    expect(w.calls.review).toBe(0);
    const end = await w.surfaces();
    expect(end.held).toBe(0);
    expect(HELD.map((id) => end.reasons[id])).toEqual(HELD.map(() => "review_not_checked"));
    expect((await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))?.["testReviewGaveUp"]).toBe(true);
    expect(await w.mergeJob()).toBe(0);
  });

  // The end of a kept row reads the test text the row keeps, so it needs no diff: a code W9 already ended, with no diff kept and the host not readable, still ends its held rows.
  it("a code W9 already ended, with no diff to read: the rows it still holds on a test review end at the next look, with no call", async () => {
    const w = await world("passes", { diff: false });
    await seed(w, "ended");
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    expect((await w.surfaces()).held).toBe(HELD.length);
    expect(await w.mergeJob()).toBe(1);
    expect(await w.pass()).toBe("ended");
    expect(w.calls.review).toBe(0);
    expect((await w.surfaces()).held).toBe(0);
    expect(await w.mergeJob()).toBe(0);
  });

  // REVIEW-LB-2318 (the PR's residual risk): an end whose asker's "couldn't check" does not reach the keys the table reads (on beta: an asker and a table that disagree on a held row's check keys) left the task due for good, each look
  // a proof read with no call and "Checking" on the card. The end now also keeps `gave_up` under the checks the plan links each held row to, so the hold ends at that end, with no call.
  it("an end whose asker's answers never reach the keys the table holds still ends the hold, with no call, and the task leaves the list", async () => {
    const w = await world("passes");
    await seed(w, "unasked");
    w.advance(TEST_REVIEW_GIVE_UP_MS + 60_000);
    // The asker's end (its first write of `gave_up` answers) is lost to the table: its answer ops are dropped, the rest of the write lands.
    const store = w.store as unknown as { update: (input: { key: { sk: string }; ops: Array<{ path?: unknown; value?: unknown }> }) => Promise<unknown>; transact: (items: Array<{ kind: string; key: { sk: string }; ops?: Array<{ path?: unknown; value?: unknown }> }>) => Promise<unknown> };
    const real = store.update.bind(store);
    const realTransact = store.transact.bind(store);
    let blind = true;
    const isEnd = (key: { sk: string }, ops: Array<{ path?: unknown; value?: unknown }>) => {
      const answers = ops.filter((op) => Array.isArray(op.path) && op.path[0] === "reviews");
      return blind && key.sk.startsWith("TEST_REVIEWS#") && answers.length > 0 && answers.every((op) => (op.value as { failure?: string }).failure === TEST_REVIEW_GAVE_UP);
    };
    const blinded = (ops: Array<{ path?: unknown; value?: unknown }>) => ops.filter((op) => !(Array.isArray(op.path) && ["reviews", "attempts", "askedTexts"].includes(op.path[0] as string)));
    store.update = async (input) => {
      if (isEnd(input.key, input.ops)) { blind = false; return real({ ...input, ops: blinded(input.ops) }); }
      return real(input);
    };
    // OP-REASK (M1): the asker's final write is one transaction (the answers, and a check that the claim is still its own): the same loss is applied to its answers there.
    store.transact = async (items) => {
      const at = items.findIndex((item) => item.kind === "update" && isEnd(item.key, item.ops ?? []));
      if (at < 0) return realTransact(items);
      blind = false;
      return realTransact(items.map((item, index) => (index === at ? { ...item, ops: blinded(item.ops ?? []) } : item)));
    };
    expect(await w.mergeJob()).toBe(1);
    expect(await w.pass()).toBe("ended");
    expect(blind, "the asker's end was the write lost").toBe(false);
    expect(w.calls.review).toBe(0);
    const end = await w.surfaces();
    expect(end.held).toBe(0);
    expect(HELD.map((id) => end.reasons[id])).toEqual(HELD.map(() => "review_not_checked"));
    const row = await readKeptRow(w.deps, w.workspace, CODE.digest);
    expect(HELD.map((id) => row!.rules.reviews[keyOf(id)])).toEqual(HELD.map(() => ({ ran: false, failure: TEST_REVIEW_GAVE_UP })));
    // The 5 final answers are kept as they were.
    for (const id of ASKED) expect(row!.rules.reviews[keyOf(id)]).toEqual({ ran: false, failure: "malformed" });
    expect((await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))?.["testReviewGaveUp"]).toBe(true);
    expect(await w.mergeJob()).toBe(0);
  });

  // OP-TICK 1225 (the leftover of the failed-read fix): the end of a review the table holds under keys its asker did not write (`endTableHeldTests`) changed what every surface reads but not the pull request's text, which the asker's own
  // rewrite had already written (while the rows were held) or never wrote (a read failed): the text then said "being reviewed" for good. The end now marks the text for the existing bounded retry, which writes it.
  it("an end the table makes after the asker's rewrite leaves the pull request's text in the proof's words (not 'being reviewed' for good)", async () => {
    const w = await world("passes");
    await seed(w, "unasked");
    await w.store.put({ item: { pk: w.workspace.pk, sk: "PULL_REQUEST#fx-web#0000000001", entityType: "PULL_REQUEST", body: "", repositoryId: "fx-web", number: 1 } });
    w.advance(TEST_REVIEW_GIVE_UP_MS + 60_000);
    const store = w.store as unknown as { update: (input: { key: { sk: string }; ops: Array<{ path?: unknown; value?: unknown }> }) => Promise<unknown> };
    const real = store.update.bind(store);
    let blind = true;
    store.update = async (input) => {
      const answers = input.ops.filter((op) => Array.isArray(op.path) && op.path[0] === "reviews");
      if (blind && input.key.sk.startsWith("TEST_REVIEWS#") && answers.length > 0 && answers.every((op) => (op.value as { failure?: string }).failure === TEST_REVIEW_GAVE_UP)) {
        blind = false;
        return real({ ...input, ops: input.ops.filter((op) => !(Array.isArray(op.path) && ["reviews", "attempts", "askedTexts"].includes(op.path[0] as string))) });
      }
      return real(input);
    };
    expect(await w.mergeJob()).toBe(1);
    expect(await w.pass()).toBe("ended");
    expect(blind, "the asker's end was the write lost").toBe(false);
    expect((await w.surfaces()).held).toBe(0);
    // The text the asker's own rewrite wrote (the rows were still held) is what the host holds now, or the end left the description for the retry: one more minute of the merge job's retry writes it, and it never says a review is owed.
    const writtenBeforeRetry = w.text.writes.length;
    for (let tick = 0; tick < 3; tick += 1) { await w.mergeJob(); w.advance(60_000); }
    expect(w.text.writes.length, "the text was written").toBeGreaterThan(0);
    void writtenBeforeRetry;
    expect(w.text.body).not.toMatch(/being reviewed/iu);
    expect(w.text.body).toContain("could not be reviewed");
    const row = await w.store.get(verifiedFilesKey(w.workspace, CODE.digest));
    expect(row?.["descriptionPending"] ?? []).toEqual([]);
  });

  // OP-TICK 1225: the rewrite an end asks for is the ordinary bounded one: at most one more text for the same end, never again on later passes, and a text a person edited in between is theirs.
  for (const edited of [false, true]) {
    it(`the rewrite after an end the table makes: ${edited ? "a text a person edited meanwhile is left alone" : "one more text, and no more on later passes"}`, async () => {
      const w = await world("passes");
      await seed(w, "unasked");
      await w.store.put({ item: { pk: w.workspace.pk, sk: "PULL_REQUEST#fx-web#0000000001", entityType: "PULL_REQUEST", body: "", repositoryId: "fx-web", number: 1 } });
      w.advance(TEST_REVIEW_GIVE_UP_MS + 60_000);
      const store = w.store as unknown as { update: (input: { key: { sk: string }; ops: Array<{ path?: unknown; value?: unknown }> }) => Promise<unknown> };
      const real = store.update.bind(store);
      let blind = true;
      store.update = async (input) => {
        // The asker's own end is the write that is lost, so the table's end is the one that settles the rows.
        const answers = input.ops.filter((op) => Array.isArray(op.path) && op.path[0] === "reviews");
        if (!blind || !input.key.sk.startsWith("TEST_REVIEWS#") || answers.length === 0 || !answers.every((op) => (op.value as { failure?: string }).failure === TEST_REVIEW_GAVE_UP)) return real(input);
        blind = false;
        return real({ ...input, ops: input.ops.filter((op) => !(Array.isArray(op.path) && ["reviews", "attempts", "askedTexts"].includes(op.path[0] as string))) });
      };
      await w.mergeJob();
      expect(await w.pass()).toBe("ended");
      expect(w.text.writes.length, "the asker's own rewrite, made while the rows were still held").toBe(1);
      expect(w.text.body).toMatch(/being reviewed/iu);
      if (edited) w.text.body = "A person wrote this.";
      for (let tick = 0; tick < 8; tick += 1) { await w.mergeJob(); w.advance(60_000); await w.pass(); }
      expect(w.text.writes.length).toBe(edited ? 1 : 2);
      if (edited) expect(w.text.body).toBe("A person wrote this."); else expect(w.text.body).not.toMatch(/being reviewed/iu);
      expect(w.calls.review).toBe(0);
    });
  }
});
