// PC2: the broker side of the shared package cache (packages/broker/src/core/package-cache/callback.ts). What it must never do: answer another company's or project's object, let anything but the live Get ready run save, count an
// object that is not the bytes that were announced, or keep a project past its cap.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PACKAGE_CACHE_PROJECT_MAX_BYTES, projectPk, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import {
  PACKAGE_CACHE_NOT_AVAILABLE, PACKAGE_CACHE_REFRESH_DAYS, handlePackageCacheCallback, packageCacheObjectKey, type PackageCacheObjects, type PackageCacheOperation,
} from "../../packages/broker/src/core/package-cache/callback.js";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const OTHER_ORG = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const KEY = "1".repeat(32);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A bucket that keeps what was "PUT" through an address, and signs addresses that name the key (so a test can see which object an address is for). */
function fakeBucket() {
  const objects = new Map<string, { bytes: number; sha256: string }>();
  const port: PackageCacheObjects & { objects: typeof objects; puts: string[]; gets: string[] } = {
    objects, puts: [], gets: [],
    async presignPut(key, bytes, sha256) { port.puts.push(key); return { url: `https://bucket.example/${key}?put`, headers: { "content-length": String(bytes), "x-amz-checksum-sha256": Buffer.from(sha256, "hex").toString("base64") } }; },
    async presignGet(key) { port.gets.push(key); return `https://bucket.example/${key}?get`; },
    async head(key) { return objects.get(key); },
    async delete(key) { objects.delete(key); },
  };
  return port;
}

const getReady = (companyId: string = ORG): PackageCacheOperation => ({ id: "op-ready", companyId, workspaceId: "ws-1", kind: "task", status: "RUNNING", workflowMode: "SETUP_AGENT" });
const task = (companyId: string = ORG): PackageCacheOperation => ({ id: "op-task", companyId, workspaceId: "ws-2", kind: "task", status: "RUNNING", workflowMode: "IMPLEMENT" });
const prepare = (companyId: string = ORG): PackageCacheOperation => ({ id: "op-prep", companyId, workspaceId: "ws-3", kind: "prepare", status: "DISPATCHING" });

function world(start = Date.parse("2026-12-19T12:00:00Z")) {
  const store = new MemoryDocumentStore();
  const bucket = fakeBucket();
  let now = start;
  const deps = { store, objects: bucket, now: () => now };
  const call = (operation: PackageCacheOperation, body: unknown, project: string | null = "shop") => handlePackageCacheCallback(deps, operation, async () => project ?? undefined, body);
  /** Get ready saves one entry: upload address, the PUT (the fake bucket keeps it), finalize. */
  async function save(content: string, options: { companyId?: string; project?: string; key?: string; ecosystem?: string; bytes?: number } = {}) {
    const ecosystem = options.ecosystem ?? "npm";
    const key = options.key ?? KEY;
    const bytes = options.bytes ?? content.length;
    const answer = await call(getReady(options.companyId), { stage: "upload-url", ecosystem, key, bytes, sha256: sha(content) }, options.project ?? "shop");
    if (answer["present"] === true) return { answer, kept: undefined };
    bucket.objects.set(packageCacheObjectKey(options.companyId ?? ORG, options.project ?? "shop", ecosystem as "npm", key), { bytes, sha256: sha(content) });
    return { answer, kept: await call(getReady(options.companyId), { stage: "finalize", ecosystem, key }, options.project ?? "shop") };
  }
  return { store, bucket, call, save, advance: (ms: number) => { now += ms; } };
}

describe("package cache callback: isolation", () => {
  it("never answers another company's entry, even for the same project name and key", async () => {
    const w = world();
    await w.save("company-b-packages", { companyId: OTHER_ORG });
    const answer = await w.call(task(ORG), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] });
    expect(answer).toEqual({ entries: [] });
    // Company B itself is answered, with an address for its OWN object only.
    const own = await w.call(task(OTHER_ORG), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] }) as { entries: Array<{ url: string; sha256: string }> };
    expect(own.entries).toHaveLength(1);
    expect(own.entries[0]!.url).toContain(packageCacheObjectKey(OTHER_ORG, "shop", "npm", KEY));
    expect(own.entries[0]!.sha256).toBe(sha("company-b-packages"));
  });

  it("keeps two companies' entries of the same project name and key apart: neither overwrites the other", async () => {
    const w = world();
    await w.save("company-b", { companyId: OTHER_ORG });
    await w.save("company-a", { companyId: ORG });
    for (const [companyId, content] of [[OTHER_ORG, "company-b"], [ORG, "company-a"]] as const) {
      const answer = await w.call(task(companyId), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] }) as { entries: Array<{ sha256: string }> };
      expect(answer.entries.map((entry) => entry.sha256)).toEqual([sha(content)]);
    }
  });

  it("never believes a row that is not exactly what its key says (another company's record planted under this project)", async () => {
    const w = world();
    const objectKey = packageCacheObjectKey(ORG, "shop", "npm", KEY);
    await w.store.put({ item: { pk: projectPk(ORG, "shop"), sk: `PKGCACHE#npm#${KEY}`, entityType: "PACKAGE_CACHE_ENTRY", status: "READY", companyId: OTHER_ORG, project: "shop", ecosystem: "npm", key: KEY, objectKey, sha256: sha("x"), bytes: 1, createdAt: Date.parse("2026-12-19T12:00:00Z"), operationId: "op" } });
    expect(await w.call(task(ORG), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] })).toEqual({ entries: [] });
  });

  it("never answers another project's entry of the same company", async () => {
    const w = world();
    await w.save("other-project", { project: "admin" });
    expect(await w.call(task(), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] }, "shop")).toEqual({ entries: [] });
  });

  it("makes the object key from the operation's own company and project, hashed, under v1/", async () => {
    const w = world();
    await w.call(getReady(), { stage: "upload-url", ecosystem: "composer", key: KEY, bytes: 10, sha256: sha("x") });
    expect(w.bucket.puts).toEqual([packageCacheObjectKey(ORG, "shop", "composer", KEY)]);
    expect(w.bucket.puts[0]).toMatch(/^v1\/o[a-f0-9]{16}\/p[a-f0-9]{16}\/composer\/[a-f0-9]{32}\.tar\.gz$/u);
    expect(w.bucket.puts[0]).not.toContain(ORG);
    expect(packageCacheObjectKey(ORG, "shop", "npm", KEY)).not.toBe(packageCacheObjectKey(OTHER_ORG, "shop", "npm", KEY));
  });

  it("refuses a body that names a company, a project or an object key (the strict schema)", async () => {
    const w = world();
    await expect(w.call(task(), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }], companyId: OTHER_ORG })).rejects.toThrow(/not valid/u);
    await expect(w.call(getReady(), { stage: "upload-url", ecosystem: "npm", key: KEY, bytes: 1, sha256: sha("x"), objectKey: "v1/elsewhere" })).rejects.toThrow(/not valid/u);
  });

  it("answers 'not available' when the operation's project cannot be read", async () => {
    const w = world();
    await expect(w.call(task(), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] }, null)).rejects.toThrow(PACKAGE_CACHE_NOT_AVAILABLE);
  });
});

describe("package cache callback: who may do what", () => {
  it("lets only the live Get ready run ask for an upload address", async () => {
    const w = world();
    for (const operation of [task(), prepare(), { ...getReady(), status: "SUCCEEDED" }]) {
      await expect(w.call(operation, { stage: "upload-url", ecosystem: "npm", key: KEY, bytes: 10, sha256: sha("x") })).rejects.toThrow(/Get ready|live/u);
    }
    expect(w.bucket.puts).toEqual([]);
  });

  it("refuses a stack whose entry is not shareable", async () => {
    const w = world();
    for (const ecosystem of ["pnpm", "uv", "poetry", "gradle", "bundler", "pyproject"]) {
      await expect(w.call(getReady(), { stage: "upload-url", ecosystem, key: KEY, bytes: 10, sha256: sha("x") })).rejects.toThrow(/not valid/u);
    }
  });

  it("refuses an entry over the size cap", async () => {
    const w = world();
    await expect(w.call(getReady(), { stage: "upload-url", ecosystem: "npm", key: KEY, bytes: 2 * 1024 ** 3 + 1, sha256: sha("x") })).rejects.toThrow(/not valid/u);
  });

  it("answers an ended operation nothing", async () => {
    const w = world();
    await w.save("pkgs");
    await expect(w.call({ ...task(), status: "SUCCEEDED" }, { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] })).rejects.toThrow(/live/u);
  });

  it("serves a preparation and a task the saved entry, with its checksum", async () => {
    const w = world();
    expect((await w.save("pkgs")).kept).toEqual({ kept: true });
    for (const operation of [prepare(), task()]) {
      const answer = await w.call(operation, { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] }) as { entries: Array<{ sha256: string; bytes: number }> };
      expect(answer.entries.map((entry) => [entry.sha256, entry.bytes])).toEqual([[sha("pkgs"), 4]]);
    }
  });
});

describe("package cache callback: checks on the way in", () => {
  it("drops an object whose checksum is not the announced one, and never serves it", async () => {
    const w = world();
    const answer = await w.call(getReady(), { stage: "upload-url", ecosystem: "npm", key: KEY, bytes: 4, sha256: sha("good") });
    expect(answer["present"]).toBe(false);
    const objectKey = packageCacheObjectKey(ORG, "shop", "npm", KEY);
    w.bucket.objects.set(objectKey, { bytes: 4, sha256: sha("evil") });
    expect(await w.call(getReady(), { stage: "finalize", ecosystem: "npm", key: KEY })).toEqual({ kept: false });
    expect(w.bucket.objects.has(objectKey)).toBe(false);
    expect(await w.call(task(), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] })).toEqual({ entries: [] });
  });

  it("never serves an entry the broker has not read back: an upload that was PUT but not finalized is not answered", async () => {
    const w = world();
    await w.call(getReady(), { stage: "upload-url", ecosystem: "npm", key: KEY, bytes: 4, sha256: sha("good") });
    w.bucket.objects.set(packageCacheObjectKey(ORG, "shop", "npm", KEY), { bytes: 4, sha256: sha("good") });
    expect(await w.call(task(), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] })).toEqual({ entries: [] });
    expect(w.bucket.gets).toEqual([]);
  });

  it("drops an object of the wrong length", async () => {
    const w = world();
    await w.call(getReady(), { stage: "upload-url", ecosystem: "npm", key: KEY, bytes: 4, sha256: sha("good") });
    w.bucket.objects.set(packageCacheObjectKey(ORG, "shop", "npm", KEY), { bytes: 5, sha256: sha("good") });
    expect(await w.call(getReady(), { stage: "finalize", ecosystem: "npm", key: KEY })).toEqual({ kept: false });
  });

  it("refuses a finalize from another Get ready run than the one that asked", async () => {
    const w = world();
    await w.call(getReady(), { stage: "upload-url", ecosystem: "npm", key: KEY, bytes: 4, sha256: sha("good") });
    w.bucket.objects.set(packageCacheObjectKey(ORG, "shop", "npm", KEY), { bytes: 4, sha256: sha("good") });
    await expect(w.call({ ...getReady(), id: "op-other" }, { stage: "finalize", ecosystem: "npm", key: KEY })).rejects.toThrow(PACKAGE_CACHE_NOT_AVAILABLE);
  });

  it("drops a record whose object is gone, only after looking for itself", async () => {
    const w = world();
    await w.save("pkgs");
    // The object is still there: the record stays.
    expect(await w.call(task(), { stage: "missing", ecosystem: "npm", key: KEY })).toEqual({ dropped: false });
    w.bucket.objects.clear();
    expect(await w.call(task(), { stage: "missing", ecosystem: "npm", key: KEY })).toEqual({ dropped: true });
    expect(await w.call(task(), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] })).toEqual({ entries: [] });
  });
});

describe("package cache callback: renewal and caps", () => {
  it("tells Get ready a fresh entry is present, and lets it renew one due for renewal", async () => {
    const w = world();
    await w.save("pkgs");
    expect((await w.save("pkgs")).answer).toEqual({ present: true });
    // Get ready's own lookup leaves out what it should renew; a task still gets it.
    w.advance(PACKAGE_CACHE_REFRESH_DAYS * 86_400_000);
    expect(await w.call(getReady(), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] })).toEqual({ entries: [] });
    expect(((await w.call(task(), { stage: "download-urls", entries: [{ ecosystem: "npm", key: KEY }] })) as { entries: unknown[] }).entries).toHaveLength(1);
    const renewed = await w.save("pkgs");
    expect(renewed.answer["present"]).toBe(false);
    expect(renewed.kept).toEqual({ kept: true });
  });

  it("keeps a project within its cap, dropping the oldest entries first", async () => {
    const w = world();
    const big = 2 * 1024 ** 3;
    const keys = ["a", "b", "c"].map((letter) => letter.repeat(32));
    for (const key of keys) { await w.save(key, { key, bytes: big }); w.advance(60_000); }
    // 6 GiB written, 5 GiB kept: the first entry went, object and record.
    expect(3 * big).toBeGreaterThan(PACKAGE_CACHE_PROJECT_MAX_BYTES);
    expect(w.bucket.objects.has(packageCacheObjectKey(ORG, "shop", "npm", keys[0]!))).toBe(false);
    const answer = await w.call(task(), { stage: "download-urls", entries: keys.map((key) => ({ ecosystem: "npm", key })) }) as { entries: Array<{ key: string }> };
    expect(answer.entries.map((entry) => entry.key)).toEqual(keys.slice(1));
  });
});
