// OP-FIX-DESCRIPTION 1227: a pull request's description follows the proof, whatever moved it. The stored proof, the Check and the page read Proven while the description kept "Not proven": the texts were rewritten only on the events that
// were thought of (a kept review, an end), and a reading that moved with no event (a new release's rules, a record that could be read again) repaired the Check and left the text. Here the proof moves by a page check's result
// alone (no review, no end), in one-repository and in several-repository tasks, in both directions.
import { describe, expect, it } from "vitest";
import { change, when } from "@agentx/contracts";
import { answersFine, CODE, FILES, HEAD, world, type Shape, type World } from "../support/review-owed-world-1225.js";
import { twoRepos } from "../support/review-owed-repos-1225.js";
import { DESCRIPTION_TRIES_MAX, verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { followDecision, followMarkAfter, FOLLOW_GREENER_MAX, FOLLOW_WINDOW_MS, bodyDigestOf, textSourceOf } from "../../packages/broker/src/core/build-step/description-source.js";
import { proofReadingOf } from "../../packages/broker/src/core/build-step/description-source.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";

const PAGE: Shape = { checks: 1, tree: "flat", tag: "detail", page: true };
const MINUTE = 60_000;
const proven = (text: string | undefined) => /\*\*Proven\*\* 3 of 3 requirements proven/u.test(text ?? "");
const lessProven = (text: string | undefined) => /\*\*Proven\*\* 1 of 3 requirements proven/u.test(text ?? "");

/** One repository: a host that keeps the text it is given, and the pull request's record with the text the host holds. */
async function oneRepo(w: World, initial = "") {
  const deps = w.deps as unknown as { codeHosts: { require(kind: string, name: string): Record<string, unknown> } };
  const host = deps.codeHosts.require("code-host", "fake");
  const state = { body: initial, writes: 0, reads: 0, failWrites: false, open: true };
  host["getChangeRequest"] = async () => { state.reads += 1; return { state: state.open ? "open" : "merged", headRevision: HEAD, body: state.body, sourceBranch: "rovara/x", targetBranch: "main", ref: { url: "https://github.com/acme/fx-web" } }; };
  host["updateChangeRequest"] = async (_ref: unknown, input: { body: string }) => { if (state.failWrites) throw new Error("the host refused"); state.body = input.body; state.writes += 1; };
  await w.store.put({ item: { ...pullRequestRecordKey(w.workspace, "fx-web", 1), entityType: "PULL_REQUEST", body: initial, repositoryId: "fx-web", number: 1 } });
  return state;
}
const ticks = async (w: World, count: number) => { for (let tick = 0; tick < count; tick += 1) { await w.mergeJob(); w.advance(MINUTE); } };
const rowOf = async (w: World) => (await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))!;

async function settledWorld() {
  const w = await world(answersFine, { shape: PAGE });
  // The reviews are asked and kept: the page check alone moves the proof from here on.
  for (let i = 0; i < 4; i += 1) await w.minute();
  return w;
}

describe("one repository: the text follows the proof in both directions, with no event but the reading moving", () => {
  it("Proven to Not proven: a text never stays greener than the proof; and back again", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await ticks(w, 3);
    expect(proven(host.body)).toBe(true);
    w.setPage("fail");
    await ticks(w, 3);
    expect(lessProven(host.body)).toBe(true);
    expect(proven(host.body)).toBe(false);
    w.setPage("pass");
    await ticks(w, 3);
    expect(proven(host.body)).toBe(true);
    expect(host.writes).toBe(3);
  });
  it("Not proven to Proven: the live case, a text kept at \"not proven\" while the stored proof reads proven", async () => {
    const w = await settledWorld();
    w.setPage("fail");
    const host = await oneRepo(w);
    await ticks(w, 3);
    expect(lessProven(host.body)).toBe(true);
    w.setPage("pass");
    await ticks(w, 3);
    expect(proven(host.body)).toBe(true);
  });
  it("a pass where nothing changed asks the code host for nothing and writes nothing to the store", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await ticks(w, 3);
    const before = { reads: host.reads, writes: host.writes, calls: w.host.calls };
    const stored = await w.writesDuring(() => ticks(w, 5));
    expect({ reads: host.reads, writes: host.writes, calls: w.host.calls }).toEqual(before);
    expect(stored).toBe(0);
  });
  it("a pull request opened before this release (no recorded source) is brought up to date once, and then left", async () => {
    const w = await settledWorld();
    w.setPage("fail");
    const stale = "Rovara wrote this earlier.";
    const host = await oneRepo(w, stale);
    await ticks(w, 3);
    expect(lessProven(host.body)).toBe(true);
    const written = host.writes;
    expect(written).toBe(1);
    await ticks(w, 5);
    expect(host.writes).toBe(written);
    const record = await w.store.get(pullRequestRecordKey(w.workspace, "fx-web", 1));
    expect(record?.["textFrom"]).toMatchObject({ of: bodyDigestOf(host.body) });
  });
  it("a text a person edited stays theirs, whatever the proof reads", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await ticks(w, 3);
    host.body = "My own words about this change.";
    w.setPage("fail");
    await ticks(w, 4);
    expect(host.body).toBe("My own words about this change.");
  });
  it("a proof whose reads failed marks nothing and writes nothing; the next pass that reads writes", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await ticks(w, 3);
    const designReview = (w.deps as unknown as { designReview: { proofContext: () => Promise<unknown> } }).designReview;
    const good = designReview.proofContext;
    w.setPage("fail");
    designReview.proofContext = async () => { throw new Error("the proof's record is not readable"); };
    const writes = host.writes;
    await ticks(w, 3);
    expect(host.writes).toBe(writes);
    expect((await rowOf(w))["descriptionPending"] ?? []).toEqual([]);
    designReview.proofContext = good;
    await ticks(w, 3);
    expect(lessProven(host.body)).toBe(true);
  });
  it("a host that refuses is asked at most DESCRIPTION_TRIES_MAX times for one difference, and a NEW difference has fresh tries", async () => {
    const w = await settledWorld();
    w.setPage("fail");
    const host = await oneRepo(w, "Rovara wrote this earlier.");
    host.failWrites = true;
    const asked = () => w.host.calls + host.reads;
    await ticks(w, DESCRIPTION_TRIES_MAX + 3);
    const stopped = asked();
    await ticks(w, 6);
    // The same difference is not marked again, so the tries do not start over.
    expect(asked()).toBe(stopped);
    expect(Number((await rowOf(w))["descriptionTries"])).toBe(DESCRIPTION_TRIES_MAX);
    // The proof reads differently again: a new difference, a fresh round (the host is asked again, and the tries start from none).
    w.setPage("pass");
    await ticks(w, 1);
    expect(asked()).toBeGreaterThan(stopped);
    expect(Number((await rowOf(w))["descriptionTries"])).toBe(1);
  });
  it("the mark is made and written in the same pass, not a pass later", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await ticks(w, 3);
    w.setPage("fail");
    await w.mergeJob();
    expect(lessProven(host.body)).toBe(true);
  });
  it("what the text was written from is the reading of the proof it was written from", async () => {
    const w = await settledWorld();
    await oneRepo(w);
    w.setPage("fail");
    await ticks(w, 3);
    const now = proofReadingOf(w.task.workflow, (await w.surfaces()).proof, { files: FILES.files, complete: true });
    expect((await w.store.get(pullRequestRecordKey(w.workspace, "fx-web", 1)))?.["textFrom"]).toMatchObject({ reading: now?.reading, proven: now?.proven });
  });
  it("a text that is already right gets its source and is not written again; later passes ask the code host for nothing", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await ticks(w, 3);
    await w.store.update({ key: pullRequestRecordKey(w.workspace, "fx-web", 1), ops: [change.remove("textFrom")], condition: when.present() });
    await ticks(w, 1);
    // The one look that settles the text the earlier write left owed is the only request.
    const before = { reads: host.reads, writes: host.writes, calls: w.host.calls };
    expect(before.writes).toBe(1);
    await ticks(w, 4);
    expect({ reads: host.reads, writes: host.writes, calls: w.host.calls }).toEqual(before);
    expect((await w.store.get(pullRequestRecordKey(w.workspace, "fx-web", 1)))?.["textFrom"]).toMatchObject({ of: bodyDigestOf(host.body) });
  });
  it("a pull request the code host says is closed is not written, whatever the task says", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await ticks(w, 3);
    const written = host.writes;
    host.open = false;
    w.setPage("fail");
    await ticks(w, 3);
    expect(host.writes).toBe(written);
  });
  it("a proof of a record that could not be read for a line of the text is no reading either", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await ticks(w, 3);
    const deps = w.deps as unknown as { browserEvidence?: { linesOf: () => Promise<string[]> } };
    deps.browserEvidence = { linesOf: async () => { throw new Error("the browser run's lines are not readable"); } };
    const marked = (await rowOf(w))["descriptionFollow"];
    w.setPage("fail");
    await ticks(w, 3);
    expect((await rowOf(w))["descriptionFollow"]).toEqual(marked);
    expect(proven(host.body)).toBe(true);
  });
  it("no record of the pull request: nothing is marked", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await w.store.delete({ key: pullRequestRecordKey(w.workspace, "fx-web", 1) });
    w.setPage("fail");
    await ticks(w, 3);
    expect((await rowOf(w))["descriptionFollow"]).toBeUndefined();
    expect(host.writes).toBe(0);
  });
  it("a proof that moves back and forth is followed down at once and up at most FOLLOW_GREENER_MAX times an hour", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await ticks(w, 3);
    for (let flip = 1; flip <= 4; flip += 1) {
      w.setPage("fail");
      await ticks(w, 2);
      expect(lessProven(host.body)).toBe(true);
      w.setPage("pass");
      await ticks(w, 2);
      // The fourth rise inside the hour waits: the text stays the less green one, which is the safe side.
      expect(proven(host.body)).toBe(flip <= FOLLOW_GREENER_MAX);
    }
    w.advance(FOLLOW_WINDOW_MS);
    await ticks(w, 2);
    expect(proven(host.body)).toBe(true);
  });
  it("a pull request that ended is never written, and not marked", async () => {
    const w = await settledWorld();
    const host = await oneRepo(w);
    await ticks(w, 3);
    const written = host.writes;
    const marked = (await rowOf(w))["descriptionFollow"];
    w.ended("pull-request-closed");
    w.setPage("fail");
    await ticks(w, 4);
    expect(host.writes).toBe(written);
    expect((await rowOf(w))["descriptionFollow"]).toEqual(marked);
    expect((await rowOf(w))["descriptionPending"] ?? []).toEqual([]);
  });
});

describe("several repositories: each open pull request's text follows the proof; one that ended is left", () => {
  it("both directions, in both repositories, and a merged one is not written", async () => {
    const w = await world(answersFine, { shape: PAGE });
    for (let i = 0; i < 4; i += 1) await w.minute();
    const repos = await twoRepos(w, ["OPEN", "OPEN"], "");
    await ticks(w, 3);
    expect(proven(repos.bodies.get("fx-web"))).toBe(true);
    expect(proven(repos.bodies.get("fx-api"))).toBe(true);
    w.setPage("fail");
    await ticks(w, 3);
    expect(lessProven(repos.bodies.get("fx-web"))).toBe(true);
    expect(lessProven(repos.bodies.get("fx-api"))).toBe(true);
    repos.setState("fx-api", "MERGED");
    const markOfApi = ((await rowOf(w))["descriptionFollow"] as Record<string, unknown>)["2"];
    await w.store.update({ key: verifiedFilesKey(w.workspace, CODE.digest), ops: [change.set("descriptionPending", [2])], condition: when.present() });
    const ops: unknown[] = [];
    const update = w.store.update.bind(w.store);
    w.store.update = (async (input: { ops: unknown[] }) => { ops.push(...input.ops); return await update(input as never); }) as never;
    w.setPage("pass");
    const apiWrites = repos.writes.filter((name) => name === "fx-api").length;
    await ticks(w, 4);
    expect(proven(repos.bodies.get("fx-web"))).toBe(true);
    expect(lessProven(repos.bodies.get("fx-api"))).toBe(true);
    expect(repos.writes.filter((name) => name === "fx-api").length).toBe(apiWrites);
    // The one that ended is not marked again; the number a failed write left owed stays beside the one marked now.
    expect(((await rowOf(w))["descriptionFollow"] as Record<string, unknown>)["2"]).toEqual(markOfApi);
    expect(ops).toContainEqual(expect.objectContaining({ path: ["descriptionPending"], value: [2, 1] }));
  });
});

describe("the reading of the proof", () => {
  const FILES = { files: [{ repository: "fx-web", path: "src/app.ts", added: 1, removed: 0 }], complete: true };
  const readingAt = async (w: World, page: "none" | "pass" | "fail") => { w.setPage(page); const s = await w.surfaces(); return { s, reading: proofReadingOf(w.task.workflow, s.proof, FILES) }; };
  it("tells every state of a requirement apart, and names the proven ones", async () => {
    const w = await world(answersFine, { shape: PAGE });
    const seen = [await readingAt(w, "pass"), await readingAt(w, "fail"), await readingAt(w, "none")];
    expect(new Set(seen.map((entry) => entry.reading?.reading)).size).toBe(3);
    expect(seen.every((entry) => entry.reading?.proven.length === 0)).toBe(true);
    for (let i = 0; i < 4; i += 1) await w.minute();
    const done = await readingAt(w, "pass");
    expect(done.reading?.proven).toEqual(["1", "1.1", "1.2"]);
    expect((await readingAt(w, "fail")).reading?.proven).toEqual(["1.2"]);
    // The same proof, read twice, is the same reading.
    expect((await readingAt(w, "pass")).reading).toEqual(done.reading);
  });
  it("is none for a proof that was not read in time", async () => {
    const w = await settledWorld();
    const { s } = await readingAt(w, "pass");
    expect(proofReadingOf(w.task.workflow as never, { ...s.proof, stale: true }, FILES)).toBeUndefined();
  });
});

describe("two servers of different releases side by side do not take turns for ever", () => {
  const source = (reading: string, proven: string[], body: string) => ({ body, textFrom: textSourceOf({ reading, proven }, body) });
  it("a text that claims what the proof no longer proves is always followed", () => {
    const record = source("a", ["1", "2"], "text");
    for (let round = 0; round < 10; round += 1) expect(followDecision(record, { reading: "b", proven: ["1"] }, undefined, round)).toEqual({ mark: true, greener: false });
  });
  it("a text that would become greener is marked at most FOLLOW_GREENER_MAX times an hour, and the same reading is not marked twice", () => {
    const record = source("a", ["1"], "text");
    const greener = { reading: "b", proven: ["1", "2"] };
    let marked = undefined as ReturnType<typeof followMarkAfter> | undefined;
    let count = 0;
    for (let round = 0; round < 10; round += 1) {
      // The two releases alternate their readings: each one's rewrite reads as a difference to the other.
      const reading = { reading: `r${String(round)}`, proven: ["1", "2"] };
      const decision = followDecision(record, reading, marked, round * 1000);
      if (decision.mark) { count += 1; marked = followMarkAfter(marked, reading, decision, round * 1000); }
    }
    expect(count).toBe(3);
    expect(FOLLOW_GREENER_MAX).toBe(3);
    expect(followDecision(record, greener, { for: "b", at: [] }, 0)).toEqual({ mark: false, why: "marked" });
    // A text another writer changed since (no source that is of it) is owed a look, whatever was marked.
    expect(followDecision({ body: "other", textFrom: record.textFrom }, greener, { for: "b", at: [] }, 0)).toEqual({ mark: true, greener: false });
    // An hour later it may be followed again.
    expect(followDecision(record, { reading: "late", proven: ["1", "2"] }, marked, FOLLOW_WINDOW_MS + 10_000)).toMatchObject({ mark: true });
  });
  it("a text with no recorded source, or whose source is of other words, is marked; one written from this very reading is not", () => {
    const reading = { reading: "a", proven: ["1"] };
    expect(followDecision({ body: "text" }, reading, undefined, 0)).toEqual({ mark: true, greener: false });
    expect(followDecision({ body: "changed", textFrom: textSourceOf(reading, "text") }, reading, undefined, 0)).toEqual({ mark: true, greener: false });
    expect(followDecision({ body: "text", textFrom: textSourceOf(reading, "text") }, reading, undefined, 0)).toEqual({ mark: false, why: "same" });
  });
});

describe("no new field in a stored schema", () => {
  it("the source rides on the loose pull request record, and the marks on the loose verified row", async () => {
    const w = await settledWorld();
    await oneRepo(w);
    await ticks(w, 3);
    w.setPage("fail");
    await ticks(w, 3);
    const record = await w.store.get(pullRequestRecordKey(w.workspace, "fx-web", 1));
    expect(Object.keys(record?.["textFrom"] as object).sort()).toEqual(["of", "proven", "reading"]);
    expect(Object.keys((await rowOf(w))["descriptionFollow"] as object)).toEqual(["1"]);
  });
});
