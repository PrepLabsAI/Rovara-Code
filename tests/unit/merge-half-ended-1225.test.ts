// OP-REPOS 1225 (review): one pull request of a task merged and the host refused the other. The REAL merge (the hosted route, the merge core, its record of the merged one) runs over the REAL reading of the proof (the review-owed
// world: the hold, the ended reading, the standing): the person is told which merged and which did not, and can finish with a new press, whether the test reviews were answered or never asked.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProofSummary } from "@agentx/contracts";
import type * as RequirementProof from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { world } from "../support/merge-real-host-world.js";
import { answersFine, world as reviewWorld } from "../support/review-owed-world-1225.js";
import { twoRepos, type PullRequestState } from "../support/review-owed-repos-1225.js";

// `proofSummaryOfTask` is the only thing replaced: it answers what the review-owed world reads for pull requests in the states the merge world's task holds.
const held = vi.hoisted(() => ({ read: undefined as (() => Promise<ProofSummary>) | undefined }));
vi.mock("../../packages/broker/src/core/build-step/requirement-proof.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RequirementProof>();
  return { ...actual, proofSummaryOfTask: async (...args: Parameters<typeof actual.proofSummaryOfTask>) => held.read === undefined ? actual.proofSummaryOfTask(...args) : held.read() };
});
afterEach(() => { held.read = undefined; });

interface Readiness { ready: boolean; heads?: unknown; risk?: string; tickBasis?: string; proof?: { couldNotCheck: number; notProvenCount?: number } }
const HALF = "app merged, but docs didn't: the code host would not merge it (the host says: Required checks have not passed.). Merge it on GitHub or press Merge again.";

/** Two repositories (`app`, `docs`); the host refuses `docs` until `allow()`. */
async function halfMergeWorld(answered: boolean) {
  const w = await world("approver", ["app", "docs"]);
  await w.world.setWorkflow({ flow: { rulesVersion: 1, tier: { level: "risky", kinds: ["code_config"], source: "diff", reasons: [], at: "2026-11-09T10:00:00.000Z" } } });
  const reviews = await reviewWorld(answersFine, { shape: { checks: 2, tree: "flat", tag: "detail", page: false } });
  const repos = await twoRepos(reviews, ["OPEN", "OPEN"]);
  if (answered) await reviews.pass();
  const statesNow = async (): Promise<string[]> => ((await w.world.task()).workflow.pullRequests ?? []).map((entry) => entry.state);
  held.read = async () => {
    const [app, docs] = await statesNow();
    repos.setState("fx-web", app as PullRequestState); repos.setState("fx-api", docs as PullRequestState);
    return (await reviews.surfaces()).summary;
  };
  const docs = w.world.models.get("docs")!;
  const merge = docs.merge.bind(docs);
  let refuses = true;
  vi.spyOn(docs, "merge").mockImplementation((...args) => refuses ? { outcome: "refused", reason: "not_mergeable", hostMessage: "Required checks have not passed." } : merge(...args));
  const readiness = async () => (await w.mergeRoute("GET", "creator")).body as unknown as Readiness;
  /** A press as the web page makes it, on what it was just shown; with the tick it asks for, or without. */
  const press = async (tick: boolean) => {
    const shown = await readiness();
    const count = (shown.proof?.couldNotCheck ?? 0) + (shown.proof?.notProvenCount ?? 0);
    const answer = await w.mergeRoute("POST", "creator", { requestId: randomUUID(), expectedHeads: shown.heads, risk: shown.risk, ...(tick && count > 0 ? { acceptUnchecked: count, acceptedBasis: shown.tickBasis } : {}) });
    return { status: answer.status, message: (answer.body["error"] as { message?: string } | undefined)?.message };
  };
  const mergeOnTheHost = async (): Promise<void> => {
    w.world.models.get("app")!.merge("1", { revision: w.world.prs[0]!.head, method: "squash" });
    await w.world.setWorkflow({ pullRequests: (await w.world.task()).workflow.pullRequests!.map((entry) => entry.repositoryId === "app" ? { ...entry, state: "MERGED" } : entry) });
  };
  return { readiness, press, mergeOnTheHost, statesNow, allow: () => { refuses = false; } };
}

describe("one pull request merged, the other refused by the host", () => {
  it("every review answered: the press says which merged and which did not, and a new press finishes", async () => {
    const w = await halfMergeWorld(true);
    expect(await w.press(true)).toEqual({ status: 409, message: HALF });
    expect(await w.statesNow()).toEqual(["MERGED", "OPEN"]);
    // Still ready, nothing to tick: what was proven stays proven after the half merge.
    expect(await w.readiness()).toMatchObject({ ready: true, proof: { couldNotCheck: 0, failed: 0 } });
    expect(await w.press(true)).toEqual({ status: 409, message: HALF });
    w.allow();
    expect((await w.press(true)).status).toBe(200);
    expect(await w.statesNow()).toEqual(["MERGED", "MERGED"]);
  });

  it("the reviews were never asked (the first was merged on the host): held before, then the tick finishes, never without it", async () => {
    const w = await halfMergeWorld(false);
    expect((await w.readiness()).ready).toBe(false);
    await w.mergeOnTheHost();
    expect(await w.readiness()).toMatchObject({ ready: true, proof: { couldNotCheck: 3, failed: 0 } });
    expect((await w.press(false)).status).toBe(400);
    expect(await w.press(true)).toEqual({ status: 409, message: HALF });
    w.allow();
    expect((await w.press(true)).status).toBe(200);
    expect(await w.statesNow()).toEqual(["MERGED", "MERGED"]);
  });
});
