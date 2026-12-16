// Owner 2026-12-14: the proof-standing source the merge tracking service gives the "Rovara" Check reads the card's own facts: the proof record, whether the repository has no CI, and whether the code host's own rules hold the pull request.
// A hold, an unreadable fact and a proof that cannot be read are never green; a proven head with nothing held is.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_PROOF, ROVARA_PROOF_UNREAD, rovaraCheckOf, type ProofSummary } from "../../packages/contracts/src/index.js";
import { ORG, TASK_ID, mergeWorld, wrapStore } from "../support/merge-world.js";
import { recordTierReview } from "../../packages/broker/src/core/decisions/change-tier.js";

const proof = vi.hoisted((): { value: ProofSummary | undefined; awaitsFileList: boolean } => ({ value: undefined, awaitsFileList: false }));
vi.mock("../../packages/broker/src/core/build-step/requirement-proof.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  proofSummaryOfTask: async () => proof.value,
  readProofOfTask: async () => (proof.value === undefined ? { kind: "unread", reason: "test" } : { kind: "read", summary: proof.value }),
  proofCountAwaitsFileList: async () => proof.awaitsFileList,
}));
const { createStandingFactsSource } = await import("../../packages/broker/src/services/rovara-check.js");
const { computeMergeStanding } = await import("../../packages/broker/src/core/merge/merge-standing.js");
/**
 * Batch A L1: the facts source (the card's own readers) and the one computation now make the standing the Check shows; this is the proof part of it, as the old proof-standing source answered (a read that fails, or a
 * proof not read yet, is no standing: read here as `ROVARA_PROOF_UNREAD`, which the pass never writes as a result).
 */
const createProofStandingSource = (flow: Parameters<typeof createStandingFactsSource>[0]) => async (input: { task: Parameters<ReturnType<typeof createStandingFactsSource>>[0]; repositoryId?: string; number?: number; headSha?: string }) => {
  const facts = await createStandingFactsSource(flow)(input.task).catch(() => undefined);
  const standing = facts === undefined ? undefined : computeMergeStanding({ ...facts, taskWaits: true, judged: true, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed" });
  return standing?.proof ?? ROVARA_PROOF_UNREAD;
};

const proven = (): ProofSummary => ({
  ...EMPTY_PROOF, level: "proven", checks: [],
  requirements: [{ id: "1", text: "It works", status: "proven", state: "proven", evidence: [{ kind: "check", label: "unit test", link: "" }], provenBy: "test" }],
});
const colourOf = (standing: Awaited<ReturnType<ReturnType<typeof createProofStandingSource>>>) =>
  rovaraCheckOf({ proof: standing, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: 1, nowMs: 2 }).conclusion;

async function sourceOf(seed: Parameters<Awaited<ReturnType<typeof mergeWorld>>["seedTracking"]>[0] = {}, options: { failTrackingReads?: boolean } = {}) {
  const world = await mergeWorld();
  await world.seedTracking(seed);
  await world.setWorkflow({ candidate: { digest: "c".repeat(64) } });
  const stored = (await world.store.get({ pk: `DEVTASK#${TASK_ID}`, sk: "META" }))!;
  await world.store.put({ item: { ...stored, companyId: ORG } });
  const task = await world.task();
  const store = options.failTrackingReads === true ? wrapStore(world.store, { query: async () => { throw new Error("boom"); } }) : world.store;
  const flow = { store, companyId: ORG } as never;
  const input = { task: { ...task, orgId: ORG }, repositoryId: "app", number: world.prs[0]!.number, headSha: world.prs[0]!.head };
  return { read: () => createProofStandingSource(flow)(input), world };
}

describe("the proof-standing source of the Check", () => {
  beforeEach(() => { proof.value = proven(); proof.awaitsFileList = false; });

  it("a proven head with nothing held is green", async () => {
    expect(colourOf(await (await sourceOf()).read())).toBe("success");
  });
  it.each(["needs_review", "checks_pending", "blocked", "unknown"] as const)("a head the code host holds (%s) is grey: the card says GitHub is holding it", async (hostHold) => {
    const standing = await (await sourceOf({ hostHold })).read();
    expect(standing.state).toBe("host_blocked");
    expect(colourOf(standing)).toBe("neutral");
  });
  it("a hold that is clear holds nothing", async () => {
    expect(colourOf(await (await sourceOf({ hostHold: "clear" })).read())).toBe("success");
  });
  it.each([
    ["a conflict", { branch: "conflicted" }],
    ["changes requested", { review: "changes_requested" }],
    ["a review still being asked", { review: "requested" }],
    ["a draft", { draft: true }],
    ["a pull request no longer open", { state: "closed" }],
  ] as const)("a head with %s is grey even though it was once marked ready (readyAt is kept)", async (_label, seed) => {
    const standing = await (await sourceOf({ ...seed, readyAt: new Date(0).toISOString() })).read();
    expect(standing.notReady).toBe(true);
    expect(colourOf(standing)).toBe("neutral");
    expect(rovaraCheckOf({ proof: standing, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: 1, nowMs: 2 }).title).toBe("Proven 1 of 1 by Rovara's checks, but the pull request is not ready to merge yet (a conflict, a requested change or review, or a draft) (it does not block the merge)");
  });
  // E2E-1215b: `readyAt` and the pull requests' own reading ignore a grown change's reviews (`growthOwedFor`), so a proven head could be green on GitHub while the card said "running the standard checks". Owner: green only when the card says Ready.
  it("a proven, ready head of a change that grew and still owes the higher level's reviews is grey; once they are on the record for the head, green", async () => {
    const { read, world } = await sourceOf();
    const at = new Date(0).toISOString();
    const stored = (await world.store.get({ pk: `DEVTASK#${TASK_ID}`, sk: "META" }))!;
    const flow = { ...((stored["workflow"] as { flow?: object }).flow ?? {}), rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at }, grewAfterBuild: { from: "small", to: "standard", at } };
    await world.setWorkflow({ flow });
    const owed = await read();
    expect(owed.notReady).toBe(true);
    expect(colourOf(owed)).toBe("neutral");
    await world.setWorkflow({ flow: recordTierReview(flow as never, { level: "standard", headSha: world.prs[0]!.head, findings: 0, mustFix: 0, at }) });
    const recorded = await read();
    expect(recorded.notReady).toBeUndefined();
    expect(colourOf(recorded)).toBe("success");
  });
  it("a ready pull request carries no such flag", async () => {
    expect((await (await sourceOf()).read()).notReady).toBeUndefined();
  });
  it("a proof that cannot be read, or whose count waits on the file list, is never green", async () => {
    proof.value = undefined;
    expect(colourOf(await (await sourceOf()).read())).toBe("neutral");
    proof.value = proven();
    proof.awaitsFileList = true;
    expect(colourOf(await (await sourceOf()).read())).toBe("neutral");
  });
  it("a tracking read that fails is unread, never read as 'has CI' or 'nothing held'", async () => {
    const standing = await (await sourceOf({}, { failTrackingReads: true })).read();
    expect(standing).toEqual(ROVARA_PROOF_UNREAD);
    expect(colourOf(standing)).toBe("neutral");
  });
  it("another company's task is never proven", async () => {
    const { world } = await sourceOf();
    const task = await world.task();
    const flow = { store: world.store, companyId: "org_other" } as never;
    expect(await createProofStandingSource(flow)({ task: { ...task, orgId: ORG }, repositoryId: "app", number: 1, headSha: "a".repeat(40) })).toEqual(ROVARA_PROOF_UNREAD);
  });
});
