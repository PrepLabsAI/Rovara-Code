// OP-ALLREPOS 1226 (independent review): the orders the first tests leave out, for a change in two repositories. The rows an earlier release kept are made here by what it wrote (the first repository's files and answers, no `repositories`
// field); the code and security review of a grown change (`tier-checks.ts`) is bound to every head; and a repository whose file list the code host has not given yet is a repository nobody has read.
import { describe, expect, it } from "vitest";
import { createCandidateManifest } from "../../packages/contracts/src/task-workflow-node.js";
import { growthOwedOf } from "../../packages/broker/src/core/merge/grown-owed.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { runTierChecks } from "../../packages/broker/src/core/build-step/tier-checks.js";
import { VERIFIED_FILES_KEPT_MAX, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { testReviewsKey } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { API, TWO, WEB, twoRepoWorld, type TwoRepoWorld } from "../support/all-repos-1226.js";
import { keepTask, withFailingRead } from "../support/review-owed-stored-1225.js";
import { HEAD, P } from "../support/review-owed-world-1225.js";

const minutes = async (w: TwoRepoWorld, count: number): Promise<void> => { for (let index = 0; index < count; index += 1) await w.minute(); };
const allRead = (surfaces: Awaited<ReturnType<TwoRepoWorld["surfaces"]>>, result: string): boolean => Object.values(surfaces.results).length > 0 && Object.values(surfaces.results).every((entry) => entry === result);
const hostOf = (w: TwoRepoWorld): Record<string, unknown> => (w.deps as unknown as { codeHosts: { require(kind: string, name: string): Record<string, unknown> } }).codeHosts.require("code-host", "fake");
/** The second repository's file list as the code host gives it, until `answer` gives the usual one. */
const apiList = (w: TwoRepoWorld, files: () => unknown[] | undefined): void => {
  const host = hostOf(w);
  const usual = host["changedFiles"] as (ref: unknown) => Promise<unknown>;
  host["changedFiles"] = async (ref: unknown) => { const own = JSON.stringify(ref).includes(`acme/${API}`) ? files() : undefined; return own === undefined ? usual(ref) : { files: own }; };
};
/** The reviewer finds that the second repository's test checks nothing, once it is shown it. */
const strict = (prompt: string): string | undefined => {
  if (!prompt.includes("API_TEST_ASSERTS_NOTHING") || prompt.includes("addedText")) return undefined;
  const ids = [...new Set([...prompt.matchAll(/"id":"([0-9.]+)"/gu)].map((match) => match[1]!))];
  return JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour", false) })) });
};

/** The rows an earlier release kept: the whole change read and answered here, then written as it wrote them (no `repositories`; `half`: the first repository's files only). */
async function earlierRows(half: boolean): Promise<Array<Record<string, unknown>>> {
  const w = await twoRepoWorld();
  await w.registerApi();
  await minutes(w, 4);
  const verified = (await w.store.get(verifiedFilesKey(w.workspace, TWO.digest)))!;
  const answers = (await w.store.get(testReviewsKey(w.workspace, TWO.digest)))!;
  const { repositories: _repositories, ...row } = verified as Record<string, unknown>;
  void _repositories;
  return [{ ...row, files: (row["files"] as Array<{ repository: string }>).filter((file) => !half || file.repository === WEB) }, answers];
}
const withRows = async (rows: Array<Record<string, unknown>>, options: Parameters<typeof twoRepoWorld>[0] = {}): Promise<TwoRepoWorld> => {
  const w = await twoRepoWorld(options);
  for (const item of rows) await w.store.put({ item: item as never });
  return w;
};

describe("a repository whose file list the code host has not given yet", () => {
  // The code host can list no file for a moment after a pull request opens (`recordPublishedDiff` never keeps such a list). With two repositories the other one's files hid it: the row then named both repositories as read, for good.
  it("is not read: the publication's own verify keeps nothing and asks nothing, and the reviewer later sees both", async () => {
    const w = await twoRepoWorld({ weakApi: true, decide: strict });
    let given = false;
    apiList(w, () => (given ? undefined : []));
    await w.registerApi();
    await verifyPublishedChanges(w.deps, (await readTask(w.deps, w.task.taskId))!);
    expect((await w.surfaces()).ready).toBe(false);
    expect(w.reviewPrompts()).toHaveLength(0);
    given = true;
    await minutes(w, 8);
    expect(w.reviewPrompts().some((prompt) => prompt.includes("API_TEST_ASSERTS_NOTHING"))).toBe(true);
    const after = await w.surfaces();
    expect(after.ready).toBe(false);
    expect(Object.values(after.results)).not.toContain("proven");
  });

  it("a list that stays empty settles: never Proven, and not being reviewed for ever", async () => {
    const w = await twoRepoWorld();
    apiList(w, () => []);
    await w.registerApi();
    await minutes(w, 3);
    expect((await w.surfaces()).ready).toBe(false);
    w.advance(3 * 3_600_000);
    await minutes(w, 3);
    const after = await w.surfaces();
    expect(after.held).toBe(0);
    expect(after.ask.state).toBe("could_not_check");
  });

  it("a repository changed by a rename only is read, and counts", async () => {
    const w = await twoRepoWorld();
    apiList(w, () => [{ path: "src/b.ts", previousPath: "src/a.ts", status: "renamed", additions: 0, deletions: 0 }]);
    await w.registerApi();
    await minutes(w, 4);
    expect(allRead(await w.surfaces(), "proven")).toBe(true);
  });
});

describe("rows an earlier release kept", () => {
  it("a half row, whichever read of the store fails while it is read: never Proven, never Ready", async () => {
    const w = await withRows(await earlierRows(true));
    await w.registerApi();
    let failedReads = 0;
    for (let index = 1; index < 200; index += 1) {
      const read = await withFailingRead(w, index, () => w.surfaces());
      if (read.failedAt === undefined) break;
      failedReads += 1;
      expect(read.result.ready, read.failedAt).toBe(false);
      expect(Object.values(read.result.results), read.failedAt).not.toContain("proven");
    }
    expect(failedReads).toBeGreaterThan(3);
  });

  it("a half row kept hours ago is asked again once, on both repositories, when the second pull request is there", async () => {
    const w = await withRows(await earlierRows(true));
    w.advance(5 * 3_600_000);
    const before = await w.surfaces();
    expect(before.ready).toBe(false);
    expect(before.held).toBe(0);
    expect(before.ask.state).toBe("could_not_check");
    await w.registerApi();
    await minutes(w, 6);
    expect(allRead(await w.surfaces(), "proven")).toBe(true);
    expect(w.reviewPrompts()).toHaveLength(1);
    expect(w.reviewPrompts()[0]).toContain(`[${API}]`);
    await minutes(w, 6);
    expect(w.reviewPrompts()).toHaveLength(1);
  });

  it("a half row with no more calls allowed reads Couldn't check, and nothing is asked", async () => {
    const w = await withRows(await earlierRows(true), { meter: async () => false });
    await w.registerApi();
    await minutes(w, 8);
    const after = await w.surfaces();
    expect(after.ready).toBe(false);
    expect(after.ask.state).toBe("could_not_check");
    expect(w.prompts).toHaveLength(0);
  });

  it("a whole row without the new field is untouched: no call, no drop", async () => {
    const w = await withRows(await earlierRows(false));
    await w.registerApi();
    await minutes(w, 6);
    expect(allRead(await w.surfaces(), "proven")).toBe(true);
    expect(w.prompts).toHaveLength(0);
    expect((await w.store.get(verifiedFilesKey(w.workspace, TWO.digest)))?.["repositories"]).toBeUndefined();
  });
});

describe("later rounds", () => {
  it("a first repository with more files than the kept list holds does not make the row read as half: asked once, never again", async () => {
    const w = await twoRepoWorld();
    const host = hostOf(w);
    const usual = host["changedFiles"] as (ref: unknown) => Promise<{ files: unknown[] }>;
    const many = Array.from({ length: VERIFIED_FILES_KEPT_MAX + 5 }, (_entry, index) => ({ path: `src/part${String(index)}.ts`, status: "modified", patch: "@@ -1 +1,2 @@\n+export {};", additions: 1, deletions: 0 }));
    host["changedFiles"] = async (ref: unknown) => { const list = await usual(ref); return JSON.stringify(ref).includes(`acme/${WEB}`) ? { files: [...list.files, ...many] } : list; };
    await w.registerApi();
    await minutes(w, 4);
    const kept = (await w.store.get(verifiedFilesKey(w.workspace, TWO.digest)))!;
    expect((kept["files"] as Array<{ repository: string }>).some((file) => file.repository === API)).toBe(false);
    const asked = w.prompts.length;
    expect(asked).toBeGreaterThan(0);
    await minutes(w, 8);
    expect(w.prompts).toHaveLength(asked);
    expect((await w.store.get(verifiedFilesKey(w.workspace, TWO.digest)))?.["verifiedAt"]).toBe(kept["verifiedAt"]);
  });

  it("a change in one repository keeps a row with nothing new on it", async () => {
    const w = await twoRepoWorld({ candidate: createCandidateManifest(TWO.repositories.filter((entry) => entry.repositoryId === WEB)) });
    const digest = w.task.workflow.candidate!.digest;
    for (const pullRequest of w.workflow.pullRequests) pullRequest["candidateDigest"] = digest;
    await keepTask(w);
    await minutes(w, 3);
    const row = await w.store.get(verifiedFilesKey(w.workspace, digest));
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("repositories");
  });

  it("a third repository with no pull request holds the change; one the candidate did not change does not", async () => {
    for (const changed of [true, false]) {
      const w = await twoRepoWorld({ candidate: createCandidateManifest([...TWO.repositories, { repositoryId: "fx-jobs", commitSha: changed ? HEAD : "6".repeat(40), treeSha: "7".repeat(40), baseCommitSha: "6".repeat(40) }]) });
      for (const pullRequest of w.workflow.pullRequests) pullRequest["candidateDigest"] = w.task.workflow.candidate!.digest;
      await w.registerApi();
      await minutes(w, 4);
      expect((await w.surfaces()).ready).toBe(!changed);
      expect(w.prompts.length === 0).toBe(changed);
    }
  });

  it("a second pull request closed, then opened again under a new number, is read then", async () => {
    const w = await twoRepoWorld();
    await w.registerApi();
    w.workflow.pullRequests[1]!["state"] = "CLOSED";
    await keepTask(w);
    await minutes(w, 3);
    expect((await w.surfaces()).ready).toBe(false);
    expect(w.prompts).toHaveLength(0);
    Object.assign(w.workflow.pullRequests[1]!, { state: "OPEN", number: 7, url: `https://github.com/acme/${API}/pull/7` });
    await keepTask(w);
    await minutes(w, 4);
    expect((await w.surfaces()).ready).toBe(true);
    expect(w.reviewPrompts()[0]).toContain(`[${API}]`);
  });
});

describe("the code and security review of a grown change", () => {
  it("one made while only the first pull request was registered never stands for the whole change", async () => {
    const w = await twoRepoWorld({ weakApi: true, decide: () => JSON.stringify({ findings: [] }) });
    hostOf(w)["commitParents"] = async () => ["6".repeat(40)];
    const at = new Date(w.now()).toISOString();
    const workflow = w.task.workflow as unknown as Record<string, unknown>;
    Object.assign(workflow, {
      reviewBase: [WEB, API].map((repositoryId) => ({ repositoryId, baseCommitSha: "6".repeat(40), originalHeadSha: HEAD })),
      flow: { rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at, headSha: HEAD }, grewAfterBuild: { from: "small", to: "standard", at }, quickChecks: [] },
    });
    await keepTask(w);
    const owedAfterPass = async (run: boolean): Promise<unknown> => {
      if (run) await runTierChecks(w.deps, (await readTask(w.deps, w.task.taskId))!);
      const { workflow: stored } = (await readTask(w.deps, w.task.taskId))!;
      workflow["flow"] = stored!.flow;
      return growthOwedOf(stored, (stored!.pullRequests ?? []).map((entry) => ({ repositoryId: entry.repositoryId, number: entry.number, headSha: entry.headSha!, state: "open" as const })));
    };
    expect(await owedAfterPass(true)).toBeUndefined();
    const half = w.prompts.length;
    await w.registerApi();
    expect(await owedAfterPass(false)).toMatchObject({ level: "standard", state: "reviewing" });
    expect(await owedAfterPass(true)).toBeUndefined();
    const whole = w.prompts.slice(half);
    expect(whole.length).toBeGreaterThan(0);
    expect(whole.every((prompt) => prompt.includes("API_TEST_ASSERTS_NOTHING"))).toBe(true);
    const settled = w.prompts.length;
    await owedAfterPass(true);
    expect(w.prompts).toHaveLength(settled);
  });
});
