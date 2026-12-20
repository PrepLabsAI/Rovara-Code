// PC2 review F1: a project's removal takes its shared package cache with it (packages/broker/src/core/package-cache/erase.ts, called by Cloud's project erase walk), and the bucket side removes one project's folder only
// (packages/broker/src/aws/package-cache-objects.ts `deletePrefix`).
import { createHash } from "node:crypto";
import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { projectPk, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { handlePackageCacheCallback, packageCacheObjectKey, packageCacheProjectPrefix, type PackageCacheObjects, type PackageCacheOperation } from "../../packages/broker/src/core/package-cache/callback.js";
import { deleteProjectPackageCache, type PackageCachePurge } from "../../packages/broker/src/core/package-cache/erase.js";
import { packageCacheObjectsFrom } from "../../packages/broker/src/aws/package-cache-objects.js";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const OTHER_ORG = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const KEY = "1".repeat(32);
const KEY2 = "2".repeat(32);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function world() {
  const store = new MemoryDocumentStore();
  const objects = new Map<string, { bytes: number; sha256: string }>();
  let failPurge = false;
  const bucket: PackageCacheObjects & PackageCachePurge = {
    async presignPut(key) { return { url: `https://bucket.example/${key}?put`, headers: {} }; },
    async presignGet(key) { return `https://bucket.example/${key}?get`; },
    async head(key) { return objects.get(key); },
    async delete(key) { objects.delete(key); },
    async deletePrefix(prefix) {
      if (failPurge) throw new Error("the package cache could not remove the project's objects");
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix));
      for (const key of keys) objects.delete(key);
      return keys.length;
    },
  };
  const deps = { store, objects: bucket, now: () => Date.parse("2026-12-19T12:00:00Z") };
  const getReady = (companyId: string): PackageCacheOperation => ({ id: "op-ready", companyId, workspaceId: "ws-1", kind: "task", status: "RUNNING", workflowMode: "SETUP_AGENT" });
  const task = (companyId: string): PackageCacheOperation => ({ id: "op-task", companyId, workspaceId: "ws-2", kind: "task", status: "RUNNING", workflowMode: "IMPLEMENT" });
  const call = (operation: PackageCacheOperation, project: string, body: unknown) => handlePackageCacheCallback(deps, operation, async () => project, body);
  async function save(companyId: string, project: string, key: string, finalize = true) {
    await call(getReady(companyId), project, { stage: "upload-url", ecosystem: "npm", key, bytes: 4, sha256: sha("pkgs") });
    objects.set(packageCacheObjectKey(companyId, project, "npm", key), { bytes: 4, sha256: sha("pkgs") });
    if (finalize) expect(await call(getReady(companyId), project, { stage: "finalize", ecosystem: "npm", key })).toEqual({ kept: true });
  }
  const served = async (companyId: string, project: string, key = KEY) =>
    ((await call(task(companyId), project, { stage: "download-urls", entries: [{ ecosystem: "npm", key }] })) as { entries: unknown[] }).entries.length;
  return { store, objects, bucket, save, served, setFailPurge: (value: boolean) => { failPurge = value; } };
}

describe("deleteProjectPackageCache", () => {
  it("removes one project's objects (an unfinalized upload included) and records, and nothing of another project or company", async () => {
    const w = world();
    await w.save(ORG, "shop", KEY);
    await w.save(ORG, "shop", KEY2, false);
    await w.save(ORG, "blog", KEY);
    await w.save(OTHER_ORG, "shop", KEY);
    await w.store.put({ item: { pk: projectPk(ORG, "shop"), sk: "PKGCACHE#npm#garbage", entityType: "SOMETHING_ELSE" } });
    await w.store.put({ item: { pk: projectPk(ORG, "shop"), sk: "SECRET#keep", entityType: "PROJECT_SECRET" } });

    expect(await deleteProjectPackageCache({ store: w.store, companyId: ORG, objects: w.bucket }, "shop")).toEqual({ rows: 3, objects: 2 });

    expect(await w.served(ORG, "shop")).toBe(0);
    expect([...w.objects.keys()].some((key) => key.startsWith(packageCacheProjectPrefix(ORG, "shop")))).toBe(false);
    expect((await w.store.query({ pk: projectPk(ORG, "shop"), sk: { op: "beginsWith", prefix: "PKGCACHE#" } })).items).toEqual([]);
    // Another row of the project's partition is not the cache's to remove.
    expect((await w.store.query({ pk: projectPk(ORG, "shop"), sk: { op: "beginsWith", prefix: "SECRET#" } })).items).toHaveLength(1);
    expect(await w.served(ORG, "blog")).toBe(1);
    expect(await w.served(OTHER_ORG, "shop")).toBe(1);
    // Safe to repeat.
    expect(await deleteProjectPackageCache({ store: w.store, companyId: ORG, objects: w.bucket }, "shop")).toEqual({ rows: 0, objects: 0 });
  });

  it("a project made again under the same name starts with no saved entries", async () => {
    const w = world();
    await w.save(ORG, "shop", KEY);
    await deleteProjectPackageCache({ store: w.store, companyId: ORG, objects: w.bucket }, "shop");
    // The old object is put back by hand (as if the erase had raced a write): with no record, the new project is still never served it.
    w.objects.set(packageCacheObjectKey(ORG, "shop", "npm", KEY), { bytes: 4, sha256: sha("pkgs") });
    expect(await w.served(ORG, "shop")).toBe(0);
  });

  it("keeps the records when the objects could not be removed, so the erase walk calls again", async () => {
    const w = world();
    await w.save(ORG, "shop", KEY);
    w.setFailPurge(true);
    await expect(deleteProjectPackageCache({ store: w.store, companyId: ORG, objects: w.bucket }, "shop")).rejects.toThrow(/could not remove/u);
    expect((await w.store.query({ pk: projectPk(ORG, "shop"), sk: { op: "beginsWith", prefix: "PKGCACHE#" } })).items).toHaveLength(1);
    w.setFailPurge(false);
    expect(await deleteProjectPackageCache({ store: w.store, companyId: ORG, objects: w.bucket }, "shop")).toEqual({ rows: 1, objects: 1 });
  });

  it("on an install without the bucket removes the rows only; refuses an empty project name", async () => {
    const w = world();
    await w.save(ORG, "shop", KEY);
    expect(await deleteProjectPackageCache({ store: w.store, companyId: ORG, objects: undefined }, "shop")).toEqual({ rows: 1, objects: 0 });
    await expect(deleteProjectPackageCache({ store: w.store, companyId: ORG, objects: w.bucket }, "")).rejects.toThrow(/by its name/u);
  });
});

describe("the bucket's deletePrefix", () => {
  const prefix = packageCacheProjectPrefix(ORG, "shop");
  function client(pages: string[][], options: { errors?: boolean; throws?: boolean } = {}) {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    let page = 0;
    return {
      sent,
      send: async (command: unknown) => {
        const input = (command as { input: Record<string, unknown> }).input;
        sent.push({ name: command instanceof ListObjectsV2Command ? "list" : command instanceof DeleteObjectsCommand ? "delete" : "other", input });
        if (options.throws === true) throw Object.assign(new Error(`AccessDenied on ${String(input["Bucket"])}`), { $metadata: { httpStatusCode: 403 } });
        if (command instanceof ListObjectsV2Command) {
          const keys = pages[page] ?? [];
          page += 1;
          return { Contents: keys.map((Key) => ({ Key })), IsTruncated: page < pages.length, NextContinuationToken: `t${String(page)}` };
        }
        return options.errors === true ? { Errors: [{ Key: "x" }] } : {};
      },
    };
  }

  it("lists every page under the project's folder and deletes what it lists", async () => {
    const fake = client([[`${prefix}npm/${KEY}.tar.gz`, `${prefix}pip/${KEY}.tar.gz`], [`${prefix}npm/${KEY2}.tar.gz`]]);
    const objects = packageCacheObjectsFrom({ PACKAGE_CACHE_BUCKET_NAME: "cache-bucket" }, fake)!;
    expect(await objects.deletePrefix(prefix)).toBe(3);
    expect(fake.sent.map((entry) => entry.name)).toEqual(["list", "delete", "list", "delete"]);
    expect(fake.sent[0]!.input).toMatchObject({ Bucket: "cache-bucket", Prefix: prefix });
    expect(fake.sent[2]!.input).toMatchObject({ ContinuationToken: "t1" });
  });

  it("removes one project's folder only, and never says S3's words", async () => {
    const objects = packageCacheObjectsFrom({ PACKAGE_CACHE_BUCKET_NAME: "cache-bucket" }, client([]))!;
    for (const wrong of ["v1/", "", `v1/o${"0".repeat(16)}/`, prefix.slice(0, -1), `x${prefix}`]) await expect(objects.deletePrefix(wrong)).rejects.toThrow(/one project's folder/u);
    const failing = packageCacheObjectsFrom({ PACKAGE_CACHE_BUCKET_NAME: "cache-bucket" }, client([], { throws: true }))!;
    await expect(failing.deletePrefix(prefix)).rejects.toThrow(/^the package cache could not remove the project's objects$/u);
    const partial = packageCacheObjectsFrom({ PACKAGE_CACHE_BUCKET_NAME: "cache-bucket" }, client([[`${prefix}npm/${KEY}.tar.gz`]], { errors: true }))!;
    await expect(partial.deletePrefix(prefix)).rejects.toThrow(/could not remove/u);
  });
});
