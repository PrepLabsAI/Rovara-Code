// C-PLANTOOL: the planner's answer tool. The wire form fits a provider's strict mode; every wire example reads back through `parsePlanDocument` (so the wire form and the document cannot drift); a check or a
// sketch holding quotes, a backslash and a line break comes through the tool's encoding whole; and the tool's check is the planner's reader, with its words.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { makeStrictJsonSchema } from "@earendil-works/pi-ai/api/constrained-sampling";
import { afterAll, describe, expect, it } from "vitest";
import {
  PLAN_DESIGN_SENTENCE, PLAN_DOCUMENT_INFO_STRING, PLAN_MISSING_DESIGN, PLAN_MISSING_TESTS, PLAN_PARTS_SENTENCE, PLAN_PROMPT_E2E_MARKER, WORKFLOW_PLAN_MAX_BYTES, parsePlanDocument, planAnswerToolName, planBlockFromWire, planFromWire, planPromptAsksForE2E, planWireSchema, readCanonicalPlan,
  type PlanDocumentKind,
} from "../../packages/contracts/src/index.js";
import { ANSWER_TOOL_ABSENT_NOTE, absentAnswerToolNote, answerToolReopenedNote, createAnswerChannel, answerSchemaOf } from "../../packages/worker/src/structured-answer.js";
import { planAnswerSpec, planAnswerSpecFor } from "../../packages/worker/src/plan-answer-spec.js";
import { planDocumentInstructions } from "../../packages/broker/src/aws/broker-shared.js";

const KINDS: PlanDocumentKind[] = ["requirements", "design", "plan"];
const REPOSITORIES = ["repo/payments"];

/** The planner's note about a quoted check: quotes, a backslash and a line break (the sketch may hold the break; a check's text may not). */
const AWKWARD_SKETCH = "const label = \"it's\";\nconst path = 'C:\\\\temp';\nreturn `${label}`;";
const AWKWARD_CHECK_TEXT = "throw new Error(\"can't\") // C:\\temp \\n";

const commonWire = {
  title: "Retry timed-out payments",
  why: [{ text: "A payment that times out is lost.", author: "owner" }],
  claims: [
    { id: "1", text: "A payment that times out is retried once.", evidence: [{ kind: "sketch", language: "ts", code: AWKWARD_SKETCH, note: "the retry" }] },
    { id: "1.1", text: "The retry waits two seconds." },
    { id: "1.1.1", text: "It lives in src/charge.ts.", evidence: [{ kind: "quote", text: "retry once, not forever", author: "comment c1" }] },
    { id: "2", text: "A test proves it." },
  ],
  notChanging: ["None"],
  risks: ["A retry could charge twice"],
  decisions: [{ id: "d1", claimId: "1", question: "How many retries?", options: [{ id: "once", label: "Once", consequence: "Fast" }, { id: "twice", label: "Twice", consequence: "Safer" }], recommended: "once" }],
};

const planWire = {
  ...commonWire,
  filesChanged: ["repo/payments/src/charge.ts"],
  notInPlan: ["Retrying refunds: left for later"],
  expectedTestChanges: [{ test: "tests/charge.test.ts", change: "update", reason: "it expects no retry" }],
  setupChanges: [
    { id: "s1", kind: "variable", name: "PAYMENTS_RETRY_LIMIT", reason: "the retry reads it" },
    { id: "s2", kind: "command", area: "test", repo: "payments", line: "npm test", reason: "the new test", citePath: "package.json", citeLine: 4 },
  ],
  workBreakdown: { taskId: "11111111-1111-4111-8111-111111111111", version: 1, items: [{ id: "22222222-2222-4222-8222-222222222222", title: "Retry", description: "Add the retry", repository: "payments", dependsOn: [] }] },
  checks: [
    { label: "Unit tests", cwd: "repo/payments", kind: "command", executable: "npm", args: ["test"], timeoutSeconds: 600, proves: ["1", "2"], expectOnBase: "pass" },
    { label: "Retry is in place", cwd: "repo/payments", kind: "file-contains", path: "src/charge.ts", text: AWKWARD_CHECK_TEXT, proves: ["1.1"], expectOnBase: "fail" },
    { label: "Nothing else moves", cwd: "repo/payments", kind: "file-not-contains", path: "src/refund.ts", text: "retry", proves: ["nc1"] },
  ],
  // Rung 2: the flat locator (role and name, or text) the reader turns into `by`.
  pageChecks: [{ id: "pc1", proves: ["1"], route: "/payments", expect: [{ kind: "visible", role: "button", name: "Retry payment" }, { kind: "text", text: "Retried once", equals: "Retried once" }] }],
};

const designWire = {
  ...commonWire,
  design: {
    approach: "Retry in the charge call.", changes: [{ area: "src/charge.ts", change: "Retry once", why: "A timeout is usually brief" }],
    interfaces: [{ what: "charge()", change: "may call the provider twice" }], alternatives: [{ option: "A queue", whyNot: "Too heavy" }], risks: [{ risk: "Double charge", mitigation: "Idempotency key" }],
    covers: [{ requirementId: "1", how: "Retries once" }],
  },
};

const wireOf = (kind: PlanDocumentKind) => (kind === "plan" ? planWire : kind === "design" ? designWire : commonWire);
const read = (kind: PlanDocumentKind, args: unknown) => parsePlanDocument(planBlockFromWire(args), { kind, repositoryPaths: REPOSITORIES });

describe("the wire schema", () => {
  for (const kind of KINDS) {
    it(`of ${kind} fits a provider's strict mode and is the schema Pi checks`, () => {
      const parameters = answerSchemaOf(planWireSchema(kind));
      expect(() => makeStrictJsonSchema(parameters)).not.toThrow();
      // The wire example is accepted by Pi's own argument check, untouched.
      expect(validateToolArguments({ name: planAnswerToolName(kind), description: "", parameters }, { type: "toolCall", id: "x", name: planAnswerToolName(kind), arguments: wireOf(kind) })).toEqual(wireOf(kind));
    });

    it(`of ${kind} holds none of the keywords Claude's strict mode rejects, and none of a union, a reference or a record`, () => {
      const text = JSON.stringify(answerSchemaOf(planWireSchema(kind)));
      for (const keyword of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "maxItems", "uniqueItems", "minProperties", "maxProperties", "$ref", "oneOf", "allOf", "patternProperties", "format"]) {
        expect(text).not.toContain(`"${keyword}"`);
      }
      expect(text).not.toMatch(/"minItems":(?![01][,}])/u);
      expect(text).not.toContain("\"additionalProperties\":{");
      expect(text).not.toContain("\"additionalProperties\":true");
    });
  }

  it("names the tool by the kind of document", () => {
    expect(KINDS.map(planAnswerToolName)).toEqual(["submit_requirements", "submit_design", "submit_plan"]);
  });

  it("refuses a member that is not in the wire form (an E2E intent, a nested `children`)", () => {
    const parameters = answerSchemaOf(planWireSchema("plan"));
    const check = (args: Record<string, unknown>) => (): unknown => validateToolArguments({ name: "submit_plan", description: "", parameters }, { type: "toolCall", id: "x", name: "submit_plan", arguments: args as never });
    expect(check({ ...planWire, e2e: { schemaVersion: 1 } })).toThrow();
    expect(check({ ...planWire, claims: [{ id: "1", text: "x", children: [] }] })).toThrow();
    expect(check({ ...planWire, title: undefined })).toThrow();
  });
});

describe("every wire example reads back as a valid document", () => {
  for (const kind of KINDS) {
    it(`a ${kind}`, () => {
      const result = read(kind, wireOf(kind));
      expect(result.ok, result.ok ? "" : result.errors.join("; ")).toBe(true);
    });
  }

  it("keeps the nesting the claims' numbers say, and every member the planner gave", () => {
    const result = read("plan", planWire);
    if (!result.ok) throw new Error(result.errors.join("; "));
    const { plan } = result;
    expect(plan.claims.map((claim) => claim.id)).toEqual(["1", "2"]);
    expect(plan.claims[0]!.children?.map((claim) => claim.id)).toEqual(["1.1"]);
    expect(plan.claims[0]!.children![0]!.children?.map((claim) => claim.id)).toEqual(["1.1.1"]);
    expect(plan.filesChanged).toEqual(["repo/payments/src/charge.ts"]);
    expect(plan.setupChanges).toEqual([
      { id: "s1", kind: "variable", name: "PAYMENTS_RETRY_LIMIT", reason: "the retry reads it" },
      { id: "s2", kind: "command", area: "test", repo: "payments", line: "npm test", reason: "the new test", cite: { path: "package.json", line: 4 } },
    ]);
    expect(plan.workBreakdown?.items).toHaveLength(1);
    expect(plan.pageChecks).toEqual([{ id: "pc1", proves: ["1"], route: "/payments", expect: [{ kind: "visible", by: { role: "button", name: "Retry payment" } }, { kind: "text", by: { text: "Retried once" }, equals: "Retried once" }] }]);
    expect(plan.expectedTestChanges).toEqual([{ test: "tests/charge.test.ts", change: "update", reason: "it expects no retry" }]);
  });

  it("gives the checks the shape the reader reads: the file checks, their proofs and their predictions", () => {
    const document = planFromWire(planWire);
    expect(document["checks"]).toEqual({ checks: [
      { label: "Unit tests", cwd: "repo/payments", executable: "npm", args: ["test"], timeoutSeconds: 600, proves: ["1", "2"], expectOnBase: "pass" },
      { label: "Retry is in place", kind: "file-contains", cwd: "repo/payments", path: "src/charge.ts", text: AWKWARD_CHECK_TEXT, proves: ["1.1"], expectOnBase: "fail" },
      { label: "Nothing else moves", kind: "file-not-contains", cwd: "repo/payments", path: "src/refund.ts", text: "retry", proves: ["nc1"] },
    ] });
  });

  it("says why no check applies, and leaves the checks out otherwise", () => {
    expect(planFromWire({ ...commonWire, noChecksReason: "Only prose changes." })["checks"]).toEqual({ checks: [], none_reason: "Only prose changes." });
    expect(Object.hasOwn(planFromWire(commonWire), "checks")).toBe(false);
    expect(read("plan", { ...commonWire, noChecksReason: "Only prose changes." }).ok).toBe(true);
  });

  it("takes a null optional member as left out, and an empty optional list as none (what a strict provider sends)", () => {
    const strict = {
      ...planWire, filesChanged: [], notInPlan: [], expectedTestChanges: null, setupChanges: [], workBreakdown: null, noChangeNeeded: null, noChecksReason: null,
      claims: commonWire.claims.map((claim) => ({ ...claim, evidence: "evidence" in claim ? claim.evidence : null })),
      checks: planWire.checks.map((check) => ({ ...check, executable: check.kind === "command" ? check.executable : null, args: check.kind === "command" ? check.args : null, path: check.kind === "command" ? null : check.path, text: check.kind === "command" ? null : check.text, timeoutSeconds: "timeoutSeconds" in check ? check.timeoutSeconds : null, expectOnBase: "expectOnBase" in check ? check.expectOnBase : null })),
    };
    const result = read("plan", strict);
    expect(result.ok, result.ok ? "" : result.errors.join("; ")).toBe(true);
    const document = planFromWire(strict);
    for (const member of ["filesChanged", "notInPlan", "expectedTestChanges", "setupChanges", "workBreakdown", "noChangeNeeded"]) expect(Object.hasOwn(document, member)).toBe(false);
    // The design's own optional lists too, but the plan's required `risks` stays.
    const withDesign = planFromWire({ ...designWire, design: { ...designWire.design, interfaces: [], alternatives: [], risks: [] } });
    expect(Object.keys(withDesign["design"] as object)).toEqual(["approach", "changes", "covers"]);
    expect(withDesign["risks"]).toEqual(["A retry could charge twice"]);
  });

  it("round-trips text with quotes, a backslash and a line break, byte for byte", () => {
    // Read the way the broker reads it: the checks too.
    const result = parsePlanDocument(planBlockFromWire(planWire), { kind: "plan", checks: { repositoryPaths: REPOSITORIES, required: [] } });
    if (!result.ok) throw new Error(result.errors.join("; "));
    expect(result.plan.claims[0]!.evidence).toEqual([{ kind: "sketch", language: "ts", code: AWKWARD_SKETCH, note: "the retry" }]);
    expect(result.proposal?.proposed.map((check) => check.label)).toEqual(["Unit tests", "Retry is in place", "Nothing else moves"]);
    const stored = result.plan.checks?.proposed.find((check) => check.label === "Retry is in place");
    expect(stored?.command.args).toContain(AWKWARD_CHECK_TEXT);
    // And the stored document reads back.
    expect(readCanonicalPlan(JSON.stringify(result.plan))).toBeDefined();
  });

  it("covers every evidence kind", () => {
    const evidence = [
      { kind: "code", path: "repo/payments/src/charge.ts", startLine: 10, endLine: 12, anchor: "const a = 1;", note: "here" },
      { kind: "sketch", language: "ts", code: "x", note: "n" },
      { kind: "flow", participants: ["web", "api"], steps: [{ from: "web", to: "api", label: "charge" }] },
      { kind: "schema", entities: [{ name: "Payment", fields: [{ name: "id", type: "string", note: "key" }] }], relations: [{ from: "Payment", to: "Payment", label: "retries" }] },
      { kind: "stateMachine", states: ["new", "paid"], initial: "new", transitions: [{ from: "new", to: "paid", label: "charged" }] },
      { kind: "quote", text: "do it", author: "owner" },
    ];
    // Members of other kinds are dropped, so a model that fills a strict schema's every member does no harm.
    const noisy = evidence.map((item) => ({ ...item, path: item.kind === "code" ? item.path : "ignored", language: item.kind === "sketch" ? item.language : "ignored" }));
    const result = read("plan", { ...commonWire, claims: [{ id: "1", text: "x", evidence: noisy.slice(0, 3) }, { id: "2", text: "y", evidence: noisy.slice(3) }] });
    expect(result.ok, result.ok ? "" : result.errors.join("; ")).toBe(true);
    if (result.ok) expect(result.plan.claims.flatMap((claim) => claim.evidence ?? [])).toEqual(evidence);
  });
});

describe("the tool's check is the planner's reader, with its words", () => {
  const spec = planAnswerSpec("plan", { repositoryPaths: REPOSITORIES });
  const accept = (args: unknown) => spec.check(spec.render(args));

  it("accepts a valid plan and renders it as the agentx-plan block the reader takes", async () => {
    expect(await accept(planWire)).toBeUndefined();
    expect(spec.render(planWire).startsWith(`\`\`\`${PLAN_DOCUMENT_INFO_STRING}\n{`)).toBe(true);
    expect(spec.render(planWire).endsWith("}\n```\n")).toBe(true);
  });

  it("names the problem in the reader's words, with the claim and the field", async () => {
    const problem = await accept({ ...planWire, claims: [{ id: "2.1", text: "A child with no parent" }, ...planWire.claims.slice(3)] });
    expect(problem).toContain("Fix these problems and call the tool again");
    expect(problem).toContain("claim 2.1: it is at the top level but its number says it belongs under claim 2");
    expect(await accept({ ...planWire, title: "" })).toContain("title is empty");
    expect(await accept({ ...planWire, checks: [{ ...planWire.checks[0], cwd: "elsewhere" }] })).toContain("cwd must be one of the task's repositories");
    expect(await accept({ ...planWire, checks: [{ ...planWire.checks[0], proves: ["9"] }] })).toContain("it proves claim 9, which the plan does not have");
  });

  it("refuses a plan that is too long, and says how to shorten it", async () => {
    const big = { ...planWire, why: [{ text: "x".repeat(400), author: "owner" }], claims: Array.from({ length: 50 }, (_, index) => ({ id: String(index + 1), text: "y".repeat(290), evidence: [{ kind: "sketch", language: "ts", code: "z".repeat(900) }] })) };
    const problem = await accept(big);
    expect(Buffer.byteLength(spec.render(big), "utf8")).toBeGreaterThan(WORKFLOW_PLAN_MAX_BYTES);
    expect(problem).toContain("too long");
  });

  it("is a working answer channel: the accepted arguments become the text, a refused one throws the words", async () => {
    const channel = createAnswerChannel(spec);
    const run = (args: unknown) => channel.tool.execute("call", args, undefined, undefined, undefined as never);
    await expect(run({ ...planWire, title: "" })).rejects.toThrow("title is empty");
    expect(channel.take()).toBeUndefined();
    await run(planWire);
    expect(channel.take()).toBe(spec.render(planWire));
  });
});

describe("when the planner gets the tool", () => {
  const base = { workflowMode: "PLAN", planFormat: "structured", workflowE2EPlanVersion: undefined, prompt: "Plan it.", kind: "plan" as const, repositories: [{ path: "repo/payments" }], root: "/nonexistent" };

  it("only for a structured planning run", () => {
    expect(planAnswerSpecFor(base)?.name).toBe("submit_plan");
    expect(planAnswerSpecFor({ ...base, kind: "design" })?.name).toBe("submit_design");
    expect(planAnswerSpecFor({ ...base, kind: "requirements" })?.name).toBe("submit_requirements");
    expect(planAnswerSpecFor({ ...base, planFormat: undefined })).toBeUndefined();
    expect(planAnswerSpecFor({ ...base, workflowMode: "IMPLEMENT" })).toBeUndefined();
    expect(planAnswerSpecFor({ ...base, workflowMode: "PLAN_CRITIQUE" })).toBeUndefined();
  });

  it("not when the prompt asks for an E2E intent, which the wire form cannot carry", () => {
    expect(planAnswerSpecFor({ ...base, prompt: `Plan it.\n\n${PLAN_PROMPT_E2E_MARKER}: { schemaVersion: 1 }` })).toBeUndefined();
    expect(planAnswerSpecFor({ ...base, workflowE2EPlanVersion: 2 })).toBeUndefined();
    expect(planPromptAsksForE2E("Plan it.")).toBe(false);
  });

  it("the marker is still the words of the broker's prompt", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../../packages/broker/src/developer/plan-instructions.ts"), "utf8");
    expect(source).toContain(PLAN_PROMPT_E2E_MARKER);
  });
});

describe("members the first examples do not carry (m2 review)", () => {
  it("round-trips a mock and a dependency setup change, a no-change answer and a design that covers a nested claim", () => {
    const setup = [
      { id: "s1", kind: "mock", service: "Stripe", variable: "STRIPE_BASE_URL", spec: "docs/stripe-openapi.json", reason: "the retry talks to it", citePath: "src/charge.ts", citeLine: 12 },
      { id: "s2", kind: "dependency", service: "Redis", reason: "the retry lock lives there" },
    ];
    const result = read("plan", { ...planWire, setupChanges: setup });
    expect(result.ok, result.ok ? "" : result.errors.join("; ")).toBe(true);
    if (result.ok) {
      expect(result.plan.setupChanges).toEqual([
        { id: "s1", kind: "mock", service: "Stripe", variable: "STRIPE_BASE_URL", spec: "docs/stripe-openapi.json", reason: "the retry talks to it", cite: { path: "src/charge.ts", line: 12 } },
        { id: "s2", kind: "dependency", service: "Redis", reason: "the retry lock lives there" },
      ]);
    }
    const none = read("plan", { ...commonWire, noChangeNeeded: { answer: "It already retries.", sources: [{ repository: "payments", path: "src/charge.ts", line: 40 }] } });
    expect(none.ok, none.ok ? "" : none.errors.join("; ")).toBe(true);
    if (none.ok) expect(none.plan.noChangeNeeded).toEqual({ answer: "It already retries.", sources: [{ repository: "payments", path: "src/charge.ts", line: 40 }] });
    const nested = read("design", { ...designWire, design: { ...designWire.design, covers: [{ requirementId: "1.1.1", how: "in src/charge.ts" }] } });
    expect(nested.ok, nested.ok ? "" : nested.errors.join("; ")).toBe(true);
  });

  it("does not hide a claim whose parent was never given: the reader names it instead of the tree quietly moving it", async () => {
    const orphan = planAnswerSpec("plan", { repositoryPaths: REPOSITORIES });
    const problem = await orphan.check(orphan.render({ ...planWire, claims: [{ id: "1", text: "A" }, { id: "2.1", text: "B, parent 2 missing" }, { id: "2", text: "C comes after its child" }] }));
    expect(problem).toContain("claim 2.1: it is at the top level but its number says it belongs under claim 2");
    // A claim number used twice is the reader's problem too, never a silent merge.
    expect(await orphan.check(orphan.render({ ...planWire, claims: [{ id: "1", text: "A" }, { id: "1", text: "B" }] }))).toContain("claim 1: this number is used more than once");
  });

  it("keeps a check of a document that has no checks member refused, in the reader's words (requirements and design)", async () => {
    const requirements = planAnswerSpec("requirements");
    expect(await requirements.check(requirements.render({ ...commonWire, checks: [] }))).toContain("checks belong only in the coding plan");
    const design = planAnswerSpec("design");
    expect(await design.check(design.render({ ...designWire, setupChanges: [{ id: "s1", kind: "variable", name: "X", reason: "r" }] }))).toContain("setup changes belong only in the coding plan");
  });
});

describe("which planning runs get the tool (m2 review)", () => {
  const base = { workflowMode: "PLAN", planFormat: "structured", workflowE2EPlanVersion: undefined, prompt: "Plan it.", kind: "plan" as const, repositories: [{ path: "repo/payments" }], root: "/nonexistent" };

  it("not Understand, the setup draft, the spec write, the plan check, a coding step or a run with no mode", () => {
    for (const workflowMode of ["UNDERSTAND", "SETUP_DRAFT", "SPEC_WRITE", "PLAN_CRITIQUE", "IMPLEMENT", "REVIEW", undefined]) {
      expect(planAnswerSpecFor({ ...base, workflowMode }), String(workflowMode)).toBeUndefined();
    }
  });

  it("a Quick task's plan (no phase, so a coding plan) gets submit_plan like a Full task's", () => {
    expect(planAnswerSpecFor(base)?.name).toBe("submit_plan");
  });

  it("the E2E marker is in the broker's prompt exactly when the prompt carries an E2E planning context (a real prompt, not a source grep)", () => {
    const withContext = planDocumentInstructions({ kind: "plan", path: "FULL", e2ePlanningContext: { status: "unknown", reason: "prepared-source capture failed" } });
    expect(planPromptAsksForE2E(withContext)).toBe(true);
    expect(planPromptAsksForE2E(planDocumentInstructions({ kind: "plan", path: "FULL" }))).toBe(false);
    // Only a coding plan is asked for an E2E intent, so only it is steered to the block.
    expect(planPromptAsksForE2E(planDocumentInstructions({ kind: "design", path: "FULL", e2ePlanningContext: { status: "unknown", reason: "x" } }))).toBe(false);
    expect(planPromptAsksForE2E(planDocumentInstructions({ kind: "requirements", path: "QUICK" }))).toBe(false);
  });
});

describe("the tool's check also makes the checks the run makes after the plan", () => {
  const root = mkdtempSync(join(tmpdir(), "plan-tool-cite-"));
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });
  const LINES = Array.from({ length: 30 }, (_, index) => (index === 9 ? "    const retries = 3;" : `const line${index + 1} = ${index + 1};`));
  mkdirSync(join(root, "repo/payments/src"), { recursive: true });
  writeFileSync(join(root, "repo/payments/src/charge.ts"), `${LINES.join("\n")}\n`);
  const citations = { root, repositories: [{ path: "repo/payments" }] };
  const spec = planAnswerSpec("plan", { repositoryPaths: REPOSITORIES, citations });
  const citing = (evidence: Record<string, unknown>) => ({ ...commonWire, claims: [{ id: "1", text: "The retry is in src/charge.ts.", evidence: [{ kind: "code", path: "repo/payments/src/charge.ts", startLine: 10, endLine: 12, ...evidence }] }] });
  const check = (args: unknown, which = spec) => which.check(which.render(args));

  it("accepts a citation that matches the file, with an exact anchor or one that differs by indentation and spacing only", async () => {
    expect(await check(citing({ anchor: "    const retries = 3;" }))).toBeUndefined();
    expect(await check(citing({ anchor: "const   retries = 3;" }))).toBeUndefined();
    // A range that is merely off is not a refusal: the anchor says where the line is and `finishPlan` writes the corrected numbers.
    expect(await check(citing({ startLine: 3, endLine: 5, anchor: "const retries = 3;" }))).toBeUndefined();
    expect(await check(citing({}))).toBeUndefined();
  });

  it("refuses an anchor the file does not hold, naming the claim, the file and the file's own nearest line, and says how to copy it", async () => {
    const problem = await check(citing({ anchor: "const retries = 3" }));
    expect(problem).toContain("Your plan cites code that does not match the files in the workspace");
    expect(problem).toContain("evidence 1#1 repo/payments/src/charge.ts: the anchor line is not in the file");
    expect(problem).toContain("Line 10 of the file is \"const retries = 3;\" with 4 spaces before it");
    expect(problem).toContain("copy the first cited line exactly as the file holds it");
  });

  it("refuses a file that is not there and a start past the end of the file", async () => {
    expect(await check(citing({ path: "repo/payments/src/missing.ts" }))).toContain("evidence 1#1 repo/payments/src/missing.ts: the file does not exist in the workspace");
    expect(await check(citing({ startLine: 99, endLine: 100 }))).toContain("the file has 30 lines; cite lines inside it");
  });

  it("does not look at citations when the run gives it no workspace, and the reader's own problems come first", async () => {
    const without = planAnswerSpec("plan", { repositoryPaths: REPOSITORIES });
    expect(await check(citing({ anchor: "nothing like it" }), without)).toBeUndefined();
    expect(await check({ ...citing({ anchor: "nothing like it" }), title: "" })).toContain("title is empty");
  });

  it("holds a coding plan to its three parts when the prompt asks, and a design to its design member", async () => {
    const asking = planAnswerSpec("plan", { repositoryPaths: REPOSITORIES, asksForParts: true });
    expect(await check({ ...commonWire, claims: [{ id: "1", text: "Payments that time out are retried." }] }, asking)).toContain(PLAN_MISSING_TESTS);
    expect(await check({ ...commonWire, claims: [{ id: "1", text: "Payments that time out are retried." }] })).toBeUndefined();
    const design = planAnswerSpec("design", { repositoryPaths: REPOSITORIES, asksForDesign: true });
    const withoutDesign = Object.fromEntries(Object.entries(designWire).filter(([key]) => key !== "design"));
    expect(await check(withoutDesign, design)).toContain(PLAN_MISSING_DESIGN);
    expect(await check(designWire, design)).toBeUndefined();
    expect(await check(withoutDesign, planAnswerSpec("design", { repositoryPaths: REPOSITORIES }))).toBeUndefined();
  });

  it("the factory turns the prompt's own sentences into those rules", async () => {
    const base = { workflowMode: "PLAN", planFormat: "structured", workflowE2EPlanVersion: undefined, kind: "plan" as const, repositories: citations.repositories, root };
    const asking = planAnswerSpecFor({ ...base, prompt: `Plan it.\n\n${PLAN_PARTS_SENTENCE}` })!;
    expect(await check({ ...commonWire, claims: [{ id: "1", text: "Payments that time out are retried." }] }, asking)).toContain(PLAN_MISSING_TESTS);
    expect(await check(citing({ anchor: "nothing like it" }), planAnswerSpecFor({ ...base, prompt: "Plan it." }))).toContain("the anchor line is not in the file");
    const designing = planAnswerSpecFor({ ...base, kind: "design", prompt: `Plan it.\n\n${PLAN_DESIGN_SENTENCE}` })!;
    const withoutDesign = Object.fromEntries(Object.entries(designWire).filter(([key]) => key !== "design"));
    expect(await check(withoutDesign, designing)).toContain(PLAN_MISSING_DESIGN);
  });
});

describe("a reopened planning step is told what tools it has", () => {
  const reopened = { planning: true, reopened: true };
  it("with an answer tool: only that tool is available, and the earlier ones are not", () => {
    const note = absentAnswerToolNote({ ...reopened, hasAnswerTool: true, answerToolName: "submit_plan" });
    expect(note).toBe(`\n\n${answerToolReopenedNote("submit_plan")}`);
    expect(note).toContain("Only the submit_plan tool delivers your answer in this step");
    expect(note).toContain("submit_understanding");
    expect(note).not.toContain("plain text");
  });
  it("without one: write plain text, as before", () => {
    expect(absentAnswerToolNote({ ...reopened, hasAnswerTool: false })).toBe(`\n\n${ANSWER_TOOL_ABSENT_NOTE}`);
  });
  it("not for a step that starts its conversation, or one that is not planning", () => {
    expect(absentAnswerToolNote({ planning: true, reopened: false, hasAnswerTool: true, answerToolName: "submit_plan" })).toBe("");
    expect(absentAnswerToolNote({ planning: false, reopened: true, hasAnswerTool: true, answerToolName: "submit_plan" })).toBe("");
    expect(absentAnswerToolNote({ ...reopened, hasAnswerTool: true })).toBe("");
  });
});
