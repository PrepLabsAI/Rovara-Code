// Deep check 12-20 (FU), issue 1: measured browser checks never ran on a measure-only plan. The derived browser recipe took its pages from the plan's page checks and from `/paths` in the claims' text only, so a plan whose only
// browser checks are `pageMeasures` at `/` (BV-02's shape: the common styling and layout request) got no recipe, its measures were never dispatched (ledger `no_recipe`) and it took no pictures; and the proof row then said
// "the check did not run on the change", which reads like a fault of the run.
//   1a: the recipe's pages include the measure checks' routes (the root `/` too); a plan with any browser check (signed-in ones included) asks for a page.
//   1b: a measure check no run took says the ledger's reason, as a page check's does.
//   1c: a pin over the plan document's own shape: every planner check kind that names a route is known here, so the next kind cannot repeat the miss.
//   End to end in a real Chromium (where one is installed; CI's linux runtime has one): the BV-02-shaped plan at `/` -> the hosted seam's derived recipe -> the CHECKS dispatch -> the worker's capture -> a measure run.
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS, DEFAULT_PAGE_MEASURE_POLICY, PAGE_MEASURE_PROOF_WORDS, PlanDocumentSchema, canonicalPlanJson, decodeBrowserEvidenceUpload, requirementProofWords,
  type BrowserEvidenceCaptured, type BrowserEvidenceRecipe, type LedgerRow, type OrgId, type PageMeasureCheck, type PageMeasureRun, type PlanDocument, type SignedInCheck, type SignedInMeasureCheck,
} from "@agentx/contracts";
import { boundedReader, scanRepository } from "@agentx/environment";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { recordRunInProfile, type ProfileRow } from "../../packages/broker/src/core/environment/profile-run.js";
import type { ScanRepositoryHandle } from "../../packages/broker/src/core/environment/scan.js";
import { pageMeasureRoutesOf, planNeedsAPage, recipePagesOf } from "../../packages/broker/src/core/proof/browser-evidence-derived.js";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { hostedBrowserEvidence } from "../../packages/broker/src/core-host/hosted-browser-evidence.js";
import { browserEvidencePart, browserNotRunOf } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { ledgerPartOf } from "../../packages/broker/src/core/build-step/ledger-part.js";
import { couldntRunReasonsOf } from "../../packages/broker/src/core/proof/proof-ledger.js";
import { buildProofTable, pageMeasureInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { runBrowserEvidence } from "../../packages/verifier/src/executor/browser-evidence.js";
import { createChromiumEvidenceDriver, startProjectApp, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { saveStageBrowserEvidence } from "../../packages/worker/src/browser-evidence-stage.js";
import type { BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { planDocument } from "../support/plan-documents.js";
import { chromiumMustBeInstalledOnCi, haveChromium, skipWithoutChromium } from "../support/chromium-required.js";

chromiumMustBeInstalledOnCi();

const org = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const FILES: Record<string, string> = { "package.json": JSON.stringify({ scripts: { dev: "next dev", test: "vitest run" }, dependencies: { next: "15" } }), "package-lock.json": "{}" };
const handle: ScanRepositoryHandle = {
  name: "svc", defaultBranch: "main", repository: { url: "https://example.test/svc.git" }, scope: { orgId: org },
  host: { baseBranchHead: async () => "a".repeat(40), fileAtRevision: async (_repo: unknown, path: string) => FILES[path], repositoryTree: async () => ({ entries: Object.keys(FILES).map((path) => ({ path, kind: "file" as const })), complete: true }) },
};
const rowOf = (over: Partial<ProfileRow> = {}): ProfileRow => ({ repo: "svc", commit: "a".repeat(40), outcome: "ok", verified: true, asks: [], checks: [{ id: "unit", text: "npm run test", kind: "test", result: { status: "passed", seconds: 90 } }], ...over });

/** A company's store and its hosted browser seam: a project whose app start Get ready proved (`verified`), one it never proved (`unverified`), or no profile at all. */
async function world(app: "verified" | "unverified" | "none" = "verified") {
  const store = new MemoryDocumentStore();
  if (app !== "none") {
    const scan = await scanRepository(boundedReader(Object.keys(FILES), (path) => Promise.resolve(FILES[path])).reader, { repo: "svc", commit: "a".repeat(40) });
    await recordRunInProfile({ store, now: () => Date.parse("2026-12-20T12:00:00Z"), secretsStored: async () => new Set<string>() },
      { orgId: org, project: "p1", taskId: "t1", handle, row: rowOf(app === "verified" ? { app: { start: "npm run dev", port: 3000, health: "/", status: 200 } } : {}), scan, repositoryCount: 1 });
  }
  return hostedBrowserEvidence({ blobs: createDocumentObjectStorage(store, { companyId: org }), store, companyId: org, env: {}, now: () => 0, log: () => undefined, webAppOrigin: () => undefined });
}
const taskOf = () => ({ companyId: org, project: "p1", taskId: "t1" }) as never;

/** BV-02's plan shape: two measure checks at `/` (a phone and 1280 wide), no page checks, no `noCheck`, and no `/path` anywhere in the claims. */
const badge = { text: "SHIPPED", caseSensitive: true } as const;
const GREEN = "#16a34a";
const MEASURES: PageMeasureCheck[] = [
  { id: "pm1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: badge }, { kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: { hex: GREEN } } }] },
  { id: "pm2", proves: ["2"], route: "/", viewport: { preset: "phone" }, expect: [{ kind: "fits" }] },
];
const BV02: PlanDocument = planDocument({ claims: [{ id: "1", text: "The order status shows SHIPPED on a green badge" }, { id: "2", text: "The orders table fits a phone screen" }], decisions: [], pageMeasures: MEASURES });

/** A workflow whose plan is APPROVED for exactly its digest, and the artifact reader that serves it (dispatch reads checks from the approved plan only). */
function approved(plan: PlanDocument) {
  const text = canonicalPlanJson(plan);
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  const at = "2026-12-20T10:00:00.000Z";
  const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan", version: 1, sha256, producer: "agentx-worker-untrusted", objectKey: "plans/p.json", createdAt: at, format: "structured" };
  const decision = { requestId: "r", workflowRevision: 1, decision: "APPROVE", actorId: "a".repeat(64), actorRole: "TASK_OWNER", reason: "Approved.", artifactDigest: sha256, at };
  return { workflow: { artifacts: [artifact], decisions: [decision], checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] } } as never, artifacts: { get: async (key: string) => (key === "plans/p.json" ? new TextEncoder().encode(text) : undefined) } as never };
}

describe("1a: a measure-only plan at / gets a recipe, and its measures are dispatched", () => {
  it("the recipe's pages hold the measure checks' route, the root / included; the plan asks for a page", () => {
    expect(pageMeasureRoutesOf(BV02)).toEqual(["/"]);
    expect(recipePagesOf(BV02, undefined)).toEqual(["/"]);
    expect(planNeedsAPage(BV02)).toBe(true);
    // Order of trust: page-check routes, then measure routes, then the claims' paths; each once; never an API path or a folder.
    const mixed = { ...BV02, claims: [{ id: "1", text: "See /reports" }, { id: "2", text: "fits" }], pageChecks: [{ id: "pc1", proves: ["1"], route: "/orders", expect: [{ kind: "visible" as const, by: { text: "Orders" } }] }],
      pageMeasures: [{ ...MEASURES[0]!, route: "/" }, { ...MEASURES[1]!, route: "/orders" }, { ...MEASURES[1]!, id: "pm3", route: "/api/x" }] };
    expect(recipePagesOf(mixed, undefined)).toEqual(["/orders", "/", "/reports"]);
  });

  it("the hosted seam derives the recipe from the proven start and says nothing is missing", async () => {
    const seam = await world();
    expect(await seam.recipe(taskOf(), { plan: BV02 })).toMatchObject({ startCommand: "npm run dev", port: 3000, routes: [{ path: "/", files: ["**"] }] });
    expect(await seam.couldntCheck!(taskOf(), { plan: BV02 })).toBeUndefined();
  });

  it("the CHECKS and the coding dispatches carry the recipe and the measure checks, and the ledger withholds nothing (no `no_recipe`)", async () => {
    const seam = await world();
    const { workflow, artifacts } = approved(BV02);
    const deps = { keepEvidence: (async () => undefined) as never, artifacts, browserEvidence: seam };
    for (const mode of ["CHECKS", "IMPLEMENT"] as const) {
      const part = await browserEvidencePart(deps, taskOf(), mode, workflow);
      expect(part.payload.browserEvidence?.routes).toEqual([{ path: "/", files: ["**"] }]);
      expect(part.payload.browserEvidencePageMeasures).toEqual(MEASURES);
      const operation = { dispatch: { payload: { workflowMode: mode, ...part.payload } } };
      expect(await browserNotRunOf(deps, taskOf(), workflow, operation)).toBeUndefined();
      expect((await ledgerPartOf(deps, taskOf(), workflow, operation as never)).ledger.rows).toEqual([]);
    }
  });

  it("with no start Get ready proved, or no profile, the measures say why (never the silent `no_recipe`)", async () => {
    const { workflow, artifacts } = approved(BV02);
    for (const [app, said] of [["unverified", "app_not_started"], ["none", "no_page_to_open"]] as const) {
      const seam = await world(app);
      const deps = { keepEvidence: (async () => undefined) as never, artifacts, browserEvidence: seam };
      expect(await seam.recipe(taskOf(), { plan: BV02 })).toBeUndefined();
      expect(await seam.couldntCheck!(taskOf(), { plan: BV02 })).toBe(said);
      const part = await browserEvidencePart(deps, taskOf(), "CHECKS", workflow);
      expect(part.payload.browserEvidencePageMeasures).toBeUndefined();
      const rows = (await ledgerPartOf(deps, taskOf(), workflow, { dispatch: { payload: { workflowMode: "CHECKS", ...part.payload } } } as never)).ledger.rows;
      expect(rows.map((row) => [row.checkId, row.reason])).toEqual([["pm1", said], ["pm2", said]]);
    }
  });

  it("the signed-in kinds (analogous): a plan with only signed-in checks or signed-in measure checks asks for a page, and opens the proven pages, never its signed-in routes signed out", async () => {
    const sc: SignedInCheck = { id: "sc1", proves: ["1"], role: "admin", route: "/admin", expect: [{ kind: "visible", by: { text: "Export" } }] };
    const sm: SignedInMeasureCheck = { id: "sm1", proves: ["1"], role: "admin", route: "/admin", expect: [{ kind: "visible", by: { text: "Export" } }] };
    const seam = await world();
    for (const signed of [{ signedInChecks: [sc] }, { signedInMeasures: [sm] }]) {
      const plan = planDocument({ claims: [{ id: "1", text: "Admins see Export" }], decisions: [], ...signed });
      expect(planNeedsAPage(plan)).toBe(true);
      expect(await seam.recipe(taskOf(), { plan })).toMatchObject({ routes: [{ path: "/" }] });
      expect(recipePagesOf(plan, undefined)).toEqual([]);
      expect(await (await world("unverified")).couldntCheck!(taskOf(), { plan })).toBe("app_not_started");
    }
  });
});

describe("1b: a measure check no run took says the ledger's reason, never 'did not run on the change'", () => {
  const ledger = (reason: LedgerRow["reason"]): LedgerRow[] => MEASURES.map((check) => ({ checkId: check.id, kind: "page_check", status: "couldnt_run", reason }));
  const input = { run: undefined, reviews: undefined, notReviewers: [], policy: DEFAULT_PAGE_MEASURE_POLICY };

  it("no recipe and capture off each read as 'the check was not run (<why>)' on the requirement and its evidence line; nothing else changes", () => {
    for (const [reason, words] of [["no_recipe", "no start command or pages are set for this project"], ["capture_off", "this install does not keep run evidence"]] as const) {
      const read = pageMeasureInputOf(BV02, input, couldntRunReasonsOf(ledger(reason)));
      expect(read.pageMeasures?.map((verdict) => [verdict.claimId, verdict.result, verdict.reason])).toEqual([["1", "could_not_check", `ledger_${reason}`], ["2", "could_not_check", `ledger_${reason}`]]);
      expect(requirementProofWords({ kind: "page", reason: read.pageMeasures![0]!.reason, review: undefined })).toBe(`Couldn't check: the check was not run (${words})`);
      const table = buildProofTable({ plan: BV02, checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...read });
      const row = table.rows.find((entry) => entry.claimId === "1")!;
      expect(row.result).toBe("not_tested");
      expect(row.evidence).toMatchObject([{ kind: "page_check", state: "not_checked", label: `Browser check (measured): the check was not run (${words})` }]);
      expect(JSON.stringify(table)).not.toContain(PAGE_MEASURE_PROOF_WORDS.candidate_not_run.replace(/^Browser check: /u, ""));
    }
    // Only a check that was sent and did not run keeps "did not run on the change"; a real run's verdict is never touched; the pack's own reason still wins.
    expect(pageMeasureInputOf(BV02, input).pageMeasures?.[0]?.reason).toBe("candidate_not_run");
    const ran: LedgerRow[] = MEASURES.map((check) => ({ checkId: check.id, kind: "page_check", status: "ran" }));
    expect(pageMeasureInputOf(BV02, input, couldntRunReasonsOf(ran)).pageMeasures?.[0]?.reason).toBe("candidate_not_run");
    expect(pageMeasureInputOf(BV02, { ...input, browserNotRun: "app_not_started" }, couldntRunReasonsOf(ledger("no_recipe"))).pageMeasures?.[0]?.reason).toBe("app_not_started");
    const run = { schemaVersion: "page-measure-run/v1" as const, policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: [] };
    const judged = pageMeasureInputOf(BV02, { ...input, run }, couldntRunReasonsOf(ledger("no_recipe")));
    expect(judged).toEqual(pageMeasureInputOf(BV02, { ...input, run }));
  });
});

describe("1c: every planner check kind that names a route reaches the derived recipe", () => {
  /** The plan document's own top-level keys whose entries carry a `route`, read from the schema (so a new kind shows up here without anyone listing it). */
  function routeKinds(): string[] {
    const unwrap = (schema: unknown): unknown => {
      let current = schema as { def?: { type?: string; innerType?: unknown; element?: unknown; in?: unknown; schema?: unknown }; shape?: Record<string, unknown> };
      for (let step = 0; step < 10 && current.def !== undefined; step += 1) {
        const next = current.def.innerType ?? current.def.element ?? current.def.in ?? current.def.schema;
        if (next === undefined) break;
        current = next as typeof current;
      }
      return current;
    };
    const hasRoute = (schema: unknown): boolean => {
      const inner = unwrap(schema) as { shape?: Record<string, unknown>; def?: { options?: unknown[] } };
      if (inner.shape !== undefined) return "route" in inner.shape;
      return (inner.def?.options ?? []).some(hasRoute);
    };
    return Object.entries((PlanDocumentSchema as unknown as { shape: Record<string, unknown> }).shape).filter(([, schema]) => hasRoute(schema)).map(([key]) => key).sort();
  }

  it("the kinds are exactly the four this file reads; each one makes the plan ask for a page, and each signed-out one's route is a recipe page", async () => {
    expect(routeKinds()).toEqual(["pageChecks", "pageMeasures", "signedInChecks", "signedInMeasures"]);
    const seam = await world();
    const entries: Record<string, unknown[]> = {
      pageChecks: [{ id: "pc1", proves: ["1"], route: "/kind", expect: [{ kind: "visible", by: { text: "Export" } }] }],
      pageMeasures: [{ ...MEASURES[1]!, proves: ["1"], route: "/kind" }],
      signedInChecks: [{ id: "sc1", proves: ["1"], role: "admin", route: "/kind", expect: [{ kind: "visible", by: { text: "Export" } }] }],
      signedInMeasures: [{ id: "sm1", proves: ["1"], role: "admin", route: "/kind", expect: [{ kind: "visible", by: { text: "Export" } }] }],
    };
    for (const kind of routeKinds()) {
      const plan = planDocument({ claims: [{ id: "1", text: "Export shows" }], decisions: [], [kind]: entries[kind] });
      expect(planNeedsAPage(plan), kind).toBe(true);
      expect(await seam.recipe(taskOf(), { plan }), kind).toBeDefined();
      if (!kind.startsWith("signedIn")) expect(recipePagesOf(plan, undefined), kind).toEqual(["/kind"]);
    }
  });
});

// ---- end to end in a real Chromium

const FIXTURE = join(process.cwd(), "tests/fixtures/page-measure-app");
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

describe.skipIf(skipWithoutChromium)("1a end to end: BV-02's plan at / is measured in a real Chromium from the derived recipe", () => {
  it("the dispatch the hosted seam builds reaches the worker's capture, which measures both sides at / and keeps the pictures", async () => {
    const seam = await world();
    const { workflow, artifacts } = approved(BV02);
    const part = await browserEvidencePart({ keepEvidence: async () => undefined, artifacts, browserEvidence: seam }, taskOf(), "CHECKS", workflow);
    const recipe = part.payload.browserEvidence as BrowserEvidenceRecipe;
    expect(recipe.routes.map((route) => route.path)).toEqual(["/"]);
    /** One capture through the worker's stage. The fixture app restarts on the same port for the change's side; under load the old process can hold it a moment, so a run whose app did not start is tried once more. */
    const capture = async (): Promise<BrowserEvidenceCaptured> => {
      let upload: Uint8Array | undefined;
      await saveStageBrowserEvidence({
        recipe, pageMeasures: part.payload.browserEvidencePageMeasures, repositories: [], candidate: [], rootPath: "/nowhere", runners: { kind: "local" } as never, sandboxName: undefined,
        dependencies: {
          browserEvidenceSink: async (bytes: Uint8Array) => { upload = bytes; },
          collectBrowserEvidence: async (input: Pick<BrowserEvidenceWorkInput, "pageMeasures">) => runBrowserEvidence({
            isolation: "sandbox", routes: recipe.routes.map((route) => route.path), notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], driver: driverFor(await freePort()),
            ...(input.pageMeasures === undefined ? {} : { measures: input.pageMeasures }),
          }),
        },
        discardReports: async () => undefined, docker: undefined, signal: new AbortController().signal, budgetMs: 120_000, progress: async () => undefined,
      });
      return decodeBrowserEvidenceUpload(upload!);
    };
    const first = await capture();
    const captured = first.notRun === "app_did_not_start" ? await capture() : first;
    expect(captured.notRun).toBeUndefined();
    expect(captured.routes.map((route) => [route.route, route.status])).toEqual([["/", "shown"]]);
    expect((captured.measureRun as PageMeasureRun | undefined)?.outcomes.map((row) => [row.id, row.before.result, row.after.result])).toEqual([["pm1.1", "fail", "pass"], ["pm1.2", "fail", "pass"], ["pm2.1", "fail", "pass"]]);
  }, 180_000);
});
