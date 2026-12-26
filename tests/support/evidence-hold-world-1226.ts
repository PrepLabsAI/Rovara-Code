// OP-EVIDENCE-HOLD 1226 (review of OP-VISIONTEXT): a failed read of the browser evidence must never read as "no evidence", and the pull request text must catch up with the picture check.
// Harness copied from vision-review-end-bv9p-rev.test.ts (the sweep's world for a page-checked requirement the picture check owes a read).
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { change, when, PROOF_RULES_VERSION, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { replyForEach } from "./test-review-replies.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { runTestReviews, testReviewsKey } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { descriptionInputsOf, publishedDiffKey, reviewOwedTestsOfTask, TEST_REVIEW_QUIET_MS, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "./service-host.js";

export const taskId = "4f0c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
export const now = "2026-12-16T20:08:00.000Z";
export const HEAD = "e".repeat(40);
/** The follow-up code (the second round's candidate), on the pull request's new head. */
export const FOLLOW_UP = createCandidateManifest([{ repositoryId: "fx-node", commitSha: HEAD, treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
export const SUITE = { id: "proposed-1", label: "The new route test passes", command: { cwd: "fx-node", executable: "npx", args: ["vitest", "run", "test/route.test.ts"], timeoutSeconds: 120 } };
export const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Route", why: [{ text: "Clients need the route.", author: "Owner" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: "GET /status answers 200" }, { id: "2", text: "GET /status names the service" }],
  checks: { proposed: [SUITE], proves: { "proposed-1": ["1", "2"] }, expectOnBase: { "proposed-1": "fail" } },
};
export const IDS = ["1", "2"];
/**
 * A third requirement a page check proves (PCV: the picture check asks only a row a picture can show and a read could change; a look row a person judges is never asked): its page check failed on the old code and passes on the
 * new, so it reads Proven and the picture check owes it a read.
 */
export const PAGE_PLAN: PlanDocument = { ...PLAN, claims: [...PLAN.claims, { id: "3", text: "The status page shows the service name" }], pageChecks: [{ id: "pc1", route: "/status", proves: ["3"], expect: [{ kind: "visible", by: { text: "service name" } }] }] } as never;
export const TEST_PATCH = ["@@ -0,0 +1,5 @@", "+import { app } from '../src/app';", "+test('status', async () => {", "+  const response = await app.inject('/status');", "+  expect(response.statusCode).toBe(200);", "+});"].join("\n");
export const patched = [{ path: "test/route.test.ts", status: "added", patch: TEST_PATCH }, { path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+app.get('/status', () => ({ service: 'fx' }))" }];
export const files = { files: [{ repository: "fx-node", path: "src/app.ts", added: 1, removed: 0 }, { repository: "fx-node", path: "test/route.test.ts", added: 5, removed: 0 }], complete: true };
export const testProof = {
  schemaVersion: 1, candidateDigest: FOLLOW_UP.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }],
} as never;
export const proof: ProofContext = { plan: PAGE_PLAN, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "failed" }, pageAssertions: [{ id: "pc1.1", before: "fail", after: "pass" }] };
export const pullRequest = { repositoryId: "fx-node", number: 49, url: "https://github.com/acme/fx-node/pull/49", headSha: HEAD, candidateDigest: FOLLOW_UP.digest, required: true, state: "OPEN" };
export function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: FOLLOW_UP.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: FOLLOW_UP,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: FOLLOW_UP.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
    pullRequests: [pullRequest],
  });
}
export const PICTURE = { page: "/status", before: "evidence:aa", after: "evidence:bb", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 }, bytes: { before: 1, after: 1 } };
export function jpeg(width: number, height: number): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
}

/** p1 is the OLD picture, p2 the NEW one: the new one looks as the look row asks. */
export const VISION_AGREES = JSON.stringify({ pictures: [{ id: "p1", verdict: "looks_wrong", reason: "wrong_colour", region: null }, { id: "p2", verdict: "looks_right", reason: "matches_requirement", region: null }] });

/** A sweep's world. `host`: the code host answers for the pull request at its head (else the project names no repository, so the host cannot be read). */
export function world(options: { host?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const reads: string[] = [];
  const bodies: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  let clock = Date.parse(now);
  const vision: { pictures: "shown" | "none" | "fault"; calls: number; answer: () => Promise<string> } = { pictures: "shown", calls: 0, answer: async () => VISION_AGREES };
  const reply = replyForEach({ checks: { pass: true, reason: "asserts the status" }, failsForRightReason: { pass: true, reason: "the route was missing" }, real: { pass: true, reason: "calls the app" }, members: [], conditions: [] });
  const registry = createAdapterRegistry();
  registry.register("code-host", "fake", {
    kind: "fake",
    getChangeRequest: async () => { reads.push("pull"); return { state: "open", headRevision: HEAD, body: "", sourceBranch: "rovara/x", targetBranch: "main", ref: { url: pullRequest.url } }; },
    changedFiles: async () => { reads.push("files"); return { files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })) }; },
    updateChangeRequest: async (_ref: unknown, update: { body: string }) => { bodies.push(update.body); },
  } as never);
  const definition = { repositories: [{ name: "fx-node", url: "https://github.com/acme/fx-node", host: { kind: "fake" } }] };
  const deps: Record<string, unknown> = {
    store, companyId: ORG, now: () => new Date(clock), log: (entry: Record<string, unknown>) => { logs.push(entry); },
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    codeHosts: registry, projects: { revision: async () => (options.host === true ? { definition } : undefined) },
    designReview: { proofContext: async () => proof },
    tierReviewCall: async ({ prompt, purpose }: { prompt: string; purpose: string }) => {
      if (purpose === "vision_review") { vision.calls += 1; return await vision.answer(); }
      prompts.push(prompt); return reply(prompt);
    },
    tierReviewMeter: async () => true,
    browserEvidence: { linesOf: async () => [], picturesOf: async () => { if (vision.pictures === "fault") throw new Error("read failed"); return vision.pictures === "none" ? [] : [PICTURE]; }, pictureBytesOf: async () => jpeg(1280, 720) },
  };
  const task = { taskId, workspaceId: "ws-1", project: "fx-node", startingRevision: 1, title: "Add a status route", workflow: workflowOf() };
  return { deps: deps as never, task: task as never, store, prompts, reads, bodies, logs, vision, advance: (ms: number) => { clock += ms; } };
}

/**
 * W9 as it happened: the follow-up head was verified (its files kept) and its own pass noted the reviews as owed but asked none (the pass was out of time), and no diff was kept for it. Returns the workspace key.
 */
export async function followUpCutOff(w: ReturnType<typeof world>) {
  const workspace = (await workspaceKeys(w.deps, "ws-1")).workspaceKey;
  await w.store.put({ item: { ...verifiedFilesKey(workspace, FOLLOW_UP.digest), entityType: "VERIFIED_FILES", candidateDigest: FOLLOW_UP.digest, complete: true, verifiedAt: now, files: files.files } });
  expect(await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof: { ...proof, plan: PLAN }, read: files, files: patched, endsAt: Date.parse(now) })).toBe("waiting");
  const row = await w.store.get(testReviewsKey(workspace, FOLLOW_UP.digest));
  expect(Object.keys(row!["owed"] as object).sort()).toEqual(IDS.map((id) => testReviewKeyForRequirement("proposed-1", id)).sort());
  expect(row!["reviews"]).toEqual({});
  expect(await w.store.get(publishedDiffKey(workspace, FOLLOW_UP.digest, "fx-node"))).toBeUndefined();
  return workspace;
}

export const LOOK = "3";
import { proofParts } from "../../packages/broker/src/core/proof/proof-section.js";

export const PENDING = "the picture check hasn't finished";
export const DISAGREES = async () => JSON.stringify({ pictures: [{ id: "p1", verdict: "looks_right", reason: "matches_requirement", region: null }, { id: "p2", verdict: "looks_wrong", reason: "wrong_colour", region: null }] });
/** A code host that remembers the body it was given (as GitHub does), and the task and the pull request record the description writer needs. */
export async function live(w: ReturnType<typeof world>) {
  let body = "";
  const refuse = { on: false };
  const registry = createAdapterRegistry();
  registry.register("code-host", "fake", {
    kind: "fake",
    getChangeRequest: async () => ({ state: "open", headRevision: HEAD, body, sourceBranch: "rovara/x", targetBranch: "main", ref: { url: pullRequest.url } }),
    changedFiles: async () => ({ files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })) }),
    updateChangeRequest: async (_r: unknown, u: { body: string }) => { if (refuse.on) throw new Error("the code host refuses"); body = u.body; w.bodies.push(u.body); },
  } as never);
  (w.deps as unknown as Record<string, unknown>)["codeHosts"] = registry;
  const workspace = (await workspaceKeys(w.deps, "ws-1")).workspaceKey;
  await w.store.put({ item: { ...pullRequestRecordKey(workspace, "fx-node", 49), entityType: "PULL_REQUEST", repositoryId: "fx-node", number: 49, body: "" } });
  await w.store.put({ item: { ...taskKey(taskId), entityType: "TASK", ...(w.task as Record<string, unknown>), companyId: String(ORG) } });
  /** The pull request as a text Rovara wrote earlier, so that the next text differs from it. */
  const reset = async (): Promise<void> => { body = ""; await w.store.update({ key: pullRequestRecordKey(workspace, "fx-node", 49), ops: [change.set("body", "")], condition: when.present() }); };
  return { workspace, refuse, reset, body: () => body, pending: async () => (await w.store.get(verifiedFilesKey(workspace, FOLLOW_UP.digest)))?.["descriptionPending"] ?? [] };
}
/** The passes a task goes through until its reviews end: the review pass and the publication's own verify. */
export async function drain(w: ReturnType<typeof world>) {
  for (let i = 0; i < 8; i += 1) { w.advance(TEST_REVIEW_QUIET_MS + 1); await reviewOwedTestsOfTask(w.deps, w.task, {}); await verifyPublishedChanges(w.deps, w.task); }
}
export const lookRow = (p: ProofContext | undefined, workflow: WorkflowSnapshot = workflowOf()) => proofParts(workflow, p, files)?.table.rows.find((row) => row.claimId === LOOK);
export const inputsOf = async (w: ReturnType<typeof world>, workflow: WorkflowSnapshot = workflowOf()) => (await descriptionInputsOf(w.deps, w.task, workflow, FOLLOW_UP.digest)).proof;

