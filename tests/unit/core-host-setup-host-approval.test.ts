// L4-SF (d): a website a hosted setup run asked for (the setup-host subject; a run that needs one ends `hosts_waiting`) is decided through the same hosted approvers extension as a high-risk setup change: a
// company owner or admin only (either answer; DEC 254zzz73: no step-up), a proof bound to the exact ask (its host and when it was asked), the one approval gate. The host's own checks are unchanged: a private, paste or
// tunnel name is refused, and the refusal list is read again when the ask is approved.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TestEnvironmentBodySchema, orgScoped, testEnvDigest, type JsonValue } from "@agentx/contracts";
import { addressesChangeAllows } from "../../packages/broker/src/core/environment/host-approver.js";
import { SETUP_RUN_NOT_ALLOWED } from "../../packages/broker/src/core-host/standing.js";
import { SETUP_HOST_KIND, SETUP_HOST_OPEN_MAX, hostAskDigest, hostAskSubjectId, hostDecisionRequestId, listHostAsks, readOpenHostAsk, requestHostAsk, type SetupHostAsk } from "../../packages/broker/src/core/environment/host-ask.js";
import { PROJECT_ADDRESSES_LIMIT, PROJECT_ADDRESSES_WORDS } from "@preplabsai/rovara-code-api";
import { addressesRoute } from "../../packages/broker/src/aws/addresses-routes.js";
import { addressesKey, readAddresses } from "../../packages/broker/src/core/addresses/store.js";
import { hostAskKey } from "../../packages/broker/src/core/environment/keys.js";
import { SETUP_HOST_REFUSAL_WORDS } from "../../packages/broker/src/core/environment/host-refusal.js";
import { documentOf } from "../../packages/broker/src/core/test-env/deps.js";
import { testEnvLatestKey, testEnvRevisionKey } from "../../packages/broker/src/core/test-env/environment.js";
import { SETUP_HOST_NEEDS_ADMIN, setupHostCardOf } from "../../packages/broker/src/core-host/host-approval.js";
import { SETUP_NO_HOST_WAITING } from "../../packages/broker/src/core-host/host-decide-routes.js";
import { SETUP_HOST_SUBJECT, SETUP_PROPOSAL_SUBJECT, APPROVAL_PROOF_METHOD, createHostedApprovers, issueSetupHostApprovalProof, issueSetupApprovalProof } from "../../packages/broker/src/core-host/hosted-approvers.js";
import { HOSTED_IDENTITY_PROVIDER, createHostedIdentity } from "../../packages/broker/src/core-host/hosted-modules.js";
import type { FakeWorld } from "../support/core-host-fakes.js";
import { FAKE_COMPANY, KEY, OTHER, RUN, get, post, setupWorld } from "../support/hosted-setup-world.js";

const HOST = "deps.exampledeps.dev";
const JOURNAL = `${RUN}/journal`;
const DECIDE = `${RUN}/host-decide`;

/** A running setup run of `project` in `companyId`, as the callback layer would have recorded it. */
async function seedRun(world: FakeWorld, companyId: string, project: string): Promise<string> {
  const taskId = randomUUID();
  await world.store.put({ item: { pk: `DEVTASK#${taskId}`, sk: "META", entityType: "DEVELOPER_TASK", purpose: "setup_agent", companyId, project, developerId: "p-starter", provider: HOSTED_IDENTITY_PROVIDER, workspaceId: randomUUID() } });
  return taskId;
}
/** An open ask for `host`, made the way a run's callback makes it (the real ask code). */
async function seedAsk(world: FakeWorld, companyId: string, project: string, host = HOST): Promise<SetupHostAsk> {
  const taskId = await seedRun(world, companyId, project);
  const outcome = await requestHostAsk({ store: world.store, now: () => world.clock.now }, { orgId: companyId, project, host, taskId, projectDomains: [] });
  if (outcome.outcome !== "created") throw new Error(`the ask was not made: ${outcome.outcome}`);
  return outcome.ask;
}
/** An open ask the request-time checks would never make (a planted row), to prove the decision's own check. */
async function plantAsk(world: FakeWorld, companyId: string, project: string, host: string): Promise<SetupHostAsk> {
  const made = await seedAsk(world, companyId, project, `planted-${randomUUID().slice(0, 8)}.exampledeps.dev`);
  const planted = { ...made, host, ...hostAskKey(companyId, project, host) } as unknown as Record<string, JsonValue>;
  await world.store.put({ item: planted as never });
  await world.store.put({ item: { pk: orgScoped(companyId, "SETUP_HOST_OPEN"), sk: `${project}#${host}`, entityType: "SETUP_HOST_OPEN", orgId: companyId, project, host, ask: planted } });
  return planted as unknown as SetupHostAsk;
}
const bodyFor = (ask: SetupHostAsk, outcome: "approve" | "reject" = "approve") => ({ requestId: hostDecisionRequestId(ask), host: ask.host, outcome, seen: { revision: 1, artifactDigest: hostAskDigest(ask) } });
const askOf = async (world: FakeWorld, companyId: string, project: string, host = HOST) => world.store.get(hostAskKey(companyId, project, host));
/** The hosts on the project's allowed addresses (what Allow writes), from the store. */
const allowedHostsOf = async (world: FakeWorld, project = "payments") => (await readAddresses(world.store, FAKE_COMPANY, project)).addresses.map((entry) => entry.host);
const table = (world: FakeWorld) => ({ store: world.store, now: () => world.clock.now });

describe("L4-SF (d): who may allow or refuse a website for a hosted setup run", () => {
  it("lets a company admin allow a website: the ask becomes approved, the machines' list gains it, the counters settle, and the audit names the approver and the ask", async () => {
    const { world, person, call, audit } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    const answer = await call(post(DECIDE, bodyFor(ask)), admin);
    expect(answer.status, answer.raw).toBe(200);
    expect(answer.body).toEqual({ project: "payments", host: HOST, decision: "approved", replayed: false });
    expect(await askOf(world, FAKE_COMPANY, "payments")).toMatchObject({ state: "approved", decidedBy: "p-admin" });
    expect(await allowedHostsOf(world)).toEqual([HOST]);
    expect(await listHostAsks(table(world), FAKE_COMPANY, "payments")).toEqual([]);
    expect(audit.find((event) => event.action === "decision.approved")).toMatchObject({ companyId: FAKE_COMPANY, actor: { id: "p-admin" }, subject: { type: SETUP_HOST_SUBJECT, id: hostAskSubjectId(FAKE_COMPANY, "payments", HOST) }, details: { kind: SETUP_HOST_KIND, risk: "high" } });
  });

  it("refuses a project contributor (a member who works in the project but does not administer it) for BOTH answers, in fixed words, writing nothing; the same words reach a decision made directly at the gate", async () => {
    const { world, person, call, wirings } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const contributor = person("p-dev", FAKE_COMPANY, "member", { payments: "developer" });
    for (const outcome of ["approve", "reject"] as const) {
      const refused = await call(post(DECIDE, bodyFor(ask, outcome)), contributor);
      expect(refused.status, outcome).toBe(403);
      expect(refused.body).toMatchObject({ error: { code: "FORBIDDEN" } });
    }
    expect(await askOf(world, FAKE_COMPANY, "payments")).toMatchObject({ state: "open" });
    expect(await allowedHostsOf(world)).toEqual([]);
    // Behind the route: the contributor's own valid proof, given to the gate directly, is refused by the subject's rule (the live standing, read inside the decision).
    const approval = wirings.get(FAKE_COMPANY)!.hostApproval!;
    const subjectId = hostAskSubjectId(FAKE_COMPANY, "payments", HOST);
    const card = setupHostCardOf(subjectId, hostAskDigest(ask));
    const credential = await approval.issueHost({ companyId: FAKE_COMPANY, personId: "p-dev", requestId: hostDecisionRequestId(ask), kind: "setup_host", subjectId, revision: 1, artifactDigest: hostAskDigest(ask), outcome: "approve", card });
    const result = await approval.gate.decide({ companyId: FAKE_COMPANY, kind: SETUP_HOST_KIND, subjectId, requestId: hostDecisionRequestId(ask), outcome: "approve", seen: { revision: 1, artifactDigest: hostAskDigest(ask) }, credentials: [credential], card });
    expect(result).toEqual({ status: "refused", reason: "not_the_approver", detail: SETUP_HOST_NEEDS_ADMIN });
    expect(await askOf(world, FAKE_COMPANY, "payments")).toMatchObject({ state: "open" });
  });
});

describe("NETWORK-B: a project's administrator may Allow or refuse an address of THIS project, and only this one", () => {
  it("allows an ask of the project they administer (the address goes on the list, audited as theirs) and refuses another's ask of a project they do not administer, or of another company", async () => {
    const { world, person, call, audit } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const ledgerAsk = await seedAsk(world, FAKE_COMPANY, "ledger");
    const otherAsk = await seedAsk(world, OTHER, "payments");
    const projectAdmin = person("p-pa", FAKE_COMPANY, "member", { payments: "administrator" });
    // Not theirs: the other project of the company (their grant is on payments only).
    const ledgerRun = `/v1/app/projects/ledger/setup-agent/host-decide`;
    expect((await call(post(ledgerRun, bodyFor(ledgerAsk)), projectAdmin)).status).toBe(404);
    expect(await allowedHostsOf(world, "ledger")).toEqual([]);
    // Theirs.
    const done = await call(post(DECIDE, bodyFor(ask)), projectAdmin);
    expect(done.status, done.raw).toBe(200);
    expect(await allowedHostsOf(world)).toEqual([HOST]);
    expect(audit.filter((event) => event.action === "address.allowed")).toMatchObject([{ actor: { id: "p-pa" }, subject: { id: "payments" }, details: { host: HOST, via: "ask" } }]);
    // Another company's project of the same name: not served to them, and nothing was written there.
    expect((await call(post(DECIDE, bodyFor(otherAsk)), projectAdmin)).status).toBeGreaterThanOrEqual(400);
    expect((await readAddresses(world.store, OTHER, "payments")).addresses).toEqual([]);
    // They may refuse theirs too.
    const second = await plantAsk(world, FAKE_COMPANY, "payments", "other.exampledeps.dev");
    expect((await call(post(DECIDE, bodyFor(second, "reject")), projectAdmin)).status).toBe(200);
  });

  it("is read live inside the decision: a project administrator demoted after the proof was made is refused, and nothing is written", async () => {
    const { world, person, wirings } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    person("p-pa", FAKE_COMPANY, "member", { payments: "administrator" });
    const approval = wirings.get(FAKE_COMPANY)!.hostApproval!;
    const subjectId = hostAskSubjectId(FAKE_COMPANY, "payments", HOST);
    const card = setupHostCardOf(subjectId, hostAskDigest(ask));
    const credential = await approval.issueHost({ companyId: FAKE_COMPANY, personId: "p-pa", requestId: hostDecisionRequestId(ask), kind: "setup_host", subjectId, revision: 1, artifactDigest: hostAskDigest(ask), outcome: "approve", card });
    person("p-pa", FAKE_COMPANY, "member", { payments: "developer" });
    const result = await approval.gate.decide({ companyId: FAKE_COMPANY, kind: SETUP_HOST_KIND, subjectId, requestId: hostDecisionRequestId(ask), outcome: "approve", seen: { revision: 1, artifactDigest: hostAskDigest(ask) }, credentials: [credential], card });
    expect(result).toEqual({ status: "refused", reason: "not_the_approver", detail: SETUP_HOST_NEEDS_ADMIN });
    expect(await allowedHostsOf(world)).toEqual([]);
    expect(await askOf(world, FAKE_COMPANY, "payments")).toMatchObject({ state: "open" });
  });

  it("lists the card as theirs to decide only on the project they administer, and a company owner and admin still pass", async () => {
    const { world, person, call } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const approval = { requestId: hostDecisionRequestId(ask), revision: 1, artifactDigest: hostAskDigest(ask), kind: "setup_host", risk: "high" };
    expect((await call(get(JOURNAL), person("p-pa", FAKE_COMPANY, "member", { payments: "administrator" }))).body["hostAsks"]).toEqual([{ host: HOST, status: "open", canDecide: true, approval }]);
    expect((await call(get(JOURNAL), person("p-dev", FAKE_COMPANY, "member", { payments: "developer" }))).body["hostAsks"]).toEqual([{ host: HOST, status: "open", canDecide: false, approval }]);
    expect((await call(get(JOURNAL), person("p-owner", FAKE_COMPANY, "owner"))).body["hostAsks"]).toEqual([{ host: HOST, status: "open", canDecide: true, approval }]);
    expect((await call(post(DECIDE, bodyFor(ask)), person("p-admin", FAKE_COMPANY, "admin"))).status).toBe(200);
  });
});

describe("NETWORK-B: Allow works", () => {
  it("Allow puts the host on the project's allowed addresses in the same decision, with an audit record naming the approver; another project and another company have none", async () => {
    const { world, person, call, audit } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    await seedAsk(world, OTHER, "payments");
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    expect((await call(post(DECIDE, bodyFor(ask)), admin)).status).toBe(200);
    const read = await readAddresses(world.store, FAKE_COMPANY, "payments");
    expect(read).toMatchObject({ revision: 1, unreadable: false, addresses: [{ host: HOST, via: "ask", by: "p-admin" }] });
    expect(audit.filter((event) => event.action === "address.allowed")).toMatchObject([{ companyId: FAKE_COMPANY, actor: { id: "p-admin" }, subject: { type: "project", id: "payments" }, details: { host: HOST, via: "ask" } }]);
    expect(await allowedHostsOf(world, "other")).toEqual([]);
    expect((await readAddresses(world.store, OTHER, "payments")).addresses).toEqual([]);
  });

  it("a refusal (Reject) puts nothing on the list and writes no address audit", async () => {
    const { world, person, call, audit } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    expect((await call(post(DECIDE, bodyFor(ask, "reject")), person("p-admin", FAKE_COMPANY, "admin"))).status).toBe(200);
    expect(await allowedHostsOf(world)).toEqual([]);
    expect(audit.some((event) => event.action === "address.allowed")).toBe(false);
  });

  it("a full list refuses the Allow in fixed words and the ask stays open; a damaged record is not overwritten", async () => {
    const { world, person, call } = await setupWorld();
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    const entries = Array.from({ length: PROJECT_ADDRESSES_LIMIT }, (_unused, i) => ({ host: `h${String(i)}.exampledeps.dev`, via: "person", by: "p-1", at: new Date(world.clock.now).toISOString() }));
    await world.store.put({ item: { ...addressesKey(FAKE_COMPANY, "payments"), entityType: "PROJECT_ADDRESSES", revision: 3, addresses: entries } });
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const refused = await call(post(DECIDE, bodyFor(ask)), admin);
    expect(refused.status, refused.raw).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: "CONFIG_INVALID", message: PROJECT_ADDRESSES_WORDS.full } });
    expect(await askOf(world, FAKE_COMPANY, "payments")).toMatchObject({ state: "open" });
    await world.store.put({ item: { ...addressesKey(FAKE_COMPANY, "payments"), entityType: "PROJECT_ADDRESSES", revision: "x" } });
    expect((await call(post(DECIDE, bodyFor(ask)), admin)).status).toBeGreaterThanOrEqual(400);
    expect(await askOf(world, FAKE_COMPANY, "payments")).toMatchObject({ state: "open" });
  });

  it("after Allow the same host is 'already allowed' for a later ask; once the address is removed the host can be asked about again", async () => {
    const { world, person, call } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    expect((await call(post(DECIDE, bodyFor(ask)), person("p-admin", FAKE_COMPANY, "admin"))).status).toBe(200);
    const taskId = await seedRun(world, FAKE_COMPANY, "payments");
    const asked = (projectDomains: string[]) => requestHostAsk(table(world), { orgId: FAKE_COMPANY, project: "payments", host: HOST, taskId, projectDomains });
    expect((await asked(await allowedHostsOf(world))).outcome).toBe("already_allowed");
    const removed = await addressesRoute({ action: "remove", store: world.store, audit: { stage: () => [], record: async () => undefined }, now: () => world.clock.now, orgId: FAKE_COMPANY, project: "payments", fileDomains: [], personId: "p-admin", mayChange: async () => true, body: { host: HOST, expectedRevision: 1 } });
    expect(removed).toMatchObject({ changed: true, revision: 2 });
    expect((await asked(await allowedHostsOf(world))).outcome).toBe("created");
  });
});

describe("NETWORK-B: Allow refuses what the typed door refuses", () => {
  it("an ask for an AI model host (a planted row, as the host's own list does not hold the name) is refused at Allow in the model-host words, the ask stays open, and nothing is written", async () => {
    const { world, person, call } = await setupWorld();
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    for (const host of ["api.openai.com", "bedrock-runtime.us-east-1.amazonaws.com", "api.anthropic.com"]) {
      const planted = await plantAsk(world, FAKE_COMPANY, "payments", host);
      const refused = await call(post(DECIDE, bodyFor(planted)), admin);
      expect(refused.status, host).toBe(400);
      expect(refused.body, host).toMatchObject({ error: { code: "CONFIG_INVALID", message: SETUP_HOST_REFUSAL_WORDS.model_host } });
      expect(await askOf(world, FAKE_COMPANY, "payments", host)).toMatchObject({ state: "open" });
    }
    expect(await allowedHostsOf(world)).toEqual([]);
  });

  it("an ask for a host on the project's own production deny list (read from its approved test environment) is refused at Allow in the production words; another project's list is not applied", async () => {
    const { world, person, call } = await setupWorld();
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    const environment = TestEnvironmentBodySchema.parse({
      tier: "sandbox", repos: [{ repositoryId: "svc", setupCommands: [], checks: [{ id: "unit", label: "Unit", command: { cwd: "service", executable: "pytest", args: [], timeoutSeconds: 600 }, kind: "test" }] }],
      roundBudgetMin: 30, selection: { method: "coverage_map", alwaysRun: [], fullSuiteOn: [] }, nightly: { enabled: false, cronUtc: "0 6 * * *", branch: "main" },
      services: [], data: { seeds: [], generator: "faker_seeded", seed: 1 }, accounts: [], prodDeny: { accountIds: [], hosts: ["deps.exampledeps.dev"], arnPrefixes: [] }, capture: { screenshots: "failed", video: false, traces: false },
    });
    const digest = testEnvDigest(environment);
    await world.store.put({ item: documentOf({ ...testEnvRevisionKey(FAKE_COMPANY, "payments", 1), entityType: "TEST_ENV_REVISION", orgId: FAKE_COMPANY, project: "payments", revision: 1, approvedAt: new Date(world.clock.now).toISOString(), approvedBy: "p-a", digest, requestId: "request-1", lessSafe: [], environment }) });
    await world.store.put({ item: { ...testEnvLatestKey(FAKE_COMPANY, "payments"), entityType: "TEST_ENV_LATEST", orgId: FAKE_COMPANY, project: "payments", revision: 1, digest } });
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const refused = await call(post(DECIDE, bodyFor(ask)), admin);
    expect(refused.status, refused.raw).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: "CONFIG_INVALID", message: SETUP_HOST_REFUSAL_WORDS.production } });
    expect(await askOf(world, FAKE_COMPANY, "payments")).toMatchObject({ state: "open" });
    expect(await allowedHostsOf(world)).toEqual([]);
    // The same name on another project, whose list does not hold it, is allowed.
    const ledger = await seedAsk(world, FAKE_COMPANY, "ledger");
    expect((await call(post("/v1/app/projects/ledger/setup-agent/host-decide", bodyFor(ledger)), admin)).status).toBe(200);
  });

  it("an ask for a public suffix or a shared cloud host is refused at Allow too", async () => {
    const { world, person, call } = await setupWorld();
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    for (const host of ["co.uk", "attacker-bucket.s3.us-west-2.amazonaws.com"]) {
      const planted = await plantAsk(world, FAKE_COMPANY, "payments", host);
      expect((await call(post(DECIDE, bodyFor(planted)), admin)).status, host).toBe(400);
    }
    expect(await allowedHostsOf(world)).toEqual([]);
  });
});

describe("L4-SF (d): the decision is bound to the exact ask", () => {
  it("lists each open ask with what to decide it on, and whether this person may: an owner or admin may, a contributor sees it but may not", async () => {
    const { world, person, call } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    const maintainer = person("p-dev", FAKE_COMPANY, "member", { payments: "developer" });
    const approval = { requestId: hostDecisionRequestId(ask), revision: 1, artifactDigest: hostAskDigest(ask), kind: "setup_host", risk: "high" };
    expect((await call(get(JOURNAL), admin)).body["hostAsks"]).toEqual([{ host: HOST, status: "open", canDecide: true, approval }]);
    expect((await call(get(JOURNAL), maintainer)).body["hostAsks"]).toEqual([{ host: HOST, status: "open", canDecide: false, approval }]);
    // A decided ask offers nothing to decide.
    await call(post(DECIDE, bodyFor(ask)), admin);
    expect((await call(get(JOURNAL), admin)).body["hostAsks"]).toEqual([{ host: HOST, status: "approved" }]);
  });

  it("an ask made again (a later askedAt) is another decision: the earlier look decides nothing", async () => {
    const { world, person, call } = await setupWorld();
    const old = await seedAsk(world, FAKE_COMPANY, "payments");
    const first = person("p-admin", FAKE_COMPANY, "admin");
    // The ask was refused, a week passed, and the host was asked about again.
    await call(post(DECIDE, bodyFor(old, "reject")), first);
    world.clock.advance(8 * 86_400);
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    const fresh = await seedAsk(world, FAKE_COMPANY, "payments");
    expect(fresh.askedAt).not.toBe(old.askedAt);
    const stale = await call(post(DECIDE, bodyFor(old)), admin);
    expect(stale.status).toBe(409);
    expect(await askOf(world, FAKE_COMPANY, "payments")).toMatchObject({ state: "open" });
    expect((await call(post(DECIDE, bodyFor(fresh)), admin)).status).toBe(200);
  });

  it("answers an ask that is not open (decided, unknown, or never asked) the same, and a repeat of a decision decides nothing twice", async () => {
    const { world, person, call } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    expect((await call(post(DECIDE, bodyFor(ask)), admin)).status).toBe(200);
    for (const body of [bodyFor(ask), { ...bodyFor(ask), host: "never.exampledeps.dev" }]) {
      const again = await call(post(DECIDE, body), admin);
      expect(again.body).toEqual({ error: { code: "CHANGE_STALE", message: SETUP_NO_HOST_WAITING } });
    }
    expect(await readOpenHostAsk(table(world), FAKE_COMPANY, "payments", HOST)).toBeUndefined();
  });

  it("keeps the proofs apart: a setup-candidate proof never decides a website ask, and a website proof is not a setup-candidate proof or a task's", async () => {
    const { world } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const identity = createHostedIdentity({ membershipOf: async () => ({ companyId: FAKE_COMPANY, role: "admin" as const }), displayNameOf: async (id) => id });
    const approvers = createHostedApprovers({ store: world.store, identity, key: KEY, now: () => new Date(world.clock.now) });
    const subjectId = hostAskSubjectId(FAKE_COMPANY, "payments", HOST);
    const digest = hostAskDigest(ask);
    const requestId = hostDecisionRequestId(ask);
    const request = { companyId: FAKE_COMPANY, requestId, kind: "setup_host", outcome: "approve" as const, subject: { type: SETUP_HOST_SUBJECT, id: subjectId }, projectName: "payments", revision: 1, artifactDigest: digest, risk: "high", settlesClaims: true, card: setupHostCardOf(subjectId, digest) };
    const proofOf = (token: string) => ({ method: APPROVAL_PROOF_METHOD, token, requestId, revision: 1, artifactDigest: digest } as never);
    const base = { companyId: FAKE_COMPANY, personId: "p-admin", requestId, kind: "setup_host", revision: 1, artifactDigest: digest, outcome: "approve" as const, card: setupHostCardOf(subjectId, digest) };
    // Positive control: a website proof for this ask is believed.
    const good = await approvers.verify(request as never, proofOf(issueSetupHostApprovalProof(KEY, { ...base, subjectId }, world.clock.now).token));
    expect(good).toMatchObject({ approved: true });
    // A setup-candidate proof made for the same words (the project name as its subject) is refused for the website subject.
    const asProposal = issueSetupApprovalProof(KEY, { ...base, kind: "setup_host", project: "payments" }, world.clock.now);
    expect(await approvers.verify(request as never, proofOf(asProposal.token))).toMatchObject({ approved: false, reason: "other_subject" });
    // And a website proof is refused for a setup candidate.
    const proposalRequest = { ...request, kind: "setup", subject: { type: SETUP_PROPOSAL_SUBJECT, id: "payments" }, card: { cardId: "setup_proposal:payments", contentVersion: digest } };
    const hostProof = issueSetupHostApprovalProof(KEY, { ...base, subjectId }, world.clock.now);
    expect(await approvers.verify(proposalRequest as never, proofOf(hostProof.token))).toMatchObject({ approved: false });
    // The proof cannot name a subject that is not a website ask's id.
    expect(() => issueSetupHostApprovalProof(KEY, { ...base, subjectId: "payments" }, world.clock.now)).toThrow();
  });
});

describe("L4-SF (d): the host's own checks are unchanged", () => {
  it.each(["pastebin.com", "abc.ngrok.io", "db.internal", "raw.githubusercontent.com"])("never allows %s even for an admin's valid decision (refused again when approved), keeping the ask open", async (host) => {
    const { world, person, call } = await setupWorld();
    const planted = await plantAsk(world, FAKE_COMPANY, "payments", host);
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    const refused = await call(post(DECIDE, bodyFor(planted)), admin);
    expect(refused.status, refused.raw).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: "CONFIG_INVALID" } });
    expect(await allowedHostsOf(world)).toEqual([]);
    expect(await askOf(world, FAKE_COMPANY, "payments", host)).toMatchObject({ state: "open" });
    // An admin may still refuse it.
    expect((await call(post(DECIDE, bodyFor(planted, "reject")), admin)).status).toBe(200);
  });

  it("still makes no ask for a private, paste or tunnel name at the run's request (a count only), and an ask beyond the open cap is not made", async () => {
    const { world } = await setupWorld();
    const taskId = await seedRun(world, FAKE_COMPANY, "payments");
    for (const host of ["pastebin.com", "abc.ngrok.io", "db.internal"]) expect(await requestHostAsk(table(world), { orgId: FAKE_COMPANY, project: "payments", host, taskId, projectDomains: [] })).toMatchObject({ outcome: "refused" });
    expect(await listHostAsks(table(world), FAKE_COMPANY, "payments", ["open", "approved", "refused"])).toEqual([]);
    expect(SETUP_HOST_OPEN_MAX).toBe(20);
  });
});

describe("L4-SF (d): companies and projects stay apart", () => {

  it("an admin of one company cannot reach the other company's gate: a proof for A's company presented to B's gate is refused", async () => {
    const { world, person, wirings } = await setupWorld();
    await seedAsk(world, FAKE_COMPANY, "payments");
    const theirs = await seedAsk(world, OTHER, "payments");
    person("p-admin-a", FAKE_COMPANY, "admin");
    const subjectB = hostAskSubjectId(OTHER, "payments", HOST);
    const card = setupHostCardOf(subjectB, hostAskDigest(theirs));
    const credential = await wirings.get(FAKE_COMPANY)!.hostApproval!.issueHost({ companyId: FAKE_COMPANY, personId: "p-admin-a", requestId: hostDecisionRequestId(theirs), kind: "setup_host", subjectId: subjectB, revision: 1, artifactDigest: hostAskDigest(theirs), outcome: "approve", card });
    // B's gate, A's person and A's proof: the proof names company A, so B's approvers point refuses it.
    const result = await wirings.get(OTHER)!.hostApproval!.gate.decide({ companyId: OTHER, kind: SETUP_HOST_KIND, subjectId: subjectB, requestId: hostDecisionRequestId(theirs), outcome: "approve", seen: { revision: 1, artifactDigest: hostAskDigest(theirs) }, credentials: [credential], card });
    expect(result.status).toBe("refused");
    expect(await askOf(world, OTHER, "payments")).toMatchObject({ state: "open" });
    // And A's own gate has no such ask.
    const own = await wirings.get(FAKE_COMPANY)!.hostApproval!.gate.decide({ companyId: FAKE_COMPANY, kind: SETUP_HOST_KIND, subjectId: subjectB, requestId: hostDecisionRequestId(theirs), outcome: "approve", seen: { revision: 1, artifactDigest: hostAskDigest(theirs) }, credentials: [credential], card });
    expect(own).toMatchObject({ status: "refused", reason: "not_found" });
  });
});

describe("L4-SF (d): the request is strict", () => {
  it.each([
    ["a request id outside the host namespace", (ask: SetupHostAsk) => ({ ...bodyFor(ask), requestId: "setup-abcdefgh" })],
    ["an address in place of a host name", (ask: SetupHostAsk) => ({ ...bodyFor(ask), host: "10.0.0.5" })],
    ["a key the route does not know", (ask: SetupHostAsk) => ({ ...bodyFor(ask), approver: "p-admin" })],
    ["another answer", (ask: SetupHostAsk) => ({ ...bodyFor(ask), outcome: "request_changes" })],
    ["a missing digest", (ask: SetupHostAsk) => ({ ...bodyFor(ask), seen: { revision: 1 } })],
  ])("refuses %s without reading or writing", async (_label, make) => {
    const { world, person, call } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const admin = person("p-admin", FAKE_COMPANY, "admin");
    const refused = await call(post(DECIDE, make(ask)), admin);
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: "CONFIG_INVALID" } });
    expect(refused.raw).not.toContain("p-admin");
    expect(await askOf(world, FAKE_COMPANY, "payments")).toMatchObject({ state: "open" });
  });
});

describe("the words of the refusal say who may decide, exactly as the rule does", () => {
  it("names a company owner or admin and the project's administrator, and the rule lets exactly those decide", () => {
    expect(SETUP_HOST_NEEDS_ADMIN).toBe("An address for a setup run changes what the project's code can reach, so only a company owner or admin, or the project's administrator, can allow or refuse it.");
    const allowed = [["owner", undefined], ["admin", undefined], ["owner", "developer"], ["member", "administrator"], ["admin", "administrator"]] as const;
    const refused = [["member", undefined], ["member", "developer"]] as const;
    for (const [companyRole, projectGrant] of allowed) expect([companyRole, projectGrant, addressesChangeAllows({ companyRole, projectGrant })]).toEqual([companyRole, projectGrant, true]);
    for (const [companyRole, projectGrant] of refused) expect([companyRole, projectGrant, addressesChangeAllows({ companyRole, projectGrant })]).toEqual([companyRole, projectGrant, false]);
    expect(addressesChangeAllows(undefined)).toBe(false);
  });

  it("is the sentence a person the rule refuses is given at the route (403, fixed words)", async () => {
    const { world, person, call } = await setupWorld();
    const ask = await seedAsk(world, FAKE_COMPANY, "payments");
    const contributor = person("p-dev", FAKE_COMPANY, "member", { payments: "developer" });
    const refused = await call(post(DECIDE, bodyFor(ask)), contributor);
    expect(refused.status).toBe(403);
    const message = (refused.body as { error: { message: string } }).error.message;
    // Whichever fixed sentence the route gives (the setup's own, or this address one), neither names owners and admins alone.
    expect([SETUP_HOST_NEEDS_ADMIN, SETUP_RUN_NOT_ALLOWED]).toContain(message);
  });
});
