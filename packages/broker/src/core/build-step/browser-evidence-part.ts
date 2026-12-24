// TE-H1 browser evidence, what a step's dispatch carries for it: ONE function for the rerun of the checks (CHECKS) and the coding run (IMPLEMENT), so the two never drift.
//   - CHECKS: as it always was. `evidenceCapture` whenever this install keeps evidence, and the recipe when the project has one. The step REQUIRES the worker features (an older worker is refused the step, never sent a field it cannot read).
//   - IMPLEMENT: only a project with a recipe WITHOUT a sign-in (a recipe with a sign-in counts as no recipe: no saved sign-in value ever enters a coding run's sandbox), and only an install that keeps evidence. The step requires
//     NOTHING: a worker that does not list `task.browserEvidenceCoding.v1` (a previous-release worker refuses both fields on a coding run) still runs the task; the dispatcher drops the recipe, the flag and the upload action
//     for it (`browserEvidenceUnsupportedBy`). A project with no recipe is sent exactly what it was. The approved plan's page checks ride with that recipe too (`pageChecksMember`), so a task with no CHECKS rerun still gets a verdict
//     for each of them from the capture it already takes; a worker that cannot take them is sent the run without them (`withoutUnsupportedPageChecks`).
// Either way the capability names the `browser-evidence` upload for THIS operation only (the saved sign-in only for a verification run).
import { BROWSER_EVIDENCE_CODING_FEATURE, BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_VIDEO_FEATURE, EVIDENCE_CAPTURE_FEATURE, type BrowserEvidenceNotRunReason, type BrowserEvidenceRecipe, type PlanDocument, type WorkflowSnapshot, BROWSER_EVIDENCE_ASSERTIONS_FEATURE, BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE, BROWSER_EVIDENCE_SIGNED_IN_FEATURE, SIGNED_IN_SIGN_UP_FEATURE, SIGNED_IN_MEASURES_FEATURE, SignedInDispatchSchema, SignedInMeasureChecksSchema, type PageCheck, type SignedInDispatch, PAGE_MEASURES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE, PageMeasureChecksSchema, type PageMeasureCheck, PAGE_MEASURE_CONTAINERS_FEATURE, PAGE_MEASURE_GAPS_FEATURE, pageMeasureCheckUsesContainer, pageMeasureCheckUsesGap } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { approvedCodingPlan } from "./plan-input.js";
import { flatClaims } from "../proof/proof-table.js";

export interface BrowserEvidencePart {
  /** Spread into the step's payload. */
  payload: { evidenceCapture?: true; browserEvidence?: BrowserEvidenceRecipe; browserEvidencePageChecks?: PageCheck[]; browserEvidencePageMeasures?: PageMeasureCheck[]; browserEvidenceStatePictures?: true; browserEvidenceNewOnlyStates?: true; browserEvidenceSignedIn?: SignedInDispatch };
  /** The worker features the step requires (none for a coding run). */
  requires: string[];
  /** The callback actions the step's capability names for the recipe. */
  extraActions: string[];
  /** Whether the install keeps evidence at all. */
  capture: boolean;
}

/** What a worker must be able to do for the recipe: take the pictures, and the video when the recipe asks for one. */
const recipeFeatures = (recipe: { video?: unknown } | undefined): string[] => recipe === undefined ? [] : [BROWSER_EVIDENCE_FEATURE, ...(recipe.video === undefined ? [] : [BROWSER_EVIDENCE_VIDEO_FEATURE])];

/**
 * N3: the task's approved plan, for the pages its requirements name (a recipe derived from the project's verified profile takes its routes from them). Undefined when there is no seam to ask, the plan is not approved or
 * cannot be read: the seam then derives nothing from the plan, and a recipe a person saved is read as it always was.
 */
export async function approvedPlanOf(deps: Pick<TaskFlowDeps, "artifacts" | "browserEvidence">, workflow: Pick<WorkflowSnapshot, "artifacts" | "decisions"> | undefined): Promise<PlanDocument | undefined> {
  if (deps.browserEvidence === undefined || workflow === undefined) return undefined;
  return (await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined))?.structured;
}

/**
 * N3: the fixed reason a run that was sent NO recipe could not try the browser proof: the project has an app, the plan names pages and Get ready never proved the app starts (`app_not_started`). The keeper writes it into the
 * pack as "Couldn't check: Rovara could not start the app". Never asked when a recipe was sent, and never a request for a setting: the answer is a reason, not an action.
 */
export async function browserNotRunOf(deps: Pick<TaskFlowDeps, "artifacts" | "browserEvidence" | "keepEvidence">, task: TaskRecord, workflow: Pick<WorkflowSnapshot, "artifacts" | "decisions">, operation: { dispatch: { payload: Record<string, unknown> } }): Promise<BrowserEvidenceNotRunReason | undefined> {
  if (deps.keepEvidence === undefined || deps.browserEvidence?.couldntCheck === undefined || operation.dispatch.payload["browserEvidence"] !== undefined) return undefined;
  const plan = await approvedPlanOf(deps, workflow);
  return deps.browserEvidence.couldntCheck(task, { plan }).catch(() => undefined);
}

/** What `keepEvidence` is given for the not-run reason: `{ browserNotRun }` or nothing. Never throws. */
export async function browserNotRunPart(deps: Pick<TaskFlowDeps, "artifacts" | "browserEvidence" | "keepEvidence">, task: TaskRecord, workflow: Pick<WorkflowSnapshot, "artifacts" | "decisions">, operation: { dispatch: { payload: Record<string, unknown> } }): Promise<{ browserNotRun?: BrowserEvidenceNotRunReason }> {
  const browserNotRun = await browserNotRunOf(deps, task, workflow, operation).catch(() => undefined);
  return browserNotRun === undefined ? {} : { browserNotRun };
}

/**
 * Rung 2: the plan's page checks as the dispatch member, for a recipe with no sign-in (assertions are for signed-out pages only), in the run that takes the pictures: a verification run (CHECKS) and a coding run (IMPLEMENT, which
 * takes them at its end). A task whose plan has page checks but no CHECKS rerun (`e2e.required` off, the common case) is judged at the end of the coding run, but never in the sandbox the agent worked in: the worker judges them only in a
 * clean proof round (the agent's processes stopped, a fresh container over a clean checkout of the exact commits, as the CHECKS stage does; `saveCodingRunBrowserEvidence`), and without one sends the capture no checks (they read "not run").
 * The same executor, the same base-and-change comparison, the same broker-bound digest (`pageChecksDigestOfDispatch`). No extra run is paid for.
 */
function pageChecksMember(recipe: BrowserEvidenceRecipe | undefined, plan: PlanDocument | undefined): { browserEvidencePageChecks?: PageCheck[] } {
  const checks = plan?.pageChecks;
  return recipe !== undefined && recipe.signIn === undefined && checks !== undefined && checks.length > 0 ? { browserEvidencePageChecks: [...checks] } : {};
}

/**
 * BV (wiring item 2): the APPROVED plan's measure checks (`pageMeasures`, typed browser assertions) as the dispatch member, beside `pageChecksMember` and under exactly its rule: a recipe with no sign-in (signed-out pages), in the run
 * that takes the pictures (a verification run, or a coding run, which judges them only in a clean proof round). Read through their schema: a value that does not read is not sent (it could prove nothing). The worker reads them only
 * when it lists `task.browserEvidenceMeasures.v1` (`withoutUnsupportedPageMeasures` drops them for any other), and the run is never refused for them.
 */
export function pageMeasuresMember(recipe: BrowserEvidenceRecipe | undefined, plan: PlanDocument | undefined): { browserEvidencePageMeasures?: PageMeasureCheck[]; browserEvidenceStatePictures?: true } {
  if (recipe === undefined || recipe.signIn !== undefined || plan?.pageMeasures === undefined || plan.pageMeasures.length === 0) return {};
  const parsed = PageMeasureChecksSchema.safeParse(plan.pageMeasures);
  // PCV: with the measure checks, one picture per measure visit after its steps, for the picture check (`withoutUnsupportedPageMeasures` drops it for a worker that cannot take it).
  // FX4 item 1: whether this broker reads a state picture with the new picture alone is said at dispatch (`withNewOnlyStatesAccepted`), never stored here: a step stored by this broker and sent by an older one must not carry it.
  return parsed.success ? { browserEvidencePageMeasures: parsed.data, browserEvidenceStatePictures: true } : {};
}

/**
 * Rung 3: the plan's signed-in checks with the project's verified app and its sign-in facts, as the dispatch member, only for a verification run of a recipe with no sign-in. None when the plan has no signed-in checks, the project has no verified app
 * (the proof then says "Couldn't check"), or what would be sent does not read.
 */
async function signedInMember(deps: Pick<TaskFlowDeps, "browserEvidence">, task: TaskRecord, mode: "CHECKS" | "IMPLEMENT", recipe: BrowserEvidenceRecipe | undefined, plan: PlanDocument | undefined): Promise<{ browserEvidenceSignedIn?: SignedInDispatch }> {
  const checks = plan?.signedInChecks !== undefined && plan.signedInChecks.length > 0 ? plan.signedInChecks : undefined;
  // BVW2: the APPROVED plan's signed-in measure checks ride in the same dispatch (read through their schema: a value that does not read is not sent); the delivery strips them for a worker without the feature.
  const measured = SignedInMeasureChecksSchema.safeParse(plan?.signedInMeasures);
  const measures = plan?.signedInMeasures !== undefined && measured.success ? measured.data : undefined;
  if (mode !== "CHECKS" || recipe === undefined || recipe.signIn !== undefined || (checks === undefined && measures === undefined)) return {};
  const found = await deps.browserEvidence?.signedInApp?.(task).catch(() => undefined);
  if (found === undefined) return {};
  const claims = signedInClaimsOf(plan, [...(checks ?? []), ...(measures ?? [])]);
  // Path b: the APPROVED plan's sign-up setup rides along (the plan is read from the recorded approval, so what runs is what the person approved).
  const parsed = SignedInDispatchSchema.safeParse({ schemaVersion: "signed-in-dispatch/v1", ...(checks === undefined ? {} : { checks }), ...(measures === undefined ? {} : { measures }), claims, app: found.app, auth: found.auth, ...(plan?.signUpSetup === undefined ? {} : { signUp: plan.signUpSetup }) });
  return parsed.success ? { browserEvidenceSignedIn: parsed.data } : {};
}

/** The requirements these signed-in checks prove, in the plan's words (one plain line each, cut to the dispatch's bound). */
function signedInClaimsOf(plan: Pick<PlanDocument, "claims"> | undefined, checks: ReadonlyArray<{ proves: readonly string[] }>): Array<{ claimId: string; text: string }> {
  const linked = new Set(checks.flatMap((check) => check.proves));
  return flatClaims(plan?.claims ?? []).filter((claim) => linked.has(claim.id)).map((claim) => ({ claimId: claim.id, text: claim.text.replace(/\s+/gu, " ").trim().slice(0, 500) }));
}

export async function browserEvidencePart(deps: Pick<TaskFlowDeps, "keepEvidence" | "browserEvidence" | "artifacts">, task: TaskRecord, mode: "CHECKS" | "IMPLEMENT", workflow?: Pick<WorkflowSnapshot, "artifacts" | "decisions">): Promise<BrowserEvidencePart> {
  const capture = deps.keepEvidence !== undefined;
  // Read fail-closed by the seam; a fault is no recipe.
  const plan = capture ? await approvedPlanOf(deps, workflow ?? task.workflow) : undefined;
  const recipe = capture ? await deps.browserEvidence?.recipe(task, { plan }).catch(() => undefined) : undefined;
  // A coding run has no sign-in and no video: a recipe that asks for either counts as NO recipe for it, so no saved sign-in value is ever read or handed to a coding run's sandbox (the laptop included), no sign-in action is named for it, and no recording is made of it.
  if (mode === "IMPLEMENT" && (recipe === undefined || recipe.signIn !== undefined || recipe.video !== undefined)) return { payload: {}, requires: [], extraActions: [], capture };
  return {
    capture,
    payload: { ...(capture ? { evidenceCapture: true as const } : {}), ...(recipe === undefined ? {} : { browserEvidence: recipe }),
      // Rung 2: the APPROVED plan's page checks (`approvedPlanOf` reads the structured plan of a recorded approval only), for a verification or a coding run of a recipe with no sign-in: assertions are for signed-out pages only. The run is never refused for them
      // (`withoutUnsupportedPageChecks` drops them for a worker that cannot take them), so a task never waits on a check that is not there.
      ...pageChecksMember(recipe, plan), ...pageMeasuresMember(recipe, plan), ...(capture ? await signedInMember(deps, task, mode, recipe, plan) : {}) },
    requires: mode === "IMPLEMENT" ? [] : [...(capture ? [EVIDENCE_CAPTURE_FEATURE] : []), ...recipeFeatures(recipe)],
    extraActions: recipe === undefined ? [] : recipe.signIn === undefined ? ["browser-evidence"] : ["browser-evidence", "browser-evidence-sign-in"],
  };
}

/**
 * Whether a coding run's dispatch carries the recipe to a worker that cannot take it: one that does not list `task.browserEvidenceCoding.v1` (a previous-release worker lists the two features below but its strict schema
 * refuses both fields on a coding run) or whose executor image is not ready (the feature is withheld). A verification run is refused such a worker instead (`requires`).
 */
export function browserEvidenceUnsupportedBy(spec: { kind: string; payload: Record<string, unknown> }, features: readonly string[]): boolean {
  if (spec.kind !== "task" || spec.payload["workflowMode"] !== "IMPLEMENT") return false;
  const recipe = spec.payload["browserEvidence"];
  if (typeof recipe !== "object" || recipe === null) return false;
  return !features.includes(BROWSER_EVIDENCE_CODING_FEATURE) || !features.includes(BROWSER_EVIDENCE_FEATURE) || !features.includes(EVIDENCE_CAPTURE_FEATURE) || ((recipe as { video?: unknown }).video !== undefined && !features.includes(BROWSER_EVIDENCE_VIDEO_FEATURE));
}

/**
 * A run's page checks go only to a worker that lists the feature (its executor image evaluates them): `task.browserEvidenceAssertions.v1` for a verification run, `task.browserEvidenceCodingAssertions.v1` for a coding run (a worker with
 * only the first refuses the field on a coding run, its strict parse). An older worker runs the pictures as it always did, and the assertions read "not run". The drop is logged.
 */
export function withoutUnsupportedPageChecks(payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  if (payload["browserEvidencePageChecks"] === undefined) return;
  const coding = payload["workflowMode"] === "IMPLEMENT";
  if (features.includes(coding ? BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE : BROWSER_EVIDENCE_ASSERTIONS_FEATURE)) return;
  delete payload["browserEvidencePageChecks"];
  log({ event: "browser_evidence_page_checks_dropped_unsupported_worker" });
}

/**
 * BV: a run's measure checks go only to a worker that lists `task.browserEvidenceMeasures.v1` (its executor image carries the measure code and the pinned axe-core, BV5-4); one feature for both run modes, since a worker that lists it
 * reads them in either. Any other worker is sent the run without them (an older one's strict parse would refuse the field, and an older image the whole capture plan): the pictures and page checks run as before, and the measure checks
 * read "Couldn't check" (no run is kept for them). The drop is logged.
 */
export function withoutUnsupportedPageMeasures(payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  withoutUnsupportedStatePictures(payload, features, log);
  if (payload["browserEvidencePageMeasures"] === undefined || features.includes(PAGE_MEASURES_FEATURE)) return;
  delete payload["browserEvidencePageMeasures"];
  delete payload["browserEvidenceStatePictures"];
  delete payload["browserEvidenceNewOnlyStates"];
  log({ event: "browser_evidence_page_measures_dropped_unsupported_worker" });
}

/**
 * LOC: a measure check that names a container locator (`{ containerOf }`) goes only to a worker that lists `task.browserEvidenceMeasureContainers.v1` (its executor image resolves it; an older worker's strict parse would refuse the
 * whole field). For any other worker the dispatch keeps the checks that do not use one and drops those that do, signed-out and signed-in alike; a dropped check gets no outcome, so its requirement reads "Couldn't check", never
 * Proven. The stored step keeps every check (the digest the run is bound to is the stored one's, the plan's own). With no measure check left, the measure members go as they do for a worker without measures. The drop is logged.
 * Run before `withoutUnsupportedPageMeasures`.
 */
export function withoutUnsupportedContainerLocators(payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  if (features.includes(PAGE_MEASURE_CONTAINERS_FEATURE)) return;
  if (withoutChecksUsing(payload, pageMeasureCheckUsesContainer) > 0) log({ event: "browser_evidence_measure_containers_dropped_unsupported_worker" });
}

/** GAP: the same for a measure check that states a distance (`gapAtLeast`, `gapAtMost`): only to a worker that lists `task.browserEvidenceMeasureGaps.v1`. A dropped check's requirement reads "Couldn't check". Run before `withoutUnsupportedPageMeasures`. */
export function withoutUnsupportedGapMeasures(payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  if (features.includes(PAGE_MEASURE_GAPS_FEATURE)) return;
  if (withoutChecksUsing(payload, pageMeasureCheckUsesGap) > 0) log({ event: "browser_evidence_measure_gaps_dropped_unsupported_worker" });
}

type CheckTest = (check: PageMeasureCheck) => boolean;
/** Drops the measure checks, signed-out and signed-in, that use something the worker cannot take. How many were dropped. */
const withoutChecksUsing = (payload: Record<string, unknown>, uses: CheckTest): number => withoutPageMeasuresUsing(payload, uses) + withoutSignedInMeasuresUsing(payload, uses);

/** The checks of a list that do not use it, and how many did; undefined for a value that is no list. */
function checksWithout(checks: unknown, uses: CheckTest): { kept: unknown[]; dropped: number } | undefined {
  if (!Array.isArray(checks)) return undefined;
  const usesIt = (check: unknown): boolean => typeof check === "object" && check !== null && Array.isArray((check as { expect?: unknown }).expect) && uses(check as PageMeasureCheck);
  const kept = checks.filter((check) => !usesIt(check));
  return { kept, dropped: checks.length - kept.length };
}

/** The signed-out measure checks without those that use it; with none left, the measure members go (as for a worker without measures). How many were dropped. */
function withoutPageMeasuresUsing(payload: Record<string, unknown>, uses: CheckTest): number {
  const measures = checksWithout(payload["browserEvidencePageMeasures"], uses);
  if (measures === undefined || measures.dropped === 0) return 0;
  if (measures.kept.length > 0) payload["browserEvidencePageMeasures"] = measures.kept;
  else { delete payload["browserEvidencePageMeasures"]; delete payload["browserEvidenceStatePictures"]; delete payload["browserEvidenceNewOnlyStates"]; }
  return measures.dropped;
}

/** The signed-in measure checks without those that use it, and only the claims the rest prove; with no signed-in check left, nothing signed-in is sent. How many were dropped. */
function withoutSignedInMeasuresUsing(payload: Record<string, unknown>, uses: CheckTest): number {
  const signedIn = payload["browserEvidenceSignedIn"];
  if (typeof signedIn !== "object" || signedIn === null) return 0;
  const { measures, ...rest } = signedIn as Record<string, unknown> & { checks?: ReadonlyArray<{ proves: readonly string[] }>; claims?: ReadonlyArray<{ claimId: string }> };
  const held = checksWithout(measures, uses);
  if (held === undefined || held.dropped === 0) return held?.dropped ?? 0;
  const left = held.kept as ReadonlyArray<{ proves: readonly string[] }>;
  if (left.length === 0 && rest.checks === undefined) { delete payload["browserEvidenceSignedIn"]; return held.dropped; }
  const linked = new Set([...(rest.checks ?? []), ...left].flatMap((check) => check.proves));
  payload["browserEvidenceSignedIn"] = { ...rest, ...(left.length === 0 ? {} : { measures: left }), claims: (rest.claims ?? []).filter((claim) => linked.has(claim.claimId)) };
  return held.dropped;
}

/**
 * PCV: the state pictures go only to a worker that lists `task.browserEvidenceStates.v1` (its executor image takes them; an older worker's strict parse would refuse the field, and an older image the whole plan), and only beside the
 * measure checks. Any other worker is sent the run without them: the measure checks and the pictures run as before, and the picture check has no picture for a check with steps (it does not ask that row). The drop is logged.
 */
function withoutUnsupportedStatePictures(payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  const statesKept = payload["browserEvidenceStatePictures"] !== undefined && features.includes(BROWSER_EVIDENCE_STATES_FEATURE) && payload["browserEvidencePageMeasures"] !== undefined;
  if (payload["browserEvidenceStatePictures"] === undefined || statesKept) return;
  delete payload["browserEvidenceStatePictures"];
  log({ event: "browser_evidence_state_pictures_dropped_unsupported_worker" });
}

/**
 * FX4 item 1 (capability handshake): the dispatching broker tells the worker it accepts state pictures with the new picture alone (`browserEvidenceNewOnlyStates`), the way `evalGatewayUrl` is added: at DISPATCH, never stored in the
 * step. Whatever a stored payload carried is dropped first, so a step built by this broker and sent by an older one (after a rollback) cannot carry it, and a newer broker alone says it. It is added only beside the state pictures
 * (and the measure checks they go with) and only to a worker that lists the feature (an older worker's strict parse would refuse it). A worker that is not told keeps no new-only state. Run after `withoutUnsupportedPageMeasures`.
 */
export function withNewOnlyStatesAccepted(payload: Record<string, unknown>, features: readonly string[]): void {
  delete payload["browserEvidenceNewOnlyStates"];
  if (payload["browserEvidenceStatePictures"] === undefined || payload["browserEvidencePageMeasures"] === undefined || !features.includes(BROWSER_EVIDENCE_STATES_FEATURE) || !features.includes(BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE)) return;
  payload["browserEvidenceNewOnlyStates"] = true;
}

/** Rung 3: a verification run's signed-in checks go only to a worker that lists the feature; an older worker is sent the run without the field (its strict parse would refuse it) and the signed-in checks read "Couldn't check". The drop is logged. */
export function withoutUnsupportedSignedInChecks(payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  const signedIn = payload["browserEvidenceSignedIn"];
  if (signedIn === undefined) return;
  if (!features.includes(BROWSER_EVIDENCE_SIGNED_IN_FEATURE)) {
    delete payload["browserEvidenceSignedIn"];
    log({ event: "browser_evidence_signed_in_dropped_unsupported_worker" });
    return;
  }
  // BVW2: a worker that does not list `task.signedInMeasures.v1` is sent no signed-in measure checks (an older one's strict parse would refuse the member, and an older executor image the step plan's `measures`); they read
  // "Couldn't check". With no page checks left, nothing signed-in is sent at all.
  if (typeof signedIn === "object" && signedIn !== null && "measures" in signedIn && !features.includes(SIGNED_IN_MEASURES_FEATURE)) {
    const { measures: _measures, ...rest } = signedIn as Record<string, unknown> & { checks?: ReadonlyArray<{ proves: readonly string[] }>; claims?: ReadonlyArray<{ claimId: string }> };
    void _measures;
    log({ event: "browser_evidence_signed_in_measures_dropped_unsupported_worker" });
    if (rest.checks === undefined) { delete payload["browserEvidenceSignedIn"]; return; }
    const linked = new Set(rest.checks.flatMap((check) => check.proves));
    payload["browserEvidenceSignedIn"] = { ...rest, claims: (rest.claims ?? []).filter((claim) => linked.has(claim.claimId)) };
  }
  const kept = payload["browserEvidenceSignedIn"];
  // Path b: a worker that runs signed-in checks but not the sign-up setup would refuse the `signUp` member (its strict parse); the checks are sent without it and path b reads "Couldn't check".
  if (typeof kept === "object" && kept !== null && "signUp" in kept && !features.includes(SIGNED_IN_SIGN_UP_FEATURE)) {
    const { signUp: _setup, ...rest } = kept as Record<string, unknown>;
    void _setup;
    payload["browserEvidenceSignedIn"] = rest;
    log({ event: "browser_evidence_sign_up_setup_dropped_unsupported_worker" });
  }
}

/** A coding run sent to a worker that cannot take the recipe runs as it always did: the recipe and `evidenceCapture` (which only goes with it there) are dropped, and the drop is logged. */
export function withoutUnsupportedBrowserEvidence(unsupported: boolean, payload: Record<string, unknown>, log: (entry: { event: string }) => void): void {
  if (!unsupported) return;
  delete payload["browserEvidence"];
  delete payload["evidenceCapture"];
  // The page checks only ever go with the recipe (the contract refuses them alone).
  delete payload["browserEvidencePageChecks"];
  delete payload["browserEvidencePageMeasures"];
  delete payload["browserEvidenceStatePictures"];
  delete payload["browserEvidenceNewOnlyStates"];
  log({ event: "browser_evidence_dropped_unsupported_worker" });
}
