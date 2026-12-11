// Beta 2026-12-08 (PR 10): a documents-only change said "its checks only read files" and "not tested", because the tier of the diff was never recorded: the merge-tracking sweep's request allowance ran out after one
// `/files` read, and nothing else read it. The publication itself now keeps what the host says the pull request changes, bound to the head it recorded (`recordPublishedDiff`), and the sweep judges from that
// without reading the host again. A change with no such record and no host read stays strict (the forecast alone is never a tier).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { builtinFileCheckCommand, change, createCandidateManifest, type WorkflowSnapshot } from "@agentx/contracts";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { WorkflowSnapshotSchema, createWorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { startPublication, openPullRequest, recordPublished } from "../../packages/broker/src/core/build-step/publish.js";
import { PUBLISHED_DIFF_MAX_CHARS, publishedDiffKey, recordPublishedDiff, verifiedChangedFiles, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { isContentOnlyChange } from "../../packages/broker/src/core/proof/content-only.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { host, ORG } from "../support/service-host.js";
import { failedOnBase } from "../support/recorded-base-runs.js";

const at = "2026-12-08T19:22:00.000Z";
/** What the sweep's `beforeRequest` does once its allowance is gone. */
const exhausted = (): never => { throw Object.assign(new Error("the sweep used its request allowance"), { name: "GithubBudgetExhaustedError" }); };
/** An allowance of `count` requests: with a kept diff, one request a pull request (is its head still the recorded one?) is all the tier needs. */
const allowance = (count: number) => { let left = count; return () => { if (left <= 0) exhausted(); left -= 1; }; };

/** A task ready to publish whose change is `files` (documents only, by default), on a project of one repository. */
async function world(files: Record<string, string> = { "README.md": "# App\n\nRunning checks: run the tests.\n" }) {
  const w = await host();
  const task = (await readTask(w.h.deps, w.state.facts.taskId))!;
  const model = w.world.prs[0]!.model;
  const base = model.headOf("main");
  const commit = model.commit("candidate", files);
  const candidate = createCandidateManifest([{ repositoryId: "app", commitSha: commit, treeSha: model.revision(commit).tree, baseCommitSha: base }]);
  const planBytes = Buffer.from("# Approved plan\n");
  const planSha = createHash("sha256").update(planBytes).digest("hex");
  const artifact: WorkflowSnapshot["artifacts"][number] = { id: "plan", type: "plan", version: 1, objectKey: "plan.md", sha256: planSha, producer: "op-plan", createdAt: at };
  const workflow: WorkflowSnapshot = { ...task.workflow!, stage: "PULL_REQUEST", state: "READY", candidate, artifacts: [artifact],
    decisions: [{ requestId: "11111111-1111-4111-8111-111111111111", workflowRevision: 2, decision: "APPROVE", actorId: task.developerId, actorRole: "TASK_OWNER", reason: "Approved", artifactDigest: planSha, at }],
    verification: { ...task.workflow!.verification!, candidateDigest: candidate.digest }, reviews: task.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: candidate.digest })),
    reviewBase: [{ repositoryId: "app", baseCommitSha: base }], pullRequests: [],
    // The forecast the plan made before any code existed: documents only, an ESTIMATE (never a tier by itself).
    flow: { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "estimate", reasons: [], at } },
  };
  const readyTask = { ...task, title: "Document running checks", ownerKey: "owner", preparedBase: [{ repositoryId: "app", baseCommitSha: base }], workflow };
  await w.h.store.put({ item: toDocument(readyTask) });
  const workspace: WorkspaceRecord = { ...workspaceKey(ORG, task.workspaceId), sk: "META", entityType: "WORKSPACE", companyId: ORG, orgId: ORG, id: task.workspaceId, ownerKey: "owner", projectName: "web", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1, workspaceProject: "web" } as never;
  await w.h.store.put({ item: toDocument(workspace) });
  await w.h.store.put({ item: { pk: workspace.pk, sk: "DEVELOPER_TASK", taskId: task.taskId } });
  w.h.deps.codeHosts = w.registry;
  w.h.deps.artifacts = { get: async () => planBytes };
  const current = async () => (await readTask(w.h.deps, task.taskId))!;
  /** The worker pushed `commit` and the broker records the publication, as it does after the worker's result. */
  const publish = async () => {
    const started = await startPublication(w.h.deps, { taskId: task.taskId, workflowRevision: (await current()).workflow!.revision });
    expect(started).toBe("STARTED");
    const operation = (await workspaceOperations(w.h.deps, task.workspaceId)).find((entry) => entry.kind === "publish")!;
    model.branches.set(operation.publication!.headBranch, commit);
    const opened = await openPullRequest(w.h.deps, operation, { repository: "app", repositoryUrl: "https://github.com/acme/app", headBranch: operation.publication!.headBranch, baseBranch: "main", title: operation.publication!.title, body: operation.publication!.body, commit });
    await w.h.store.put({ item: toDocument({ ...operation, status: "SUCCEEDED" }) });
    await w.h.store.put({ item: toDocument({ ...(await readWorkspace(w.h.deps, task.workspaceId))!, status: "READY", activeOperationId: null }) });
    await recordPublished(w.h.deps, await current(), operation, { status: "SUCCEEDED", outcome: { kind: "published", result: { repository: "app", number: opened.number, url: opened.url, commit, headBranch: operation.publication!.headBranch, baseBranch: "main", checks: [], reconciled: opened.reconciled } } });
    return opened;
  };
  const location = async () => (await workspaceKeys(w.h.deps, task.workspaceId)).workspaceKey;
  const bodyOnHost = (number: number) => model.changeRequests.find((entry) => entry.id === String(number))?.body ?? "";
  return { ...w, task: readyTask, model, commit, current, publish, location, bodyOnHost };
}

/** The task as a sweep finds it after a pass that could not read the host: no kept list, and the tier only the plan's forecast. */
async function asBeforeFirstRead(w: Awaited<ReturnType<typeof world>>) {
  const task = await w.current();
  await w.h.store.delete({ key: verifiedFilesKey(await w.location(), task.workflow!.candidate!.digest) });
  await w.h.store.put({ item: toDocument({ ...task, workflow: { ...task.workflow!, flow: { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "estimate", reasons: [], at } } } }) });
  return w.current();
}

describe("the diff tier is recorded at publish time (beta 2026-12-08)", () => {
  it("a documents-only publication keeps the host's diff at the recorded head and records the diff tier", async () => {
    const w = await world();
    await w.publish();
    const task = await w.current();
    const row = await w.h.store.get(publishedDiffKey(await w.location(), task.workflow!.candidate!.digest, "app"));
    expect(row).toMatchObject({ entityType: "PUBLISHED_DIFF", repositoryId: "app", headSha: w.commit, complete: true });
    expect((row!["files"] as Array<{ path: string }>).map((file) => file.path)).toEqual(["README.md"]);
    expect(task.workflow!.flow!.tier).toMatchObject({ source: "diff", kinds: ["docs"], headSha: w.commit });
  });

  it("with the sweep's allowance down to the head check, the tier is still recorded and the change is documents only; the description is owed and rebuilt by the next pass", async () => {
    const w = await world();
    const opened = await w.publish();
    const before = await asBeforeFirstRead(w);
    expect(before.workflow!.flow!.tier!.source).toBe("estimate");
    expect(isContentOnlyChange(before.workflow!, undefined)).toBe(false);
    // The description as the first pass left it (the forecast tier alone), on the host and on Rovara's record of it.
    const stale = "The first description: forecast tier only, not tested.";
    w.model.changeRequests.find((entry) => entry.id === String(opened.number))!.body = stale;
    await w.h.store.update({ key: pullRequestRecordKey(await w.location(), "app", opened.number), ops: [change.set("body", stale)] });
    // The pass can make one request (the head check): no read of the files or the facts can run.
    expect(await verifyPublishedChanges(w.h.deps, before, allowance(1))).toBe("verified");
    const after = await w.current();
    expect(after.workflow!.flow!.tier).toMatchObject({ source: "diff", kinds: ["docs"], headSha: w.commit });
    const files = await verifiedChangedFiles(w.h.deps, after.workspaceId, after.workflow!.candidate!.digest);
    expect(files).toMatchObject({ complete: true, files: [{ path: "README.md" }] });
    expect(isContentOnlyChange(after.workflow!, files)).toBe(true);
    // The description could not be written in that same pass (its reads need the allowance too): the row says it is owed, and the next pass, with an allowance, writes it from the tier just recorded.
    expect(w.bodyOnHost(opened.number)).toBe(stale);
    expect(await w.h.store.get(verifiedFilesKey(await w.location(), after.workflow!.candidate!.digest))).toMatchObject({ descriptionPending: [opened.number] });
    expect(await verifyPublishedChanges(w.h.deps, after, () => undefined)).toBe("already");
    expect(w.bodyOnHost(opened.number)).not.toBe(stale);
    expect(w.bodyOnHost(opened.number)).toContain("Document running checks");
  });

  it("with a small allowance (the head check and the two reads of the description's own check), the same pass rebuilds the description from the recorded tier", async () => {
    const w = await world();
    const opened = await w.publish();
    const before = await asBeforeFirstRead(w);
    const stale = "The first description: forecast tier only, not tested.";
    w.model.changeRequests.find((entry) => entry.id === String(opened.number))!.body = stale;
    await w.h.store.update({ key: pullRequestRecordKey(await w.location(), "app", opened.number), ops: [change.set("body", stale)] });
    expect(await verifyPublishedChanges(w.h.deps, before, allowance(3))).toBe("verified");
    expect(w.bodyOnHost(opened.number)).not.toBe(stale);
    expect((await w.h.store.get(verifiedFilesKey(await w.location(), before.workflow!.candidate!.digest)))!["descriptionPending"]).toBeUndefined();
  });

  it("proves by reading once the recorded tier is there, given a recorded failing run on the unchanged code", async () => {
    const w = await world();
    await w.publish();
    await asBeforeFirstRead(w);
    expect(await verifyPublishedChanges(w.h.deps, await w.current(), allowance(1))).toBe("verified");
    const task = await w.current();
    const files = await verifiedChangedFiles(w.h.deps, task.workspaceId, task.workflow!.candidate!.digest);
    const check = { id: "r1", label: "README.md contains the section", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: "repo/app", path: "README.md", text: "Running checks" }), timeoutSeconds: 30 } };
    const plan = { schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], claims: [{ id: "1", text: "README.md has the section" }], notChanging: [], risks: [], decisions: [],
      checks: { proposed: [check], proves: { r1: ["1"] }, expectOnBase: { r1: "fail" } } } as never;
    const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: task.taskId, ownerId: "a".repeat(64), now: at, definitionVersion: "1.1.0" }), stage: "PULL_REQUEST", state: "READY", candidate: task.workflow!.candidate,
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [check] }, verification: { candidateDigest: task.workflow!.candidate!.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: at, results: [{ checkId: "r1", status: "PASS" }] },
      reviews: ["CRITIC", "SECURITY"].map((role) => ({ operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: task.workflow!.candidate!.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: at })), flow: task.workflow!.flow });
    const proven = workflowPullRequestBody({ title: "Docs" }, workflow, "# Plan\n", undefined, { changedFiles: files, proof: { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) } });
    expect(proven).toContain("1 of 1 requirements proven.");
    expect(proven).toContain("Proven: file contents read");
    expect(proven).not.toContain("its checks only read files; nothing ran the code");
    // The same body from the forecast alone stays strict.
    const forecastOnly = workflowPullRequestBody({ title: "Docs" }, { ...workflow, flow: (await asBeforeFirstRead(w)).workflow!.flow }, "# Plan\n", undefined, { changedFiles: files, proof: { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) } });
    expect(forecastOnly).toContain("its checks only read files; nothing ran the code");
    expect(forecastOnly).not.toContain("Proven: file contents read");
  });

  it("forecast only (no kept diff, no host read) stays strict: the tier is not recorded and the change is not documents only", async () => {
    const w = await world();
    await w.publish();
    await w.h.store.delete({ key: publishedDiffKey(await w.location(), (await w.current()).workflow!.candidate!.digest, "app") });
    const before = await asBeforeFirstRead(w);
    expect(await verifyPublishedChanges(w.h.deps, before, allowance(1))).toBe("unavailable");
    const after = await w.current();
    expect(after.workflow!.flow!.tier!.source).toBe("estimate");
    expect(isContentOnlyChange(after.workflow!, undefined)).toBe(false);
    expect(await verifiedChangedFiles(w.h.deps, after.workspaceId, after.workflow!.candidate!.digest)).toBeUndefined();
  });

  it("a kept diff of another head is never used (the pull request moved after it was kept)", async () => {
    const w = await world();
    await w.publish();
    const task = await w.current();
    const key = publishedDiffKey(await w.location(), task.workflow!.candidate!.digest, "app");
    await w.h.store.put({ item: { ...(await w.h.store.get(key))!, headSha: "f".repeat(40) } });
    const before = await asBeforeFirstRead(w);
    expect(await verifyPublishedChanges(w.h.deps, before, allowance(1))).toBe("unavailable");
    expect((await w.current()).workflow!.flow!.tier!.source).toBe("estimate");
  });

  it("a kept diff of another pull request number is never used", async () => {
    const w = await world();
    await w.publish();
    const task = await w.current();
    const key = publishedDiffKey(await w.location(), task.workflow!.candidate!.digest, "app");
    await w.h.store.put({ item: { ...(await w.h.store.get(key))!, number: 999 } });
    const before = await asBeforeFirstRead(w);
    expect(await verifyPublishedChanges(w.h.deps, before, allowance(1))).toBe("unavailable");
    expect((await w.current()).workflow!.flow!.tier!.source).toBe("estimate");
  });

  it("a kept diff is not used once someone pushed code to the pull request: the tier is never recorded for code the host no longer shows", async () => {
    const w = await world();
    const opened = await w.publish();
    const before = await asBeforeFirstRead(w);
    const cr = w.model.changeRequests.find((entry) => entry.id === String(opened.number))!;
    w.model.commit(cr.sourceBranch, { "src/app.ts": "export const run = () => process.exit(1);\n" });
    expect(w.model.headRevisionOf(cr)).not.toBe(w.commit);
    // The kept diff still names the recorded head, and the workflow still records it: only the host's head says the code moved.
    expect(await w.h.store.get(publishedDiffKey(await w.location(), before.workflow!.candidate!.digest, "app"))).toMatchObject({ headSha: w.commit });
    expect(await verifyPublishedChanges(w.h.deps, before, () => undefined)).toBe("unavailable");
    const after = await w.current();
    expect(after.workflow!.flow!.tier!.source).toBe("estimate");
    expect(await verifiedChangedFiles(w.h.deps, after.workspaceId, after.workflow!.candidate!.digest)).toBeUndefined();
  });

  it("a diff too large to keep is not kept, and the sweep reads the host as before", async () => {
    const big = Object.fromEntries(Array.from({ length: 40 }, (_unused, index) => [`docs/part-${String(index)}.md`, `# Part ${String(index)}\n${"words in a long line of plain prose. ".repeat(120)}\n`]));
    const w = await world(big);
    await w.publish();
    const task = await w.current();
    expect(PUBLISHED_DIFF_MAX_CHARS).toBeGreaterThan(0);
    expect(await w.h.store.get(publishedDiffKey(await w.location(), task.workflow!.candidate!.digest, "app"))).toBeUndefined();
    // Nothing is lost: the host read the publication makes after it still judges the change.
    expect(task.workflow!.flow!.tier!.source).toBe("diff");
  });

  it("a list the host cut (more pages than are read) is kept as NOT complete, and never makes the change documents only", async () => {
    const w = await world();
    // The host says every page has another after it: the ten pages read are not the whole list (the file it never showed could be code).
    const adapter = w.h.deps.codeHosts!.require("code-host");
    const changedFiles = adapter.changedFiles.bind(adapter);
    adapter.changedFiles = async (ref, page, scope, options) => {
      const read = await changedFiles(ref, 1, scope, options);
      return { files: page === 1 ? read.files : [], nextPage: page + 1 };
    };
    await w.publish();
    const task = await w.current();
    const row = await w.h.store.get(publishedDiffKey(await w.location(), task.workflow!.candidate!.digest, "app"));
    expect(row).toMatchObject({ complete: false });
    expect((row!["files"] as Array<{ path: string }>).map((file) => file.path)).toEqual(["README.md"]);
    const before = await asBeforeFirstRead(w);
    await verifyPublishedChanges(w.h.deps, before, allowance(1));
    const after = await w.current();
    const files = await verifiedChangedFiles(w.h.deps, after.workspaceId, after.workflow!.candidate!.digest);
    expect(files?.complete).not.toBe(true);
    expect(isContentOnlyChange(after.workflow!, files)).toBe(false);
    expect(after.workflow!.flow!.tier).not.toMatchObject({ source: "diff", level: "small", kinds: ["docs"] });
  });

  it("keeps nothing for a pull request whose head is not the one it was told (a moved pull request)", async () => {
    const w = await world();
    await w.publish();
    const task = await w.current();
    const pr = task.workflow!.pullRequests![0]!;
    const adapter = w.h.deps.codeHosts!.require("code-host");
    const outcome = await recordPublishedDiff(w.h.deps, task, { host: adapter, repositoryUrl: "https://github.com/acme/app", repositoryId: "app", number: pr.number, headSha: "9".repeat(40), candidateDigest: "0".repeat(64) });
    expect(outcome).toBe("unavailable");
    expect(await w.h.store.get(publishedDiffKey(await w.location(), "0".repeat(64), "app"))).toBeUndefined();
  });
});
