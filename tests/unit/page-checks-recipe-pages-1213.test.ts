// Trial 4 cell W6: the browser run was never requested for a plan that HAD a page check, because the recipe took its pages from the claims' text only. The recipe's pages now come from the plan's page checks first, then the claims'
// text, then (for a plan that needs a page) the pages Get ready proved; and a plan that needs a page with nothing to open says "Couldn't check: Rovara had no page to open for this check" instead of nothing.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_RECIPE_ROUTES_MAX, PAGE_CHECK_PROOF_WORDS, browserEvidenceCheck, browserEvidenceLines, browserEvidenceNotRunLine, browserEvidenceOutcomeOfPack, canonicalPlanJson, pageCheckProofOf,
  type BrowserEvidenceOutcome, type OrgId, type PageCheck, type PlanDocument,
} from "@agentx/contracts";
import { testRequirementProofOf, type ChangedTestSource, type TestRequirementClaim, type TestRequirementInput } from "../../packages/contracts/src/test-requirement-proof.js";
import { boundedReader, scanRepository } from "@agentx/environment";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { recordRunInProfile, type ProfileRow } from "../../packages/broker/src/core/environment/profile-run.js";
import { readProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import type { ScanRepositoryHandle } from "../../packages/broker/src/core/environment/scan.js";
import { appPagesOf, pageCheckRoutesOf, planNeedsAPage, recipePagesOf } from "../../packages/broker/src/core/proof/browser-evidence-derived.js";
import { judgedOnlyFromPictures, pageCheckInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { hostedBrowserEvidence } from "../../packages/broker/src/core-host/hosted-browser-evidence.js";
import { browserEvidencePart, browserNotRunOf } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { planDocument } from "../support/plan-documents.js";

const org = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const FILES: Record<string, string> = { "package.json": JSON.stringify({ scripts: { dev: "next dev", test: "vitest run" }, dependencies: { next: "15" } }), "package-lock.json": "{}" };
const handle = (files: Record<string, string>): ScanRepositoryHandle => ({
  name: "svc", defaultBranch: "main", repository: { url: "https://example.test/svc.git" }, scope: { orgId: org },
  host: { baseBranchHead: async () => "a".repeat(40), fileAtRevision: async (_repo: unknown, path: string) => files[path], repositoryTree: async () => ({ entries: Object.keys(files).map((path) => ({ path, kind: "file" as const })), complete: true }) },
});
const rowOf = (over: Partial<ProfileRow> = {}): ProfileRow => ({ repo: "svc", commit: "a".repeat(40), outcome: "ok", verified: true, asks: [], checks: [{ id: "unit", text: "npm run test", kind: "test", result: { status: "passed", seconds: 90 } }], ...over });
const APP = { start: "npm run dev", port: 3000, health: "/", status: 200 };
async function world(options: { profile?: boolean; verified?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  if (options.profile !== false) {
    const scan = await scanRepository(boundedReader(Object.keys(FILES), (path) => Promise.resolve(FILES[path])).reader, { repo: "svc", commit: "a".repeat(40) });
    await recordRunInProfile({ store, now: () => Date.parse("2026-12-13T12:00:00Z"), secretsStored: async () => new Set<string>() }, { orgId: org, project: "p1", taskId: "t1", handle: handle(FILES), row: rowOf(options.verified === false ? {} : { app: APP }), scan, repositoryCount: 1 });
  }
  const seam = hostedBrowserEvidence({ blobs: createDocumentObjectStorage(store, { companyId: org }), store, companyId: org, env: {}, now: () => 0, log: () => undefined, webAppOrigin: () => undefined });
  return { store, seam };
}
const taskOf = () => ({ companyId: org, project: "p1", taskId: "t1" }) as never;

const pc1: PageCheck = { id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "text", by: { text: "SHIPPED" }, equals: "SHIPPED" }, { kind: "visible", by: { text: "CANCELLED" } }] };
/** The W6 plan: claims say "badge", "375px", `public/app.js` and never a bare /path; one page check on `/`. */
const w6Plan = (over: Partial<PlanDocument> = {}): PlanDocument => planDocument({
  claims: [{ id: "1", text: "Each order shows a SHIPPED or CANCELLED badge" }, { id: "2", text: "The page fits at 375px wide" }, { id: "3", text: "The badge styles live in public/styles.css and public/app.js" }],
  pageChecks: [pc1], decisions: [], ...over,
});
const claimsOnly = (...texts: string[]): PlanDocument => planDocument({ claims: texts.map((text, index) => ({ id: String(index + 1), text })), decisions: [] });

describe("the recipe's pages come from the plan's page checks, then the claims, then the proven pages", () => {
  it("W6: a page check on / and a proven page / give a recipe with / when the claims name no path", async () => {
    const { seam, store } = await world();
    expect(appPagesOf(await readProjectProfile(store, org, "p1"))).toEqual(["/"]);
    const recipe = await seam.recipe(taskOf(), { plan: w6Plan() });
    expect(recipe).toMatchObject({ startCommand: "npm run dev", port: 3000, routes: [{ path: "/", files: ["**"] }] });
    expect(await seam.couldntCheck!(taskOf(), { plan: w6Plan() })).toBeUndefined();
  });

  it("W6 end to end: the CHECKS dispatch carries the browser run and the plan's page checks", async () => {
    const { seam } = await world();
    const plan = w6Plan();
    const text = canonicalPlanJson(plan);
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan", version: 1, sha256, producer: "agentx-worker-untrusted", objectKey: "plans/p.json", createdAt: "2026-12-13T10:00:00.000Z", format: "structured" };
    const decision = { requestId: "r", workflowRevision: 1, decision: "APPROVE", actorId: "a".repeat(64), actorRole: "TASK_OWNER", reason: "Approved.", artifactDigest: sha256, at: "2026-12-13T10:00:00.000Z" };
    const workflow = { artifacts: [artifact], decisions: [decision] } as never;
    const deps = { keepEvidence: async () => undefined, artifacts: { get: async (key: string) => (key === "plans/p.json" ? new TextEncoder().encode(text) : undefined) } as never, browserEvidence: seam };
    const part = await browserEvidencePart(deps, taskOf(), "CHECKS", workflow);
    expect(part.payload["browserEvidence"]).toMatchObject({ routes: [{ path: "/" }] });
    expect(part.payload["browserEvidencePageChecks"]).toEqual([pc1]);
    // A recipe was sent, so nothing is said as "couldn't check".
    expect(await browserNotRunOf(deps, taskOf(), workflow, { dispatch: { payload: part.payload } })).toBeUndefined();
  });

  it("the page checks' routes come first, then the claims' paths, once each, within the recipe's cap and never an API path", () => {
    const plan = claimsOnly("See /reports and /orders", "the API /api/export stays");
    expect(recipePagesOf({ ...plan, pageChecks: [{ ...pc1, route: "/orders" }, { ...pc1, id: "pc2", route: "/api/thing" }] }, undefined)).toEqual(["/orders", "/reports"]);
    expect(pageCheckRoutesOf({ pageChecks: [{ ...pc1, route: "/a" }, { ...pc1, id: "pc2", route: "/a" }, { ...pc1, id: "pc3", route: "/src/x" }] })).toEqual(["/a"]);
    const many = claimsOnly(Array.from({ length: BROWSER_EVIDENCE_RECIPE_ROUTES_MAX + 4 }, (_, index) => `/p${String(index)}`).join(" "));
    expect(recipePagesOf({ ...many, pageChecks: [pc1] }, undefined)).toHaveLength(BROWSER_EVIDENCE_RECIPE_ROUTES_MAX);
    expect(recipePagesOf({ ...many, pageChecks: [pc1] }, undefined)[0]).toBe("/");
  });

  it("the proven pages are a fallback only for a plan that asks for a page: page checks, or one judged from pictures; never a word match", async () => {
    const { seam, store } = await world();
    const profile = (await readProjectProfile(store, org, "p1"))!;
    const pictures = planDocument({ claims: [{ id: "1", text: "Spacing is tidy" }], noCheck: { "1": { kind: "appearance", reason: "a person judges it" } }, decisions: [] });
    const nestedPictures = planDocument({ claims: [{ id: "1", text: "Orders", children: [{ id: "1.1", text: "Spacing is tidy" }] }], noCheck: { "1.1": { kind: "appearance", reason: "a person judges it" } }, decisions: [] });
    expect(recipePagesOf(pictures, profile)).toEqual(["/"]);
    expect(recipePagesOf(w6Plan(), profile)).toEqual(["/"]);
    expect(recipePagesOf(claimsOnly("Retry failed payments after a timeout"), profile)).toEqual([]);
    expect(await seam.recipe(taskOf(), { plan: claimsOnly("Retry failed payments after a timeout") })).toBeUndefined();
    expect(planNeedsAPage(claimsOnly("Retry failed payments after a timeout"))).toBe(false);
    expect(planNeedsAPage(pictures) && planNeedsAPage(nestedPictures) && planNeedsAPage(w6Plan())).toBe(true);
    // A claim whose words merely match the visual list ("column", "text", "shows") is not a plan that asks for a page: no browser run is started for it.
    for (const text of ["Each order shows a SHIPPED badge", "Add a status column to the orders table", "The CLI prints the error text"]) {
      expect(planNeedsAPage(claimsOnly(text))).toBe(false);
      expect(recipePagesOf(claimsOnly(text), profile)).toEqual([]);
      expect(await seam.recipe(taskOf(), { plan: claimsOnly(text) })).toBeUndefined();
    }
    // A noCheck entry for a claim the plan does not hold asks for nothing.
    expect(planNeedsAPage(planDocument({ claims: [{ id: "1", text: "Retry" }], noCheck: { "9": { kind: "appearance", reason: "stale" } }, decisions: [] }))).toBe(false);
    // Never the proven pages of an app that was not proven.
    expect(recipePagesOf(pictures, undefined)).toEqual([]);
  });
});

describe("a plan that needs a page and has none to open says so, never silently", () => {
  it("no profile at all: Couldn't check, no page to open (and nothing is sent)", async () => {
    const { seam } = await world({ profile: false });
    expect(await seam.recipe(taskOf(), { plan: w6Plan() })).toBeUndefined();
    expect(await seam.couldntCheck!(taskOf(), { plan: w6Plan() })).toBe("no_page_to_open");
    // A backend task whose words only match the visual list, in a project with no app: nothing is said (no false "no page to open").
    expect(await seam.couldntCheck!(taskOf(), { plan: claimsOnly("Add a status column to the orders table") })).toBeUndefined();
  });

  it("an app never proved to start is still said as that; a plan that needs no page says nothing", async () => {
    const { seam } = await world({ verified: false });
    expect(await seam.couldntCheck!(taskOf(), { plan: w6Plan() })).toBe("app_not_started");
    expect(await seam.couldntCheck!(taskOf(), { plan: claimsOnly("Each order shows a SHIPPED badge") })).toBeUndefined();
    expect(await seam.couldntCheck!(taskOf(), { plan: claimsOnly("Retry failed payments after a timeout") })).toBeUndefined();
    const none = await world({ profile: false });
    expect(await none.seam.couldntCheck!(taskOf(), { plan: claimsOnly("Retry failed payments after a timeout") })).toBeUndefined();
  });

  it("the fixed words say it on the pack's check row and on the pull request, and read back from the pack", () => {
    const outcome: BrowserEvidenceOutcome = { isolation: "sandbox", durationMs: 0, routes: [], notShown: [], moreNotShown: 0, notRun: "no_page_to_open" };
    expect(browserEvidenceNotRunLine("no_page_to_open")).toBe("Couldn't check: Rovara had no page to open for this check");
    const { check, notTested } = browserEvidenceCheck(outcome);
    expect(notTested).toEqual([{ what: "Browser evidence", reason: "Couldn't check: Rovara had no page to open for this check" }]);
    expect(browserEvidenceLines(outcome, {})).toContain("- Couldn't check: Rovara had no page to open for this check");
    const pack = { schemaVersion: 2, producer: { edition: "code", isolation: "sandbox" }, candidate: { digest: "c".repeat(64) }, checks: [check], notTested };
    expect(browserEvidenceOutcomeOfPack(pack as never, "c".repeat(64))).toEqual(outcome);
  });

  it("the requirement a page check was planned for says the same, not 'did not run on the change'", () => {
    const claims = [{ claimId: "1", text: "Each order shows a SHIPPED or CANCELLED badge" }];
    expect(pageCheckProofOf({ checks: [pc1], claims, results: undefined })[0]).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
    expect(pageCheckProofOf({ checks: [pc1], claims, results: undefined, notRun: "no_page_to_open" })[0]).toMatchObject({ result: "could_not_check", reason: "no_page_to_open" });
    expect(PAGE_CHECK_PROOF_WORDS.no_page_to_open).toBe("Couldn't check: Rovara had no page to open for this check");
    const plan = w6Plan();
    expect(pageCheckInputOf(plan, undefined, "no_page_to_open").pageChecks?.[0]).toMatchObject({ claimId: "1", reason: "no_page_to_open" });
    expect(pageCheckInputOf(plan, undefined, "app_not_started").pageChecks?.[0]).toMatchObject({ reason: "app_not_started" });
    // Any other reason leaves the old reading.
    expect(pageCheckInputOf(plan, undefined, "page_did_not_load").pageChecks?.[0]).toMatchObject({ reason: "candidate_not_run" });
    expect(pageCheckInputOf(plan, undefined).pageChecks?.[0]).toMatchObject({ reason: "candidate_not_run" });
  });
});

describe("a requirement judged from pictures with no pictures is 'couldn't check', not a fault of the test", () => {
  const CLAIM: TestRequirementClaim = { claimId: "c1", text: 'Admins see an "Export CSV" button on the orders page', visual: true, judgedFromPictures: true };
  const unrelated: ChangedTestSource = { path: "a.test.tsx", source: 'import { OrdersPage } from "./OrdersPage";\nit("x", () => { expect(screen.getByText("Orders")).toBeInTheDocument(); });' };
  const input = (over: Partial<TestRequirementInput> = {}): TestRequirementInput => ({
    claims: [CLAIM], checkProves: { k1: ["c1"] }, checkResults: [{ checkId: "k1", status: "PASS" }], proofItems: [{ checkId: "k1", verdict: "proves_change", reason: "assertion_failed_on_old" }], weakening: [],
    changedTests: [unrelated], changedSources: ["src/orders/OrdersPage.tsx"], reviews: {}, ...over,
  });

  it("with no pictures the reason is the missing pictures; with pictures (or no noCheck) the test's own reading stands", () => {
    expect(testRequirementProofOf(input({ noPictures: true }))[0]).toMatchObject({ result: "could_not_check", reason: "no_pictures_to_judge" });
    expect(testRequirementProofOf(input())[0]).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
    expect(testRequirementProofOf(input({ noPictures: true, claims: [{ ...CLAIM, judgedFromPictures: false }] }))[0]).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
  });

  it("only a requirement whose ONLY intended evidence is pictures is judged from them: a check or test the plan pointed at it keeps the test's own reading", () => {
    const base = w6Plan();
    // Page check pc1 proves claim 1; no check names it: pictures are all the plan intends.
    expect(judgedOnlyFromPictures(base, "1")).toBe(true);
    expect(judgedOnlyFromPictures(planDocument({ claims: [{ id: "1", text: "Spacing is tidy" }], noCheck: { "1": { kind: "appearance", reason: "a person judges it" } }, decisions: [] }), "1")).toBe(true);
    // No page check and no noCheck appearance: not judged from pictures.
    expect(judgedOnlyFromPictures(base, "2")).toBe(false);
    // A check of the plan names claim 1 directly, or a test is linked to it: the test is intended evidence, and "does not name" is never hidden.
    expect(judgedOnlyFromPictures({ ...base, checks: { proposed: [], proves: { k1: ["1"] } } }, "1")).toBe(false);
    expect(judgedOnlyFromPictures({ ...base, provesTests: { "1": ["test/badge.test.js::shows the badge"] } }, "1")).toBe(false);
    // A check that names only another claim leaves it judged from pictures.
    expect(judgedOnlyFromPictures({ ...base, checks: { proposed: [], proves: { k1: ["3"] } } }, "1")).toBe(true);
  });

  it("a test that names the requirement is never turned into 'no pictures' (it is read as before)", () => {
    const named: ChangedTestSource = { path: "a.test.tsx", source: 'import { OrdersPage } from "./OrdersPage";\nit("x", () => { expect(screen.getByText("Export CSV")).toBeVisible(); });' };
    expect(testRequirementProofOf(input({ noPictures: true, changedTests: [named], reviews: { "check:k1#claim:c1": { ran: true, verdict: { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } } } }))[0]).toMatchObject({ result: "proven" });
  });
});
