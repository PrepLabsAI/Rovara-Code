// TE-H1 on the hosted task read: the current pack's before and after pictures reach the task read as `evidence.browser` rows (the web app's Evidence tab), and the evidence file route serves a picture only while the CURRENT pack
// names it, only to a reader of the task. Judged through the real core host routes over the fake world, as the evidence file route's own test does.
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DeveloperTaskViewSchema, EvidenceViewReadSchema, addBrowserEvidenceToPack, evidencePackV1ToV2, orgProjectCatalogKey, projectRevisionKey, type BrowserEvidenceOutcome, type EvidencePack, type EvidencePackV2, type JsonValue, type ProjectDefinition } from "@agentx/contracts";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { evidencePackKey } from "../../packages/broker/src/core/proof/evidence-keep.js";
import { evidenceArtifactKey } from "../../packages/broker/src/core/proof/evidence-artifacts.js";
import { packWithBrowserPairs } from "../../packages/broker/src/core/proof/browser-evidence-view.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { EVIDENCE_READ_AUDIT } from "../../packages/broker/src/core-host/task-evidence-file-routes.js";
import { FAKE_COMPANY, createFakeWorld } from "../support/core-host-fakes.js";
import { DIGEST, v1Pack } from "../support/evidence-v2-fixtures.js";

const D2 = "d".repeat(64);
const HONEST_CI = { honest: true as const, ciMode: () => "their_ci_fix" as const };
const OTHER = "org_corehost00000000000b";
const OWNER_ID = "person-owner-00000000001";
const COLLEAGUE_ID = "person-colleague-000000001";
const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });
/** The deployment's wiring: the live project grant is re-read on every read (the hosted `canReadProject`), so the read rule proves it and `decision.codeDetails` is true. */
const WIRED: CoreDevWiring = { origin: () => "https://api.example", canReadProject: async () => true };
/** A laptop: no live-grant seam, nothing is proved, so the read rule gives no code details. */
const WIRED_LAPTOP: CoreDevWiring = { origin: () => "https://api.example" };
/** A decision as the one read rule makes it, for a test that calls the route's function directly (the mount's rule is tested through the routes and in task-read-rule.test.ts). */
const decisionOf = (task: TaskRecord, codeDetails: boolean): TaskReadDecision => ({ task, mode: "owner", money: false, sourceCode: codeDetails, codeDetails, decidedByReadRule: true });
const get = (path: string) => ({ method: "GET", path, headers: {} });
const shaOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fileOf = (kind: "jpeg" | "log_txt" | "api_sample_json", bytes: Buffer) => ({ kind, sha256: shaOf(bytes), bytes: bytes.byteLength, retentionClass: "evidence-std" as const, content: bytes });
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a screenshot of the checkout page")]);
const JPEG_AFTER = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.from("the same page after the change")]);
const TAIL = Buffer.from("npm run build\nerror TS2304: cannot find name 'secret'\n");
const HTML = Buffer.from("<html><body><script>fetch('/v1/app/sessions')</script><img src=x onerror=alert(1)></body></html>\n");
const SAMPLE = Buffer.from('{"status":200}');

function hostedRule(readers: Set<string>): TaskFlowDeps["access"] {
  return { ...createOwnerTaskAccess(), async checkStart() { return { allowed: true }; }, async canAct(principal, task) { return principal.personId === task.developerId || readers.has(principal.personId); } };
}
function appWith(world: ReturnType<typeof createFakeWorld>, access: TaskFlowDeps["access"]): CoreHostApp {
  return createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access, repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: HONEST_CI, flowOptions: { understandFirst: true } }),
  });
}
async function registerProject(world: ReturnType<typeof createFakeWorld>, companyId: string): Promise<void> {
  await world.store.put({ item: { ...projectRevisionKey(companyId, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
  await world.store.put({ item: { ...orgProjectCatalogKey(companyId, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
}

type Stored = ReturnType<typeof fileOf>;
async function world() {
  const fake = createFakeWorld();
  await registerProject(fake, FAKE_COMPANY);
  await registerProject(fake, OTHER);
  const readers = new Set<string>();
  const app = appWith(fake, hostedRule(readers));
  const members = new Map<string, CompanyMembership>();
  const companyOf = vi.fn(async (caller: DeployedCaller) => members.get(`${caller.principal.personId}|${caller.principal.companyId}`));
  const person = (personId: string, companyId: string, role: CompanyMembership["role"] = "member"): DeployedCaller => {
    members.set(`${personId}|${companyId}`, { companyId, role });
    return { principal: testOwnerPrincipal({ companyId, personId }), client: "cli" };
  };
  const routes = createCoreDevRoutes({ app, companyOf, wiring: () => WIRED });
  const laptop = createCoreDevRoutes({ app, companyOf, wiring: () => WIRED_LAPTOP });
  const blobs = (await app.registry()).require("object-storage");
  /** A task of `companyId` started by `owner` with a checked candidate (the fixture's digest), a kept pack and the files it names (`stored`, written under this task's own key unless `under` names another task's). */
  const taskOf = async (owner: DeployedCaller, companyId: string, options: { pack?: EvidencePack; packFor?: string; stored?: Stored[] } = {}) => {
    const runtime = await app.runtimeFor(companyId);
    const { task } = await runtime.flow.start({ principal: owner.principal, client: "test", origin: "app" }, { requestId: randomUUID(), project: "payments", instructions: "Add a /health endpoint", workflow: true });
    const record = (await readTask(runtime.flow.deps, task.taskId))!;
    const workflow = { ...record.workflow!, candidate: { schemaVersion: 1, digest: DIGEST, repositories: [{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40) }] } };
    await fake.store.put({ item: { ...(await fake.store.get(taskKey(task.taskId)))!, workflow } as never });
    const owned = { ownerKey: record.ownerKey, workspaceId: record.workspaceId, taskId: task.taskId };
    if (options.pack !== undefined) await blobs.put(evidencePackKey(owned, options.packFor ?? DIGEST), Buffer.from(JSON.stringify(options.pack)), { contentType: "application/json", metadata: {}, retention: "evidence-std" }, { overwrite: true });
    for (const file of options.stored ?? []) await putFile(owned, file.sha256, file.content);
    return { ...owned, record };
  };
  const putFile = (owned: { ownerKey: string; workspaceId: string; taskId: string }, sha256: string, content: Uint8Array) =>
    blobs.put(evidenceArtifactKey(owned.ownerKey, owned.workspaceId, owned.taskId, sha256), content, { contentType: "text/plain", metadata: { sha256 }, retention: "evidence-std" }, { overwrite: true });
  const read = (caller: DeployedCaller, taskId: string, sha256: string) => routes.route(get(`/v1/app/tasks/${taskId}/evidence/${sha256}`), caller);
  const readOnLaptop = (caller: DeployedCaller, taskId: string, sha256: string) => laptop.route(get(`/v1/app/tasks/${taskId}/evidence/${sha256}`), caller);
  return { fake, app, routes, readers, person, taskOf, read, readOnLaptop, blobs, putFile };
}


const outcomeOf = (routes: Array<{ route: string; before: Stored; after: Stored }>): BrowserEvidenceOutcome => ({
  isolation: "sandbox", durationMs: 4_000, notShown: [], moreNotShown: 0,
  routes: routes.map(({ route, before, after }) => ({ route, status: "shown" as const, before: refOf(before), after: refOf(after), consoleErrors: { before: 0, after: 0 } })),
});
const refOf = (file: Stored) => ({ kind: file.kind, sha256: file.sha256, bytes: file.bytes, retentionClass: file.retentionClass });
/** A pack as the keeper writes it for a run with browser evidence: the v1 parts, then the producer, then the `visual` check with the pairs. */
function packOf(routes: Array<{ route: string; before: Stored; after: Stored }>, digest = DIGEST): EvidencePackV2 {
  const v2 = evidencePackV1ToV2({ ...v1Pack(), candidateDigest: digest }, { producer: { edition: "code", isolation: "sandbox" }, level: { reached: "sandbox_only", required: [] }, result: "verified" });
  return addBrowserEvidenceToPack(v2, outcomeOf(routes));
}
const checkoutBefore = fileOf("jpeg", JPEG);
const checkoutAfter = fileOf("jpeg", JPEG_AFTER);
const settingsBefore = fileOf("jpeg", Buffer.concat([JPEG, Buffer.from("settings")]));
const settingsAfter = fileOf("jpeg", Buffer.concat([JPEG_AFTER, Buffer.from("settings")]));
const PAIRS = [{ route: "/checkout", before: checkoutBefore, after: checkoutAfter }, { route: "/settings", before: settingsBefore, after: settingsAfter }];
const ALL = [checkoutBefore, checkoutAfter, settingsBefore, settingsAfter];
const readTaskView = async (w: Awaited<ReturnType<typeof world>>, caller: DeployedCaller, taskId: string, routes = w.routes) => {
  const answer = await routes.route(get(`/v1/dev/tasks/${taskId}`), caller);
  return { status: answer?.statusCode, task: (answer ? (JSON.parse(answer.body) as { task?: Record<string, any> }).task : undefined) as Record<string, any> | undefined };
};

describe("the task read carries the browser pictures", () => {
  it("an owner's read has evidence.browser: one row per shown page (scenarioId is the route), one before and one after link each, and every link serves the stored picture", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const { taskId } = await w.taskOf(owner, FAKE_COMPANY, { pack: packOf(PAIRS) as never, stored: ALL });
    const { status, task } = await readTaskView(w, owner, taskId);
    expect(status).toBe(200);
    const evidence = task!["evidence"] as { candidateDigest: string; browser: Array<{ scenarioId: string; strip: { before: Array<Record<string, unknown>>; after: Array<Record<string, unknown>> } }> };
    expect(evidence.candidateDigest).toBe(DIGEST);
    expect(evidence.browser.map((row) => row.scenarioId)).toEqual(["/checkout", "/settings"]);
    const href = (file: Stored) => `/v1/app/tasks/${taskId}/evidence/${file.sha256}`;
    expect(evidence.browser[0]).toMatchObject({ strip: { before: [{ kind: "jpeg", state: "available", sha256: checkoutBefore.sha256, href: href(checkoutBefore) }], after: [{ kind: "jpeg", state: "available", href: href(checkoutAfter) }] } });
    expect(evidence.browser[1]!.strip.after[0]).toMatchObject({ href: href(settingsAfter) });
    // The Cloud viewer's own schema reads it, and so does the whole task view.
    expect(EvidenceViewReadSchema.safeParse(evidence).success).toBe(true);
    expect(DeveloperTaskViewSchema.safeParse(task).success).toBe(true);
    // The picture is not a passed check: the browser-evidence check is no row of the checks.
    expect((evidence as unknown as { checks: Array<{ kind: string }> }).checks.some((check) => check.kind === "visual")).toBe(false);
    for (const file of ALL) {
      const served = await w.read(owner, taskId, file.sha256);
      expect(served?.statusCode, file.sha256).toBe(200);
      expect(Buffer.from(served!.body, "base64").equals(file.content)).toBe(true);
    }
  });

  it("a task with no pack, a pack with no pictures, or a pack for other code has no evidence member at all (the read is what it was)", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const none = await w.taskOf(owner, FAKE_COMPANY);
    const plain = await w.taskOf(owner, FAKE_COMPANY, { pack: v1Pack() as EvidencePack });
    const other = await w.taskOf(owner, FAKE_COMPANY, { pack: packOf(PAIRS, D2) as never, packFor: DIGEST, stored: ALL });
    const older = await w.taskOf(owner, FAKE_COMPANY, { pack: packOf(PAIRS, D2) as never, packFor: D2, stored: ALL });
    for (const { taskId } of [none, plain, other, older]) {
      const { status, task } = await readTaskView(w, owner, taskId);
      expect(status).toBe(200);
      expect(task, taskId).not.toHaveProperty("evidence");
      expect(DeveloperTaskViewSchema.safeParse(task).success).toBe(true);
    }
  });

  it("a picture the store no longer holds reads expired (no link), and is not served", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const { taskId } = await w.taskOf(owner, FAKE_COMPANY, { pack: packOf(PAIRS) as never, stored: [checkoutBefore, checkoutAfter, settingsBefore] });
    const { task } = await readTaskView(w, owner, taskId);
    const rows = task!["evidence"].browser as Array<{ strip: { after: Array<Record<string, unknown>> } }>;
    expect(rows[1]!.strip.after[0]).toMatchObject({ state: "expired" });
    expect(rows[1]!.strip.after[0]).not.toHaveProperty("href");
    expect((await w.read(owner, taskId, settingsAfter.sha256))?.statusCode).toBe(404);
    expect((await w.read(owner, taskId, checkoutAfter.sha256))?.statusCode).toBe(200);
  });

  it("only a reader of the code details sees it: a wiring that proves no project grant (a laptop) leaves it out, and the file is the missing task's answer", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const { taskId } = await w.taskOf(owner, FAKE_COMPANY, { pack: packOf(PAIRS) as never, stored: ALL });
    const { status, task } = await readTaskView(w, owner, taskId, w.laptop);
    expect(status).toBe(200);
    expect(task).not.toHaveProperty("evidence");
    expect((await w.readOnLaptop(owner, taskId, checkoutAfter.sha256))?.statusCode).toBe(404);
  });
});

describe("a picture is served only for the current pack and only to a reader of the task", () => {
  it("a digest the pack does not name, a picture of the pack's check that names another task's file, and the same picture under another task are all the missing task's answer", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const mine = await w.taskOf(owner, FAKE_COMPANY, { pack: packOf(PAIRS) as never, stored: ALL });
    const loose = fileOf("jpeg", Buffer.concat([JPEG, Buffer.from("never named")]));
    await w.putFile(mine, loose.sha256, loose.content);
    // The store holds it under this task, but the pack does not name it.
    expect((await w.read(owner, mine.taskId, loose.sha256))?.statusCode).toBe(404);
    // Another task of the same owner whose pack names nothing: the first task's pictures are not served under it.
    const empty = await w.taskOf(owner, FAKE_COMPANY, { pack: v1Pack() as EvidencePack });
    expect((await w.read(owner, empty.taskId, checkoutAfter.sha256))?.statusCode).toBe(404);
    // A pack kept for an older candidate names them, the task's current code does not: nothing is served.
    const older = await w.taskOf(owner, FAKE_COMPANY, { pack: packOf(PAIRS, D2) as never, packFor: D2, stored: ALL });
    expect((await w.read(owner, older.taskId, checkoutAfter.sha256))?.statusCode).toBe(404);
  });

  it("another company's member, a colleague who may not read the task, and a script token never get a picture; a named reader does, and each read is audited", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const stranger = w.person("person-ownerb-0000000001", OTHER);
    const colleague = w.person(COLLEAGUE_ID, FAKE_COMPANY);
    const { taskId } = await w.taskOf(owner, FAKE_COMPANY, { pack: packOf(PAIRS) as never, stored: ALL });
    for (const caller of [stranger, colleague]) {
      expect((await w.read(caller, taskId, checkoutAfter.sha256))?.statusCode, caller.principal.personId).toBe(404);
      expect((await readTaskView(w, caller, taskId)).task?.["evidence"]).toBeUndefined();
    }
    expect((await w.routes.route(get(`/v1/app/tasks/${taskId}/evidence/${checkoutAfter.sha256}`), { ...owner, scriptToken: { tokenId: "stk_aaaaaaaaaaaaaaaaaaaa" } }))?.statusCode).toBe(404);
    expect(w.fake.audit.filter((event) => event.action === EVIDENCE_READ_AUDIT)).toEqual([]);
    w.readers.add(COLLEAGUE_ID);
    expect((await w.read(colleague, taskId, checkoutAfter.sha256))?.statusCode).toBe(200);
    expect(w.fake.audit.filter((event) => event.action === EVIDENCE_READ_AUDIT).map((event) => event.actor.id)).toEqual([COLLEAGUE_ID]);
  });

  it("bytes that are not the pack's record (other bytes under the digest) are never served", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const { taskId, ...owned } = await w.taskOf(owner, FAKE_COMPANY, { pack: packOf(PAIRS) as never, stored: [checkoutBefore, settingsBefore, settingsAfter] });
    await w.putFile({ ...owned, taskId }, checkoutAfter.sha256, Buffer.from("<html><script>alert(1)</script></html>"));
    expect((await w.read(owner, taskId, checkoutAfter.sha256))?.statusCode).not.toBe(200);
  });
});

describe("the pairs as rows (the pure part)", () => {
  it("only shown pages, only for the exact candidate, only a pack that reads as Rovara's sandbox browser evidence", () => {
    const pack = packOf(PAIRS);
    const read = { status: "v2" as const, pack, unknown: [] } as never;
    const merged = packWithBrowserPairs(read, DIGEST)!;
    expect(merged.browserRows).toBe(2);
    expect(merged.pack.browser.map((row) => row.scenarioId)).toEqual(["/checkout", "/settings"]);
    expect(packWithBrowserPairs(read, D2)?.browserRows ?? 0).toBe(0);
    expect(packWithBrowserPairs(read, undefined)?.browserRows ?? 0).toBe(0);
    // A producer that is neither the sandbox nor a developer machine reads as no outcome: no row, never a guess.
    const odd = { status: "v2" as const, pack: { ...pack, producer: { edition: "code", isolation: "sealed" } }, unknown: [] } as never;
    expect(packWithBrowserPairs(odd, DIGEST)?.browserRows ?? 0).toBe(0);
  });
});
