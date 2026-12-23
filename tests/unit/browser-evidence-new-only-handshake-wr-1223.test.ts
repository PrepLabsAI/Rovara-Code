// FX4 item 1, capability handshake (WR-1223). A state picture may carry the new picture alone (no `before`). A broker built before that refuses the whole upload at finalize and the run loses all its browser evidence; and its one
// upload row stays open, so the worker cannot retry with other bytes. So the broker says in the dispatch that it accepts them (`browserEvidenceNewOnlyStates`), only to a worker that lists the feature, and a worker keeps such a
// picture ONLY when it got the field.
//
// These tests run the real pieces end to end for the three pairings (old worker + new broker, new worker + old broker, new + new): the broker's dispatch member and per-worker strip, the real strict `WorkerInvocationSchema`, the
// worker's stage and collect (a fake executor printing the capture program's own lines), the worker's real callback sink (its HTTP calls), and the broker's real upload handler (`openUpload`, chunks, `finalize`). The OLD broker is
// the same handler with the one thing that changed pinned back: `decodeBrowserEvidenceUpload` reads a state's `before` strictly (`statesOfHeader` of 276c68b6c: `HeaderShotSchema.parse(entry.before)`), as the broker did before
// FX4 item 1. Nothing here fakes the strict parse of the dispatch or of the upload.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

const pinned = vi.hoisted(() => ({ oldBroker: false }));
/** Pinned: the old broker's `statesOfHeader` took `before` from every state with `HeaderShotSchema.parse` (a sha256 and a positive byte count), and refused the whole upload when a state had none. */
function oldStatesOfHeaderRefuses(bytes: Uint8Array): void {
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, false);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + length))) as { states?: Array<{ before?: { sha256?: unknown; bytes?: unknown } }> };
  for (const state of header.states ?? []) {
    const before = state.before;
    if (before === undefined || typeof before.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(before.sha256) || !Number.isInteger(before.bytes) || (before.bytes as number) <= 0) throw new Error("browser evidence upload is not valid");
  }
}
vi.mock("@agentx/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof Contracts>();
  return { ...actual, decodeBrowserEvidenceUpload: (bytes: Uint8Array) => { if (pinned.oldBroker) oldStatesOfHeaderRefuses(bytes); return actual.decodeBrowserEvidenceUpload(bytes); } };
});

import { AgentXError, IMPLICIT_COMPANY_ID, type DocumentStore } from "@agentx/contracts";
import type * as Contracts from "@agentx/contracts";
import {
  BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, PAGE_MEASURES_FEATURE, WorkerInvocationSchema,
  decodeBrowserEvidenceExecutorPlan, type BrowserEvidenceRecipe, type PageMeasureCheck,
} from "../../packages/contracts/src/index.js";
import { errorBody } from "../../packages/code-api/src/errors.js";
import { pageMeasuresMember, withNewOnlyStatesAccepted, withoutUnsupportedPageMeasures } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { handleBrowserEvidenceUpload, readBrowserEvidenceUpload, type BrowserEvidenceOperation } from "../../packages/broker/src/core/proof/browser-evidence-upload.js";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { operationKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { UploadStores } from "../../packages/broker/src/core/e2e/uploads-chunks.js";
import { createWorkerCallbackSinks } from "../../packages/worker/src/callback-client.js";
import { saveStageBrowserEvidence } from "../../packages/worker/src/browser-evidence-stage.js";
import { collectBrowserEvidence, type BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import type { OriginalCode } from "../../packages/worker/src/verification/original-code.js";

const jpeg = (seed: number) => { const bytes = new Uint8Array(600); bytes.set([0xff, 0xd8, 0xff]); bytes.fill(seed, 3); return bytes; };
const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 720 };
const RECIPE: BrowserEvidenceRecipe = { startCommand: "npm run start", port: 4321, readyPath: "/health", routes: [{ path: "/checkout", files: ["src/checkout/**"] }], mask: [] };
const CHECKS: PageMeasureCheck[] = [
  { id: "pm1", proves: ["c1"], route: "/orders", viewport: { preset: "phone" }, steps: [{ do: "click", target: { role: "button", name: "Share" } }], expect: [{ kind: "visible", by: { role: "dialog", name: "Share" } }] },
  { id: "pm2", proves: ["c2"], route: "/orders", expect: [{ kind: "visible", by: { text: "Hello" } }] },
];
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const stateLine = (checks: string[], viewport: { width: number; height: number }, seed: number) => line({ t: "state", route: "/orders", checks, viewport, jpegBase64: Buffer.from(jpeg(seed)).toString("base64") });

// The two workers' feature lists: the new one lists the handshake feature, the one before it does not.
const BASE_FEATURES = [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE];
const NEW_WORKER = [...BASE_FEATURES, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE];
const OLD_WORKER = BASE_FEATURES;

/** What a broker sends a worker with these features: this broker's member, stripped for the worker; or an OLD broker's (it never had the field, nor the feature to check). */
function dispatchOf(broker: "new" | "old", features: readonly string[]): { payload: Record<string, unknown>; log: string[] } {
  // The step is stored by the building broker WITHOUT the handshake field; the dispatching broker adds it (an old one never does).
  const member = pageMeasuresMember(RECIPE, { pageMeasures: CHECKS } as never) as Record<string, unknown>;
  const payload: Record<string, unknown> = { workflowMode: "CHECKS", evidenceCapture: true, browserEvidence: RECIPE, ...member };
  const log: string[] = [];
  withoutUnsupportedPageMeasures(payload, features, (entry) => log.push(entry.event));
  if (broker === "new") withNewOnlyStatesAccepted(payload, features);
  return { payload, log };
}
const invocationOf = (payload: Record<string, unknown>) => WorkerInvocationSchema.safeParse({
  protocolVersion: 1, kind: "task", operationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", fence: 1, projectRevision: 1, callbackCapability: "c".repeat(32),
  payload: { conversationId: "33333333-3333-4333-8333-333333333333", prompt: "Check it.", ...payload },
});

/** The broker's side of the upload: the real handler on a memory store, reached through the worker's real callback sink. */
async function brokerWorld() {
  const workspaceId = randomUUID();
  const operationId = randomUUID();
  const store: DocumentStore = new MemoryDocumentStore();
  const objects = createDocumentObjectStorage(store, { companyId: IMPLICIT_COMPANY_ID });
  const stores: UploadStores = { store, objects };
  await store.put({ item: { ...workspaceKey(IMPLICIT_COMPANY_ID, workspaceId), entityType: "WORKSPACE", companyId: IMPLICIT_COMPANY_ID } });
  await store.put({ item: { pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE_COMPANY_POINTER", companyId: IMPLICIT_COMPANY_ID, workspaceId } });
  await store.put({ item: { ...operationKey(IMPLICIT_COMPANY_ID, workspaceId, operationId), entityType: "OPERATION", companyId: IMPLICIT_COMPANY_ID, id: operationId, workspaceId, kind: "task", workflowMode: "CHECKS", status: "RUNNING", fence: 1, dispatch: { kind: "task", payload: { workflowMode: "CHECKS", evidenceCapture: true, browserEvidence: RECIPE } } } as never });
  const operation = async () => (await store.get(operationKey(IMPLICIT_COMPANY_ID, workspaceId, operationId))) as unknown as BrowserEvidenceOperation;
  const statuses: number[] = [];
  const codes: string[] = [];
  const fetchImplementation = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as unknown;
    try {
      const answer = await handleBrowserEvidenceUpload(stores, await operation(), body);
      statuses.push(200);
      return new Response(JSON.stringify(answer), { status: 200 });
    } catch (error) {
      if (!(error instanceof AgentXError)) throw error;
      statuses.push(error.statusCode);
      codes.push(error.code);
      return new Response(JSON.stringify(errorBody(error)), { status: error.statusCode });
    }
  }) as unknown as typeof fetch;
  const invocation = { workspaceId, operationId, callbackCapability: "c".repeat(32) } as never;
  const sinks = createWorkerCallbackSinks({ controlPlaneUrl: "https://broker.test", invocation, fetchImplementation });
  const kept = async () => readBrowserEvidenceUpload(stores, { ...(await operation()), workspaceId, id: operationId });
  return { sinks, kept, statuses, codes, store, stores, operation };
}

/** The worker's side: the stage with the dispatch's fields, the real collect over a fake executor that prints the capture program's own lines (the old side takes pm2 only; the new side takes pm1 and pm2), and the sink given. */
function workerRun(payload: Record<string, unknown>, sink: (bytes: Uint8Array) => Promise<void>) {
  const plans: Array<{ side: string; statePictures: unknown }> = [];
  let swapped = false;
  const originalCode = (): OriginalCode => ({ async run(work) { swapped = true; try { return await work(); } finally { swapped = false; } } });
  const runners = {
    kind: "sandbox",
    async runProjectCommand(command: { executable: string }, signal: AbortSignal) {
      if (command.executable === "node" || command.executable === "cat") return { exitCode: command.executable === "cat" ? 1 : 0, timedOut: false, stdout: "", stderr: "" };
      return new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
    },
    sandboxName: undefined, originalCode: undefined,
  } as unknown as Parameters<typeof saveStageBrowserEvidence>[0]["runners"];
  const docker = {
    async run() { return { exitCode: 0, signal: undefined, stdout: "", stderr: "", timedOut: false } as never; },
    async execBytes(args: string[]) {
      const side = swapped ? "before" : "after";
      const plan = decodeBrowserEvidenceExecutorPlan(args.at(-1));
      plans.push({ side, statePictures: plan?.statePictures });
      const shots = (plan?.routes ?? []).map((route) => line({ t: "shot", route, ok: true, consoleErrors: 0, jpegBase64: Buffer.from(jpeg(side === "before" ? 1 : 2)).toString("base64") })).join("");
      const states = plan?.statePictures === true ? (side === "before" ? stateLine(["pm2"], DESKTOP, 11) : stateLine(["pm1"], PHONE, 22) + stateLine(["pm2"], DESKTOP, 12)) : "";
      const measures = (plan?.measures ?? []).map((measure) => line({ t: "measure", id: measure.id, policyId: "page-measure-policy/v1", viewport: DESKTOP, side: { result: "could_not_check", reason: "not_run" } })).join("");
      return { exitCode: 0, stdout: Buffer.from(line({ t: "app", status: "ready" }) + shots + measures + states), stderr: "" };
    },
  };
  const progress: string[] = [];
  const saved = saveStageBrowserEvidence({
    recipe: RECIPE, pageMeasures: payload["browserEvidencePageMeasures"] as never, statePictures: payload["browserEvidenceStatePictures"] as never, newOnlyStates: payload["browserEvidenceNewOnlyStates"] as never,
    repositories: [{ repositoryId: "demo", directory: "/work/repo/demo", baseCommitSha: "1".repeat(40) }], candidate: [{ repositoryId: "demo", treeSha: "2".repeat(40) }], rootPath: "/work", runners, sandboxName: "agentx-task-op1-abcd1234",
    dependencies: {
      testProofOriginalCode: originalCode, browserEvidenceExecutorImage: "rovara-e2e-executor:test", browserEvidenceSink: sink,
      collectBrowserEvidence: (work: BrowserEvidenceWorkInput) => collectBrowserEvidence({ ...work, keepAgentTree: undefined, changedFilesOf: async () => ["README.md"], seccompProfile: () => "/profile/executor-seccomp.json", newName: () => "rovara-be-test1" }),
    },
    discardReports: async () => undefined, docker, signal: new AbortController().signal, budgetMs: 120_000, progress: async (message: string) => { progress.push(message); },
  });
  return { saved, plans, progress };
}

const kinds = (states: ReadonlyArray<{ checks: string[]; before?: unknown }> | undefined) => (states ?? []).map((state) => [state.checks.join(","), state.before === undefined ? "new only" : "pair"]);

describe("the dispatch: the broker says it accepts new-only states, and only to a worker that can read it", () => {
  it("a new broker sends the field to a worker that lists the feature, and the real strict parse takes it", () => {
    const { payload, log } = dispatchOf("new", NEW_WORKER);
    expect(payload["browserEvidenceNewOnlyStates"]).toBe(true);
    expect(payload["browserEvidenceStatePictures"]).toBe(true);
    expect(log).toEqual([]);
    expect(invocationOf(payload).success).toBe(true);
  });

  it("the stored step never carries the field: only the dispatching broker adds it, for a worker that lists the feature, and drops whatever a stored payload had", () => {
    const stored = { workflowMode: "CHECKS", evidenceCapture: true, browserEvidence: RECIPE, ...pageMeasuresMember(RECIPE, { pageMeasures: CHECKS } as never) } as Record<string, unknown>;
    expect(stored).not.toHaveProperty("browserEvidenceNewOnlyStates");
    expect(stored["browserEvidenceStatePictures"]).toBe(true);
    const dispatch = (payload: Record<string, unknown>, features: readonly string[]) => { const sent = structuredClone(payload); withoutUnsupportedPageMeasures(sent, features, () => undefined); withNewOnlyStatesAccepted(sent, features); return sent; };
    // A new dispatching broker, a worker that lists the feature: added, and the stored payload is untouched.
    expect(dispatch(stored, NEW_WORKER)["browserEvidenceNewOnlyStates"]).toBe(true);
    expect(stored).not.toHaveProperty("browserEvidenceNewOnlyStates");
    // A worker that does not list it: not added. A stale field in a stored payload (any older build) is dropped, never sent on.
    expect(dispatch(stored, OLD_WORKER)).not.toHaveProperty("browserEvidenceNewOnlyStates");
    expect(dispatch({ ...stored, browserEvidenceNewOnlyStates: true }, OLD_WORKER)).not.toHaveProperty("browserEvidenceNewOnlyStates");
    // Not without the state pictures it is about, even for a worker that lists it.
    const { browserEvidenceStatePictures: _pictures, ...noPictures } = stored;
    void _pictures;
    expect(dispatch({ ...noPictures, browserEvidenceNewOnlyStates: true }, NEW_WORKER)).not.toHaveProperty("browserEvidenceNewOnlyStates");
    // An older dispatching broker has no such step: whatever it stores, it adds nothing (the pairing tests below send its payload as it is).
    expect(invocationOf(dispatch(stored, NEW_WORKER)).success).toBe(true);
  });

  it("old worker + new broker: the field is not sent (the strict parse of a worker that has no such field would refuse the whole step), the rest is exactly what it was, and the drop is logged", () => {
    const { payload, log } = dispatchOf("new", OLD_WORKER);
    const before = dispatchOf("old", OLD_WORKER).payload;
    expect(payload).not.toHaveProperty("browserEvidenceNewOnlyStates");
    // Byte for byte what a broker before the handshake sent that worker.
    expect(payload).toEqual(before);
    expect(log).toEqual([]);
    expect(invocationOf(payload).success).toBe(true);
    // The strict parse is what makes the drop necessary: a payload with a field a worker does not know is refused whole (here: this worker's own parse, given a field it has no member for).
    expect(invocationOf({ ...payload, browserEvidenceNewOnlyStatesTypo: true }).success).toBe(false);
  });

  it("the field never goes without the state pictures it is about: not to a worker that cannot take them, not with them dropped, and the contract refuses it alone", () => {
    for (const features of [[BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE], [BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE], [BROWSER_EVIDENCE_FEATURE]]) {
      const { payload } = dispatchOf("new", features);
      expect(payload).not.toHaveProperty("browserEvidenceNewOnlyStates");
      expect(payload).not.toHaveProperty("browserEvidenceStatePictures");
      expect(invocationOf(payload).success).toBe(true);
    }
    const { payload } = dispatchOf("new", NEW_WORKER);
    const { browserEvidenceStatePictures: _pictures, ...alone } = payload;
    void _pictures;
    expect(invocationOf(alone).success).toBe(false);
  });
});

describe("new worker + old broker: the new-only states are dropped before the first upload, and the upload goes through the old broker's strict parse", () => {
  it("uploads successfully: the pairs and every other picture are kept, with no new-only state", async () => {
    pinned.oldBroker = true;
    try {
      const { payload } = dispatchOf("old", NEW_WORKER);
      expect(payload).not.toHaveProperty("browserEvidenceNewOnlyStates");
      const world = await brokerWorld();
      const run = workerRun(payload, world.sinks.browserEvidenceSink);
      expect(await run.saved).toBe(true);
      // Both sides were asked for state pictures, as before; the drop happens in the book, after the executor answered.
      expect(run.plans.map((plan) => plan.statePictures)).toEqual([true, true]);
      expect(world.statuses.every((status) => status === 200)).toBe(true);
      const kept = await world.kept();
      expect(kept).toBeDefined();
      expect(kinds(kept?.states)).toEqual([["pm2", "pair"]]);
      expect(kept?.routes.filter((row) => row.status === "shown")).toHaveLength(1);
    } finally { pinned.oldBroker = false; }
  });

  it("the pinned old broker really does refuse a new-only state (the loss the handshake prevents): a refusal at finalize, with the upload row left open so no retry could follow", async () => {
    pinned.oldBroker = true;
    try {
      const world = await brokerWorld();
      // What a new worker sends a new broker (the field present), sent to the old one by mistake.
      const run = workerRun(dispatchOf("new", NEW_WORKER).payload, world.sinks.browserEvidenceSink);
      expect(await run.saved).toBe(false);
      expect(world.statuses.at(-1)).toBe(400);
      expect(world.codes.at(-1)).toBe("CONFIG_INVALID");
      expect(await world.kept()).toBeUndefined();
      // The row stayed open with the first bytes: another upload for this operation is refused (CALLBACK_FORBIDDEN), so a worker retry without the new-only states could not have saved the evidence.
      const other = workerRun({ ...dispatchOf("old", NEW_WORKER).payload }, world.sinks.browserEvidenceSink);
      expect(await other.saved).toBe(false);
      expect(world.codes.at(-1)).toBe("CALLBACK_FORBIDDEN");
    } finally { pinned.oldBroker = false; }
  });
});

describe("new worker + new broker, and the worker that got no handshake on a new broker", () => {
  it("keeps the new-only state beside the pair, and the broker reads both back", async () => {
    const { payload } = dispatchOf("new", NEW_WORKER);
    const world = await brokerWorld();
    const run = workerRun(payload, world.sinks.browserEvidenceSink);
    expect(await run.saved).toBe(true);
    expect(world.statuses.every((status) => status === 200)).toBe(true);
    expect(kinds((await world.kept())?.states)).toEqual([["pm1", "new only"], ["pm2", "pair"]]);
  });

  it("the broker accepts the run with the new-only states dropped too (an old worker's upload, or one whose dispatch had no field), and nothing else changes in it", async () => {
    const world = await brokerWorld();
    const run = workerRun(dispatchOf("new", OLD_WORKER).payload, world.sinks.browserEvidenceSink);
    expect(await run.saved).toBe(true);
    expect(kinds((await world.kept())?.states)).toEqual([["pm2", "pair"]]);
  });
});

describe("no change when the broker accepts, and the upload of a run with no state pictures", () => {
  it("a run with no state pictures uploads the same under either broker and either worker", async () => {
    for (const oldBroker of [false, true]) {
      pinned.oldBroker = oldBroker;
      try {
        const world = await brokerWorld();
        const payload = { workflowMode: "CHECKS", evidenceCapture: true, browserEvidence: RECIPE };
        const run = workerRun({ ...payload, browserEvidencePageMeasures: undefined }, world.sinks.browserEvidenceSink);
        expect(await run.saved).toBe(true);
        expect((await world.kept())?.states).toBeUndefined();
      } finally { pinned.oldBroker = false; }
    }
  });
});
