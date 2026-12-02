// Wiki W0: the wiki builder's file tools never show a secret-shaped file. A `.env` is not read, listed, found or searched; the other files are, as before; a refused path says what a missing one says. Real Pi tools over a real folder:
// what the model would see is what is asserted.
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isSecretPath, secretSafeFileTools } from "../../packages/worker/src/wiki-secret-tools.js";

// Pi's `find` runs `fd`, and when none is installed it downloads one from GitHub at test time (a slow or refused download failed this file in CI). The test is about what the
// secret filter does with the listing, so a stand-in `fd` that lists every entry under its last argument (what `fd --glob "**/*" <dir>` prints) goes first on the PATH,
// and PI_OFFLINE makes any other lookup fail at once instead of reaching for the network.
const savedEnv = { PATH: process.env.PATH, PI_OFFLINE: process.env.PI_OFFLINE };
let standInDir = "";
beforeAll(async () => {
  standInDir = await mkdtemp(join(tmpdir(), "wiki-fd-"));
  await writeFile(join(standInDir, "fd"), '#!/bin/sh\ncase "$1" in --version) echo "fd stand-in"; exit 0 ;; esac\nfor last; do :; done\nexec find "$last" -mindepth 1\n');
  await chmod(join(standInDir, "fd"), 0o755);
  process.env.PATH = `${standInDir}:${process.env.PATH ?? ""}`;
  process.env.PI_OFFLINE = "1";
});
afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(standInDir, { recursive: true, force: true });
});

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
  await writeFile(join(repo, "src/notes.txt"), "plain notes\n");
  // Links: to the .env, to a secrets folder, out of the workspace, and a harmless one.
  const outside = await mkdtemp(join(tmpdir(), "wiki-outside-"));
  roots.push(outside);
  await writeFile(join(outside, "host.txt"), "CANARY-OUTSIDE\n");
  await symlink("../.env", join(repo, "src/config.txt"));
  await symlink("../config/secrets", join(repo, "src/vault"));
  await symlink(outside, join(repo, "src/escape"));
  await symlink("notes.txt", join(repo, "src/alias.txt"));
  await writeFile(join(repo, "src/harmless.cfg"), "-----BEGIN RSA " + "PRIVATE KEY-----\nKEYMATERIAL-9\n-----END RSA " + "PRIVATE KEY-----\n");
  const tools = secretSafeFileTools([createReadToolDefinition(root), createGrepToolDefinition(root), createFindToolDefinition(root), createLsToolDefinition(root)] as unknown as ToolDefinition[], root);
  const use = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const tool = tools.find((candidate) => candidate.name === name)!;
    const result = await tool.execute("call", args, undefined, undefined, { cwd: root } as never);
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  };
  return { root, use, outside, repo };
}

describe("the wiki builder's file tools and secret-shaped files", () => {
  const refused = async (run: Promise<string>): Promise<string> => run.then((text) => `READ: ${text}`, (error: unknown) => (error as Error).message);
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


  it("a link to a .env is the .env: read and an explicit search say the file is not there, a link to a secrets folder too; a harmless link still reads", async () => {
    const { use } = await checkout();
    for (const [tool, args] of [["read", { path: "repo/api/src/config.txt" }], ["grep", { pattern: "CANARY", path: "repo/api/src/config.txt" }], ["read", { path: "repo/api/src/vault/db.txt" }], ["ls", { path: "repo/api/src/vault" }]] as const) {
      const answer = await refused(use(tool, args));
      expect(answer, `${tool} ${JSON.stringify(args)}`).toMatch(/not found/iu);
      expect(answer).not.toContain("CANARY");
    }
    expect(await use("read", { path: "repo/api/src/alias.txt" })).toContain("plain notes");
  });

  it("nothing outside the workspace, and no ~: a link out, an absolute path, a .. path and the home folder are all not found", async () => {
    const { use, outside } = await checkout();
    for (const [tool, path] of [["read", "repo/api/src/escape/host.txt"], ["ls", "repo/api/src/escape"], ["read", join(outside, "host.txt")], ["read", "../../../etc/hosts"], ["read", "/etc/hosts"], ["ls", "~"], ["ls", "~/.config"], ["read", "~/.bashrc"]] as const) {
      expect(await refused(use(tool, { path })), `${tool} ${path}`).toMatch(/not found/iu);
    }
  });

  it("a file that is a private key is refused whatever it is called", async () => {
    const { use } = await checkout();
    const answer = await refused(use("read", { path: "repo/api/src/harmless.cfg" }));
    expect(answer).toMatch(/not found/iu);
    expect(answer).not.toContain("KEYMATERIAL");
  });

  it("a folder search shows no line of a private-key file with a harmless name, and a search aimed at that file finds nothing", async () => {
    const { use, repo } = await checkout();
    await mkdir(join(repo, "deploy"), { recursive: true });
    await writeFile(join(repo, "deploy/prod.txt"), "-----BEGIN " + "PRIVATE KEY-----\nMIIEpAKEYBODY-77\n-----END " + "PRIVATE KEY-----\n");
    await writeFile(join(repo, "deploy/readme.txt"), "MIIEpA is the start of a key; see the vault\n");
    const searched = await use("grep", { pattern: "MIIEpA", path: "repo/api" });
    expect(searched).not.toContain("KEYBODY");
    expect(searched).not.toContain("prod.txt");
    expect(searched).toContain("readme.txt");
    expect(await use("grep", { pattern: "MIIEpA", path: "repo/api", context: 1 })).not.toContain("KEYBODY");
    expect(await refused(use("grep", { pattern: "MIIEpA", path: "repo/api/deploy/prod.txt" }))).toMatch(/not found/iu);
  });

  it("a crafted folder name cannot hide a secret line from the search filter, and a folder called [slug] is not a notice", async () => {
    const { use, repo } = await checkout();
    await mkdir(join(repo, "ok:1: z"), { recursive: true });
    await writeFile(join(repo, "ok:1: z/.env"), "TOKEN=CANARY-COLON\n");
    await mkdir(join(repo, "[slug]/secrets"), { recursive: true });
    await writeFile(join(repo, "[slug]/secrets/key.txt"), "CANARY-SLUG\n");
    await writeFile(join(repo, "[slug]/page.ts"), "export const page = 1; // API_TOKEN\n");
    const searched = await use("grep", { pattern: "CANARY|API_TOKEN", path: "repo/api" });
    expect(searched).not.toMatch(/CANARY|\.env/u);
    expect(searched).toContain("page.ts");
    const found = await use("find", { pattern: "**/*", path: "repo/api" });
    expect(found).not.toMatch(/CANARY|\.env|key\.txt|secrets/u);
    expect(found).toContain("[slug]/page.ts");
    expect(await use("ls", { path: "repo/api/[slug]" })).not.toContain("secrets");
  });

  it("judges a repository from its own root: a repository called secrets-service is not refused whole, its .env still is", () => {
    expect(isSecretPath("repo/secrets-service/src/app.ts", "/w")).toBe(false);
    expect(isSecretPath("/w/repo/secrets-service/.env", "/w")).toBe(true);
    expect(isSecretPath("repo/api/src/.env.production", "/w")).toBe(true);
    expect(isSecretPath("repo/api/src/environment.ts", "/w")).toBe(false);
  });
});
