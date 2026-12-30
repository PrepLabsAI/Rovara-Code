import { GatewayModelIdentitySchema } from "./gateway-model-identity.js";
import { OfferedModelLimitsSchema } from "./agent-model-choice.js";
import { PrepareSetupProveSchema } from "./setup-prove.js";
import { PREPARE_EVAL_HEALTH_FEATURE, PrepareEvalHealthSchema } from "./eval-health-run.js";
import {StageIdSchema} from "./stage-model-shared.js";
import { ActingAttributionSchema } from "./attribution.js";
import { LOGIN_BYPASS_FINDINGS_MAX, LOGIN_BYPASS_KINDS } from "./login-bypass.js";
import { createHash } from "node:crypto";

/** The released login-bypass findings ride only with a candidate tree (the broker's own check of that code). */
function refineLoginBypassReleased(value: { loginBypassReleased?: unknown; candidateTreeSha?: unknown }, context: z.RefinementCtx): void {
  if (value.loginBypassReleased !== undefined && value.candidateTreeSha === undefined) context.addIssue({ code: "custom", path: ["loginBypassReleased"], message: "loginBypassReleased is allowed only with candidateTreeSha" });
}
import { z } from "zod";
import { WORKFLOW_PLAN_MAX_BYTES, WORKFLOW_PROPOSED_CHECKS_MAX, WorkflowCheckProposalSchema, WorkflowFeedbackApprovalBindingSchema, WorkflowReviewBaseSchema } from "./task-workflow.js";
import { AgentXNameSchema } from "./names.js";
import { ProjectCommandSchema } from "./project.js";
import { StoredProjectDefinitionSchema } from "./project-node.js";
import { ModelIdentifierSchema,ModelSelectionSchema } from "./models.js";
import { type ModelSelection } from "./models-node.js";
import { WorkflowDependencyInvocationSchema } from "./workflow-dependencies-node.js";
import { E2EFeaturePlanIntentAnySchema } from "./e2e-application.js";
import { SECOND_REVIEW_CANDIDATES_MAX, SecondReviewContextSchema } from "./second-review.js";
import { E2EWorkflowAdmissionRefSchema } from "./e2e-node.js";
import { DEVELOPER_INSTRUCTIONS_MAX_BYTES } from "./developer-tasks-node.js";
import { AgentIdSchema, SkillIdSchema } from "./agent.js";
import { MAX_RESOLVED_SKILLS, PI_TOOL_NAMES, PiToolNameSchema, StepIdSchema } from "./agent-recipe.js";
import { ResultContractSchema, RunCheckoutSchema } from "./agent-run-node.js";
import { SecurityReviewTierSchema } from "./security-review-tier.js";
import { WorkflowFixPayloadSchema } from "./rovara-code.js";
import { LiveSteerPayloadSchema } from "./live-steer.js";
import { PAGE_MEASURE_CONTAINERS_FEATURE, PAGE_MEASURE_GAPS_FEATURE, PAGE_MEASURES_FEATURE } from "./page-measures.js";
import { SIGNED_IN_MEASURES_FEATURE } from "./signed-in-measure.js";
import { WIKI_BUILD_FEATURE, WikiBuildWireSchema } from "./wiki-build.js";
import { PREPARE_BEST_EFFORT_FEATURE, PREPARE_PHASES_FEATURE, PREPARE_PINNED_BEST_EFFORT_FEATURE, PREPARE_RESUME_AT_FEATURE, PrepareResumeAtSchema } from "./setup-outcome.js";
import { PREPARE_PROJECT_SECRETS_FEATURE } from "./project-secrets.js";
import { WORKING_BRANCH_PATTERN } from "./working-branch.js";
import { ENVIRONMENT_RUN_FEATURE, ENVIRONMENT_RUN_TEST_SERVICES_FEATURE, ENVIRONMENT_RUN_V2_FEATURE, PREPARE_PINS_FEATURE, PreparePinsSchema, SETUP_AGENT_FEATURE, SETUP_CARRY_OVER_FEATURE, SetupAgentWireSchema } from "./setup-run.js";
import { NIGHTLY_RUN_FEATURE, NightlyRunPayloadSchema } from "./nightly-run.js";
import { MUTATION_CHECK_FEATURE, MutationCheckPayloadSchema, addMutationModeIssue } from "./mutation-auto.js";
import { GENERAL_FAKES_FEATURE, GeneralFakesPayloadSchema } from "./general-fakes.js";
import { EVAL_PROMPT_LOCATIONS_FEATURE, PromptLocationsSchema } from "./prompt-locations.js";
import { TEST_ENV_BASELINE_FEATURE } from "./test-env-baseline.js";
import { TEST_ENV_MULTI_REPO_FEATURE } from "./test-env-multi-repo.js";
import { STANDING_INSTRUCTIONS_FEATURE, StandingInstructionsPayloadSchema } from "./standing-instructions.js";
import { EVAL_FILES_FEATURE, EvalFilesPayloadSchema } from "./eval-files.js";
import { SETUP_RECIPES_FEATURE, SETUP_RECIPE_OFFERS_MAX, SetupRecipeOfferSchema } from "./setup-recipe.js";
import { PrepareMetaSchema } from "./meta-project.js";
import { PREPARE_COMPANY_FORMATS_FEATURE, PREPARE_COMPANY_REGISTRIES_FEATURE, PREPARE_REGISTRIES_FEATURE, PREPARE_REGISTRIES_WITHHELD_FEATURE, PrepareRegistriesSchema } from "./project-registries.js";
import { EGRESS_POLICY_FEATURE, EgressPolicySchema } from "./egress-policy.js";
import { PREPARE_SAVED_ENV_FEATURE, PrepareSavedEnvSchema } from "./saved-env-image.js";
import { PREPARE_SAVED_ENV_BUILD_FEATURE, PrepareSavedEnvBuildSchema } from "./saved-env-build.js";
import { WORKER_CREDENTIAL_KINDS_FEATURE } from "./plugins/code-host.js";
import { LearnedContextSchema, LearnedRefsSchema } from "./learned-context.js";
import { KNOWLEDGE_CONTEXT_FEATURE, KnowledgeContextSchema } from "./knowledge-context.js";
import { WIKI_AGENT_FEATURE, WikiContextSchema } from "./wiki-agents.js";
import { ROVARA_SKILLS_FEATURE, RovaraSkillsPayloadSchema } from "./rovara-skills.js";
import { SpecReviewInputSchema, SpecWriteBindingSchema } from "./spec-target.js";
import { OWNER_REDIRECT_FEATURE, OwnerRedirectInvocationSchema, PEEK_FEATURE } from "./live-interaction.js";
import { DIAGNOSIS_WORKER_FEATURE, DiagnosisInvocationSchema } from "./live-diagnosis.js";
import { EVIDENCE_CAPTURE_FEATURE, EVAL_GATEWAY_FEATURE, EVAL_ROUND_FEATURE } from "./evidence.js";
import { BROWSER_EVIDENCE_SIGNED_IN_FEATURE, SIGNED_IN_RUNNER_FEATURE, SIGNED_IN_SIGN_UP_FEATURE } from "./signed-in-plan.js";
import { BROWSER_EVIDENCE_ASSERTIONS_FEATURE, BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE, BROWSER_EVIDENCE_CODING_FEATURE, BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_VIDEO_FEATURE, BrowserEvidencePageChecksPayloadSchema, BrowserEvidencePageMeasuresPayloadSchema, BrowserEvidenceStatePicturesPayloadSchema, BROWSER_EVIDENCE_STATES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE, BrowserEvidenceNewOnlyStatesPayloadSchema, BrowserEvidencePayloadSchema, BrowserEvidenceSignedInPayloadSchema } from "./browser-evidence-wire.js";
import { REVIEW_BROWSER_EVIDENCE_FEATURE, ReviewBrowserEvidenceSchema } from "./browser-evidence-review.js";
import { TASK_DEPENDENCY_PLAN_MAX, TASK_FLAKY_RERUN_FEATURE, TEST_ENV_COVERAGE_PATH_FEATURE, TEST_ENV_DETECT_FEATURE, TEST_ENV_PLAN_FEATURE, TEST_SERVICES_AWS_ALL_SERVICES_FEATURE, TEST_SERVICES_AWS_PLAN_FEATURE, TEST_SERVICES_COMPANY_IMAGE_PLAN_FEATURE, TEST_SERVICES_FAKE_PLAN_FEATURE, TEST_SERVICES_FILE_SEED_FEATURE, TEST_SERVICES_PLAN_FEATURE, TEST_SERVICES_SEED_LOCK_FEATURE, TEST_SERVICES_AUTO_DERIVED_FEATURE, TaskDependencyPlanSchema, TestEnvTaskPlanSchema } from "./test-environment-wire.js";
import { PeekPayloadSchema } from "./live-peek.js";
import { PROMPT_CHECKS_FEATURE, PROMPT_CHECK_ID, PROMPT_NOT_RUN_REASONS, PromptChecksSchema, PromptRunnerSchema } from "./prompt-checks.js";
import { PRODUCT_ROWS } from "./product-families.js";
import { DESIGN_REVIEW_REVIEWERS_MAX, ReviewerRoleSchema } from "./design-review.js";

export const AGENTX_PROTOCOL_VERSION = 1 as const;

/**
 * Optional invocation fields that this build's worker parses and an older one does not (spec 053).
 * Worker payload schemas are strict, and a running EC2 worker keeps its image until the idle reaper
 * stops it, so an older worker rejects an invocation that carries one of these. A worker reports the
 * list on GET /ping, and the eval runner image release records it beside the image, so the control
 * plane sends such a field only to a build that lists it.
 */
/** SR-1 (switch `cr`): the second reviewer inside a REVIEW operation. Sent only to a worker that lists it; an older worker gets the review without it (it runs as today) and its result has no second-review key. */
export const SECOND_REVIEWER_FEATURE = "task.workflowSecondReviewer.v1" as const;
/** DR5: the design-review form of the PLAN_CRITIQUE operation (`designReview` binding). A worker without it is never sent the binding; the broker refuses delivery instead (ec2-delivery.ts). */
export const DESIGN_REVIEW_WORKER_FEATURE = "task.designReview.v1" as const;
/** Per-run dollar stop: the worker reports a run's usage while it runs (`usageCheckpoints` on a task invocation). A deployed install sends a model step only to a worker that lists it. */
export const USAGE_CHECKPOINTS_FEATURE = "task.usageCheckpoints.v1" as const;
/**
 * The worker feature that reads `checkReportNewTests` on a build (IMPLEMENT) run. A worker that lists it compares the tests the builder added or changed with the code as it was before the change, gives the builder
 * one extra turn for a test that proves nothing, and puts `newTests` on its check report. `CheckReportSchema` is strict, so a broker that does not know `newTests` would refuse that report: the worker does all of this only
 * when the broker sent `checkReportNewTests`, which only a broker that knows the field does, and a broker sends it only to a worker that lists this (an older worker's strict parse would refuse the field).
 */
export const CHECK_REPORT_NEW_TESTS_FEATURE = "task.checkReportNewTests.v1" as const;
/** The cancel of a run a spending limit stopped carries the limit's words (`payload.reason`), so the worker's last line says why it stopped. Sent only to a worker that lists it (its strict parse would refuse the field); any other worker gets the cancel as before. */
/**
 * The worker feature that reads `detectedChecks` on a build (IMPLEMENT) run: the test commands Rovara detected in the repository's own files, which the worker runs at the end of the build when the task selected no check
 * and the builder ran no test command Rovara can replay. A worker that does not list it is sent none (its strict parse would refuse the field) and the task is "Not verified" as before.
 */
export const DETECTED_CHECKS_FEATURE = "task.detectedChecks.v1" as const;
/** The most detected test commands one build is sent. */
export const DETECTED_CHECKS_MAX = 3;
export const CANCEL_REASON_FEATURE = "task.cancelReason.v1" as const;
/** The most characters of a cancel's reason. */
export const CANCEL_REASON_MAX_CHARS = 500;
/** Broker-owned eval trigger and prior usage; repository data cannot request spend. */
export const EvalRequestSchema = z.object({
  aiChange: z.literal(true), reason: z.literal("eval_hint"), evalPass: z.union([z.literal(1), z.literal(2)]),
  callsAlreadyUsed: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  costAlreadyUsedMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();
export type EvalRequest = z.infer<typeof EvalRequestSchema>;

/**
 * The model gateway's address as the broker delivers it with an eval request (`evalGatewayUrl`): exactly an https origin (no credentials, path, query or fragment), at most 512 characters.
 * The same rule as the broker's `readGatewayUrl`; the worker checks it again (`evalGatewayOriginFrom`) before it binds anything.
 */
export const EvalGatewayOriginSchema = z.string().max(512).refine((raw) => {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  return url.protocol === "https:" && url.username === "" && url.password === "" && url.search === "" && url.hash === "" && raw === url.origin;
}, "the eval gateway address must be an https origin");

/** TE-H1: `evidenceCapture` goes with a verification (CHECKS) run, or with a coding (IMPLEMENT) run that carries the recipe (its pictures are taken at the end of the run). */
function evidenceCaptureModeOk(payload: { workflowMode?: string | undefined; evidenceCapture?: true | undefined; browserEvidence?: unknown }): boolean {
  return payload.evidenceCapture === undefined || payload.workflowMode === "CHECKS" || (payload.workflowMode === "IMPLEMENT" && payload.browserEvidence !== undefined);
}
/** The model gateway's address goes only with work that uses it (an eval request, or AI behaviour checks), and AI behaviour checks only in the verification (checks) mode. */
function evalGatewayIssues(payload: { workflowMode?: string | undefined; evalGatewayUrl?: unknown; evalRequest?: unknown; promptChecks?: unknown }, context: { addIssue(issue: { code: "custom"; path: string[]; message: string }): void }): void {
  if (payload.evalGatewayUrl !== undefined && payload.evalRequest === undefined && payload.promptChecks === undefined) context.addIssue({ code: "custom", path: ["evalGatewayUrl"], message: "the eval gateway address goes with an eval request or AI behaviour checks" });
  if (payload.promptChecks !== undefined && payload.workflowMode !== "CHECKS") context.addIssue({ code: "custom", path: ["promptChecks"], message: "AI behaviour checks require the verification (checks) mode" });
}
/** TE-H1: the recipe goes with `evidenceCapture`, on a verification (CHECKS) run or a coding (IMPLEMENT) run. */
function browserEvidenceModeOk(payload: { workflowMode?: string | undefined; evidenceCapture?: true | undefined; browserEvidence?: unknown }): boolean {
  return payload.browserEvidence === undefined || ((payload.workflowMode === "CHECKS" || payload.workflowMode === "IMPLEMENT") && payload.evidenceCapture === true);
}

/**
 * Page checks (rung 2) go only with a recipe that has no sign-in of its own, in the verification (checks) mode or in a coding run that takes the pictures at its end (`evidenceCapture`, so the same capture judges them). Signed-in checks
 * (rung 3) stay with the verification mode.
 */
function planChecksIssues(payload: { workflowMode?: string | undefined; evidenceCapture?: true | undefined; browserEvidence?: { signIn?: unknown } | undefined; browserEvidencePageChecks?: unknown; browserEvidencePageMeasures?: unknown; browserEvidenceStatePictures?: unknown; browserEvidenceNewOnlyStates?: unknown; browserEvidenceSignedIn?: unknown }, context: { addIssue(issue: { code: "custom"; path: string[]; message: string }): void }): void {
  const plainRecipe = payload.browserEvidence !== undefined && payload.browserEvidence.signIn === undefined;
  const plainChecksRecipe = payload.workflowMode === "CHECKS" && plainRecipe;
  const plainCodingRecipe = payload.workflowMode === "IMPLEMENT" && payload.evidenceCapture === true && plainRecipe;
  // PCV: the state pictures are taken in the measure checks' visits: only beside them.
  if (payload.browserEvidenceStatePictures !== undefined && payload.browserEvidencePageMeasures === undefined) context.addIssue({ code: "custom", path: ["browserEvidenceStatePictures"], message: "state pictures go only with measure checks" });
  // FX4 item 1: the broker's "I accept new-only state pictures" goes only with the state pictures it is about.
  if (payload.browserEvidenceNewOnlyStates !== undefined && payload.browserEvidenceStatePictures === undefined) context.addIssue({ code: "custom", path: ["browserEvidenceNewOnlyStates"], message: "new-only states go only with state pictures" });
  if (plainChecksRecipe) return;
  if (payload.browserEvidencePageChecks !== undefined && !plainCodingRecipe) context.addIssue({ code: "custom", path: ["browserEvidencePageChecks"], message: "page checks go only with the browser evidence recipe, in the verification (checks) mode or a coding run that takes the pictures, and for a recipe with no sign-in" });
  // BV: measure checks are signed-out browser checks too: the same rule as the page checks.
  if (payload.browserEvidencePageMeasures !== undefined && !plainCodingRecipe) context.addIssue({ code: "custom", path: ["browserEvidencePageMeasures"], message: "measure checks go only with the browser evidence recipe, in the verification (checks) mode or a coding run that takes the pictures, and for a recipe with no sign-in" });
  if (payload.browserEvidenceSignedIn !== undefined) context.addIssue({ code: "custom", path: ["browserEvidenceSignedIn"], message: "signed-in checks go only with the browser evidence recipe, in the verification (checks) mode, and for a recipe with no sign-in of its own" });
}

/** PV2: `resumeAt` goes only on a task's own pinned preparation (never a read-only, checkout, image, Prove, eval health or test services one), with one recorded head per repository, each of them pinned. */
function resumeAtIssues(payload: { resumeAt?: ReadonlyArray<{ repository: string }> | undefined; pins?: ReadonlyArray<{ repository: string }> | undefined; readOnly?: boolean | undefined; checkout?: unknown; savedEnvBuild?: unknown; setupProve?: unknown; evalHealth?: unknown; testServices?: unknown }, context: z.RefinementCtx): void {
  const { resumeAt, pins } = payload;
  if (resumeAt === undefined) return;
  const ownPinned = pins !== undefined && payload.readOnly !== true && [payload.checkout, payload.savedEnvBuild, payload.setupProve, payload.evalHealth, payload.testServices].every((field) => field === undefined);
  const onePerPinnedRepository = new Set(resumeAt.map((entry) => entry.repository)).size === resumeAt.length && resumeAt.every((entry) => pins?.some((pin) => pin.repository === entry.repository) === true);
  if (!ownPinned || !onePerPinnedRepository) context.addIssue({ code: "custom", path: ["resumeAt"], message: "a resumed workspace is the task's own pinned preparation, with one recorded pull request head per pinned repository" });
}

export const WORKER_INVOCATION_FEATURES = ["task.modelPolicy", "maintain.lockfileRegeneration", "model.thinkingLevel", "task.readiness", "task.workflowMode", "task.workflowReview", "task.workflowChecks", "task.workflowFeedbackReview", "task.workflowFeedbackApproval", "publish.reportChecks", "task.workflowBase", "publish.candidateTree", "publish.workflowBase", "publish.loginBypassRelease", "publish.mode", "publish.contextDigest", "task.workflowReviewChecks", "task.structuredPlans", "task.workflowReviewPlan", "task.workflowPullRequestUpdate", "task.codeAnchors", "task.workflowReviewFeedback", "task.workflowReviewNote", "task.workflowReviewContext.v1", "task.workflowSecurityTier.v1", "task.workflowReviewers", "model.chatgpt", "task.workflowDependencies", "task.workflowE2EAdmission", "task.workflowE2EApplicationPlan", "task.workflowE2EApplicationChecks", "task.workflowE2EApplicationChecks.v2", "task.workflowE2EBaselineChecks", "task.workflowE2EBaselineSource", "task.workflowE2EAgentSteps.v1", "task.workflowE2ECaptureExtras.v1", "task.workflowE2EReplayChecks.v1", "task.workflowE2EModelFreeLimits.v1", "task.workflowE2EAgentModelChoice.v1", "task.agentStep", "task.agentRun", "task.agentGrounding.v1", "model.route", "task.workflowUnderstand", "task.workflowPlanCritique", "task.workflowParallelParts", "task.workflowFix", "task.workflowFeedbackAutonomy", "maintain.workflowSync", "task.setupDraft", "task.setupProposal.v2", "publish.branchOnly", "close.trashBundle", "task.workflowReviewRisk", "task.workflowPlanDryRun.v1", "task.workflowE2EGroundingChecks.v1", "task.workflowE2EMidStepSync.v1", "task.liveSteer.v1", "task.workflowApprovedPlan.v1", SETUP_AGENT_FEATURE, ENVIRONMENT_RUN_FEATURE, ENVIRONMENT_RUN_V2_FEATURE, ENVIRONMENT_RUN_TEST_SERVICES_FEATURE, SETUP_CARRY_OVER_FEATURE, WIKI_BUILD_FEATURE, SETUP_RECIPES_FEATURE, "prepare.metaRepo", "task.contextSources.v1", "task.specWrite.v1", "task.workflowReviewSpec.v1", "task.learnedContext.v1", WIKI_AGENT_FEATURE, KNOWLEDGE_CONTEXT_FEATURE, OWNER_REDIRECT_FEATURE, PEEK_FEATURE, "publish.attribution", DIAGNOSIS_WORKER_FEATURE, EVIDENCE_CAPTURE_FEATURE, BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_VIDEO_FEATURE, BROWSER_EVIDENCE_ASSERTIONS_FEATURE, BROWSER_EVIDENCE_SIGNED_IN_FEATURE, SIGNED_IN_RUNNER_FEATURE, SIGNED_IN_SIGN_UP_FEATURE, BROWSER_EVIDENCE_CODING_FEATURE, BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE, PAGE_MEASURES_FEATURE, SIGNED_IN_MEASURES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE, PAGE_MEASURE_CONTAINERS_FEATURE, PAGE_MEASURE_GAPS_FEATURE, REVIEW_BROWSER_EVIDENCE_FEATURE, EVAL_ROUND_FEATURE, EVAL_GATEWAY_FEATURE, PREPARE_EVAL_HEALTH_FEATURE, TEST_ENV_DETECT_FEATURE, TEST_ENV_PLAN_FEATURE, TEST_ENV_COVERAGE_PATH_FEATURE, TASK_FLAKY_RERUN_FEATURE, TEST_SERVICES_PLAN_FEATURE, TEST_SERVICES_AWS_PLAN_FEATURE, TEST_SERVICES_AWS_ALL_SERVICES_FEATURE, TEST_SERVICES_FAKE_PLAN_FEATURE, TEST_SERVICES_COMPANY_IMAGE_PLAN_FEATURE, TEST_SERVICES_FILE_SEED_FEATURE, TEST_SERVICES_SEED_LOCK_FEATURE, TEST_SERVICES_AUTO_DERIVED_FEATURE, PREPARE_REGISTRIES_FEATURE, PREPARE_COMPANY_REGISTRIES_FEATURE, PREPARE_COMPANY_FORMATS_FEATURE, PREPARE_REGISTRIES_WITHHELD_FEATURE, EGRESS_POLICY_FEATURE, PREPARE_SAVED_ENV_FEATURE, PREPARE_SAVED_ENV_BUILD_FEATURE, PREPARE_PINS_FEATURE, PREPARE_BEST_EFFORT_FEATURE, PREPARE_PINNED_BEST_EFFORT_FEATURE, PREPARE_RESUME_AT_FEATURE, PREPARE_PHASES_FEATURE, PREPARE_PROJECT_SECRETS_FEATURE, WORKER_CREDENTIAL_KINDS_FEATURE, SECOND_REVIEWER_FEATURE, DESIGN_REVIEW_WORKER_FEATURE,
  DETECTED_CHECKS_FEATURE, NIGHTLY_RUN_FEATURE, STANDING_INSTRUCTIONS_FEATURE, EVAL_FILES_FEATURE, GENERAL_FAKES_FEATURE, USAGE_CHECKPOINTS_FEATURE, TEST_ENV_BASELINE_FEATURE, TEST_ENV_MULTI_REPO_FEATURE, EVAL_PROMPT_LOCATIONS_FEATURE, ROVARA_SKILLS_FEATURE, CANCEL_REASON_FEATURE, CHECK_REPORT_NEW_TESTS_FEATURE, MUTATION_CHECK_FEATURE, "task.provesTests.v1", PROMPT_CHECKS_FEATURE, "task.requirementKinds.v1", "task.requirementKinds.v2", "task.planCheckNotChanging.v1"] as const;
export type WorkerInvocationFeature = (typeof WORKER_INVOCATION_FEATURES)[number] | "project.setupSmoke";
/** An agent step's payload (`agentStep`) goes only to a worker that lists this; the agent kind also needs AGENT_RUN_FEATURE. */
export const AGENT_STEP_FEATURE = "task.agentStep" as const;
export const AGENT_RUN_FEATURE = "task.agentRun" as const;
/**
 * A worker that lists this checks an agent step's report against the tool calls it made and sends `agentStepResult.grounding` with every step (grounded or unverified).
 * Nothing is sent to the worker for it, so an older worker is never refused: it sends no grounding, the broker has no signal and treats the step as it always did.
 */
export const AGENT_GROUNDING_FEATURE = "task.agentGrounding.v1" as const;
/** A routed model (`modelRoute`) goes only to a worker that lists this. */
export const MODEL_ROUTE_FEATURE = "model.route" as const;
/** What a delivery says when the worker lacks a feature an agent step or a model route needs. Such a field is never dropped. */
export const AGENT_WORKER_OUTDATED = "This agent needs a newer worker. Ask an admin to upgrade Rovara.";
/**
 * The worker tries a coding plan's proposed checks on the unchanged code while it plans, and reports only a fixed class per check (see PlanDryRunReportSchema).
 * Nothing in an invocation asks for it: a worker that lists this feature does it for every structured coding plan that proposes checks. The planner is asked for
 * `expectOnBase` only from a worker that lists it.
 */
/** T7a: the feature a worker lists when it can export a plan's base source and run a grounding round (see E2EWorkflowAdmissionRefSchema `purpose: "grounding"`). */
export const GROUNDING_CHECKS_FEATURE = "task.workflowE2EGroundingChecks.v1" as const;
export const PLAN_DRY_RUN_FEATURE = "task.workflowPlanDryRun.v1" as const;
/** Per-test proof (owner 2026-12-13): a worker that lists this parses a coding plan's `provesTests` (the requirement-to-test links); the planner is asked for them only from such a worker (an older one's strict plan parser would refuse a plan that carried them). */
export const PROVES_TESTS_FEATURE = "task.provesTests.v1" as const;
/** Requirement kinds (Batch B2): a worker that lists this parses a coding plan claim's `kind` and `kindReason`; the planner is asked to tag its requirements only from such a worker (an older one's strict plan parser would refuse a plan that carried them). */
export const REQUIREMENT_KINDS_FEATURE = "task.requirementKinds.v1" as const;
/** DEEP-CHECK-1220 Issue 2: the worker's plan parser knows the `run-inclusion` and `placement` kinds. A planning prompt asks for them only of a worker that lists this (`withoutNewRequirementKindsText`). */
export const REQUIREMENT_KINDS_V2_FEATURE = "task.requirementKinds.v2" as const;
/** Owner 2026-12-30: the worker's plan check answer takes the items of the plan's "Not changing" list (`nc1`) in a point's `claimIds`. The plan check is told it may name them only for a worker that lists this (an older one's answer tool refuses the id). */
export const PLAN_CHECK_NOT_CHANGING_FEATURE = "task.planCheckNotChanging.v1" as const;
/** The whole dry run, all checks together, may take this long; a check the budget cannot start is "not-run". */
export const PLAN_DRY_RUN_TOTAL_BUDGET_MS = 120_000;
/**
 * A check's result on the unchanged code. `passed`: exit 0. `failed`: it ran and said no. `broken`: it could not say anything (program missing or not executable, a
 * grep or shell usage error, a syntax error, killed by a signal, out of time or memory). `not-run`: AgentX did not run it (budget, cancel, or the sandbox could not start). `not-checked`: its result would depend on installed dependencies or tools the
 * sandbox does not have (only built-in file checks and plain grep or test are tried), so AgentX did not try it and nothing is concluded from it.
 */
export const PLAN_DRY_RUN_CLASSES = ["passed", "failed", "broken", "not-run", "not-checked"] as const;
export type PlanDryRunClass = (typeof PLAN_DRY_RUN_CLASSES)[number];
/** Why the worker did not try the checks at all; fixed codes, never text from a command or an error. */
export const PLAN_DRY_RUN_UNAVAILABLE_REASONS = ["sandbox-not-configured", "sandbox-unavailable", "source-unavailable", "cancelled", "internal-error"] as const;
export type PlanDryRunUnavailableReason = (typeof PLAN_DRY_RUN_UNAVAILABLE_REASONS)[number];
export const PLAN_DRY_RUN_SCHEMA_VERSION = "workflow-plan-dry-run/v1" as const;
const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
/**
 * What a planning run reports (as a progress event's `planDryRun` member) about the proposed checks: per check the digest of the command that ran, a class and a
 * duration, and nothing else. No output, no exit code and no message leaves the worker. `planSha256` is the digest of the exact plan text the worker uploaded, so
 * the control plane accepts the report only for that plan; each check is attributed by `commandSha256` (the digest of its folder, program and arguments), so the
 * control plane matches it to its own proposed check whatever the numbering.
 */
export const PlanDryRunReportSchema = z.discriminatedUnion("status", [
  z.object({
    schemaVersion: z.literal(PLAN_DRY_RUN_SCHEMA_VERSION), status: z.literal("COMPLETE"), planSha256: Sha256Hex,
    checks: z.array(z.object({
      commandSha256: Sha256Hex, class: z.enum(PLAN_DRY_RUN_CLASSES), durationMs: z.number().int().min(0).max(PLAN_DRY_RUN_TOTAL_BUDGET_MS + 60_000),
    }).strict()).min(1).max(WORKFLOW_PROPOSED_CHECKS_MAX),
    totalMs: z.number().int().min(0).max(PLAN_DRY_RUN_TOTAL_BUDGET_MS + 60_000),
  }).strict(),
  z.object({ schemaVersion: z.literal(PLAN_DRY_RUN_SCHEMA_VERSION), status: z.literal("UNAVAILABLE"), planSha256: Sha256Hex, reason: z.enum(PLAN_DRY_RUN_UNAVAILABLE_REASONS) }).strict(),
]);
export type PlanDryRunReport = z.infer<typeof PlanDryRunReportSchema>;

/** The digest a dry-run report names a check by: its folder, program and arguments (the label and the timeout do not change what runs). */
export function planDryRunCommandSha256(command: { cwd: string; executable: string; args: readonly string[] }): string {
  return createHash("sha256").update(JSON.stringify(["workflow-plan-dry-run-command/v1", command.cwd, command.executable, [...command.args]])).digest("hex");
}

/** The field on /ping that carries WORKER_INVOCATION_FEATURES; absent on a worker built before it. */
export const WORKER_PING_FEATURES_FIELD = "invocationFeatures";

/** The model as a build with `features` can parse it: the thinking level only where it is listed. */
export function modelSelectionFor(model: ModelSelection, features: readonly string[]): ModelSelection {
  if (model.thinkingLevel === undefined || features.includes("model.thinkingLevel")) return model;
  return { provider: model.provider, modelId: model.modelId };
}

/**
 * What the code and security reviewers are told about the checks: the checks AgentX ran on the change (labels and
 * commands as text, shown to reviewers as untrusted data), or that the change is review only, with the plan's reason.
 * At most the project's required (64) and optional (20) checks plus the plan's proposed ones.
 */
export const WorkflowReviewChecksSchema = z.object({
  reviewOnly: z.boolean(),
  checks: z.array(z.object({ label: z.string().min(1).max(80), command: z.string().min(1).max(1_024) }).strict()).max(64 + 20 + WORKFLOW_PROPOSED_CHECKS_MAX),
  noneReason: WorkflowCheckProposalSchema.shape.noneReason,
  /** Never quietly unverified: the tests the builder found and ran that Rovara reran (a review-only change with no selected check), each with how its rerun ended. Command text, shown to reviewers as data; at most 16, each cut at 300. */
  rerun: z.array(z.object({ command: z.string().min(1).max(300), status: z.enum(["PASS", "FAILED", "UNKNOWN"]) }).strict()).min(1).max(16).optional(),
}).strict().superRefine((value, context) => {
  if (!value.reviewOnly && value.rerun !== undefined) context.addIssue({ code: "custom", path: ["rerun"], message: "a rerun is only for a review-only change" });
  if (value.reviewOnly && value.checks.length > 0) context.addIssue({ code: "custom", path: ["checks"], message: "a review-only change ran no checks" });
  if (!value.reviewOnly && value.noneReason !== undefined) context.addIssue({ code: "custom", path: ["noneReason"], message: "a reason for no checks is only for a review-only change" });
});
export type WorkflowReviewChecks = z.infer<typeof WorkflowReviewChecksSchema>;

/**
 * The coding plan the owner approved, as the reviewers read it: its Markdown copy (with AgentX's recommended answers),
 * cut to fit, and the digest of the approved artifact. Shown to reviewers as untrusted data.
 */
export const WorkflowReviewPlanSchema = z.object({
  markdown: z.string().min(1).refine((value) => new TextEncoder().encode(value).byteLength <= WORKFLOW_PLAN_MAX_BYTES, `plan exceeds ${WORKFLOW_PLAN_MAX_BYTES} UTF-8 bytes`),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** Structured E2E intent reloaded from the exact Owner-approved canonical plan artifact. */
  e2eIntent: E2EFeaturePlanIntentAnySchema.optional(),
}).strict();
export type WorkflowReviewPlan = z.infer<typeof WorkflowReviewPlanSchema>;

/**
 * The plan the owner approved, for the coding stage's conversation compaction (worker/src/compaction.ts): the Markdown copy the broker rendered (with the owner's answers) and its
 * digest, plus the owner's own plan-review instructions. The worker keeps the plan's key facts in every summary of a long coding run, and reads them from here, never from the
 * prompt text, which holds teammates' replies and page comments. Coding operations only. Sent only to a worker whose /ping lists "task.workflowApprovedPlan.v1"; an older worker is
 * sent the run without it and its summaries carry no plan.
 */
export const WorkflowApprovedPlanSchema = z.object({
  markdown: z.string().min(1).refine((value) => new TextEncoder().encode(value).byteLength <= WORKFLOW_PLAN_MAX_BYTES, `plan exceeds ${WORKFLOW_PLAN_MAX_BYTES} UTF-8 bytes`),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** The owner's own instructions from plan review (their Request changes reasons): at most the five newest, each at most 500 characters, as the coding prompt repeats them. */
  ownerInstructions: z.array(z.string().max(500)).max(5).optional(),
}).strict();
export type WorkflowApprovedPlan = z.infer<typeof WorkflowApprovedPlanSchema>;

/** The most owner-approved PR feedback findings the reviewers are shown, and the most bytes they take as JSON. */
export const WORKFLOW_REVIEW_FEEDBACK_MAX = 20;
export const WORKFLOW_REVIEW_FEEDBACK_MAX_BYTES = 32_768;

/**
 * The fixes the owner approved from pull request feedback since the plan, as the reviewers read them: each approved
 * finding's proposed fix (its summary and file changes) and the owner's note on that decision. Shown to reviewers as
 * untrusted data, with the rule that these changes supersede the plan where they differ.
 */
export const WorkflowReviewFeedbackSchema = z.array(z.object({
  summary: z.string().trim().min(1).max(2_000),
  fileChanges: z.array(z.object({
    repositoryId: z.string().trim().min(1).max(200), path: z.string().trim().min(1).max(1_000), change: z.string().trim().min(1).max(4_000),
  }).strict()).max(32),
  ownerNote: z.string().trim().min(1).max(2_000).optional(),
}).strict()).min(1).max(WORKFLOW_REVIEW_FEEDBACK_MAX)
  .refine((value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= WORKFLOW_REVIEW_FEEDBACK_MAX_BYTES, `approved feedback exceeds ${WORKFLOW_REVIEW_FEEDBACK_MAX_BYTES} UTF-8 bytes`);
export type WorkflowReviewFeedback = z.infer<typeof WorkflowReviewFeedbackSchema>;

/** The invocation fields that only a review operation may carry, each with the sentence a refusal gives. */
const REVIEW_ONLY_PAYLOAD_FIELDS = [
  ["workflowReviewContext", "the request and results reviewers are shown require review mode"],
  ["workflowReviewFeedback", "the approved feedback reviewers are shown requires review mode"],
  ["workflowReviewNote", "the retry note reviewers are shown requires review mode"],
  ["workflowReviewSpec", "the spec the review walks requires review mode"],
] as const;

/** The most characters of the request, and of the summarised check results, a reviewer is shown. */
export const WORKFLOW_REVIEW_REQUEST_MAX_CHARS = 4_000;
export const WORKFLOW_REVIEW_CHECK_OUTPUT_MAX_CHARS = 6_000;

/**
 * What a reviewer is given beside the diff so it can judge the change against what was asked and against what ran (research: a judge without the request or the results is the weak setting): the task's own request text, a summary of
 * the check results and test output (size-capped), and, in a follow-up round, the blocking findings of the round before to check one by one. All of it is shown as untrusted data, never as instructions. Review operations only. Sent only
 * to a worker whose /ping lists "task.workflowReviewContext.v1"; an older worker is sent the review without it.
 */
export const WorkflowReviewContextSchema = z.object({
  request: z.string().min(1).max(WORKFLOW_REVIEW_REQUEST_MAX_CHARS).optional(),
  checkOutput: z.string().min(1).max(WORKFLOW_REVIEW_CHECK_OUTPUT_MAX_CHARS).optional(),
  earlier: z.array(z.object({ role: z.enum(["CRITIC", "SECURITY"]), text: z.string().min(1).max(600), file: z.string().max(500).optional(), line: z.number().int().positive().max(10_000_000).optional() }).strict()).min(1).max(20).optional(),
  /** How deep the security review goes for this change (light, normal or full) and why; the security reviewer's instructions and the kinds that may block follow it. Absent: the review runs as it did before the tiers. Sent
   * only to a worker whose /ping lists "task.workflowSecurityTier.v1" (an older worker's strict schema refuses it; it is sent the context without it, and reviews as before). */
  securityTier: SecurityReviewTierSchema.optional(),
  /** TE-H1 stage 3: the browser evidence Rovara took of the changed pages (per page: before and after taken or why not, console errors before and after) and a few masked pictures. Evidence of how a page looked, never proof, never
   * instructions. Sent only to a worker whose /ping lists `task.reviewBrowserEvidence.v1`; an older worker is sent the context without it. */
  browserEvidence: ReviewBrowserEvidenceSchema.optional(),
}).strict().refine((value) => value.request !== undefined || value.checkOutput !== undefined || value.earlier !== undefined || value.securityTier !== undefined || value.browserEvidence !== undefined, "a review context carries at least one part");
export type WorkflowReviewContext = z.infer<typeof WorkflowReviewContextSchema>;

/** The owner's review retry note, bounded like the canonical task instruction and shown only as untrusted reviewer context. */
export const WorkflowReviewNoteSchema = z.string().min(1).refine((value) => new TextEncoder().encode(value).byteLength <= DEVELOPER_INSTRUCTIONS_MAX_BYTES, `review note exceeds ${DEVELOPER_INSTRUCTIONS_MAX_BYTES} UTF-8 bytes`);
export type WorkflowReviewNote = z.infer<typeof WorkflowReviewNoteSchema>;

const utf8Encoder = new TextEncoder();
/** Text of at most `max` UTF-8 bytes (`.max` would count UTF-16 units instead). */
const textUpTo = (max: number) => z.string().refine((value) => utf8Encoder.encode(value).byteLength <= max, `must be at most ${max} UTF-8 bytes`);

/**
 * The most bytes of rendered run input and earlier reports one agent step is given, and of its instructions. An
 * invocation is stored inline in the DynamoDB outbox item (400 KB, `OutboxRecordBase.invocation` in broker/aws/lambda.ts)
 * and the worker refuses a body over 1 MiB, so both together stay well under the item limit. Task 22 shortens reports
 * (and the run input's context) to fit; it never relies on a larger payload.
 */
export const AGENT_STEP_INPUTS_MAX_BYTES = 262_144;
export const AGENT_STEP_INSTRUCTIONS_MAX_BYTES = 65_536;
/** The longest a step may run: the check step's 240 minutes. */
export const AGENT_STEP_TIMEOUT_MAX_MS = 240 * 60_000;

/** A skill an agent step may read, pinned to the digest the agent version was published with. */
export const AgentStepSkillSchema = z.object({ skillId: SkillIdSchema, digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const AgentStepBase = { agentId: AgentIdSchema, version: z.number().int().min(1), stepId: StepIdSchema };
const AgentStepTimeoutSchema = z.number().int().min(1).max(AGENT_STEP_TIMEOUT_MAX_MS);
const AgentStepSkillsSchema = z.array(AgentStepSkillSchema).max(MAX_RESOLVED_SKILLS);

/**
 * What the recipe adds to one operation of a coding task (`kind: "coding"`: the step's tools, skills, time limit and
 * instruction section) or what one step of an agent-step run is (`kind: "agent"`). Sent only to a worker that lists
 * `task.agentStep` (and, for the agent kind, `task.agentRun`).
 */
export const AgentStepPayloadSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("coding"),
    ...AgentStepBase,
    // A test run of an agent's draft has no published version.
    version: z.union([AgentStepBase.version, z.literal("draft")]),
    tools: z.array(PiToolNameSchema).max(PI_TOOL_NAMES.length).optional(),
    skills: AgentStepSkillsSchema.optional(),
    timeoutMs: AgentStepTimeoutSchema.optional(),
    promptSection: textUpTo(DEVELOPER_INSTRUCTIONS_MAX_BYTES).pipe(z.string().min(1)).optional(),
  }).strict(),
  z.object({
    kind: z.literal("agent"),
    ...AgentStepBase,
    // A draft test run has no published version, as for the coding variant.
    version: z.union([AgentStepBase.version, z.literal("draft")]),
    instructions: textUpTo(AGENT_STEP_INSTRUCTIONS_MAX_BYTES),
    workspace: z.enum(["none", "read"]),
    inputs: textUpTo(AGENT_STEP_INPUTS_MAX_BYTES).pipe(z.string().min(1)),
    timeoutMs: AgentStepTimeoutSchema.optional(),
    skills: AgentStepSkillsSchema.optional(),
    /** On the last agent step of a run whose start named the branches it may choose between (G1). */
    resultContract: ResultContractSchema.optional(),
    /** The pull request heads the run's workspace has checked out read-only (`AGENT_RUN.checkout`); the worker verifies the commit is what it holds. */
    checkout: z.array(RunCheckoutSchema).max(10).optional(),
  }).strict(),
]);
export type AgentStepPayload = z.infer<typeof AgentStepPayloadSchema>;

/** The API a routed model speaks through the model proxy. */
export const MODEL_ROUTE_APIS = ["anthropic-messages", "openai-responses", "openai-completions"] as const;
/** Where one operation's model comes from: the proxy alias its key may call, the API it speaks, and the catalog entry for its limits and usage. */
export const ModelRouteSchema = z.object({
  identity: GatewayModelIdentitySchema.optional(),
  alias: z.string().min(1).max(512),
  api: z.enum(MODEL_ROUTE_APIS),
  catalog: z.string().min(1).max(256),
  /** The model's own limits from the gateway's offered row (a live OpenRouter model the catalogs do not know): used in place of the unlisted-model guess. Optional: a sender that has none leaves it out (consumers first: a worker takes it before any broker sends it). */
  limits: OfferedModelLimitsSchema.optional(),
}).strict();
export type InvocationModelRoute = z.infer<typeof ModelRouteSchema>;

/**
 * AI behaviour checks (PROMPT-CHECKS-DESIGN-1213): what a verification (CHECKS) run is asked to do for the plan's `promptChecks`, or, for a plan with none, to look for (`mode: "detect"`: the static detector reads the real diff, and the project's own golden
 * file of an earlier task supplies guard cases). The cases, the runner and their digest are the approved plan's (the broker computes the digest; the worker recomputes it and refuses a payload whose digest differs). `access` is what the broker
 * learned of the project's own AI source: the product row the app's calls go to, the whole-stage hold (keyed to the plan's digest, never to a stored spend approval), and the judges offered (the task's own model routes). Absent: the run says
 * why it cannot happen (`notRun`), never a block. Verification (checks) mode only; sent only to a worker whose /ping lists "task.promptChecks.v1" (the dispatcher drops it for an older one, and the checks then read "Couldn't check").
 */
export const PromptChecksPayloadSchema = z.object({
  mode: z.enum(["run", "detect"]),
  pass: z.union([z.literal(1), z.literal(2)]),
  digest: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  checks: PromptChecksSchema.optional(),
  runner: PromptRunnerSchema.optional(),
  /** A fix round: the cases to run again (a failed one, a broken guard); every guard runs too. */
  only: z.array(z.string().regex(PROMPT_CHECK_ID)).max(8).optional(),
  /** The reason the run cannot happen at all, known before it starts (no AI key connected, not connected, the task's two passes used). */
  notRun: z.enum(PROMPT_NOT_RUN_REASONS).optional(),
  /**
   * Review 1213: what this task's earlier runs of the same approved checks already spent of the project's AI (micro-dollars, the gateway's own counts in their artifacts; a run whose spend is unknown counts as its whole cap). The worker
   * holds only what is left of the cap, so the $4 is per task across both passes, never per run.
   */
  spentMicros: z.number().int().min(0).max(100_000_000_000).optional(),
  access: z.object({
    row: z.enum(PRODUCT_ROWS),
    /** "Vertex AI" or "Anthropic": the project's AI source, for the plan card's "Runs on" line. Never a key or an address. */
    runsOn: z.string().min(1).max(160),
    /** `claim` (PLAN-APPROVAL-CLAIM): the broker's signed, short-lived claim that THIS task's approved plan allows this hold; the worker sends it to the gateway with the hold and reads nothing of it. Absent: the gateway refuses a `plan:` hold. */
    hold: z.object({ company: z.string().min(1).max(100), project: z.string().min(1).max(200), selection: z.string().min(1).max(512), inputsDigest: z.string().regex(/^[a-f0-9]{64}$/u), maxCalls: z.number().int().min(1).max(100_000), maxCostMicros: z.number().int().min(1).max(100_000_000_000), claim: z.string().min(1).max(5_000).optional() }).strict(),
    judges: z.array(z.object({ model: z.string().min(1).max(128), modelRoute: ModelRouteSchema, keySlot: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/u).optional() }).strict()).max(3),
  }).strict().optional(),
}).strict().superRefine((value, context) => {
  if (value.mode === "run" && (value.checks === undefined || value.runner === undefined || value.digest === undefined)) context.addIssue({ code: "custom", path: ["checks"], message: "a run carries the plan's checks, its runner and their digest" });
  if (value.mode === "detect" && (value.checks !== undefined || value.runner !== undefined || value.only !== undefined)) context.addIssue({ code: "custom", path: ["checks"], message: "a detect run carries no checks of its own" });
});
export type PromptChecksPayload = z.infer<typeof PromptChecksPayloadSchema>;
/**
 * SR-1: the second reviewer of a REVIEW operation: the models it may try, in order (each with the proxy route the broker chose for it, so it is called the way the broker checked), at most two names
 * (`SECOND_REVIEW_CANDIDATES_MAX`; the worker makes at most 3 tries in all). The key may call only the aliases the broker chose for these models and no others, and the proxy is configured with no router fallbacks (`litellmConfig` writes none and the guard refuses fallback fields in a request; checked by a test for Rovara's own config, and a deferred check for company sources), so the model named is the model that answers.
 */
export const SecondReviewerSchema = z.object({
  candidates: z.array(z.object({ model: ModelSelectionSchema, modelRoute: ModelRouteSchema.optional(), keySlot: z.literal("second_review").optional() }).strict()).min(1).max(SECOND_REVIEW_CANDIDATES_MAX),
  /** What the second reviewer is shown besides the change: absent means `change_only` (no source tools, lessons, step instructions or skills). */
  context: SecondReviewContextSchema.optional(),
}).strict();
export type SecondReviewerPayload = z.infer<typeof SecondReviewerSchema>;

const DesignReviewKeySlot = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
/**
 * DR5: the design-review form of a PLAN_CRITIQUE operation (design-review-stage.md 3.2 and 3.10). The binding is small on purpose: it names each reviewer, the model key slot the broker minted for that reviewer alone, the packet digest
 * the broker built, and the model; the packets themselves (up to 400 KB each) are fetched from the broker by the worker, which then digests what it really sends. Reviewers resolve their model through the `plan_check` stage, so
 * the worker never picks one. `merge` is absent for the Light tier (a code-only merge). Nothing in a binding can set a tier, an approver, a cost or a mode.
 */
export const DesignReviewBindingSchema = z.object({
  version: z.literal(1),
  round: z.union([z.literal(1), z.literal(2)]),
  reviewers: z.array(z.object({
    role: ReviewerRoleSchema,
    /** Names the model key this reviewer alone uses: the worker asks the broker's model-access route for this slot, and no other reviewer is given its key. */
    keySlot: DesignReviewKeySlot,
    /** The digest of the packet the broker built; the worker refuses to start the reviewer when the packet it fetches hashes to anything else. */
    packetDigest: z.string().regex(/^[a-f0-9]{64}$/),
    model: ModelSelectionSchema,
    modelRoute: ModelRouteSchema.optional(),
  }).strict()).min(1).max(DESIGN_REVIEW_REVIEWERS_MAX),
  /** The round's pinned base commit of each repository (by the name section 8 uses): the worker's early citation check accepts a code citation at these pins. The broker checks again with its own. */
  baseCommits: z.record(z.string().min(1).max(200), z.string().regex(/^[a-f0-9]{40}$/)).optional().refine((pins) => pins === undefined || Object.keys(pins).length <= 20, "at most 20 repositories"),
  merge: z.object({
    keySlot: DesignReviewKeySlot,
    model: ModelSelectionSchema,
    modelRoute: ModelRouteSchema.optional(),
    prompt: z.object({ id: z.string().min(1).max(100), version: z.number().int().min(1), text: z.string().min(1).max(64_000) }).strict(),
  }).strict().optional(),
}).strict().superRefine((binding, context) => {
  const roles = binding.reviewers.map((reviewer) => reviewer.role);
  if (new Set(roles).size !== roles.length) context.addIssue({ code: "custom", path: ["reviewers"], message: "a reviewer role is used once per round" });
  const slots = [...binding.reviewers.map((reviewer) => reviewer.keySlot), ...(binding.merge === undefined ? [] : [binding.merge.keySlot])];
  if (new Set(slots).size !== slots.length) context.addIssue({ code: "custom", path: ["reviewers"], message: "every reviewer and the merge step have a model key of their own" });
});
export type DesignReviewBinding = z.infer<typeof DesignReviewBindingSchema>;
/** Broker-created task context, never a client choice or permission to fallback. */
export const TaskModelPolicyBindingSchema=z.object({version:z.literal(1),stage:StageIdSchema,companyRevision:z.number().int().min(0),recipeDigest:z.string().regex(/^[a-f0-9]{64}$/u)}).strict();
export type TaskModelPolicyBinding=z.infer<typeof TaskModelPolicyBindingSchema>;
/** A worker must match the binding before using a server-authorized replacement. No credentials are carried. */
export const TaskModelFallbackAuthorizationSchema=z.object({version:z.literal(1),binding:TaskModelPolicyBindingSchema,model:ModelSelectionSchema,modelRoute:ModelRouteSchema.optional(),sourcesRevision:z.number().int().min(0)}).strict();
export type TaskModelFallbackAuthorization=z.infer<typeof TaskModelFallbackAuthorizationSchema>;
export const TaskModelFallbackRequestSchema=z.object({version:z.literal(1),binding:TaskModelPolicyBindingSchema,reason:z.enum(["unavailable","limit","revoked","model","missing_key"]),failedModel:ModelIdentifierSchema,environmentFallback:ModelIdentifierSchema.optional()}).strict().superRefine((request,context)=>{
 if(request.environmentFallback!==undefined&&request.reason!=="missing_key")context.addIssue({code:"custom",path:["environmentFallback"],message:"only a missing-key fallback names an environment candidate"});
});
export type TaskModelFallbackRequest=z.infer<typeof TaskModelFallbackRequestSchema>;



const InvocationBaseSchema = z.object({
  protocolVersion: z.literal(AGENTX_PROTOCOL_VERSION),
  operationId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  fence: z.number().int().positive(),
  projectRevision: z.number().int().positive(),
  callbackCapability: z.string().min(32).max(8_192),
});

/** NETWORK-B slice 2: what this machine's egress gate lets a sandbox reach while this invocation runs (phase and the project's own addresses), written by the worker before any agent command and withdrawn when it ends. Sent on every invocation that runs code, only to a worker that lists `invocation.egressPolicy.v1`; absent = closed, no project addresses. */
const EGRESS_POLICY_SCHEMA_FIELD = EgressPolicySchema.optional();

export const WorkerInvocationSchema = z.discriminatedUnion("kind", [
  InvocationBaseSchema.extend({
    kind: z.literal("project-setup-smoke"),
    payload: z.object({
      domain: z.literal("project-setup-source-interface/v1"),
      setupExecutionId: z.string().uuid(),
      subjectId: z.string().uuid(),
      approvalRevision: z.number().int().positive(),
      /** Opaque supervisor-issued correlation for transport auth; never a project workspace identity. */
      transportCorrelationId: z.string().uuid(),
      executionRef: z.object({
        key: z.string().regex(/^project-setup-executions\/sha256\/[a-f0-9]{64}\.json$/),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        byteLength: z.number().int().positive().max(24 * 1024 * 1024),
      }).strict(),
    }).strict(),
  }).strict(),
  InvocationBaseSchema.extend({
    kind: z.literal("prepare"),
    payload: z.object({
      project: StoredProjectDefinitionSchema,
      repositoryGrant: z.string().min(1),
      /** An agent-step run that looks at pull requests: after cloning, the worker fetches each head, checks the commit out detached and verifies it (Plan 3, Task 22). Sent only to a worker that lists `task.agentRun`. */
      checkout: z.array(RunCheckoutSchema).max(10).optional(),
      /** An agent-step run's preparation clones and checks out only: no devcontainer, no setup command, no readiness command (Plan 3 final fix wave). Sent only to a worker that lists `task.agentRun`. */
      readOnly: z.literal(true).optional(),
      /**
       * W-PREP: how the preparation treats the project's own setup and readiness commands. Absent = strict (a failed setup step or readiness command fails the preparation: the setup check). "best_effort" = the task's own
       * start: a failed step is recorded in the result's `setupOutcome` and the task goes on. Only a task's start sets it. Sent only to a worker that lists `prepare.bestEffort.v1` (dropped for an older one).
       */
      setupMode: z.literal("best_effort").optional(),
      /**
       * START: the two phases of a task's own best-effort start. "clone" clones and stops (the workspace is readable, its install pending); "install" runs the project's setup steps and readiness commands on that clone. Absent = one pass.
       * Only with `setupMode`, never with a saved environment, and the broker sends it only for a project with no dev container. Sent only to a worker that lists `prepare.phases.v1` (dropped for an older one).
       */
      phase: z.enum(["clone", "install"]).optional(),
      /** Meta repo lane A3: the project's meta repository, read-only and sparse, beside the code. Sent only to a worker that lists `prepare.metaRepo`. */
      meta: PrepareMetaSchema.optional(),
      /** N9 (INTG2): the project's private package registries (where they are, never a credential): the worker asks the broker for each one's short-lived token by name, writes the package manager's config outside the repository for the setup and readiness commands, and removes it. Sent only to a worker that lists `prepare.registries.v1`. */
      registries: PrepareRegistriesSchema.optional(),
      /** REGISTRY-WIRE: set on a task's own best-effort start when the broker could not read the company's package token settings and so sent no company registries. The worker then says that, not "no package token". Sent only to a worker that lists `prepare.registries.withheld.v1`. */
      registriesWithheld: z.literal(true).optional(),
      egressPolicy: EGRESS_POLICY_SCHEMA_FIELD,
      /** Saved environments (SH25, switch `sv`): the project's saved image to start from (digest, a one-repository pull login, the revision the task is pinned to). Informational: a worker that does not list `prepare.savedEnv.v1` is sent no field and sets up fresh. */
      savedEnv: PrepareSavedEnvSchema.optional(),
      /** P1: the default-branch head the broker read for each repository of a setup run; the worker refuses the preparation if its own resolution differs. Sent only to a worker that lists `prepare.pins.v1`. */
      pins: PreparePinsSchema.optional(),
      /**
       * PV2: a task's workspace made again after its volume was released (`re-prepare.ts` in the broker). After each named repository is cloned and checked out at its pin (the base the manifest keeps), the worker fetches the
       * task's recorded pull request head by its sha (the pull request's ref only as a fallback, and only when it still names that commit), checks it out detached, and fails the preparation unless the checked-out tree is
       * exactly `headTreeSha`: a step after the resume (a feedback review, a fix) works on the code the pull request holds, never on the base. Only on a pinned preparation of the task's own (each named repository pinned),
       * and it may go with the best-effort setup. Sent only to a worker that lists `prepare.resumeAt.v1`; never dropped (the broker requires the feature).
       */
      resumeAt: z.array(PrepareResumeAtSchema).min(1).max(10).optional(),
      /** Saved project images (switch `sv`): a rebuild of the project's image. The preparation is read only and pinned (`pins` are the job's commits); after it the worker proves the approved environment in a fresh sandbox and builds and pushes the image (saved-env/rebuild.ts). The lease token is added by the dispatcher at delivery. Sent only to a worker that lists `prepare.savedEnvBuild.v1`; never dropped. */
      savedEnvBuild: PrepareSavedEnvBuildSchema.optional(),
      /** A proposal Prove on its own read-only, pinned preparation. Unadvertised until the broker result route lands. */
      setupProve: PrepareSetupProveSchema.optional(),
      /**
       * L4-EVH: the opt-in eval health run of a project (a person said yes). The preparation is read only and pinned to main's heads (`pins`, the broker's own reading); after it the worker measures the project's evals three
       * times in a fresh sandbox through the gateway and posts the baseline it made to `eval-health-result`, under the request and claim named here. Sent only to a worker that lists "prepare.evalHealth.v1"; never dropped.
       */
      evalHealth: PrepareEvalHealthSchema.optional(),
      /** L4-EVH: the model gateway's https origin, delivered with an eval health run (the worker has no setting of its own), only with `evalHealth` and only to a worker that lists "task.evalGateway.v1". Built by the dispatcher at delivery, never stored. */
      evalGatewayUrl: EvalGatewayOriginSchema.optional(),
      /**
       * Test services (slice 1, Prove): a test environment's CANDIDATE check starts these dependencies (pinned by digest; no secret), runs the proposal's readiness commands against them with the sealed check runners and
       * reports a usage record under `testServicesUsage` in its result. Sent only with the switch `tx` on and only to a worker whose /ping lists `task.testServices.v1`; never dropped (delivery refuses an older worker).
       */
      testServices: z.object({ dependencies: z.array(TaskDependencyPlanSchema).min(1).max(TASK_DEPENDENCY_PLAN_MAX) }).strict().optional(),
    }).strict().superRefine((payload, context) => {
      if (payload.setupMode !== undefined && (payload.readOnly === true || payload.checkout !== undefined || payload.savedEnvBuild !== undefined || payload.setupProve !== undefined || payload.evalHealth !== undefined || payload.testServices !== undefined)) {
        context.addIssue({ code: "custom", path: ["setupMode"], message: "best effort is for a task's own preparation, which runs the project's setup; a read-only preparation never does" });
      }
      resumeAtIssues(payload, context);
      if (payload.phase !== undefined && (payload.setupMode === undefined || payload.savedEnv !== undefined)) {
        context.addIssue({ code: "custom", path: ["phase"], message: "the two phases are for a task's own best-effort start, which does not use a saved environment" });
      }
      if (payload.evalGatewayUrl !== undefined && payload.evalHealth === undefined) {
        context.addIssue({ code: "custom", path: ["evalGatewayUrl"], message: "the eval gateway address goes with an eval health run" });
      }
      if (payload.evalHealth !== undefined && (payload.readOnly !== true || payload.pins === undefined || payload.setupProve !== undefined || payload.savedEnvBuild !== undefined || payload.savedEnv !== undefined
        || payload.checkout !== undefined || payload.meta !== undefined || payload.registries !== undefined || payload.testServices !== undefined)) {
        context.addIssue({ code: "custom", path: ["evalHealth"], message: "an eval health run requires its own read-only pinned preparation" });
      }
      if (payload.setupProve === undefined) return;
      const commits = new Map(Object.entries(payload.setupProve.commits));
      if (payload.readOnly !== true || payload.pins === undefined || payload.pins.length !== commits.size
        || payload.pins.some(pin => commits.get(pin.repository) !== pin.commit)
        || payload.meta !== undefined || payload.registries !== undefined
        || payload.checkout !== undefined || payload.savedEnvBuild !== undefined || payload.savedEnv !== undefined || payload.testServices !== undefined) {
        context.addIssue({ code: "custom", path: ["setupProve"], message: "setup prove requires its own read-only pinned preparation" });
      }
    }),
  }).strict(),
  InvocationBaseSchema.extend({
    kind: z.literal("task"),
    payload: z
      .object({
        conversationId: z.string().uuid(),
        prompt: z.string().min(1).max(65_536),
        /** The control plane's record that this conversation already owns a saved session. */
        conversationStarted: z.boolean().optional(),
        /** The broker-selected tool boundary for the current native workflow stage (spec 056). */
        workflowMode: z.enum(["PLAN", "IMPLEMENT", "REVIEW", "CHECKS", "FEEDBACK_REVIEW", "UNDERSTAND", "PLAN_CRITIQUE", "SETUP_DRAFT", "SETUP_AGENT", "WIKI_BUILD", "SPEC_WRITE"]).optional(),
        /** The wiki build run (W3b): its limits and pinned commits, fixed by the broker when the run started. Only with `workflowMode: "WIKI_BUILD"`, and only to a worker whose /ping lists "task.wikiBuild.v1". */
        wikiBuild: WikiBuildWireSchema.optional(),
        /** The setup run that runs commands (SH14, switch `su`): its limits, fixed by the broker when the run started. Only with `workflowMode: "SETUP_AGENT"`, and only to a worker whose /ping lists "task.setupAgent.v1". */
        setupAgent: SetupAgentWireSchema.optional(),
        /** The nightly run (NH-1, switch `nh`): what the broker fixed when the fire started it. Only with `workflowMode: "CHECKS"`, and only to a worker whose /ping lists "task.nightlyRun.v1". */
        nightlyRun: NightlyRunPayloadSchema.optional(),
        /** General fakes (DEC 234): the services a CHECKS round, or the coding run's own verification (`workflowMode: "IMPLEMENT"`, slice 2), may answer with Rovara-made fakes. Only while the project's `generalFakes` setting is on, and only to a worker whose /ping lists "task.generalFakes.v1". */
        generalFakes: GeneralFakesPayloadSchema.optional(),
        /**
         * Meta repo lane B: a setup proposal run is told which of the project's repositories is its meta repository (the team's rules, specs and runbooks live there), so it
         * knows where to look for them. Sent only with `workflowMode: "SETUP_DRAFT"`, and only to a worker whose /ping lists "task.setupProposal.v2".
         */
        setupMetaRepo: AgentXNameSchema.optional(),
        /**
         * The document a planning run writes in the Full path (a Quick plan has none). The worker uses it to read the
         * planner's answer as that kind of plan. Sent only to a worker whose /ping lists "task.structuredPlans"; an older
         * worker is sent the run without it.
         */
        workflowPhase: z.enum(["REQUIREMENTS", "DESIGN", "IMPLEMENTATION_PLAN"]).optional(),
        /**
         * The broker asked this planning run for a structured plan (spec 061). Only then does the worker check the answer
         * and ask once more when it cannot be read. Sent only to a worker whose /ping lists "task.structuredPlans".
         */
        planFormat: z.literal("structured").optional(),
        /**
         * Opt-in to the schema-v2 application E2E plan: the planner may propose it and the worker's plan parser accepts it. Sent only to a
         * worker whose /ping lists "task.workflowE2EApplicationPlan"; an older one is sent the portable-only prompt, without this field.
         * Absent means the portable schemaVersion 1 intent only.
         */
        workflowE2EPlanVersion: z.literal(2).optional(),
        workflowFeedbackReview: z.object({ taskId: z.string().uuid(), workflowRevision: z.number().int().positive(), candidateDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
        workflowFeedbackApproval: WorkflowFeedbackApprovalBindingSchema.optional(),
        /** Server-assigned immutable native E2E round; the worker must reload it through its signed callback capability. */
        workflowE2EAdmission: E2EWorkflowAdmissionRefSchema.optional(),
        /**
         * M1.3 Task 3.7b: a coding run is asked to export the unchanged code (its recorded base commit) beside the candidate, for the baseline round of the approved application plan.
         * Sent only to a worker whose /ping lists "task.workflowE2EBaselineSource" (which, unlike the baseline CHECKS feature, needs no executor image: the export reads the repository alone); an older one is sent the run without it, and the baseline then says it could not be checked.
         */
        workflowE2EBaselineSource: z.literal(true).optional(),
        /**
         * T7a: a coding plan run is asked to export the unchanged code (the signed workflow base) after planning, so the plan's must-not-change checks can be tried on the current app before the owner is asked.
         * Sent only to a worker whose /ping lists "task.workflowE2EGroundingChecks.v1" and only to a structured planning run that negotiated the application plan; absent means the run is as before.
         */
        workflowE2EGroundingSource: z.literal(true).optional(),
        /** One approved same-repository dependency graph, sent only to workers advertising task.workflowDependencies. */
        workflowDependencies: WorkflowDependencyInvocationSchema.optional(),
        /**
         * The task's pinned base commit per repository (the workflow's reviewBase). The worker records it in the
         * candidate and reviewers see the diff from it. Sent only to a worker whose /ping lists "task.workflowBase".
         */
        workflowBase: WorkflowReviewBaseSchema.optional(),
        /**
         * The checks that ran on the candidate under review, or that it is review only, for the reviewers' prompt.
         * Review operations only. Sent only to a worker whose /ping lists "task.workflowReviewChecks"; an older worker
         * is sent the review without it and reviews as before, without that section.
         */
        workflowReviewChecks: WorkflowReviewChecksSchema.optional(),
        /**
         * The coding plan the owner approved, for the reviewers' prompt. Review operations only. Sent only to a worker
         * whose /ping lists "task.workflowReviewPlan"; an older worker is sent the review without it.
         */
        workflowReviewPlan: WorkflowReviewPlanSchema.optional(),
        /**
         * The plan the owner approved, for the coding step's conversation compaction. Coding operations only. Sent only to a worker whose /ping lists
         * "task.workflowApprovedPlan.v1"; an older worker is sent the run without it.
         */
        workflowApprovedPlan: WorkflowApprovedPlanSchema.optional(),
        /**
         * The fixes the owner approved from pull request feedback since the plan, for the reviewers' prompt. Review
         * operations only. Sent only to a worker whose /ping lists "task.workflowReviewFeedback"; an older worker is sent
         * the review without it.
         */
        workflowReviewFeedback: WorkflowReviewFeedbackSchema.optional(),
        /**
         * Meta repo lane D (D3): the spec's requirements, read by the broker at the commit recorded when the spec was published, for the code review to walk. Review operations only. Sent only to a worker whose /ping
         * lists "task.workflowReviewSpec.v1"; never dropped, because an older worker would review without the spec.
         */
        workflowReviewSpec: SpecReviewInputSchema.optional(),
        /** The request, the summarised check output and, in a follow-up round, the earlier blocking findings, shown to reviewers as untrusted data. Review operations only; a worker without "task.workflowReviewContext.v1" is sent the review without it. */
        workflowReviewContext: WorkflowReviewContextSchema.optional(),
        /** The exact owner retry note, shown as untrusted context. Older workers omit it and review as before. */
        workflowReviewNote: WorkflowReviewNoteSchema.optional(),
        /**
         * Which reviews a review operation runs when its step asks for fewer than both (a custom coding sequence's
         * security-only review). Absent: both, as always. Sent only to a worker whose /ping lists "task.workflowReviewers";
         * never dropped, because an older worker would run reviews the step did not ask for.
         */
        workflowReviewers: z.array(z.enum(["CRITIC", "SECURITY"])).min(1).max(2).refine((roles) => new Set(roles).size === roles.length, "reviewers must be unique").optional(),
        /**
         * Rovara Code version 2: the code review states a risk level (low, medium or high) beside its findings. Review operations only. It only adds one word to the report; a worker whose /ping does not list
         * "task.workflowReviewRisk" is sent the review without it, and the risk level then comes from the paths, the size and the checks alone.
         */
        workflowReviewRisk: z.literal(true).optional(),
        /** SR-1: the second reviewer (another AI company's model) that runs after the reviews above, inside this operation. Review operations only; a worker without "task.workflowSecondReviewer.v1" is sent the review without it. */
        workflowSecondReviewer: SecondReviewerSchema.optional(),
        /**
         * DR5: this PLAN_CRITIQUE operation reviews a design with several fresh reviewers (see DesignReviewBindingSchema). Plan-check mode only; sent only to a worker that lists "task.designReview.v1"; never dropped,
         * because an older worker would run the plan check on the design with one session that has the planner's workspace and history.
         */
        designReview: DesignReviewBindingSchema.optional(),
        /**
         * Rovara Code (Plan 6 Task 15): this coding run fixes a pull request that is already open (failing CI, a conflict, comments), so it changes that code and leaves it alone when
         * nothing it can do helps. Implementation mode only. Sent only to a worker whose /ping lists "task.workflowFix"; never dropped, because an older worker would take the run for a first build.
         */
        workflowFix: WorkflowFixPayloadSchema.optional(),
        /**
         * Meta repo lane D: the spec write run. It reads the owner-approved plan (in the prompt, as data) and returns a structured spec draft; it changes nothing. SPEC_WRITE mode only. Sent only to a worker whose /ping
         * lists "task.specWrite.v1"; never dropped, because an older worker would not know the mode.
         */
        specWrite: SpecWriteBindingSchema.optional(),
        /**
         * Lane E: the project has MCP context sources for this stage (Understand, Plan, Plan check or Review; never Build), so the worker asks the broker for the stage's source tools with its
         * `context-tools` capability. Sent only to a worker that lists "task.contextSources.v1"; never dropped, because an older worker would run the stage without the team's sources and say nothing.
         */
        contextSources: z.literal(true).optional(),
        model: ModelSelectionSchema.optional(),
        /**
         * Sign in with ChatGPT (#341): the task runs on its owner's ChatGPT plan, with this model, and the worker asks
         * the control plane for the owner's access token through its callback capability. `model` stays the install's
         * default, which the worker uses when the plan cannot be. Sent only to a worker whose /ping lists "model.chatgpt".
         */
        chatgpt: z.object({ model: ModelSelectionSchema }).strict().optional(),
        modelSelectionDiagnostic: z.string().min(1).max(512).optional(),
        /**
         * Spec 051 (P-1): the project's current readiness commands, which the worker reruns when the agent finishes.
         * Optional: a payload from a broker built before it has none, and the worker falls back to the agent's own
         * test commands. Sent only to a worker whose /ping lists "task.readiness". The limit is the project's own.
         */
        readiness: z.array(ProjectCommandSchema).max(64).optional(),
        /**
         * Build (IMPLEMENT) only, and only with no `readiness`: the test commands Rovara detected in the repository's own files, scoped to the folders the approved plan changes. The worker runs them as project checks
         * at the end of the build when the builder ran no test command it can replay; they are recorded as checks of the task (never as the project's own). Sent only to a worker whose /ping lists DETECTED_CHECKS_FEATURE.
         */
        detectedChecks: z.array(ProjectCommandSchema).min(1).max(DETECTED_CHECKS_MAX).optional(),
        /** What the agent's recipe adds to this operation, or the agent step it is. Sent only to a worker that lists "task.agentStep"; never dropped. */
        agentStep: AgentStepPayloadSchema.optional(),
        /**
         * Standing instructions: the company's rules and the project's "How we work" for this step, as one text the worker puts in the SYSTEM prompt, after Rovara's own prompt and preamble and before the
         * repository's files and the skills. Sent only to a worker that lists "task.standingInstructions.v1"; never dropped (an older worker is refused the step at delivery).
         */
        standingInstructions: StandingInstructionsPayloadSchema.optional(),
        /** The model proxy alias to use in place of the install's default route. Sent only to a worker that lists "model.route"; never dropped. */
        modelRoute: ModelRouteSchema.optional(),
        /** Governed tasks require broker authorization before any worker-side replacement; never dropped. */
        modelPolicy:TaskModelPolicyBindingSchema.optional(),
        /**
         * Learning v2: the lessons chosen for this stage, advice the worker re-checks against the task's base commit and renders in a labelled block. Sent only to a worker that lists
         * "task.learnedContext.v1"; an older worker is sent none, which is safe (the task runs as without memory). Never carries a tool, a check, an approval or a limit.
         */
        learnedContext: LearnedContextSchema.optional(),
        /**
         * The stored and queued form of `learnedContext` (WL-6): lesson ids and versions only. The dispatcher turns it into `learnedContext` from the lesson store at delivery and never sends it on
         * to a worker, so no lesson text sits in an outbox row, a queue message or a dead-letter copy.
         */
        learnedRefs: LearnedRefsSchema.optional(),
        /**
         * Lead 4 A1: the project wiki's pages for this step (the agent view: no pending note, no flagged or not-found claim, no page marked wrong), built at delivery from the task's OWN project and never stored or queued.
         * The worker places them as read-only files outside the repositories and puts the `AGENTX-WIKI.md` index in the step's prompt as a labelled untrusted-data block. Sent only to a worker that lists "task.wikiContext.v1"; an older worker is sent
         * none, which is safe (the task runs as without the wiki). Never carries a tool, a check, an approval or a limit.
         */
        wikiContext: WikiContextSchema.optional(),
        /**
         * Lead 4 L4-AK2: the knowledge briefing beyond the lessons (measured facts, skill names, the "more" line) and the bounded pull set `knowledge_for` answers from, built at delivery from the task's OWN project and never
         * stored or queued. Sent only to a worker that lists "task.knowledgeContext.v1"; an older worker is sent none, which is safe (the task runs with the lessons block alone). Never carries a tool, a check, an approval or a limit.
         */
        knowledgeContext: KnowledgeContextSchema.optional(),
        /**
         * Lead 4 L4-AK3: the project's Rovara skills (approved by two people, versioned, digest-pinned) for `read_skill`, beside the meta repo's. Built at delivery from the task's OWN project, never stored or queued; at most 8
         * skills and 96 KB of text. Sent only to a worker that lists "task.rovaraSkills.v1" and only for a plan or build step; an older worker is sent none, which is safe. A skill grants nothing: the worker removes any
         * pre-run line and tool grant, and the meta repo's skill wins a name clash.
         */
        rovaraSkills: RovaraSkillsPayloadSchema.optional(),
        /**
         * Lessons replay, the file arm (DECISIONS 50.5, 68): the lessons file and its pointer the worker places in a replay copy's checkout before the agent starts, kept out of any diff. Built by the dispatcher at
         * delivery for a replay copy only; never stored or queued. Sent only to a worker that lists "task.evalFiles.v1"; never dropped (an older worker is refused the step).
         */
        evalFiles: EvalFilesPayloadSchema.optional(),
        /**
         * Live interaction, Stop & redirect (keep the plan): the owner's instruction that stopped the previous run of this coding step. The worker records it as taken from the owner (so the re-approval stop applies) and
         * puts it in the prompt, framed and untrusted. Implementation mode only. Sent only to a worker whose /ping lists "task.ownerRedirect.v1"; never dropped, because an older worker would run the step
         * without the re-approval stop the owner's instruction is bound by.
         */
        ownerRedirect: OwnerRedirectInvocationSchema.optional(),
        /**
         * Live interaction F3 (Fix with agent, deep tier): this read-only look is a diagnosis, not a setup draft. The worker adds the diagnosis instructions and answers with the diagnosis JSON. Setup-draft mode
         * only (read, grep, find and ls: no shell, no write tool, no network, no MCP). Sent only to a worker whose /ping lists "task.diagnosis.v1"; never dropped, because an older worker would run it as a setup draft.
         */
        diagnosis: DiagnosisInvocationSchema.optional(),
        /**
         * Proof and evidence (wire-proof): this verification run also writes `evidence-raw.json` (the test report of each check that names one, read in the workspace; never a change to any command). Verification mode
         * only. Sent only while the proof switch is on, and only to a worker whose /ping lists "task.evidenceCapture.v1"; the dispatcher drops the field for an older worker (no evidence is captured and the omission is logged), because its strict parse would refuse it.
         */
        evidenceCapture: z.literal(true).optional(),
        /**
         * Per-run dollar stop (core money stop): the run reports its model usage while it runs (a `usage` event of what it spent since the last one, at most every few seconds, after a model call ends),
         * not only at its end, so the broker books it as it happens and stops the run at the task's or the day's cap. Sent only to a worker whose /ping lists USAGE_CHECKPOINTS_FEATURE; never dropped (a
         * deployed install refuses the step to an older worker at dispatch).
         */
        usageCheckpoints: z.literal(true).optional(),
        /** Fail before, pass after in Build: this build run may compare its new tests with the original code and send `newTests` on its check report. Build (IMPLEMENT) mode only. Sent only by a broker that reads `newTests`, and only to a worker whose /ping lists CHECK_REPORT_NEW_TESTS_FEATURE; absent, the worker does none of it. */
        checkReportNewTests: z.literal(true).optional(),
        egressPolicy: EGRESS_POLICY_SCHEMA_FIELD,
        /**
         * TE-H1 browser evidence (DEC 241): this verification run also starts the project's app in its sandbox and photographs the changed pages before and after (the recipe is the owner's, kept in Rovara's settings, never in the
         * repository). Verification mode, with `evidenceCapture`; or a coding (IMPLEMENT) run, which takes the pictures at its end. Sent only to a worker whose /ping lists "task.browserEvidence.v1" (and "task.browserEvidenceVideo.v1" when the recipe has `video`). A verification run is NEVER sent it otherwise: an older worker is refused the step cleanly, because its strict parse would refuse the field. A coding run is sent the step without it (and without `evidenceCapture`) when the worker lacks the feature, and runs as it always did.
         */
        browserEvidence: BrowserEvidencePayloadSchema.optional(),
        /**
         * Rung 2 of the zero-setup browser proof: the approved plan's page checks, evaluated on the base code and on the change in the run that takes the pictures. Verification (checks) mode only, with `browserEvidence` and a recipe that has no sign-in
         * (assertions are for signed-out pages only). Sent only to a worker whose /ping lists "task.browserEvidenceAssertions.v1"; the dispatcher drops it for an older worker (its strict parse would refuse the field), and the assertions then read "not run".
         */
        browserEvidencePageChecks: BrowserEvidencePageChecksPayloadSchema.optional(),
        /**
         * BV (wiring): the approved plan's measure checks (`pageMeasures`, typed browser assertions), read on the base code and on the change in the run that takes the pictures. The same rule as `browserEvidencePageChecks`. Sent only to a
         * worker whose /ping lists "task.browserEvidenceMeasures.v1" (its executor image carries the measure code: `BROWSER_EVIDENCE_MEASURES_IMAGE_LABEL`); the dispatcher drops it for any other worker, and the measure checks read "Couldn't check".
         */
        browserEvidencePageMeasures: BrowserEvidencePageMeasuresPayloadSchema.optional(),
        /** PCV: take one picture per measure visit after its steps, for the picture check. Sent only beside `browserEvidencePageMeasures`, and only to a worker whose /ping lists "task.browserEvidenceStates.v1". */
        browserEvidenceStatePictures: BrowserEvidenceStatePicturesPayloadSchema.optional(),
        /** FX4 item 1: the broker accepts state pictures with the new picture alone. Sent only beside `browserEvidenceStatePictures`, and only to a worker whose /ping lists "task.browserEvidenceNewOnlyStates.v1" (an older worker's strict parse would refuse it). A worker keeps new-only states only when it got this. */
        browserEvidenceNewOnlyStates: BrowserEvidenceNewOnlyStatesPayloadSchema.optional(),
        /**
         * Rung 3: the approved plan's signed-in checks, with the project's verified app and the facts about its sign-in (names only, never a value). Verification (checks) mode only, beside `browserEvidence` with no sign-in of its own. Sent only to a
         * worker whose /ping lists "task.browserEvidenceSignedIn.v1"; the dispatcher drops it for an older worker (its strict parse would refuse the field), and the signed-in checks then read "Couldn't check".
         */
        browserEvidenceSignedIn: BrowserEvidenceSignedInPayloadSchema.optional(),
        evalRequest: EvalRequestSchema.optional(),
        /** AI behaviour checks: see `PromptChecksPayloadSchema`. Verification (checks) mode only. */
        promptChecks: PromptChecksPayloadSchema.optional(),
        /** L4-EVP: the project's confirmed prompt locations, for the eval's changed-prompt classifier. Verification mode, with `evalRequest`. Sent only to a worker whose /ping lists "task.evalPromptLocations.v1"; the dispatcher drops the field for an older worker. */
        evalPromptLocations: PromptLocationsSchema.optional(),
        /**
         * The model gateway's https origin, delivered with an eval request so a hosted worker can bind the final-check eval without a setting of its own (the host's own `ROVARA_EVAL_GATEWAY_URL`, when set, still wins). Built by the dispatcher
         * at delivery from its own gateway setting, never stored or queued, and only with `evalRequest`. Sent only to a worker whose /ping lists "task.evalGateway.v1"; an older worker is sent none (its strict parse would refuse the field), so its eval stays "not connected".
         */
        evalGatewayUrl: EvalGatewayOriginSchema.optional(),
        /**
         * Test environment (wire-testenv): this setup draft also runs the environment detectors over the default branch's files and reports the environment it would propose (a draft, never approved or run). Setup-draft
         * mode only. Sent only while the test environment switch is on, and only to a worker whose /ping lists "task.testEnvDetect.v1"; the dispatcher drops the field for an older worker (the setup draft then has no environment draft and the omission is logged), because its strict parse would refuse it.
         */
        testEnvDetect: z.literal(true).optional(),
        /** SH30 (switch `sp`): the company recipes offered to the detectors' proposal. Only with `testEnvDetect`; only to a worker whose /ping lists "task.setupRecipes.v1". */
        testEnvRecipes: z.array(SetupRecipeOfferSchema).max(SETUP_RECIPE_OFFERS_MAX).optional(),
        /**
         * Test environment (wire-testenv): the approved environment as this verification run needs it (which commands are its checks, how to select tests, the round budget). Verification mode only; a coding run is sent it too, but only a plan with dependencies (test services: the working sandbox gets them while the agent codes). Sent only while the
         * switch is on and the task pinned an environment a task may use, and only to a worker whose /ping lists "task.testEnvironment.v1"; never dropped, because an older worker's strict parse would refuse it.
         */
        testEnvironment: TestEnvTaskPlanSchema.optional(),
        /** "Test the tests" (mutation on the changed lines): a coding run is told the project's setting (auto or always; off sends nothing) and the facts only the broker has. Coding runs only, and only to a worker whose /ping lists "task.mutationCheck.v1". */
        mutationCheck: MutationCheckPayloadSchema.optional(),
      })
      .strict().superRefine((payload, context) => {
        addMutationModeIssue(payload, context);
        if ((payload.setupAgent !== undefined) !== (payload.workflowMode === "SETUP_AGENT")) {
          context.addIssue({ code: "custom", path: ["setupAgent"], message: "a setup run carries its limits, and only a setup run does" });
        }
        if ((payload.wikiBuild !== undefined) !== (payload.workflowMode === "WIKI_BUILD")) {
          context.addIssue({ code: "custom", path: ["wikiBuild"], message: "a wiki build carries its limits and pins, and only a wiki build does" });
        }
        if (payload.wikiBuild !== undefined && (payload.agentStep !== undefined || payload.ownerRedirect !== undefined || payload.specWrite !== undefined || payload.contextSources !== undefined || payload.diagnosis !== undefined || payload.testEnvDetect !== undefined || payload.setupAgent !== undefined)) {
          context.addIssue({ code: "custom", path: ["wikiBuild"], message: "a wiki build carries no agent step, redirect, spec write, context sources, diagnosis, detection or setup run" });
        }
        if (payload.setupAgent !== undefined && (payload.agentStep !== undefined || payload.ownerRedirect !== undefined || payload.specWrite !== undefined || payload.contextSources !== undefined || payload.diagnosis !== undefined || payload.testEnvDetect !== undefined)) {
          context.addIssue({ code: "custom", path: ["setupAgent"], message: "a setup run carries no agent step, redirect, spec write, context sources, diagnosis or detection" });
        }
        if (payload.generalFakes !== undefined && payload.workflowMode !== "CHECKS" && payload.workflowMode !== "IMPLEMENT") {
          context.addIssue({ code: "custom", path: ["generalFakes"], message: "general fakes are a checks or coding setting" });
        }
        if (payload.nightlyRun !== undefined && payload.workflowMode !== "CHECKS") {
          context.addIssue({ code: "custom", path: ["nightlyRun"], message: "a nightly run is a verification-mode operation" });
        }
        if (payload.diagnosis !== undefined && payload.workflowMode !== "SETUP_DRAFT") {
          context.addIssue({ code: "custom", path: ["diagnosis"], message: "a diagnosis is a read-only look and requires the setup draft mode" });
        }
        if (payload.diagnosis !== undefined && (payload.agentStep !== undefined || payload.ownerRedirect !== undefined || payload.specWrite !== undefined || payload.contextSources !== undefined)) {
          context.addIssue({ code: "custom", path: ["diagnosis"], message: "a diagnosis carries no agent step, redirect, spec write or context sources" });
        }
        if (payload.evalRequest !== undefined && payload.workflowMode !== "CHECKS") {
          context.addIssue({ code: "custom", path: ["evalRequest"], message: "eval requires the verification (checks) mode" });
        }
        evalGatewayIssues(payload, context);
        if (payload.evalPromptLocations !== undefined && (payload.workflowMode !== "CHECKS" || payload.evalRequest === undefined)) {
          context.addIssue({ code: "custom", path: ["evalPromptLocations"], message: "prompt locations go only with an eval request in the verification (checks) mode" });
        }
        // TE-H1: a coding run (IMPLEMENT) may carry the recipe too (its pictures are taken at the end of the run, after the final checks); then it carries `evidenceCapture` with it, and only with it.
        if (!evidenceCaptureModeOk(payload)) {
          context.addIssue({ code: "custom", path: ["evidenceCapture"], message: "evidence capture requires the verification (checks) mode, or a coding run that carries the browser evidence recipe" });
        }
        if (!browserEvidenceModeOk(payload)) {
          context.addIssue({ code: "custom", path: ["browserEvidence"], message: "browser evidence requires the verification (checks) or coding mode with evidence capture" });
        }
        planChecksIssues(payload, context);
        if (payload.testEnvRecipes !== undefined && payload.testEnvDetect !== true) {
          context.addIssue({ code: "custom", path: ["testEnvRecipes"], message: "company recipes are offered to a test environment detection only" });
        }
        if (payload.testEnvDetect !== undefined && (payload.workflowMode !== "SETUP_DRAFT" || payload.diagnosis !== undefined)) {
          context.addIssue({ code: "custom", path: ["testEnvDetect"], message: "test environment detection requires the setup draft mode and is not a diagnosis" });
        }
        // Test services (slice 1): a coding run carries the plan too, but only one with dependencies (the working sandbox gets them while the agent codes); every other mode is as it was. TE-C6: or one that asks for the flaky rerun (`flakyRerun`), which the coding run's settle round reads.
        if (payload.testEnvironment !== undefined && payload.workflowMode !== "CHECKS" && !(payload.workflowMode === "IMPLEMENT" && ((payload.testEnvironment.dependencies?.length ?? 0) > 0 || payload.testEnvironment.flakyRerun === true))) {
          context.addIssue({ code: "custom", path: ["testEnvironment"], message: "a test environment plan requires the verification (checks) mode, or a coding run with dependencies or the flaky rerun" });
        }
        if (payload.ownerRedirect !== undefined && payload.workflowMode !== "IMPLEMENT") {
          context.addIssue({ code: "custom", path: ["ownerRedirect"], message: "an owner redirect requires implementation mode" });
        }
        if (payload.ownerRedirect !== undefined && payload.agentStep !== undefined) {
          context.addIssue({ code: "custom", path: ["ownerRedirect"], message: "an owner redirect is for a coding step, not an agent step (the agent step would ignore it)" });
        }
        if(payload.modelPolicy!==undefined&&payload.model===undefined)context.addIssue({code:"custom",path:["model"],message:"a governed task requires an explicit server-resolved model"});
        if ((payload.workflowMode === "FEEDBACK_REVIEW") !== (payload.workflowFeedbackReview !== undefined)) {
          context.addIssue({ code: "custom", path: ["workflowFeedbackReview"], message: "feedback review mode requires its exact task workflow binding" });
        }
        if (payload.workflowPhase !== undefined && payload.workflowMode !== "PLAN") {
          context.addIssue({ code: "custom", path: ["workflowPhase"], message: "the document a run writes requires planning mode" });
        }
        if (payload.planFormat !== undefined && payload.workflowMode !== "PLAN") {
          context.addIssue({ code: "custom", path: ["planFormat"], message: "the plan format requires planning mode" });
        }
        if (payload.workflowE2EPlanVersion !== undefined && (payload.workflowMode !== "PLAN" || payload.planFormat !== "structured")) {
          context.addIssue({ code: "custom", path: ["workflowE2EPlanVersion"], message: "the application E2E plan version requires a structured planning run" });
        }
        if (payload.workflowE2EGroundingSource !== undefined && (payload.workflowMode !== "PLAN" || payload.planFormat !== "structured" || payload.workflowE2EPlanVersion !== 2)) {
          context.addIssue({ code: "custom", path: ["workflowE2EGroundingSource"], message: "the grounding source export requires a structured planning run with the application plan version" });
        }
        if (payload.workflowReviewChecks !== undefined && payload.workflowMode !== "REVIEW") {
          context.addIssue({ code: "custom", path: ["workflowReviewChecks"], message: "the checks reviewers are told about require review mode" });
        }
        if (payload.workflowApprovedPlan !== undefined && payload.workflowMode !== undefined && payload.workflowMode !== "IMPLEMENT") {
          context.addIssue({ code: "custom", path: ["workflowApprovedPlan"], message: "the approved plan a coding run keeps through compaction requires coding mode" });
        }
        if (payload.workflowReviewPlan !== undefined && payload.workflowMode !== "REVIEW") {
          context.addIssue({ code: "custom", path: ["workflowReviewPlan"], message: "the approved plan reviewers are shown requires review mode" });
        }
        // What reviewers are shown rides only on a review operation.
        for (const [field, message] of REVIEW_ONLY_PAYLOAD_FIELDS) {
          if (payload[field] !== undefined && payload.workflowMode !== "REVIEW") context.addIssue({ code: "custom", path: [field], message });
        }
        if (payload.workflowReviewers !== undefined && payload.workflowMode !== "REVIEW") {
          context.addIssue({ code: "custom", path: ["workflowReviewers"], message: "the reviews to run require review mode" });
        }
        if (payload.workflowSecondReviewer !== undefined && (payload.workflowMode !== "REVIEW" || (payload.workflowReviewers !== undefined && !payload.workflowReviewers.includes("CRITIC")))) {
          context.addIssue({ code: "custom", path: ["workflowSecondReviewer"], message: "the second reviewer requires review mode with the code review" });
        }
        if (payload.designReview !== undefined && payload.workflowMode !== "PLAN_CRITIQUE") {
          context.addIssue({ code: "custom", path: ["designReview"], message: "the design review requires plan-check mode" });
        }
        if (payload.workflowReviewRisk !== undefined && payload.workflowMode !== "REVIEW") {
          context.addIssue({ code: "custom", path: ["workflowReviewRisk"], message: "the review's risk level requires review mode" });
        }
        if (payload.workflowFix !== undefined && (payload.workflowMode !== "IMPLEMENT" || payload.workflowDependencies !== undefined)) {
          context.addIssue({ code: "custom", path: ["workflowFix"], message: "a fix to an open pull request requires implementation mode and no work breakdown" });
        }
        if ((payload.workflowMode === "SPEC_WRITE") !== (payload.specWrite !== undefined)) {
          context.addIssue({ code: "custom", path: ["specWrite"], message: "the spec write mode and its binding go together" });
        }
        if (payload.workflowFeedbackApproval !== undefined && payload.workflowMode !== "IMPLEMENT") {
          context.addIssue({ code: "custom", path: ["workflowFeedbackApproval"], message: "feedback approval binding requires implementation mode" });
        }
        // Rovara's own decision on review comments (Plan 6 Task 16) is a feedback fix. (A feedback fix may also run with no approval: the owner's Retry of one that stopped continues it from the current code.)
        if (payload.workflowFeedbackApproval?.autonomy !== undefined && payload.workflowFix?.source !== "feedback") {
          context.addIssue({ code: "custom", path: ["workflowFeedbackApproval"], message: "an automatic feedback approval belongs to a feedback fix" });
        }
        if (payload.workflowDependencies !== undefined && payload.workflowMode !== "IMPLEMENT") {
          context.addIssue({ code: "custom", path: ["workflowDependencies"], message: "a work breakdown requires implementation mode" });
        }
        if (payload.workflowE2EAdmission !== undefined && payload.workflowMode !== "CHECKS") {
          context.addIssue({ code: "custom", path: ["workflowE2EAdmission"], message: "a trusted E2E admission requires its separate CHECKS operation" });
        }
      }),
  }).strict(),
  InvocationBaseSchema.extend({
    kind: z.literal("publish"),
    payload: z
      .object({
        project: StoredProjectDefinitionSchema,
        repository: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
        title: z.string().min(1).max(256),
        body: z
          .string()
          .refine((value) => !value.includes("\0"), "body contains a NUL character")
          .refine(
            (value) => new TextEncoder().encode(value).byteLength <= 32_768,
            "body exceeds 32768 UTF-8 bytes",
          )
          .optional(),
        headBranch: z.string().regex(WORKING_BRANCH_PATTERN),
        repositoryGrant: z.string().min(1),
        mode: z.enum(["create", "replace", "revert"]).default("create"),
        targetPullRequestNumber: z.number().int().positive().optional(),
        revertCommit: z.string().regex(/^[a-f0-9]{40,64}$/).optional(),
        /**
         * Spec 051 (D-7, P-2): the broker opens a draft pull request with a checks section when a check fails, so the
         * worker publishes despite a failing readiness check and reports its checks with the pull request callback.
         * Without it (a broker built before it), a failing check still refuses the publication, as before. Sent only
         * to a worker whose /ping lists "publish.reportChecks".
         */
        reportChecks: z.literal(true).optional(),
        /**
         * The tree the task's checks and reviews passed on. The worker publishes exactly this tree on the task's base and
         * refuses before pushing when the workspace no longer matches it. Sent only to a worker whose /ping lists
         * "publish.candidateTree"; never dropped for an older one.
         */
        candidateTreeSha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
        /** Server-selected behavior for publishing a workflow candidate; never supplied by a caller. */
        publicationMode: z.enum(["COMMITTED_HEAD", "CHECKED_TREE"]).optional(),
        /** Digest of the immutable workflow publication context, copied into the signed worker claims. */
        publicationContextDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        egressPolicy: EGRESS_POLICY_SCHEMA_FIELD,
        /** The exact committed HEAD whose tree was checked and reviewed. */
        candidateCommitSha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
        /**
         * The base commit the broker pinned for the task in this repository: the published commit's only parent, in
         * place of the commit the workspace's (agent-writable) preparation manifest records. Only with candidateTreeSha.
         * Sent only to a worker whose /ping lists "publish.workflowBase"; never dropped for an older one.
         */
        workflowBaseCommit: z.string().regex(/^[a-f0-9]{40}$/).optional(),
        /**
         * Plug-in foundations I3: who asked for the work and who approved its plan, written as `Requested-by` / `Approved-by` trailers on the commit the worker makes. Built by the broker from its
         * own records (a person who was erased is "a former member", never named). Sent only to a worker whose /ping lists "publish.attribution"; never dropped for an older one, because a
         * publication that was meant to say whose it was must not go out saying nothing.
         */
        attribution: ActingAttributionSchema.optional(),
        /**
         * Owner decision 2026-12-11: the findings of the login-bypass check a person who may approve the task's plan RELEASED for this very code, with a reason and their name (the broker keeps the record). The worker's own check of the
         * commit it pushes passes exactly these (the same file and kind) and still stops anything else it finds. Only with candidateTreeSha. Sent only to a worker whose /ping lists "publish.loginBypassRelease"; never dropped for an older one
         * (the broker requires the feature), because a released change that an older worker would stop again is held, not sent without the release.
         */
        loginBypassReleased: z.array(z.object({ path: z.string().min(1).max(500), kind: z.enum(LOGIN_BYPASS_KINDS) }).strict()).max(LOGIN_BYPASS_FINDINGS_MAX).optional(),
      })
      .strict()
      .superRefine((value, context) => {
        refineLoginBypassReleased(value, context);
        if (value.mode === "create" && (value.targetPullRequestNumber !== undefined || value.revertCommit !== undefined)) {
          context.addIssue({ code: "custom", message: "create mode must not target another pull request" });
        }
        if ((value.mode === "replace" || value.mode === "revert") && value.targetPullRequestNumber === undefined) {
          context.addIssue({ code: "custom", message: `${value.mode} mode requires targetPullRequestNumber` });
        }
        if (value.mode === "revert" && value.revertCommit === undefined) {
          context.addIssue({ code: "custom", message: "revert mode requires revertCommit" });
        }
        if (value.mode !== "revert" && value.revertCommit !== undefined) {
          context.addIssue({ code: "custom", message: "revertCommit is allowed only in revert mode" });
        }
        if (value.mode !== "create" && value.candidateTreeSha !== undefined) {
          context.addIssue({ code: "custom", message: "candidateTreeSha is allowed only in create mode" });
        }
        if (value.workflowBaseCommit !== undefined && value.candidateTreeSha === undefined) {
          context.addIssue({ code: "custom", message: "workflowBaseCommit is allowed only with candidateTreeSha" });
        }
        if (value.candidateCommitSha !== undefined && value.candidateTreeSha === undefined) {
          context.addIssue({ code: "custom", message: "candidateCommitSha is allowed only with candidateTreeSha" });
        }
        if ((value.candidateTreeSha === undefined) !== (value.publicationMode === undefined)) {
          context.addIssue({ code: "custom", path: ["publicationMode"], message: "candidateTreeSha and publicationMode go together" });
        }
        if (value.publicationMode === "COMMITTED_HEAD" && value.candidateCommitSha === undefined) {
          context.addIssue({ code: "custom", path: ["candidateCommitSha"], message: "committed-head publication requires the exact checked commit" });
        }
        if (value.publicationMode === "CHECKED_TREE" && value.candidateCommitSha !== undefined) {
          context.addIssue({ code: "custom", path: ["candidateCommitSha"], message: "checked-tree publication cannot select a commit" });
        }
        if ((value.publicationMode === undefined) !== (value.publicationContextDigest === undefined)) {
          context.addIssue({ code: "custom", path: ["publicationContextDigest"], message: "workflow publication mode and context digest must be present together" });
        }
      }),
  }).strict(),
  InvocationBaseSchema.extend({
    kind: z.literal("maintain"),
    payload: z
      .object({
        action: z.enum(["append", "sync"]),
        egressPolicy: EGRESS_POLICY_SCHEMA_FIELD,
        project: StoredProjectDefinitionSchema,
        repository: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
        pullRequestNumber: z.number().int().positive(),
        headBranch: z.string().regex(WORKING_BRANCH_PATTERN),
        baseBranch: z.string().min(1).max(255),
        expectedHeadCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
        repositoryGrant: z.string().min(1),
        /**
         * A workflow task's fix to its pull request: the tree the fix's checks and reviews passed on. The worker pushes
         * exactly this tree, runs no readiness checks again, and refuses before pushing when the workspace no longer
         * matches it. Sent only to a worker whose /ping lists "task.workflowPullRequestUpdate".
         */
        workflowCandidateTreeSha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
        /** The base commit the broker pinned for the task in this repository; it must be in the workspace's history. Always and only with workflowCandidateTreeSha. */
        workflowBaseCommit: z.string().regex(/^[a-f0-9]{40}$/).optional(),
        /**
         * Which fix the reviewed tree is (failing CI, a conflict, comments), so its commit says so. Only with workflowCandidateTreeSha. It changes nothing about the push: a worker whose /ping does not list
         * "task.workflowFix" is sent the push without it, and its commit keeps the usual message.
         */
        workflowFix: WorkflowFixPayloadSchema.optional(),
        /**
         * A workflow task's merge of the base branch into its pull request's branch (Plan 6 Task 17, `sync` only): the worker merges exactly `baseCommit` (no rebase, no force-push), runs the readiness
         * checks and pushes to the head it was told (`expectedHeadCommit`); a conflict is returned as the conflicting files, nothing pushed, the merge's files left in the workspace. Sent only to a
         * worker whose /ping lists "maintain.workflowSync"; never dropped, because an older worker would merge whatever the base is now.
         */
        workflowSync: z.object({ baseCommit: z.string().regex(/^[a-f0-9]{40}$/), expectedHeadCommit: z.string().regex(/^[a-f0-9]{40,64}$/) }).strict().optional(),
        /**
         * PR-SYNC-3b: the files of this repository the project lists for regeneration (path inside the repository, and the argument list that regenerates it). A merge of the base that conflicts in nothing but these has each
         * regenerated by its command (no shell) instead of a paid fix round; a failed command leaves the conflict as it was. Only with `workflowSync`; sent only to a worker whose /ping lists "maintain.lockfileRegeneration".
         */
        lockfiles: z.array(z.object({ path: z.string().min(1).max(200).regex(/^[A-Za-z0-9_@+.-]+(?:\/[A-Za-z0-9_@+.-]+)*$/u).refine((path) => path.split("/").every((part) => part !== "." && part !== ".."), "a path inside the repository"), argv: z.array(z.string().min(1).max(200)).min(1).max(12) }).strict()).max(16).optional(),
        /**
         * A conflict round's reviewed fix is pushed as a merge commit (`append` with the reviewed tree only): the first parent is the head the pull request has, the second is this commit of the base.
         * Sent only to a worker whose /ping lists "maintain.workflowSync".
         */
        workflowMergeBase: z.string().regex(/^[a-f0-9]{40}$/).optional(),
      })
      .strict()
      .superRefine((value, context) => {
        if (value.workflowSync !== undefined && (value.action !== "sync" || value.workflowCandidateTreeSha !== undefined || value.workflowSync.expectedHeadCommit !== value.expectedHeadCommit)) {
          context.addIssue({ code: "custom", path: ["workflowSync"], message: "a merge of the base branch is a sync of the recorded head, with no reviewed tree" });
        }
        if (value.lockfiles !== undefined && value.workflowSync === undefined) {
          context.addIssue({ code: "custom", path: ["lockfiles"], message: "lockfiles are regenerated only by a merge of the base branch" });
        }
        if (value.workflowMergeBase !== undefined && value.workflowCandidateTreeSha === undefined) {
          context.addIssue({ code: "custom", path: ["workflowMergeBase"], message: "the base a fix was merged with goes with the reviewed tree" });
        }
        if (value.workflowFix !== undefined && value.workflowCandidateTreeSha === undefined) {
          context.addIssue({ code: "custom", path: ["workflowFix"], message: "the fix a push is for goes with the reviewed tree" });
        }
        if (value.workflowCandidateTreeSha !== undefined && value.action !== "append") {
          context.addIssue({ code: "custom", message: "workflowCandidateTreeSha is allowed only with append" });
        }
        // A reviewed fix is pushed only with the task's base, so its base ancestry is always checked.
        if ((value.workflowBaseCommit === undefined) !== (value.workflowCandidateTreeSha === undefined)) {
          context.addIssue({ code: "custom", message: "workflowBaseCommit and workflowCandidateTreeSha go together" });
        }
      }),
  }).strict(),
  InvocationBaseSchema.extend({
    kind: z.literal("cancel"),
    payload: z.object({ targetOperationId: z.string().uuid(), reason: z.string().min(1).max(CANCEL_REASON_MAX_CHARS).optional() }).strict(),
  }).strict(),
  // Live steer: a person's message for the pi session of the running step `payload.targetOperationId` (live-steer.ts).
  InvocationBaseSchema.extend({ kind: z.literal("steer"), payload: LiveSteerPayloadSchema }).strict(),
  // Live interaction A2: a read-only look at the workspace's working tree for an Ask (live-peek.ts). Answered on the same request; no operation record, no callback.
  InvocationBaseSchema.extend({ kind: z.literal("peek"), payload: PeekPayloadSchema }).strict(),
  InvocationBaseSchema.extend({ kind: z.literal("resume"), payload: z.object({}).strict() }).strict(),
  InvocationBaseSchema.extend({ kind: z.literal("close"), payload: z.object({}).strict() }).strict(),
]);

export const WorkerAcknowledgementSchema = z
  .object({ accepted: z.boolean(), operationId: z.string().uuid(), status: z.string().min(1) })
  .strict();

export type WorkerInvocation = z.infer<typeof WorkerInvocationSchema>;
