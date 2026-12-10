// The task read's `evidence` member on the hosted core (TE-H1): the evidence view of the code now on the task, present ONLY when the current pack holds browser-evidence pictures (their `browser` rows, `packWithBrowserPairs`). Each link is
// checked against the store (`statesOf`: available only while the store holds a file of the pack's size and digest, expired or withheld otherwise) and its address is the evidence file route's, which serves a picture only while this
// same view names it for the current pack. The caller decides who may see it (the read rule's `codeDetails`: the pictures are code-derived) and leaves a script token out; this file holds no access rule of its own.
import { type EvidenceView, type ObjectStorage } from "@agentx/contracts";
import { loadEvidenceRead } from "../core/proof/evidence-keep.js";
import { packWithBrowserPairs } from "../core/proof/browser-evidence-view.js";
import { evidenceViewOf } from "../core/proof/evidence-pack.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import { hostedEvidenceBlobs } from "./hosted-evidence.js";
import { linkedRefs, statesOf } from "./task-checks-routes.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";

/**
 * The evidence view for the task's current code when it carries browser-evidence pictures; undefined for anything else (no pack, another code's, no pictures, a pack that does not read, a store that cannot answer). Never throws.
 * `mayShow` is the caller's access decision, asked ONLY once a pack with pictures is known (so the web app's polling of a task with none pays one pack read and no access lookup); anything but `true` (a refusal or a fault) leaves it out.
 */
export async function taskEvidenceViewOf(flow: Pick<TaskFlowDeps, "store" | "companyId">, blobs: ObjectStorage, record: TaskRecord, mayShow?: () => Promise<boolean>): Promise<EvidenceView | undefined> {
  try {
    const digest = record.workflow?.candidate?.digest;
    if (digest === undefined) return undefined;
    const evidence = hostedEvidenceBlobs({ blobs, store: flow.store, companyId: flow.companyId });
    const read = await loadEvidenceRead(evidence, { ownerKey: record.ownerKey, workspaceId: record.workspaceId, taskId: record.taskId }, digest);
    const merged = packWithBrowserPairs(read, digest);
    if (merged === undefined || merged.browserRows === 0) return undefined;
    if (mayShow !== undefined && (await mayShow()) !== true) return undefined;
    const states = await statesOf(evidence, record, linkedRefs(merged.pack));
    return evidenceViewOf(merged.pack, record.taskId, (ref) => states.get(ref.sha256) ?? "withheld");
  } catch {
    return undefined;
  }
}
