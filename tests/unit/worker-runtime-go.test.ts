// PR-5, step 6: the Go a command runs with. The go command switches toolchains itself; the run records which one that is.
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundedReader, readVersions } from "@agentx/environment";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chooseGo, DEFAULT_GO } from "../../packages/worker/src/runtime-go.js";
import { homeCacheEnvironment } from "../../packages/worker/src/home-cache.js";
import { runtimeFor, type Catalogue } from "../../packages/worker/src/runtime-select.js";
import { miseVersions } from "../../scripts/worker-toolchain-smoke.js";

const goOf = async (files: Record<string, string>) => chooseGo(await readVersions(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader, "."));

describe("the Go a go.mod makes the go command use", () => {
  it("the image's Go carries the default in the worker and in mise.toml", () => {
    expect(DEFAULT_GO).toBe(miseVersions(readFileSync("environments/base/mise.toml", "utf8")).go![0]);
  });

  it("an older or equal ask runs on the image's Go; a newer one is the Go the command will fetch", async () => {
    expect(await goOf({ "go.mod": "module x\n\ngo 1.22\n" })).toEqual({ used: DEFAULT_GO });
    expect(await goOf({ "go.mod": `module x\n\ngo ${DEFAULT_GO}\n` })).toEqual({ used: DEFAULT_GO });
    expect(await goOf({ "go.mod": "module x\n\ngo 1.30.2\n" })).toEqual({ used: "1.30.2" });
    expect(await goOf({ "go.mod": "module x\n\ngo 1.30\n" })).toEqual({ used: "1.30" });
  });

  it("the toolchain line counts, and the newest of the two wins", async () => {
    expect(await goOf({ "go.mod": "module x\n\ngo 1.22.0\n\ntoolchain go1.27.3\n" })).toEqual({ used: "1.27.3" });
    expect(await goOf({ "go.mod": "module x\n\ngo 1.28.0\n\ntoolchain go1.22.3\n" })).toEqual({ used: "1.28.0" });
    expect(await goOf({ "go.mod": "module x\n\ngo 1.22.0\n\ntoolchain go1.24.1\n" })).toEqual({ used: DEFAULT_GO });
  });

  it("only go.mod counts: a version manager's pin is not what the go command reads", async () => {
    expect(await goOf({ ".tool-versions": "golang 1.30.1\n" })).toBeUndefined();
    expect(await goOf({ "package.json": "{}" })).toBeUndefined();
  });
});

describe("the runtime", () => {
  let root: string;
  beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "agentx-go-"))); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const catalogue: Catalogue = { nodeBin: () => undefined, jdks: () => ({}), rustupBin: () => undefined };

  it("is recorded, changes no PATH or variable, and the toolchain cache is the workspace's", async () => {
    await mkdir(join(root, "svc"), { recursive: true });
    await writeFile(join(root, "svc", "go.mod"), "module x\n\ngo 1.30.2\n");
    expect(await runtimeFor(root, join(root, "svc"), catalogue)).toEqual({ pathPrefix: [], env: {}, used: { go: "1.30.2" } });
    // The go command stores a fetched toolchain under GOPATH (pkg/mod), which the home cache puts in the workspace; GOTOOLCHAIN is not forced.
    const environment = homeCacheEnvironment(root);
    expect(environment["GOPATH"]).toBe(join(root, ".agentx-cache", "go"));
    expect(environment["GOTOOLCHAIN"]).toBeUndefined();
  });
});
