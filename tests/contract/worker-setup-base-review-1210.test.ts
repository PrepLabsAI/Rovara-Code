// 2026-12-10 prod failure (G1207-290, plan 6.4): the project's install created an untracked package-lock.json. The candidate the review was handed hid it (the install record), but the review's own re-reads of the
// candidate did not, so its digest differed and both reviews stopped with "candidate changed before review". Setup output must never be part of the agent's change, in any read of the candidate.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createCandidateManifest, WorkflowFeedbackBundleSchema, type WorkflowFeedbackBundle, type WorkflowFeedbackBundleRef } from "../../packages/contracts/src/index.js";
import { prepareWorkspace, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";
import { recordInstallBaseline } from "../../packages/worker/src/install-baseline-record.js";
import { commitCandidateWorktree, readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";
import { runWorkflowFeedbackReview, runWorkflowReviews } from "../../packages/worker/src/verification/review.js";
import type { PiSessionAdapter } from "../../packages/worker/src/pi-session.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const LOCK_V3 = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {}\n}\n";
const LOCK_WITH_DEPENDENCY = "{\n  \"lockfileVersion\": 3,\n  \"packages\": { \"node_modules/left-pad\": { \"version\": \"1.3.0\" } }\n}\n";
const now = "2026-12-10T12:00:00.000Z";

async function project(trackedLock: boolean) {
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "rovara-setup-base-")));
  roots.push(rootPath);
  const directory = join(rootPath, "repo", "orders");
  await mkdir(directory, { recursive: true });
  const git = async (...args: string[]) => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
  await git("init", "--quiet");
  await git("config", "user.email", "review@example.invalid");
  await git("config", "user.name", "Review Test");
  await writeFile(join(directory, "package.json"), "{\"name\":\"orders\"}\n");
  await writeFile(join(directory, "app.ts"), "export const value = 1;\n");
  if (trackedLock) await writeFile(join(directory, "package-lock.json"), LOCK_V3);
  await git("add", "-A");
  await git("commit", "--quiet", "-m", "baseline");
  const baseCommitSha = await git("rev-parse", "HEAD");
  return { rootPath, directory, baseCommitSha, git };
}

const adapter = (answer: string): PiSessionAdapter => ({
  async create(input) {
    const sessionFile = join(input.sessionDirectory, `${input.conversationId}.jsonl`);
    await writeFile(sessionFile, "{}");
    let listener: ((event: unknown) => void) | undefined;
    return {
      conversationId: input.conversationId ?? "review-session", sessionFile,
      async prompt() { listener?.({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }] } }); },
      async abort() {}, getModel: () => ({ provider: "test", modelId: "review-v1" }),
      getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 } as never),
      subscribe(callback) { listener = callback; return () => { listener = undefined; }; }, dispose() {},
    };
  },
});

/** What finishReview does: the candidate inputs name the workspace root, the candidate is read once, and the reviews get both. */
async function reviewOf(p: Awaited<ReturnType<typeof project>>) {
  const repositories = [{ repositoryId: "orders", directory: p.directory, baseCommitSha: p.baseCommitSha, installBaselineRoot: p.rootPath }];
  const candidate = await readCandidateRepositories(repositories);
  return runWorkflowReviews({
    ruleFileBaseCommits: [], operationId: "11111111-1111-4111-8111-111111111111", rootPath: p.rootPath, model: { provider: "test", modelId: "review-v1" },
    candidate, repositories, piAdapter: adapter(JSON.stringify({ findings: [] })), now: () => now,
  });
}

describe("setup output is never the agent's change (setup base)", () => {
  it("reviews still run when setup created a lock file the repository does not have", async () => {
    const p = await project(false);
    await writeFile(join(p.directory, "package-lock.json"), LOCK_V3); // `npm install` in the project's install step
    await recordInstallBaseline(p.rootPath, ["repo/orders"]);
    await writeFile(join(p.directory, "app.ts"), "export const value = 2;\n"); // the agent's change
    const reports = await reviewOf(p);
    expect(reports.map((report) => [report.role, report.status, report.failureReason])).toEqual([["CRITIC", "PASS", undefined], ["SECURITY", "PASS", undefined]]);
  });

  it("reviews still run when setup rewrote a lock file the repository tracks", async () => {
    const p = await project(true);
    await writeFile(join(p.directory, "package-lock.json"), LOCK_V3.replace("3", "3,\n  \"requires\": true"));
    await recordInstallBaseline(p.rootPath, ["repo/orders"]);
    await writeFile(join(p.directory, "app.ts"), "export const value = 2;\n");
    const reports = await reviewOf(p);
    expect(reports.map((report) => [report.role, report.status])).toEqual([["CRITIC", "PASS"], ["SECURITY", "PASS"]]);
  });

  it("the pull request has no lock file: only the agent's own file is published", async () => {
    const p = await project(false);
    await writeFile(join(p.directory, "package-lock.json"), LOCK_V3);
    await recordInstallBaseline(p.rootPath, ["repo/orders"]);
    await writeFile(join(p.directory, "app.ts"), "export const value = 2;\n");
    await commitCandidateWorktree([{ repositoryId: "orders", directory: p.directory, baseCommitSha: p.baseCommitSha, installBaselineRoot: p.rootPath }]);
    expect((await p.git("diff", "--name-only", p.baseCommitSha, "HEAD")).split("\n").filter(Boolean)).toEqual(["app.ts"]);
  });

  it("a lock file the agent itself edits after setup IS in the change", async () => {
    const p = await project(true);
    await writeFile(join(p.directory, "package-lock.json"), LOCK_V3.replace("3", "3,\n  \"requires\": true")); // what the install left
    await recordInstallBaseline(p.rootPath, ["repo/orders"]);
    await writeFile(join(p.directory, "package.json"), "{\"name\":\"orders\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n"); // the agent adds a dependency...
    await writeFile(join(p.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY); // ...and so the lock file
    const reports = await reviewOf(p);
    expect(reports.map((report) => report.status)).toEqual(["PASS", "PASS"]);
    await commitCandidateWorktree([{ repositoryId: "orders", directory: p.directory, baseCommitSha: p.baseCommitSha, installBaselineRoot: p.rootPath }]);
    expect((await p.git("diff", "--name-only", p.baseCommitSha, "HEAD")).split("\n").filter(Boolean)).toEqual(["package-lock.json", "package.json"]);
  });

  // The PR-feedback review re-reads the candidate twice (before and after its session) through the same rebuilt inputs.
  it("the PR-feedback review is not blocked by the lock file setup wrote", async () => {
    const p = await project(false);
    await writeFile(join(p.directory, "package-lock.json"), LOCK_V3);
    await recordInstallBaseline(p.rootPath, ["repo/orders"]);
    await writeFile(join(p.directory, "app.ts"), "export const value = 2;\n");
    const repositories = [{ repositoryId: "orders", directory: p.directory, baseCommitSha: p.baseCommitSha, installBaselineRoot: p.rootPath }];
    const candidate = await readCandidateRepositories(repositories);
    const body = "Handle the empty case.";
    const comment = { id: "review-comment-1", threadId: "thread-1", kind: "REVIEW_COMMENT" as const, url: "https://github.com/acme/app/pull/42#discussion_r1", author: "reviewer", updatedAt: now,
      bodyDigest: createHash("sha256").update(body).digest("hex"), bodyBytes: Buffer.byteLength(body), path: "app.ts", line: 1 };
    const bundle: WorkflowFeedbackBundle = WorkflowFeedbackBundleSchema.parse({
      schemaVersion: 1, taskId: randomUUID(), repositoryId: "orders", number: 42, headSha: "b".repeat(40), headTreeSha: candidate[0]!.treeSha, candidateDigest: createCandidateManifest(candidate).digest,
      commentSetDigest: createHash("sha256").update(JSON.stringify([{ ...comment, body }]), "utf8").digest("hex"), producer: "agentx-github-reconciler", version: "1", recordedAt: now,
      comments: [{ ...comment, body }], sourceDeliveryIds: ["delivery-1"],
    });
    const bytes = JSON.stringify(bundle);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const { sourceDeliveryIds, comments, ...metadata } = bundle;
    void sourceDeliveryIds; void comments;
    const ref: WorkflowFeedbackBundleRef = { ...metadata, sha256, objectKey: `feedback/${sha256}.json`, comments: [comment] };
    const result = await runWorkflowFeedbackReview({
      ruleFileBaseCommits: [{ repositoryId: "orders", baseCommitSha: p.baseCommitSha }], operationId: randomUUID(), taskId: bundle.taskId, workflowRevision: 7, taskRequirements: "Handle the empty case.",
      candidateDigest: bundle.candidateDigest, rootPath: p.rootPath, model: { provider: "test", modelId: "review-v1" }, candidate, repositories, bundles: [{ ref, bytes }],
      piAdapter: adapter(JSON.stringify({ findings: [] })), artifactSink: async () => undefined, now: () => now,
    });
    expect(JSON.stringify(result)).not.toContain("candidate changed");
  });

  // A review run whose workspace is prepared again from a fresh clone (the old record is cleared with the old workspace): its own install runs, its own record is made, and the reviews run.
  it("a review run that re-prepares a fresh workspace records its own install's lock file, and the reviews run", async () => {
    const source = await project(false);
    const rootPath = await realpath(await mkdtemp(join(tmpdir(), "rovara-setup-base-fresh-")));
    roots.push(rootPath);
    const materializer: RepositoryMaterializer = async (_repository, destination) => { await execFile("git", ["clone", "--quiet", source.directory, destination]); };
    const manifest = await prepareWorkspace({
      rootPath, materializer, bestEffort: {},
      project: { name: "orders", revision: 1, repositories: [{ name: "orders", url: "http://127.0.0.1/orders.git", path: "repo/orders", defaultBranch: await source.git("rev-parse", "--abbrev-ref", "HEAD"), credentialRef: "orders-readwrite" }],
        setup: [{ cwd: "repo/orders", executable: "npm", args: ["install"], timeoutSeconds: 600 }], readiness: [], orchestratorInstructions: "Delegate all code changes to the remote worker." },
      commandRunner: async (command) => { await writeFile(join(rootPath, command.cwd, "package-lock.json"), LOCK_V3); return { exitCode: 0, stdout: "", stderr: "" }; },
    });
    expect(manifest.complete).toBe(true);
    const directory = join(rootPath, "repo", "orders");
    await writeFile(join(directory, "app.ts"), "export const value = 2;\n");
    const fresh = { rootPath, directory, baseCommitSha: manifest.repositories[0]!.resolvedCommit, git: source.git };
    const reports = await reviewOf(fresh);
    expect(reports.map((report) => [report.role, report.status])).toEqual([["CRITIC", "PASS"], ["SECURITY", "PASS"]]);
  });
});
