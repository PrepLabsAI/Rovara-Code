// ONE PROOF PATH, step T1: golden tests for the stack table's hosts (today table 5) and tool versions (today table 4). Each asserts the rows say what today's code says.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, lstatSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_AGENT_ALLOW_DOMAINS, DEFAULT_AGENT_ALLOW_GROUPS } from "../../packages/contracts/src/default-allow-domains.js";
import { SANDBOX_REGISTRY_DENY } from "../../packages/contracts/src/sandbox-deny-domains.js";
import { OFFICIAL_HOSTS } from "../../packages/worker/src/proof-wrappers.js";
import { PROOF_HOME_DIRECTORY, prepareProofHome } from "../../packages/worker/src/proof-tools.js";
import { SANDBOX_CACHE_DIRECTORY } from "../../packages/worker/src/home-cache.js";
import type { Catalogue } from "../../packages/worker/src/runtime-select.js";
import { toolchainUsedIn } from "../../packages/worker/src/runtime-select.js";
import { TOOL_MANIFEST } from "../../packages/worker/src/tool-manifest.js";
import { STACK_ROWS, stackHosts, stackRowOf, workerOnlyHosts } from "../../packages/stacks/src/index.js";

const scratch = mkdtempSync(join(tmpdir(), "stacks-hosts-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let counter = 0;
const folderWith = (files: Record<string, string>): string => {
  const folder = join(scratch, `f${String((counter += 1))}`);
  mkdirSync(folder, { recursive: true });
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); }
  return folder;
};

// The hosts on the install's list that belong to no ecosystem: the machine's own names, GitHub, container registries, OS mirrors, the AI providers, Slack and the connectors.
const NOT_AN_ECOSYSTEM: ReadonlySet<string> = new Set([
  "*.compute.internal", "*.ec2.internal", "*.42.10.in-addr.arpa",
  "github.com", "ghcr.io", "*.ghcr.io", "pkg-containers.githubusercontent.com", "raw.githubusercontent.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "codeload.github.com",
  "deb.debian.org", "security.debian.org", "archive.ubuntu.com", "ports.ubuntu.com", "security.ubuntu.com", "dl-cdn.alpinelinux.org",
  "registry-1.docker.io", "auth.docker.io", "production.cloudflare.docker.com", "production.cloudfront.docker.com",
  "docker-images-prod.6aa30f8b08e16409b46e0173d6de2f56.r2.cloudflarestorage.com", "docker-images-prod.s3.dualstack.us-east-1.amazonaws.com",
  "mcr.microsoft.com", "*.data.mcr.microsoft.com", "nodejs.org",
  "api.anthropic.com", "api.openai.com", "chatgpt.com", "auth.openai.com", "openrouter.ai",
  "slack.com", "*.slack.com", "api.linear.app", "mcp.linear.app", "*.atlassian.net", "app.asana.com",
  ...DEFAULT_AGENT_ALLOW_GROUPS.flatMap((group) => group.hosts.map((entry) => entry.host)),
]);

describe("table 5: the rows' hosts are the ecosystem hosts on the install's allow list", () => {
  it("every host a row names is on the list", () => {
    const list = new Set(DEFAULT_AGENT_ALLOW_DOMAINS);
    for (const host of stackHosts()) expect(list.has(host), host).toBe(true);
  });
  it("every ecosystem host on the list is named by a row (so a list entry cannot exist that no row explains)", () => {
    const ecosystem = DEFAULT_AGENT_ALLOW_DOMAINS.filter((host) => !NOT_AN_ECOSYSTEM.has(host)).sort();
    expect(stackHosts().sort()).toEqual(ecosystem);
  });
  it("every host the tool manifest downloads from is on the list", () => {
    const list = new Set(DEFAULT_AGENT_ALLOW_DOMAINS);
    for (const entry of TOOL_MANIFEST) expect(list.has(new URL(entry.url).hostname), entry.url).toBe(true);
  });
  it("the worker-only hosts are the ones the sandbox deny list refuses, and no other table host is refused", () => {
    const denied = new Set(SANDBOX_REGISTRY_DENY);
    expect(workerOnlyHosts().sort()).toEqual(["dl.google.com", "go.dev"]);
    for (const host of workerOnlyHosts()) expect(denied.has(host), host).toBe(true);
    expect(stackHosts().filter((host) => denied.has(host)).sort()).toEqual(workerOnlyHosts().sort());
  });
  it("proof-wrappers.ts's private copy (the seventh) is the maven and gradle rows' distribution hosts", () => {
    for (const host of OFFICIAL_HOSTS.gradle) expect([...stackRowOf("gradle").hosts.fetch, ...stackRowOf("gradle").hosts.redirectsTo], host).toContain(host);
    for (const host of OFFICIAL_HOSTS.maven) expect(stackRowOf("maven").hosts.fetch, host).toContain(host);
    expect(OFFICIAL_HOSTS.gradle).toEqual(["services.gradle.org", "downloads.gradle.org"]);
  });
  it("a redirect target is a row host of its own kind: downloads.gradle.org answers services.gradle.org, dl.google.com answers go.dev, the plugin portal's artifact host", () => {
    expect(stackRowOf("gradle").hosts.redirectsTo).toEqual(["downloads.gradle.org", "plugins-artifacts.gradle.org"]);
    expect(stackRowOf("go").hosts.redirectsTo).toEqual(["dl.google.com"]);
    for (const row of STACK_ROWS) for (const target of row.hosts.redirectsTo) expect(row.hosts.fetch, `${row.id}: ${target}`).not.toContain(target);
  });
});

// ---- Table 4: tool versions

describe("table 4: the rows' tool entries are the tool manifest's", () => {
  it("every manifest entry is named by a row, and every row's manifest entry exists", () => {
    const named = new Set(STACK_ROWS.flatMap((row) => row.tools.storeEntries).filter((entry) => /^(?:jdk|python|rust|ruby|dotnet):/u.test(entry)));
    expect([...named].sort()).toEqual(TOOL_MANIFEST.map((entry) => `${entry.tool}:${entry.version}`).sort());
  });
  it("the distributions and the Go toolchain are named by the rows that need them", () => {
    expect(stackRowOf("gradle").tools.storeEntries).toContain("distribution:gradle");
    expect(stackRowOf("maven").tools.storeEntries).toContain("distribution:maven");
    expect(stackRowOf("go").tools.storeEntries).toEqual(["go-toolchain"]);
  });
});

const CATALOGUE: Catalogue = { nodeBin: () => undefined, jdks: () => ({}), rustupBin: () => undefined, proof: false };
/** One file per chooser input, with text that gives the tool a version to ask for. */
const VERSION_FILE_TEXT: Record<string, Record<string, string>> = {
  node: { ".nvmrc": "18\n", ".node-version": "18\n", ".tool-versions": "nodejs 18.0.0\n", "package.json": JSON.stringify({ engines: { node: ">=18" } }) },
  python: { ".python-version": "3.10\n", ".tool-versions": "python 3.10.2\n", "mise.toml": "[tools]\npython = \"3.10\"\n", ".mise.toml": "[tools]\npython = \"3.10\"\n" },
  java: { ".java-version": "17\n", ".tool-versions": "java 17\n", "mise.toml": "[tools]\njava = \"17\"\n", ".mise.toml": "[tools]\njava = \"17\"\n" },
  go: { "go.mod": "module x\n\ngo 1.21\n" },
  rust: { "rust-toolchain.toml": "[toolchain]\nchannel = \"1.85.1\"\n", "rust-toolchain": "1.85.1\n" },
  // P4: PHP, Ruby and .NET (a catalogue with none of them still records what the files ask for, as a refusal in words).
  php: { ".php-version": "8.3\n", ".tool-versions": "php 8.3.1\n", "mise.toml": "[tools]\nphp = \"8.3\"\n", ".mise.toml": "[tools]\nphp = \"8.3\"\n", "composer.json": JSON.stringify({ require: { php: ">=8.3" } }) },
  ruby: { ".ruby-version": "3.3.5\n", ".tool-versions": "ruby 3.3.5\n", "mise.toml": "[tools]\nruby = \"3.3\"\n", ".mise.toml": "[tools]\nruby = \"3.3\"\n", Gemfile: "ruby '3.3.5'\n", "Gemfile.lock": "RUBY VERSION\n   ruby 3.3.5p100\n" },
  dotnet: { "global.json": JSON.stringify({ sdk: { version: "8.0.100" } }), ".tool-versions": "dotnet 8.0.100\n", "mise.toml": "[tools]\ndotnet = \"8\"\n", ".mise.toml": "[tools]\ndotnet = \"8\"\n" },
};

describe("table 4: the rows' version files are the files the tool choosers read", () => {
  for (const row of STACK_ROWS.filter((candidate) => candidate.tools.chooser !== undefined)) {
    for (const file of row.tools.versionFiles) {
      const text = VERSION_FILE_TEXT[row.tools.chooser!]?.[file];
      if (text === undefined) continue;
      it(`${row.id}: ${file} selects ${row.tools.chooser}`, async () => {
        const used = await toolchainUsedIn(folderWith({ [file]: text }), CATALOGUE);
        expect(Object.keys(used), `${file} -> ${JSON.stringify(used)}`).toContain(row.tools.chooser);
      });
    }
  }
  it("every file the choosers read is a row's version file (nothing a chooser reads is missing from the table)", () => {
    for (const [tool, files] of Object.entries(VERSION_FILE_TEXT)) {
      const rowFiles = new Set(STACK_ROWS.filter((row) => row.tools.chooser === tool).flatMap((row) => row.tools.versionFiles));
      for (const file of Object.keys(files)) expect(rowFiles.has(file), `${tool}: ${file}`).toBe(true);
    }
  });
  it("files the key hashes but no chooser reads select nothing (runtime.txt), and mise files are read by the Python and Java choosers but are not in the key", async () => {
    const used = await toolchainUsedIn(folderWith({ "runtime.txt": "python-3.10.2\n" }), CATALOGUE);
    expect(used).toEqual({});
    const keyFiles = new Set(STACK_ROWS.flatMap((row) => row.tools.pinKeyFiles));
    const versionFiles = new Set(STACK_ROWS.flatMap((row) => row.tools.versionFiles));
    expect(keyFiles.has("runtime.txt") && !versionFiles.has("runtime.txt")).toBe(true);
    for (const mise of ["mise.toml", ".mise.toml"]) expect(versionFiles.has(mise) && !keyFiles.has(mise), mise).toBe(true);
  });
});

describe("table 1 vs proof-tools.ts: which data folders a clean proof home links", () => {
  it("only cargo's registry and Gradle's modules-2 are linked; the other data reaches the round by the store's copy", async () => {
    const allData = [...new Set(STACK_ROWS.flatMap((row) => row.install.data))];
    const root = folderWith({});
    for (const data of allData) { mkdirSync(join(root, SANDBOX_CACHE_DIRECTORY, data), { recursive: true }); writeFileSync(join(root, SANDBOX_CACHE_DIRECTORY, data, "marker"), "x"); }
    await prepareProofHome(root);
    const home = join(root, SANDBOX_CACHE_DIRECTORY, PROOF_HOME_DIRECTORY);
    const linked = (path: string): boolean => { try { return lstatSync(join(home, path)).isSymbolicLink() || readdirSync(join(home, path)).includes("marker"); } catch { return false; } };
    expect(allData.filter(linked).sort()).toEqual(["cargo/git/db", "cargo/registry/cache", "cargo/registry/index", "gradle/caches/modules-2"]);
    expect(allData).toHaveLength(16); // 14 Dec: pnpm also keeps its metadata cache and the corepack folder in the entry; 16 Dec: Composer's cache and Bundler's gem files
  });
});
