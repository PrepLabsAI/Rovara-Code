// ONE-PLAN 1210 (PLAN.md 5.2, 5.7, Appendix A.1; M3): the task view as a CLIENT reads it. Code computes ONE view per task and reader (`GET /v1/dev/tasks/{taskId}/view`, also the task read's `view` and each list row's `view`); web, Slack,
// Linear and the pull request render it and never work out a status, a "needs you" or an action of their own (P1). Read TOLERANTLY (P4): every member is optional (`nullish`), unknown members pass through, a value a newer Code may widen
// is a plain string (not an enum), and nothing is transformed, so a view a newer Code serves never fails an older client. A client that needs a member checks it is there.
//
// The reader of record is `@agentx/contracts` `TaskViewSchema` (`task-view.ts`); this package imports nothing of Code's, so the words a client may want to recognise are written out below, and
// `tests/contract/code-api-task-view.test.ts` proves they equal the ones Code computes with and that a view Code serves reads with these schemas.
//
// Conditional reads: the answer carries an `ETag`; a request with `If-None-Match` naming it gets a bodiless `304`. A visible task page asks every 3 seconds, a hidden one every 30 (PLAN D6).
import { z } from "zod";
import { loose } from "./task-read-common.js";

/** The six status words, in the order of the precedence (first match wins): Done, Stopped, Needs you, Waiting on someone, Queued, Working. */
export const TASK_VIEW_STATUS_KEYS = ["queued", "working", "needs_you", "waiting", "done", "stopped"] as const;
/** The five stages a task is at. */
export const TASK_VIEW_STAGE_KEYS = ["plan", "build", "proof", "pull_request", "done"] as const;
/** Whose move it is. */
export const TASK_VIEW_MOVE_KEYS = ["you", "person", "role", "rovara", "nobody"] as const;
export const TASK_VIEW_OUTCOME_KEYS = ["merged", "answered", "closed"] as const;
/** The stop codes Code raises today and the planned gates it waits on (a newer Code may add one: read `stop.code` and `wait.code` as strings). */
export const TASK_VIEW_STOP_CODES = [
  "SECRET_MISSING", "INSTALL_FAILED", "COMPANY_LIMIT_REACHED", "AI_NOT_SET_UP",
  "MODEL_UNAVAILABLE", "MODEL_BAD_ANSWER", "PROVIDER_ERROR", "RATE_LIMITED", "CHECK_FAILING_NEW", "REVIEW_COULD_NOT_RUN", "CHECKS_COULD_NOT_RUN",
  "CI_FAILING_AFTER_FIXES", "MERGE_CONFLICT", "BRANCH_PROTECTED", "CI_AWAITING_APPROVAL", "ACCOUNT_NOT_LINKED", "NOT_ALLOWED", "NO_PROGRESS", "PLATFORM_ERROR",
] as const;
export const TASK_VIEW_WAIT_CODES = ["PLAN_APPROVAL", "QUESTION", "REVIEW_FINDINGS", "RISK_ACCEPT", "TASK_LIMIT_REACHED", "READY_TO_MERGE", "TEAMMATE_REVIEW", "CI_RUNNING", "CHECKS_FAILING", "QUEUED_CAPACITY"] as const;

const person = loose({ id: z.string().nullish(), name: z.string().nullish() });

/** One button: its id (the id the one action door takes: `POST /v1/dev/tasks/{taskId}/actions/{actionId}`), its label, whether THIS reader may press it and why not, and the confirm sentence when the press needs one. */
export const TaskViewActionWireSchema = loose({ id: z.string().nullish(), label: z.string().nullish(), allowed: z.boolean().nullish(), whyNot: z.string().nullish(), confirm: z.string().nullish(), /** A link action: open this address instead of pressing. */ href: z.string().nullish(),
  /** JOURNEY-CODE (Code API 1.48): the form this press needs, in the registry's field shapes (`InputField`: text, choice, pick-many, per-item); `title` is the dialog's own title. */ fields: z.array(loose({ kind: z.string().nullish(), id: z.string().nullish(), label: z.string().nullish() })).nullish(), title: z.string().nullish() });

/** A stop: an unplanned failure, typed where it happened. `action` is always present (it may be turned off, with `whyNot`, for a reader who cannot fix it). */
export const TaskViewStopWireSchema = loose({
  code: z.string().nullish(), params: z.record(z.string(), z.unknown()).nullish(), cause: z.string().nullish(), fixer: z.string().nullish(),
  action: TaskViewActionWireSchema.nullish(), evidence: z.string().nullish(), attempts: z.number().nullish(), incidentRef: z.string().nullish(),
  /** The stop in a few words ("a check still fails"), for a pill or a list row; the long `cause` stays beside it. */
  short: z.string().nullish(),
  /** What Rovara tried before it stopped, one fixed line each. Absent when the record does not hold the attempts. */
  tried: z.array(z.string()).nullish(),
});

/** A planned gate (Needs you for the reader who can act, Waiting on someone for everyone else): never a stop. */
/** One question at a QUESTION gate: its words, the options (two to four) and the recommended option id. */
export const TaskViewWaitQuestionWireSchema = loose({ id: z.string().nullish(), text: z.string().nullish(), options: z.array(loose({ id: z.string().nullish(), label: z.string().nullish() })).nullish(), recommended: z.string().nullish() });
export const TaskViewWaitWireSchema = loose({ code: z.string().nullish(), who: person.nullish(), role: z.string().nullish(), since: z.string().nullish(), /** Only at the QUESTION gate. */ questions: z.array(TaskViewWaitQuestionWireSchema).nullish() });

export const TaskViewMoveWireSchema = loose({ who: z.string().nullish(), person: person.nullish(), role: z.string().nullish() });

const core = {
  stage: z.string().nullish(),
  /** One of the six status words (`TASK_VIEW_STATUS_KEYS`). */
  status: z.string().nullish(),
  /** Only with `done`: merged, answered or closed. */
  outcome: z.string().nullish(),
  /** One sentence, at most 140 characters, from Code's words table. Draw it as it is. */
  headline: z.string().nullish(),
  move: TaskViewMoveWireSchema.nullish(),
  /** The ONE primary action for this reader, if any. */
  action: TaskViewActionWireSchema.nullish(),
  /** At most two. */
  secondary: z.array(TaskViewActionWireSchema).nullish(),
  stop: TaskViewStopWireSchema.nullish(),
  wait: TaskViewWaitWireSchema.nullish(),
  /** False while no step has started yet (a first step is due, or the task waits for a machine): show "machine starting", not progress. Absent: this Code does not say. */
  firstStepStarted: z.boolean().nullish(),
  /** True while the task is Working but no step has started ("Starting"); it counts under Running. Absent: not starting, or this Code does not say. */
  starting: z.boolean().nullish(),
  /** The place in line while the task is queued (1 is next), with the sentence to show. */
  queue: loose({ place: z.number().nullish(), words: z.string().nullish() }).nullish(),
  /** Only while a plan waits on a company admin (it is over the company's spending limit for one task) and this reader is not an admin: `words` (draw as they are), `admins` (display names, at most five), `moreAdmins` ("and N more"), `adminsLine`, `taskLink` (for "Copy task link") and `lastRemindedAt`. The button is the offer `task.remind-admins`. */
  adminWait: loose({ words: z.string().nullish(), admins: z.array(z.string()).nullish(), moreAdmins: z.number().nullish(), adminsLine: z.string().nullish(), taskLink: z.string().nullish(), lastRemindedAt: z.string().nullish() }).nullish(),
};

/** What a work-list row carries of the view: the core, with the task's id and version. The row and the task page read the same status and headline. */
export const TaskRowViewWireSchema = loose({ id: z.string().nullish(), version: z.number().nullish(), ...core });
export type TaskRowViewWire = z.infer<typeof TaskRowViewWireSchema>;

/** The full view: the core and what the task record holds. `version` is the workflow's revision; trust the `ETag`, not the number, to know whether anything changed. */
export const TaskViewWireSchema = loose({
  id: z.string().nullish(), version: z.number().nullish(),
  project: loose({ id: z.string().nullish(), name: z.string().nullish() }).nullish(),
  source: loose({ kind: z.string().nullish(), link: z.string().nullish(), requestedBy: person.nullish() }).nullish(),
  /** The request as given, never rewritten. */
  asked: z.string().nullish(),
  title: z.string().nullish(),
  ...core,
  /**
   * The proof. `requirements` rows carry `state` (proven, not_proven, could_not_check, failed) and `reason`; `pictures` rows carry `page`, `before`, `after`, `consoleErrors` and `failedRequests` ({ before, after }) and, only where the browser run
   * recorded them, `signedInAs`, `bytes` ({ before, after }), `capturedAt` and `trace` ({ before, after } of console lines and requests). `summary` is the box: `counts` (total, proven, notProven, couldNotCheck, failed; total counts EVERY numbered line),
   * `changed` (what changed, when known), `safe` (why it is or is not safe to merge) and `tone` (safe, check, blocked), all built by Code from fixed parts.
   */
  proof: loose({ level: z.string().nullish(), requirements: z.array(z.unknown()).nullish(), checks: z.array(z.unknown()).nullish(), pictures: z.array(z.unknown()).nullish(), notChecked: z.array(z.unknown()).nullish(), candidate: z.unknown().nullish(),
    summary: loose({ counts: loose({ total: z.number().nullish(), proven: z.number().nullish(), notProven: z.number().nullish(), couldNotCheck: z.number().nullish(), failed: z.number().nullish() }).nullish(), changed: z.string().nullish(), safe: z.string().nullish(), tone: z.string().nullish() }).nullish() }).nullish(),
  /** `bySource`: what the task spent through each AI source (`source` id and `usd`), biggest first; absent where the ledger does not say. */
  cost: loose({ spentUsd: z.number().nullish(), limitUsd: z.number().nullish(), estimate: z.unknown().nullish(), bySource: z.array(loose({ source: z.string().nullish(), usd: z.number().nullish() })).nullish() }).nullish(),
  /**
   * Home's "needs you" item (only while the status is Needs you): `reason` is one fixed sentence on why it needs THIS reader. Exactly one of `actionId` (a low-risk move this reader may press from Home: a low-risk plan approve or a low-risk
   * merge; send it through the one task action door) or `href` (open the task, where the full card or proof is) is present.
   */
  needs: loose({ reason: z.string().nullish(), actionId: z.string().nullish(), actionLabel: z.string().nullish(), href: z.string().nullish(), /** A question row with fixed choices: the one question's choices and its id. */ options: z.array(loose({ id: z.string().nullish(), label: z.string().nullish() })).nullish(), questionId: z.string().nullish() }).nullish(),
  /** "Approved by <name>": who approved the plan, and when. Absent before approval and where the record does not say. */
  approvedBy: loose({ by: person.nullish(), at: z.string().nullish() }).nullish(),
  /** Who may decide the gate the task waits on, as one sentence naming roles. */
  deciders: z.string().nullish(),
  /** Present only while Merge is the move: the counts of requirements that couldn't be checked, are not proven or failed and the inputs the merge asks for (`accept_unchecked` tick, `failed_reason` text, same shape as `card.approval.fields`), with "Ask Rovara to fix" beside a failed one. */
  mergeApproval: loose({ couldNotCheck: z.number().nullish(), notProvenCount: z.number().nullish(), failed: z.number().nullish(), fields: z.array(loose({ id: z.string().nullish(), kind: z.string().nullish(), label: z.string().nullish(), required: z.boolean().nullish(), value: z.string().nullish(), min: z.number().nullish() })).nullish(), askToFix: TaskViewActionWireSchema.nullish() }).nullish(),
  prs: z.array(loose({ repo: z.string().nullish(), url: z.string().nullish(), number: z.number().nullish(), state: z.string().nullish(), checks: z.string().nullish() })).nullish(),
  proofHere: z.string().nullish(),
  updatedAt: z.string().nullish(),
  /** Whether THIS reader may message the task now. Absent: this Code does not say. */
  canMessage: z.boolean().nullish(),
  /** Whether Ask about this task is on for THIS reader now (the install answers an Ask and the reader may ask). Absent: this Code does not say. */
  canAsk: z.boolean().nullish(),
  /** Only while a grown change's higher-level reviews found problems: what they found (`level`, how many must be fixed, and the words kept of each: `review` code or security, `text`). Read-only. */
  growthFindings: loose({ level: z.string().nullish(), mustFix: z.number().nullish(), items: z.array(loose({ review: z.string().nullish(), text: z.string().nullish() })).nullish() }).nullish(),
  /**
   * The plan card, only while the task waits on the approval of its requirements, design or plan (`wait.code` PLAN_APPROVAL). `kind` is requirements, design or plan; `label`, `asked`, `willDo`, `title`, the `requirements` (each with its `how` sentence and
   * `baseExpectation`), the finished `rows` (changes, wontTouch, risk, cost), `nextStep` and `approval` (`needs_you`, or `waiting_on` with its sentence and no buttons) are Code's words: draw them as they are. Absent in every other state.
   */
  card: loose({
    kind: z.string().nullish(), label: z.string().nullish(), title: z.string().nullish(), asked: z.string().nullish(), willDo: z.string().nullish(),
    requirements: z.array(loose({ id: z.string().nullish(), text: z.string().nullish(), proof: z.string().nullish(), how: z.string().nullish(), baseExpectation: z.string().nullish(), countsWith: z.string().nullish(), noCheck: z.string().nullish(), subs: z.array(loose({ id: z.string().nullish(), text: z.string().nullish() })).nullish() })).nullish(),
    requirementsMore: z.number().nullish(), requirementsTotal: z.number().nullish(), files: z.array(z.string()).nullish(), filesMore: z.number().nullish(), wontTouch: z.array(z.string()).nullish(), notInPlan: z.array(z.string()).nullish(),
    risk: loose({ word: z.string().nullish(), reason: z.string().nullish() }).nullish(),
    limitUsd: z.number().nullish(), cost: loose({ lowUsd: z.number().nullish(), highUsd: z.number().nullish() }).nullish(), minutes: loose({ low: z.number().nullish(), high: z.number().nullish() }).nullish(),
    rows: loose({ changes: z.string().nullish(), wontTouch: z.string().nullish(), risk: z.string().nullish(), cost: z.string().nullish() }).nullish(),
    /** The plan check's result for this plan version: each line with `blocking`, and when it ran. Absent when nobody checked it. */
    planCheck: loose({ lines: z.array(loose({ text: z.string().nullish(), blocking: z.boolean().nullish() })).nullish(), ranAt: z.string().nullish() }).nullish(),
    nextStep: z.string().nullish(), characters: z.number().nullish(), fullCharacters: z.number().nullish(), tooBig: z.boolean().nullish(),
    /**
     * `state`: `needs_you` or `waiting_on`. `fields` (only for a reader who may approve): every input the approve door accepts for THIS plan, from the door's own list: `reason` and the `left_out_ack` / `limit_ack` ticks (required), and the two lists
     * `checks` ("Optional checks to run") and `trust_checks` ("Checks the plan check doubted: trust any of these"), each a `pick_many` with its `options` ({ value, label, selected }), never required; a `pick_many` is sent as the list of ticked values.
     */
    approval: loose({
      state: z.string().nullish(), waitingOn: z.string().nullish(),
      /** Who may decide this card, as one sentence. */
      canApprove: z.string().nullish(),
      /** False while a blocking plan-check line stands: Approve is not offered, "Ask for changes" is. */
      approveOffered: z.boolean().nullish(),
      fields: z.array(loose({ id: z.string().nullish(), kind: z.string().nullish(), label: z.string().nullish(), required: z.boolean().nullish(), value: z.string().nullish(), max: z.number().nullish(), min: z.number().nullish(), options: z.array(loose({ value: z.string().nullish(), label: z.string().nullish(), selected: z.boolean().nullish() })).nullish() })).nullish(),
    }).nullish(),
  }).nullish(),
  /** Why there is no `card` while the task waits on the approval of a document: one plain sentence to show, with the full plan to read. Absent when there is a card or nothing waits. */
  cardUnavailable: z.string().nullish(),
  /** The model each step ran on: `job`, its `label` ("Build") and `model` (the name the pull request prints), one per job. Absent when the task recorded no model choice. */
  steps: z.array(loose({ job: z.string().nullish(), label: z.string().nullish(), model: z.string().nullish() })).nullish(),
});
export type TaskViewWire = z.infer<typeof TaskViewWireSchema>;

/** `GET /v1/dev/tasks/{taskId}/view`: `{ view }`, or a `304` with no body when `If-None-Match` names the view's `ETag`. */
export const TaskViewReadSchema = loose({ view: TaskViewWireSchema.nullish() });
export type TaskViewRead = z.infer<typeof TaskViewReadSchema>;

/** The example answer of the view route (a stopped task whose reader may retry). */
export const TASK_VIEW_EXAMPLE = {
  view: {
    id: "11111111-1111-4111-8111-111111111111", version: 7, project: { id: "payments", name: "payments" }, source: { kind: "web", requestedBy: { id: "dev-1", name: "Ada" } },
    asked: "Add a retry to the payment webhook", title: "Retry the payment webhook", stage: "proof", status: "stopped", headline: "Stopped. The checks couldn't run.", move: { who: "you" },
    action: { id: "step.retry", label: "Retry", allowed: true }, secondary: [{ id: "task.close", label: "Close the task", allowed: true }],
    stop: { code: "CHECKS_COULD_NOT_RUN", params: {}, cause: "The checks couldn't run.", fixer: "requester", action: { id: "step.retry", label: "Retry", allowed: true } },
    proof: { level: "could_not_run", requirements: [], checks: [], pictures: [], notChecked: [] }, prs: [], proofHere: "", updatedAt: "2026-12-10T12:00:00.000Z", canMessage: true, firstStepStarted: true,
  },
} as const;

/**
 * ONE-PLAN 1210 (Code API 1.46): `POST /v1/dev/tasks/{taskId}/actions/{actionId}`, the ONE action door: a button of the view, pressed. `actionId` is the id of an action the view offered (the registry's own ids, `task-actions.ts`); a link action
 * (one with an `href`) is opened, never posted. Strict. `requestId` is the press (a double press acts once); `version` is the view's `version` the person saw (a task that has moved on since answers 409 with the current `version`; it is REQUIRED for `plan.approve`, `plan.request-changes`, `plan.reject` and `task.merge`, whose press with none is refused 4xx `TASK_ACTION_NEEDS_INPUT`, reason `needs_input`, nothing done);
 * `confirmed` is the person's yes to a move Code held for a confirmation (Code's first answer to such a press is `{ confirm, confirmDigest }`, with nothing done); the yes counts only with that `confirmDigest`
 * (a press that sends `confirmed` without it is answered with the confirm again). `values` is the move's form.
 */
export const TaskActionPressRequestSchema = z.object({
  requestId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu),
  version: z.number().int().nonnegative().optional(),
  confirmed: z.literal(true).optional(),
  /** The `confirmDigest` of the `{ confirm }` the person said yes to: a held move is made only on the confirm Code still shows (the heads of a merge, the risk of a plan); a different one is 409 with the new confirm. */
  confirmDigest: z.string().regex(/^[a-f0-9]{16,64}$/u).optional(),
  /** What the person gave in the move's form (a plan approval's reason, its run limit acceptance, the parts it leaves out, the checks): keyed by the form's field ids, a text or a list of chosen values. */
  values: z.record(z.string().min(1).max(220), z.union([z.string().max(3_000), z.array(z.string().max(200)).max(100)])).refine((values) => Object.keys(values).length <= 60, "too many values").optional(),
}).strict();
export type TaskActionPressRequest = z.infer<typeof TaskActionPressRequestSchema>;

/** The answer of the action door: the task's view as it is now for this reader, `{ confirm }` (a sentence; nothing was done) for a move that waits for the person's yes, or an empty object. */
export const TaskActionPressReadSchema = loose({ view: TaskViewWireSchema.nullish(), confirm: z.string().nullish(), confirmDigest: z.string().nullish(), confirmLines: loose({ title: z.string().nullish(), lines: z.array(z.string()).nullish(), button: z.string().nullish(), danger: z.boolean().nullish() }).nullish(),
  /** JOURNEY-CODE (Code API 1.48): the form the held move needs (Close with unpublished work: its `discard` choice), in the registry's field shapes; press again with `values` for the confirm of those values. */ fields: z.array(loose({ kind: z.string().nullish(), id: z.string().nullish(), label: z.string().nullish() })).nullish() });
export type TaskActionPressRead = z.infer<typeof TaskActionPressReadSchema>;

/** The example press of the action door, and its answer (the view of the example, after the retry). */
export const TASK_ACTION_PRESS_EXAMPLE = {
  request: { requestId: "33333333-3333-4333-8333-333333333333", version: 7 },
  response: { view: { ...TASK_VIEW_EXAMPLE.view, version: 8, status: "working", headline: "Rovara is working on it.", move: { who: "rovara" }, action: null, secondary: [], stop: null } },
  stale: { error: { code: "TASK_ACTION_STALE", message: "This task has moved on. Refresh to see where it stands.", reason: "stale", writes: "none", version: 8 } },
} as const;
