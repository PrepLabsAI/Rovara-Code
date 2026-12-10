// TE-H1 stage 3: the browser evidence a REVIEW is given. A deliberate read of the task's CURRENT v2 pack's browser-evidence check (not the version 1 view the reviewers' check summary reads, which leaves the `visual` check out so a
// picture never reads as a passed check): per page, before and after taken or the fixed words of why not, the console errors before and after, and the masked pictures as the store holds them for up to three pages, within a fixed
// room. Evidence of how a page looked: it is never a check, never proof, and a reviewer is told so (worker side). Read only, best effort: a fault, another candidate's pack, no browser evidence, a picture the store no longer
// holds or one that fails its own digest, kind or size check, is simply not in the answer. Never throws.
import { createHash } from "node:crypto";
import { browserEvidenceReviewPages, REVIEW_BROWSER_IMAGE_PAGES_MAX, REVIEW_BROWSER_IMAGES_MAX_BYTES, ReviewBrowserEvidenceSchema, type ArtifactRef, type ReviewBrowserEvidence } from "@agentx/contracts";
import type { EvidenceBlobStore } from "./evidence-blob-store.js";
import { evidenceArtifactKey, evidenceBytesAreKind } from "./evidence-artifacts.js";
import { loadEvidenceRead } from "./evidence-keep.js";

type Owner = { ownerKey: string; workspaceId: string; taskId: string };

/** One stored picture, only when the store holds exactly the bytes its ref names (digest, size, JPEG). */
async function pictureOf(blobs: Pick<EvidenceBlobStore, "get">, owner: Owner, ref: ArtifactRef): Promise<Uint8Array | undefined> {
  try {
    const bytes = await blobs.get(evidenceArtifactKey(owner.ownerKey, owner.workspaceId, owner.taskId, ref.sha256), ref.bytes);
    if (bytes === undefined || bytes.byteLength !== ref.bytes || createHash("sha256").update(bytes).digest("hex") !== ref.sha256 || !evidenceBytesAreKind("jpeg", bytes)) return undefined;
    return bytes;
  } catch { return undefined; }
}

export async function loadReviewBrowserEvidence(blobs: Pick<EvidenceBlobStore, "get">, task: Owner, candidateDigest: string | undefined): Promise<ReviewBrowserEvidence | undefined> {
  try {
    const read = await loadEvidenceRead(blobs, task, candidateDigest);
    if (read?.status !== "v2") return undefined;
    const found = browserEvidenceReviewPages(read.pack, candidateDigest);
    if (found === undefined) return undefined;
    const owner = { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId };
    // The after picture of each of the first pages that have pictures, then their before pictures, while the room lasts: a picture that does not fit is left out, never cut.
    const shown = found.pages.filter((page) => page.status === "shown" && page.before !== undefined && page.after !== undefined).slice(0, REVIEW_BROWSER_IMAGE_PAGES_MAX);
    const wanted = [...shown.map((page) => ({ route: page.route, side: "after" as const, ref: page.after! })), ...shown.map((page) => ({ route: page.route, side: "before" as const, ref: page.before! }))];
    const images: NonNullable<ReviewBrowserEvidence["images"]> = [];
    let room = REVIEW_BROWSER_IMAGES_MAX_BYTES;
    for (const item of wanted) {
      if (item.ref.bytes > room) continue;
      const bytes = await pictureOf(blobs, owner, item.ref);
      if (bytes === undefined) continue;
      room -= bytes.byteLength;
      images.push({ route: item.route, side: item.side, jpegBase64: Buffer.from(bytes).toString("base64") });
    }
    const part = { ...(found.notRun === undefined ? {} : { notRun: found.notRun }), pages: found.pages.map(({ route, status, note, consoleErrors }) => ({ route, status, ...(note === undefined ? {} : { note }), ...(consoleErrors === undefined ? {} : { consoleErrors }) })), ...(images.length === 0 ? {} : { images }) };
    const checked = ReviewBrowserEvidenceSchema.safeParse(part);
    return checked.success ? checked.data : undefined;
  } catch { return undefined; }
}
