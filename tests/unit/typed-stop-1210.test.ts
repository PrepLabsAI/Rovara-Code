// Stops lane (one-plan 1210, section 5.4, Appendix A.2): the typed stop. A code, a plain cause, who can fix it and an action that changes the outcome (or whose move it is); typed where the failure happens,
// carried unchanged to the task read, never rewritten. Covers the type and its table, the review stop, the plan stop, the model-call stop, and the task read.
import { describe, expect, it } from "vitest";
import {
  GATEWAY_STOPS, ROVARA_AI_PAUSED_MESSAGE, RUN_PRICE_ROSE_MESSAGE, RUN_PRICE_ROSE_SIGNAL, STOP_CODES, type CheckEntry, STOP_TABLE, StopError, TypedStopSchema, WorkflowSnapshotSchema, blockWorkflow, createCandidateManifest, createWorkflowSnapshot, modelCallFactsOfNote,
  reviewStopOf, stopForReader, stopOf, stopOfError, submitWorkflowReview, typedStopOf, type TypedStop, type WorkflowSnapshot,
} from "@agentx/contracts";
import { TaskBlockedWireSchema } from "@preplabsai/rovara-code-api";
import { RUN_PRICE_REFUSED_MESSAGE, RUN_PRICE_REFUSED_SIGNAL, modelCallStopOf, runPriceRefusalCodeOf, runPriceRefusalWords } from "../../packages/model-runtime/src/provider-failure.js";
import { blockedWhyOf } from "../../packages/broker/src/core/task-view/blocked-why.js";
import { hostedBlockedWhy } from "../../packages/broker/src/core-host/blocked-why.js";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { projectTaskViewCore, stateOf, type StandingFacts } from "../../packages/broker/src/core/task-view/index.js";
import { stopRefOf } from "../../packages/broker/src/core/task-view/stop-ref.js";
import { stepEndStopOf } from "../../packages/broker/src/core/task-flow/step-stops.js";
import { BASE, finish, nextJob, taskOf, world, type World } from "../support/design-review-flow-world.js";

const NOW = "2026-12-10T12:00:00.000Z";
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const CODE = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const base = (): WorkflowSnapshot => WorkflowSnapshotSchema.parse({
  ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "REVIEW", state: "WAITING", candidate: CODE,
  verification: { candidateDigest: CODE.digest, producer: "broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "unit", status: "PASS" }] },
  checkPolicy: { required: [{ id: "unit", label: "Unit", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [], proposed: [] },
});
const report = (role: "CRITIC" | "SECURITY", extra: Record<string, unknown>) => ({ operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: CODE.digest, role, provider: "p", version: "1", findings: [], readOnly: true, recordedAt: NOW, ...extra });

describe("the typed stop and its words table", () => {
  it("every code has a cause, a fixer and an action; an action nobody here can press says whose move it is; no em dash anywhere", () => {
    for (const code of STOP_CODES) {
      const stop = stopOf(code, { model: "Claude Sonnet 5.5", name: "NPM_TOKEN", check: "Unit tests", role: "CRITIC", reason: "TIMEOUT" });
      expect(stop.code).toBe(code);
      expect(stop.cause.length, code).toBeGreaterThan(10);
      expect(stop.cause.length).toBeLessThanOrEqual(300);
      expect(`${stop.cause} ${JSON.stringify(stop.action)}`).not.toMatch(/\u2014/u);
      expect(stop.action.id.length).toBeGreaterThan(0);
      expect(stop.action.label.length).toBeGreaterThan(0);
      if (!stop.action.allowed) expect(stop.action.whyNot, code).toMatch(/move\./u);
      expect(["requester", "admin", "owner", "rovara", "outside"]).toContain(stop.fixer);
      expect(TypedStopSchema.parse(JSON.parse(JSON.stringify(stop))), code).toMatchObject({ code, fixer: stop.fixer, cause: stop.cause, action: { id: stop.action.id, allowed: stop.action.allowed } });
    }
    expect(Object.keys(STOP_TABLE).sort()).toEqual([...STOP_CODES].sort());
    expect(stopOf("BRANCH_PROTECTED").action).toMatchObject({ allowed: false, id: "waiting.outside" });
  });

  it("is raised as a StopError with a code and parameters, and read back as the same stop", () => {
    const error = new StopError("SECRET_MISSING", { name: "NPM_TOKEN" });
    expect(error.code).toBe("SECRET_MISSING");
    expect(stopOfError(error)).toEqual(stopOf("SECRET_MISSING", { name: "NPM_TOKEN" }));
    expect(stopOfError(new Error("SECRET_MISSING"))).toBeUndefined();
    expect(stopOf("SECRET_MISSING", { name: "NPM_TOKEN" }).cause).toContain("NPM_TOKEN");
  });

  it("reads tolerantly: a code a newer Code adds reads as PLATFORM_ERROR and keeps its cause and action", () => {
    const stop = TypedStopSchema.parse({ code: "SOMETHING_NEW", cause: "Something new happened.", fixer: "requester", action: { id: "step.retry", label: "Retry", allowed: true } });
    expect(stop).toMatchObject({ code: "PLATFORM_ERROR", cause: "Something new happened.", action: { id: "step.retry" } });
  });
});

describe("the review stop: typed from the recorded reason, carried on the workflow, never overwritten", () => {
  it("a review that did not answer is REVIEW_COULD_NOT_RUN with the true reason and a Retry the review action", () => {
    const next = submitWorkflowReview(base(), report("CRITIC", { status: "UNKNOWN", failureReason: "CANDIDATE_CHANGED" }), NOW);
    // Fail closed: a review that could not run never moves the task on.
    expect(next.state).toBe("BLOCKED");
    expect(next.stage).toBe("REVIEW");
    const stop = typedStopOf(next)!;
    expect(stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN", params: { role: "CRITIC", reason: "CANDIDATE_CHANGED" }, fixer: "rovara", action: { id: "step.retry", label: "Retry the review", allowed: true } });
    expect(stop.cause).toContain("the workspace changed before the review could finish");
  });

  it("with two reviews failed the stop names the most telling reason, not the last written", () => {
    const one = submitWorkflowReview(base(), report("CRITIC", { status: "UNKNOWN", failureReason: "USAGE_UNAVAILABLE" }), NOW);
    const two = submitWorkflowReview(one, report("SECURITY", { status: "UNKNOWN", failureReason: "SESSION_FAILED" }), NOW);
    expect(typedStopOf(two)?.params).toMatchObject({ role: "SECURITY", reason: "SESSION_FAILED" });
  });

  it("a review held back by findings is a gate: no stop; and a stopped (interrupted) review is no failure", () => {
    const findings = submitWorkflowReview(base(), report("CRITIC", { status: "FINDINGS", findings: [{ text: "Null deref", origin: "INTRODUCED", severity: "HIGH", blocking: true }] }), NOW);
    expect(findings.state).toBe("BLOCKED");
    expect(typedStopOf(findings)).toBeUndefined();
    expect(reviewStopOf([{ role: "CRITIC", status: "INTERRUPTED", failureReason: "INTERRUPTED" }])).toBeUndefined();
    expect(reviewStopOf([{ role: "CRITIC", status: "PASS" }])).toBeUndefined();
  });

  it("a stop holds only for the block it was written for: a later block, or a workflow that moved on, has none", () => {
    const blocked = submitWorkflowReview(base(), report("CRITIC", { status: "UNKNOWN", failureReason: "TIMEOUT" }), NOW);
    expect(typedStopOf(blocked)).toBeDefined();
    expect(typedStopOf({ ...blocked, state: "WAITING" })).toBeUndefined();
    expect(typedStopOf({ ...blocked, blockReason: "something else" })).toBeUndefined();
    // A new block drops the earlier block's stop.
    expect(blockWorkflow(blocked, "another reason", NOW).blockStop).toBeUndefined();
    // A new review result replaces it with the new truth.
    const again = submitWorkflowReview(blocked, report("CRITIC", { status: "UNKNOWN", failureReason: "RESPONSE_MISSING" }), NOW);
    expect(typedStopOf(again)?.params).toMatchObject({ reason: "RESPONSE_MISSING" });
  });
});

describe("the task read carries the stop unchanged", () => {
  it("blocked.stop is the workflow's stop, and the page's reason is the stop's cause (one claim, not three)", () => {
    const blocked = submitWorkflowReview(base(), report("CRITIC", { status: "UNKNOWN", failureReason: "CANDIDATE_CHANGED" }), NOW);
    const why = blockedWhyOf({ workflow: blocked, taskId: TASK })!;
    expect(why.stop).toEqual(typedStopOf(blocked));
    expect(why.reason).toBe(why.stop?.cause);
    expect(why.actions).toContain(why.stop!.action.id);
    const wire = TaskBlockedWireSchema.parse(JSON.parse(JSON.stringify(why)));
    expect(wire.stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN", fixer: "rovara", action: { id: "step.retry", allowed: true } });
  });

  it("a planned gate (a limit pause) carries no stop, and a block with no typed stop reads as before", () => {
    const plain = blockWorkflow(base(), "the checks couldn't run", NOW);
    expect(blockedWhyOf({ workflow: plain, taskId: TASK })?.stop).toBeUndefined();
  });
});

describe("the model-call stop: decided on the monitor's class and signal, never on words", () => {
  const cases: Array<[string, Parameters<typeof modelCallStopOf>[0], string]> = [
    ["a model the account has not enabled", { class: "key-rejected", signal: "ModelNotEnabled" }, "MODEL_UNAVAILABLE"],
    ["a model the gateway does not offer", { class: "model-not-found", signal: "ModelNotOffered" }, "MODEL_UNAVAILABLE"],
    ["the model's AWS quota used up", { class: "limit-or-rate-limited", signal: "QuotaExhausted" }, "MODEL_UNAVAILABLE"],
    ["a rate limit", { class: "limit-or-rate-limited", signal: "ThrottlingException", model: "Claude Sonnet 5.5" }, "RATE_LIMITED"],
    ["a provider outage", { class: "provider-outage", signal: "InternalServerException" }, "PROVIDER_ERROR"],
    ["nothing reachable", { class: "unreachable", signal: null }, "PROVIDER_ERROR"],
    ["the provider refused the request", { class: "request-rejected", signal: "ProviderRefused", status: 502 }, "PROVIDER_ERROR"],
    ["a run price authorization that no longer fits", { class: "request-rejected", signal: RUN_PRICE_REFUSED_SIGNAL, status: 409 }, "COMPANY_LIMIT_REACHED"],
    ["no monthly AI limit set", { class: "request-rejected", signal: GATEWAY_STOPS.company_limit_not_set.signal, status: 403 }, "COMPANY_LIMIT_REACHED"],
    ["Rovara AI not confirmed", { class: "request-rejected", signal: GATEWAY_STOPS.rovara_ai_not_confirmed.signal, status: 403 }, "AI_NOT_SET_UP"],
    ["an unreadable model key", { class: "secret-unreadable" }, "AI_NOT_SET_UP"],
    ["the model took too long", { class: "did-not-finish" }, "PROVIDER_ERROR"],
    ["an unknown failure", { class: "unknown", signal: null }, "PROVIDER_ERROR"],
  ];
  for (const [what, facts, code] of cases) {
    it(`${what}: ${code}`, () => {
      const stop = modelCallStopOf(facts);
      expect(stop.code).toBe(code);
      expect(stop.action.id.length).toBeGreaterThan(0);
    });
  }

  it("a run price refusal is a stop about the price, never a provider error: the stored words stand and Start the step again is the action", () => {
    const refused = modelCallStopOf({ class: "request-rejected", signal: RUN_PRICE_REFUSED_SIGNAL, status: 409 });
    expect(refused).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: "price_changed" }, fixer: "requester", cause: RUN_PRICE_REFUSED_MESSAGE, action: { id: "step.retry", label: "Start the step again", allowed: true } });
    const rose = modelCallStopOf({ class: "request-rejected", signal: RUN_PRICE_ROSE_SIGNAL, status: 409 });
    expect(rose).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: "price_rose" }, cause: RUN_PRICE_ROSE_MESSAGE, action: { id: "step.retry", allowed: true } });
    expect(rose.cause).toContain("went up");
    expect(rose.cause).toContain("approve the new price");
  });

  it("an install with Rovara's AI paused says so, and the person tries again; a company that never chose says that", () => {
    const paused = stopOf("AI_NOT_SET_UP", { reason: "paused" });
    expect(paused.cause).toBe(ROVARA_AI_PAUSED_MESSAGE);
    expect(paused).toMatchObject({ fixer: "rovara", action: { id: "step.retry", allowed: true } });
    expect(stopOf("AI_NOT_SET_UP").cause).toContain("has not chosen how Rovara pays");
  });

  it("no stop offers a button the action door does not handle: every action is the step's retry, a project secret, or someone's move that says so", () => {
    for (const code of STOP_CODES) {
      const { action } = stopOf(code, { state: "not_set" });
      expect(action.allowed ? ["step.retry", "secret.add"] : [`waiting.${stopOf(code).fixer}`]).toContain(action.id);
      expect(action.href).toBeUndefined();
    }
  });

  it("a provider's own words never reach the cause", () => {
    const stop = modelCallStopOf({ class: "request-rejected", signal: "ProviderRefused" });
    expect(JSON.stringify(stop)).not.toMatch(/sk-|prompt|secret/iu);
  });

  it("a run price refusal is read from the gateway's structured answer as a code, and its words follow the code", () => {
    const refused = JSON.stringify({ error: { type: "run_price_authorization_required" } });
    const rose = JSON.stringify({ error: { type: "run_price_authorization_required", reason: "price_rose" } });
    expect(runPriceRefusalCodeOf(409, refused)).toBe("RUN_PRICE_REFUSED");
    expect(runPriceRefusalCodeOf(409, rose)).toBe("RUN_PRICE_ROSE");
    expect(runPriceRefusalCodeOf(500, refused)).toBeUndefined();
    expect(runPriceRefusalCodeOf(409, "{}")).toBeUndefined();
    expect(runPriceRefusalWords(409, refused)).toContain("price authorization changed");
  });

  it("reads the monitor's fixed note into facts, and a planning step's end into a stop", () => {
    expect(modelCallFactsOfNote("RUNTIME_UNAVAILABLE: the model call failed: key-rejected ModelNotEnabled HTTP 403 request abc-123 attempt 2; check the model setting, then retry"))
      .toEqual({ class: "key-rejected", signal: "ModelNotEnabled", status: 403, attempts: 2 });
    expect(modelCallFactsOfNote("the model call failed: unknown attempt 1; retry the step")).toEqual({ class: "unknown", attempts: 1 });
    expect(modelCallFactsOfNote("the model call failed: request-rejected HTTP 402 attempt 1; add credits")).toEqual({ class: "request-rejected", status: 402, attempts: 1 });
    expect(modelCallFactsOfNote("the model did not finish: no activity after 120 s, attempt 1; retry the step")).toEqual({ class: "did-not-finish" });
    expect(modelCallFactsOfNote("the worker stopped")).toBeUndefined();
    expect(stepEndStopOf("RUNTIME_UNAVAILABLE: the model call failed: limit-or-rate-limited ThrottlingException attempt 3; wait, then retry", { operationId: "abc", step: "plan" })).toMatchObject({ code: "RATE_LIMITED", attempts: 3 });
    const last = stepEndStopOf("the worker stopped", { operationId: "9f3c1a77-0000", step: "plan" });
    expect(last).toMatchObject({ code: "PLATFORM_ERROR", params: { step: "plan" }, incidentRef: stopRefOf("9f3c1a77-0000") });
    expect(last.incidentRef).toMatch(/^INC-[0-9A-F]{8}$/u);
  });
});

describe("the plan stop, from the real stage machine", () => {
  async function toRequirements(w: World) {
    const prepare = await nextJob(w);
    await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
    const understand = await nextJob(w);
    await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "FULL", restatement: "Add refunds.", assumptions: [] } });
    return nextJob(w);
  }
  const stopOfTask = async (w: World): Promise<TypedStop | undefined> => blockedWhyOf({ workflow: (await taskOf(w)).workflow, taskId: w.taskId })?.stop;

  it("a plan that could not be read after the second try is MODEL_BAD_ANSWER for the plan, with its two attempts, and the hosted read carries the same stop", async () => {
    const w = await world({ mode: "never", quote: true });
    const requirements = await toRequirements(w);
    await finish(w, requirements.operation, { kind: "plan_unreadable", errors: ["checks: check 1 label is missing"], category: "checks-shape", autoRetried: true });
    const task = await taskOf(w);
    const stop = await stopOfTask(w);
    expect(stop).toMatchObject({ code: "MODEL_BAD_ANSWER", params: { step: "plan" }, attempts: 2, fixer: "rovara", action: { id: "step.retry" } });
    const hosted = await hostedBlockedWhy(w.h.deps, { get: async () => undefined } as never, task);
    expect(hosted?.stop).toEqual(stop);
  });

  it("a planning run whose model call failed is typed from the monitor's class and signal", async () => {
    const w = await world({ mode: "never", quote: true });
    const requirements = await toRequirements(w);
    await finish(w, requirements.operation, undefined, "FAILED", "RUNTIME_UNAVAILABLE: the model call failed: key-rejected ModelNotEnabled HTTP 403 attempt 1; check the model setting, then retry");
    const stop = await stopOfTask(w);
    // A model the company's account has not enabled is the company's to fix: the stop names the admin (the words table's "model_not_offered" shape), not Rovara's Retry.
    expect(stop).toMatchObject({ code: "MODEL_UNAVAILABLE", attempts: 1, fixer: "admin", params: { reason: "model_not_offered" }, action: { id: "waiting.admin", allowed: false } });
  });

  it("a planning run that failed for no typed reason is the last-resort PLATFORM_ERROR with a reference, and keeps its stored words", async () => {
    const w = await world({ mode: "never", quote: true });
    const requirements = await toRequirements(w);
    await finish(w, requirements.operation, undefined, "FAILED", "the worker stopped");
    const why = blockedWhyOf({ workflow: (await taskOf(w)).workflow, taskId: w.taskId })!;
    expect(why.stop?.code).toBe("PLATFORM_ERROR");
    expect(why.stop?.incidentRef).toMatch(/^INC-[0-9A-F]{8}$/u);
    expect(why.reason).toContain("the worker stopped");
  });

  it("a model call the gateway refused with a company stop is typed from the stop's own code", async () => {
    const w = await world({ mode: "never", quote: true });
    const requirements = await toRequirements(w);
    await finish(w, requirements.operation, undefined, "FAILED", `MODEL_NOT_ALLOWED: ${GATEWAY_STOPS.company_limit_not_set.message}`);
    const stop = await stopOfTask(w);
    expect(stop).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: "not_set" }, fixer: "owner", action: { id: "waiting.owner", allowed: false } });
    expect(stop?.cause).toContain("Admin, AI and spending");
  });
});

const offerOf = (id: string) => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision: 1 } }) as never;

describe("the needs-a-secret stop: it names the secret, who can add it and where", () => {
  const CHECK_ENTRY: CheckEntry = { id: "readiness:0", label: "Tests", source: "project", before: "failed", after: "failed", class: "already_failing", output: "Error: Project secret E2E_DUMMY_API_TOKEN is missing", durationMs: 1, exitCode: 1 };
  const selected = [{ id: "unit", command: { executable: "bash", args: ["-c", "pnpm test"], cwd: "." } }];

  it("the check result carries the secret's name as its own member, where the output was read", () => {
    const [result] = verificationResultsOf(selected, [CHECK_ENTRY]);
    expect(result).toMatchObject({ status: "FAILED", broken: true, reason: "needs secret E2E_DUMMY_API_TOKEN", missingSecrets: ["E2E_DUMMY_API_TOKEN"] });
    // a check that failed for any other reason names none
    const [plain] = verificationResultsOf(selected, [{ ...CHECK_ENTRY, class: "regression", before: "passed", output: "1 test failed" }]);
    expect(plain?.missingSecrets).toBeUndefined();
  });

  it("a blocked task whose tests need a secret says which, that an admin can add it in project settings, and offers the action that does", () => {
    const [result] = verificationResultsOf(selected, [CHECK_ENTRY]);
    const workflow = WorkflowSnapshotSchema.parse({ ...base(), state: "BLOCKED", blockReason: "The check could not run.", verification: { ...base().verification, results: [result] } });
    const why = blockedWhyOf({ workflow, taskId: TASK, autofixAsk: { reason: "needs-a-person", workflowRevision: workflow.revision, codes: [] } as never })!;
    expect(why.kind).toBe("setup");
    expect(why.missingSecrets).toEqual(["E2E_DUMMY_API_TOKEN"]);
    expect(why.stop).toMatchObject({ code: "SECRET_MISSING", fixer: "admin", params: { secret: "E2E_DUMMY_API_TOKEN", check: "Unit" }, action: { id: "secret.add", allowed: true } });
    expect(why.stop?.cause).toBe('The check "Unit" needs the secret E2E_DUMMY_API_TOKEN, and it isn\'t set. An admin can add it in project settings.');
    expect(why.primary).toBe("secret.add");
    expect(TaskBlockedWireSchema.parse(JSON.parse(JSON.stringify(why))).stop).toMatchObject({ code: "SECRET_MISSING", fixer: "admin" });
  });

  it("the task VIEW shows the same stop: the secret's name, the admin as the fixer, and the action only an admin may press", () => {
    const [result] = verificationResultsOf(selected, [CHECK_ENTRY]);
    const workflow = WorkflowSnapshotSchema.parse({ ...base(), state: "BLOCKED", blockReason: "The check could not run.", verification: { ...base().verification, results: [result] } });
    const facts = { workflow, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: true } as unknown as StandingFacts;
    const viewFor = (readerIsAdmin: boolean) => projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [], readerIsAdmin, incidentSeed: TASK }).stop!;
    const admin = viewFor(true);
    expect(admin).toMatchObject({ code: "SECRET_MISSING", fixer: "admin", params: { secret: "E2E_DUMMY_API_TOKEN", check: "Unit" }, action: { id: "secret.add", allowed: true } });
    expect(admin.cause).toContain("E2E_DUMMY_API_TOKEN");
    expect(viewFor(false)).toMatchObject({ code: "SECRET_MISSING", action: { id: "secret.add", allowed: false, whyNot: "An admin can do this. Ask a company admin." } });
    // the same stop as the `blocked` record's, word for word
    expect(admin.cause).toBe(blockedWhyOf({ workflow, taskId: TASK })!.stop!.cause);
  });

  it("the task VIEW carries the stop the engine typed where the block happened, and a block nobody typed gets the words table's fixer and the one incident format", () => {
    const blocked = blockWorkflow(base(), "the review could not run", NOW, { typedStop: stopOf("REVIEW_COULD_NOT_RUN", { role: "CRITIC", reason: "TIMEOUT" }) });
    const typedFacts = { workflow: blocked, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false } as unknown as StandingFacts;
    const typed = projectTaskViewCore({ facts: typedFacts, state: stateOf(typedFacts), needed: true, actions: [offerOf("step.retry")] }).stop!;
    expect(typed).toMatchObject({ code: "REVIEW_COULD_NOT_RUN", params: { role: "CRITIC", reason: "TIMEOUT" }, fixer: "rovara", action: { id: "step.retry", allowed: true } });
    const plain = blockWorkflow(base(), "the fix changed nothing", NOW);
    const plainFacts = { ...typedFacts, workflow: plain } as StandingFacts;
    const untyped = projectTaskViewCore({ facts: plainFacts, state: stateOf(plainFacts), needed: true, actions: [offerOf("step.retry")], incidentSeed: TASK }).stop!;
    expect(untyped).toMatchObject({ code: "PLATFORM_ERROR", fixer: stopOf("PLATFORM_ERROR").fixer });
    expect(untyped.incidentRef).toMatch(/^INC-[0-9A-F]{8}$/u);
  });

  it("several secrets are named together, in the plural", () => {
    expect(stopOf("SECRET_MISSING", { secret: "A_KEY, B_KEY" }).cause).toBe("Setup needs the secrets A_KEY, B_KEY, and they aren't set. An admin can add them in project settings.");
  });

  it("a secret name longer than the result schema allows is left out, never cut and never an error: the result still records", () => {
    const long = `${"A".repeat(35)}_${"B".repeat(36)}`;
    expect(long).toHaveLength(72);
    const [only] = verificationResultsOf(selected, [{ ...CHECK_ENTRY, output: `${long} is not set` }]);
    expect(only?.missingSecrets).toBeUndefined();
    const [mixed] = verificationResultsOf(selected, [{ ...CHECK_ENTRY, output: `${long} is not set\nError: Project secret E2E_DUMMY_API_TOKEN is missing` }]);
    expect(mixed?.missingSecrets).toEqual(["E2E_DUMMY_API_TOKEN"]);
    for (const result of [only, mixed]) {
      expect(() => WorkflowSnapshotSchema.parse({ ...base(), state: "BLOCKED", blockReason: "The check could not run.", verification: { ...base().verification, results: [result] } })).not.toThrow();
    }
  });

  it("a reader who may not add the secret sees who can, not an enabled button; one who may sees the button", () => {
    const [result] = verificationResultsOf(selected, [CHECK_ENTRY]);
    const workflow = WorkflowSnapshotSchema.parse({ ...base(), state: "BLOCKED", blockReason: "The check could not run.", verification: { ...base().verification, results: [result] } });
    const asRequester = blockedWhyOf({ workflow, taskId: TASK, mayPress: (id) => id !== "secret.add" })!;
    expect(asRequester.stop?.action).toMatchObject({ id: "secret.add", allowed: false, whyNot: "An admin can do this." });
    expect(asRequester.stop?.cause).toContain("An admin can add it in project settings.");
    expect(blockedWhyOf({ workflow, taskId: TASK, mayPress: () => true })!.stop?.action.allowed).toBe(true);
    expect(blockedWhyOf({ workflow, taskId: TASK })!.stop?.action.allowed).toBe(true);
    // a retry the reader may not press names the person who can
    expect(stopForReader(stopOf("PROVIDER_ERROR"), () => false).action).toMatchObject({ id: "step.retry", allowed: false, whyNot: "The person who asked, or an admin, can do this." });
    // an action that is already someone else's move is left as it is
    expect(stopForReader(stopOf("BRANCH_PROTECTED"), () => true).action).toMatchObject({ allowed: false, id: "waiting.outside" });
  });

  it("a last-resort stop never claims an alert: it says to retry or contact support with the ref", () => {
    const stop = stopOf("PLATFORM_ERROR", { step: "plan" }, { incidentRef: "9F3C1A77" });
    expect(stop.cause).toBe("Something failed on Rovara's side (ref 9F3C1A77). Retry, or contact support with that ref.");
    expect(stop.cause).not.toMatch(/alert/iu);
  });
});
