// PR-SYNC-2, end to end on the hosted world (the real tracking pass over the fake host, the real task flow, the real route): the tracking pass keeps the facts the status line needs beside the row, the readiness read says the line,
// and "Update now" (POST /v1/app/tasks/{id}/merge/update) makes Rovara update at once through the SAME deciders: a pause or a red optional check does not hold it, "suggest" does not stop it, a conflict that was only asked about
// is let go on by the Retry of that ask, a head that moved or a reader refuses it.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ON_THE_WEBSITE_MESSAGE, branchConflictStopMessage, change, startWorkflowBranchSyncRun, type AuditEvent, type OrgRole } from "@agentx/contracts";
import { HOSTED_MERGE_WORDS, MERGE_UPDATE_PRESSED_AUDIT, isHostedMergePath, routeHostedMerge, type HostedMergeWiring } from "../../packages/broker/src/core-host/hosted-merge-routes.js";
import { createHostedBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { uninstallBranchSyncDeciders } from "../../packages/broker/src/core/branch-sync/branch-sync.js";
import { uninstallCiFixDecider } from "../../packages/broker/src/core/ci-fix/ci-fix.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { soleOwnerPeople } from "../../packages/broker/src/core/merge/people.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { recordMaintained } from "../../packages/broker/src/core/build-step/maintain.js";
import { TASK_ID } from "../support/merge-world.js";
import { ORG, OWNER, host } from "../support/service-host.js";

afterEach(() => { uninstallCiFixDecider(); uninstallBranchSyncDeciders(); vi.restoreAllMocks(); });

const MINUTE = 60_000;
const DAY = 86_400_000;

async function world(kind: "behind" | "conflict", options: { autonomy?: "suggest"; behindBy?: number; idleDays?: number } = {}) {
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
  const jobs = createHostedBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, repository: w.world.host.repository, people: soleOwnerPeople, ciMode: async () => "their_ci_fix" as const, now: () => new Date(w.clock.ms) });
  const trackingRow = () => w.h.store.get(recoveryRowKey(TASK_ID));
  // Nobody has touched the pull request for that long (set before the first pass, which would otherwise start the clock now).
  if (options.idleDays !== undefined) await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("humanAt", w.clock.ms - options.idleDays * DAY)] });
  const pass = async () => {
    // The row is due, and (a pull request nobody has touched is seeded as touched now by the pass itself).
    await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("nextAttemptAt", 0)] });
    return jobs["merge-tracking"].pass({ budgetMs: 1000 });
  };
  const audited: AuditEvent[] = [];
  const audit = { stage: () => [], record: async (event: AuditEvent) => { audited.push(event); } };
  const wiring: HostedMergeWiring = {
    projectGrantRole: async () => undefined, merge: () => w.world.deps, afterMerge: async () => undefined,
  };
  const call = async (method: "GET" | "POST", who: { role?: OrgRole; webApp?: boolean; personId?: string; heads?: unknown; raw?: string } = {}, path = `/v1/app/tasks/${TASK_ID}/merge`) => {
    const answer = await routeHostedMerge({
      request: { method, path, headers: {}, body: who.raw ?? (method === "POST" ? JSON.stringify({ expectedHeads: who.heads ?? [{ repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head }] }) : undefined) } as never,
      path, principal: { ...OWNER, personId: who.personId ?? OWNER.personId } as never, companyId: ORG, role: who.role ?? "member", flow: w.h.deps, wiring, audit, now: () => w.clock.ms, webApp: who.webApp ?? true,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as any };
  };
  const update = (who: Parameters<typeof call>[1] = {}) => call("POST", who, `/v1/app/tasks/${TASK_ID}/merge/update`);
  const lineOf = async () => ((await call("GET")).body.branch as Array<{ kind: string; text: string; updateNow: boolean }>)[0];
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
    expect(await w.lineOf()).toEqual({ repositoryId: "app", number: 1, kind: "idle", text: "Paused: no activity for 3 days.", updateNow: true });
  });

  it("says the base is failing when the base's required checks fail, and offers no Update now (pressing would be held too)", async () => {
    const w = await world("behind");
    const base = w.pr.model.headOf(w.pr.model.defaultBranch);
    w.pr.model.setChecks(base, [{ name: "ci", state: "completed", conclusion: "failure", required: false, url: "", runId: "31" }]);
    await w.pass();
    expect(await w.lineOf()).toMatchObject({ kind: "base_failing", text: "main is failing its checks. Waiting for it to pass.", updateNow: false });
    expect(await w.update()).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: HOSTED_MERGE_WORDS.nothingToUpdate } } });
    // The hold clears the next pass after the base is green again, and the update starts on its own.
    w.pr.model.setChecks(base, [{ name: "ci", state: "completed", conclusion: "success", required: false, url: "", runId: "31" }]);
    await w.pass();
    expect((await w.workflow()).branchSync).toMatchObject({ reason: "behind" });
    expect(await w.lineOf()).toMatchObject({ kind: "updating", text: "Updating the branch with main now.", updateNow: false });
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
    expect(await w.lineOf()).toMatchObject({ kind: "behind", text: "4 commits behind main. Rovara updates it when you merge.", updateNow: true });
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
      request: { method: "POST", path: `/v1/app/tasks/${TASK_ID}/merge/update`, headers: {}, body: JSON.stringify({ expectedHeads: [{ repositoryId: "app", number: 1, headSha: w.pr.head }] }) } as never,
      path: `/v1/app/tasks/${TASK_ID}/merge/update`, principal: OWNER as never, companyId: ORG, role: "member", flow: w.h.deps,
      wiring: { projectGrantRole: async () => undefined, merge: () => w.world.deps, afterMerge: async () => undefined }, audit: { stage: () => [], record: async () => { throw new Error("audit down"); } } as never, now: () => w.clock.ms, webApp: true,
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
    const running = startWorkflowBranchSyncRun(queued as never, new Date(w.clock.ms).toISOString());
    await w.world.setWorkflow(running as never);
    const task = (await readTask(w.h.deps, TASK_ID))!;
    const branch = w.pr.model.getChangeRequest(String(w.pr.number)).sourceBranch;
    const operation = { maintenance: { action: "sync", repository: "app", pullRequestNumber: w.pr.number, headBranch: branch, baseBranch: "main", expectedHeadCommit: w.pr.head, workflowSync: { baseCommit: "e".repeat(40), expectedHeadCommit: w.pr.head } } } as never;
    const result = { action: "sync", repository: "app", number: w.pr.number, url: w.pr.model.crUrl(String(w.pr.number)), state: "open", headBranch: branch, baseBranch: "main", previousCommit: w.pr.head, commit: w.pr.head, conflicts: ["src/a.ts", "src/b.ts"], checks: [], reconciled: true };
    await recordMaintained(w.h.deps, task, operation, { status: "SUCCEEDED", outcome: { kind: "published", result } as never });
    expect(await w.workflow()).toMatchObject({ fixSource: "conflict" });
    expect((await w.trackingRow())?.["branchNotes"]).toEqual([expect.objectContaining({ head: w.pr.head, files: ["src/a.ts", "src/b.ts"], fileCount: 2 })]);
    expect(await w.lineOf()).toMatchObject({ kind: "conflict_fixing", text: "Conflicts with main. Fixing now. Updating will need a new approval.", updateNow: false });
    // The rounds used up: the task waits for a person, and the line names the files.
    await w.world.setWorkflow({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: branchConflictStopMessage("main"), fixRounds: { ci: 0, conflict: 2, feedbackAuto: 0 } } as never);
    expect(await w.lineOf()).toMatchObject({ kind: "conflict_needs_you", text: "Conflicts with main in 2 files. Needs you: src/a.ts, src/b.ts.", updateNow: false });
  });
});

// Each pass moves the clock past the tracking row's wait.
void MINUTE;
