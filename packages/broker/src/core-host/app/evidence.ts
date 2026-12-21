import { workspaceKeys } from "../../core/task-flow/workspace-location.js";
// Lane L12, slice 3: proof on a laptop. When a task's checks are recorded for a candidate (a coding run's report, or a rerun of the checks), the evidence of that run is assembled and kept (Cloud's
// `keepEvidenceAfterChecks`, `aws/broker/evidence-wiring.ts`), so the proof page and the pull request have something to show:
//   - what the worker saved as `evidence-raw.json` for that operation (a rerun of the checks asks for it; a coding run saves only the tests its clean proof round reported, when it made one, and otherwise none: the pack then holds only what the broker itself knows, its own verdict for each check);
//   - the data guard (the verifier's `scanText`) looks at everything before it is kept, and again at the built pack; a pack that fails it is not kept;
//   - the pack and the output tails go to the `object-storage` point. Objects there are WRITE-ONCE: the tails are content-addressed (writing the same bytes again changes nothing), and the pack is the one object a
//     re-check of the same code replaces, with the documented opt-in (`overwrite: true` in `evidence-keep.ts`: one pack per task and candidate digest).
// It is informational: a fault or a slow store only means there is no evidence for this code. It never changes a verdict and never holds a callback longer than `EVIDENCE_KEEP_MAX_MS`.
import { scanText } from "@agentx/verifier";
import { type PageMeasureRun, type SignedInMeasureUnitRow, signedInMeasureRowsOfPack, MODEL_HOSTS_ALLOWED_BY_SETTING_SENTENCE, SANDBOX_MODEL_HOSTS_ITEM_ID, workflowSelectedChecks, TestEnvTaskPlanSchema, browserEvidenceLines, browserEvidenceOutcomeOfPack, browserEvidencePanelOf, type CheckEntry, type EvidenceNotTested, type EvidencePack, type ObjectStorage, type WorkflowSnapshot, type EvidenceBaseline, type BrowserEvidencePanel, type BrowserEvidenceCaptured, type BrowserEvidenceNotRunReason, type ReviewBrowserEvidence, pageAssertionOutcomesOfPack, signedInRowsOfPack, type BrowserEvidenceAssertionRow, type SignedInUnitRow, type ProofLedgerRecord } from "@agentx/contracts";
import type { TestProofActions } from "../../developer/test-proof-lines.js";
import { keepEvidence, loadEvidencePack, policyKindsOf, loadEvidenceBaseline, loadEvidenceRead, loadProofLedger, type KeepEvidenceResult } from "../../core/proof/evidence-keep.js";
import type { LedgerKeepInput } from "../../core/proof/proof-ledger.js";
import type { TestEnvDeps } from "../../core/test-env/deps.js";
import { taskBaselineOf } from "../../core/test-env/baseline-task.js";
import { unusedEnvironmentNote } from "../../core/test-env/unused-note.js";
import { baselineCacheEnabled } from "../../core/test-env/switch.js";
import type { TaskFlowDeps } from "../../core/task-flow/deps.js";

import { dropBrowserEvidenceUpload, readBrowserEvidenceUpload } from "../../core/proof/browser-evidence-upload.js";
import { browserPicturesOf, type ProofStatePicture } from "../../core/proof/proof-pictures.js";
import { browserStatePicturesOf, pageMeasureRunOfPack } from "../../core/proof/browser-evidence-view.js";
import type { ProofPictureInput } from "../../core/proof/proof-summary.js";
import { pageChecksDigestOfDispatch, pageMeasuresDigestOfDispatch, signedInChecksDigestOfDispatch, signedInMeasuresDigestOfDispatch, withPageChecksDigest, withPageMeasuresDigest, withSignedInDigest, withSignedInMeasuresDigest } from "../../core/proof/page-checks-digest.js";
import { readEvidenceArtifact, type EvidenceRead } from "../../core/proof/evidence-artifacts.js";
import { loadReviewBrowserEvidence } from "../../core/proof/browser-evidence-review.js";
import type { OperationRecord, TaskRecord } from "../../core/task-flow/records.js";
import { readVerifiedText } from "../../services/documents.js";

/** How long keeping evidence may hold up the worker's callback. */
export const EVIDENCE_KEEP_MAX_MS = 6_000;

export interface LocalEvidence {
  /** Keeps the evidence of a run whose checks were just recorded. Never throws; undefined when it could not even start. */
  keepAfterChecks(input: { task: TaskRecord; operation: OperationRecord; workflow: WorkflowSnapshot; candidateDigest: string; checks: readonly CheckEntry[]; dropBrowserUploadOnly?: true; browserNotRun?: BrowserEvidenceNotRunReason; ledger?: LedgerKeepInput }): Promise<KeepEvidenceResult | undefined>;
  /** The pack kept for exactly this code of this task, or undefined. */
  packOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined): Promise<EvidencePack | undefined>;
  /** TE-C1: the words of the baseline the checks of exactly this code were compared with, or undefined. */
  baselineOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined): Promise<EvidenceBaseline | undefined>;
  /** TE-H1: the task page's before and after panel for exactly this code, or undefined (no browser evidence, another candidate's, or a pack that does not read). */
  browserEvidencePanelOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined): Promise<BrowserEvidencePanel | undefined>;
  /** TE-H1: the pull request's text lines about browser evidence for exactly this code (none when there is none). Text only: never an image, an address of one or a digest. */
  browserEvidenceLinesOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined, options: { taskLink?: string | undefined }): Promise<string[]>;
  /** Rung 2: the verdicts of the plan's page assertions of exactly this code and of exactly the page checks with this digest (ids and results only), or undefined when the pack holds none for them. */
  pageAssertionsOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined, pageChecksDigest: string | undefined): Promise<BrowserEvidenceAssertionRow[] | undefined>;
  /** The pictures of the pack of exactly this code as the proof record carries them (one per page that was shown, each addressed `evidence:<sha256>`), or an empty list (none taken, another candidate's, or a pack that does not read). Read only. */
  browserPicturesOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined): Promise<ProofPictureInput[]>;
  /** PCV: the pictures of the pack of exactly this code taken after each measure visit's steps (for the picture check only), or an empty list. Read only. */
  browserStatePicturesOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined): Promise<ProofStatePicture[]>;
  /** The fixed reason the pack of exactly this code says its browser proof took no picture, or undefined (it took some, says nothing, or the pack does not read). */
  browserNotRunOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined): Promise<BrowserEvidenceNotRunReason | undefined>;
  /** ONE-PROOF-PATH P1: the ledger kept for exactly this code (one row per planned check: ran, or could not run and why), or undefined when none was kept. */
  proofLedgerOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined): Promise<ProofLedgerRecord | undefined>;
  /** BV: the measure run (typed sides only) of exactly this code and exactly the measure checks with this digest, under the default measure policy, or undefined when the pack holds none for them. */
  pageMeasureRunOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined, pageMeasuresDigest: string | undefined): Promise<PageMeasureRun | undefined>;
  /** Rung 3: the signed-in units' rows (verdicts only) of exactly this code and exactly the signed-in checks with this digest, or undefined when the pack holds none for them. */
  signedInRowsOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined, signedInChecksDigest: string | undefined): Promise<SignedInUnitRow[] | undefined>;
  /** BVW2: the signed-in measure units' rows (typed sides only) of exactly this code and exactly the signed-in measure checks with this digest, or undefined when the pack holds none for them. */
  signedInMeasureRowsOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined, measuresDigest: string | undefined): Promise<SignedInMeasureUnitRow[] | undefined>;
  /** TE-H1 stage 3: the browser evidence of exactly this code for a REVIEW (pages with before and after taken or why not, console errors, a few masked pictures), or undefined. Read only. */
  reviewBrowserEvidenceOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined): Promise<ReviewBrowserEvidence | undefined>;
  /** TE-H1: one picture of the task's current browser evidence, for the page that shows it. The caller has already checked the reader's right to the task (its company); only a picture the CURRENT pack names as a pair is returned. */
  browserEvidenceImageOf(task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string | undefined, sha256: string): Promise<EvidenceRead>;
}

/** FIX-0518: the pack's line when the owner let a project's sandboxes reach the model hosts: the fixed sentence, and the setting named (a name, never a value from the repository). */
export const MODEL_HOSTS_ALLOWED_ITEM: EvidenceNotTested = { kind: "environment", id: SANDBOX_MODEL_HOSTS_ITEM_ID, text: MODEL_HOSTS_ALLOWED_BY_SETTING_SENTENCE, reason: "sandboxModelHosts is allow in the Rovara config" };

/**
 * The run's own artifacts, offered to a reader under the names it reads them by (`private/<owner>/<workspace>/<operation>/<name>`): a reader checks an artifact is under the operation's own prefix. Only this operation's
 * rows are listed, and an object is read only through its recorded digest (`readVerifiedText`).
 */
export function operationArtifactActions(flow: { store: TaskFlowDeps["store"]; blobs: ObjectStorage }, task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "companyId">, operation: Pick<OperationRecord, "id">): Pick<TestProofActions, "artifacts" | "readArtifact"> {
  const { store, blobs } = flow;
  const rows = new Map<string, { name: string; sha256: string; objectKey: string }>();
  const prefix = `private/${task.ownerKey}/${task.workspaceId}/${operation.id}/`;
  return {
    async artifacts(workspaceId, operationId) {
      if (workspaceId !== task.workspaceId || operationId !== operation.id) return [];
      const found = await store.query({ pk: (await workspaceKeys({ store, companyId: task.companyId }, workspaceId)).workspaceKey.pk, sk: { op: "beginsWith", prefix: `ARTIFACT#${operationId}#` }, limit: 100 });
      const listed: Array<{ name: string; objectKey: string }> = [];
      for (const row of found.items) {
        if (typeof row["name"] !== "string" || typeof row["objectKey"] !== "string" || typeof row["sha256"] !== "string") continue;
        const virtual = `${prefix}${row["name"]}`;
        rows.set(virtual, { name: row["name"], sha256: row["sha256"], objectKey: row["objectKey"] });
        listed.push({ name: row["name"], objectKey: virtual });
      }
      return listed;
    },
    async readArtifact(objectKey, maxBytes) {
      const row = rows.get(objectKey);
      if (row === undefined) return "";
      const read = await readVerifiedText(blobs, row, maxBytes);
      return "text" in read ? read.text : "";
    },
  };
}

export function createLocalEvidence(options: {
  flow: Pick<TaskFlowDeps, "store" | "companyId" | "log">;
  blobs: ObjectStorage;
  /** TE-C1: the engine's own store and clock, to look a baseline row up. Absent: no baseline is ever looked at. */
  testEnv?: Pick<TestEnvDeps, "store" | "now" | "env"> | undefined;
  /** FIX-0518: whether the owner let this project's sandboxes reach the model hosts. Absent: the deny stands and the pack says nothing about it. */
  sandboxModelHostsAllowed?: ((project: string) => boolean) | undefined;
  /** TE-H1: where the browser-evidence upload's hand-off object is read from and dropped (a hosted company's evidence store refuses keys outside the evidence folders). Absent: `blobs`, as on a laptop. */
  uploadObjects?: ObjectStorage | undefined;
  /** FIX-0518 (L2): the state the task's worker machine was created with. Read first; the config setting above is only the answer when the machine cannot say (gone, Docker not answering, no machine on the record). */
  sandboxModelHostsOf?: ((machineId: string) => Promise<"denied" | "allowed" | undefined>) | undefined;
}): LocalEvidence {
  const { flow, blobs } = options;
  const log = (event: string, fields: Record<string, unknown>): void => flow.log?.({ component: "evidence", event, ...fields });
  // What applied to this task's sandboxes: the state its MACHINE was created with (a setting changed since then has not reached it). Only when the machine cannot say does the owner's setting for the task's project stand in, so the line is never left
  // out on a guess that it was denied; anything unreadable and no setting says nothing.
  const modelHostsAllowed = async (task: TaskRecord): Promise<boolean> => {
    try {
      const record = await flow.store.get((await workspaceKeys({ store: flow.store, companyId: task.companyId }, task.workspaceId)).workspaceKey);
      const machine = record?.["machine"];
      const machineId = typeof machine === "object" && machine !== null && typeof (machine as Record<string, unknown>)["machineId"] === "string" ? (machine as Record<string, string>)["machineId"] : undefined;
      if (machineId !== undefined && options.sandboxModelHostsOf !== undefined) {
        const state = await options.sandboxModelHostsOf(machineId).catch(() => undefined);
        if (state === "allowed") return true;
        if (state === "denied") return false;
      }
      return options.sandboxModelHostsAllowed !== undefined && typeof record?.["projectName"] === "string" && options.sandboxModelHostsAllowed(record["projectName"]) === true;
    } catch { return false; }
  };
  return {
    async keepAfterChecks(input) {
      const { task, operation } = input;
      let late = false;
      const actions = operationArtifactActions({ store: flow.store, blobs }, task, operation);
      const uploads = { store: flow.store, objects: options.uploadObjects ?? blobs };
      // The checks of this code were not recorded (application checks were queued instead): nothing is kept, and the run's hand-off is removed now rather than left for the bucket's rule.
      if (input.dropBrowserUploadOnly === true) { await dropBrowserEvidenceUpload(uploads, operation); return undefined; }
      const uploaded = await readBrowserEvidenceUpload(uploads, operation);
      // N3: a run that was sent no recipe because Rovara has no proven way to start the app is still SAID in the proof: one "Couldn't check" row, no pictures, no setup ask (an upload, when there is one, always wins).
      // Rung 2: the verdicts are kept with the digest of the page checks the broker itself sent this run (its dispatch record, never the worker's word); verdicts it cannot tie to the checks it sent are not kept at all.
      const browser: BrowserEvidenceCaptured | undefined = uploaded !== undefined ? withSignedInMeasuresDigest(withPageMeasuresDigest(withSignedInDigest(withPageChecksDigest(uploaded, pageChecksDigestOfDispatch(operation.dispatch.payload)), signedInChecksDigestOfDispatch(operation.dispatch.payload)), pageMeasuresDigestOfDispatch(operation.dispatch.payload)), signedInMeasuresDigestOfDispatch(operation.dispatch.payload)) : (input.browserNotRun === undefined ? undefined : { isolation: "sandbox", durationMs: 0, routes: [], notShown: [], moreNotShown: 0, notRun: input.browserNotRun });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // An approved environment the task did not use says which words apply (the pin's), instead of the generic "No approved test environment".
        const environmentNote = await unusedEnvironmentNote({ store: flow.store }, task.companyId, task.project, task.taskId);
        const run = keepEvidence({
          scan: scanText, store: { blobs }, late: () => late, log,
          actions,
        }, {
          orgId: task.companyId, task: { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, operationId: operation.id, candidateDigest: input.candidateDigest,
          checks: input.checks.filter((entry) => entry.source === "project"), policyKinds: policyKindsOf(workflowSelectedChecks(input.workflow.checkPolicy)),
          ...(await modelHostsAllowed(task) ? { extraNotTested: [MODEL_HOSTS_ALLOWED_ITEM] } : {}),
          ...(environmentNote === undefined ? {} : { environmentNote }),
          // TE-C1: the candidates THIS operation's plan carried (read from the plan the broker stored with the operation, never from the worker), when the switch is on.
          ...baselineInput(options.testEnv, task.companyId, task.project, task.taskId, () => operation.dispatch.payload["testEnvironment"]),
          // TE-H1: what this operation's browser-evidence upload held (none unless the run was asked for it and uploaded), read with the operation's own workspace and id.
          ...(browser === undefined ? {} : { browserEvidence: browser }),
          // ONE-PROOF-PATH P1: the rows the broker knows of the plan's checks; the keeper adds the worker's pack under them and keeps the ledger beside the pack.
          ...(input.ledger === undefined ? {} : { ledger: input.ledger }),
        });
        const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => { late = true; resolve(undefined); }, EVIDENCE_KEEP_MAX_MS); timer.unref(); });
        return await Promise.race([run, timeout]);
      } finally {
        clearTimeout(timer);
        // The pictures were decoded into memory before anything above ran, so the hand-off object is not needed whatever happened (the keeper stored them, refused them, or something before it threw). Best effort: the drop never throws.
        if (uploaded !== undefined) await dropBrowserEvidenceUpload(uploads, operation);
      }
    },
    packOf: (task, candidateDigest) => loadEvidencePack(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest),
    reviewBrowserEvidenceOf: (task, candidateDigest) => loadReviewBrowserEvidence(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest),
    baselineOf: (task, candidateDigest) => loadEvidenceBaseline(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest),
    async browserEvidencePanelOf(task, candidateDigest) {
      const read = await loadEvidenceRead(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest);
      return read?.status === "v2" ? browserEvidencePanelOf(browserEvidenceOutcomeOfPack(read.pack, candidateDigest)) : undefined;
    },
    async browserEvidenceLinesOf(task, candidateDigest, linesOptions) {
      const read = await loadEvidenceRead(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest);
      return read?.status === "v2" ? browserEvidenceLines(browserEvidenceOutcomeOfPack(read.pack, candidateDigest), linesOptions) : [];
    },
    async pageAssertionsOf(task, candidateDigest, pageChecksDigest) {
      const read = await loadEvidenceRead(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest);
      return read?.status === "v2" ? pageAssertionOutcomesOfPack(read.pack, candidateDigest, pageChecksDigest) : undefined;
    },
    async browserPicturesOf(task, candidateDigest) {
      const read = await loadEvidenceRead(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest);
      return browserPicturesOf(read, candidateDigest);
    },
    async browserStatePicturesOf(task, candidateDigest) {
      const read = await loadEvidenceRead(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest);
      return browserStatePicturesOf(read, candidateDigest);
    },
    async browserNotRunOf(task, candidateDigest) {
      const read = await loadEvidenceRead(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest);
      const outcome = read?.status === "v2" ? browserEvidenceOutcomeOfPack(read.pack, candidateDigest) : undefined;
      return outcome !== undefined && outcome.routes.length === 0 ? outcome.notRun : undefined;
    },
    proofLedgerOf: (task, candidateDigest) => loadProofLedger(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest),
    async pageMeasureRunOf(task, candidateDigest, pageMeasuresDigest) {
      const read = await loadEvidenceRead(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest);
      return pageMeasureRunOfPack(read, candidateDigest, pageMeasuresDigest);
    },
    async signedInRowsOf(task, candidateDigest, signedInChecksDigest) {
      const read = await loadEvidenceRead(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest);
      return read?.status === "v2" ? signedInRowsOfPack(read.pack, candidateDigest, signedInChecksDigest) : undefined;
    },
    async signedInMeasureRowsOf(task, candidateDigest, measuresDigest) {
      const read = await loadEvidenceRead(blobs, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, candidateDigest);
      return read?.status === "v2" ? signedInMeasureRowsOfPack(read.pack, candidateDigest, measuresDigest) : undefined;
    },
    async browserEvidenceImageOf(task, candidateDigest, sha256) {
      const owner = { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId };
      const read = await loadEvidenceRead(blobs, owner, candidateDigest);
      return readEvidenceArtifact({ store: { blobs }, authorize: async () => ({ ...owner, candidateDigest, view: undefined, ...(read?.status === "v2" ? { v2Pack: read.pack } : {}) }) }, sha256);
    },
  };
}

/** The keeper's baseline input for an operation whose stored plan offered candidates; nothing (so the keeper looks at no claim, and the operation's plan is not even read) when the switch is off, the plan is not readable or it offered none. */
function baselineInput(testEnv: Pick<TestEnvDeps, "store" | "now" | "env"> | undefined, companyId: string, project: string, taskId: string, storedPlan: () => unknown): { baseline?: ReturnType<typeof taskBaselineOf> } {
  if (testEnv === undefined || !baselineCacheEnabled(testEnv.env ?? process.env)) return {};
  const plan = TestEnvTaskPlanSchema.safeParse(storedPlan());
  if (!plan.success) return {};
  const baseline = taskBaselineOf(testEnv, { orgId: companyId, project, taskId, plan: plan.data });
  return baseline === undefined ? {} : { baseline };
}

