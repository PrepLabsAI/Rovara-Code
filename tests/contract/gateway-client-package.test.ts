// The shared gateway client package (packages/gateway-client, @preplabsai/rovara-gateway-client): the one place the sealed product-key store, its DynamoDB and
// KMS adapters, the signed service-call client and the wire both ends read are written. The settings service (Rovara Cloud) vendors its tarball and runs that
// code with its own role, so the package must be a leaf (node: built-ins and itself only), hold nothing that names Cloud-only code, and pack to the same bytes
// every time from the same source and Code commit.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { GatewayClientPackError, main, packGatewayClient } from "../../scripts/gateway-client-pack.js";
import { addedFileRule, awsImportFindings, cloudPathRule, importFindings } from "../../scripts/port-guard.js";

const root = resolve(".");
const PACKAGE = resolve("packages/gateway-client");
const GATEWAY = resolve("packages/model-gateway/src");
const scratch = mkdtempSync(join(tmpdir(), "gateway-client-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The package's public surface: one module per file, no barrel. Adding a module is a decision for the owner (it becomes Cloud's too), so it is spelled out here. */
const SURFACE = [
  "agent-own-key-backfill", "aws", "aws-kms", "bedrock-byo", "bedrock-model-ids", "dynamo", "dynamo-product-keys", "endpoint-connection", "endpoint-guard", "model-gateway-token",
  "price-identity", "price-limits", "pricing", "probe-results", "product-keys", "product-seal", "product-vertex-credential", "provider-key-check", "reachable-models", "release-guard", "retired-models", "rovara-ai-models", "service-call-client", "service-call-wire",
];
const CONTRACT = "contracts/model-gateway-token.v1.json";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const sources = (): string[] => readdirSync(join(PACKAGE, "src")).sort();
const importsOf = (source: string): string[] => [...source.matchAll(/^\s*(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gmu)].map((match) => match[1]!);

describe("the gateway client package's shape", () => {
  const manifest = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8")) as Record<string, unknown>;

  it("is named for the owner's decision, a zero-dependency ES module with no install script and one export per module", () => {
    expect(manifest.name).toBe("@preplabsai/rovara-gateway-client");
    expect(manifest.type).toBe("module");
    expect(manifest.sideEffects).toBe(false);
    expect(manifest.files).toEqual(["dist", "contracts"]);
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.devDependencies).toBeUndefined();
    expect(manifest.peerDependencies).toBeUndefined();
    expect(Object.keys((manifest.scripts as Record<string, string> | undefined) ?? {}).filter((name) => /^(pre|post)?(install|prepare|publish|pack)/u.test(name))).toEqual([]);
    expect(manifest.exports).toEqual({ [`./${CONTRACT}`]: `./${CONTRACT}`, "./*": { types: "./dist/*.d.ts", default: "./dist/*.js" } });
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/u);
  });

  it("holds exactly the surface the design lists, one module per file and no barrel", () => {
    expect(sources()).toEqual(SURFACE.map((name) => `${name}.ts`).sort());
    expect(existsSync(join(PACKAGE, "src/index.ts"))).toBe(false);
  });

  it("imports only node: built-ins and its own files", () => {
    for (const file of sources()) {
      const source = readFileSync(join(PACKAGE, "src", file), "utf8");
      for (const specifier of importsOf(source)) expect(specifier, file).toMatch(/^(node:[a-z/]+|\.\/[a-z-]+\.js)$/u);
      for (const specifier of importsOf(source)) if (specifier.startsWith("./")) expect(SURFACE, `${file} imports ${specifier}`).toContain(specifier.slice(2, -3));
    }
  });

  it("names no Cloud-only package, path or repository, and the port guard finds nothing in it", () => {
    for (const file of sources()) {
      const path = `packages/gateway-client/src/${file}`;
      const source = readFileSync(join(PACKAGE, "src", file), "utf8");
      expect(source, path).not.toMatch(/cloud-server|Rovara-cloud|rovara-cloud|@(?:rovara|preplabsai|agentx)\/cloud(?:-|\b)|packages\/cloud/u);
      expect(importFindings(path, source, undefined, true), path).toEqual([]);
      expect(awsImportFindings(path, source, true), path).toEqual([]);
      expect(cloudPathRule(path), path).toBeNull();
      expect(addedFileRule(path), path).toBeNull();
    }
    for (const file of ["package.json", "tsconfig.json"]) expect(readFileSync(join(PACKAGE, file), "utf8"), file).not.toMatch(/cloud-server|Rovara-cloud|@(?:rovara|preplabsai|agentx)\/cloud(?:-|\b)/u);
  });

  it("is a leaf: it imports nothing from the gateway, which imports it by its package name", () => {
    for (const file of sources()) for (const specifier of importsOf(readFileSync(join(PACKAGE, "src", file), "utf8"))) expect(specifier, file).not.toMatch(/^(\.\.|@)/u);
    // Each module that moved leaves at most a one-line re-export in the gateway (the gateway's own imports stay as they were); a second copy of its code would fail here.
    for (const name of SURFACE) {
      const old = join(GATEWAY, `${name}.ts`);
      if (!existsSync(old)) continue;
      const lines = readFileSync(old, "utf8").split("\n").filter((line) => line.trim() !== "" && !line.startsWith("//"));
      expect(lines, name).toEqual([`export * from "@preplabsai/rovara-gateway-client/${name}";`]);
    }
  });

  it("is built by the workspace and by the gateway's project reference", () => {
    expect(readFileSync("tsconfig.json", "utf8")).toContain('{ "path": "packages/gateway-client" }');
    expect(JSON.parse(readFileSync("packages/model-gateway/tsconfig.json", "utf8")) as { references: unknown }).toMatchObject({ references: [{ path: "../gateway-client" }] });
    expect(JSON.parse(readFileSync("packages/model-gateway/package.json", "utf8")) as { dependencies: unknown }).toMatchObject({ dependencies: { "@preplabsai/rovara-gateway-client": manifest.version } });
  });
});

describe("the gateway client tarball", () => {
  it("packs to the same bytes from the same source and Code commit, whenever and wherever it is built", () => {
    const a = packGatewayClient(root, join(scratch, "a"), SHA);
    // The same source in another folder, every file touched: the bytes must carry neither the place nor a time.
    const tree = join(scratch, "tree");
    mkdirSync(join(tree, "packages"), { recursive: true });
    cpSync(PACKAGE, join(tree, "packages/gateway-client"), { recursive: true, filter: (path) => !/(^|\/)(dist|node_modules|[^/]*\.tsbuildinfo)(\/|$)/u.test(path) });
    cpSync("tsconfig.base.json", join(tree, "tsconfig.base.json"));
    symlinkSync(join(root, "node_modules"), join(tree, "node_modules"));
    const later = new Date(Date.now() + 3_600_000);
    for (const file of sources()) utimesSync(join(tree, "packages/gateway-client/src", file), later, later);
    const b = packGatewayClient(tree, join(scratch, "b"), SHA);
    expect(b.sha256).toBe(a.sha256);
    expect(readFileSync(join(scratch, "b", b.file)).equals(readFileSync(join(scratch, "a", a.file)))).toBe(true);
    expect(a.file).toBe(`preplabsai-rovara-gateway-client-${(JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8")) as { version: string }).version}.tgz`);
    expect(readFileSync(join(scratch, "a", "gateway-client.sha256"), "utf8")).toBe(`${a.sha256}  ${a.file}\n`);
    expect(JSON.parse(readFileSync(join(scratch, "a", "gateway-client.json"), "utf8"))).toEqual(a);
    expect(a).toMatchObject({ name: "@preplabsai/rovara-gateway-client", rovaraCodeSha: SHA });
  }, 180_000);

  it("changes only when the Code commit it names changes, and holds exactly the compiled surface (.js and .d.ts, no map, no build state, no source) and the one contract file", () => {
    const a = packGatewayClient(root, join(scratch, "c"), SHA);
    const other = packGatewayClient(root, join(scratch, "d"), "f".repeat(40));
    expect(other.sha256).not.toBe(a.sha256);
    expect(other.files).toEqual(a.files);
    expect(a.files).toEqual(["package.json", CONTRACT, ...SURFACE.flatMap((name) => [`dist/${name}.d.ts`, `dist/${name}.js`])].sort());
  }, 180_000);

  it("opens, from a folder, as the package a consumer installs: its exports reach every module, the manifest names the commit", async () => {
    const out = join(scratch, "e");
    const record = packGatewayClient(root, out, SHA);
    const consumer = join(scratch, "consumer");
    mkdirSync(join(consumer, "node_modules"), { recursive: true });
    execFileSync("tar", ["-xzf", join(out, record.file), "-C", consumer]);
    symlinkSync(join(consumer, "package"), join(consumer, "node_modules/rovara-gateway-client"));
    const installed = JSON.parse(readFileSync(join(consumer, "package/package.json"), "utf8")) as { name: string; version: string; rovaraCodeSha: string };
    expect(installed).toMatchObject({ name: "@preplabsai/rovara-gateway-client", rovaraCodeSha: SHA });
    // Load a module the way Node does through a package's exports: the extracted folder placed under its scoped name.
    mkdirSync(join(consumer, "node_modules/@preplabsai"), { recursive: true });
    symlinkSync(join(consumer, "package"), join(consumer, "node_modules/@preplabsai/rovara-gateway-client"));
    writeFileSync(join(consumer, "use.mjs"), SURFACE.map((name, index) => `import * as m${index} from "@preplabsai/rovara-gateway-client/${name}";`).join("\n") + `\nconsole.log(JSON.stringify([${SURFACE.map((_, index) => `Object.keys(m${index}).length`).join(",")}]));\n`);
    const counts = JSON.parse(execFileSync(process.execPath, [join(consumer, "use.mjs")], { cwd: consumer, encoding: "utf8" })) as number[];
    expect(counts.every((count) => count > 0), counts.join(",")).toBe(true);
    // The "pass" contract is one file, here: the consumer reaches it through the exports map and holds the repository's bytes (its pinned digest is in the token contract test).
    writeFileSync(join(consumer, "resolve.mjs"), `import { createRequire } from "node:module";\nconsole.log(createRequire(import.meta.url).resolve("@preplabsai/rovara-gateway-client/${CONTRACT}"));\n`);
    const resolved = execFileSync(process.execPath, [join(consumer, "resolve.mjs")], { cwd: consumer, encoding: "utf8" }).trim();
    expect(readFileSync(resolved).equals(readFileSync(join(PACKAGE, CONTRACT)))).toBe(true);
    const keys = await import(pathToFileURL(join(consumer, "package/dist/product-keys.js")).href) as Record<string, unknown>;
    expect(typeof keys.ProductKeyStore).toBe("function");
    const wire = await import(pathToFileURL(join(consumer, "package/dist/service-call-wire.js")).href) as Record<string, unknown>;
    expect(wire.VERTEX_CHECK_PATH).toBe("/v1/service/vertex-check");
  }, 180_000);

  it("refuses a Code commit that is not 40 hex characters and a folder that is not empty", () => {
    expect(() => packGatewayClient(root, join(scratch, "f"), "abc123")).toThrow(GatewayClientPackError);
    mkdirSync(join(scratch, "g"), { recursive: true });
    writeFileSync(join(scratch, "g", "stray"), "x");
    expect(() => packGatewayClient(root, join(scratch, "g"), SHA)).toThrow(GatewayClientPackError);
    expect(existsSync(join(scratch, "f"))).toBe(false);
  });

  it("has a command line that wants --out and takes nothing else", () => {
    for (const argv of [[], ["--out"], ["--verbose", "x"], ["--out", "a", "--out", "b"]]) expect(main(argv, root), argv.join(" ")).toBe(2);
  });
});
