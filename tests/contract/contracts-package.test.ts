// The shared contracts package (packages/contracts and packages/code-api, packed as @preplabsai/rovara-contracts by scripts/contracts-pack.ts). It is not published: Rovara Cloud
// vendors its unpacked tree and checks it against a rebuild from a public clone of Code. So the pack must give the same bytes every time from the same source and Code commit, hold
// only compiled modules, take zod as a peer (one zod, the consumer's), and every module of it must open the way a consumer opens it, through the exports map.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ContractsPackError, main, packContracts, relinkCodeApi } from "../../scripts/contracts-pack.js";

const root = resolve(".");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const NAME = "@preplabsai/rovara-contracts";
const scratch = mkdtempSync(join(tmpdir(), "contracts-pack-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const filesUnder = (folder: string, prefix = ""): string[] => readdirSync(join(folder, prefix), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(folder, `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));

/** The tarball unpacked as a consumer holds it: a real folder under node_modules, next to the peers it needs (a link would make Node look for them beside the tarball's files). */
function install(tarball: string, consumer: string): string {
  const modules = join(consumer, "node_modules");
  mkdirSync(join(modules, "@preplabsai"), { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", consumer]);
  cpSync(join(consumer, "package"), join(modules, NAME), { recursive: true });
  rmSync(join(consumer, "package"), { recursive: true, force: true });
  mkdirSync(join(modules, "@aws-crypto"), { recursive: true });
  for (const peer of ["zod", "typescript", "@aws-crypto/sha256-js", "@aws-crypto/util"]) symlinkSync(join(root, "node_modules", peer), join(modules, peer));
  return join(modules, NAME);
}

describe("relinking code-api's specifiers", () => {
  it("turns the package's two code-api specifiers into relative paths to the copy under code-api/, from any depth", () => {
    expect(relinkCodeApi("developer.ts", 'import { A } from "@preplabsai/rovara-code-api";')).toBe('import { A } from "./code-api/index.js";');
    expect(relinkCodeApi("errors.ts", 'export * from "@preplabsai/rovara-code-api/errors";')).toBe('export * from "./code-api/errors.js";');
    expect(relinkCodeApi("ports/audit-sink.ts", 'import type { B } from "@preplabsai/rovara-code-api";')).toBe('import type { B } from "../code-api/index.js";');
    expect(relinkCodeApi("code-api/events/x.ts", 'import { C } from "zod";')).toBe('import { C } from "zod";');
  });

  it("refuses a code-api subpath the package does not carry", () => {
    expect(() => relinkCodeApi("x.ts", 'import { A } from "@preplabsai/rovara-code-api/other";')).toThrow(ContractsPackError);
  });
});

describe("the contracts tarball", () => {
  it("packs to the same bytes from the same source and Code commit, whenever and wherever it is built", () => {
    const a = packContracts(root, join(scratch, "a"), SHA);
    // The same source in another folder, every file touched: the bytes must carry neither the place nor a time.
    const tree = join(scratch, "tree");
    mkdirSync(join(tree, "packages"), { recursive: true });
    const keep = (path: string): boolean => !/(^|\/)(dist|node_modules|[^/]*\.tsbuildinfo)(\/|$)/u.test(path);
    for (const name of ["contracts", "code-api"]) cpSync(join(root, "packages", name), join(tree, "packages", name), { recursive: true, filter: keep });
    cpSync("tsconfig.base.json", join(tree, "tsconfig.base.json"));
    symlinkSync(join(root, "node_modules"), join(tree, "node_modules"));
    const later = new Date(Date.now() + 3_600_000);
    for (const file of filesUnder(join(tree, "packages/contracts/src"))) utimesSync(join(tree, "packages/contracts/src", file), later, later);
    const b = packContracts(tree, join(scratch, "b"), SHA);
    expect(b.sha256).toBe(a.sha256);
    expect(readFileSync(join(scratch, "b", b.file)).equals(readFileSync(join(scratch, "a", a.file)))).toBe(true);
    expect(a.file).toBe(`preplabsai-rovara-contracts-${(JSON.parse(readFileSync("packages/contracts/package.json", "utf8")) as { version: string }).version}.tgz`);
    expect(readFileSync(join(scratch, "a", "contracts.sha256"), "utf8")).toBe(`${a.sha256}  ${a.file}\n`);
    expect(JSON.parse(readFileSync(join(scratch, "a", "contracts.json"), "utf8"))).toEqual(a);
    expect(a).toMatchObject({ name: NAME, rovaraCodeSha: SHA });
  }, 300_000);

  it("changes only when the Code commit it names changes, and holds only the compiled modules: .js and .d.ts, no map, no build state, no source, no node_modules", () => {
    const a = packContracts(root, join(scratch, "c"), SHA);
    const other = packContracts(root, join(scratch, "d"), "f".repeat(40));
    expect(other.sha256).not.toBe(a.sha256);
    expect(other.files).toEqual(a.files);
    expect(a.files).toContain("package.json");
    for (const file of a.files.filter((name) => name !== "package.json")) expect(file, file).toMatch(/^dist\/(?:[a-z0-9-]+\/)*[a-z0-9.-]+\.(?:d\.ts|js)$/u);
    expect(a.files.filter((file) => /\.(test|map)\b|tsbuildinfo|node_modules|\.tgz$/u.test(file))).toEqual([]);
    // Every compiled module has its declaration, and code-api rides inside the package.
    for (const file of a.files.filter((name) => name.endsWith(".js"))) expect(a.files, file).toContain(file.replace(/\.js$/u, ".d.ts"));
    expect(a.files).toEqual(expect.arrayContaining(["dist/index.js", "dist/code-api/index.js", "dist/code-api/errors.js", "dist/browser-ids.js", "dist/policy-glob.js"]));
  }, 300_000);

  it("is named for the owner's decision, an unpublished ES module with subpath exports, no side effects, no dependencies and zod as a peer", () => {
    const record = packContracts(root, join(scratch, "m"), SHA);
    const manifest = JSON.parse(readFileSync(join(install(join(scratch, "m", record.file), join(scratch, "consumer-m")), "package.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).toMatchObject({ name: NAME, type: "module", sideEffects: false, private: true, rovaraCodeSha: SHA, files: ["dist"] });
    expect(manifest.publishConfig).toBeUndefined();
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.scripts).toBeUndefined();
    const own = JSON.parse(readFileSync("packages/contracts/package.json", "utf8")) as { dependencies: Record<string, string> };
    expect(manifest.peerDependencies).toEqual({ zod: `^${own.dependencies.zod}`, "@aws-crypto/sha256-js": `^${own.dependencies["@aws-crypto/sha256-js"]}`, typescript: `^${own.dependencies.typescript}` });
    expect(manifest.peerDependenciesMeta).toEqual({ typescript: { optional: true } });
    const exported = manifest.exports as Record<string, unknown>;
    // The entries the workspace package has keep their names; code-api and one module per file are added.
    const workspace = (JSON.parse(readFileSync("packages/contracts/package.json", "utf8")) as { exports: Record<string, string> }).exports;
    expect(Object.keys(exported)).toEqual([...Object.keys(workspace), "./code-api", "./code-api/errors", "./*", "./package.json"]);
    expect(exported["./*"]).toEqual({ types: "./dist/*.d.ts", default: "./dist/*.js" });
  }, 300_000);

  it("opens, from a folder, as the package a consumer installs: EVERY subpath imports, and its schemas are built on the consumer's one zod", () => {
    const out = join(scratch, "e");
    const record = packContracts(root, out, SHA);
    const installed = install(join(out, record.file), join(scratch, "consumer"));
    // No second zod rides inside the package.
    expect(existsSync(join(installed, "node_modules"))).toBe(false);
    const subpaths = filesUnder(join(installed, "dist")).filter((file) => file.endsWith(".js")).map((file) => file.slice(0, -3)).sort();
    expect(subpaths.length).toBeGreaterThan(400);
    writeFileSync(join(scratch, "consumer", "all.mjs"), `const failed = [];\nfor (const name of ${JSON.stringify(subpaths)}) { try { await import("${NAME}/" + name); } catch (error) { failed.push(name + ": " + String(error?.message).slice(0, 200)); } }\nconsole.log(JSON.stringify(failed));\n`);
    const failed = JSON.parse(execFileSync(process.execPath, [join(scratch, "consumer", "all.mjs")], { cwd: join(scratch, "consumer"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })) as string[];
    expect(failed).toEqual([]);
    // The named entries and the barrel open, and code-api is reachable under its subpath.
    writeFileSync(join(scratch, "consumer", "named.mjs"), `${["", "/dns-helper", "/model-helper", "/audit-record-v1", "/code-api", "/code-api/errors", "/public-suffix"].map((subpath, index) => `import * as m${index} from "${NAME}${subpath}";`).join("\n")}\nconsole.log(JSON.stringify([m0, m1, m2, m3, m4, m5, m6].map((m) => Object.keys(m).length)));\n`);
    const counts = JSON.parse(execFileSync(process.execPath, [join(scratch, "consumer", "named.mjs")], { cwd: join(scratch, "consumer"), encoding: "utf8" })) as number[];
    expect(counts.every((count) => count > 0), counts.join(",")).toBe(true);
    // One zod: a schema of the package is an instance of the consumer's zod class (a zod of its own would fail this).
    writeFileSync(join(scratch, "consumer", "zod.mjs"), `import { z } from "zod";\nimport * as ids from "${NAME}/browser-ids";\nconst schemas = Object.entries(ids).filter(([name]) => name.endsWith("Schema"));\nconsole.log(JSON.stringify(schemas.map(([name, schema]) => [name, schema instanceof z.ZodType])));\n`);
    const checked = JSON.parse(execFileSync(process.execPath, [join(scratch, "consumer", "zod.mjs")], { cwd: join(scratch, "consumer"), encoding: "utf8" })) as Array<[string, boolean]>;
    expect(checked.length).toBeGreaterThan(0);
    expect(checked.filter(([, same]) => !same).map(([name]) => name)).toEqual([]);
  }, 300_000);

  it("refuses a Code commit that is not 40 hex characters and a folder that is not empty", () => {
    expect(() => packContracts(root, join(scratch, "f"), "abc123")).toThrow(ContractsPackError);
    mkdirSync(join(scratch, "g"), { recursive: true });
    writeFileSync(join(scratch, "g", "stray"), "x");
    expect(() => packContracts(root, join(scratch, "g"), SHA)).toThrow(ContractsPackError);
    expect(existsSync(join(scratch, "f"))).toBe(false);
  });

  it("has a command line that wants --out and takes nothing else", () => {
    for (const argv of [[], ["--out"], ["--verbose", "x"], ["--out", "a", "--out", "b"]]) expect(main(argv, root), argv.join(" ")).toBe(2);
  });
});
