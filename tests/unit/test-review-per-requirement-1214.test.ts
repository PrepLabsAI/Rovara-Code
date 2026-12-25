// REVIEW PER REQUIREMENT (complete retest 1214, defect 2; Fable 1213B correctness P1-3). The test review asked ONE yes or no per test check for every requirement the check covered, with the requirements joined and cut at
// 4,000 characters: one requirement the test does not assert (X11 "the steps run in order", X5 "`__all__` and a sorted() copy", X9 "uses strings.Fields, ToLower and a seen set") sank every other requirement of the check to
// Not proven with the same reason under each row, and a kept review answered for requirements it was never shown. The reviewer now answers each requirement by its id, every requirement shown whole (split over calls, never
// cut), and each answer is kept under its own requirement's key, bound to the words it was asked in. Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, TEST_REVIEW_RULES_VERSION, testReviewKey, testReviewKeyForRequirement, type PlanClaim, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { claimTextsOf, readKeptTestRules, runTestReviews, testReviewsKey, testReviewsState } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { NOT_ANSWERED, REQUIREMENTS_PER_CALL_MAX, REQUIREMENTS_PER_CALL_MAX_CHARS, outcomesOfReply, requirementChunksOf, reviewRovaraTest, testReviewPrompt } from "../../packages/broker/src/core/build-step/test-review.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "../support/service-host.js";
import { promptRequirements } from "../support/test-review-replies.js";

const taskId = "4f0a3c2e-7b1d-4e5f-9a8b-1c2d3e4f5a6b";
const now = "2026-12-14T05:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The test suite passes", command: { cwd: "app", executable: "npm", args: ["run", "test"], timeoutSeconds: 600 } };
const TEST_PATCH = ["@@ -0,0 +1,6 @@", "+import { recordNote } from \"../src/index.js\";", "+test(\"records the note\", async () => {", "+  await recordNote(clients, id, \"text\", queueUrl);", "+  assert.equal(await getNote(clients, id), \"text\");", "+});"].join("\n");
const patched = [{ path: "test/notes.test.js", status: "added", patch: TEST_PATCH }, { path: "src/notes.js", status: "modified", patch: "@@ -1 +1,3 @@\n+async function recordNote() {}" }];
const files = { files: [{ repository: "app", path: "src/notes.js", added: 12, removed: 0 }, { repository: "app", path: "test/notes.test.js", added: 6, removed: 0 }], complete: true };
/** The worker's measurement: the suite failed on the original code because the function it tests is new (X11, X5 and X9 all read `proves_change`). */
const stampedProof = {
  schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" }],
} as never;

const flatIds = (claims: readonly PlanClaim[]): string[] => claims.flatMap((claim) => [claim.id, ...flatIds(claim.children ?? [])]);
/** A plan whose one test check proves every requirement (named, so no part depends on inheritance). */
function planOf(claims: PlanClaim[]): PlanDocument {
  return { schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Owner" }], notChanging: [], risks: [], decisions: [], claims, checks: { proposed: [SUITE], proves: { "proposed-1": flatIds(claims) }, expectOnBase: { "proposed-1": "fail" } } };
}
const flat = (texts: readonly string[]): PlanClaim[] => texts.map((text, index) => ({ id: String(index + 1), text }));
function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}
const proofOf = (plan: PlanDocument): ProofContext => ({ plan, planOnly: true, testProof: stampedProof, checkBaseRuns: { "proposed-1": "failed" } });

const yes = (reason: string) => ({ pass: true, reason });
const PASSED = { checks: yes("asserts it"), failsForRightReason: yes("the function is new and the test asserts its result"), real: yes("real calls"), members: [], conditions: [] };
/** A reviewer that judges each requirement on its own: a requirement the test does not assert (an order of steps, an implementation detail) fails question 1; every other passes. */
const IMPLEMENTATION_DETAIL = /\b(?:one after another|in order|__all__|sorted\(\) copy|strings\.Fields|seen set)\b/u;
const judgeEach = (requirement: { id: string; text: string }): Record<string, unknown> =>
  IMPLEMENTATION_DETAIL.test(requirement.text) ? { ...PASSED, checks: { pass: false, reason: `no test asserts this: ${requirement.id}` } } : { ...PASSED, checks: yes(`asserts requirement ${requirement.id}`) };
type Reviewer = (prompt: string, call: number) => string;
const perRequirement = (judge: (requirement: { id: string; text: string }) => Record<string, unknown>): Reviewer => (prompt) => JSON.stringify({ answers: promptRequirements(prompt).map((requirement) => ({ id: requirement.id, ...judge(requirement) })) });

function world(reviewer: Reviewer) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined },
    tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return reviewer(prompt, prompts.length - 1); }, tierReviewMeter: async () => true,
  } as never;
  const task = { taskId, workspaceId: "ws-1", project: "app", startingRevision: 1 } as never;
  const workspace = async () => (await workspaceKeys(deps, "ws-1")).workspaceKey;
  const review = async (plan: PlanDocument) => runTestReviews(deps, task, { workflow: workflowOf(), proof: proofOf(plan), read: files, files: patched });
  /** The table as every page reads it: the kept answers, each read only for the words its requirement has in this plan. */
  const rows = async (plan: PlanDocument) => proofParts(workflowOf(), { ...proofOf(plan), testRules: await readKeptTestRules(deps, await workspace(), CODE.digest, PROOF_RULES_VERSION, claimTextsOf(plan)) }, files)!.table.rows;
  return { deps, store, prompts, review, rows, workspace };
}
const provenIds = (rows: Awaited<ReturnType<ReturnType<typeof world>["rows"]>>) => rows.filter((row) => row.result === "proven").map((row) => row.claimId);

// ---- calibration: the cells that read 0 proven with correct code and strong tests

/** X11 (aws-small#2, ses_ruleh626qmw1be7vzhrp): the plan's 14 requirements word for word; 1.5 asks for an order of steps no test asserts. */
const X11_TREE: PlanClaim[] = [
  { id: "1", text: "Recording a note stores its text, indexes it, and announces it on the queue.", children: [
    { id: "1.1", text: "The note text can be read back from the notes bucket." },
    { id: "1.2", text: "An item with the note's id and text appears in the notes-index table." },
    { id: "1.3", text: "A message on the given queue has a JSON body holding the note's id." },
    { id: "1.4", text: "recordNote is available from the package entry alongside the existing functions." },
    { id: "1.5", text: "The three writes happen one after another, bucket then table then queue, and failures reach the caller." },
  ] },
  { id: "2", text: "Automated tests against the local AWS endpoint check each of the three places.", children: [
    { id: "2.1", text: "Tests read the note from S3, the item from DynamoDB, and the message from the queue." },
    { id: "2.2", text: "The tests use the queue URL returned by resource setup, kept from the before hook." },
  ] },
  { id: "3", text: "recordNote reuses saveNote and the existing table constant.", children: [
    { id: "3.1", text: "src/notes.js gains recordNote, using the dynamo and sqs clients and the TABLE constant.", children: [{ id: "3.1.1", text: "src/notes.js imports PutItemCommand and SendMessageCommand, requires TABLE from ./aws, and exports recordNote." }] },
    { id: "3.2", text: "src/index.js exports recordNote; test/notes.test.js adds the three checks.", children: [{ id: "3.2.1", text: "test/notes.test.js keeps the queue URL and reads back with GetObject, GetItem and ReceiveMessage using a unique id." }] },
  ] },
];
const flatTexts = (claims: readonly PlanClaim[]): string[] => claims.flatMap((claim) => [claim.text, ...flatTexts(claim.children ?? [])]);
/** The same 14 requirements as a flat list (ids 1 to 14, the order one is 6). */
const X11_FLAT = flat(flatTexts(X11_TREE));
/** X5 (py-poetry#2): 9 requirements; one mixes in an implementation detail. Oracle 12/0. */
const X5 = flat([
  "slugify turns a title into lower-case words joined by hyphens.", "Characters other than letters, digits and spaces are dropped.", "Runs of spaces become one hyphen.", "Leading and trailing hyphens are removed.",
  "An empty title gives an empty slug.", "unique_slugs keeps the first slug and numbers later duplicates.", "The package exports slugify and unique_slugs from its entry.", "The new tests run under pytest through poetry.",
  "The module lists its public names in __all__ and returns a sorted() copy of the slugs.",
]);
/** X9 (go-newer#4): 7 requirements; one names the implementation (strings.Fields, ToLower and a seen set). */
const X9 = flat([
  "UniqueWords returns each word once, in first-seen order.", "Words are compared without regard to case.", "Words are split on any run of white space.", "An empty input gives an empty list.",
  "Punctuation stays part of the word.", "The function uses strings.Fields, ToLower and a seen set.", "go test ./... passes with the new tests.",
]);

describe("calibration on the retest cells (one requirement the test does not assert no longer sinks the rest)", () => {
  // Kills: one shared verdict per check (X11 read 0 of 14 with the same reason under every row).
  it("X11 shape: 14 requirements, the 'in order' one fails review: 13 Proven, 1 Not proven, and its reason sits under its own row only", async () => {
    const w = world(perRequirement(judgeEach));
    const plan = planOf(X11_FLAT);
    expect(await w.review(plan)).toBe("reviewed");
    // OP-FIVE (1225): 14 requirements are asked 5 a call (the first ask is 3 calls, within half the head's count).
    expect(w.prompts).toHaveLength(3);
    const rows = await w.rows(plan);
    expect(rows).toHaveLength(14);
    expect(provenIds(rows)).toHaveLength(13);
    const order = rows.find((row) => row.claimId === "6")!;
    expect(order.requirement).toMatch(/one after another/u);
    expect(order.ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "review_failed", words: "Not proven: Rovara's test didn't pass review (it does not check what the requirement asks)" });
    // Each row carries its own answer: the failed reason is under row 6 alone, and the export row ("the function is exported from the package entry") has its own pass.
    for (const row of rows) {
      const reason = (row.ruleVerdict?.review as { verdict?: { checks: { reason: string } } } | undefined)?.verdict?.checks.reason;
      expect(reason, row.claimId).toBe(row.claimId === "6" ? "no test asserts this: 6" : `asserts requirement ${row.claimId}`);
    }
  });

  // Kills: the table's own rule that a parent is no better than its parts being dropped to make the count look better.
  it("X11 as the planner nested it: 1.5 fails, so its parent 1 is held back by its part; the other 12 are Proven", async () => {
    const w = world(perRequirement(judgeEach));
    const plan = planOf(X11_TREE);
    await w.review(plan);
    const rows = await w.rows(plan);
    expect(rows).toHaveLength(14);
    expect(provenIds(rows).sort()).toEqual(flatIds(X11_TREE).filter((id) => id !== "1" && id !== "1.5").sort());
    expect(rows.find((row) => row.claimId === "1.5")!.ruleVerdict).toMatchObject({ reason: "review_failed" });
    expect(rows.find((row) => row.claimId === "1")!.result).not.toBe("proven");
  });

  it("X5 shape: 9 requirements, the __all__ / sorted() one fails: 8 Proven, in two calls of 5 and 4", async () => {
    const w = world(perRequirement(judgeEach));
    const plan = planOf(X5);
    await w.review(plan);
    const rows = await w.rows(plan);
    expect(w.prompts).toHaveLength(2);
    expect(provenIds(rows)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(rows.find((row) => row.claimId === "9")!.ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "review_failed" });
  });

  it("X9 shape: 7 requirements, the strings.Fields one fails: 6 Proven", async () => {
    const w = world(perRequirement(judgeEach));
    const plan = planOf(X9);
    await w.review(plan);
    const rows = await w.rows(plan);
    expect(provenIds(rows)).toEqual(["1", "2", "3", "4", "5", "7"]);
    expect(rows.find((row) => row.claimId === "6")!.ruleVerdict).toMatchObject({ reason: "review_failed" });
  });
});

// ---- adversarial: an answer stands for its own requirement, and only for one it was given

describe("one requirement's answer never stands for another", () => {
  // Kills: a failing requirement making a requirement Proven whose own answer did not pass (an "all but the failed one pass" shortcut), and a malformed or missing answer reading as a pass.
  it("R1 fails, R2's answer does not read, R3 is not answered, R4 passes: only R4 is Proven", async () => {
    const w = world((prompt) => JSON.stringify({ answers: promptRequirements(prompt).flatMap((requirement) => {
      if (requirement.id === "1") return [{ id: "1", ...PASSED, real: { pass: false, reason: "mocks the thing under test" } }];
      if (requirement.id === "2") return [{ id: "2", checks: { pass: true } }];
      if (requirement.id === "3") return [];
      return [{ id: requirement.id, ...PASSED }];
    }) }));
    const plan = planOf(flat(["Totals include tax", "Totals round to cents", "Totals show the currency", "Totals are never negative"]));
    await w.review(plan);
    const rows = await w.rows(plan);
    expect(provenIds(rows)).toEqual(["4"]);
    expect(rows.find((row) => row.claimId === "1")!.ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "review_failed" });
    expect(rows.find((row) => row.claimId === "2")!.ruleVerdict).toMatchObject({ result: "could_not_check", review: { ran: false, failure: "malformed" } });
    expect(rows.find((row) => row.claimId === "3")!.ruleVerdict).toMatchObject({ result: "could_not_check", reason: "review_not_checked", review: { ran: false, failure: NOT_ANSWERED } });
  });

  // Kills: a missing answer being asked again for ever (it was paid for), or read as a pass on the next read.
  it("a missing answer is final for the same code: couldn't check, never asked again, never Proven", async () => {
    const w = world((prompt) => JSON.stringify({ answers: promptRequirements(prompt).filter((requirement) => requirement.id !== "2").map((requirement) => ({ id: requirement.id, ...PASSED })) }));
    const plan = planOf(flat(["Totals include tax", "Totals round to cents"]));
    await w.review(plan);
    expect(await w.review(plan)).toBe("already");
    expect(w.prompts).toHaveLength(1);
    const kept = await readKeptTestRules(w.deps, await w.workspace(), CODE.digest);
    expect(kept!.reviews[testReviewKeyForRequirement("proposed-1", "2")]).toEqual({ ran: false, failure: NOT_ANSWERED });
    expect(provenIds(await w.rows(plan))).toEqual(["1"]);
  });

  // Kills: the old reply (one verdict for all) still being read.
  it("a reply with one verdict and no answers by id does not read: no requirement is Proven", async () => {
    const w = world(() => JSON.stringify(PASSED));
    const plan = planOf(flat(["Totals include tax", "Totals round to cents"]));
    await w.review(plan);
    const rows = await w.rows(plan);
    expect(provenIds(rows)).toEqual([]);
    for (const row of rows) expect(row.ruleVerdict, row.claimId).toMatchObject({ result: "could_not_check", review: { ran: false, failure: "malformed" } });
  });
});

describe("the reviewer can answer only for the ids it was given", () => {
  // Kills: an answer for an id outside the call being kept (a forged pass, or a pass for a requirement another call shows and fails).
  it("a forged id is dropped, and a pass for a requirement of the OTHER call never replaces that call's own fail", async () => {
    const texts = Array.from({ length: 12 }, (_, index) => `Report line ${String(index + 1)} shows the right total`);
    const plan = planOf(flat(texts));
    const w = world((prompt) => {
      const shown = promptRequirements(prompt).map((requirement) => requirement.id);
      const first = shown.includes("1");
      // The first call passes its own ids, and forges passes for 11 and 12 (shown only in the last call) and for an id nobody has; the last call fails 11 and 12; the one between passes its own.
      const answers = first ? [...shown.map((id) => ({ id, ...PASSED })), { id: "11", ...PASSED }, { id: "12", ...PASSED }, { id: "99", ...PASSED }]
        : shown.includes("11") ? shown.map((id) => ({ id, ...PASSED, checks: { pass: false, reason: "does not assert the total" } })) : shown.map((id) => ({ id, ...PASSED }));
      return JSON.stringify({ answers });
    });
    await w.review(plan);
    expect(w.prompts.map((prompt) => promptRequirements(prompt).map((requirement) => requirement.id))).toEqual([["1", "2", "3", "4", "5"], ["6", "7", "8", "9", "10"], ["11", "12"]]);
    const kept = await readKeptTestRules(w.deps, await w.workspace(), CODE.digest);
    expect(Object.keys(kept!.reviews).sort()).toEqual(flatIds(plan.claims).map((id) => testReviewKeyForRequirement("proposed-1", id)).sort());
    const rows = await w.rows(plan);
    expect(provenIds(rows)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
    for (const id of ["11", "12"]) expect(rows.find((row) => row.claimId === id)!.ruleVerdict, id).toMatchObject({ reason: "review_failed" });
  });

  // Kills: a duplicate answer (a pass and a fail for one id) being read by whichever came first.
  it("an id answered twice reads as not answered; an id the call was not given is never in the answers", () => {
    const requirements = [{ id: "1", text: "a" }, { id: "2", text: "b" }];
    const answers = outcomesOfReply({ answers: [{ id: "1", ...PASSED }, { id: "1", ...PASSED, checks: { pass: false, reason: "no" } }, { id: "2", ...PASSED }, { id: "3", ...PASSED }] }, requirements, "+x");
    expect(Object.keys(answers).sort()).toEqual(["1", "2"]);
    expect(answers["1"]).toEqual({ ran: false, failure: NOT_ANSWERED });
    expect(answers["2"]).toMatchObject({ ran: true });
    // Anything but `{ answers: [...] }` is malformed for every id.
    for (const reply of [null, [], "x", { answers: {} }, { answers: [], extra: 1 }, PASSED]) expect(outcomesOfReply(reply, requirements, "+x"), JSON.stringify(reply)).toEqual({ "1": { ran: false, failure: "malformed" }, "2": { ran: false, failure: "malformed" } });
  });
});

// ---- the requirement texts reach the reviewer whole

describe("requirement texts are never cut: a long list is split over calls", () => {
  // Kills: the 4,000-character cut (the last requirements silently missing from the prompt while their rows read Proven).
  it("every requirement is shown whole in exactly one call, a requirement over the limit alone, and every one is answered", async () => {
    const long = `The export ${"handles a very long and detailed requirement text ".repeat(120)}end.`;
    const texts = [...Array.from({ length: 24 }, (_, index) => `Requirement ${String(index + 1)} ${"is described with ordinary words ".repeat(5)}done.`), long];
    expect(long.length).toBeGreaterThan(REQUIREMENTS_PER_CALL_MAX_CHARS);
    const plan = planOf(flat(texts));
    const w = world(perRequirement(() => PASSED));
    await w.review(plan);
    const shown = w.prompts.map((prompt) => promptRequirements(prompt));
    expect(shown.flat().map((requirement) => requirement.id).sort()).toEqual(flatIds(plan.claims).sort());
    for (const [index, text] of texts.entries()) expect(shown.flat().find((requirement) => requirement.id === String(index + 1))!.text, String(index + 1)).toBe(text);
    for (const call of shown) expect(call.length).toBeLessThanOrEqual(REQUIREMENTS_PER_CALL_MAX);
    expect(shown.find((call) => call.some((requirement) => requirement.text === long))).toHaveLength(1);
    expect(provenIds(await w.rows(plan))).toHaveLength(25);
  });

  it("the split: in order, each requirement in exactly one chunk, by count and by characters", () => {
    const items = (lengths: number[]) => lengths.map((length, index) => ({ id: String(index), text: "x".repeat(length) }));
    expect(requirementChunksOf(items([10, 10, 10]), 25, 10).map((chunk) => chunk.map((entry) => entry.id))).toEqual([["0", "1"], ["2"]]);
    expect(requirementChunksOf(items([5000, 10]), 4000, 10).map((chunk) => chunk.map((entry) => entry.id))).toEqual([["0"], ["1"]]);
    expect(requirementChunksOf(items(Array.from({ length: 21 }, () => 1)), 4000, 10).map((chunk) => chunk.length)).toEqual([10, 10, 1]);
    expect(requirementChunksOf([], 4000, 10)).toEqual([]);
  });

  it("the prompt holds each requirement with its id, and asks for an answer per id and no other", () => {
    const text = `A requirement ${"with many words ".repeat(400)}`;
    const prompt = testReviewPrompt({ requirements: [{ id: "7", text }], testDiff: "+x", results: { candidate: "passed", original: { verdict: "proves_change", reason: "failed_on_old" } } }, "B");
    expect(promptRequirements(prompt)).toEqual([{ id: "7", text }]);
    expect(prompt).toMatch(/exactly one answer for each listed requirement id, using the id exactly as given, and no other ids/u);
    expect(prompt).toMatch(/a requirement the test does not check fails only that requirement, never another one/u);
  });

  // Kills: a whole call's failure (an outage, a timeout) spreading to the other call's requirements.
  it("a call that fails leaves only its own requirements unanswered", async () => {
    const answers = await reviewRovaraTest({
      call: async ({ prompt }) => { if (prompt.includes("\"id\":\"11\"")) throw new Error("connection refused"); return JSON.stringify({ answers: promptRequirements(prompt).map((requirement) => ({ id: requirement.id, ...PASSED })) }); },
      model: { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false }, meter: async () => true, timeoutMs: 5_000,
      requirements: Array.from({ length: 12 }, (_, index) => ({ id: String(index + 1), text: `r${String(index + 1)}` })), testDiff: "+x", results: { candidate: "passed", original: { verdict: "proves_change", reason: "failed_on_old" } },
    });
    expect(Object.keys(answers)).toHaveLength(12);
    for (const id of ["11", "12"]) expect(answers[id], id).toEqual({ ran: false, failure: "unavailable" });
    for (let id = 1; id <= 10; id += 1) expect(answers[String(id)], String(id)).toMatchObject({ ran: true });
  });
});

// ---- a kept review answers only what it was shown

describe("a kept answer stands only for the requirement and the words it was asked about", () => {
  // Kills: a requirement added to the plan after the review was kept (the row settled) never being asked, or read as Proven from another's answer; a reworded requirement read from the answer to its old words.
  it("a new requirement and an edited one are asked; the unchanged one is not asked again", async () => {
    const w = world(perRequirement(() => PASSED));
    const before = planOf(flat(["Totals include tax", "Totals round to cents"]));
    await w.review(before);
    expect(provenIds(await w.rows(before))).toEqual(["1", "2"]);
    const after = planOf([{ id: "1", text: "Totals include tax" }, { id: "2", text: "Totals round half up to cents" }, { id: "3", text: "Totals show the currency" }]);
    // Before asking: the edited and the new requirement read as not asked (never the old answer), the unchanged one keeps its own.
    const waiting = await w.rows(after);
    expect(provenIds(waiting)).toEqual(["1"]);
    for (const id of ["2", "3"]) expect(waiting.find((row) => row.claimId === id)!.ruleVerdict, id).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    expect(await w.review(after)).toBe("reviewed");
    expect(w.prompts).toHaveLength(2);
    expect(promptRequirements(w.prompts[1]!)).toEqual([{ id: "2", text: "Totals round half up to cents" }, { id: "3", text: "Totals show the currency" }]);
    expect(provenIds(await w.rows(after))).toEqual(["1", "2", "3"]);
  });

  // Kills: a version bump that skips the review (a row of the older rules read as settled), or the per-check verdict of an older row read as any requirement's answer.
  it("a row kept by the per-check review (no review rules version) is read as nothing reviewed, and every requirement is asked again", async () => {
    const w = world(perRequirement(judgeEach));
    const plan = planOf(X9);
    const key = testReviewsKey(await w.workspace(), CODE.digest);
    await w.store.put({ item: { ...key, entityType: "TEST_REVIEWS", proofRules: PROOF_RULES_VERSION, candidateDigest: CODE.digest, reviewedAt: now, reviews: { [testReviewKey("proposed-1")]: { ran: true, verdict: { checks: yes("x"), failsForRightReason: yes("x"), real: yes("x") } } }, attempts: { [testReviewKey("proposed-1")]: 1 }, testSources: [] } });
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("unsettled");
    expect(provenIds(await w.rows(plan))).toEqual([]);
    expect(await w.review(plan)).toBe("reviewed");
    expect(w.prompts.flatMap((prompt) => promptRequirements(prompt).map((requirement) => requirement.id))).toEqual(flatIds(plan.claims));
    const row = await w.store.get(key);
    expect(row?.["reviewRules"]).toBe(TEST_REVIEW_RULES_VERSION);
    expect(Object.keys(row?.["reviews"] as object)).not.toContain(testReviewKey("proposed-1"));
    expect(provenIds(await w.rows(plan))).toEqual(["1", "2", "3", "4", "5", "7"]);
  });
});
