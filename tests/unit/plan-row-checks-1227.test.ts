// PLAN ROWS 1227: rows no test can ever prove (where code goes, "still works" tagged as new), and the check that a send-back never loses a part of the request. Each case names the mutant it kills (mutants/PLAN-ROWS-1227.md).
// Requests are written in many styles on purpose (web, API, CLI, library, docs, config, several repositories, a request that names a file): the words these checks read must not misfire on any of them.
import { describe, expect, it } from "vitest";
import { createWorkflowSnapshot, type PlanClaim, type PlanDocument, type PlanQualityFinding } from "@agentx/contracts";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import {
  detailRowsOf, filePathsIn, keepDroppedFindings, keepTaggedNewFindings, lostRequestParts, namesIn, numbersWithUnitIn, planBodyText, requestAsksFor, requestPartsOf, saysBehaviourStillHolds, shownTextsIn,
} from "../../packages/broker/src/developer/plan-row-checks.js";
import {
  IMPLEMENTATION_CLAIM_GUIDANCE, NEW_BEHAVIOUR_CHECK_GUIDANCE, OUTCOME_CLAIMS_SENTENCE, PAGE_MEASURES_GUIDANCE, REQUIREMENT_KIND_GUIDANCE, asksForNewRequirementKinds, withoutNewRequirementKindsText,
} from "../../packages/broker/src/developer/plan-instructions.js";
import { autoRevisableFindings, planRevisionPrompt, planRevisionKeepIds } from "../../packages/broker/src/developer/plan-self-check.js";
import { ticketRequestText } from "../../packages/broker/src/core/intake/ticket-text.js";
import { revisionState } from "../../packages/broker/src/core/plan/kept-checks.js";
import { NEW_TESTS_NOTE, implementPrompt, sendBackPrompt } from "../../packages/broker/src/core/build-step/prompts.js";

const plan = (claims: PlanClaim[], more: Partial<PlanDocument> = {}): PlanDocument => ({
  schemaVersion: 1, title: "A change", why: [{ text: "Someone asked.", author: "Priya" }], notChanging: ["None"], risks: ["None"], decisions: [], claims, ...more,
});
const codes = (found: readonly PlanQualityFinding[]): string[] => found.map((finding) => finding.code);
const find = (doc: PlanDocument, needs: Parameters<typeof planQualityFindings>[1]["needs"]) => planQualityFindings(doc, { kind: "plan", needs });

describe("A1: a detail row is moved out of the requirements, unless the request asks for it", () => {
  const row = (text: string, kind: PlanClaim["kind"] | "none" = "detail"): PlanClaim[] => [{ id: "1", text: "Callers can clamp a value.", kind: "behaviour", children: [{ id: "1.1", text, ...(kind === "none" ? {} : { kind }) }] }];

  // Kills: a detail row passing the plan check (W2 1.1, L1 1.1, S2 1.1 shapes).
  it("sends back a detail row the request does not ask for, and names no deletion", () => {
    const found = find(plan(row("clamp is added to repo/app/helpers.py after mean.")), { request: "Add a function `clamp(value, low, high)` that keeps a value in a range." });
    const finding = found.find((item) => item.code === "structure-claim-not-requirement");
    expect(finding).toMatchObject({ claimIds: ["1.1"], revisable: true });
    expect(finding?.plannerLine).toMatch(/Do not delete it/u);
    expect(finding?.plannerLine).toMatch(/filesChanged/u);
    expect(finding?.plannerLine).not.toMatch(/Delete the requirement/u);
  });
  // Kills: the exception dropped (the request asks for the place, the row is moved out and the request part is lost).
  it("a detail row whose path the request names stays a requirement and must be made checkable", () => {
    const found = find(plan(row("clamp is added to repo/app/helpers.py after mean.")), { request: "Put a function `clamp(value, low, high)` into helpers.py, after mean." });
    expect(codes(found)).toContain("asked-place-not-placement");
    expect(codes(found)).not.toContain("structure-claim-not-requirement");
    expect(found.find((item) => item.code === "asked-place-not-placement")?.plannerLine).toMatch(/placement[\s\S]*Never delete it/u);
  });
  // Kills: the rule reading words over every row instead of the planner's own tag.
  it("reads the tag only: a behaviour row that names a file, and a row with no tag, are never sent back", () => {
    expect(codes(find(plan(row("The report is written to out/report.json.", "behaviour")), { request: "Write a report." }))).not.toContain("structure-claim-not-requirement");
    expect(codes(find(plan(row("clamp is added to repo/app/helpers.py after mean.", "none")), { request: "Write a report." }))).not.toContain("structure-claim-not-requirement");
    expect(codes(find(plan(row("The README tells people to run the tests.", "file-text")), { request: "Document the tests." }))).not.toContain("structure-claim-not-requirement");
  });
  // Kills: two findings for one fault (a detail on a test is already sent back by implementation-claim-test-linked, whose line also keeps the row).
  it("leaves a row another finding already names to that finding, whose line no longer deletes", () => {
    const TEST = { id: "proposed-1", label: "tests", command: { cwd: "repo/app", executable: "npx", args: ["vitest", "run", "test/clamp.test.ts"], timeoutSeconds: 60 } };
    const doc = plan(row("clamp is defined in src/helpers.ts."), { checks: { proposed: [TEST], proves: { "proposed-1": ["1", "1.1"] }, expectOnBase: { "proposed-1": "fail" } } });
    const found = find(doc, { request: "Add clamp." });
    expect(codes(found)).toContain("implementation-claim-test-linked");
    expect(codes(found)).not.toContain("structure-claim-not-requirement");
    const line = found.find((item) => item.code === "implementation-claim-test-linked")?.plannerLine ?? "";
    expect(line).toMatch(/Do not lose what it says/u);
    expect(line).not.toMatch(/Delete the requirement/u);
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

  // Kills: a not-tagged row counted, or an unrelated tag counted.
  it("detailRowsOf splits only the rows tagged detail, at any depth, and skips the ones named", () => {
    const doc = plan([{ id: "1", text: "A.", kind: "behaviour", children: [{ id: "1.1", text: "In a.py.", kind: "detail", children: [{ id: "1.1.1", text: "In b.py.", kind: "detail" }] }, { id: "1.2", text: "Shows a total.", kind: "behaviour" }] }]);
    expect(detailRowsOf(doc, "Do it.")).toEqual({ moved: ["1.1", "1.1.1"], asked: [] });
    expect(detailRowsOf(doc, "Do it.", new Set(["1.1"]))).toEqual({ moved: ["1.1.1"], asked: [] });
  });
});

describe("A1: moving a flagged row is the fix, and it raises nothing else", () => {
  // Kills: a fix that leaves a second finding behind (a coverage or path finding for the moved row), which would send the plan back and forth.
  it("taking the row out of the claims and naming its file in filesChanged clears the finding and adds no other revisable one", () => {
    const TEST = { id: "proposed-1", label: "tests", command: { cwd: "repo/app", executable: "npx", args: ["vitest", "run", "test/clamp.test.ts"], timeoutSeconds: 60 } };
    const checks = { proposed: [TEST], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "fail" as const } };
    const before = plan([{ id: "1", text: "Callers can clamp a value.", kind: "behaviour", children: [{ id: "1.1", text: "clamp is added to repo/app/helpers.py after mean.", kind: "detail" }] }], { checks, notChanging: [] });
    const request = "Add a function `clamp(value, low, high)` that keeps a value in a range.";
    expect(codes(find(before, { request }))).toContain("structure-claim-not-requirement");
    const after = plan([{ id: "1", text: "Callers can clamp a value.", kind: "behaviour", evidence: [{ kind: "sketch", language: "python", code: "def clamp(value, low, high): ...", note: "added after mean in helpers.py" }] }], { checks, filesChanged: ["repo/app/helpers.py"], notChanging: [] });
    expect(find(after, { request }).filter((finding) => finding.revisable)).toEqual([]);
  });
});

describe("the planner's instructions say the same things as the checks", () => {
  // Kills: the instructions and the checks drifting apart (a planner told to delete, or never told where a moved row goes).
  it("a row about where code goes is no claim, moves to filesChanged and a sketch note, and is never lost", () => {
    expect(REQUIREMENT_KIND_GUIDANCE).toMatch(/write no `detail` claim for it/u);
    expect(REQUIREMENT_KIND_GUIDANCE).toMatch(/Moving it never means losing it, and nothing the request asks for may leave the claims/u);
    expect(REQUIREMENT_KIND_GUIDANCE).toMatch(/exception is the request itself asking for that place or name[\s\S]*"placement" claim/u);
    expect(IMPLEMENTATION_CLAIM_GUIDANCE).toMatch(/moving it must never lose what the request asked for/u);
    expect(OUTCOME_CLAIMS_SENTENCE).toMatch(/where code goes and how it is built are not claims at all/u);
  });
  it("a claim worded 'still', 'keeps' or 'as before' is a keep", () => {
    expect(REQUIREMENT_KIND_GUIDANCE).toMatch(/every claim worded "still \.\.\.", "keeps \.\.\." or "as before"/u);
  });
  it("new tests go in a new file, and the project's own layout rules come first", () => {
    expect(NEW_BEHAVIOUR_CHECK_GUIDANCE).toMatch(/Put the new tests in a new test file even when the project already has a test file for that code/u);
    expect(NEW_BEHAVIOUR_CHECK_GUIDANCE).toMatch(/Only when the project's own layout rules[\s\S]*follow them: then add test cases only/u);
  });
  it("a measure locator finds the element as the code shows it today", () => {
    expect(PAGE_MEASURES_GUIDANCE).toMatch(/copy its text, letter case included, from the source you read/u);
    expect(PAGE_MEASURES_GUIDANCE).toMatch(/a step[^.]*on an element your change adds cannot run on the code as it is today/u);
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
    expect(line).toMatch(/Do not delete it, and keep its ID/u);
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
  it("the sent-back IDs travel in the revision state and are read back for that version only", () => {
    const state = revisionState("plan", 3, 0, undefined, 7, ["2", "4"]);
    expect(planRevisionKeepIds(state, "plan", 3)).toEqual(["2", "4"]);
    expect(planRevisionKeepIds(state, "plan", 4)).toEqual([]);
    expect(planRevisionKeepIds(revisionState("plan", 3, 0, undefined, 7), "plan", 3)).toEqual([]);
    expect(planRevisionKeepIds({ nonsense: true }, "plan", 3)).toEqual([]);
  });
});

describe("request-part-lost: nothing the request names may vanish", () => {
  const withClaims = (texts: string[], more: Partial<PlanDocument> = {}): PlanDocument => plan(texts.map((text, at) => ({ id: String(at + 1), text, kind: "behaviour" as const })), more);

  // Kills: parts read from the wrong place, or a part that IS in the plan reported.
  it("finds a file path, a name in code, a shown text and a number the plan never mentions", () => {
    const request = "In `src/lib/slug.ts` add `makeSlug(text)` that shows the message `Nothing to show` and keeps at most 80 characters.";
    expect(requestPartsOf(request).map((part) => part.entry)).toEqual(["path:src/lib/slug.ts", "name:makeSlug", "text:1", "number:80"]);
    const lost = lostRequestParts(withClaims(["Callers get a slug."]), request).map((part) => part.entry);
    expect(lost).toEqual(["path:src/lib/slug.ts", "name:makeSlug", "text:1", "number:80"]);
    const kept = withClaims(["makeSlug returns a slug of at most 80 characters, or Nothing to show."], { filesChanged: ["repo/web/src/lib/slug.ts"] });
    expect(lostRequestParts(kept, request)).toEqual([]);
  });
  // Kills: a part found only in the claims counted as lost, or a move to the steps (filesChanged, a sketch note, a check) counted as a loss.
  // Kills: a dotted name that the plan says by its last part (`TTLCache.popitem` as "popitem") counted as lost.
  it("a dotted name is kept when the plan says its last part", () => {
    const request = "Make `RRCache.popitem` pick a random key.";
    expect(lostRequestParts(withClaims(["popitem picks a random key."]), request)).toEqual([]);
    expect(lostRequestParts(withClaims(["A random key is picked."]), request).map((part) => part.entry)).toEqual(["name:RRCache.popitem"]);
  });
  it("a part moved to the plan's files, a sketch note or a check is not lost", () => {
    const request = "Add `computeTotal(lines)` to billing/totals.py.";
    expect(lostRequestParts(withClaims(["Totals are right."], { filesChanged: ["billing/totals.py"] }), request).map((part) => part.entry)).toEqual(["name:computeTotal"]);
    const sketch = withClaims(["Totals are right."], { filesChanged: ["billing/totals.py"] });
    sketch.claims[0]!.evidence = [{ kind: "sketch", language: "python", code: "def computeTotal(lines): ...", note: "goes after the helpers" }];
    expect(lostRequestParts(sketch, request)).toEqual([]);
  });
  // Kills: the request told back (title, why, a quote) counting as the plan mentioning it.
  it("the title, the why and a quote item do not count as the plan mentioning a part", () => {
    const request = "Add `computeTotal(lines)` to billing/totals.py.";
    const echoed = plan([{ id: "1", text: "Totals are right.", kind: "behaviour", evidence: [{ kind: "quote", text: request, author: "Priya" }] }], { title: "computeTotal in billing/totals.py", why: [{ text: request, author: "Priya" }] });
    expect(lostRequestParts(echoed, request).map((part) => part.entry)).toEqual(["path:billing/totals.py", "name:computeTotal"]);
    expect(planBodyText(echoed)).not.toContain("computeTotal");
  });
  it.each([
    ["a plain word", "Add `slugify(text)` and use `semver`.", []],
    ["an error class", "A later `key in cache` raises `TypeError`.", []],
    ["a type word", "It returns an `int` and a `string`.", []],
    ["a value in capitals", "`ToCamel(\"CUSTOMER_ID\")` returns `CUSTOMERID`.", ["name:ToCamel"]],
    ["a sentence that points elsewhere", "Add `parse_unit(text)`. See `docs/design/units.md` for the background.", ["name:parse_unit"]],
    ["a thing that already exists", "Add `sumAll(list)`; it reads the kind `toMilliseconds` already reads.", ["name:sumAll"]],
    ["a web address", "Add `fetchPage(url)`; the format is described at https://example.com/specs/format.md.", ["name:fetchPage"]],
    ["a framework name", "Use Node.js and add `loadConfig(path)`.", ["name:loadConfig"]],
    ["a pair of words with a slash", "Accepts input/output and either/or forms in `parseFlags(args)`.", ["name:parseFlags"]],
  ])("reads only what the person names to be changed: %s", (_name, request, parts) => {
    expect(requestPartsOf(request).map((part) => part.entry)).toEqual(parts);
  });
  // Kills: an illustration read as a requirement (a sample in backticks), or a shown text missed.
  it("a quoted text counts only where a person reads it", () => {
    expect(shownTextsIn("The page shows the text `No items found` instead of the list.")).toEqual(["No items found"]);
    expect(shownTextsIn("Add a `## Troubleshooting` section to the README.")).toEqual(["## Troubleshooting"]);
    expect(shownTextsIn("The box has the label \"Search\".")).toEqual(["Search"]);
    expect(shownTextsIn("`A man, a plan, a canal: Panama` is a palindrome.")).toEqual([]);
    expect(shownTextsIn("It returns `{ price, qty }` for each line.")).toEqual([]);
  });
  it("a shown text matches whatever its case, spacing or heading mark", () => {
    const request = "Add a `## Troubleshooting` section, and the page shows the text `No items found`.";
    expect(lostRequestParts(withClaims(["The README has a Troubleshooting section.", "The page shows NO  ITEMS FOUND when nothing matches."]), request)).toEqual([]);
    expect(lostRequestParts(withClaims(["The README has a section."]), request).map((part) => part.entry)).toEqual(["text:1", "text:2"]);
  });
  it("a number counts with its unit only, and by its digits", () => {
    expect(numbersWithUnitIn("Fit a 375 pixels screen, wait 1,500 ms, keep 3 bullet points, 50% wide.")).toEqual(["375", "1500", "50"]);
    expect(lostRequestParts(withClaims(["The page fits a 375px phone screen."]), "It must fit a phone-width screen (375 pixels).")).toEqual([]);
    expect(lostRequestParts(withClaims(["The page fits a phone screen."]), "It must fit a phone-width screen (375 pixels).").map((part) => part.entry)).toEqual(["number:375"]);
    expect(lostRequestParts(withClaims(["The page fits a 3750px screen."]), "It must fit a 375 pixels screen.").map((part) => part.entry)).toEqual(["number:375"]);
  });
  it("file paths are files, not word pairs or framework names", () => {
    expect(filePathsIn("Edit src/main/java/demo and README.md, not and/or or Node.js or https://x.dev/a/b.md.")).toEqual(["src/main/java/demo", "README.md"]);
    expect(namesIn("`parse_unit(text)` and `Strings` and `customerId` and `strings.Fields`")).toEqual(["parse_unit", "customerId", "strings.Fields"]);
  });
  // Kills: the fixed header a ticket's request is wrapped in being read as the person's words (its closing line is quoted in it: a journey that starts a task from a ticket never got past the plan check).
  it("a ticket's request is read for the ticket's own words only", () => {
    const wrapped = ticketRequestText({ lead: "Work on the linear ticket ENG-1.", title: "Fix the login (ENG-1)", body: "Add `parseToken(text)` to src/auth/token.ts.", fenceId: "0123456789abcdef" });
    expect(requestPartsOf(wrapped).map((part) => part.entry)).toEqual(["path:src/auth/token.ts", "name:parseToken"]);
    expect(requestPartsOf(ticketRequestText({ lead: "Work on the linear ticket ENG-1.", title: "Fix the login (ENG-1)", body: "Login fails.", fenceId: "0123456789abcdef" }))).toEqual([]);
  });
  // Kills: a long pasted request read for background names; the check run on a plan the owner has already commented on.
  it("a long request is left to the person, and a plan after the owner's comments is not read for parts", () => {
    expect(requestPartsOf(`Add \`makeSlug(text)\`. ${"Background. ".repeat(200)}`)).toEqual([]);
    const doc = withClaims(["Callers get a slug."]);
    const request = "Add `makeSlug(text)` to src/slug.ts.";
    expect(codes(find(doc, { request, firstPlan: true }))).toContain("request-part-lost");
    expect(codes(find(doc, { request, firstPlan: false }))).not.toContain("request-part-lost");
    expect(codes(find(doc, { firstPlan: true }))).not.toContain("request-part-lost");
  });
  it("its lines carry the parts as they are written and nothing else", () => {
    const finding = find(withClaims(["Callers get a slug."]), { request: "Add `makeSlug(text)` to src/slug.ts and show the text `Nothing here`.", firstPlan: true }).find((item) => item.code === "request-part-lost");
    expect(finding?.plannerLine).toMatch(/the file path src\/slug\.ts, the name makeSlug, the quoted text no\. 1 \(counting/u);
    expect(finding?.plannerLine).toMatch(/A part of the request is never dropped/u);
    expect(finding?.ownerSentence).toMatch(/^The request names 3 things/u);
    expect(finding?.revisable).toBe(true);
  });
});

describe("the revision prompt and the delivery", () => {
  const a1 = find(plan([{ id: "1", text: "Callers can clamp.", kind: "behaviour", children: [{ id: "1.1", text: "clamp is added to repo/app/mathx.py.", kind: "detail" }] }]), { request: "Add clamp to mathx.py." });
  // Kills: the asked-place line reaching a worker whose parser does not know the placement kind (it would answer with a kind it refuses).
  it("the asked-place line is taken out for a worker without the new kinds, and its presence says the kinds are needed", () => {
    const prompt = planRevisionPrompt(autoRevisableFindings(a1, true));
    expect(asksForNewRequirementKinds(prompt)).toBe(true);
    expect(withoutNewRequirementKindsText(prompt)).not.toContain("asked-place-not-placement");
  });
  it("the structure line goes through the delivery as it is", () => {
    const prompt = planRevisionPrompt(autoRevisableFindings(find(plan([{ id: "1", text: "Callers can clamp.", kind: "behaviour", children: [{ id: "1.1", text: "clamp is added to repo/app/other.py.", kind: "detail" }] }]), { request: "Add clamp." }), true));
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
    expect(NEW_TESTS_NOTE).toMatch(/never edit, rename, reorder or delete an existing test/u);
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

  async function settle(claims: PlanClaim[], request: string, proves: string[], planSelfCheck?: unknown) {
    const h = createHarness();
    await h.registerProject();
    const workflow = createWorkflowSnapshot({ taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: new Date().toISOString(), definitionVersion: "1.1.0", checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] } });
    const task = { pk: `DEVTASK#${workflow.taskId}`, sk: "META", taskId: workflow.taskId, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w", requestText: request, ...(planSelfCheck === undefined ? {} : { planSelfCheck }) } as unknown as TaskRecord;
    const stored: Array<{ key: string; text: string }> = [];
    const blobs = { put: async (key: string, body: Uint8Array) => { stored.push({ key, text: new TextDecoder().decode(body) }); } } as never;
    const doc = planDocument({ claims: claims.map((claim, index) => (index === 0 ? { ...claim, evidence } : claim)), decisions: [], notChanging: ["None"], filesChanged: ["app/slug.py"] });
    const answer = { content: planAnswer(doc, { checks: checks([...proves, "nc1"], "fail") }), artifact: { id: "plan", createdAt: new Date().toISOString() } };
    const outcome = await processPlanAnswer(h.deps, blobs, { task, workflow, operation: operation(task.taskId), answer });
    const record = stored.find((item) => item.key.endsWith(".quality.json"));
    return { outcome, findings: record === undefined ? [] : (JSON.parse(record.text) as { findings: Array<{ code: string; claimIds?: string[] }> }).findings };
  }

  // Kills: the request not reaching the check (a lost part, or a row the request asks for, would go unseen in a real task).
  it("a first plan that lost a part the request names goes back once with the part named", async () => {
    const request = "Add `makeSlug(text)` to src/slug.ts.";
    const claims: PlanClaim[] = [{ id: "1", text: "Callers get a slug from a title.", kind: "behaviour" }];
    const sentBack = await settle(claims, request, ["1"]);
    expect(sentBack.outcome.kind).toBe("plan_again");
    if (sentBack.outcome.kind !== "plan_again") return;
    expect(sentBack.outcome.prompt).toContain("request-part-lost");
    expect(sentBack.outcome.prompt).toContain("the file path src/slug.ts, the name makeSlug");
    // The one revision is spent: the plan goes to the person, with the finding on its record (the card says it in the owner's words).
    const second = await settle(claims, request, ["1"], sentBack.outcome.selfCheck);
    expect(second.outcome.kind).toBe("planned");
    expect(second.findings.map((finding) => finding.code)).toContain("request-part-lost");
  });
  // Kills: the revised plan not read for the part (a part that stays lost after the send-back is never told to the person).
  it("a revision that names the part passes", async () => {
    const request = "Add `makeSlug(text)` to app/slug.py.";
    const claims: PlanClaim[] = [{ id: "1", text: "makeSlug gives a slug from a title.", kind: "behaviour" }];
    const result = await settle(claims, request, ["1"]);
    expect(result.outcome.kind).toBe("planned");
    expect(result.findings.map((finding) => finding.code)).not.toContain("request-part-lost");
  });
  // Kills: the sent-back IDs not stored, not read back, or not passed to the check: a keep row that vanishes from the revision is told to the person.
  it("a row sent back to be tagged keep that is gone from the revision is told to the person", async () => {
    const request = "Add a total to the order page.";
    const claims: PlanClaim[] = [{ id: "1", text: "The order page shows a total.", kind: "behaviour" }, { id: "2", text: "The existing greeting page keeps working as before.", kind: "behaviour" }];
    const sentBack = await settle(claims, request, ["1", "2"]);
    expect(sentBack.outcome.kind).toBe("plan_again");
    if (sentBack.outcome.kind !== "plan_again") return;
    expect(sentBack.outcome.prompt).toContain("keep-claim-tagged-new: 2");
    expect(sentBack.outcome.selfCheck).toMatchObject({ used: 1, sentBackKeepIds: ["2"] });
    const revised = await settle(claims.slice(0, 1), request, ["1"], sentBack.outcome.selfCheck);
    expect(revised.outcome.kind).toBe("planned");
    expect(revised.findings).toContainEqual(expect.objectContaining({ code: "keep-claim-dropped", claimIds: ["2"] }));
    const kept = await settle([claims[0]!, { ...claims[1]!, kind: "keep" }], request, ["1", "2"], sentBack.outcome.selfCheck);
    expect(kept.findings.map((finding) => finding.code)).not.toContain("keep-claim-dropped");
  });
});
