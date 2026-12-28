// The plan card (FABLE-ZERO-SETUP-AND-PLAN-UI-1210, Part 3): ONE shape for a plan, a design or the requirements waiting for approval, derived from the document with no model call (`developer/plan-one-screen.ts`) and drawn by
// the task page, Home, Slack, Linear and the pull request, which keep no plan wording of their own. It holds what the person asked, what Rovara will do, each requirement with the plain sentence that says how it will be proved, what
// changes and what stays, the risk with its reason, the cost against the limit, the time and what happens when they approve. The whole text is capped at about 1,500 characters; a plan that does not fit is "too big" (a finding, never a
// block) and the person is told to ask for it in smaller pieces. Browser-safe: nothing here imports a Node module.
import { z } from "zod";
import { estimateWords } from "./money-words.js";
import { InputFieldSchema, type InputField } from "./task-actions.js";
import { TaskViewActionSchema } from "./task-view-action.js";
import { NO_CHECK_KINDS } from "./plan-no-check-kinds.js";

/** The most characters the card's text holds. */
export const PLAN_ONE_SCREEN_MAX_CHARS = 1_500;
/** The most plan-check lines (problems and notes) the card carries. */
export const PLAN_ONE_SCREEN_PLAN_CHECK_MAX = 8;
/** The most plan-check problems a card lists. */
export const PLAN_ONE_SCREEN_PROBLEMS_MAX = 3;
/** The most requirements, files and "won't touch" lines the card lists. */
export const PLAN_ONE_SCREEN_REQUIREMENTS_MAX = 5;
export const PLAN_ONE_SCREEN_FILES_MAX = 8;
export const PLAN_ONE_SCREEN_WONT_TOUCH_MAX = 3;
/** The most "Not in this plan" lines the card lists: the plan document holds at most this many, so none is left off. */
export const PLAN_ONE_SCREEN_NOT_IN_PLAN_MAX = 5;

/** Which document the card asks about. */
export const PLAN_CARD_KINDS = ["requirements", "design", "plan"] as const;
export type PlanCardKind = (typeof PLAN_CARD_KINDS)[number];

/** How a top-level requirement will be proved, in fixed words. `not_planned` means no check in the plan names the requirement. */
export const PLAN_ONE_SCREEN_PROOF_KINDS = ["test", "api", "browser", "check", "not_planned"] as const;
export type PlanOneScreenProofKind = (typeof PLAN_ONE_SCREEN_PROOF_KINDS)[number];

/** What the plan predicts the requirement's check does on the code as it is today: `fails_today` (it can only pass after the change), `keeps_passing` (it holds today and must keep holding) or `none` (no check, or no prediction). */
export const PLAN_BASE_EXPECTATIONS = ["fails_today", "keeps_passing", "none"] as const;
export type PlanBaseExpectation = (typeof PLAN_BASE_EXPECTATIONS)[number];

export const PLAN_RISK_WORDS = ["Low", "Medium", "High"] as const;
export type PlanRiskWord = (typeof PLAN_RISK_WORDS)[number];

const oneLine = (max: number) => z.string().min(1).max(max).regex(/^[^\p{Cc}\p{Cf}]*$/u, "one plain line");
const usd = z.number().finite().min(0).max(1_000_000);
const minutes = z.number().int().min(1).max(100_000);

/** The two halves of a permission requirement (the planner is asked to split it in two claims): the screen does not show it, and the server refuses the call. */
export const PLAN_CARD_PERMISSION_KINDS = ["not_visible", "refused"] as const;
export type PlanCardPermissionKind = (typeof PLAN_CARD_PERMISSION_KINDS)[number];

/** One requirement of the card: its words, how it will be proved (`how` is the whole proof sentence, or the fixed no-check words), and what its check does today. */
/** The most numbered lines under one requirement the card lists (1.1, 1.1.1, ...); `requirementsTotal` still counts every one. */
export const PLAN_ONE_SCREEN_SUBS_MAX = 8;
/** A numbered line under a requirement: its number and its words, no proof sentence of its own (the requirement's `how` covers it). */
export const PlanCardSubRequirementSchema = z.object({ id: oneLine(12), text: oneLine(160) }).strict();
export type PlanCardSubRequirement = z.infer<typeof PlanCardSubRequirementSchema>;

export const PlanCardRequirementSchema = z.object({
  id: oneLine(12),
  text: oneLine(160),
  /** The numbered lines under this requirement (1.1, 1.1.1), in plan order, at most `PLAN_ONE_SCREEN_SUBS_MAX`; absent when it has none. The page nests them under their parent's row. */
  subs: z.array(PlanCardSubRequirementSchema).min(1).max(PLAN_ONE_SCREEN_SUBS_MAX).optional(),
  proof: z.enum(PLAN_ONE_SCREEN_PROOF_KINDS),
  /** "Test: shows the orders page to an admin and finds the button." or, with no check, the fixed sentence ("No check can prove this. You'll get before and after pictures to judge."). */
  how: oneLine(200),
  baseExpectation: z.enum(PLAN_BASE_EXPECTATIONS),
  /** A requirement that says something is absent counts only beside the requirement that says it is there: the ID of that one. */
  countsWith: oneLine(12).optional(),
  /** With `proof` `not_planned`: why there is no check. */
  noCheck: z.enum(NO_CHECK_KINDS).optional(),
  /** The browser check signs in as a test admin and a test member made in Rovara's own sandbox: the card says so in the muted line (R3-8). */
  signedIn: z.literal(true).optional(),
  /** Set from the plan's permission split: `not_visible` is the screen half ("a member can't see it"), `refused` the server half ("a member calling the action gets a refusal"). Absent on every other requirement. */
  permission: z.enum(PLAN_CARD_PERMISSION_KINDS).optional(),
}).strict();
export type PlanCardRequirement = z.infer<typeof PlanCardRequirementSchema>;

/** The four labelled rows, as finished sentences, so no surface words them again. `wontTouch` and `cost` are absent when the plan says nothing / the reader may not see money. */
export const PlanCardRowsSchema = z.object({
  changes: oneLine(300),
  wontTouch: oneLine(300).optional(),
  risk: oneLine(300),
  cost: oneLine(200).optional(),
}).strict();

/** What a plan's approval also covers, by kind (fixed list: a lane that needs another kind adds it here, with the view contract). */
export const ALSO_APPROVING_KINDS = ["setup_change", "sign_up_setup", "fakes", "test_services", "prompt_checks"] as const;
export type AlsoApprovingKind = (typeof ALSO_APPROVING_KINDS)[number];
/**
 * `actions` (PROMPT-CHECKS): the group's own registry moves, each a `TaskViewAction` with its form (`fields`, the registry's `InputField` list) and the plan's binding, served only to a reader who may decide the plan (the `prompt_checks` group:
 * `prompt_check.edit`, `prompt_check.delete`, `prompt_check.add`). A surface presses them through the one door like any other action; absent for everyone else.
 */
export const AlsoApprovingGroupSchema = z.object({ kind: z.enum(ALSO_APPROVING_KINDS), title: oneLine(80), lines: z.array(oneLine(240)).min(1).max(8), after: oneLine(200).optional(), actions: z.array(TaskViewActionSchema).max(3).optional() }).strict();
export type AlsoApprovingGroup = z.infer<typeof AlsoApprovingGroupSchema>;

const planOneScreenShape = {
  kind: z.enum(PLAN_CARD_KINDS),
  /** The card's label: "Plan to approve", "Design to approve" or "Requirements to approve". */
  label: oneLine(60),
  title: oneLine(80),
  /** What the person asked, in their own words, cut to one line. */
  asked: oneLine(240),
  /** What Rovara will do, in one line. */
  willDo: oneLine(240),
  requirements: z.array(PlanCardRequirementSchema).min(1).max(PLAN_ONE_SCREEN_REQUIREMENTS_MAX),
  /** How many more top-level requirements the plan has than this lists. */
  requirementsMore: z.number().int().min(0).max(100_000),
  /** EVERY numbered line of the plan, listed or not (1, 1.1 and 2 are three): the one number "Approving covers all N requirements", the proof and the pull request count with. */
  requirementsTotal: z.number().int().min(1).max(100_000),
  files: z.array(oneLine(80)).max(PLAN_ONE_SCREEN_FILES_MAX),
  /** How many more files the plan names than this lists. */
  filesMore: z.number().int().min(0).max(100_000),
  /** What the plan keeps as it is on purpose. */
  wontTouch: z.array(oneLine(120)).max(PLAN_ONE_SCREEN_WONT_TOUCH_MAX),
  /** What the request asked for that the plan does not do, with the reason, one line each; absent when the plan covers every ask. */
  notInPlan: z.array(oneLine(160)).min(1).max(PLAN_ONE_SCREEN_NOT_IN_PLAN_MAX).optional(),
  risk: z.object({ word: z.enum(PLAN_RISK_WORDS), reason: oneLine(160) }).strict(),
  /** The task's limit in dollars; absent when the reader may not see money or the task has none. */
  limitUsd: usd.optional(),
  /** The estimate's range; absent when the task has none or the reader may not see money. */
  cost: z.object({ lowUsd: usd, highUsd: usd }).strict().optional(),
  minutes: z.object({ low: minutes, high: minutes }).strict().optional(),
  rows: PlanCardRowsSchema,
  /** The problems the plan check found that would stop the build (at most three, one line each); absent when it found none. While any shows, Approve is off and "Ask for changes" is the way on. */
  problems: z.array(oneLine(200)).min(1).max(PLAN_ONE_SCREEN_PROBLEMS_MAX).optional(),
  /** The plan check's whole result as lines (the latest check of this version of the plan): each point with `blocking`, and when the check ran. Absent when nobody checked this plan. `problems` above is its blocking lines, cut for the card. */
  /** `verdict` (JOURNEY-CODE): the check's one-line result, counted by Code from the very lines beside it ("2 blocking problems found.", "No problems found."), so the header can never say "no problems" above listed problems. A surface prints it; it never counts the lines itself. */
  planCheck: z.object({ lines: z.array(z.object({ text: oneLine(200), blocking: z.boolean() }).strict()).min(1).max(PLAN_ONE_SCREEN_PLAN_CHECK_MAX), ranAt: z.string().min(1).max(64).optional(), verdict: oneLine(120).optional() }).strict().optional(),
  /**
   * JOURNEY-CODE (integration check 1213, issue 2): what approving this plan ALSO approves, one group per kind, so the person never approves commands, fakes or services they were not shown. One group per kind, in a fixed order; each lane adds its own
   * group through `core/task-view/also-approving.ts`, never a member of its own. `after` is the one line that says what happens next ("Rovara starts these for the checks. Nothing to approve." for an informational group).
   */
  alsoApproving: z.array(AlsoApprovingGroupSchema).min(1).max(ALSO_APPROVING_KINDS.length).optional(),
  /** What happens when the person approves ("After you approve, Rovara writes the code and opens a pull request. Nothing merges without you."). */
  nextStep: oneLine(200),
  /** The characters the text below takes on screen (always at most the cap). */
  characters: z.number().int().min(0).max(PLAN_ONE_SCREEN_MAX_CHARS),
  /** The characters the plan would take with nothing cut. */
  fullCharacters: z.number().int().min(0).max(1_000_000),
  /** True when the plan would not fit uncut: ask for it in smaller pieces. */
  tooBig: z.boolean(),
};

const tooBigRule = { message: "tooBig says whether the full plan is over the cap", path: ["tooBig"] };

export const PlanOneScreenSchema = z.object(planOneScreenShape).strict()
  .refine((view) => view.tooBig === view.fullCharacters > PLAN_ONE_SCREEN_MAX_CHARS, tooBigRule);
export type PlanOneScreen = z.infer<typeof PlanOneScreenSchema>;

/**
 * Where the reader stands on the card. `needs_you`: they may approve it (the page's own Approve and Ask for changes buttons are the task view's `action` and `secondary`). `waiting_on`: someone else decides; `waitingOn` is the sentence
 * and there are no buttons. There is no `approved` state: a card exists only while the approval is open, so the Approved badge and the Approve button cannot show together.
 */
export const PLAN_CARD_APPROVAL_STATES = ["needs_you", "waiting_on"] as const;
/**
 * One input the approve door will require of THIS plan before it approves (`reason` for a high risk plan, `left_out_ack` when the plan leaves a request out, `limit_ack` when approving raises the run limit). Derived from the same function the door
 * validates with, so the card cannot ask for more or less than the door does. `text` is a line of words, `tick` is a box to tick (or an amount to accept).
 */
export const PLAN_CARD_APPROVAL_FIELD_IDS = ["reason", "left_out_ack", "limit_ack", "checks", "trust_checks", "accept_unchecked", "failed_reason", "override_reason", "problems_seen"] as const;
/**
 * `pick_many` (ONE-PLAN 1210 UX): a list of options to tick, sent as a list of the option values. `checks` is "Optional checks to run" (an unticked one does not run; `selected` is what the plan chose) and `trust_checks` is "Checks the plan
 * check doubted: trust any of these" (a ticked one counts as proof; `selected` is always false). Neither is required. The web can offer exactly what Slack offers, from the same list the door validates with.
 */
export const PlanCardApprovalOptionSchema = z.object({ value: oneLine(200), label: oneLine(400), selected: z.boolean() }).strict();
export const PlanCardApprovalFieldSchema = z.object({ id: z.enum(PLAN_CARD_APPROVAL_FIELD_IDS), kind: z.enum(["text", "tick", "pick_many"]), label: oneLine(200), required: z.boolean(),
  /** For a tick: the exact value to send (`yes`, or the proposed run limit as a plain number string), so a client never parses it out of the label. */
  value: oneLine(40).optional(),
  /** For a tick: the things it accepts, one plain line each (the checks that could not run, no-CI repo), drawn above the box. */
  lines: z.array(oneLine(500)).min(1).max(100).optional(),
  /** For a `text`: the fewest characters the door accepts (a failed requirement's reason is at least `MERGE_FAILED_REASON_MIN`). */
  min: z.number().int().min(1).max(500).optional(),
  /** For a `pick_many`: the options to tick, and the most that may be ticked. */
  options: z.array(PlanCardApprovalOptionSchema).max(100).optional(), max: z.number().int().min(0).max(100).optional() }).strict();
export type PlanCardApprovalField = z.infer<typeof PlanCardApprovalFieldSchema>;
export const PlanCardApprovalSchema = z.object({
  state: z.enum(PLAN_CARD_APPROVAL_STATES), waitingOn: oneLine(200).optional(), fields: z.array(PlanCardApprovalFieldSchema).max(9).optional(),
  /** JOURNEY-CODE: the same inputs as `fields`, in the registry's ONE form dialect (`InputField`, as `TaskViewAction.fields` carries them). A surface draws this list with its one form; `fields` stays for older readers. */
  form: z.array(InputFieldSchema).max(9).optional(),
  /** Who may decide this card, as ONE finished sentence naming the asker and the two roles ("Dana (who asked), a project maintainer or a company admin"). Present on both states, so a reader who may not decide reads who can. */
  canApprove: oneLine(240).optional(),
  /** False while a blocking plan-check line stands: no approve action is sent and the page offers "Ask for changes" first. Absent: Approve is offered to a reader who may decide. */
  approveOffered: z.boolean().optional(),
}).strict();
export type PlanCardApproval = z.infer<typeof PlanCardApprovalSchema>;

/**
 * An approval or merge input in the registry's one form dialect (JOURNEY-CODE: no lane adds another form shape). A text is a text box; a tick is a one-option checkbox choice that sends its `value` (heading and lines above it); a pick_many is a pick-many.
 */
/**
 * A field the door asks, and for a `text` the most characters it takes (`maxChars`: an open blocker's reason is held to the gate's one line, 200). The limit is read ONLY here, into the form's own `max`: the served `approval.fields` never carry it
 * (`PlanCardApprovalFieldSchema` is strict, and a reader that knows the older keys drops the whole card on a new one).
 */
export type PlanCardApprovalInput = PlanCardApprovalField & { maxChars?: number | undefined };
export function approvalFieldAsInputField(field: PlanCardApprovalInput): InputField {
  if (field.kind === "text") return { kind: "text", id: field.id, label: field.label.slice(0, 120), required: field.required, max: field.maxChars ?? 3_000, multiline: true, ...(field.min === undefined ? {} : { min: field.min }) };
  if (field.kind === "pick_many") {
    const options = (field.options ?? []).slice(0, 100).map((option) => ({ value: option.value.slice(0, 200), label: option.label.slice(0, 120), selected: option.selected }));
    return { kind: "pick-many", id: field.id, label: field.label.slice(0, 120), min: 0, max: Math.max(1, Math.min(100, field.max ?? options.length)), options: options.length === 0 ? [{ value: "none", label: "None" }] : options };
  }
  return {
    kind: "choice", id: field.id, label: field.label.slice(0, 120), required: field.required, checkbox: true, options: [{ value: (field.value ?? "yes").slice(0, 200), label: field.label.slice(0, 120) }],
    ...(field.lines === undefined ? {} : { lines: field.lines.slice(0, 5).map((line) => line.slice(0, 300)) }),
  };
}

/** The card as the task view serves it: the card and where this reader stands. */
export const PlanCardViewSchema = z.object({ ...planOneScreenShape, approval: PlanCardApprovalSchema }).strict()
  .refine((view) => view.tooBig === view.fullCharacters > PLAN_ONE_SCREEN_MAX_CHARS, tooBigRule);
export type PlanCardView = z.infer<typeof PlanCardViewSchema>;

// ---- the words (FABLE-ZERO-SETUP-AND-PLAN-UI-1210 section 3.6, exact)

export const PLAN_CARD_WORDS = {
  label: { plan: "Plan to approve", design: "Design to approve", requirements: "Requirements to approve" } satisfies Record<PlanCardKind, string>,
  ready: { plan: "Plan ready", design: "Design ready", requirements: "Requirements ready" } satisfies Record<PlanCardKind, string>,
  asked: "You asked",
  willDo: "Rovara will",
  doneColumn: "When it's done",
  proveColumn: "How we'll prove it",
  baseLine: { fails_today: "Fails today, must pass after.", keeps_passing: "Passes today, must keep passing.", none: "" } satisfies Record<PlanBaseExpectation, string>,
  noCheckAppearance: "No check can prove this. You'll get before and after pictures to judge.",
  noCheckOther: "No check planned. This will read Not proven.",
  /** R3-8: a signed-in browser check (rung 3). The proof label, the muted line under the list, and the sentence for an app whose sign-in is a hosted provider that Rovara could not stand in for. */
  signedInLabel: "Browser check as a test admin and a test member",
  signedInMuted: "Signed in with accounts Rovara made in its own sandbox. Not your live site.",
  /** A permission requirement's two halves: what the screen shows, and what the server does when a member calls the action directly. */
  permission: { not_visible: "Can't see it", refused: "Is refused" } satisfies Record<PlanCardPermissionKind, string>,
  permissionDetail: { not_visible: "A member does not see it on the screen.", refused: "A member calling the action gets a refusal." } satisfies Record<PlanCardPermissionKind, string>,
  hostedAuth: "Not proven in a browser: this app signs in through another service, and Rovara's sandbox could not stand in for it.",
  rows: { changes: "Changes", wontTouch: "Won't touch", risk: "Risk", cost: "Cost" },
  /** The button of a PLAN reads "Approve and build" (approving starts the code); the button of a design or of the requirements reads "Approve" (it only moves to the next document): `planCardApproveLabel`. */
  approve: "Approve and build",
  approveDocument: "Approve",
  askForChanges: "Ask for changes",
  nextStep: {
    plan: "After you approve, Rovara writes the code and opens a pull request. Nothing merges without you.",
    design: "After you approve, Rovara writes the plan. Nothing merges without you.",
    requirements: "After you approve, Rovara moves on to the design. Nothing merges without you.",
  } satisfies Record<PlanCardKind, string>,
  /** The plan check found problems that would stop the build (owner decision 2026-12-11): the heading of their list, and the line under the buttons (Approve is not offered). */
  problemsHeading: "The plan check found problems that would stop the build:",
  blockedNextStep: "Approve is off until these are fixed. Ask for changes and Rovara will fix them.",
  tooBig: "This plan is longer than one screen. Consider asking for it in smaller pieces.",
  showFull: "Show the full plan",
  giveWork: "Rovara shows you what it will build and how it will prove it before it writes code.",
} as const;

/** The approve button's words for the document the card asks about: "Approve and build" only on a plan; "Approve" on a design and on the requirements (the line under it says what approving does next). */
export const planCardApproveLabel = (kind: PlanCardKind | undefined): string => (kind === "design" || kind === "requirements" ? PLAN_CARD_WORDS.approveDocument : PLAN_CARD_WORDS.approve);

/** The line a card with more requirements than it lists says: "Approving covers all 8 requirements." The card lists at most `PLAN_ONE_SCREEN_REQUIREMENTS_MAX`; the approval is for every one of them. */
export const planCardApprovalCovers = (total: number): string => `Approving covers all ${String(total)} ${total === 1 ? "requirement" : "requirements"}.`;

/** "Counts together with 1." */
export const planCardCountsWith = (id: string): string => `Counts together with ${id}.`;

/** The sentence for a requirement with no check: appearance (pictures to judge) or any other reason (it will read Not proven). */
export function planCardNoCheckWords(kind: (typeof NO_CHECK_KINDS)[number]): string {
  if (kind === "hosted_auth") return PLAN_CARD_WORDS.hostedAuth;
  return kind === "appearance" ? PLAN_CARD_WORDS.noCheckAppearance : PLAN_CARD_WORDS.noCheckOther;
}

/** The proof verdict "Proven: signed-in browser check" in the card's words (R3-8); any other label is returned as it is. */
export const PROVEN_SIGNED_IN_BROWSER = "Proven: signed-in browser check";
export const planCardProofLabel = (label: string): string => (label === PROVEN_SIGNED_IN_BROWSER ? PLAN_CARD_WORDS.signedInLabel : label);

/** "Waiting on Dana to approve. You can read the plan." */
export const planCardWaitingOn = (who: string): string => `Waiting on ${who} to approve. You can read the plan.`;

/** How a proof kind is said inside a one-line summary ("proved by a test"). */
export const PLAN_PROOF_WORDS: Record<PlanOneScreenProofKind, string> = {
  test: "a test",
  api: "an API check",
  browser: "a browser check",
  check: "a check",
  not_planned: "no check planned",
};

/** What a plan too big for one screen says to the person. */
export const planTooBigSentence = (): string => PLAN_CARD_WORDS.tooBig;

// ---- the rows, as sentences

/** Dollars as a person reads them on the card: always two places ("$0.40", "$5.00"). */
export const planCardUsd = (value: number): string => `$${value.toFixed(2)}`;

const capitalFirst = (words: string): string => `${words.slice(0, 1).toUpperCase()}${words.slice(1)}`;
const minutesWords = (low: number, high: number): string => (low === high ? `${String(low)} minutes` : `${String(low)} to ${String(high)} minutes`);

/** "About $0.40 to $0.90 of your $5.00 limit · 10 to 20 minutes", or what of it is known; undefined when nothing is. */
export function planCardCostRow(input: { cost?: { lowUsd: number; highUsd: number } | undefined; limitUsd?: number | undefined; minutes?: { low: number; high: number } | undefined }): string | undefined {
  const { cost, limitUsd, minutes: time } = input;
  // The same function Start's words call (`estimateWords`): one range, the same on the card and in the Start box, and a re-priced plan shows its new range.
  const money = cost === undefined ? undefined
    : `${capitalFirst(estimateWords(cost.lowUsd, cost.highUsd))}${limitUsd === undefined ? "" : ` of your ${planCardUsd(limitUsd)} limit`}`;
  const parts = [money, time === undefined ? undefined : minutesWords(time.low, time.high)].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** "3 files: a, b and 2 more", "No file named"; `count` is every file the plan names. */
export function planCardChangesRow(files: readonly string[], filesMore: number): string {
  const count = files.length + filesMore;
  if (count === 0) return "No file named yet";
  const head = `${String(count)} ${count === 1 ? "file" : "files"}`;
  if (files.length === 0) return head;
  return `${head}: ${files.join(", ")}${filesMore > 0 ? ` and ${String(filesMore)} more` : ""}`;
}

/** "<Low, Medium or High>: <the first risk reason>". */
export const planCardRiskRow = (risk: { word: PlanRiskWord; reason: string }): string => `${risk.word}: ${risk.reason}`;

// ---- the text (the measure of the cap, and the plain-text layout of Slack, Linear and the pull request)

const PROOF_SHORT: Record<PlanOneScreenProofKind, string> = {
  test: "proved by a test",
  api: "proved by an API check",
  browser: "proved by a browser check",
  check: "proved by a check",
  not_planned: "no check planned",
};

const NO_CHECK_SHORT: Record<(typeof NO_CHECK_KINDS)[number], string> = { appearance: "no check, pictures to judge", other: PROOF_SHORT.not_planned, hosted_auth: "not proven in a browser" };

/** One requirement as one plain line: "1. An admin sees an "Export CSV" button · proved by a test". */
export function planCardRequirementLine(requirement: PlanCardRequirement, position: number): string {
  const proof = requirement.proof === "not_planned" ? NO_CHECK_SHORT[requirement.noCheck ?? "other"] : PROOF_SHORT[requirement.proof];
  return `${String(position)}. ${requirement.text} · ${proof}`;
}

/** The one-line summary under the list: "3 files · Medium risk · about $0.40 to $0.90 · 10 to 20 minutes". `cost: false` leaves the money out (a surface everyone on a ticket reads). */
export function planCardSummaryLine(card: Pick<PlanOneScreen, "files" | "filesMore" | "risk" | "cost" | "minutes">, options: { cost?: boolean } = {}): string {
  const count = card.files.length + card.filesMore;
  const money = options.cost === false || card.cost === undefined ? undefined
    : estimateWords(card.cost.lowUsd, card.cost.highUsd);
  return [
    count === 0 ? undefined : `${String(count)} ${count === 1 ? "file" : "files"}`,
    `${card.risk.word} risk`,
    money,
    card.minutes === undefined ? undefined : minutesWords(card.minutes.low, card.minutes.high),
  ].filter((part): part is string => part !== undefined).join(" · ");
}

/**
 * The card as plain text (section 3.5, "Slack and Linear"): the heading with the title, what Rovara will do, one line for each requirement with how it is proved, a line for what the plan leaves out when it does, the summary line
 * and, when the plan is too big, the fixed sentence. Surfaces add their own buttons or link under it. `cost: false` leaves the money out.
 */
export function planCardPlainLines(card: Pick<PlanOneScreen, "kind" | "title" | "willDo" | "requirements" | "requirementsMore" | "requirementsTotal" | "notInPlan" | "files" | "filesMore" | "risk" | "cost" | "minutes" | "tooBig">, options: { cost?: boolean } = {}): string[] {
  return [
    `${PLAN_CARD_WORDS.ready[card.kind]}: ${card.title}`,
    `${PLAN_CARD_WORDS.willDo} ${card.willDo}`,
    "",
    ...card.requirements.map((requirement, index) => planCardRequirementLine(requirement, index + 1)),
    ...(card.requirements.some((requirement) => requirement.signedIn === true) ? [PLAN_CARD_WORDS.signedInMuted] : []),
    ...(card.requirementsMore > 0 ? [`and ${String(card.requirementsMore)} more`, planCardApprovalCovers(card.requirementsTotal)] : []),
    ...(card.notInPlan === undefined ? [] : ["", "Not in this plan:", ...card.notInPlan.map((line) => `- ${line}`)]),
    "",
    planCardSummaryLine(card, options),
    ...(card.tooBig ? [PLAN_CARD_WORDS.tooBig] : []),
  ];
}

/** The card as plain text with the buttons' words, for a surface that cannot draw buttons ("Approve and build" and "Ask for changes" are on the Rovara page). */
export const planCardPlainText = (card: Parameters<typeof planCardPlainLines>[0], options: { cost?: boolean } = {}): string => planCardPlainLines(card, options).join("\n");

/** The text the cap counts: every word the card draws on the page (the same lines a chat or a ticket gets, with the labelled rows). */
export function planOneScreenText(card: Pick<PlanOneScreen, "kind" | "title" | "asked" | "willDo" | "requirements" | "requirementsMore" | "notInPlan" | "rows" | "nextStep"> & { problems?: readonly string[] | undefined }): string {
  return [
    `${PLAN_CARD_WORDS.label[card.kind]}`,
    `${PLAN_CARD_WORDS.asked}: ${card.asked}`,
    `${PLAN_CARD_WORDS.willDo} ${card.willDo}`,
    ...card.requirements.flatMap((requirement) => [`${requirement.id} ${requirement.text}`, ...(requirement.subs ?? []).map((sub) => `${sub.id} ${sub.text}`), requirement.how, ...(requirement.baseExpectation === "none" || requirement.countsWith !== undefined ? [] : [PLAN_CARD_WORDS.baseLine[requirement.baseExpectation]]), ...(requirement.countsWith === undefined ? [] : [planCardCountsWith(requirement.countsWith)])]),
    ...(card.requirements.some((requirement) => requirement.signedIn === true) ? [PLAN_CARD_WORDS.signedInMuted] : []),
    ...(card.requirementsMore > 0 ? [`and ${String(card.requirementsMore)} more`] : []),
    ...(card.notInPlan === undefined ? [] : ["Not in this plan:", ...card.notInPlan]),
    `${PLAN_CARD_WORDS.rows.changes}: ${card.rows.changes}`,
    ...(card.rows.wontTouch === undefined ? [] : [`${PLAN_CARD_WORDS.rows.wontTouch}: ${card.rows.wontTouch}`]),
    `${PLAN_CARD_WORDS.rows.risk}: ${card.rows.risk}`,
    ...(card.rows.cost === undefined ? [] : [`${PLAN_CARD_WORDS.rows.cost}: ${card.rows.cost}`]),
    ...(card.problems === undefined || card.problems.length === 0 ? [] : [PLAN_CARD_WORDS.problemsHeading, ...card.problems.map((problem) => `- ${problem}`)]),
    card.nextStep,
  ].join("\n");
}
