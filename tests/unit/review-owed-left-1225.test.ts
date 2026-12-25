// OP-MUSTFIX 1225, part 3 (the leftovers of OP-REPOS): (L1) a final proof of a task with a pull request ended is not kept while a review call is in flight (its claim stands): the proof read then says "Couldn't check" for a review whose answer is
// about to land, and the kept copy would keep saying it for up to STORED_PROOF_MAX_AGE_MS after the answer lands. (L2) the once-only mark of the rewrite an end makes (`descriptionEndMarked`) is cleared when every pull request is open
// again, so a later end is marked and rewritten again.
import { describe, expect, it } from "vitest";
import { TEST_REQUIREMENT_WORDS, change } from "@agentx/contracts";
import { TEST_REVIEW_CLAIM_STALE_MS, testReviewClaimKey } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { answersFine, CODE, world, type Shape, type World } from "../support/review-owed-world-1225.js";
import { keepTask, standing, storedProof } from "../support/review-owed-stored-1225.js";
import { twoRepos, type PullRequestState } from "../support/review-owed-repos-1225.js";

const TWO: Shape = { checks: 2, tree: "flat", tag: "detail", page: false };
const MINUTE = 60_000;

async function severalWorld(states: readonly [PullRequestState, PullRequestState], initialText = "") {
  const w = await world(answersFine, { shape: TWO });
  const repos = await twoRepos(w, states, initialText);
  await keepTask(w);
  return { w, ...repos };
}
const claimOf = async (w: World) => testReviewClaimKey((await workspaceKeys(w.deps, w.task.workspaceId)).workspaceKey, CODE.digest, "proposed-1");
const putClaim = async (w: World, ageMs = 0) => w.store.put({ item: { ...(await claimOf(w)), entityType: "TEST_REVIEW_CLAIM", taskId: w.task.taskId, token: "t", claimedAt: w.now() - ageMs } });

describe("L1: no final proof is kept for an ended task while a review call is in flight", () => {
  // Kills: the copy made while the claim stands (the pass read "Couldn't check" for a review being asked now); the copy is made once nothing is in flight.
  it("a task with a pull request merged and another open: not kept while a review claim stands, kept (and read back) once it is given back", async () => {
    const { w } = await severalWorld(["MERGED", "OPEN"]);
    await putClaim(w);
    const during = await standing(w);
    expect(during?.ask.state, "the reading itself is unchanged").toBe("could_not_check");
    expect(await storedProof(w), "nothing is kept while a call is in flight").toBeUndefined();
    await w.store.delete({ key: await claimOf(w) });
    await standing(w);
    const kept = await storedProof(w);
    expect(kept, "kept once nothing is in flight").toBeDefined();
    expect(JSON.stringify(kept)).not.toContain(TEST_REQUIREMENT_WORDS.review_not_asked);
    // The next pass reads the copy: one record, as before.
    expect((await standing(w))?.ask.state).toBe("could_not_check");
  });

  // Kills: a claim left by an asker that stopped holding the final proof back for as long as the store keeps it (a day): past its own limit it is ignored, as the next asker ignores it.
  it("a claim older than its own limit (left by an asker that stopped) does not stop the copy; a younger one does", async () => {
    const { w } = await severalWorld(["MERGED", "OPEN"]);
    await putClaim(w, TEST_REVIEW_CLAIM_STALE_MS - 1_000);
    await standing(w);
    expect(await storedProof(w), "a claim still inside its limit holds").toBeUndefined();
    await putClaim(w, TEST_REVIEW_CLAIM_STALE_MS + 1_000);
    await standing(w);
    expect(await storedProof(w), "a stale claim is ignored").toBeDefined();
  });

  // Kills: an extra read on the normal path: a task with no pull request ended never asks for a claim, and a copy that is read back asks no more than it did.
  it("a task with no pull request ended makes no claim read, kept or read back", async () => {
    const { w } = await severalWorld(["OPEN", "OPEN"]);
    const queries: string[] = [];
    const store = w.store as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const real = store.query.bind(store);
    store.query = (...args: unknown[]) => { queries.push(JSON.stringify(args[0])); return real(...args); };
    await standing(w);
    await standing(w);
    expect(queries.filter((query) => query.includes("TEST_REVIEW_CLAIM"))).toEqual([]);
  });

  it("a claim read that fails keeps nothing (never a copy made blind), and the proof is read as it is", async () => {
    const { w } = await severalWorld(["MERGED", "OPEN"]);
    const store = w.store as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const real = store.query.bind(store);
    store.query = (...args: unknown[]) => (JSON.stringify(args[0]).includes("TEST_REVIEW_CLAIM") ? Promise.reject(new Error("injected")) : real(...args));
    expect((await standing(w))?.ask.state).toBe("could_not_check");
    expect(await storedProof(w)).toBeUndefined();
  });
});

describe("L2: the once-only mark of the rewrite an end makes is cleared when every pull request is open again", () => {
  const markOf = async (w: World) => (await w.store.get(verifiedFilesKey((await workspaceKeys(w.deps, w.task.workspaceId)).workspaceKey, CODE.digest)))?.["descriptionEndMarked"];
  // Kills: the mark staying for good: a pull request closed, reopened, then merged again was never marked, and its text kept the words written while the rows read "being reviewed".
  it("marked while one is merged, cleared when all are open again, marked and rewritten again at the next end", async () => {
    const { w, setState, writes, bodies } = await severalWorld(["MERGED", "OPEN"], "Rovara's test is being reviewed");
    await w.mergeJob();
    expect(await markOf(w), "marked at the end").toBe(true);
    const first = writes.length;
    expect(first, "the open one's text was rewritten").toBeGreaterThan(0);
    setState("fx-web", "OPEN");
    await keepTask(w);
    await w.mergeJob();
    expect(await markOf(w), "all open again: cleared").toBeUndefined();
    // Reopened and read by the reviews again, the open one's text said "being reviewed" once more, as Rovara wrote it (the host and Rovara's own record agree: no person edited it).
    const BEING = "Rovara's test is being reviewed";
    bodies.set("fx-api", BEING);
    await w.store.update({ key: { pk: w.workspace.pk, sk: "PULL_REQUEST#fx-api#0000000002" }, ops: [change.set("body", BEING)] });
    w.advance(MINUTE);
    setState("fx-web", "MERGED");
    await keepTask(w);
    await w.mergeJob();
    expect(await markOf(w), "marked again at the next end").toBe(true);
    expect(writes.length, "and its text rewritten again").toBeGreaterThan(first);
    expect(bodies.get("fx-api"), "no longer says it is being reviewed").not.toMatch(/being reviewed/iu);
  });

  it("stays while one is still ended, and a row never marked is not touched", async () => {
    const { w, setState } = await severalWorld(["MERGED", "OPEN"], "Rovara's test is being reviewed");
    await w.mergeJob();
    setState("fx-api", "CLOSED");
    await keepTask(w);
    await w.mergeJob();
    expect(await markOf(w), "ended pull requests only: the mark stands").toBe(true);
    const open = await severalWorld(["OPEN", "OPEN"]);
    await open.w.mergeJob();
    expect(await markOf(open.w)).toBeUndefined();
  });
});
