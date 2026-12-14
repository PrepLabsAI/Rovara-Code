// OP-CARD-WORDS 1214 (complete retest B, defects 5, 7, 8): the card says what the review really found, the plan card never asks for AWS settings Rovara sets itself, and a one-line README change does not "grow".
import { describe, expect, it } from "vitest";
import { CHECKS_NOT_PASSED_REASON, GROWTH_WORDS, type ActionOffer } from "@agentx/contracts";
import { projectTaskViewCore, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";
import { asGatedReview, runGrownReviews, runCodeReview, type CheckingModel, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { keptReviewItems, roleReviewKeep } from "../../packages/broker/src/core/build-step/tier-review-budget.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { growthIsDocsOnly, growthOwedOf } from "../../packages/broker/src/core/merge/grown-owed.js";
import { alsoApprovingOf } from "../../packages/broker/src/core/task-view/also-approving.js";
import { isAwsConnectionVariable, localAwsServicesOf } from "../../packages/broker/src/core/test-env/test-services-group.js";
import type { AutoRecord } from "../../packages/broker/src/core/test-env/auto-services.js";
import { localAwsCheckNote, localAwsInstruction } from "../../packages/broker/src/developer/plan-instructions.js";
import { planCritiquePrompt } from "../../packages/broker/src/rovara-code/critic.js";
import { structuredPlanRules } from "../../packages/broker/src/core/plan/prompts.js";

const FOUND = JSON.stringify({ findings: [{ text: "name is vague", mustFix: true }, { text: "style", mustFix: false }] });
const call = (answer: string): TierReviewCall => async () => answer;
// "stand-in/scripted" is rated full for every job by the test setup (tests/support/gate-stand-ins.ts); a model nobody rated is not.
const FULL: CheckingModel = { model: { provider: "stand-in", modelId: "scripted" }, sameModelAsChecked: false };
const UNRATED: CheckingModel = { model: { provider: "stand-in", modelId: "nobody-has-rated-this" }, sameModelAsChecked: false };
const round = (model: CheckingModel, answer = FOUND) => runGrownReviews({ call: call(answer), model, level: "standard", files: ["a.ts"], patchText: "diff" });

describe("S2/S4: the card matches the review's real outcome", () => {
  it("a model that is not rated for the job gives notes only: its findings are counted, none must be fixed, and the review passes", async () => {
    const result = await round(UNRATED);
    expect(result).toMatchObject({ completed: true, findings: 4, mustFix: 0 });
    expect(result.roles).toMatchObject({ code_review: { completed: true, mustFix: 0 }, security_review: { completed: true, mustFix: 0 } });
  });
  it("a notes-only review's role rows keep nothing to fix, so the task page never lists its notes as findings beside another review's (#2179 with #2182)", async () => {
    const store = new MemoryDocumentStore();
    const deps = { store, companyId: "org_test" as never, now: () => new Date("2026-12-14T12:00:00.000Z") };
    const head = "c".repeat(40);
    const keep = roleReviewKeep(deps, { taskId: "t1", head, level: "standard" });
    await runGrownReviews({ call: call(FOUND), model: UNRATED, level: "standard", files: ["a.ts"], patchText: "diff", keep });
    expect(await keptReviewItems(deps, { taskId: "t1", head, level: "standard" })).toEqual({ mustFix: 0, items: [] });
    const fullStore = new MemoryDocumentStore();
    const fullDeps = { ...deps, store: fullStore };
    await runGrownReviews({ call: call(FOUND), model: FULL, level: "standard", files: ["a.ts"], patchText: "diff", keep: roleReviewKeep(fullDeps, { taskId: "t1", head, level: "standard" }) });
    expect((await keptReviewItems(fullDeps, { taskId: "t1", head, level: "standard" })).mustFix, "a full-rated review keeps its findings").toBe(2);
  });
  it("a model rated full keeps its blocking findings (nothing is weakened)", async () => {
    expect(await round(FULL)).toMatchObject({ completed: true, findings: 4, mustFix: 2 });
  });
  it("a model the install did not name keeps what the reviewer said, and a review that did not finish is left alone", async () => {
    expect(await round({ model: undefined, sameModelAsChecked: false })).toMatchObject({ mustFix: 2 });
    expect(asGatedReview({ completed: false, findings: 0, mustFix: 0, failure: "unavailable" }, UNRATED.model, "code_review")).toMatchObject({ completed: false, failure: "unavailable" });
  });
  it("the small change's one code review reads the same rule", async () => {
    expect(await runCodeReview({ call: call(FOUND), model: UNRATED, files: ["a.ts"], patchText: "diff" })).toMatchObject({ completed: true, findings: 2, mustFix: 0 });
    expect(await runCodeReview({ call: call(FOUND), model: FULL, files: ["a.ts"], patchText: "diff" })).toMatchObject({ mustFix: 1 });
  });
});

describe("a one-line README change does not say it grew", () => {
  const head = "b".repeat(40);
  const items = [{ repositoryId: "web", number: 1, headSha: head, state: "open" as const }];
  const at = "2026-12-14T10:00:00.000Z";
  const owed = (reasons: Array<{ code: string; path?: string }>) => growthOwedOf({ flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["docs"], source: "diff", reasons, at, headSha: head }, grewAfterBuild: { from: "small", to: "standard", at }, quickChecks: [] } } as never, items);
  it("a document line with a command or link (not plain prose) is told as what it is", () => {
    const docs = owed([{ code: "docs_not_plain", path: "README.md" }]);
    expect(docs).toMatchObject({ state: "reviewing", words: GROWTH_WORDS.docsRunning("standard"), reason: GROWTH_WORDS.docsRunningReason("standard"), next: GROWTH_WORDS.nextRunning });
    expect(docs?.reason).not.toContain("grew");
    expect(docs?.words).not.toContain("grew");
    expect(docs?.reason.length).toBeLessThanOrEqual(120);
  });
  it("a change that grew for any other reason keeps the growth words", () => {
    expect(owed([{ code: "more_than_files" }])).toMatchObject({ words: GROWTH_WORDS.running("standard"), reason: GROWTH_WORDS.runningReason("standard") });
    expect(owed([{ code: "docs_not_plain", path: "README.md" }, { code: "api_change", path: "src/a.ts" }])).toMatchObject({ words: GROWTH_WORDS.running("standard") });
    expect(growthIsDocsOnly(undefined)).toBe(false);
    expect(growthIsDocsOnly({ tier: { level: "standard", kinds: [], source: "diff", reasons: [], at } } as never)).toBe(false);
  });
});

describe("X11: with Rovara local AWS the plan never asks for AWS settings", () => {
  const record = (over: Partial<AutoRecord> = {}): AutoRecord => ({ source: "profile", dependencies: [], notes: [], ...over });
  const emulated = (service: string): AutoRecord["dependencies"][number] => ({
    id: `aws-${service}`, name: service, kind: "object_store", family: `aws:${service}`, found: [{ path: "src/a.ts", line: 1 }], usedBy: ["integration"],
    backing: { kind: "emulated", catalogId: "local-aws@1", awsServices: [service], region: "us-east-1" }, connect: { env: [], hostAliases: [] }, seeds: [], reset: "fresh_per_round",
  }) as never;
  const plan = { setupChanges: [
    { id: "s1", kind: "variable" as const, name: "AWS_ENDPOINT_URL", reason: "The code reads it." },
    { id: "s2", kind: "variable" as const, name: "AWS_ACCESS_KEY_ID", reason: "Credentials." },
    { id: "s3", kind: "variable" as const, name: "STRIPE_KEY", reason: "Payments." },
  ] };
  it("AWS endpoint, region and credential variables are not shown as something a person sets; other variables stay", () => {
    const local = alsoApprovingOf({ plan, autoServices: record({ dependencies: [emulated("s3"), emulated("sqs")] }) });
    const lines = local.find((group) => group.kind === "setup_change")!.lines.join("\n");
    expect(lines).not.toMatch(/AWS_/u);
    expect(lines).toContain("STRIPE_KEY");
    const real = alsoApprovingOf({ plan, autoServices: record() }).find((group) => group.kind === "setup_change")!.lines.join("\n");
    expect(real).toContain("AWS_ENDPOINT_URL");
    expect(alsoApprovingOf({ plan }).find((group) => group.kind === "setup_change")!.lines.join("\n")).toContain("AWS_ACCESS_KEY_ID");
  });
  it("only AWS-only plan items leave no group at all", () => {
    const only = { setupChanges: [{ id: "s1", kind: "variable" as const, name: "AWS_ENDPOINT_URL", reason: "x" }] };
    expect(alsoApprovingOf({ plan: only, autoServices: record({ dependencies: [emulated("s3")] }) }).map((group) => group.kind)).toEqual(["test_services"]);
  });
  it("names the services once each, and the connection variables", () => {
    expect(localAwsServicesOf(record({ dependencies: [emulated("s3"), emulated("s3"), emulated("sqs")] }))).toEqual(["s3", "sqs"]);
    expect(localAwsServicesOf(undefined)).toEqual([]);
    for (const name of ["AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_S3", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) expect(isAwsConnectionVariable(name), name).toBe(true);
    for (const name of ["AWS_BUCKET_NAME", "STRIPE_KEY", "S3_BUCKET", "TABLE_NAME"]) expect(isAwsConnectionVariable(name), name).toBe(false);
  });
  it("the planner is told Rovara starts, points and resets the emulator; the plan check is told never to doubt a check for re-running on a shared one", () => {
    const rules = structuredPlanRules({ kind: "plan", path: "QUICK", rovaraV2: true, localAws: ["s3", "dynamodb", "sqs"] });
    expect(rules).toContain(localAwsInstruction(["s3", "dynamodb", "sqs"]));
    expect(rules).toContain("do not add a setup change that asks a person to set an AWS endpoint");
    expect(structuredPlanRules({ kind: "plan", path: "QUICK", rovaraV2: true })).not.toContain("Rovara local AWS:");
    expect(structuredPlanRules({ kind: "requirements", path: "QUICK", rovaraV2: true, localAws: ["s3"] })).not.toContain("Rovara local AWS:");
    const prompt = planCritiquePrompt({ plan: "plan", request: "r", localAws: ["s3", "sqs"] });
    expect(prompt).toContain(localAwsCheckNote(["s3", "sqs"]));
    expect(prompt).toContain("resets it between check runs");
    expect(prompt).toContain("do not doubt a check because it would run again on a shared emulator");
    expect(planCritiquePrompt({ plan: "plan", request: "r" })).not.toContain("Rovara local AWS");
    expect(structuredPlanRules({ kind: "plan", path: "QUICK", rovaraV2: true, localAws: [] })).not.toContain("Rovara local AWS:");
  });
});

describe("S4: a check that failed with no proof it was failing before is not blamed on Rovara", () => {
  const digest = "d".repeat(64);
  const verify = (results: Array<Record<string, unknown>>, blockReason = CHECKS_NOT_PASSED_REASON): StandingWorkflow => ({
    stage: "VERIFY", state: "BLOCKED", path: "QUICK", definitionVersion: "1.1.0", revision: 5, blockReason, candidate: { digest },
    checkPolicy: { required: [{ id: "tests", label: "Tests", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [], proposed: [] },
    verification: { candidateDigest: digest, producer: "agentx-broker", environmentId: "ci", recordedAt: "2026-12-13T12:00:00.000Z", results },
  }) as unknown as StandingWorkflow;
  const stopOf = (workflow: StandingWorkflow) => {
    const facts: StandingFacts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: true, workflow };
    const offer = { id: "step.retry", label: "step.retry", risk: "routine", needsDialog: false, binding: { revision: 5 } } as unknown as ActionOffer;
    return projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [offer], owner: { id: "d", name: "Ada" }, readerIsOwner: true }).stop;
  };
  it("the stop that says it could not tell whether the check was already failing names the person who owns the task, not Rovara", () => {
    const stop = stopOf(verify([{ checkId: "tests", status: "FAILED" }]));
    expect(stop?.cause).toContain("could not tell whether it was already failing");
    expect(stop?.fixer).toBe("requester");
  });
  it("a stop that is Rovara's to fix (the fix attempts are used up) keeps Rovara as the fixer", () => {
    const stop = stopOf(verify([{ checkId: "tests", status: "UNKNOWN" }]));
    expect(stop?.fixer).not.toBe("requester");
  });
});
