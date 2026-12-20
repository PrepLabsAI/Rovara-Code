// The plan card: a pure function of a parsed plan document, the document's kind, the risk and the run estimate. No model call, no clock, no storage: the same plan gives the same card every time. Text that came from a plan is flattened to
// one line and cut at a word; nothing here is markup. The shape and the words are `@agentx/contracts` `plan-one-screen.ts` (FABLE-ZERO-SETUP-AND-PLAN-UI-1210 sections 3.5 to 3.7).
import {
  SessionPathSchema,
  PLAN_CARD_WORDS, PLAN_ONE_SCREEN_FILES_MAX, PLAN_ONE_SCREEN_MAX_CHARS, PLAN_ONE_SCREEN_NOT_IN_PLAN_MAX, PLAN_ONE_SCREEN_PROBLEMS_MAX, PLAN_ONE_SCREEN_REQUIREMENTS_MAX, PLAN_ONE_SCREEN_SUBS_MAX, PLAN_ONE_SCREEN_WONT_TOUCH_MAX, PlanOneScreenSchema,
  isPositivePageExpectation, isPositivePageMeasureKind, pageMeasureCheckSentence, pageMeasureViewportWords, planCardApprovalCovers, planCardChangesRow, planCardCostRow, planCardNoCheckWords, planCardRiskRow, planOneScreenText, redactText,
  type PageCheck, type PageMeasureCheck, type PlanBaseExpectation, type PlanCardKind, type PlanCardRequirement, type PlanCardSubRequirement, type PlanClaim, type PlanDocument, type PlanOneScreen, type PlanOneScreenProofKind, type PlanRiskWord, type RunEstimate,
} from "@agentx/contracts";
import { permissionKindOf } from "./plan-permission.js";
import { pathsIn, planChangedFiles } from "../core/decisions/plan-facts.js";
import { askedWords } from "../core/task-view/asked-words.js";

export { planOneScreenText, pathsIn };

const ASKED_MAX = 240;
const WILL_DO_MAX = 240;
const TITLE_MAX = 80;
const REQUIREMENT_MAX = 160;
const FILE_MAX = 80;
const WONT_TOUCH_MAX = 120;
const NOT_IN_PLAN_MAX = 160;
const RISK_REASON_MAX = 160;
const SENTENCE_MAX = 90;
/** The characters the cost row may take, reserved when the plan is measured (the estimate is not part of the plan). */
const COST_ROW_RESERVE = 90;

/** One line of plan text, with any secret in it redacted first (before the flattening and the cut, so a cut never leaves half of one in view). Every text of the card passes here. */
const flat = (value: string): string => redactText(value).replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim();

/** The card with every string in it redacted once more: the one place the card is built is the last place a secret can be stopped. */
const redactedDeep = <T,>(value: T): T => {
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) return value.map(redactedDeep) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactedDeep(entry)])) as T;
  return value;
};

/** At most `max` characters, cut at a word with an ellipsis. */
export function cutWords(value: string, max: number): string {
  const text = flat(value);
  const chars = [...text];
  if (chars.length <= max) return text;
  const head = chars.slice(0, max - 1).join("");
  const space = head.lastIndexOf(" ");
  return `${(space > max / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

/** The files the plan names: code it cites on a claim, then paths its ordered work items mention. Deduplicated in first-seen order. */
export function planFiles(plan: PlanDocument): string[] {
  const claimPaths = (claims: readonly PlanClaim[]): string[] => claims.flatMap((claim) => [...(claim.evidence ?? []).flatMap((item) => (item.kind === "code" ? [item.path] : [])), ...claimPaths(claim.children ?? [])]);
  const fromWork = (plan.workBreakdown?.items ?? []).flatMap((item) => pathsIn(`${item.title} ${item.description}`));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of [...claimPaths(plan.claims), ...fromWork].map((value) => flat(value).replace(/^\.\//u, ""))) {
    if (path === "" || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

const descendantIds = (claim: PlanClaim): string[] => [claim.id, ...(claim.children ?? []).flatMap(descendantIds)];

/** The checks that cover claims: the plan's proposed checks and the project's own checks the plan lists as proving a claim. */
const coveringChecks = (plan: PlanDocument) => [...(plan.checks?.proposed ?? []), ...(plan.checks?.alsoRun ?? [])];

/** The checks (and the scenarios) of the plan that name this top-level claim or a child of it. */
function provingChecks(plan: PlanDocument, claim: PlanClaim) {
  const ids = new Set(descendantIds(claim));
  return coveringChecks(plan).filter((check) => (plan.checks?.proves[check.id] ?? []).some((id) => ids.has(id)));
}
function provingScenarios(plan: PlanDocument, claim: PlanClaim) {
  const ids = new Set(descendantIds(claim));
  const scenarios = plan.e2e?.scenarios ?? [];
  return Object.entries(plan.scenarioProves ?? {}).filter(([, proves]) => proves.some((id) => ids.has(id))).flatMap(([scenarioId]) => scenarios.filter((scenario) => scenario.scenarioId === scenarioId));
}

/** The page checks of the plan that name this top-level claim or a child of it (rung 2: a browser check of a page that needs no sign-in). */
function provingPageChecks(plan: PlanDocument, claim: PlanClaim): PageCheck[] {
  const ids = new Set(descendantIds(claim));
  return (plan.pageChecks ?? []).filter((check) => check.proves.some((id) => ids.has(id)));
}

/** The measure checks of the plan that name this top-level claim or a child of it (BV3: typed browser assertions, read at a screen size). */
function provingPageMeasures(plan: PlanDocument, claim: PlanClaim): PageMeasureCheck[] {
  const ids = new Set(descendantIds(claim));
  return (plan.pageMeasures ?? []).filter((check) => check.proves.some((id) => ids.has(id)));
}

/** A page check's sentence when the planner wrote none: the page and the first thing it looks for, from the check's own words ("opens /orders and looks for Export CSV"). */
function pageCheckSentence(check: PageCheck): string {
  const first = check.expect.find((entry) => isPositivePageExpectation(entry.kind)) ?? check.expect[0]!;
  const named = "name" in first.by ? first.by.name : first.by.text;
  return `opens ${check.route} and looks for ${named}`;
}

/** How a top-level claim is proved: the strongest kind any check or scenario that names the claim (or a child of it) gives. API and browser scenarios beat a test; none is "not planned". */
export function claimProofKind(plan: PlanDocument, claim: PlanClaim): PlanOneScreenProofKind {
  const kinds = new Set<PlanOneScreenProofKind>();
  for (const scenario of provingScenarios(plan, claim)) {
    const steps = (scenario.steps as ReadonlyArray<{ kind: string }>).map((step) => step.kind);
    kinds.add(steps.some((kind) => kind === "navigate" || kind === "click" || kind === "fill" || kind === "agent") ? "browser" : "api");
  }
  // A page check runs the page in a browser, signed out: it is a browser check.
  if (provingPageChecks(plan, claim).length > 0) kinds.add("browser");
  // A measure check opens the page in a browser too, at its screen size.
  if (provingPageMeasures(plan, claim).length > 0) kinds.add("browser");
  if (signedInChecksProve(plan, claim)) kinds.add("browser");
  for (const check of provingChecks(plan, claim)) {
    const text = `${check.label} ${check.command.executable} ${check.command.args.join(" ")}`;
    kinds.add(/\b(test|tests|pytest|vitest|jest|mocha|unittest|spec)\b/iu.test(text) ? "test" : "check");
  }
  for (const kind of ["browser", "api", "test", "check"] as const) if (kinds.has(kind)) return kind;
  return "not_planned";
}

/** What the plan predicts of the claim's checks on the code as it is today: any check that can only pass after the change makes it "fails today"; otherwise a check that holds today is "keeps passing"; no prediction is "none". */
function baseExpectationOf(plan: PlanDocument, claim: PlanClaim): PlanBaseExpectation {
  const predicted = provingChecks(plan, claim).map((check) => plan.checks?.expectOnBase?.[check.id]);
  if (predicted.includes("fail")) return "fails_today";
  // A page check must fail on the unchanged code through a positive expectation (the proof rule says so), so it is "fails today" by its own kind.
  if (provingPageChecks(plan, claim).some((check) => check.expect.some((entry) => isPositivePageExpectation(entry.kind)))) return "fails_today";
  // So must a measure check, through a positive expectation (BV1's proof rule, rule 2).
  if (provingPageMeasures(plan, claim).some((check) => check.expect.some((entry) => isPositivePageMeasureKind(entry.kind)))) return "fails_today";
  return predicted.includes("pass") ? "keeps_passing" : "none";
}

/** Words that say the claim is about something being absent or refused: such a claim passes on the old code, so it counts only beside the claim that says the thing is there. */
const NEGATIVE = /\b(?:does not|do not|doesn't|don't|cannot|can't|can not|never|is not|are not|isn't|aren't|no longer|hidden|not see|not shown|not there|refused)\b/iu;

const PROOF_PREFIX: Record<Exclude<PlanOneScreenProofKind, "not_planned">, string> = { test: "Test", api: "API check", browser: "Browser check", check: "Check" };

/** The proof sentence of a requirement, as the planner wrote it (or, when it did not, the label of the check that proves it), one line, without its final stop. */
function sentenceOf(plan: PlanDocument, claim: PlanClaim): string {
  const written = plan.proofInWords?.[claim.id];
  const pageCheck = provingPageChecks(plan, claim)[0];
  // The card says "Browser check" for a claim a page check proves, so its fallback sentence is the page check's, not a unit test's label.
  const measure = provingPageMeasures(plan, claim)[0];
  const noScenario = provingScenarios(plan, claim).length === 0;
  const fromPage = !noScenario ? undefined : pageCheck !== undefined ? pageCheckSentence(pageCheck) : measure !== undefined ? pageMeasureCheckSentence(measure) : undefined;
  const label = fromPage ?? provingChecks(plan, claim)[0]?.label ?? provingScenarios(plan, claim)[0]?.scenarioId ?? claim.text;
  return cutWords(written ?? label, SENTENCE_MAX).replace(/[.!?…]+$/u, "");
}

/**
 * Whether the claim's planned check is a SIGNED-IN check (R3-2, `signed-in-check.ts`): a proving check or scenario that carries a session path (`a`, `b` or `c`) or a role. The number of targets a scenario asks for says nothing: two targets on a
 * signed-out page are still a signed-out browser check. The plan's own types do not name these members yet, so they are read tolerantly, the way the signed-in runner's recipe names them.
 */
const isSignedInPlanned = (item: unknown): boolean => {
  const { sessionPath, role, roleRef } = item as { sessionPath?: unknown; role?: unknown; roleRef?: unknown };
  return SessionPathSchema.safeParse(sessionPath).success || [role, roleRef].some((name) => typeof name === "string" && name.length > 0);
};

/** Rung 3: a signed-in browser check of the plan (`signedInChecks`) names this requirement or one under it. */
const signedInChecksProve = (plan: PlanDocument, claim: PlanClaim): boolean => {
  const ids = new Set(descendantIds(claim));
  // BVW2: a signed-in measure check is a signed-in browser check too.
  return [...(plan.signedInChecks ?? []), ...(plan.signedInMeasures ?? [])].some((check) => check.proves.some((id) => ids.has(id)));
};

function signedInOf(plan: PlanDocument, claim: PlanClaim): boolean {
  return signedInChecksProve(plan, claim) || [...provingChecks(plan, claim), ...provingScenarios(plan, claim)].some(isSignedInPlanned);
}

/** "Browser check on /orders" when a scenario that proves the claim opens a page; the bare prefix otherwise. */
function prefixOf(plan: PlanDocument, claim: PlanClaim, kind: Exclude<PlanOneScreenProofKind, "not_planned">): string {
  if (kind !== "browser") return PROOF_PREFIX[kind];
  if (signedInOf(plan, claim)) return PLAN_CARD_WORDS.signedInLabel;
  for (const scenario of provingScenarios(plan, claim)) {
    const step = (scenario.steps as ReadonlyArray<{ kind: string; path?: unknown }>).find((item) => item.kind === "navigate" && typeof item.path === "string");
    if (step !== undefined) return `${PROOF_PREFIX.browser} on ${cutWords(String(step.path), 60)}`;
  }
  // BV3: a measure check names its page and the screen size it is read at, so the card says what is measured and where.
  const measure = provingPageMeasures(plan, claim)[0];
  if (measure !== undefined) return `${PROOF_PREFIX.browser} on ${cutWords(measure.route, 60)}, ${pageMeasureViewportWords(measure.viewport)}`;
  const page = provingPageChecks(plan, claim)[0];
  return page === undefined ? PROOF_PREFIX.browser : `${PROOF_PREFIX.browser} on ${cutWords(page.route, 60)}`;
}

/** Why a requirement has no check: the planner's kind for it, else "other" (a plan that waives checks as a whole has said it for every requirement). */
const noCheckKindOf = (plan: PlanDocument, claim: PlanClaim, waived: boolean) => (waived ? "other" : plan.noCheck?.[claim.id]?.kind ?? "other");

/** The nearest requirement above that fails today, when this one says something is absent and passes today: the two count together. */
function partnerOf(earlier: readonly PlanCardRequirement[], claim: PlanClaim, baseExpectation: PlanBaseExpectation): PlanCardRequirement | undefined {
  if (baseExpectation !== "keeps_passing" || !NEGATIVE.test(claim.text)) return undefined;
  return [...earlier].reverse().find((entry) => entry.baseExpectation === "fails_today");
}

/** Every numbered line below a claim (1.1, 1.1.1, ...), in plan order. */
const descendantsOf = (claim: PlanClaim): PlanClaim[] => (claim.children ?? []).flatMap((child) => [child, ...descendantsOf(child)]);
/** Every numbered line of the plan (1, 1.1 and 2 are three): the one number the card, the proof and the pull request count with. */
export const planRequirementTotal = (plan: Pick<PlanDocument, "claims">): number => plan.claims.reduce((sum, claim) => sum + 1 + descendantsOf(claim).length, 0);
/** The numbered lines under a listed requirement, at most `PLAN_ONE_SCREEN_SUBS_MAX`; none when it has none. */
const subsOf = (claim: PlanClaim, textMax: number): { subs?: PlanCardSubRequirement[] } => {
  const subs = descendantsOf(claim).slice(0, PLAN_ONE_SCREEN_SUBS_MAX).map((child) => ({ id: child.id, text: cutWords(child.text, textMax) }));
  return subs.length === 0 ? {} : { subs };
};

function requirementsOf(plan: PlanDocument, claims: readonly PlanClaim[], textMax: number): PlanCardRequirement[] {
  const waived = plan.checks?.noneReason !== undefined && plan.checks.proposed.length === 0 && (plan.e2e?.scenarios ?? []).length === 0;
  const out: PlanCardRequirement[] = [];
  for (const claim of claims) {
    const proof = claimProofKind(plan, claim);
    const unproved = proof === "not_planned";
    const noCheck = unproved ? noCheckKindOf(plan, claim, waived) : undefined;
    const baseExpectation = unproved ? "none" : baseExpectationOf(plan, claim);
    const partner = partnerOf(out, claim, baseExpectation);
    const permission = permissionKindOf(plan, claim);
    out.push({
      id: claim.id,
      text: cutWords(claim.text, textMax),
      proof,
      how: noCheck === undefined ? `${prefixOf(plan, claim, proof as Exclude<PlanOneScreenProofKind, "not_planned">)}: ${sentenceOf(plan, claim)}.` : planCardNoCheckWords(noCheck),
      baseExpectation,
      ...(partner === undefined ? {} : { countsWith: partner.id }),
      ...(noCheck === undefined ? {} : { noCheck }),
      ...(proof === "browser" && signedInOf(plan, claim) ? { signedIn: true as const } : {}),
      ...(permission === undefined ? {} : { permission }),
      ...subsOf(claim, textMax),
    });
  }
  return out;
}

/** "retry failed payments." from the title "Retry failed payments": the card reads it as "Rovara will <this>". An acronym or a name at the front keeps its capital. */
function willDoOf(title: string): string {
  const text = flat(title);
  const lowered = /^[A-Z][a-z]/u.test(text) ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
  return `${lowered.replace(/[.!?…]+$/u, "")}.`;
}

const NONE_ENTRY = /^(?:none|nothing|n\/a|no\s+risks?)\.?$/iu;
const realEntries = (entries: readonly string[]): string[] => entries.map(flat).filter((entry) => entry !== "" && !NONE_ENTRY.test(entry));

/** "Medium: <reason>"'s reason: the one the tier gave (fixed words), else the first risk the plan names, else a fixed sentence. */
export function riskReasonOf(plan: PlanDocument, tierReason: string | undefined): string {
  const named = realEntries(plan.risks)[0];
  return cutWords(tierReason ?? named ?? "No specific risk was found.", RISK_REASON_MAX);
}

/** What the card needs besides the plan. `risk`: the tier's word and its reason (absent: the plan's own first risk). `estimate` and `limitUsd`: left out for a reader who may not see money. `paths: false` leaves file names out (the count stays). */
export interface PlanOneScreenOptions {
  kind: PlanCardKind;
  risk: PlanRiskWord;
  riskReason?: string | undefined;
  estimate?: RunEstimate | undefined;
  limitUsd?: number | undefined;
  paths?: boolean | undefined;
  /** The plan check's blocking problems (the card lists the first three, and says Approve is off). Absent: none. */
  problems?: readonly string[] | undefined;
}

type Draft = Omit<PlanOneScreen, "rows" | "nextStep" | "label" | "characters" | "fullCharacters" | "tooBig">;

const PROBLEM_MAX = 160;
const problemsOf = (problems: readonly string[] | undefined): { problems?: string[] } => {
  const lines = (problems ?? []).map((problem) => cutWords(problem, PROBLEM_MAX)).filter((line) => line !== "").slice(0, PLAN_ONE_SCREEN_PROBLEMS_MAX);
  return lines.length === 0 ? {} : { problems: lines };
};

const costOf = (estimate: RunEstimate | undefined, limitUsd: number | undefined) => ({
  ...(estimate === undefined ? {} : { cost: { lowUsd: estimate.lowUsd, highUsd: estimate.highUsd } }),
  ...(estimate?.minutes === undefined ? {} : { minutes: { low: estimate.minutes.low, high: estimate.minutes.high } }),
  ...(limitUsd === undefined || estimate === undefined ? {} : { limitUsd }),
});

function finish(draft: Draft, kind: PlanCardKind): Omit<PlanOneScreen, "characters" | "fullCharacters" | "tooBig"> {
  const wontTouch = draft.wontTouch.length === 0 ? undefined : draft.wontTouch.join(" · ");
  const cost = planCardCostRow({ cost: draft.cost, limitUsd: draft.limitUsd, minutes: draft.minutes });
  return {
    ...draft, label: PLAN_CARD_WORDS.label[kind],
    // The card lists at most five requirements, but the yes covers all of them: said in the line under the button, beside what approving does next.
    nextStep: draft.problems !== undefined ? PLAN_CARD_WORDS.blockedNextStep : draft.requirementsMore > 0 ? `${planCardApprovalCovers(draft.requirementsTotal)} ${PLAN_CARD_WORDS.nextStep[kind]}` : PLAN_CARD_WORDS.nextStep[kind],
    rows: { changes: planCardChangesRow(draft.files, draft.filesMore), ...(wontTouch === undefined ? {} : { wontTouch }), risk: planCardRiskRow(draft.risk), ...(cost === undefined ? {} : { cost }) },
  };
}

const lengthOf = (text: string): number => [...text].length;
const measure = (draft: Draft, kind: PlanCardKind): number => lengthOf(planOneScreenText(finish(draft, kind)));

function draftOf(plan: PlanDocument, options: PlanOneScreenOptions, everything: boolean): Draft {
  const allFiles = options.paths === false ? [] : planChangedFiles(plan);
  const count = options.paths === false ? planChangedFiles(plan).length : allFiles.length;
  const files = (everything ? allFiles : allFiles.slice(0, PLAN_ONE_SCREEN_FILES_MAX)).map((path) => cutWords(path, FILE_MAX));
  const top = everything ? plan.claims : plan.claims.slice(0, PLAN_ONE_SCREEN_REQUIREMENTS_MAX);
  const wont = realEntries(plan.notChanging);
  const notInPlan = (plan.notInPlan ?? []).slice(0, PLAN_ONE_SCREEN_NOT_IN_PLAN_MAX).map((entry) => cutWords(entry, NOT_IN_PLAN_MAX));
  return {
    kind: options.kind,
    title: cutWords(plan.title, TITLE_MAX),
    asked: cutWords(askedWords(plan.why[0]?.text ?? plan.title) || plan.title, ASKED_MAX),
    willDo: cutWords(willDoOf(plan.title), WILL_DO_MAX),
    requirements: requirementsOf(plan, top, REQUIREMENT_MAX),
    requirementsMore: plan.claims.length - top.length,
    requirementsTotal: planRequirementTotal(plan),
    files,
    filesMore: count - files.length,
    wontTouch: (everything ? wont : wont.slice(0, PLAN_ONE_SCREEN_WONT_TOUCH_MAX)).map((entry) => cutWords(entry, WONT_TOUCH_MAX)),
    ...(notInPlan.length === 0 ? {} : { notInPlan }),
    risk: { word: options.risk, reason: riskReasonOf(plan, options.riskReason) },
    ...costOf(options.estimate, options.limitUsd),
    ...problemsOf(options.problems),
  };
}

/** What the plan would take on screen with nothing cut: every top-level requirement, file and "won't touch" line at the fields' own widths, plus room for the cost row. It reads the plan alone (no risk, no estimate), so one plan gives one number everywhere. */
export function planFullCharacters(plan: PlanDocument, kind: PlanCardKind = "plan"): number {
  return measure(draftOf(plan, { kind, risk: "Medium", paths: true }, true), kind) + COST_ROW_RESERVE;
}

/** Whether the plan is more than fits on one screen. */
export const planIsTooBig = (plan: PlanDocument, kind: PlanCardKind = "plan"): boolean => planFullCharacters(plan, kind) > PLAN_ONE_SCREEN_MAX_CHARS;

const keepFiles = (view: Draft, keep: number): Draft => (view.files.length <= keep ? view : { ...view, filesMore: view.filesMore + view.files.length - keep, files: view.files.slice(0, keep) });
const keepWont = (view: Draft, keep: number): Draft => ({ ...view, wontTouch: view.wontTouch.slice(0, keep) });
const shortenRequirements = (view: Draft, max: number): Draft => ({ ...view, requirements: view.requirements.map((entry) => ({ ...entry, text: cutWords(entry.text, max) })) });
const shortenNotInPlan = (view: Draft, max: number): Draft => (view.notInPlan === undefined ? view : { ...view, notInPlan: view.notInPlan.map((line) => cutWords(line, max)) });
const keepRequirements = (view: Draft, keep: number): Draft => (view.requirements.length <= keep ? view : { ...view, requirementsMore: view.requirementsMore + view.requirements.length - keep, requirements: view.requirements.slice(0, keep) });
const shortenAsked = (view: Draft, max: number): Draft => ({ ...view, asked: cutWords(view.asked, max), willDo: cutWords(view.willDo, max) });

/** The plan card for one document, always at most `PLAN_ONE_SCREEN_MAX_CHARS` characters of text. */
export function planOneScreen(plan: PlanDocument, options: PlanOneScreenOptions): PlanOneScreen {
  return planOneScreenOf(plan, options, undefined).card;
}

/** One line of a list the card can lose without losing the card: a requirement, a file or a "won't touch" line. The card then says how many more there are. A "not in this plan" line is never droppable: the left-out tick must have its visible list, so a card whose line breaks a rule is unavailable. */
const DROPPABLE = ["requirements", "files", "wontTouch"] as const;

/** What a card that was kept by dropping lines tells the caller: the rules that failed, as codes ("requirements.#.text:too_big"), never the text of a line. */
export interface SalvagedCard { card: PlanOneScreen; dropped: string[] }

/** The rule that failed, as a code a log can hold: the path (an index is `#`) and the issue's kind. Never the value, never the message. */
export const ruleCodeOf = (issue: { path: ReadonlyArray<PropertyKey>; code: string }): string => `${issue.path.map((part) => (typeof part === "number" ? "#" : String(part))).join(".") || "card"}:${issue.code}`;

/**
 * The card, or, when one line of it breaks a schema rule (a model's text can), the card without that line: the offending requirement, file or "won't touch" line is dropped and counted in "and N more", and the rest is shown.
 * `salvage` is called with the code of each failed rule, so the caller can log it. A card that has no line to drop (the failing part is the title, what was asked, the risk or the last requirement) is not made: the error is thrown, with the rules attached.
 */
export class PlanCardRulesError extends Error {
  constructor(readonly rules: readonly string[]) { super("the plan card does not fit its schema"); this.name = "PlanCardRulesError"; }
}
export function planOneScreenSalvaging(plan: PlanDocument, options: PlanOneScreenOptions): SalvagedCard {
  const dropped: string[] = [];
  const result = planOneScreenOf(plan, options, dropped);
  return { card: result.card, dropped };
}

function planOneScreenOf(plan: PlanDocument, options: PlanOneScreenOptions, salvage: string[] | undefined): { card: PlanOneScreen } {
  let draft = draftOf(plan, options, false);
  // Shrink in a fixed order until it fits: fewer files, fewer "won't touch" lines, shorter requirements, shorter words for what was asked, fewer requirements. The risk, the cost and what happens next stay as long as they can.
  const steps: Array<(view: Draft) => Draft> = [
    (view) => keepFiles(view, 4), (view) => keepFiles(view, 2), (view) => keepWont(view, 2), (view) => keepWont(view, 1),
    (view) => shortenRequirements(view, 100), (view) => shortenNotInPlan(view, 100), (view) => shortenAsked(view, 160), (view) => shortenRequirements(view, 70), (view) => shortenAsked(view, 100),
    (view) => keepRequirements(view, 4), (view) => keepRequirements(view, 3), (view) => keepRequirements(view, 2), (view) => keepRequirements(view, 1),
    (view) => keepWont(keepFiles(view, 0), 0),
    (view) => shortenNotInPlan(shortenRequirements(shortenAsked(view, 60), 40), 60),
  ];
  for (const step of steps) {
    if (measure(draft, options.kind) <= PLAN_ONE_SCREEN_MAX_CHARS) break;
    draft = step(draft);
  }
  const fullCharacters = planFullCharacters(plan, options.kind);
  // Fails closed: the schema refuses a card over the cap, so a bug here can never show one.
  const build = (from: Draft) => redactedDeep({ ...finish(from, options.kind), characters: measure(from, options.kind), fullCharacters, tooBig: fullCharacters > PLAN_ONE_SCREEN_MAX_CHARS });
  if (salvage === undefined) return { card: PlanOneScreenSchema.parse(build(draft)) };
  // Salvage: at most a few rounds, each dropping the lines the failed rules name (a droppable list's item), never anything else.
  for (let round = 0; round < 12; round += 1) {
    const parsed = PlanOneScreenSchema.safeParse(build(draft));
    if (parsed.success) return { card: parsed.data };
    const rules = parsed.error.issues.map(ruleCodeOf);
    const drops = parsed.error.issues.flatMap((issue) => {
      const [list, index] = issue.path;
      return DROPPABLE.includes(list as (typeof DROPPABLE)[number]) && typeof index === "number" ? [{ list: list as (typeof DROPPABLE)[number], index }] : [];
    });
    salvage.push(...rules.filter((rule) => !salvage.includes(rule)));
    if (drops.length === 0 || (drops.some((drop) => drop.list === "requirements") && draft.requirements.length <= drops.filter((drop) => drop.list === "requirements").length)) throw new PlanCardRulesError(rules);
    draft = withoutLines(draft, drops);
  }
  throw new PlanCardRulesError(salvage);
}

/** The draft without the lines named (by list and position); the counts say how many more there are, so "and N more" and "N files" stay true. */
function withoutLines(draft: Draft, drops: ReadonlyArray<{ list: (typeof DROPPABLE)[number]; index: number }>): Draft {
  const at = (list: (typeof DROPPABLE)[number]): Set<number> => new Set(drops.filter((drop) => drop.list === list).map((drop) => drop.index));
  const requirements = at("requirements");
  const files = at("files");
  const wont = at("wontTouch");
  return {
    ...draft,
    requirements: draft.requirements.filter((_entry, index) => !requirements.has(index)),
    requirementsMore: draft.requirementsMore + requirements.size,
    files: draft.files.filter((_path, index) => !files.has(index)),
    filesMore: draft.filesMore + files.size,
    wontTouch: draft.wontTouch.filter((_line, index) => !wont.has(index)),
  };
}

