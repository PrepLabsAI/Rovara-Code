// SAVE: earlier revisions and putting one back. History only goes forward: a restore writes a NEW revision with the earlier one's lines and sources, the next save still counts from the current number, and nothing
// is restored that is the revision in use, is missing, or was made for another address.
import { describe, expect, it } from "vitest";
import { projectMetaKey, type AuditEvent, type AuditSink } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { listRevisions, restoreEnvironment } from "../../packages/broker/src/core/environment/restore.js";
import { environmentRevisionKey, readEnvironment, type EnvironmentRepository } from "../../packages/broker/src/core/environment/store.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const ORG = TEST_COMPANY;
const PROJECT = "shop";
const API: EnvironmentRepository = { name: "api", url: "https://github.com/acme/api.git", path: "repo/api" };

async function world() {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...projectMetaKey(ORG, PROJECT), entityType: "PROJECT_META", companyId: ORG, project: PROJECT, incarnationRevision: 1, status: "active" } });
  const staged: AuditEvent[] = [];
  const audit: AuditSink = { stage: (event) => { staged.push(event); return []; }, record: async () => undefined };
  let clock = Date.UTC(2026, 10, 30, 12, 0, 0);
  const deps = { store, now: () => (clock += 60_000), audit };
  const save = (expectedRevision: number, install: string[], checks: Array<Record<string, unknown>> = []) => saveEnvironment(deps, { orgId: ORG, project: PROJECT, repository: API, by: "p1", body: { expectedRevision, install: install.map((text) => ({ text })), checks } });
  const restore = (revision: number, expectedRevision: number, repository = API) => restoreEnvironment(deps, { orgId: ORG, project: PROJECT, repository, by: "p2", body: { revision, expectedRevision } });
  return { store, staged, save, restore };
}

describe("a repository's earlier revisions", () => {
  it("lists them newest first with who and how each was saved, and which one is in use", async () => {
    const w = await world();
    await w.save(0, ["npm ci"]);
    await w.save(1, ["npm ci", "npm run build"]);
    const list = await listRevisions(w.store, ORG, PROJECT, "api");
    expect(list.current).toBe(2);
    expect(list.revisions.map((entry) => [entry.revision, entry.parent, entry.via, entry.installLines])).toEqual([[2, 1, "person", 2], [1, 0, "person", 1]]);
    expect(JSON.stringify(list)).not.toContain("npm");
  });
  it("is empty for a repository nobody saved, and never lists another repository's revisions", async () => {
    const w = await world();
    await w.save(0, ["npm ci"]);
    expect(await listRevisions(w.store, ORG, PROJECT, "web")).toMatchObject({ current: 0, revisions: [] });
  });
});

describe("putting an earlier revision back", () => {
  it("writes a new revision with the earlier lines, remembers where it came from, and the next save counts on from it", async () => {
    const w = await world();
    await w.save(0, ["npm ci"], [{ id: "unit", label: "Unit", text: "npm test", kind: "test" }]);
    await w.save(1, ["pnpm i"]);
    const restored = await w.restore(1, 2);
    expect(restored.revision).toBe(3);
    const read = await readEnvironment(w.store, ORG, PROJECT, API);
    expect(read.revision).toMatchObject({ revision: 3, parent: 2, restoredFrom: 1, via: "person", savedBy: { kind: "person", id: "p2" } });
    expect(read.revision?.install.map((line) => line.text)).toEqual(["npm ci"]);
    expect(read.revision?.checks.map((check) => check.text)).toEqual(["npm test"]);
    expect(w.staged.at(-1)?.details).toMatchObject({ repo: "api", revision: 3, restoredFrom: 1 });
    expect((await w.save(3, ["npm ci", "make"])).revision).toBe(4);
    expect((await listRevisions(w.store, ORG, PROJECT, "api")).revisions.map((entry) => entry.revision)).toEqual([4, 3, 2, 1]);
  });
  it("does not carry `proved` or a baseline from the old revision: a restored revision has to be proved again and its checks measured again", async () => {
    const w = await world();
    await w.save(0, ["npm ci"], [{ id: "unit", label: "Unit", text: "npm test", kind: "test", timeoutSeconds: 900 }]);
    const stored = await w.store.get(environmentRevisionKey(ORG, PROJECT, "api", 1));
    await w.store.put({ item: { ...stored!, proved: true, checks: [{ ...(stored!["checks"] as object[])[0], baseline: { status: "passing", at: "2026-10-01T00:00:00.000Z" } }] } });
    await w.save(1, ["pnpm i"]);
    await w.restore(1, 2);
    const read = (await readEnvironment(w.store, ORG, PROJECT, API)).revision!;
    expect(read.restoredFrom).toBe(1);
    expect(read.proved).toBeUndefined();
    expect(read.checks[0]?.baseline).toBeUndefined();
    // What a person set stays: the check's own time limit.
    expect(read.checks[0]?.timeoutSeconds).toBe(900);
  });
  it("refuses the revision in use, a missing one, a stale view and a revision made for another address", async () => {
    const w = await world();
    await w.save(0, ["npm ci"]);
    await w.save(1, ["pnpm i"]);
    await expect(w.restore(2, 2)).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(w.restore(9, 2)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(w.restore(2, 1)).rejects.toMatchObject({ code: "CHANGE_STALE" });
    await expect(w.restore(1, 2, { ...API, url: "https://github.com/acme/other.git" })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });
});
