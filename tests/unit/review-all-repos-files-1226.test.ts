// OP-ALLREPOS 1226 (second round): "files in hand for each changed repository", not only "a pull request exists". A repository whose pull request is registered but whose file list the host has not given yet is no repository read; the
// files of the others never stand for it, in the verify, the sweep, the tier checks and every reader of a kept list. Each test runs the real path (`twoRepoWorld`).
import { describe, expect, it } from "vitest";
import { createCandidateManifest } from "../../packages/contracts/src/task-workflow-node.js";
import { verifiedChangedFiles, verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { proofSummaryOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { API, TWO, WEB, twoRepoWorld, type TwoRepoWorld } from "../support/all-repos-1226.js";
import { HEAD } from "../support/review-owed-world-1225.js";

const minutes = async (w: TwoRepoWorld, count: number): Promise<void> => { for (let index = 0; index < count; index += 1) await w.minute(); };
const hostOf = (w: TwoRepoWorld): Record<string, unknown> => (w.deps as unknown as { codeHosts: { require(kind: string, name: string): Record<string, unknown> } }).codeHosts.require("code-host", "fake");
/** The second repository's file list as the code host gives it: `files()` while it answers a list, else the usual one. */
const apiList = (w: TwoRepoWorld, files: () => unknown[] | undefined): void => {
  const host = hostOf(w);
  const usual = host["changedFiles"] as (ref: unknown) => Promise<unknown>;
  host["changedFiles"] = async (ref: unknown) => { const own = JSON.stringify(ref).includes(`acme/${API}`) ? files() : undefined; return own === undefined ? usual(ref) : { files: own }; };
};
const rowOf = (w: TwoRepoWorld) => w.store.get(verifiedFilesKey(w.workspace, TWO.digest));
/** The row an earlier release kept while only the first repository had a pull request: its files only, and no `repositories`. */
const halfRow = (w: TwoRepoWorld, repositories?: string[]) => w.store.put({ item: { ...verifiedFilesKey(w.workspace, TWO.digest), entityType: "VERIFIED_FILES", candidateDigest: TWO.digest, complete: true, verifiedAt: new Date(w.now()).toISOString(), files: [{ repository: WEB, path: "test/status.test.ts", added: 6, removed: 0, status: "added", created: true }], testReviewsByPass: true, ...(repositories === undefined ? {} : { repositories }) } });

describe("both pull requests registered, the host has listed no file for the second yet", () => {
  // Kills: the empty-list guard looking at all repositories together (the first one's files hid the second's empty list): the row was kept as covering both and the reviewer saw one repository.
  it("nothing is kept or asked while it is empty; once it is listed (a retry), the result is the ordinary one", async () => {
    const w = await twoRepoWorld();
    let listed = false;
    apiList(w, () => (listed ? undefined : []));
    await w.registerApi();
    await minutes(w, 3);
    expect(await rowOf(w)).toBeUndefined();
    expect(w.prompts).toEqual([]);
    const waiting = await w.surfaces();
    expect(waiting.ready).toBe(false);
    expect(Object.values(waiting.reasons)).toEqual(["review_not_asked", "review_not_asked", "review_not_asked"]);
    listed = true;
    await minutes(w, 4);
    expect([...new Set(((await rowOf(w))?.["files"] as Array<{ repository: string }>).map((file) => file.repository))].sort()).toEqual([API, WEB]);
    expect(w.reviewPrompts()).toHaveLength(1);
    expect(w.reviewPrompts()[0]).toContain(`[${API}]`);
    const after = await w.surfaces();
    expect(after.results["1.1"]).toBe("proven");
    expect(after.held).toBe(0);
  });

  // Kills: a list that stays empty reading "being reviewed" for ever, or being judged on the first repository alone.
  it("a list that stays empty settles at Couldn't check within the existing bound, nothing asked", async () => {
    const w = await twoRepoWorld();
    apiList(w, () => []);
    await w.registerApi();
    await minutes(w, 3);
    w.advance(TEST_REVIEW_HOLD_MS + 60_000);
    await minutes(w, 3);
    const s = await w.surfaces();
    expect(Object.values(s.reasons)).toEqual(["review_not_checked", "review_not_checked", "review_not_checked"]);
    expect(s.held).toBe(0);
    expect(s.ready).toBe(false);
    expect(Object.values(s.results)).not.toContain("proven");
    expect(w.prompts).toEqual([]);
    expect(await rowOf(w)).toBeUndefined();
  });

  // Kills: reading "not changed" off the host's empty answer, or holding a repository the candidate itself says did not change (its pull request stays open and empty): only the candidate's own list decides, in the verify and in the sweep.
  it("a repository the candidate did not change, whose pull request is open and empty, is not waited for", async () => {
    const candidate = createCandidateManifest([{ repositoryId: WEB, commitSha: HEAD, treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }, { repositoryId: API, commitSha: "6".repeat(40), treeSha: "8".repeat(40), baseCommitSha: "6".repeat(40) }]);
    const w = await twoRepoWorld({ candidate });
    for (const pullRequest of w.workflow.pullRequests) pullRequest["candidateDigest"] = candidate.digest;
    apiList(w, () => []);
    await w.registerApi();
    await minutes(w, 5);
    expect(w.reviewPrompts()).toHaveLength(1);
    expect(w.reviewPrompts()[0]).not.toContain("--- [");
    const s = await w.surfaces();
    expect(s.results["1.1"]).toBe("proven");
    expect(s.held).toBe(0);
  });
});

describe("the sweep alone (no merge job): each of its two guards stands on its own", () => {
  // Kills: removing `publishedAndOpen`'s repository check: a row that covers both repositories does not make a change whose second pull request is not registered ready to be asked.
  it("with a second pull request not registered it asks nothing, even over a row that names both repositories", async () => {
    const w = await twoRepoWorld();
    await halfRow(w, [WEB, API]);
    for (let index = 0; index < 3; index += 1) await w.pass();
    expect(w.prompts).toEqual([]);
  });

  // Kills: removing the sweep's own half-row check (the merge job re-reads such a row; the sweep must not ask over it first).
  it("over a row of the first repository's files only it asks nothing, even with both pull requests registered", async () => {
    const w = await twoRepoWorld();
    await w.registerApi();
    await halfRow(w);
    for (let index = 0; index < 3; index += 1) await w.pass();
    expect(w.prompts).toEqual([]);
  });
});

describe("a kept list of the first repository's files only is no list to any reader", () => {
  it("the readers that count, judge or show files are given none from it, and the whole list as before", async () => {
    const w = await twoRepoWorld();
    await w.registerApi();
    await halfRow(w);
    const task = w.task as never;
    const workflow = w.task.workflow as never;
    expect(await verifiedChangedFiles(w.deps, w.task.workspaceId, TWO.digest, workflow)).toBeUndefined();
    expect((await proofSummaryOfTask(w.deps, task, workflow))?.candidate).toBeUndefined();
    await minutes(w, 5);
    const whole = await verifiedChangedFiles(w.deps, w.task.workspaceId, TWO.digest, workflow);
    expect([...new Set(whole?.files.map((file) => file.repository))].sort()).toEqual([API, WEB]);
    expect((await proofSummaryOfTask(w.deps, task, workflow))?.candidate).toMatchObject({ repos: [API, WEB].sort(), files: 4 });
  });
});

describe("the code and security review reads a repository only with its files in hand", () => {
  it("a registered repository the host lists no file for stops the pass (nothing recorded, nothing asked)", async () => {
    const { runTierChecks } = await import("../../packages/broker/src/core/build-step/tier-checks.js");
    const { readTask } = await import("../../packages/broker/src/core/task-flow/reads.js");
    const { keepTask } = await import("../support/review-owed-stored-1225.js");
    const w = await twoRepoWorld({ decide: () => JSON.stringify({ findings: [] }) });
    hostOf(w)["commitParents"] = async () => ["6".repeat(40)];
    const at = new Date(w.now()).toISOString();
    Object.assign(w.task.workflow as unknown as Record<string, unknown>, {
      reviewBase: [WEB, API].map((repositoryId) => ({ repositoryId, baseCommitSha: "6".repeat(40), originalHeadSha: HEAD })),
      flow: { rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at, headSha: HEAD }, grewAfterBuild: { from: "small", to: "standard", at }, quickChecks: [] },
    });
    apiList(w, () => []);
    await w.registerApi();
    await keepTask(w);
    expect(await runTierChecks(w.deps, (await readTask(w.deps, w.task.taskId))!)).toBe("unavailable");
    expect(w.prompts).toEqual([]);
  });
});
