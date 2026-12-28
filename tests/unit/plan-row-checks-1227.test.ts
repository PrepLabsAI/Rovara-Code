// PLAN ROWS 1227: rows no test can ever prove ("still works" tagged as new; a detail row that is a safety rule or a document's text; a detail row naming the file the request names). Each case names the mutant it kills (mutants/PLAN-ROWS-1227.md).
// Requests are written in many styles on purpose (web, API, CLI, library, docs, config, several repositories, a request that names a file): the words these checks read must not misfire on any of them.
// The rule that matters most: NOTHING is ever sent back to be taken out of the claims. A row that is a requirement the change can fail on stays one (a security rule tagged detail reads greener than today if it leaves).
import { describe, expect, it } from "vitest";
import { PLAN_QUALITY_CODES, PlanQualityFindingSchema, createWorkflowSnapshot, planQualityFinding, type PlanClaim, type PlanDocument, type PlanQualityFinding } from "@agentx/contracts";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { detailRowsOf, keepDroppedFindings, keepTaggedNewFindings, requestAsksFor, rowsSentBackOf, saysBehaviourStillHolds } from "../../packages/broker/src/developer/plan-row-checks.js";
import {
  IMPLEMENTATION_CLAIM_GUIDANCE, NEW_BEHAVIOUR_CHECK_GUIDANCE, NEW_REQUIREMENT_KINDS_GUIDANCE, PAGE_MEASURES_GUIDANCE, REQUIREMENT_KIND_GUIDANCE, asksForNewRequirementKinds, withoutNewRequirementKindsText,
} from "../../packages/broker/src/developer/plan-instructions.js";
import { PlanSelfCheckStateSchema, autoRevisableFindings, planRevisionPrompt, planRowsSentBackOf } from "../../packages/broker/src/developer/plan-self-check.js";
import { revisionState } from "../../packages/broker/src/core/plan/kept-checks.js";
import { NEW_TESTS_NOTE, implementPrompt, sendBackPrompt } from "../../packages/broker/src/core/build-step/prompts.js";

const plan = (claims: PlanClaim[], more: Partial<PlanDocument> = {}): PlanDocument => ({
  schemaVersion: 1, title: "A change", why: [{ text: "Someone asked.", author: "Priya" }], notChanging: ["None"], risks: ["None"], decisions: [], claims, ...more,
});
const codes = (found: readonly PlanQualityFinding[]): string[] => found.map((finding) => finding.code);
const find = (doc: PlanDocument, needs: Parameters<typeof planQualityFindings>[1]["needs"]) => planQualityFindings(doc, { kind: "plan", needs });
const FIRST = { firstPlan: true } as const;
/** What a planner is told to do to a row, and to leave out: no line of any finding asks for a row to leave the claims. */
const ASKS_TO_LEAVE = /take it out of claims|move it out|moved out|out of the claims[^.]*\b(?:and|then)\b[^.]*filesChanged|delete the requirement|put it in the steps|filesChanged or decisions/iu;

describe("A1: a detail row is never sent back to leave the claims", () => {
  const row = (text: string, kind: PlanClaim["kind"] | "none" = "detail"): PlanClaim[] => [{ id: "1", text: "Callers can use the route.", kind: "behaviour", children: [{ id: "1.1", text, ...(kind === "none" ? {} : { kind }) }] }];
  // The rows the reviewer found wrongly moved out, and the security row of B1. Kills: any send-back that asks for one of them to leave the claims.
  it.each([
    "Email masking is added to src/logger.js.",
    "requireAdmin is added to src/routes/export.js after parseBody.",
    "verifyToken is added to src/app.js after bodyParser.",
    "auditLog is added to src/routes/export.js.",
    "The handler checks the token before opening a connection.",
    "clamp is added to repo/app/helpers.py after mean.",
    "Tests are added to repo/fx-go-small/sliceutil/sliceutil_test.go.",
    "slugify is exported from src/index.js next to greet.",
  ])("no send-back asks for this row to leave the claims: %s", (text) => {
    for (const request of ["Make the export route safe.", "Add `clamp(value, low, high)`.", ""]) {
      for (const firstPlan of [true, false]) {
        const found = find(plan(row(text)), { request, firstPlan });
        for (const finding of found) expect(finding.plannerLine, finding.code).not.toMatch(ASKS_TO_LEAVE);
      }
    }
  });
  // Kills (B1): the security row not told to stay a requirement with a check.
  it("a safety rule tagged detail is told to keep it, tag it behaviour and give it a check", () => {
    for (const text of ["The handler checks the token before opening a connection, in src/auth/handler.ts.", "The route never opens a database connection, in app/main.py.", "A request without a session is refused in src/middleware/session.ts."]) {
      const finding = find(plan(row(text)), { request: "Make the handler safe.", ...FIRST }).find((item) => item.code === "detail-claim-says-behaviour");
      expect(finding, text).toMatchObject({ claimIds: ["1.1"], revisable: true });
      expect(finding?.plannerLine).toMatch(/Keep it, tag it "behaviour"/u);
      expect(finding?.plannerLine).toMatch(/Do not delete it/u);
      expect(finding?.plannerLine).not.toMatch(/placement/u);
    }
  });
  // Kills: the document-text reading dropped (the README rows of W4 and X11).
  it("a row that is the text of a document is told to stay and be tagged file-text or behaviour", () => {
    const found = find(plan(row("README.md Layout section gains a one-line mention of GET /orders/:id/summary.")), { request: "Add a summary route.", ...FIRST });
    expect(found.find((item) => item.code === "detail-claim-says-behaviour")).toMatchObject({ claimIds: ["1.1"] });
  });
  // Kills: the says reading firing on a plain statement of place (it is left as it is: nothing is sent back for it).
  it("a plain statement of where code goes is left alone", () => {
    const found = find(plan(row("auditLog is added to src/routes/export.js.")), { request: "Add an audit log to the export.", ...FIRST });
    expect(codes(found)).not.toContain("detail-claim-says-behaviour");
    expect(codes(found)).not.toContain("asked-place-not-placement");
  });
  // Kills: the exception dropped (the request names the file, so the row stays a requirement that can be checked).
  it("a row naming a file the request names stays a requirement and must be made checkable", () => {
    const found = find(plan(row("clamp is added to repo/app/helpers.py after mean.")), { request: "Put a function `clamp(value, low, high)` into helpers.py, after mean.", ...FIRST });
    expect(found.find((item) => item.code === "asked-place-not-placement")).toMatchObject({ claimIds: ["1.1"], revisable: true });
    expect(found.find((item) => item.code === "asked-place-not-placement")?.plannerLine).toMatch(/placement[\s\S]*Do not delete it/u);
  });
  // Kills: a plan written after the owner's comments being read (a comment may ask for anything).
  it("detail rows are read in a task's first plan only", () => {
    for (const text of ["The handler checks the token before opening a connection.", "clamp is added to repo/app/helpers.py after mean."]) {
      const doc = plan(row(text));
      const request = "Put `clamp` into helpers.py. Check the token.";
      expect(codes(find(doc, { request, firstPlan: false }))).not.toContain("detail-claim-says-behaviour");
      expect(codes(find(doc, { request, firstPlan: false }))).not.toContain("asked-place-not-placement");
      expect(codes(find(doc, { request }))).not.toContain("detail-claim-says-behaviour");
    }
    expect(codes(find(plan(row("The handler checks the token before opening a connection.")), { request: "Check.", ...FIRST }))).toContain("detail-claim-says-behaviour");
    expect(codes(find(plan(row("clamp is added to repo/app/helpers.py after mean.")), { request: "Put `clamp` into helpers.py.", ...FIRST }))).toContain("asked-place-not-placement");
  });
  // Kills: the rule reading words over every row instead of the planner's own tag.
  it("reads the tag only: a behaviour row, a row with no tag and a file-text row are never sent back", () => {
    for (const kind of ["behaviour", "none", "file-text"] as const) {
      const found = find(plan(row("The handler never opens a connection, in repo/app/helpers.py after mean.", kind)), { request: "Put clamp into helpers.py.", ...FIRST });
      expect(codes(found)).not.toContain("detail-claim-says-behaviour");
      expect(codes(found)).not.toContain("asked-place-not-placement");
    }
  });
  // Kills: two findings for one fault (a detail on a test is already sent back by implementation-claim-test-linked, whose line keeps the row).
  it("leaves a row another finding already names to that finding", () => {
    const TEST = { id: "proposed-1", label: "tests", command: { cwd: "repo/app", executable: "npx", args: ["vitest", "run", "test/clamp.test.ts"], timeoutSeconds: 60 } };
    const doc = plan(row("clamp never goes below the low bound, in src/helpers.ts."), { checks: { proposed: [TEST], proves: { "proposed-1": ["1", "1.1"] }, expectOnBase: { "proposed-1": "fail" } } });
    const found = find(doc, { request: "Add clamp.", ...FIRST });
    expect(codes(found)).toContain("implementation-claim-test-linked");
    expect(codes(found)).not.toContain("detail-claim-says-behaviour");
    const line = found.find((item) => item.code === "implementation-claim-test-linked")?.plannerLine ?? "";
    expect(line).toMatch(/Do not delete it and do not take it out of the claims/u);
    expect(line).not.toMatch(ASKS_TO_LEAVE);
    expect(line).not.toMatch(/placement/u);
  });

  // The asked reading, over requests of many styles. A path the request names is asked (by its path, its file name, or the file's name without the extension); anything else is not.
  const asked: Array<[string, string, string, boolean]> = [
    ["library: the module is named, the file is not", "Add `clamp(value, low, high)` to the `mathx` module.", "clamp is added to repo/lib/mathx.py after mean.", true],
    ["library: another file entirely", "Add `clamp(value, low, high)` to the `mathx` module.", "The helper lives in repo/lib/internal.py.", false],
    ["web: the page file is named", "On the orders page, show a badge. Change `src/pages/Orders.tsx`.", "The badge is rendered in repo/web/src/pages/Orders.tsx.", true],
    ["web: a component the request never names", "On the orders page, show a badge.", "The badge is a component in repo/web/src/components/Badge.tsx.", false],
    ["API: the handler file is not named", "Add `GET /health` that answers 200.", "The route is a plain handler in app/main.py.", false],
    ["API: the handler file is named", "Add `GET /health` in app/main.py that answers 200.", "The route is a plain handler in app/main.py.", true],
    ["CLI: the entry file is named", "Add a `--verbose` flag to bin/tool.js.", "The flag is parsed in bin/tool.js.", true],
    ["CLI: the parser file is not named", "Add a `--verbose` flag to the tool.", "The flag is parsed in src/args.js.", false],
    ["docs: the file is named", "Append a line to README.md that says this is a monorepo.", "The line is the last line of README.md.", true],
    ["docs: another document", "Append a line to README.md that says this is a monorepo.", "CHANGELOG.md gains an entry.", false],
    ["config: the file is named", "Set the timeout to 30 in config/app.yaml.", "The timeout is set in repo/svc/config/app.yaml.", true],
    ["config: another config file", "Set the timeout to 30.", "The timeout is set in config/app.yaml.", false],
    ["several repositories: the name of one", "In the `billing` service, round totals up.", "Rounding is in repo/billing/src/totals.ts.", false],
    ["generic stem: 'index' in the request is not index.js", "Return the index of the first match.", "slugify is exported from src/index.js.", false],
    ["generic stem: the file is named in full", "Export slugify from `src/index.js`.", "slugify is exported from src/index.js.", true],
    ["generic stem typed as a name", "Make `main` return 0.", "main is defined in repo/cli/main.py.", false],
    ["no request at all", "", "clamp is added to repo/lib/mathx.py after mean.", false],
    ["a row that only repeats the request", "Chunk splits the items into consecutive groups of at most size items, in order.", "Chunk splits items into consecutive groups of at most size items in order.", true],
  ];
  it.each(asked)("asked reading, %s", (_name, request, text, expected) => {
    expect(requestAsksFor(request, text)).toBe(expected);
  });
  // Kills: a not-tagged row counted, a test row told to stay, a plain place row read, or the skip set ignored.
  it("detailRowsOf reads only leaf rows tagged detail, leaves test rows and rows it cannot read alone, and skips the ones named", () => {
    const doc = plan([{ id: "1", text: "A.", kind: "behaviour", children: [
      { id: "1.1", text: "clamp is added to repo/a.py.", kind: "detail" },
      { id: "1.2", text: "Shows a total.", kind: "behaviour" },
      { id: "1.3", text: "The route never opens a database connection, in src/notes.js.", kind: "detail" },
      { id: "1.4", text: "Tests for the retry go in tests/test_retry.py and never touch the network.", kind: "detail" },
      { id: "1.5", text: "The helper is arranged in a tidy way.", kind: "detail" },
      { id: "1.6", text: "slugify is exported from src/index.js.", kind: "detail" },
      { id: "1.7", text: "README.md gains a line about recordNote.", kind: "detail" },
    ] }]);
    expect(detailRowsOf(doc, "Do it.")).toEqual({ asked: [], says: ["1.3", "1.7"] });
    expect(detailRowsOf(doc, "Do it.", { skip: new Set(["1.3"]) })).toEqual({ asked: [], says: ["1.7"] });
    expect(detailRowsOf(doc, "Do it.", { firstPlan: false })).toEqual({ asked: [], says: [] });
    expect(detailRowsOf(doc, "Export slugify from `src/index.js`.")).toEqual({ asked: ["1.6"], says: ["1.3", "1.7"] });
  });
  // Kills: a row with no file path read as asked (the request's words repeated is not a place); a row that is both read as asked (it is a safety rule first); a detail row with parts read (only leaves are).
  it("an asked row needs a file path, a safety row is never read as asked, and a row with parts is not read", () => {
    const repeat = plan([{ id: "1", text: "A.", kind: "behaviour", children: [{ id: "1.1", text: "Chunk splits items into consecutive groups of at most size items in order.", kind: "detail" }] }]);
    expect(detailRowsOf(repeat, "Chunk splits the items into consecutive groups of at most `size` items, in order.")).toEqual({ asked: [], says: [] });
    const both = plan([{ id: "1", text: "A.", kind: "behaviour", children: [{ id: "1.1", text: "The route never opens a database connection, in app/main.py.", kind: "detail" }] }]);
    expect(detailRowsOf(both, "Add `GET /health` in app/main.py.")).toEqual({ asked: [], says: ["1.1"] });
    const parent = plan([{ id: "1", text: "A.", kind: "behaviour", children: [{ id: "1.1", text: "The route never opens a database connection, in app/main.py.", kind: "detail", children: [{ id: "1.1.1", text: "It is a plain function.", kind: "detail" }] }] }]);
    expect(detailRowsOf(parent, "Add it.")).toEqual({ asked: [], says: [] });
  });
  // Kills: the says rule reading a plain place row, or leaving a safety row alone (S2 1.1 never, a token, a limit, an error).
  it("a detail row that is a safety or access rule is told to stay", () => {
    const rows = ["The route never opens a database connection.", "Passwords are hashed before they are stored.", "Startup logs and tolerates a failure of the table setup.", "A request without a token is refused."];
    const doc = plan(rows.map((text, at) => ({ id: String(at + 1), text, kind: "detail" as const })));
    expect(detailRowsOf(doc, "Do it.").says).toEqual(["1", "2", "3", "4"]);
  });
  // Kills: a place row read as a safety rule.
  it("a plain place row is not read as a safety rule", () => {
    const rows = ["requireAdmin is added to src/routes/export.js after parseBody.", "verifyToken is added to src/app.js after bodyParser.", "Email masking is added to src/logger.js."];
    const doc = plan(rows.map((text, at) => ({ id: String(at + 1), text, kind: "detail" as const })));
    expect(detailRowsOf(doc, "Do it.").says).toEqual([]);
  });
});

describe("the planner's instructions say the same things as the checks", () => {
  // Kills: the instructions growing a sentence that tells the planner to take a row out of the claims, or to put it in the steps.
  it("no planner text tells a row to leave the claims", () => {
    for (const text of [IMPLEMENTATION_CLAIM_GUIDANCE.replace("filesChanged or decisions, not in claims", "the steps"), REQUIREMENT_KIND_GUIDANCE, NEW_REQUIREMENT_KINDS_GUIDANCE, NEW_BEHAVIOUR_CHECK_GUIDANCE, PAGE_MEASURES_GUIDANCE, NEW_TESTS_NOTE]) {
      expect(text).not.toMatch(/take it out of claims|move it out|put it in the steps|sketch. evidence item/iu);
    }
  });
  it("a claim worded 'still', 'keeps' or 'as before' is a keep", () => {
    expect(REQUIREMENT_KIND_GUIDANCE).toMatch(/or a claim worded "still \.\.\.", "keeps \.\.\." or "as before"/u);
  });
  // Kills: a worker that does not know the placement kind being told to use it (its parser refuses the answer).
  it("the v1 text never says placement, and the v2 text does", () => {
    expect(REQUIREMENT_KIND_GUIDANCE).not.toMatch(/placement/u);
    expect(IMPLEMENTATION_CLAIM_GUIDANCE).not.toMatch(/placement/u);
    expect(NEW_REQUIREMENT_KINDS_GUIDANCE).toMatch(/placement/u);
    const lines = planRevisionPrompt(autoRevisableFindings(["asked-place-not-placement", "detail-claim-says-behaviour", "keep-claim-tagged-new", "implementation-claim-test-linked"].map((code) => planQualityFinding({ code: code as never, claimIds: ["1.1"] })), true));
    expect(withoutNewRequirementKindsText(lines)).not.toMatch(/placement/u);
  });
  // Kills: the new-file rule overriding an approved plan (the plan lists existing tests as expected to change, a send-back says a test is outdated, the project keeps tests beside the code).
  it("new tests go in a new file, except what the plan or the project's layout says", () => {
    expect(NEW_BEHAVIOUR_CHECK_GUIDANCE).toMatch(/even when the project already has a test file for that code/u);
    expect(NEW_BEHAVIOUR_CHECK_GUIDANCE).toMatch(/unless the project's own layout rules say, or its existing tests show, that new tests go in the existing file/u);
    expect(NEW_TESTS_NOTE).toMatch(/except the existing tests the plan lists as expected to change, and a test a send-back says is outdated/u);
    expect(NEW_TESTS_NOTE).toMatch(/or its existing tests show \(tests in the same file as the code, one test class per class\)/u);
  });
  it("a measure locator finds the element as the code shows it today", () => {
    expect(PAGE_MEASURES_GUIDANCE).toMatch(/copy its text, letter case included, from the source/u);
    expect(PAGE_MEASURES_GUIDANCE).toMatch(/a step \([^)]*\) on one cannot run today/u);
  });
});

describe("C2: a claim that says behaviour still holds is a keep, not new behaviour", () => {
  // Kills: any of the keep markers dropped; the new-ask guard dropped; the purity and condition shapes read as keeps.
  it.each([
    ["The existing greeting endpoint keeps working as before.", true],
    ["Orders still come back in the same order as today.", true],
    ["The orders API still returns the same orders and lowercase statuses.", true],
    ["Infinite inputs keep today's result.", true],
    ["Format keeps producing the same text for the same byte counts.", true],
    ["Callers continue to get a 200 for a valid id.", true],
    ["Text of at most max_chars characters comes back unchanged.", false],
    ["The input list stays unchanged and is never sorted in place.", false],
    ["An empty text parameter still answers 200 with length 0.", false],
    ["Lower-case words still give upper-case letters.", false],
    ["clamp keeps a value within a range: below gives the low bound.", false],
    ["Truncating text keeps at most the first limit words.", false],
    ["The page still fits a phone screen as before, and now also shows a badge.", false],
    ["Adds a total and keeps working as before.", false],
  ])("says behaviour still holds: %s", (text, expected) => {
    expect(saysBehaviourStillHolds(text)).toBe(expected);
  });

  const doc = (kind: PlanClaim["kind"], text = "The existing greeting endpoint keeps working as before."): PlanDocument => plan([{ id: "1", text: "Callers can greet.", kind: "behaviour" }, { id: "2", text, kind }]);
  // Kills: the finding reading words without the tag (an untagged or keep-tagged row is never sent back), or never firing.
  it("sends back a row tagged behaviour, and only that", () => {
    expect(keepTaggedNewFindings(doc("behaviour"))).toMatchObject([{ code: "keep-claim-tagged-new", claimIds: ["2"], revisable: true }]);
    expect(keepTaggedNewFindings(doc("keep"))).toEqual([]);
    expect(keepTaggedNewFindings(doc(undefined))).toEqual([]);
    expect(keepTaggedNewFindings(doc("behaviour", "Callers can greet a person by name."))).toEqual([]);
  });
  it("its line never asks for a deletion and keeps the ID", () => {
    const line = keepTaggedNewFindings(doc("behaviour"))[0]?.plannerLine ?? "";
    expect(line).toMatch(/Do not delete it; keep its ID/u);
    expect(line).toMatch(/expectOnBase\W+pass/u);
  });
  // Kills: a keep row that vanished from the revised plan going unsaid.
  it("keep-claim-dropped names a sent-back row that is no longer in the plan, and is not revisable", () => {
    expect(keepDroppedFindings(doc("keep"), ["2"])).toEqual([]);
    const gone = keepDroppedFindings(plan([{ id: "1", text: "Callers can greet.", kind: "behaviour" }]), ["2"]);
    expect(gone).toMatchObject([{ code: "keep-claim-dropped", claimIds: ["2"], revisable: false }]);
    expect(autoRevisableFindings(gone, true)).toEqual([]);
    expect(keepDroppedFindings(doc("keep"), [])).toEqual([]);
  });
  // Kills: the rows sent back not remembered, read back for another version, or read from a record an old server writes.
  it("the rows sent back are read from the findings, and kept in an attribute of their own, for that version only", () => {
    const doc = plan([{ id: "1", text: "Callers can greet.", kind: "behaviour" }, { id: "2", text: "Greeting keeps working as before.", kind: "behaviour" }]);
    const sent = rowsSentBackOf(find(doc, { request: "Add clamp.", ...FIRST }));
    expect(sent).toEqual({ keepIds: ["2"] });
    const stored = { artifactType: "plan", version: 3, ...sent };
    expect(planRowsSentBackOf(stored, "plan", 3)).toEqual(sent);
    expect(planRowsSentBackOf(stored, "plan", 4)).toEqual({ keepIds: [] });
    expect(planRowsSentBackOf({ ...stored, moved: [] }, "plan", 3)).toEqual({ keepIds: [] });
    expect(planRowsSentBackOf({ nonsense: true }, "plan", 3)).toEqual({ keepIds: [] });
    expect(planRowsSentBackOf(undefined, "plan", 3)).toEqual({ keepIds: [] });
  });
  // Kills (B2): a new member in the strict budget record, which a server that does not know it rejects as a whole (revisions read as 0, the kept checks lost).
  it("the budget record keeps exactly the members it had before", () => {
    const state = revisionState("plan", 3, 0, undefined, 7);
    expect(Object.keys(state).sort()).toEqual(["artifactType", "runRevision", "used", "version"]);
    expect(Object.keys(PlanSelfCheckStateSchema.shape).sort()).toEqual(["artifactType", "lastReadable", "revised", "runRevision", "used", "version"]);
    expect(PlanSelfCheckStateSchema.safeParse({ ...state, keepIds: ["2"] }).success).toBe(false);
  });
});

describe("the revision prompt and the delivery", () => {
  const a1 = find(plan([{ id: "1", text: "Callers can clamp.", kind: "behaviour", children: [{ id: "1.1", text: "clamp is added to repo/app/mathx.py.", kind: "detail" }] }]), { request: "Add clamp to `mathx.py`.", ...FIRST });
  // Kills: the asked-place line reaching a worker whose parser does not know the placement kind (it would answer with a kind it refuses).
  it("the asked-place line is taken out for a worker without the new kinds, and its presence says the kinds are needed", () => {
    const prompt = planRevisionPrompt(autoRevisableFindings(a1, true));
    expect(prompt).toContain("asked-place-not-placement: 1.1");
    expect(asksForNewRequirementKinds(prompt)).toBe(true);
    expect(withoutNewRequirementKindsText(prompt)).not.toContain("asked-place-not-placement");
  });
  it("the says line goes through the delivery as it is", () => {
    const prompt = planRevisionPrompt(autoRevisableFindings(find(plan([{ id: "1", text: "Callers can use it.", kind: "behaviour", children: [{ id: "1.1", text: "The route never opens a database connection.", kind: "detail" }] }]), { request: "Add it.", ...FIRST }), true));
    expect(withoutNewRequirementKindsText(prompt)).toContain("detail-claim-says-behaviour: 1.1");
  });
});

describe("D1: the coder puts new tests in a new file, unless the project's own layout says otherwise", () => {
  it("both build prompts carry the note", () => {
    expect(implementPrompt({ text: "plan", sha256: "a".repeat(64) })).toContain(NEW_TESTS_NOTE);
    expect(implementPrompt({ text: "plan", sha256: "a".repeat(64) }, false)).toContain(NEW_TESTS_NOTE);
    expect(sendBackPrompt({ problems: "p", plan: { text: "plan", sha256: "a".repeat(64) }, constraints: "" })).toContain(NEW_TESTS_NOTE);
  });
  it("the note says new file first, the project's own layout over it, and never to edit an old test", () => {
    expect(NEW_TESTS_NOTE).toMatch(/new test file/u);
    expect(NEW_TESTS_NOTE).toMatch(/project's own layout rules/u);
    expect(NEW_TESTS_NOTE).toMatch(/add new test cases only/u);
  });
});

// Kills (B3): a planner line over the 1,000 characters the stored record allows, which makes the whole plan-check record fail to save. Every code is built with the most it can carry.
describe("every finding fits the stored record", () => {
  // A claim ID is at most 11 characters ("999.999.999"); the other IDs are a check or scenario name.
  const claimIds = Array.from({ length: 7 }, (_, at) => `${at + 10}9.${at + 20}9.${at + 30}9`);
  const otherIds = Array.from({ length: 7 }, (_, at) => `${"c".repeat(30)}-${at}`);
  it.each([...PLAN_QUALITY_CODES])("%s with five long ids and 'and N more'", (code) => {
    for (const ids of [claimIds, claimIds.slice(0, 1), claimIds.slice(0, 2)]) {
      const finding = planQualityFinding({ code, claimIds: ids, scenarioIds: otherIds, targetIds: otherIds, checkIds: otherIds, fixtureIds: otherIds });
      expect(finding.ownerSentence.length).toBeLessThanOrEqual(1000);
      expect(finding.plannerLine.length).toBeLessThanOrEqual(1000);
      expect(PlanQualityFindingSchema.safeParse(finding).success).toBe(true);
    }
  });
  it("the implementation-claim-test-linked line leaves room with one, two and many ids", () => {
    for (const count of [1, 2, 7]) expect(planQualityFinding({ code: "implementation-claim-test-linked", claimIds: claimIds.slice(0, count) }).plannerLine.length).toBeLessThanOrEqual(1000);
  });
});

// The whole path through the plan step: what the request and the earlier send-back change in what the planner is told, and what is recorded beside the plan.
describe("through the plan step", () => {
  const operation = (taskId: string): OperationRecord => ({
    pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
    kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dispatch: { kind: "task", projectRevision: 1, payload: { taskId } },
  } as unknown as OperationRecord);
  const checks = (proves: string[], expectOnBase: "fail" | "pass") => ({ checks: [{ label: "Slug test", cwd: "repo/demo", executable: "pytest", args: ["tests/test_slug.py"], proves, expectOnBase }], none_reason: null });
  const evidence = [{ kind: "code" as const, path: "app/slug.py", startLine: 1, endLine: 5, note: "Today only a title parses." }];

  async function settle(claims: PlanClaim[], request: string, proves: string[], planSelfCheck?: unknown, more: { rowsSentBack?: unknown; earlier?: number } = {}) {
    const h = createHarness();
    await h.registerProject();
    const base = createWorkflowSnapshot({ taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: new Date().toISOString(), definitionVersion: "1.1.0", checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] } });
    const workflow = { ...base, artifacts: Array.from({ length: more.earlier ?? 0 }, (_, at) => ({ type: "plan", version: at + 1, format: "structured" })) } as unknown as typeof base;
    const task = { pk: `DEVTASK#${workflow.taskId}`, sk: "META", taskId: workflow.taskId, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w", requestText: request, ...(planSelfCheck === undefined ? {} : { planSelfCheck }), ...(more.rowsSentBack === undefined ? {} : { planRowsSentBack: more.rowsSentBack }) } as unknown as TaskRecord;
    const stored: Array<{ key: string; text: string }> = [];
    const blobs = { put: async (key: string, body: Uint8Array) => { stored.push({ key, text: new TextDecoder().decode(body) }); } } as never;
    const doc = planDocument({ claims: claims.map((claim, index) => (index === 0 ? { ...claim, evidence } : claim)), decisions: [], notChanging: ["None"], filesChanged: ["app/slug.py"] });
    const answer = { content: planAnswer(doc, { checks: checks([...proves, "nc1"], "fail") }), artifact: { id: "plan", createdAt: new Date().toISOString() } };
    const outcome = await processPlanAnswer(h.deps, blobs, { task, workflow, operation: operation(task.taskId), answer });
    const record = stored.find((item) => item.key.endsWith(".quality.json"));
    return { outcome, findings: record === undefined ? [] : (JSON.parse(record.text) as { findings: Array<{ code: string; claimIds?: string[] }> }).findings };
  }

  // Kills: the request not reaching the check, or the first-plan fact wrong (a row read in a plan written after the owner's comments, or never in the first).
  it("a first plan with a safety row tagged detail is sent back once to keep it, and its memory holds no row to move", async () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Callers get a slug from a title.", kind: "behaviour", children: [{ id: "1.1", text: "makeSlug never opens a database connection, in app/slug.py.", kind: "detail" }] }];
    const sentBack = await settle(claims, "Add `makeSlug(text)`.", ["1"]);
    expect(sentBack.outcome.kind).toBe("plan_again");
    if (sentBack.outcome.kind !== "plan_again") return;
    expect(sentBack.outcome.prompt).toContain("detail-claim-says-behaviour: 1.1");
    expect(sentBack.outcome.prompt).not.toMatch(ASKS_TO_LEAVE);
    expect(sentBack.outcome.rowsSentBack).toBeUndefined();
    // The one revision is spent: the plan goes to the person, with the finding on its record.
    const second = await settle(claims, "Add `makeSlug(text)`.", ["1"], sentBack.outcome.selfCheck);
    expect(second.outcome.kind).toBe("planned");
    expect(second.findings.map((finding) => finding.code)).toContain("detail-claim-says-behaviour");
  });
  // Kills: the first-plan fact being true for every version (firstPlan = version 1).
  it("a plan that is not the first has its detail rows left alone", async () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Callers get a slug from a title.", kind: "behaviour", children: [{ id: "1.1", text: "makeSlug never opens a database connection, in app/slug.py.", kind: "detail" }] }];
    const later = await settle(claims, "Add `makeSlug(text)`.", ["1"], undefined, { earlier: 1 });
    expect(later.findings.map((finding) => finding.code)).not.toContain("detail-claim-says-behaviour");
    expect(later.outcome.kind).toBe("planned");
  });
  // Kills: a place row the request names leaving the claims, or never read on the real path.
  it("a plain place row is never sent back to leave the claims", async () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Callers get a slug from a title.", kind: "behaviour", children: [{ id: "1.1", text: "requireAdmin is added to app/slug.py after parseBody.", kind: "detail" }] }];
    const result = await settle(claims, "Add `makeSlug(text)`.", ["1"]);
    expect(JSON.stringify(result.outcome)).not.toMatch(ASKS_TO_LEAVE);
  });
  // Kills: the sent-back IDs not stored, not read back, or not passed to the check: a keep row that vanishes from the revision is told to the person.
  it("a row sent back to be tagged keep that is gone from the revision is told to the person", async () => {
    const request = "Add a total to the order page.";
    const claims: PlanClaim[] = [{ id: "1", text: "The order page shows a total.", kind: "behaviour" }, { id: "2", text: "The existing greeting page keeps working as before.", kind: "behaviour" }];
    const sentBack = await settle(claims, request, ["1", "2"]);
    expect(sentBack.outcome.kind).toBe("plan_again");
    if (sentBack.outcome.kind !== "plan_again") return;
    expect(sentBack.outcome.prompt).toContain("keep-claim-tagged-new: 2");
    expect(sentBack.outcome.selfCheck).toMatchObject({ used: 1 });
    expect(Object.keys(sentBack.outcome.selfCheck).sort()).toEqual(["artifactType", "lastReadable", "runRevision", "used", "version"].filter((key) => key in (sentBack.outcome as { selfCheck: object }).selfCheck));
    expect(sentBack.outcome.rowsSentBack).toEqual({ artifactType: "plan", version: 1, keepIds: ["2"] });
    const memory = { rowsSentBack: sentBack.outcome.rowsSentBack };
    const revised = await settle(claims.slice(0, 1), request, ["1"], sentBack.outcome.selfCheck, memory);
    expect(revised.outcome.kind).toBe("planned");
    expect(revised.findings).toContainEqual(expect.objectContaining({ code: "keep-claim-dropped", claimIds: ["2"] }));
    const kept = await settle([claims[0]!, { ...claims[1]!, kind: "keep" }], request, ["1", "2"], sentBack.outcome.selfCheck, memory);
    expect(kept.findings.map((finding) => finding.code)).not.toContain("keep-claim-dropped");
  });
  // Kills: a record kept for this version being read by a first answer (the memory is read only for a revision).
  it("a first answer is never read against the memory of an earlier send-back", async () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Callers get a title.", kind: "behaviour" }];
    const stale = { artifactType: "plan", version: 1, keepIds: ["9"] };
    const first = await settle(claims, "Add `makeSlug(text)`.", ["1"], undefined, { rowsSentBack: stale });
    expect(first.findings.map((finding) => finding.code)).not.toContain("keep-claim-dropped");
  });
});
