// OP-ALLREPOS 1226 (independent review of b36eee77f): what the surfaces' own readers say (the task page's count, the proof record the merge ask is made from, the "Rovara" Check), not only the description's inputs; what a finished task keeps;
// and a repository whose change was taken out again (its pull request is truly empty) while the candidate's commit still differs from its base.
import { describe, expect, it } from "vitest";
import { mergeAskOf } from "@agentx/contracts";
import { createCandidateManifest } from "../../packages/contracts/src/task-workflow-node.js";
import { VERIFIED_FILES_KEPT_MAX, verifiedChangedFiles, verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { createPullRequestVerdictSource } from "../../packages/broker/src/core/build-step/pull-request-verdict.js";
import { readProofOfTask, requirementProofOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { testReviewsKey } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { runTierChecks } from "../../packages/broker/src/core/build-step/tier-checks.js";
import { growthOwedOf } from "../../packages/broker/src/core/merge/grown-owed.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { API, TWO, WEB, twoRepoWorld, type TwoRepoWorld } from "../support/all-repos-1226.js";
import { keepTask, standing } from "../support/review-owed-stored-1225.js";
import { HEAD, P } from "../support/review-owed-world-1225.js";
import { ORG } from "../support/service-host.js";

type Row = Record<string, unknown>;
type HostFiles = { files: unknown[]; nextPage?: number };
const minutes = async (w: TwoRepoWorld, count: number): Promise<void> => { for (let index = 0; index < count; index += 1) await w.minute(); };
const hostOf = (w: TwoRepoWorld): Record<string, unknown> => (w.deps as unknown as { codeHosts: { require(kind: string, name: string): Record<string, unknown> } }).codeHosts.require("code-host", "fake");
/** One repository's file list as the code host gives it, page by page. */
const listOf = (w: TwoRepoWorld, repository: string, answer: (page: number, usual: () => Promise<HostFiles>) => HostFiles | Promise<HostFiles>): void => {
  const host = hostOf(w);
  const usual = host["changedFiles"] as (ref: unknown) => Promise<HostFiles>;
  host["changedFiles"] = async (ref: unknown, page = 1) => (JSON.stringify(ref).includes(`acme/${repository}`) ? answer(page, () => usual(ref)) : usual(ref));
};
const manyFiles = Array.from({ length: VERIFIED_FILES_KEPT_MAX + 5 }, (_entry, index) => ({ path: `src/part${String(index)}.ts`, status: "modified", patch: "@@ -1 +1,2 @@\n+export {};", additions: 1, deletions: 0 }));

/** The rows an earlier release kept (no `repositories`): `half`, the first repository's files only; `cut`, the whole change read and reviewed, but the first repository alone filled the kept list. */
async function earlierRows(kind: "half" | "whole" | "cut"): Promise<Row[]> {
  const w = await twoRepoWorld();
  if (kind === "cut") listOf(w, WEB, async (_page, usual) => ({ files: [...(await usual()).files, ...manyFiles] }));
  await w.registerApi();
  await minutes(w, 4);
  const { repositories: _repositories, ...row } = (await w.store.get(verifiedFilesKey(w.workspace, TWO.digest)))! as Row;
  void _repositories;
  return [{ ...row, files: (row["files"] as Array<{ repository: string }>).filter((file) => kind !== "half" || file.repository === WEB) }, (await w.store.get(testReviewsKey(w.workspace, TWO.digest)))!];
}
const withRows = async (rows: Row[], options: Parameters<typeof twoRepoWorld>[0] = {}): Promise<TwoRepoWorld> => {
  const w = await twoRepoWorld(options);
  for (const item of rows) await w.store.put({ item: item as never });
  return w;
};
/** What each of the product's own readers says of the proof now. */
async function readersOf(w: TwoRepoWorld) {
  const task = (await readTask(w.deps, w.task.taskId))!;
  const pullRequest = task.workflow!.pullRequests![0]!;
  const read = await readProofOfTask(w.deps, task, task.workflow);
  const verdict = await createPullRequestVerdictSource(w.deps)({ task: { taskId: task.taskId, orgId: ORG }, repositoryId: pullRequest.repositoryId, number: pullRequest.number, headSha: pullRequest.headSha } as never);
  return {
    count: (await requirementProofOf(w.deps, task, task.workflow))?.proven, ask: read.kind === "read" ? mergeAskOf(read.summary).state : read.kind, standing: (await standing(w))?.ask.state,
    check: JSON.stringify(verdict ?? ""), files: (await verifiedChangedFiles(w.deps, task.workspaceId, task.workflow!.candidate!.digest, task.workflow))?.files.length,
  };
}
const strict = (prompt: string): string | undefined => {
  if (!prompt.includes("API_TEST_ASSERTS_NOTHING") || prompt.includes("addedText")) return undefined;
  const ids = [...new Set([...prompt.matchAll(/"id":"([0-9.]+)"/gu)].map((match) => match[1]!))];
  return JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour", false) })) });
};

describe("a half row an earlier release kept, as the product's own readers read it", () => {
  // The readers look at the row with the task's workflow, so a half row comes back as "missing"; `answersOfWholeChange` drops the kept answers only for a look that is "found", so the answers of the half were read as final.
  for (const registered of [false, true]) it(`no reader says Proven (${registered ? "both pull requests" : "one pull request"} registered)`, async () => {
    const w = await withRows(await earlierRows("half"));
    if (registered) await w.registerApi();
    const read = await readersOf(w);
    expect(read.count).toBe(0);
    expect(read.ask).toBe("checking");
    expect(read.standing).toBe("checking");
    expect(read.check).not.toContain("3 of 3 requirements proven");
  });

  it("a merge standing read over it is not kept as the final proof: the second repository's weak test shows once it is reviewed", async () => {
    const w = await withRows(await earlierRows("half"), { weakApi: true, decide: strict });
    await w.registerApi();
    await standing(w);
    await minutes(w, 8);
    expect(w.reviewPrompts().some((prompt) => prompt.includes("API_TEST_ASSERTS_NOTHING"))).toBe(true);
    expect((await readersOf(w)).ask).not.toBe("proven");
    expect((await standing(w))?.ask.state).not.toBe("proven");
  });
});

describe("finished tasks, whose rows nobody reads again", () => {
  for (const how of ["merged", "closed"] as const) {
    it(`${how}: a whole row without the new field keeps its proof and its file list`, async () => {
      const w = await withRows(await earlierRows("whole"));
      await w.registerApi();
      w.ended(how);
      await keepTask(w);
      expect((await w.surfaces()).ask.state).toBe("proven");
      expect(await readersOf(w)).toMatchObject({ count: 3, ask: "proven", files: 4 });
    });

    // Both repositories were read and reviewed; the kept list holds the first 200 files only, all the first repository's, so its file names do not name the second.
    it(`${how}: a whole row whose kept list was filled by the first repository keeps its proof and its file list`, async () => {
      const w = await withRows(await earlierRows("cut"));
      await w.registerApi();
      w.ended(how);
      await keepTask(w);
      expect((await w.surfaces()).ask.state).toBe("proven");
      expect((await readersOf(w)).files).toBe(VERIFIED_FILES_KEPT_MAX);
    });
  }

  it("open: a whole row whose kept list was filled by the first repository is not paid for again", async () => {
    const w = await withRows(await earlierRows("cut"));
    listOf(w, WEB, async (_page, usual) => ({ files: [...(await usual()).files, ...manyFiles] }));
    await w.registerApi();
    await minutes(w, 6);
    expect(w.prompts).toHaveLength(0);
  });
});

describe("a repository whose change was taken out again (a send-back, or the same change landed on the base): the pull request is truly empty", () => {
  it("the owed reviews of a grown change still end: recorded, or the person is told they could not run", async () => {
    const w = await twoRepoWorld({ decide: () => JSON.stringify({ findings: [] }) });
    hostOf(w)["commitParents"] = async () => ["6".repeat(40)];
    listOf(w, API, () => ({ files: [] }));
    const at = new Date(w.now()).toISOString();
    Object.assign(w.task.workflow as unknown as Row, {
      reviewBase: [WEB, API].map((repositoryId) => ({ repositoryId, baseCommitSha: "6".repeat(40), originalHeadSha: HEAD })),
      flow: { rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at, headSha: HEAD }, grewAfterBuild: { from: "small", to: "standard", at }, quickChecks: [] },
    });
    await w.registerApi();
    for (let day = 0; day < 6; day += 1) { await runTierChecks(w.deps, (await readTask(w.deps, w.task.taskId))!); w.advance(24 * 3_600_000); }
    const { workflow } = (await readTask(w.deps, w.task.taskId))!;
    const owed = growthOwedOf(workflow, workflow!.pullRequests!.map((entry) => ({ repositoryId: entry.repositoryId, number: entry.number, headSha: entry.headSha!, state: "open" as const })));
    expect(owed === undefined || owed.state === "needs_you", owed?.words).toBe(true);
  });
});

describe("lists of a changed repository that are small, odd or cut", () => {
  const one = (path: string) => ({ path, status: "added", patch: "@@ -0,0 +1 @@\n+export {}", additions: 1, deletions: 0 });
  const cases: Array<[string, (page: number) => HostFiles, boolean]> = [
    ["a mode change only", () => ({ files: [{ path: "run.sh", status: "modified", additions: 0, deletions: 0 }] }), true],
    ["a binary file only (no patch text)", () => ({ files: [{ path: "logo.png", status: "modified", additions: 0, deletions: 0 }] }), true],
    ["an empty first page with a second one", (page) => (page === 1 ? { files: [], nextPage: 2 } : { files: [one("src/late.ts")] }), true],
    ["a list the host never ends (cut by Rovara)", (page) => ({ files: [one(`src/page${String(page)}.ts`)], nextPage: page + 1 }), false],
  ];
  for (const [name, answer, complete] of cases) it(`${name}: the repository counts as read, and a cut list says so`, async () => {
    const w = await twoRepoWorld();
    listOf(w, API, answer);
    await w.registerApi();
    await minutes(w, 5);
    expect(await w.store.get(verifiedFilesKey(w.workspace, TWO.digest))).toMatchObject({ complete, repositories: [WEB, API] });
    const asked = w.prompts.length;
    expect(asked).toBeGreaterThan(0);
    await minutes(w, 5);
    expect(w.prompts).toHaveLength(asked);
  });
});

describe("a send-back that changes only the first repository", () => {
  it("both repositories are still read for the new code, once", async () => {
    const next = "d".repeat(40);
    const candidate = createCandidateManifest(TWO.repositories.map((entry) => (entry.repositoryId === WEB ? { ...entry, commitSha: next, treeSha: "5".repeat(40) } : entry)));
    const w = await twoRepoWorld({ candidate });
    const host = hostOf(w);
    const usual = host["getChangeRequest"] as (ref: unknown) => Promise<object>;
    host["getChangeRequest"] = async (ref: unknown) => ({ ...await usual(ref), headRevision: JSON.stringify(ref).includes(`acme/${WEB}`) ? next : HEAD });
    await w.registerApi();
    for (const pullRequest of w.workflow.pullRequests) Object.assign(pullRequest, { candidateDigest: candidate.digest, ...(pullRequest["repositoryId"] === WEB ? { headSha: next } : {}) });
    await keepTask(w);
    await minutes(w, 8);
    expect((await w.surfaces()).ready).toBe(true);
    expect(w.reviewPrompts()).toHaveLength(1);
    expect(w.reviewPrompts()[0]).toContain(`[${API}]`);
  });
});
