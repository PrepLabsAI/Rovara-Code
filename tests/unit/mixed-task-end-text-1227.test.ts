// OP-FIX-PROOFWORDS 1227 (item 3): a task with one pull request ended and another open has the open one's text rewritten once with the end's reading (`rewriteTextsOfMixedTask`, the row's `descriptionEndMarked`).
// The mark said "done" whatever was read: a pass whose reading of the proof failed marked the row and owed nothing, so the open pull request kept the words written while a review was owed, for good; and a mark made
// before the end's reading covered page and picture checks (a row marked in the first release of the rewrite) never owed those texts.
import { describe, expect, it } from "vitest";
import { change, when } from "@agentx/contracts";
import { answersFine, CODE, world, type Shape } from "../support/review-owed-world-1225.js";
import { keepTask } from "../support/review-owed-stored-1225.js";
import { twoRepos, type PullRequestState } from "../support/review-owed-repos-1225.js";
import { verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";

const TWO: Shape = { checks: 2, tree: "flat", tag: "detail", page: false };
const WAS = "Rovara wrote this while the test was being reviewed (Rovara's test is being reviewed).";
const MINUTE = 60_000;

async function mixedWorld(states: readonly [PullRequestState, PullRequestState]) {
  const w = await world(answersFine, { shape: TWO });
  const repos = await twoRepos(w, ["OPEN", "OPEN"], WAS);
  await keepTask(w);
  const workflow = w.task.workflow as unknown as { pullRequests: Array<{ state: string }> };
  workflow.pullRequests.forEach((entry, index) => { entry.state = states[index]!; });
  await keepTask(w);
  const row = async () => (await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))!;
  const ticks = async (count: number) => { for (let tick = 0; tick < count; tick += 1) { await w.mergeJob(); w.advance(MINUTE); } };
  return { w, ...repos, row, ticks };
}

describe("a mixed task's open text catches up with the end, whatever the first pass could read", () => {
  it("a pass whose reading of the proof failed marks nothing and owes nothing: the next pass that reads writes the text", async () => {
    const { w, bodies, writes, row, ticks } = await mixedWorld(["MERGED", "OPEN"]);
    const designReview = (w.deps as unknown as { designReview: { proofContext: () => Promise<unknown> } }).designReview;
    const good = designReview.proofContext;
    designReview.proofContext = async () => { throw new Error("the proof's record is not readable"); };
    await ticks(3);
    // Nothing was written from a reading that failed, and the row is not marked done.
    expect(writes).toEqual([]);
    expect((await row())["descriptionEndMarked"]).toBeUndefined();
    designReview.proofContext = good;
    await ticks(3);
    expect(writes).toEqual(["fx-api"]);
    expect(bodies.get("fx-api")).not.toMatch(/being reviewed/iu);
    expect(bodies.get("fx-api")).toContain("couldn't check");
    expect(bodies.get("fx-web")).toBe(WAS);
  });
  it("a row marked by the first release of the rewrite (no rule on it) is read again once, and its text is written", async () => {
    const { w, bodies, writes, row, ticks } = await mixedWorld(["MERGED", "OPEN"]);
    // The first release marked the row and owed nothing for a page or picture check; its row says only that it was marked.
    await w.store.update({ key: verifiedFilesKey(w.workspace, CODE.digest), ops: [change.set("descriptionEndMarked", true), change.set("descriptionPending", [])], condition: when.present() });
    await ticks(4);
    expect(writes).toEqual(["fx-api"]);
    expect(bodies.get("fx-api")).not.toMatch(/being reviewed/iu);
    // Marked for the current reading, so no later pass reads it again or writes again.
    expect((await row())["descriptionEndMarked"]).toBe(true);
    await ticks(4);
    expect(writes).toEqual(["fx-api"]);
  });
  it("a closed pull request reopened clears the mark and its rule, and the next end is read again", async () => {
    const { w, setState, row, ticks } = await mixedWorld(["MERGED", "OPEN"]);
    await ticks(3);
    expect(await row()).toMatchObject({ descriptionEndMarked: true, descriptionEndRule: 2 });
    setState("fx-web", "OPEN");
    await keepTask(w);
    await ticks(2);
    expect((await row())["descriptionEndMarked"]).toBeUndefined();
    expect((await row())["descriptionEndRule"]).toBeUndefined();
    setState("fx-web", "CLOSED");
    await keepTask(w);
    await ticks(2);
    expect(await row()).toMatchObject({ descriptionEndMarked: true, descriptionEndRule: 2 });
  });
});
