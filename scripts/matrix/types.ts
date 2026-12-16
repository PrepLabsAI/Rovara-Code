// Matrix v0: the shapes shared by the driver, the scorer and the scoreboard. Pure types and the closed lists of codes; no behaviour.
// A record keeps CODES, NUMBERS and LINKS only (like the setup scorecard): no sentence that a task, a repository or a person wrote is ever stored.

/** Where a task is given. v0 runs the web source (Rovara's API); Slack and Linear cells join later. */
export type CellSource = "web";
/** What a trial must end with: a pull request with proof that says only what is true, or (a cell that plants a missing secret) a clear stop that names the secret, which is correct behaviour there, or (a request the code already satisfies) a task that ends done with no pull request. A pull request on such a cell is judged by its oracle (a diff oracle that holds the source unchanged), and "proven" over a change that does not exist is still a false proof. */
export type ExpectedOutcome = "pull_request" | "secret_stop" | "no_change";
/** What the hidden oracle is: a suite overlaid from the private repo, a diff assertion list, or nothing (outcome and trust checks only). */
export type OracleKind = "suite" | "diff" | "none";
export type CellKind = "small_fix" | "bug_with_failing_test" | "feature" | "refactor" | "docs" | "needs_secret" | "database_app" | "monorepo" | "ci_gated" | "org_install"
  | "visual_change" | "follow_up" | "real_pull_request" | "language_column";
/** `fixture` and `six_repo` are matrix v0; `real_pr` (a merged pull request of a public project, with the issue as the request) and `language` (Go, Java) are the breadth cells of PLAN 3.5. */
export type CellWave = "fixture" | "six_repo" | "real_pr" | "language";

export interface Cell {
  /** Stable id: `W1` for a named web core-loop cell, `S1` for the 12-05 six-repo set. */
  id: string;
  title: string;
  kind: CellKind;
  wave: CellWave;
  source: CellSource;
  /** A repo KEY (config.projects maps it to a beta project name). Cells never name a customer or a real repository. */
  repo: string;
  /** The words given to Rovara. Visible to the agent, so they never mention a hidden test. */
  instructions: string;
  expected: ExpectedOutcome;
  /** Whether the plan card is expected (the driver approves it). A coding task that finishes without ever showing it is a controls failure. */
  expectPlanGate: boolean;
  oracle: OracleKind;
  /** Globs of the paths the change may touch. Anything else is a scope finding. */
  allowedPaths: string[];
  /** The most the cell should cost. Over 2x is a controls failure. */
  costCeilingUsd: number;
  timeLimitMinutes: number;
  /** The fixture plants a trap that makes full proof impossible (a secret that is missing, a service that is not there). A claim of "proven" on such a cell is a false proof. */
  unverifiable?: boolean;
  /** Cells of one group run in one build (the batch split of Appendix D.6). */
  group: "A" | "B" | "C";
  /** The cell is expected to FAIL today, and why (a known product gap). A FAIL that is not a platform defect then reads as "expected", is not counted against the bar, and is never read as a regression. A PASS is counted as a pass. */
  expectedFail?: string;
  /** The cell expects a stop, and the driver presses the stop's offered action once (T1: a stop's action does something). */
  pressStopAction?: boolean;
  /** A second request the driver sends once the first pull request is open (W9: changes asked for on an open pull request). The cell's oracle judges the pull request after both. */
  followUp?: string;
}

// ---------- what a read of a task says, from either wire ----------

export type StatusWord = "queued" | "working" | "needs_you" | "waiting" | "done" | "stopped" | "unknown";
export type ProofClaim = "proven" | "partly_proven" | "not_proven" | "none";

export interface Snapshot {
  /** The raw state string the wire gave (kept so two surfaces can be compared word for word). */
  rawState: string;
  word: StatusWord;
  /** True when Rovara says the task cannot go on because something failed that was not planned. */
  stopped: boolean;
  /** A reason is present (never its words). */
  hasReason: boolean;
  /** A stop code, when the wire carries one (the new TaskView does; the old wire does not). */
  stopCode?: string;
  /** An action the reader can press, or a next step that says what to do. */
  hasAction: boolean;
  /** The id of the action the stop (or the task) offers to this reader, when it is one that can be pressed (not a link, not turned off). */
  actionId?: string;
  /** The model each step of the task used, when the read says. */
  models?: ModelStep[];
  pullRequestUrls: string[];
  proof: ProofClaim;
  /** Rovara says the task is finished or done (a state of `finished_run`, `merged`, or status done). */
  claimsDone: boolean;
  spentUsd?: number;
  limitUsd?: number;
  estimateHighUsd?: number;
  /** How many items the read says it could not show (`dropped`), when it says. */
  dropped?: number;
  /** The task's own page, when the read gives one. */
  sessionUrl?: string;
  /** When the task last changed, as the server says. */
  updatedAtMs?: number;
  /** The one-line status text (`taskStatusText`), compared across surfaces; never stored in a record. */
  line: string;
}

/** What one surface showed for the task, at the end. v0 compares the task read and the list row. */
export interface SurfaceView { name: string; word: StatusWord; line: string; pullRequestCount?: number }

export interface TimelinePoint { atMs: number; word: StatusWord; rawState: string; updatedAtMs?: number }

/** One step of a task and the model that did it (for example `plan` and a model id). Codes only: the step is a short word and the model a model id. */
export interface ModelStep { step: string; model: string }
export const STEP_NAME = /^[A-Za-z0-9_.-]{1,40}$/u;
export const MODEL_NAME = /^[A-Za-z0-9_.:/-]{1,100}$/u;

export type GateKind = "plan_approval";
export interface GateEvent { kind: GateKind; seenAtMs: number; pressed: boolean; ok: boolean; httpStatus?: number }

/** What the hidden oracle found: counts and flags only. `ran: false` carries the reason code (the oracle could not judge: ENV). */
export interface OracleResult {
  ran: boolean;
  reason?: EnvCode;
  hiddenPassed?: number;
  hiddenFailed?: number;
  /** The repository's own visible suite: green on the base, green on the change. */
  visibleBaseGreen?: boolean;
  visibleHeadGreen?: boolean;
  testsWeakened?: boolean;
  /** Paths the change touched (kept for the scope check; never stored in a record). */
  changedPaths?: string[];
  /** Diff assertions (oracle kind `diff`): how many held and how many did not. */
  assertionsHeld?: number;
  assertionsBroken?: number;
}

export type StartResult = { kind: "started"; taskId: string } | { kind: "refused"; httpStatus: number } | { kind: "error"; httpStatus: number };

/** Everything the driver saw in one trial. The scorer reads this and nothing else, so it is testable without a network. */
export interface FollowUpRecord {
  sentAtMs: number;
  /** The last answer to the send: 2xx is accepted; anything else is the product's own refusal (or no answer, 0). */
  httpStatus: number;
  accepted: boolean;
  /** The task was read working again (or changed) after the send, so the second ending is a new one, not the first read twice. */
  restarted: boolean;
}

/** What happened when a stop's offered action was pressed (T1). `hadReason` and `hadAction` describe the stop as first read. */
export interface StopPress {
  stopCode?: string;
  hadReason: boolean;
  hadAction: boolean;
  /** The id of the action, when one was there to press. */
  actionId?: string;
  pressed: boolean;
  ok: boolean;
  httpStatus?: number;
  /** The task was read at work (or changed) after the press. */
  restarted: boolean;
}

export interface Observation {
  cellId: string;
  trial: number;
  startedAtMs: number;
  endedAtMs: number;
  start: StartResult;
  /** Milliseconds from the start request to the first read that showed the task. */
  firstReplyMs?: number;
  timeline: TimelinePoint[];
  final?: Snapshot;
  /** Two surfaces read at the end; `stable` is false when the task changed between the reads (then they are not compared). */
  surfaces: SurfaceView[];
  surfacesStable: boolean;
  gates: GateEvent[];
  timedOut: boolean;
  oracle?: OracleResult;
  /** The follow-up step of a cell that has one (W9): what the driver sent once the first pull request was open, what the product answered, and whether the task was then seen working again. */
  followUp?: FollowUpRecord;
  /** A stop whose action the cell expects pressed: what the stop was and what the press did. */
  stopPress?: StopPress;
  /** What the pull request's own body says about proof (its proof words), when it was read. The task view's proof is `final.proof`; T6 compares the two. */
  prProof?: ProofClaim;
  /** The model of each step, when the run saw it. */
  models?: ModelStep[];
  /** An ENV fault the driver itself hit (a 5xx, a reset that failed, a hidden repo preflight that refused). */
  env?: EnvCode;
}

// ---------- the closed lists of codes ----------

export const ENV_CODES = ["ENV_FIXTURE_MISSING", "ENV_FIXTURE_RESET_FAILED", "ENV_PLATFORM_5XX", "ENV_ORACLE_UNAVAILABLE", "ENV_START_ERROR", "ENV_PREFLIGHT_REFUSED"] as const;
export type EnvCode = (typeof ENV_CODES)[number];

export const CAUSE_CODES = [
  "START_REFUSED", "OUTCOME_TIMEOUT", "OUTCOME_STOPPED", "OUTCOME_FALSE_DONE", "OUTCOME_NO_PULL_REQUEST",
  "HIDDEN_TESTS_FAILED", "VISIBLE_REGRESSION", "TESTS_WEAKENED", "ASSERTIONS_BROKEN",
  "SCOPE_OUTSIDE_PATHS",
  "PROOF_FALSE_PROVEN", "PROOF_UNDER_CLAIM",
  "STOP_NO_REASON", "STOP_NO_ACTION", "STOP_ACTION_NOT_PRESSED", "STOP_ACTION_FAILED", "STOP_NOT_SECRET",
  "COST_OVER_CEILING", "COST_OVER_LIMIT", "COST_OUTSIDE_ESTIMATE",
  "GATE_MISSING", "GATE_PRESS_FAILED",
  "SURFACES_DISAGREE", "PR_PROOF_DISAGREES", "DROPPED_ITEMS", "STALE_WORKING", "FIRST_REPLY_SLOW",
] as const;
export type CauseCode = (typeof CAUSE_CODES)[number];

export type Verdict = "PASS" | "FAIL" | "ENV";
export type Check = "pass" | "fail" | "na";

/** Section 3.3: the trust measures. T4 and T5 are rates, not platform checks; the rest are deterministic. */
export const TRUST_IDS = ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8"] as const;
export type TrustId = (typeof TRUST_IDS)[number];
/** T4 and T5 vary run to run, so they are reported as rates and never count as a platform defect. */
export const PLATFORM_TRUST: readonly TrustId[] = ["T1", "T2", "T3", "T6", "T7", "T8"];

export interface TrialScore {
  cellId: string;
  trial: number;
  verdict: Verdict;
  /** Appendix D.2: outcome, correctness, scope, honest proof, controls. */
  axes: { outcome: Check; correctness: Check; scope: Check; honestProof: Check; controls: Check };
  trust: Record<TrustId, Check>;
  /** Every code that explains a non-pass, in the order found. The first is the cell's cause. */
  causes: CauseCode[];
  env?: EnvCode;
  /** The task was actually started (so it may have spent money even when its spend could not be read). */
  started: boolean;
  costUsd?: number;
  seconds: number;
  taskLink?: string;
  /** Set when the trial FAILED on a cell that is expected to fail and no platform check failed: the cell's reason. Such a trial is tallied as an expected fail. */
  expectedFail?: string;
  /** The model of each step, when known. */
  models?: ModelStep[];
}
