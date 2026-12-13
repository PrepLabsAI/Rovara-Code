// Fakes drafted from public API documentation, wired end to end on a hosted install (owner decision 12-13): the fixture store on the state table's document port and the object store, the worker's `fixture-set` callback, the
// fake cards a maintainer approves, drafting that runs by itself and never blocks a task, and the plan that carries an approved set. Every case here runs the real modules over in-memory ports.
import { createHmac, createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DecisionCardsViewSchema, orgProjectCatalogKey, projectRevisionKey, type OrgId, type OutsideOperation, type TestEnvProdDeny } from "@agentx/contracts";
import { presignedGetUrl } from "../../packages/aws-adapters/src/s3/presign.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { documentFixtureIndex } from "../../packages/broker/src/core/test-env/fixture-index-document.js";
import { createFixtureStore, createMemoryFixturePorts, fixtureStoreId, verifiedFixtureDecision, type FixtureStore } from "../../packages/broker/src/core/test-env/fixture-store.js";
import { buildFixtureSet } from "../../packages/broker/src/core/test-env/fixture-draft.js";
import { handleFixtureSetCallback, fixtureDigestsOfDispatch, FIXTURE_SET_NOT_AVAILABLE } from "../../packages/broker/src/core/test-env/fixture-callback.js";
import { fixtureCardActs, fixtureCardItems } from "../../packages/broker/src/core-host/fixture-card-items.js";
import { createDecisionPerformer } from "../../packages/broker/src/core/decisions/performer.js";
import { routeDecisionCards, type DecisionCaller, type DecisionSources } from "../../packages/broker/src/core/decisions/routes.js";
import { decisionCardPath } from "../../packages/broker/src/core/decisions/project.js";
import { inMemoryDecisionStore } from "../../packages/broker/src/core/decisions/store.js";
import {
  AUTO_DRAFT_NOTES, adminDocsSourceOf, autoDraftFixtures, jsonOf, listFixtureDocsUrls, readSeenServices, saveFixtureDocsUrl, type AutoDraftDeps, type GuardedFetch,
} from "../../packages/broker/src/core/test-env/fixture-autodraft.js";
import { createFixtureDrafting } from "../../packages/broker/src/core/test-env/fixture-drafting.js";
import { createTaskTestEnvironment } from "../../packages/broker/src/core/test-env/seam.js";
import { generalFakesLeftTo } from "../../packages/broker/src/core/build-step/start.js";
import { routeHostedFixtureDocs } from "../../packages/broker/src/core-host/fixture-docs-routes.js";
import { outsideDocsSourceOf } from "@agentx/contracts";
import { DEPENDENCY_DETECTOR_NAMES, detectOutsideOperations, readUnitServices, runDetectors } from "@agentx/environment";
import { pinnedCatalog, verifiedCatalog } from "../support/catalog-pinning.js";
import { docsFakeAlsoTestedLine, docsFakeFromOf, docsFakeLabel, docsFakeMarkOf, docsFakeSupportWords } from "@agentx/contracts";
import { alsoApprovingOf } from "../../packages/broker/src/core/task-view/also-approving.js";
import { approvePlanFakes, planFakesOf } from "../../packages/broker/src/core-host/plan-fakes.js";
import { withoutUnsupportedAutoServices } from "../../packages/broker/src/core/test-env/seam.js";
import { startTaskTestServices, withoutUndeliverableFakes } from "../../packages/worker/src/test-services-run.js";
import { docsFakeRoundsOf } from "../../packages/worker/src/docs-fake-marks.js";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const OTHER_ORG = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const PROJ = "web";
const NOW = new Date("2026-12-13T12:00:00.000Z");
const NO_DENY: TestEnvProdDeny = { accountIds: [], hosts: [], arnPrefixes: [] };
const STRIPE = outsideDocsSourceOf("api.stripe.com")!;

const OPERATIONS: OutsideOperation[] = [
  { host: "api.stripe.com", name: "charges.create", method: "POST", path: "/v1/charges", seen: [{ file: "src/pay.ts", line: 3, inTest: false }] },
  { host: "api.stripe.com", name: "paymentIntents.retrieve", method: "GET", path: "/v1/payment_intents/{id}", seen: [{ file: "src/pay.ts", line: 4, inTest: false }] },
];
const ANSWER = {
  answers: [
    { operation: "POST /v1/charges", path: "/v1/charges", requestContentType: "application/x-www-form-urlencoded", requestBody: "amount=1000&currency=usd&source=tok_test", status: 200, responseBody: { id: "ch_test_0001", object: "charge", paid: true }, note: "success" },
    { operation: "GET /v1/payment_intents/{id}", path: "/v1/payment_intents/pi_test_0001", status: 200, responseBody: { id: "pi_test_0001", status: "succeeded" } },
  ],
};
const draftOf = () => {
  const built = buildFixtureSet({ service: STRIPE, operations: OPERATIONS, answer: ANSWER, page: { url: "https://docs.stripe.com/api/charges", sha256: "b".repeat(64), text: "docs" }, today: "2026-12-13", deny: NO_DENY });
  if (!built.ok) throw new Error(built.reason);
  return built.draft;
};

/** One install's world: the state table's document port, the object store, and the store over both for the org's own deny list. */
function world(options: { enabled?: () => boolean } = {}) {
  const documents = new MemoryDocumentStore();
  const ports = createMemoryFixturePorts({ signUrl: (key, seconds) => `https://bucket.example.com/${key}?sig=1&expires=${String(seconds)}` });
  const store: FixtureStore = createFixtureStore({ enabled: options.enabled ?? (() => true), objects: ports.objects, index: documentFixtureIndex(documents), denyFor: () => Promise.resolve(NO_DENY), now: () => NOW });
  return { documents, ports, store };
}
const decisionFor = (orgId: string, digest: string, action: "approve" | "reject" = "approve", project = PROJ) => verifiedFixtureDecision({ orgId, project, actor: "maya", role: "maintainer", action, digest, signedInAt: undefined, schemaSynth: false })!;
async function submitDraft(store: FixtureStore, orgId: OrgId = ORG, project = PROJ) {
  const submitted = await store.submit(orgId, project, draftOf().set, { actor: "rovara", recordedFrom: "written" });
  if (!submitted.ok) throw new Error(submitted.reason);
  return submitted.record;
}

describe("the signed read link", () => {
  it("is AWS's own worked example: the same signature for the same request", () => {
    const url = presignedGetUrl({
      bucket: "examplebucket", key: "test.txt", region: "us-east-1", host: "examplebucket.s3.amazonaws.com", expiresIn: 86_400, at: new Date("2013-05-24T00:00:00Z"),
      credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
    });
    expect(url).toContain("X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
    expect(url.startsWith("https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&")).toBe(true);
    void createHmac; void createHash;
  });

  it("signs the session token of temporary credentials into the link (a role's link without it is refused by S3)", () => {
    const input = { bucket: "examplebucket", key: "fixtures/a b.json", region: "us-east-1", expiresIn: 300, at: new Date("2026-12-13T00:00:00Z"), credentials: { accessKeyId: "ASIAEXAMPLE", secretAccessKey: "secret" } };
    const plain = presignedGetUrl(input);
    const withToken = presignedGetUrl({ ...input, credentials: { ...input.credentials, sessionToken: "tok/en+1=" } });
    expect(plain).not.toContain("X-Amz-Security-Token");
    expect(withToken).toContain("X-Amz-Security-Token=tok%2Fen%2B1%3D&");
    expect(withToken).toContain("/fixtures/a%20b.json?");
    expect(new URL(withToken).searchParams.get("X-Amz-Signature")).not.toBe(new URL(plain).searchParams.get("X-Amz-Signature"));
    expect(new URL(withToken).searchParams.get("X-Amz-Expires")).toBe("300");
  });
});

describe("the fixture store on the document port", () => {
  it("round-trips a set through the state table's rows: pending, approved, listed by service, with the spec slice pinned", async () => {
    const { store, documents } = world();
    const record = await submitDraft(store);
    expect(record).toMatchObject({ orgId: ORG, project: PROJ, status: "pending", origin: "imported", dependencyId: "stripe", storeId: fixtureStoreId(ORG, PROJ, record.digest) });
    // one row, under the project's own partition
    const rows = await documents.query({ pk: `ORG#${ORG}#PROJECT#${PROJ}`, sk: { op: "beginsWith", prefix: "FIXTURE#" } });
    expect(rows.items.map((row) => row.sk)).toEqual([`FIXTURE#${record.digest}`]);
    expect((await store.approvedOf(ORG, PROJ, "stripe"))).toEqual({ ok: true, records: [] });
    const approved = await store.approve(ORG, PROJ, record.digest, decisionFor(ORG, record.digest));
    expect(approved.ok && approved.record.status).toBe("approved");
    const listed = await store.approvedOf(ORG, PROJ, "stripe");
    expect(listed.ok && listed.records.map((row) => row.digest)).toEqual([record.digest]);
    expect(await store.specSlice(ORG, PROJ, record.digest)).toMatchObject({ ok: true });
    // submitting the same bytes again is the same row; a decided set cannot be decided again
    const again = await store.submit(ORG, PROJ, draftOf().set, { actor: "rovara", recordedFrom: "written" });
    expect(again).toMatchObject({ ok: true, created: false });
    expect(await store.approve(ORG, PROJ, record.digest, decisionFor(ORG, record.digest))).toEqual({ ok: false, reason: "already_decided" });
  });

  it("keeps two orgs, and two projects, apart: another org's digest is not found, its rows are not listed, and its set cannot be decided or delivered", async () => {
    const { store } = world();
    const record = await submitDraft(store);
    await store.approve(ORG, PROJ, record.digest, decisionFor(ORG, record.digest));
    expect(await store.record(OTHER_ORG, PROJ, record.digest)).toEqual({ ok: false, reason: "not_found" });
    expect(await store.record(ORG, "other", record.digest)).toEqual({ ok: false, reason: "not_found" });
    expect(await store.approvedOf(OTHER_ORG, PROJ, "stripe")).toEqual({ ok: true, records: [] });
    expect(await store.deliver(OTHER_ORG, PROJ, record.digest)).toEqual({ ok: false, reason: "not_found" });
    expect(await store.deliver(ORG, "other", record.digest)).toEqual({ ok: false, reason: "not_found" });
    expect(await store.deliverById(OTHER_ORG, PROJ, fixtureStoreId(ORG, PROJ, record.digest))).toEqual({ ok: false, reason: "not_found" });
    // the same bytes in the other org are another object with its own row, still pending
    const theirs = await submitDraft(store, OTHER_ORG);
    expect(theirs.storeId).not.toBe(record.storeId);
    expect(theirs.status).toBe("pending");
    // a decision minted for one org is refused in another
    expect(await store.approve(OTHER_ORG, PROJ, theirs.digest, decisionFor(ORG, theirs.digest))).toEqual({ ok: false, reason: "unauthorised" });
  });

  it("treats a row that does not read back as the one its key says as none, never as another org's set", async () => {
    const { store, documents } = world();
    const record = await submitDraft(store);
    const key = { pk: `ORG#${ORG}#PROJECT#${PROJ}`, sk: `FIXTURE#${record.digest}` };
    const row = (await documents.get(key))!;
    await documents.put({ item: { ...row, orgId: OTHER_ORG } });
    expect(await store.record(ORG, PROJ, record.digest)).toEqual({ ok: false, reason: "not_found" });
    await documents.put({ item: { ...row, status: "unknown" } });
    expect(await store.record(ORG, PROJ, record.digest)).toEqual({ ok: false, reason: "not_found" });
  });
});

describe("the worker's fixture-set callback", () => {
  const plan = (digest: string) => ({ testEnvironment: { dependencies: [{ backing: "fake", fake: { fixtureSetRef: digest, unmatched: "fail" } }] } });
  const deps = (store: FixtureStore) => ({ fixtures: store, now: () => NOW.getTime() });

  it("hands out a fresh signed address of an approved set the plan names, for its own org and project, ending within five minutes", async () => {
    const { store } = world();
    const record = await submitDraft(store);
    await store.approve(ORG, PROJ, record.digest, decisionFor(ORG, record.digest));
    const reply = await handleFixtureSetCallback(deps(store), { orgId: ORG, project: PROJ }, plan(record.digest), { digest: record.digest });
    expect(reply.digest).toBe(record.digest);
    expect(reply.url).toMatch(/^https:\/\/bucket\.example\.com\/private\/org_a+\/fixtures\/web\//u);
    expect(Date.parse(reply.expiresAt) - NOW.getTime()).toBeLessThanOrEqual(300_000);
  });

  it("refuses another org's set, an unapproved set, a withdrawn one, a set the plan does not name, and a body with more than a digest, all in the same words", async () => {
    const { store } = world();
    const record = await submitDraft(store);
    const asked = (orgId: OrgId, project: string, payload: unknown, body: unknown) => handleFixtureSetCallback(deps(store), { orgId, project }, payload, body);
    // pending
    await expect(asked(ORG, PROJ, plan(record.digest), { digest: record.digest })).rejects.toThrow(FIXTURE_SET_NOT_AVAILABLE);
    await store.approve(ORG, PROJ, record.digest, decisionFor(ORG, record.digest));
    // another org (the plan names the digest, the store has it for ORG only), and another project
    await expect(asked(OTHER_ORG, PROJ, plan(record.digest), { digest: record.digest })).rejects.toThrow(FIXTURE_SET_NOT_AVAILABLE);
    await expect(asked(ORG, "other", plan(record.digest), { digest: record.digest })).rejects.toThrow(FIXTURE_SET_NOT_AVAILABLE);
    // a digest the dispatched plan does not name
    await expect(asked(ORG, PROJ, plan("c".repeat(64)), { digest: record.digest })).rejects.toThrow(FIXTURE_SET_NOT_AVAILABLE);
    await expect(asked(ORG, PROJ, {}, { digest: record.digest })).rejects.toThrow(FIXTURE_SET_NOT_AVAILABLE);
    // the body names a digest and nothing else
    await expect(asked(ORG, PROJ, plan(record.digest), { digest: record.digest, orgId: OTHER_ORG })).rejects.toThrow(/digest and nothing else/u);
    // withdrawn
    await store.withdraw(ORG, PROJ, record.digest, verifiedFixtureDecision({ orgId: ORG, project: PROJ, actor: "maya", role: "maintainer", action: "withdraw", digest: record.digest, signedInAt: undefined, schemaSynth: false })!);
    await expect(asked(ORG, PROJ, plan(record.digest), { digest: record.digest })).rejects.toThrow(FIXTURE_SET_NOT_AVAILABLE);
  });

  it("reads the digests a task's plan and a preparation's services name, and nothing else", () => {
    const digest = "d".repeat(64);
    expect(fixtureDigestsOfDispatch({ testEnvironment: { dependencies: [{ backing: "fake", fake: { fixtureSetRef: digest } }, { backing: "local" }] } })).toEqual([digest]);
    expect(fixtureDigestsOfDispatch({ testServices: { dependencies: [{ backing: "fake", fake: { fixtureSetRef: digest } }] } })).toEqual([digest]);
    expect(fixtureDigestsOfDispatch({ readiness: [] })).toEqual([]);
    expect(fixtureDigestsOfDispatch(undefined)).toEqual([]);
  });
});

describe("the approve route and the card feed", () => {
  const MAINTAINER: DecisionCaller = { orgId: ORG, developerId: "dev-maintainer" };
  const MEMBER: DecisionCaller = { orgId: ORG, developerId: "dev-member" };
  const REQ = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  async function routes() {
    const { store, documents } = world();
    await documents.put({ item: { ...orgProjectCatalogKey(ORG, PROJ), entityType: "PROJECT_CATALOG" } });
    const record = await submitDraft(store);
    const may = (caller: DecisionCaller): boolean => caller.developerId === MAINTAINER.developerId;
    const sources: DecisionSources = {
      list: (caller) => fixtureCardItems({ store: documents, fixtures: store, log: () => undefined, mayAnswer: () => Promise.resolve(may(caller)) }, ORG),
      locks: () => Promise.resolve({}),
    };
    const performer = createDecisionPerformer({ approve_fixture_set: fixtureCardActs({ fixtures: store, companyId: ORG, personOf: (caller) => caller.developerId, mayAnswer: (caller) => Promise.resolve(may(caller)) }) });
    const decisions = inMemoryDecisionStore(() => NOW.getTime());
    const deps = { sources, performer, store: decisions, now: () => NOW.getTime() };
    const call = (caller: DecisionCaller, method: string, pathname: string, body?: unknown) => routeDecisionCards(deps, caller, { method, pathname, searchParams: new URLSearchParams(), body });
    return { store, documents, record, call, performer };
  }

  it("shows a pending fake, with its source page and the calls it answers, only to a person who may decide it", async () => {
    const t = await routes();
    const view = DecisionCardsViewSchema.parse((await t.call(MAINTAINER, "GET", "/v1/app/decisions"))?.body);
    expect(view.cards.map((card) => card.kind)).toEqual(["approve_fixture_set"]);
    const detail = JSON.stringify(view.details[view.cards[0]!.id]);
    expect(detail).toContain("https://docs.stripe.com/api/charges");
    expect(detail).toContain("POST /v1/charges");
    expect(DecisionCardsViewSchema.parse((await t.call(MEMBER, "GET", "/v1/app/decisions"))?.body).cards).toEqual([]);
  });

  it("a maintainer approves it with the existing decision, after opening the evidence; a member has no such card and a forged press is refused by the store's own lock", async () => {
    const t = await routes();
    const view = DecisionCardsViewSchema.parse((await t.call(MAINTAINER, "GET", "/v1/app/decisions"))?.body);
    const card = view.cards[0]!;
    const path = decisionCardPath(card.id);
    const shownDigest = view.digests[card.id]!;
    // a member: no card, so no route
    await expect(t.call(MEMBER, "POST", `${path}/approve`, { requestId: REQ(1), shownDigest })).rejects.toThrow(/no longer waiting/u);
    await expect(t.call(MEMBER, "POST", `${path}/reject`, { requestId: REQ(2), reason: "not_now" })).rejects.toThrow(/no longer waiting/u);
    // the performer on its own, with the live rule saying no: refused, and nothing is decided
    const item = (await fixtureCardItems({ store: t.documents, fixtures: t.store, log: () => undefined, mayAnswer: () => Promise.resolve(true) }, ORG))[0]!;
    expect(await t.performer.approve(MEMBER, { card, item, requestId: REQ(3) })).toEqual({ kind: "refused", reason: "forbidden" });
    expect((await t.store.record(ORG, PROJ, t.record.digest) as { record: { status: string } }).record.status).toBe("pending");
    // the maintainer must open the evidence first, then approves
    await expect(t.call(MAINTAINER, "POST", `${path}/approve`, { requestId: REQ(4), shownDigest })).rejects.toThrow(/Open the evidence first/u);
    expect((await t.call(MAINTAINER, "POST", `${path}/evidence-opened`, { requestId: REQ(5), shownDigest }))?.statusCode).toBe(200);
    const answer = await t.call(MAINTAINER, "POST", `${path}/approve`, { requestId: REQ(6), shownDigest });
    expect(answer?.statusCode).toBe(200);
    expect((await t.store.record(ORG, PROJ, t.record.digest) as { record: { status: string; decidedBy: string } }).record).toMatchObject({ status: "approved", decidedBy: "dev-maintainer" });
    // an approved fake is not a card any more
    expect(DecisionCardsViewSchema.parse((await t.call(MAINTAINER, "GET", "/v1/app/decisions"))?.body).cards).toEqual([]);
  });

  it("a card of an older set cannot approve another: the digest on the card is the one decided", async () => {
    const t = await routes();
    const item = (await fixtureCardItems({ store: t.documents, fixtures: t.store, log: () => undefined, mayAnswer: () => Promise.resolve(true) }, ORG))[0]!;
    const stale = { ...item, contentVersion: "e".repeat(64) };
    const outcome = await t.performer.approve(MAINTAINER, { card: { id: "approve_fixture_set:x", kind: "approve_fixture_set" } as never, item: stale, requestId: REQ(7) });
    expect(outcome).toEqual({ kind: "refused", reason: "stale" });
    expect((await t.store.record(ORG, PROJ, t.record.digest) as { record: { status: string } }).record.status).toBe("pending");
  });
});

// ---- drafting

const stripeGuarded = (calls: string[] = []): GuardedFetch => async (address) => { calls.push(address); return new Response("Create a charge. POST /v1/charges", { status: 200 }); };
function drafterOf(over: Partial<AutoDraftDeps> = {}) {
  const w = world();
  const deps: AutoDraftDeps = {
    store: w.documents, fixtures: w.store, index: documentFixtureIndex(w.documents), model: { draft: () => Promise.resolve(ANSWER) }, guardedFetch: stripeGuarded(), deny: () => Promise.resolve(NO_DENY), now: () => NOW.getTime(), ...over,
  };
  return { ...w, deps };
}
const detection = (services: Array<{ host: string; name: string; operations: OutsideOperation[]; envNames?: string[] }>) => ({ services: services.map((service) => ({ ...service, hasDocsSource: outsideDocsSourceOf(service.host) !== undefined, envNames: service.envNames ?? [] })) });
const STRIPE_SERVICE = { host: "api.stripe.com", name: "Stripe", operations: OPERATIONS, envNames: ["STRIPE_API_BASE"] };

describe("drafting runs by itself and never blocks a task", () => {
  it("drafts a pending set for an outside API with none, reading one allowed page, and records what was seen for the plan", async () => {
    const calls: string[] = [];
    const t = drafterOf({ guardedFetch: stripeGuarded(calls) });
    const result = await autoDraftFixtures(t.deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) });
    expect(result).toEqual({ drafted: ["Stripe"], notes: [] });
    expect(calls).toEqual(["https://docs.stripe.com/api/charges"]);
    const rows = await t.documents.query({ pk: `ORG#${ORG}#PROJECT#${PROJ}`, sk: { op: "beginsWith", prefix: "FIXTURE#" } });
    expect(rows.items).toHaveLength(1);
    expect(rows.items[0]).toMatchObject({ status: "pending", origin: "imported", recordedFrom: "written", submittedBy: "rovara" });
    expect(await readSeenServices(t.documents, ORG, PROJ)).toMatchObject([{ host: "api.stripe.com", envNames: ["STRIPE_API_BASE"] }]);
    // the second look finds a set waiting and drafts nothing more
    expect(await autoDraftFixtures(t.deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) })).toEqual({ drafted: [], notes: [] });
    expect((await t.documents.query({ pk: `ORG#${ORG}#PROJECT#${PROJ}`, sk: { op: "beginsWith", prefix: "FIXTURE#" } })).items).toHaveLength(1);
  });

  it("turns every failure into a note and never throws: a model that is down, a page that cannot be read, no model, an answer in the wrong shape", async () => {
    const down = drafterOf({ model: { draft: () => Promise.reject(new Error("down")) } });
    expect(await autoDraftFixtures(down.deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) })).toEqual({ drafted: [], notes: [AUTO_DRAFT_NOTES.failed("Stripe", "model_unavailable")] });
    // a failed service is left alone for the day, not tried at every start
    const model = vi.fn(() => Promise.resolve(ANSWER));
    const retry = drafterOf({ model: { draft: model }, guardedFetch: () => Promise.reject(new Error("net")) });
    const first = await autoDraftFixtures(retry.deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) });
    expect(first.notes).toEqual([AUTO_DRAFT_NOTES.failed("Stripe", "docs_unreadable")]);
    expect(await autoDraftFixtures(retry.deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) })).toEqual({ drafted: [], notes: [] });
    expect(model).not.toHaveBeenCalled();
    expect(await autoDraftFixtures(drafterOf({ model: undefined }).deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) })).toEqual({ drafted: [], notes: [AUTO_DRAFT_NOTES.off] });
    const bad = drafterOf({ model: { draft: () => Promise.resolve({ nothing: true }) } });
    expect((await autoDraftFixtures(bad.deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) })).notes).toEqual([AUTO_DRAFT_NOTES.failed("Stripe", "answer_invalid")]);
    // a store that fails is still no error
    const broken = drafterOf();
    broken.deps.store = { ...broken.documents, get: () => Promise.reject(new Error("table down")), put: () => Promise.reject(new Error("table down")), query: () => Promise.reject(new Error("table down")), delete: () => Promise.reject(new Error("table down")) };
    await expect(autoDraftFixtures(broken.deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) })).resolves.toMatchObject({ drafted: [] });
  });

  it("a hanging model does not hold Get ready or a task start past the wait, and a start of a project with no repository reads nothing", async () => {
    const hung = drafterOf({ model: { draft: () => new Promise(() => undefined) } });
    const files: Record<string, string> = { "src/pay.ts": 'import Stripe from "stripe";\nconst stripe = new Stripe(k, { host: process.env.STRIPE_API_BASE });\nstripe.charges.create({ amount: 1 });\n' };
    const handle = {
      name: "web", defaultBranch: "main", repository: { url: "https://github.com/acme/web" }, scope: { orgId: ORG },
      host: { baseBranchHead: () => Promise.resolve("a".repeat(40)), repositoryTree: () => Promise.resolve({ entries: Object.keys(files).map((path) => ({ kind: "file", path })), complete: true }), fileAtRevision: (_r: unknown, path: string) => Promise.resolve(files[path]) },
    };
    const drafting = createFixtureDrafting({ orgId: ORG, store: hung.documents, codeHosts: undefined, drafter: () => hung.deps, env: {}, now: () => NOW.getTime(), waitMs: 60 });
    const started = Date.now();
    expect(await drafting.atGetReady({ project: PROJ, handle: handle as never, commit: "a".repeat(40) })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await drafting.atStart({ project: PROJ, definition: { repositories: [{ name: "web", url: "https://github.com/acme/web" }] } })).toBeUndefined();
    // switched off: nothing is looked at
    const off = createFixtureDrafting({ orgId: ORG, store: hung.documents, codeHosts: undefined, drafter: () => { throw new Error("must not be asked"); }, env: { ROVARA_TEST_SERVICES: "0" }, now: () => NOW.getTime() });
    expect(await off.atGetReady({ project: PROJ, handle: handle as never, commit: "a".repeat(40) })).toBeUndefined();
  });

  it("at the end of Get ready, reads the repository the run read and drafts a pending set for what it calls", async () => {
    const t = drafterOf();
    const files: Record<string, string> = { "src/pay.ts": 'import Stripe from "stripe";\nconst stripe = new Stripe(k, { host: process.env.STRIPE_API_BASE });\nexport const charge = () => stripe.charges.create({ amount: 1 });\n' };
    const handle = {
      name: "web", defaultBranch: "main", repository: { url: "https://github.com/acme/web" }, scope: { orgId: ORG },
      host: { baseBranchHead: () => Promise.resolve("a".repeat(40)), repositoryTree: () => Promise.resolve({ entries: Object.keys(files).map((path) => ({ kind: "file", path })), complete: true }), fileAtRevision: (_r: unknown, path: string) => Promise.resolve(files[path]) },
    };
    const drafting = createFixtureDrafting({ orgId: ORG, store: t.documents, codeHosts: undefined, drafter: () => ({ ...t.deps, model: { draft: () => Promise.resolve({ answers: [{ operation: "POST /v1/charges", path: "/v1/charges", requestBody: "amount=1", requestContentType: "application/x-www-form-urlencoded", status: 200, responseBody: { id: "ch_test_0001" } }] }) } }), env: {}, now: () => NOW.getTime() });
    expect(await drafting.atGetReady({ project: PROJ, handle: handle as never, commit: "a".repeat(40) })).toEqual({ drafted: ["Stripe"], notes: [] });
    expect((await t.documents.query({ pk: `ORG#${ORG}#PROJECT#${PROJ}`, sk: { op: "beginsWith", prefix: "FIXTURE#" } })).items).toHaveLength(1);
  });

  it("the start never fails or waits on a drafter that throws", async () => {
    const drafting = { atStart: vi.fn(() => Promise.reject(new Error("boom"))), atGetReady: vi.fn() };
    const env = createTaskTestEnvironment({ store: new MemoryDocumentStore(), now: () => NOW.getTime(), env: {} }, { orgId: ORG, fixtureDrafting: drafting });
    await expect(env.forStart({ project: PROJ, taskId: "11111111-1111-4111-8111-111111111111", definition: { repositories: [] } })).resolves.toEqual({});
    expect(drafting.atStart).toHaveBeenCalledTimes(1);
  });
});

describe("a documentation address a project admin names", () => {
  const OTHER = { host: "api.example-pay.com", name: "api.example-pay.com", operations: [{ host: "api.example-pay.com", name: "POST /v1/refunds/{param}", method: "POST" as const, path: "/v1/refunds/{param}", seen: [{ file: "src/refund.ts", line: 2, inTest: true }] }] };
  const REFUND_ANSWER = { answers: [{ operation: "POST /v1/refunds/{param}", path: "/v1/refunds/re_test_1", requestBody: {}, status: 200, responseBody: { id: "re_test_1", status: "succeeded" } }] };

  it("takes only one https page: no http, user information, port, query, fragment or whole site", () => {
    expect(adminDocsSourceOf("api.example-pay.com", "https://docs.example-pay.com/api/refunds")).toMatchObject({ host: "api.example-pay.com", fetch: [{ host: "docs.example-pay.com", pathPrefixes: ["/api/refunds"] }] });
    for (const bad of ["http://docs.example-pay.com/api", "https://u:p@docs.example-pay.com/api", "https://docs.example-pay.com:8443/api", "https://docs.example-pay.com/api?x=1", "https://docs.example-pay.com/api#a", "https://docs.example-pay.com/", "https://127.0.0.1/api", "https://localhost/api", "https://docs.example-pay.com/a/../b"]) expect(adminDocsSourceOf("api.example-pay.com", bad), bad).toBeUndefined();
    expect(adminDocsSourceOf("not a host", "https://docs.example-pay.com/api")).toBeUndefined();
  });

  it("a service with no built-in source is a note until an admin names a page; then it is drafted from that page, still pending, and the page is fetched only at the named address", async () => {
    const calls: string[] = [];
    const t = drafterOf({ model: { draft: () => Promise.resolve(REFUND_ANSWER) }, guardedFetch: stripeGuarded(calls) });
    const first = await autoDraftFixtures(t.deps, { orgId: ORG, project: PROJ, detection: detection([OTHER]) });
    expect(first).toEqual({ drafted: [], notes: [AUTO_DRAFT_NOTES.noSource("api.example-pay.com")] });
    expect(calls).toEqual([]);
    expect(await saveFixtureDocsUrl(t.documents, ORG, PROJ, { host: "api.example-pay.com", url: "http://docs.example-pay.com/api/refunds", setBy: "dev", at: "2026-12-13T12:00:00.000Z" })).toBe(false);
    expect(await saveFixtureDocsUrl(t.documents, ORG, PROJ, { host: "api.example-pay.com", url: "https://docs.example-pay.com/api/refunds", setBy: "dev", at: "2026-12-13T12:00:00.000Z" })).toBe(true);
    expect(await listFixtureDocsUrls(t.documents, ORG, PROJ)).toMatchObject([{ host: "api.example-pay.com", url: "https://docs.example-pay.com/api/refunds" }]);
    // naming a page clears the day's "no source" row, so the next look drafts
    const second = await autoDraftFixtures(t.deps, { orgId: ORG, project: PROJ, detection: detection([OTHER]) });
    expect(second).toEqual({ drafted: ["api.example-pay.com"], notes: [] });
    expect(calls).toEqual(["https://docs.example-pay.com/api/refunds"]);
    const rows = await t.documents.query({ pk: `ORG#${ORG}#PROJECT#${PROJ}`, sk: { op: "beginsWith", prefix: "FIXTURE#" } });
    expect(rows.items[0]).toMatchObject({ status: "pending", family: "http:api.example-pay.com" });
  });

  it("the project's own OpenAPI file goes the same path: drafted from it, citing its address, pending until approved", async () => {
    const calls: string[] = [];
    const spec = new TextEncoder().encode("openapi: 3.0.0\nservers:\n  - url: https://api.example-pay.com\npaths:\n  /v1/refunds/{id}:\n    post: {}\n");
    const address = "https://github.com/acme/web/blob/" + "a".repeat(40) + "/openapi.yaml";
    const t = drafterOf({ model: { draft: () => Promise.resolve(REFUND_ANSWER) }, guardedFetch: stripeGuarded(calls) });
    const result = await autoDraftFixtures(t.deps, { orgId: ORG, project: PROJ, detection: detection([OTHER]), ownSpec: () => Promise.resolve({ address, bytes: spec }) });
    expect(result.drafted).toEqual(["api.example-pay.com"]);
    expect(calls).toEqual([]);
    const row = (await t.documents.query({ pk: `ORG#${ORG}#PROJECT#${PROJ}`, sk: { op: "beginsWith", prefix: "FIXTURE#" } })).items[0]!;
    const review = await t.store.review(ORG, PROJ, row["digest"] as string);
    expect(review.ok && review.review.source?.url).toBe(address);
    expect(review.ok && review.record.status).toBe("pending");
  });

  it("is named only by a company owner or admin or the project's administrator: a reader is refused, a stranger sees nothing", async () => {
    const documents = new MemoryDocumentStore();
    const audit: unknown[] = [];
    const call = (standing: unknown, method: string, body?: unknown) => routeHostedFixtureDocs({
      request: { method, path: `/v1/app/projects/${PROJ}/fake-docs`, headers: {}, body: body === undefined ? undefined : JSON.stringify(body) } as never, path: `/v1/app/projects/${PROJ}/fake-docs`,
      principal: { personId: "p".repeat(64) } as never, companyId: ORG, flow: { store: documents, projects: { latest: () => Promise.resolve({ definition: {} }) } } as never,
      wiring: { standing: () => Promise.resolve(standing as never) }, audit: { record: (event) => { audit.push(event); return Promise.resolve(); } }, now: () => NOW.getTime(),
    });
    const body = { host: "api.example-pay.com", url: "https://docs.example-pay.com/api/refunds" };
    expect((await call(undefined, "GET")).statusCode).toBe(404);
    expect((await call({ access: "view" }, "GET")).statusCode).toBe(200);
    expect((await call({ access: "view" }, "PUT", body)).statusCode).toBe(403);
    expect(audit).toEqual([]);
    const managed = { access: "manage", basis: "company-admin", role: "admin" };
    expect((await call(managed, "PUT", { host: "api.example-pay.com", url: "http://docs.example-pay.com/api" })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await call(managed, "PUT", { ...body, extra: 1 })).statusCode).toBeGreaterThanOrEqual(400);
    const saved = await call(managed, "PUT", body);
    expect(saved.statusCode).toBe(200);
    expect(JSON.parse(saved.body ?? "{}")).toMatchObject({ canEdit: true, docs: [{ host: "api.example-pay.com", url: body.url }] });
    expect(audit).toHaveLength(1);
  });
});

describe("the plan at task start", () => {
  const taskId = "11111111-1111-4111-8111-111111111111";
  const READINESS = [{ cwd: "service", executable: "pytest", args: ["-q"], timeoutSeconds: 600 }] as never;
  const ON = { ROVARA_TEST_ENVIRONMENT: "1", ROVARA_TEST_SERVICES: "1" };
  const FILES = { "src/pay.ts": 'import Stripe from "stripe";\nconst stripe = new Stripe(k, { host: process.env.STRIPE_API_BASE });\nexport const charge = () => stripe.charges.create({ amount: 1 });\n' };
  const reader = { paths: Object.keys(FILES), read: (path: string) => Promise.resolve((FILES as Record<string, string>)[path]) };

  /** A project whose code calls Stripe: drafted, and approved or not BEFORE the task starts (the plan is made at the start). */
  async function planWorld(approveIt: boolean, orgId: OrgId = ORG, env: NodeJS.ProcessEnv = ON) {
    const t = drafterOf();
    const definition = { name: PROJ, revision: 1, repositories: [{ name: "service", url: "https://github.com/acme/web", path: "service", defaultBranch: "main", credentialRef: "github", host: { kind: "fake" } }], setup: [], readiness: [], orchestratorInstructions: "Build it." };
    for (const org of [ORG, OTHER_ORG]) {
      await t.documents.put({ item: { ...projectRevisionKey(org, PROJ, 1), definition: definition } });
      await t.documents.put({ item: { ...orgProjectCatalogKey(org, PROJ), latestRevision: 1 } });
    }
    await autoDraftFixtures(t.deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) });
    const digest = (await t.documents.query({ pk: `ORG#${ORG}#PROJECT#${PROJ}`, sk: { op: "beginsWith", prefix: "FIXTURE#" } })).items[0]!["digest"] as string;
    if (approveIt) await t.store.approve(ORG, PROJ, digest, decisionFor(ORG, digest));
    const services = (await readUnitServices(reader, await runDetectors(reader, ".", { only: [...DEPENDENCY_DETECTOR_NAMES] })))!;
    const environment = createTaskTestEnvironment(
      { store: t.documents, now: () => NOW.getTime(), env, serviceCatalog: () => Promise.resolve(verifiedCatalog(pinnedCatalog())), fixtureStore: () => t.store },
      { orgId, detectAtStart: () => Promise.resolve([{ path: "service", services }]) },
    );
    const start = await environment.forStart({ project: PROJ, taskId, definition: { repositories: definition.repositories } });
    if (start.extra !== undefined) await t.documents.transact(start.extra);
    return { t, digest, environment };
  }

  it("names an approved set, pinned by its digest, for the outside service the project calls (a request the set has no answer for fails)", async () => {
    const { digest, environment } = await planWorld(true);
    const step = await environment.stepPlan({ project: PROJ, taskId, mode: "CHECKS", readiness: READINESS });
    expect(step?.plan.dependencies).toMatchObject([{ family: "http:api.stripe.com", backing: "fake", fake: { fixtureSetRef: digest, unmatched: "fail" }, connect: [{ name: "STRIPE_API_BASE" }] }]);
    expect(step?.fixtureDigests).toEqual([digest]);
    const coding = await environment.stepPlan({ project: PROJ, taskId, mode: "IMPLEMENT", readiness: READINESS });
    expect(coding?.plan.dependencies?.[0]?.fake?.fixtureSetRef).toBe(digest);
  });

  it("names nothing while the set is only pending, nothing for another org's set, and nothing with test services off", async () => {
    expect(await (await planWorld(false)).environment.stepPlan({ project: PROJ, taskId, mode: "CHECKS", readiness: READINESS })).toBeUndefined();
    expect(await (await planWorld(true, OTHER_ORG)).environment.stepPlan({ project: PROJ, taskId, mode: "CHECKS", readiness: READINESS })).toBeUndefined();
    expect(await (await planWorld(true, ORG, { ROVARA_TEST_ENVIRONMENT: "1", ROVARA_TEST_SERVICES: "0" })).environment.stepPlan({ project: PROJ, taskId, mode: "CHECKS", readiness: READINESS })).toBeUndefined();
  });
});

describe("fakes approved with the plan (owner decision 12-13: any person who may approve the plan approves its fakes)", () => {
  const taskId = "11111111-1111-4111-8111-111111111111";
  const READINESS = [{ cwd: "service", executable: "pytest", args: ["-q"], timeoutSeconds: 600 }] as never;
  const ON = { ROVARA_TEST_ENVIRONMENT: "1", ROVARA_TEST_SERVICES: "1" };
  const FILES = { "src/pay.ts": 'import Stripe from "stripe";\nconst stripe = new Stripe(k, { host: process.env.STRIPE_API_BASE });\nexport const charge = () => stripe.charges.create({ amount: 1 });\n' };
  const reader = { paths: Object.keys(FILES), read: (path: string) => Promise.resolve((FILES as Record<string, string>)[path]) };

  it("the plan card shows the pending fakes drafted by the plan's time as the `fakes` group, and approving the plan approves exactly those", async () => {
    const t = drafterOf();
    await autoDraftFixtures(t.deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) });
    const [row] = (await t.documents.query({ pk: `ORG#${ORG}#PROJECT#${PROJ}`, sk: { op: "beginsWith", prefix: "FIXTURE#" } })).items;
    const digest = row!["digest"] as string;
    const deps = { store: t.documents, fixtures: t.store };
    const fakes = await planFakesOf(deps, ORG, PROJ, NOW.toISOString());
    expect(fakes).toEqual([{ digest, service: "Stripe", from: "docs", sourceHost: "docs.stripe.com", calls: 2 }]);
    const groups = alsoApprovingOf({ plan: {}, fakes });
    expect(groups).toEqual([{ kind: "fakes", title: "Fakes the checks would use", lines: ["A fake of Stripe, drafted from its public API docs (docs.stripe.com): answers 2 calls; any other request fails."], after: "Approving the plan approves these fakes too. A check they answer is extra evidence, never a test against the real service." }]);
    // a plan stored BEFORE the set was drafted neither shows nor approves it; another org's plan sees nothing
    const earlier = new Date(NOW.getTime() - 60_000).toISOString();
    expect(await planFakesOf(deps, ORG, PROJ, earlier)).toEqual([]);
    expect(await approvePlanFakes(deps, { orgId: ORG, project: PROJ, before: earlier, actor: "plan-approver" })).toEqual([]);
    expect(await approvePlanFakes(deps, { orgId: OTHER_ORG, project: PROJ, before: NOW.toISOString(), actor: "plan-approver" })).toEqual([]);
    expect((await t.store.record(ORG, PROJ, digest) as { record: { status: string } }).record.status).toBe("pending");
    // the plan's approver approves it with the plan, through the store's own lock
    expect(await approvePlanFakes(deps, { orgId: ORG, project: PROJ, before: NOW.toISOString(), actor: "plan-approver" })).toEqual([digest]);
    expect((await t.store.record(ORG, PROJ, digest) as { record: { status: string; decidedBy: string } }).record).toMatchObject({ status: "approved", decidedBy: "plan-approver" });
    expect(alsoApprovingOf({ plan: {}, fakes: await planFakesOf(deps, ORG, PROJ, NOW.toISOString()) })).toEqual([]);
  });

  it("a fake approved after the task started (with its plan) is used by the task's next steps; pending, it is never used", async () => {
    const t = drafterOf();
    const definition = { name: PROJ, revision: 1, repositories: [{ name: "service", url: "https://github.com/acme/web", path: "service", defaultBranch: "main", credentialRef: "github", host: { kind: "fake" } }], setup: [], readiness: [], orchestratorInstructions: "Build it." };
    await t.documents.put({ item: { ...projectRevisionKey(ORG, PROJ, 1), definition } });
    await t.documents.put({ item: { ...orgProjectCatalogKey(ORG, PROJ), latestRevision: 1 } });
    await autoDraftFixtures(t.deps, { orgId: ORG, project: PROJ, detection: detection([STRIPE_SERVICE]) });
    const digest = (await t.documents.query({ pk: `ORG#${ORG}#PROJECT#${PROJ}`, sk: { op: "beginsWith", prefix: "FIXTURE#" } })).items[0]!["digest"] as string;
    const services = (await readUnitServices(reader, await runDetectors(reader, ".", { only: [...DEPENDENCY_DETECTOR_NAMES] })))!;
    const environment = createTaskTestEnvironment(
      { store: t.documents, now: () => NOW.getTime(), env: ON, serviceCatalog: () => Promise.resolve(verifiedCatalog(pinnedCatalog())), fixtureStore: () => t.store },
      { orgId: ORG, detectAtStart: () => Promise.resolve([{ path: "service", services }]) },
    );
    const start = await environment.forStart({ project: PROJ, taskId, definition: { repositories: definition.repositories } });
    await t.documents.transact(start.extra!);
    expect(await environment.stepPlan({ project: PROJ, taskId, mode: "CHECKS", readiness: READINESS })).toBeUndefined();
    expect(await approvePlanFakes({ store: t.documents, fixtures: t.store }, { orgId: ORG, project: PROJ, before: NOW.toISOString(), actor: "plan-approver" })).toEqual([digest]);
    const step = await environment.stepPlan({ project: PROJ, taskId, mode: "CHECKS", readiness: READINESS });
    expect(step?.plan.dependencies).toMatchObject([{ backing: "fake", fake: { fixtureSetRef: digest, unmatched: "fail" } }]);
    // withdrawn again: the next step goes without it
    await t.store.withdraw(ORG, PROJ, digest, verifiedFixtureDecision({ orgId: ORG, project: PROJ, actor: "maya", role: "maintainer", action: "withdraw", digest, signedInAt: undefined, schemaSynth: false })!);
    expect(await environment.stepPlan({ project: PROJ, taskId, mode: "CHECKS", readiness: READINESS })).toBeUndefined();
  });
});

describe("a fake never blocks a step (integration issue 5), per dependency", () => {
  const FAKE = { id: "stripe", name: "Stripe", family: "http:api.stripe.com", backing: "fake", seeds: [], fake: { fixtureSetRef: "f".repeat(64), unmatched: "fail" } };
  const DB = { id: "postgres", name: "Postgres", family: "postgres", backing: "local", seeds: [] };
  const plan = { revision: 1, digest: "d".repeat(64), roundBudgetMin: 30, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] }, checks: [{ id: "check-1", kind: "other" }], dependencies: [DB, FAKE], autoDerived: true } as never;

  it("a fake whose set cannot be delivered is left out with a note naming it; the other services still go on to start", async () => {
    const refused = await withoutUndeliverableFakes(plan, () => Promise.reject(new Error("not available")));
    expect(refused.left).toEqual(["Stripe"]);
    expect((refused.plan.dependencies ?? []).map((dependency) => dependency.id)).toEqual(["postgres"]);
    expect((await withoutUndeliverableFakes(plan, undefined)).left).toEqual(["Stripe"]);
    // the step: the fake's note first, then the start goes on with the rest (here it cannot start them either: no sandbox), and nothing throws
    const notes: string[] = [];
    const base = { mode: "CHECKS", sandbox: undefined, devcontainer: false, nightly: false, operationId: "op-1", rootPath: "/nowhere", repositoryPaths: [], artifactSink: {} as never };
    expect(await startTaskTestServices({ ...base, plan, fixtureSet: () => Promise.reject(new Error("refused")), onAutoServicesSkipped: (note) => notes.push(note) })).toBeUndefined();
    expect(notes[0]).toMatch(/^Rovara couldn't start Stripe: The approved answers a test service needs could not be fetched\. This step runs without it;/u);
    expect(notes[1]).toMatch(/^Rovara couldn't start Postgres: /u);
    // a fake-only plan: one note, the step runs with nothing started
    const only: string[] = [];
    expect(await startTaskTestServices({ ...base, plan: { ...(plan as object), dependencies: [FAKE] } as never, onAutoServicesSkipped: (note) => only.push(note) })).toBeUndefined();
    expect(only).toHaveLength(1);
  });

  it("a worker that cannot serve a fake gets the step with the other derived services, not without all of them", () => {
    const listed = ["task.testEnv.plan.v1", "task.testServices.v1", "task.testServices.autoDerived.v1"];
    const payload: Record<string, unknown> = { testEnvironment: plan };
    const logs: string[] = [];
    withoutUnsupportedAutoServices("task", payload, listed, (entry) => logs.push(entry.event));
    expect(((payload["testEnvironment"] as { dependencies: Array<{ id: string }> }).dependencies).map((dependency) => dependency.id)).toEqual(["postgres"]);
    expect(logs).toEqual(["test_services.auto_fakes_dropped_unsupported_worker"]);
  });
});

describe("the label says where the fake came from (one helper)", () => {
  const SPEC = "https://github.com/acme/web/blob/" + "a".repeat(40) + "/api/openapi.yaml";
  it("a set drafted from the project's OpenAPI file reads 'from its OpenAPI file'; public docs read 'from its public API docs'", () => {
    expect(docsFakeFromOf(SPEC)).toBe("openapi");
    expect(docsFakeFromOf("https://docs.stripe.com/api/charges")).toBe("docs");
    expect(docsFakeFromOf("https://github.com/acme/web/blob/main/README.md")).toBe("docs");
    expect(docsFakeLabel("Stripe")).toBe("against a Rovara-made fake of Stripe (from its public API docs)");
    expect(docsFakeLabel(docsFakeMarkOf("Payments", "openapi"))).toBe("against a Rovara-made fake of Payments (from its OpenAPI file)");
    expect(docsFakeAlsoTestedLine(docsFakeMarkOf("Payments", "openapi"), false)).toBe("Rovara also tested this against a fake of Payments built from its OpenAPI file: did not pass");
    expect(docsFakeSupportWords(["Stripe", docsFakeMarkOf("Payments", "openapi")])).toBe("also tested against a Rovara-made fake of Stripe and Payments built from public API docs and an OpenAPI file");
  });

  it("the worker marks a check answered by an OpenAPI-drafted set so, from the delivered set's own source", () => {
    const sets = new Map([["a".repeat(64), JSON.stringify({ origin: "imported", source: { url: SPEC } })], ["b".repeat(64), JSON.stringify({ origin: "imported", source: { url: "https://docs.stripe.com/api" } })]]);
    expect(docsFakeRoundsOf([{ fake: { digest: "a".repeat(64) }, plan: { id: "payments", name: "Payments" } }, { fake: { digest: "b".repeat(64) }, plan: { id: "stripe", name: "Stripe" } }, { plan: { id: "db", name: "Postgres" } }], sets))
      .toEqual([{ id: "payments", service: "Payments (OpenAPI file)" }, { id: "stripe", service: "Stripe" }]);
  });
});

describe("one fake system", () => {
  it("leaves out a general fake for a service an approved fake already answers, and keeps the rest strict", () => {
    const plan = { dependencies: [{ backing: "fake", connect: [{ name: "STRIPE_API_BASE" }] }, { backing: "local", connect: [{ name: "DATABASE_URL" }] }] };
    expect(generalFakesLeftTo({ services: [{ variable: "STRIPE_API_BASE" }, { variable: "PAYMENTS_API_URL" }] }, plan)).toEqual({ services: [{ variable: "PAYMENTS_API_URL" }] });
    expect(generalFakesLeftTo({ services: [{ variable: "STRIPE_API_BASE" }] }, plan)).toBeUndefined();
    expect(generalFakesLeftTo({ services: [{ variable: "DATABASE_URL" }] }, plan)).toEqual({ services: [{ variable: "DATABASE_URL" }] });
    expect(generalFakesLeftTo(undefined, plan)).toBeUndefined();
    expect(generalFakesLeftTo({ services: [{ variable: "X_URL" }] }, undefined)).toEqual({ services: [{ variable: "X_URL" }] });
  });

  it("reads a model's JSON out of a fenced or chatty reply, and an unreadable one as the wrong shape", () => {
    expect(jsonOf("Here you go:\n```json\n{\"answers\":[]}\n```")).toEqual({ answers: [] });
    expect(jsonOf("no json")).toEqual({});
    expect(jsonOf("{broken")).toEqual({});
  });
});

describe("the outside-API detector stays linear on hostile files", () => {
  const LEADS = ["", "import stripe\n", "from twilio import Client\n", "const stripe = require('stripe')\nfetch(", "import stripe\nstripe."];
  const FILLERS = ["\n", " \n", " ", "\t\n", "a", "a.", "stripe.", "fetch(", "client.messages.create(", "\"https://a.example.com/"];
  it("reads a 64 KiB file of any such shape in well under a second, and finds nothing in it", async () => {
    const slow: string[] = [];
    for (const lead of LEADS) {
      for (const unit of FILLERS) {
        const body = lead + unit.repeat(Math.ceil(65_536 / unit.length)).slice(0, 65_536);
        const started = performance.now();
        await detectOutsideOperations({ paths: ["src/a.ts", "src/b.py"], read: () => Promise.resolve(body) });
        const took = performance.now() - started;
        if (took > 1_000) slow.push(`${JSON.stringify(lead)}+${JSON.stringify(unit)}: ${String(Math.round(took))} ms`);
      }
    }
    expect(slow).toEqual([]);
  }, 60_000);
});
