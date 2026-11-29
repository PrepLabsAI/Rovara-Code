// Wiki W0: the wiki builder's file tools never show a secret-shaped file. A `.env` is not read, listed, found or searched; the other files are, as before; a refused path says what a missing one says. Real Pi tools over a real folder:
// what the model would see is what is asserted.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isSecretPath, secretSafeFileTools } from "../../packages/worker/src/wiki-secret-tools.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function checkout() {
  const root = await mkdtemp(join(tmpdir(), "wiki-secret-"));
  roots.push(root);
  const repo = join(root, "repo/api");
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(join(repo, "config/secrets"), { recursive: true });
  await writeFile(join(repo, ".env"), "API_TOKEN=CANARY-ENV-VALUE\n");
  await writeFile(join(repo, "id_rsa"), "CANARY-KEY-MATERIAL\n");
  await writeFile(join(repo, "config/secrets/db.txt"), "CANARY-SECRETS-FOLDER\n");
  await writeFile(join(repo, "src/app.ts"), "export const started = true; // API_TOKEN is read from the environment\n");
  const tools = secretSafeFileTools([createReadToolDefinition(root), createGrepToolDefinition(root), createFindToolDefinition(root), createLsToolDefinition(root)] as unknown as ToolDefinition[], root);
  const use = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const tool = tools.find((candidate) => candidate.name === name)!;
    const result = await tool.execute("call", args, undefined, undefined, { cwd: root } as never);
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  };
  return { root, use };
}

describe("the wiki builder's file tools and secret-shaped files", () => {
  it("refuses to read a secret-shaped file, in the words of a file that is not there", async () => {
    const { use } = await checkout();
    for (const path of ["repo/api/.env", "repo/api/id_rsa", "repo/api/config/secrets/db.txt", "repo/api/config/secrets"]) {
      const refused = await use("read", { path }).catch((error: unknown) => (error as Error).message);
      expect(refused, path).toMatch(/not found/iu);
      expect(refused, path).not.toMatch(/CANARY/u);
    }
    await expect(use("read", { path: "repo/api/does-not-exist.txt" })).rejects.toThrow(/ENOENT|not found/iu);
    expect(await use("read", { path: "repo/api/src/app.ts" })).toContain("started");
  });

  it("lists, finds and searches the other files only, and a search aimed at the secret itself finds nothing", async () => {
    const { use } = await checkout();
    const listing = await use("ls", { path: "repo/api" });
    expect(listing).toContain("src/");
    expect(listing).not.toMatch(/\.env|id_rsa|secrets/u);
    const found = await use("find", { pattern: "**/*", path: "repo/api" });
    expect(found).toContain("src/app.ts");
    expect(found).not.toMatch(/\.env|id_rsa|secrets|db\.txt/u);
    const searched = await use("grep", { pattern: "API_TOKEN|CANARY", path: "repo/api" });
    expect(searched).toContain("src/app.ts");
    expect(searched).not.toMatch(/CANARY|\.env/u);
    expect(await use("grep", { pattern: "CANARY", path: "repo/api" })).toBe("No matches found");
    await expect(use("grep", { pattern: "CANARY", path: "repo/api/.env" })).rejects.toThrow(/not found/iu);
    await expect(use("ls", { path: "repo/api/config/secrets" })).rejects.toThrow(/not found/iu);
  });

  it("judges a repository from its own root: a repository called secrets-service is not refused whole, its .env still is", () => {
    expect(isSecretPath("repo/secrets-service/src/app.ts", "/w")).toBe(false);
    expect(isSecretPath("/w/repo/secrets-service/.env", "/w")).toBe(true);
    expect(isSecretPath("repo/api/src/.env.production", "/w")).toBe(true);
    expect(isSecretPath("repo/api/src/environment.ts", "/w")).toBe(false);
  });
});
