// PR-SYNC-2, end to end on the hosted world (the real tracking pass over the fake host, the real task flow, the real route): the tracking pass keeps the facts the status line needs beside the row, the readiness read says the line,
// and "Update now" (POST /v1/app/tasks/{id}/merge/update) makes Rovara update at once through the SAME deciders: a pause or a red optional check does not hold it, "suggest" does not stop it, a conflict that was only asked about
// is let go on by the Retry of that ask, a head that moved or a reader refuses it.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
type Body = Record<string, any>;
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDue } from "../support/merge-due.js";
import { SCOPE_HELD } from "../../packages/broker/src/core/merge/merge.js";
import { MERGE_NOT_READY_MESSAGES as M, PREPARATION_FAILURES_MAX, SYNC_FAILURES_MAX, endWorkflowBranchSync, ON_THE_WEBSITE_MESSAGE, WORKFLOW_BLOCK_REASONS, WorkflowSnapshotSchema, branchConflictStopMessage, branchSyncGiveUpMessage, change, startWorkflowBranchSyncRun, type AuditEvent, type OrgRole } from "@agentx/contracts";
import { HOSTED_MERGE_WORDS, MERGE_UPDATE_PRESSED_AUDIT, isHostedMergePath, routeHostedMerge, type HostedMergeWiring } from "../../packages/broker/src/core-host/hosted-merge-routes.js";
import { createHostedBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { uninstallBranchSyncDeciders } from "../../packages/broker/src/core/branch-sync/branch-sync.js";
import { uninstallCiFixDecider } from "../../packages/broker/src/core/ci-fix/ci-fix.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { soleOwnerPeople } from "../../packages/broker/src/core/merge/people.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { DEFAULT_CODE_SETTINGS, mergeTrackingKey } from "@agentx/contracts";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { recordMaintained } from "../../packages/broker/src/core/build-step/maintain.js";
import { CONFLICT_FIX_STOPPED_RETRY, retryBlockedStep } from "../../packages/broker/src/core/task-flow/retry.js";
import { conflictFixStop } from "../../packages/broker/src/core/build-step/results.js";
import { TASK_ID, wrapStore } from "../support/merge-world.js";
import { ORG, OWNER, host } from "../support/service-host.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";

afterEach(() => { uninstallCiFixDecider(); uninstallBranchSyncDeciders(); vi.restoreAllMocks(); });

const MINUTE = 60_000;
const DAY = 86_400_000;

async function world(kind: "behind" | "conflict", options: { autonomy?: "suggest"; behindBy?: number; idleDays?: number; scopeUnreadable?: boolean; keepUpToDate?: "never" } = {}) {
  const w = await host();
  const pr = w.world.prs[0]!;
  const workspace = workspaceKey(ORG, "ws-1");
  await w.h.store.put({ item: { ...workspace, entityType: "WORKSPACE", id: "ws-1", companyId: ORG, ownerKey: "owner-1" } });
  await w.h.store.put({ item: { ...pullRequestRecordKey(workspace, pr.repositoryId, pr.number), entityType: "PULL_REQUEST", workspaceId: "ws-1", repository: pr.repositoryId, expectedHeadCommit: pr.head } });
  // The autonomy the deciders read: the flow's own reader (the hosted install's reads the company's saved guardrails).
  if (options.autonomy !== undefined) for (const deps of [w.h.deps, w.h.flow.deps]) (deps as { autonomy?: unknown }).autonomy = async () => ({ autonomy: options.autonomy });
  const codeHost = (await w.world.host.repository("web", 1, pr.repositoryId, ORG))!.codeHost;
  const status = codeHost.changeRequestStatus.bind(codeHost);
  vi.spyOn(codeHost, "changeRequestStatus").mockImplementation(async (...args) => ({
    ...await status(...args), mergeableState: kind === "behind" ? "behind" : "conflicted", ...(kind === "behind" ? { behindBy: options.behindBy ?? 4 } : {}),
  }));
  w.registry.register("metering", "test", { record: async () => ({ cost: null, source: "unknown" as const }), price: async () => null });
  const jobs = createHostedBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, repository: w.world.host.repository, people: soleOwnerPeople, ...(options.keepUpToDate === undefined ? {} : { settings: fixedCodeSettings({ ...DEFAULT_CODE_SETTINGS, allowSelfApproval: true, keepUpToDate: options.keepUpToDate }) }), ciMode: async () => "their_ci_fix" as const, now: () => new Date(w.clock.ms) });
  const trackingRow = () => w.h.store.get(recoveryRowKey(TASK_ID));
  // Nobody has touched the pull request for that long (set before the first pass, which would otherwise start the clock now).
  if (options.idleDays !== undefined) await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("humanAt", w.clock.ms - options.idleDays * DAY)] });
  const pass = async () => {
    // The row is due, and (a pull request nobody has touched is seeded as touched now by the pass itself).
    await makeDue(w.h.store, ORG, TASK_ID);
    return jobs["merge-tracking"].pass({ budgetMs: 1000 });
  };
  const audited: AuditEvent[] = [];
  const audit = { stage: () => [], record: async (event: AuditEvent) => { audited.push(event); } };
  const wiring: HostedMergeWiring = {
    projectGrantRole: async () => undefined, afterMerge: async () => undefined,
    // A scope question that cannot be read, on a task that skipped planning, is a hold (the core's rule).
    merge: () => options.scopeUnreadable !== true ? w.world.deps : { ...w.world.deps, store: wrapStore(w.world.deps.store, { get: async (key: { pk: string; sk: string }) => { if (key.sk === "SCOPE_QUESTION") throw new Error("unreadable"); return w.world.deps.store.get(key); } }) },
  };
  const call = async (method: "GET" | "POST", who: { role?: OrgRole; webApp?: boolean; personId?: string; heads?: unknown; raw?: string } = {}, path = `/v1/app/tasks/${TASK_ID}/merge`) => {
    const answer = await routeHostedMerge({
      request: { method, path, headers: {}, body: who.raw ?? (method === "POST" ? JSON.stringify({ expectedHeads: who.heads ?? [{ repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head }] }) : undefined) } as never,
      path, principal: { ...OWNER, personId: who.personId ?? OWNER.personId }, companyId: ORG, role: who.role ?? "member", flow: w.h.deps, wiring, audit, now: () => w.clock.ms, webApp: who.webApp ?? true,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Body };
  };
  const update = (who: Parameters<typeof call>[1] = {}) => call("POST", who, `/v1/app/tasks/${TASK_ID}/merge/update`);
  const lineOf = async () => ((await call("GET")).body as { branch: Array<{ kind: string; text: string; updateNow: boolean }> }).branch[0];
  return { ...w, pr, pass, call, update, lineOf, audited, trackingRow, workflow: async () => (await w.world.task()).workflow };
}

describe("the paths", () => {
  it("serves the Update now press on /v1/app/tasks/<uuid>/merge/update, POST only", () => {
    expect(isHostedMergePath(`/v1/app/tasks/${TASK_ID}/merge/update`, "POST")).toBe(true);
    expect(isHostedMergePath(`/v1/app/tasks/${TASK_ID}/merge/update`, "GET")).toBe(false);
    expect(isHostedMergePath(`/v1/app/tasks/${TASK_ID}/merge/other`, "POST")).toBe(false);
  });
});

describe("the readiness read says the line the pass kept", () => {
  it("counts the commits behind and says Rovara updates it when you merge, offering Update now", async () => {
    const w = await world("behind", { behindBy: 4, idleDays: 4 });
    // Held by the pause (nobody touched it for 4 days), so the pull request stays behind.
    await w.pass();
    expect(await w.lineOf()).toEqual({ repositoryId: "app", number: 1, headSha: w.pr.head, kind: "idle", text: "Paused: no activity for 3 days. Updating may need a new approval.", updateNow: true });
  });

  it("says the base is failing when the base's required checks fail, and offers no Update now (pressing would be held too)", async () => {
    const w = await world("behind");
    const base = w.pr.model.headOf(w.pr.model.defaultBranch);
    w.pr.model.setChecks(base, [{ name: "ci", state: "completed", conclusion: "failure", required: false, url: "", runId: "31" }]);
    await w.pass();
    expect(await w.lineOf()).toMatchObject({ kind: "base_failing", text: "main is failing its checks. Waiting for it to pass. Updating may need a new approval.", updateNow: false });
    expect(await w.update()).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: HOSTED_MERGE_WORDS.nothingToUpdate } } });
    // The hold clears the next pass after the base is green again, and the update starts on its own.
    w.pr.model.setChecks(base, [{ name: "ci", state: "completed", conclusion: "success", required: false, url: "", runId: "31" }]);
    await w.pass();
    expect((await w.workflow()).branchSync).toMatchObject({ reason: "behind" });
    expect(await w.lineOf()).toMatchObject({ kind: "updating", text: "Updating the branch with main now. Updating may need a new approval.", updateNow: false });
  });

  it("keeps the commit count and whether the base needs the branch up to date beside the row", async () => {
    const w = await world("behind", { behindBy: 4 });
    const base = w.pr.model.headOf(w.pr.model.defaultBranch);
    w.pr.model.setChecks(base, [{ name: "ci", state: "completed", conclusion: "failure", required: false, url: "", runId: "31" }]);
    await w.pass();
    const row = await w.trackingRow();
    expect(row?.["branchNotes"]).toEqual([expect.objectContaining({ repositoryId: "app", number: 1, head: w.pr.head, behindBy: 4, required: true, hold: "base_failing" })]);
  });

  it("the owner who may merge reads the line with Update now", async () => {
    const w = await world("behind", { idleDays: 4 });
    await w.pass();
    expect((await w.lineOf())?.updateNow).toBe(true);
  });
});

describe("whether the base dismisses an approval on new commits", () => {
  it("is read with the base, kept beside the row, and decides whether a clean update says it may need a new approval (true, false, not known)", async () => {
    const lineAfter = async (stale: boolean | undefined) => {
      const w = await world("behind", { behindBy: 4, idleDays: 4 });
      if (stale !== undefined) w.pr.model.staleDismissal.set(w.pr.model.defaultBranch, stale);
      // A base read happens when an update is due and nothing else says no (a quiet base with no hold): here the pause is cleared by a touch, the base is red so the update is held and said.
      await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("humanAt", w.clock.ms)] });
      const base = w.pr.model.headOf(w.pr.model.defaultBranch);
      w.pr.model.setChecks(base, [{ name: "ci", state: "completed", conclusion: "failure", required: false, url: "", runId: "31" }]);
      await w.pass();
      return { text: (await w.lineOf())?.text, note: ((await w.trackingRow())?.["branchNotes"] as Array<Record<string, unknown>>)[0] };
    };
    const yes = await lineAfter(true), no = await lineAfter(false), unknown = await lineAfter(undefined);
    expect(yes.note?.["dismissesStale"]).toBe(true);
    expect(yes.text).toContain("Updating may need a new approval.");
    expect(no.note?.["dismissesStale"]).toBe(false);
    expect(no.text).not.toContain("approval");
    expect(unknown.note).not.toHaveProperty("dismissesStale");
    expect(unknown.text, "not known: the safe side").toContain("Updating may need a new approval.");
  });
});

describe("Update now: the task's own gates, an ask that was not recorded, a standing ask under suggest", () => {
  it("refuses on a closed task and on a task held on a scope question, with the Merge press's words, and records nothing; and offers no button there", async () => {
    const w = await world("behind", { idleDays: 4, scopeUnreadable: true });
    await w.pass();
    expect(((await w.call("GET")).body as { branch: Array<{ updateNow: boolean }> }).branch[0]!.updateNow).toBe(true);
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("closedAt", "2026-11-30T12:00:00.000Z")] });
    expect(await w.lineOf()).toMatchObject({ updateNow: false });
    expect(await w.update()).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: M.taskClosed } } });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.remove("closedAt")] });
    await w.world.setWorkflow({ flow: { rulesVersion: 1, skippedSteps: ["PLAN"] } });
    expect(await w.lineOf()).toMatchObject({ updateNow: false });
    expect(await w.update()).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: SCOPE_HELD } } });
    expect(w.audited).toEqual([]);
    expect((await w.trackingRow())?.["syncAskedAt"]).toBeUndefined();
  });

  it("answers 503 in words, and says nothing was asked, when the ask could not be stored; and a wake that fails after the ask is stored still answers 200", async () => {
    const w = await world("behind", { idleDays: 4 });
    await w.pass();
    const update = w.h.store.update.bind(w.h.store);
    const spy = vi.spyOn(w.h.store, "update").mockImplementation(async (request) => {
      if (request.ops.some((op) => "path" in op && JSON.stringify(op.path).includes("syncAskedAt"))) throw new Error("store down");
      return update(request);
    });
    const failed = await w.update();
    expect(failed).toMatchObject({ status: 503, body: { error: { message: HOSTED_MERGE_WORDS.updateNotRecorded } } });
    expect((await w.trackingRow())?.["syncAskedAt"]).toBeUndefined();
    spy.mockRestore();
    // The ask is stored but the wake fails: the ask stands and the next sweep acts on it.
    const wake = vi.spyOn(w.h.store, "update").mockImplementation(async (request) => {
      if (request.ops.some((op) => "path" in op && JSON.stringify(op.path).includes("nextAttemptAt"))) throw new Error("wake down");
      return update(request);
    });
    expect((await w.update()).status).toBe(200);
    expect((await w.trackingRow())?.["syncAskedAt"]).toBe(w.clock.ms);
    wake.mockRestore();
  });

  it("a Merge press's standing ask does not let a conflict be fixed under suggest without the question", async () => {
    const w = await world("conflict", { autonomy: "suggest" });
    await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("syncAskedAt", w.clock.ms)] });
    await w.pass();
    expect(await w.workflow()).toMatchObject({ state: "BLOCKED", blockReason: "This pull request conflicts with main. Fix it?" });
    expect((await w.workflow()).branchSync).toBeUndefined();
  });
});

describe("a task with two pull requests: a task-wide block belongs to one of them", () => {
  /** The world's pull request A conflicts and is asked about under suggest; a second pull request B of the task is only behind. */
  async function twoPulls() {
    const w = await world("conflict", { autonomy: "suggest" });
    await w.pass();
    expect(await w.workflow()).toMatchObject({ state: "BLOCKED", blockReason: "This pull request conflicts with main. Fix it?" });
    const first = (await w.h.store.get(mergeTrackingKey(TASK_ID, w.pr.repositoryId, w.pr.number)))!;
    const headB = "b".repeat(40);
    const { approval: _approval, ...rest } = first;
    void _approval;
    await w.h.store.put({ item: { ...rest, repositoryId: "lib", number: 2, headSha: headB, branch: "behind", review: "requested", pk: mergeTrackingKey(TASK_ID, "lib", 2).pk, sk: mergeTrackingKey(TASK_ID, "lib", 2).sk } });
    await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("branchNotes", [{ repositoryId: "lib", number: 2, head: headB, behindBy: 3, required: true }])] });
    return { ...w, headB };
  }
  const linesOf = async (w: { call: (m: "GET" | "POST") => Promise<{ body: Body }> }) => Object.fromEntries(((await w.call("GET")).body as { branch: Array<{ number: number; kind: string; updateNow: boolean; text: string }> }).branch.map((line) => [line.number, line]));

  it("the conflicted one has the go-ahead line, the only-behind one has its own line and no button, and a press on the second never starts the first's paid Retry", async () => {
    const w = await twoPulls();
    const lines = await linesOf(w);
    expect(lines[1]).toMatchObject({ kind: "conflict_go_ahead", updateNow: true });
    expect(lines[2]).toMatchObject({ kind: "behind", text: "3 commits behind main. Rovara updates it when you merge.", updateNow: false });
    const before = await w.workflow();
    expect(await w.update({ heads: [{ repositoryId: "lib", number: 2, headSha: w.headB }] })).toMatchObject({ status: 409, body: { error: { message: HOSTED_MERGE_WORDS.nothingToUpdate } } });
    expect(await w.workflow(), "nothing was approved").toEqual(before);
    expect(w.audited).toEqual([]);
    // The line that IS about the conflict starts the Retry.
    expect((await w.update()).status).toBe(200);
    expect(await w.workflow()).toMatchObject({ state: "WAITING", conflictApproved: [w.pr.head] });
  });

  it("two presses at once on the go-ahead start one Retry: the second finds nothing left to do and is not turned into a standing ask", async () => {
    const w = await twoPulls();
    expect((await w.update()).status).toBe(200);
    const again = await w.update();
    expect(again.status).toBe(409);
    expect((await w.trackingRow())?.["syncAskedAt"]).toBeUndefined();
  });
});

describe("Update now: a refusal for the money, and the same ask again", () => {
  it("passes the task's budget stop through in its own words and starts nothing", async () => {
    const w = await world("conflict", { autonomy: "suggest" });
    await w.pass();
    for (const deps of [w.h.deps, w.h.flow.deps]) Object.assign(deps, { moneyStop: {}, taskSpendUsd: async () => 10, taskCapUsd: async () => 1 });
    const before = await w.workflow();
    const refused = await w.update();
    expect(refused.status).toBe(402);
    expect((refused.body as { error: { code: string } }).error.code).toBe("BUDGET_EXCEEDED");
    expect(await w.workflow()).toEqual(before);
  });

  it("the same ask again within a minute records nothing more", async () => {
    const w = await world("behind", { idleDays: 4 });
    await w.pass();
    expect((await w.update()).status).toBe(200);
    const asked = (await w.trackingRow())?.["syncAskedAt"];
    w.clock.ms += 20_000;
    expect((await w.update()).status).toBe(200);
    expect(w.audited).toHaveLength(1);
    expect((await w.trackingRow())?.["syncAskedAt"]).toBe(asked);
  });
});

describe("Update now", () => {
  it("syncs at once through the existing deciders: the pause does not hold it, the press is audited first, and the branch update starts on the next pass", async () => {
    const w = await world("behind", { idleDays: 4 });
    await w.pass();
    expect((await w.workflow()).branchSync, "paused: nothing started").toBeUndefined();
    const pressed = await w.update();
    expect(pressed).toEqual({ status: 200, body: { status: "UPDATE_REQUESTED", pullRequests: [{ repositoryId: "app", number: 1 }] } });
    expect(w.audited.map((event) => [event.action, event.actor.id, event.details?.["basis"]])).toEqual([[MERGE_UPDATE_PRESSED_AUDIT, OWNER.personId, "task-owner"]]);
    const row = await w.trackingRow();
    expect(row?.["syncAskedAt"]).toBe(w.clock.ms);
    expect(row?.["humanAt"], "the press is a touch: the pause is over").toBe(w.clock.ms);
    await w.pass();
    expect((await w.workflow()).branchSync).toMatchObject({ reason: "behind" });
  });

  it("works under suggest, where an automatic update never starts", async () => {
    const w = await world("behind", { autonomy: "suggest" });
    await w.pass();
    expect((await w.workflow()).branchSync, "suggest: nothing on its own").toBeUndefined();
    expect(await w.lineOf()).toMatchObject({ kind: "behind", text: "4 commits behind main. Rovara updates it when you merge. Updating may need a new approval.", updateNow: true });
    expect((await w.update()).status).toBe(200);
    await w.pass();
    expect((await w.workflow()).branchSync).toMatchObject({ reason: "behind" });
  });

  it("starts the fix of a conflict that suggest only asked about, through the Retry of that ask", async () => {
    const w = await world("conflict", { autonomy: "suggest" });
    await w.pass();
    expect(await w.workflow()).toMatchObject({ state: "BLOCKED", blockReason: "This pull request conflicts with main. Fix it?" });
    expect(await w.lineOf()).toMatchObject({ kind: "conflict_go_ahead", text: "Conflicts with main. Rovara waits for your go-ahead to fix it. Updating will need a new approval.", updateNow: true });
    expect((await w.update()).status).toBe(200);
    expect(await w.workflow()).toMatchObject({ state: "WAITING", conflictApproved: [w.pr.head] });
    await w.pass();
    expect((await w.workflow()).branchSync).toMatchObject({ reason: "conflict", approved: true });
    expect(await w.lineOf()).toMatchObject({ kind: "conflict_fixing", text: "Conflicts with main. Fixing now. Updating will need a new approval." });
  });

  it("refuses a head that moved, a body that names more than the heads, a reader, a client that is not the website, and a branch with nothing to update", async () => {
    const w = await world("behind", { idleDays: 4 });
    await w.pass();
    const moved = await w.update({ heads: [{ repositoryId: "app", number: 1, headSha: "f".repeat(40) }] });
    expect(moved).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: HOSTED_MERGE_WORDS.updateMoved } } });
    expect(await w.update({ raw: JSON.stringify({ expectedHeads: [{ repositoryId: "app", number: 1, headSha: w.pr.head }], extra: 1 }) })).toMatchObject({ status: 400, body: { error: { code: "CONFIG_INVALID", message: HOSTED_MERGE_WORDS.updateBody } } });
    expect(await w.update({ raw: "{}" })).toMatchObject({ status: 400 });
    expect(await w.update({ webApp: false })).toMatchObject({ status: 403, body: { error: { message: ON_THE_WEBSITE_MESSAGE } } });
    expect(w.audited, "nothing was refused after an audit record").toEqual([]);
    expect((await w.trackingRow())?.["syncAskedAt"], "a refusal records no ask").toBeUndefined();
  });

  it("makes no change when the audit cannot be recorded", async () => {
    const w = await world("behind", { idleDays: 4 });
    await w.pass();
    const answer = await routeHostedMerge({
      request: { method: "POST", path: `/v1/app/tasks/${TASK_ID}/merge/update`, headers: {}, body: JSON.stringify({ expectedHeads: [{ repositoryId: "app", number: 1, headSha: w.pr.head }] }) },
      path: `/v1/app/tasks/${TASK_ID}/merge/update`, principal: OWNER, companyId: ORG, role: "member", flow: w.h.deps,
      wiring: { projectGrantRole: async () => undefined, merge: () => w.world.deps, afterMerge: async () => undefined }, audit: { stage: () => [], record: async () => { throw new Error("audit down"); } }, now: () => w.clock.ms, webApp: true,
    });
    expect(answer.statusCode).toBe(503);
    expect((await w.trackingRow())?.["syncAskedAt"]).toBeUndefined();
  });
});

describe("the files a conflict named", () => {
  it("are kept for the head that conflicted when a merge of the base conflicts (recordMaintained), and the card names them when the rounds are used up", async () => {
    const w = await world("conflict");
    await w.pass();
    const queued = await w.workflow();
    expect(queued).toMatchObject({ state: "READY", branchSync: { reason: "conflict" } });
    // The worker accepted the merge and it conflicted: the result names the files.
    const running = startWorkflowBranchSyncRun(queued, new Date(w.clock.ms).toISOString());
    await w.world.setWorkflow(running);
    const task = (await readTask(w.h.deps, TASK_ID))!;
    const branch = w.pr.model.getChangeRequest(String(w.pr.number)).sourceBranch;
    const operation = { maintenance: { action: "sync", repository: "app", pullRequestNumber: w.pr.number, headBranch: branch, baseBranch: "main", expectedHeadCommit: w.pr.head, workflowSync: { baseCommit: "e".repeat(40), expectedHeadCommit: w.pr.head } } } as never;
    const result = { action: "sync", repository: "app", number: w.pr.number, url: w.pr.model.crUrl(String(w.pr.number)), state: "open", headBranch: branch, baseBranch: "main", previousCommit: w.pr.head, commit: w.pr.head, conflicts: ["src/a.ts", "src/b.ts"], checks: [], reconciled: true };
    await recordMaintained(w.h.deps, task, operation, { status: "SUCCEEDED", outcome: { kind: "published", result } as never });
    expect(await w.workflow()).toMatchObject({ fixSource: "conflict" });
    expect((await w.trackingRow())?.["branchNotes"]).toEqual([expect.objectContaining({ head: w.pr.head, files: ["src/a.ts", "src/b.ts"], fileCount: 2 })]);
    expect(await w.lineOf()).toMatchObject({ kind: "conflict_fixing", text: "Conflicts with main. Fixing now. Updating will need a new approval.", updateNow: false });
    // The rounds used up: the task waits for a person, and the line names the files.
    await w.world.setWorkflow({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: branchConflictStopMessage("main"), fixRounds: { ci: 0, conflict: 6, feedbackAuto: 0 } });
    expect(await w.lineOf()).toMatchObject({ kind: "conflict_needs_you", text: "Conflicts with main in 2 files. Needs you: src/a.ts, src/b.ts.", updateNow: false });
  });
});

// PR-SYNC-3 (shares this file's hosted world): a conflict in the same files a third time, and a fix that fails the project's checks twice, stop with no paid round.
describe("PR-SYNC-3: Rovara stops fixing a conflict on no progress", () => {
  async function conflictResult(w: Awaited<ReturnType<typeof world>>, conflicts: string[], wrapped?: (store: typeof w.h.deps.store) => typeof w.h.deps.store) {
    await w.pass();
    const queued = await w.workflow();
    expect(queued).toMatchObject({ state: "READY", branchSync: { reason: "conflict" } });
    await w.world.setWorkflow(startWorkflowBranchSyncRun(queued, new Date(w.clock.ms).toISOString()));
    const task = (await readTask(w.h.deps, TASK_ID))!;
    const branch = w.pr.model.getChangeRequest(String(w.pr.number)).sourceBranch;
    const operation = { maintenance: { action: "sync", repository: "app", pullRequestNumber: w.pr.number, headBranch: branch, baseBranch: "main", expectedHeadCommit: w.pr.head, workflowSync: { baseCommit: "e".repeat(40), expectedHeadCommit: w.pr.head } } } as never;
    const result = { action: "sync", repository: "app", number: w.pr.number, url: w.pr.model.crUrl(String(w.pr.number)), state: "open", headBranch: branch, baseBranch: "main", previousCommit: w.pr.head, commit: w.pr.head, conflicts, checks: [], reconciled: true };
    await recordMaintained(wrapped === undefined ? w.h.deps : { ...w.h.deps, store: wrapped(w.h.deps.store) }, task, operation, { status: "SUCCEEDED", outcome: { kind: "published", result } as never });
  }
  const earlier = (w: Awaited<ReturnType<typeof world>>, over: Record<string, unknown> = {}) => ({ repositoryId: "app", number: w.pr.number, head: "d".repeat(40), files: ["src/a.ts", "src/b.ts"], fileCount: 2, at: w.clock.ms - 5 * MINUTE, failed: 0, ...over });
  const seed = (w: Awaited<ReturnType<typeof world>>, runs: unknown[], activeAt?: number, humanAt?: number) => w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("conflictRuns", runs as never), ...(activeAt === undefined ? [] : [change.set("activeAt", activeAt)]), ...(humanAt === undefined ? [] : [change.set("humanAt", humanAt)])] });

  it("S1, fail closed: a history that cannot be read, or a round that cannot be kept, stops with its own words and starts no paid round (never read as a first conflict)", async () => {
    const trackingKey = recoveryRowKey(TASK_ID);
    const sameRow = (key: { pk: string; sk: string }) => key.pk === trackingKey.pk && key.sk === trackingKey.sk;
    const unreadable = branchConflictStopMessage("main", "unreadable");
    // (a) the read of the tracking row throws when the merge result is judged
    const a = await world("conflict");
    await conflictResult(a, ["src/a.ts"], (store) => wrapStore(store, { get: async (key: { pk: string; sk: string }) => { if (sameRow(key)) throw new Error("store down"); return store.get(key); } }));
    expect(await a.workflow()).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: unreadable });
    expect((await a.workflow()).fixSource).toBeUndefined();
    // (b) the row is read but the run cannot be kept (its write loses its race): the round is not committed to run
    const b = await world("conflict");
    await conflictResult(b, ["src/a.ts"], (store) => wrapStore(store, { update: async (input: { key: { pk: string; sk: string } }) => (sameRow(input.key) && JSON.stringify(input).includes("conflictRuns") ? { applied: false } : store.update(input as never)) }));
    expect(await b.workflow()).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: unreadable });
    expect((await b.workflow()).fixSource).toBeUndefined();
  });

  it("keeps a run of the pull request for every conflict round that begins", async () => {
    const w = await world("conflict");
    await conflictResult(w, ["src/b.ts", "src/a.ts"]);
    expect(await w.workflow()).toMatchObject({ fixSource: "conflict", fixRounds: { conflict: 1 } });
    const runs = (await w.trackingRow())?.["conflictRuns"] as Array<Record<string, unknown>>;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ repositoryId: "app", number: w.pr.number, head: w.pr.head, files: ["src/a.ts", "src/b.ts"], fileCount: 2, failed: 0 });
    expect(typeof runs[0]?.["at"]).toBe("number");
  });

  it("stops the third conflict in the same files with no paid round, and the card says so", async () => {
    const w = await world("conflict");
    await w.pass(); // the row exists and the clock starts now
    // Somebody opened the task page after the earlier rounds (humanAt): that is no active touch, so the count stands.
    await seed(w, [earlier(w), earlier(w, { head: "c".repeat(40), at: w.clock.ms - 3 * MINUTE })], w.clock.ms - 10 * MINUTE, w.clock.ms - MINUTE);
    await conflictResult(w, ["src/b.ts", "src/a.ts"]);
    const stopped = await w.workflow();
    expect(stopped).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: branchConflictStopMessage("main", "same_files", ["src/a.ts", "src/b.ts"]) });
    expect(stopped.fixSource).toBeUndefined();
    expect(stopped.fixRounds?.conflict ?? 0).toBe(0);
    expect(((await w.trackingRow())?.["conflictRuns"] as unknown[]).length).toBe(2);
    expect(await w.lineOf()).toMatchObject({ kind: "conflict_needs_you", text: "Conflicts with main in 2 files. Needs you: src/b.ts, src/a.ts.", updateNow: false });
  });

  it("goes on when the files differ, or a person ACTIVELY touched the task after the earlier rounds (a comment, a review, a push, the Merge press, Update now, a go-ahead), or the earlier rounds were another pull request's", async () => {
    for (const [name, runs, humanAt] of [
      ["other files", (w: Awaited<ReturnType<typeof world>>) => [earlier(w, { files: ["src/x.ts"], fileCount: 1 }), earlier(w, { files: ["src/x.ts"], fileCount: 1 })], -10],
      ["an active touch since", (w: Awaited<ReturnType<typeof world>>) => [earlier(w), earlier(w, { at: w.clock.ms - 3 * MINUTE })], -1],
      ["another pull request", (w: Awaited<ReturnType<typeof world>>) => [earlier(w, { number: w.pr.number + 7 }), earlier(w, { number: w.pr.number + 7 })], -10],
      ["only one earlier round", (w: Awaited<ReturnType<typeof world>>) => [earlier(w)], -10],
    ] as const) {
      const w = await world("conflict");
      await w.pass();
      await seed(w, runs(w), w.clock.ms + humanAt * MINUTE);
      await conflictResult(w, ["src/a.ts", "src/b.ts"]);
      expect(await w.workflow(), name).toMatchObject({ fixSource: "conflict" });
    }
  });

  it("gives a fix up when it fails the project's checks the second time (not the first): the same stage and state, so an older release reads it as it always did, with the conflict stop words", async () => {
    const w = await world("conflict");
    await conflictResult(w, ["src/a.ts"]);
    const fixing = await w.workflow();
    expect(fixing).toMatchObject({ fixSource: "conflict" });
    const now = new Date(w.clock.ms).toISOString();
    const blocked = { ...fixing, state: "BLOCKED" as const, blockReason: "the checks failed" };
    expect(await conflictFixStop(w.h.deps, TASK_ID, fixing, "the checks failed", now, blocked)).toBe(blocked);
    await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("humanAt", w.clock.ms + MINUTE), change.set("activeAt", w.clock.ms + MINUTE)] });
    const stopped = await conflictFixStop(w.h.deps, TASK_ID, fixing, "the checks failed", now, blocked);
    expect(stopped).toMatchObject({ stage: fixing.stage, state: "BLOCKED", fixSource: "conflict", blockReason: branchConflictStopMessage("", "checks") });
    expect(WorkflowSnapshotSchema.safeParse(stopped).success).toBe(true);
    expect(((await w.trackingRow())?.["conflictRuns"] as Array<{ failed: number }>)[0]?.failed).toBe(2);
    // Any other fix is not this rule's.
    expect(await conflictFixStop(w.h.deps, TASK_ID, { ...fixing, fixSource: "ci" }, "the checks failed", now, blocked)).toBe(blocked);
    // A round that changed nothing is not a failed check.
    expect(await conflictFixStop(w.h.deps, TASK_ID, fixing, WORKFLOW_BLOCK_REASONS.fixChangedNothing, now, blocked)).toBe(blocked);
  });

  it("S2, fail closed: a failure of a conflict fix that cannot be counted (the history cannot be written) gives the unreadable stop at the same stage and state, so no Retry is offered for it", async () => {
    const w = await world("conflict");
    await conflictResult(w, ["src/a.ts"]);
    const fixing = await w.workflow();
    const blocked = { ...fixing, state: "BLOCKED" as const, blockReason: "the checks failed" };
    const lost = { ...w.h.deps, store: wrapStore(w.h.deps.store, { update: async () => ({ applied: false }) }) };
    const stopped = await conflictFixStop(lost, TASK_ID, fixing, "the checks failed", new Date(w.clock.ms).toISOString(), blocked);
    expect(stopped).toMatchObject({ stage: fixing.stage, state: "BLOCKED", fixSource: "conflict", blockReason: branchConflictStopMessage("", "unreadable") });
    expect(WorkflowSnapshotSchema.safeParse(stopped).success).toBe(true);
    await w.world.setWorkflow({ ...stopped, stage: "VERIFY" });
    await expect(retryBlockedStep(w.h.deps, TASK_ID)).rejects.toThrow(CONFLICT_FIX_STOPPED_RETRY);
  });

  it("refuses a Retry of that block in words (no third paid try), and the card says the stop", async () => {
    const w = await world("conflict");
    await conflictResult(w, ["src/a.ts"]);
    const stopped = (await conflictFixStopTwice(w, await w.workflow()))!;
    await w.world.setWorkflow({ ...stopped, stage: "VERIFY" });
    await expect(retryBlockedStep(w.h.deps, TASK_ID)).rejects.toThrow(CONFLICT_FIX_STOPPED_RETRY);
    expect(await w.lineOf()).toMatchObject({ kind: "conflict_needs_you", updateNow: false });
  });
});

async function conflictFixStopTwice(w: Awaited<ReturnType<typeof world>>, fixing: Awaited<ReturnType<Awaited<ReturnType<typeof world>>["workflow"]>>) {
  const now = new Date(w.clock.ms).toISOString();
  const blocked = { ...fixing, state: "BLOCKED" as const, blockReason: "the checks failed" };
  await conflictFixStop(w.h.deps, TASK_ID, fixing, "the checks failed", now, blocked);
  const stopped = await conflictFixStop(w.h.deps, TASK_ID, fixing, "the checks failed", now, blocked);
  return stopped === blocked ? undefined : stopped;
}

// PR-SYNC-3 step 4 (shares this file's hosted world): "Keep pull requests up to date: never" is the project's choice that Rovara does not update branches on its own.
describe("PR-SYNC-3 step 4: keep pull requests up to date, never", () => {
  it("leaves a behind branch alone, says the project updates branches by hand, and still syncs at once on Update now", async () => {
    const w = await world("behind", { keepUpToDate: "never" });
    await w.pass();
    expect((await w.workflow()).branchSync, "never: nothing on its own, even with an approval counted").toBeUndefined();
    expect(await w.lineOf()).toMatchObject({ kind: "behind", text: "4 commits behind main. You update branches on GitHub; Rovara won't update it on its own. Updating may need a new approval.", updateNow: true });
    expect((await w.update()).status).toBe(200);
    await w.pass();
    expect((await w.workflow()).branchSync).toMatchObject({ reason: "behind" });
  });

  it("asks before fixing a conflict, in words that say the project updates by hand, and the go-ahead starts the fix", async () => {
    const w = await world("conflict", { keepUpToDate: "never" });
    await w.pass();
    expect(await w.workflow()).toMatchObject({ state: "BLOCKED", blockReason: "This pull request conflicts with main. Fix it?" });
    expect(await w.lineOf()).toMatchObject({ kind: "conflict_go_ahead", text: "Conflicts with main. You update branches on GitHub, so Rovara waits for your go-ahead to fix it. Updating will need a new approval.", updateNow: true });
    expect((await w.update()).status).toBe(200);
    await w.pass();
    expect((await w.workflow()).branchSync).toMatchObject({ reason: "conflict", approved: true });
  });

  it("a project that did not choose it (the default) updates a behind branch on its own, as before", async () => {
    const w = await world("behind");
    await w.pass();
    expect((await w.workflow()).branchSync).toMatchObject({ reason: "behind" });
  });
});

// OP-SYNC 1226: the end of a merge of the base is recorded on the task as it is. A write the workflow refuses (another writer moved its revision between the read and the commit: merge tracking does when another pull
// request of the task merges or closes) used to be dropped without a word, leaving the task at WAIT_FOR_MERGE/RUNNING with no one to look at it again; and a conflict round was already kept in the history.
describe("OP-SYNC 1226: a merge of the base whose end the workflow refuses", () => {
  /** The first `times` commits of the task's workflow are refused, each because another writer moved its revision first. */
  const refusing = (w: Awaited<ReturnType<typeof world>>, times: number, seen: { refused: number }) => {
    const store = w.h.deps.store;
    const key = taskKey(TASK_ID);
    return { ...w.h.deps, store: wrapStore(store, { transact: async (items: Array<{ kind: string; key?: { pk: string; sk: string } }>) => {
      if (seen.refused < times && items.some((item) => item.kind === "update" && item.key?.pk === key.pk && item.key.sk === key.sk)) {
        seen.refused += 1;
        const current = (await readTask(w.h.deps, TASK_ID))!.workflow!;
        await store.update({ key, ops: [change.set(["workflow", "revision"], current.revision + 1)] });
      }
      return store.transact(items as never);
    } }) };
  };
  async function ready(conflicts: string[] | undefined) {
    const w = await world("conflict");
    await w.pass();
    const queued = await w.workflow();
    expect(queued).toMatchObject({ state: "READY", branchSync: { reason: "conflict" } });
    await w.world.setWorkflow(startWorkflowBranchSyncRun(queued, new Date(w.clock.ms).toISOString()));
    const branch = w.pr.model.getChangeRequest(String(w.pr.number)).sourceBranch;
    const operation = { id: "op-sync-1", maintenance: { action: "sync", repository: "app", pullRequestNumber: w.pr.number, headBranch: branch, baseBranch: "main", expectedHeadCommit: w.pr.head, workflowSync: { baseCommit: "e".repeat(40), expectedHeadCommit: w.pr.head } } } as never;
    const result = { action: "sync", repository: "app", number: w.pr.number, url: w.pr.model.crUrl(String(w.pr.number)), state: "open", headBranch: branch, baseBranch: "main", previousCommit: w.pr.head, commit: w.pr.head, ...(conflicts === undefined ? {} : { conflicts }), checks: [], reconciled: true };
    const end = (deps: typeof w.h.deps, which: unknown = operation) => async () => recordMaintained(deps, (await readTask(w.h.deps, TASK_ID))!, which as never, { status: "SUCCEEDED", outcome: { kind: "published", result } as never });
    const runs = async () => ((await w.trackingRow())?.["conflictRuns"] ?? []) as unknown[];
    return { w, end, runs, operation };
  }

  it("a conflict result whose commit is refused is recorded on the task read again, and its round is kept in the history once", async () => {
    const { w, end, runs } = await ready(["src/a.ts"]);
    const seen = { refused: 0 };
    await end(refusing(w, 1, seen))();
    expect(seen.refused).toBe(1);
    expect(await w.workflow()).toMatchObject({ stage: "IMPLEMENT", fixSource: "conflict", fixRounds: { conflict: 1 } });
    expect(await runs()).toHaveLength(1);
  });

  it("a merge that pushed nothing, refused once, is recorded too: the task waits for the merge again", async () => {
    const { w, end } = await ready(undefined);
    const seen = { refused: 0 };
    await end(refusing(w, 1, seen))();
    expect(seen.refused).toBe(1);
    expect((await w.workflow()).branchSync).toBeUndefined();
    expect(await w.workflow()).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
  });

  it("refused every time it is tried, the task stops with the merge's own words and Rovara keeps no round that never started", async () => {
    const { w, end, runs } = await ready(["src/a.ts"]);
    const seen = { refused: 0 };
    await end(refusing(w, 3, seen))();
    expect(seen.refused).toBe(3);
    expect(await w.workflow()).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: branchSyncGiveUpMessage("other") });
    expect((await w.workflow()).branchSync).toBeUndefined();
    expect((await w.workflow()).fixSource).toBeUndefined();
    expect(await runs()).toHaveLength(0);
  });

  it("the end of an earlier merge, repeated after a newer merge of the same pull request began, leaves that merge alone (and keeps no round); the newer merge's own end is recorded", async () => {
    const { w, end, runs, operation } = await ready(["src/a.ts"]);
    const workspaceId = (await readTask(w.h.deps, TASK_ID))!.workspaceId;
    // The merge world's workspace is not a record of its own: the operations are read from the workspace, so it is made one.
    await w.h.store.put({ item: { ...workspaceKey(ORG, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: ORG, orgId: ORG, ownerKey: "owner-1" } });
    const keys = await workspaceKeys(w.h.deps, workspaceId);
    const stored = (id: string, fence: number) => ({ ...keys.operationKey(id), entityType: "OPERATION", id, kind: "maintain", workspaceId, companyId: ORG, fence, status: "RUNNING", createdAt: new Date(w.clock.ms).toISOString(), maintenance: (operation as { maintenance: unknown }).maintenance });
    await w.h.store.put({ item: stored("op-sync-old", 1) as never });
    await w.h.store.put({ item: stored("op-sync-new", 2) as never });
    const before = await w.workflow();
    await end(w.h.deps, { ...(operation as object), kind: "maintain", id: "op-sync-old", workspaceId, fence: 1 })();
    expect(await w.workflow()).toEqual(before);
    expect(await runs()).toHaveLength(0);
    await end(w.h.deps, { ...(operation as object), kind: "maintain", id: "op-sync-new", workspaceId, fence: 2 })();
    expect(await w.workflow()).toMatchObject({ stage: "IMPLEMENT", fixSource: "conflict" });
    expect(await runs()).toHaveLength(1);
  });

  it("the stop it offers Retry for is one Retry gets past", async () => {
    const { w, end } = await ready(undefined);
    await end(refusing(w, 3, { refused: 0 }))();
    expect(await w.workflow()).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: branchSyncGiveUpMessage("other") });
    expect(await w.lineOf()).toMatchObject({ kind: "gave_up", updateNow: true });
    await retryBlockedStep(w.h.deps, TASK_ID);
    expect(await w.workflow()).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
  });

  it("a task closed, or moved off this merge, between the tries is left as it is and keeps no round", async () => {
    for (const other of ["closed", "moved"] as const) {
      const { w, end, runs } = await ready(["src/a.ts"]);
      const store = w.h.deps.store;
      const key = taskKey(TASK_ID);
      const deps = { ...w.h.deps, store: wrapStore(store, { transact: async (items: Array<{ kind: string; key?: { pk: string; sk: string } }>) => {
        if (items.some((item) => item.kind === "update" && item.key?.pk === key.pk && item.key.sk === key.sk)) {
          const current = (await readTask(w.h.deps, TASK_ID))!.workflow!;
          await store.update({ key, ops: other === "closed" ? [change.set(["closedAt"], new Date(w.clock.ms).toISOString())] : [change.set(["workflow", "revision"], current.revision + 1), change.set(["workflow", "state"], "BLOCKED")] });
        }
        return store.transact(items as never);
      } }) };
      await end(deps)();
      const after = await w.workflow();
      expect(after.fixSource, other).toBeUndefined();
      expect(after.branchSync !== undefined || after.state === "BLOCKED", other).toBe(true);
      expect(await runs(), other).toHaveLength(0);
    }
  });
});

describe("Update now after Rovara gave up on a merge of the base (OP-FIX 1227)", () => {
  // The workflow after the stop, whatever stopped it: the merge failed twice for real, or its preparation failed PREPARATION_FAILURES_MAX times in a row. The task keeps waiting for its merge (quiet), the head is the one recorded.
  const stops = [{ name: "the merge failed twice", failed: "real" }, { name: "its preparation failed in a row (the snapshot holds the same as for a merge that failed)", failed: "preparation" }] as const;

  it.each(stops)("$name: the press lets it try once more, a failure of that try stops it again, and the stop is not reopened until the person asks again", async ({ failed }) => {
    const w = await world("behind");
    const given = async (): Promise<void> => {
      const workflow = await w.workflow();
      await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(WorkflowSnapshotSchema.parse({ ...workflow, syncFailures: { headSha: w.pr.head, count: SYNC_FAILURES_MAX }, revision: workflow.revision + 1 }))) as never)] });
    };
    await given();
    await w.pass();
    expect((await w.workflow()).branchSync, "given up: nothing is tried on its own").toBeUndefined();
    expect(await w.lineOf(), "the line offers Update now").toMatchObject({ kind: "behind", updateNow: true });
    expect(await w.update()).toMatchObject({ status: 200, body: { status: "UPDATE_REQUESTED" } });
    expect((await w.workflow()).syncFailures).toEqual({ headSha: w.pr.head, count: SYNC_FAILURES_MAX - 1 });
    await w.pass();
    expect((await w.workflow()).branchSync, "the one more try starts").toMatchObject({ reason: "behind" });
    // Its end fails the same way: the stop stands again, and the ask that is still standing does not start another (no loop).
    const trying = await w.workflow();
    const stopped = endWorkflowBranchSync(trying, new Date(w.clock.ms).toISOString(), { failed, preparationInARow: PREPARATION_FAILURES_MAX });
    expect(stopped.syncFailures?.count).toBe(SYNC_FAILURES_MAX);
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(stopped)) as never)] });
    for (let pass = 0; pass < 3; pass += 1) { w.clock.ms += 5 * MINUTE; await w.pass(); }
    expect((await w.workflow()).branchSync, "one ask, one try").toBeUndefined();
    // A second ask, minutes later, is one more try.
    w.clock.ms += 5 * MINUTE;
    expect(await w.update()).toMatchObject({ status: 200 });
    await w.pass();
    expect((await w.workflow()).branchSync).toMatchObject({ reason: "behind" });
  });

  it("the ask is not recorded as done when the one more try could not be let go: the press again, within the minute too, is a new ask", async () => {
    const w = await world("behind");
    const workflow = await w.workflow();
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(WorkflowSnapshotSchema.parse({ ...workflow, syncFailures: { headSha: w.pr.head, count: SYNC_FAILURES_MAX }, revision: workflow.revision + 1 }))) as never)] });
    await w.pass();
    const transact = w.h.store.transact.bind(w.h.store);
    let broken = true;
    (w.h.store as { transact: unknown }).transact = async (items: Array<{ kind: string; key?: { pk: string; sk: string } }>) => {
      if (broken && items.some((item) => item.kind === "update" && item.key?.pk === taskKey(TASK_ID).pk && item.key.sk === taskKey(TASK_ID).sk)) { broken = false; throw new Error("store down"); }
      return (transact as (value: unknown) => unknown)(items);
    };
    await w.update().catch(() => undefined);
    expect(broken, "the write that lets the try go failed once").toBe(false);
    expect((await w.workflow()).syncFailures, "not let go").toEqual({ headSha: w.pr.head, count: SYNC_FAILURES_MAX });
    expect((await w.trackingRow())?.["syncAskedAt"], "the ask is not on record").toBeUndefined();
    expect(await w.update(), "the same press again").toMatchObject({ status: 200 });
    expect((await w.workflow()).syncFailures, "now let go").toEqual({ headSha: w.pr.head, count: SYNC_FAILURES_MAX - 1 });
  });

  it("the ask is not recorded as done either when the write that lets the try go is refused (the task moved meanwhile)", async () => {
    const w = await world("behind");
    const workflow = await w.workflow();
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(WorkflowSnapshotSchema.parse({ ...workflow, syncFailures: { headSha: w.pr.head, count: SYNC_FAILURES_MAX }, revision: workflow.revision + 1 }))) as never)] });
    await w.pass();
    const transact = w.h.store.transact.bind(w.h.store);
    let refusing = true;
    (w.h.store as { transact: unknown }).transact = async (items: Array<{ kind: string; key?: { pk: string; sk: string } }>) => {
      if (refusing && items.some((item) => item.kind === "update" && item.key?.pk === taskKey(TASK_ID).pk && item.key.sk === taskKey(TASK_ID).sk)) return { applied: false };
      return (transact as (value: unknown) => unknown)(items);
    };
    await w.update().catch(() => undefined);
    expect((await w.workflow()).syncFailures, "not let go").toEqual({ headSha: w.pr.head, count: SYNC_FAILURES_MAX });
    expect((await w.trackingRow())?.["syncAskedAt"], "the ask is not on record").toBeUndefined();
    refusing = false;
    expect(await w.update(), "the press again").toMatchObject({ status: 200 });
    expect((await w.workflow()).syncFailures, "now let go").toEqual({ headSha: w.pr.head, count: SYNC_FAILURES_MAX - 1 });
  });

  it("the same ask pressed again within a minute is the same ask: it does not reopen a stop that the first one's try just made", async () => {
    const w = await world("behind");
    const workflow = await w.workflow();
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(WorkflowSnapshotSchema.parse({ ...workflow, syncFailures: { headSha: w.pr.head, count: SYNC_FAILURES_MAX }, revision: workflow.revision + 1 }))) as never)] });
    await w.update();
    const once = (await w.workflow()).revision;
    await w.update();
    expect((await w.workflow()).revision, "no second reopening").toBe(once);
  });
});

// Each pass moves the clock past the tracking row's wait.
void MINUTE;
