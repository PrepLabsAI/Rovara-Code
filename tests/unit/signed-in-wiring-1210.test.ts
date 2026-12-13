// R3-2 wired in (op-integ-wire 1210): a signed-in browser check travels the way rung 2's signed-out page checks do, in one piece and with no real browser: the approved plan's `signedInChecks` -> the dispatch member
// (`browserEvidencePart`) -> the worker's units (`saveBrowserEvidence` + `runSignedInOnHost`, with a fake driver) -> the upload -> the broker's digest binding -> the pack -> the rows read back for exactly this code and these checks
// -> the proof table, the Proof section and the proof record. Each case names what it kills.
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_SIGNED_IN_FEATURE, EvidencePackV2Schema, canonicalPlanJson, SignedInDispatchSchema, addBrowserEvidenceToPack, browserEvidenceCheck, decodeBrowserEvidenceUpload, provenByOfRuleKinds, requirementProofOf, signedInRowsOfPack,
  signedInRequirementProofOf, type AuthFacts, type BrowserEvidenceOutcome, type EvidencePackV2, type PlanDocument, type SignedInAssertionResult, type SignedInCheck, type SignedInUnitRow,
} from "../../packages/contracts/src/index.js";
import { planDocument } from "../support/plan-documents.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { browserEvidencePart, withoutUnsupportedSignedInChecks } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { signedInRowsOfTask, proofContextWithBaseRuns } from "../../packages/broker/src/core/build-step/plan-input.js";
import { signedInChecksDigestOf, signedInChecksDigestOfDispatch, withSignedInDigest } from "../../packages/broker/src/core/proof/page-checks-digest.js";
import { signedInAppOf } from "../../packages/broker/src/core/proof/signed-in-app.js";
import { buildProofTable, signedInInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { proofSection } from "../../packages/broker/src/core/proof/proof-section.js";
import { saveBrowserEvidence } from "../../packages/worker/src/browser-evidence-run.js";
import type { SignedInDriver } from "../../packages/verifier/src/executor/signed-in-check.js";
import type { SandboxRunner } from "../../packages/verifier/src/executor/signed-in-minters.js";
import { runSignedInOnHost } from "../../packages/verifier/src/host/signed-in-host-run.js";
import { runSignedInUnits, signedInUnitRunnerOf } from "../../packages/verifier/src/host/signed-in-units-run.js";

const DIGEST = "c".repeat(64);
const CLAIM_TEXT = 'Admins see an "Export CSV" button on the orders page and members do not.';
const exportButton = { role: "button", name: "Export CSV" } as const;
/** Two checks, one per role: the admin sees the button (and no "Access denied"), the member sees the heading and not the button. Assertion ids the runner uses: pc1.1, pc1.2 (admin), pc2.1, pc2.2 (member). */
const CHECKS: SignedInCheck[] = [
  { id: "sc1", proves: ["1"], role: "admin", route: "/orders", expect: [{ kind: "visible", by: exportButton }, { kind: "hidden", by: { text: "Access denied" } }] },
  { id: "sc2", proves: ["1"], role: "member", route: "/orders", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: exportButton }] },
];
const plan = (signedInChecks: SignedInCheck[] | "none" = CHECKS, extra: Partial<PlanDocument> = {}): PlanDocument => planDocument({
  claims: [{ id: "1", text: CLAIM_TEXT }, { id: "2", text: "A payment is never charged twice." }], ...(signedInChecks === "none" ? {} : { signedInChecks }), ...extra,
});
const auth: AuthFacts = { library: "jsonwebtoken", stack: "express", sessionKind: "jwt", secretEnv: "SESSION_SECRET", env: [], signUp: false, repoLogin: [], confirmed: false };
const profile = { units: [{ path: ".", language: ["typescript"], app: { state: "verified", source: "run", value: { start: "node server.mjs", port: 4317, health: "/health", pages: ["/orders"], services: [], env: [] }, auth } }] } as never;

const recipeValue = { startCommand: "npm run start", port: 4317, routes: [], mask: [] } as never;
const task = { taskId: "t1" } as never;
/** A workflow whose latest plan is APPROVED by a gate decision for exactly its digest, and a reader that serves it (the dispatch reads the checks from the approved plan only). */
const approvedWith = (approved: PlanDocument) => {
  const text = canonicalPlanJson(approved);
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan", version: 1, sha256, producer: "agentx-worker-untrusted", objectKey: "plans/p.json", createdAt: "2026-11-09T10:00:00.000Z", format: "structured" };
  const decision = { requestId: "r", workflowRevision: 1, decision: "APPROVE", actorId: "a".repeat(64), actorRole: "TASK_OWNER", reason: "Approved.", artifactDigest: sha256, at: "2026-11-09T10:00:00.000Z" };
  return { workflow: { artifacts: [artifact], decisions: [decision] } as never, artifacts: { get: async (key: string) => (key === "plans/p.json" ? new TextEncoder().encode(text) : undefined) } };
};
const partOf = (approved: PlanDocument, over: { app?: boolean; mode?: "CHECKS" | "IMPLEMENT" } = {}) => {
  const { workflow, artifacts } = approvedWith(approved);
  const deps = { keepEvidence: (async () => undefined) as never, artifacts: artifacts as never, browserEvidence: { recipe: async () => recipeValue, linesOf: async () => [], signedInApp: async () => (over.app === false ? undefined : signedInAppOf(profile)) } };
  return browserEvidencePart(deps, task, over.mode ?? "CHECKS", workflow);
};

// ---- a fake browser: what each role sees on each side
type Seen = Record<"base" | "candidate", Record<"admin" | "member", Record<string, SignedInAssertionResult>>>;
const sees = (over: Partial<Record<"base" | "candidate", Partial<Record<"admin" | "member", Record<string, SignedInAssertionResult>>>>> = {}): Seen => ({
  base: { admin: { "pc1.1": "fail", "pc1.2": "pass", ...over.base?.admin }, member: { "pc2.1": "pass", "pc2.2": "pass", ...over.base?.member } },
  candidate: { admin: { "pc1.1": "pass", "pc1.2": "pass", ...over.candidate?.admin }, member: { "pc2.1": "pass", "pc2.2": "pass", ...over.candidate?.member } },
});
function fakeDriver(seen: Seen): SignedInDriver<{ side: "base" | "candidate"; role: "admin" | "member" }> {
  return {
    startApp: async () => "ready", stopApp: async () => undefined, egressAttempts: () => 0, blockedBrowserRequests: () => 0,
    signIn: async ({ side, roleProfileId }) => ({ status: "ok", session: { side, role: roleProfileId as "admin" | "member" }, issued: [] }),
    evaluate: async (session, assertion) => seen[session.side][session.role][assertion.id] ?? "not_run",
    closeSession: async () => undefined,
  };
}
const fakeSandbox = (): SandboxRunner => ({
  ensureDir: async () => undefined, writeFile: async () => undefined, removeFile: async () => undefined, removeEmptyDir: async () => undefined, listDir: async () => [], readTextIfExists: async () => undefined,
  run: async () => ({ code: 0, timedOut: false, stdout: "", stderr: "" }),
});
const roots: string[] = [];
afterAll(async () => { await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))); });
const runnerFor = (seen: Seen) => signedInUnitRunnerOf(() => ({
  checkoutDir: roots[0]!, files: {}, startedServices: [], runner: fakeSandbox(), sessionCookieName: "app_session", port: 4317, runId: "run-wire-1", makeDriver: () => fakeDriver(seen),
}));

// ---- the whole way: dispatch -> worker -> upload -> broker -> pack -> proof
const basePack = (): EvidencePackV2 => ({
  schemaVersion: 2, candidate: { digest: DIGEST, repositories: [] }, producer: { edition: "code", isolation: "sandbox" }, level: { reached: "sandbox_only", required: [] }, result: "verified",
  checks: [{ id: "unit", kind: "test", label: "Unit tests", before: "failed", after: "passed", class: "fixed", durationMs: 10 }], notTested: [],
});

/** What the worker uploads for a dispatch, run through the broker's own binding and into a pack. */
async function packFor(input: { dispatchChecks?: SignedInCheck[]; runner: ReturnType<typeof runnerFor> | undefined; planned?: SignedInCheck[] }): Promise<{ pack: EvidencePackV2; payload: Record<string, unknown> }> {
  roots[0] ??= await mkdtemp(join(tmpdir(), "signed-in-wiring-"));
  const dispatch = SignedInDispatchSchema.parse({ schemaVersion: "signed-in-dispatch/v1", checks: input.dispatchChecks ?? CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], ...signedInAppOf(profile) });
  let uploaded: Uint8Array | undefined;
  const accepted = await saveBrowserEvidence({
    recipe: recipeValue, repositories: [], candidateTrees: new Map(), rootPath: "/w", runners: { kind: "sandbox", runProjectCommand: async () => { throw new Error("not called"); } } as never, sandboxName: undefined, originalCode: (() => { throw new Error("not called"); }),
    docker: undefined, executorImage: undefined, signal: AbortSignal.timeout(60_000), budgetMs: 60_000, signedIn: dispatch, signedInRunner: input.runner,
    sink: async (bytes) => { uploaded = bytes; }, progress: async () => undefined,
    collect: async () => ({ isolation: "sandbox", durationMs: 5, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page" }),
  });
  expect(accepted).toBe(true);
  const payload = { browserEvidenceSignedIn: dispatch };
  // The broker's side: the digest of the checks IT sent replaces whatever the worker said.
  const kept = withSignedInDigest(decodeBrowserEvidenceUpload(uploaded!), signedInChecksDigestOfDispatch(payload));
  const outcome: BrowserEvidenceOutcome = { isolation: kept.isolation, durationMs: kept.durationMs, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page", ...(kept.signedIn === undefined ? {} : { signedIn: kept.signedIn, signedInFor: kept.signedInFor! }) };
  return { pack: addBrowserEvidenceToPack(basePack(), outcome), payload };
}

function workflowOf() {
  const candidate = createCandidateManifest([{ repositoryId: "web", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
  const now = "2026-12-10T12:00:00.000Z";
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: candidate.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: randomUUID(), ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), stage: "PULL_REQUEST", state: "READY", candidate,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] },
    verification: { candidateDigest: candidate.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: [{ checkId: "lint", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")],
  });
}
/** The Proof section's text for the plan, with the rows the broker read from the pack for exactly this code and these checks. */
async function sectionFor(pack: EvidencePackV2, approved: PlanDocument = plan()): Promise<string> {
  const deps = { browserEvidence: { signedInRowsOf: async (_task: unknown, digest: string, checksDigest: string | undefined) => signedInRowsOfPack(pack, digest, checksDigest) } } as never;
  const rows = await signedInRowsOfTask(deps, { taskId: "t1" } as never, DIGEST, { structured: approved });
  const workflow = workflowOf();
  const context = await proofContextWithBaseRuns(undefined, workflow, undefined, { structured: approved }, undefined, rows);
  return proofSection(workflow, context)!(0).join("\n");
}
const tableOf = (approved: PlanDocument, rows: readonly SignedInUnitRow[] | undefined) => buildProofTable({ plan: approved, checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...signedInInputOf(approved, rows) });

describe("the dispatch carries the plan's signed-in checks with the verified app", () => {
  it("a verification run of a recipe with no sign-in is sent the approved plan's checks, the requirements' words, the app and its sign-in facts (names only)", async () => {
    const part = await partOf(plan());
    expect(part.payload.browserEvidenceSignedIn).toMatchObject({ schemaVersion: "signed-in-dispatch/v1", checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], app: { port: 4317 }, auth: { secretEnv: "SESSION_SECRET" } });
    expect(SignedInDispatchSchema.safeParse(part.payload.browserEvidenceSignedIn).success).toBe(true);
    // The digest the broker binds the rows to is the digest of the plan's own checks.
    expect(signedInChecksDigestOfDispatch(part.payload)).toBe(signedInChecksDigestOf(CHECKS));
    // No secret value, no account: names and facts only.
    expect(JSON.stringify(part.payload.browserEvidenceSignedIn)).not.toMatch(/password/iu);
  });

  it("sends none in a coding run, for a plan nobody approved, for a plan with no signed-in checks, or when the project has no verified app", async () => {
    expect((await partOf(plan(), { mode: "IMPLEMENT" })).payload).not.toHaveProperty("browserEvidenceSignedIn");
    expect((await partOf(plan("none"))).payload).not.toHaveProperty("browserEvidenceSignedIn");
    expect((await partOf(plan(), { app: false })).payload).not.toHaveProperty("browserEvidenceSignedIn");
    const { workflow, artifacts } = approvedWith(plan());
    const unapproved = { artifacts: (workflow as { artifacts: unknown[] }).artifacts, decisions: [] } as never;
    const deps = { keepEvidence: (async () => undefined) as never, artifacts: artifacts as never, browserEvidence: { recipe: async () => recipeValue, linesOf: async () => [], signedInApp: async () => signedInAppOf(profile) } };
    expect((await browserEvidencePart(deps, task, "CHECKS", unapproved)).payload).not.toHaveProperty("browserEvidenceSignedIn");
  });

  it("an app with no verified start sends nothing, and that reads 'Couldn't check', never Proven", async () => {
    const table = tableOf(plan(), undefined);
    expect(table.rows.find((row) => row.claimId === "1")).toMatchObject({ result: "not_tested", evidence: [{ kind: "signed_in", state: "not_checked" }] });
  });

  it("an older worker is sent the run without the field (its strict parse would refuse it), and the drop is logged", () => {
    const sent = { browserEvidenceSignedIn: { x: 1 }, other: 1 };
    const logged: string[] = [];
    withoutUnsupportedSignedInChecks(sent, ["task.browserEvidence.v1"], (entry) => logged.push(entry.event));
    expect(sent).toEqual({ other: 1 });
    expect(logged).toEqual(["browser_evidence_signed_in_dropped_unsupported_worker"]);
    const kept = { browserEvidenceSignedIn: { x: 1 } };
    withoutUnsupportedSignedInChecks(kept, [BROWSER_EVIDENCE_SIGNED_IN_FEATURE], () => undefined);
    expect(kept.browserEvidenceSignedIn).toBeDefined();
  });

  it("reads the app from the profile only when its start was verified and the scan read its sign-in", () => {
    expect(signedInAppOf(profile)).toMatchObject({ app: { port: 4317 }, auth: { sessionKind: "jwt" } });
    const unverified = { units: [{ path: ".", language: [], app: { state: "missing", source: "run", auth } }] } as never;
    expect(signedInAppOf(unverified)).toBeUndefined();
    expect(signedInAppOf(undefined)).toBeUndefined();
  });
});

describe("from the plan to 'Proven: signed-in browser check'", () => {
  // Kills: the signed-in runner never being called from the worker's run, the rows never reaching the pack, or the proof table never reading them.
  it("end to end: the admin sees the button on the change and not on the base, the member never does, so the requirement is Proven by a signed-in browser check", async () => {
    const { pack, payload } = await packFor({ runner: runnerFor(sees()) });
    expect(EvidencePackV2Schema.safeParse(pack).success).toBe(true);
    expect(browserEvidenceCheck({ isolation: "sandbox", durationMs: 1, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page" }).check.id).toBeTruthy();
    // The rows are verdicts only: no account, no value of the run, no page text.
    const rows = signedInRowsOfPack(pack, DIGEST, signedInChecksDigestOf(CHECKS));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/password|secret|cookie|@/iu);
    expect(signedInChecksDigestOfDispatch(payload)).toBe(signedInChecksDigestOf(CHECKS));
    const text = await sectionFor(pack);
    expect(text).toContain("Proven: signed-in browser check");
    expect(text).toMatch(/\| 1: Admins see an "Export CSV" button[^|]*\| Proven: signed-in browser check; network limited by allow-list, not blocked \| ✅ Proven: signed-in browser check \|/u);
    const table = tableOf(plan(), rows);
    expect(table.rows.find((row) => row.claimId === "1")).toMatchObject({ result: "proven", evidence: [{ kind: "signed_in", label: "Proven: signed-in browser check; network limited by allow-list, not blocked", state: "proven" }], ruleVerdict: { kind: "signed_in", provenBy: ["signed_in"] } });
    // The proof record says the same (never "Proven: test").
    const summary = buildProofSummary({ table, checkResults: [], pictures: [] });
    expect(summary.requirements.find((requirement) => requirement.id === "1")).toMatchObject({ status: "proven", provenBy: "browser-signed-in" });
  });

  // Kills: a positive assertion that already passes on the base code being counted as proof.
  it("when the positive check also passes on the base code, it is checked, not proven", async () => {
    const { pack } = await packFor({ runner: runnerFor(sees({ base: { admin: { "pc1.1": "pass" } } })) });
    const text = await sectionFor(pack);
    expect(text).not.toContain("Proven: signed-in browser check");
    expect(text).toContain("the check also passes without the change");
    const rows = signedInRowsOfPack(pack, DIGEST, signedInChecksDigestOf(CHECKS));
    expect(tableOf(plan(), rows).rows.find((row) => row.claimId === "1")).toMatchObject({ result: "passed", evidence: [{ kind: "signed_in", state: "passed" }] });
  });

  // Kills: a member who can also see the button being proven by the admin's check alone (the contrast).
  it("with no role contrast (the member's check is about something else) it is not proven, even though the admin's check failed before and passes now", async () => {
    const other: SignedInCheck[] = [CHECKS[0]!, { ...CHECKS[1]!, expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: { text: "Forbidden" } }] }];
    const approved = plan(other);
    const { pack } = await packFor({ dispatchChecks: other, runner: runnerFor(sees()) });
    const text = await sectionFor(pack, approved);
    expect(text).not.toContain("Proven: signed-in browser check");
    expect(text).toContain("no role is checked not to see what another role sees");
  });

  // Kills: a failure on the change being hidden by the base side.
  it("a check that fails on the change fails the requirement", async () => {
    const { pack } = await packFor({ runner: runnerFor(sees({ candidate: { admin: { "pc1.1": "fail" } } })) });
    const rows = signedInRowsOfPack(pack, DIGEST, signedInChecksDigestOf(CHECKS));
    expect(tableOf(plan(), rows).rows.find((row) => row.claimId === "1")).toMatchObject({ result: "failed", evidence: [{ kind: "signed_in", state: "failed" }] });
  });

  // Kills: verdicts kept for other checks answering this plan (the ids sc1.. are the same in both).
  it("rows kept for other signed-in checks are ignored: a plan approved again with other checks is not answered by the old verdicts", async () => {
    const { pack } = await packFor({ runner: runnerFor(sees()) });
    const changed = plan([{ ...CHECKS[0]!, expect: [{ kind: "visible", by: { role: "button", name: "Download PDF" } }, { kind: "hidden", by: { text: "Access denied" } }] }, CHECKS[1]!]);
    expect(signedInRowsOfPack(pack, DIGEST, signedInChecksDigestOf(changed.signedInChecks))).toBeUndefined();
    expect(signedInRowsOfPack(pack, "d".repeat(64), signedInChecksDigestOf(CHECKS))).toBeUndefined();
    expect(signedInRowsOfPack(pack, DIGEST, undefined)).toBeUndefined();
    const text = await sectionFor(pack, changed);
    expect(text).not.toContain("Proven: signed-in browser check");
    expect(text).toContain("Couldn't check: the signed-in browser check did not run for this change.");
  });

  // Kills: the worker's own digest or verdict being believed.
  it("the broker replaces the digest the worker wrote and drops rows that do not read as a unit's row", () => {
    const captured = { isolation: "sandbox" as const, durationMs: 1, routes: [], notShown: [], moreNotShown: 0, signedIn: [{ claimId: "1", status: "not_run" as const, reason: "worker_cannot_run" }, { claimId: "2", status: "ran" as const, sides: "proven" }], signedInFor: "f".repeat(64) };
    const digest = signedInChecksDigestOf(CHECKS);
    expect(withSignedInDigest(captured, digest)).toMatchObject({ signedInFor: digest });
    expect(withSignedInDigest(captured, digest).signedIn).toEqual([{ claimId: "1", status: "not_run", reason: "worker_cannot_run" }]);
    expect(withSignedInDigest(captured, undefined).signedIn).toBeUndefined();
    expect(withSignedInDigest(captured, undefined).signedInFor).toBeUndefined();
    expect(withSignedInDigest({ ...captured, signedIn: [captured.signedIn[1]!] }, digest).signedIn).toBeUndefined();
  });
});

describe("a signed-in check that did not run reads 'Couldn't check', never Proven and never missing", () => {
  it("a worker with no runner keeps a row for every requirement, with the fixed reason", async () => {
    const { pack } = await packFor({ runner: undefined });
    const rows = signedInRowsOfPack(pack, DIGEST, signedInChecksDigestOf(CHECKS));
    expect(rows).toEqual([{ claimId: "1", status: "not_run", reason: "worker_cannot_run" }]);
    const text = await sectionFor(pack);
    expect(text).not.toContain("Proven: signed-in browser check");
    expect(text).toContain("Couldn't check: Rovara's signed-in browser check cannot run for this task yet.");
  });

  it("no rows at all (an older worker, or a run that never uploaded) reads 'Couldn't check' too", async () => {
    const text = await sectionFor(basePack());
    expect(text).toContain("Couldn't check: the signed-in browser check did not run for this change.");
    expect(text).not.toContain("Proven: signed-in browser check");
  });

  it("a signed-in scenario planned with no signed-in check to run it reads 'Couldn't check', and a proving scenario beside it does not make the requirement Proven", () => {
    const scenarioPlan = plan("none", { e2e: { scenarios: [{ scenarioId: "s1", sessionPath: "c", role: "admin" }] } as never, scenarioProves: { s1: ["1"] } });
    const verdicts = signedInInputOf(scenarioPlan, undefined).signedIn;
    expect(verdicts).toEqual([{ claimId: "1", result: "could_not_check", reason: "no_check_planned" }]);
    const table = tableOf(scenarioPlan, undefined);
    expect(table.rows.find((row) => row.claimId === "1")).toMatchObject({ evidence: expect.arrayContaining([{ kind: "signed_in", state: "not_checked", label: "Couldn't check: the plan asks for a signed-in scenario but names no signed-in browser check to run." }]) as unknown[] });
    expect(table.rows.find((row) => row.claimId === "1")!.result).not.toBe("proven");
  });

  it("units of the wrong shape, and too many units, are rows with their own reason (never run, never skipped)", async () => {
    const oneRole: SignedInCheck[] = [CHECKS[0]!];
    expect(signedInRequirementProofOf({ checks: oneRole, claims: [{ claimId: "1", text: CLAIM_TEXT }], rows: [] })).toEqual([{ claimId: "1", result: "could_not_check", reason: "check_shape" }]);
    roots[0] ??= await mkdtemp(join(tmpdir(), "signed-in-wiring-"));
    const dispatch = SignedInDispatchSchema.parse({ schemaVersion: "signed-in-dispatch/v1", checks: oneRole, claims: [{ claimId: "1", text: CLAIM_TEXT }], ...signedInAppOf(profile) });
    expect(await runSignedInUnits({ dispatch, run: undefined, signal: AbortSignal.timeout(1000) })).toEqual([{ claimId: "1", status: "not_run", reason: "check_shape" }]);
  });

  it("a runner that throws is 'host_failed', and so is the host's own entry point when something unplanned fails", async () => {
    roots[0] ??= await mkdtemp(join(tmpdir(), "signed-in-wiring-"));
    const dispatch = SignedInDispatchSchema.parse({ schemaVersion: "signed-in-dispatch/v1", checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], ...signedInAppOf(profile) });
    const throwing = async () => { throw new Error("boom"); };
    expect(await runSignedInUnits({ dispatch, run: throwing, signal: AbortSignal.timeout(1000) })).toEqual([{ claimId: "1", status: "not_run", reason: "host_failed" }]);
    const result = await runSignedInOnHost({
      app: { state: "verified", source: "run", value: { start: "x", port: 4317, health: "/", pages: [], services: [], env: [] }, auth } as never, roles: [{ profileId: "admin", roleRef: "admin", tenantRef: "t" }, { profileId: "member", roleRef: "member", tenantRef: "t" }],
      assertions: [], roleChecks: [], claimText: CLAIM_TEXT, checkoutDir: roots[0], files: {}, startedServices: [], port: 4317, runId: "r", signal: AbortSignal.timeout(1000), makeDriver: () => { throw new Error("no driver"); },
    });
    expect(result.proof).toMatchObject({ status: "couldnt_check" });
    expect(["host_failed", "recipe_refused", "no_session_path", "session_path_not_available"]).toContain(result.proof.reason);
  });
});

describe("one mapping from the kinds the rule says proved a requirement to how it was proven", () => {
  // Kills: a requirement only a page check proves being labelled "Proven: test" on the record, the verdict line, the page, Slack, Linear and the check.
  it("maps each kind, and the weakest label wins", () => {
    expect(provenByOfRuleKinds(["page"])).toBe("browser-signed-out");
    expect(provenByOfRuleKinds(["signed_in"])).toBe("browser-signed-in");
    expect(provenByOfRuleKinds(["scenario"], { scenarioSignedIn: false })).toBe("browser-signed-out");
    expect(provenByOfRuleKinds(["scenario"], { scenarioSignedIn: true })).toBe("browser-signed-in");
    expect(provenByOfRuleKinds(["test"])).toBe("test");
    expect(provenByOfRuleKinds(["test"], { simulatedSignIn: true })).toBe("test-simulated-sign-in");
    expect(provenByOfRuleKinds(["signed_in", "test"])).toBe("test");
    expect(provenByOfRuleKinds(["signed_in", "page"])).toBe("browser-signed-out");
    expect(provenByOfRuleKinds(["signed_in", "scenario"], { scenarioSignedIn: false })).toBe("browser-signed-out");
    expect(provenByOfRuleKinds(["page", "test"], { simulatedSignIn: true })).toBe("test-simulated-sign-in");
  });

  it("the rule ranks the signed-in kind with the others: a failure beside a proven signed-in check fails the requirement", () => {
    const proven = [{ claimId: "1", result: "proven" as const, reason: "proven" as const }];
    expect(requirementProofOf({ signedIn: proven })[0]).toMatchObject({ result: "proven", kind: "signed_in", provenBy: ["signed_in"] });
    expect(requirementProofOf({ signedIn: proven, pages: [{ claimId: "1", result: "failed", reason: "candidate_failed" }] })[0]).toMatchObject({ result: "failed", kind: "page" });
    // Owner 2026-12-13: a signed-in check that could not run never lowers a requirement other evidence PROVED; it is a note beside the verdict.
    expect(requirementProofOf({ signedIn: [{ claimId: "1", result: "could_not_check", reason: "no_verdict" }], pages: [{ claimId: "1", result: "proven", reason: "failed_before_passes_now" }] })[0]).toMatchObject({ result: "proven", provenBy: ["page"], couldNotRun: [{ kind: "signed_in" }] });
    // Beside evidence that did not prove it, it still counts.
    expect(requirementProofOf({ signedIn: [{ claimId: "1", result: "could_not_check", reason: "no_verdict" }], pages: [{ claimId: "1", result: "checked_not_proven", reason: "passes_without_change" }] })[0]!.result).not.toBe("proven");
  });
});
