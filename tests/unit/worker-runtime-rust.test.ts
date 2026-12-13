// PR-5, step 5: the Rust a command runs with. The image's own for `stable` and its version; rustup (from the image) for any other channel a repository pins; words for anything unreadable.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundedReader, readVersions } from "@agentx/environment";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chooseRust, DEFAULT_RUST, isRustProgram } from "../../packages/worker/src/runtime-rust.js";
import { runtimeFor, type Catalogue } from "../../packages/worker/src/runtime-select.js";

const rust = (spec: string) => ({ tool: "rust", spec });
const readRust = async (files: Record<string, string>) => (await readVersions(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader, ".")).filter((entry) => entry.tool === "rust").map((entry) => entry.spec);

describe("chooseRust", () => {
  it("the image's own Rust: stable and its version, however spelled, fetch nothing", () => {
    for (const spec of ["stable", DEFAULT_RUST, DEFAULT_RUST.replace(/\.0$/u, ""), "Stable"]) expect(chooseRust([rust(spec)], true), spec).toEqual({ image: true, used: DEFAULT_RUST });
  });

  it("another channel goes to rustup, and is recorded as asked", () => {
    expect(chooseRust([rust("1.75.0")], true)).toEqual({ image: false, used: "1.75.0" });
    expect(chooseRust([rust("nightly-2025-03-01")], true)).toEqual({ image: false, used: "nightly-2025-03-01" });
    expect(chooseRust([rust("beta")], true)).toEqual({ image: false, used: "beta" });
    expect(chooseRust([rust("1.100.0-x86_64-unknown-linux-gnu")], true)).toEqual({ image: false, used: "1.100.0" });
  });

  it("an image without rustup cannot fetch another Rust, and says so instead of using its own", () => {
    expect(chooseRust([rust("1.75.0")], false)).toEqual({ image: false, used: "needs 1.75.0", refusal: `needs Rust 1.75.0; Rovara offers Rust ${DEFAULT_RUST}` });
  });

  it("a channel it cannot read is a refusal that quotes nothing from the file", () => {
    const choice = chooseRust([rust("../../etc/evil")], true)!;
    expect(choice.refusal).toBe(`needs a Rust channel Rovara cannot read; Rovara offers stable, beta, nightly or a version such as ${DEFAULT_RUST}`);
    expect(choice.used).toBe("needs a channel");
    expect(chooseRust([], true)).toBeUndefined();
  });

  it("stops Rust programs only", () => {
    for (const program of ["cargo", "cargo-nextest", "rustc", "rustfmt", "rustup"]) expect(isRustProgram(program), program).toBe(true);
    for (const program of ["node", "make", "cargoish", "echo"]) expect(isRustProgram(program), program).toBe(false);
  });
});

describe("the reader and the runtime", () => {
  let root: string;
  beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "agentx-rust-"))); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const put = async (path: string, text: string): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
  const withRustup: Catalogue = { nodeBin: () => undefined, jdks: () => ({}), rustupBin: () => "/img/rustup/bin" };

  it("rust-toolchain.toml and the plain rust-toolchain file are both read by the scan's reader", async () => {
    expect(await readRust({ "rust-toolchain.toml": '[toolchain]\nchannel = "1.75.0"\ncomponents = ["clippy"]\n' })).toEqual(["1.75.0"]);
    expect(await readRust({ "rust-toolchain": "nightly-2025-03-01\n" })).toEqual(["nightly-2025-03-01"]);
  });

  it("a pinned Rust puts the image's rustup first and keeps its toolchains in the workspace cache", async () => {
    await put("app/rust-toolchain.toml", '[toolchain]\nchannel = "1.75.0"\n');
    const runtime = await runtimeFor(root, join(root, "app"), withRustup);
    expect(runtime).toMatchObject({ pathPrefix: ["/img/rustup/bin"], env: { RUSTUP_HOME: join(root, ".agentx-cache", "rustup") }, used: { rust: "1.75.0" } });
  });

  it("stable changes nothing but the record; a pin with no rustup in the image stops cargo with the words", async () => {
    await put("a/rust-toolchain", "stable\n");
    await put("b/rust-toolchain", "1.75.0\n");
    expect(await runtimeFor(root, join(root, "a"), withRustup)).toEqual({ pathPrefix: [], env: {}, used: { rust: DEFAULT_RUST } });
    const none = await runtimeFor(root, join(root, "b"), { ...withRustup, rustupBin: () => undefined });
    expect(none.refuse?.("cargo test")).toBe(`needs Rust 1.75.0; Rovara offers Rust ${DEFAULT_RUST}`);
    expect(none.refuse?.("npm test")).toBeUndefined();
  });

  it("only the rust-toolchain file decides (what rustup reads): a `rust` line in .tool-versions beside it is not used", async () => {
    await put("rust-toolchain.toml", '[toolchain]\nchannel = "1.75.0"\n');
    await put(".tool-versions", `rust ${DEFAULT_RUST}\n`);
    expect(await runtimeFor(root, root, withRustup)).toMatchObject({ pathPrefix: ["/img/rustup/bin"], used: { rust: "1.75.0" } });
  });
});
