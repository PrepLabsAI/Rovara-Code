// Owner DEC 254zzz104: the merge core's seams for one company's runtime on the hosted install (aws/hosted-merge-deps.ts). Every seam answers for THIS company only, readiness needs PASSED checks, the base
// branch is Rovara's own record, and an install without a CI mode reader builds nothing (the route then says merging is not set up).
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CODE_SETTINGS, EMPTY_PROOF, mergeTrackingKey, type OrgId, type ProofSummary } from "@agentx/contracts";
import { proofSummaryOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import type * as RequirementProof from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { hostedMergeDependencies, HOSTED_MERGE_SETTINGS_REFUSED } from "../../packages/broker/src/aws/hosted-merge-deps.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";

// The proof read is the real one unless a test gives one (`mockResolvedValueOnce`).
vi.mock("../../packages/broker/src/core/build-step/requirement-proof.js", async (original) => {
  const real = await original<typeof RequirementProof>();
  return { ...real, proofSummaryOfTask: vi.fn(real.proofSummaryOfTask) };
});

const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId, B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const TASK = "11111111-2222-4333-8444-555555555555";

function build(options: { ciMode?: false; policyHook?: boolean; mergeWait?: (task: unknown) => string | undefined; audit?: unknown } = {}) {
  const store = new MemoryDocumentStore();
  const settingsAsked: string[] = [];
  const projectsAsked: string[] = [];
  const registry = { require: (point: string) => ({ point, capabilities: {} }), get: () => undefined, names: () => [] } as never;
  const runtime = {
    companyId: A, services: {},
    flow: { deps: { store, companyId: A, audit: { stage: () => [], record: async () => undefined }, projects: { revision: async (project: string) => { projectsAsked.push(project); return undefined; } }, ...(options.mergeWait === undefined ? {} : { secondReview: { mergeWait: options.mergeWait } }) } },
    ...(options.ciMode === false ? {} : { ciReporting: { honest: true, ciMode: async () => "their_ci_fix" } }),
  } as never;
  const deps = () => hostedMergeDependencies({ runtime, registry, settings: { read: async (orgId: OrgId, project: string) => { settingsAsked.push(`${orgId}/${project}`); return { ...DEFAULT_CODE_SETTINGS, mergeMethod: "merge" }; } }, defaults: DEFAULT_CODE_SETTINGS, now: () => 1_000, policyHook: options.policyHook === true, taskPeople: { documentClient: { send: async () => ({}) }, tableName: "state" }, ...(options.audit === undefined ? {} : { audit: options.audit as never }) });
  return { store, deps, settingsAsked, projectsAsked };
}

describe("hosted merge dependencies", () => {
  it("needs passed checks and keeps every seam to its own company", async () => {
    const { store, deps, settingsAsked, projectsAsked } = build();
    const d = deps();
    expect(d.requirePassingCi).toBe(true);
    expect(await d.host.repository("web", 1, "app", B)).toBeUndefined();
    // Another company's repository is never even looked up in this company's projects.
    expect(projectsAsked).toEqual([]);
    expect(await d.host.repository("web", 1, "app", A)).toBeUndefined();
    expect(projectsAsked).toEqual(["web"]);
    await expect(d.settings.read(B, "web")).rejects.toThrow(HOSTED_MERGE_SETTINGS_REFUSED);
    expect((await d.settings.read(A, "web")).mergeMethod).toBe("merge");
    expect(settingsAsked).toEqual([`${A}/web`]);
    expect(d.host.scope(A)).toEqual({ orgId: A });
    await store.put({ item: { ...taskKey(TASK), taskId: TASK, companyId: B, project: "web", startingRevision: 1, workspaceId: "ws", ownerKey: "o", developerId: "d" } });
    expect(await d.host.loadTask(TASK)).toBeUndefined();
    await store.put({ item: { ...taskKey(TASK), taskId: TASK, companyId: A, project: "web", startingRevision: 1, workspaceId: "ws", ownerKey: "o", developerId: "d" } });
    expect(await d.host.loadTask(TASK)).toMatchObject({ taskId: TASK, orgId: A });
  });

  it("a branch the host needs up to date makes the task's tracking row due now", async () => {
    const { store, deps } = build();
    await store.put({ item: { ...recoveryRowKey(TASK), kind: "tracking", taskId: TASK, nextAttemptAt: 99_999, quiet: 3 } });
    await deps().host.requireSyncForMerge!({ taskId: TASK } as never);
    expect(await store.get(recoveryRowKey(TASK))).toMatchObject({ nextAttemptAt: 1_000, quiet: 0 });
  });

  it("a person's Merge press on a branch that is behind makes a FAILING tracking row due now (never delayed by its backoff)", async () => {
    const { store, deps } = build();
    await store.put({ item: { ...recoveryRowKey(TASK), kind: "tracking", taskId: TASK, nextAttemptAt: 900_000, attempts: 3, lastAttemptAt: 1_000, quiet: 3 } });
    await deps().host.requireSyncForMerge!({ taskId: TASK } as never);
    expect(await store.get(recoveryRowKey(TASK))).toMatchObject({ nextAttemptAt: 1_000, quiet: 0 });
  });

  it("builds nothing while the install has a company rules service (it is asked only at an approver's verdict)", () => {
    expect(() => build({ policyHook: true }).deps()).toThrow();
  });

  it("the second review's wait reads the task's own opinion and acknowledgements, and the merge order seam is wired", async () => {
    const seen: unknown[] = [];
    const { store, deps } = build({ mergeWait: (task) => { seen.push(task); return "wait"; } });
    await store.put({ item: { ...taskKey(TASK), taskId: TASK, companyId: A, project: "web", startingRevision: 1, workspaceId: "ws", ownerKey: "o", developerId: "d", secondOpinion: { status: "did_not_run" }, secondReviewAcknowledged: ["k"] } });
    const d = deps();
    const task = await d.host.loadTask(TASK);
    expect(d.mergeWait!(task!)).toBe("wait");
    expect(seen[0]).toMatchObject({ secondOpinion: { status: "did_not_run" }, secondReviewAcknowledged: ["k"] });
    expect(typeof d.repositoryEdges).toBe("function");
  });

  it("builds nothing without the runtime's CI mode reader", () => {
    expect(() => build({ ciMode: false }).deps()).toThrow();
  });

  // Owner 12-12: the merge door itself reads whether a pull request sits in a repository with no CI, so a press from any surface asks the tick for a check that gave no verdict and covers no requirement.
  describe("the proof the press reads names a no-CI repository's unchecked checks", () => {
    const broken: ProofSummary = { ...EMPTY_PROOF, requirements: [{ id: "1", text: "It works", status: "proven", state: "proven", provenBy: "test", evidence: [{ kind: "check", label: "unit test", link: "" }] }], checks: [{ name: "The test suite", result: "could_not_run", reason: "missing DATABASE_URL", link: "", coversNoRequirement: true }] };
    const pr = (repositoryId: string, number: number) => ({ repositoryId, number, url: `https://github.com/acme/${repositoryId}/pull/${String(number)}`, headSha: "a".repeat(40), required: true, state: "OPEN" });
    const tracking = (repositoryId: string, number: number, ci: "none" | "passing") => ({
      ...mergeTrackingKey(TASK, repositoryId, number), entityType: "MERGE_TRACKING", orgId: A, taskId: TASK, repositoryId, number, headSha: "a".repeat(40), draft: false, state: "open", baseBranch: "main", ci, ciBasis: "all_checks",
      checksEverSeen: ci === "passing", failingChecks: [], review: "not_requested", branch: "up_to_date", headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-11-09", count: 0 }, version: 1, decisionDigest: "d".repeat(64), observedAt: "2026-11-09T10:00:00.000Z",
    });
    const standingWith = async (cis: Array<"none" | "passing">) => {
      const { store, deps } = build();
      const prs = cis.map((_, index) => pr(`repo${String(index)}`, index + 1));
      await store.put({ item: { ...taskKey(TASK), taskId: TASK, companyId: A, project: "web", startingRevision: 1, workspaceId: "ws", ownerKey: "o", developerId: "d", workflow: { definitionVersion: "1.1.0", stage: "WAIT_FOR_MERGE", state: "WAITING", revision: 3, candidate: { digest: "c" }, pullRequests: prs } } });
      for (const [index, ci] of cis.entries()) await store.put({ item: tracking(`repo${String(index)}`, index + 1, ci) });
      vi.mocked(proofSummaryOfTask).mockResolvedValueOnce(broken);
      return deps().proofStanding!({ taskId: TASK } as never);
    };

    it("no CI: the check is a line on the tick", async () => {
      expect(await standingWith(["none"])).toEqual({ couldNotCheck: 0, failed: 0, uncheckedChecks: ["The test suite couldn't run (missing DATABASE_URL)."] });
    });
    it("a task across a repository with CI and one without still asks (Rovara's checks are all the second has)", async () => {
      expect((await standingWith(["passing", "none"]))?.uncheckedChecks).toHaveLength(1);
    });
    it("with CI: the check is not named, but every requirement proven with a check that gave no result still asks the one tick (the merge gate)", async () => {
      expect(await standingWith(["passing"])).toEqual({ couldNotCheck: 0, failed: 0, noResultChecks: 1 });
    });
  });
});
