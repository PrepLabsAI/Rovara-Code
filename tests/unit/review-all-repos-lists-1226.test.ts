// OP-ALLREPOS 1226 (third round): the file list of a changed repository is (a) in hand, (b) CONFIRMED truly empty, or (c) not known yet, and every place that builds a list answers it the same way (`fileListsOf`): the merge job's verify, the
// sweep, the tier checks (grown and lighter flow), the merge gate. (b) is only ever the head holding the tree of its base branch NOW, never the empty list alone, and never the recorded base. Each test runs the real path.
import { describe, expect, it } from "vitest";
import { FakeCodeHost, type FakeHostModel } from "@agentx/broker/fakes";
import type { ChangeRequestRef, CodeHost, HostScope } from "../../packages/contracts/src/index.js";
import { createCandidateManifest } from "../../packages/contracts/src/task-workflow-node.js";
import { verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { VERIFIED_FILES_KEPT_MAX, verifiedReadCovers } from "../../packages/broker/src/core/build-step/repository-coverage.js";
import { lookOfRow } from "../../packages/broker/src/core/build-step/verified-files.js";
import { testReviewsKey } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { runTierChecks } from "../../packages/broker/src/core/build-step/tier-checks.js";
import { tierGate } from "../../packages/broker/src/core/merge/merge.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { ORG, mergeWorld } from "../support/merge-world.js";
import { API, TWO, WEB, twoRepoWorld, type TwoRepoWorld } from "../support/all-repos-1226.js";
import { keepTask } from "../support/review-owed-stored-1225.js";
import { HEAD } from "../support/review-owed-world-1225.js";

const RECORDED = "6".repeat(40);
const MOVED = "4".repeat(40);
const minutes = async (w: TwoRepoWorld, count: number): Promise<void> => { for (let index = 0; index < count; index += 1) await w.minute(); };
const hostOf = (w: TwoRepoWorld): Record<string, unknown> => (w.deps as unknown as { codeHosts: { require(kind: string, name: string): Record<string, unknown> } }).codeHosts.require("code-host", "fake");
const rowOf = (w: TwoRepoWorld) => w.store.get(verifiedFilesKey(w.workspace, TWO.digest));
/** The second repository's pull request lists no file; `trees` says what the host holds at each revision (the base branch's head now is `MOVED`; the recorded base is `RECORDED`). */
function emptyApi(w: TwoRepoWorld, trees: Record<string, string>): void {
  const host = hostOf(w);
  const usual = host["changedFiles"] as (ref: unknown) => Promise<unknown>;
  host["changedFiles"] = async (ref: unknown) => (JSON.stringify(ref).includes(`acme/${API}`) ? { files: [] } : usual(ref));
  host["baseBranchHead"] = async () => MOVED;
  host["tree"] = async (_ref: unknown, revision: string) => trees[revision] ?? `other-${revision}`;
}
const TRULY_EMPTY = { [HEAD]: "T", [MOVED]: "T", [RECORDED]: "U" };
const NOT_SHOWN = { [HEAD]: "T", [MOVED]: "V", [RECORDED]: "T" };
/** A kept list of the first repository's files that names both repositories (the sweep's own question is then only the host's list of the second). */
const wholeNamedRow = (w: TwoRepoWorld) => w.store.put({ item: { ...verifiedFilesKey(w.workspace, TWO.digest), entityType: "VERIFIED_FILES", candidateDigest: TWO.digest, complete: true, verifiedAt: new Date(w.now()).toISOString(), files: [{ repository: WEB, path: "test/status.test.ts", added: 6, removed: 0, status: "added", created: true }], testReviewsByPass: true, repositories: [WEB, API] } });

describe("verify and sweep: the second repository's pull request lists no file", () => {
  it("truly empty (its head holds its base's tree): verified as the first repository's files, naming both, reviewed once, Proven, and not asked again", async () => {
    const w = await twoRepoWorld();
    emptyApi(w, TRULY_EMPTY);
    await w.registerApi();
    await minutes(w, 5);
    expect(await rowOf(w)).toMatchObject({ complete: true, repositories: [WEB, API] });
    expect(w.reviewPrompts()).toHaveLength(1);
    expect(w.reviewPrompts()[0]).not.toContain(`[${API}]`);
    const s = await w.surfaces();
    expect(s.results["1.1"]).toBe("proven");
    expect(s.held).toBe(0);
    const asked = w.prompts.length;
    await minutes(w, 5);
    expect(w.prompts).toHaveLength(asked);
  });

  it("the base it is held against is the base branch NOW, never the recorded base: a head that holds only the recorded base's tree is not shown empty (the base's changes may have been undone in it)", async () => {
    const w = await twoRepoWorld();
    emptyApi(w, NOT_SHOWN);
    await w.registerApi();
    await minutes(w, 5);
    expect(await rowOf(w)).toBeUndefined();
    expect(w.prompts).toEqual([]);
    expect((await w.surfaces()).ready).toBe(false);
  });

  it("a host that cannot say what the base holds: not known, read again (nothing kept or asked)", async () => {
    const w = await twoRepoWorld();
    emptyApi(w, TRULY_EMPTY);
    hostOf(w)["tree"] = async () => { throw new Error("the host did not answer"); };
    await w.registerApi();
    await minutes(w, 4);
    expect(await rowOf(w)).toBeUndefined();
    expect(w.prompts).toEqual([]);
  });

  // Kills: the sweep's own read (`hostDiffOf`) answering "not known" for a truly empty repository (no review asked, for ever), or "empty" for any empty list.
  it("the sweep alone: truly empty is asked on the first repository's tests; not shown is asked of nothing", async () => {
    const empty = await twoRepoWorld();
    emptyApi(empty, TRULY_EMPTY);
    await empty.registerApi();
    await wholeNamedRow(empty);
    for (let index = 0; index < 3; index += 1) await empty.pass();
    expect(empty.reviewPrompts()).toHaveLength(1);
    const unknown = await twoRepoWorld();
    emptyApi(unknown, NOT_SHOWN);
    await unknown.registerApi();
    await wholeNamedRow(unknown);
    for (let index = 0; index < 3; index += 1) await unknown.pass();
    expect(unknown.prompts).toEqual([]);
  });
});

describe("the tier checks (grown flow and lighter flow) over a pull request that lists no file", () => {
  async function grown(trees: Record<string, string>, flow: (at: string) => Record<string, unknown>) {
    const w = await twoRepoWorld({ decide: () => JSON.stringify({ findings: [] }) });
    hostOf(w)["commitParents"] = async () => [RECORDED];
    emptyApi(w, trees);
    const at = new Date(w.now()).toISOString();
    Object.assign(w.task.workflow as unknown as Record<string, unknown>, {
      reviewBase: [WEB, API].map((repositoryId) => ({ repositoryId, baseCommitSha: RECORDED, originalHeadSha: HEAD })),
      flow: { rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at, headSha: HEAD }, quickChecks: [], ...flow(at) },
    });
    await w.registerApi();
    await keepTask(w);
    return w;
  }
  const grownFlow = (at: string) => ({ grewAfterBuild: { from: "small", to: "standard", at } });
  const runs = async (w: TwoRepoWorld): Promise<string[]> => ((await readTask(w.deps, w.task.taskId))!.workflow!.flow?.quickChecks ?? []).map((check) => /runs=\d+/u.exec(check.detail ?? "")?.[0] ?? "");

  it("truly empty: reviewed as on the first repository's files, recorded", async () => {
    const w = await grown(TRULY_EMPTY, grownFlow);
    expect(await runTierChecks(w.deps, (await readTask(w.deps, w.task.taskId))!)).toBe("checked");
    expect(w.prompts.length).toBeGreaterThan(0);
  });

  it("not shown: no review is asked; one run is recorded, the next only after the existing wait, each later one by the same limit", async () => {
    const w = await grown(NOT_SHOWN, grownFlow);
    const pass = async () => runTierChecks(w.deps, (await readTask(w.deps, w.task.taskId))!);
    expect(await pass()).toBe("unavailable");
    expect(await runs(w)).toEqual(["runs=1"]);
    w.advance(60_000);
    expect(await pass()).toBe("unavailable");
    expect(await runs(w)).toEqual(["runs=1"]);
    for (let day = 0; day < 4; day += 1) { w.advance(24 * 3_600_000); await pass(); }
    expect(await runs(w)).toEqual(["runs=3"]);
    expect(w.prompts).toEqual([]);
  });

  it("the lighter flow: truly empty is reviewed as on the first repository's files; not shown asks nothing and records nothing", async () => {
    const light = (at: string) => ({ skippedSteps: ["plan_check"], tier: { level: "small", kinds: ["code_config"], source: "diff", reasons: [], at, headSha: HEAD } });
    const empty = await grown(TRULY_EMPTY, light);
    expect(await runTierChecks(empty.deps, (await readTask(empty.deps, empty.task.taskId))!)).not.toBe("unavailable");
    expect(empty.prompts.length).toBeGreaterThan(0);
    const unknown = await grown(NOT_SHOWN, light);
    for (let index = 0; index < 3; index += 1) expect(await runTierChecks(unknown.deps, (await readTask(unknown.deps, unknown.task.taskId))!)).toBe("unavailable");
    expect(unknown.prompts).toEqual([]);
    expect(await runs(unknown)).toEqual([]);
  });
});

describe("a finished task and a kept list cut at the limit", () => {
  it("a task that ended over a row of the first repository's files only (no field) reads Couldn't check, never Proven", async () => {
    const w = await twoRepoWorld();
    await w.registerApi();
    await minutes(w, 5);
    expect((await w.surfaces()).results["1.1"]).toBe("proven");
    const { repositories: _repositories, ...row } = (await rowOf(w))! as Record<string, unknown>;
    void _repositories;
    await w.store.put({ item: { ...row, files: (row["files"] as Array<{ repository: string }>).filter((file) => file.repository === WEB) } as never });
    expect(await w.store.get(testReviewsKey(w.workspace, TWO.digest))).toBeDefined();
    w.ended("merged");
    await keepTask(w);
    const s = await w.surfaces();
    expect(Object.values(s.results)).not.toContain("proven");
    expect(Object.values(s.reasons)).toEqual(["review_not_checked", "review_not_checked", "review_not_checked"]);
  });

  // Kills: a kept row handed to the proof (the sweeps, the end's text rewrite) as a list when it is the first repository's alone: a documents-only first repository would make the whole change "content only".
  it("a row in hand is looked at with the whole change: a half list is missing, a whole one found, a one-repository task's as it always was", () => {
    const row = (repositories?: string[]) => ({ files: [{ repository: WEB, path: "README.md" }], complete: true, ...(repositories === undefined ? {} : { repositories }) });
    const workflow = { candidate: TWO, pullRequests: [] };
    expect(lookOfRow(row(), workflow)).toEqual({ state: "missing" });
    expect(lookOfRow(row([WEB, API]), workflow).state).toBe("found");
    expect(lookOfRow(row()).state).toBe("found");
    expect(lookOfRow(row(), { candidate: createCandidateManifest([TWO.repositories[0]!]), pullRequests: [] }).state).toBe("found");
  });

  it("a row with no field is read as cut only at the limit: one file short of it, it is the first repository's alone", () => {
    const row = (count: number) => ({ read: { files: Array.from({ length: count }, (_entry, index) => ({ repository: WEB, path: `src/f${String(index)}.ts` })) as never, complete: true } });
    const workflow = { candidate: TWO, pullRequests: [] };
    expect(verifiedReadCovers(row(VERIFIED_FILES_KEPT_MAX - 1), workflow)).toBe(false);
    expect(verifiedReadCovers(row(VERIFIED_FILES_KEPT_MAX), workflow)).toBe(true);
    expect(verifiedReadCovers({ ...row(VERIFIED_FILES_KEPT_MAX), repositories: [WEB] }, workflow)).toBe(false);
  });
});

describe("the merge gate: a repository still being merged whose list is not known; one already merged is out of it", () => {
  async function worldOf(listed: (repository: string) => boolean) {
    const host = (model: FakeHostModel): CodeHost => {
      const fake = new FakeCodeHost(model);
      return Object.create(fake, { kind: { value: "github" }, changedFiles: { value: async (ref: ChangeRequestRef, page: number, scope: HostScope) => (listed(ref.repository.url.split("/").at(-1)!) ? fake.changedFiles(ref, page, scope) : { files: [] }) } }) as CodeHost;
    };
    const world = await mergeWorld({ codeHost: host, withoutTier: true, pullRequests: ["app", "jobs"].map((repositoryId, index) => ({ repositoryId, number: index + 1 })) });
    await world.seedTracking();
    const at = "2026-11-09T10:00:00.000Z";
    await world.setWorkflow({ flow: { rulesVersion: 1, tier: { level: "small", kinds: ["code_config"], source: "diff", reasons: [], at } }, candidate: createCandidateManifest(world.prs.map((pr) => ({ repositoryId: pr.repositoryId, commitSha: pr.head, treeSha: "9".repeat(40), baseCommitSha: pr.model.headOf("main") }))) });
    const targets = await Promise.all(world.prs.map(async (pr) => { const home = (await world.host.repository("web", 1, pr.repositoryId, ORG))!; return { host: home.codeHost, repositoryId: pr.repositoryId, repositoryUrl: home.url, number: pr.number, headSha: pr.head }; }));
    return { world, targets };
  }
  const gate = async (w: Awaited<ReturnType<typeof worldOf>>, only: string[]) => tierGate(w.world.deps, (await w.world.task()) as never, w.targets.filter((target) => only.includes(target.repositoryId)), w.world.host.scope(ORG), "small");

  it("the app already merged (only the jobs repository is read), its list given: the gate does not hold it for the app's files", async () => {
    const w = await worldOf(() => true);
    await expect(gate(w, ["jobs"])).resolves.toBeUndefined();
  });

  it("a list the host gives none of, for a repository still to merge, is refused in the existing words and nothing is recorded; given, it passes", async () => {
    let given = false;
    const w = await worldOf((repository) => repository !== "jobs" || given);
    const before = JSON.stringify((await w.world.task()).workflow?.flow);
    await expect(gate(w, ["app", "jobs"])).rejects.toThrow("couldn't read the changed files from the code host just now");
    await expect(gate(w, ["jobs"])).rejects.toThrow("couldn't read the changed files from the code host just now");
    expect(JSON.stringify((await w.world.task()).workflow?.flow)).toBe(before);
    given = true;
    // Given, it is the ordinary gate (the two repositories together are more than one module): the unreadable words are gone.
    const ordinary = await gate(w, ["app", "jobs"]).then(() => "", (error: Error) => error.message);
    expect(ordinary).not.toContain("couldn't read");
  });
});
