// OP-RULES 1227 (H3, owner B): where the INDEPENDENT text review confirmed a requirement as file text and passed it, for this code, the words' list (`requirementIsAboutFileText`) no longer overrules the proof in the summary every surface
// reads. With no such review, a failed one, one that read another kind, a doubted row, or a review kept for other code, the words decide as before. The file check that failed on the unchanged code is still required (the table's own rule,
// unchanged). A BEHAVIOUR requirement worded like text must stay not proven: the review is asked to call it behaviour (`kindReviewPrompt`), and any other reviewer reading keeps it so.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, builtinFileCheckCommand, mergeProofStandingOf, requirementIsAboutFileText, requirementIsAboutFileTextBeyondNames, testReviewKeyForRequirement, type PlanClaim, type PlanDocument, type RequirementKind } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot } from "../../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary, rowCountsAsProven } from "../../../packages/broker/src/core/proof/proof-summary.js";
import type { ProofRow } from "../../../packages/broker/src/core/proof/proof-table.js";
import { testSourcesOf } from "../../../packages/broker/src/core/build-step/test-review-run.js";
import { kindReviewKeyFor } from "../../../packages/broker/src/core/proof/row-kind.js";
import { kindReviewPrompt } from "../../../packages/broker/src/core/build-step/kind-review.js";

const taskId = "7b1c52e3-1d53-4a53-9d3b-0b6e9d0e2c24";
const now = "2026-12-27T09:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const READER = { id: "proposed-1", label: "README holds the section", command: { cwd: "app", executable: "grep", args: ["-q", "## New user questions", "README.md"], timeoutSeconds: 30 } };
const READER_DOCS = { id: "proposed-1", label: "README holds the section", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: "app", path: "README.md", text: "## New user questions" }), timeoutSeconds: 30 } };
const SUITE = { id: "proposed-2", label: "order tests pass", command: { cwd: "app", executable: "vitest", args: ["run"], timeoutSeconds: 120 } };
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const kindReview = (kind: RequirementKind, says = true): TestReviewOutcome => ({ ran: true, verdict: { checks: answer(says), failsForRightReason: answer(true), real: answer(true), kind } });
const unreadReview: TestReviewOutcome = { ran: false, failure: "malformed" };

const workflow = (docsOnly = false) => {
  const reviewed = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: docsOnly ? [READER_DOCS] : [READER, SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: docsOnly ? [{ checkId: "proposed-1", status: "PASS" }] : [{ checkId: "proposed-1", status: "PASS" }, { checkId: "proposed-2", status: "PASS" }] },
    reviews: [reviewed("CRITIC"), reviewed("SECURITY")], flow: { rulesVersion: 1, tier: docsOnly ? { level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now } : { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
};

type State = "none" | "confirmed" | "says_no" | "read_behaviour" | "read_detail" | "not_ran" | "other_claim" | "test_review_disputes" | "doubted" | "no_failing_reader";
const STATES: State[] = ["none", "confirmed", "says_no", "read_behaviour", "read_detail", "not_ran", "other_claim", "test_review_disputes", "doubted", "no_failing_reader"];

/** The table and the summary for ONE requirement tagged file-text, read by the plan's reader check, with this state of reviews. */
function build(text: string, state: State, tag: RequirementKind | null = "file-text", docsOnly = false) {
  const claims: PlanClaim[] = [{ id: "1", text, ...(tag === null ? {} : { kind: tag }) }];
  const plan: PlanDocument = {
    schemaVersion: 1, title: "Docs", why: [{ text: "Readers need it.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims,
    checks: { proposed: docsOnly ? [READER_DOCS] : [READER, SUITE], proves: { "proposed-1": ["1"], ...(docsOnly ? {} : { "proposed-2": [] }) }, expectOnBase: { "proposed-1": state === "no_failing_reader" ? "pass" : "fail", ...(docsOnly ? {} : { "proposed-2": "fail" }) } },
  };
  const reviews: Record<string, TestReviewOutcome> = {
    none: {}, confirmed: { [kindReviewKeyFor("1")]: kindReview("file-text", true) }, says_no: { [kindReviewKeyFor("1")]: kindReview("file-text", false) },
    read_behaviour: { [kindReviewKeyFor("1")]: kindReview("behaviour") }, read_detail: { [kindReviewKeyFor("1")]: kindReview("detail") }, not_ran: { [kindReviewKeyFor("1")]: unreadReview },
    other_claim: { [kindReviewKeyFor("2")]: kindReview("file-text", true) },
    test_review_disputes: { [kindReviewKeyFor("1")]: kindReview("file-text", true), [testReviewKeyForRequirement("proposed-2", "1")]: kindReview("behaviour") },
    doubted: { [kindReviewKeyFor("1")]: kindReview("file-text", true) }, no_failing_reader: { [kindReviewKeyFor("1")]: kindReview("file-text", true) },
  }[state];
  const patched = [{ path: "README.md", status: "modified", patch: "@@ -1 +1,2 @@\n+## New user questions" }];
  const proof: ProofContext = {
    plan, planOnly: true, checkBaseRuns: { "proposed-1": state === "no_failing_reader" ? "passed" : "failed", "proposed-2": "failed" },
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 0, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: READER.label, granularity: "check", verdict: "not_applicable", reason: "not_a_test" }] } as never,
    testRules: { reviews, testSources: testSourcesOf(patched) },
  };
  const files = { files: [{ repository: "app", path: "README.md", added: 4, removed: 0 }], complete: true };
  const built = proofParts(workflow(docsOnly), proof, files)!.table;
  if (state === "doubted") for (const row of built.rows) for (const item of row.evidence) item.notProvenReason = "doubted_by_plan_check";
  const checkResults = [{ checkId: "proposed-1", label: READER.label, status: "PASS" as const }, { checkId: "proposed-2", label: SUITE.label, status: "PASS" as const }];
  const summary = buildProofSummary({ table: built, checkResults });
  /** The summary as the OLD code reads it: the same table with the marker taken off every row. */
  const oldRows = built.rows.map((row): ProofRow => { const { textReviewed: _drop, ...rest } = row; void _drop; return rest; });
  const old = buildProofSummary({ table: { ...built, rows: oldRows }, checkResults });
  return { row: built.rows[0]!, summary, old, status: summary.requirements[0]!.status, oldStatus: old.requirements[0]!.status, provenBy: summary.requirements[0]!.provenBy };
}

// The words of a requirement about a document whose words the list reads as behaviour (a false alarm: the text is what is asked) and ones it reads as text.
// Documents whose words the list reads as behaviour only because they NAME something (a user, an endpoint, a route): a false alarm, lifted by a confirmed, passed text review.
const LIFTED = [
  "README.md gains a section answering three new-user questions, each as a question and its answer.",
  "README.md lists the endpoints and the routes each one serves.",
  "README.md names the status route.",
  "The README has a section for new users and customers.",
  "docs/limits.md names the endpoint and the user it is for.",
  "The CHANGELOG lists every new endpoint.",
];
// Documents whose words say an ACTION (returns, fails, when ...): the words keep their reading even beside a confirmed review.
const ACTING = [
  "The docs say the API returns 404 for a missing order.",
  "The guide tells a user what happens when the upload fails.",
  "README.md has a section: the page shows a confirmation after the user clicks Save.",
];
const WORDS_SAY_BEHAVIOUR = [...LIFTED, ...ACTING];
const WORDS_SAY_TEXT = [
  "README.md says users can reset their password from the settings screen.", "README.md contains a question for each new user, and its answer.", "The README tells users how to run the tests.",
  "The README explains that a user can click Save.", "A comment 'Run the tests with npm test.' is at the top of README.md", "The README has a section titled Contributing.",
];
// Behaviour requirements worded like text: what a person sees or a command does, whatever file holds the words.
const BEHAVIOUR_LIKE = [
  "The settings page shows the user's name.",
  "The README command works: running npm start serves the app on port 3000.",
  "A user can click Save and the page shows a confirmation.",
  "GET /status returns 200 with the build number.",
  "The banner text appears on the login page when the session has expired.",
  "The help text is displayed under the field when it is empty.",
  "Running the install command prints the usage text.",
  "The section for signed-in users lists their orders.",
  "The users page lists every user and the endpoint behind it.",
  "The dashboard route renders the order totals.",
  // A document only MENTIONED (or no document the subject): the review's word may not lift these, found by review of the first version.
  "The endpoint rejects a fourth attempt, as described in docs/limits.md.",
  "The api validates the token and the README lists it.",
  "Each user is limited to three attempts, as docs/policy.md says.",
  "The markdown preview bolds the user's text.",
  "The guide greets the user by name.",
  "The docs endpoint is served at /docs with an entry per route.",
  "docs/api.md is generated with every endpoint of the service.",
  "templates/welcome.md goes out to every new user.",
  "Users sign in with their email, and README.md mentions it.",
  "The CHANGELOG notes the new endpoint for orders.",
];

describe("the words' list does not overrule a text review that confirmed and passed, and nothing else changes", () => {
  it("the corpus is what it says: the words read WORDS_SAY_BEHAVIOUR as behaviour and WORDS_SAY_TEXT as text; only LIFTED is lifted by a review", () => {
    for (const text of WORDS_SAY_BEHAVIOUR) expect(requirementIsAboutFileText(text), text).toBe(false);
    for (const text of WORDS_SAY_TEXT) expect(requirementIsAboutFileText(text), text).toBe(true);
    for (const text of LIFTED) expect(requirementIsAboutFileTextBeyondNames(text), text).toBe(true);
    for (const text of [...ACTING, ...BEHAVIOUR_LIKE].filter((entry) => !requirementIsAboutFileText(entry))) expect(requirementIsAboutFileTextBeyondNames(text), text).toBe(false);
  });

  // Kills: the veto kept (the row stays Not proven although the independent review confirmed the text and passed), and the row proven with no reading file check.
  it.each(LIFTED)("%s: Proven by a file read with a confirmed, passed review; not proven in every other state", (text) => {
    const confirmed = build(text, "confirmed");
    expect(confirmed.row.textReviewed).toBe(true);
    expect(confirmed.row.basis).toBe("file_content");
    expect(confirmed.status).toBe("proven");
    expect(confirmed.provenBy).toBe("file-read");
    expect(confirmed.oldStatus).not.toBe("proven");
    // The surfaces read one summary: its level and the one-line proof follow the requirement's status.
    expect(confirmed.summary.level).not.toBe(confirmed.old.level);
    expect(mergeProofStandingOf(confirmed.summary)).not.toEqual(mergeProofStandingOf(confirmed.old));
    for (const state of STATES.filter((entry) => entry !== "confirmed")) {
      const built = build(text, state);
      expect(built.status, `${state}: ${text}`).not.toBe("proven");
      // (The `doubted` state sets the doubt on the finished table, which a real table that is doubted never reaches the marker with: the summary's own `rowCountsAsProven` is what stops it.)
      if (state !== "doubted") expect(built.row.textReviewed, `${state}: ${text}`).toBeUndefined();
    }
  });

  // Kills: the marker set from a kind review for a row the planner did not tag file-text (the review must CONFIRM the planner's reading: `textReviewPassed`), so the lift reaches a row the review has not vouched for.
  it.each(LIFTED)("%s: untagged, or tagged another kind, a kept file-text review does not lift the words", (text) => {
    for (const tag of [null, "behaviour", "keep", "detail"] as const) {
      const built = build(text, "confirmed", tag);
      expect(built.row.textReviewed, String(tag)).toBeUndefined();
      expect(built.status, String(tag)).toBe(built.oldStatus);
      expect(built.status, String(tag)).not.toBe("proven");
    }
  });

  // Kills: the marker set on a row proven by reading in a change with no runtime behaviour (an untagged row needs no review there): no review vouched for it, so the words keep their reading.
  it.each(LIFTED)("%s: in a docs-only change, an untagged row with no review is read by its words alone", (text) => {
    for (const state of ["none", "other_claim"] as const) {
      const built = build(text, state, null, true);
      expect(built.row.textReviewed, state).toBeUndefined();
      expect(built.status, state).toBe(built.oldStatus);
    }
  });

  // Kills: the veto lifted for a requirement whose words say an action (the page shows, the API returns, when it fails): a review that called it text would make it provable by reading a file.
  it.each(ACTING)("%s: a confirmed, passed review does not lift the words' reading of an action", (text) => {
    const built = build(text, "confirmed");
    expect(built.status).not.toBe("proven");
    expect(built.status).toBe(built.oldStatus);
  });

  // The words read two of the behaviour-worded requirements as text already (no behaviour word in them): they were provable by a reading file check before this change, review or not, and still are. The review's help here is the prompt.
  it("two behaviour-worded requirements the list never caught are unchanged: the list did not protect them before either", () => {
    const uncaught = BEHAVIOUR_LIKE.filter((text) => requirementIsAboutFileText(text));
    expect(uncaught).toHaveLength(2);
    for (const text of uncaught) for (const state of STATES) expect(build(text, state).status, `${state}: ${text}`).toBe(build(text, state).oldStatus);
  });

  // Kills: a requirement the words read as text changing (it was Proven by the words with a confirmed review before, and with none the words alone are not enough for a tagged row).
  it.each(WORDS_SAY_TEXT)("%s: the same status with or without the words overruling", (text) => {
    for (const state of STATES) { const built = build(text, state); expect(built.status, `${state}: ${text}`).toBe(built.oldStatus); }
  });

  // The cases that must STAY not proven: a behaviour requirement worded like text, in every review state a reviewer can leave it in. A reviewer that reads it as behaviour (the prompt asks so) or does not confirm it never lifts it.
  describe.each(BEHAVIOUR_LIKE)("behaviour worded like text: %s", (text) => {
    it.each(STATES.filter((state) => state !== "confirmed"))("stays not proven: %s", (state) => {
      const built = build(text, state);
      expect(built.status).not.toBe("proven");
      expect(built.status).toBe(built.oldStatus);
    });
    it("stays not proven when the planner tagged it behaviour or left it untagged, even beside a confirmed review of its own", () => {
      for (const tag of ["behaviour", "keep", null] as const) {
        const built = build(text, "confirmed", tag);
        expect(built.row.textReviewed, String(tag)).toBeUndefined();
        expect(built.status, String(tag)).toBe(built.oldStatus);
      }
    });
  });

  // The rest is the review's call (and the prompt asks it to): the review is asked to call a requirement that says what a page, program, command or call does or shows (or what a person sees or can do) behaviour, even when a file holds the words.
  it("the kind review is asked to read what a requirement ASKS FOR: behaviour when it says what a page, command, call or person does or sees", () => {
    const prompt = kindReviewPrompt({ requirements: [{ id: "1", text: BEHAVIOUR_LIKE[0]!, plannedKind: "file-text" }], addedText: "--- README.md\n+x" }, "B");
    expect(prompt).toMatch(/what it asks for IS that written text/u);
    expect(prompt).toMatch(/what a page, a screen, a program, a command or a call does or shows, or what a person can do or see, it is behaviour, even when a file holds the words/u);
    expect(prompt).toMatch(/When unsure, answer behaviour/u);
  });

  // Kills: the marker set on a row that was not confirmed by the review of THIS code (a row has only the reviews kept for its own code), or one a doubt set aside, or one with no failing reader.
  it("a row counts as proven for the summary only through `rowCountsAsProven`: a doubted or never-failing reader row is never lifted", () => {
    for (const state of ["doubted", "no_failing_reader"] as const) {
      const built = build(WORDS_SAY_BEHAVIOUR[0]!, state);
      expect(built.status, state).not.toBe("proven");
      expect(rowCountsAsProven(built.row), state).toBe(false);
    }
  });
});

describe("old reader against new, over every requirement x every review state", () => {
  it("only a requirement the words read as behaviour, with a confirmed, passed review, changes, and only to Proven by a file read", () => {
    const corpus = [...WORDS_SAY_BEHAVIOUR.map((text) => ({ text, set: "words say behaviour" })), ...WORDS_SAY_TEXT.map((text) => ({ text, set: "words say text" })), ...BEHAVIOUR_LIKE.map((text) => ({ text, set: "behaviour worded like text" }))];
    const count: Record<string, number> = { cells: 0, changed: 0, changedToProven: 0, unchangedNotProven: 0, unchangedProven: 0, notConfirmedButProven: 0, behaviourLikeChanged: 0, behaviourLikeUnchangedProven: 0 };
    for (const { text, set } of corpus) {
      for (const state of STATES) {
        const built = build(text, state);
        count["cells"]! += 1;
        if (built.status !== built.oldStatus) {
          count["changed"]! += 1;
          // The only class that changes: the words read it as behaviour, the review confirmed file text and passed (and nothing else was wrong).
          expect({ state, wordsSayText: requirementIsAboutFileText(text), onlyNames: requirementIsAboutFileTextBeyondNames(text), now: built.status, was: built.oldStatus === "proven" ? "proven" : "not proven" }, text).toEqual({ state: "confirmed", wordsSayText: false, onlyNames: true, now: "proven", was: "not proven" });
          if (built.status === "proven") count["changedToProven"]! += 1;
          if (set === "behaviour worded like text") count["behaviourLikeChanged"]! += 1;
        } else if (built.status === "proven") { count["unchangedProven"]! += 1; if (set === "behaviour worded like text") count["behaviourLikeUnchangedProven"]! += 1; } else count["unchangedNotProven"]! += 1;
        // Without a confirmed, passed review nothing is Proven by the words' list's absence: any proven cell that is not "confirmed" would be a false Proven (the plain-words cases are Proven in `confirmed` only, as before).
        if (state !== "confirmed" && built.status === "proven") count["notConfirmedButProven"]! += 1;
      }
    }
    if (process.env["COMPARE_OUT"] !== undefined) writeFileSync(process.env["COMPARE_OUT"], JSON.stringify({ corpus: corpus.length, states: STATES.length, ...count }));
    expect(count["notConfirmedButProven"]).toBe(0);
    // Exactly the requirements that name a document and whose only behaviour words are names change, in the confirmed state; no behaviour-like requirement does.
    expect(count["changed"]).toBe(LIFTED.length);
    expect(count["changedToProven"]).toBe(LIFTED.length);
    expect(count["behaviourLikeChanged"]).toBe(0);
  });
});

describe("the words' reading of a reviewed row, over generated sentences", () => {
  // The rule on words alone: a reviewed row's reading is the old reading or, where it names a document and every behaviour word is a name, text. An independent oracle (its own list of action words) checks every sentence that changed.
  it("old reading implies the new one; a sentence changes only when it names a document and holds no action word", () => {
    let state = 1227;
    const random = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const SUBJECTS = ["README.md", "The README", "The docs", "The guide", "CONTRIBUTING.md", "The settings page", "The dashboard", "The login screen", "The CLI", "src/app.js", "The API", "The /status endpoint", "The users page"];
    const VERBS = ["has a section on", "gains a section answering", "lists", "names", "tells", "shows", "returns", "renders", "explains", "documents", "answers", "can open", "sends", "stores", "runs", "contains"];
    const OBJECTS = ["three new-user questions", "the endpoints and routes", "the status route", "a question for each customer", "the order totals", "a confirmation", "404 for a missing order", "how to run the tests", "the visitors' questions", "an error", "the build number", "the API"];
    const TAILS = ["", ", each as a question and its answer.", " when the upload fails.", " after the user signs in.", " if the session expired.", ".", " for new users.", " on every request."];
    const ACTION = /\b(?:can|cannot|return|respond|call|invoke|trigger|fire|sent|emit|throw|raise|render|display|show|click|request|when|whenever|if|unless|after|fail|error|post|submit|save|store|create|delete|update|send|run|execute)\w*/iu;
    const DOCUMENT = /\b(?:readme|contributing|changelog|docs|documentation|guide|markdown|wiki)\b|\.(?:md|mdx|rst|txt|adoc)\b/iu;
    const count = { sentences: 0, wordsSayText: 0, changed: 0, oracleDisagrees: 0, oldButNotNew: 0 };
    for (let at = 0; at < 6000; at += 1) {
      const text = `${pick(SUBJECTS)} ${pick(VERBS)} ${pick(OBJECTS)}${pick(TAILS)}`;
      const old = requirementIsAboutFileText(text);
      const now = old || requirementIsAboutFileTextBeyondNames(text);
      count.sentences += 1;
      if (old) count.wordsSayText += 1;
      if (old && !now) count.oldButNotNew += 1;
      if (now !== old) {
        count.changed += 1;
        // `ACTION` also holds "request"/"error"... words the list calls action: a changed sentence must hold none of the oracle's action words, and must name a document.
        const documentSubject = /^(?:the\s+)?(?:readme(?:\.md)?|contributing(?:\.md)?|changelog|docs|guide)\s+(?:has|gains|lists|names|contains|holds|says|answers)\b/iu.test(text) || /^[\w.-]+\.md\s+(?:has|gains|lists|names|contains)\b/iu.test(text);
        if (ACTION.test(text.replace(/\b(?:new-user|users?|customers?|visitors?|endpoints?|routes?|API)\b/giu, " ")) || !DOCUMENT.test(text) || !documentSubject) count.oracleDisagrees += 1;
      }
    }
    if (process.env["COMPARE_OUT_WORDS"] !== undefined) writeFileSync(process.env["COMPARE_OUT_WORDS"], JSON.stringify(count));
    expect(count.oldButNotNew).toBe(0);
    expect(count.oracleDisagrees).toBe(0);
    expect(count.changed).toBeGreaterThan(50);
    expect(count.changed).toBeLessThan(count.sentences - count.wordsSayText);
  });
});
