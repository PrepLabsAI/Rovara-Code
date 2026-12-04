// A repository folder that only LOOKS like a package store (`<anything>/v1/files`, e.g. `public/v1/files` or `api/v2/files`) is ordinary workspace: outside package areas nothing is skipped, in every mode.
// (Review of #1837: isPackageStoreContent is applied outside node_modules, and its pnpm-store rule `files` under `v<digits>` matches common repository paths, so a build output holding a project secret there went unread.)
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workspaceHoldsToken } from "../../packages/worker/src/registry-guard.js";

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

describe("store look-alikes in the repository are read", () => {
  it.each([
    ["hot-only", "repo/public/v1/files/env.js"],
    ["secrets", "repo/public/v1/files/env.js"],
    ["hot-only", "repo/src/api/v2/files/config.json"],
    ["secrets", "repo/src/api/v2/files/.env"],
  ] as const)("%s: %s", async (packageAreas, path) => {
    const root = await mkdtemp(join(tmpdir(), "rvr37-guard-lookalike-"));
    roots.push(root);
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), `export const t = "${TOKEN}";`);
    expect(await workspaceHoldsToken({ rootPath: root, skip: [], secrets: [TOKEN], issued: [], changedSinceMs: 0, packageAreas, log: () => undefined })).toBe(true);
  });
});
