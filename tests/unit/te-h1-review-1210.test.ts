// TE-H1 on the hosted task read: the current pack's before and after pictures reach the task read as `evidence.browser` rows (the web app's Evidence tab), and the evidence file route serves a picture only while the CURRENT pack
// names it, only to a reader of the task. Judged through the real core host routes over the fake world, as the evidence file route's own test does.
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { addBrowserEvidenceToPack, evidencePackV1ToV2, orgProjectCatalogKey, projectRevisionKey, type BrowserEvidenceOutcome, type EvidencePack, type EvidencePackV2, type JsonValue, type ProjectDefinition } from "@agentx/contracts";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { evidencePackKey } from "../../packages/broker/src/core/proof/evidence-keep.js";
import { evidenceArtifactKey } from "../../packages/broker/src/core/proof/evidence-artifacts.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { createCoreHostApp, type CoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type CoreDevWiring, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { FAKE_COMPANY, createFakeWorld } from "../support/core-host-fakes.js";
import { DIGEST, v1Pack } from "../support/evidence-v2-fixtures.js";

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
const get = (path: string) => ({ method: "GET", path, headers: {} });
const shaOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fileOf = (kind: "jpeg" | "log_txt" | "api_sample_json", bytes: Buffer) => ({ kind, sha256: shaOf(bytes), bytes: bytes.byteLength, retentionClass: "evidence-std" as const, content: bytes });
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a screenshot of the checkout page")]);
const JPEG_AFTER = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.from("the same page after the change")]);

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
  return { fake, app, routes, laptop, readers, person, taskOf, read, readOnLaptop, blobs, putFile };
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
/** The keeper stores a v2 pack under the key the v1 reader also reads: the helper of the world takes it as the pack it is told. */
const asStored = (pack: EvidencePackV2): EvidencePack => pack as unknown as EvidencePack;
const checkoutBefore = fileOf("jpeg", JPEG);
const checkoutAfter = fileOf("jpeg", JPEG_AFTER);
const settingsBefore = fileOf("jpeg", Buffer.concat([JPEG, Buffer.from("settings")]));
const settingsAfter = fileOf("jpeg", Buffer.concat([JPEG_AFTER, Buffer.from("settings")]));
const PAIRS = [{ route: "/checkout", before: checkoutBefore, after: checkoutAfter }, { route: "/settings", before: settingsBefore, after: settingsAfter }];
const ALL = [checkoutBefore, checkoutAfter, settingsBefore, settingsAfter];
const readTaskView = async (w: Awaited<ReturnType<typeof world>>, caller: DeployedCaller, taskId: string, routes = w.routes) => {
  const answer = await routes.route(get(`/v1/dev/tasks/${taskId}`), caller);
  return { status: answer?.statusCode, task: answer ? (JSON.parse(answer.body) as { task?: Record<string, unknown> }).task : undefined };
};

// ---- pre-review additions (Sonnet pre-review of PR 2046)
describe("the task read never pays for, or fails on, the pictures", () => {
  it("a pack that cannot be read (the store throws) leaves the task read at 200 with no evidence member", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const { taskId, ...owned } = await w.taskOf(owner, FAKE_COMPANY, { pack: asStored(packOf(PAIRS)), stored: ALL });
    const packKey = evidencePackKey({ ...owned, taskId }, DIGEST);
    const original = w.blobs.get.bind(w.blobs);
    const spy = vi.spyOn(w.blobs, "get").mockImplementation(async (key: string, ...rest: unknown[]) => {
      if (key === packKey) throw new Error("store down");
      return (original as (...args: unknown[]) => Promise<unknown>)(key, ...rest) as never;
    });
    try {
      const { status, task } = await readTaskView(w, owner, taskId);
      expect(status).toBe(200);
      expect(task).not.toHaveProperty("evidence");
      expect(task!["taskId"] ?? task!["id"]).toBeDefined();
    } finally { spy.mockRestore(); }
  });

  it("a task that has no checked candidate reads no pack at all (no extra store call for the pictures)", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const runtime = await w.app.runtimeFor(FAKE_COMPANY);
    const { task } = await runtime.flow.start({ principal: owner.principal, client: "test", origin: "app" }, { requestId: randomUUID(), project: "payments", instructions: "Add a /health endpoint", workflow: true });
    const original = w.blobs.get.bind(w.blobs);
    const packReads: string[] = [];
    const spy = vi.spyOn(w.blobs, "get").mockImplementation(async (key: string, ...rest: unknown[]) => { if (key.includes("evidence")) packReads.push(key); return (original as (...args: unknown[]) => Promise<unknown>)(key, ...rest) as never; });
    try {
      const { status, task: view } = await readTaskView(w, owner, task.taskId);
      expect(status).toBe(200);
      expect(view).not.toHaveProperty("evidence");
      expect(packReads).toEqual([]);
    } finally { spy.mockRestore(); }
  });

  it("a task with a checked candidate and a plain pack (no pictures) reads the pack at most once for the pictures", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const { taskId } = await w.taskOf(owner, FAKE_COMPANY, { pack: v1Pack() });
    const original = w.blobs.get.bind(w.blobs);
    const packReads: string[] = [];
    const spy = vi.spyOn(w.blobs, "get").mockImplementation(async (key: string, ...rest: unknown[]) => { if (key.includes("evidence")) packReads.push(key); return (original as (...args: unknown[]) => Promise<unknown>)(key, ...rest) as never; });
    try {
      await readTaskView(w, owner, taskId);
      expect(packReads.length).toBeLessThanOrEqual(1);
    } finally { spy.mockRestore(); }
  });

  it("a reader who may read the task but has no live project grant sees no evidence on the task read (the code-derived pictures follow the file route's rule)", async () => {
    const w = await world();
    const owner = w.person(OWNER_ID, FAKE_COMPANY);
    const colleague = w.person(COLLEAGUE_ID, FAKE_COMPANY);
    w.readers.add(COLLEAGUE_ID);
    const { taskId } = await w.taskOf(owner, FAKE_COMPANY, { pack: asStored(packOf(PAIRS)), stored: ALL });
    const noGrant = createCoreDevRoutes({ app: w.app, companyOf: async (caller: DeployedCaller) => ({ companyId: caller.principal.companyId, role: "member" }), wiring: () => ({ origin: () => "https://api.example", canReadProject: async (personId: string) => personId !== COLLEAGUE_ID }) });
    const asColleague = await readTaskView(w, colleague, taskId, noGrant);
    // Without the live grant the task read itself is the missing task's answer; whatever else is admitted, the pictures never ride along.
    expect([200, 404]).toContain(asColleague.status);
    expect(asColleague.task ?? {}).not.toHaveProperty("evidence");
    expect((await noGrant.route(get(`/v1/app/tasks/${taskId}/evidence/${checkoutAfter.sha256}`), colleague))?.statusCode).toBe(404);
  });
});
