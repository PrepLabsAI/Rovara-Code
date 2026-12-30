// Structured plans: what a structured planning prompt is given besides the request, read from the task's own records: the earlier documents of the task (the claim numbers they dropped
// may not come back; the one the owner asked to change, or the approved one this builds on, is handed over as data) and the project's checks. A document that cannot be read (missing, or no longer
// matching its digest) is left out; the run then plans without it.
import { retiredClaimIds, type JsonValue, type PlanDocument, type PlanDocumentKind, type PlanOwnerAnswers, type WorkflowSnapshot } from "@agentx/contracts";
import { loadWorkflowDocument } from "../../developer/plan-document-reader.js";
import { textReaderOf } from "../build-step/plan-input.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { EARLIER_PLAN_MAX_BYTES, planDocumentKindOf } from "./answer.js";
import type { StructuredPlanContext, StructuredPlanInput } from "./prompts.js";

import type { ApplicationE2ESeams } from "../e2e/application-seams.js";
import { offersApplicationE2EPlan } from "../../e2e/feature-plan-executable-kinds.js";
import { readProjectProfile } from "../environment/profile-store.js";
import { appPagesOf, provenAppUnitOf } from "../proof/browser-evidence-derived.js";
import { signedInOfferOf } from "../../e2e/feature-plan-signed-in.js";
import { readAutoServices } from "../test-env/auto-services.js";
import { localAwsServicesOf } from "../test-env/test-services-group.js";

/**
 * What the task's project profile says about browser proof, for the coding planner and the plan check: `appStarts` (Get ready proved the app starts: the planner is asked for page checks), `appPages` (the pages Get ready found in the app, which a
 * requirement about a page shows is checked on when its own words name none) and `signedIn` (and the app's auth facts give Rovara a sign-in path in its sandbox: it is also asked for signed-in checks). Read fail-closed: a profile that does not read says none.
 */
export async function projectBrowserFacts(deps: Pick<TaskFlowDeps, "store" | "companyId" | "signedInChecksPerWorker" | "pageMeasuresPerWorker" | "signedInMeasuresPerWorker">, task: Pick<TaskRecord, "project">): Promise<{ appStarts: boolean; signedIn: boolean; signUp: boolean; appPages: string[]; pageMeasures?: boolean; signedInMeasures?: boolean }> {
  try {
    const profile = await readProjectProfile(deps.store, deps.companyId, task.project);
    const unit = provenAppUnitOf(profile);
    if (unit === undefined) return { appStarts: false, signedIn: false, signUp: false, appPages: [] };
    const offer = signedInOfferOf(unit.app?.auth);
    const signedIn = deps.signedInChecksPerWorker === true && offer !== undefined && offer.sessionPath !== null;
    // Path b: the app's sign-in is its own sign-up form, so the plan must say how each role's test account is made (`signUpSetup`).
    // BV3: measure checks are asked only where the host says its workers run them (fail closed: absent is never asked).
    // BVW2: signed-in measure checks are asked only with the signed-in checks and the measure checks, and only where the host says its workers run them (fail closed).
    const signedInMeasures = signedIn && deps.pageMeasuresPerWorker === true && deps.signedInMeasuresPerWorker === true;
    return { appStarts: true, signedIn, signUp: signedIn && offer?.sessionPath === "b", appPages: appPagesOf(profile), ...(deps.pageMeasuresPerWorker === true ? { pageMeasures: true } : {}), ...(signedInMeasures ? { signedInMeasures: true } : {}) };
  } catch {
    return { appStarts: false, signedIn: false, signUp: false, appPages: [] };
  }
}

export const VERIFIED_TEST_COMMAND_MAX = 200;
const VERIFIED_TEST_COMMANDS_MAX = 5;
const QUOTE_BREAKING = /[`<>]/u;
const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim().slice(0, VERIFIED_TEST_COMMAND_MAX);
/**
 * The test commands Get ready verified (a unit's `test` capability, verified and not stale), for the coding planner: it writes its checks with the project's own runner (`.venv/bin/pytest`), never a system `python3 -m pytest` that lacks the
 * project's packages (beta 1212 trial 2). One line each (the folder too), cut short; read fail-closed (a profile that does not read gives none).
 */
export async function projectTestCommands(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: Pick<TaskRecord, "project">): Promise<Array<{ command: string; path: string }>> {
  try {
    const profile = await readProjectProfile(deps.store, deps.companyId, task.project);
    return (profile?.units ?? []).flatMap((unit) => {
      const command = unit.test?.state === "verified" && unit.test.stale !== true ? oneLine(unit.test.value?.command ?? "") : "";
      const path = oneLine(unit.path);
      // Quoted in a prompt as data: a command or folder carrying a backtick or an angle bracket (which could close the quote or forge a tag) is left out, never rewritten.
      return command === "" || path === "" || QUOTE_BREAKING.test(`${command}${path}`) ? [] : [{ command, path }];
    }).slice(0, VERIFIED_TEST_COMMANDS_MAX);
  } catch {
    return [];
  }
}

/** The AWS services Rovara local AWS provides to this task's checks, from the task's own derived-services record (none when it holds none or cannot be read). */
export async function localAwsOfTask(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: Pick<TaskRecord, "project" | "taskId">): Promise<string[]> {
  return localAwsServicesOf(await readAutoServices({ store: deps.store }, deps.companyId as never, task.project, task.taskId).catch(() => undefined));
}

/** The planner's rules from the profile's browser facts: nothing unless the app starts; then the pages it has and whether a sign-in path exists. */
const browserRulesOf = (facts: Awaited<ReturnType<typeof projectBrowserFacts>>): Pick<StructuredPlanInput, "appStarts" | "appPages" | "signedIn" | "signUp" | "pageMeasures" | "signedInMeasures"> => (facts.appStarts
  ? { appStarts: true, ...(facts.appPages.length === 0 ? {} : { appPages: facts.appPages }), ...(facts.signedIn ? { signedIn: true } : {}), ...(facts.signUp ? { signUp: true } : {}), ...(facts.pageMeasures === true ? { pageMeasures: true } : {}), ...(facts.signedInMeasures === true ? { signedInMeasures: true } : {}) }
  : {});
const verifiedTestsOf = (tests: Awaited<ReturnType<typeof projectTestCommands>>): { verifiedTests?: typeof tests } => (tests.length === 0 ? {} : { verifiedTests: tests });

const ORDER: readonly PlanDocumentKind[] = ["requirements", "design", "plan"];

/** Every earlier structured document of this task, oldest first, with its artifact: a document that cannot be read back or fails its digest is skipped. */
export async function earlierPlans(deps: Pick<TaskFlowDeps, "artifacts">, workflow: Pick<WorkflowSnapshot, "artifacts">): Promise<Array<{ kind: PlanDocumentKind; version: number; plan: PlanDocument; sha256: string }>> {
  if (deps.artifacts === undefined) return [];
  const read = textReaderOf(deps.artifacts);
  const found: Array<{ kind: PlanDocumentKind; version: number; plan: PlanDocument; sha256: string }> = [];
  for (const artifact of workflow.artifacts) {
    if (artifact.format !== "structured" || (artifact.type !== "requirements" && artifact.type !== "design" && artifact.type !== "plan")) continue;
    const loaded = await loadWorkflowDocument((key) => read(key, EARLIER_PLAN_MAX_BYTES), artifact, {}).catch(() => undefined);
    if (loaded?.format === "structured") found.push({ kind: artifact.type, version: artifact.version, plan: loaded.plan, sha256: artifact.sha256 });
  }
  return found;
}

/** The owner's answers on the newest plan decision that carried any (`answerOverrides`), and whether any differs from AgentX's recommended answer. */
function answersOf(workflow: Pick<WorkflowSnapshot, "decisions">, sha256: string, plan: PlanDocument): { chosen: PlanOwnerAnswers["chosen"]; changed: boolean } {
  const decision = [...workflow.decisions].reverse().find((entry) => entry.artifactDigest === sha256 && (entry.source ?? "GATE") === "GATE" && (entry.decision === "APPROVE" || entry.decision === "REQUEST_CHANGES"));
  const chosen = (decision?.answerOverrides ?? []).map((answer) => ({ decisionId: answer.decisionId, optionId: answer.optionId }));
  const picked = new Map(chosen.map((answer) => [answer.decisionId, answer.optionId]));
  return { chosen, changed: (plan.decisions ?? []).some((entry) => (picked.get(entry.id) ?? entry.recommended) !== entry.recommended) };
}

function previousPlanContext(workflow: WorkflowSnapshot, base: Awaited<ReturnType<typeof earlierPlans>>[number] | undefined, sentBack: boolean): StructuredPlanContext | undefined {

  if (base !== undefined) {
    const answers = answersOf(workflow, base.sha256, base.plan);
    // A document sent back mentions the answers only when the owner changed one; one that was approved always says how its decisions were settled.
    const chosen = sentBack ? (answers.changed ? answers.chosen : undefined) : answers.chosen;
    return { kind: base.kind, version: base.version, plan: base.plan, ...(chosen === undefined ? {} : { chosen }) };
  }
  return undefined;
}

/**
 * The rules and the document for a structured planning run, or undefined when the install asks for Markdown plans. `previous` is the document the owner asked to change (the same kind), else the last
 * approved document of an earlier phase.
 */
export async function structuredPlanContextOf(deps: Omit<TaskFlowDeps, "applicationE2E"> & { applicationE2E?: Pick<ApplicationE2ESeams, "planning"> }, task: TaskRecord, workflow: WorkflowSnapshot): Promise<{ rules: StructuredPlanInput; previous?: StructuredPlanContext | undefined } | undefined> {
  if (deps.planFormat === "markdown") return undefined;
  const kind = planDocumentKindOf(workflow);
  const project = await deps.projects.revision(task.project, task.startingRevision);
  const earlier = await earlierPlans(deps, workflow);
  const same = earlier.filter((entry) => entry.kind === kind).at(-1);
  const before = workflow.path === "FULL" ? earlier.filter((entry) => ORDER.indexOf(entry.kind) < ORDER.indexOf(kind)).at(-1) : undefined;
  const base = same ?? before;
  const previous = previousPlanContext(workflow, base, base === same);
  const policy = workflow.checkPolicy;
  const e2ePlanningContext = kind === "plan" ? await deps.applicationE2E?.planning.context({ ...task, workflow }) : undefined;
  // Rung 2: only a coding plan of a project whose app is known to start is asked for page checks.
  const facts = kind === "plan" ? await projectBrowserFacts(deps, task) : { appStarts: false, signedIn: false, signUp: false, appPages: [] };
  const verifiedTests = kind === "plan" ? await projectTestCommands(deps, task) : [];
  const localAws = kind === "plan" ? await localAwsOfTask(deps, task) : [];
  return {
    rules: {
      ...browserRulesOf(facts),
      ...(localAws.length === 0 ? {} : { localAws }),
      ...(e2ePlanningContext === undefined ? {} : { e2ePlanningContext }),
      kind, path: workflow.path, rovaraV2: workflow.definitionVersion === "1.1.0", retired: [...retiredClaimIds(earlier.map((entry) => entry.plan))],
      ...(policy === undefined || project === undefined ? {} : { checks: { repositoryPaths: project.definition.repositories.map((repository) => repository.path), required: policy.required, ...verifiedTestsOf(verifiedTests) } }),
    },
    ...(previous === undefined ? {} : { previous }),
  };
}

/** The worker feature that parses the version 2 application intent (the legacy delivery drops the version for a worker without it; the core never drops: the step is refused, as for every feature). */
export const APPLICATION_PLAN_FEATURE = "task.workflowE2EApplicationPlan";

/**
 * What a structured planning run is dispatched with: the payload that tells the worker (and, from the stored operation, the broker) how to read the answer, and the worker features the step needs.
 * A run that was offered the application planning context (a pinned project revision with an e2e policy, and a target whose runtime is ready: executable kinds) is also told the version 2 application
 * intent is allowed (`workflowE2EPlanVersion: 2`), exactly when the planner's prompt asks for it (`offersApplicationE2EPlan`, the legacy path's own test). Without that flag the worker and
 * `processPlanAnswer` refuse the v2 plan the planner was asked to write. Every other project's dispatch is what it always was.
 */
export function structuredPlanDispatch(
  structured: Awaited<ReturnType<typeof structuredPlanContextOf>>,
  workflow: Pick<WorkflowSnapshot, "path" | "reviewPhase">,
  /** The task's base commits (`baseOf`): the planning run reads the repositories' rule files at them, never from a working tree an earlier round wrote. Absent for a task that recorded none. */
  base: { workflowBase?: Record<string, JsonValue>[] } = {},
): { payload?: Record<string, JsonValue>; requires: string[] } {
  const baseRequires = base.workflowBase === undefined ? [] : ["task.workflowBase"];
  if (structured === undefined) return { ...(base.workflowBase === undefined ? {} : { payload: { ...base } }), requires: ["task.workflowMode", ...baseRequires] };
  const application = offersApplicationE2EPlan(structured.rules.e2ePlanningContext);
  return {
    payload: { planFormat: "structured", ...(application ? { workflowE2EPlanVersion: 2 } : {}), ...(workflow.path === "FULL" && workflow.reviewPhase !== undefined ? { workflowPhase: workflow.reviewPhase } : {}), ...base },
    requires: ["task.workflowMode", "task.structuredPlans", ...(application ? [APPLICATION_PLAN_FEATURE] : []), ...baseRequires],
  };
}
