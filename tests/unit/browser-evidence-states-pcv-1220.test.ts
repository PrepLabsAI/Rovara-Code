// PCV (lane PC, cause 1): the picture check judged the page AS FIRST LOADED, never the state a measure check's steps reached (a click that opens a dialog, a fill that completes a form). The browser run now takes one picture per measure
// visit AFTER its steps, at its screen size (a "state picture"), and the broker hands them to the picture check only. These tests hold every hop of that path on its own: the runner's pairing and budget, the capture program's lines,
// the worker's strict reading, the upload, the pack read back, the store, the dispatch member and its per-worker strip, the executor image gate, and the proof context. The real-Chromium proof that the picture is taken after the
// steps is browser-evidence-states-chromium-pcv-1220.test.ts.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS, BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_STATE_PICTURES_MAX, BROWSER_EVIDENCE_STATES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE, BrowserEvidenceExecutorPlanSchema, PAGE_MEASURES_FEATURE, WorkerInvocationSchema,
  addBrowserEvidenceToPack, browserEvidenceCheck, browserEvidenceOutcomeOfPack, browserEvidenceStatePairsOfPack, decodeBrowserEvidenceUpload, encodeBrowserEvidenceUpload, pageMeasureAssertionsOf,
  type BrowserEvidenceCaptured, type BrowserEvidenceRecipe, type PageMeasureCheck,
} from "../../packages/contracts/src/index.js";
import { runBrowserEvidence, type BrowserEvidenceDriver, type BrowserEvidenceSide } from "../../packages/verifier/src/executor/browser-evidence.js";
import { runCapture } from "../../packages/verifier/src/executor/browser-evidence-entry.js";
import { parseCaptureOutput } from "../../packages/worker/src/browser-evidence-run.js";
import { executorImageTakesStatePictures } from "../../packages/worker/src/browser-evidence-assertions-feature.js";
import { pageMeasuresMember, withNewOnlyStatesAccepted, withoutUnsupportedBrowserEvidence, withoutUnsupportedPageMeasures } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { storeBrowserEvidence } from "../../packages/broker/src/core/proof/browser-evidence-store.js";
import { browserStatePicturesOf, packWithStatePairs } from "../../packages/broker/src/core/proof/browser-evidence-view.js";
import { proofContextWithBaseRuns, statePicturesOfTask } from "../../packages/broker/src/core/build-step/plan-input.js";
import { createDocumentEvidenceBlobStore, type EvidenceBlobStore } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { evidenceArtifactKey } from "../../packages/broker/src/core/proof/evidence-artifacts.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";

const jpegOf = (seed: string, size = 600) => { const bytes = new Uint8Array(size); bytes.set([0xff, 0xd8, 0xff]); const body = new TextEncoder().encode(seed); for (let i = 3; i < size; i += 1) bytes[i] = body[i % body.length]!; return bytes; };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const shot = (seed: string, size = 600) => { const bytes = jpegOf(seed, size); return { bytes, sha256: sha(bytes) }; };
const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 720 };
const CHECKS: PageMeasureCheck[] = [
  { id: "pm1", proves: ["c1"], route: "/", viewport: { preset: "phone" }, steps: [{ do: "click", target: { role: "button", name: "Share" } }], expect: [{ kind: "visible", by: { role: "dialog", name: "Share" } }] },
  { id: "pm2", proves: ["c2"], route: "/", expect: [{ kind: "visible", by: { text: "Hello" } }] },
];
const MEASURES = pageMeasureAssertionsOf(CHECKS);
const base = { isolation: "sandbox" as const, notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS] };

function driverWith(states: (side: BrowserEvidenceSide) => unknown, asked: Array<{ side: BrowserEvidenceSide; statePictures: unknown }> = []): BrowserEvidenceDriver {
  return {
    async startApp() { return "ready"; },
    async stopApp() { /* nothing */ },
    async capture(side, route, options) {
      asked.push({ side, statePictures: (options as { statePictures?: unknown }).statePictures });
      return { ok: true, bytes: jpegOf(`${side}${route}`), consoleErrors: 0, states: states(side) } as never;
    },
  };
}

describe("PCV runner: state pictures are kept per side and paired by visit", () => {
  it("asks for them only when told to and only for a page with measure checks; pairs a visit both sides took (FX4: a visit only the change's side took is kept with the new picture alone); keeps them out of the page's own pictures", async () => {
    const asked: Array<{ side: BrowserEvidenceSide; statePictures: unknown }> = [];
    const states = (side: BrowserEvidenceSide) => [
      { checks: ["pm1"], viewport: PHONE, bytes: jpegOf(`${side}-open`) },
      ...(side === "after" ? [{ checks: ["pm2"], viewport: DESKTOP, bytes: jpegOf("after-only") }] : []),
    ];
    const got = await runBrowserEvidence({ ...base, routes: ["/", "/other"], driver: driverWith(states, asked), measures: MEASURES, statePictures: true, newOnlyStates: true });
    expect(asked).toEqual([{ side: "before", statePictures: true }, { side: "before", statePictures: undefined }, { side: "after", statePictures: true }, { side: "after", statePictures: undefined }]);
    expect(got.states).toEqual([
      { route: "/", checks: ["pm1"], viewport: PHONE, before: { bytes: jpegOf("before-open"), sha256: sha(jpegOf("before-open")) }, after: { bytes: jpegOf("after-open"), sha256: sha(jpegOf("after-open")) } },
      // FX4 item 1: the old side took no picture of this visit (its steps could not be taken): the new picture is kept alone, never paired with another state.
      { route: "/", checks: ["pm2"], viewport: DESKTOP, after: { bytes: jpegOf("after-only"), sha256: sha(jpegOf("after-only")) } },
    ]);
    // The page's own picture is the one the page answered, unchanged.
    expect(got.routes[0]).toMatchObject({ route: "/", status: "shown", after: { sha256: sha(jpegOf("after/")) } });
    // FX4 item 1: the broker did not say it accepts new-only pictures (an older broker): the visit only the new side took is dropped here, the paired one stays.
    const old = await runBrowserEvidence({ ...base, routes: ["/", "/other"], driver: driverWith(states, []), measures: MEASURES, statePictures: true });
    expect(old.states).toEqual([got.states![0]]);
    // Not told to: none asked, none kept.
    const off: typeof asked = [];
    const none = await runBrowserEvidence({ ...base, routes: ["/"], driver: driverWith(states, off), measures: MEASURES });
    expect(none.states).toBeUndefined();
    expect(off.every((call) => call.statePictures === undefined)).toBe(true);
  });

  it("drops a state picture that is not a JPEG, carries a credential or names no check; keeps the pairs within the count and the byte budget", async () => {
    const bad = (side: BrowserEvidenceSide) => [
      { checks: ["pm1"], viewport: PHONE, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
      { checks: [], viewport: DESKTOP, bytes: jpegOf(`${side}x`) },
      { checks: ["pm2"], viewport: DESKTOP, bytes: jpegOf(side === "after" ? "SECRET-VALUE" : "fine") },
    ];
    const contains = (bytes: Uint8Array) => Buffer.from(bytes).includes("SECRET-VALUE");
    expect((await runBrowserEvidence({ ...base, routes: ["/"], driver: driverWith(bad), measures: MEASURES, statePictures: true, redactor: { contains } })).states).toBeUndefined();
    const many = (side: BrowserEvidenceSide) => Array.from({ length: BROWSER_EVIDENCE_STATE_PICTURES_MAX + 2 }, (_, index) => ({ checks: [`pm${String(index + 1)}`], viewport: DESKTOP, bytes: jpegOf(`${side}${String(index)}`, 400_000) }));
    const kept = (await runBrowserEvidence({ ...base, routes: ["/"], driver: driverWith(many), measures: MEASURES, statePictures: true })).states ?? [];
    // 400 kB a picture, 800 kB a pair, 3 MiB of budget: three pairs, never more than the count.
    expect(kept.length).toBe(3);
    expect(kept.length).toBeLessThanOrEqual(BROWSER_EVIDENCE_STATE_PICTURES_MAX);
  });
});

describe("PCV capture program and worker: the state lines", () => {
  const plan = { port: 4000, routes: ["/"], maskSelectors: [], runMs: 60_000, pageMs: 15_000, measures: MEASURES.map((m) => ({ id: m.id, route: m.route, ...(m.viewport === undefined ? {} : { viewport: m.viewport }), steps: [...m.steps], expectation: m.expectation })), measureSide: "after" as const };
  const deps = (answer: Record<string, unknown>) => ({ waitReady: async () => "ready" as const, driver: { capture: async (_side: unknown, _route: unknown, options: unknown) => ({ ok: true, bytes: jpegOf("page"), consoleErrors: 0, ...answer, asked: options }) as never } });

  it("prints one state line per picture after the pages only when the plan asks; the plan refuses state pictures without measure checks", async () => {
    expect(BrowserEvidenceExecutorPlanSchema.safeParse({ ...plan, statePictures: true }).success).toBe(true);
    const { measures: _measures, measureSide: _side, ...bare } = plan;
    void _measures; void _side;
    expect(BrowserEvidenceExecutorPlanSchema.safeParse({ ...bare, statePictures: true }).success).toBe(false);
    const states = [{ checks: ["pm1"], viewport: PHONE, bytes: jpegOf("open") }];
    const lines = await runCapture({ ...plan, statePictures: true }, deps({ states }));
    expect(lines.filter((line) => line.t === "state")).toEqual([{ t: "state", route: "/", checks: ["pm1"], viewport: PHONE, jpegBase64: Buffer.from(jpegOf("open")).toString("base64") }]);
    expect(lines.at(-1)?.t).toBe("state");
    expect((await runCapture(plan, deps({ states }))).some((line) => line.t === "state")).toBe(false);
  });

  it("the worker reads a state line only on a side that asked, after the app's line, for a page of the run, once per visit; anything else is no answer at all", () => {
    const line = (over: Record<string, unknown> = {}) => JSON.stringify({ t: "state", route: "/", checks: ["pm1"], viewport: PHONE, jpegBase64: Buffer.from(jpegOf("open")).toString("base64"), ...over });
    const out = (...rows: string[]) => new TextEncoder().encode(`${rows.join("\n")}\n`);
    const app = JSON.stringify({ t: "app", status: "ready" });
    const asked = { statePictures: true };
    expect(parseCaptureOutput(out(app, line()), ["/"], asked)?.states.size).toBe(1);
    expect(parseCaptureOutput(out(app, line()), ["/"], {})).toBeUndefined();
    expect(parseCaptureOutput(out(line(), app), ["/"], asked)).toBeUndefined();
    expect(parseCaptureOutput(out(app, line({ route: "/elsewhere" })), ["/"], asked)).toBeUndefined();
    expect(parseCaptureOutput(out(app, line(), line()), ["/"], asked)).toBeUndefined();
    expect(parseCaptureOutput(out(app, line(), line({ viewport: DESKTOP })), ["/"], asked)?.states.size).toBe(2);
  });
});

describe("PCV upload, pack and store", () => {
  const captured = (): BrowserEvidenceCaptured => ({
    isolation: "sandbox", notShown: [], moreNotShown: 0, durationMs: 1_000, routes: [{ route: "/", status: "shown", before: shot("a"), after: shot("b"), consoleErrors: { before: 0, after: 0 } }],
    states: [{ route: "/", checks: ["pm1"], viewport: PHONE, before: shot("c"), after: shot("d") }],
  });
  const ref = (seed: string) => ({ kind: "jpeg" as const, sha256: shot(seed).sha256, bytes: 600, contentType: "image/jpeg" });

  it("an upload carries the state pictures whole and refuses one byte more than its header says", () => {
    const bytes = encodeBrowserEvidenceUpload(captured());
    expect(decodeBrowserEvidenceUpload(bytes)).toEqual(captured());
    const longer = new Uint8Array(bytes.byteLength + 1);
    longer.set(bytes);
    expect(() => decodeBrowserEvidenceUpload(longer)).toThrow();
  });

  it("the pack's visual check carries them and reads them back; a malformed member drops only the states, never the pictures", async () => {
    const blobs = createDocumentEvidenceBlobStore(new MemoryDocumentStore(), { companyId: "org_00000000000000000000" });
    const owner = { ownerKey: "owner-1", workspaceId: "ws-1", taskId: "task-1" };
    const outcome = await storeBrowserEvidence({ blobs }, owner, captured());
    expect(outcome.states).toEqual([{ route: "/", checks: ["pm1"], viewport: PHONE, before: expect.objectContaining({ kind: "jpeg", sha256: shot("c").sha256 }) as unknown, after: expect.objectContaining({ kind: "jpeg", sha256: shot("d").sha256 }) as unknown }]);
    const { check } = browserEvidenceCheck(outcome);
    const pack = { candidate: { digest: "d".repeat(64) }, producer: { isolation: "sandbox" }, checks: [check], notTested: [] };
    expect(browserEvidenceOutcomeOfPack(pack as never, "d".repeat(64))?.states).toEqual(outcome.states);
    expect(browserEvidenceStatePairsOfPack(pack as never, "e".repeat(64))).toEqual([]);
    const broken = { ...pack, checks: [{ ...check, states: [{ ...(check as { states: object[] }).states[0], checks: ["not-a-check"] }] }] };
    const read = browserEvidenceOutcomeOfPack(broken as never, "d".repeat(64));
    expect(read?.states).toBeUndefined();
    expect(read?.routes).toHaveLength(1);
    // The picture check's read: the size named, the pictures addressed as evidence; a size the picture check has no name for is left out.
    expect(browserStatePicturesOf({ status: "v2", pack } as never, "d".repeat(64))).toEqual([{ page: "/", checks: ["pm1"], viewport: "phone", before: `evidence:${shot("c").sha256}`, after: `evidence:${shot("d").sha256}` }]);
    const odd = { ...pack, checks: [{ ...check, states: [{ ...(check as { states: object[] }).states[0], viewport: { width: 1000, height: 700 } }] }] };
    expect(browserStatePicturesOf({ status: "v2", pack: odd } as never, "d".repeat(64))).toEqual([]);
    // Only the picture check's own read names them for the file route: the task page's view gets no row.
    const viewed = packWithStatePairs({ pack: { browser: [] } as never }, { status: "v2", pack } as never, "d".repeat(64));
    expect(viewed?.browser).toEqual([{ scenarioId: "state-1", strip: { before: [outcome.states![0]!.before], after: [outcome.states![0]!.after] } }]);
    expect(addBrowserEvidenceToPack({ checks: [], notTested: [], producer: { isolation: "sandbox" } } as never, outcome).checks[0]).toHaveProperty("states");
    void ref;
  });

  it("a state picture the store does not keep drops its pair and deletes the other half; the page's own pictures are kept", async () => {
    const blobs = createDocumentEvidenceBlobStore(new MemoryDocumentStore(), { companyId: "org_00000000000000000000" });
    const owner = { ownerKey: "owner-1", workspaceId: "ws-1", taskId: "task-1" };
    const failing: EvidenceBlobStore = { ...blobs, async put(key, bytes, meta, options) { if (meta.metadata["sha256"] === shot("d").sha256) throw new Error("disk full"); return blobs.put(key, bytes, meta, options); } };
    const outcome = await storeBrowserEvidence({ blobs: failing }, owner, captured());
    expect(outcome.states).toBeUndefined();
    expect(outcome.routes[0]?.status).toBe("shown");
    expect(await blobs.get(evidenceArtifactKey(owner.ownerKey, owner.workspaceId, owner.taskId, shot("c").sha256), 1_000)).toBeUndefined();
  });
});

describe("FX4 item 1: a state picture only the change's side took (no before) holds on every hop", () => {
  const newOnly = (): BrowserEvidenceCaptured => ({
    isolation: "sandbox", notShown: [], moreNotShown: 0, durationMs: 1_000, routes: [{ route: "/", status: "shown", before: shot("a"), after: shot("b"), consoleErrors: { before: 0, after: 0 } }],
    states: [{ route: "/", checks: ["pm1"], viewport: PHONE, before: shot("c"), after: shot("d") }, { route: "/", checks: ["pm2"], viewport: DESKTOP, after: shot("e") }],
  });
  const owner = { ownerKey: "owner-1", workspaceId: "ws-1", taskId: "task-1" };

  // Kills: an upload that refuses, drops or invents the missing before (the header names only the pictures that exist, and not one byte more).
  it("the upload round-trips it with no before, and still refuses one byte more", () => {
    const bytes = encodeBrowserEvidenceUpload(newOnly());
    expect(decodeBrowserEvidenceUpload(bytes)).toEqual(newOnly());
    const longer = new Uint8Array(bytes.byteLength + 1);
    longer.set(bytes);
    expect(() => decodeBrowserEvidenceUpload(longer)).toThrow();
  });

  // Kills: the byte budget forgetting the new-only picture (its bytes count like any state picture's).
  it("a run's state pictures, a new-only one included, are held to the state byte budget", () => {
    const big = (seed: string) => shot(seed, 1_000_000);
    const over: BrowserEvidenceCaptured = { ...newOnly(), states: [1, 2, 3, 4].map((n) => ({ route: "/", checks: [`pm${String(n)}`], viewport: DESKTOP, after: big(`x${String(n)}`) })) };
    expect(() => encodeBrowserEvidenceUpload(over)).toThrow();
  });

  // Kills: the store, the pack, the read-back or the picture check's read losing a new-only state, or giving it a before.
  it("the store keeps it, the pack's check carries it, and the picture check's read names the new picture alone", async () => {
    const blobs = createDocumentEvidenceBlobStore(new MemoryDocumentStore(), { companyId: "org_00000000000000000000" });
    const outcome = await storeBrowserEvidence({ blobs }, owner, newOnly());
    expect(outcome.states).toHaveLength(2);
    expect(outcome.states![1]).toEqual({ route: "/", checks: ["pm2"], viewport: DESKTOP, after: expect.objectContaining({ kind: "jpeg", sha256: shot("e").sha256 }) as unknown });
    const { check } = browserEvidenceCheck(outcome);
    expect((check as { states: Array<Record<string, unknown>> }).states[1]).not.toHaveProperty("before");
    const pack = { candidate: { digest: "d".repeat(64) }, producer: { isolation: "sandbox" }, checks: [check], notTested: [] };
    expect(browserEvidenceOutcomeOfPack(pack as never, "d".repeat(64))?.states).toEqual(outcome.states);
    expect(browserStatePicturesOf({ status: "v2", pack } as never, "d".repeat(64))[1]).toEqual({ page: "/", checks: ["pm2"], viewport: "desktop", after: `evidence:${shot("e").sha256}` });
    const viewed = packWithStatePairs({ pack: { browser: [] } as never }, { status: "v2", pack } as never, "d".repeat(64));
    expect(viewed?.browser[1]).toEqual({ scenarioId: "state-2", strip: { before: [], after: [outcome.states![1]!.after] } });
  });

  // Kills: a stored picture of a new-only state whose store write failed still named by the outcome (it would be a state with a picture nobody can fetch).
  it("a new-only picture the store does not keep leaves no state, and a pair whose old half failed is dropped whole", async () => {
    const blobs = createDocumentEvidenceBlobStore(new MemoryDocumentStore(), { companyId: "org_00000000000000000000" });
    const failing = (bad: string): EvidenceBlobStore => ({ ...blobs, async put(key, bytes, meta, options) { if (meta.metadata["sha256"] === shot(bad).sha256) throw new Error("disk full"); return blobs.put(key, bytes, meta, options); } });
    expect((await storeBrowserEvidence({ blobs: failing("e") }, owner, newOnly())).states).toHaveLength(1);
    const oldHalf = await storeBrowserEvidence({ blobs: failing("c") }, owner, newOnly());
    expect(oldHalf.states?.map((pair) => pair.checks)).toEqual([["pm2"]]);
    expect(await blobs.get(evidenceArtifactKey(owner.ownerKey, owner.workspaceId, owner.taskId, shot("d").sha256), 1_000)).toBeUndefined();
  });

  // Kills: a pack member that names a before that is not a JPEG ref being read (it is dropped with the other states, never a reason to drop the pictures).
  it("a pack state whose before is present but not a picture drops only the states", async () => {
    const blobs = createDocumentEvidenceBlobStore(new MemoryDocumentStore(), { companyId: "org_00000000000000000000" });
    const outcome = await storeBrowserEvidence({ blobs }, owner, newOnly());
    const { check } = browserEvidenceCheck(outcome);
    const states = (check as { states: object[] }).states;
    const broken = { candidate: { digest: "d".repeat(64) }, producer: { isolation: "sandbox" }, checks: [{ ...check, states: [states[0], { ...states[1], before: { kind: "webm" } }] }], notTested: [] };
    const read = browserEvidenceOutcomeOfPack(broken as never, "d".repeat(64));
    expect(read?.states).toBeUndefined();
    expect(read?.routes).toHaveLength(1);
  });
});

describe("PCV dispatch, the executor image gate and the proof context", () => {
  const recipe: BrowserEvidenceRecipe = { startCommand: "npm start", port: 4000, routes: [] };
  const plan = { pageMeasures: CHECKS } as never;

  it("the measure checks go with the state pictures; a worker without the feature, or without the measure checks, is sent none; the contract takes them only beside measure checks", () => {
    const member = pageMeasuresMember(recipe, plan);
    expect(member.browserEvidenceStatePictures).toBe(true);
    // FX4 item 1: the step is stored without the handshake field; the dispatcher alone adds it.
    expect(member).not.toHaveProperty("browserEvidenceNewOnlyStates");
    const full: Record<string, unknown> = { workflowMode: "CHECKS", evidenceCapture: true, browserEvidence: recipe, ...member };
    const withFeature = structuredClone(full);
    withoutUnsupportedPageMeasures(withFeature, [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE], () => undefined);
    withNewOnlyStatesAccepted(withFeature, [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE]);
    expect(withFeature).toEqual({ ...full, browserEvidenceNewOnlyStates: true });
    const log: Array<{ event: string }> = [];
    const noStates = structuredClone(full);
    withoutUnsupportedPageMeasures(noStates, [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE], (entry) => log.push(entry));
    expect(noStates["browserEvidenceStatePictures"]).toBeUndefined();
    expect(noStates["browserEvidencePageMeasures"]).toEqual(CHECKS);
    withNewOnlyStatesAccepted(noStates, [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE]);
    expect(noStates["browserEvidenceNewOnlyStates"]).toBeUndefined();
    expect(log).toEqual([{ event: "browser_evidence_state_pictures_dropped_unsupported_worker" }]);
    const noMeasures = structuredClone(full);
    withoutUnsupportedPageMeasures(noMeasures, [BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE], () => undefined);
    expect(noMeasures["browserEvidenceStatePictures"]).toBeUndefined();
    withNewOnlyStatesAccepted(noMeasures, [BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE]);
    expect(noMeasures["browserEvidenceNewOnlyStates"]).toBeUndefined();
    const coding = structuredClone(full);
    withoutUnsupportedBrowserEvidence(true, coding, () => undefined);
    expect(coding["browserEvidenceStatePictures"]).toBeUndefined();
    expect(coding["browserEvidenceNewOnlyStates"]).toBeUndefined();
    const invocationBase = { protocolVersion: 1, kind: "task", operationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", fence: 1, projectRevision: 1, callbackCapability: "c".repeat(32) };
    const invocation = (payload: Record<string, unknown>) => WorkerInvocationSchema.safeParse({ ...invocationBase, payload: { conversationId: "33333333-3333-4333-8333-333333333333", prompt: "Check it.", ...payload } });
    expect(invocation(full).success).toBe(true);
    expect(invocation({ workflowMode: "CHECKS", evidenceCapture: true, browserEvidence: recipe, browserEvidenceStatePictures: true }).success).toBe(false);
  });

  it("the worker lists the feature only for an image with the label", async () => {
    const docker = (value: string) => ({ run: async (args: readonly string[]) => ({ code: 0, stdout: args.join(" ").includes("io.rovara.browser-evidence.states") ? `${value}\n` : "", stderr: "" }) }) as never;
    expect(await executorImageTakesStatePictures("img", docker("v1"))).toBe(true);
    expect(await executorImageTakesStatePictures("img", docker(""))).toBe(false);
  });

  it("every proof read carries the state pictures from the seam; a seam that fails leaves them out", async () => {
    const pictures = [{ page: "/", checks: ["pm1"], viewport: "phone" as const, before: "evidence:a", after: "evidence:b" }];
    const deps = { browserEvidence: { recipe: async () => undefined, linesOf: async () => [], statePicturesOf: async () => pictures } };
    const read = await statePicturesOfTask(deps, { taskId: "t" } as never, "d");
    expect(read).toEqual(pictures);
    expect(await statePicturesOfTask({ browserEvidence: { ...deps.browserEvidence, statePicturesOf: async () => { throw new Error("x"); } } }, { taskId: "t" } as never, "d")).toBeUndefined();
    const planned = { structured: { claims: [{ id: "c1", text: "Pressing Share opens a dialog" }] } } as never;
    const context = await proofContextWithBaseRuns(undefined, { artifacts: [] }, undefined, planned, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, read);
    expect(context?.statePictures).toEqual(pictures);
  });
});
