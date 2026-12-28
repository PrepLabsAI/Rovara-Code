// The code reviewer's answer to the question about a changed test: read the way a model writes it, said in plain words, and never shown with its internal marker (beta 2026-12-27, task X11: "The reviews found 1 problem
// Rovara couldn't fix by itself: TEST-CHANGE-NO: test/notes.test.js :: the reviewer did not answer"). The same words come from every place that shows a stored finding, so a record made before the marker was kept out of
// the stored text still reads plainly.
import { describe, expect, it } from "vitest";
import {
  NOT_FIXED_LEAD, WorkflowSnapshotSchema, workflowFindingFingerprint, changedTestUnchecked, createCandidateManifest, createWorkflowSnapshot, openReviewFindings, plainFindingText, readTestChangeAnswer, reviewStopOf, testChangeAnswerWords,
} from "@agentx/contracts";
import { checksViewOf } from "../../packages/broker/src/core/task-view/checks.js";
import { workflowPullRequestBody, workflowPullRequestStatusLines } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";

const NOW = "2026-12-27T10:00:00.000Z";
const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const code = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const MARKER = /TEST-CHANGE|did not answer/iu;

describe("reading an answer to the test-change question", () => {
  it("reads the marker, the test and the reason, with what a model adds around them", () => {
    expect(readTestChangeAnswer("TEST-CHANGE-YES: test/notes.test.js :: the request needs the queue url")).toEqual({ follows: true, test: "test/notes.test.js", why: "the request needs the queue url" });
    expect(readTestChangeAnswer("* **TEST-CHANGE-NO:** `test/notes.test.js` :: it hides a failure")).toEqual({ follows: false, test: "test/notes.test.js", why: "it hides a failure" });
    expect(readTestChangeAnswer("test-change-yes: \"test/notes.test.js\" ::\n  the setup now returns the queue")).toEqual({ follows: true, test: "test/notes.test.js", why: "the setup now returns the queue" });
    expect(readTestChangeAnswer("TEST-CHANGE-YES: tests/test_retry.py::test_a :: ok")).toEqual({ follows: true, test: "tests/test_retry.py::test_a", why: "ok" });
  });

  it("reads nothing from a line with no reason, no test, or no marker", () => {
    for (const text of ["TEST-CHANGE-YES: test/notes.test.js", "TEST-CHANGE-YES: test/notes.test.js :: ", "TEST-CHANGE-YES: :: because", "the test change is fine"]) expect(readTestChangeAnswer(text), text).toBeUndefined();
  });
});

describe("an answer said as a person reads it", () => {
  it("names the kind of change, the test and the reason; a yes follows from the request, a no does not", () => {
    expect(testChangeAnswerWords({ follows: true, test: "a.test.js", why: "the request adds it" }, "update")).toBe("The changed test `a.test.js` follows from the request: the request adds it.");
    expect(testChangeAnswerWords({ follows: false, test: "a.test.js", why: "it is not asked for." }, "remove")).toBe("The removed test `a.test.js` does not follow from the request: it is not asked for.");
    expect(testChangeAnswerWords({ follows: false, test: "a`b.test.js", why: "x" }, "skip")).toBe("The skipped test `a'b.test.js` does not follow from the request: x.");
  });

  it("says a record an older build kept for silence as what it was: Rovara could not check", () => {
    expect(plainFindingText("TEST-CHANGE-NO: test/notes.test.js :: the reviewer did not answer")).toBe("Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing: the code review gave no answer to that question.");
  });

  it("changes only the answers: other findings are returned as they are, a restated one keeps its lead, a marker with no reason has no marker left", () => {
    expect(plainFindingText("The retry loop never stops (src/a.ts)")).toBe("The retry loop never stops (src/a.ts)");
    expect(plainFindingText(`${NOT_FIXED_LEAD}TEST-CHANGE-NO: a.test.js :: still wrong`)).toBe(`${NOT_FIXED_LEAD}The changed test \`a.test.js\` does not follow from the request: still wrong.`);
    expect(plainFindingText("TEST-CHANGE-NO: a.test.js")).toBe("The code review did not accept a changed test: a.test.js");
    expect(plainFindingText("TEST-CHANGE-YES: a.test.js")).not.toMatch(MARKER);
  });

  it("the stop for a review that gave no answer names the changed test (one, or how many), only for the code review's missing answer", () => {
    expect(changedTestUnchecked("test/notes.test.js", 1)).toBe("Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing: the code review gave no answer to that question. Retry the review to ask again.");
    expect(changedTestUnchecked("a.test.js", 3)).toContain("the 3 changed tests (the first is `a.test.js`) still test the same thing");
    const reports = (role: string, failureReason: string) => [{ role, status: "UNKNOWN", failureReason }];
    expect(reviewStopOf(reports("CRITIC", "RESPONSE_MISSING"), { first: "a.test.js", count: 1 })).toMatchObject({ code: "REVIEW_COULD_NOT_RUN", params: { test: "a.test.js", tests: 1 }, cause: changedTestUnchecked("a.test.js", 1) });
    // Any other reason, the security review, or no open question keeps the ordinary words.
    expect(reviewStopOf(reports("CRITIC", "TIMEOUT"), { first: "a.test.js", count: 1 })?.cause).toBe("The code review could not run: it ran out of time.");
    expect(reviewStopOf(reports("CRITIC", "TIMEOUT"), { first: "a.test.js", count: 1 })?.params).toEqual({ role: "CRITIC", reason: "TIMEOUT" });
    expect(reviewStopOf(reports("SECURITY", "RESPONSE_MISSING"), { first: "a.test.js", count: 1 })?.cause).toBe("The security review could not run: the reviewer gave no answer.");
    expect(reviewStopOf(reports("CRITIC", "RESPONSE_MISSING"))?.cause).toBe("The code review could not run: the reviewer gave no answer.");
  });
});

describe("every place that shows a stored finding says the answer in plain words", () => {
  const legacy = "TEST-CHANGE-NO: test/notes.test.js :: the reviewer did not answer";
  const workflow = () => WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.0.0" }),
    stage: "REVIEW", state: "BLOCKED", candidate: code,
    verification: { candidateDigest: code.digest, producer: "broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "unit", status: "PASS" }] },
    reviews: [
      { operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: code.digest, role: "CRITIC", provider: "p", version: "1", status: "FINDINGS", readOnly: true, recordedAt: NOW,
        findings: [{ text: legacy, origin: "INTRODUCED" }, { text: "TEST-CHANGE-YES: test/other.test.js :: the request changes it", origin: "INTRODUCED", blocking: false }] },
      { operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: code.digest, role: "SECURITY", provider: "p", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: NOW },
    ],
  });

  it("the findings the owner accepts or sends back (the task action, Slack, the tool list)", () => {
    expect(openReviewFindings(workflow()).map((finding) => finding.text)).toEqual(["Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing: the code review gave no answer to that question."]);
  });

  it("the task's review row, its blocking findings and its notes", () => {
    const row = checksViewOf({ taskId, workflow: workflow(), plan: undefined, pack: undefined, links: undefined, codeDetails: true, evidenceLinks: true }).reviews[0]!;
    expect(JSON.stringify(row)).not.toMatch(MARKER);
    expect(JSON.stringify(row)).toContain("Rovara could not check whether the changed test");
    expect(JSON.stringify(row)).toContain("The changed test `test/other.test.js` follows from the request: the request changes it.");
  });

  it("the pull request description's notes", () => {
    const notes = WorkflowSnapshotSchema.parse({ ...workflow(), stage: "PULL_REQUEST", state: "READY", reviews: workflow().reviews!.map((review) => ({ ...review, status: "PASS", findings: review.findings.map((finding) => ({ ...finding, blocking: false })) })) });
    const text = workflowPullRequestStatusLines(notes).join("\n");
    expect(text).not.toMatch(MARKER);
    expect(text).toContain("Rovara could not check whether the changed test `test/notes.test.js`");
  });

  it("the accepted findings the pull request lists, as the description's lines and as the check's verdict, whatever an older build stored", () => {
    const base = workflow();
    const critic = base.reviews!.find((review) => review.role === "CRITIC")!;
    const finding = critic.findings[0]!;
    const accepted = WorkflowSnapshotSchema.parse({
      ...base, stage: "PULL_REQUEST", state: "READY",
      acceptedFindings: [{ candidateDigest: code.digest, role: "CRITIC", fingerprint: workflowFindingFingerprint("CRITIC", finding), text: finding.text, reason: "I checked it by hand", actorId: "a".repeat(64), at: NOW }],
    });
    const lines = workflowPullRequestStatusLines(accepted).join("\n");
    expect(lines).toContain("accepted: I checked it by hand");
    expect(lines).toContain("Rovara could not check whether the changed test `test/notes.test.js`");
    expect(lines).not.toMatch(MARKER);
    const body = workflowPullRequestBody({ title: "Retry payments" }, accepted, "Approved plan", undefined);
    expect(body).toContain("Rovara could not check whether the changed test `test/notes.test.js`");
    expect(body).not.toMatch(MARKER);
  });
});
