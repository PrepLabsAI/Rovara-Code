// PLAN ROWS 1227: rows no test can ever prove (where code goes, "still works" tagged as new). Each case names the mutant it kills (mutants/PLAN-ROWS-1227.md).
// Requests are written in many styles on purpose (web, API, CLI, library, docs, config, several repositories, a request that names a file): the words these checks read must not misfire on any of them.
// The rule that matters most: a row is moved out of the requirements ONLY when it is purely about place. A row that says anything else (a condition, a refusal, a value, a security rule) is never moved.
import { describe, expect, it } from "vitest";
import { PLAN_QUALITY_CODES, PlanQualityFindingSchema, createWorkflowSnapshot, planQualityFinding, type PlanClaim, type PlanDocument, type PlanQualityFinding } from "@agentx/contracts";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import {
  detailRowsOf, keepDroppedFindings, keepTaggedNewFindings, movedGoneFindings, planBodyText, purePlaceOf, requestAsksFor, rowsSentBackOf, saysBehaviourStillHolds,
} from "../../packages/broker/src/developer/plan-row-checks.js";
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

describe("A1: only a row purely about place is moved out of the requirements", () => {
  const row = (text: string, kind: PlanClaim["kind"] | "none" = "detail"): PlanClaim[] => [{ id: "1", text: "Callers can clamp a value.", kind: "behaviour", children: [{ id: "1.1", text, ...(kind === "none" ? {} : { kind }) }] }];

  // The allow list. Kills: the shapes widened to any sentence with a path in it, or a second statement ignored.
  it.each([
    "clamp is added to repo/app/helpers.py after mean.",
    "Chunk is added to repo/fx-go-small/sliceutil/sliceutil.go.",
    "Tests are added to repo/fx-go-small/sliceutil/sliceutil_test.go.",
    "slugify is exported from src/index.js next to greet.",
    "Chunk tests go in a new file, repo/fx-go-small/sliceutil/chunk_test.go.",
    "The route is a plain handler in app/main.py.",
  ])("a row purely about place: %s", (text) => {
    expect(purePlaceOf({ text })).toBeDefined();
  });
  // Kills: a row with a second statement read as pure place (B1: the security rule that read greener than today).
  it.each([
    "The handler checks the token before opening a connection, in src/auth/handler.ts.",
    "The route is a plain handler in app/main.py that never opens a database connection.",
    "Startup logs and tolerates a failure of the table setup instead of aborting, in the lifespan in app/main.py.",
    "Add and export summarizeOrder(id) in src/services/orders.js; it returns undefined for a missing order.",
    "recordNote in src/notes.js sends a PutItemCommand with string attributes id and text to the table.",
    "README.md Layout section gains a one-line mention of GET /orders/:id/summary.",
    "ensureResources in src/setup.js ignores only already-exists errors and still returns the queue URL.",
    "Passwords are hashed with bcrypt in src/auth/hash.ts, never stored as text.",
    "The limit is read from config/app.yaml and must be at most 100.",
    "clamp is added to repo/app/helpers.py and refuses a low bound above the high bound.",
    "A request without a session is refused in src/middleware/session.ts.",
    "The retry count is 3 in src/retry.ts.",
    "Callers can clamp a value, in src/a.ts and src/b.ts and src/c.ts.",
    "clamp is added.",
    "No helper is added to src/a.py.",
    "Every route is added to src/a.py.",
    "All handlers are added to src/a.py.",
    "Nothing is added to src/a.py.",
    "The cache doesn't go in src/a.py.",
    "The token validator is added to src/auth.ts.",
    "The error handler is added to src/a.py.",
    "clamp is added to src/a.py and src/b.py and src/c.py.",
    "The cache is added to src/a.py after mean, in a tidy way.",
    "The cache is added to src/a.py after mean and median and mode.",
  ])("a row with anything beside the place is never pure place: %s", (text) => {
    expect(purePlaceOf({ text })).toBeUndefined();
  });
  // Kills: the length limit dropped (a long row is a paragraph, not a place).
  it("a long row is never pure place", () => {
    expect(purePlaceOf({ text: "clamp is added to src/a.py after mean." })).toBeDefined();
    expect(purePlaceOf({ text: `clamp is added to src/a.py after ${"m".repeat(250)}.` })).toBeUndefined();
  });
  it("a row with parts is never pure place", () => {
    expect(purePlaceOf({ text: "clamp is added to repo/app/helpers.py.", children: [{ id: "1.1.1", text: "x" }] })).toBeUndefined();
  });

  // Kills: a detail row passing the plan check (W2 1.1, L1 1.1, S2 1.1 shapes).
  it("sends back a row purely about place that the request does not ask for, and names no deletion", () => {
    const found = find(plan(row("clamp is added to repo/app/helpers.py after mean.")), { request: "Add a function `clamp(value, low, high)` that keeps a value in a range.", ...FIRST });
    const finding = found.find((item) => item.code === "structure-claim-not-requirement");
    expect(finding).toMatchObject({ claimIds: ["1.1"], revisable: true });
    expect(finding?.plannerLine).toMatch(/Do not delete it/u);
    expect(finding?.plannerLine).toMatch(/filesChanged/u);
    expect(finding?.plannerLine).toMatch(/the request or a later comment asks for this place in any words/u);
    expect(finding?.plannerLine).not.toMatch(/did not ask/u);
    expect(finding?.plannerLine).not.toMatch(/Delete the requirement/u);
  });
  // Kills (B1): the security row told to leave the requirements. It is never moved: it is told to stay, tagged behaviour, with a check.
  it("a security condition tagged detail is never moved: it is told to keep it, tag it behaviour and give it a check", () => {
    const found = find(plan(row("The handler checks the token before opening a connection, in src/auth/handler.ts.")), { request: "Make the handler safe.", ...FIRST });
    expect(codes(found)).not.toContain("structure-claim-not-requirement");
    const finding = found.find((item) => item.code === "detail-claim-says-behaviour");
    expect(finding).toMatchObject({ claimIds: ["1.1"], revisable: true });
    expect(finding?.plannerLine).toMatch(/Keep it, tag it "behaviour"/u);
    expect(finding?.plannerLine).toMatch(/Do not delete it/u);
    expect(finding?.plannerLine).not.toMatch(/placement/u);
  });
  // Kills: the exception dropped (the request asks for the place, the row is moved out and the request part is lost).
  it("a row whose path the request names stays a requirement and must be made checkable", () => {
    const found = find(plan(row("clamp is added to repo/app/helpers.py after mean.")), { request: "Put a function `clamp(value, low, high)` into helpers.py, after mean.", ...FIRST });
    expect(codes(found)).toContain("asked-place-not-placement");
    expect(codes(found)).not.toContain("structure-claim-not-requirement");
    expect(found.find((item) => item.code === "asked-place-not-placement")?.plannerLine).toMatch(/placement[\s\S]*Do not delete it/u);
  });
  // Kills: the request read for paths only (it may ask for the place in any words: "export it from the package entry", "after mean").
  it.each([
    ["the placing word", "Add `slugify(text)` and export it from the package entry.", "slugify is exported from src/index.js next to greet."],
    ["the neighbour", "Add `clamp(value, low, high)` after `mean`.", "clamp is added to repo/app/helpers.py after mean."],
  ])("a request that asks for the place in other words keeps the row: %s", (_name, request, text) => {
    const found = find(plan(row(text)), { request, ...FIRST });
    expect(codes(found)).toContain("asked-place-not-placement");
    expect(codes(found)).not.toContain("structure-claim-not-requirement");
  });
  // Kills: a plan written after the owner's comments having a row moved out of it (a comment may ask for the place in any words).
  it("nothing is moved out of a plan that is not the first, and a plan with no request fact is read as a first one only when told so", () => {
    const doc = plan(row("clamp is added to repo/app/helpers.py after mean."));
    expect(codes(find(doc, { request: "Add clamp.", firstPlan: false }))).not.toContain("structure-claim-not-requirement");
    expect(codes(find(doc, { request: "Add clamp.", firstPlan: false }))).not.toContain("asked-place-not-placement");
    expect(codes(find(doc, { request: "Add clamp." }))).not.toContain("structure-claim-not-requirement");
    expect(codes(find(doc, { request: "Add clamp.", ...FIRST }))).toContain("structure-claim-not-requirement");
  });
  // Kills: the rule reading words over every row instead of the planner's own tag.
  it("reads the tag only: a behaviour row that names a file, and a row with no tag, are never sent back", () => {
    for (const kind of ["behaviour", "none", "file-text"] as const) {
      const found = find(plan(row("clamp is added to repo/app/helpers.py after mean.", kind)), { request: "Write a report.", ...FIRST });
      expect(codes(found)).not.toContain("structure-claim-not-requirement");
      expect(codes(found)).not.toContain("detail-claim-says-behaviour");
    }
  });
  // Kills: two findings for one fault (a detail on a test is already sent back by implementation-claim-test-linked, whose line also keeps the row).
  it("leaves a row another finding already names to that finding, whose line no longer deletes", () => {
    const TEST = { id: "proposed-1", label: "tests", command: { cwd: "repo/app", executable: "npx", args: ["vitest", "run", "test/clamp.test.ts"], timeoutSeconds: 60 } };
    const doc = plan(row("clamp is defined in src/helpers.ts."), { checks: { proposed: [TEST], proves: { "proposed-1": ["1", "1.1"] }, expectOnBase: { "proposed-1": "fail" } } });
    const found = find(doc, { request: "Add clamp.", ...FIRST });
    expect(codes(found)).toContain("implementation-claim-test-linked");
    expect(codes(found)).not.toContain("structure-claim-not-requirement");
    const line = found.find((item) => item.code === "implementation-claim-test-linked")?.plannerLine ?? "";
    expect(line).toMatch(/Do not lose what it says/u);
    expect(line).not.toMatch(/Delete the requirement/u);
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

  // Kills: a not-tagged row counted, an unrelated tag counted, a test row told to stay, or a row about what the code does moved.
  it("detailRowsOf splits only the rows tagged detail, leaves rows about tests and rows it cannot read alone, and skips the ones named", () => {
    const doc = plan([{ id: "1", text: "A.", kind: "behaviour", children: [
      { id: "1.1", text: "clamp is added to repo/a.py.", kind: "detail" },
      { id: "1.2", text: "Shows a total.", kind: "behaviour" },
      { id: "1.3", text: "recordNote sends a PutItemCommand to the table, in src/notes.js.", kind: "detail" },
      { id: "1.4", text: "Tests for the retry go in tests/test_retry.py and never touch the network.", kind: "detail" },
      { id: "1.5", text: "The helper is arranged in a tidy way.", kind: "detail" },
      { id: "1.6", text: "slugify is exported from src/index.js.", kind: "detail" },
    ] }]);
    expect(detailRowsOf(doc, "Do it.")).toEqual({ moved: ["1.1", "1.6"], asked: [], says: ["1.3"] });
    expect(detailRowsOf(doc, "Do it.", { skip: new Set(["1.1"]) })).toEqual({ moved: ["1.6"], asked: [], says: ["1.3"] });
    expect(detailRowsOf(doc, "Do it.", { placeRows: false })).toEqual({ moved: [], asked: [], says: ["1.3"] });
    expect(detailRowsOf(doc, "Export slugify from the entry.")).toEqual({ moved: ["1.1"], asked: ["1.6"], says: ["1.3"] });
  });
  // Kills: the says rule reading a safety word as a place, or leaving a safety row alone (W4 3.1 values, S2 1.1 never).
  it("a detail row that states a value, a condition or a safety rule is told to stay", () => {
    const rows = ["The route never opens a database connection.", "Passwords are hashed before they are stored.", "Startup logs and tolerates a failure of the table setup.", "README.md gains a line showing a recordNote call beside the saveNote example.", "A request without a token is refused."];
    const doc = plan(rows.map((text, at) => ({ id: String(at + 1), text, kind: "detail" as const })));
    expect(detailRowsOf(doc, "Do it.").says).toEqual(["1", "2", "3", "4", "5"]);
  });
});

describe("A1: moving a flagged row is the fix, and it raises nothing else", () => {
  // Kills: a fix that leaves a second finding behind (a coverage or path finding for the moved row), which would send the plan back and forth.
  it("taking the row out of the claims and naming its file in filesChanged clears the finding and adds no other revisable one", () => {
    const TEST = { id: "proposed-1", label: "tests", command: { cwd: "repo/app", executable: "npx", args: ["vitest", "run", "test/clamp.test.ts"], timeoutSeconds: 60 } };
    const checks = { proposed: [TEST], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "fail" as const } };
    const before = plan([{ id: "1", text: "Callers can clamp a value.", kind: "behaviour", children: [{ id: "1.1", text: "clamp is added to repo/app/helpers.py after mean.", kind: "detail" }] }], { checks, notChanging: [] });
    const request = "Add a function `clamp(value, low, high)` that keeps a value in a range.";
    expect(codes(find(before, { request, ...FIRST }))).toContain("structure-claim-not-requirement");
    const after = plan([{ id: "1", text: "Callers can clamp a value.", kind: "behaviour", evidence: [{ kind: "sketch", language: "python", code: "def clamp(value, low, high): ...", note: "added after mean in helpers.py" }] }], { checks, filesChanged: ["repo/app/helpers.py"], notChanging: [] });
    expect(find(after, { request, ...FIRST }).filter((finding) => finding.revisable)).toEqual([]);
  });
});

describe("the planner's instructions say the same things as the checks", () => {
  // Kills: the instructions and the checks drifting apart (a planner told to delete, or never told where a moved row goes).
  it("a row about where code goes moves to filesChanged and a sketch note, never lost, and the request's own place stays a row", () => {
    expect(IMPLEMENTATION_CLAIM_GUIDANCE).toMatch(/the file in `filesChanged`, the place in the `note` of a `sketch` evidence item/u);
    expect(IMPLEMENTATION_CLAIM_GUIDANCE).toMatch(/when the request or a later comment asks for that place in any words, keep it as a row that can be checked/u);
  });
  it("a claim worded 'still', 'keeps' or 'as before' is a keep", () => {
    expect(REQUIREMENT_KIND_GUIDANCE).toMatch(/or a claim worded "still \.\.\.", "keeps \.\.\." or "as before"/u);
  });
  // Kills: a worker that does not know the placement kind being told to use it (its parser refuses the answer).
  it("the v1 text never says placement, and the v2 text does", () => {
    expect(REQUIREMENT_KIND_GUIDANCE).not.toMatch(/placement/u);
    expect(IMPLEMENTATION_CLAIM_GUIDANCE).not.toMatch(/placement/u);
    expect(NEW_REQUIREMENT_KINDS_GUIDANCE).toMatch(/placement/u);
    const lines = planRevisionPrompt(autoRevisableFindings(["structure-claim-not-requirement", "detail-claim-says-behaviour", "keep-claim-tagged-new", "implementation-claim-test-linked"].map((code) => planQualityFinding({ code: code as never, claimIds: ["1.1"] })), true));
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
    const doc = plan([{ id: "1", text: "Callers can clamp.", kind: "behaviour", children: [{ id: "1.1", text: "clamp is added to repo/a.py.", kind: "detail" }] }, { id: "2", text: "Greeting keeps working as before.", kind: "behaviour" }]);
    const sent = rowsSentBackOf(find(doc, { request: "Add clamp.", ...FIRST }), doc);
    expect(sent).toEqual({ keepIds: ["2"], moved: [{ id: "1.1", text: "clamp is added to repo/a.py." }] });
    const stored = { artifactType: "plan", version: 3, ...sent };
    expect(planRowsSentBackOf(stored, "plan", 3)).toEqual(sent);
    expect(planRowsSentBackOf(stored, "plan", 4)).toEqual({ keepIds: [], moved: [] });
    expect(planRowsSentBackOf({ nonsense: true }, "plan", 3)).toEqual({ keepIds: [], moved: [] });
    expect(planRowsSentBackOf(undefined, "plan", 3)).toEqual({ keepIds: [], moved: [] });
  });
  // Kills (B2): a new member in the strict budget record, which a server that does not know it rejects as a whole (revisions read as 0, the kept checks lost).
  it("the budget record keeps exactly the members it had before", () => {
    const state = revisionState("plan", 3, 0, undefined, 7);
    expect(Object.keys(state).sort()).toEqual(["artifactType", "runRevision", "used", "version"]);
    expect(Object.keys(PlanSelfCheckStateSchema.shape).sort()).toEqual(["artifactType", "lastReadable", "revised", "runRevision", "used", "version"]);
    expect(PlanSelfCheckStateSchema.safeParse({ ...state, keepIds: ["2"] }).success).toBe(false);
  });
  // Kills: a moved row that vanishes from the revised plan going unsaid (the file and the thing it placed are in no claim, list, note or check).
  it("moved-claim-gone names a moved row the revised plan no longer says anywhere, and is not revisable", () => {
    const moved = [{ id: "1.1", text: "clamp is added to repo/app/helpers.py after mean." }];
    const gone = movedGoneFindings(plan([{ id: "1", text: "Callers get a slug.", kind: "behaviour" }]), moved);
    expect(gone).toMatchObject([{ code: "moved-claim-gone", claimIds: ["1.1"], revisable: false }]);
    expect(autoRevisableFindings(gone, true)).toEqual([]);
    expect(movedGoneFindings(plan([{ id: "1", text: "Callers get a slug.", kind: "behaviour" }], { filesChanged: ["repo/app/helpers.py"] }), moved)).toEqual([]);
    expect(movedGoneFindings(plan([{ id: "1", text: "Callers get a slug.", kind: "behaviour", evidence: [{ kind: "sketch", language: "python", code: "x", note: "clamp goes after mean" }] }]), moved)).toEqual([]);
    expect(movedGoneFindings(plan([{ id: "1", text: "Callers get a slug.", kind: "behaviour" }], { title: "clamp in helpers.py", why: [{ text: "Add clamp to helpers.py", author: "P" }] }), moved).map((item) => item.code)).toEqual(["moved-claim-gone"]);
    expect(planBodyText(plan([{ id: "1", text: "x", kind: "behaviour" }], { title: "TITLEWORD" }))).not.toContain("TITLEWORD");
    expect(movedGoneFindings(plan([]), [])).toEqual([]);
  });
  // Kills: a quote of the request counted as the plan saying the moved row; a generic subject ("Tests") counted as the thing placed; the file name alone not accepted for a path written in full somewhere else.
  it("a quote, a generic subject and a path written another way are read as they should be", () => {
    const quoted = plan([{ id: "1", text: "Callers get a slug.", kind: "behaviour", evidence: [{ kind: "quote", text: "Add clamp to lib/helpers.py", author: "P" }] }]);
    expect(movedGoneFindings(quoted, [{ id: "1.1", text: "clamp is added to lib/helpers.py." }]).map((item) => item.code)).toEqual(["moved-claim-gone"]);
    const tests = plan([{ id: "1", text: "Callers can run tests of the slug.", kind: "behaviour" }]);
    expect(movedGoneFindings(tests, [{ id: "1.1", text: "Tests are added to lib/zzz_test.go." }]).map((item) => item.code)).toEqual(["moved-claim-gone"]);
    const renamed = plan([{ id: "1", text: "Callers get a slug.", kind: "behaviour" }], { filesChanged: ["repo/web/lib/helpers.py"] });
    expect(movedGoneFindings(renamed, [{ id: "1.1", text: "clamp is added to src/helpers.py." }])).toEqual([]);
  });
});

describe("the revision prompt and the delivery", () => {
  const a1 = find(plan([{ id: "1", text: "Callers can clamp.", kind: "behaviour", children: [{ id: "1.1", text: "clamp is added to repo/app/mathx.py.", kind: "detail" }] }]), { request: "Add clamp to mathx.py.", ...FIRST });
  // Kills: the asked-place line reaching a worker whose parser does not know the placement kind (it would answer with a kind it refuses).
  it("the asked-place line is taken out for a worker without the new kinds, and its presence says the kinds are needed", () => {
    const prompt = planRevisionPrompt(autoRevisableFindings(a1, true));
    expect(asksForNewRequirementKinds(prompt)).toBe(true);
    expect(withoutNewRequirementKindsText(prompt)).not.toContain("asked-place-not-placement");
  });
  it("the structure line goes through the delivery as it is", () => {
    const prompt = planRevisionPrompt(autoRevisableFindings(find(plan([{ id: "1", text: "Callers can clamp.", kind: "behaviour", children: [{ id: "1.1", text: "clamp is added to repo/app/other.py.", kind: "detail" }] }]), { request: "Add clamp.", ...FIRST }), true));
    expect(withoutNewRequirementKindsText(prompt)).toContain("structure-claim-not-requirement: 1.1");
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

  // Kills: the request not reaching the check, or the first-plan fact wrong (a row moved out of a plan written after the owner's comments, or never moved out of the first).
  it("a first plan has a pure-place row sent back once with the row named, and its record is kept", async () => {
    const request = "Add `makeSlug(text)` that gives a slug.";
    const claims: PlanClaim[] = [{ id: "1", text: "Callers get a slug from a title.", kind: "behaviour", children: [{ id: "1.1", text: "makeSlug is added to app/slug.py after the helpers.", kind: "detail" }] }];
    const sentBack = await settle(claims, request, ["1"]);
    expect(sentBack.outcome.kind).toBe("plan_again");
    if (sentBack.outcome.kind !== "plan_again") return;
    expect(sentBack.outcome.prompt).toContain("structure-claim-not-requirement: 1.1");
    expect(sentBack.outcome.rowsSentBack).toEqual({ artifactType: "plan", version: 1, keepIds: [], moved: [{ id: "1.1", text: "makeSlug is added to app/slug.py after the helpers." }] });
    // The one revision is spent: the plan goes to the person, with the finding on its record.
    const second = await settle(claims, request, ["1"], sentBack.outcome.selfCheck, { rowsSentBack: sentBack.outcome.rowsSentBack });
    expect(second.outcome.kind).toBe("planned");
    expect(second.findings.map((finding) => finding.code)).toContain("structure-claim-not-requirement");
  });
  // Kills: the first-plan fact being true for every version (firstPlan = version 1).
  it("a plan that is not the first has no row moved out of it", async () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Callers get a slug from a title.", kind: "behaviour", children: [{ id: "1.1", text: "makeSlug is added to app/slug.py after the helpers.", kind: "detail" }] }];
    const later = await settle(claims, "Add `makeSlug(text)`.", ["1"], undefined, { earlier: 1 });
    expect(later.findings.map((finding) => finding.code)).not.toContain("structure-claim-not-requirement");
    expect(later.outcome.kind).toBe("planned");
  });
  // Kills (B1): a security row tagged detail leaving the requirements on the real path.
  it("a detail row that says what the code does is sent back to be kept, never to be moved", async () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Callers get a slug from a title.", kind: "behaviour", children: [{ id: "1.1", text: "makeSlug never opens a database connection, in app/slug.py.", kind: "detail" }] }];
    const sentBack = await settle(claims, "Add `makeSlug(text)`.", ["1"]);
    expect(sentBack.outcome.kind).toBe("plan_again");
    if (sentBack.outcome.kind !== "plan_again") return;
    expect(sentBack.outcome.prompt).toContain("detail-claim-says-behaviour: 1.1");
    expect(sentBack.outcome.prompt).not.toContain("structure-claim-not-requirement");
    expect(sentBack.outcome.rowsSentBack).toBeUndefined();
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
    expect(sentBack.outcome.rowsSentBack).toMatchObject({ keepIds: ["2"], moved: [] });
    const memory = { rowsSentBack: sentBack.outcome.rowsSentBack };
    const revised = await settle(claims.slice(0, 1), request, ["1"], sentBack.outcome.selfCheck, memory);
    expect(revised.outcome.kind).toBe("planned");
    expect(revised.findings).toContainEqual(expect.objectContaining({ code: "keep-claim-dropped", claimIds: ["2"] }));
    const kept = await settle([claims[0]!, { ...claims[1]!, kind: "keep" }], request, ["1", "2"], sentBack.outcome.selfCheck, memory);
    expect(kept.findings.map((finding) => finding.code)).not.toContain("keep-claim-dropped");
  });
  // Kills: the memory of a moved row not read, so a row gone from the revision goes unsaid.
  it("a row sent back to move that the revised plan no longer says anywhere is told to the person", async () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Callers get a slug from a title.", kind: "behaviour", children: [{ id: "1.1", text: "makeSlug is added to lib/text.py after the helpers.", kind: "detail" }] }];
    const sentBack = await settle(claims, "Add `makeSlug(text)`.", ["1"]);
    if (sentBack.outcome.kind !== "plan_again") throw new Error("expected a send-back");
    const memory = { rowsSentBack: sentBack.outcome.rowsSentBack };
    const gone = await settle([{ id: "1", text: "Callers get a title.", kind: "behaviour" }], "Add `makeSlug(text)`.", ["1"], sentBack.outcome.selfCheck, memory);
    expect(gone.findings).toContainEqual(expect.objectContaining({ code: "moved-claim-gone", claimIds: ["1.1"] }));
  });
  // Kills: a record kept for this version being read by a first answer (the memory is read only for a revision).
  it("a first answer is never read against the memory of an earlier send-back", async () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Callers get a title.", kind: "behaviour" }];
    const stale = { artifactType: "plan", version: 1, keepIds: ["9"], moved: [{ id: "1.1", text: "makeSlug is added to lib/text.py after the helpers." }] };
    const first = await settle(claims, "Add `makeSlug(text)`.", ["1"], undefined, { rowsSentBack: stale });
    expect(first.findings.map((finding) => finding.code)).not.toContain("moved-claim-gone");
    expect(first.findings.map((finding) => finding.code)).not.toContain("keep-claim-dropped");
  });
});
