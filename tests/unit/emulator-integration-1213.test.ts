// EMULATOR INTEGRATION 1213 (beta smoke: fx-aws-small, a task whose checks ran against Rovara local AWS: S3, DynamoDB, SQS). The task's tests passed 4 of 4 against the emulator, yet:
//   1. the proof read "0 of 14 requirements proven (the test never creates the condition the requirement states)": the independent review of the test listed a condition about the AWS resources being set up, and the quoted line was
//      the test's own setup call, which the stated-condition rule did not accept as the line that creates it. Rovara had started the emulator itself, so that condition was Rovara's, not the test's;
//   2. the pull request said "Tested against: No outside services needed": the coding run kept no raw evidence file (`evidence.not_captured: no_raw_file`), so no evidence pack named the services;
//   3. `test-services.usage.save.failed` was logged for every round after the first: the broker kept `test-services-usage.json` once, and the worker saves the cumulative record after every round.
// The data below is the smoke's own: the plan's claim tree (14 requirements), the worker's measurement (`test-proof.json`), the test the builder wrote, and the worker's usage record.
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { replyForEach } from "../support/test-review-replies.js";
import { PROOF_RULES_VERSION, TEST_PROOF_ARTIFACT, TEST_SERVICES_USAGE_ARTIFACT, TestEnvTaskPlanSchema, type PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { keptTestServicesOf, pinnedDependenciesOf, providedAwsServicesOf, withKeptTestServices } from "../../packages/broker/src/core/proof/kept-test-services.js";
import { requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { providedConditionOf, conditionsAnswerOf, outcomeOfReply, testReviewPrompt } from "../../packages/broker/src/core/build-step/test-review.js";
import { proofWithKeptTestRules, runTestReviews } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { REPLACEABLE_ARTIFACT_NAMES, REPLACEABLE_POSTS_MAX_BY_NAME, CAPABILITY_HEADER, createCallbackHandler } from "../../packages/broker/src/services/callbacks.js";
import { CallbackCapabilities } from "../../packages/broker/src/callbacks.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { operationKey, workspaceKey, taskPointerKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { greenScenario } from "../support/pr-body-scenarios.js";
import { ORG } from "../support/service-host.js";

const now = "2026-12-13T19:03:57.000Z";
const taskId = "83540696-5c53-4df4-9b7d-22e0c670f346";
const WORKSPACE = "b27604e7-e626-4003-b03a-270ef2f61417";
const OWNER = "1".repeat(64);
const REPO = "fx-aws-small";
const cwd = `repo/${REPO}`;
const BUILD_OP = "210831d1-448d-4e82-8a28-254fd1692607";
const CODE = createCandidateManifest([{ repositoryId: REPO, commitSha: "98286c98ef333b2e08de9901e585ae894669bd17", treeSha: "9d1d006832bcd9c08a740acb3c604eb3ad81fe2b", baseCommitSha: "35b05c43516ca70d04563bb1ab0e1f350e59a2a8" }]);

// The approved plan's 14 requirements (claims 1, 2 and 3 with their children), proved by one check: the notes tests against the local AWS endpoint.
const PROPOSED = [{ id: "proposed-1", label: "Notes tests check S3, DynamoDB and SQS", command: { executable: "node", args: ["--test", "test/notes.test.js"], cwd, timeoutSeconds: 600 } }];
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Add recordNote to save a note in S3, DynamoDB and SQS", why: [{ author: "rv-X11-emu", text: "Add recordNote(clients, id, text, queueUrl) to the package, export it from the entry, and add tests against the local AWS endpoint checking S3, DynamoDB and SQS." }],
  claims: [
    { id: "1", text: "Recording a note stores its text, indexes it, and announces it on the queue.", children: [
      { id: "1.1", text: "The note text can be read back from the notes bucket." }, { id: "1.2", text: "An item with the note's id and text appears in the notes-index table." },
      { id: "1.3", text: "A message on the given queue has a JSON body holding the note's id." }, { id: "1.4", text: "recordNote is available from the package entry alongside the existing functions." },
      { id: "1.5", text: "The three writes happen one after another, bucket then table then queue, and failures reach the caller." }] },
    { id: "2", text: "Automated tests against the local AWS endpoint check each of the three places.", children: [
      { id: "2.1", text: "Tests read the note from S3, the item from DynamoDB, and the message from the queue." }, { id: "2.2", text: "The tests use the queue URL returned by resource setup, kept from the before hook." }] },
    { id: "3", text: "recordNote reuses saveNote and the existing table constant.", children: [
      { id: "3.1", text: "src/notes.js gains recordNote, using the dynamo and sqs clients and the TABLE constant.", children: [{ id: "3.1.1", text: "src/notes.js imports PutItemCommand and SendMessageCommand, requires TABLE from ./aws, and exports recordNote." }] },
      { id: "3.2", text: "src/index.js exports recordNote; test/notes.test.js adds the three checks.", children: [{ id: "3.2.1", text: "test/notes.test.js keeps the queue URL and reads back with GetObject, GetItem and ReceiveMessage using a unique id." }] }] },
  ],
  notChanging: [], risks: [], decisions: [], filesChanged: [`${cwd}/src/notes.js`, `${cwd}/src/index.js`, `${cwd}/test/notes.test.js`],
  checks: { proposed: PROPOSED, expectOnBase: { "proposed-1": "fail" }, proves: { "proposed-1": ["1", "2", "3"] } },
};
const MEASURED = {
  schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 0, changed: 1, deleted: 0 }, durationMs: 11578,
  items: [{ checkId: "readiness:0", label: "node --test test/notes.test.js (in repo/fx-aws-small)", granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" }],
};
// The test the builder wrote (the smoke's diff, shortened to the lines the rule reads): its setup creates the bucket, table and queue in the local AWS endpoint.
const SETUP_LINE = "queueUrl = await ensureResources(clients);";
const TEST_PATCH = [
  "@@ -1,15 +1,40 @@", "+const clients = makeClients();", "+let queueUrl;", "+before(async () => {", "+  for (let i = 0; i < 60; i++) {", "+    try {", `+      ${SETUP_LINE}`, "+    } catch {", "+      // The resources may already exist.", "+    }", "+  }", "+});",
  '+test("recordNote saves the note text to S3", async () => {', '+  await recordNote(clients, id, "text in s3", queueUrl);', '+  assert.equal(await getNote(clients, id), "text in s3");', "+});",
].join("\n");
const FILES = { files: [{ repository: REPO, path: "src/notes.js", added: 12, removed: 1 }, { repository: REPO, path: "test/notes.test.js", added: 54, removed: 0 }], complete: true };
const PATCHED = [{ path: "src/notes.js", status: "modified", patch: "@@ -17,4 +19,15 @@\n+async function recordNote(clients, id, text, queueUrl) {\n+  await saveNote(clients, id, text);\n+}" }, { path: "test/notes.test.js", status: "modified", patch: TEST_PATCH }];
// The reviewer's answer in the shape the offline probe of the smoke reproduced: one condition about the resources being initialised, quoted with the test's own setup call (a line that is not an observation, and not a "start").
const CONDITION = { condition: "the bucket, table and queue are initialised before the tests", line: SETUP_LINE };
const reply = (conditions: unknown[] = [CONDITION]) => JSON.stringify({ checks: { pass: true, reason: "reads each place back" }, failsForRightReason: { pass: true, reason: "recordNote is missing on the old code" }, real: { pass: true, reason: "real SDK calls" }, members: [], conditions });

// What the broker pinned for the run (its dispatched plan) and what the worker reported (its cumulative usage record, saved after every round).
const emulated = (service: string, name: string) => ({
  id: `aws-${service}`, name, kind: "cloud_api", family: `aws:${service}`, backing: "emulated", catalogId: "local-aws@r1", repository: "svc/rovara-local-aws", digest: "a".repeat(64), config: {}, aliases: service === "s3" ? ["aws"] : [], connect: [], seeds: [], reset: "between_checks",
  aws: { services: [service], region: "us-east-1" },
});
const PLAN_OF_RUN = { revision: 1, digest: "b".repeat(64), roundBudgetMin: 30, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] }, checks: [{ id: "check-1", kind: "test" }], autoDerived: true, dependencies: [emulated("s3", "S3"), emulated("dynamodb", "DynamoDB"), emulated("sqs", "SQS")] };
const USAGE = {
  schemaVersion: 1, dependencies: ["aws-s3", "aws-dynamodb", "aws-sqs"].map((id) => ({ id, started: true, healthy: true, startMs: 1147, resetCount: 0 })), unknownCalls: { domains: [], otherCount: 0 },
  aws: { ledger: "read", services: [{ service: "dynamodb", calls: 6, unsupported: 0 }, { service: "s3", calls: 6, unsupported: 0 }, { service: "sqs", calls: 6, unsupported: 0 }], unsupportedOperations: [], otherCalls: 0, otherUnsupported: 0 },
};

function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: role === "CRITIC" ? "26fa66fb-cb36-45f4-bb29-f08b781993d3" : "26fa66fb-cb36-45f4-bb29-f08b781993d4", candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: OWNER, now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: PROPOSED },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: WORKSPACE, recordedAt: now, results: PROPOSED.map((check) => ({ checkId: check.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")],
    flow: { rulesVersion: 1, tier: { kinds: ["code_config"], level: "standard", reasons: [{ code: "api_change", path: "src/notes.js" }], source: "diff", at: now, headSha: "71d8f663f7498b5a770479166b055202bb83c804", mergeBase: "35b05c43516ca70d04563bb1ab0e1f350e59a2a8" } },
  });
}
const PROOF: ProofContext = { plan: PLAN, planOnly: true };

/** A store and object storage holding what the broker keeps for the run: the test proof and (when `services`) the operation's dispatched plan and the worker's usage record. */
async function world(options: { services: boolean } = { services: true }) {
  const store = new MemoryDocumentStore();
  const objects = new Map<string, Uint8Array>();
  const prompts: string[] = [];
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined,
    artifacts: { get: async (key: string) => objects.get(key) },
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return replyForEach(JSON.parse(reply()) as Record<string, unknown>)(prompt); },
    tierReviewMeter: async () => true,
  };
  const location = await workspaceKeys(deps, WORKSPACE);
  const save = async (name: string, content: unknown, objectKey: string, createdAt: string) => {
    objects.set(objectKey, new TextEncoder().encode(JSON.stringify(content)));
    await store.put({ item: { ...location.row(`ARTIFACT#${BUILD_OP}#${name}`), entityType: "ARTIFACT", name, objectKey, createdAt, workspaceId: WORKSPACE } });
  };
  await save(TEST_PROOF_ARTIFACT, MEASURED, `workspaces/${WORKSPACE}/operations/${BUILD_OP}/${TEST_PROOF_ARTIFACT}`, "2026-12-13T19:03:04.000Z");
  if (options.services) {
    await store.put({ item: { ...operationKey(ORG, WORKSPACE, BUILD_OP), entityType: "OPERATION", id: BUILD_OP, workspaceId: WORKSPACE, kind: "task", status: "SUCCEEDED", dispatch: { kind: "task", payload: { workflowMode: "IMPLEMENT", testEnvironment: PLAN_OF_RUN } } } });
    // The callback keeps a replaceable name under its own digest, which is the object key the row names.
    const body = JSON.stringify(USAGE);
    await save(TEST_SERVICES_USAGE_ARTIFACT, USAGE, `workspaces/${WORKSPACE}/operations/${BUILD_OP}/${TEST_SERVICES_USAGE_ARTIFACT}/${createHash("sha256").update(body).digest("hex")}`, "2026-12-13T19:02:17.000Z");
  }
  return { deps: deps as never, task: { taskId, workspaceId: WORKSPACE } as never, location, prompts, store };
}

describe("the broker reads back what the run's test services were", () => {
  it("pins the plan's emulated entries, and names the AWS services Rovara local AWS provided", () => {
    const parsed = TestEnvTaskPlanSchema.safeParse(PLAN_OF_RUN);
    expect(parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`)).toEqual([]);
    const pinned = pinnedDependenciesOf({ testEnvironment: PLAN_OF_RUN });
    expect(pinned.map((entry) => [entry.id, entry.backing, entry.awsServices])).toEqual([["aws-s3", "emulated", ["s3"]], ["aws-dynamodb", "emulated", ["dynamodb"]], ["aws-sqs", "emulated", ["sqs"]]]);
    expect(providedAwsServicesOf({ pinned })).toEqual(["s3", "dynamodb", "sqs"]);
    expect(pinnedDependenciesOf({})).toEqual([]);
    expect(pinnedDependenciesOf(undefined)).toEqual([]);
  });

  it("builds the evidence rows (Rovara local AWS, not real) from the dispatched plan and the usage record of the run that checked this code", async () => {
    const { deps, location } = await world();
    const kept = await keptTestServicesOf(deps, { workspace: location.workspaceKey, workspaceId: WORKSPACE }, workflowOf());
    expect(kept?.dependencies?.map((entry) => [entry.name, entry.label])).toEqual([["S3", "rovara_local_aws"], ["DynamoDB", "rovara_local_aws"], ["SQS", "rovara_local_aws"]]);
    expect(kept?.notTested?.map((entry) => entry.id)).toContain("aws-permissions");
  });

  it("a run with no plan, no proof for this code, or an unreadable usage record names nothing it did not see", async () => {
    const none = await world({ services: false });
    expect(await keptTestServicesOf(none.deps, { workspace: none.location.workspaceKey, workspaceId: WORKSPACE }, workflowOf())).toBeUndefined();
    const { deps, location } = await world();
    const otherCode = { candidate: { ...CODE, digest: "f".repeat(64) } } as WorkflowSnapshot;
    expect(await keptTestServicesOf(deps, { workspace: location.workspaceKey, workspaceId: WORKSPACE }, otherCode)).toBeUndefined();
    // No usage record: the pins are kept (the review is still told what Rovara provided), the rows are not built.
    const noUsage = await world();
    await noUsage.store.delete({ key: noUsage.location.row(`ARTIFACT#${BUILD_OP}#${TEST_SERVICES_USAGE_ARTIFACT}`) });
    const kept = await keptTestServicesOf(noUsage.deps, { workspace: noUsage.location.workspaceKey, workspaceId: WORKSPACE }, workflowOf());
    expect(kept?.pinned).toHaveLength(3);
    expect(kept?.dependencies).toBeUndefined();
  });
});

describe("1. the proof: an emulator-provided service counts as the condition being present", () => {
  it("a condition that only says a service Rovara provided is there is Rovara's; a failure of it is still the test's to create", () => {
    const provided = ["s3", "dynamodb", "sqs"];
    for (const condition of ["the bucket, table and queue are initialised before the tests", "the local AWS endpoint is running", "the notes-index table exists in DynamoDB", "S3 is reachable at AWS_ENDPOINT_URL", "the DynamoDB table is created", "the emulator is running and healthy"]) {
      expect(providedConditionOf(condition, provided), condition).toBe(true);
    }
    for (const condition of ["S3 is unreachable", "the DynamoDB table is missing", "the queue send fails with an error", "AWS_ENDPOINT_URL is not set", "the emulator is down", "SQS times out"]) {
      expect(providedConditionOf(condition, provided), condition).toBe(false);
    }
    // Not provided: nothing is waived.
    expect(providedConditionOf("the bucket, table and queue are initialised before the tests", undefined)).toBe(false);
    expect(providedConditionOf("the bucket, table and queue are initialised before the tests", [])).toBe(false);
    // An unrelated condition is not waived by the emulator.
    expect(providedConditionOf("the user is signed in as an admin", provided)).toBe(false);
  });

  it("REVIEW 1213: what is IN a provided service, or its state beyond being there, is still the test's to create (no false Proven)", () => {
    const provided = ["s3", "dynamodb", "sqs", "kms"];
    for (const condition of [
      "an object with the same key already exists in the bucket", "the table already holds an item with the same id", "the queue contains a poison message", "the message has been received more than 3 times",
      "the item version is stale", "the conditional write conflicts", "the uploaded object is larger than 5 MB", "the DynamoDB scan returns more than one page", "AWS credentials are expired", "the bucket has versioning enabled",
      "the queue is empty at the start", "the cart has no items", "the table is sorted by date", "the cache key exists", "the item exists in the table", "the AWS region is eu-west-1", "the S3 bucket does not exist",
    ]) {
      expect(providedConditionOf(condition, provided), condition).toBe(false);
    }
    const diff = `--- test/notes.test.js\n${TEST_PATCH}`;
    const existing = { condition: "an object with the same key already exists in the bucket", line: null };
    expect(conditionsAnswerOf([existing], diff, "When an object with the same key already exists, the upload is skipped", false, provided)).toMatchObject({ pass: false, gap: "condition_not_created" });
  });

  it("the rule: the smoke's condition fails question 1 without the emulator (the bug) and passes with it; a failure condition still needs its line", () => {
    const diff = `--- test/notes.test.js\n${TEST_PATCH}`;
    const before = conditionsAnswerOf([CONDITION], diff, PLAN.claims[0]!.text, false);
    expect(before).toMatchObject({ pass: false, gap: "condition_not_created" });
    expect(conditionsAnswerOf([CONDITION], diff, PLAN.claims[0]!.text, false, ["s3", "dynamodb", "sqs"])).toEqual({ pass: true });
    // The service failing is not provided by Rovara: the test must create it, whatever the emulator does.
    const failing = { condition: "the SQS service is unreachable", line: null };
    expect(conditionsAnswerOf([failing], diff, "The send reaches the caller when SQS is unreachable", false, ["s3", "dynamodb", "sqs"])).toMatchObject({ pass: false, gap: "condition_not_created" });
    expect(outcomeOfReply(JSON.parse(reply()), diff, PLAN.claims[0]!.text, false, ["sqs"])).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
    expect(outcomeOfReply(JSON.parse(reply()), diff, PLAN.claims[0]!.text, false)).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "condition_not_created" } } });
  });

  it("the reviewer is told which services Rovara provides, and only then", () => {
    const withServices = testReviewPrompt({ requirements: [{ id: "1", text: "x" }], testDiff: "d", results: { candidate: "passed", original: { verdict: "proves_change", reason: "new_code_missing_on_old" } }, providedServices: ["s3", "dynamodb", "sqs"] }, "BOUNDARY");
    expect(withServices).toContain("Services Rovara provides");
    expect(withServices).toContain("AWS Emulator 1.0.1222");
    expect(withServices).toContain("s3, dynamodb, sqs");
    const without = testReviewPrompt({ requirements: [{ id: "1", text: "x" }], testDiff: "d", results: { candidate: "passed", original: { verdict: "proves_change", reason: "new_code_missing_on_old" } } }, "BOUNDARY");
    expect(without).not.toContain("Services Rovara provides");
  });

  it("end to end: with the emulator in the run the review passes and the requirements are proven; the same test with no services known reads 0 of 14, as on beta", async () => {
    // The control: what beta did (nothing says an emulator was there).
    const control = await world({ services: false });
    const controlWorkflow = workflowOf();
    const controlProof = await proofWithKeptTestRules(control.deps, control.task, controlWorkflow, PROOF);
    expect(await runTestReviews(control.deps, control.task, { workflow: controlWorkflow, proof: controlProof, read: FILES, files: PATCHED })).toBe("reviewed");
    expect(control.prompts[0]).not.toContain("Services Rovara provides");
    const unproven = requirementSummaryOf(proofParts(controlWorkflow, await proofWithKeptTestRules(control.deps, control.task, controlWorkflow, PROOF), FILES))!;
    expect(unproven).toMatchObject({ total: 14, proven: 0 });
    expect(JSON.stringify(unproven.results)).toContain("the test never creates the condition the requirement states");
    // With the run's services known to the proof context.
    const w = await world();
    const workflow = workflowOf();
    const proof = await proofWithKeptTestRules(w.deps, w.task, workflow, PROOF);
    expect(proof?.testServices?.pinned.map((entry) => entry.id)).toEqual(["aws-s3", "aws-dynamodb", "aws-sqs"]);
    expect(await runTestReviews(w.deps, w.task, { workflow, proof, read: FILES, files: PATCHED })).toBe("reviewed");
    expect(w.prompts[0]).toContain("Services Rovara provides");
    const summary = requirementSummaryOf(proofParts(workflow, await proofWithKeptTestRules(w.deps, w.task, workflow, PROOF), FILES))!;
    expect(summary).toMatchObject({ total: 14, proven: 14 });
  });
});

describe("2. the pull request says what the checks ran against", () => {
  const bodyOf = (testServices: ProofContext["testServices"]): string => {
    const scenario = greenScenario("clean");
    const { evidence: _pack, ...proofWithoutPack } = scenario.inputs.context.proof as ProofContext & { evidence?: unknown };
    void _pack;
    const context = { ...scenario.inputs.context, proof: { ...proofWithoutPack, ...(testServices === undefined ? {} : { testServices }) } };
    return workflowPullRequestBody({ title: "Rovara: add recordNote" }, scenario.inputs.workflow, "1. Add recordNote.", "https://rovara.example/t/482", context, []);
  };

  it("with no evidence pack and the run's services read back: Rovara local AWS (AWS Emulator 1.0.1222): S3, DynamoDB, SQS, and no 'No outside services needed'", async () => {
    const { deps, location } = await world();
    const kept = await keptTestServicesOf(deps, { workspace: location.workspaceKey, workspaceId: WORKSPACE }, workflowOf());
    const body = bodyOf(kept);
    expect(body).toContain("**Tested against** Rovara local AWS (AWS Emulator 1.0.1222, not real AWS): S3, DynamoDB, SQS");
    expect(body).not.toContain("No outside services needed");
  });

  it("is unchanged for a task that ran no services", () => {
    expect(bodyOf(undefined)).toMatch(/\*\*Tested against\*\* (No outside services needed|Rovara has no record)/u);
  });

  it("withKeptTestServices leaves a context that already has them, and a missing context, as they are", async () => {
    const { deps, location } = await world();
    const target = { workspace: location.workspaceKey, workspaceId: WORKSPACE };
    expect(await withKeptTestServices(deps, target, workflowOf(), undefined)).toBeUndefined();
    const has: ProofContext = { ...PROOF, testServices: { pinned: [] } };
    expect(await withKeptTestServices(deps, target, workflowOf(), has)).toBe(has);
    expect((await withKeptTestServices(deps, target, workflowOf(), PROOF))?.testServices?.pinned).toHaveLength(3);
  });
});

describe("3. the usage record is saved after every round, not only the first", () => {
  const KEY = "k".repeat(40);
  async function callbackWorld() {
    const store = new MemoryDocumentStore();
    const workspaceId = randomUUID();
    const operationId = randomUUID();
    const taskIdOf = randomUUID();
    await store.put({ item: { ...taskPointerKey(ORG, workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId: taskIdOf } });
    await store.put({ item: { ...workspaceKey(ORG, workspaceId), id: workspaceId, companyId: ORG } });
    await store.put({ item: { ...operationKey(ORG, workspaceId, operationId), entityType: "OPERATION", id: operationId, workspaceId, companyId: ORG, kind: "task", status: "RUNNING", fence: 1, eventSequence: 0, ...{} } });
    const blobs = new Map<string, Uint8Array>();
    const flow = { store, companyId: ORG, callbackSigningKey: KEY, now: () => new Date(now), log: () => undefined } as unknown as TaskFlowDeps;
    const handler = createCallbackHandler({ flow, blobs: { put: async (key: string, bytes: Uint8Array) => { blobs.set(key, bytes); } } as never, grants: { exchange: async () => { throw new Error("unused"); }, inspect: () => { throw new Error("unused"); } } });
    const token = new CallbackCapabilities(Buffer.from(KEY)).issue({ workspaceId, operationId, fence: 1, actions: ["artifacts"], expiresInSeconds: 600 });
    const post = (name: string, content: string) => handler({ method: "POST", path: `/v1/internal/workspaces/${workspaceId}/operations/${operationId}/artifacts`, headers: { [CAPABILITY_HEADER]: token }, body: JSON.stringify({ name, mediaType: "application/json", content }) });
    return { post, blobs, store, workspaceId, operationId };
  }

  it("the name is replaceable with room for a round per check run, and no other name gained that", () => {
    expect(REPLACEABLE_ARTIFACT_NAMES.has(TEST_SERVICES_USAGE_ARTIFACT)).toBe(true);
    expect(REPLACEABLE_POSTS_MAX_BY_NAME.get(TEST_SERVICES_USAGE_ARTIFACT)).toBeGreaterThanOrEqual(32);
    expect(REPLACEABLE_ARTIFACT_NAMES.has("plan.md")).toBe(false);
  });

  it("each round's cumulative record is accepted and the newest stands; an ordinary name still refuses changed bytes", async () => {
    const w = await callbackWorld();
    const record = (calls: number) => JSON.stringify({ ...USAGE, aws: { ...USAGE.aws, services: [{ service: "s3", calls, unsupported: 0 }] } });
    // The smoke's shape: round 1, then 7 more (the first coding run) each with other bytes. Before the fix only the first was saved and the other seven answered 403.
    for (let round = 1; round <= 8; round += 1) expect((await w.post(TEST_SERVICES_USAGE_ARTIFACT, record(round))).statusCode, `round ${String(round)}`).toBe(200);
    const row = await w.store.get({ pk: workspaceKey(ORG, w.workspaceId).pk, sk: `ARTIFACT#${w.operationId}#${TEST_SERVICES_USAGE_ARTIFACT}` });
    expect(row?.["sha256"]).toBe(createHash("sha256").update(record(8)).digest("hex"));
    expect(w.blobs.get(row?.["objectKey"] as string)).toEqual(new TextEncoder().encode(record(8)));
    // The same bytes again are the same artifact.
    expect((await w.post(TEST_SERVICES_USAGE_ARTIFACT, record(8))).statusCode).toBe(200);
    // Any other name is still kept once: changed bytes are refused (the control for the old behaviour).
    expect((await w.post("plan.md", "one")).statusCode).toBe(200);
    expect((await w.post("plan.md", "two")).statusCode).toBeGreaterThanOrEqual(400);
  });
});
