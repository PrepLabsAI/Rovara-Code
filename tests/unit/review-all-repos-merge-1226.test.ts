// OP-ALLREPOS 1226 (independent review): the merge gate over a change in TWO repositories when the code host lists no file for one of them. A change in one repository with an empty list is refused already (`no_diff_files` makes it risky);
// with two, the other repository's files hide the empty list and the tier is computed from half of the change. Driven through the real press on the fake code host.
import { describe, expect, it } from "vitest";
import { FakeCodeHost, type FakeHostModel } from "@agentx/broker/fakes";
import type { ChangeRequestRef, CodeHost, HostScope } from "../../packages/contracts/src/index.js";
import { createCandidateManifest } from "../../packages/contracts/src/task-workflow-node.js";
import { prepareMerge } from "../../packages/broker/src/core/merge/index.js";
import { TASK_ID, mergeWorld, pressAsOwner, type MergeWorld } from "../support/merge-world.js";

const AT = "2026-11-09T10:00:00.000Z";

/** Two pull requests (or one), whose host lists nothing for a repository in `empty`. */
async function worldOf(repositories: string[], empty: Set<string>): Promise<MergeWorld> {
  const host = (model: FakeHostModel): CodeHost => {
    const fake = new FakeCodeHost(model);
    return Object.create(fake, {
      kind: { value: "github" },
      changedFiles: { value: async (ref: ChangeRequestRef, page: number, scope: HostScope) => ([...empty].some((name) => ref.repository.url.endsWith(`/${name}`)) ? { files: [] } : fake.changedFiles(ref, page, scope)) },
    }) as CodeHost;
  };
  const world = await mergeWorld({ codeHost: host, withoutTier: true, pullRequests: repositories.map((repositoryId, index) => ({ repositoryId, number: index + 1 })) });
  await world.seedTracking();
  await world.setWorkflow({ flow: { rulesVersion: 1, tier: { level: "small", kinds: ["code_config"], source: "diff", reasons: [], at: AT } } });
  return world;
}

/** The checks passed and the approval is at the pull request's new head, and tracking has read both. */
async function approvedAtHead(world: MergeWorld, pr: MergeWorld["prs"][number]): Promise<void> {
  pr.model.setChecks(pr.head, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: "11" }]);
  pr.model.addReview(String(pr.number), { login: "priya", state: "APPROVED" });
  await world.seedTracking();
  for (const each of world.prs) {
    const row = (await world.trackingOf(each))!;
    await world.store.put({ item: { ...row, headSha: each.head, approval: { ...(row["approval"] as object), commitId: each.head } } as never });
  }
}
/** A person pushes a sensitive file to the pull request of `repositoryId` after the checks, and it is approved at the new head. */
async function pushedRisky(world: MergeWorld, repositoryId: string): Promise<void> {
  const pr = world.prs.find((entry) => entry.repositoryId === repositoryId)!;
  pr.head = pr.model.commit(pr.model.getChangeRequest(String(pr.number)).sourceBranch, { "src/auth/session.ts": "export const session = 1;\n" });
  await approvedAtHead(world, pr);
}
/** The candidate Rovara checked: every repository changed. */
const candidateOf = (world: MergeWorld) => createCandidateManifest(world.prs.map((pr) => ({ repositoryId: pr.repositoryId, commitSha: pr.head, treeSha: "9".repeat(40), baseCommitSha: pr.model.headOf("main") })));
const press = async (world: MergeWorld): Promise<string> => {
  try { return (await pressAsOwner(world.deps, await prepareMerge(world.deps, { taskId: TASK_ID, requestId: world.requestId() }))).status; } catch (error) { return (error as Error).message; }
};
const states = (world: MergeWorld): string[] => world.prs.map((pr) => pr.model.getChangeRequest(String(pr.number)).state);

describe("the merge gate, with a repository the code host lists no file for", () => {
  it("one repository: refused (as on every release so far)", async () => {
    const world = await worldOf(["app"], new Set(["app"]));
    await world.setWorkflow({ candidate: candidateOf(world) });
    expect(await press(world)).not.toBe("MERGED");
    expect(states(world)).toEqual(["open"]);
  });

  it("two repositories, every file listed: a sensitive push to the second is refused", async () => {
    const world = await worldOf(["app", "jobs"], new Set());
    await world.setWorkflow({ candidate: candidateOf(world) });
    await pushedRisky(world, "jobs");
    expect(await press(world)).toContain("src/auth/session.ts");
    expect(states(world)).toEqual(["open", "open"]);
  });

  it("two repositories, the host lists nothing for the second at the press: the same sensitive push must not merge", async () => {
    const empty = new Set(["jobs"]);
    const world = await worldOf(["app", "jobs"], empty);
    await world.setWorkflow({ candidate: candidateOf(world) });
    await pushedRisky(world, "jobs");
    expect(await press(world)).not.toBe("MERGED");
    expect(states(world)).toEqual(["open", "open"]);
    // And once the host lists it, the refusal is the ordinary one: the empty answer left nothing behind that lets it through.
    empty.clear();
    expect(await press(world)).not.toBe("MERGED");
  });

  // The guard of any rule for the case above: a repository whose change was taken out again has a truly empty pull request (its head holds the base's own tree), and that must not block the merge for good.
  it("two repositories, the second's change taken out again (its head is the base's tree): merges", async () => {
    const world = await worldOf(["app", "jobs"], new Set());
    const jobs = world.prs[1]!;
    jobs.head = jobs.model.commit(jobs.model.getChangeRequest(String(jobs.number)).sourceBranch, { "src/a.ts": null });
    expect(jobs.model.revision(jobs.head).tree).toBe(jobs.model.revision(jobs.model.headOf("main")).tree);
    await approvedAtHead(world, jobs);
    await world.setWorkflow({ candidate: candidateOf(world) });
    expect(await press(world)).toBe("MERGED");
  });
});
