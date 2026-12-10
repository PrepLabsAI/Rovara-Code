// TE-H1 stage 3: the browser evidence a REVIEW is given. A deliberate read of the v2 pack's `visual` check (not the version 1 view, which leaves it out so a picture never reads as a passed check): per page, before and
// after taken or the fixed words of why not, the console errors before and after, and masked pictures for up to three pages within a fixed room. Read from a pack the keeper really wrote.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  REVIEW_BROWSER_IMAGES_MAX_BASE64, REVIEW_BROWSER_IMAGES_MAX_BYTES, REVIEW_BROWSER_IMAGE_PAGES_MAX, REVIEW_BROWSER_PAGES_MAX, WORKFLOW_REVIEW_CHECK_OUTPUT_MAX_CHARS, WORKFLOW_REVIEW_REQUEST_MAX_CHARS, ReviewBrowserEvidenceSchema, WorkflowReviewContextSchema, browserEvidenceReviewPages, type BrowserEvidenceCaptured, type CheckEntry, type EvidencePackV2,
} from "../../packages/contracts/src/index.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createDocumentEvidenceBlobStore } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { evidenceArtifactKey } from "../../packages/broker/src/core/proof/evidence-artifacts.js";
import { evidencePackKey, keepEvidence, loadEvidencePack, type KeepEvidenceDeps } from "../../packages/broker/src/core/proof/evidence-keep.js";
import { loadReviewBrowserEvidence } from "../../packages/broker/src/core/proof/browser-evidence-review.js";
import { scanTextForTests } from "../support/evidence-scan.js";

const DIGEST = "c".repeat(64);
const TASK = { ownerKey: "owner-1", workspaceId: "ws-1", taskId: "task-1" };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jpeg = (seed: string, size = 500) => { const digest = createHash("sha256").update(seed).digest(); const bytes = new Uint8Array(size); bytes.set([0xff, 0xd8, 0xff]); for (let index = 3; index < size; index += 1) bytes[index] = digest[index % 32]!; return bytes; };
const shot = (seed: string, size = 500) => ({ bytes: jpeg(seed, size), sha256: sha(jpeg(seed, size)) });
const entry = (id: string, label: string): CheckEntry => ({ id, label, source: "project", before: "passed", after: "passed", class: "passing", output: "", durationMs: 700, exitCode: 0 });

function world() {
  const blobs = createDocumentEvidenceBlobStore(new MemoryDocumentStore(), { companyId: "org_00000000000000000000" });
  const actions: KeepEvidenceDeps["actions"] = { async artifacts() { return []; }, async readArtifact() { return ""; } };
  const deps = { scan: scanTextForTests, actions, store: { blobs } } satisfies KeepEvidenceDeps;
  return { deps, blobs };
}
const keep = (w: ReturnType<typeof world>, browserEvidence: BrowserEvidenceCaptured | undefined) => keepEvidence(w.deps, { orgId: "org-a", task: TASK, operationId: "op-1", candidateDigest: DIGEST, checks: [entry("readiness:0", "pytest -q")], ...(browserEvidence === undefined ? {} : { browserEvidence }) });
const storedPack = async (w: ReturnType<typeof world>) => JSON.parse(Buffer.from((await w.blobs.get(evidencePackKey(TASK, DIGEST), 4_194_304))!).toString("utf8")) as EvidencePackV2;
const captured = (routes: BrowserEvidenceCaptured["routes"], over: Partial<BrowserEvidenceCaptured> = {}): BrowserEvidenceCaptured => ({ isolation: "sandbox", durationMs: 3_000, notShown: [], moreNotShown: 0, routes, ...over });
const shown = (route: string, seed: string, errors: { before: number; after: number }, size = 500) => ({ route, status: "shown" as const, before: shot(`${seed}1`, size), after: shot(`${seed}2`, size), consoleErrors: errors });

describe("the pack's browser-evidence check carries the console error counts", () => {
  it("one measure per shown page: the page, console errors, before as base and after as head; the check stays neutral (a picture is not a pass)", async () => {
    const w = world();
    await keep(w, captured([shown("/checkout", "a", { before: 1, after: 3 })]));
    const check = (await storedPack(w)).checks.find((item) => item.id === "browser_evidence");
    expect(check).toMatchObject({ kind: "visual", class: "not_rerun", runBy: "rovara" });
    expect(check?.measures).toEqual([{ name: "/checkout", unit: "console errors", base: 1, head: 3, direction: "down_good" }]);
  });
});

describe("reading the browser evidence for a review", () => {
  it("lists each page with before and after taken or why not, the console errors before and after, and the pictures: after first, then before", async () => {
    const w = world();
    await keep(w, captured([shown("/checkout", "a", { before: 1, after: 3 }), { route: "/settings", status: "not_run", reason: "page_did_not_load" }], { notShown: [{ route: "/orders/[id]", reason: "dynamic_route" }] }));
    const evidence = await loadReviewBrowserEvidence(w.blobs, TASK, DIGEST);
    expect(evidence?.pages).toEqual([
      { route: "/checkout", status: "shown", consoleErrors: { before: 1, after: 3 } },
      { route: "/settings", status: "not_run", note: "Not run: the page did not load" },
      { route: "/orders/[id]", status: "not_run", note: expect.stringMatching(/^Not shown: /u) as string },
    ]);
    expect(evidence?.images?.map((image) => `${image.route} ${image.side}`)).toEqual(["/checkout after", "/checkout before"]);
    // The pictures are the stored bytes themselves (the masks were applied before they were stored), as base64.
    expect(Buffer.from(evidence!.images![0]!.jpegBase64, "base64").equals(Buffer.from(shot("a2").bytes))).toBe(true);
    expect(Buffer.from(evidence!.images![1]!.jpegBase64, "base64").equals(Buffer.from(shot("a1").bytes))).toBe(true);
    expect(ReviewBrowserEvidenceSchema.safeParse(evidence).success).toBe(true);
    expect(WorkflowReviewContextSchema.safeParse({ browserEvidence: evidence }).success).toBe(true);
    // Nothing the review is given names a digest or an address of a picture.
    expect(JSON.stringify(evidence)).not.toMatch(/sha256|private\//u);
  });

  it("says why nothing ran when the whole run did not", async () => {
    const w = world();
    await keep(w, captured([], { notRun: "app_did_not_start" }));
    expect(await loadReviewBrowserEvidence(w.blobs, TASK, DIGEST)).toEqual({ notRun: "Not run: the app did not start", pages: [] });
  });

  it("takes pictures of at most three pages, and never more than the room: a picture that does not fit is left out, the pages stay", async () => {
    const w = world();
    // Five shown pages with 70 000-byte pictures: the room (150 000) holds two of them.
    await keep(w, captured(["/a", "/b", "/c", "/d", "/e"].map((route, index) => shown(route, String(index), { before: 0, after: 0 }, 70_000))));
    const evidence = await loadReviewBrowserEvidence(w.blobs, TASK, DIGEST);
    expect(evidence?.pages.map((page) => page.route)).toEqual(["/a", "/b", "/c", "/d", "/e"]);
    const taken = evidence?.images ?? [];
    expect(taken.reduce((sum, image) => sum + Buffer.from(image.jpegBase64, "base64").byteLength, 0)).toBeLessThanOrEqual(REVIEW_BROWSER_IMAGES_MAX_BYTES);
    expect(taken).toHaveLength(2);
    expect(new Set(taken.map((image) => image.route)).size).toBeLessThanOrEqual(REVIEW_BROWSER_IMAGE_PAGES_MAX);
    expect(taken.map((image) => image.side)).toEqual(["after", "after"]);
  });

  it("leaves a picture out when the store holds other bytes under its address, and keeps the page", async () => {
    const w = world();
    await keep(w, captured([shown("/checkout", "a", { before: 0, after: 2 })]));
    const afterKey = evidenceArtifactKey(TASK.ownerKey, TASK.workspaceId, TASK.taskId, shot("a2").sha256);
    await w.blobs.put(afterKey, jpeg("z"), { contentType: "image/jpeg", metadata: { kind: "jpeg" }, retention: "evidence-std" }, { overwrite: true });
    const beforeKey = evidenceArtifactKey(TASK.ownerKey, TASK.workspaceId, TASK.taskId, shot("a1").sha256);
    expect(beforeKey).not.toBe(afterKey);
    const evidence = await loadReviewBrowserEvidence(w.blobs, TASK, DIGEST);
    expect(evidence?.pages).toEqual([{ route: "/checkout", status: "shown", consoleErrors: { before: 0, after: 2 } }]);
    expect(evidence?.images?.map((image) => image.side)).toEqual(["before"]);
  });

  it("gives nothing for another candidate's code, a pack with no browser evidence, a version 1 pack, or no pack", async () => {
    const w = world();
    await keep(w, captured([shown("/checkout", "a", { before: 0, after: 0 })]));
    expect(await loadReviewBrowserEvidence(w.blobs, TASK, "d".repeat(64))).toBeUndefined();
    expect(await loadReviewBrowserEvidence(w.blobs, { ...TASK, taskId: "other" }, DIGEST)).toBeUndefined();
    expect(await loadReviewBrowserEvidence(w.blobs, TASK, undefined)).toBeUndefined();
    const plain = world();
    await keep(plain, undefined);
    expect(await loadReviewBrowserEvidence(plain.blobs, TASK, DIGEST)).toBeUndefined();
  });

  it("an older pack with no counts still lists its pages, without counts", async () => {
    const w = world();
    await keep(w, captured([shown("/checkout", "a", { before: 1, after: 3 })]));
    const pack = await storedPack(w);
    const older = { ...pack, checks: pack.checks.map((check) => (check.id === "browser_evidence" ? (({ measures: _measures, ...rest }) => (void _measures, rest))(check) : check)) };
    expect(browserEvidenceReviewPages(older as never, DIGEST)?.pages).toEqual([expect.objectContaining({ route: "/checkout", status: "shown" })]);
    expect(browserEvidenceReviewPages(older as never, DIGEST)?.pages[0]).not.toHaveProperty("consoleErrors");
  });

  it("the version 1 view the review summary reads still leaves the visual check out: a picture is never a passed check", async () => {
    const w = world();
    await keep(w, captured([shown("/checkout", "a", { before: 0, after: 1 })]));
    const view = await loadEvidencePack(w.blobs, TASK, DIGEST);
    expect(JSON.stringify(view)).not.toContain("browser_evidence");
    expect(JSON.stringify(view)).not.toContain("console errors");
  });
});

// The review's dispatch (prompt and payload) is stored inline in the operation row, one DynamoDB item (400 KB), and the delivery-time drop runs only after that put: so the pictures are bounded when the context is accepted, not
// when it is sent (the whole dispatch is bounded in start.ts, see review-browser-evidence-accept-1210.test.ts).
describe("the review context stays small enough to store", () => {
  const delivered = 350_000;
  it("the room for pictures is 150 000 raw bytes, 200 000 base64 characters", () => {
    expect(REVIEW_BROWSER_IMAGES_MAX_BYTES).toBe(150_000);
    expect(REVIEW_BROWSER_IMAGES_MAX_BASE64).toBe(200_000);
  });

  it("a worst-case allowed picture set with a maximal review context serialises under 350 000 bytes, and one more picture character is refused", () => {
    const route = `/${"r".repeat(70)}`;
    const per = REVIEW_BROWSER_IMAGES_MAX_BASE64 / (REVIEW_BROWSER_IMAGE_PAGES_MAX * 2);
    const images = Array.from({ length: REVIEW_BROWSER_IMAGE_PAGES_MAX * 2 }, (_unused, index) => ({ route: `${route}${String(index % REVIEW_BROWSER_IMAGE_PAGES_MAX)}`, side: index < REVIEW_BROWSER_IMAGE_PAGES_MAX ? "after" as const : "before" as const, jpegBase64: "A".repeat(per) }));
    const pages = Array.from({ length: REVIEW_BROWSER_PAGES_MAX }, (_unused, index) => ({ route: `${route}${String(index)}`, status: "not_run" as const, note: "N".repeat(160), consoleErrors: { before: 1_000_000, after: 1_000_000 } }));
    const browserEvidence = { notRun: "R".repeat(160), pages, images };
    const context = {
      request: "q".repeat(WORKFLOW_REVIEW_REQUEST_MAX_CHARS), checkOutput: "c".repeat(WORKFLOW_REVIEW_CHECK_OUTPUT_MAX_CHARS),
      earlier: Array.from({ length: 20 }, () => ({ role: "CRITIC" as const, text: "e".repeat(600), file: "f".repeat(500), line: 10_000_000 })),
      browserEvidence,
    };
    const parsed = WorkflowReviewContextSchema.safeParse(context);
    expect(parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`)).toEqual([]);
    // Counted as a JSON body, twice over to be safe against the stored copies being wrapped: one copy is what must stay under the bound.
    expect(Buffer.byteLength(JSON.stringify(context), "utf8")).toBeLessThan(delivered);
    expect(Buffer.byteLength(JSON.stringify(context), "utf8")).toBeGreaterThan(REVIEW_BROWSER_IMAGES_MAX_BASE64);
    const over = { ...browserEvidence, images: [...images.slice(0, -1), { ...images.at(-1)!, jpegBase64: "A".repeat(per + 4) }] };
    expect(ReviewBrowserEvidenceSchema.safeParse(over).success).toBe(false);
  });

  it("the broker's read never takes pictures past the room, whatever the store holds", async () => {
    const w = world();
    await keep(w, captured(["/a", "/b", "/c"].map((route, index) => shown(route, String(index), { before: 0, after: 0 }, 60_000))));
    const evidence = await loadReviewBrowserEvidence(w.blobs, TASK, DIGEST);
    const raw = (evidence?.images ?? []).reduce((sum, image) => sum + Buffer.from(image.jpegBase64, "base64").byteLength, 0);
    expect(raw).toBeLessThanOrEqual(REVIEW_BROWSER_IMAGES_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(evidence), "utf8")).toBeLessThan(delivered);
    // Two 60 000-byte pictures fit; the third does not, and its page stays listed.
    expect(evidence?.images).toHaveLength(2);
    expect(evidence?.pages).toHaveLength(3);
  });
});
