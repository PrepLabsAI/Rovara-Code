// ONE-PLAN 1210 mocks lane: the merge rules at the registry (the web's action door and Slack's buttons both press through it). The form lists the same inputs the merge core asks for, the counts the person saw are bound into the confirm
// (a count that moved is "changed" and the confirm is shown again), what the person typed reaches the merge core's press, and a chat (which cannot type a reason) sends a failed requirement to the task page.
import { describe, expect, it, vi } from "vitest";
import { MERGE_FAILED_REASON_MIN, MERGE_NOT_READY_MESSAGES as M, MERGE_PROOF_WORDS, WorkflowSnapshotSchema, agentXError, tickBasisOf, type ActionDescription, type ActionResult, type ActionValues } from "@agentx/contracts";
import { describeAction, performRegistryAction, stateOffers, type ActionCaller, type ActionEnv, type MergeHost } from "../../packages/broker/src/core/task-actions/index.js";
import { hostHoldWords } from "../../packages/broker/src/core/merge/merge.js";
import { TASK_ID, blockedReview, code, report, seed, taskOf, type Seeded } from "../support/task-actions-world.js";

const ownerCaller = (world: Seeded): ActionCaller => ({ ...world.h.owner, companyRole: undefined });
let counter = 0;
const press = (actionId: string, binding: unknown, extra: Partial<{ values: ActionValues; confirmDigest: string }> = {}) => ({ actionId, taskId: TASK_ID, binding, requestKey: `merge-rules-${String(++counter)}`, via: "slack", ...extra });
const describeOk = (description: ActionDescription): Extract<ActionDescription, { status: "ok" }> => { expect(description.status).toBe("ok"); return description as Extract<ActionDescription, { status: "ok" }>; };
const refused = (result: ActionResult): Extract<ActionResult, { status: "refused" }> => { expect(result.status).toBe("refused"); return result as Extract<ActionResult, { status: "refused" }>; };

const waitingForMerge = () => WorkflowSnapshotSchema.parse({
  ...blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), stage: "WAIT_FOR_MERGE", state: "WAITING", blockReason: undefined,
  pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN", candidateDigest: code.digest, headSha: "b".repeat(40) }],
});
const heads = [{ repositoryId: "demo", number: 7, headSha: "b".repeat(40) }];

/** A merge host whose proof standing the test can move. */
function hostWith(standing: { couldNotCheck: number; notProvenCount?: number | undefined; failed: number; failedChecks?: number | undefined } | undefined) {
  const state = { standing };
  const pressed = vi.fn(async () => undefined);
  const merge: MergeHost = { standing: async () => ({ may: true }), readiness: async () => ({ ready: true, risk: "low", heads, ...(state.standing === undefined ? {} : { proof: state.standing }) }), press: pressed };
  return { merge, state, pressed };
}
const envOf = (world: Seeded, merge: MergeHost, extra: Partial<ActionEnv> = {}): ActionEnv => ({ deps: world.h.deps, options: {}, merge, ...extra });

describe("a merge that GitHub holds says why (beta trial 4: \"That isn't available on this task now\" for a pull request blocked on a required review)", () => {
  const notReady = (message: string | undefined): MergeHost => ({ standing: async () => ({ may: true }), readiness: async () => ({ ready: false, ...(message === undefined ? {} : { message }) }), press: vi.fn(async () => undefined) });
  it("the refusal carries the merge core's own plain words and the pull request's address, never a way around the rule", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const env = envOf(world, notReady(M.hostNeedsReview));
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const said = refused(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }) as never).said;
    expect(said).toBe("GitHub needs an approving review before this can merge. Rovara never works around GitHub's rules, so get it approved on GitHub. Open the pull request: https://example.com/pull/7");
    expect(said).not.toMatch(/bypass|override|force|admin/iu);
  });
  it("GitHub's own refusal at the press is said in plain words: a required review, or another branch rule; anything else keeps the general words", () => {
    expect(hostHoldWords("At least 1 approving review is required by reviewers with write access.")).toBe(M.hostNeedsReview);
    expect(hostHoldWords("Repository rule violations found Changes must be made through a pull request.")).toBe(M.hostBlocked);
    expect(hostHoldWords("Required status check \"build\" is expected.")).toBe(M.hostBlocked);
    expect(hostHoldWords("Pull Request is not mergeable")).toBeUndefined();
    expect(hostHoldWords(undefined)).toBeUndefined();
    expect(`${M.hostNeedsReview} ${M.hostBlocked}`).not.toMatch(/bypass|override|force|admin/iu);
  });
  it("without words from the core the registry's general refusal stands", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const env = envOf(world, notReady(undefined));
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    expect(refused(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }) as never).said).toBeUndefined();
  });
});

describe("the merge form lists the inputs of the proof standing (the same list the core asks for)", () => {
  it("a clean proof has no form field and no proof line in the confirm", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge } = hostWith({ couldNotCheck: 0, failed: 0 });
    const env = envOf(world, merge);
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    expect(described.spec.fields).toEqual([]);
    expect(described.confirm!.lines.some((line) => line.includes("couldn't be checked") || line.includes("failed"))).toBe(false);
  });
  it("requirements that couldn't be checked add a required tick whose value is the count, and a failed one a required reason; the confirm says the counts", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge } = hostWith({ couldNotCheck: 2, failed: 1 });
    const env = envOf(world, merge);
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    expect(described.spec.fields).toMatchObject([
      { kind: "choice", id: "accept_unchecked", required: true, checkbox: true, options: [{ value: "2", label: MERGE_PROOF_WORDS.acceptUnchecked(2) }] },
      { kind: "text", id: "failed_reason", required: true },
    ]);
    expect(described.confirm!.lines).toEqual(expect.arrayContaining(["2 requirements couldn't be checked.", "1 requirement failed."]));
  });
});

describe("owner 12-13: a requirement that reads Not proven needs the same tick, in the same words on the form and the confirm", () => {
  it("not-proven requirements add the tick whose value is the sum, and the confirm says both counts", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge, pressed } = hostWith({ couldNotCheck: 1, notProvenCount: 2, failed: 0 });
    const env = envOf(world, merge);
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    expect(described.spec.fields).toMatchObject([{ kind: "choice", id: "accept_unchecked", required: true, checkbox: true, options: [{ value: "3", label: "I accept that 1 requirement couldn't be checked and 2 requirements are not proven" }] }]);
    expect(described.confirm!.lines).toEqual(expect.arrayContaining(["1 requirement couldn't be checked.", "2 requirements are not proven."]));
    expect((await performRegistryAction(env, ownerCaller(world), press("task.merge", offer.binding, { confirmDigest: described.confirmDigest!, values: { accept_unchecked: "3" } }))).status).toBe("done");
    expect(pressed).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ acceptUnchecked: 3 }));
  });
  it("only not-proven requirements: the tick alone", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge } = hostWith({ couldNotCheck: 0, notProvenCount: 1, failed: 0 });
    const env = envOf(world, merge);
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    expect(described.spec.fields.map((field) => field.id)).toEqual(["accept_unchecked"]);
    expect(described.confirm!.lines).toContain("1 requirement is not proven.");
  });
});

describe("what the person typed reaches the merge core's press; a count that moved is a changed confirm", () => {
  it("passes the tick as the count and the reason as typed", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge, pressed } = hostWith({ couldNotCheck: 2, failed: 1 });
    const env = envOf(world, merge);
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    const reason = "x".repeat(MERGE_FAILED_REASON_MIN);
    const done = await performRegistryAction(env, ownerCaller(world), press("task.merge", offer.binding, { confirmDigest: described.confirmDigest!, values: { accept_unchecked: "2", failed_reason: reason } }));
    expect(done.status).toBe("done");
    expect(pressed).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ acceptUnchecked: 2, failedReason: reason }));
  });
  it("a press whose confirm was shown with other counts is stale before anything is pressed (the digest binds the counts)", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge, state, pressed } = hostWith({ couldNotCheck: 2, failed: 0 });
    const env = envOf(world, merge);
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    state.standing = { couldNotCheck: 3, failed: 0 };
    expect(refused(await performRegistryAction(env, ownerCaller(world), press("task.merge", offer.binding, { confirmDigest: described.confirmDigest!, values: { accept_unchecked: "2" } })))).toMatchObject({ reason: "stale", writes: "none" });
    expect(pressed).not.toHaveBeenCalled();
  });
  it("a merge core refusal after the counts moved between the confirm check and the press is answered stale (the confirm is shown again), not as a failure", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge, state } = hostWith({ couldNotCheck: 2, failed: 0 });
    const env = envOf(world, merge);
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    // The press itself finds the proof changed (the core refuses), and the readiness now says so.
    const moved: MergeHost = { ...merge, press: async () => { state.standing = { couldNotCheck: 3, failed: 0 }; throw Object.assign(new Error("MERGE_NOT_READY"), { code: "MERGE_NOT_READY", detail: {}, status: 409 }); } };
    const answer = await performRegistryAction({ ...env, merge: moved }, ownerCaller(world), press("task.merge", offer.binding, { confirmDigest: described.confirmDigest!, values: { accept_unchecked: "2" } }));
    expect(answer.status).toBe("refused");
  });
});

describe("a chat cannot type a reason, so a failed requirement is done on the task page", () => {
  it("describing and pressing from a chat are needs_web for a failed requirement, and nothing is pressed", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge, pressed } = hostWith({ couldNotCheck: 0, failed: 1 });
    const env = envOf(world, merge, { chat: true });
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    expect(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding })).toMatchObject({ status: "refused", reason: "needs_web" });
    expect(refused(await performRegistryAction(env, ownerCaller(world), press("task.merge", offer.binding)))).toMatchObject({ writes: "none" });
    expect(pressed).not.toHaveBeenCalled();
  });
  it("a chat still merges a proof whose only gap is a requirement that couldn't be checked, with the tick", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge, pressed } = hostWith({ couldNotCheck: 1, failed: 0 });
    const env = envOf(world, merge, { chat: true });
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    expect(described.spec.fields.map((field) => field.id)).toEqual(["accept_unchecked"]);
    expect((await performRegistryAction(env, ownerCaller(world), press("task.merge", offer.binding, { confirmDigest: described.confirmDigest!, values: { accept_unchecked: "1" } }))).status).toBe("done");
    expect(pressed).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ acceptUnchecked: 1 }));
  });
});

describe("a requirement that turned Failed after the confirm was described", () => {
  const needsReason = () => agentXError("TASK_ACTION_NEEDS_INPUT", MERGE_PROOF_WORDS.needsReason, { reason: "needs_input", writes: "none" });
  const pressWith = async (chat: boolean) => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge } = hostWith({ couldNotCheck: 1, failed: 0 });
    const env = envOf(world, { ...merge, press: async () => { throw needsReason(); } }, chat ? { chat: true } : {});
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    return refused(await performRegistryAction(env, ownerCaller(world), press("task.merge", offer.binding, { confirmDigest: described.confirmDigest!, values: { accept_unchecked: "1" } })));
  };
  it("reaches a chat as needs_web (open the task page), not as needs_input it cannot answer", async () => {
    expect(await pressWith(true)).toMatchObject({ reason: "needs_web", writes: "none" });
  });
  it("stays needs_input for the web, which can type the reason", async () => {
    expect(await pressWith(false)).toMatchObject({ reason: "needs_input", writes: "none" });
  });
});

describe("a failed check is counted and said beside the failed requirements", () => {
  it("the confirm names the requirements and the checks that failed separately, and the form asks for the reason", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge } = hostWith({ couldNotCheck: 0, failed: 2, failedChecks: 1 });
    const env = envOf(world, merge);
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    expect(described.confirm!.lines).toEqual(expect.arrayContaining(["1 requirement failed.", "1 check failed."]));
    expect(described.spec.fields.map((field) => field.id)).toEqual(["failed_reason"]);
  });
  it("only failed checks: the confirm says so and still asks for the reason", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge } = hostWith({ couldNotCheck: 0, failed: 1, failedChecks: 1 });
    const env = envOf(world, merge);
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    expect(described.confirm!.lines).toContain("1 check failed.");
    expect(described.confirm!.lines.some((line) => line.includes("requirement failed"))).toBe(false);
    expect(described.spec.fields.map((field) => field.id)).toEqual(["failed_reason"]);
  });
});

// OP-TICK 1225: the tick is a sum of parts; the confirm binds the parts, and the press tells the merge core which parts the confirmed tick was for.
describe("the tick is for the parts the confirm showed (OP-TICK 1225)", () => {
  it("2 couldn't be checked at the confirm and 2 not proven at the press (the same sum) is stale before anything is pressed", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    const { merge, state, pressed } = hostWith({ couldNotCheck: 2, failed: 0 });
    const env = envOf(world, merge);
    const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
    const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
    state.standing = { couldNotCheck: 0, notProvenCount: 2, failed: 0 };
    expect(refused(await performRegistryAction(env, ownerCaller(world), press("task.merge", offer.binding, { confirmDigest: described.confirmDigest!, values: { accept_unchecked: "2" } })))).toMatchObject({ reason: "stale", writes: "none" });
    expect(pressed).not.toHaveBeenCalled();
  });

  it("the press names the parts of the confirmed tick (a core that finds other parts at the press refuses it), and a clean proof names none", async () => {
    const world = await seed({ workflow: waitingForMerge() });
    for (const [standing, basis] of [[{ couldNotCheck: 2, failed: 0 }, tickBasisOf({ couldNotCheck: 2, failed: 0 })], [{ couldNotCheck: 0, notProvenCount: 2, failed: 0 }, tickBasisOf({ couldNotCheck: 0, notProvenCount: 2, failed: 0 })], [{ couldNotCheck: 0, failed: 0 }, undefined]] as const) {
      const { merge, pressed } = hostWith(standing);
      const env = envOf(world, merge);
      const offer = (await stateOffers(env, await taskOf(world.h))).find((entry) => entry.id === "task.merge")!;
      const described = describeOk(await describeAction(env, ownerCaller(world), { actionId: "task.merge", taskId: TASK_ID, binding: offer.binding }));
      const done = await performRegistryAction(env, ownerCaller(world), press("task.merge", offer.binding, { confirmDigest: described.confirmDigest!, ...(basis === undefined ? {} : { values: { accept_unchecked: "2" } }) }));
      expect(done.status).toBe("done");
      const sent = (pressed.mock.calls.at(-1) as unknown as Array<{ acceptedBasis?: string }>)[2]!;
      expect(sent.acceptedBasis).toBe(basis);
    }
  });
});
