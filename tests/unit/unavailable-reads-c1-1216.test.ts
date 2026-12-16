// Batch C C1 (review): a read that cannot be MADE is not a read that found nothing.
//
// A reader keeps its own `catch` so that a part that does not exist reads as "missing". The same `catch` hid a storage that could not answer, so a proof read became a partial proof. Such readers now say so
// (`readUnavailable`); a read that needs every part (`readProofOfTask`) runs under `watchUnavailable` and becomes unread. General tests: the signal, every reader that gives it (and the cases that must not: absent, refused,
// malformed), the whole proof read, the stored proof's baseline key, and the card that keeps its Merge while Rovara is still checking.
import { describe, expect, it } from "vitest";
import type { ObjectStorage, OrgId, TaskViewCore } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createCompanyArtifactReader } from "../../packages/broker/src/core-host/company-artifact-reader.js";
import { readUnavailable, watchUnavailable } from "../../packages/broker/src/core/read-unavailable.js";
import { loadEvidenceBaseline, loadEvidenceRead, loadProofLedger } from "../../packages/broker/src/core/proof/evidence-keep.js";
import { alreadyFailingForResults } from "../../packages/broker/src/core/proof/verification-result.js";
import { proofInputsKeyOf } from "../../packages/broker/src/core/merge/proof-store.js";
import { withMergeAsk, mergeAskOf } from "../../packages/contracts/src/index.js";
import { personMergeView } from "../../packages/broker/src/core/merge/merge-standing.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const OWNER = "owner-a-1111";
const WORKSPACE = "ws-a-only-1";
const planKey = `private/${OWNER}/${WORKSPACE}/plan-documents/art-1.json`;
const DIGEST = "a".repeat(64);
const TASK = { ownerKey: OWNER, workspaceId: WORKSPACE, taskId: "task-1" };

/** The sources a function reports while it runs under `watchUnavailable`. */
async function sourcesOf(run: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  await watchUnavailable((source) => { seen.push(source); }, run);
  return seen;
}

describe("readUnavailable", () => {
  it("reports to the read in progress, across awaits and parallel reads, and to nothing else", async () => {
    expect(() => { readUnavailable("outside"); }).not.toThrow();
    const seen = await sourcesOf(async () => {
      await Promise.all([(async () => { await Promise.resolve(); readUnavailable("a"); })(), (async () => { await new Promise((resolve) => setTimeout(resolve, 1)); readUnavailable("b"); })()]);
    });
    expect([...seen].sort()).toEqual(["a", "b"]);
    // A second read does not see the first one's reports.
    expect(await sourcesOf(async () => undefined)).toEqual([]);
  });
  it("two watched reads running at once (two tasks in one Lambda) each see only their own reports, even through a shared pending read", async () => {
    let release!: () => void;
    const shared = new Promise<void>((resolve) => { release = resolve; });
    const first = sourcesOf(async () => { await shared; readUnavailable("first"); });
    const second = sourcesOf(async () => { await new Promise((resolve) => setTimeout(resolve, 1)); readUnavailable("second"); await shared; });
    const outside = (async () => { await shared; readUnavailable("outside"); })();
    setTimeout(release, 5);
    const [seenFirst, seenSecond] = await Promise.all([first, second, outside]);
    expect(seenFirst).toEqual(["first"]);
    expect(seenSecond).toEqual(["second"]);
  });
  it("a listener that throws never changes the reader's answer", async () => {
    const answer = await watchUnavailable(() => { throw new Error("listener"); }, async () => { readUnavailable("x"); return 7; });
    expect(answer).toBe(7);
  });
});

describe("the company artifact reader says when storage could not answer, and only then", () => {
  async function readerWith(options: { blobs?: Pick<ObjectStorage, "get">; failStore?: boolean; bytes?: Uint8Array | undefined }) {
    const store = new MemoryDocumentStore();
    await store.put({ item: { ...workspaceKey(COMPANY, WORKSPACE), entityType: "WORKSPACE", id: WORKSPACE, companyId: COMPANY, orgId: COMPANY, ownerKey: OWNER, projectName: "payments" } });
    const guarded = options.failStore === true ? new Proxy(store, { get: (target, key) => (key === "get" ? async () => { throw new Error("spent"); } : (target as unknown as Record<string, unknown>)[key as string]) }) : store;
    const blobs = options.blobs ?? { get: async () => options.bytes };
    return createCompanyArtifactReader({ blobs, store: guarded, companyId: COMPANY });
  }
  it("a store that cannot answer the workspace lookup, and an object read that fails, are reported", async () => {
    const lookup = await readerWith({ failStore: true });
    expect(await sourcesOf(async () => lookup.get(planKey, 1_000))).toEqual(["artifact_reader"]);
    const read = await readerWith({ blobs: { get: async () => { throw new Error("S3 503"); } } });
    expect(await sourcesOf(async () => read.get(planKey, 1_000))).toEqual(["artifact_reader"]);
    // The answer is what it always was: nothing.
    expect(await read.get(planKey, 1_000)).toBeUndefined();
  });
  it("a document that is not there, a key outside the company and an oversized object are answers, not failures", async () => {
    const reader = await readerWith({ bytes: undefined });
    expect(await sourcesOf(async () => reader.get(planKey, 1_000))).toEqual([]);
    expect(await sourcesOf(async () => reader.get(`private/${OWNER}/ws-of-another-company/plan-documents/art-1.json`, 1_000))).toEqual([]);
    expect(await sourcesOf(async () => reader.get("not-a-key", 1_000))).toEqual([]);
    const big = await readerWith({ bytes: new Uint8Array(50) });
    expect(await sourcesOf(async () => big.get(planKey, 10))).toEqual([]);
  });
});

describe("the evidence loaders say when the store could not answer, not when the record is absent or malformed", () => {
  const loaders = [
    { name: "proof ledger", load: (blobs: Pick<ObjectStorage, "get">) => loadProofLedger(blobs, TASK, DIGEST), source: "proof_ledger" },
    { name: "evidence pack", load: (blobs: Pick<ObjectStorage, "get">) => loadEvidenceRead(blobs, TASK, DIGEST), source: "evidence_pack" },
    { name: "evidence baseline", load: (blobs: Pick<ObjectStorage, "get">) => loadEvidenceBaseline(blobs, TASK, DIGEST), source: "evidence_baseline" },
  ];
  for (const { name, load, source } of loaders) {
    it(`${name}: a failing store is reported; absent, malformed and wrong-code records are not`, async () => {
      expect(await sourcesOf(async () => load({ get: async () => { throw new Error("spent"); } }))).toEqual([source]);
      expect(await sourcesOf(async () => load({ get: async () => undefined }))).toEqual([]);
      expect(await sourcesOf(async () => load({ get: async () => new TextEncoder().encode("{ not json") }))).toEqual([]);
      expect(await sourcesOf(async () => load({ get: async () => new TextEncoder().encode("{}") }))).toEqual([]);
      // The answer to the caller is nothing in every case.
      expect(await load({ get: async () => { throw new Error("spent"); } })).toBeUndefined();
    });
  }
});

describe("the known-failing baseline says when it could not be read", () => {
  it("a store that cannot answer is reported (and excuses nothing, as before)", async () => {
    const store = new Proxy(new MemoryDocumentStore(), { get: (target, key) => (key === "get" || key === "query" ? async () => { throw new Error("spent"); } : (target as unknown as Record<string, unknown>)[key as string]) });
    let entries: unknown;
    const seen = await sourcesOf(async () => { entries = await alreadyFailingForResults({ store, now: () => 0, env: { ROVARA_VERIFICATION_RESULTS: "1" } }, { companyId: COMPANY, project: "payments", taskId: "t" }); });
    expect(entries).toEqual([]);
    expect(seen).toEqual(["known_failing"]);
    // Switched off, there is nothing to read and nothing to report.
    expect(await sourcesOf(async () => alreadyFailingForResults({ store, now: () => 0, env: {} }, { companyId: COMPANY, project: "payments", taskId: "t" }))).toEqual([]);
  });
});

describe("the stored proof's key follows the baseline", () => {
  it("another baseline is another key, the same one the same key, and none is the key it always was", () => {
    const workflow = { revision: 3 } as never;
    expect(proofInputsKeyOf(workflow, "a")).not.toBe(proofInputsKeyOf(workflow, "b"));
    expect(proofInputsKeyOf(workflow, "a")).toBe(proofInputsKeyOf(workflow, "a"));
    expect(proofInputsKeyOf(workflow)).toBe(proofInputsKeyOf(workflow, ""));
  });
});

describe("the card that says Rovara is still checking keeps its Merge, quiet", () => {
  const core = (): TaskViewCore => ({
    stage: "pull_request", status: "needs_you", headline: "Ready to merge: review the pull request and merge it.", move: { who: "you" },
    action: { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 7, digest: "a".repeat(16) } },
    secondary: [{ id: "task.close", label: "Close the task", allowed: true }], wait: { code: "READY_TO_MERGE", role: "task owner" } as never, firstStepStarted: true,
  });
  it("Checking (no standing, or not judged) is drawn with a secondary Merge and no one press; a test review being asked still has no Merge", () => {
    const checking = withMergeAsk(core(), personMergeView(undefined).ask);
    expect(checking.action).toMatchObject({ id: "task.merge", kind: "secondary", allowed: true });
    expect(checking.mergeAsk).toMatchObject({ state: "checking", oneTap: false });
    expect(checking.headline).toMatch(/^Checking/u);
    expect(JSON.stringify(checking)).not.toContain("keepMerge");
    // The table's own "checking" (a test review is pending) is as it was: no Merge at all.
    const pending = withMergeAsk(core(), { ...mergeAskOf(undefined), state: "checking" as const, oneTap: false });
    expect(pending.action).toBeUndefined();
  });
});
