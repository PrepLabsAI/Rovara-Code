// SETUP-AGENT-REMOVAL Q1 (owner decision): the one eval-approval writer left after the setup agent is gone, reached from the project's CI eval check (`POST /v1/app/projects/{p}/ci-eval-check/approve`).
// End to end through the hosted route: the person sends the eval report and the dollars they were shown; the broker records the report against the project's latest Get ready run, reads the question files itself at that run's commit, works the
// dollars out, and approves the spend through the company's approval gate. Every refusal changes nothing that the next try depends on.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AuditEvent, OrgId } from "@agentx/contracts";
import { routeHostedEvalCheck, type HostedEvalCheckWiring } from "../../packages/broker/src/core-host/eval-check-routes.js";
import type { HostedEvalApproval } from "../../packages/broker/src/core-host/eval-approval.js";
import { evalProposalDollars, readEvalDiscovery } from "../../packages/broker/src/core/eval-plan/eval-discovery.js";
import { setupAgentKey } from "../../packages/broker/src/core/environment/keys.js";
import { evalSpendKey, readApprovedEvalPlan } from "../../packages/broker/src/core/eval-plan/eval-spend.js";
import { A, B, CAP, company, filesOf, gitReader, person, project, reportOf } from "../support/eval-card-world.js";

const PATH = `/v1/app/projects/${project}/ci-eval-check/approve`;
const PATHS = ["evals/demo/q1.txt", "evals/demo/q2.txt"];
const OWNER = "owner"; const MEMBER = "member";

/** A hosted route over the company world: `owner` and `admin` manage, `member` only views, nobody else has a role. */
async function hosted(options: { evalWired?: boolean; auditFails?: boolean; cap?: number | undefined } = {}) {
  const w = company(A);
  if ("cap" in options) w.state.cap = options.cap;
  const ready = await w.getReady(filesOf(2));
  const audited: AuditEvent[] = [];
  const approval: HostedEvalApproval = { gate: w.gate, evalMembers: w.members, issueEval: async () => ({ method: "local-session", token: "t" }) };
  const wiring: HostedEvalCheckWiring = {
    standing: async (personId) => (personId === OWNER || personId === "admin" || personId === "weak" ? { access: "manage", basis: "company-owner" } : personId === MEMBER ? { access: "view" } : { access: "none" }),
    readerFor: async () => undefined,
    ...(options.evalWired === false ? {} : { eval: { approval, monthlyCap: async () => w.state.cap, readFile: gitReader(ready.repo.dir) } }),
  };
  const flow = { store: w.store, projects: { latest: async (name: string) => (name === project ? { revision: 7, definition: { repositories: [{ name: "web", url: "https://github.com/acme/web", defaultBranch: "main" }] } } : undefined) } } as never;
  const audit = { stage: () => [], record: async (event: AuditEvent) => { if (options.auditFails === true) throw new Error("audit down"); audited.push(event); } };
  const body = (over: Record<string, unknown> = {}) => ({ requestId: randomUUID(), report: reportOf(2), selection: "evals/demo", paths: PATHS, seen: { perCheckHighMicros: 1_800_000, monthlyCapMicros: CAP }, ...over });
  const post = async (personId: string, payload: unknown, companyId: OrgId = A) => {
    w.setDecider(person(companyId, personId));
    const answer = await routeHostedEvalCheck({
      request: { method: "POST", path: PATH, headers: {}, body: JSON.stringify(payload) }, path: PATH,
      principal: person(companyId, personId), companyId, flow, wiring, audit, now: () => Date.parse("2026-11-30T12:00:00.000Z"),
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Record<string, unknown> };
  };
  return { w, ready, audited, post, body };
}

describe("approving an eval from the CI eval check", () => {
  it("records the report against the latest Get ready run and approves its spend in one act, for the dollars the person saw", async () => {
    const h = await hosted();
    expect(evalProposalDollars(2, reportOf(2).suites[0]!, CAP)).toMatchObject({ perCheckHighMicros: 1_800_000, monthlyCapMicros: CAP });
    const answer = await h.post(OWNER, h.body());
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ project, state: "approved" });
    // The spend item is approved by the person, and the eval plan the task flow reads (`eval-plan`) is the approved one: this is what makes an eval run on a pull request.
    expect(await h.w.record()).toMatchObject({ state: "approved", approvedBy: { personId: OWNER }, setupRevision: 7, plan: { selection: "evals/demo", dollars: { perCheckHighMicros: 1_800_000, monthlyCapMicros: CAP } } });
    const approved = await readApprovedEvalPlan({ store: h.w.store, companyId: A }, project);
    expect(approved?.plan.selection).toBe("evals/demo");
    expect(approved?.plan.questions.map((q) => q.path)).toEqual(PATHS);
    // The report was kept against the Get ready run and is marked confirmed by the person, and the audit record names the act.
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toMatchObject({ taskId: h.ready.taskId, state: "confirmed", confirmedSelection: "evals/demo" });
    expect(h.audited).toHaveLength(1);
    expect(h.audited[0]).toMatchObject({ companyId: A, actor: { type: "person", id: OWNER }, action: "eval.approve_requested", subject: { type: "project", id: project } });
  });

  it("a person who only views is refused, and nothing is kept or approved", async () => {
    const h = await hosted();
    expect((await h.post(MEMBER, h.body())).status).toBe(403);
    expect((await h.post("nobody", h.body())).status).toBe(404);
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
    expect(h.audited).toEqual([]);
  });

  it("a person the route lets manage but who holds no live approver role is refused before the report is kept", async () => {
    const h = await hosted();
    expect((await h.post("weak", h.body())).status).toBe(403);
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
  });

  it("another company's person never reaches the project's eval", async () => {
    const h = await hosted();
    expect((await h.post("admin", h.body(), B)).status).toBeGreaterThanOrEqual(400);
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
  });

  it("dollars the person did not see are refused (the broker works its own out), so nothing is approved", async () => {
    const h = await hosted();
    for (const seen of [{ perCheckHighMicros: 1_799_999, monthlyCapMicros: CAP }, { perCheckHighMicros: 1_800_000, monthlyCapMicros: CAP + 1 }]) {
      expect((await h.post(OWNER, h.body({ seen }))).status).toBe(409);
    }
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    expect((await readEvalDiscovery({ store: h.w.store, companyId: A }, project))?.state).toBe("reported");
    // The same person can then approve with the right figures, on the same kept report.
    expect((await h.post(OWNER, h.body())).status).toBe(200);
    expect((await h.w.record())?.state).toBe("approved");
  });

  it("a report the broker cannot read, a question file that is not in the repository and a second, different report for the run are refused", async () => {
    const h = await hosted();
    expect((await h.post(OWNER, h.body({ report: { schemaVersion: 1, suites: [] } }))).status).toBe(400);
    expect((await h.post(OWNER, h.body({ paths: ["evals/demo/missing.txt"] }))).status).toBe(400);
    expect((await h.post(OWNER, h.body({ extra: true }))).status).toBe(400);
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    expect((await h.post(OWNER, h.body())).status).toBe(200);
    // A later, different report for the same Get ready run is refused (a report is never edited): another eval is approved after the next Get ready run.
    expect((await h.post(OWNER, h.body({ report: reportOf(3) }))).status).toBe(409);
  });

  it("is refused with no eval budget on the install, without a Get ready run, and where the install does not wire it", async () => {
    const noCap = await hosted({ cap: undefined });
    expect((await noCap.post(OWNER, noCap.body())).status).toBe(400);
    expect(await noCap.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    const unwired = await hosted({ evalWired: false });
    expect((await unwired.post(OWNER, unwired.body())).status).toBe(404);
    expect(unwired.audited).toEqual([]);
    const none = await hosted();
    await none.w.store.delete({ key: setupAgentKey(A, project) });
    expect((await none.post(OWNER, none.body())).status).toBe(400);
  });

  it("writes the audit record before anything is kept: when it cannot be written, nothing is", async () => {
    const h = await hosted({ auditFails: true });
    expect((await h.post(OWNER, h.body())).status).toBeGreaterThanOrEqual(400);
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
  });
});
