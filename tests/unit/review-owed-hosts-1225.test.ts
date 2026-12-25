// OP-HOLD 1225, third review: a proof read that fails while the texts of SEVERAL pull requests are written, and the merge tick a person gave before a late verify.
import { describe, expect, it } from "vitest";
import { mergeProofRefusal } from "@agentx/contracts";
import { verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { proofWithKeptTestRules, TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { answersFine, CODE, HEAD, world, type Shape, type World } from "../support/review-owed-world-1225.js";
import { keepTask, verify } from "../support/review-owed-stored-1225.js";

const MINUTE = 60_000;
const SHAPE: Shape = { checks: 1, tree: "flat", tag: "detail", page: true, detailTested: false };
const NAMES = ["fx-web", "fx-api", "fx-ui"] as const;
async function pageProved(): Promise<World> {
  const w = await world(answersFine, { shape: SHAPE, noVerifiedRow: true });
  w.plan.checks!.proves = {};
  w.plan.pageChecks![0]!.proves = ["1", "1.1"];
  return w;
}
const refresh = async (w: World) => { w.task.workflow = (await readTask(w.deps, w.task.taskId))!.workflow!; };

describe("three pull requests and one failed proof read", () => {
  // Kills: only some of the pull requests noted as owed when no text was written from the failed read (the others keep the first text for good), a text written twice, and a person's edit written over by the retry.
  it("every pull request is left pending; the retry writes each one once, and never the one a person edited meanwhile", async () => {
    const w = await pageProved();
    const deps = w.deps as unknown as { projects: Record<string, unknown>; codeHosts: { require(kind: string, name: string): Record<string, unknown> } };
    const urlOf = (name: string) => `https://github.com/acme/${name}`;
    deps.projects["revision"] = async () => ({ definition: { repositories: NAMES.map((name) => ({ name, url: urlOf(name), host: { kind: "fake" } })) } });
    const workflow = w.task.workflow as unknown as { pullRequests: Array<Record<string, unknown>> };
    workflow.pullRequests = NAMES.map((name, index) => ({ ...workflow.pullRequests[0], repositoryId: name, number: index + 1, url: `${urlOf(name)}/pull/${String(index + 1)}` }));
    const bodies = new Map<string, string>(NAMES.map((name) => [name, ""]));
    const writes: string[] = [];
    const nameIn = (ref: unknown): string => NAMES.find((name) => JSON.stringify(ref).includes(`acme/${name}`))!;
    const host = deps.codeHosts.require("code-host", "fake");
    host["getChangeRequest"] = async (ref: unknown) => ({ state: "open", headRevision: HEAD, body: bodies.get(nameIn(ref)), sourceBranch: "rovara/x", targetBranch: "main", ref: { url: urlOf(nameIn(ref)) } });
    host["updateChangeRequest"] = async (ref: unknown, input: { body: string }) => { bodies.set(nameIn(ref), input.body); writes.push(nameIn(ref)); };
    for (const [index, name] of NAMES.entries()) await w.store.put({ item: { pk: w.workspace.pk, sk: `PULL_REQUEST#${name}#${String(index + 1).padStart(10, "0")}`, entityType: "PULL_REQUEST", body: "", repositoryId: name, number: index + 1 } });
    await keepTask(w);
    const store = w.store as unknown as { get(request: unknown): Promise<unknown> };
    const get = store.get.bind(w.store);
    store.get = async (request) => { if (JSON.stringify(request).includes("TEST_REVIEWS#")) throw new Error("injected read failure"); return get(request); };
    expect(await verify(w)).toBe("verified");
    store.get = get;
    expect(writes).toEqual([]);
    expect((await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))!["descriptionPending"]).toEqual([1, 2, 3]);
    await refresh(w);
    bodies.set("fx-ui", "A person's own words");
    // The answers are in, and the merge job writes what is pending: once for each pull request nobody edited.
    await w.pass();
    for (let minute = 0; minute < 4; minute += 1) { w.advance(MINUTE); await verify(w); }
    expect([...writes].sort()).toEqual(["fx-api", "fx-web"]);
    expect(bodies.get("fx-ui")).toBe("A person's own words");
    for (const name of ["fx-web", "fx-api"]) expect(bodies.get(name)).not.toMatch(/being reviewed|still checking/iu);
    expect((await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))!["descriptionPending"]).toEqual([]);
  });
});

describe("the tick given for a code never verified in time", () => {
  // Kills: a tick that still passes once the late verify has put the review on its way.
  it("is refused as soon as the late verify makes the review owed, whatever count it names", async () => {
    const w = await pageProved();
    await keepTask(w);
    w.advance(TEST_REVIEW_HOLD_MS + MINUTE);
    const unasked = (await w.surfaces()).standing as { couldNotCheck: number };
    expect(mergeProofRefusal(unasked as never, { acceptUnchecked: unasked.couldNotCheck })).toBeUndefined();
    expect(await verify(w)).toBe("verified");
    await refresh(w);
    const owed = (await w.surfaces()).standing;
    for (const acceptUnchecked of [0, 1, 2, 3]) expect(mergeProofRefusal(owed, { acceptUnchecked })?.kind).toBe("pending");
  });
});

describe("what the unverified code reads, and what a later read clears", () => {
  // Kills: only the kind reviews counted when the bound ends (a change whose tests alone wait for a review would read "being reviewed" for good).
  it("a change that owes only test reviews reads Couldn't check past the bound, nothing pending", async () => {
    const w = await world(answersFine, { shape: { checks: 1, tree: "nested", tag: "behaviour", page: false }, noVerifiedRow: true });
    await keepTask(w);
    w.advance(TEST_REVIEW_HOLD_MS);
    const s = await w.surfaces();
    expect(s.held).toBe(0);
    expect(s.ask.state).toBe("could_not_check");
    expect(s.body).not.toContain("being reviewed");
  });

  // Kills: a mark of an earlier read (the bound past, a read that failed) that survives into the context of a later good read.
  it("a good read clears the marks an earlier read left on the context", async () => {
    const w = await pageProved();
    const given = (await w.surfaces()).proof!;
    const read = await proofWithKeptTestRules(w.deps, w.task as never, w.task.workflow, { ...given, testReviewNeverAsked: ["1.2"], readsFailed: true });
    expect(read?.testReviewNeverAsked).toBeUndefined();
    expect(read?.readsFailed).toBeUndefined();
    expect(read?.testReviewOwed).toContain("1.2");
  });
});
