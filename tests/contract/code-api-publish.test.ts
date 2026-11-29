// PUBLISH (M1): the Code API package ships to npm from release.yml, in its own job. What goes into the tarball is decided here, from the `npm pack` listing of a package
// built the way a client builds it (copied out of the repository and compiled with tsc), never from a dist/ that happens to be lying around in the checkout.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packCodeApi, parsePackCodeApiArgs } from "../../scripts/release/pack-code-api.js";

const PACKAGE = resolve("packages/code-api");
const VERSION = "9.8.7";
// Every file the tarball may hold, and nothing else: the built JavaScript and types, the manifest, the README and the licence files the CLI package also carries.
const ALLOWED = /^(?:package\.json|README\.md|LICENSE|LICENSE-APACHE|RELICENSED\.md|dist\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.(?:js|d\.ts))$/u;
// Every source file, folders included (src/events/index.ts is "events/index"), without its .ts.
const sourcesIn = (dir: string, prefix = ""): string[] =>
  readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sourcesIn(dir, `${prefix}${entry.name}/`) : entry.name.endsWith(".ts") ? [`${prefix}${entry.name.slice(0, -3)}`] : []));
const sources = (): string[] => sourcesIn(join(PACKAGE, "src")).sort();
const specifiersOf = (text: string): string[] => [...text.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gu)].map((match) => (match[1] ?? match[2])!);

let work: string;
let built: string;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "code-api-publish-"));
  built = join(work, "pkg");
  cpSync(PACKAGE, built, { recursive: true, filter: (path) => !/(^|\/)(dist|node_modules|[^/]*\.tsbuildinfo)(\/|$)/u.test(path) });
  symlinkSync(resolve("node_modules"), join(built, "node_modules"));
  execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", join(built, "tsconfig.json")], { cwd: built, stdio: "pipe" });
}, 120_000);

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("the Code API package is publishable", () => {
  const manifest = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8")) as Record<string, unknown>;

  it("stays private in the workspace (a hand `npm publish` in the folder must not work) and says what it ships, who owns it and that the tarball is public", () => {
    expect(manifest.private).toBe(true);
    expect(manifest.name).toBe("@preplabsai/rovara-code-api");
    expect(manifest.license).toBe("MIT");
    expect(manifest.files).toEqual(["dist", "README.md", "LICENSE", "LICENSE-APACHE", "RELICENSED.md"]);
    expect(manifest.publishConfig).toEqual({ access: "public", registry: "https://registry.npmjs.org/" });
    expect(manifest.repository).toEqual({ type: "git", url: "git+https://github.com/PrepLabsAI/Rovara-Code.git", directory: "packages/code-api" });
  });

  it("packs a tarball with the built JavaScript and types for every source file, and only allowed files", async () => {
    const { files } = await packCodeApi({ version: VERSION, out: join(work, "out-dry"), packageDir: built, dryRun: true });
    expect(files.filter((file) => !ALLOWED.test(file)), "files outside the allow-list").toEqual([]);
    for (const required of ["package.json", "README.md", "LICENSE", "LICENSE-APACHE", "RELICENSED.md"]) expect(files, required).toContain(required);
    for (const name of sources()) {
      expect(files, `dist/${name}.js`).toContain(`dist/${name}.js`);
      expect(files, `dist/${name}.d.ts`).toContain(`dist/${name}.d.ts`);
    }
    // The declaration maps point at src/, which is not shipped; the build-info file is a cache.
    expect(files.filter((file) => /\.map$|tsbuildinfo|^src\/|^tsconfig/u.test(file))).toEqual([]);
  }, 60_000);

  it("ships no dangling source-map reference: the maps are not in the tarball, so the comment that names one is stripped from every packed file", async () => {
    const out = join(work, "out-maps");
    const { files } = await packCodeApi({ version: VERSION, out, packageDir: built, dryRun: true });
    expect(readFileSync(join(built, "dist", "index.d.ts"), "utf8"), "the build does emit the reference").toContain("sourceMappingURL");
    for (const file of files.filter((candidate) => candidate.startsWith("dist/"))) expect(readFileSync(join(out, "package", file), "utf8"), file).not.toContain("sourceMappingURL");
  }, 60_000);

  it("packs only under the package's own name, and the tarball is the file the workflow publishes by name", async () => {
    const renamed = join(work, "renamed");
    cpSync(built, renamed, { recursive: true, filter: (path) => !/(^|\/)node_modules(\/|$)/u.test(path) });
    writeFileSync(join(renamed, "package.json"), JSON.stringify({ ...manifest, name: "@preplabsai/rovara-code" }));
    await expect(packCodeApi({ version: VERSION, out: join(work, "out-renamed"), packageDir: renamed, dryRun: true })).rejects.toThrow(/@preplabsai\/rovara-code-api/u);
    const { tarball } = await packCodeApi({ version: VERSION, out: join(work, "out-name"), packageDir: built });
    expect(tarball).toBe(join(resolve(work, "out-name"), `preplabsai-rovara-code-api-${VERSION}.tgz`));
  }, 60_000);

  it("copies only built files that have a source file, so a stale dist/ entry from a deleted source never ships", async () => {
    const stale = join(work, "stale");
    cpSync(built, stale, { recursive: true, filter: (path) => !/(^|\/)node_modules(\/|$)/u.test(path) });
    for (const file of ["gone.js", "gone.d.ts"]) writeFileSync(join(stale, "dist", file), "export {};\n");
    const { files } = await packCodeApi({ version: VERSION, out: join(work, "out-stale"), packageDir: stale, dryRun: true });
    expect(files.filter((file) => file.includes("gone"))).toEqual([]);
    for (const name of sources()) expect(files, `dist/${name}.js`).toContain(`dist/${name}.js`);
  }, 60_000);

  it("writes the manifest from the release tag's version and keeps exports pointing at files the tarball has", async () => {
    const out = join(work, "out-manifest");
    const { files } = await packCodeApi({ version: VERSION, out, packageDir: built, dryRun: true });
    const generated = JSON.parse(readFileSync(join(out, "package", "package.json"), "utf8")) as Record<string, unknown> & { types: string; exports: Record<string, { types: string; default: string }> };
    expect(generated).toMatchObject({ name: "@preplabsai/rovara-code-api", version: VERSION, type: "module", sideEffects: false, license: "MIT", types: "./dist/index.d.ts" });
    expect(generated.private).toBeUndefined();
    expect(generated.scripts).toBeUndefined();
    expect(generated.dependencies).toBeUndefined();
    expect(generated.devDependencies).toBeUndefined();
    expect(generated.peerDependencies).toEqual({ zod: "^4.6.6" });
    expect(Object.keys(generated.exports)).toEqual([".", "./errors"]);
    for (const target of Object.values(generated.exports)) for (const path of [target.types, target.default]) expect(files, path).toContain(path.replace(/^\.\//u, ""));
    expect(files).toContain(generated.types.replace(/^\.\//u, ""));
  }, 60_000);

  it("takes only a plain x.y.z version, the same shape as the release tag", async () => {
    for (const version of ["", "1.2", "v1.2.3", "1.2.3-rc.1", "1.2.3+build", "latest"]) {
      await expect(packCodeApi({ version, out: join(work, "out-bad"), packageDir: built, dryRun: true }), version).rejects.toThrow(/version/u);
    }
    expect(parsePackCodeApiArgs(["--version", "1.2.3", "--out", "x"])).toEqual({ version: "1.2.3", out: "x" });
    expect(() => parsePackCodeApiArgs(["--out", "x"])).toThrow(/--version is required/u);
    expect(() => parsePackCodeApiArgs(["--version", "1.2.3"])).toThrow(/--out is required/u);
    expect(() => parsePackCodeApiArgs(["--version", "1.2.3", "--out", "x", "--name", "y"])).toThrow(/unknown option --name/u);
    expect(() => parsePackCodeApiArgs(["--version", "1.2.3", "--out", "x", "stray"])).toThrow(/unexpected argument stray/u);
  });

  it("refuses to pack a package that was not built", async () => {
    const empty = join(work, "unbuilt");
    cpSync(PACKAGE, empty, { recursive: true, filter: (path) => !/(^|\/)(dist|node_modules|[^/]*\.tsbuildinfo)(\/|$)/u.test(path) });
    await expect(packCodeApi({ version: VERSION, out: join(work, "out-unbuilt"), packageDir: empty, dryRun: true })).rejects.toThrow(/npm run build/u);
  });

  it("is the packed bytes, not the checkout, that load: extract the tarball and import both entry points through its exports map", async () => {
    const out = join(work, "out-real");
    const { tarball, files } = await packCodeApi({ version: VERSION, out, packageDir: built });
    expect(tarball).toBeDefined();
    expect(existsSync(tarball!)).toBe(true);
    const project = join(work, "consumer");
    const installed = join(project, "node_modules", "@preplabsai", "rovara-code-api");
    mkdirSync(installed, { recursive: true });
    symlinkSync(resolve("node_modules/zod"), join(project, "node_modules", "zod"));
    execFileSync("tar", ["-xzf", tarball!, "-C", installed, "--strip-components=1"]);
    expect(files.filter((file) => !existsSync(join(installed, file)))).toEqual([]);
    writeFileSync(join(project, "check.mjs"), [
      'import { ROUTES, CODE_API_VERSION, CODE_API_MIN_CLIENT } from "@preplabsai/rovara-code-api";',
      'import { agentXError } from "@preplabsai/rovara-code-api/errors";',
      'process.stdout.write(JSON.stringify({ routes: ROUTES.length, version: typeof CODE_API_VERSION, min: typeof CODE_API_MIN_CLIENT, error: typeof agentXError }));',
    ].join("\n"));
    const result = JSON.parse(execFileSync(process.execPath, ["check.mjs"], { cwd: project, encoding: "utf8" })) as { routes: number; version: string; min: string; error: string };
    expect(result.routes).toBeGreaterThan(100);
    expect(result).toMatchObject({ version: "string", min: "string", error: "function" });
  }, 120_000);
});

describe("the Code API package has no engine in it", () => {
  it("imports nothing but zod and its own files (so nothing from packages/broker, packages/worker or any other workspace package) in its source and built output, and lists no such dependency in its manifest", async () => {
    const allowed = (specifier: string): boolean => specifier === "zod" || /^\.\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.js$/u.test(specifier);
    for (const name of sources()) {
      const text = readFileSync(join(PACKAGE, "src", `${name}.ts`), "utf8");
      expect(specifiersOf(text).filter((specifier) => !allowed(specifier)), `src/${name}.ts imports`).toEqual([]);
    }
    const { files } = await packCodeApi({ version: VERSION, out: join(work, "out-engine"), packageDir: built, dryRun: true });
    for (const file of files.filter((candidate) => candidate.startsWith("dist/"))) {
      const text = readFileSync(join(work, "out-engine", "package", file), "utf8");
      expect(specifiersOf(text).filter((specifier) => !allowed(specifier)), `${file} imports`).toEqual([]);
    }
    const generated = JSON.parse(readFileSync(join(work, "out-engine", "package", "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) expect(Object.keys(generated[field] ?? {}).filter((dependency) => dependency !== "zod"), field).toEqual([]);
  }, 60_000);

});
