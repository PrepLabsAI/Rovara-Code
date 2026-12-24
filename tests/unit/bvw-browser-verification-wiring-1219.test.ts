// Lane BVW: browser verification on, end to end. One measured colour requirement goes the whole Code path, with a real Chromium where one is installed (the CI linux-runtime job installs one):
//   plan (`pageMeasures`, approved) -> the broker's dispatch member and its per-worker strip -> the worker's stage forwarding the checks to the capture (real Chromium, both sides, the canary) -> the upload and the broker's digest
//   binding (the pack's check) -> the measure run read back for exactly this code and these checks -> the independent review (asked once, kept) -> the Proof table's row.
// The four readings the owner's rule allows, and nothing else: Proven only with an agreeing review; "Couldn't check" when the worker cannot read the checks (it is sent none) and when the review is out; "Not proven" when the review
// disagrees. A model that planned or built the task is never its reviewer.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS, BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE, DEFAULT_PAGE_MEASURE_POLICY, PAGE_MEASURES_FEATURE, WorkerInvocationSchema, browserEvidenceCheck, canonicalPlanJson, decodeBrowserEvidenceUpload,
  type BrowserEvidenceCaptured, type BrowserEvidenceRecipe, type PageMeasureCheck, type PlanDocument,
} from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { runBrowserEvidence } from "../../packages/verifier/src/executor/browser-evidence.js";
import { createChromiumEvidenceDriver, startProjectApp, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { saveStageBrowserEvidence } from "../../packages/worker/src/browser-evidence-stage.js";
import type { BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { browserCheckIdsOf } from "../../packages/worker/src/proof-pack.js";
import { browserEvidencePart, withNewOnlyStatesAccepted, withoutUnsupportedBrowserEvidence, withoutUnsupportedPageMeasures } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { pageMeasuresDigestOf, pageMeasuresDigestOfDispatch, withPageMeasuresDigest } from "../../packages/broker/src/core/proof/page-checks-digest.js";
import { pageMeasureRunOfPack } from "../../packages/broker/src/core/proof/browser-evidence-view.js";
import { proofContextWithBaseRuns } from "../../packages/broker/src/core/build-step/plan-input.js";
import { runPageMeasureReviews } from "../../packages/broker/src/core/build-step/page-check-review-run.js";
import { proofWithKeptTestRules } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { pageMeasureReviewDigestOf, pageMeasureReviewsKey } from "../../packages/broker/src/core/proof/kept-page-measure-reviews.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { operationKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { planDocument } from "../support/plan-documents.js";
import { chromiumMustBeInstalledOnCi, haveChromium, skipWithoutChromium } from "../support/chromium-required.js";
import { ORG } from "../support/service-host.js";

chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/page-measure-app");
const GREEN = "#16a34a";
const badge = { text: "SHIPPED", caseSensitive: true } as const;
/** The measured colour check: the badge is there, and its background is the green the request names. */
const CHECKS: PageMeasureCheck[] = [{ id: "pm1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: badge }, { kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: { hex: GREEN } } }] }];
const PLAN: PlanDocument = planDocument({ claims: [{ id: "1", text: "The order status shows SHIPPED on a green badge" }], decisions: [], pageMeasures: CHECKS });
const recipe: BrowserEvidenceRecipe = { startCommand: "npm run start", port: 4321, routes: [{ path: "/", files: ["**"] }], mask: [] };
const CODE = createCandidateManifest([{ repositoryId: "fx-web", commitSha: "e".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const now = "2026-12-19T10:00:00.000Z";

/** A workflow whose latest plan is APPROVED by a gate decision for exactly its digest, and the reader that serves it (the dispatch reads the checks from the approved plan only). */
function approved(plan: PlanDocument) {
  const text = canonicalPlanJson(plan);
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan", version: 1, sha256, producer: "agentx-worker-untrusted", objectKey: "plans/p.json", createdAt: now, format: "structured" };
  const decision = { requestId: "44444444-4444-4444-8444-444444444444", workflowRevision: 1, decision: "APPROVE", actorId: "a".repeat(64), actorRole: "TASK_OWNER", reason: "Approved.", artifactDigest: sha256, at: now };
  return { workflow: { artifacts: [artifact], decisions: [decision] }, artifacts: { get: async (key: string) => (key === "plans/p.json" ? new TextEncoder().encode(text) : undefined) } };
}

const SUITE = { id: "proposed-1", label: "The project's tests pass", command: { cwd: "fx-web", executable: "npm", args: ["test"], timeoutSeconds: 120 } };
function workflowOf(taskId: string): WorkflowSnapshot {
  const { workflow } = approved(PLAN);
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), ...workflow,
    stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: CODE, checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
    pullRequests: [{ repositoryId: "fx-web", number: 49, url: "https://github.com/acme/fx-web/pull/49", headSha: "e".repeat(40), candidateDigest: CODE.digest, required: true, state: "OPEN" }],
  });
}

let browser: Browser | undefined;
beforeAll(async () => { if (haveChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
});
const driverFor = (port: number) => {
  const apps = new Map<string, ProjectApp>();
  return createChromiumEvidenceDriver({
    browser: browser!, origin: `http://127.0.0.1:${String(port)}`,
    app: {
      async start(side) {
        const started = await startProjectApp({ command: `"${process.execPath}" ../../page-checks-app/server.mjs`, cwd: join(FIXTURE, side), port, readyPath: "/health", timeoutMs: 20_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
        if (started.status === "ready") apps.set(side, started.app);
        return started.status;
      },
      async stop(side) { await apps.get(side)?.stop(); apps.delete(side); },
    },
  });
};

/** The broker's dispatch of a verification run: the approved plan's measure checks ride beside the recipe; the stored payload is what the broker sent before the delivery's per-worker strip. */
async function dispatched(): Promise<Record<string, unknown>> {
  const { workflow, artifacts } = approved(PLAN);
  const part = await browserEvidencePart({ keepEvidence: (async () => undefined), artifacts: artifacts, browserEvidence: { recipe: async () => recipe, linesOf: async () => [] } }, { taskId: "t1" } as never, "CHECKS", workflow as never);
  return { workflowMode: "CHECKS", ...part.payload };
}

/** The delivery to a worker with these features (`buildInvocation`'s strips), then the worker's stage with the real capture: the upload it hands the broker, decoded. */
async function workerRun(stored: Record<string, unknown>, features: readonly string[]): Promise<{ captured: BrowserEvidenceCaptured; askedMeasures: number }> {
  const delivered: Record<string, unknown> = structuredClone(stored);
  withoutUnsupportedPageMeasures(delivered, features, () => undefined);
  let upload: Uint8Array | undefined;
  let askedMeasures = 0;
  await saveStageBrowserEvidence({
    recipe, pageMeasures: delivered["browserEvidencePageMeasures"] as PageMeasureCheck[] | undefined, repositories: [], candidate: [], rootPath: "/nowhere", runners: { kind: "local" } as never, sandboxName: undefined,
    dependencies: {
      browserEvidenceSink: async (bytes: Uint8Array) => { upload = bytes; },
      collectBrowserEvidence: async (input: Pick<BrowserEvidenceWorkInput, "pageMeasures">) => {
        askedMeasures = input.pageMeasures?.length ?? 0;
        return runBrowserEvidence({ isolation: "sandbox", routes: ["/"], notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], driver: driverFor(await freePort()), ...(input.pageMeasures === undefined ? {} : { measures: input.pageMeasures }) });
      },
    },
    discardReports: async () => undefined, docker: undefined, signal: new AbortController().signal, budgetMs: 120_000, progress: async () => undefined,
  });
  return { captured: decodeBrowserEvidenceUpload(upload!), askedMeasures };
}

/** The broker's keep of the upload (the digest of the checks ITS dispatch carried) into the pack's check, and the run read back for exactly this code and the plan's checks. */
function keptRun(captured: BrowserEvidenceCaptured, stored: Record<string, unknown>) {
  const bound = withPageMeasuresDigest(captured, pageMeasuresDigestOfDispatch(stored));
  // The pictures as the store keeps them (refs; the bytes are the store's): the measure run rides beside them in the pack's one check.
  const ref = (seed: string) => ({ kind: "jpeg" as const, sha256: seed.repeat(64), bytes: 500, retentionClass: "evidence-std" as const });
  const { check } = browserEvidenceCheck({ isolation: "sandbox", durationMs: 1, routes: [{ route: "/", status: "shown", before: ref("a"), after: ref("b"), consoleErrors: { before: 0, after: 0 } }], notShown: [], moreNotShown: 0, ...(bound.measureRun === undefined ? {} : { measureRun: bound.measureRun, measureRunFor: bound.measureRunFor }) });
  const read = { status: "v2", pack: { candidate: { digest: CODE.digest }, producer: { isolation: "sandbox" }, checks: [check], notTested: [] } } as never;
  return pageMeasureRunOfPack(read, CODE.digest, pageMeasuresDigestOf(CHECKS));
}

type Reply = "agrees" | "disagrees" | "outage";
/** The review and the proof row: a company whose checking model is not the one that planned or built the task, asked once through the real runner and read back through `proofWithKeptTestRules`. */
/** The task's own planning and coding runs (their call ids are what may never stand as a review). */
const PLAN_OP = "55555555-5555-4555-8555-555555555555";
const BUILD_OP = "66666666-6666-4666-8666-666666666666";
/** `singleModel`: an install with one model and no per-step rule (the code review is answered by the very model that planned and built). */
async function reviewedRow(run: ReturnType<typeof keptRun>, reply: Reply, options: { checkingModel?: string; plant?: string; plantAt?: { measuresDigest?: string; policyId?: string }; singleModel?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const taskId = randomUUID();
  const task = { taskId, companyId: ORG, workspaceId: "ws-bvw", project: "fx-web", startingRevision: 1, title: "Green shipped badge", workflow: workflowOf(taskId) };
  await store.put({ item: { ...workspaceKey(ORG, task.workspaceId), entityType: "WORKSPACE", companyId: ORG } });
  for (const [mode, modelId, id] of [["PLAN", "planner", PLAN_OP], ["IMPLEMENT", "builder", BUILD_OP]] as const) {
    await store.put({ item: { ...operationKey(ORG, task.workspaceId, id), id, entityType: "OPERATION", companyId: ORG, workflowMode: mode, createdAt: now, fence: mode === "PLAN" ? 1 : 2, modelChoice: { model: { provider: "test", modelId } } } });
  }
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined,
    ...(options.singleModel === true ? { installModel: async () => ({ provider: "test", modelId: "builder" }) }
      : { stepModels: { choose: async () => ({ ok: true, step: { model: { provider: "test", modelId: options.checkingModel ?? "reviewer" }, thinkingLevel: null, sameModelAsChecked: options.checkingModel === "builder" } }) } }),
    tierReviewCall: async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt);
      if (reply === "outage") throw new Error("the model host is down");
      return JSON.stringify({ answers: [{ id: "1", agrees: reply === "agrees", reason: reply === "agrees" ? "the badge's background is the green the requirement names" : "rule 2: the requirement is about the text colour" }] });
    },
    tierReviewMeter: async () => true,
  } as never;
  const { artifacts, workflow } = approved(PLAN);
  const proof = await proofContextWithBaseRuns(artifacts, workflow as never, undefined, { structured: PLAN }, undefined, undefined, undefined, undefined, undefined, undefined, run) as ProofContext;
  // `plant`: a settled agreement kept by that reviewer id, as if an earlier asker had written it (no call is made).
  if (options.plant !== undefined) {
    const workspace = (await workspaceKeys(deps, task.workspaceId)).workspaceKey;
    await store.put({ item: { ...pageMeasureReviewsKey(workspace, CODE.digest), entityType: "PAGE_MEASURE_REVIEWS", candidateDigest: CODE.digest, measuresDigest: options.plantAt?.measuresDigest ?? pageMeasureReviewDigestOf(PLAN), policyId: options.plantAt?.policyId ?? DEFAULT_PAGE_MEASURE_POLICY.id, attempts: 1, verdicts: [{ status: "reviewed", claimId: "1", reviewerId: options.plant, policyId: DEFAULT_PAGE_MEASURE_POLICY.id, verdict: "agrees", checkIds: ["pm1"] }] } as never });
  }
  const outcome = await runPageMeasureReviews(deps, task as never, { workflow: task.workflow, proof });
  const read = await proofWithKeptTestRules(deps, task as never, task.workflow, proof);
  const row = proofParts(task.workflow, read)!.table.rows.find((entry) => entry.claimId === "1")!;
  return { outcome, row, prompts, again: await runPageMeasureReviews(deps, task as never, { workflow: task.workflow, proof }) };
}

describe("BVW: the measure run read back for the proof", () => {
  const run = { schemaVersion: "page-measure-run/v1" as const, policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: [{ id: "pm1.1", viewport: { width: 1280, height: 720 }, before: { result: "fail" as const, reads: [{ type: "absent" as const, what: "element" as const }, { type: "absent" as const, what: "element" as const }] }, after: { result: "pass" as const, reads: [{ type: "flag" as const, value: true }, { type: "flag" as const, value: true }] } }] };
  const ref = (seed: string) => ({ kind: "jpeg" as const, sha256: seed.repeat(64), bytes: 500, retentionClass: "evidence-std" as const });
  const readOf = (measureRun: unknown, measureRunFor: string) => {
    const { check } = browserEvidenceCheck({ isolation: "sandbox", durationMs: 1, routes: [{ route: "/", status: "shown", before: ref("a"), after: ref("b"), consoleErrors: { before: 0, after: 0 } }], notShown: [], moreNotShown: 0, measureRun: measureRun as never, measureRunFor });
    return { status: "v2", pack: { candidate: { digest: CODE.digest }, producer: { isolation: "sandbox" }, checks: [check], notTested: [] } } as never;
  };
  it("only for exactly this code, exactly the plan's checks and the policy in use", () => {
    const digest = pageMeasuresDigestOf(CHECKS)!;
    expect(pageMeasureRunOfPack(readOf(run, digest), CODE.digest, digest)).toEqual(run);
    expect(pageMeasureRunOfPack(readOf(run, "f".repeat(64)), CODE.digest, digest)).toBeUndefined();
    expect(pageMeasureRunOfPack(readOf(run, digest), "d".repeat(64), digest)).toBeUndefined();
    expect(pageMeasureRunOfPack(readOf({ ...run, policyId: "page-measure-policy/v9" }, digest), CODE.digest, digest)).toBeUndefined();
    expect(pageMeasureRunOfPack(readOf(run, digest), CODE.digest, undefined)).toBeUndefined();
  });
});

describe("BVW: the dispatch member and the per-worker strip", () => {
  it("sends the approved plan's measure checks with the recipe, in a payload the contract takes; a worker without the feature is sent none and nothing else changes", async () => {
    const stored = await dispatched();
    expect(stored["browserEvidencePageMeasures"]).toEqual(CHECKS);
    // FX4 item 1: the stored step never carries the handshake field (the dispatcher adds it).
    expect(stored).not.toHaveProperty("browserEvidenceNewOnlyStates");
    const base = { protocolVersion: 1, kind: "task", operationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", fence: 1, projectRevision: 1, callbackCapability: "c".repeat(32) };
    const invocation = (payload: Record<string, unknown>) => WorkerInvocationSchema.safeParse({ ...base, payload: { conversationId: "33333333-3333-4333-8333-333333333333", prompt: "Check it.", ...payload } });
    expect(invocation(stored).success).toBe(true);
    // Only beside a recipe with no sign-in, in a run that takes the pictures.
    expect(invocation({ ...stored, workflowMode: "REVIEW" }).success).toBe(false);
    expect(invocation({ workflowMode: "CHECKS", browserEvidencePageMeasures: CHECKS }).success).toBe(false);
    const log: Array<{ event: string }> = [];
    const old = structuredClone(stored);
    withoutUnsupportedPageMeasures(old, [BROWSER_EVIDENCE_FEATURE], (entry) => log.push(entry));
    // PCV: the state pictures go with the measure checks, so a worker that takes no measure checks is sent neither.
    const { browserEvidencePageMeasures: _gone, browserEvidenceStatePictures: _states, ...rest } = stored;
    void _gone; void _states;
    expect(old).toEqual(rest);
    expect(log).toEqual([{ event: "browser_evidence_state_pictures_dropped_unsupported_worker" }, { event: "browser_evidence_page_measures_dropped_unsupported_worker" }]);
    const current = structuredClone(stored);
    withoutUnsupportedPageMeasures(current, [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE], (entry) => log.push(entry));
    withNewOnlyStatesAccepted(current, [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE]);
    expect(current).toEqual({ ...stored, browserEvidenceNewOnlyStates: true });
    // The checks never outlive the recipe: a coding run sent without it is sent without them.
    const coding = { ...structuredClone(stored), workflowMode: "IMPLEMENT", evidenceCapture: true };
    withoutUnsupportedBrowserEvidence(true, coding, () => undefined);
    expect(coding).not.toHaveProperty("browserEvidencePageMeasures");
  });

  it("a plan with no measure checks, or a recipe with a sign-in, dispatches exactly what it did before", async () => {
    const { workflow, artifacts } = approved(planDocument());
    const part = await browserEvidencePart({ keepEvidence: (async () => undefined), artifacts: artifacts, browserEvidence: { recipe: async () => recipe, linesOf: async () => [] } }, { taskId: "t1" } as never, "CHECKS", workflow as never);
    expect(part.payload).not.toHaveProperty("browserEvidencePageMeasures");
    const signIn = { ...recipe, signIn: { path: "/login", usernameLabel: "Email", passwordLabel: "Password", submitLabel: "Sign in" } } as never;
    const signed = approved(PLAN);
    const withSignIn = await browserEvidencePart({ keepEvidence: (async () => undefined), artifacts: signed.artifacts, browserEvidence: { recipe: async () => signIn, linesOf: async () => [] } }, { taskId: "t1" } as never, "CHECKS", signed.workflow as never);
    expect(withSignIn.payload).not.toHaveProperty("browserEvidencePageMeasures");
  });

  it("the worker reports the measure checks it was sent as signed-out browser checks in its ledger, after the page checks", () => {
    expect(browserCheckIdsOf({ browserEvidencePageChecks: [{ id: "pc1" }], browserEvidencePageMeasures: [{ id: "pm1" }] })).toEqual(["pc1", "pm1"]);
    expect(browserCheckIdsOf({ browserEvidencePageMeasures: [{ id: "pm1" }] })).toEqual(["pm1"]);
    expect(browserCheckIdsOf({})).toBeUndefined();
  });
});

describe("BVW review F4: a review asked again asks only the requirements still owed an answer", () => {
  const two: PageMeasureCheck[] = [{ id: "pm1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: badge }] }, { id: "pm2", proves: ["2"], route: "/", expect: [{ kind: "visible", by: { text: "PAID", caseSensitive: true } }] }];
  const plan2 = planDocument({ claims: [{ id: "1", text: "The order status shows SHIPPED" }, { id: "2", text: "The order status shows PAID" }], decisions: [], pageMeasures: two });
  const side = (result: "fail" | "pass") => (result === "fail" ? { result, reads: [{ type: "absent" as const, what: "element" as const }, { type: "absent" as const, what: "element" as const }] } : { result, reads: [{ type: "flag" as const, value: true }, { type: "flag" as const, value: true }] });
  const run = { schemaVersion: "page-measure-run/v1" as const, policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: ["pm1.1", "pm2.1"].map((id) => ({ id, viewport: { width: 1280, height: 720 }, before: side("fail"), after: side("pass") })) };
  it("keeps the first answer, asks the second requirement alone, and both read their verdicts", async () => {
    const store = new MemoryDocumentStore();
    const taskId = randomUUID();
    const task = { taskId, companyId: ORG, workspaceId: "ws-bvw-f4", project: "fx-web", startingRevision: 1, title: "t", workflow: workflowOf(taskId) };
    await store.put({ item: { ...workspaceKey(ORG, task.workspaceId), entityType: "WORKSPACE", companyId: ORG } });
    const asked: string[][] = [];
    const deps = {
      store, companyId: ORG, now: () => new Date(now), log: () => undefined,
      stepModels: { choose: async () => ({ ok: true, step: { model: { provider: "test", modelId: "reviewer" }, thinkingLevel: null, sameModelAsChecked: false } }) },
      tierReviewCall: async ({ prompt }: { prompt: string }) => {
        const ids = [...prompt.matchAll(/"id":"(\d)"/gu)].map((match) => match[1]!);
        asked.push(ids);
        // The first call answers requirement 1 only (2 is "not asked"); the next answers whatever it is asked.
        return JSON.stringify({ answers: (asked.length === 1 ? ["1"] : ids).map((id) => ({ id, agrees: true, reason: "the check says it" })) });
      },
      tierReviewMeter: async () => true,
    } as never;
    const proof = { plan: plan2, pageMeasureRun: run } as unknown as ProofContext;
    expect(await runPageMeasureReviews(deps, task as never, { workflow: task.workflow, proof })).toBe("reviewed");
    expect(await runPageMeasureReviews(deps, task as never, { workflow: task.workflow, proof })).toBe("reviewed");
    expect(await runPageMeasureReviews(deps, task as never, { workflow: task.workflow, proof })).toBe("already");
    expect(asked).toEqual([["1", "2"], ["2"]]);
    const workspace = (await workspaceKeys(deps, task.workspaceId)).workspaceKey;
    const row = await store.get(pageMeasureReviewsKey(workspace, CODE.digest)) as unknown as { verdicts: Array<{ claimId: string; status: string }>; attempts: number };
    expect(row.attempts).toBe(2);
    expect(row.verdicts.map((verdict) => [verdict.claimId, verdict.status]).sort()).toEqual([["1", "reviewed"], ["2", "reviewed"]]);
  });
});

describe.skipIf(skipWithoutChromium)("BVW end to end in a real Chromium: plan -> dispatch -> worker -> pack -> review -> proof row", () => {
  let measured: ReturnType<typeof keptRun>;
  let stored: Record<string, unknown>;
  beforeAll(async () => {
    stored = await dispatched();
    const { captured, askedMeasures } = await workerRun(stored, [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE]);
    expect(askedMeasures).toBe(2);
    measured = keptRun(captured, stored);
  }, 180_000);

  it("the worker measured both sides in the same run: the badge failed on the old code and passed on the change, and the colour's canary was caught", () => {
    expect(measured?.outcomes.map((row) => [row.id, row.before.result, row.after.result, row.canary])).toEqual([["pm1.1", "fail", "pass", undefined], ["pm1.2", "fail", "pass", "caught"]]);
  });

  it("Proven: an agreeing independent review, asked once and kept; the reviewer saw no page text", async () => {
    const { outcome, row, prompts, again } = await reviewedRow(measured, "agrees");
    expect(outcome).toBe("reviewed");
    expect(again).toBe("already");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/Order 7|Fixture Customer|\$12/u);
    expect(row.result).toBe("proven");
    expect(row.evidence.map((entry) => entry.label)).toContain("Proven: browser check (signed out)");
  });

  it("Not proven: the independent review disagrees", async () => {
    const { row } = await reviewedRow(measured, "disagrees");
    expect(row.result).not.toBe("proven");
    expect(row.evidence.map((entry) => entry.label)).toContain("Browser check (measured): an independent review found the check does not say what the requirement says");
  });

  it("Couldn't check: the review is out (it is asked again on a later pass, never read as an agreement)", async () => {
    const { outcome, row, again, prompts } = await reviewedRow(measured, "outage");
    expect(outcome).toBe("reviewed");
    expect(again).toBe("reviewed");
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(row.result).not.toBe("proven");
    expect(row.evidence.map((entry) => entry.label)).toContain("Browser check (measured): the browser check was not reviewed");
  });

  it("T6: a fresh call to the same model as the build counts (the checking rule picked the build's model)", async () => {
    const { row, prompts } = await reviewedRow(measured, "agrees", { checkingModel: "builder" });
    expect(prompts).toHaveLength(1);
    expect(row.result).toBe("proven");
  });

  it("T6: a single-model install reaches Proven, as tests can (one model planned, built and reviews in a fresh call)", async () => {
    const { row, prompts } = await reviewedRow(measured, "agrees", { singleModel: true });
    expect(prompts).toHaveLength(1);
    expect(row.result).toBe("proven");
  });

  it("T6: the build's or the plan's own call never counts as the review; a fresh call by the same model does", async () => {
    for (const own of [`operation:${BUILD_OP}`, `operation:${PLAN_OP}`]) expect((await reviewedRow(measured, "agrees", { plant: own })).row.result).not.toBe("proven");
    expect((await reviewedRow(measured, "agrees", { plant: "page-check-review:test/builder" })).row.result).toBe("proven");
  });

  it("BVW review F3: an agreement kept for other requirement words, other checks or another policy is no review of these; the review is asked again", async () => {
    const reworded = planDocument({ claims: [{ id: "1", text: "The order status shows SHIPPED on a red badge" }], decisions: [], pageMeasures: CHECKS });
    const otherChecks = planDocument({ claims: PLAN.claims, decisions: [], pageMeasures: [{ ...CHECKS[0]!, route: "/orders" }] });
    for (const plantAt of [{ measuresDigest: pageMeasureReviewDigestOf(reworded)! }, { measuresDigest: pageMeasureReviewDigestOf(otherChecks)! }, { measuresDigest: pageMeasuresDigestOf(CHECKS)! }, { policyId: "page-measure-policy/v9" }]) {
      const { row, prompts, outcome } = await reviewedRow(measured, "disagrees", { plant: "page-check-review:test/reviewer", plantAt });
      expect(outcome).toBe("reviewed");
      expect(prompts).toHaveLength(1);
      expect(row.result).not.toBe("proven");
    }
    expect(pageMeasureReviewDigestOf(reworded)).not.toBe(pageMeasureReviewDigestOf(PLAN));
  });

  it("Couldn't check: a worker without the feature is sent no measure checks, measures nothing, and its pictures run as before", async () => {
    const { captured, askedMeasures } = await workerRun(stored, [BROWSER_EVIDENCE_FEATURE]);
    expect(askedMeasures).toBe(0);
    expect(captured.measureRun).toBeUndefined();
    expect(captured.routes[0]?.status).toBe("shown");
    const run = keptRun(captured, stored);
    expect(run).toBeUndefined();
    const { row, prompts, outcome } = await reviewedRow(run, "agrees");
    expect(outcome).toBe("not_applicable");
    expect(prompts).toHaveLength(0);
    expect(row.result).not.toBe("proven");
  }, 180_000);
});
