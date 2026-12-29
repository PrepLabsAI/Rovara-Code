// THE PLAN'S WIRE FORM (C-PLANTOOL). The planner delivers its document by calling an answer tool, so the JSON is produced by the provider's tool-call encoder and checked by Pi, instead of being typed into a fenced
// block in free text (where a quote, a backslash or a line break inside a check or a sketch could break it). The tool's arguments are this wire form; `planFromWire` turns them back into the document a planner
// would have written, and the existing reader (`parsePlanDocument`) reads that. Nothing stored changes.
//
// The wire form is made to fit a provider's strict mode (Pi's `makeStrictJsonSchema`): objects with a fixed list of members, no union of objects, no `$ref`, no record, no schema-valued `additionalProperties`, and none
// of the keywords Claude's strict mode rejects (`minimum`, `maximum`, `maxItems`, `minItems` above 1, `format`). Every limit (a length, a count, a pattern) is the reader's, so a refused answer carries the reader's words.
// Where the document has a union or a record the wire form is flat:
//   - claims are one list in document order, and a claim's number says where it belongs (`1.1` is under `1`), instead of nested `children`;
//   - evidence is one object whose `kind` says which of its members are used, instead of a union of six shapes;
//   - a check is one object whose `kind` says whether it is a command or a file check;
//   - a setup change is one object whose `kind` says which of its members are used.
// An optional member that a strict provider sends as null is the same as one left out.
//
// Not in the wire form: `e2e` and `scenarioProves` (an E2E intent holds tagged unions of steps and assertions that no strict schema can carry). A planning step whose prompt asks for an E2E intent has no answer tool and
// answers in the fenced block as before (`planPromptAsksForE2E`). No I/O.
import { z } from "zod";
import { PLAN_DOCUMENT_INFO_STRING, PLAN_DOCUMENT_OPENING_FENCE, type PlanDocumentKind } from "./workflow-plan-document.js";
import { REQUIREMENT_KINDS } from "./requirement-kind.js";

/** The words of the planner's prompt that ask for an E2E intent (`planDocumentInstructions`); a prompt that has them is answered in the fenced block. Pinned by a test against the broker's prompt. */
export const PLAN_PROMPT_E2E_MARKER = "E2EFeaturePlanIntent has exactly these members";

/** Whether a planner's prompt asks for an E2E intent, which the wire form cannot carry. */
export const planPromptAsksForE2E = (prompt: string): boolean => prompt.includes(PLAN_PROMPT_E2E_MARKER);

/** The name of the answer tool for a kind of document. */
export const planAnswerToolName = (kind: PlanDocumentKind): string => (kind === "plan" ? "submit_plan" : kind === "design" ? "submit_design" : "submit_requirements");

const lineNumber = z.number().describe("a line number, starting at 1");
const words = (description: string) => z.string().describe(description);

const WireEvidenceSchema = z.object({
  kind: z.enum(["code", "sketch", "flow", "schema", "stateMachine", "quote"]).describe("which kind of evidence this is; set only the members of that kind and leave the others out"),
  path: z.string().optional().describe("code: the file, relative to the workspace"),
  startLine: lineNumber.optional().describe("code: the first cited line"),
  endLine: lineNumber.optional().describe("code: the last cited line"),
  anchor: z.string().optional().describe("code: the exact text of the first cited line, on one line"),
  note: z.string().optional().describe("code, sketch: one short note"),
  language: z.string().optional().describe("sketch: the language, in lower case"),
  code: z.string().optional().describe("sketch: the code, written as it is"),
  participants: z.array(z.string()).optional().describe("flow: who takes part"),
  steps: z.array(z.object({ from: z.string(), to: z.string(), label: z.string() }).strict()).optional().describe("flow: who sends what to whom"),
  entities: z.array(z.object({
    name: z.string(),
    fields: z.array(z.object({ name: z.string(), type: z.string(), note: z.string().optional() }).strict()),
  }).strict()).optional().describe("schema: the data entities and their fields"),
  relations: z.array(z.object({ from: z.string(), to: z.string(), label: z.string() }).strict()).optional().describe("schema: how the entities relate"),
  states: z.array(z.string()).optional().describe("stateMachine: the states"),
  initial: z.string().optional().describe("stateMachine: the first state"),
  transitions: z.array(z.object({ from: z.string(), to: z.string(), label: z.string() }).strict()).optional().describe("stateMachine: the moves between states"),
  text: z.string().optional().describe("quote: the quoted words"),
  author: z.string().optional().describe("quote: who said it"),
}).strict();
type WireEvidence = z.infer<typeof WireEvidenceSchema>;

const WireClaimSchema = z.object({
  id: words("the claim's number: 1, 2 ... at the top level; 1.1, 1.2 under claim 1; 1.1.1 under claim 1.1"),
  text: z.string(),
  kind: z.enum(REQUIREMENT_KINDS).optional().describe("coding plan: behaviour (new or changed behaviour, its test fails today), keep (behaviour that stays the same, its test passes today and after), detail (how the code is written), file-text (the text of a file), run-inclusion (the new tests are part of the project's own test run), placement (where the request asks code or tests to go, by exact path)"),
  kindReason: z.string().optional().describe("with kind: one short line saying why"),
  evidence: z.array(WireEvidenceSchema).optional(),
}).strict();
type WireClaim = z.infer<typeof WireClaimSchema>;

const WireDecisionSchema = z.object({
  id: words("d1, d2 and so on"),
  claimId: z.string(),
  question: z.string(),
  options: z.array(z.object({ id: words("lower case letters, digits and hyphens"), label: z.string(), consequence: z.string() }).strict()),
  recommended: words("the id of the recommended option"),
}).strict();

const WireCheckSchema = z.object({
  label: z.string(),
  cwd: words("one of the task's repository folders, or a folder inside one"),
  kind: z.enum(["command", "file-contains", "file-not-contains", "file-ends-with"]).describe("command: a program with arguments; file-contains and file-not-contains: look for exact text in a file; file-ends-with: the file's last line is exactly the text"),
  executable: z.string().optional().describe("command: a plain program name, or ./ and a path"),
  args: z.array(z.string()).optional().describe("command: its arguments, one per item"),
  timeoutSeconds: z.number().optional(),
  path: z.string().optional().describe("file check: the file, relative to cwd"),
  text: z.string().optional().describe("file check: the exact text to look for"),
  proves: z.array(z.string()).describe("the numbers of the claims this check proves (nc1, nc2 ... for Not changing entries)"),
  expectOnBase: z.enum(["pass", "fail"]).optional().describe("what you expect of this check on the code as it is today"),
}).strict();
type WireCheck = z.infer<typeof WireCheckSchema>;

const WireSetupChangeSchema = z.object({
  id: words("s1, s2 and so on"),
  kind: z.enum(["mock", "command", "variable", "dependency"]).describe("set only the members of that kind and leave the others out"),
  reason: z.string(),
  citePath: z.string().optional().describe("the file that made you propose it"),
  citeLine: lineNumber.optional(),
  service: z.string().optional().describe("mock, dependency"),
  variable: z.string().optional().describe("mock: the base-URL variable the code reads, in capitals"),
  spec: z.string().optional().describe("mock: the workspace path of the OpenAPI file"),
  area: z.enum(["setup", "test"]).optional().describe("command"),
  repo: z.string().optional().describe("command: the repository name"),
  line: z.string().optional().describe("command: one command with no shell operators"),
  name: z.string().optional().describe("variable: its name, in capitals"),
}).strict();
type WireSetupChange = z.infer<typeof WireSetupChangeSchema>;

const WireDesignSchema = z.object({
  approach: z.string(),
  changes: z.array(z.object({ area: z.string(), change: z.string(), why: z.string() }).strict()),
  interfaces: z.array(z.object({ what: z.string(), change: z.string() }).strict()).optional(),
  alternatives: z.array(z.object({ option: z.string(), whyNot: z.string() }).strict()).optional(),
  risks: z.array(z.object({ risk: z.string(), mitigation: z.string() }).strict()).optional(),
  covers: z.array(z.object({ requirementId: z.string(), how: z.string() }).strict()),
}).strict();

const WireNoChangeSchema = z.object({
  answer: z.string(),
  sources: z.array(z.object({ repository: z.string(), path: z.string(), line: lineNumber.optional() }).strict()),
}).strict();

const WireWorkBreakdownSchema = z.object({
  taskId: z.string(),
  version: z.number(),
  items: z.array(z.object({ id: z.string(), title: z.string(), description: z.string(), repository: z.string(), dependsOn: z.array(z.string()) }).strict()),
}).strict();

/** One expectation of a page check, flat: the reader's locator is a union (`{ role, name }` or `{ text }`), which no strict schema carries, so the role and name, or the text, sit beside `kind`. */
const WirePageExpectSchema = z.object({
  kind: z.enum(["visible", "hidden", "text"]).describe("visible: an element is shown; hidden: no such element is shown; text: a shown element's text is exactly `equals`"),
  role: z.string().optional().describe("the element's ARIA role (button, heading, link...), with `name`; leave out when you use `text`"),
  name: z.string().optional().describe("with `role`: the element's accessible name, as the page shows it"),
  text: z.string().optional().describe("instead of role and name: text any element shows"),
  equals: z.string().optional().describe("kind text only: the exact text expected"),
}).strict();

// ---- measure checks (BV3; the document's `pageMeasures`, `page-measures.ts`). The document holds unions (an expectation by kind, a test by op, a locator as role and name or text); the wire form is flat: one expectation object
// whose `kind` and `op` say which members are used, a locator object whose members are all optional. `pageMeasureOf` builds the document's shape back, and the reader refuses a wrong combination in its own words.

const WireMeasureLocatorSchema = z.object({
  role: z.string().optional().describe("the element's ARIA role (button, heading, link, status...), with `name`; leave out when you use `text`"),
  name: z.string().optional().describe("with `role`: the element's accessible name"),
  text: z.string().optional().describe("instead of role and name: text the element shows"),
  exact: z.boolean().optional().describe("true: the whole text or name must match, letter case included"),
  caseSensitive: z.boolean().optional().describe("true: a part of the text, but letter case must match (SHIPPED is not shipped)"),
  container: z.boolean().optional().describe("only when the prompt offers it, with role heading: true measures the section that ONE heading heads (an unnamed panel under its heading), not the heading"),
}).strict();

const WireMeasureStepSchema = z.object({
  do: z.enum(["click", "hover", "focus", "fill", "press"]).describe("the action, before the reads, on the old and the new code alike"),
  target: WireMeasureLocatorSchema.optional().describe("the element acted on (for press: optional, the element focused first)"),
  value: z.string().optional().describe("fill only: the plain text typed"),
  key: z.enum(["Tab", "Shift+Tab", "Enter", "Escape", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]).optional().describe("press only: the key"),
  times: z.number().optional().describe("press only: how many times, 1 to 10"),
}).strict();

const WireMeasureExpectSchema = z.object({
  kind: z.enum(["visible", "hidden", "text", "style", "layout", "fits", "state", "accessible", "focusTrap"]).describe("what is measured; set only the members that kind (and its op) uses"),
  by: WireMeasureLocatorSchema.optional().describe("the element measured (every kind but fits and urlIs; for focusTrap, the dialog)"),
  op: z.string().optional().describe("style: colourIs, colourDiffersFrom, equalsKeyword, atLeast, atMost; layout: rightOf, leftOf, above, below, inside, noOverlap, alignedWith, inViewportHalf, widthAtMost, widthAtLeast, heightAtMost, heightAtLeast, notCovered, and only when the prompt offers them gapAtLeast, gapAtMost; state: focused, focusWithin, expanded, checked, disabled, pressed, selected, urlIs; accessible: hasName, hasRole, contrastAtLeast, targetAtLeast, axeRulePasses"),
  other: WireMeasureLocatorSchema.optional().describe("the second element: style colourDiffersFrom (from), layout relations, alignedWith and gaps (of), accessible axeRulePasses (within), focusTrap (the opener)"),
  equals: z.string().optional().describe("text: the exact text expected"),
  property: z.string().optional().describe("style: the CSS property, such as color, background-color, font-weight, font-size, text-transform"),
  colourHex: z.string().optional().describe("style colourIs: an exact #rrggbb from the request or a design token (preferred)"),
  colourFamily: z.string().optional().describe("style colourIs: instead of colourHex, a plain colour word such as green or red"),
  keyword: z.string().optional().describe("style equalsKeyword: the keyword, such as uppercase, underline or italic"),
  value: z.number().optional().describe("style atLeast or atMost: the number (px for sizes)"),
  px: z.number().optional().describe("layout sizes and gaps, accessible targetAtLeast: pixels"),
  side: z.enum(["rightOf", "leftOf", "above", "below"]).optional().describe("layout gapAtLeast or gapAtMost: where `by` sits from `other`; the gap is the space between their facing edges"),
  edge: z.enum(["left", "right", "top", "bottom", "centreX", "centreY"]).optional().describe("layout alignedWith: the edge"),
  half: z.enum(["left", "right"]).optional().describe("layout inViewportHalf: the half of the screen"),
  flag: z.boolean().optional().describe("state (not urlIs): the state's expected value"),
  path: z.string().optional().describe("state urlIs: the path the page ends on"),
  accessibleName: z.string().optional().describe("accessible hasName: the expected accessible name"),
  accessibleRole: z.string().optional().describe("accessible hasRole: the expected ARIA role"),
  ratio: z.number().optional().describe("accessible contrastAtLeast: the WCAG ratio, such as 4.5"),
  rule: z.string().optional().describe("accessible axeRulePasses: the rule id, such as button-name or color-contrast"),
  inside: z.array(WireMeasureLocatorSchema).optional().describe("fits: elements that must be fully in view"),
  tabs: z.number().optional().describe("focusTrap: how many Tab presses, 2 to 20"),
}).strict();

const WirePageMeasureSchema = z.object({
  id: z.string().describe("pm1, pm2 and so on"),
  proves: z.array(z.string()).describe("the IDs of the requirements this check proves"),
  route: z.string().describe("the page's path on the app's own address, such as /orders"),
  viewport: z.string().optional().describe("phone, tablet or desktop (the default); leave out for desktop"),
  viewportWidth: z.number().optional().describe("instead of viewport: a width in px that the requirement itself names"),
  steps: z.array(WireMeasureStepSchema).optional().describe("typed actions before the reads (up to 8)"),
  expect: z.array(WireMeasureExpectSchema),
}).strict();

/** BVW2: a signed-in measure check on the wire: a measure check read as one test role (`sm1`...), the same flat members. */
const WireSignedInMeasureSchema = WirePageMeasureSchema.extend({
  id: z.string().describe("sm1, sm2 and so on"),
  role: z.string().describe("admin or member: the test role the page is read as, after the sign-in"),
}).strict();

/** One pass rule of an AI behaviour check, flat: `text` goes with contains, not_contains, regex and rubric; `max` with max_chars; json_valid has neither. */
const WirePromptRuleSchema = z.object({
  kind: z.enum(["rubric", "contains", "not_contains", "regex", "json_valid", "max_chars"]).describe("rubric: a sentence a judge reads; the others are exact rules checked in code"),
  text: z.string().optional().describe("the sentence, the text or the pattern"),
  max: z.number().optional().describe("kind max_chars only: the most characters an answer may have"),
}).strict();

const WirePromptCheckSchema = z.object({
  id: z.string().describe("ai1, ai2 and so on (at most ai8)"),
  proves: z.array(z.string()).describe("the IDs of the requirements this input speaks to; may be empty for a guard"),
  role: z.enum(["proves", "guards"]).describe("proves: the new behaviour a requirement asks for (it must fail on the old prompt). guards: behaviour that must not break"),
  input: z.string().describe("one input the app's AI feature receives, as a customer would type it"),
  source: z.enum(["drafted", "project_eval", "golden_file"]).describe("drafted by you, or taken from the project's own eval cases or golden files"),
  sourceRef: z.string().optional().describe("the repository path of the case when it is not drafted"),
  rules: z.array(WirePromptRuleSchema),
}).strict();

const WirePromptRunnerSchema = z.object({
  command: z.array(z.string()).describe("the argv of the runner command (no shell), for example [\"python\", \"rovara/prompt_runner.py\"]"),
  cwd: z.string().optional().describe("a folder of the repository to run in; leave out for the root"),
  file: z.string().optional().describe("the runner's own file when this task adds it"),
}).strict();

const WirePageCheckSchema = z.object({
  id: z.string().describe("pc1, pc2 and so on"),
  proves: z.array(z.string()).describe("the IDs of the requirements this check proves"),
  route: z.string().describe("the page's path on the app's own address, such as /orders"),
  expect: z.array(WirePageExpectSchema),
}).strict();

const WireSignedInCheckSchema = z.object({
  id: z.string().describe("sc1, sc2 and so on"),
  proves: z.array(z.string()).describe("the IDs of the requirements this check proves"),
  role: z.enum(["admin", "member"]).describe("the test account that looks at the page: admin or member (not an ARIA role)"),
  route: z.string().describe("the page's path on the app's own address, such as /orders"),
  expect: z.array(WirePageExpectSchema).describe("one to four positive (visible or text) expectations and exactly one hidden expectation for this role"),
}).strict();

const WireSignUpCommandSchema = z.object({
  executable: z.string().describe("a plain program name, or ./ and a path inside the repository; it runs directly with no shell"),
  args: z.array(z.string()).describe("its arguments, one per item; one holds {{email}}, and {{password}} and {{role}} may be used (Rovara fills them per run; never write a real email, password or secret)"),
}).strict();

const WireSignUpRoleSchema = z.object({
  role: z.enum(["admin", "member"]).describe("the test account this setup makes"),
  how: z.enum(["form", "command"]).describe("form: the app's own sign-up page; command: a short command of the app's own (a seed script) that makes the account itself. Set only the members of that way and leave the others out"),
  path: z.string().optional().describe("form: the sign-up page's path on the app's own address, such as /signup"),
  fields: z.array(z.object({ label: z.string(), value: z.string() }).strict()).optional().describe("form: the extra fields the sign-up asks for besides email and password, by the label a person reads, with a plain value (a name, a company); never a password or a secret"),
  confirmByEmail: z.boolean().optional().describe("form: true when the app mails a confirmation link that the new account must follow before it can sign in"),
  setRole: WireSignUpCommandSchema.optional().describe("form: a command that gives the new account this role (a fresh sign-up has the app's default role)"),
  command: WireSignUpCommandSchema.optional().describe("command: the command that makes the account with its role"),
}).strict();

const WireSignUpSetupSchema = z.object({
  roles: z.array(WireSignUpRoleSchema).describe("one setup for each role the signed-in checks use"),
  mail: z.object({
    hostEnv: z.string().optional().describe("the name of the setting the app reads for its mail server's host, such as SMTP_HOST"),
    portEnv: z.string().optional().describe("the name of the setting for its port, such as SMTP_PORT"),
    urlEnv: z.string().optional().describe("instead of host and port: the name of the one setting that holds the mail server's URL, such as SMTP_URL"),
  }).strict().optional().describe("only when a form sign-up has confirmByEmail"),
}).strict();

const whyEntry = z.object({ text: z.string(), author: z.string() }).strict();

/** The members every kind of document has. */
const commonShape = {
  title: z.string(),
  why: z.array(whyEntry).describe("why this is being done, with who said so"),
  claims: z.array(WireClaimSchema).describe("every claim, in document order, as one flat list: a claim's number says where it belongs"),
  notChanging: z.array(z.string()).describe("what stays as it is; [\"None\"] when nothing is listed"),
  risks: z.array(z.string()).describe("what could go wrong; [\"None\"] when nothing is listed"),
  decisions: z.array(WireDecisionSchema).describe("real choices for the owner; an empty list when there are none"),
};

/** The coding plan's own members. */
const planShape = {
  filesChanged: z.array(z.string()).optional(),
  notInPlan: z.array(z.string()).optional(),
  expectedTestChanges: z.array(z.object({ test: z.string(), change: z.enum(["update", "remove", "skip"]), reason: z.string() }).strict()).optional(),
  setupChanges: z.array(WireSetupChangeSchema).optional(),
  workBreakdown: WireWorkBreakdownSchema.optional(),
  noChangeNeeded: WireNoChangeSchema.optional(),
  checks: z.array(WireCheckSchema).optional().describe("the checks that prove the claims; leave out when none applies, and then give noChecksReason"),
  noChecksReason: z.string().optional().describe("one sentence saying why no check applies"),
  proofInWords: z.array(z.object({ claimId: z.string(), words: z.string() }).strict()).optional().describe("for each top-level claim a check proves: one plain sentence, at most 90 characters, saying what the proof does"),
  provesTests: z.array(z.object({ claimId: z.string(), tests: z.array(z.string()) }).strict()).optional().describe("for each claim a test check proves: the test (or tests) that prove THIS claim, each as a test file, a test name, or file::name, the name exactly as the test runner reports it (for example tests/auth.test.ts::rejects a wrong password), so a test of another claim is never read as its proof"),
  noCheck: z.array(z.object({ claimId: z.string(), kind: z.enum(["appearance", "other", "hosted_auth"]), reason: z.string() }).strict()).optional().describe("for each top-level claim no check can prove: why (appearance when it is about how something looks)"),
  signedInChecks: z.array(WireSignedInCheckSchema).optional().describe("only when the prompt asks for signed-in checks: what a page shows to an admin and to a member, tied to the requirements it proves"),
  signUpSetup: WireSignUpSetupSchema.optional().describe("only when the prompt asks for the sign-up setup of the signed-in checks: how each test account is made"),
  pageChecks: z.array(WirePageCheckSchema).optional().describe("only when the prompt asks for page checks: what a page of the running app must show, tied to the requirements it proves"),
  pageMeasures: z.array(WirePageMeasureSchema).optional().describe("only when the prompt asks for measure checks: what a page of the running app must measure (a style, a position, a fit at a screen size, a state), tied to the requirements it proves"),
  signedInMeasures: z.array(WireSignedInMeasureSchema).optional().describe("only when the prompt asks for signed-in measure checks: what a page measures for an admin and for a member after the sign-in, tied to the requirements it proves"),
  promptChecks: z.array(WirePromptCheckSchema).optional().describe("only when the prompt asks for AI behaviour checks: inputs for the app's AI feature and the rules an answer must pass, run on the old and the new prompt"),
  promptRunner: WirePromptRunnerSchema.optional().describe("with promptChecks: the one command that makes the app answer one input"),
};

const RequirementsWireSchema = z.object(commonShape).strict();
const DesignWireSchema = z.object({ ...commonShape, design: WireDesignSchema.optional() }).strict();
const PlanWireSchema = z.object({ ...commonShape, ...planShape }).strict();

/** The wire schema of a kind of document: the answer tool's parameters. */
export function planWireSchema(kind: PlanDocumentKind): z.ZodType {
  return kind === "plan" ? PlanWireSchema : kind === "design" ? DesignWireSchema : RequirementsWireSchema;
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** The object without a member whose value is null or undefined (a strict provider says "left out" with a null). */
function present(entry: Json): Json {
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null && value !== undefined));
}

/** The optional lists a strict provider may fill with an empty list to say "none": an empty one is the same as one left out (the reader wants at least one entry in each). */
const OPTIONAL_LISTS: readonly string[] = ["filesChanged", "notInPlan", "expectedTestChanges", "setupChanges", "interfaces", "alternatives", "risks", "proofInWords", "provesTests", "noCheck", "pageChecks", "pageMeasures", "signedInMeasures", "signedInChecks", "promptChecks"];
/** The plan's own `risks` is required (it may hold "None"); only the design's `risks` is optional. */
const isOptionalList = (key: string, inside: string | undefined): boolean => OPTIONAL_LISTS.includes(key) && (key !== "risks" || inside === "design");

/** Every null-valued member of every object removed, down the whole value (a null inside a list stays); an optional list that is empty is removed too. `inside` is the member the value is under. */
function withoutNulls(value: unknown, inside?: string): unknown {
  if (Array.isArray(value)) return value.map((entry) => withoutNulls(entry, inside));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, entry]) => entry !== null && entry !== undefined && !(Array.isArray(entry) && entry.length === 0 && isOptionalList(key, inside)))
    .map(([key, entry]) => [key, withoutNulls(entry, key)]));
}

/** The members of an evidence object that belong to its kind. */
const EVIDENCE_MEMBERS: Readonly<Record<WireEvidence["kind"], readonly (keyof WireEvidence)[]>> = {
  code: ["path", "startLine", "endLine", "anchor", "note"],
  sketch: ["language", "code", "note"],
  flow: ["participants", "steps"],
  schema: ["entities", "relations"],
  stateMachine: ["states", "initial", "transitions"],
  quote: ["text", "author"],
};

function evidenceOf(evidence: WireEvidence): Json {
  const members = EVIDENCE_MEMBERS[evidence.kind] ?? [];
  return present({ kind: evidence.kind, ...Object.fromEntries(members.map((member) => [member, evidence[member]])) });
}

/** The claims as the nested tree the reader reads: a claim whose number has a parent that came before it goes under that parent; any other claim stays at the top, where the reader says what is wrong with its number. */
function claimTree(claims: readonly WireClaim[]): Json[] {
  const top: Json[] = [];
  const seen = new Map<string, Json>();
  for (const claim of claims) {
    const node: Json = present({
      id: claim.id, text: claim.text, kind: claim.kind, kindReason: claim.kindReason,
      ...(claim.evidence === undefined || claim.evidence === null || claim.evidence.length === 0 ? {} : { evidence: claim.evidence.map(evidenceOf) }),
    });
    const parent = seen.get(claim.id.split(".").slice(0, -1).join("."));
    if (parent === undefined) top.push(node);
    else if (Array.isArray(parent["children"])) (parent["children"] as Json[]).push(node);
    else parent["children"] = [node];
    if (!seen.has(claim.id)) seen.set(claim.id, node);
  }
  return top;
}

function checkOf(check: WireCheck): Json {
  const common = { label: check.label, cwd: check.cwd, timeoutSeconds: check.timeoutSeconds, proves: check.proves, expectOnBase: check.expectOnBase };
  return check.kind === "command"
    ? present({ label: common.label, cwd: common.cwd, executable: check.executable, args: check.args ?? [], timeoutSeconds: common.timeoutSeconds, proves: common.proves, expectOnBase: common.expectOnBase })
    : present({ label: common.label, kind: check.kind, cwd: common.cwd, path: check.path, text: check.text, timeoutSeconds: common.timeoutSeconds, proves: common.proves, expectOnBase: common.expectOnBase });
}

/** An AI behaviour check as the document holds it: each rule's unused members are dropped (`text` or `max` only where its kind takes one). */
function promptCheckOf(check: Json): Json {
  const rules = Array.isArray(check["rules"]) ? (check["rules"] as unknown[]).filter(isRecord).map((rule) => present({ kind: rule["kind"], text: rule["text"], max: rule["max"] })) : check["rules"];
  return present({ ...check, rules });
}

/** The AI behaviour members of the document (`promptChecks`, `promptRunner`) from the answer tool's arguments. */
function promptMembersOf(wire: Json): Json {
  const checks = wire["promptChecks"];
  const runner = wire["promptRunner"];
  return { promptChecks: Array.isArray(checks) ? (checks as unknown[]).filter(isRecord).map(promptCheckOf) : checks, promptRunner: isRecord(runner) ? present(runner) : runner };
}

function setupChangeOf(item: WireSetupChange): Json {
  const cite = item.citePath === undefined || item.citePath === null ? {} : { cite: present({ path: item.citePath, line: item.citeLine }) };
  const base = { id: item.id, kind: item.kind };
  switch (item.kind) {
    case "mock": return present({ ...base, service: item.service, variable: item.variable, spec: item.spec, reason: item.reason, ...cite });
    case "command": return present({ ...base, area: item.area, repo: item.repo, line: item.line, reason: item.reason, ...cite });
    case "variable": return present({ ...base, name: item.name, reason: item.reason, ...cite });
    default: return present({ ...base, service: item.service, reason: item.reason, ...cite });
  }
}

/** A page check (or a signed-in check, which also has a test account `role`) as the document holds it: each expectation's flat locator (`role` and `name`, or `text`) becomes the reader's `by`. */
function pageCheckOf(check: Json): Json {
  const expect = Array.isArray(check["expect"]) ? (check["expect"] as unknown[]).filter(isRecord).map((item) => {
    // Every locator member the planner gave is kept: a role with a text (or a name with no role) is a locator the reader refuses, in its own words, never one of them dropped without a word.
    const by = present({ role: item["role"], name: item["name"], text: item["text"] });
    return present({ kind: item["kind"], by, equals: item["equals"] });
  }) : check["expect"];
  return { ...check, expect };
}

/** A measure locator as the document holds it: a switch the planner set false is a switch left out (the document has only `true`); LOC: `container: true` wraps it as `{ containerOf }`. */
function measureLocatorOf(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const anchor = present({ role: raw["role"], name: raw["name"], text: raw["text"], exact: raw["exact"] === false ? undefined : raw["exact"], caseSensitive: raw["caseSensitive"] === false ? undefined : raw["caseSensitive"] });
  // LOC: `container: true` is the section around the element the other members name (`{ containerOf }`); any other value of it is kept for the reader to refuse in its own words, never dropped without a word.
  return raw["container"] === undefined || raw["container"] === false ? anchor : raw["container"] === true ? { containerOf: anchor } : { ...anchor, container: raw["container"] };
}

function measureStepOf(step: Json): Json {
  return present({ do: step["do"], target: measureLocatorOf(step["target"]), value: step["value"], key: step["key"], times: step["times"] });
}

const SIZE_OPS: readonly unknown[] = ["widthAtMost", "widthAtLeast", "heightAtMost", "heightAtLeast"];
const GAP_OPS: readonly unknown[] = ["gapAtLeast", "gapAtMost"];
const only = (wanted: boolean, value: unknown): unknown => (wanted ? value : undefined);

function styleTestOf(op: unknown, item: Json): Json {
  const colour = item["colourHex"] !== undefined ? { hex: item["colourHex"] } : item["colourFamily"] !== undefined ? { family: item["colourFamily"] } : undefined;
  return present({ op, colour: only(op === "colourIs", colour), from: only(op === "colourDiffersFrom", measureLocatorOf(item["other"])), keyword: only(op === "equalsKeyword", item["keyword"]), value: only(op === "atLeast" || op === "atMost", item["value"]) });
}

function layoutTestOf(op: unknown, item: Json): Json {
  const sized = SIZE_OPS.includes(op);
  const gap = GAP_OPS.includes(op);
  const related = op !== "inViewportHalf" && op !== "notCovered" && !sized;
  return present({ op, of: only(related, measureLocatorOf(item["other"])), edge: only(op === "alignedWith", item["edge"]), half: only(op === "inViewportHalf", item["half"]), side: only(gap, item["side"]), px: only(sized || gap, item["px"]) });
}

function stateTestOf(op: unknown, item: Json): Json {
  return op === "urlIs" ? present({ op, path: item["path"] }) : present({ op, by: measureLocatorOf(item["by"]), value: item["flag"] });
}

function accessibleTestOf(op: unknown, item: Json): Json {
  const axe = op === "axeRulePasses";
  return present({
    op, by: only(!axe, measureLocatorOf(item["by"])), name: only(op === "hasName", item["accessibleName"]), role: only(op === "hasRole", item["accessibleRole"]),
    ratio: only(op === "contrastAtLeast", item["ratio"]), px: only(op === "targetAtLeast", item["px"]), rule: only(axe, item["rule"]), within: only(axe, measureLocatorOf(item["other"])),
  });
}

/** The members of a measure test the document's op takes (`page-measures.ts`); the reader names a missing one. */
const MEASURE_TEST_OF: Readonly<Record<string, (op: unknown, item: Json) => Json>> = { style: styleTestOf, layout: layoutTestOf, state: stateTestOf, accessible: accessibleTestOf };
const measureTestOf = (kind: "style" | "layout" | "state" | "accessible", item: Json): Json => MEASURE_TEST_OF[kind]!(item["op"], item);

/** One measure expectation as the document holds it, from the flat wire object. */
function measureExpectOf(item: Json): Json {
  const kind = item["kind"];
  const by = measureLocatorOf(item["by"]);
  switch (kind) {
    case "visible": case "hidden": return present({ kind, by });
    case "text": return present({ kind, by, equals: item["equals"] });
    case "style": return present({ kind, by, property: item["property"], test: measureTestOf(kind, item) });
    case "layout": return present({ kind, by, test: measureTestOf(kind, item) });
    case "fits": return present({ kind, inside: Array.isArray(item["inside"]) && item["inside"].length > 0 ? (item["inside"] as unknown[]).map(measureLocatorOf) : undefined });
    case "state": case "accessible": return present({ kind, test: measureTestOf(kind, item) });
    case "focusTrap": return present({ kind, dialog: by, opener: measureLocatorOf(item["other"]), tabs: item["tabs"] });
    default: return present({ ...item });
  }
}

/** A list of objects, each mapped; any other value is passed on as it is, for the reader to name. */
const listMapped = (value: unknown, map: (item: Json) => Json): unknown => (Array.isArray(value) ? (value as unknown[]).filter(isRecord).map(map) : value);

/** A measure check as the document holds it: the screen size as a preset or a width, an empty step list left out, each expectation built back from its flat form. */
function pageMeasureOf(check: Json): Json {
  const viewport = check["viewportWidth"] !== undefined ? { width: check["viewportWidth"] } : check["viewport"] !== undefined ? { preset: check["viewport"] } : undefined;
  const steps = Array.isArray(check["steps"]) && check["steps"].length > 0 ? (check["steps"] as unknown[]).filter(isRecord).map(measureStepOf) : undefined;
  const expect = Array.isArray(check["expect"]) ? (check["expect"] as unknown[]).filter(isRecord).map(measureExpectOf) : check["expect"];
  return present({ id: check["id"], proves: check["proves"], route: check["route"], viewport, steps, expect });
}

/** The sign-up setup as the document holds it. A form sign-up that does not say whether it confirms by email does not (a form that then needs a mail ends "couldn't check", never a pass). */
function signUpSetupOf(raw: unknown): unknown {
  if (!isRecord(raw) || !Array.isArray(raw["roles"])) return raw;
  return { ...raw, roles: (raw["roles"] as unknown[]).map((role) => (isRecord(role) && role["how"] === "form" && role["confirmByEmail"] === undefined ? { ...role, confirmByEmail: false } : role)) };
}

/**
 * The document a planner would have written, from the answer tool's arguments (already checked against `planWireSchema`; a value of the wrong shape is passed on as it is, for the reader to name). A member the
 * wire form leaves out is left out here. The result is JSON for `parsePlanDocument`, not a stored plan.
 */
export function planFromWire(args: unknown): Json {
  const wire = withoutNulls(args);
  if (!isRecord(wire)) return {};
  const document: Json = { schemaVersion: 1 };
  const set = (member: string, value: unknown): void => { if (value !== undefined) document[member] = value; };
  set("title", wire["title"]);
  set("why", wire["why"]);
  set("claims", Array.isArray(wire["claims"]) ? claimTree((wire["claims"] as unknown[]).filter(isRecord) as unknown as WireClaim[]) : wire["claims"]);
  set("notChanging", wire["notChanging"]);
  set("filesChanged", wire["filesChanged"]);
  set("risks", wire["risks"]);
  set("decisions", wire["decisions"]);
  set("notInPlan", wire["notInPlan"]);
  set("expectedTestChanges", wire["expectedTestChanges"]);
  // The answer tool lists these by claim; the document keys them by claim ID (a repeated claim keeps its first entry).
  const byClaim = (value: unknown, entry: (item: Json) => unknown): Json | undefined => {
    if (!Array.isArray(value)) return undefined;
    const keyed = new Map<string, unknown>();
    for (const item of value.filter(isRecord)) if (typeof item["claimId"] === "string" && !keyed.has(item["claimId"])) keyed.set(item["claimId"], entry(item));
    return keyed.size === 0 ? undefined : Object.fromEntries(keyed);
  };
  set("proofInWords", byClaim(wire["proofInWords"], (item) => item["words"]));
  set("provesTests", byClaim(wire["provesTests"], (item) => item["tests"]));
  set("noCheck", byClaim(wire["noCheck"], (item) => present({ kind: item["kind"], reason: item["reason"] })));
  set("signedInChecks", Array.isArray(wire["signedInChecks"]) ? (wire["signedInChecks"] as unknown[]).filter(isRecord).map(pageCheckOf) : wire["signedInChecks"]);
  set("signUpSetup", signUpSetupOf(wire["signUpSetup"]));
  set("pageChecks", Array.isArray(wire["pageChecks"]) ? (wire["pageChecks"] as unknown[]).filter(isRecord).map(pageCheckOf) : wire["pageChecks"]);
  set("pageMeasures", listMapped(wire["pageMeasures"], pageMeasureOf));
  set("signedInMeasures", listMapped(wire["signedInMeasures"], (check) => ({ ...pageMeasureOf(check), ...(check["role"] === undefined ? {} : { role: check["role"] }) })));
  for (const [member, value] of Object.entries(promptMembersOf(wire))) set(member, value);
  set("setupChanges", Array.isArray(wire["setupChanges"]) ? (wire["setupChanges"] as unknown[]).filter(isRecord).map((item) => setupChangeOf(item as unknown as WireSetupChange)) : wire["setupChanges"]);
  set("workBreakdown", isRecord(wire["workBreakdown"]) ? { schemaVersion: 1, ...wire["workBreakdown"] } : wire["workBreakdown"]);
  set("noChangeNeeded", wire["noChangeNeeded"]);
  set("design", wire["design"]);
  const checks = Array.isArray(wire["checks"]) ? (wire["checks"] as unknown[]).filter(isRecord).map((check) => checkOf(check as unknown as WireCheck)) : undefined;
  const reason = typeof wire["noChecksReason"] === "string" && wire["noChecksReason"] !== "" ? wire["noChecksReason"] : undefined;
  if (checks !== undefined || reason !== undefined) document["checks"] = { checks: checks ?? [], ...(reason === undefined ? {} : { none_reason: reason }) };
  return document;
}

/** The text the planner's reader reads, from the answer tool's arguments: the fenced block of the document. */
export function planBlockFromWire(args: unknown): string {
  return `\`\`\`${PLAN_DOCUMENT_INFO_STRING}\n${JSON.stringify(planFromWire(args))}\n\`\`\`\n`;
}

/** The sentence a planner's prompt opens with when the plan is typed into a fenced block: how the block is written and that nothing else is read. The broker's prompt and `planPromptForAnswerTool` share it. */
export const PLAN_FENCED_BLOCK_LEAD = `End your answer with exactly one fenced block whose info string is ${PLAN_DOCUMENT_INFO_STRING}: its opening line is exactly ${PLAN_DOCUMENT_OPENING_FENCE} (three backticks, then ${PLAN_DOCUMENT_INFO_STRING}, never json), and its closing line is three backticks. It holds one JSON object of this shape, and Rovara reads nothing else from your answer.`;

/** What replaces the fenced-block lead for a planner that has the answer tool: it delivers the document by calling the tool, so the prompt does not also ask for a block. */
const ANSWER_TOOL_LEAD = "Your answer is one JSON object of this shape, and Rovara reads nothing else from your answer.";

/**
 * The planner's prompt for a step that has the answer tool (C-PLANTOOL): the document shape stays and the instruction to end the answer with a fenced block goes, so the prompt does not ask for the block and the tool in
 * the same breath (G1206-280 leftover). A prompt that does not open with the lead (any other step's) is returned as it was.
 */
export function planPromptForAnswerTool(prompt: string): string {
  const at = prompt.indexOf(PLAN_FENCED_BLOCK_LEAD);
  if (at < 0) return prompt;
  const after = prompt.slice(at + PLAN_FENCED_BLOCK_LEAD.length);
  return `${prompt.slice(0, at)}${ANSWER_TOOL_LEAD}${after.replace(`\n\n${PLAN_DOCUMENT_OPENING_FENCE}\n`, "\n\n```json\n")}`;
}
