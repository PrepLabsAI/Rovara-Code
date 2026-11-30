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
async function hosted(options: { evalWired?: boolean; auditFails?: boolean; proofFails?: boolean; cap?: number | undefined } = {}) {
  const w = company(A);
  if ("cap" in options) w.state.cap = options.cap;
  const ready = await w.getReady(filesOf(2));
  const audited: AuditEvent[] = [];
  /** How many times the code host was asked for a file. */
  const reads = { count: 0 };
  const approval: HostedEvalApproval = { gate: w.gate, evalMembers: w.members, issueEval: async () => { if (options.proofFails === true) throw new Error("proof point down"); return { method: "local-session", token: "t" }; } };
  const wiring: HostedEvalCheckWiring = {
    standing: async (personId) => (personId === OWNER || personId === "admin" || personId === "weak" ? { access: "manage", basis: "company-owner" } : personId === MEMBER ? { access: "view" } : { access: "none" }),
    readerFor: async () => undefined,
    ...(options.evalWired === false ? {} : { eval: { approval, monthlyCap: async () => w.state.cap, readFile: async (...args: Parameters<ReturnType<typeof gitReader>>) => { reads.count += 1; return gitReader(ready.repo.dir)(...args); } } }),
  };
  const flow = { store: w.store, projects: { latest: async (name: string) => (name === project ? { revision: 7, definition: { repositories: [{ name: "web", url: "https://github.com/acme/web", defaultBranch: "main" }] } } : undefined) } } as never;
  const audit = { stage: () => [], record: async (event: AuditEvent) => { if (options.auditFails === true) throw new Error("audit down"); audited.push(event); } };
  const ask = (over: Record<string, unknown> = {}) => ({ requestId: randomUUID(), report: reportOf(2), selection: "evals/demo", paths: PATHS, ...over });
  /** The preview's own figures, as the person reads them before approving. */
  const preview = async (personId = OWNER, over: Record<string, unknown> = {}) => (await post(personId, { ...ask(), approve: false, ...over }));
  /** The approval as the person sends it: the digest and the dollars the preview showed. */
  const body = async (over: Record<string, unknown> = {}) => {
    const seen = (await preview(OWNER, { report: over["report"] ?? reportOf(2) })).body["preview"] as { reportDigest: string; dollars: { perCheckHighMicros: number; monthlyCapMicros: number } };
    return { ...ask(), approve: true, reportDigest: seen.reportDigest, seen: { perCheckHighMicros: seen.dollars.perCheckHighMicros, monthlyCapMicros: seen.dollars.monthlyCapMicros }, ...over };
  };
  const post = async (personId: string, payload: unknown, companyId: OrgId = A, webApp = true) => {
    w.setDecider(person(companyId, personId));
    const answer = await routeHostedEvalCheck({
      request: { method: "POST", path: PATH, headers: {}, body: JSON.stringify(payload) }, path: PATH,
      principal: person(companyId, personId), companyId, flow, wiring, audit, now: () => Date.parse("2026-11-30T12:00:00.000Z"), webApp,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Record<string, unknown> };
  };
  return { w, ready, audited, post, body, preview, ask, reads };
}

describe("the preview: what the person sees BEFORE approving", () => {
  it("answers what the broker read and the dollars, from the broker's own reads, and writes nothing (no report kept, no item, no audit row)", async () => {
    const h = await hosted();
    const answer = await h.preview();
    expect(answer.status).toBe(200);
    const view = answer.body["preview"] as { taskId: string; reportDigest: string; commit: { repository: string; commit: string }; files: Array<{ path: string; bytes: number; sha256: string }>; dollars: Record<string, number>; questions: number; selection: string; model: string };
    expect(view).toMatchObject({ taskId: h.ready.taskId, selection: "evals/demo", questions: 2, model: "gemini-2.5-flash", dollars: { perCheckHighMicros: 1_800_000, perCheckLowMicros: 200_000, monthlyCapMicros: CAP } });
    expect(view.reportDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(view.commit).toEqual({ repository: "web", commit: h.ready.repo.baseSha });
    // The questions and the scoring file, with the size and the hash the broker computed from the code host, not from the report.
    expect(view.files.map((file) => file.path).sort()).toEqual([...PATHS, "evals/demo/score.txt"]);
    for (const file of view.files) expect(file.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
    expect(h.audited).toEqual([]);
  });

  it("is for the same people, and answers the same refusals as the approval", async () => {
    const h = await hosted();
    expect((await h.preview(MEMBER)).status).toBe(403);
    expect((await h.preview("weak")).status).toBe(403);
    expect((await h.preview("nobody")).status).toBe(404);
    expect((await h.preview(OWNER, { paths: ["evals/demo/missing.txt"] })).status).toBe(400);
    expect((await h.preview(OWNER, { report: { schemaVersion: 1, suites: [] } })).status).toBe(400);
    expect((await (await hosted({ cap: undefined })).preview()).status).toBe(400);
  });

  it("derives the command fingerprint itself: one left out is filled in, one that is not the command's is refused", async () => {
    const h = await hosted();
    const report = reportOf(2);
    const { commandFingerprint: _left, ...bare } = report.suites[0]!;
    void _left;
    const filled = await h.preview(OWNER, { report: { ...report, suites: [bare] } });
    expect(filled.status).toBe(200);
    // The same digest as the report with the fingerprint written out: the broker's derived fingerprint is the one in it.
    const full = await h.preview();
    expect((filled.body["preview"] as { reportDigest: string }).reportDigest).toBe((full.body["preview"] as { reportDigest: string }).reportDigest);
    expect((await h.preview(OWNER, { report: { ...report, suites: [{ ...report.suites[0]!, commandFingerprint: "f".repeat(64) }] } })).status).toBe(400);
  });
});

describe("the path list is bounded before any file is read (round 3 review F1)", () => {
  it("5,000 copies of one reported file, 101 different files, an empty list and a path the plan refuses are 400 with ZERO code-host reads, for the preview and the approval", async () => {
    const h = await hosted();
    const same = Array.from({ length: 5_000 }, () => PATHS[0]!);
    const many = Array.from({ length: 101 }, (_, i) => `evals/demo/q${String(i)}.txt`);
    for (const paths of [same, [PATHS[0]!, PATHS[0]!], many, [], ["../escape.txt"], ["/abs.txt"]]) {
      expect((await h.preview(OWNER, { paths })).status, JSON.stringify(paths).slice(0, 60)).toBe(400);
      expect((await h.post(OWNER, { ...h.ask({ paths }), approve: true, reportDigest: "a".repeat(64), seen: { perCheckHighMicros: 1, monthlyCapMicros: 1 } })).status).toBe(400);
    }
    expect(h.reads.count).toBe(0);
    expect(h.audited).toEqual([]);
    // The honest list still reads: exactly its two question files and the scoring file.
    expect((await h.preview()).status).toBe(200);
    expect(h.reads.count).toBe(3);
  });
});

describe("only the web app approves spend (round 3 review F3)", () => {
  it("a full-access client that is not the web app is refused (403) on approve:true, before the audit row, and keeps nothing; the preview is still open to it", async () => {
    const h = await hosted();
    const sent = await h.body();
    const refused = await h.post(OWNER, sent, A, false);
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).toContain("web");
    expect(h.audited).toEqual([]);
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    expect((await h.post(OWNER, { ...h.ask(), approve: false }, A, false)).status).toBe(200);
    // The web app's own client approves.
    expect((await h.post(OWNER, sent, A, true)).status).toBe(200);
  });
});

describe("approving an eval from the CI eval check", () => {
  it("approves the spend in one act, for the digest and the dollars the preview showed, and keeps the report against the latest Get ready run", async () => {
    const h = await hosted();
    expect(evalProposalDollars(2, reportOf(2).suites[0]!, CAP)).toMatchObject({ perCheckHighMicros: 1_800_000, monthlyCapMicros: CAP });
    const answer = await h.post(OWNER, await h.body());
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ project, state: "approved" });
    // The spend item is approved by the person, and the eval plan the task flow reads (`eval-plan`) is the approved one: this is what makes an eval run on a pull request.
    expect(await h.w.record()).toMatchObject({ state: "approved", approvedBy: { personId: OWNER }, setupRevision: 7, plan: { selection: "evals/demo", dollars: { perCheckHighMicros: 1_800_000, monthlyCapMicros: CAP } } });
    const approved = await readApprovedEvalPlan({ store: h.w.store, companyId: A }, project);
    expect(approved?.plan.selection).toBe("evals/demo");
    expect(approved?.plan.questions.map((q) => q.path)).toEqual(PATHS);
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toMatchObject({ taskId: h.ready.taskId, state: "confirmed", confirmedSelection: "evals/demo" });
    // The audit row is written from the validated fields: who, the selection, how many files, the digest and dollars echoed, and a digest of the whole ask.
    expect(h.audited).toHaveLength(1);
    expect(h.audited[0]).toMatchObject({ companyId: A, actor: { type: "person", id: OWNER }, action: "eval.approve_requested", subject: { type: "project", id: project }, details: { selection: "evals/demo", files: 2, perCheckHighMicros: 1_800_000, monthlyCapMicros: CAP } });
    expect(h.audited[0]!.details!["reportDigest"]).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("a person who only views is refused, and nothing is kept or approved", async () => {
    const h = await hosted();
    const sent = await h.body();
    expect((await h.post(MEMBER, sent)).status).toBe(403);
    expect((await h.post("nobody", sent)).status).toBe(404);
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
    expect(h.audited).toEqual([]);
  });

  it("a person the route lets manage but who holds no live approver role is refused before the report is kept", async () => {
    const h = await hosted();
    expect((await h.post("weak", await h.body())).status).toBe(403);
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
  });

  it("another company's person never reaches the project's eval", async () => {
    const h = await hosted();
    expect((await h.post("admin", await h.body(), B)).status).toBeGreaterThanOrEqual(400);
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
  });

  it("dollars or a digest the person did not see are refused (409) BEFORE anything is kept: a wrong echo pins nothing for the run", async () => {
    const h = await hosted();
    for (const seen of [{ perCheckHighMicros: 1_799_999, monthlyCapMicros: CAP }, { perCheckHighMicros: 1_800_000, monthlyCapMicros: CAP + 1 }]) {
      expect((await h.post(OWNER, await h.body({ seen }))).status).toBe(409);
    }
    expect((await h.post(OWNER, await h.body({ reportDigest: "e".repeat(64) }))).status).toBe(409);
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
    // The same person can then approve with the right figures.
    expect((await h.post(OWNER, await h.body())).status).toBe(200);
    expect((await h.w.record())?.state).toBe("approved");
  });

  it("a refused attempt does NOT pin its report for the run: another approver can still approve a different, right report", async () => {
    const h = await hosted();
    // Admin A names a file that is not in the repository: refused, after the broker read the code host. Nothing is left kept.
    expect((await h.post(OWNER, await h.body({ paths: ["evals/demo/missing.txt"] }))).status).toBe(400);
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
    // Admin B approves a DIFFERENT report (three questions) for the same Get ready run: it is not met by "this run already reported".
    const three = reportOf(3);
    const sent = await h.body({ report: three, paths: ["evals/demo/q1.txt", "evals/demo/q2.txt"] });
    expect((await h.post("admin", sent)).status).toBe(200);
    expect((await h.w.record())?.state).toBe("approved");
  });

  it("a refusal inside the confirm after the report was kept takes it back too: the approvers point cannot prove the act, the spend stays waiting and the run is left free", async () => {
    const h = await hosted({ proofFails: true });
    expect((await h.post(OWNER, await h.body())).status).toBe(403);
    expect(await h.w.store.get(evalSpendKey(A, project))).toMatchObject({ state: "waiting" });
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
  });

  it("one request id does not make a second approval a replay, and a repeated approval after success is the one 409 (already confirmed)", async () => {
    const h = await hosted();
    const sent = await h.body();
    expect((await h.post(OWNER, sent)).status).toBe(200);
    expect((await h.post(OWNER, sent)).status).toBe(409);
    expect((await h.w.record())?.state).toBe("approved");
  });

  it("the request id is checked before the audit row: a non-uuid, an over-long one, a missing one and an extra field are 400 and write no audit row", async () => {
    const h = await hosted();
    for (const requestId of ["not-a-uuid", "x".repeat(400), 7, undefined]) {
      expect((await h.post(OWNER, await h.body({ requestId }))).status, String(requestId)).toBe(400);
    }
    expect((await h.post(OWNER, await h.body({ extra: true }))).status).toBe(400);
    expect(h.audited).toEqual([]);
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
  });

  it("an approval that names no digest or no dollars is not an approval (the person must have looked)", async () => {
    const h = await hosted();
    const { reportDigest: _d, ...noDigest } = await h.body();
    const { seen: _s, ...noSeen } = await h.body();
    void _d; void _s;
    expect((await h.post(OWNER, noDigest)).status).toBe(400);
    expect((await h.post(OWNER, noSeen)).status).toBe(400);
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
  });

  it("a report the broker cannot read, an extra field and a second, different report after the first was approved are refused", async () => {
    const h = await hosted();
    expect((await h.post(OWNER, { ...h.ask({ report: { schemaVersion: 1, suites: [] } }), approve: true, reportDigest: "a".repeat(64), seen: { perCheckHighMicros: 1, monthlyCapMicros: 1 } })).status).toBe(400);
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    expect((await h.post(OWNER, await h.body())).status).toBe(200);
    // Once the run's report is approved it is not edited: another eval is approved after the next Get ready run.
    expect((await h.post(OWNER, await h.body({ report: reportOf(3), paths: PATHS }))).status).toBe(409);
  });

  it("is refused with no eval budget on the install, without a Get ready run, and where the install does not wire it", async () => {
    const noCap = await hosted({ cap: undefined });
    expect((await noCap.post(OWNER, { ...noCap.ask(), approve: true, reportDigest: "a".repeat(64), seen: { perCheckHighMicros: 1, monthlyCapMicros: 1 } })).status).toBe(400);
    expect(await noCap.w.store.get(evalSpendKey(A, project))).toBeUndefined();
    const unwired = await hosted({ evalWired: false });
    expect((await unwired.preview()).status).toBe(404);
    expect((await unwired.post(OWNER, { ...unwired.ask(), approve: true, reportDigest: "a".repeat(64), seen: { perCheckHighMicros: 1, monthlyCapMicros: 1 } })).status).toBe(404);
    expect(unwired.audited).toEqual([]);
    const none = await hosted();
    await none.w.store.delete({ key: setupAgentKey(A, project) });
    expect((await none.preview()).status).toBe(400);
  });

  it("writes the audit record before anything is kept: when it cannot be written, nothing is", async () => {
    const h = await hosted({ auditFails: true });
    expect((await h.post(OWNER, await h.body())).status).toBeGreaterThanOrEqual(400);
    expect(await readEvalDiscovery({ store: h.w.store, companyId: A }, project)).toBeUndefined();
    expect(await h.w.store.get(evalSpendKey(A, project))).toBeUndefined();
  });
});
