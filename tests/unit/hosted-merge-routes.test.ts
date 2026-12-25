// Owner DEC 254zzz94 / 254zzz104: the in-Rovara Merge button on the hosted install (`GET/POST /v1/app/tasks/{id}/merge`, core-host/hosted-merge-routes.ts) over the REAL merge core
// (`pressMergeAsPerson`, every gate of `pressMerge` but the approver proof) on the fake GitHub host (tests/support/merge-world.ts).
// The route decides WHERE (the website only, for a press), WHO (the task owner or co-owner, a project admin, a company admin) and the company; one merge at a time per task; one answer per request id;
// audit before the core runs. The core decides everything else: approvals and self-approval, the recorded base, the scope hold, the closed task, the checks (PASSED, never "no CI"), the head, the tier.
// Mutants are listed in the PR body with the test that kills each.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MERGE_NOT_READY_MESSAGES as M, MERGE_PROOF_WORDS, ON_THE_WEBSITE_MESSAGE, change, tickBasisOf, createCandidateManifest, type AuditEvent, type CodeHost, type OrgId, type OrgRole } from "@agentx/contracts";
import { FakeCodeHost, type FakeHostModel } from "@agentx/broker/fakes";
import { HOSTED_MERGE_WORDS, MERGE_LOCK_MS, MERGE_PRESSED_AUDIT, MERGE_RESULT_AUDIT, isHostedMergePath, routeHostedMerge, type HostedMergeWiring } from "../../packages/broker/src/core-host/hosted-merge-routes.js";
import { SCOPE_HELD, riskOfTask } from "../../packages/broker/src/core/merge/merge.js";
import { readMergeTracking, taskRecordKey } from "../../packages/broker/src/core/merge/store.js";
import { ORG, TASK_ID, mergeWorld, wrapStore, type MergeWorld } from "../support/merge-world.js";
import { stageAuditOf } from "../../packages/broker/src/plugins/audit-sink/document/sink.js";
import { toAuditEventV2 } from "../../packages/broker/src/events/legacy-event.js";

const OWNER = "owner-1", CO_OWNER = "co-owner-1", MAINTAINER = "maint-1", DEVELOPER = "dev-1", STRANGER = "stranger-1", ADMIN = "admin-1";
const OTHER_COMPANY = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
type Body = Record<string, any>;
type ErrorBody = { error: { code: string; message: string } };

/** The fake host, counting the merges sent to it (and able to refuse them). */
function countingHost(model: FakeHostModel, calls: Array<{ revision: string }>, refuse: { value: boolean; from?: number; lost?: boolean }): CodeHost {
  const fake = new FakeCodeHost(model);
  return Object.create(fake, {
    kind: { value: "github" },
    merge: { value: async (...args: Parameters<NonNullable<CodeHost["merge"]>>) => {
      calls.push({ revision: args[1].revision });
      if (refuse.lost === true) throw new Error("socket hang up ghs_secret");
      if (refuse.value || (refuse.from !== undefined && calls.length >= refuse.from)) return { outcome: "refused" as const, reason: "forbidden" as const, hostMessage: "Resource not accessible by integration ghs_secret" };
      return fake.merge(...args);
    } },
  }) as CodeHost;
}

interface Options { proof?: { couldNotCheck: number; failed: number } | "unreadable"; minApprovers?: number; mergeWait?: string; changeAfterPrepare?: { workflow: { revision: number } } | { closedAt: string }; scopeUnreadable?: boolean; allowSelfApproval?: boolean; wiring?: false; audit?: "fail"; mergeThrows?: boolean; pullRequests?: Array<{ repositoryId: string; number: number }> }

async function hosted(options: Options = {}) {
  const merges: Array<{ revision: string }> = [];
  const refuse: { value: boolean; from?: number; lost?: boolean } = { value: false };
  const grantAsks: Array<[string, string, string]> = [];
  const world: MergeWorld = await mergeWorld({ allowSelfApproval: options.allowSelfApproval ?? true, codeHost: (model) => countingHost(model, merges, refuse), ...(options.pullRequests === undefined ? {} : { pullRequests: options.pullRequests }) });
  await world.seedTracking();
  // The flow reads the task as the hosted core keeps it: its company and its own person.
  await world.store.update({ key: taskRecordKey(TASK_ID), ops: [change.set(["companyId"], ORG), change.set(["developerId"], OWNER)] });
  const woken: string[] = [];
  const auditsGiven: unknown[] = [];
  const audited: AuditEvent[] = [];
  const audit = { stage: () => [], record: async (event: AuditEvent) => { if (options.audit === "fail") throw new Error("audit down"); audited.push(event); } };
  const flow = {
    store: world.store, companyId: ORG,
    access: {
      canAct: async (principal: { personId: string }, task: { developerId: string }) => principal.personId === task.developerId || principal.personId === CO_OWNER,
      canRead: async (principal: { personId: string }, task: { developerId: string }) => principal.personId === task.developerId || principal.personId === CO_OWNER || principal.personId === DEVELOPER,
    },
  } as never;
  const wiring: HostedMergeWiring = {
    // The company-layout reader: a grant is read for the membership's company only (DEC 254zzz98).
    projectGrantRole: async (personId, project, companyId) => { grantAsks.push([personId, project, companyId]); return project !== "web" || companyId !== ORG ? undefined : personId === MAINTAINER ? "administrator" : personId === DEVELOPER ? "developer" : undefined; },
    merge: (given) => {
      auditsGiven.push(given);
      if (options.mergeThrows === true) throw new Error("no ci mode");
      const store = options.scopeUnreadable !== true ? world.store : wrapStore(world.store, { get: async (key: { pk: string; sk: string }) => { if (key.sk === "SCOPE_QUESTION") throw new Error("unreadable"); return world.store.get(key); } });
      // `changeAfterPrepare`: the task as it reads from the second read on (the core reads it once to prepare and once more right before the merge).
      let reads = 0;
      const host = options.changeAfterPrepare === undefined ? world.deps.host : { ...world.deps.host, loadTask: async (taskId: string) => {
        const task = await world.deps.host.loadTask(taskId);
        reads += 1;
        if (task === undefined || reads < 2) return task;
        const after = options.changeAfterPrepare!;
        return "closedAt" in after ? { ...task, closedAt: after.closedAt } : { ...task, workflow: { ...task.workflow!, revision: after.workflow.revision } };
      } };
      const approvers = options.minApprovers === undefined ? world.deps.approvers : { ...world.deps.approvers, requirement: async (request: never) => ({ ...(await world.deps.approvers.requirement(request)), minApprovers: options.minApprovers! }) };
      const proofStanding = options.proof === undefined ? {} : { proofStanding: async () => { if (options.proof === "unreadable") throw new Error("unreadable"); return options.proof; } };
      return { ...world.deps, store, host, approvers, requirePassingCi: true, ...proofStanding, ...(options.mergeWait === undefined ? {} : { mergeWait: () => options.mergeWait }) };
    },
    afterMerge: async (taskId) => { woken.push(taskId); },
  };
  const call = async (method: "GET" | "POST", body?: unknown, who: { person?: string; role?: OrgRole; webApp?: boolean; raw?: string; company?: OrgId; principalCompany?: string } = {}) => {
    const company = who.company ?? ORG;
    const answer = await routeHostedMerge({
      request: { method, path: `/v1/app/tasks/${TASK_ID}/merge`, headers: {}, body: who.raw ?? (body === undefined ? undefined : JSON.stringify(body)) } as never,
      path: `/v1/app/tasks/${TASK_ID}/merge`,
      principal: { companyId: who.principalCompany ?? company, personId: who.person ?? OWNER, displayName: "P", roles: [], provider: "rovara" },
      companyId: company, role: who.role ?? "member", flow: company === ORG ? flow : { ...(flow as object), companyId: company } as never,
      wiring: options.wiring === false ? undefined : wiring, audit, now: () => world.now.value, webApp: who.webApp ?? true,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Body };
  };
  // What the page shows and sends back with a press (DEC 254zzz104: required): the heads tracking holds and the task's risk level.
  const shown = { expectedHeads: world.prs.map((pr) => ({ repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head })), risk: riskOfTask((await world.task()).workflow, await readMergeTracking(world.store, TASK_ID, ORG)).level };
  const press = (requestId: string = randomUUID()) => ({ requestId, ...shown });
  return { world, call, merges, refuse, audited, woken, audit, auditsGiven, press, shown, grantAsks };
}
const lockOf = (world: MergeWorld) => world.store.get({ pk: `ORG#${ORG}#HOSTED_MERGE`, sk: `${TASK_ID}#LOCK` });

describe("hosted Merge button: paths", () => {
  it("serves GET and POST on /v1/app/tasks/<uuid>/merge only", () => {
    expect(isHostedMergePath(`/v1/app/tasks/${TASK_ID}/merge`, "POST")).toBe(true);
    expect(isHostedMergePath(`/v1/app/tasks/${TASK_ID}/merge`, "GET")).toBe(true);
    expect(isHostedMergePath(`/v1/app/tasks/${TASK_ID}/merge`, "PUT")).toBe(false);
    expect(isHostedMergePath("/v1/app/tasks/not-a-uuid/merge", "POST")).toBe(false);
    expect(isHostedMergePath(`/v1/dev/tasks/${TASK_ID}/merge`, "POST")).toBe(false);
  });
});

describe("hosted Merge button: who may merge", () => {
  for (const [label, person, role, basis] of [["the task owner", OWNER, "member", "task-owner"], ["a People co-owner", CO_OWNER, "member", "task-owner"], ["a project admin", MAINTAINER, "member", "project-admin"], ["a company admin", ADMIN, "admin", "company-admin"], ["a company owner", ADMIN, "owner", "company-admin"]] as const) {
    it(`${label} merges through the merge core at the head Rovara checked`, async () => {
      const h = await hosted();
      const requestId = randomUUID();
      const answer = await h.call("POST", h.press(requestId), { person, role });
      expect(answer).toEqual({ status: 200, body: { status: "MERGED", pullRequests: [{ repositoryId: "app", number: h.world.prs[0]!.number }] } });
      expect(h.merges).toEqual([{ revision: h.world.prs[0]!.head }]);
      expect(h.audited.map((event) => [event.action, event.actor.id, event.details?.["basis"], event.details?.["requestId"]])).toEqual([[MERGE_PRESSED_AUDIT, person, basis, requestId], [MERGE_RESULT_AUDIT, person, basis, requestId]]);
      expect(h.audited[0]!.eventId).not.toBe(h.audited[1]!.eventId);
      // The core's own audit fact names the person and the website press, and the tracking row is made due so the workflow records the merge.
      expect(h.world.audit.events.some((event: AuditEvent) => event.action === "pull_request.merge_requested" && event.actor.id === person && event.details?.["approvedBy"] === "rovara-website-press")).toBe(true);
      expect(h.woken).toEqual([TASK_ID]);
      expect(await lockOf(h.world)).toBeUndefined();
      // The core is given this request's own audit sink (the stamped one), never another.
      expect(h.auditsGiven).toEqual([h.audit]);
    });
  }

  it("G1205-249: the result's audit detail keeps `merged` (a plain true) and the pull requests as text, and the event log drops nothing from it", async () => {
    const h = await hosted();
    await h.call("POST", h.press(), { person: OWNER, role: "member" });
    const result = h.audited.find((event) => event.action === MERGE_RESULT_AUDIT)!;
    expect(result.details).toMatchObject({ outcome: "merged", merged: true, pullRequests: [`app#${String(h.world.prs[0]!.number)}`] });
    // The way the audit sink maps it: `merged` is a carried change with a boolean value, nothing is dropped, nothing is logged as dropped.
    const mapped = toAuditEventV2(result);
    expect(mapped.dropped).toEqual([]);
    expect(mapped.event.changes).toEqual(expect.arrayContaining([{ key: "merged", after: true }, { key: "outcome", after: "merged" }, { key: "pull_requests", after: `app#${String(h.world.prs[0]!.number)}` }]));
    const logs: Array<Record<string, unknown>> = [];
    stageAuditOf(result, (line) => logs.push(line));
    expect(logs).toEqual([]);
    // Nothing secret: only the fixed facts, the request id, the basis, and repository ids with numbers.
    expect(JSON.stringify(mapped.event.changes)).not.toMatch(/ghs_|token|secret/iu);
  });

  it("a developer who may read the task is refused in fixed words, and nothing is sent", async () => {
    const h = await hosted();
    expect(await h.call("POST", h.press(), { person: DEVELOPER })).toEqual({ status: 403, body: { error: { code: "FORBIDDEN", message: HOSTED_MERGE_WORDS.notAllowed } } });
    expect(h.merges).toEqual([]);
    expect(h.audited).toEqual([]);
  });

  it("someone who may not read the task reads 'no such task', exactly as a missing task", async () => {
    const h = await hosted();
    const stranger = await h.call("POST", h.press(), { person: STRANGER });
    await h.world.store.delete({ key: taskRecordKey(TASK_ID) });
    expect(stranger).toEqual({ status: 404, body: { error: { code: "TASK_NOT_FOUND", message: "no such task", reason: "not_found", writes: "none" } } });
    expect(await h.call("POST", h.press())).toEqual(stranger);
    expect(h.merges).toEqual([]);
  });

  it("another company's member, even its admin, reads 'no such task'; nothing is sent", async () => {
    const h = await hosted();
    for (const request of [() => h.call("POST", h.press(), { company: OTHER_COMPANY, role: "admin", person: ADMIN }), () => h.call("GET", undefined, { company: OTHER_COMPANY, role: "admin", person: ADMIN }), () => h.call("POST", h.press(), { principalCompany: OTHER_COMPANY, role: "admin" })]) {
      expect((await request()).body).toEqual({ error: { code: "TASK_NOT_FOUND", message: "no such task", reason: "not_found", writes: "none" } });
    }
    expect(h.merges).toEqual([]);
  });
});

describe("hosted Merge button: website only", () => {
  it("a press from the CLI or an AI tool is refused with the website words before anything is read", async () => {
    const h = await hosted();
    expect(await h.call("POST", h.press(), { webApp: false, role: "owner" })).toEqual({ status: 403, body: { error: { code: "FORBIDDEN", message: ON_THE_WEBSITE_MESSAGE } } });
    expect(h.merges).toEqual([]);
    expect(h.audited).toEqual([]);
  });
});

describe("hosted Merge button: every merge-core gate holds (H1)", () => {
  const refusedBy = async (h: Awaited<ReturnType<typeof hosted>>, words: string) => {
    const answer = await h.call("POST", h.press());
    expect(answer.status).toBe(409);
    expect((answer.body as ErrorBody).error).toEqual({ code: "MERGE_NOT_READY", message: words });
    expect(h.merges).toEqual([]);
    expect(await lockOf(h.world)).toBeUndefined();
  };

  it("self-approval off: the requester's own approval is not enough (the project's rule)", async () => {
    const h = await hosted({ allowSelfApproval: false });
    await h.world.seedTracking({ review: "none", approval: undefined } as never);
    const answer = await h.call("POST", h.press());
    expect(answer.status).toBe(409);
    expect(h.merges).toEqual([]);
    expect((await h.call("GET")).body).toMatchObject({ mayMerge: true, ready: false });
  });

  it("no CI at all, and nothing recorded of Rovara's own checks: never merges", async () => {
    const h = await hosted();
    await h.world.seedTracking({ ci: "none" });
    await refusedBy(h, M.noCi);
    const body = (await h.call("GET")).body;
    expect(body).toMatchObject({ mayMerge: true, ready: false, message: M.noCi });
    // No CI is not a checks-permission problem: the page must not offer that help.
    expect(body).not.toHaveProperty("reason");
  });

  describe("no CI at all, with Rovara's own checks and reviews passed (MARK-READY round 2)", () => {
    const candidate = createCandidateManifest([{ repositoryId: "app", commitSha: "d".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "e".repeat(40) }]);
    const review = (role: string, over: Record<string, unknown> = {}) => ({ operationId: randomUUID(), candidateDigest: candidate.digest, role, provider: "scripted", version: "1", status: "PASS", findings: [], ...over });
    const passed = (over: Record<string, unknown> = {}) => ({
      candidate, verification: { candidateDigest: candidate.digest, producer: "broker", environmentId: "test", recordedAt: "2026-11-09T10:00:00.000Z", results: [{ checkId: "unit", status: "PASS" }] },
      reviews: [review("CRITIC"), review("SECURITY")], ...over,
    });
    const noCi = async (workflow: Record<string, unknown>, tracking: Record<string, unknown> = {}) => {
      const h = await hosted();
      await h.world.seedTracking({ ci: "none", ...tracking } as never);
      // The risk the person sees was judged for this code (a candidate the risk was not judged for reads as medium).
      // The pull requests as Rovara recorded them: the head it pushed, published from the checked candidate.
      const recorded = h.world.prs.map((pr) => ({ repositoryId: pr.repositoryId, number: pr.number, url: pr.model.crUrl(String(pr.number)), headSha: pr.head, headTreeSha: "d".repeat(40), candidateDigest: candidate.digest, required: true, state: "OPEN" }));
      await h.world.setWorkflow({ risk: { level: "low", reasons: ["A small change with no sensitive paths."], candidateDigest: candidate.digest }, pullRequests: recorded, ...workflow });
      return h;
    };

    it("shows Merge (a person presses it) and merges at the head Rovara checked", async () => {
      const h = await noCi(passed());
      expect((await h.call("GET")).body).toMatchObject({ mayMerge: true, ready: true });
      const answer = await h.call("POST", h.press());
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(answer.body).toMatchObject({ status: "MERGED" });
      expect(h.merges).toEqual([{ revision: h.world.prs[0]!.head }]);
    });

    it("refuses when Rovara's own checks failed or did not run, or a review blocked or did not finish", async () => {
      const failed = { ...passed().verification, results: [{ checkId: "unit", status: "FAILED" }] };
      const blocking = review("CRITIC", { status: "FINDINGS", findings: [{ text: "Builds SQL from input", origin: "INTRODUCED" }] });
      for (const workflow of [passed({ verification: failed }), passed({ verification: undefined }), passed({ reviews: [blocking, review("SECURITY")] }), passed({ reviews: [review("CRITIC", { status: "UNKNOWN", failureReason: "TIMEOUT" })] })]) {
        const h = await noCi(workflow);
        await refusedBy(h, M.noCi);
        expect((await h.call("GET")).body).toMatchObject({ mayMerge: true, ready: false, message: M.noCi });
      }
    });

    it("refuses while the review stage is blocked, and while the pull request is still a draft", async () => {
      const blocked = await noCi(passed({ stage: "REVIEW", state: "BLOCKED" }));
      await refusedBy(blocked, M.changing);
      const draft = await noCi(passed(), { draft: true });
      await refusedBy(draft, M.draftNoCi);
    });

    it("refuses a head a person pushed after Rovara's checks, in the view and at the press, and names why", async () => {
      const h = await noCi(passed());
      const pr = h.world.prs[0]!;
      const foreign = pr.model.commit(pr.model.getChangeRequest(String(pr.number)).sourceBranch, { "other.txt": "a person pushed" });
      // Tracking has seen the new head (a person's push), and an approver approved it.
      await h.world.seedTracking({ ci: "none", headSha: foreign, approval: { hostUserId: "1001", login: "priya", commitId: foreign } } as never);
      expect((await h.call("GET")).body).toMatchObject({ mayMerge: true, ready: false, message: M.noCiNewHead });
      const answer = await h.call("POST", { requestId: randomUUID(), expectedHeads: [{ repositoryId: pr.repositoryId, number: pr.number, headSha: foreign }], risk: "medium" });
      expect(answer.status).toBe(409);
      expect(h.merges).toEqual([]);
    });

    it("refuses once the head moved after the page was read", async () => {
      const h = await noCi(passed());
      const shown = h.press();
      h.world.prs[0]!.model.commit(h.world.prs[0]!.model.getChangeRequest(String(h.world.prs[0]!.number)).sourceBranch, { "other.txt": "a person pushed" });
      const answer = await h.call("POST", shown);
      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect(h.merges).toEqual([]);
    });
  });

  it("only unreadable CI answers with the reason that lets the page explain the Checks permission", async () => {
    const h = await hosted();
    await h.world.seedTracking({ ci: "unreadable" });
    expect((await h.call("GET")).body).toMatchObject({ mayMerge: true, ready: false, message: M.ciNotReadable, reason: "ci_unreadable" });
  });

  it("a closed task never merges", async () => {
    const h = await hosted();
    await h.world.store.update({ key: taskRecordKey(TASK_ID), ops: [change.set(["closedAt"], new Date(h.world.now.value).toISOString())] });
    await refusedBy(h, M.taskClosed);
    expect((await h.call("GET")).body).toMatchObject({ ready: false, message: M.taskClosed });
  });

  it("a task still being changed never merges", async () => {
    const h = await hosted();
    await h.world.setWorkflow({ stage: "REVIEW", state: "RUNNING" });
    await refusedBy(h, M.changing);
  });

  it("a pull request retargeted to another base with the same head never merges", async () => {
    const h = await hosted();
    (h.world.models.get("app")!.getChangeRequest(String(h.world.prs[0]!.number)) as unknown as { targetBranch: string }).targetBranch = "release";
    await h.world.seedTracking({ baseBranch: "release" });
    const answer = await h.call("POST", h.press());
    expect(answer.status).toBe(409);
    expect((answer.body as ErrorBody).error.message).toBe(M.baseChanged("release"));
    expect(h.merges).toEqual([]);
  });

  it("a pull request whose head moved after Rovara's checks never merges", async () => {
    const h = await hosted();
    const model = h.world.models.get("app")!;
    model.commit(model.getChangeRequest(String(h.world.prs[0]!.number)).sourceBranch, { "src/b.ts": "export const b = 2;\n" });
    const answer = await h.call("POST", h.press());
    expect(answer.status).toBe(409);
    expect(h.merges).toEqual([]);
  });

  it("a held scope never merges (planning skipped and the scope question cannot be read: the core holds)", async () => {
    const h = await hosted({ scopeUnreadable: true });
    const task = await h.world.task();
    await h.world.setWorkflow({ flow: { ...(task.workflow as unknown as { flow: object }).flow, skippedSteps: ["PLAN"] } });
    expect((await h.call("GET")).body).toMatchObject({ mayMerge: true, ready: false, message: SCOPE_HELD });
    const answer = await h.call("POST", h.press());
    expect((answer.body as ErrorBody).error).toEqual({ code: "MERGE_NOT_READY", message: SCOPE_HELD });
    expect(h.merges).toEqual([]);
  });

  it("a refused press sent again with the same request id records a second, distinct pressed event", async () => {
    const h = await hosted();
    h.refuse.value = true;
    const body = h.press();
    await h.call("POST", body);
    await h.call("POST", body);
    const pressed = h.audited.filter((event) => event.action === MERGE_PRESSED_AUDIT);
    expect(pressed).toHaveLength(2);
    expect(new Set(pressed.map((event) => event.eventId)).size).toBe(2);
  });

  it("the task read again after the merge was prepared: a new revision or a close in between merges nothing", async () => {
    for (const change of [{ workflow: { revision: 10 } }, { closedAt: "2026-11-09T10:00:01.000Z" }] as const) {
      const h = await hosted({ changeAfterPrepare: change });
      const answer = await h.call("POST", h.press());
      expect(answer.status).toBe(409);
      expect(h.merges).toEqual([]);
    }
  });

  it("what the person was shown binds the press: the heads and risk the read gave merge; other heads or another risk merge nothing", async () => {
    const h = await hosted();
    const view = (await h.call("GET")).body as { heads: Array<{ repositoryId: string; number: number; headSha: string }>; risk: string };
    expect(view.heads).toEqual([{ repositoryId: "app", number: h.world.prs[0]!.number, headSha: h.world.prs[0]!.head }]);
    expect(["low", "medium", "high"]).toContain(view.risk);
    const other = view.risk === "high" ? "low" : "high";
    expect(((await h.call("POST", { ...h.press(), risk: other })).body as ErrorBody).error).toEqual({ code: "MERGE_NOT_READY", message: M.changedAfterConfirm });
    expect(((await h.call("POST", { ...h.press(), expectedHeads: [{ ...view.heads[0]!, headSha: "f".repeat(40) }] })).body as ErrorBody).error).toEqual({ code: "MERGE_NOT_READY", message: M.changedAfterConfirm });
    expect(h.merges).toEqual([]);
    expect((await h.call("POST", { ...h.press(), expectedHeads: view.heads, risk: view.risk })).status).toBe(200);
    expect(h.merges).toHaveLength(1);
  });

  it("ONE-PLAN 1210 mocks: a proof with a requirement that couldn't be checked or failed is merged only with the tick (the count the person saw) and a typed reason of at least 10 characters, recorded with the presser; a count that moved merges nothing", async () => {
    const h = await hosted({ proof: { couldNotCheck: 2, failed: 1 } });
    expect((await h.call("GET")).body["proof"]).toEqual({ couldNotCheck: 2, failed: 1 });
    const refusal = async (extra: Body) => ((await h.call("POST", { ...h.press(), ...extra })).body as ErrorBody).error;
    expect(await refusal({})).toMatchObject({ code: "TASK_ACTION_NEEDS_INPUT" });
    expect(await refusal({ acceptUnchecked: 2 })).toMatchObject({ code: "TASK_ACTION_NEEDS_INPUT" });
    expect(await refusal({ failedReason: "a good enough reason" })).toMatchObject({ code: "TASK_ACTION_NEEDS_INPUT" });
    expect(await refusal({ acceptUnchecked: 2, failedReason: "too short" })).toMatchObject({ code: "TASK_ACTION_NEEDS_INPUT" });
    expect(await refusal({ acceptUnchecked: 3, failedReason: "a good enough reason" })).toMatchObject({ code: "MERGE_NOT_READY" });
    expect(await refusal({ acceptUnchecked: 2, failedReason: "x".repeat(501) })).toHaveProperty("code");
    expect(h.merges).toEqual([]);
    expect((await h.call("POST", { ...h.press(), acceptUnchecked: 2, failedReason: "the failing test is a known flake" })).status).toBe(200);
    expect(h.merges).toHaveLength(1);
    const accepted = (await h.world.auditRows()) as Array<{ action?: string }>;
    expect(accepted.some((row) => row.action === "task.merge_proof_accepted")).toBe(true);
  });

  it("ONE-PLAN 1210 mocks: a proof that cannot be read merges nothing, and a clean proof needs no answer", async () => {
    const unreadable = await hosted({ proof: "unreadable" });
    expect(((await unreadable.call("POST", unreadable.press())).body as ErrorBody).error.code).toBe("MERGE_NOT_READY");
    expect(unreadable.merges).toEqual([]);
    const clean = await hosted({ proof: { couldNotCheck: 0, failed: 0 } });
    expect((await clean.call("POST", clean.press())).status).toBe(200);
  });

  it("a merge the approvers point says needs more than one approver is never one person's press", async () => {
    const h = await hosted({ minApprovers: 2 });
    expect(((await h.call("POST", h.press())).body as ErrorBody).error.code).toBe("FORBIDDEN");
    expect(h.merges).toEqual([]);
  });

  it("a second review that did not run waits for the owner (the merge card's wait)", async () => {
    const h = await hosted({ mergeWait: "The second review didn't run. Acknowledge it before merging." });
    expect(((await h.call("POST", h.press())).body as ErrorBody).error).toEqual({ code: "MERGE_NOT_READY", message: "The second review didn't run. Acknowledge it before merging." });
    expect((await h.call("GET")).body).toMatchObject({ ready: false, message: "The second review didn't run. Acknowledge it before merging." });
    expect(h.merges).toEqual([]);
  });

  it("a half merge (the first merged, the second refused) wakes tracking so the workflow records what merged", async () => {
    const h = await hosted({ pullRequests: [{ repositoryId: "app", number: 1 }, { repositoryId: "lib", number: 1 }] });
    h.refuse.from = 2;
    const answer = await h.call("POST", h.press());
    expect(answer.status).toBe(409);
    expect((answer.body as ErrorBody).error.message).toContain(" merged, but ");
    expect(h.merges).toHaveLength(2);
    expect(h.woken).toEqual([TASK_ID]);
  });

  it("a merge whose answer was lost says the outcome is not confirmed yet (never 'nothing was merged') and wakes tracking", async () => {
    const h = await hosted();
    h.refuse.lost = true;
    const answer = await h.call("POST", h.press());
    expect(answer).toEqual({ status: 503, body: { error: { code: "RUNTIME_UNAVAILABLE", message: HOSTED_MERGE_WORDS.outcomeUnknown } } });
    expect(JSON.stringify(answer)).not.toContain("ghs_");
    expect(h.merges).toHaveLength(1);
    expect(h.woken).toEqual([TASK_ID]);
    expect(await lockOf(h.world)).toBeUndefined();
  });
});

describe("hosted Merge button: one merge, one answer per request", () => {
  it("the same request id again answers the stored result without asking GitHub", async () => {
    const h = await hosted();
    const body = h.press();
    const first = await h.call("POST", body);
    expect(await h.call("POST", body)).toEqual(first);
    expect(h.merges).toHaveLength(1);
    expect(h.audited.filter((event) => event.action === MERGE_PRESSED_AUDIT)).toHaveLength(1);
  });

  it("a request id another person used is refused, and nothing is sent", async () => {
    const h = await hosted();
    const body = h.press();
    await h.call("POST", body);
    expect(await h.call("POST", body, { person: MAINTAINER })).toEqual({ status: 409, body: { error: { code: "IDEMPOTENCY_CONFLICT", message: HOSTED_MERGE_WORDS.requestReused } } });
    expect(h.merges).toHaveLength(1);
  });

  it("a press while another holds the task's lock is refused; a lock that ran out is taken", async () => {
    const h = await hosted();
    await h.world.store.put({ item: { pk: `ORG#${ORG}#HOSTED_MERGE`, sk: `${TASK_ID}#LOCK`, requestId: randomUUID(), personId: CO_OWNER, until: h.world.now.value + 1 } });
    expect(await h.call("POST", h.press())).toEqual({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: HOSTED_MERGE_WORDS.inProgress } } });
    expect(h.merges).toEqual([]);
    await h.world.store.put({ item: { pk: `ORG#${ORG}#HOSTED_MERGE`, sk: `${TASK_ID}#LOCK`, requestId: randomUUID(), personId: CO_OWNER, until: h.world.now.value - 1 } });
    expect((await h.call("POST", h.press())).status).toBe(200);
  });

  it("the lock outlasts the longest merge (32 pull requests at 15 s each)", () => {
    expect(MERGE_LOCK_MS).toBeGreaterThan(32 * 15_000);
  });

  it("no audit record, no merge", async () => {
    const h = await hosted({ audit: "fail" });
    expect(await h.call("POST", h.press())).toEqual({ status: 503, body: { error: { code: "RUNTIME_UNAVAILABLE", message: HOSTED_MERGE_WORDS.notRecorded } } });
    expect(h.merges).toEqual([]);
    expect(await lockOf(h.world)).toBeUndefined();
  });

  it("a body with anything but a UUID request id is refused in fixed words", async () => {
    for (const raw of ['{"requestId":"x"}', `{"requestId":"${randomUUID()}","force":true}`, "not json", "[]", `{"requestId":"${randomUUID()}"}`, `{"requestId":"${randomUUID()}","risk":"low"}`, `{"requestId":"${randomUUID()}","expectedHeads":[{"repositoryId":"app","number":1,"headSha":"${"a".repeat(40)}"}]}`, `{"requestId":"${randomUUID()}","risk":"low","expectedHeads":[]}`]) {
      const h = await hosted();
      expect(await h.call("POST", undefined, { raw })).toEqual({ status: 400, body: { error: { code: "CONFIG_INVALID", message: HOSTED_MERGE_WORDS.body } } });
      expect(h.merges).toEqual([]);
      // Refused before the lock and the audit: neither is left behind.
      expect(h.audited).toEqual([]);
      expect(await lockOf(h.world)).toBeUndefined();
    }
  });

  it("an install without the wiring, or that cannot build the core's seams, says merging is not set up", async () => {
    const unwired = await hosted({ wiring: false });
    expect((await unwired.call("POST", unwired.press())).body).toEqual({ error: { code: "NOT_FOUND", message: HOSTED_MERGE_WORDS.notSetUp } });
    const broken = await hosted({ mergeThrows: true });
    expect((await broken.call("POST", broken.press())).body).toEqual({ error: { code: "NOT_FOUND", message: HOSTED_MERGE_WORDS.notSetUp } });
    expect(broken.merges).toEqual([]);
  });

  it("a reader who may not merge is told so without any read of the merge core", async () => {
    const h = await hosted({ mergeThrows: true });
    expect((await h.call("GET", undefined, { person: DEVELOPER })).body).toMatchObject({ mayMerge: false, ready: false });
  });
});

// The hosted GET must expose the core's waiting reason for a CI stop or a branch update.
it.each([
  { workflow: { stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: "CI still fails after 3 fix rounds" }, want: M.checks },
  { workflow: { stage: "IMPLEMENT", state: "READY", fixSource: "ci" }, want: M.changing },
  { workflow: { stage: "WAIT_FOR_MERGE", state: "READY", branchSync: { repositoryId: "app", number: 1, expectedHeadCommit: "a".repeat(40), reason: "behind" } }, want: M.changing },
])("hosted readiness returns its waiting reason: $want", async ({ workflow, want }) => {
  const w = await hosted();
  await w.world.setWorkflow(workflow);
  const answer = await w.call("GET");
  expect(answer.status).toBe(200);
  expect(answer.body).toMatchObject({ ready: false, message: want });
});

// OP-TICK 1225: the tick is one number, the sum of what could not be checked, what is not proven and the checks that gave no verdict. A review that lands between the look and the press turns "2 couldn't be checked" into "2 are not proven"; the
// same number then merged. A tick is now valid for the parts it was shown (`tickBasisOf`); a bare number (an older client) is taken only where it cannot have been another part.
describe("hosted Merge button: the tick is for what the person was shown (OP-TICK 1225)", () => {
  type Standing = { couldNotCheck: number; notProvenCount?: number; failed: number };
  const withStanding = async (proof: Standing) => {
    const options: Options = { proof };
    const h = await hosted(options);
    return { h, move: (next: Standing) => { options.proof = next; } };
  };
  const refusal = async (h: Awaited<ReturnType<typeof hosted>>, extra: Body) => ((await h.call("POST", { ...h.press(), ...extra })).body as ErrorBody).error;

  it("the readiness answer names what the tick is for (and only while something is ticked)", async () => {
    const { h } = await withStanding({ couldNotCheck: 2, failed: 0 });
    expect((await h.call("GET")).body["tickBasis"]).toBe(tickBasisOf({ couldNotCheck: 2, failed: 0 }));
    const clean = await hosted({ proof: { couldNotCheck: 0, failed: 0 } });
    expect((await clean.call("GET")).body).not.toHaveProperty("tickBasis");
  });

  // Before: the second press merged (2 === 2). Now the parts differ, and nothing is merged.
  it("2 couldn't be checked when shown, 2 not proven at the press: the old tick merges nothing, with its basis or with the number alone", async () => {
    const { h, move } = await withStanding({ couldNotCheck: 2, failed: 0 });
    const shown = (await h.call("GET")).body["tickBasis"] as string;
    move({ couldNotCheck: 0, notProvenCount: 2, failed: 0 });
    expect(await refusal(h, { acceptUnchecked: 2, acceptedBasis: shown })).toEqual({ code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.changed });
    // OP-REPOS 1225: the number alone is refused with the words that name what to send.
    expect(await refusal(h, { acceptUnchecked: 2 })).toEqual({ code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.needsBasis });
    expect(h.merges).toEqual([]);
    // Looked at again, the tick for what stands now merges.
    const now = (await h.call("GET")).body["tickBasis"] as string;
    expect(now).not.toBe(shown);
    expect((await h.call("POST", { ...h.press(), acceptUnchecked: 2, acceptedBasis: now })).status).toBe(200);
    expect(h.merges).toHaveLength(1);
  });

  it("one moved from couldn't-check to not-proven (the sum is the same): refused, with the basis and with the number alone", async () => {
    const { h, move } = await withStanding({ couldNotCheck: 2, failed: 0 });
    const shown = (await h.call("GET")).body["tickBasis"] as string;
    move({ couldNotCheck: 1, notProvenCount: 1, failed: 0 });
    expect(await refusal(h, { acceptUnchecked: 2, acceptedBasis: shown })).toMatchObject({ code: "MERGE_NOT_READY" });
    expect(await refusal(h, { acceptUnchecked: 2 })).toMatchObject({ code: "MERGE_NOT_READY" });
    expect(h.merges).toEqual([]);
  });

  // Older Cloud (the number alone): unchanged wherever the number cannot have been another part.
  it("an older client that sends the number alone still merges where the tick is requirements that couldn't be checked (nothing is not proven)", async () => {
    const { h } = await withStanding({ couldNotCheck: 2, failed: 0 });
    expect((await h.call("POST", { ...h.press(), acceptUnchecked: 2 })).status).toBe(200);
    expect(h.merges).toHaveLength(1);
  });

  it("a newer client sends the count and its basis: merges when they are what stands, and a wrong or stale basis is refused", async () => {
    for (const proof of [{ couldNotCheck: 2, failed: 0 }, { couldNotCheck: 0, notProvenCount: 2, failed: 0 }, { couldNotCheck: 1, notProvenCount: 1, failed: 0 }] as Standing[]) {
      const { h } = await withStanding(proof);
      const shown = (await h.call("GET")).body["tickBasis"] as string;
      expect(await refusal(h, { acceptUnchecked: 2, acceptedBasis: "u9.n9.k0.r0.x0.p0" })).toMatchObject({ code: "MERGE_NOT_READY" });
      expect(h.merges).toEqual([]);
      expect((await h.call("POST", { ...h.press(), acceptUnchecked: 2, acceptedBasis: shown })).status).toBe(200);
    }
  });

  it("an older client with not-proven requirements and nothing moved is told to look again, never merged on the number alone (it was shown a count that could be either part)", async () => {
    const { h } = await withStanding({ couldNotCheck: 0, notProvenCount: 2, failed: 0 });
    expect(await refusal(h, { acceptUnchecked: 2 })).toEqual({ code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.needsBasis });
    expect(h.merges).toEqual([]);
  });

  it("the basis is bounded and a clean proof takes none: a basis beside no tick merges as before, an over-long one is a bad body", async () => {
    const clean = await hosted({ proof: { couldNotCheck: 0, failed: 0 } });
    expect((await clean.call("POST", { ...clean.press(), acceptedBasis: "u0.n0.k0.r0.x0.p0" })).status).toBe(200);
    const other = await hosted({ proof: { couldNotCheck: 1, failed: 0 } });
    expect(((await other.call("POST", { ...other.press(), acceptUnchecked: 1, acceptedBasis: "x".repeat(65) })).body as ErrorBody).error.code).toBe("CONFIG_INVALID");
  });
});
