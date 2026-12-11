// ONE-PLAN 1210 mocks lane (owner 2026-12-11): what pressing Merge asks of a person whose proof is not clean. The rules live in the ONE merge core (`pressMergeAsPerson`), so every path to a merge (the web button, the action door, Slack)
// meets them; the form the person fills is the same list (`mergeProofInputsOf`) on every surface.
//   - a requirement that reads "Couldn't check": Merge needs `accept_unchecked`, the count the person saw, recorded with their name;
//   - a requirement that reads "Failed": Merge needs `failed_reason`, at least 10 characters, recorded;
//   - a count that is not the count now is refused ("it changed").
import { describe, expect, it } from "vitest";
import { EMPTY_PROOF, MERGE_FAILED_REASON_MAX, MERGE_FAILED_REASON_MIN, MERGE_PROOF_ACCEPTED_AUDIT, MERGE_PROOF_WORDS, mergeProofInputsOf, mergeProofRefusal, mergeProofStandingOf, type ActionOffer, type ProofSummary } from "../../packages/contracts/src/index.js";
import { mergeApprovalOf } from "../../packages/broker/src/core/task-view/view-more.js";
import { prepareMerge, type MergeDependencies } from "../../packages/broker/src/core/merge/index.js";
import { OWNER_PERSON_ID, TASK_ID, mergeWorld, pressAsOwner } from "../support/merge-world.js";

const rejects = async (run: () => Promise<unknown>): Promise<{ code?: string; message: string }> => {
  try { await run(); } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    return { ...(code === undefined ? {} : { code }), message: code !== undefined && message.startsWith(`${code}: `) ? message.slice(code.length + 2) : message };
  }
  throw new Error("expected a refusal");
};

describe("the merge inputs of a proof standing (one list for every surface)", () => {
  it("a clean proof, or no proof, asks nothing", () => {
    expect(mergeProofInputsOf(undefined)).toEqual([]);
    expect(mergeProofInputsOf({ couldNotCheck: 0, failed: 0 })).toEqual([]);
  });
  it("a requirement that couldn't be checked asks for a tick whose value is the count; a failed one asks for a reason of at least 10 characters; both can stand together", () => {
    expect(mergeProofInputsOf({ couldNotCheck: 2, failed: 0 })).toEqual([{ id: "accept_unchecked", kind: "tick", label: MERGE_PROOF_WORDS.acceptUnchecked(2), required: true, value: "2" }]);
    expect(mergeProofInputsOf({ couldNotCheck: 0, failed: 1 })).toEqual([{ id: "failed_reason", kind: "text", label: MERGE_PROOF_WORDS.failedReason, required: true, min: MERGE_FAILED_REASON_MIN }]);
    expect(mergeProofInputsOf({ couldNotCheck: 1, failed: 3 }).map((input) => input.id)).toEqual(["accept_unchecked", "failed_reason"]);
    expect(MERGE_PROOF_WORDS.acceptUnchecked(1)).toBe("I accept that 1 requirement couldn't be checked");
  });
});

describe("the refusal of a press against the standing now", () => {
  it("a clean standing lets any press through (no tick is needed, and none may name a count the proof does not have)", () => {
    expect(mergeProofRefusal({ couldNotCheck: 0, failed: 0 }, {})).toBeUndefined();
    expect(mergeProofRefusal({ couldNotCheck: 0, failed: 0 }, { acceptUnchecked: 2 })).toMatchObject({ kind: "changed" });
    expect(mergeProofRefusal(undefined, { acceptUnchecked: 2 })).toBeUndefined();
  });
  it("no tick is needs_input; a tick naming another count is changed (never accepted); the right count passes", () => {
    expect(mergeProofRefusal({ couldNotCheck: 2, failed: 0 }, {})).toEqual({ kind: "needs_input", words: MERGE_PROOF_WORDS.needsAccept(2) });
    expect(mergeProofRefusal({ couldNotCheck: 2, failed: 0 }, { acceptUnchecked: 1 })).toEqual({ kind: "changed", words: MERGE_PROOF_WORDS.changed });
    expect(mergeProofRefusal({ couldNotCheck: 2, failed: 0 }, { acceptUnchecked: 2 })).toBeUndefined();
  });
  it("a failed requirement needs a reason of at least 10 characters, counted without the spaces at the ends and by characters", () => {
    expect(mergeProofRefusal({ couldNotCheck: 0, failed: 1 }, {})).toMatchObject({ kind: "needs_input" });
    expect(mergeProofRefusal({ couldNotCheck: 0, failed: 1 }, { failedReason: "too short" })).toMatchObject({ kind: "needs_input" });
    expect(mergeProofRefusal({ couldNotCheck: 0, failed: 1 }, { failedReason: "   123456789   " })).toMatchObject({ kind: "needs_input" });
    expect(mergeProofRefusal({ couldNotCheck: 0, failed: 1 }, { failedReason: "éééééééééé" })).toBeUndefined();
    expect(mergeProofRefusal({ couldNotCheck: 1, failed: 1 }, { acceptUnchecked: 1 })).toMatchObject({ kind: "needs_input" });
    expect(mergeProofRefusal({ couldNotCheck: 1, failed: 1 }, { acceptUnchecked: 1, failedReason: "the failing one is a flaky test" })).toBeUndefined();
  });
});

describe("a failed check needs a reason like a failed requirement (the box says 'Not safe to merge yet' for either)", () => {
  const failingCheck: ProofSummary = { ...EMPTY_PROOF, checks: [{ name: "unit tests", result: "fail", link: "" }] };
  it("counts the failed checks in the standing's failed, and says how many are checks", () => {
    expect(mergeProofStandingOf(failingCheck)).toEqual({ couldNotCheck: 0, failed: 1, failedChecks: 1 });
    expect(mergeProofStandingOf(EMPTY_PROOF)).toEqual({ couldNotCheck: 0, failed: 0 });
    expect(mergeProofInputsOf(mergeProofStandingOf(failingCheck)).map((input) => input.id)).toEqual(["failed_reason"]);
    expect(mergeProofRefusal(mergeProofStandingOf(failingCheck), {})).toEqual({ kind: "needs_input", words: MERGE_PROOF_WORDS.needsReason });
    expect(mergeProofRefusal(mergeProofStandingOf(failingCheck), { failedReason: "the failing test is a known flake" })).toBeUndefined();
  });
  it("the task view's merge approval asks for the reason and offers the send-back for a failed check", () => {
    const offers = [{ id: "work.send-back", label: "Send back" }] as unknown as ActionOffer[];
    const approval = mergeApprovalOf({ action: { id: "task.merge", label: "Merge", allowed: true } }, failingCheck, offers);
    expect(approval).toMatchObject({ couldNotCheck: 0, failed: 1, askToFix: { id: "work.send-back" } });
    expect(approval?.fields.map((field) => field.id)).toEqual(["failed_reason"]);
  });
  it("the merge core refuses a merge with a failed check and no reason, and merges with one", async () => {
    const t = await withProof(mergeProofStandingOf(failingCheck));
    expect(await rejects(() => pressAsOwner(t.deps, t.prepared))).toMatchObject({ code: "TASK_ACTION_NEEDS_INPUT", message: MERGE_PROOF_WORDS.needsReason });
    expect(t.open()).toBe("open");
    expect((await pressAsOwner(t.deps, t.prepared, { failedReason: "the failing test is a known flake, tracked in TICKET-1" })).status).toBe("MERGED");
  });
});

describe("the reason is refused over its limit, never cut", () => {
  it("500 characters pass; 501 are needs_input with its own words", () => {
    expect(mergeProofRefusal({ couldNotCheck: 0, failed: 1 }, { failedReason: "r".repeat(MERGE_FAILED_REASON_MAX) })).toBeUndefined();
    expect(mergeProofRefusal({ couldNotCheck: 0, failed: 1 }, { failedReason: "r".repeat(MERGE_FAILED_REASON_MAX + 1) })).toEqual({ kind: "needs_input", words: MERGE_PROOF_WORDS.reasonTooLong });
    // Counted by characters, spaces at the ends left out.
    expect(mergeProofRefusal({ couldNotCheck: 0, failed: 1 }, { failedReason: `  ${"é".repeat(MERGE_FAILED_REASON_MAX)}  ` })).toBeUndefined();
  });
  it("the merge core refuses a reason over the limit and merges nothing; the whole reason is what is recorded (redacted) otherwise", async () => {
    const t = await withProof({ couldNotCheck: 0, failed: 1 });
    expect(await rejects(() => pressAsOwner(t.deps, t.prepared, { failedReason: "r".repeat(MERGE_FAILED_REASON_MAX + 1) }))).toEqual({ code: "TASK_ACTION_NEEDS_INPUT", message: MERGE_PROOF_WORDS.reasonTooLong });
    expect(t.open()).toBe("open");
    const full = "r".repeat(MERGE_FAILED_REASON_MAX);
    expect((await pressAsOwner(t.deps, t.prepared, { failedReason: full })).status).toBe("MERGED");
    expect((((await t.accepted())[0]!["details"]) as Record<string, unknown>)["reason"]).toBe(full);
  });
});

/** The merge world with a proof standing read by the core's own seam. */
async function withProof(standing: { couldNotCheck: number; failed: number; failedChecks?: number | undefined } | "throws") {
  const world = await mergeWorld();
  await world.seedTracking();
  const reads = { count: 0 };
  const deps: MergeDependencies = { ...world.deps, proofStanding: async () => { reads.count += 1; if (standing === "throws") throw new Error("unreadable"); return standing; } };
  const prepared = await prepareMerge(deps, { taskId: TASK_ID, requestId: world.requestId() });
  const open = (): string => world.prs[0]!.model.getChangeRequest(String(world.prs[0]!.number)).state;
  const accepted = async (): Promise<Array<Record<string, unknown>>> => (world.audit.events as unknown as Array<Record<string, unknown>>).filter((event) => event["action"] === MERGE_PROOF_ACCEPTED_AUDIT);
  return { world, deps, prepared, open, accepted, reads };
}

describe("the merge core applies the rules on the one path every surface takes", () => {
  it("a clean proof merges with no answer, and records nothing about the proof", async () => {
    const t = await withProof({ couldNotCheck: 0, failed: 0 });
    expect((await pressAsOwner(t.deps, t.prepared)).status).toBe("MERGED");
    expect(await t.accepted()).toHaveLength(0);
  });
  it("a proof with requirements that couldn't be checked is needs_input without the tick: nothing is claimed, merged or audited", async () => {
    const t = await withProof({ couldNotCheck: 2, failed: 0 });
    expect(await rejects(() => pressAsOwner(t.deps, t.prepared))).toEqual({ code: "TASK_ACTION_NEEDS_INPUT", message: MERGE_PROOF_WORDS.needsAccept(2) });
    expect(t.open()).toBe("open");
    expect((await t.world.trackingOf(t.world.prs[0]!))!["mergeClaim"]).toBeUndefined();
    expect(await t.world.auditRows()).toHaveLength(0);
  });
  it("a tick naming a count that is not the count now is refused as changed, and nothing merges", async () => {
    const t = await withProof({ couldNotCheck: 2, failed: 0 });
    expect(await rejects(() => pressAsOwner(t.deps, t.prepared, { acceptUnchecked: 3 }))).toEqual({ code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.changed });
    expect(t.open()).toBe("open");
  });
  it("the right count merges, and the audit fact (written with the claim) names the presser, the count and the repository", async () => {
    const t = await withProof({ couldNotCheck: 2, failed: 0 });
    expect((await pressAsOwner(t.deps, t.prepared, { acceptUnchecked: 2 })).status).toBe("MERGED");
    const rows = await t.accepted();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: { type: "person", id: OWNER_PERSON_ID }, details: { acceptedUnchecked: 2, failed: 0 } });
    expect((rows[0]!["details"] as Record<string, unknown>)["reason"]).toBeUndefined();
  });
  it("a failed requirement needs a typed reason of at least 10 characters: none, or a short one, is needs_input and nothing merges; a real one merges and is recorded in the audit with the presser", async () => {
    const t = await withProof({ couldNotCheck: 0, failed: 1 });
    expect(await rejects(() => pressAsOwner(t.deps, t.prepared))).toMatchObject({ code: "TASK_ACTION_NEEDS_INPUT", message: MERGE_PROOF_WORDS.needsReason });
    expect(await rejects(() => pressAsOwner(t.deps, t.prepared, { failedReason: "nope" }))).toMatchObject({ code: "TASK_ACTION_NEEDS_INPUT" });
    expect(t.open()).toBe("open");
    expect((await pressAsOwner(t.deps, t.prepared, { failedReason: "the failing test is a known flake, tracked in TICKET-1" })).status).toBe("MERGED");
    const rows = await t.accepted();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: { type: "person", id: OWNER_PERSON_ID }, details: { failed: 1, reason: "the failing test is a known flake, tracked in TICKET-1" } });
  });
  it("a reason with a secret in it is recorded with the secret redacted", async () => {
    const t = await withProof({ couldNotCheck: 0, failed: 1 });
    await pressAsOwner(t.deps, t.prepared, { failedReason: "ok per ticket, key ghp_abcdefghijklmnopqrstuvwxyz0123456789 was rotated" });
    const reason = String((((await t.accepted())[0]!["details"]) as Record<string, unknown>)["reason"]);
    expect(reason).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });
  it("a proof that cannot be read refuses the press (fail closed), whatever the person answered", async () => {
    const t = await withProof("throws");
    expect(await rejects(() => pressAsOwner(t.deps, t.prepared, { acceptUnchecked: 0, failedReason: "a perfectly good reason" }))).toEqual({ code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.unreadable });
    expect(t.open()).toBe("open");
  });
  it("an install that reads no proof asks nothing of it (the rules are the seam's)", async () => {
    const world = await mergeWorld();
    await world.seedTracking();
    const prepared = await prepareMerge(world.deps, { taskId: TASK_ID, requestId: world.requestId() });
    expect((await pressAsOwner(world.deps, prepared)).status).toBe("MERGED");
  });
});
