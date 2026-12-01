// PR-SYNC-2: the one line a pull request's card says about keeping it up to date with its base (`branchStatusOf`), the notes beside the tracking row it is read from (branch-note.ts), and the two changes the deciders got
// ("Update now" is a standing ask that is also the go-ahead of a conflict under suggest; the deciders say why an update was held). The route is tested in hosted-merge-routes.test.ts.
import { describe, expect, it } from "vitest";
import { type MergeTrackingItem, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { HOLD_LINES, MAY_NEED_NEW_APPROVAL_WORDS, NEEDS_NEW_APPROVAL_WORDS, branchStatusOf, type BranchStatusWorkflow } from "../../packages/broker/src/core/branch-sync/branch-status.js";
import { cleanFileName, noteConflictFiles, noteOf, parseBranchNotes, readBranchNotes, updateBranchNote, type BranchNote } from "../../packages/broker/src/core/branch-sync/branch-note.js";
import { decideBranchSync, decideConflict } from "../../packages/broker/src/core/branch-sync/branch-sync.js";
import { dismissesStaleInBase } from "../../packages/broker/src/github-check-facts.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const TASK = "00000000-0000-4000-8000-0000000000a1";
const HEAD = "a".repeat(40);
const item = (over: Partial<MergeTrackingItem> = {}): MergeTrackingItem => ({
  orgId: ORG, taskId: TASK, repositoryId: "payments", number: 7, version: 1, headSha: HEAD, draft: false, state: "open", baseBranch: "main", ci: "passing", ciBasis: "required", checksEverSeen: true,
  failingChecks: [], review: "requested", branch: "behind", headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-11-30", count: 0 }, decisionDigest: "d".repeat(64), observedAt: "2026-11-30T12:00:00.000Z", ...over,
});
const note = (over: Partial<BranchNote> = {}): BranchNote => ({ repositoryId: "payments", number: 7, head: HEAD, ...over });
const waiting: BranchStatusWorkflow = { stage: "WAIT_FOR_MERGE", state: "WAITING" };
const status = (over: Partial<MergeTrackingItem> = {}, workflow: BranchStatusWorkflow | undefined = waiting, n?: BranchNote) => branchStatusOf({ item: item(over), workflow, note: n });

describe("the words on the pull request card", () => {
  it("says Up to date, and says nothing for a branch that is not read yet or a pull request that is not open", () => {
    expect(status({ branch: "up_to_date" })).toEqual({ kind: "up_to_date", text: "Up to date with main", updateNow: false });
    expect(status({ branch: "unknown" })).toBeUndefined();
    expect(status({ state: "merged", branch: "up_to_date" })).toBeUndefined();
    expect(status({ state: "closed" })).toBeUndefined();
  });

  it("counts the commits behind, and says Rovara updates it when you merge (and offers Update now)", () => {
    expect(status({}, waiting, note({ behindBy: 4, required: true }))).toEqual({ kind: "behind", text: "4 commits behind main. Rovara updates it when you merge.", updateNow: true });
    expect(status({}, waiting, note({ behindBy: 1, required: true }))?.text).toBe("1 commit behind main. Rovara updates it when you merge.");
  });

  it("says nothing about updating, and offers no button, where whether the base needs the branch up to date is not known (no note for this head)", () => {
    expect(status({}, waiting, undefined)).toEqual({ kind: "behind", text: "Behind main.", updateNow: false });
    expect(status({}, waiting, note({ behindBy: 3 }))).toEqual({ kind: "behind", text: "3 commits behind main.", updateNow: false });
  });

  it("does not say Rovara updates it when the base does not need the branch up to date, and does not offer Update now", () => {
    expect(status({}, waiting, note({ behindBy: 2, required: false }))).toEqual({ kind: "behind", text: "2 commits behind main. It can merge as it is.", updateNow: false });
  });

  it("says Conflicts, Fixing now, and warns that updating will need a new approval only when a person's approval stands", () => {
    expect(status({ branch: "conflicted" })).toEqual({ kind: "conflict_fixing", text: "Conflicts with main. Fixing now.", updateNow: false });
    expect(status({ branch: "conflicted", review: "approved" })?.text).toBe(`Conflicts with main. Fixing now. ${NEEDS_NEW_APPROVAL_WORDS}`);
    expect(NEEDS_NEW_APPROVAL_WORDS).toBe("Updating will need a new approval.");
    // No approval stands: nothing to lose, nothing said.
    expect(status({ review: "requested" }, waiting, note({ behindBy: 2, required: true }))?.text).not.toContain("approval");
  });

  it("warns that a clean update may need a new approval when the base dismisses approvals on new commits, or when that is not known; not when it is known not to", () => {
    const behind = (dismissesStale: boolean | undefined, over: Partial<MergeTrackingItem> = {}) => status({ review: "approved", ...over }, waiting, note({ behindBy: 2, required: true, ...(dismissesStale === undefined ? {} : { dismissesStale }) }));
    expect(MAY_NEED_NEW_APPROVAL_WORDS).toBe("Updating may need a new approval.");
    expect(behind(true)?.text).toBe(`2 commits behind main. Rovara updates it when you merge. ${MAY_NEED_NEW_APPROVAL_WORDS}`);
    expect(behind(undefined)?.text, "not known: the safe side").toBe(`2 commits behind main. Rovara updates it when you merge. ${MAY_NEED_NEW_APPROVAL_WORDS}`);
    expect(behind(false)?.text, "known not to dismiss").toBe("2 commits behind main. Rovara updates it when you merge.");
    expect(behind(true, { review: "requested" })?.text, "no approval stands").not.toContain("approval");
    // The same warning on the update under way and on a held update, never twice on a conflict (which says it will).
    const marker = { ...waiting, state: "RUNNING" as const, branchSync: { repositoryId: "payments", number: 7, expectedHeadCommit: HEAD, reason: "behind" as const } };
    expect(status({ review: "approved" }, marker, note({ dismissesStale: true }))?.text).toBe(`Updating the branch with main now. ${MAY_NEED_NEW_APPROVAL_WORDS}`);
    expect(status({ review: "approved" }, waiting, note({ required: true, hold: "idle", dismissesStale: undefined }))?.text).toBe(`Paused: no activity for 3 days. ${MAY_NEED_NEW_APPROVAL_WORDS}`);
    expect(status({ review: "approved", branch: "conflicted" }, waiting, note({ dismissesStale: true }))?.text).toBe(`Conflicts with main. Fixing now. ${NEEDS_NEW_APPROVAL_WORDS}`);
    expect(parseBranchNotes([{ repositoryId: "a", number: 1, head: "h", dismissesStale: true }, { repositoryId: "a", number: 2, head: "h", dismissesStale: "yes" }])).toEqual([{ repositoryId: "a", number: 1, head: "h", dismissesStale: true }, { repositoryId: "a", number: 2, head: "h" }]);
  });

  it("says a running update: the conflict fix, or the merge of the base", () => {
    const marker = (reason: "behind" | "conflict") => ({ ...waiting, state: "RUNNING" as const, branchSync: { repositoryId: "payments", number: 7, expectedHeadCommit: HEAD, reason } });
    expect(status({ branch: "conflicted" }, marker("conflict"))?.kind).toBe("conflict_fixing");
    expect(status({ branch: "conflicted" }, { ...waiting, fixSource: "conflict" })?.text).toBe("Conflicts with main. Fixing now.");
    expect(status({}, marker("behind"))).toEqual({ kind: "updating", text: "Updating the branch with main now.", updateNow: false });
    // An update running for another pull request of the task is not this one's.
    expect(status({ number: 9 }, marker("behind"), note({ number: 9, behindBy: 3, required: true }))?.kind).toBe("behind");
  });

  it("names the conflicting files when the conflict rounds are used up and it needs a person", () => {
    const stopped: BranchStatusWorkflow = { stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: "The branch still conflicts with main after 2 tries. Resolve it on GitHub or close the task." };
    expect(status({ branch: "conflicted" }, stopped, note({ files: ["a.ts", "b.ts"], fileCount: 2 }))).toEqual({ kind: "conflict_needs_you", text: "Conflicts with main in 2 files. Needs you: a.ts, b.ts.", updateNow: false });
    expect(status({ branch: "conflicted" }, stopped, note({ files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"], fileCount: 8 }))?.text).toBe("Conflicts with main in 8 files. Needs you: a.ts, b.ts, c.ts, d.ts, e.ts and 3 more.");
    expect(status({ branch: "conflicted" }, stopped, note({ files: ["only.ts"], fileCount: 1 }))?.text).toBe("Conflicts with main in 1 file. Needs you: only.ts.");
    expect(status({ branch: "conflicted" }, stopped)?.text).toBe("Conflicts with main. Needs you: resolve it on GitHub.");
    // The files of another head are not this head's.
    expect(branchStatusOf({ item: item({ branch: "conflicted" }), workflow: stopped, note: note({ head: "b".repeat(40), files: ["a.ts"], fileCount: 1 }) })?.text).toBe("Conflicts with main. Needs you: resolve it on GitHub.");
  });

  it("says that Rovara waits for a go-ahead under suggest, and offers Update now there", () => {
    const asked: BranchStatusWorkflow = { stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: "This pull request conflicts with main. Fix it?" };
    expect(status({ branch: "conflicted", review: "approved" }, asked)).toEqual({ kind: "conflict_go_ahead", text: `Conflicts with main. Rovara waits for your go-ahead to fix it. ${NEEDS_NEW_APPROVAL_WORDS}`, updateNow: true });
  });

  it("says each stop that is a person's", () => {
    const blocked = (blockReason: string): BranchStatusWorkflow => ({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason });
    expect(status({}, blocked("The base branch changed CI workflow files, which Rovara can't push. Update the branch on GitHub."))).toMatchObject({ kind: "needs_you", updateNow: false });
    expect(status({}, blocked("Rovara couldn't bring the branch up to date: the merge did not go through. Update it on GitHub."))).toMatchObject({ kind: "gave_up", updateNow: true });
    expect(status({}, undefined, note({ behindBy: 2, required: true }))?.kind).toBe("behind");
    // A person's push wins; a task that needs browser or API checks is never updated while only behind.
    expect(status({ headByRovara: false })?.text).toBe("Someone else pushed to this branch, so Rovara leaves it alone. Needs you: update it with main on GitHub.");
    expect(status({ branch: "conflicted", headByRovara: false })?.text).toContain("resolve the conflict with main on GitHub");
    expect(status({}, { ...waiting, e2e: { required: true } } as BranchStatusWorkflow, note({ behindBy: 2, required: true }))).toMatchObject({ kind: "needs_you", updateNow: false });
  });

  it("gives a task-wide stop only to the pull request it is about; any other pull request has its own line and no button while the task is blocked", () => {
    const other = "b".repeat(40);
    const asked: BranchStatusWorkflow = { stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: "This pull request conflicts with main. Fix it?" };
    const A = item({ branch: "conflicted" }), B = item({ number: 8, headSha: other, branch: "behind" });
    const lineB = note({ number: 8, head: other, behindBy: 3, required: true });
    expect(branchStatusOf({ item: A, workflow: asked, note: undefined, alone: false })).toMatchObject({ kind: "conflict_go_ahead", updateNow: true });
    expect(branchStatusOf({ item: B, workflow: asked, note: lineB, alone: false })).toEqual({ kind: "behind", text: "3 commits behind main. Rovara updates it when you merge.", updateNow: false });
    // The conflict stop, the same.
    const stopped: BranchStatusWorkflow = { stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: "The branch still conflicts with main after 2 tries. Resolve it on GitHub or close the task." };
    expect(branchStatusOf({ item: B, workflow: stopped, note: lineB, alone: false })?.kind).toBe("behind");
    // The give-up belongs to the pull request whose head the failures name.
    const gaveUp: BranchStatusWorkflow = { stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: "Rovara couldn't bring the branch up to date: the merge did not go through. Update it on GitHub.", syncFailures: { headSha: other, count: 2 } };
    expect(branchStatusOf({ item: B, workflow: gaveUp, note: lineB, alone: false })).toMatchObject({ kind: "gave_up", updateNow: true });
    expect(branchStatusOf({ item: item({ branch: "behind" }), workflow: gaveUp, note: note({ behindBy: 1, required: true }), alone: false })).toMatchObject({ kind: "behind", updateNow: false });
    // The words of a stop that names no head (workflow files, unsure) go to a conflicted pull request, or to the only one that needs an update, not to a sibling.
    const files: BranchStatusWorkflow = { stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: "The base branch changed CI workflow files, which Rovara can't push. Update the branch on GitHub." };
    expect(branchStatusOf({ item: B, workflow: files, note: lineB, alone: false })?.kind).toBe("behind");
    expect(branchStatusOf({ item: B, workflow: files, note: lineB, alone: true })?.kind).toBe("needs_you");
  });

  it("says each hold in the owner's words, with Update now where pressing can help", () => {
    const held = (hold: NonNullable<BranchNote["hold"]>, over: Partial<MergeTrackingItem> = {}) => status(over, waiting, note({ behindBy: 4, required: true, hold }));
    expect(held("idle")).toEqual({ kind: "idle", text: "Paused: no activity for 3 days.", updateNow: true });
    expect(held("base_failing")).toEqual({ kind: "base_failing", text: "main is failing its checks. Waiting for it to pass.", updateNow: false });
    expect(held("base_action_required")).toMatchObject({ kind: "base_action_required", updateNow: true });
    expect(held("base_pending")?.text).toBe("main is still running its checks. Rovara waits up to 10 minutes for them, then updates the branch anyway.");
    expect(held("repository_busy")).toEqual({ kind: "repository_busy", text: "Other branches in this repository are being updated. This one is next.", updateNow: true });
    expect(held("base_busy", { branch: "conflicted" })).toEqual({ kind: "base_busy", text: "main changed a moment ago. Rovara fixes the conflict once it has been quiet for 15 minutes.", updateNow: true });
    expect(held("idle", { branch: "conflicted", review: "approved" })?.text).toBe(`Paused: no activity for 3 days. ${NEEDS_NEW_APPROVAL_WORDS}`);
    expect(held("merge_queue")).toEqual({ kind: "merge_queue", text: "4 commits behind main. The merge queue tests it with main, so it needs no update.", updateNow: false });
  });

  it("says the same words the task line said, so the card and the timeline never disagree", () => {
    for (const hold of ["idle", "base_failing", "base_action_required", "base_pending", "base_busy", "repository_busy"] as const) {
      const line = HOLD_LINES[hold]!;
      expect(status({}, waiting, note({ required: true, hold }))?.text).toBe(line.words("main", false));
    }
  });

  it("ignores a note written for another head or pull request", () => {
    expect(branchStatusOf({ item: item(), workflow: waiting, note: note({ head: "c".repeat(40), behindBy: 9, hold: "idle" }) })?.text).toBe("Behind main.");
    expect(branchStatusOf({ item: item(), workflow: waiting, note: note({ number: 8, behindBy: 9, hold: "idle" }) })?.text).toBe("Behind main.");
  });

  it("puts the base's name in as one clean line", () => {
    expect(status({ branch: "up_to_date", baseBranch: "release/<b>‮1" })?.text).toBe("Up to date with release/ b 1");
  });
});

describe("the notes beside the tracking row", () => {
  const rowOf = async (store: MemoryDocumentStore) => store.put({ item: { ...recoveryRowKey(TASK), kind: "tracking", nextAttemptAt: 1 } });

  it("keeps one note per pull request for one head, only when something changed, and reads it back", async () => {
    const store = new MemoryDocumentStore();
    await rowOf(store);
    const key = { repositoryId: "payments", number: 7, head: HEAD };
    await updateBranchNote(store, TASK, key, () => note({ behindBy: 3, required: true, hold: "idle" }));
    expect(noteOf(await readBranchNotes(store, TASK), "payments", 7, HEAD)).toEqual(note({ behindBy: 3, required: true, hold: "idle" }));
    const revision = (await store.get(recoveryRowKey(TASK)))?.["branchNotesRev"];
    await updateBranchNote(store, TASK, key, () => note({ behindBy: 3, required: true, hold: "idle" }));
    expect((await store.get(recoveryRowKey(TASK)))?.["branchNotesRev"], "nothing written for a note that did not change").toBe(revision);
    // A new head replaces the old head's note, and another pull request's note stays.
    await updateBranchNote(store, TASK, { repositoryId: "payments", number: 8, head: "b".repeat(40) }, () => note({ number: 8, head: "b".repeat(40), behindBy: 1 }));
    await updateBranchNote(store, TASK, { ...key, head: "c".repeat(40) }, () => note({ head: "c".repeat(40), behindBy: 5 }));
    const notes = await readBranchNotes(store, TASK);
    expect(notes.map((entry) => [entry.number, entry.head.slice(0, 1), entry.behindBy])).toEqual([[8, "b", 1], [7, "c", 5]]);
    // The hold is given back to the writer, which may drop it.
    await updateBranchNote(store, TASK, { ...key, head: "c".repeat(40) }, (prior) => ({ ...prior!, hold: undefined }));
    expect(noteOf(await readBranchNotes(store, TASK), "payments", 7, "c".repeat(40))?.hold).toBeUndefined();
  });

  it("writes nothing for a task with no tracking row, and never throws", async () => {
    const store = new MemoryDocumentStore();
    await updateBranchNote(store, TASK, { repositoryId: "payments", number: 7, head: HEAD }, () => note({ behindBy: 1 }));
    expect(await readBranchNotes(store, TASK)).toEqual([]);
    const broken = { get: async () => { throw new Error("down"); }, update: async () => { throw new Error("down"); } };
    await expect(updateBranchNote(broken as never, TASK, { repositoryId: "payments", number: 7, head: HEAD }, () => note())).resolves.toBeUndefined();
    expect(await readBranchNotes(broken as never, TASK)).toEqual([]);
  });

  it("keeps the first conflicting files by name, cleaned, and the count", async () => {
    const store = new MemoryDocumentStore();
    await rowOf(store);
    await noteConflictFiles(store, TASK, { repositoryId: "payments", number: 7, head: HEAD, paths: ["src/a.ts", "b<script>.ts", "c\u0000.ts", "d.ts", "e.ts", "f.ts", "g.ts"] });
    expect(noteOf(await readBranchNotes(store, TASK), "payments", 7, HEAD)).toMatchObject({ files: ["src/a.ts", "b script .ts", "c .ts", "d.ts", "e.ts"], fileCount: 7 });
    await noteConflictFiles(store, TASK, { repositoryId: "payments", number: 7, head: HEAD, paths: [] });
    expect(noteOf(await readBranchNotes(store, TASK), "payments", 7, HEAD)?.fileCount, "an empty list changes nothing").toBe(7);
  });

  it("reads a stored value defensively", () => {
    expect(parseBranchNotes("x")).toEqual([]);
    expect(parseBranchNotes([null, { repositoryId: 1 }, { repositoryId: "a", number: 1, head: "h", hold: "nonsense", behindBy: -2, files: [3, "ok.ts"] }])).toEqual([{ repositoryId: "a", number: 1, head: "h", files: ["ok.ts"] }]);
    expect(cleanFileName("a\n\tb")).toBe("a b");
  });
});

describe("Update now at the deciders", () => {
  const behind = item({ review: "requested" });
  it("syncs a branch that is behind without a counted approval when a person asked, and still needs the base to require it", () => {
    expect(decideBranchSync({ item: behind, behindRequired: true, now: Date.parse("2026-11-30T12:00:00Z") })).toBe("none");
    expect(decideBranchSync({ item: behind, behindRequired: true, now: Date.parse("2026-11-30T12:00:00Z"), asked: true })).toBe("sync");
    expect(decideBranchSync({ item: behind, behindRequired: false, now: Date.parse("2026-11-30T12:00:00Z"), asked: true })).toBe("none");
  });

  it("a standing ask is NOT the go-ahead of a paid conflict fix under suggest: that is the Retry of the ask, with its own money check", () => {
    const conflicted = item({ branch: "conflicted" });
    const now = Date.parse("2026-11-30T12:00:00Z");
    expect(decideConflict({ item: conflicted, workflow: { fixRounds: undefined, conflictApproved: undefined }, autonomy: "suggest", now })).toBe("ask");
    expect(decideConflict({ item: conflicted, workflow: { fixRounds: undefined, conflictApproved: [HEAD] }, autonomy: "suggest", now })).toBe("sync");
    expect(decideConflict({ item: conflicted, workflow: { fixRounds: undefined, conflictApproved: undefined }, autonomy: "prepare", now })).toBe("sync");
  });
});

describe("whether the base dismisses an approval on new commits (GitHub's answers)", () => {
  const ok = (body: unknown) => ({ status: 200, body });
  const notOffered = { status: 404, body: { message: "Not Found" } };
  it("is yes when a ruleset's pull request rule says so", () => {
    expect(dismissesStaleInBase({ protected: true }, ok([{ type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true } }]))).toBe(true);
    expect(dismissesStaleInBase({ protected: false }, ok([{ type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true } }]))).toBe(true);
  });
  it("is no only for a branch that is not protected at all, with its rulesets read (or not offered)", () => {
    expect(dismissesStaleInBase({ protected: false }, ok([]))).toBe(false);
    expect(dismissesStaleInBase({ protected: false }, notOffered)).toBe(false);
  });
  it("is not known for a protected branch whose rulesets do not say yes (classic protection's setting needs an administrator read), and for anything that cannot be read", () => {
    expect(dismissesStaleInBase({ protected: true }, ok([]))).toBeUndefined();
    expect(dismissesStaleInBase({ protected: true }, ok([{ type: "pull_request", parameters: { dismiss_stale_reviews_on_push: false } }]))).toBeUndefined();
    expect(dismissesStaleInBase({}, ok([]))).toBeUndefined();
    expect(dismissesStaleInBase({ protected: false }, { status: 500, body: {} })).toBeUndefined();
    expect(dismissesStaleInBase({ protected: false }, ok({ message: "x" }))).toBeUndefined();
  });
});
