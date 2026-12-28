// OP-RULES 1227 (owner C, E2): the screen rule (T4 and T5: a test must name what the requirement names, on a page, and be about the change) is not applied to a requirement that is a CALL. The lift needs ALL of: the sentence's subject is
// the call ("GET /path ..." or "a caller / call / request of|to [GET] /path ..."), no page word in it (in the plan's sentence of proof only "route" and "url" are allowed), no changed test looks at a screen, and some changed test contains
// the path. A status code or an endpoint word alone is no signal. The ordinary rules (failed before, passes now, the independent review) apply in full. Each group names what it kills. Texts are made up.
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, isVisualRequirement, testRequirementProofOf, testReviewKeyForRequirement, type PlanDocument, type TestProof, type TestRequirementVerdict } from "@agentx/contracts";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { isApiRequirement, screenRuleApplies } from "../../../packages/broker/src/core/proof/api-requirement.js";
import { testRequirementInputOf, type ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";

// ---- the classifier

const API_YES = [
  "A caller of GET /api/echo?text=hello gets 200 with the text and its character count.",
  "A call to GET /api/echo without the text parameter is answered with 400.",
  "A request to /api/echo with text returns 200 and JSON holding the text and its length.",
  "A request to /api/echo without the text parameter returns 400.",
  "POST /orders answers 201 with the new order id.",
  "DELETE /orders/42 returns 404 for an unknown order.".replace("{id}", "42"),
  "GET /health answers 200 with the body ok.",
  "Callers of POST /orders/42/cancel get 409 when the order shipped.",
  "Each client of GET /api/echo gets the text back.",
];
// Every one of these must stay under the screen rule: a page word, a subject that is not the call, no path, a method that is not written as one, a document, a status code or an endpoint word alone.
const STAYS_SCREEN = [
  "The page shows the response of GET /api/echo.",
  "Admins see the Export CSV button, which calls POST /export.",
  "The orders page loads and GET /orders answers 200.",
  "A user sees a 404 page for an unknown order.",
  "The dashboard lists the endpoints of the service.",
  "The screen shows the text the API returned.",
  "GET /api/echo renders the text in the browser.",
  "The text appears in the heading after the call to the endpoint.",
  "The route /api/echo returns 200 with the text.",
  "The URL /api/echo answers 200 with the text.",
  "The echo returns the text.",
  "The echo handler gives back the text and its length.",
  "get /api/echo gives back the text.",
  "GET/api/echo gives back the text.",
  "A request /api/echo returns the text.",
  "The list returns 200 items.",
  "A caller gets 200 rows back.",
  "README.md gains a section about GET /api/echo.",
  "The docs say GET /orders answers 200.",
  "A comment above GET /orders says what it answers.",
  "Pressing the Save button posts to the API.",
  "The label text is shown next to the API key.",
  "The text of the error is visible when the endpoint answers 500.",
  "The modal shows a 401 message.",
  "The page and the API both answer 200.",
  "The toast text shows when POST /orders returns 500.",
  "Users click the link and the endpoint answers 200.",
  // No call is the subject: a status code, an endpoint word, or a path in the middle is no signal.
  "Calling the service without a token gets status 403.",
  "The endpoint rejects a body that has no text with 422.",
  "The REST API returns the order as JSON.",
  "The response body holds the id and the total.",
  "The error alert has the text 'Try again' when POST /orders returns 500.",
  "The homepage has the greeting text from GET /status.",
  "The CLI prints the text of the response body.",
  "The field turns red when the API returns 422 with the text of the error.",
  "A notification with the text Saved pops up once POST /orders answers 201.",
  "The profile card on /me has the text from GET /me.",
  "A webhook call with a bad signature is answered with 401.",
];

describe("a call is read from its subject and no page word", () => {
  // Kills: any mutant that drops a firm signal (method+path, status code, endpoint word), or a classifier that answers yes for none.
  it.each(API_YES)("%s: an API requirement", (text) => {
    expect(isApiRequirement(text)).toBe(true);
  });

  // Kills: a loose word, a page word, a document or a count being read as an API (the screen rule would be lifted for a screen).
  it.each(STAYS_SCREEN)("%s: stays under the screen rule", (text) => {
    expect(isApiRequirement(text)).toBe(false);
  });

  // Kills: the plan's own sentence of how the requirement is proved being ignored: a page named there is a screen.
  it("a page named in the plan's sentence of how it is proved keeps the screen rule; a route or a URL there is what the test calls", () => {
    expect(isApiRequirement("GET /api/echo answers 200 with the text.", "The page shows the text from GET /api/echo.")).toBe(false);
    expect(isApiRequirement("GET /api/echo answers 200 with the text.", "Opens the screen and reads the text.")).toBe(false);
    expect(isApiRequirement("GET /api/echo answers 200 with the text.", "A request to GET /api/echo is answered with 200.")).toBe(true);
    expect(isApiRequirement("GET /api/echo answers 200 with the text.", "Calls the echo route without text and expects a 400 status.")).toBe(true);
    expect(isApiRequirement("GET /api/echo answers 200 with the text.", "Requests the URL and checks the status.")).toBe(true);
    expect(isApiRequirement("GET /api/echo answers 200 with the text.", undefined)).toBe(true);
    // In the requirement itself a route or a URL names a screen.
    expect(isApiRequirement("A call to the route /api/echo answers 200.")).toBe(false);
  });

  // Kills: the page words of the screen rule's own lists drifting from this classifier: every word of VISUAL_TEXT (but the loose "text") and PAGE_NAMED_TEXT's first group is a page word here, read from the source.
  it("every page word of the screen rule's two lists keeps a requirement under the screen rule", () => {
    const source = readFileSync("packages/contracts/src/test-requirement-proof.ts", "utf8");
    const visual = /const VISUAL_TEXT = \/\\b\(\?:([^)]*)\)\\b\//u.exec(source)?.[1]?.split("|") ?? [];
    const named = /const PAGE_NAMED_TEXT = \/\\b\(\?:([^)]*)\)\\b/u.exec(source)?.[1]?.split("|") ?? [];
    expect(visual.length).toBeGreaterThan(30);
    expect(named.length).toBeGreaterThan(15);
    const words = [...visual, ...named].filter((word) => word !== "text").flatMap((word) => [word.replace(/s\?$/u, ""), word.replace(/s\?$/u, "s")]);
    for (const word of new Set(words)) expect(isApiRequirement(`GET /api/echo answers 200 with the ${word} of the call`), word).toBe(false);
  });
});

// ---- the rule, through the proof table's own input

const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } };
const FAILED_REVIEW: TestReviewOutcome = { ran: true, verdict: { checks: { pass: false, reason: "no" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } };
const NOT_RUN: TestReviewOutcome = { ran: false, failure: "answer_cut_again" };
const node = (args: string[]) => ({ executable: "node", args, cwd: "repo/fx" });
const planOf = (text: string): PlanDocument => ({
  schemaVersion: 1, title: "t", why: [{ text: "w", author: "A" }], claims: [{ id: "1", text }], notChanging: [], risks: [], decisions: [],
  checks: { proposed: [{ id: "proposed-1", label: "echo tests", command: node(["--test", "test/echo.test.js"]) }], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "fail" } },
}) as unknown as PlanDocument;
const itemOf = (verdict: "proves_change" | "does_not_prove", reason: string): TestProof["items"] => [{ checkId: "readiness:0", label: "echo tests", granularity: "check", verdict, reason }] as TestProof["items"];
const proofOf = (items: TestProof["items"]): TestProof => ({ schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: "d", status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, items, durationMs: 1 } as unknown as TestProof);
// A node test of the API: it names no screen, no button, none of the requirement's words, and imports the changed source.
const API_TEST = { path: "test/echo.test.js", source: ['import { app } from "../src/app.js";', 'test("echo", async () => {', '  const response = await app.inject("/api/echo?q=hello");', "  expect(response.statusCode).toBe(200);", "});"].join("\n") };

type Case = { sentence?: string; items?: TestProof["items"]; review?: TestReviewOutcome | undefined; status?: "PASS" | "FAILED"; sources?: Array<{ path: string; source: string }> };
/** The verdict the rule gives the requirement now, and what it gave with the screen rule on (the claim's `visual` as before this change). */
function verdictsFor(text: string, given: Case = {}): { now: TestRequirementVerdict; was: TestRequirementVerdict; visualBefore: boolean } {
  const input: ProofTableInput = {
    plan: { ...planOf(text), ...(given.sentence === undefined ? {} : { proofInWords: { "1": given.sentence } }) }, checkResults: [{ checkId: "proposed-1", status: given.status ?? "PASS", testsRan: 3 }], scenarioRows: [], testProof: undefined, candidateDigest: "d", recordedCheckIds: ["proposed-1"], changedTestFiles: [],
    changeFileList: [{ repository: "o/r", path: "src/app.js" }, { repository: "o/r", path: "test/echo.test.js" }],
    testRules: { reviews: given.review === undefined ? {} : { [testReviewKeyForRequirement("proposed-1", "1")]: given.review }, testSources: given.sources ?? [API_TEST], changedSources: ["src/app.js"] },
  };
  const ruleInput = testRequirementInputOf(input, proofOf(given.items ?? itemOf("proves_change", "assertion_failed_on_old")))!;
  const visualBefore = isVisualRequirement(text);
  const one = (claimVisual: boolean) => testRequirementProofOf({ ...ruleInput, claims: ruleInput.claims.map((claim) => ({ ...claim, visual: claimVisual })) })[0]!;
  return { now: testRequirementProofOf(ruleInput)[0]!, was: one(visualBefore), visualBefore };
}

describe("the screen rule is not applied to a call, the ordinary rules are", () => {
  const X7_1 = "A caller of GET /api/echo?text=hello gets 200 with the text and its character count.";
  const X7_2 = "A call to GET /api/echo without the text parameter is answered with 400.";
  // The four rows of the beta runs this was approved for (their own texts, with the plan's own sentence of how each is proved): the same shapes, made up here.
  const FOUR: Array<[string, string]> = [
    ["A request to /api/echo with text returns 200 and JSON holding the text and its length.", "Requests /api/echo with text and checks the 200 status, text and length."],
    ["A request to /api/echo without the text parameter returns 400.", "Requests /api/echo without text and expects a 400 status."],
    [X7_1, "Calls the echo route with MockMvc and checks the text and length."],
    [X7_2, "Calls the echo route without text and expects a 400 status."],
  ];

  // Kills: the lift not being wired into the claim the table builds (rule defined, never called), and the plan's sentence being left out of it: the four approved rows turn WITH their sentence.
  it.each(FOUR)("%s (proved: %s): with the failing-before test and a passed review it is Proven; with the screen rule it read 'the test does not name the requirement'", (text, sentence) => {
    const { now, was, visualBefore } = verdictsFor(text, { review: REVIEWED, sentence });
    expect(visualBefore).toBe(true);
    expect(was).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
    expect(now).toMatchObject({ result: "proven", reason: "test_failed_before_passes_now" });
  });

  // Kills: parts 3 and 4 dropped: a changed test that looks at a screen, no test that contains the path, or a path that is only the start of a longer one keeps the screen rule's verdict.
  describe("the screen rule stays when the tests do not show a call", () => {
    const UI_TEST = { path: "test/ui.test.js", source: 'it("shows", () => { expect(screen.getByText("Saved")).toBeInTheDocument(); });' };
    const OTHER_PATH = { path: "test/other.test.js", source: 'test("x", async () => { await app.inject("/api/echoes"); await app.inject("/api/echo-all"); });' };
    const CASES: Array<[string, Array<{ path: string; source: string }>]> = [
      ["another changed test looks at a screen", [API_TEST, UI_TEST]],
      ["no test contains the path", [{ path: "test/none.test.js", source: 'test("x", () => { expect(1).toBe(1); });' }]],
      ["only a longer path is in the tests", [OTHER_PATH]],
      ["no test source was kept", []],
    ];
    it.each(CASES)("%s", (_name, sources) => {
      for (const [text, sentence] of FOUR) {
        const { now, was } = verdictsFor(text, { review: REVIEWED, sentence, sources });
        expect(was, text).toMatchObject({ result: "checked_not_proven" });
        expect(now, text).toEqual(was);
      }
    });
  });

  // Kills: any ordinary rule falling away with the screen rule. Each case is an API requirement that must STAY not proven.
  describe("the ordinary test rules apply in full (these stay not proven)", () => {
    const cases: Array<[string, Case, { result: string; reason?: string }]> = [
      ["the test passed on the unchanged code too", { items: itemOf("does_not_prove", "passed_on_old"), review: REVIEWED }, { result: "checked_not_proven", reason: "test_passes_without_change" }],
      ["the test could not be told apart on the old code", { items: itemOf("does_not_prove", "passed_on_old") }, { result: "checked_not_proven" }],
      ["the independent review failed", { review: FAILED_REVIEW }, { result: "checked_not_proven", reason: "review_failed" }],
      ["the independent review could not be read", { review: NOT_RUN }, { result: "could_not_check" }],
      ["the review has not been asked yet", {}, { result: "could_not_check", reason: "review_not_asked" }],
      ["the check failed on the new code", { status: "FAILED", review: REVIEWED }, { result: "failed" }],
    ];
    it.each(cases)("%s", (_name, given, expected) => {
      for (const text of [X7_1, X7_2]) {
        const { now, was } = verdictsFor(text, given);
        expect(now.result, text).not.toBe("proven");
        expect(now, text).toMatchObject(expected);
        // The lift changes nothing else: where the screen rule did not decide the verdict, it is the very same one.
        if (was.reason !== "test_does_not_name_requirement") expect(now, text).toEqual(was);
      }
    });
  });

  // Kills: the plan's own sentence of how the requirement is proved not reaching the classifier from the table: a page named there keeps the screen rule's verdict.
  it("a page named in the plan's sentence of proof keeps the screen rule's verdict", () => {
    const { now, was } = verdictsFor(X7_1, { review: REVIEWED, sentence: "Open the page and see the text it shows." });
    expect(was).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
    expect(now).toEqual(was);
  });

  // Kills: the lift reaching a requirement that names a page or is not firmly an API: these keep the screen rule's verdict byte for byte (not proven, test does not name it).
  it.each([...STAYS_SCREEN, "The text is shown."])("%s: the screen rule decides as before", (text) => {
    const { now, was } = verdictsFor(text, { review: REVIEWED });
    expect(now).toEqual(was);
  });
});

// ---- old against new, over generated requirements

describe("old against new: only a call that the changed tests call, with no page word, changes", () => {
  it("every generated requirement: the screen flag changes only for a call an independent oracle also reads as one, and never from not-visual to visual", () => {
    let state = 1227;
    const random = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const SUBJECTS = ["A caller of GET /api/echo", "A call to POST /orders", "A request to /api/echo", "GET /api/echo", "Each client of GET /orders/42", "A call to GET /api/echo", "A caller of /api/echo", "The endpoint", "The REST API", "A request to DELETE /orders/42", "The page", "The screen", "The dashboard", "A user", "The /orders route", "The echo function", "A client", "The webhook", "README.md", "The login form", "The service", "A caller"];
    const VERBS = ["gets", "is answered with", "returns", "answers", "responds with", "shows", "displays", "sees", "renders", "keeps", "lists", "rejects", "stores", "sends", "calls"];
    const OBJECTS = ["200 with the text", "400", "404 for an unknown id", "201", "500", "the text and its length", "a label", "the Export button", "200 rows", "the order as JSON", "a 401 message", "the response body", "the heading", "status 403", "an error"];
    const TAILS = ["", " and its character count.", " in the browser.", " on the orders page.", " when the text is missing.", ".", " for every caller.", " in the modal."];
    const PAGE_ORACLE = /\b(?:page|pages|screen|screens|route|routes|url|urls|dashboard|button|banner|badge|menu|dialog|modal|icon|tooltip|toolbar|sidebar|navbar|ui|user interface|see|sees|seen|show|shows|shown|display|displays|displayed|visible|appear|appears|render|renders|label|labels|link|links|column|columns|heading|headings|tab|tabs|browser|form|input|toast|click|clicks|readme|docs|documentation|guide|comment|html|css|dom)\b|\.md\b/iu;
    const CALL_ORACLE = /^(?:(?:an?|the|any|every|each) )?(?:(?:callers?|clients?|calls?|requests?) (?:of|to|for) (?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) )?|(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) )\/[\w/-]*\w/iu;
    const TEST_SETS: Array<Array<{ source: string }>> = [
      [{ source: 'await app.inject("/api/echo?q=1"); await app.inject("/orders/42");' }],
      [{ source: 'await app.inject("/api/echo?q=1"); await app.inject("/orders/42");' }],
      [{ source: 'await app.inject("/api/echo"); expect(screen.getByText("x")).toBeInTheDocument();' }],
      [{ source: 'await app.inject("/status");' }],
      [],
    ];
    const SENTENCES = [undefined, "Calls the echo route and expects a 400 status.", "Opens the page and reads the text."];
    const count = { texts: 0, visualBefore: 0, changed: 0, notVisualToVisual: 0, oracleDisagrees: 0, pageWordChanged: 0, keptByTests: 0 };
    const changedSample: string[] = [];
    for (let at = 0; at < 20000; at += 1) {
      const text = `${pick(SUBJECTS)} ${pick(VERBS)} ${pick(OBJECTS)}${pick(TAILS)}`;
      const tests = pick(TEST_SETS);
      const sentence = pick(SENTENCES);
      const before = isVisualRequirement(text, sentence);
      const after = screenRuleApplies(text, sentence, tests);
      count.texts += 1;
      if (before) count.visualBefore += 1;
      if (!before && after) count.notVisualToVisual += 1;
      if (before && CALL_ORACLE.test(text) && !PAGE_ORACLE.test(text)) {
        // A call with no page word: the lift needs the tests (no screen query, the path in one of them) and a sentence with no page word (a route or a URL is allowed there).
        const path = /\/[\w/-]*\w/u.exec(text)![0];
        const testsOk = !tests.some((test) => /screen\.|toBeInTheDocument/u.test(test.source)) && tests.some((test) => new RegExp(`${path}(?![\\w-])`, "u").test(test.source));
        const sentenceOk = !PAGE_ORACLE.test((sentence ?? "").replace(/\b(?:route|url)s?\b/giu, " "));
        if (testsOk && sentenceOk === after) count.oracleDisagrees += 1;
        if (!testsOk && after) count.keptByTests += 1;
      }
      if (before !== after) {
        count.changed += 1;
        if (changedSample.length < 12) changedSample.push(text);
        if (PAGE_ORACLE.test(text)) count.pageWordChanged += 1;
        if (!CALL_ORACLE.test(text) || PAGE_ORACLE.test(text)) count.oracleDisagrees += 1;
      }
    }
    if (process.env["COMPARE_OUT"] !== undefined) writeFileSync(process.env["COMPARE_OUT"], JSON.stringify({ ...count, changedSample }));
    expect(count.notVisualToVisual).toBe(0);
    expect(count.pageWordChanged).toBe(0);
    expect(count.oracleDisagrees).toBe(0);
    expect(count.changed).toBeGreaterThan(100);
    expect(count.keptByTests).toBeGreaterThan(20);
    expect(count.changed).toBeLessThan(count.visualBefore);
  });
});
