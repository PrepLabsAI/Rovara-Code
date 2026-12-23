// Lane BVW2: measured browser checks AFTER SIGN-IN, end to end. One requirement ("only admins can open the Team settings dialog") goes the whole Code path, with a real Chromium where one is installed (the CI linux-runtime job
// installs one), a signed-in test admin and a signed-in test member:
//   plan (`signedInMeasures`, approved) -> the broker's signed-in dispatch and its per-worker strip -> the signed-in runner's measure units (`runSignedInMeasureUnits` -> `runSignedInCheck`, whose driver runs the real signed-in step
//   program in Chromium for each role on each side, with the change's canary planted from the base's reads) -> the upload and the broker's digest binding (the pack's check) -> the rows read back for exactly this code and these
//   checks -> the independent `sm` review (asked once, kept in its own row) -> the Proof table's row.
// What the owner's rule allows, and nothing else: Proven only when the admin's positive failed before and passes now, the member's `hidden` of the same element on the same route after the same steps holds, and the review agrees;
// "Not proven" when the member can in fact see it; "Couldn't check: needs sign-in" when the member is signed out during the check; nothing is sent to a worker without the feature; a review outage ends as "couldn't check" (gave up),
// with no paid call at the end, and Merge stops waiting.
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_SIGNED_IN_FEATURE, DEFAULT_PAGE_MEASURE_POLICY, E2E_ACCOUNTS_FILE_SEED_PROFILE, SIGNED_IN_MEASURES_FEATURE, SIGNED_IN_MEASURE_WORDS, SignedInRecipeSchema, browserEvidenceCheck, canonicalPlanJson,
  decodeBrowserEvidenceUpload, encodeBrowserEvidenceUpload, mergePendingWordsOf, mergeProofStandingOf, reviewPendingCount, signedInMeasureRowsOfPack,
  type AuthFacts, type BrowserEvidenceCaptured, type BrowserEvidenceRecipe, type PlanDocument, type SignedInDispatch, type SignedInMeasureCheck, type SignedInMeasureUnitRow,
} from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { axeCoreSource } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { runSignedInCheck, type SignedInDriver } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createSignedInRunMaterial, createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import { SignedInStepPlanSchema, parseSignedInStepOutput, runSignedInStep, type SignedInStepOutput } from "../../packages/verifier/src/executor/signed-in-step.js";
import { runSignedInMeasureUnits, type SignedInUnitRunner } from "../../packages/verifier/src/host/signed-in-units-run.js";
import { measureBaseOf, roleMeasuresOf } from "../../packages/worker/src/signed-in-runner.js";
import { browserEvidencePart, withoutUnsupportedSignedInChecks } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { signedInMeasuresDigestOf, signedInMeasuresDigestOfDispatch, withSignedInMeasuresDigest } from "../../packages/broker/src/core/proof/page-checks-digest.js";
import { proofContextWithBaseRuns } from "../../packages/broker/src/core/build-step/plan-input.js";
import { runSignedInMeasureReviews, signedInMeasureOwedOf } from "../../packages/broker/src/core/build-step/page-check-review-run.js";
import { proofWithKeptTestRules, ensureRow, TEST_REVIEW_ATTEMPTS_MAX } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { descriptionInputsOf, publishedDiffKey, reviewOwedTestsOfTask, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { TierReviewNoRetry } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { pictureCoversOf } from "../../packages/broker/src/core/proof/proof-pictures.js";
import { signedInMeasureReviewDigestOf, signedInMeasureReviewsKey } from "../../packages/broker/src/core/proof/kept-page-measure-reviews.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { planDocument } from "../support/plan-documents.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";
import { ORG } from "../support/service-host.js";

chromiumMustBeInstalledOnCi();

const REQUIREMENT = "Only admins can open the Team settings dialog";
const opener = { role: "button", name: "Open settings" } as const;
const dialog = { role: "dialog", name: "Team settings" } as const;
const openIt = [{ do: "click" as const, target: opener }];
/**
 * The plan's unit, written by the role-contrast rule in full (BV6-3): the admin's positive is the dialog after the click; the member's `hidden` is the SAME dialog on the same route after the SAME click; the member's own
 * positive (the page heading) is a check of its own with no steps, so the missing opener cannot fail it.
 */
const CHECKS: SignedInMeasureCheck[] = [
  { id: "sm1", role: "admin", proves: ["1"], route: "/settings", steps: openIt, expect: [{ kind: "visible", by: dialog }, { kind: "hidden", by: { text: "Access denied" } }] },
  { id: "sm2", role: "member", proves: ["1"], route: "/settings", steps: openIt, expect: [{ kind: "hidden", by: dialog }] },
  { id: "sm3", role: "member", proves: ["1"], route: "/settings", expect: [{ kind: "visible", by: { role: "heading", name: "Settings" } }] },
];
const PLAN: PlanDocument = planDocument({ claims: [{ id: "1", text: REQUIREMENT }], decisions: [], signedInMeasures: CHECKS });
const recipe: BrowserEvidenceRecipe = { startCommand: "npm run start", port: 4321, routes: [{ path: "/", files: ["**"] }], mask: [] };
const auth: AuthFacts = { library: "express-session", stack: "express", sessionKind: "db", env: [], signUp: false, repoLogin: [], confirmed: false };
const APP = { app: { start: "node server.mjs", port: 4321, health: "/login", pages: ["/settings"], services: [], env: [] }, auth };
const CODE = createCandidateManifest([{ repositoryId: "fx-web", commitSha: "e".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const now = "2026-12-19T10:00:00.000Z";

/** A workflow whose latest plan is APPROVED by a gate decision for exactly its digest, and the reader that serves it. */
function approved(plan: PlanDocument) {
  const text = canonicalPlanJson(plan);
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan", version: 1, sha256, producer: "agentx-worker-untrusted", objectKey: "plans/p.json", createdAt: now, format: "structured" };
  const decision = { requestId: "44444444-4444-4444-8444-444444444444", workflowRevision: 1, decision: "APPROVE", actorId: "a".repeat(64), actorRole: "TASK_OWNER", reason: "Approved.", artifactDigest: sha256, at: now };
  return { workflow: { artifacts: [artifact], decisions: [decision] }, artifacts: { get: async (key: string) => (key === "plans/p.json" ? new TextEncoder().encode(text) : undefined) } };
}
const SUITE = { id: "proposed-1", label: "The project's tests pass", command: { cwd: "fx-web", executable: "npm", args: ["test"], timeoutSeconds: 120 } };
function workflowOf(taskId: string): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), ...approved(PLAN).workflow,
    stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: CODE, checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
    pullRequests: [{ repositoryId: "fx-web", number: 49, url: "https://github.com/acme/fx-web/pull/49", headSha: "e".repeat(40), candidateDigest: CODE.digest, required: true, state: "OPEN" }],
  });
}

// ---- the app: a sign-in form, a signed-in marker ("Sign out" on /), and a settings page behind sign-in

/** What the change's code does: `candidate` gives the admin the opener; `member_sees` gives it to the member too (the bug); `member_signs_out` ends the member's session as the page loads (the page stays). */
type Change = "candidate" | "member_sees" | "member_signs_out";
type Accounts = ReadonlyArray<{ profileId: string; email: string; password: string }>;
const html = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Team</title></head><body><main>${body}</main></body></html>`;

function settingsPage(code: "base" | Change, role: string): string {
  const hasOpener = code !== "base" && (role === "admin" || code === "member_sees");
  const leave = code === "member_signs_out" && role === "member" ? `fetch("/logout");` : "";
  const button = hasOpener ? `<button id="o">Open settings</button>` : "";
  return html(`<h1>Settings</h1>${button}<div role="dialog" aria-label="Team settings" id="d" hidden><button>Save</button></div>
    <script>${leave}const o=document.getElementById("o");if(o)o.onclick=()=>{document.getElementById("d").hidden=false};</script>`);
}

async function startApp(code: "base" | Change, accounts: Accounts): Promise<Server> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://app.invalid");
    const role = /(?:^|;\s*)sid=(admin|member)(?:;|$)/u.exec(request.headers.cookie ?? "")?.[1];
    const send = (status: number, body: string, headers: Record<string, string> = {}) => { response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); response.end(body); };
    if (url.pathname === "/login" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
      request.on("end", () => {
        const form = new URLSearchParams(body);
        const account = accounts.find((entry) => entry.email === form.get("email") && entry.password === form.get("password"));
        if (account === undefined) send(200, html("<p>Wrong password</p>"));
        else send(303, "", { location: "/", "set-cookie": `sid=${account.profileId}; Path=/; HttpOnly; SameSite=Lax` });
      });
      return;
    }
    if (url.pathname === "/logout") { send(200, "", { "set-cookie": "sid=; Path=/; Max-Age=0" }); return; }
    if (url.pathname === "/login") { send(200, html(`<form method="post" action="/login"><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>`)); return; }
    if (role === undefined) { send(302, "", { location: "/login" }); return; }
    if (url.pathname === "/") { send(200, html(`<a href="/logout">Sign out</a>`)); return; }
    if (url.pathname === "/settings") { send(200, settingsPage(code, role)); return; }
    send(404, html("<p>Not found</p>"));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return server;
}

let browser: Browser | undefined;
let axeSource: string | undefined;
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); axeSource = await axeCoreSource(); });
afterAll(async () => { await browser?.close(); });

const signedInRecipe = SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "a",
  form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" },
  roles: [{ profileId: "admin", roleRef: "admin", tenantRef: "rovara" }, { profileId: "member", roleRef: "member", tenantRef: "rovara" }], network: "internal", egress: "none",
});

/**
 * The signed-in runner of this test: the host's own `runSignedInCheck` (the guards, the register, the leak scan), with a driver whose sign-in is one run of the REAL signed-in step program per role per side in Chromium (the
 * worker's own step plan members: `roleMeasuresOf`, and on the change's side the base side's first reads, `measureBaseOf`), read back strictly by `parseSignedInStepOutput`. The app is started for each side, base then change.
 */
function chromiumRunner(change: Change, counter: { units: number }): SignedInUnitRunner {
  return async ({ unit, signal }) => {
    counter.units += 1;
    const material = createSignedInRunMaterial(signedInRecipe);
    const accounts = material.accounts.map((account) => ({ profileId: account.profileId, email: account.email, password: account.password }));
    const outputs = new Map<string, Map<string, SignedInStepOutput>>();
    let server: Server | undefined;
    const driver: SignedInDriver<SignedInStepOutput> = {
      async startApp(side) { server = await startApp(side === "base" ? "base" : change, accounts); return "ready"; },
      async stopApp() { await new Promise((done) => server?.close(done)); server = undefined; },
      egressAttempts: () => 0,
      blockedBrowserRequests: () => 0,
      async signIn({ side, recipe: shape, roleProfileId }) {
        const measures = roleMeasuresOf(unit, roleProfileId);
        const plan = SignedInStepPlanSchema.parse({
          schemaVersion: "signed-in-step/v1", side, port: (server!.address() as AddressInfo).port, readyPath: "/login", path: "a", recipe: shape, roleProfileId, assertions: [], runMs: 90_000,
          measures, ...measureBaseOf(side, outputs.get("base")?.get(roleProfileId), measures),
        });
        const account = accounts.find((entry) => entry.profileId === roleProfileId)!;
        const lines = await runSignedInStep(plan, { account: { email: account.email, password: account.password } }, { browser: browser!, waitReady: async () => "ready", axeSource: async () => axeSource });
        const output = parseSignedInStepOutput(Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8"), [], measures.map((measure) => measure.id));
        if (output === undefined) return { status: "failed" };
        outputs.set(side, (outputs.get(side) ?? new Map<string, SignedInStepOutput>()).set(roleProfileId, output));
        return output.signIn === "ok" ? { status: "ok", session: output, issued: output.issued } : { status: "failed", issued: output.issued };
      },
      evaluate: async () => "not_run",
      measureRole: async (session) => ({ policyId: session.measurePolicyId, reads: session.measures }),
      closeSession: async () => undefined,
    };
    return runSignedInCheck({ recipe: signedInRecipe, assertions: unit.assertions, roleChecks: unit.roleChecks, ...(unit.measures === undefined ? {} : { measures: unit.measures }), claimText: unit.claimText, appEnv: {}, secrets: createSignedInSecrets(material), driver, signal });
  };
}

/** The broker's dispatch of a verification run: the approved plan's signed-in measure checks ride in the signed-in dispatch; the stored payload is what the broker sent before the delivery's per-worker strip. */
async function dispatched(plan: PlanDocument = PLAN): Promise<Record<string, unknown>> {
  const { workflow, artifacts } = approved(plan);
  const part = await browserEvidencePart({ keepEvidence: (async () => undefined), artifacts, browserEvidence: { recipe: async () => recipe, linesOf: async () => [], signedInApp: async () => APP } }, { taskId: "t1" } as never, "CHECKS", workflow as never);
  return { workflowMode: "CHECKS", ...part.payload };
}

/** The delivery to a worker with these features, then the worker's runner over what it was sent, and the upload it hands the broker, decoded. */
async function workerRun(stored: Record<string, unknown>, features: readonly string[], change: Change): Promise<{ captured: BrowserEvidenceCaptured; units: number }> {
  const delivered: Record<string, unknown> = structuredClone(stored);
  withoutUnsupportedSignedInChecks(delivered, features, () => undefined);
  const counter = { units: 0 };
  const dispatch = delivered["browserEvidenceSignedIn"] as SignedInDispatch | undefined;
  const rows = dispatch === undefined ? [] : await runSignedInMeasureUnits({ dispatch, run: chromiumRunner(change, counter), signal: new AbortController().signal });
  const captured: BrowserEvidenceCaptured = { isolation: "sandbox", durationMs: 1, routes: [], notShown: [], moreNotShown: 0, ...(rows.length === 0 ? {} : { signedInMeasures: rows }) };
  return { captured: decodeBrowserEvidenceUpload(encodeBrowserEvidenceUpload(captured)), units: counter.units };
}

/** The broker's keep of the upload (the digest of the checks ITS dispatch carried) into the pack's check, and the rows read back for exactly this code and the plan's checks. */
function keptRows(captured: BrowserEvidenceCaptured, stored: Record<string, unknown>): SignedInMeasureUnitRow[] | undefined {
  const bound = withSignedInMeasuresDigest(captured, signedInMeasuresDigestOfDispatch(stored));
  const { check } = browserEvidenceCheck({ isolation: "sandbox", durationMs: 1, routes: [], notShown: [], moreNotShown: 0, ...(bound.signedInMeasures === undefined ? {} : { signedInMeasures: bound.signedInMeasures, signedInMeasuresFor: bound.signedInMeasuresFor! }) });
  return signedInMeasureRowsOfPack({ candidate: { digest: CODE.digest }, producer: { isolation: "sandbox" }, checks: [check], notTested: [] } as never, CODE.digest, signedInMeasuresDigestOf(CHECKS));
}

type Reply = "agrees" | "disagrees" | "outage";
/** The `sm` review and the proof row: asked once through the real runner (a checking model that did not plan or build), read back through `proofWithKeptTestRules`. */
async function reviewedRow(rows: SignedInMeasureUnitRow[] | undefined, reply: Reply, pictures?: ProofContext["pictures"]) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const taskId = randomUUID();
  const task = { taskId, companyId: ORG, workspaceId: "ws-bvw2", project: "fx-web", startingRevision: 1, title: "Admin-only settings", workflow: workflowOf(taskId) };
  await store.put({ item: { ...workspaceKey(ORG, task.workspaceId), entityType: "WORKSPACE", companyId: ORG } });
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined,
    stepModels: { choose: async () => ({ ok: true, step: { model: { provider: "test", modelId: "reviewer" }, thinkingLevel: null, sameModelAsChecked: false } }) },
    tierReviewCall: async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt);
      if (reply === "outage") throw new Error("the model host is down");
      return JSON.stringify({ answers: [{ id: "1", agrees: reply === "agrees", reason: reply === "agrees" ? "the admin opens the dialog and the member, after the same click, has none" : "rule 7: the contrast is not the same view" }] });
    },
    tierReviewMeter: async () => true,
  } as never;
  const { artifacts, workflow } = approved(PLAN);
  const proof = await proofContextWithBaseRuns(artifacts, workflow as never, undefined, { structured: PLAN }, undefined, undefined, undefined, undefined, pictures, undefined, undefined, rows) as ProofContext;
  const outcome = await runSignedInMeasureReviews(deps, task as never, { workflow: task.workflow, proof });
  const read = await proofWithKeptTestRules(deps, task as never, task.workflow, proof);
  const table = proofParts(task.workflow, read)!.table;
  const row = table.rows.find((entry) => entry.claimId === "1")!;
  const summary = buildProofSummary({ table, checkResults: [] });
  return { outcome, row, prompts, summary, read, again: await runSignedInMeasureReviews(deps, task as never, { workflow: task.workflow, proof }) };
}

const unitOf = (rows: SignedInMeasureUnitRow[] | undefined) => rows?.find((row) => row.claimId === "1");

describe.skipIf(skipWithoutChromium)("BVW2: a signed-in measured browser check, end to end in a real Chromium as a test admin and a test member", () => {
  it("'only admins see it' is Proven: the admin's dialog failed before and opens now, the member after the same click has none, and an independent review agrees", async () => {
    const stored = await dispatched();
    const { captured, units } = await workerRun(stored, [BROWSER_EVIDENCE_SIGNED_IN_FEATURE, SIGNED_IN_MEASURES_FEATURE], "candidate");
    expect(units).toBe(1);
    const rows = keptRows(captured, stored);
    const row = unitOf(rows);
    expect(row?.status).toBe("ran");
    // The sides are typed values per role (never page text): the admin's dialog was absent before (its opener was not there) and visible now; the member's stays hidden after the same click.
    expect(JSON.stringify(rows)).not.toContain("Wrong password");
    const reviewed = await reviewedRow(rows, "agrees");
    expect(reviewed.outcome).toBe("reviewed");
    expect(reviewed.again).toBe("already");
    expect(reviewed.prompts).toHaveLength(1);
    // The reviewer saw each check and each read with its role, and the role-contrast rule.
    expect(reviewed.prompts[0]).toContain('"role":"member"');
    expect(reviewed.row.result).toBe("proven");
    expect(reviewed.row.ruleVerdict).toMatchObject({ result: "proven", kind: "signed_in" });
    expect(reviewed.summary.requirements.find((requirement) => requirement.id === "1")?.status).toBe("proven");
  }, 240_000);

  it("owner 2026-12-20 (BVW2-4): with the run's signed-out pictures of its page, a signed-in measured row is owed no picture read, held by none, shown beside none, and reads Proven on its measures and an agreeing review", async () => {
    const stored = await dispatched();
    const rows = keptRows((await workerRun(stored, [BROWSER_EVIDENCE_SIGNED_IN_FEATURE, SIGNED_IN_MEASURES_FEATURE], "candidate")).captured, stored);
    const pictures = [{ page: "/settings", before: "evidence:aa", after: "evidence:bb", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 } }];
    const reviewed = await reviewedRow(rows, "agrees", pictures);
    expect(reviewed.read?.visionOwed ?? []).not.toContain("1");
    expect(reviewed.row.ruleVerdict).toMatchObject({ result: "proven", kind: "signed_in", reason: "proven" });
    expect(reviewed.row.result).toBe("proven");
    expect(pictureCoversOf(PLAN, pictures)?.get("1")).toBeUndefined();
    expect(reviewPendingCount(reviewed.summary)).toBe(0);
    expect(reviewed.summary.requirements.find((requirement) => requirement.id === "1")?.status).toBe("proven");
  }, 240_000);

  it("a member who can in fact open the dialog gives Not proven (the member's `hidden` fails on the change), never Proven", async () => {
    const stored = await dispatched();
    const { captured } = await workerRun(stored, [BROWSER_EVIDENCE_SIGNED_IN_FEATURE, SIGNED_IN_MEASURES_FEATURE], "member_sees");
    const reviewed = await reviewedRow(keptRows(captured, stored), "agrees");
    // Decided before any review: nothing is asked or paid for.
    expect(reviewed.outcome).toBe("not_applicable");
    expect(reviewed.prompts).toEqual([]);
    expect(reviewed.row.ruleVerdict).toMatchObject({ reason: "candidate_fails", kind: "signed_in" });
    expect(reviewed.row.result).not.toBe("proven");
    expect(reviewed.summary.requirements.find((requirement) => requirement.id === "1")?.status).toBe("not_proven");
  }, 240_000);

  it("a member who is signed out during the check reads 'Couldn't check: needs sign-in', never a pass of the member's `hidden`", async () => {
    const stored = await dispatched();
    const { captured } = await workerRun(stored, [BROWSER_EVIDENCE_SIGNED_IN_FEATURE, SIGNED_IN_MEASURES_FEATURE], "member_signs_out");
    const reviewed = await reviewedRow(keptRows(captured, stored), "agrees");
    expect(reviewed.prompts).toEqual([]);
    expect(reviewed.row.ruleVerdict).toMatchObject({ reason: "needs_sign_in", kind: "signed_in", result: "could_not_check" });
    expect(SIGNED_IN_MEASURE_WORDS.needs_sign_in).toMatch(/^Couldn't check: needs sign-in/u);
    expect(JSON.stringify(reviewed.row.evidence)).toContain("needs sign-in");
    expect(reviewed.summary.requirements.find((requirement) => requirement.id === "1")?.status).not.toBe("proven");
  }, 240_000);

  it("a worker without the feature is sent nothing signed-in for these checks: no unit runs, and the requirement reads Couldn't check", async () => {
    const stored = await dispatched();
    expect((stored["browserEvidenceSignedIn"] as SignedInDispatch).measures).toEqual(CHECKS);
    const log: Array<{ event: string }> = [];
    const delivered = structuredClone(stored);
    withoutUnsupportedSignedInChecks(delivered, [BROWSER_EVIDENCE_SIGNED_IN_FEATURE], (entry) => log.push(entry));
    // A plan with signed-in measure checks only: with them stripped, nothing signed-in is left to send.
    expect(delivered).not.toHaveProperty("browserEvidenceSignedIn");
    expect(log).toEqual([{ event: "browser_evidence_signed_in_measures_dropped_unsupported_worker" }]);
    const { captured, units } = await workerRun(stored, [BROWSER_EVIDENCE_SIGNED_IN_FEATURE], "candidate");
    expect(units).toBe(0);
    expect(captured.signedInMeasures).toBeUndefined();
    const reviewed = await reviewedRow(keptRows(captured, stored), "agrees");
    expect(reviewed.prompts).toEqual([]);
    expect(reviewed.row.ruleVerdict).toMatchObject({ result: "could_not_check", kind: "signed_in" });
  }, 120_000);

  it("a review that disagrees makes it Not proven; an outage keeps it Couldn't check (not reviewed), never Proven", async () => {
    const stored = await dispatched();
    const rows = keptRows((await workerRun(stored, [BROWSER_EVIDENCE_SIGNED_IN_FEATURE, SIGNED_IN_MEASURES_FEATURE], "candidate")).captured, stored);
    const disagrees = await reviewedRow(rows, "disagrees");
    expect(disagrees.row.ruleVerdict).toMatchObject({ reason: "review_disagrees" });
    expect(disagrees.row.result).not.toBe("proven");
    const outage = await reviewedRow(rows, "outage");
    expect(outage.row.ruleVerdict).toMatchObject({ reason: "review_not_asked", result: "could_not_check" });
    // Merge waits on the browser checks (not on the tests) while the review is owed.
    expect(mergeProofStandingOf(outage.summary)).toMatchObject({ reviewPending: 1, measurePending: 1 });
    expect(mergePendingWordsOf(mergeProofStandingOf(outage.summary))).toBe("Rovara is still checking the browser checks; try again in a few minutes.");
  }, 240_000);
});

// ---- the owed review ends: the merge job's due list and the reviews pass over the proof every surface reads, on a fixed measured row (runs on every machine)

/** A "ran" row as the runner keeps it for the Proven case: the admin's dialog absent before (no opener) and visible now, the member's hidden after the same click and its heading visible on both sides. */
function provenRow(): SignedInMeasureUnitRow {
  const viewport = { width: 1280, height: 720 };
  const absent = { result: "fail" as const, reads: [{ type: "absent" as const, what: "step_target" as const }, { type: "absent" as const, what: "step_target" as const }] };
  const shown = { result: "pass" as const, reads: [{ type: "flag" as const, value: true }, { type: "flag" as const, value: true }] };
  const hidden = { result: "pass" as const, reads: [{ type: "absent" as const, what: "element" as const }, { type: "absent" as const, what: "element" as const }] };
  const side = (admin: typeof absent | typeof shown) => ({
    app: "ready" as const, policyId: DEFAULT_PAGE_MEASURE_POLICY.id, egressAttempts: 0,
    roles: { admin: { signIn: "ok" as const, measures: { "sm1.1": { viewport, side: admin }, "sm1.2": { viewport, side: hidden } } }, member: { signIn: "ok" as const, measures: { "sm2.1": { viewport, side: hidden }, "sm3.1": { viewport, side: shown } } } },
  });
  return { claimId: "1", status: "ran", sessionPath: "a", signIn: { by: "app" }, sides: { base: side(absent), candidate: side(shown) } } as never;
}

type MeasureReply = "agrees" | "no_retry_outage";
async function world(reply: MeasureReply) {
  const store = new MemoryDocumentStore();
  const taskId = randomUUID();
  const calls = { measure: 0 };
  let clock = Date.parse(now);
  const registry = createAdapterRegistry();
  const FILES = [{ path: "src/settings.html", status: "modified", patch: "@@ -1 +1 @@\n+<button>Open settings</button>", additions: 1, deletions: 0 }];
  registry.register("code-host", "fake", {
    kind: "fake",
    getChangeRequest: async () => ({ state: "open", headRevision: "e".repeat(40), body: "", sourceBranch: "rovara/x", targetBranch: "main", ref: { url: "https://github.com/acme/fx-web/pull/49" } }),
    changedFiles: async () => ({ files: FILES }),
    updateChangeRequest: async () => undefined,
  } as never);
  const definition = { repositories: [{ name: "fx-web", url: "https://github.com/acme/fx-web", host: { kind: "fake" } }] };
  const deps = {
    store, companyId: ORG, now: () => new Date(clock), log: () => undefined,
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    codeHosts: registry, projects: { revision: async () => ({ definition }) }, artifacts: approved(PLAN).artifacts,
    browserEvidence: { linesOf: async () => [], signedInMeasureRowsOf: async () => [provenRow()] },
    tierReviewCall: async () => {
      calls.measure += 1;
      if (reply === "no_retry_outage") throw new TierReviewNoRetry();
      return JSON.stringify({ answers: [{ id: "1", agrees: true, reason: "the admin opens the dialog; the member cannot" }] });
    },
    tierReviewMeter: async () => true,
  } as never;
  const task = { taskId, companyId: ORG, workspaceId: "ws-bvw2-owed", project: "fx-web", startingRevision: 1, title: "Admin-only settings", workflow: workflowOf(taskId) };
  await store.put({ item: { ...workspaceKey(ORG, task.workspaceId), entityType: "WORKSPACE", companyId: ORG } });
  const workspace = (await workspaceKeys(deps, task.workspaceId)).workspaceKey;
  await store.put({ item: { ...verifiedFilesKey(workspace, CODE.digest), entityType: "VERIFIED_FILES", candidateDigest: CODE.digest, complete: true, verifiedAt: now, files: [{ repository: "fx-web", path: "src/settings.html", added: 1, removed: 0 }], testReviewsByPass: true } });
  await store.put({ item: { ...publishedDiffKey(workspace, CODE.digest, "fx-web"), entityType: "PUBLISHED_DIFF", candidateDigest: CODE.digest, repositoryId: "fx-web", number: 49, headSha: "e".repeat(40), complete: true, files: FILES, facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } });
  const surfaces = async () => {
    const proof = (await descriptionInputsOf(deps, task as never, task.workflow, CODE.digest)).proof;
    const table = proofParts(task.workflow, proof)!.table;
    const summary = buildProofSummary({ table, checkResults: [] });
    return { held: reviewPendingCount(summary), owed: signedInMeasureOwedOf(proof), reason: table.rows.find((row) => row.claimId === "1")?.ruleVerdict?.reason, standing: mergeProofStandingOf(summary) };
  };
  const mergeJob = async (): Promise<number> => {
    let due = 0;
    await verifyPublishedChanges(deps, task as never, undefined, { reviewsOwed: async () => { due += 1; } });
    return due;
  };
  return { deps, store, workspace, calls, surfaces, mergeJob, pass: () => reviewOwedTestsOfTask(deps, task as never, {}), advance: (ms: number) => { clock += ms; } };
}

/** A kept `sm` review row an earlier pass wrote: "not asked" after this many attempts (each an outage). */
async function signedInRow(w: Awaited<ReturnType<typeof world>>, attempts: number): Promise<void> {
  await w.store.put({ item: { ...signedInMeasureReviewsKey(w.workspace, CODE.digest), entityType: "SIGNED_IN_MEASURE_REVIEWS", candidateDigest: CODE.digest, measuresDigest: signedInMeasureReviewDigestOf(PLAN)!, policyId: DEFAULT_PAGE_MEASURE_POLICY.id, attempts, verdicts: [{ status: "not_asked", claimId: "1" }], owedSince: now, reviewedAt: now } });
}

describe("BVW2: an owed signed-in measure review always ends, through the shared owed-review mechanism", () => {
  it("a review outage holds Merge on the browser checks, keeps the task due, and ends as 'gave up' with no paid call at the end", async () => {
    const w = await world("no_retry_outage");
    await ensureRow(w.deps, w.workspace, CODE.digest, []);
    const start = await w.surfaces();
    expect(start.reason).toBe("review_not_asked");
    expect(start.standing).toMatchObject({ reviewPending: 1, measurePending: 1 });
    let passes = 0;
    while ((await w.surfaces()).held > 0) {
      expect(await w.mergeJob(), "a held row puts the task on the due list").toBe(1);
      expect(await w.pass()).not.toBe("settled");
      passes += 1;
      expect(passes).toBeLessThanOrEqual(TEST_REVIEW_ATTEMPTS_MAX + 1);
    }
    const end = await w.surfaces();
    expect(end.reason).toBe("review_gave_up");
    expect(end.owed).toEqual([]);
    // The reviewer was paid at most its attempts; the end made no call.
    expect(w.calls.measure).toBe(TEST_REVIEW_ATTEMPTS_MAX);
    expect(await w.mergeJob(), "nothing held, nothing due").toBe(0);
  }, 60_000);

  it("the invariant over (tests none / settled) x (sm row none / 1 / all attempts) x (reviewer down / agrees): a held row is always due, and every hold ends within the attempts", async () => {
    for (const reply of ["no_retry_outage", "agrees"] as const) for (const tests of ["none", "settled"] as const) for (const attempts of [0, 1, TEST_REVIEW_ATTEMPTS_MAX]) {
      const label = `reviewer ${reply} / tests ${tests} / sm attempts ${String(attempts)}`;
      const w = await world(reply);
      if (tests === "settled") await ensureRow(w.deps, w.workspace, CODE.digest, []);
      if (attempts > 0) await signedInRow(w, attempts);
      let passes = 0;
      while ((await w.surfaces()).held > 0) {
        expect(await w.mergeJob(), `${label}: due`).toBe(1);
        expect(await w.pass(), label).not.toBe("settled");
        passes += 1;
        expect(passes, label).toBeLessThanOrEqual(TEST_REVIEW_ATTEMPTS_MAX + 1);
      }
      const end = await w.surfaces();
      expect(end.reason, label).toBe(reply === "agrees" && attempts < TEST_REVIEW_ATTEMPTS_MAX ? "proven" : "review_gave_up");
      expect(w.calls.measure, label).toBeLessThanOrEqual(reply === "agrees" ? Math.min(1, TEST_REVIEW_ATTEMPTS_MAX - attempts) : TEST_REVIEW_ATTEMPTS_MAX - attempts);
      if (tests !== "none") expect(await w.mergeJob(), `${label}: nothing held, nothing due`).toBe(0);
    }
  }, 120_000);
});
