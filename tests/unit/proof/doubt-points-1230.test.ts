// Owner 2026-12-30, rule 2 (live task W5): each doubt the plan check has about a check keeps its own type, scope and full text and blocks only the requirement it names; one that names none, or one that is not there, blocks everything the check proves.
import { describe, expect, it } from "vitest";
import { WorkflowDoubtedCheckSchema, readPlanCritique, untrustedDoubtsOf, type PlanClaim, type WorkflowSnapshot } from "@agentx/contracts";
import { outcomesOfReply, reviewCountsFor, testReviewPrompt, SEVERAL_DOUBTS_RULE, type ReviewedRequirement } from "../../../packages/broker/src/core/build-step/test-review.js";
import { TEST_REVIEW_DOUBTS_FORMAT, TEST_REVIEW_FORMAT } from "../../../packages/broker/src/core/build-step/review-reply-schemas.js";
import { untrustedPointDoubtsOf } from "../../../packages/broker/src/core/plan/doubt-points.js";
import { planCritiqueAnswerSpec } from "../../../packages/worker/src/structured-answer-specs.js";
import { PASSES, askedIn, keyOf, notChangingIn, oldTestsOnly, provenOf, reviewOf, ruleWorldOf, type RuleTask, type ShownRequirement } from "../../support/proof-rules-1230.js";

const claims: PlanClaim[] = [
  { id: "1", kind: "keep", text: "Pricing an order gives the same amounts as before." },
  { id: "2", kind: "keep", text: "Loyalty discounts give the same results." },
  { id: "3", kind: "keep", text: "Tax for a region gives the same results." },
  { id: "4", kind: "keep", text: "Rounding gives the same results." },
];
const NEW_FILE = "test/pricing.characterization.test.js";
type Point = NonNullable<RuleTask["points"]>[number];
const point = (over: Partial<Point>): Point => ({ id: "p1", severity: "blocking", text: "The tests never price an order with two items.", checkId: "proposed-2", doubt: "cannot_prove", claimIds: ["1"], ...over });
const ABOUT_ONE = point({});
/** The live one: about an item of "Not changing", which the plan check had no id for, so it named nothing. */
const NAMES_NOTHING: Point = { id: "p2", severity: "blocking", text: "Nothing in this check shows that no other file changed.", checkId: "proposed-2", doubt: "cannot_prove" };
const ABOUT_ITEM = point({ id: "p2", text: NAMES_NOTHING.text, claimIds: ["nc1"] });
/** W5: the old two-case check that fails its review, the change's own characterization tests, and the plan check's points about them. */
const W5: RuleTask = {
  claims, notChanging: ["No other module changes.", "The public functions keep their names."], tests: { [NEW_FILE]: "test('prices', () => { assert.equal(price(gold).total, 9500); });" }, reviews: {},
  checks: [
    { id: "proposed-1", command: { executable: "vitest", args: ["run", "test/pricing.test.js"] }, proves: ["1"], control: oldTestsOnly(2) },
    { id: "proposed-2", command: { executable: "vitest", args: ["run", NEW_FILE] }, proves: ["1", "2", "3", "4", "nc1", "nc2"], testsRan: 5 },
  ],
};
const passing = (doubtOf: Record<string, boolean> = {}): RuleTask["reviews"] => Object.fromEntries([
  ...claims.map((claim) => [keyOf("proposed-2", claim.id), reviewOf(true, claim.id in doubtOf ? { doubt: doubtOf[claim.id]! } : {})] as const), [keyOf("proposed-1", "1"), reviewOf(true)]]);
const withPoints = (points: Point[], reviews = passing({ 1: true, 2: true, 3: true, 4: true }), over: Partial<RuleTask> = {}): RuleTask => ({ ...W5, checks: [{ ...W5.checks[1]!, testsRan: undefined }], points, reviews, ...over });
const all = { 1: true, 2: true, 3: true, 4: true };
const none = { 1: false, 2: false, 3: false, 4: false };
/** A reviewer that passes everything and answers every doubt it is shown. */
const answersAll = (shown: ShownRequirement): Record<string, unknown> => ({
  ...(shown.planCheckDoubt === undefined ? {} : { doubt: { pass: true, reason: "It does." } }), ...(shown.planCheckDoubts === undefined ? {} : { doubts: shown.planCheckDoubts.map(({ n }) => ({ n, pass: true, reason: "It does." })) }),
});

describe("W5, end to end: the real asker and the real table", () => {
  /** The old check's two cases fail their review; everything else passes and answers what it is shown. */
  const reviewer = (shown: ShownRequirement, oldTests: readonly string[]): Record<string, unknown> => (oldTests.length > 0 ? { checks: { pass: false, reason: "Two cases only." } } : answersAll(shown));
  it("two points about one check, one of them naming no requirement: the whole check is still blocked by that one, and nobody but a person lifts it", async () => {
    const asked = await askedIn({ ...W5, points: [ABOUT_ONE, NAMES_NOTHING] }, reviewer);
    expect(asked.task.reviews[keyOf("proposed-1", "1")]).toMatchObject({ ran: true, verdict: { checks: { pass: false } } });
    expect(provenOf(asked.task)).toEqual(none);
    // A person's trust answers it: the good check is then undoubted, and the old one stands aside (rule 1).
    expect(provenOf((await askedIn({ ...W5, points: [ABOUT_ONE, NAMES_NOTHING], trusted: ["proposed-2"] }, reviewer)).task)).toEqual(all);
  });
  it("beside the old check that fails its review, a good check with a doubt about requirement 1 frees nothing for it, also when the reviewer has answered that doubt", async () => {
    const asked = await askedIn({ ...W5, points: [ABOUT_ONE, ABOUT_ITEM] }, reviewer);
    expect(asked.task.reviews[keyOf("proposed-2", "1")]).toMatchObject({ ran: true, verdict: { doubt: { pass: true } } });
    expect(provenOf(asked.task)).toEqual({ ...all, 1: false });
  });
  it("beside it, a good check doubted only about an item of Not changing, or about another requirement, does free requirement 1", async () => {
    expect(provenOf((await askedIn({ ...W5, points: [ABOUT_ITEM] }, reviewer)).task)).toEqual(all);
    expect(provenOf((await askedIn({ ...W5, points: [ABOUT_ITEM, point({ claimIds: ["4"] })] }, reviewer)).task)).toEqual(all);
    // A doubt of another check is no doubt of this one.
    const third = { id: "proposed-3", command: { executable: "vitest", args: ["run", "test/rounding.test.js"] }, proves: ["4"] };
    expect(provenOf((await askedIn({ ...W5, checks: [...W5.checks, third], points: [ABOUT_ITEM, { ...NAMES_NOTHING, checkId: "proposed-3" }] }, reviewer)).task)[1]).toBe(true);
    const silent = await askedIn({ ...W5, points: [point({ claimIds: ["4"] })] }, (shown, oldTests) => { const { doubt: _doubt, ...answer } = reviewer(shown, oldTests); void _doubt; return answer; });
    expect(provenOf(silent.task)).toEqual({ ...all, 4: false });
  });
  it("a doubt about a part of requirement 1, or about what it is a part of, is about requirement 1", () => {
    const parts: PlanClaim[] = [{ id: "1", kind: "keep", text: "Pricing gives the same amounts as before.", children: [{ id: "1.1", kind: "keep", text: "An order of one item costs the same." }, { id: "1.2", kind: "keep", text: "An order of two items costs the same." }] }];
    const firstPart = (claimIds: string[]) => provenOf({
      ...W5, claims: parts, checks: [{ ...W5.checks[0]!, proves: ["1.1"] }, { ...W5.checks[1]!, proves: ["1", "1.1", "1.2"] }], points: [point({ claimIds })],
      reviews: { ...Object.fromEntries(["1", "1.1", "1.2"].map((id) => [keyOf("proposed-2", id), reviewOf(true, { doubt: true })])), [keyOf("proposed-1", "1.1")]: reviewOf(false) },
    })["1.1"];
    expect([firstPart(["1.2"]), firstPart(["1.1"]), firstPart(["1"])]).toEqual([true, false, false]);
  });
  it("the same two points, the second naming the item of Not changing it is about: requirement 1 waits for its own answer only, 2 to 4 are Proven", async () => {
    const task: RuleTask = { ...W5, checks: [W5.checks[1]!], points: [ABOUT_ONE, ABOUT_ITEM] };
    const asked = await askedIn(task, answersAll);
    const shown = asked.sent.flatMap((review) => review.requirements);
    expect(shown.map((entry) => [entry.id, entry.planCheckDoubt])).toEqual([["1", ABOUT_ONE.text], ["2", undefined], ["3", undefined], ["4", undefined]]);
    expect(provenOf(asked.task)).toEqual(all);
    const unanswered = await askedIn(task, () => ({}));
    expect(provenOf(unanswered.task)).toEqual({ ...all, 1: false });
    // Before: the join of the two was a doubt of everything the check proves.
    expect(provenOf({ ...asked.task, doubted: [{ checkId: "proposed-2", label: "check proposed-2", text: ABOUT_ONE.text }] })).toEqual(none);
  });
});

describe("each point blocks what it names", () => {
  const two = point({ id: "p2", text: "No region is ever taxed.", claimIds: ["3"] });
  it("two points that each name a requirement hold those two only, and each is lifted by its own requirement's answer", () => {
    expect(provenOf(withPoints([ABOUT_ONE, two], passing()))).toEqual({ ...all, 1: false, 3: false });
    expect(provenOf(withPoints([ABOUT_ONE, two], passing({ 1: true })))).toEqual({ ...all, 3: false });
    expect(provenOf(withPoints([ABOUT_ONE, two], passing({ 1: true, 3: false })))).toEqual({ ...all, 3: false });
    expect(provenOf(withPoints([ABOUT_ONE, two]))).toEqual(all);
  });
  it("two points whose words are too long to join are still two points, each with its whole text", () => {
    const long = [point({ text: `A${"a".repeat(400)}.` }), point({ id: "p2", text: `B${"b".repeat(400)}.`, claimIds: ["3"] })];
    expect(untrustedPointDoubtsOf(ruleWorldOf(withPoints(long)).workflow)).toMatchObject([{ claimIds: ["1"], text: long[0]!.text }, { claimIds: ["3"], text: long[1]!.text }]);
    expect(provenOf(withPoints(long, passing()))).toEqual({ ...all, 1: false, 3: false });
  });
  const whole: Record<string, Point> = {
    "names no requirement": NAMES_NOTHING,
    "names a requirement the plan does not have": point({ claimIds: ["9"] }),
    "names one requirement that is there and one that is not": point({ claimIds: ["1", "9"] }),
    "names, beside it, another requirement the check does not prove": point({ claimIds: ["1"], claimId: "9" }),
    "names an item of Not changing the plan does not have": point({ claimIds: ["1", "nc3"] }),
    "names something that could not be read": point({ claimIds: ["1", "unreadable"] }),
    "has no type": { id: "p1", severity: "blocking", text: "This is weak.", checkId: "proposed-2", claimIds: ["1"] },
    "is a doubt that the check runs at all": point({ doubt: "broken" }),
  };
  for (const [name, doubt] of Object.entries(whole)) it(`a point that ${name} holds everything the check proves, alone or beside another, whatever a reviewer says`, () => {
    expect(provenOf(withPoints([doubt]))).toEqual(none);
    expect(provenOf(withPoints([point({ id: "p2", claimIds: ["2"] }), doubt]))).toEqual(none);
    expect(provenOf(withPoints([doubt], undefined, { trusted: ["proposed-2"] }))).toEqual(all);
  });
  it("a point naming a requirement above or below one the check proves holds that branch", () => {
    const nested: PlanClaim[] = [{ id: "1", kind: "keep", text: "Pricing gives the same amounts as before.", children: [{ id: "1.1", kind: "keep", text: "Loyalty discounts give the same results." }, { id: "1.2", kind: "keep", text: "Tax for a region gives the same results." }] }];
    const check = { ...W5.checks[1]!, proves: ["1", "1.1", "1.2"] };
    const reviews = Object.fromEntries(["1", "1.1", "1.2"].map((id) => [keyOf("proposed-2", id), reviewOf(true)]));
    const read = (claimIds: string[]) => provenOf({ ...W5, claims: nested, checks: [check], reviews, points: [point({ claimIds, claimId: "1" })] });
    expect(read(["1.1"])).toEqual({ 1: false, 1.1: false, 1.2: true });
    expect(read(["1"])).toEqual({ 1: false, 1.1: false, 1.2: false });
  });
  it("a convention point, and a point about another check, block nothing here", () => {
    expect(provenOf(withPoints([ABOUT_ONE, point({ id: "p2", doubt: "convention" })], passing({ 1: true })))).toEqual(all);
    expect(provenOf(withPoints([point({ id: "p2", doubt: "convention" })], passing()))).toEqual(all);
  });
});

describe("the items of Not changing", () => {
  it("an item a point names is not counted as checked by that check, the others are, and no requirement is held", () => {
    expect(notChangingIn(withPoints([]))).toMatchObject({ checked: 2 });
    expect(notChangingIn(withPoints([ABOUT_ITEM]))).toMatchObject({ checked: 1 });
    expect(provenOf(withPoints([ABOUT_ITEM], passing()))).toEqual(all);
    expect(notChangingIn(withPoints([ABOUT_ONE]))).toMatchObject({ checked: 2 });
    expect(notChangingIn(withPoints([ABOUT_ITEM], undefined, { trusted: ["proposed-2"] }))).toMatchObject({ checked: 2 });
  });
  it("a point about the whole check takes both; a doubt stored before points were kept apart changes nothing here", () => {
    expect(notChangingIn(withPoints([NAMES_NOTHING]))?.checked ?? 0).toBe(0);
    expect(notChangingIn({ ...withPoints([]), doubted: [{ checkId: "proposed-2", label: "check proposed-2", text: "Weak." }] })).toMatchObject({ checked: 2 });
  });
  it("an item another, undoubted check shows too is still checked", () => {
    expect(notChangingIn({ ...withPoints([ABOUT_ITEM]), checks: [{ ...W5.checks[0]!, proves: ["1", "nc1"] }, W5.checks[1]!] })).toMatchObject({ checked: 2 });
  });
  it("a point about an item the check does not prove cannot be matched: everything is held", () => {
    const task = withPoints([ABOUT_ITEM]);
    expect(provenOf({ ...task, checks: [{ ...task.checks[0]!, proves: ["1", "2", "3", "4", "nc2"] }] })).toEqual(none);
  });
});

describe("the reviewer is shown every point that is about a requirement, and answers each", () => {
  const second = point({ id: "p2", text: "The amounts are never compared with today's." });
  const both: RuleTask = { ...W5, checks: [W5.checks[1]!], points: [ABOUT_ONE, second] };
  const answering = (doubts: unknown) => async () => provenOf((await askedIn(both, (shown) => (shown.id === "1" ? { doubts } : {}))).task)[1];
  const yes = (n: number) => ({ n, pass: true, reason: "It does." });
  it("both are shown, numbered, and the reply is asked for in the format that has room for them", async () => {
    const asked = await askedIn(both, answersAll);
    expect(asked.sent).toHaveLength(1);
    expect(asked.sent[0]!.requirements.find((entry) => entry.id === "1")).toMatchObject({ planCheckDoubts: [{ n: 1, text: ABOUT_ONE.text }, { n: 2, text: second.text }] });
    expect(asked.sent[0]!.requirements.find((entry) => entry.id === "1")).not.toHaveProperty("planCheckDoubt");
    expect(asked.sent[0]!.format).toBe(TEST_REVIEW_DOUBTS_FORMAT);
    expect(provenOf(asked.task)).toEqual(all);
  });
  const blocked: Record<string, unknown> = {
    "one is not answered": [yes(1)], "none is answered": undefined, "one answer is no": [yes(1), { n: 2, pass: false, reason: "It does not." }], "one is answered twice": [yes(1), yes(2), yes(2)],
    "the second answer is for a number nobody asked": [yes(1), yes(3)], "an answer does not read": [yes(1), { n: 2, pass: "yes", reason: "r" }], "an answer has no reason": [yes(1), { n: 2, pass: true }], "it is no list": { 1: yes(1), 2: yes(2) },
  };
  for (const [name, doubts] of Object.entries(blocked)) it(`${name}: requirement 1 is still blocked`, async () => { expect(await answering(doubts)()).toBe(false); });
  it("one answer for all of them (the shape one doubt has) answers none", async () => {
    expect(provenOf((await askedIn(both, (shown) => (shown.id === "1" ? { doubt: { pass: true, reason: "Both fine." } } : {}))).task)[1]).toBe(false);
  });
  it("a requirement's review that fails is not saved by its doubts' answers", async () => {
    expect(provenOf((await askedIn(both, (shown) => ({ ...answersAll(shown), checks: { pass: false, reason: "no" } }))).task)[1]).toBe(false);
  });
  it("what is kept is the one answer the record has always had, and a review shown one doubt or none is asked as before", () => {
    const requirement: ReviewedRequirement = { id: "1", text: claims[0]!.text, keepsBehaviour: true, plannedKind: "keep", doubts: ["a", "b"] };
    const kept = outcomesOfReply({ answers: [{ id: "1", ...PASSES, doubts: [yes(1), { n: 2, pass: false, reason: "" }] }] }, [requirement], "")["1"]!;
    expect(kept).toMatchObject({ ran: true, verdict: { doubt: { pass: false, reason: "Doubt 2 of 2 still stands." } } });
    expect(kept.ran && Object.keys(kept.verdict)).not.toContain("doubts");
    expect(reviewCountsFor(requirement, kept)).toBe(false);
    expect(reviewCountsFor(requirement, { ran: true, verdict: { checks: PASSES.checks, failsForRightReason: PASSES.real, real: PASSES.real, kind: "keep" } })).toBe(false);
    expect(outcomesOfReply({ answers: [{ id: "1", ...PASSES, doubts: [yes(1), { n: 2, pass: true }] }] }, [requirement], "")["1"]).toMatchObject({ verdict: { doubt: { pass: false, reason: "Doubt 2 of 2 was not answered." } } });
    const { doubts: _doubts, ...plain } = requirement; void _doubts;
    const prompt = (requirements: ReviewedRequirement[]) => testReviewPrompt({ requirements, testDiff: "", results: { original: { reason: "passed_on_old" } } as never }, "B");
    expect(prompt([requirement])).toContain(SEVERAL_DOUBTS_RULE);
    for (const alone of [plain, { ...plain, doubt: "a" }]) expect(prompt([alone])).not.toMatch(/planCheckDoubts/u);
    // Answers to several doubts nobody showed are not kept; the three answers beside them are (the format has room for them in every entry of the call).
    for (const doubts of [[], [yes(1)]]) for (const alone of [plain, { ...plain, doubt: "a" }]) {
      const read = outcomesOfReply({ answers: [{ id: "1", ...PASSES, doubts }] }, [alone], "")["1"]!;
      expect(read).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
      expect(read.ran && read.verdict.doubt).toBeUndefined();
    }
  });
  it("one point is asked in the format and words it always was", async () => {
    const asked = await askedIn({ ...both, points: [ABOUT_ONE] }, answersAll);
    expect(asked.sent[0]!.format).toBe(TEST_REVIEW_FORMAT);
    expect(asked.sent[0]!.requirements[0]).toMatchObject({ planCheckDoubt: ABOUT_ONE.text });
  });
});

describe("what is stored, and who reads it", () => {
  const storedOf = (points: Point[]) => ruleWorldOf(withPoints(points)).workflow.checkPolicy!.doubted!;
  it("the record is the one the strict schema has always taken; a reader of before this reads one scoped point as it did, and any other record as a doubt of the whole check", () => {
    for (const points of [[ABOUT_ONE], [ABOUT_ONE, ABOUT_ITEM], [NAMES_NOTHING], [point({ doubt: "broken" })]]) for (const entry of storedOf(points)) expect(WorkflowDoubtedCheckSchema.safeParse(entry).success).toBe(true);
    expect(untrustedDoubtsOf({ doubted: storedOf([ABOUT_ONE, ABOUT_ITEM]) })).toEqual([{ checkId: "proposed-2", text: `${ABOUT_ONE.text} ${ABOUT_ITEM.text}` }]);
    expect(untrustedDoubtsOf({ doubted: storedOf([ABOUT_ONE, NAMES_NOTHING]) })).toEqual([{ checkId: "proposed-2", text: `${ABOUT_ONE.text} ${NAMES_NOTHING.text}` }]);
    expect(untrustedDoubtsOf({ doubted: storedOf([ABOUT_ONE]) })[0]!.claimIds).toEqual(["1", "point:0"]);
  });
  it("a joined doubt stored before this reads as it did, though its critique is there to be read", () => {
    const old = (over: Record<string, unknown>) => ({ ...withPoints([ABOUT_ONE, ABOUT_ITEM]), doubted: [{ checkId: "proposed-2", label: "check proposed-2", text: ABOUT_ONE.text, ...over }] }) as RuleTask;
    expect(provenOf(old({}))).toEqual(none);
    expect(provenOf({ ...old({ type: "cannot_prove", claimIds: ["1", "3"] }), reviews: passing({ 1: true }) })).toEqual({ ...all, 3: false });
    expect(provenOf({ ...old({ type: "cannot_prove", claimIds: ["1", "9"] }), reviews: passing() })).toEqual({ ...all, 1: false });
  });
  const lost: Record<string, (workflow: WorkflowSnapshot) => WorkflowSnapshot> = {
    "the critique is gone": ({ critique: _critique, ...rest }) => { void _critique; return rest; },
    "a point of it is gone": (workflow) => ({ ...workflow, critique: { ...workflow.critique!, critiques: [{ ...workflow.critique!.critiques[0]!, points: [workflow.critique!.critiques[0]!.points[0]!] }] } }),
    "a later critique took its place": (workflow) => ({ ...workflow, critique: { ...workflow.critique!, critiques: [...workflow.critique!.critiques, { ...workflow.critique!.critiques[0]!, points: [ABOUT_ONE, point({ text: "Another." })] }] } }),
    "a point is about another check now": (workflow) => ({ ...workflow, critique: { ...workflow.critique!, critiques: [{ ...workflow.critique!.critiques[0]!, points: workflow.critique!.critiques[0]!.points.map((entry) => ({ ...entry, checkId: "proposed-1" })) }] } }),
  };
  for (const [name, change] of Object.entries(lost)) it(`${name}: the doubt is of the whole check`, () => {
    for (const [points, read] of [[[ABOUT_ONE, ABOUT_ITEM], [["1"], ["nc1"]]], [[ABOUT_ONE, NAMES_NOTHING], [["1"], undefined]]] as const) {
      const { workflow } = ruleWorldOf(withPoints([...points], undefined, { checks: W5.checks }));
      expect(untrustedPointDoubtsOf(workflow).map((doubt) => doubt.claimIds)).toEqual(read);
      expect(untrustedPointDoubtsOf(change(workflow)).map((doubt) => [doubt.checkId, doubt.claimIds])).toEqual([["proposed-2", undefined]]);
    }
  });
  it("a point that names as many requirements as the record can hold is a doubt of the whole check for an older reader, and reads whole again here", () => {
    const names = Array.from({ length: 32 }, (_, index) => String(index + 1));
    const [stored] = storedOf([point({ claimIds: names })]);
    expect(stored!.claimIds).toEqual(["point:0"]);
    expect(stored!.type).toBeUndefined();
    expect(untrustedPointDoubtsOf(ruleWorldOf(withPoints([point({ claimIds: names })])).workflow)[0]!.claimIds).toEqual(names);
  });
});

describe("the plan check's answer", () => {
  const block = (points: unknown) => `\`\`\`rovara-plan-critique\n${JSON.stringify({ verdict: "revise", points })}\n\`\`\``;
  const namesOf = (over: Record<string, unknown>) => { const read = readPlanCritique(block([{ ...ABOUT_ONE, ...over }])); return read.ok ? read.points[0]!.claimIds : read.error; };
  it("may name items of Not changing; a name that does not read is kept as one that names nothing", () => {
    expect(namesOf({ claimIds: ["1", "nc2"] })).toEqual(["1", "nc2"]);
    expect(namesOf({ claimIds: ["nc1"], claimId: "nc2" })).toEqual(["nc1", "nc2"]);
    for (const claimIds of [["1", "nc0"], ["1", 2], ["1", "the second one"], ["1", null]]) expect(namesOf({ claimIds }), JSON.stringify(claimIds)).toEqual(["1", "unreadable"]);
    expect(namesOf({ claimIds: "all" })).toEqual(["unreadable"]);
    expect(namesOf({ claimIds: Array.from({ length: 40 }, (_, index) => String(index + 1)) })).toHaveLength(32);
    expect(namesOf({ claimIds: Array.from({ length: 40 }, (_, index) => String(index + 1)) })).toContain("unreadable");
    expect(namesOf({ claimIds: [] })).toBeUndefined();
  });
  it("the worker's answer tool takes them", () => {
    const { parameters } = planCritiqueAnswerSpec();
    expect(JSON.stringify(parameters)).toContain("nc[1-9]");
  });
});
