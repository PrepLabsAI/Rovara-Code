// Rung 2 of the zero-setup browser proof: the wiring around the executor. The capture program prints one verdict per assertion and nothing else; the runner asks for a page's assertions on both sides even when the picture of the base
// side failed (a page the change adds does not exist there); the worker puts the assertions' pages first in the run and sends them only for a recipe with no sign-in; the broker sends the approved plan's checks only to a worker that can
// take them; the worker lists the feature only while its executor image carries the label.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BROWSER_EVIDENCE_ASSERTIONS_FEATURE, BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL, canonicalPlanJson, BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS, decodeBrowserEvidenceExecutorPlan, decodeBrowserEvidenceUpload, encodeBrowserEvidenceUpload, pageAssertionsOf,
  type BrowserEvidenceExecutorLine, type BrowserEvidenceExecutorPlan, type BrowserEvidenceRecipe, type PageCheck } from "../../packages/contracts/src/index.js";
import { runBrowserEvidence, type BrowserEvidenceCaptureAnswer, type BrowserEvidenceDriver } from "../../packages/verifier/src/executor/browser-evidence.js";
import { runCapture, type CaptureDeps } from "../../packages/verifier/src/executor/browser-evidence-entry.js";
import { collectBrowserEvidence, parseCaptureOutput, type BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { pagesWithPageChecks } from "../../packages/worker/src/browser-evidence-page-checks.js";
import { executorImageRunsPageAssertions } from "../../packages/worker/src/browser-evidence-assertions-feature.js";
import { browserEvidencePart, withoutUnsupportedPageChecks } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { planDocument } from "../support/plan-documents.js";
import type { OriginalCode } from "../../packages/worker/src/verification/original-code.js";

const exportButton = { kind: "visible", by: { role: "button", name: "Export CSV" } } as const;
const check = (over: Partial<PageCheck> = {}): PageCheck => ({ id: "pc1", proves: ["1"], route: "/orders", expect: [exportButton], ...over });
const jpeg = (seed = 1) => { const bytes = new Uint8Array(500); bytes.set([0xff, 0xd8, 0xff]); bytes.fill(seed, 3); return bytes; };

describe("the capture program", () => {
  const plan = (over: Partial<BrowserEvidenceExecutorPlan> = {}): BrowserEvidenceExecutorPlan => ({ port: 4321, readyPath: "/health", routes: ["/orders", "/b"], maskSelectors: [], runMs: 30_000, pageMs: 15_000, assertions: pageAssertionsOf([check()]), ...over });
  const deps = (capture: CaptureDeps["driver"]["capture"]): CaptureDeps => ({ waitReady: async () => "ready", driver: { capture } });

  it("prints one line per assertion after the pages, an id and a verdict, and asks the driver for a page's own assertions only", async () => {
    const asked: Array<{ route: string; ids: string[] | undefined }> = [];
    const lines = await runCapture(plan(), deps(async (_side, route, options) => {
      asked.push({ route, ids: options.assertions?.map((assertion) => assertion.id) });
      return { ok: true, bytes: jpeg(), consoleErrors: 0, ...(route === "/orders" ? { assertions: [{ id: "pc1.1", result: "pass" as const }] } : {}) };
    }));
    expect(asked).toEqual([{ route: "/orders", ids: ["pc1.1"] }, { route: "/b", ids: undefined }]);
    expect(lines.map((line) => line.t)).toEqual(["app", "shot", "shot", "assertion"]);
    expect(lines.at(-1)).toEqual({ t: "assertion", id: "pc1.1", result: "pass" });
  });

  it("a verdict the driver did not give, a driver that throws, or a page nobody reached is 'not_run', never a pass; a verdict for another page or another id is ignored", async () => {
    const silent = await runCapture(plan(), deps(async () => ({ ok: false, reason: "page_did_not_load" })));
    expect(silent.filter((line) => line.t === "assertion")).toEqual([{ t: "assertion", id: "pc1.1", result: "not_run" }]);
    const thrown = await runCapture(plan(), deps(async () => { throw new Error("boom"); }));
    expect(thrown.filter((line) => line.t === "assertion")).toEqual([{ t: "assertion", id: "pc1.1", result: "not_run" }]);
    const forged = await runCapture(plan(), deps(async (_side, route) => ({ ok: true, bytes: jpeg(), consoleErrors: 0, assertions: route === "/b" ? [{ id: "pc1.1", result: "pass" as const }] : [{ id: "pc9.9", result: "pass" as const }] })));
    expect(forged.filter((line) => line.t === "assertion")).toEqual([{ t: "assertion", id: "pc1.1", result: "not_run" }]);
  });

  it("prints no assertion line when none were asked, and none when the app is not ready (the worker reads those as not run)", async () => {
    const without = plan();
    delete without.assertions;
    expect((await runCapture(without, deps(async () => ({ ok: true, bytes: jpeg(), consoleErrors: 0 })))).some((line) => line.t === "assertion")).toBe(false);
    expect(await runCapture(plan(), { waitReady: async () => "app_did_not_start", driver: { capture: async () => ({ ok: true, bytes: jpeg(), consoleErrors: 0 }) } })).toEqual([{ t: "app", status: "app_did_not_start" }]);
  });

  it("the program takes no page text out: a verdict line holds only its three keys", async () => {
    const lines = await runCapture(plan(), deps(async () => ({ ok: true, bytes: jpeg(), consoleErrors: 0, assertions: [{ id: "pc1.1", result: "fail" as const, text: "Export CSV", selector: "#x" } as never] })));
    const verdict = lines.find((line) => line.t === "assertion");
    expect(Object.keys(verdict ?? {}).sort()).toEqual(["id", "result", "t"]);
  });
});

describe("the runner", () => {
  const assertions = pageAssertionsOf([check({ route: "/reports" })]);
  const driverOf = (capture: (side: "before" | "after", route: string) => BrowserEvidenceCaptureAnswer, started: "ready" | "app_did_not_start" = "ready"): { driver: BrowserEvidenceDriver; calls: string[] } => {
    const calls: string[] = [];
    return { calls, driver: { startApp: async () => started, stopApp: async () => undefined, capture: async (side, route, options) => { calls.push(`${side}:${route}:${options.assertions?.map((assertion) => assertion.id).join(",") ?? "-"}`); return capture(side, route); } } };
  };
  const input = (driver: BrowserEvidenceDriver, extra: { assertions?: typeof assertions; routes?: string[] } = {}) => ({ isolation: "sandbox" as const, routes: extra.routes ?? ["/reports", "/other"], notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], driver, ...(extra.assertions === undefined ? {} : { assertions: extra.assertions }) });

  it("still visits, on the candidate, a page whose picture failed on the base code when assertions are asked of it", async () => {
    const { driver, calls } = driverOf((side, route) => (side === "before" && route === "/reports" ? { ok: false, reason: "page_did_not_load", assertions: [{ id: "pc1.1", result: "fail" }] } : { ok: true, bytes: jpeg(side === "before" ? 1 : 2), consoleErrors: 0, ...(route === "/reports" ? { assertions: [{ id: "pc1.1", result: "pass" as const }] } : {}) }));
    const got = await runBrowserEvidence(input(driver, { assertions }));
    expect(calls).toEqual(["before:/reports:pc1.1", "before:/other:-", "after:/reports:pc1.1", "after:/other:-"]);
    expect(got.assertions).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }]);
    expect(got.routes[0]).toMatchObject({ route: "/reports", status: "not_run", reason: "page_did_not_load" });
  });

  it("without assertions it behaves as it always did: a page that failed on the base code is not taken again, and the result has no rows", async () => {
    const { driver, calls } = driverOf((side, route) => (side === "before" && route === "/reports" ? { ok: false, reason: "page_did_not_load" } : { ok: true, bytes: jpeg(), consoleErrors: 0 }));
    const got = await runBrowserEvidence(input(driver));
    expect(calls).toEqual(["before:/reports:-", "before:/other:-", "after:/other:-"]);
    expect(got).not.toHaveProperty("assertions");
  });

  it("an app that does not start gives rows of 'not_run' on both sides", async () => {
    const got = await runBrowserEvidence(input(driverOf(() => ({ ok: true, bytes: jpeg(), consoleErrors: 0 }), "app_did_not_start").driver, { assertions }));
    expect(got.notRun).toBe("app_did_not_start");
    expect(got.assertions).toEqual([{ id: "pc1.1", before: "not_run", after: "not_run" }]);
  });

  it("keeps only the verdicts that were asked for, once, of the three kinds, whatever the driver says", async () => {
    const odd = [{ id: "pc1.1", result: "maybe" }, { id: "pc7.7", result: "pass" }, { id: "pc1.1", result: "pass" }, { id: "pc1.1", result: "fail" }, "x", null] as never;
    const { driver } = driverOf((_side, route) => ({ ok: true, bytes: jpeg(), consoleErrors: 0, ...(route === "/reports" ? { assertions: odd } : {}) }));
    const got = await runBrowserEvidence(input(driver, { assertions }));
    expect(got.assertions).toEqual([{ id: "pc1.1", before: "pass", after: "pass" }]);
  });

  it("refuses an assertion on a page that is not in the run, and one asked twice", async () => {
    const { driver } = driverOf(() => ({ ok: true, bytes: jpeg(), consoleErrors: 0 }));
    await expect(runBrowserEvidence(input(driver, { assertions, routes: ["/other"] }))).rejects.toThrow();
    await expect(runBrowserEvidence(input(driver, { assertions: [...assertions, ...assertions] }))).rejects.toThrow();
  });

  it("the rows ride the upload, and the broker's decoder reads them back", async () => {
    const { driver } = driverOf((side, route) => ({ ok: true, bytes: jpeg(side === "before" ? 1 : 2), consoleErrors: 0, ...(route === "/reports" ? { assertions: [{ id: "pc1.1", result: side === "before" ? "fail" as const : "pass" as const }] } : {}) }));
    const got = await runBrowserEvidence(input(driver, { assertions }));
    expect(decodeBrowserEvidenceUpload(encodeBrowserEvidenceUpload(got)).assertions).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }]);
  });
});

describe("the worker", () => {
  const RECIPE: BrowserEvidenceRecipe = { startCommand: "npm run start", port: 4321, readyPath: "/health", routes: [{ path: "/checkout", files: ["src/checkout/**"] }], mask: [] };
  const COMMIT = "1".repeat(40);
  const line = (value: BrowserEvidenceExecutorLine) => `${JSON.stringify(value)}\n`;

  function world(over: { printed?: (side: "before" | "after", plan: BrowserEvidenceExecutorPlan) => string; changed?: string[] } = {}) {
    const plans: Array<{ side: "before" | "after"; plan: BrowserEvidenceExecutorPlan | undefined }> = [];
    let swapped = false;
    const originalCode = (): OriginalCode => ({ async run(work) { swapped = true; try { return await work(); } finally { swapped = false; } } });
    const runners: BrowserEvidenceWorkInput["runners"] = {
      kind: "sandbox",
      async runProjectCommand(command, signal) {
        if (command.executable === "node") return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        return new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
      },
    };
    const docker: BrowserEvidenceWorkInput["docker"] = {
      async run() { return { exitCode: 0, signal: undefined, stdout: "", stderr: "", timedOut: false } as never; },
      async execBytes(args) {
        const side = swapped ? "before" : "after";
        const plan = decodeBrowserEvidenceExecutorPlan(args.at(-1));
        plans.push({ side, plan });
        const out = over.printed !== undefined && plan !== undefined ? over.printed(side, plan)
          : line({ t: "app", status: "ready" }) + (plan?.routes ?? []).map((route) => line({ t: "shot", route, ok: true, consoleErrors: 0, jpegBase64: Buffer.from(jpeg(side === "before" ? 1 : 2)).toString("base64") })).join("");
        return { exitCode: 0, stdout: Buffer.from(out), stderr: "" };
      },
    };
    const input = (extra: Partial<BrowserEvidenceWorkInput> = {}): BrowserEvidenceWorkInput => ({
      recipe: RECIPE, repositories: [{ repositoryId: "demo", directory: "/work/repo/demo", baseCommitSha: COMMIT }], candidateTrees: new Map([["demo", "2".repeat(40)]]), rootPath: "/work", runners, sandboxName: "agentx-task-op1-abcd1234", originalCode, docker,
      executorImage: "rovara-e2e-executor:test", signal: new AbortController().signal, budgetMs: 120_000, changedFilesOf: async () => over.changed ?? ["src/checkout/page.tsx"], seccompProfile: () => "/profile/executor-seccomp.json",
      newName: (() => { let n = 0; return () => `rovara-be-test${String((n += 1))}`; })(), ...extra,
    });
    return { plans, input };
  }
  const verdicts = (plan: BrowserEvidenceExecutorPlan, side: "before" | "after") => (plan.assertions ?? []).map((assertion) => line({ t: "assertion", id: assertion.id, result: side === "before" ? "fail" : "pass" })).join("");
  const shots = (plan: BrowserEvidenceExecutorPlan, side: "before" | "after") => plan.routes.map((route) => line({ t: "shot", route, ok: true, consoleErrors: 0, jpegBase64: Buffer.from(jpeg(side === "before" ? 1 : 2)).toString("base64") })).join("");

  it("visits the assertions' page first even when no changed file picked it, sends the assertions to both sides, and reports a row per assertion", async () => {
    const w = world({ printed: (side, plan) => line({ t: "app", status: "ready" }) + shots(plan, side) + verdicts(plan, side) });
    const got = await collectBrowserEvidence(w.input({ pageChecks: [check()] }));
    expect(got.notRun).toBeUndefined();
    expect(w.plans.map((entry) => [entry.side, entry.plan?.routes, entry.plan?.assertions?.map((assertion) => assertion.id)])).toEqual([["before", ["/orders", "/checkout"], ["pc1.1"]], ["after", ["/orders", "/checkout"], ["pc1.1"]]]);
    expect(got.assertions).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }]);
    expect(got.routes.map((row) => row.route)).toEqual(["/orders", "/checkout"]);
  });

  it("still runs when no changed file picked a page, because the assertions name one", async () => {
    const w = world({ changed: ["README.md"], printed: (side, plan) => line({ t: "app", status: "ready" }) + shots(plan, side) + verdicts(plan, side) });
    const got = await collectBrowserEvidence(w.input({ pageChecks: [check()] }));
    expect(got.notRun).toBeUndefined();
    expect(got.routes.map((row) => row.route)).toEqual(["/orders"]);
    expect((await collectBrowserEvidence(world({ changed: ["README.md"] }).input())).notRun).toBe("no_changed_page");
  });

  it("sends no assertion for a recipe with a sign-in (signed-out pages only)", async () => {
    const signedIn: BrowserEvidenceRecipe = { ...RECIPE, signIn: { path: "/login", usernameSelector: "#u", passwordSelector: "#p", submitSelector: "#s", successPath: "/home" } } as BrowserEvidenceRecipe;
    const w = world();
    await collectBrowserEvidence(w.input({ recipe: signedIn, pageChecks: [check()], signIn: async () => ({ status: "ready", values: { username: "ada@example.com", password: "correct horse battery" } }) }));
    expect(w.plans.every((entry) => entry.plan?.assertions === undefined)).toBe(true);
  });

  it("a program that prints no verdict, or one nobody asked for, gives 'not run', never a pass", async () => {
    const quiet = world();
    expect((await collectBrowserEvidence(quiet.input({ pageChecks: [check()] }))).assertions).toEqual([{ id: "pc1.1", before: "not_run", after: "not_run" }]);
    // A verdict for an id that was not asked is no answer at all: the side reads as an app that did not start.
    const forged = world({ printed: (side, plan) => line({ t: "app", status: "ready" }) + shots(plan, side) + line({ t: "assertion", id: "pc9.1", result: "pass" }) });
    const got = await collectBrowserEvidence(forged.input({ pageChecks: [check()] }));
    expect(got.notRun).toBe("app_did_not_start");
    expect(got.assertions).toEqual([{ id: "pc1.1", before: "not_run", after: "not_run" }]);
  });

  it("keeps the run to five pages: the assertions' pages first, the changed pages after, the rest 'not shown'", () => {
    const checks = ["/a", "/b", "/c"].map((route, index) => check({ id: `pc${String(index + 1)}`, route }));
    const pick = { status: "picked" as const, routes: ["/x", "/y", "/z"], notShown: [], moreNotShown: 0 };
    expect(pagesWithPageChecks(pick, [...new Set(pageAssertionsOf(checks).map((assertion) => assertion.route))])).toEqual({ status: "picked", routes: ["/a", "/b", "/c", "/x", "/y"], notShown: [{ route: "/z", reason: "over_route_cap" }], moreNotShown: 0 });
    expect(pagesWithPageChecks(pick, [])).toBe(pick);
    expect(pagesWithPageChecks({ status: "not_run", reason: "no_recipe" }, ["/a"])).toEqual({ status: "not_run", reason: "no_recipe" });
    expect(pagesWithPageChecks({ status: "not_run", reason: "changes_unreadable" }, ["/a"])).toEqual({ status: "picked", routes: ["/a"], notShown: [], moreNotShown: 0 });
  });

  it("reads an assertion line only for an id that was asked for, once", () => {
    const out = (...rows: BrowserEvidenceExecutorLine[]) => new Uint8Array(Buffer.from(rows.map(line).join("")));
    const app = { t: "app", status: "ready" } as const;
    const ok = parseCaptureOutput(out(app, { t: "assertion", id: "pc1.1", result: "pass" }), ["/orders"], { assertionIds: ["pc1.1"] });
    expect([...(ok?.assertions ?? [])]).toEqual([["pc1.1", "pass"]]);
    expect(parseCaptureOutput(out(app, { t: "assertion", id: "pc1.1", result: "pass" }), ["/orders"])).toBeUndefined();
    expect(parseCaptureOutput(out(app, { t: "assertion", id: "pc1.1", result: "pass" }, { t: "assertion", id: "pc1.1", result: "fail" }), ["/orders"], { assertionIds: ["pc1.1"] })).toBeUndefined();
    expect(parseCaptureOutput(out({ t: "assertion", id: "pc1.1", result: "pass" }, app), ["/orders"], { assertionIds: ["pc1.1"] })).toBeUndefined();
  });
});

describe("the executor image and the feature", () => {
  it("is listed only while the image carries the label the build stamps", async () => {
    const run = vi.fn(async (args: string[]) => ({ code: 0, stdout: args[0] === "image" ? "v1\n" : "", stderr: "", timedOut: false }));
    expect(await executorImageRunsPageAssertions("rovara-e2e-executor:test", { run })).toBe(true);
    expect(run.mock.calls[0]?.[0]).toEqual(["image", "inspect", "--format", `{{index .Config.Labels "${BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL}"}}`, "rovara-e2e-executor:test"]);
    for (const stdout of ["", "\n", "v2\n"]) expect(await executorImageRunsPageAssertions("i", { run: async () => ({ code: 0, stdout, stderr: "", timedOut: false }) })).toBe(false);
    expect(await executorImageRunsPageAssertions("i", { run: async () => ({ code: 1, stdout: "v1", stderr: "", timedOut: false }) })).toBe(false);
    expect(await executorImageRunsPageAssertions("i", { run: async () => { throw new Error("no docker"); } })).toBe(false);
  });
});

describe("the broker's dispatch", () => {
  const task = { taskId: "t1" } as never;
  const recipe: BrowserEvidenceRecipe = { startCommand: "npm run start", port: 4321, routes: [], mask: [] };
  /** A workflow whose latest plan is APPROVED by a gate decision for exactly its digest, and a reader that serves it (the dispatch reads the checks from the approved plan only). */
  const approvedWith = (pageChecks: PageCheck[] | undefined) => {
    const text = canonicalPlanJson(planDocument(pageChecks === undefined ? {} : { pageChecks }));
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan", version: 1, sha256, producer: "agentx-worker-untrusted", objectKey: "plans/p.json", createdAt: "2026-11-09T10:00:00.000Z", format: "structured" };
    const decision = { requestId: "r", workflowRevision: 1, decision: "APPROVE", actorId: "a".repeat(64), actorRole: "TASK_OWNER", reason: "Approved.", artifactDigest: sha256, at: "2026-11-09T10:00:00.000Z" };
    return { workflow: { artifacts: [artifact], decisions: [decision] } as never, artifacts: { get: async (key: string) => (key === "plans/p.json" ? new TextEncoder().encode(text) : undefined) } };
  };
  const depsFor = (value: BrowserEvidenceRecipe | undefined, reader: ReturnType<typeof approvedWith>["artifacts"]) => ({ keepEvidence: (async () => undefined) as never, artifacts: reader as never, browserEvidence: { recipe: async () => value, linesOf: async () => [] } });
  const partOf = (value: BrowserEvidenceRecipe | undefined, mode: "CHECKS" | "IMPLEMENT", pageChecks: PageCheck[] | undefined) => { const { workflow, artifacts } = approvedWith(pageChecks); return browserEvidencePart(depsFor(value, artifacts), task, mode, workflow); };

  it("sends the approved plan's checks with the recipe in a verification run and in a coding run (which takes the pictures too), the coding run still requiring nothing", async () => {
    const checked = await partOf(recipe, "CHECKS", [check()]);
    expect(checked.payload.browserEvidencePageChecks).toEqual([check()]);
    expect(checked.requires).not.toContain(BROWSER_EVIDENCE_ASSERTIONS_FEATURE);
    const coding = await partOf(recipe, "IMPLEMENT", [check()]);
    expect(coding.payload.browserEvidencePageChecks).toEqual([check()]);
    expect(coding.requires).toEqual([]);
  });

  it("sends none without a recipe, for a recipe with a sign-in, or with no checks", async () => {
    expect((await partOf(undefined, "CHECKS", [check()])).payload).not.toHaveProperty("browserEvidencePageChecks");
    const signedIn = { ...recipe, signIn: { path: "/login", usernameSelector: "#u", passwordSelector: "#p", submitSelector: "#s", successPath: "/home" } } as BrowserEvidenceRecipe;
    expect((await partOf(signedIn, "CHECKS", [check()])).payload).not.toHaveProperty("browserEvidencePageChecks");
    expect((await partOf(recipe, "CHECKS", undefined)).payload).not.toHaveProperty("browserEvidencePageChecks");
  });

  it("sends none for a plan nobody approved: the checks come from the approved plan only", async () => {
    const { workflow, artifacts } = approvedWith([check()]);
    const unapproved = { artifacts: (workflow as { artifacts: unknown[] }).artifacts, decisions: [] } as never;
    expect((await browserEvidencePart(depsFor(recipe, artifacts), task, "CHECKS", unapproved)).payload).not.toHaveProperty("browserEvidencePageChecks");
  });

  it("drops the checks for a worker that does not list the feature, and says so; keeps them for one that does", () => {
    const log: Array<{ event: string }> = [];
    const old: Record<string, unknown> = { browserEvidence: recipe, browserEvidencePageChecks: [check()] };
    withoutUnsupportedPageChecks(old, ["task.browserEvidence.v1"], (entry) => log.push(entry));
    expect(old).not.toHaveProperty("browserEvidencePageChecks");
    expect(old).toHaveProperty("browserEvidence");
    expect(log).toEqual([{ event: "browser_evidence_page_checks_dropped_unsupported_worker" }]);
    const current: Record<string, unknown> = { browserEvidence: recipe, browserEvidencePageChecks: [check()] };
    withoutUnsupportedPageChecks(current, ["task.browserEvidence.v1", BROWSER_EVIDENCE_ASSERTIONS_FEATURE], (entry) => log.push(entry));
    expect(current).toHaveProperty("browserEvidencePageChecks");
    expect(log).toHaveLength(1);
  });
});
