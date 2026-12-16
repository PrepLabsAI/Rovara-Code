// Beta 1215d W10 (and 1214 R4): "The plan's summary card could not be put together for you" over a plan that read. The card's own fields were read and salvaged already; the view then ADDS three members made from text that is not the
// planner's (the plan check's lines, the reader's inputs, the sentence of who may decide) and read the whole through one schema, so ONE odd string in ONE of them (a name with a hidden character, a check's label that is only markup, a doubted
// check's point with a control character) cost the person the whole card. This is the general test the owner asked for: every REAL plan answer of the corpus (tests/fixtures/plan-corpus, beta planner answers across models) goes through the real
// assembly (the card, what approving also approves, the plan check in each of its states, the reader's inputs, the name of the person who asked) in every state a reader can meet, and each one either gives a card that reads through the view's
// own schema or says why in a fixed rule code. Never a card lost to a string.
import { describe, expect, it } from "vitest";
import { PlanCardViewSchema, type PlanDocument, type TaskViewCore, type WorkflowSnapshot } from "@agentx/contracts";
import { createWorkflowSnapshot, WorkflowSnapshotSchema } from "../../packages/contracts/src/task-workflow-node.js";
import { planCardResultOfDocument, planCardViewResultOf, planCheckOf } from "../../packages/broker/src/core/task-view/plan-card.js";
import { approvalInputsOf, overrideInputsOf } from "../../packages/broker/src/core/task-actions/index.js";
import { readViewRepairing } from "../../packages/broker/src/core/task-view/plan-card-repair.js";
import { planOneScreen } from "../../packages/broker/src/developer/plan-one-screen.js";
import { corpusAnswer, planCorpus, readCorpusAnswer } from "../support/plan-corpus.js";
import { planDocument } from "../support/plan-documents.js";

const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const MODEL = { provider: "p", modelId: "m", company: "other" };

/** Strings a real plan check, a check's label or a person's name carries that the view's schema refuses: hidden and control characters, markup, emoji at a cut, a very long word, an address, a secret shape, nothing at all. */
const AWKWARD = [
  "The check does not run the new test.",
  "The run pattern -count=1 -run ^(TestFtoa|TestFtoaWithDigits)$ does not match `TestComputeSI` so no test runs.",
  "Zero​width and‮bidi and\u0000nul and\u001b[31mansi and tab\there\nnewline separator",
  "😀".repeat(120) + " cut here",
  `${"w".repeat(240)} one very long word`,
  `Ask dana@example.com about ${"tok"}${"en"}=abc123def456 --password hunter2`,
  "<b>&</b>",
  "​​",
  "x".repeat(480),
];
const NAMES = [undefined, "", "Dana", "Dana Müller-Øksnes", "Dana​", "Dana\nSmith", "👩‍💻 Dana", "D".repeat(300), "dana@example.com", "‮Dana"];

const critiqueOf = (points: Array<{ severity: "blocking" | "note"; text: string }>) => ({
  status: "done" as const, revisions: 0,
  critiques: [{ verdict: "revise" as const, points: points.map((point, index) => ({ id: `p${String(index)}`, ...point })), model: MODEL }],
});

interface Variant { name: string; points: Array<{ severity: "blocking" | "note"; text: string }>; doubt: boolean; optional: boolean; askedBy: string | undefined; decide: boolean; paths: boolean; money: boolean }

/** The plan's own proposed checks as the policy carries them: kept as optional ones, and the first doubted (the plan check's blocking point about one of Rovara's own checks). */
function workflowOf(plan: PlanDocument, variant: Variant): WorkflowSnapshot {
  const proposed = (plan.checks?.proposed ?? []).slice(0, 4).map((entry) => ({ id: entry.id, label: entry.label.slice(0, 80), command: { cwd: "repo", executable: "npx", args: ["vitest", "run"], timeoutSeconds: 60 } }));
  const first = proposed[0];
  const policy = {
    required: [], optional: variant.optional ? proposed.map((entry) => ({ ...entry, id: `opt-${entry.id}` })) : [], selectedOptionalIds: [], proposed,
    ...(variant.doubt && first !== undefined ? { doubted: [{ checkId: first.id, label: first.label, text: variant.points[0]?.text.slice(0, 500) || "The check does not prove the claim." }] } : {}),
  };
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: "2026-12-10T12:00:00.000Z", definitionVersion: "1.1.0" }),
    stage: "PLAN_REVIEW", state: "WAITING", reviewPhase: "IMPLEMENTATION_PLAN", checkPolicy: policy,
    ...(variant.points.length === 0 ? {} : { critique: critiqueOf(variant.points) }),
  });
}

const core = (decide: boolean): Pick<TaskViewCore, "status" | "wait" | "action"> => ({
  status: decide ? "needs_you" : "waiting", wait: { code: "PLAN_APPROVAL", ...(decide ? {} : { who: { name: "Dana​ the owner" } }) },
  ...(decide ? { action: { id: "plan.approve", label: "Approve and build", allowed: true } } : {}),
}) as never;

/** The whole assembly the task page does for one reader of one plan: the card, then the view with the plan check, the inputs and the sentences. */
function assemble(plan: PlanDocument, variant: Variant) {
  const workflow = workflowOf(plan, variant);
  const loaded = { format: "structured" as const, plan, markdown: "", artifact: { type: "plan" } as never };
  const made = planCardResultOfDocument(loaded, workflow, { kind: "plan", paths: variant.paths, ...(variant.money ? { limitUsd: 6 } : {}) });
  const task = { workflow } as never;
  const fields = variant.decide ? [...overrideInputsOf(task), ...approvalInputsOf(undefined, undefined, task)] : undefined;
  const viewed = planCardViewResultOf(made.card, core(variant.decide), fields, { workflow, askedBy: variant.askedBy });
  return { made, viewed };
}

const corpus = planCorpus();
const readable = corpus.entries.filter((entry) => entry.expect.reads).map((entry) => ({ entry, plan: readCorpusAnswer(corpusAnswer(entry)).plan! }));
const KNOWN_REASONS = ["document_unread", "document_not_structured", "card_rule_failed", "card_view_rule_failed"];

/** Every state a reader can meet a plan in: no plan check, a plan check of each kind of text, with a doubted check or not, optional checks or not, who asked, may decide or not, paths and money shown or not. */
function variants(plan: PlanDocument): Variant[] {
  const claim = plan.claims[0]?.text ?? "The plan covers the request.";
  const base = { doubt: false, optional: false, askedBy: "Dana", decide: true, paths: true, money: true };
  return [
    { ...base, name: "no plan check", points: [] },
    { ...base, name: "reader who may not decide", points: [{ severity: "blocking", text: claim }], decide: false, paths: false, money: false },
    { ...base, name: "one blocking problem in the plan's own words", points: [{ severity: "blocking", text: claim }], optional: true },
    { ...base, name: "notes only", points: [{ severity: "note", text: claim }, { severity: "note", text: "A shorter name would read better." }] },
    ...AWKWARD.flatMap((text, index): Variant[] => [
      { ...base, name: `awkward point ${String(index)} (blocking)`, points: [{ severity: "blocking", text }], optional: true },
      { ...base, name: `awkward point ${String(index)} (doubted check)`, points: [{ severity: "blocking", text }, { severity: "note", text }], doubt: true, optional: true },
    ]),
    ...NAMES.map((name, index): Variant => ({ ...base, name: `asked by ${String(index)}`, points: [{ severity: "blocking", text: claim }], askedBy: name })),
  ];
}

describe("every real plan answer assembles a card or says why (W10, 1215d)", () => {
  it("reads at least twenty real answers across models", () => {
    expect(readable.length).toBeGreaterThanOrEqual(20);
    expect(new Set(readable.map(({ entry }) => entry.model)).size).toBeGreaterThanOrEqual(3);
  });

  it.each(readable.map(({ entry, plan }) => [entry.id, plan] as const))("%s: in every state a reader can meet it, the card reads through the view's own schema, or a fixed rule code says why", (_id, plan) => {
    const states = variants(plan);
    expect(states.length).toBeGreaterThan(20);
    for (const variant of states) {
      const { made, viewed } = assemble(plan, variant);
      if (made.card === undefined) {
        // The card itself could not be made (the plan's own text breaks a rule): said in a fixed code, with the rules, never silent.
        expect(KNOWN_REASONS, `${variant.name}: ${JSON.stringify(made.unavailable)}`).toContain(made.unavailable?.code);
        continue;
      }
      expect(viewed.card, `${variant.name}: ${JSON.stringify(viewed.unavailable)}`).toBeDefined();
      expect(PlanCardViewSchema.safeParse(viewed.card).success, variant.name).toBe(true);
      // A blocking problem is never lost to a repair: the plan check's lines stay, and Approve stays off.
      if (variant.decide && variant.points.some((point) => point.severity === "blocking")) {
        expect(viewed.card!.approval.approveOffered, variant.name).toBe(false);
        expect(viewed.card!.planCheck?.lines.some((line) => line.blocking), variant.name).toBe(true);
      }
    }
  });

  it("makes a card from EVERY readable real plan with no plan check at all (a plan whose own text breaks a rule is a finding of this test, not a silent skip)", () => {
    const refused = readable.flatMap(({ entry, plan }) => {
      const { made } = assemble(plan, { name: "plain", points: [], doubt: false, optional: false, askedBy: "Dana", decide: true, paths: true, money: true });
      return made.card === undefined ? [[entry.id, made.unavailable?.code, made.unavailable?.rules]] : [];
    });
    expect(refused).toEqual([]);
  });
});

describe("the strings of the view's own members never cost the card", () => {
  const fixtureCard = () => planOneScreen(planDocument(), { kind: "plan", risk: "Low" });
  const decide = core(true);

  it("a name with a hidden character, a newline or an address reads as one plain line in the sentence of who may decide", () => {
    for (const name of NAMES) {
      const viewed = planCardViewResultOf(fixtureCard(), decide, undefined, { askedBy: name });
      expect(viewed.card?.approval.canApprove, String(name)).toMatch(/a co-owner, a project maintainer or a company admin$/u);
      expect(viewed.repaired, String(name)).toBeUndefined();
    }
  });

  it("a doubted check whose label and point hold hidden and control characters reads as plain lines in the plan check", () => {
    const text = "Zero​width\u0000 and\u001b[31m ansi";
    const workflow = WorkflowSnapshotSchema.parse({
      ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: "2026-12-10T12:00:00.000Z", definitionVersion: "1.1.0" }),
      stage: "PLAN_REVIEW", state: "WAITING", reviewPhase: "IMPLEMENTATION_PLAN",
      critique: critiqueOf([{ severity: "note", text }]),
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [{ id: "c1", label: text, command: { cwd: "repo", executable: "npx", args: ["x"], timeoutSeconds: 60 } }], doubted: [{ checkId: "c1", label: text, text }] },
    });
    const lines = planCheckOf(workflow)?.lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.text).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(planCardViewResultOf(fixtureCard(), decide, undefined, { workflow }).card).toBeDefined();
  });

  it("beta 1215d W10 exactly: a doubted check named \"... tests pass\" is not read as a password pair, and its line stays within 200 (the logged rule was planCheck.lines.#.text:too_big)", () => {
    // The task's stored plan check point and the check it doubted (task 59b905b5, plan v2), word for word.
    const point = "Check Out-of-range tests pass: TestSIOutOfRange doesn't exist today, so `go test -run TestSIOutOfRange ./...` matches no test and exits 0 on unfixed code. It proves nothing. Put the new tests in a new file (e.g. si_outofrange_test.go), name it, and make the check one that fails today, e.g. a run that lists that file by path along with the package files it needs (si.go, ftoa.go, bytes.go for logn, …).";
    const label = "Out-of-range tests pass";
    for (const trusted of [false, true]) {
      const workflow = WorkflowSnapshotSchema.parse({
        ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: "2026-12-10T12:00:00.000Z", definitionVersion: "1.1.0" }),
        stage: "PLAN_REVIEW", state: "WAITING", reviewPhase: "IMPLEMENTATION_PLAN",
        critique: critiqueOf([{ severity: "note", text: point }]),
        checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [{ id: "proposed-1", label, command: { cwd: "repo", executable: "go", args: ["test"], timeoutSeconds: 60 } }], doubted: [{ checkId: "proposed-1", label, text: point }], ...(trusted ? { trustedDoubtedIds: ["proposed-1"] } : {}) },
      });
      const line = planCheckOf(workflow)!.lines[0]!;
      expect([...line.text].length, line.text).toBeLessThanOrEqual(200);
      expect(line.text.length, line.text).toBeLessThanOrEqual(200);
      expect(line.text).not.toContain("[REDACTED]");
      expect(line.text).toMatch(/^The plan check doubted the check "Out-of-range tests pass": Check Out-of-range tests pass/u);
      const viewed = planCardViewResultOf(fixtureCard(), decide, undefined, { workflow });
      expect([viewed.card !== undefined, viewed.unavailable, viewed.repaired]).toEqual([true, undefined, undefined]);
    }
  });

  it("an optional check whose label is only markup still has an option with words, not an empty one", () => {
    const task = { workflow: { path: "QUICK", reviewPhase: "IMPLEMENTATION_PLAN", checkPolicy: { optional: [{ id: "lint", label: "<>&" }], selectedOptionalIds: [], doubted: [] } } } as never;
    const inputs = approvalInputsOf(undefined, undefined, task);
    expect(inputs[0]?.options?.[0]?.label).toBe("lint");
    expect(planCardViewResultOf(fixtureCard(), decide, inputs as never).card).toBeDefined();
  });
});

describe("a string that still breaks a rule of the view's own members is repaired by the rule's own words, and told", () => {
  const view = () => {
    const card = planCardViewResultOf(planOneScreen(planDocument(), { kind: "plan", risk: "Low" }), core(true), [{ id: "reason", kind: "text", label: "A line on why", required: true }], {}).card!;
    return JSON.parse(JSON.stringify(card)) as { planCheck?: unknown; approval: { fields?: unknown; canApprove?: unknown } } & Record<string, unknown>;
  };

  it("cuts a string over its maximum, cleans a string with hidden characters, takes out an option with no words and an extra key: the card stays, the rule codes are told", () => {
    const broken = view();
    broken["planCheck"] = { lines: [{ text: `${"a".repeat(250)}`, blocking: false }, { text: "plain​\u0000 text", blocking: true }], verdict: "1 blocking problem found, and 1 note." };
    broken["approval"].fields = [{ id: "checks", kind: "pick_many", label: "Optional checks to run", required: false, max: 2, options: [{ value: "a", label: "", selected: false }, { value: "b", label: "Lint", selected: false, extra: 1 }] }];
    broken["approval"].canApprove = `${"c".repeat(300)}`;
    const read = readViewRepairing(broken);
    expect(read.rules).toBeUndefined();
    expect(read.view?.planCheck?.lines.map((line) => [line.text.length <= 200, line.blocking])).toEqual([[true, false], [true, true]]);
    expect(read.view?.planCheck?.lines[1]?.text).toBe("plain text");
    expect(read.view?.approval.fields?.[0]?.options?.map((option) => option.label)).toEqual(["Lint"]);
    expect(read.view?.approval.canApprove?.length).toBeLessThanOrEqual(240);
    expect(read.repaired).toEqual(expect.arrayContaining(["planCheck.lines.#.text:too_big", "planCheck.lines.#.text:invalid_format", "approval.canApprove:too_big"]));
  });

  it("never repairs the card's own fields or a member that is missing: those still refuse the view, with their rule codes", () => {
    const broken = view();
    broken["title"] = "x".repeat(200);
    const read = readViewRepairing(broken);
    expect(read.view).toBeUndefined();
    expect(read.rules).toEqual(["title:too_big"]);
    const { approval: _approval, ...noApproval } = view();
    void _approval;
    expect(readViewRepairing(noApproval).rules).toEqual(["approval:invalid_type"]);
  });

  it("is what the task view does: a repaired string tells its rule codes beside the card", () => {
    const viewed = planCardViewResultOf(planOneScreen(planDocument(), { kind: "plan", risk: "Low" }), core(true), [
      { id: "checks", kind: "pick_many", label: "Optional checks to run", required: false, max: 1, options: [{ value: "a", label: "​", selected: false }, { value: "b", label: "Lint", selected: false }] },
    ] as never);
    expect(viewed.card?.approval.fields?.[0]?.options?.map((option) => option.label)).toEqual(["Lint"]);
    expect(viewed.repaired).toEqual(expect.arrayContaining(["approval.fields.#.options.#.label:too_small"]));
    expect(viewed.unavailable).toBeUndefined();
  });
});
