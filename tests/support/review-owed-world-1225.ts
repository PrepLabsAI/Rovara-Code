// OP-HOLD 1225: one world for the tests of the hold on a review still owed. The whole Code path runs, as on beta: the merge job's verify (`verifyPublishedChanges`, which only puts the task on the reviews pass's due list), the reviews
// pass (`reviewOwedTestsOfTask`: the same asker, claims, attempts, the 2 hour end) and the proof every surface reads (`descriptionInputsOf` -> the table -> the record -> the merge standing, the Merge ask, the channels' line, the pull
// request's text, the "Rovara" Check's verdict and what the store would keep as final). A scripted reviewer stands where the model is: no paid call is ever made.
import { randomUUID } from "node:crypto";
import { change, when, mergeAskOf, mergeProofRefusal, mergeProofStandingOf, PROOF_RULES_VERSION, proofLineForChannels, reviewPendingCount, testReviewKeyForRequirement, type PageCheck, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { descriptionContextOf, descriptionInputsOf, publishedDiffKey, reviewOwedTestsOfTask, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { keepReview, requirementTextDigest, testReviewsKey, testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { computeMergeStanding } from "../../packages/broker/src/core/merge/merge-standing.js";
import { finalProofOf } from "../../packages/broker/src/core/merge/proof-store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workflowPullRequestBody, workflowPullRequestCheckVerdict } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { kindReviewKeyFor } from "../../packages/broker/src/core/proof/row-kind.js";
import { ORG } from "./service-host.js";

export const NOW = "2026-12-20T21:12:11.000Z";
export const HEAD = "e".repeat(40);
export const CODE = createCandidateManifest([{ repositoryId: "fx-web", commitSha: HEAD, treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
export const CHECK_1 = { id: "proposed-1", label: "The status tests pass", command: { cwd: "fx-web", executable: "npm", args: ["test"], timeoutSeconds: 120 } };
export const CHECK_2 = { id: "proposed-2", label: "The status integration tests pass", command: { cwd: "fx-web", executable: "npm", args: ["run", "test:integration"], timeoutSeconds: 120 } };
const PAGE_CHECK: PageCheck = { id: "pc1", proves: ["1.1"], route: "/", expect: [{ kind: "text", by: { text: "status" }, equals: "ok" }] };

/** What a world is made of: how many test checks reach the requirements, the plan's tree, how the detail is tagged, and whether a page check proves 1.1. */
export interface Shape { checks: 1 | 2; tree: "flat" | "nested"; tag: "detail" | "placement" | "behaviour" | "file-text"; page: boolean; /** False: no test check reaches the detail (1.2). */ detailTested?: boolean }
export const FLAT: Shape = { checks: 1, tree: "flat", tag: "detail", page: false };

const DETAIL_TEXT: Record<Shape["tag"], string> = {
  detail: "statusHandler is defined in src/app.ts and exported next to app.", placement: "The tests are in test/status.test.ts", behaviour: "GET /status answers with the build number", "file-text": "The README names the status route",
};
export const textsOf = (shape: Shape): Record<string, string> => ({
  "1": "GET /status answers 200 with the service name", "1.1": "GET /status names the service", ...(shape.tree === "nested" ? { "1.1.1": "GET /status names the service in the body" } : {}), "1.2": DETAIL_TEXT[shape.tag],
});
export function planOf(shape: Shape): PlanDocument {
  const t = textsOf(shape);
  const claims: PlanDocument["claims"] = [{ id: "1", text: t["1"]!, kind: "behaviour", children: [
    shape.tree === "nested" ? { id: "1.1", text: t["1.1"]!, kind: "behaviour", children: [{ id: "1.1.1", text: t["1.1.1"]!, kind: "behaviour" }] } : { id: "1.1", text: t["1.1"]!, kind: "behaviour" },
    { id: "1.2", text: t["1.2"]!, kind: shape.tag }] }];
  const ids = Object.keys(t);
  // A detail no test reaches: no check is named for the parent either (a check named for a requirement covers the parts under it).
  const tested = shape.detailTested === false ? ids.filter((id) => id !== "1.2" && id !== "1") : ids;
  const checks = shape.checks === 2 ? [CHECK_1, CHECK_2] : [CHECK_1];
  return {
    schemaVersion: 1, title: "Status", why: [{ text: "Clients need the route.", author: "Owner" }], notChanging: [], risks: [], decisions: [], claims,
    // The second check, when there is one, is about the detail alone (a second test on one requirement): the shape of holes 1 and 2.
    checks: { proposed: checks, proves: Object.fromEntries(checks.map((check) => [check.id, check.id === "proposed-2" ? ["1.2"] : tested])), expectOnBase: Object.fromEntries(checks.map((check) => [check.id, "fail" as const])) },
    ...(shape.page ? { pageChecks: [PAGE_CHECK] } : {}),
  };
}
export const keyOf = (id: string, check = "proposed-1"): string => testReviewKeyForRequirement(check, id);
export { kindReviewKeyFor };

const TEST_PATCH = ["@@ -0,0 +1,6 @@", "+import { app } from '../src/app';", "+test('GET /status', async () => {", "+  const response = await app.inject('/status');", "+  expect(response.statusCode).toBe(200);", "+  expect(response.json().service).toBe('fx');", "+});"].join("\n");
export const PATCHED = [{ path: "test/status.test.ts", status: "added", patch: TEST_PATCH, additions: 6, deletions: 0 }, { path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+app.get('/status', () => ({ service: 'fx' }))", additions: 1, deletions: 0 }];
export const FILES = { files: [{ repository: "fx-web", path: "src/app.ts", added: 1, removed: 0 }, { repository: "fx-web", path: "test/status.test.ts", added: 6, removed: 0, status: "added", created: true } as never], complete: true };
const testProofOf = (checks: number, code: typeof CODE): never => ({
  schemaVersion: 1, candidateDigest: code.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: Array.from({ length: checks }, (_unused, index) => ({ checkId: `readiness:${String(index)}`, label: [CHECK_1, CHECK_2][index]!.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" })),
}) as never;

export const PASSING = { checks: { pass: true, reason: "asserts the status" }, failsForRightReason: { pass: true, reason: "the route was missing" }, real: { pass: true, reason: "calls the app" }, members: [], conditions: [] };
export const P = (kind: string, ok = true) => ({ ...PASSING, checks: { pass: ok, reason: "r" }, kind });
export const kindsOf = (ids: string[], tag: string): string => JSON.stringify({ answers: ids.map((id) => ({ id, kind: tag })) });
/** What the reviewer says: a test review (`kind` false) or the kind review (`kind` true), for these ids, the n-th call of its sort. A throw is an outage, a cut answer, a refusal. */
export type Reply = (ids: string[], n: number, kind: boolean) => string;
export const answersFine: Reply = (ids, _n, kind) => (kind ? kindsOf(ids, "detail") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }));

function workflowOf(taskId: string, shape: Shape, code: typeof CODE, options: { state?: "WAITING" | "BLOCKED" | "READY"; stage?: "WAIT_FOR_MERGE" | "REVIEW" | "MERGED" | "PULL_REQUEST"; prState?: "OPEN" | "MERGED" | "CLOSED" }): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: code.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: NOW });
  const proposed = shape.checks === 2 ? [CHECK_1, CHECK_2] : [CHECK_1];
  const parsed = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }),
    stage: options.stage === "MERGED" ? "WAIT_FOR_MERGE" : options.stage ?? "WAIT_FOR_MERGE", state: options.state ?? "WAITING", candidate: code, checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed },
    verification: { candidateDigest: code.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: NOW, results: proposed.map((check) => ({ checkId: check.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: NOW } },
    pullRequests: [{ repositoryId: "fx-web", number: 1, url: "https://github.com/acme/fx-web/pull/1", headSha: HEAD, candidateDigest: code.digest, required: true, state: options.prState ?? "OPEN" }],
  });
  // A merged task: the stage is set after the schema (which wants the merge observed in full): what the readers look at is the stage and the pull request's state.
  return options.stage === "MERGED" ? { ...parsed, stage: "MERGED" } : parsed;
}

export interface WorldOptions { shape?: Shape; /** OP-ALLREPOS 1226: the candidate the task holds (default: one repository). */ candidate?: typeof CODE; diff?: boolean; noMeter?: boolean; meter?: () => Promise<boolean>; closed?: boolean; state?: "WAITING" | "BLOCKED" | "READY"; stage?: "WAIT_FOR_MERGE" | "REVIEW" | "MERGED" | "PULL_REQUEST"; prState?: "OPEN" | "MERGED" | "CLOSED"; page?: "none" | "pass" | "fail"; verifiedAt?: string | null; noVerifiedRow?: boolean; /** Runs while a reviewer call is out (the clock may be moved in it): a surface read in the middle of an ask. */ duringCall?: () => Promise<void> }

export async function world(reply: Reply, options: WorldOptions = {}) {
  const shape = options.shape ?? FLAT;
  const code = options.candidate ?? CODE;
  const store = new MemoryDocumentStore();
  const taskId = randomUUID();
  const calls = { review: 0, kind: 0 };
  /** What reached the code host (a pull request read or rewritten) and what was written to the store: an ended task must cause neither. */
  const host = { calls: 0, broken: false };
  let clock = Date.parse(NOW);
  let page = options.page ?? (shape.page ? "pass" : "none");
  const registry = createAdapterRegistry();
  registry.register("code-host", "fake", {
    kind: "fake",
    getChangeRequest: async () => (host.calls += 1, host.broken ? (() => { throw new Error("host down"); })() : { state: "open", headRevision: HEAD, body: "", sourceBranch: "rovara/x", targetBranch: "main", ref: { url: "https://github.com/acme/fx-web/pull/1" } }),
    changedFiles: async () => { host.calls += 1; if (host.broken) throw new Error("host down"); return { files: PATCHED }; },
    updateChangeRequest: async () => { host.calls += 1; },
  } as never);
  const definition = { repositories: [{ name: "fx-web", url: "https://github.com/acme/fx-web", host: { kind: "fake" } }] };
  const plan = planOf(shape);
  const proofFor = (): ProofContext => ({
    plan, planOnly: true, testProof: testProofOf(shape.checks, code), checkBaseRuns: { "proposed-1": "failed", "proposed-2": "failed" },
    ...(shape.page && page !== "none" ? { pageAssertions: [{ id: "pc1.1", before: "fail" as const, after: page === "pass" ? "pass" as const : "fail" as const }] } : {}),
  });
  const callOf = async ({ prompt }: { prompt: string }) => {
    const kind = prompt.includes("addedText");
    const ids = [...new Set([...prompt.matchAll(/"id":"([0-9.]+)"/g)].map((m) => m[1]!))];
    if (kind) calls.kind += 1; else calls.review += 1;
    if (options.duringCall !== undefined) await options.duringCall();
    return reply(ids, kind ? calls.kind : calls.review, kind);
  };
  const deps = {
    store, companyId: ORG, now: () => new Date(clock), log: () => undefined,
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    codeHosts: registry, projects: { revision: async () => (options.diff === false ? undefined : { definition }) },
    designReview: { proofContext: async () => proofFor() },
    tierReviewCall: callOf,
    ...(options.noMeter === true ? {} : { tierReviewMeter: options.meter ?? (async () => true) }),
  } as never;
  const workflow = workflowOf(taskId, shape, code, options);
  const task = { taskId, companyId: ORG, workspaceId: "ws-lb", project: "fx-web", startingRevision: 1, title: "Status route", workflow, ...(options.closed === true ? { closedAt: NOW } : {}) };
  await store.put({ item: { ...workspaceKey(ORG, task.workspaceId), entityType: "WORKSPACE", companyId: ORG } });
  const workspace = (await workspaceKeys(deps, task.workspaceId)).workspaceKey;
  if (options.noVerifiedRow !== true) await store.put({ item: { ...verifiedFilesKey(workspace, code.digest), entityType: "VERIFIED_FILES", candidateDigest: code.digest, complete: true, ...(options.verifiedAt === null ? {} : { verifiedAt: options.verifiedAt ?? NOW }), files: FILES.files, testReviewsByPass: true } });
  if (options.diff !== false) await store.put({ item: { ...publishedDiffKey(workspace, code.digest, "fx-web"), entityType: "PUBLISHED_DIFF", candidateDigest: code.digest, repositoryId: "fx-web", number: 1, headSha: HEAD, complete: true, files: PATCHED, facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } });
  const checkResults = (shape.checks === 2 ? [CHECK_1, CHECK_2] : [CHECK_1]).map((check) => ({ checkId: check.id, label: check.label, status: "PASS" as const }));

  /** What every surface reads now. */
  const surfaces = async () => {
    const inputs = await descriptionInputsOf(deps, task as never, workflow, code.digest);
    const parts = proofParts(workflow, inputs.proof, FILES)!;
    const table = parts.table;
    const summary = buildProofSummary({ table, checkResults });
    const st = computeMergeStanding({ taskWaits: true, pullRequestsReady: true, growthOwed: false, proof: { kind: "summary", summary }, noCi: false, judged: true, ci: "passing", ciMode: "their_ci_watch", fullSuite: "not_needed" } as never);
    const body = workflowPullRequestBody(task, workflow, inputs.plan?.text, undefined, descriptionContextOf(inputs, { changedFiles: FILES, mergeOrderLines: [], lessonsUsed: undefined }));
    const verdict = workflowPullRequestCheckVerdict(task, workflow, inputs.plan?.text, descriptionContextOf(inputs, { changedFiles: FILES, mergeOrderLines: [], lessonsUsed: undefined }));
    const result = (id: string) => table.rows.find((row) => row.claimId === id)?.result;
    return {
      ready: st?.ready, ask: mergeAskOf(summary), refusal: mergeProofRefusal(mergeProofStandingOf(summary), {}), held: reviewPendingCount(summary), standing: mergeProofStandingOf(summary),
      /** The result of each requirement, as the table says it. */
      results: Object.fromEntries(table.rows.map((row) => [row.claimId, row.result])) as Record<string, string | undefined>,
      reasons: Object.fromEntries(table.rows.map((row) => [row.claimId, row.ruleVerdict?.reason])) as Record<string, string | undefined>,
      parent: result("1"), row12: result("1.2"), row11: result("1.1"),
      /** The proof line the channels carry (Slack, Linear), the pull request's text, the "Rovara" Check's verdict, and whether the store would keep this proof as final (`finalProofOf`). */
      line: proofLineForChannels(summary), body, verdict, final: finalProofOf(summary, { taskWaits: true }),
      /** The proof table's rows and the proof every surface reads, for a test that wants more. */
      table, summary, proof: inputs.proof,
    };
  };
  /** The merge job's verify: how many times it put the task on the reviews pass's due list. */
  const mergeJob = async (): Promise<number> => {
    let due = 0;
    await verifyPublishedChanges(deps, task as never, undefined, { reviewsOwed: async () => { due += 1; } });
    return due;
  };
  const pass = () => reviewOwedTestsOfTask(deps, task as never, {});
  /** One minute of the system: the merge job, a minute, the reviews pass. */
  const minute = async () => { await mergeJob(); clock += 60_000; return await pass(); };
  /** The task ends (merged, its pull request merged, or closed), as it would while a review is owed. */
  const ended = (how: "merged" | "closed" | "pull-request-closed") => {
    const edit = workflow as unknown as { stage: string; pullRequests: Array<{ state: string }> };
    if (how === "closed") (task as { closedAt?: string }).closedAt = new Date(clock).toISOString();
    else { for (const entry of edit.pullRequests) entry.state = how === "merged" ? "MERGED" : "CLOSED"; if (how === "merged") edit.stage = "MERGED"; }
  };
  /** How many writes the store took while `run` ran. */
  const writesDuring = async (run: () => Promise<unknown>): Promise<number> => {
    const target = store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    let writes = 0; const saved: Array<[string, (...args: unknown[]) => Promise<unknown>]> = [];
    for (const name of ["put", "update", "delete", "transact"]) { const original = target[name]!; saved.push([name, original]); target[name] = function (this: unknown, ...args: unknown[]) { writes += 1; return original.apply(store, args); }; }
    try { await run(); } finally { for (const [name, original] of saved) target[name] = original; }
    return writes;
  };
  /** A kept answer put into the row as an earlier pass would have left it. */
  const keep = async (key: string, id: string, outcome: Parameters<typeof keepReview>[3]["answers"][number]["outcome"], attempts = 1) => keepReview(deps, workspace, code.digest, { answers: [{ key, outcome, attempts, asked: requirementTextDigest(textsOf(shape)[id]!) }], testSources: testSourcesOf(PATCHED) });
  /** A kept answer taken out of the row, as if it was never asked. */
  const forget = async (key: string) => { await store.update({ key: testReviewsKey(workspace, code.digest), ops: [change.remove(["reviews", key]), change.remove(["attempts", key]), change.remove(["askedTexts", key]), change.remove(["owed", key])], condition: when.present() }); };
  return { deps, task, store, workspace, calls, surfaces, mergeJob, pass, minute, keep, forget, plan, callOf, host, ended, writesDuring, shape, advance: (ms: number) => { clock += ms; }, now: () => clock, setPage: (value: "none" | "pass" | "fail") => { page = value; } };
}
export type World = Awaited<ReturnType<typeof world>>;
export type Surfaces = Awaited<ReturnType<World["surfaces"]>>;
