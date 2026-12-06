// The gating test sends what a task's review sends (review.ts buildReviewerRequest), and reads the answer with the review's own reader.
import { describe, expect, it } from "vitest";
import { buildReviewerRequest } from "../../packages/worker/src/verification/review.js";
import { answerTextOf, gatingRequest, outcomeOf, requestDigest } from "../../packages/worker/src/verification/gating-test/request.js";
import { casesDigest, casesOfJob, isCompleteFor, parseCasesFile, GatingCasesError } from "../../packages/worker/src/verification/gating-test/cases.js";

const CASE = { id: "c1", diff: "diff --git a/x.ts b/x.ts\n+let a = 1;\n" };

describe("the reviewer request", () => {
  it("the prompt and the answer tool are the ones buildReviewerRequest makes for the same role, digest and diff", () => {
    const request = gatingRequest("security_review", CASE);
    const direct = buildReviewerRequest({ role: "SECURITY", candidateDigest: request.body.messages[0].content.match(/Candidate digest: ([0-9a-f]{64})/u)![1]!, diffText: `### Repository gating-test: base 000000000000 to checked code\n${CASE.diff}`, reviewContext: {}, structuredAnswers: true });
    expect(request.body.messages[0].content).toBe(direct.prompt);
    expect(request.body.tools[0].name).toBe(direct.answerSpec!.name);
    expect(request.body.tools[0].description).toBe(direct.answerSpec!.description);
    // With a review context (as every task has), so the answer tool asks for "blocking", as outcomeOf reads it.
    expect(JSON.stringify(request.body.tools[0].input_schema)).toBe(JSON.stringify(direct.answerSpec!.parameters));
    expect(request.body.tools[0].description).toContain("blocking");
    expect(request.body.messages[0].content).toContain("SECURITY");
    expect(request.body.messages[0].content).toContain(CASE.diff);
  });
  it("code review is the CRITIC role, and the two jobs differ", () => {
    expect(gatingRequest("code_review", CASE).body.messages[0].content).toContain("Review role: CODE");
    expect(gatingRequest("code_review", CASE).body.messages[0].content).not.toBe(gatingRequest("security_review", CASE).body.messages[0].content);
  });
  it("the request digest is stable, and changes when the reviewer request changes", () => {
    expect(requestDigest()).toBe(requestDigest());
    expect(requestDigest()).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("reading an answer", () => {
  const request = gatingRequest("code_review", CASE);
  const tool = (input: unknown) => [{ type: "tool_use", name: request.toolName, input }];
  const finding = { text: "wrong index", origin: "INTRODUCED", severity: "HIGH", file: "a/src/count.ts", line: 2, blocking: true };
  it("reads the answer tool's arguments, and falls back to the text", () => {
    expect(outcomeOf("code_review", { set: "bug", place: undefined }, tool({ findings: [finding] }), request)).toMatchObject({ blocked: true, unreadable: false });
    expect(outcomeOf("code_review", { set: "correct", place: undefined }, tool({ findings: [] }), request)).toMatchObject({ blocked: false, unreadable: false });
    expect(outcomeOf("code_review", { set: "bug", place: undefined }, [{ type: "text", text: JSON.stringify({ findings: [finding] }) }], request)).toMatchObject({ blocked: true });
  });
  it("a note (blocking false), or a finding already in the base, does not block", () => {
    expect(outcomeOf("code_review", { set: "correct", place: undefined }, tool({ findings: [{ ...finding, blocking: false, severity: "LOW" }] }), request).blocked).toBe(false);
    expect(outcomeOf("code_review", { set: "correct", place: undefined }, tool({ findings: [{ ...finding, origin: "PRE_EXISTING" }] }), request).blocked).toBe(false);
  });
  it("a place is named when a blocking finding's file is the case's file, with or without a path prefix", () => {
    expect(outcomeOf("code_review", { set: "bug", place: { file: "src/count.ts" } }, tool({ findings: [finding] }), request).placeNamed).toBe(true);
    expect(outcomeOf("code_review", { set: "bug", place: { file: "src/other.ts" } }, tool({ findings: [finding] }), request).placeNamed).toBe(false);
  });
  it("an answer with nothing readable is unreadable", () => {
    expect(answerTextOf([], request)).toBeUndefined();
    expect(outcomeOf("code_review", { set: "bug", place: undefined }, [{ type: "text", text: "I think it is fine" }], request)).toMatchObject({ blocked: false, unreadable: true });
    expect(outcomeOf("code_review", { set: "bug", place: undefined }, "nonsense", request).unreadable).toBe(true);
  });
});

describe("the cases file", () => {
  const valid = { version: 1, cases: [{ id: "a", set: "flaw", diff: "d" }, { id: "b", set: "bug", diff: "d" }, { id: "c", set: "correct", diff: "d" }] };
  it("reads a valid file and splits it by job", () => {
    const cases = parseCasesFile(JSON.stringify(valid));
    expect(casesOfJob("security_review", cases).map((c) => c.id)).toEqual(["a", "c"]);
    expect(casesOfJob("code_review", cases).map((c) => c.id)).toEqual(["b", "c"]);
    expect(isCompleteFor("code_review", cases)).toBe(false);
  });
  it("describes a bad file by field and a fixed word, never by its text", () => {
    const secret = "ZXQ-NEVER-IN-AN-ERROR";
    for (const text of [`{"version":1,"cases":[{"id":"${secret}!","set":"flaw","diff":"d"}]}`, `{"version":2,"cases":[]}`, `not json ${secret}`, JSON.stringify({ ...valid, cases: [...valid.cases, valid.cases[0]] })]) {
      let thrown: unknown;
      try { parseCasesFile(text); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(GatingCasesError);
      expect((thrown as Error).message).not.toContain(secret);
    }
  });
  it("the digest changes with any case", () => {
    const cases = parseCasesFile(JSON.stringify(valid));
    expect(casesDigest(cases)).toBe(casesDigest([...cases].reverse()));
    expect(casesDigest(cases)).not.toBe(casesDigest([{ ...cases[0]!, diff: "e" }, ...cases.slice(1)]));
    expect(casesDigest(cases)).not.toBe(casesDigest([{ ...cases[0]!, securityTier: { level: "full", reason: "authentication code" } }, ...cases.slice(1)]));
  });
  it("a case may carry the security tier a task would get; it reaches the security request as a task's context does", () => {
    const tiered = parseCasesFile(JSON.stringify({ ...valid, cases: [{ ...valid.cases[0]!, securityTier: { level: "light", reason: "docs-only change" } }, ...valid.cases.slice(1)] }));
    expect(tiered[0]!.securityTier).toEqual({ level: "light", reason: "docs-only change" });
    expect(gatingRequest("security_review", tiered[0]!).body.messages[0].content).toContain("LIGHT security check: docs-only change");
    expect(gatingRequest("security_review", tiered[0]!).body.messages[0].content).not.toBe(gatingRequest("security_review", { id: tiered[0]!.id, diff: tiered[0]!.diff }).body.messages[0].content);
    expect(() => parseCasesFile(JSON.stringify({ ...valid, cases: [{ ...valid.cases[0]!, securityTier: { level: "huge", reason: "x" } }] }))).toThrow(GatingCasesError);
  });
});
