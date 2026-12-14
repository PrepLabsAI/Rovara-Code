// S1, the merge from Slack on the REAL hosted merge: a person presses `rovara_task:task.merge` through the task action registry (`createTaskActionRoutes`, so the real `mergeHostFor`, the real standing and confirm digest), and the registry reaches the
// SAME merge rule the web press does: `hostedMergeDependencies` with the DEFAULT code settings (self-approval off), the hosted merge people (`createHostedMergePeople`: the requesters are the creator while a member and the People list's owners), the
// real GitHub link rows, the hosted identity, the merge core's gates, the lock and the audit. A hosted task's stored owner id is the per-task key (`taskOwnerKey`), no person: it is the shape that made every hosted merge after another member's approval
// refuse "Link your GitHub account" until the requesters were read the hosted way (train 27c). Fakes are only at the edges: the code host (the fake GitHub in the merge world) and the chat seam (which company a Slack workspace is, which person an account is).
//   (a) a second person's approval: the task is ready, the person confirms, and the pull request is merged exactly once, with the press audited BEFORE the merge;
//   (b) the presser's own approval alone: refused with the plain words (the task is not ready), nothing is merged, nothing is written, no audit row.
// The test fails with the hosted people line reverted (hosted-merge-deps.ts reading the identity port's own `createIdentityMergePeople`): (a) is then refused, the way the default rule answered before the fix.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MERGE_NOT_READY_MESSAGES as M, type ActionDescription, type ActionResult } from "@agentx/contracts";
import { MERGE_PRESSED_AUDIT, MERGE_RESULT_AUDIT } from "../../packages/broker/src/core-host/hosted-merge-routes.js";
import { taskActionRefusalWords } from "../../packages/broker/src/plugins/channel/slack/task-actions.js";
import { CREATOR, world } from "../support/merge-real-host-world.js";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";
import { TASK_ID } from "../support/merge-world.js";

const okDescription = (description: ActionDescription) => { expect(description.status).toBe("ok"); return description as Extract<ActionDescription, { status: "ok" }>; };
const refusedResult = (result: ActionResult) => { expect(result.status).toBe("refused"); return result as Extract<ActionResult, { status: "refused" }>; };

describe("the merge pressed from Slack, on the real hosted merge with the default rules (self-approval off)", () => {
  it("the stored owner id is the per-task key, never a person id (the shape the default rule used to refuse)", async () => {
    const w = await world("approver");
    expect((await w.world.task()).workflow.ownerId).toBe(taskOwnerKey(CREATOR, TASK_ID));
    expect((await w.world.task()).workflow.ownerId).not.toBe(CREATOR);
  });

  it("(a) another member's approval: the task is ready, the owner confirms in Slack, and the pull request is merged exactly once, the press audited before the merge", async () => {
    const w = await world("approver");
    // The web's own read of the same merge says it would merge now (the hosted people rule over the real link rows).
    expect(await w.webView("creator")).toMatchObject({ mayMerge: true, ready: true });
    // The card offers the button; the confirm is shown to the presser and names what merges; a press that skips the confirm is refused before any write.
    expect(await w.offer("creator")).toMatchObject({ id: "task.merge", risk: "irreversible", needsDialog: true });
    const described = okDescription(await w.describe("creator"));
    expect(described.confirm).toMatchObject({ danger: true, button: "Merge" });
    expect(described.confirmDigest).toMatch(/^[0-9a-f]{64}$/u);
    // The merge gate (owner 12-13): this task's proof names no requirement, so the confirm alone is not enough: the same tick every other route asks (the digest binds what the person saw).
    expect(described.spec.fields).toMatchObject([{ id: "accept_unchecked", required: true, options: [{ value: "1", label: "I accept that no requirements were written for this change" }] }]);
    const before = await w.snapshot();
    expect(refusedResult(await w.perform("creator"))).toMatchObject({ reason: "needs_input", writes: "none" });
    expect(refusedResult(await w.perform("creator", described.confirmDigest))).toMatchObject({ reason: "needs_input", writes: "none" });
    expect(w.merges).not.toHaveBeenCalled();
    expect(await w.snapshot()).toBe(before);
    // The press with the confirm's digest and the tick merges, once.
    const key = randomUUID();
    const card = (await w.offer("creator"))!.binding;
    expect(await w.perform("creator", described.confirmDigest, key, card, { accept_unchecked: "1" })).toMatchObject({ status: "done" });
    expect(w.merges).toHaveBeenCalledTimes(1);
    // The press is audited BEFORE GitHub is asked; the result is audited after, both through the Slack surface.
    // (The press that came without the tick was audited and refused by the merge core before GitHub was asked: its two rows come first.)
    expect(w.order).toEqual([`audit:${MERGE_PRESSED_AUDIT}`, `audit:${MERGE_RESULT_AUDIT}`, `audit:${MERGE_PRESSED_AUDIT}`, "github.merge", `audit:${MERGE_RESULT_AUDIT}`]);
    const pressed = w.h.audit.filter((event) => event.action === MERGE_PRESSED_AUDIT);
    expect(pressed).toHaveLength(2);
    expect(w.h.audit.filter((event) => event.action === MERGE_RESULT_AUDIT)[0]).toMatchObject({ details: { outcome: "TASK_ACTION_NEEDS_INPUT" } });
    expect(pressed[1]).toMatchObject({ actor: { type: "person", id: CREATOR }, details: { via: "slack", basis: "task-owner" } });
    expect(w.h.audit.filter((event) => event.action === MERGE_RESULT_AUDIT)[1]).toMatchObject({ details: { outcome: "merged", via: "slack" } });
    // G1205-249: the press recorded the merge itself, so the card no longer offers Merge and the same click again has nothing to press: never a second merge (the route's own stored answer for a repeated request key is checked in hosted-merge-routes.test.ts).
    expect(await w.offer("creator")).toBeUndefined();
    expect(w.merges).toHaveBeenCalledTimes(1);
    // The same click replayed through Slack (same request key, the card it was clicked on): refused as a no-op (the merge closed the task), never a second merge, a second press audit or any write.
    const afterMerge = await w.snapshot();
    const audited = w.h.audit.length;
    expect(refusedResult(await w.perform("creator", described.confirmDigest, key, card))).toMatchObject({ writes: "none" });
    expect(w.merges).toHaveBeenCalledTimes(1);
    expect(w.h.audit.filter((event) => event.action === MERGE_PRESSED_AUDIT)).toHaveLength(2);
    expect(w.h.audit).toHaveLength(audited);
    expect(await w.snapshot()).toBe(afterMerge);
  });

  it("(b) the presser's own approval alone: refused with the plain words, nothing is merged, nothing is written, no press is audited", async () => {
    const w = await world("creator");
    // Why: the default rule reads the owner (the creator) as the requester, and the only approval is theirs (the web's read gives the merge core's words).
    expect(await w.webView("creator")).toMatchObject({ mayMerge: true, ready: false, message: M.needsOtherApproval("the owner") });
    // The button is still on the card (a state offer), and pressing it is refused as "not available now", before anything is written.
    expect(await w.offer("creator")).toMatchObject({ id: "task.merge" });
    const before = await w.snapshot();
    // It says why (beta trial 4: it used to answer only "not available now"): the merge core's own words, and where to open the pull request.
    expect(await w.describe("creator")).toEqual({ status: "refused", code: "TASK_ACTION_NOT_OFFERED", reason: "not_offered", said: `${M.needsOtherApproval("the owner")} Open the pull request: https://github.com/acme/app/pull/1` });
    // Not even a press that carries some digest gets further: the readiness is read again at the press.
    const pressed = refusedResult(await w.perform("creator", "0".repeat(64)));
    expect(pressed).toMatchObject({ code: "TASK_ACTION_NOT_OFFERED", reason: "not_offered", writes: "none" });
    expect(taskActionRefusalWords(pressed.reason, pressed.writes)).toBe("That is not available now: the task has moved on.");
    expect(w.merges).not.toHaveBeenCalled();
    expect(w.h.audit.filter((event) => event.action === MERGE_PRESSED_AUDIT || event.action === MERGE_RESULT_AUDIT)).toEqual([]);
    expect(w.order).toEqual([]);
    expect(await w.snapshot()).toBe(before);
  });
});
