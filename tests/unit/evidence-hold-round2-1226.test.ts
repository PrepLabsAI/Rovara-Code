// OP-EVIDENCE-HOLD 1226, round 2 (review of 737ce9ccd): the plan read is an input of the proof too; a failed read holds an ended task; every writer of a text settles its mark by one rule; a held proof asks no paid review and
// keeps no front slot; a text not written because a read failed is no try; a kept disagreement outlives its pictures.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { change, canonicalPlanJson, NOT_PROVEN_WHY_WORDS, when } from "@agentx/contracts";
import { DISAGREES, FOLLOW_UP, HEAD, LOOK, PAGE_PLAN, PENDING, VISION_AGREES, drain, files, inputsOf, live, lookRow, pullRequest, taskId, workflowOf, world } from "../support/evidence-hold-world-1226.js";
import { publishedDiffKey, reviewOwedTestsOfTask, TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_PRIORITY_WAITS_MAX, TEST_REVIEW_QUIET_MS, DESCRIPTION_TRIES_MAX, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { requirementProofOf, readProofOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { createPullRequestVerdictSource } from "../../packages/broker/src/core/build-step/pull-request-verdict.js";
import { planOfTask, watchedProofInputs } from "../../packages/broker/src/core/build-step/proof-inputs.js";
import { createCompanyArtifactReader } from "../../packages/broker/src/core-host/company-artifact-reader.js";
import { promptChecksOfTask } from "../../packages/broker/src/core/proof/prompt-checks-reader.js";
import { watchUnavailable } from "../../packages/broker/src/core/read-unavailable.js";
import { OPERATION_SK_PREFIX, taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { ORG } from "../support/service-host.js";

type W = ReturnType<typeof world>;
const D = (w: W) => w.deps as unknown as Record<string, Record<string, unknown> & ((...a: unknown[]) => unknown)>;
const verdictOf = (w: W) => createPullRequestVerdictSource(w.deps)({ task: { orgId: ORG, taskId }, repositoryId: "fx-node", number: 49, headSha: HEAD } as never);
const ended = (): WorkflowSnapshot => ({ ...workflowOf(), pullRequests: [{ ...pullRequest, state: "MERGED" }] } as unknown as WorkflowSnapshot);

/** The task's approved plan is a stored document the hosted reader reads from an object store: `fault.on` makes that read fail (the plan's own read, nothing else). */
async function hostedPlan(w: W, l: Awaited<ReturnType<typeof live>>, plan: Record<string, unknown> = {}, tierReasons: Array<{ code: string }> = []) {
  const full = { ...PAGE_PLAN, notChanging: ["The other routes"], risks: ["None known"], ...plan };
  const text = canonicalPlanJson(full);
  const sha = createHash("sha256").update(text).digest("hex");
  const key = "private/o/ws-1/plan-1.json";
  await w.store.put({ item: { ...l.workspace, id: "ws-1", ownerKey: "o", companyId: String(ORG) } });
  const wf = { ...workflowOf(), ...(tierReasons.length === 0 ? {} : { flow: { tier: { reasons: tierReasons } } }), artifacts: [{ type: "plan", format: "structured", objectKey: key, sha256: sha, version: 1, artifactId: "a" }], decisions: [{ decision: "APPROVE", artifactDigest: sha, source: "GATE" }] } as unknown as WorkflowSnapshot;
  (w.task as { workflow: WorkflowSnapshot }).workflow = wf;
  Object.assign(w.task, { ownerKey: "o", companyId: ORG });
  await w.store.update({ key: taskKey(taskId), ops: [change.set("workflow", wf as never)], condition: when.present() });
  const fault = { on: false };
  D(w)["artifacts"] = createCompanyArtifactReader({ store: w.store, companyId: ORG, blobs: { get: async (k: string) => { if (k !== key) return undefined; if (fault.on) throw new Error("object store 503"); return new TextEncoder().encode(text); } } }) as never;
  D(w)["designReview"]!["proofContext"] = (async () => undefined);
  D(w)["browserEvidence"]!["pageAssertionsOf"] = (async () => [{ id: "pc1.1", before: "fail", after: "pass" }]);
  return { wf, fault };
}

describe("1. the plan's own read is an input of the proof", () => {
  // Kills: `approvedCodingPlan(...).catch(() => undefined)` outside the watch: only the plan unreadable took the Check from "0 of 3, the picture check disagrees" to "Rovara's checks passed", and the text lost its table and its mark.
  it("a plan that cannot be read holds the text, the Check, the counts and the record; the read that works brings them back", async () => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; const l = await live(w);
    const { wf, fault } = await hostedPlan(w, l);
    await verifyPublishedChanges(w.deps, w.task);
    const healthy = await verdictOf(w);
    expect(healthy).toBeDefined();
    expect(JSON.stringify(healthy)).toContain("0 of 3");
    expect(await requirementProofOf(w.deps, w.task, wf)).toMatchObject({ total: 3 });
    expect(l.body()).toContain(NOT_PROVEN_WHY_WORDS.picture_check_disagrees);
    // The text is owed again (a follow-up verify of the same code), and the plan's object store fails.
    await w.store.update({ key: verifiedFilesKey(l.workspace, FOLLOW_UP.digest), ops: [change.set("descriptionPending", [49]), change.set("descriptionTries", 0)], condition: when.present() });
    fault.on = true;
    const held = await inputsOf(w, wf);
    expect(held?.readsFailed).toBe(true);
    expect(lookRow(held, wf)?.result).not.toBe("proven");
    expect(await verdictOf(w), "no verdict from a proof whose plan could not be read").toBeUndefined();
    expect(await requirementProofOf(w.deps, w.task, wf), "no count").toBeUndefined();
    expect((await readProofOfTask(w.deps, w.task, wf)).kind).toBe("unread");
    const written = w.bodies.length;
    await verifyPublishedChanges(w.deps, w.task, undefined, { reviewsOwed: async () => undefined });
    expect(w.bodies.length, "no text is written from it").toBe(written);
    expect(await l.pending(), "and the mark stays").toEqual([49]);
    fault.on = false;
    await drain(w);
    expect(l.body()).toContain(NOT_PROVEN_WHY_WORDS.picture_check_disagrees);
    expect(await l.pending()).toEqual([]);
    expect(JSON.stringify(await verdictOf(w))).toContain("0 of 3");
  });

  // Kills: a task that truly has no plan being held (every hold must end): the workflow names no plan, so there is none to read.
  it("a task with no plan is no failed read", async () => {
    const w = world({ host: true }); await live(w);
    const read = await watchedProofInputs(w.deps, (watched, failures) => planOfTask(watched, workflowOf(), failures));
    expect(read.value).toEqual({ plan: undefined, failed: false });
    expect(read.failures).toEqual([]);
    expect((await inputsOf(w))?.readsFailed).toBeUndefined();
  });
});

describe("2. a failed read holds a task that ended, in an ended task's words", () => {
  // Kills: `withReadsHeld` ignoring a failed store read when `ended`: a finished or mixed task's kept disagreement was lost and the row read Proven.
  it.each(["VISION_REVIEWS#", "TEST_REVIEWS#"])("a failed read of %s in a merged task: no row is Proven, for that read only", async (prefix) => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    const wf = ended();
    expect(lookRow(await inputsOf(w, wf), wf)).toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees" });
    const store = w.store as unknown as { get(key: { sk: string }): Promise<unknown> };
    const get = store.get.bind(w.store);
    store.get = async (key) => { if (key.sk.startsWith(prefix)) throw new Error("throttled"); return get(key); };
    const during = await inputsOf(w, wf);
    store.get = get;
    expect(during?.readsFailed).toBe(true);
    expect(during?.taskEnded).toBe(true);
    expect(lookRow(during, wf)?.result).not.toBe("proven");
    expect(lookRow(await inputsOf(w, wf), wf)).toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees" });
  });

  // Kills: the ended hold reaching a task whose reads all WORK and whose review never ran (OP-HOLD 1225: it reads as it always did, never "being reviewed" and never held).
  it("a task that ended with every read working and no review ever run reads as it did", async () => {
    const w = world({ host: true }); await live(w);
    const wf = ended();
    const p = await inputsOf(w, wf);
    expect(p?.readsFailed).toBeUndefined();
    expect(p?.testReviewOwed).toBeUndefined();
  });

  // Kills: a mixed task (one pull request merged, one open) whose workspace record cannot be read losing a kept disagreement (the probe's P10).
  it("a mixed task whose workspace record cannot be read is held, and its Check says nothing", async () => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; const l = await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    const wf = { ...workflowOf(), pullRequests: [{ ...pullRequest, repositoryId: "other", number: 50, state: "MERGED" }, pullRequest] } as unknown as WorkflowSnapshot;
    await w.store.update({ key: taskKey(taskId), ops: [change.set("workflow", wf as never)], condition: when.present() });
    expect(JSON.stringify(await verdictOf(w)), "the disagreement lowers one of the three").toContain("2 of 3");
    const store = w.store as unknown as { get(key: { pk: string; sk: string }): Promise<unknown> };
    const get = store.get.bind(w.store);
    let hits = 0;
    store.get = async (key) => { if (key.pk === l.workspace.pk && key.sk === l.workspace.sk) { hits += 1; if (hits > 1) throw new Error("throttled"); } return get(key); };
    const verdict = await verdictOf(w);
    hits = 1;
    const p = await inputsOf(w, wf);
    store.get = get;
    expect(verdict).toBeUndefined();
    expect(p?.readsFailed).toBe(true);
    expect(lookRow(p, wf)?.result).not.toBe("proven");
  });
});

describe("3. every writer of a text settles its mark by one rule", () => {
  /** The ways the review pass can settle while a writer is between its read of the proof and its write: the answer says the check disagrees, or agrees. */
  const answers = [["disagrees", DISAGREES], ["agrees", async () => VISION_AGREES]] as const;
  /** `writer` runs one text write on a code whose check is owed; just before it writes (`mergeOrderLines`, called after the proof was read) the review pass settles the check and writes its text. The invariant after each ordering: the text on the host is not older than the check without the mark saying so. */
  const writers = [
    ["the retry", async (w: W) => { await verifyPublishedChanges(w.deps, w.task, undefined, { reviewsOwed: async () => undefined }); }],
    ["the first verify of the merge job", async (w: W) => { await verifyPublishedChanges(w.deps, w.task, undefined, { reviewsOwed: async () => undefined }); }],
  ] as const;
  it.each(writers.flatMap(([name, run]) => answers.map(([answer, reply]) => [name, answer, run, reply] as const)))("%s, with the pass settling (%s) between its read and its write", async (name, answer, run, reply) => {
    const w = world({ host: true }); const l = await live(w);
    w.vision.answer = async () => { throw new Error("outage"); };
    if (name === "the retry") { await verifyPublishedChanges(w.deps, w.task); expect(l.body()).toContain(PENDING); expect(await l.pending()).toEqual([49]); }
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    w.vision.answer = reply;
    let raced = false;
    D(w)["mergeOrderLines"] = (async () => {
      if (!raced) { raced = true; w.advance(TEST_REVIEW_QUIET_MS + 1); await reviewOwedTestsOfTask(w.deps, w.task, {}); }
      return [];
    }) as never;
    await run(w);
    expect(raced, "the pass settled between the writer's read and its write").toBe(true);
    // Never an older text without the mark: either the text on the host is the settled one, or the row still says the text is owed.
    if (l.body().includes(PENDING)) expect(await l.pending(), "an older text was written; the mark must say so").not.toEqual([]);
    await drain(w);
    expect(l.body()).not.toContain(PENDING);
    if (answer === "disagrees") expect(l.body()).toContain(NOT_PROVEN_WHY_WORDS.picture_check_disagrees);
    expect(await l.pending()).toEqual([]);
  });
});

describe("3b. the pass's rewrite is the slow writer", () => {
  // Kills: any writer clearing the mark, or writing an older text, by a rule of its own: here the pass is between its read and its write while a retry runs whole.
  it.each(answers3())("the pass rewriting (%s) while a retry of the same text runs inside it", async (answer, reply) => {
    const w = world({ host: true }); const l = await live(w);
    w.vision.answer = async () => { throw new Error("outage"); };
    await verifyPublishedChanges(w.deps, w.task);
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    w.vision.answer = reply;
    let raced = false;
    D(w)["mergeOrderLines"] = (async () => {
      if (!raced) { raced = true; await verifyPublishedChanges(w.deps, w.task, undefined, { reviewsOwed: async () => undefined }); }
      return [];
    }) as never;
    await reviewOwedTestsOfTask(w.deps, w.task, {});
    expect(raced).toBe(true);
    if (l.body().includes(PENDING)) expect(await l.pending(), "an older text was written; the mark must say so").not.toEqual([]);
    await drain(w);
    expect(l.body()).not.toContain(PENDING);
    if (answer === "disagrees") expect(l.body()).toContain(NOT_PROVEN_WHY_WORDS.picture_check_disagrees);
    expect(await l.pending()).toEqual([]);
  });
});
function answers3() { return [["disagrees", DISAGREES], ["agrees", async () => VISION_AGREES]] as const; }

describe("4. a held proof asks no paid review and keeps no front slot", () => {
  // Kills: the held proof answering "waiting" through `onReviewWaiting` for ever (the front slot kept past TEST_REVIEW_PRIORITY_WAITS_MAX) and asking one paid review (the probe's P7).
  it("pictures unreadable for a long outage: nothing is asked or ended, the front slot is given up after the same waits as any task, the task stays due", async () => {
    const w = world({ host: true }); const l = await live(w);
    w.vision.pictures = "fault";
    await verifyPublishedChanges(w.deps, w.task);
    let front = 0;
    const outcomes: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      w.advance(TEST_REVIEW_QUIET_MS + 1);
      outcomes.push(String(await reviewOwedTestsOfTask(w.deps, w.task, { onReviewWaiting: () => { front += 1; } })));
    }
    expect(w.prompts, "no paid review while an input cannot be read").toHaveLength(0);
    expect(w.vision.calls).toBe(0);
    expect(front, "the front slot").toBeLessThanOrEqual(TEST_REVIEW_PRIORITY_WAITS_MAX);
    expect(new Set(outcomes.slice(-5))).toEqual(new Set(["waiting"]));
    // Past the give-up time it still ends nothing: the rows are not kept as a final "couldn't check".
    w.advance(TEST_REVIEW_GIVE_UP_MS + 1);
    await reviewOwedTestsOfTask(w.deps, w.task, {});
    expect((await w.store.get(verifiedFilesKey(l.workspace, FOLLOW_UP.digest)))?.["testReviewGaveUp"]).toBeUndefined();
    // The read works again: asked, settled, and the rows are what the answers say.
    w.vision.pictures = "shown";
    for (let i = 0; i < 6; i += 1) { w.advance(TEST_REVIEW_QUIET_MS + 1); await reviewOwedTestsOfTask(w.deps, w.task, {}); }
    expect(w.vision.calls).toBe(1);
    expect((await inputsOf(w))?.readsFailed).toBeUndefined();
    expect(lookRow(await inputsOf(w))?.result).toBe("proven");
  });
});

describe("5. a text not written because a read failed is no try", () => {
  // Kills: `allowanceOnly: false` for a proof whose read failed: each poll of the outage used a try of five, and the text then stayed older for good.
  it("many polls of an outage leave every try; the text is written once the read works", async () => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; const l = await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    await w.store.update({ key: verifiedFilesKey(l.workspace, FOLLOW_UP.digest), ops: [change.set("descriptionPending", [49]), change.set("descriptionTries", 0)], condition: when.present() });
    w.vision.pictures = "fault";
    const written = w.bodies.length;
    const hostReads = w.reads.length;
    for (let i = 0; i < 3 * DESCRIPTION_TRIES_MAX; i += 1) { w.advance(60_000); await verifyPublishedChanges(w.deps, w.task, undefined, { reviewsOwed: async () => undefined }); }
    const row = await w.store.get(verifiedFilesKey(l.workspace, FOLLOW_UP.digest));
    expect(row?.["descriptionTries"]).toBe(0);
    expect(w.bodies.length, "nothing written").toBe(written);
    expect(w.reads.length, "no call to the code host in an outage").toBe(hostReads);
    w.vision.pictures = "shown";
    await drain(w);
    expect(l.body()).toContain(NOT_PROVEN_WHY_WORDS.picture_check_disagrees);
    expect(await l.pending()).toEqual([]);
  });

  // Kills: the limit lost for a code host that keeps refusing.
  it("a host that keeps refusing still ends at the limit of five", async () => {
    const w = world({ host: true }); const l = await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    // The text differs from the one Rovara wrote, and the host refuses every write.
    await l.reset();
    await w.store.update({ key: verifiedFilesKey(l.workspace, FOLLOW_UP.digest), ops: [change.set("descriptionPending", [49]), change.set("descriptionTries", 0)], condition: when.present() });
    l.refuse.on = true;
    for (let i = 0; i < 4 * DESCRIPTION_TRIES_MAX; i += 1) { w.advance(60_000); await verifyPublishedChanges(w.deps, w.task, undefined, { reviewsOwed: async () => undefined }); }
    expect((await w.store.get(verifiedFilesKey(l.workspace, FOLLOW_UP.digest)))?.["descriptionTries"]).toBe(DESCRIPTION_TRIES_MAX);
  });
});

describe("6. the prompt checks' own timeout is reported", () => {
  // Kills: `withinTime` answering "not done" for a read that failed or was too slow and the reader answering "no artifact".
  it("a read of the prompt checks that cannot be made says so, and one with nothing to read says nothing", async () => {
    const task = { ownerKey: "o", workspaceId: "ws-1", companyId: ORG } as never;
    const digest = "a".repeat(64);
    const said: string[] = [];
    const broken = { companyId: ORG, artifacts: { get: async () => undefined }, store: { get: async () => undefined, query: async () => { throw new Error("down"); } } } as never;
    expect(await watchUnavailable((source) => { said.push(source); }, () => promptChecksOfTask(broken, task, digest))).toBeUndefined();
    expect(said).toEqual(["prompt_checks"]);
    const empty = { companyId: ORG, artifacts: { get: async () => undefined }, store: { get: async () => undefined, query: async () => ({ items: [] }) } } as never;
    said.length = 0;
    expect(await watchUnavailable((source) => { said.push(source); }, () => promptChecksOfTask(empty, task, digest))).toBeUndefined();
    expect(said).toEqual([]);
  });
});

describe("7. a kept picture-check disagreement outlives its pictures", () => {
  // Kills: `proofWithVisionAt` returning before it read the kept answers when no row has pictures: the pictures expired and the page check read Proven again.
  it("the pictures are gone: the kept disagreement for the plan's current words still lowers the row; an agreement adds nothing", async () => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    expect(lookRow(await inputsOf(w))).toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees" });
    w.vision.pictures = "none";
    const gone = await inputsOf(w);
    expect(gone?.readsFailed).toBeUndefined();
    expect(lookRow(gone)).toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees" });
    const agrees = world({ host: true }); await live(agrees);
    await verifyPublishedChanges(agrees.deps, agrees.task);
    agrees.vision.pictures = "none";
    const row = lookRow(await inputsOf(agrees));
    expect(row?.result).toBe("proven");
    expect(row?.vision, "an agreement is not shown again").toBeUndefined();
    void LOOK; void files;
  });
});

describe("8. a record the text names that cannot be read is no record there is none of", () => {
  // Kills: `readOverrideLines(...).catch(() => [])` in the text's inputs: the text was written without the line of a safety check gone past, and the mark said nothing was owed.
  it("the overrides cannot be read: no text is written, the mark stays; the read that works writes it with the line", async () => {
    const w = world({ host: true }); const l = await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    await w.store.update({ key: verifiedFilesKey(l.workspace, FOLLOW_UP.digest), ops: [change.set("descriptionPending", [49]), change.set("descriptionTries", 0)], condition: when.present() });
    await l.reset();
    const store = w.store as unknown as { query(q: { pk: string }): Promise<unknown> };
    const query = store.query.bind(w.store);
    store.query = async (q) => { if (q.pk.startsWith("DEVTASK#")) throw new Error("throttled"); return query(q); };
    const written = w.bodies.length;
    for (let i = 0; i < 3 * DESCRIPTION_TRIES_MAX; i += 1) { w.advance(60_000); await verifyPublishedChanges(w.deps, w.task, undefined, { reviewsOwed: async () => undefined }); }
    expect(w.bodies.length, "nothing written without the record").toBe(written);
    expect(await l.pending()).toEqual([49]);
    expect((await w.store.get(verifiedFilesKey(l.workspace, FOLLOW_UP.digest)))?.["descriptionTries"], "no try used").toBe(0);
    store.query = query;
    await drain(w);
    expect(w.bodies.length).toBeGreaterThan(written);
    expect(await l.pending()).toEqual([]);
  });
});

/** The task's operations are slow to list (over the reader's time bound): a query for them takes `ms`. `queries` counts the asks. */
function slowOperations(w: W, ms: number) {
  const seen = { queries: 0 };
  const store = w.store as unknown as { query(q: { sk?: { prefix?: string } }): Promise<unknown> };
  const query = store.query.bind(w.store);
  store.query = async (q) => {
    if (q.sk?.prefix === OPERATION_SK_PREFIX) { seen.queries += 1; await new Promise((resolve) => setTimeout(resolve, ms)); }
    return query(q);
  };
  return seen;
}

describe("9. an input is read only when the plan gives its answer a use", () => {
  // Kills: the prompt checks read in the gather of a plan that names none (round 2: a read over 1.5 s counted as failed, and held the text, the Check, the counts and the record of a task that never needed it).
  it("a plan with no prompt checks, the operations slow to list: nothing is held", async () => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; const l = await live(w);
    const { wf } = await hostedPlan(w, l);
    slowOperations(w, 1700);
    await verifyPublishedChanges(w.deps, w.task);
    expect(l.body(), "the text, with its mark settled").toContain(NOT_PROVEN_WHY_WORDS.picture_check_disagrees);
    expect(await l.pending()).toEqual([]);
    expect((await inputsOf(w, wf))?.readsFailed).toBeUndefined();
    expect(JSON.stringify(await verdictOf(w))).toContain("0 of 3");
    expect(await requirementProofOf(w.deps, w.task, wf)).toMatchObject({ total: 3 });
    expect((await readProofOfTask(w.deps, w.task, wf)).kind).not.toBe("unread");
  }, 30_000);

  // Kills: the read skipped where something else needs it: a change that touched AI code is "detected" by a dispatch with no planned check, and its saved artifact words the text, the counts and the record.
  it("a plan with no prompt checks but a change that touched AI code still holds on a slow read of them", async () => {
    const w = world({ host: true }); const l = await live(w);
    const { wf } = await hostedPlan(w, l, {}, [{ code: "ai_code_touched" }]);
    const slow = slowOperations(w, 1700);
    const got = await inputsOf(w, wf);
    expect(slow.queries).toBeGreaterThan(0);
    expect(got?.readsFailed).toBe(true);
  }, 30_000);

  /** A CHECKS run's saved answer that AI code changed and the plan named no prompt checks (a "detect" dispatch). */
  async function savedUnplanned(w: W, l: Awaited<ReturnType<typeof live>>) {
    const artifact = { schemaVersion: 1, candidateDigest: FOLLOW_UP.digest, checksDigest: "c".repeat(64), pass: 1, outcome: "unplanned", unplanned: "no_guards", changes: ["model_setting"], cases: [], usage: { calls: 0, costMicros: 0 } };
    const objectKey = "private/o/ws-1/op-ai/prompt-checks.json";
    await w.store.put({ item: { pk: l.workspace.pk, sk: `${OPERATION_SK_PREFIX}op-ai`, id: "op-ai", createdAt: "2026-12-26T10:00:00.000Z", dispatch: { payload: { promptChecks: { mode: "detect", pass: 1 } } } } });
    await w.store.put({ item: { pk: l.workspace.pk, sk: "ARTIFACT#op-ai#prompt-checks.json", objectKey } });
    const real = D(w)["artifacts"] as unknown as { get(key: string, max: number): Promise<Uint8Array | undefined> };
    D(w)["artifacts"] = { ...real, get: async (key: string, max: number) => (key === objectKey ? new TextEncoder().encode(JSON.stringify(artifact)) : real.get(key, max)) } as never;
  }
  const withFlow = (wf: WorkflowSnapshot, flow: unknown): WorkflowSnapshot => ({ ...wf, flow } as unknown as WorkflowSnapshot);
  const AI = { reasons: [{ code: "eval_hint" }] };
  const PLAIN = { reasons: [{ code: "default" }] };

  // Kills: the saved artifact looked for only when the CURRENT tier names AI code: the first tier of the real change replaces the forecast one, and the warning "the plan had no prompt checks" went with it (review of 289c0e8f2). The history is trimmed to fit its record, so it must not decide what is shown either.
  it.each([
    ["the forecast named AI code, the tier of the real change does not", { tier: PLAIN, tierHistory: [AI] }],
    ["and the earlier tiers were trimmed", { tier: PLAIN }],
    ["no tier at all", undefined],
  ])("the warning of an unplanned AI change stays: %s", async (_label, flow) => {
    const w = world({ host: true }); const l = await live(w);
    const { wf } = await hostedPlan(w, l);
    await savedUnplanned(w, l);
    const proof = await inputsOf(w, withFlow(wf, flow));
    expect(proof?.readsFailed).toBeUndefined();
    expect(proof?.promptChecks).toMatchObject({ outcome: "unplanned", changes: ["model_setting"] });
  });

  // Kills: a failed read taken for "none" where an earlier tier named AI code (a dispatch before it was replaced may have saved a warning), and a failed read holding a task that never needed it, in the gather or in the record.
  it("the operations cannot be read: held when an earlier tier named AI code, not held when none did", async () => {
    const w = world({ host: true }); const l = await live(w);
    const { wf } = await hostedPlan(w, l);
    const store = w.store as unknown as { query(q: { sk?: { prefix?: string } }): Promise<unknown> };
    const query = store.query.bind(w.store);
    store.query = async (q) => { if (q.sk?.prefix === OPERATION_SK_PREFIX) throw new Error("throttled"); return query(q); };
    const early = withFlow(wf, { tier: PLAIN, tierHistory: [AI] });
    expect((await inputsOf(w, early))?.readsFailed).toBe(true);
    expect(await readProofOfTask(w.deps, w.task, early)).toMatchObject({ kind: "unread", reason: expect.stringContaining("store.query") as string });
    const never = withFlow(wf, { tier: PLAIN, tierHistory: [PLAIN] });
    expect((await inputsOf(w, never))?.readsFailed).toBeUndefined();
    expect((await readProofOfTask(w.deps, w.task, wf)).kind, "the record of a task with no tier").toBe("read");
  });

  // Kills: the browser's "not run" reason and the pictures after a visit's steps read for a plan with no page check and no measure check (neither is used), and the dry run's record read for a plan with no proposed check.
  it.each([
    ["no page check, no measure check: the browser's reason and the state pictures", { pageChecks: undefined }, "notRunOf", false],
    ["a page check: the browser's reason", {}, "notRunOf", true],
    ["no proposed check: the dry run's record", { checks: { proposed: [], proves: {}, expectOnBase: {} } }, "quality.json", false],
    ["proposed checks: the dry run's record", {}, "quality.json", true],
  ] as const)("%s: read, and able to hold, only when used", async (_label, plan, input, used) => {
    const w = world({ host: true }); const l = await live(w);
    const { wf } = await hostedPlan(w, l, plan);
    const seen = { n: 0 };
    if (input === "notRunOf") { D(w)["browserEvidence"]!["notRunOf"] = (async () => { seen.n += 1; throw new Error("read failed"); }); D(w)["browserEvidence"]!["statePicturesOf"] = (async () => { seen.n += 1; throw new Error("read failed"); }); }
    else { const reader = D(w)["artifacts"] as unknown as { get(key: string, max?: number): Promise<unknown> }; const get = reader.get.bind(reader); reader.get = async (key: string, max?: number) => { if (key.includes("quality")) { seen.n += 1; throw new Error("read failed"); } return get(key, max); }; }
    const held = (await inputsOf(w, wf))?.readsFailed === true;
    expect(seen.n > 0, "the read is made").toBe(used);
    expect(held, "and a failed one holds").toBe(used);
  });
});

describe("10. a held proof reads no diff from the host", () => {
  // Kills: the files and the heads read from the code host before the hold was looked at (2 calls a poll while the proof is held and no diff is kept).
  it("pictures unreadable, no diff kept: each pass of the reviews makes no call to the host", async () => {
    const w = world({ host: true }); const l = await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    await w.store.delete({ key: publishedDiffKey(l.workspace, FOLLOW_UP.digest, "fx-node") }).catch(() => undefined);
    w.vision.pictures = "fault";
    const asked = w.prompts.length;
    const host = (w.deps as unknown as { codeHosts: { require(kind: string, name: string): Record<string, unknown> } }).codeHosts.require("code-host", "fake");
    const calls: string[] = [];
    for (const name of Object.keys(host).filter((key) => typeof host[key] === "function")) { const original = (host[name] as (...a: unknown[]) => unknown).bind(host); host[name] = (...a: unknown[]) => { calls.push(name); return original(...a); }; }
    for (let i = 0; i < 4; i += 1) { w.advance(TEST_REVIEW_QUIET_MS + 1); await reviewOwedTestsOfTask(w.deps, w.task, {}); }
    expect(calls).toEqual([]);
    expect(w.prompts).toHaveLength(asked);
  });
});
