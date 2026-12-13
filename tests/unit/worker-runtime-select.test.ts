// PR-5, the version picker: one selector for the tool versions a command starts with (runtime-select.ts). Real files in a temp workspace, a catalogue of fake image folders.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runtimeFor, toolchainUsedIn, type Catalogue } from "../../packages/worker/src/runtime-select.js";

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "agentx-pick-"))); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const put = async (path: string, text: string): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };

const catalogue: Catalogue = { nodeBin: (major) => (major === 24 || major === 20 ? `/img/node/${String(major)}/bin` : undefined), jdks: () => ({}), rustupBin: () => "/img/rustup/bin" };
const pick = (cwd = ".") => runtimeFor(root, join(root, cwd), catalogue);

describe("the runtime a command starts with", () => {
  it("a repository with no version file gets nothing and records nothing", async () => {
    await put("a.txt", "x");
    expect(await pick()).toEqual({ pathPrefix: [], env: {}, used: {} });
  });

  it("Node: the folder of the Node the files ask for, recorded by major; the default is recorded when it is asked for by name, with no folder", async () => {
    await put("n24/.nvmrc", "24.21.0\n");
    await put("n22/.nvmrc", "22\n");
    expect(await pick("n24")).toEqual({ pathPrefix: ["/img/node/24/bin"], env: {}, used: { node: "24" } });
    expect(await pick("n22")).toEqual({ pathPrefix: [], env: {}, used: { node: "22" } });
  });

  it("Node 20 gets its own folder, and a loose range keeps the default instead of the lowest Node", async () => {
    await put("n20/.nvmrc", "20.11.0\n");
    await put("loose/package.json", JSON.stringify({ engines: { node: ">=18" } }));
    await put("either/package.json", JSON.stringify({ engines: { node: "^20 || ^22" } }));
    expect(await pick("n20")).toEqual({ pathPrefix: ["/img/node/20/bin"], env: {}, used: { node: "20" } });
    expect((await pick("loose")).used).toEqual({ node: "22" });
    expect((await pick("either")).used).toEqual({ node: "22" });
  });

  it("the nearest directory with a hint for the tool decides, so a package may have its own", async () => {
    await put(".nvmrc", "24");
    await put("pkg/old/.nvmrc", "22");
    await put("pkg/old/src/x.js", "");
    await put("pkg/new/package.json", "{}");
    expect((await pick("pkg/old/src")).used).toEqual({ node: "22" });
    expect((await pick("pkg/new")).used).toEqual({ node: "24" });
  });

  it("a folder outside the workspace, a link out of it and a missing folder give nothing and never throw", async () => {
    const other = await realpath(await mkdtemp(join(tmpdir(), "agentx-pick-other-")));
    try {
      await writeFile(join(other, ".nvmrc"), "24");
      expect(await runtimeFor(root, other, catalogue)).toEqual({ pathPrefix: [], env: {}, used: {} });
      await symlink(join(other, ".nvmrc"), join(root, ".nvmrc"));
      expect((await pick()).used).toEqual({});
      expect(await runtimeFor(root, join(root, "nope"), catalogue)).toEqual({ pathPrefix: [], env: {}, used: {} });
    } finally { await rm(other, { recursive: true, force: true }); }
  });

  it("toolchainUsedIn is the same selection for the repository's top folder (what the Get ready row records)", async () => {
    await put(".node-version", "24");
    expect(await toolchainUsedIn(root, catalogue)).toEqual({ node: "24" });
  });
});
