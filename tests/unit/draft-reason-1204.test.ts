// G1204-168 (beta walk, 4 December): a pull request that opened as a draft in a repository with no CI sat for five minutes under "The pull request is still a draft." with Merge locked and nothing to do. Rovara
// always opens pull requests as drafts (a person merges); the merge card now says WHY it is still a draft and what comes next, and a person who may merge can press "Mark ready for review" (a write Rovara already makes,
// `markReady`: it takes the pull request out of draft and never merges).
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { describe, expect, it } from "vitest";
import { MERGE_NOT_READY_MESSAGES as M, change, type AuditEvent, type CodeHost, type OrgId, type OrgRole } from "@agentx/contracts";
import { FakeCodeHost, type FakeHostModel } from "@agentx/broker/fakes";
import { MARK_READY_PRESSED_AUDIT, isHostedMergePath, routeHostedMerge, type HostedMergeWiring } from "../../packages/broker/src/core-host/hosted-merge-routes.js";
import { draftStateOf } from "../../packages/broker/src/core/merge/draft-reason.js";
import { proofHoldKey } from "../../packages/broker/src/core/merge/proof-hold.js";
import { MARK_READY_WORDS } from "../../packages/broker/src/core/merge/mark-ready.js";
import { taskRecordKey } from "../../packages/broker/src/core/merge/store.js";
import { ORG, TASK_ID, mergeWorld, type MergeWorld } from "../support/merge-world.js";

type Body = Record<string, any>;
const OWNER = "owner-1", STRANGER = "stranger-1";

const open = { state: "open" as const, draft: true, ci: "pending" as const, checksEverSeen: false };

describe("why a pull request is a draft (draftStateOf)", () => {
  it("says nothing for a pull request that is ready or not open", () => {
    expect(draftStateOf({ ...open, draft: false })).toBeUndefined();
    expect(draftStateOf({ ...open, state: "closed" })).toBeUndefined();
  });
  it("a head no check has reported on yet is Rovara still settling, and offers Mark ready", () => {
    expect(draftStateOf(open)).toEqual({ code: "settling", words: M.draftSettling, markReady: { offered: true } });
    expect(M.draftSettling).toContain("mark it ready for review yourself");
  });
  it("checks that are running, failing, unreadable or missing each say their own reason", () => {
    expect(draftStateOf({ ...open, checksEverSeen: true })).toMatchObject({ code: "checks_running", words: M.draftChecksRunning, markReady: { offered: true } });
    expect(draftStateOf({ ...open, ci: "failing" })).toMatchObject({ code: "checks_failing", words: M.draftChecksFailing, markReady: { offered: false } });
    expect(draftStateOf({ ...open, ci: "unreadable" })).toMatchObject({ code: "checks_unreadable", words: M.ciNotReadable });
    expect(draftStateOf({ ...open, ci: "required_missing" })).toMatchObject({ code: "required_missing", words: M.requiredMissing });
  });
  it("no CI at all says only Rovara's own checks ran; passing CI with Rovara's own checks still pending says the same", () => {
    expect(draftStateOf({ ...open, ci: "none" })).toMatchObject({ code: "own_checks", words: M.draftNoCi, markReady: { offered: true } });
    expect(draftStateOf({ ...open, ci: "passing" })).toMatchObject({ code: "own_checks", words: M.draftOwnChecks });
  });
  it("a hold Rovara recorded is said as the hold, and a press GitHub already refused is not offered again", () => {
    expect(draftStateOf({ ...open, readyHold: { reason: "growth", detail: "x" } as never })).toMatchObject({ code: "held", markReady: { offered: true } });
    expect(draftStateOf({ ...open, readyHold: { reason: "mark_ready_refused", detail: "x" } as never })).toMatchObject({ code: "held", markReady: { offered: false } });
  });
});

async function hosted(options: { draft?: boolean; ci?: "pending" | "none" | "failing" | "passing"; checksEverSeen?: boolean; grant?: "administrator" } = {}) {
  const fakes: FakeCodeHost[] = [];
  const world: MergeWorld = await mergeWorld({ allowSelfApproval: true, codeHost: (model: FakeHostModel) => { const fake = new FakeCodeHost(model); fakes.push(fake); return Object.create(fake, { kind: { value: "github" } }) as CodeHost; } });
  const pr = world.prs[0]!;
  if (options.draft !== false) pr.model.getChangeRequest(String(pr.number)).draft = true;
  await world.seedTracking({ draft: options.draft !== false, ci: options.ci ?? "pending", checksEverSeen: options.checksEverSeen ?? false, headByRovara: true });
  await world.store.update({ key: taskRecordKey(TASK_ID), ops: [change.set(["companyId"], ORG), change.set(["developerId"], OWNER)] });
  const woken: string[] = [];
  const audited: AuditEvent[] = [];
  const audit = { stage: () => [], record: async (event: AuditEvent) => { audited.push(event); } };
  const flow = { store: world.store, companyId: ORG, access: { canAct: async (principal: { personId: string }, task: { developerId: string }) => principal.personId === task.developerId, canRead: async () => true } } as never;
  const wiring: HostedMergeWiring = { projectGrantRole: async () => options.grant, merge: () => ({ ...world.deps, requirePassingCi: true }), afterMerge: async (taskId) => { woken.push(taskId); } };
  const call = async (method: "GET" | "POST", who: { person?: string; role?: OrgRole; webApp?: boolean; heads?: unknown; raw?: string; company?: OrgId } = {}, path = `/v1/app/tasks/${TASK_ID}/merge`) => {
    const answer = await routeHostedMerge({
      request: { method, path, headers: {}, body: who.raw ?? (method === "POST" ? JSON.stringify({ expectedHeads: who.heads ?? [{ repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head }] }) : undefined) } as never,
      path, principal: { companyId: who.company ?? ORG, personId: who.person ?? OWNER, displayName: "P", roles: [], provider: "rovara" }, companyId: ORG, role: who.role ?? "member", flow, wiring, audit, now: () => world.now.value, webApp: who.webApp ?? true,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Body };
  };
  const ready = (who: Parameters<typeof call>[1] = {}) => call("POST", who, `/v1/app/tasks/${TASK_ID}/merge/ready`);
  return { world, pr, call, ready, woken, audited, draftOf: () => pr.model.getChangeRequest(String(pr.number)).draft };
}

describe("the merge read says why a draft is a draft", () => {
  it("carries the reason, the head it was read for, and that Mark ready is offered to the owner (the walk's case: no check has reported)", async () => {
    const h = await hosted();
    const { status, body } = await h.call("GET");
    expect(status).toBe(200);
    expect(body["draft"]).toEqual([{ repositoryId: "app", number: h.pr.number, headSha: h.pr.head, code: "settling", words: M.draftSettling, canMarkReady: true }]);
  });
  it("the Merge card's refusal says the reason instead of 'The pull request is still a draft.'", async () => {
    const h = await hosted();
    const { body } = await h.call("GET");
    expect(body).toMatchObject({ ready: false, message: M.draftSettling });
    expect(body["message"]).not.toBe(M.draft);
  });
  it("a reader who may not merge gets no draft lines (the merge core is never read for them)", async () => {
    const h = await hosted();
    const { body } = await h.call("GET", { person: STRANGER });
    expect(body["mayMerge"]).toBe(false);
    expect(body["draft"]).toBeUndefined();
  });
  it("a failing check says Rovara is working on it and offers no press, with the next step", async () => {
    const h = await hosted({ ci: "failing" });
    const { body } = await h.call("GET");
    expect(body["draft"]).toEqual([expect.objectContaining({ code: "checks_failing", canMarkReady: false })]);
    expect(JSON.stringify(body["draft"])).toContain("failing checks");
  });
  it("a pull request that is ready has no draft line", async () => {
    const h = await hosted({ draft: false, ci: "pending" });
    expect((await h.call("GET")).body["draft"]).toBeUndefined();
  });
});

describe("Mark ready for review (POST /merge/ready)", () => {
  it("is a press path, POST only", () => {
    expect(isHostedMergePath(`/v1/app/tasks/${TASK_ID}/merge/ready`, "POST")).toBe(true);
    expect(isHostedMergePath(`/v1/app/tasks/${TASK_ID}/merge/ready`, "GET")).toBe(false);
  });
  it("takes the draft out of draft, audits first, wakes tracking, and never merges", async () => {
    const h = await hosted();
    const answer = await h.ready();
    expect(answer).toEqual({ status: 200, body: { status: "MARKED_READY", pullRequests: [{ repositoryId: "app", number: h.pr.number }] } });
    expect(h.draftOf()).toBe(false);
    expect(h.pr.model.getChangeRequest(String(h.pr.number)).state).toBe("open");
    expect(h.audited.map((event) => [event.action, event.actor.id])).toEqual([[MARK_READY_PRESSED_AUDIT, OWNER]]);
    expect(h.woken).toEqual([TASK_ID]);
  });
  it("a stranger and the CLI are refused and nothing is written", async () => {
    const h = await hosted();
    expect((await h.ready({ person: STRANGER })).status).toBe(403);
    expect((await h.ready({ webApp: false })).status).toBe(403);
    expect(h.draftOf()).toBe(true);
    expect(h.audited).toEqual([]);
  });
  it("a head that moved since the page was read is refused, and so is a body that is not the heads", async () => {
    const h = await hosted();
    const moved = await h.ready({ heads: [{ repositoryId: "app", number: h.pr.number, headSha: "f".repeat(40) }] });
    expect(moved.status).toBe(409);
    expect((await h.ready({ raw: JSON.stringify({ expectedHeads: [], x: 1 }) })).status).toBe(400);
    expect(h.draftOf()).toBe(true);
  });
  it("a head that moved on the host after tracking last read it is refused at the write, not marked", async () => {
    const h = await hosted();
    h.pr.model.commit(h.pr.model.getChangeRequest(String(h.pr.number)).sourceBranch, { "other.txt": "a person pushed" });
    const answer = await h.ready();
    expect(answer).toMatchObject({ status: 409, body: { error: { message: MARK_READY_WORDS.moved } } });
    expect(h.draftOf()).toBe(true);
  });
  it("is refused with the next step while the checks are failing", async () => {
    const h = await hosted({ ci: "failing" });
    const answer = await h.ready();
    expect(answer.status).toBe(409);
    expect(JSON.stringify(answer.body)).toContain("failing checks");
    expect(h.draftOf()).toBe(true);
  });
  it("a second press, once it is ready, has nothing to mark and says so", async () => {
    const h = await hosted();
    await h.ready();
    await h.world.seedTracking({ draft: false });
    const again = await h.ready();
    expect(again.status).toBe(409);
  });
});

describe("who may press, which tasks, and what never happens (pre-review of G1204-168)", () => {
  it("a company admin and a project admin may press, like a merge decision; an ordinary member who is not the owner may not", async () => {
    const admin = await hosted();
    expect((await admin.ready({ person: STRANGER, role: "admin" })).status).toBe(200);
    const projectAdmin = await hosted({ grant: "administrator" });
    const pressed = await projectAdmin.ready({ person: STRANGER });
    expect(pressed.status).toBe(200);
    expect(projectAdmin.audited).toHaveLength(1);
    expect(projectAdmin.audited[0]).toMatchObject({ actor: { id: STRANGER }, details: { basis: "project-admin" } });
    const member = await hosted();
    expect((await member.ready({ person: STRANGER, role: "member" })).status).toBe(403);
    expect(member.draftOf()).toBe(true);
  });
  it("the audit event names who pressed, the basis, and the pull request", async () => {
    const h = await hosted();
    await h.ready();
    expect(h.audited).toHaveLength(1);
    expect(h.audited[0]).toMatchObject({ action: "task.mark_ready_pressed", actor: { type: "person", id: OWNER }, subject: { type: "task", id: TASK_ID }, details: { basis: "task-owner" } });
  });
  it("a closed task is refused and nothing is written or audited", async () => {
    const h = await hosted();
    await h.world.store.update({ key: taskRecordKey(TASK_ID), ops: [change.set(["closedAt"], "2026-11-09T00:00:00.000Z")] });
    const answer = await h.ready();
    expect(answer.status).toBe(409);
    expect(h.draftOf()).toBe(true);
    expect(h.audited).toEqual([]);
  });
  it("a person signed in to another company reads no such task, and nothing is written", async () => {
    const h = await hosted();
    const answer = await h.ready({ company: "org_other" });
    expect(answer.status).toBe(404);
    expect(h.draftOf()).toBe(true);
    expect(h.audited).toEqual([]);
  });
  it("a second press that finds the pull request already ready on GitHub writes nothing and is not an error", async () => {
    const h = await hosted();
    await h.ready();
    await h.world.seedTracking({ draft: true });
    const again = await h.ready();
    expect(again.status).toBe(200);
    expect(h.draftOf()).toBe(false);
    expect(h.pr.model.getChangeRequest(String(h.pr.number)).state).toBe("open");
  });
  it("never merges and never touches the branch: the pull request stays open on the same head", async () => {
    const h = await hosted();
    await h.ready();
    expect(h.pr.model.getChangeRequest(String(h.pr.number)).state).toBe("open");
    expect(h.audited.map((event) => event.action)).toEqual([MARK_READY_PRESSED_AUDIT]);
  });
});

describe("a draft held for the change proof is not released by this press", () => {
  const held = { reasons: ["no_check_failed_before"] as never, holds: true, overridden: false };
  it("says the proof hold, and points to the audited 'Mark ready anyway' instead of offering the press", () => {
    const state = draftStateOf({ ...open, ci: "passing" }, held);
    expect(state).toMatchObject({ code: "proof_held", markReady: { offered: false } });
    expect(JSON.stringify(state?.markReady)).toContain("Mark ready anyway");
    expect(M.draftProofHeld("x")).toContain("mark it ready anyway on the task page");
    // Once a person has overridden it, it is an ordinary draft again.
    expect(draftStateOf({ ...open, ci: "passing" }, { ...held, overridden: true })).toMatchObject({ code: "own_checks", markReady: { offered: true } });
  });
  it("the route refuses the press for a held head and writes nothing (the proof override stays the one audited way)", async () => {
    const h = await hosted({ ci: "passing" });
    await h.world.store.put({ item: { ...proofHoldKey(TASK_ID, h.pr.repositoryId, h.pr.number), entityType: "PROOF_HOLD", orgId: ORG, taskId: TASK_ID, repositoryId: h.pr.repositoryId, number: h.pr.number, headSha: h.pr.head, mode: "hold", holds: true, warns: false, relaxed: false, reasons: ["no_check_failed_before"], provenCount: 0, decidedAt: "2026-11-09T00:00:00.000Z" } });
    const read = await h.call("GET");
    expect(read.body["draft"]).toEqual([expect.objectContaining({ code: "proof_held", canMarkReady: false })]);
    const answer = await h.ready();
    expect(answer.status).toBe(409);
    expect(JSON.stringify(answer.body)).toContain("Mark ready anyway");
    expect(h.draftOf()).toBe(true);
    expect(h.audited).toEqual([]);
  });
});

describe("a proof hold is never released by this press, whatever else holds the draft (Opus review of #1884)", () => {
  const held = { reasons: ["no_check_failed_before"] as never, holds: true, overridden: false };
  it("a hold of autonomy, a GitHub refusal, re-running or unreadable checks on the held head: the press is not offered, and the reason's own words stay", () => {
    for (const item of [{ ...open, readyHold: { reason: "autonomy_suggest" } as never }, { ...open, ci: "pending" as const, checksEverSeen: true }, { ...open, ci: "unreadable" as const }, { ...open, ci: "required_missing" as const }]) {
      const state = draftStateOf(item, held)!;
      expect(state.code).not.toBe("proof_held");
      expect(state.markReady).toMatchObject({ offered: false });
      expect(JSON.stringify(state.markReady)).toContain("Mark ready anyway");
    }
    // Overridden for this head: the press is offered again.
    expect(draftStateOf({ ...open, readyHold: { reason: "autonomy_suggest" } as never }, { ...held, overridden: true })).toMatchObject({ markReady: { offered: true } });
  });
  it("the route reads the hold while checks re-run on the held head, and refuses the press", async () => {
    const h = await hosted({ ci: "pending", checksEverSeen: true });
    await h.world.store.put({ item: { ...proofHoldKey(TASK_ID, h.pr.repositoryId, h.pr.number), entityType: "PROOF_HOLD", orgId: ORG, taskId: TASK_ID, repositoryId: h.pr.repositoryId, number: h.pr.number, headSha: h.pr.head, mode: "hold", holds: true, warns: false, relaxed: false, reasons: ["no_check_failed_before"], provenCount: 0, decidedAt: "2026-11-09T00:00:00.000Z" } });
    expect((await h.call("GET")).body["draft"]).toEqual([expect.objectContaining({ code: "checks_running", canMarkReady: false })]);
    expect((await h.ready()).status).toBe(409);
    expect(h.draftOf()).toBe(true);
    expect(h.audited).toEqual([]);
  });
  it("a proof hold that cannot be read offers nothing (fail closed)", async () => {
    const h = await hosted({ ci: "passing" });
    const get = h.world.store.get.bind(h.world.store);
    h.world.store.get = (async (key: { pk: string; sk: string }) => { if (key.sk.startsWith("PROOF_HOLD#")) throw new Error("store down"); return get(key); });
    expect((await h.ready()).status).toBe(409);
    expect(h.draftOf()).toBe(true);
    expect(h.audited).toEqual([]);
  });
});
