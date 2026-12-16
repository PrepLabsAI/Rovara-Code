// P4 (toolchain): the PHP, Ruby and .NET a command runs with. The sources are the scan's own reader (`readVersions`), the choices are pure, and the picker puts a carried folder first on PATH, like Java's.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundedReader, readVersions } from "@agentx/environment";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareVersions, constraintOf, isPlainVersion, parseVersion, plainLabel } from "../../packages/worker/src/runtime-constraint.js";
import { chooseDotnet } from "../../packages/worker/src/runtime-dotnet.js";
import { choosePhp } from "../../packages/worker/src/runtime-php.js";
import { chooseRuby } from "../../packages/worker/src/runtime-ruby.js";
import { runtimeFor, type Catalogue } from "../../packages/worker/src/runtime-select.js";
import type { StoreView } from "../../packages/worker/src/tool-store.js";

const versionsOf = async (files: Record<string, string>) => readVersions(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader, ".");
const toolOf = async (tool: string, files: Record<string, string>) => (await versionsOf(files)).filter((entry) => entry.tool === tool).map((entry) => entry.spec);

describe("every place a repository names its PHP, Ruby or .NET is read once, by the scan's reader", () => {
  it("PHP: composer.json's platform pin and require constraint, .php-version, .tool-versions", async () => {
    expect(await toolOf("php", { "composer.json": JSON.stringify({ require: { php: ">=8.3", "ext-json": "*" }, config: { platform: { php: "8.2.0" } } }) })).toEqual(["8.2.0", ">=8.3"]);
    expect(await toolOf("php", { "composer.json": JSON.stringify({ require: { php: "^8.1 || ^8.2" } }) })).toEqual(["^8.1 || ^8.2"]);
    expect(await toolOf("php", { "composer.json": "not json" })).toEqual([]);
    expect(await toolOf("php", { "composer.json": JSON.stringify({ config: { platform: { php: false } } }) })).toEqual([]);
    expect(await toolOf("php", { ".php-version": "8.3.1\n" })).toEqual(["8.3.1"]);
    expect(await toolOf("php", { ".tool-versions": "php 8.4.2\nruby 3.3.5\n" })).toEqual(["8.4.2"]);
  });

  it("Ruby: the Gemfile's ruby line (a pin or constraints), Gemfile.lock's RUBY VERSION and BUNDLED WITH, .ruby-version", async () => {
    expect(await toolOf("ruby", { Gemfile: "source 'https://rubygems.org'\nruby '3.3.5'\ngem 'rake'\n" })).toEqual(["3.3.5"]);
    expect(await toolOf("ruby", { Gemfile: 'ruby ">= 3.1", "< 3.5"\n' })).toEqual([">= 3.1,< 3.5"]);
    expect(await toolOf("ruby", { Gemfile: 'ruby file: ".ruby-version"\n' })).toEqual([]);
    expect(await toolOf("ruby", { Gemfile: 'gem "ruby-progressbar"\n# ruby "9"\n' })).toEqual([]);
    const lock = "GEM\n  specs:\n\nRUBY VERSION\n   ruby 3.3.5p100\n\nBUNDLED WITH\n   2.5.3\n";
    expect(await toolOf("ruby", { "Gemfile.lock": lock })).toEqual(["3.3.5"]);
    expect(await toolOf("bundler", { "Gemfile.lock": lock })).toEqual(["2.5.3"]);
    expect(await toolOf("ruby", { ".ruby-version": "ruby-3.2.2\n" })).toEqual(["ruby-3.2.2"]);
  });

  it(".NET: global.json's sdk version, and the highest target framework of the folder's project files", async () => {
    expect(await toolOf("dotnet", { "global.json": JSON.stringify({ sdk: { version: "8.0.100" } }) })).toEqual(["8.0.100"]);
    expect(await toolOf("dotnet", { "App.csproj": "<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>" })).toEqual([">=8.0"]);
    expect(await toolOf("dotnet", { "App.csproj": "<TargetFrameworks>net6.0;net9.0;netstandard2.0</TargetFrameworks>", "Lib.csproj": "<TargetFramework>net8.0</TargetFramework>" })).toEqual([">=9.0"]);
    expect(await toolOf("dotnet", { "Lib.csproj": "<TargetFramework>netstandard2.0</TargetFramework>" })).toEqual([]);
    expect(await toolOf("dotnet", { "src/App.csproj": "<TargetFramework>net8.0</TargetFramework>" })).toEqual([]);
  });
});

describe("the constraint reader (Composer's and Bundler's words)", () => {
  const holds = (constraint: string, version: string): boolean => constraintOf(constraint)!(parseVersion(version)!);
  it("reads carets, tildes, comparators, wildcards, alternatives and the pessimistic operator", () => {
    expect([holds("^8.2", "8.3.37"), holds("^8.2", "9.0.0"), holds("^8.4", "8.3.37"), holds("^0.3", "0.3.9"), holds("^0.3", "0.4.0")]).toEqual([true, false, false, true, false]);
    expect([holds("~8.2", "8.3.37"), holds("~8.2.1", "8.2.9"), holds("~8.2.1", "8.3.0")]).toEqual([true, true, false]);
    expect([holds(">=8.3", "8.3.37"), holds(">=8.4", "8.3.37"), holds(">8.3", "8.3.37"), holds(">8.2", "8.3.37"), holds("<8.4", "8.3.37"), holds("<=8.3", "8.3.37"), holds("<=8.3.1", "8.3.37")]).toEqual([true, false, true, true, true, false, false]);
    // Composer and RubyGems pad a short version with zeros: `<=8.3` is `<=8.3.0`, `>8.3` holds for 8.3.1, `!=3.3` excludes 3.3.0 alone.
    expect([holds(">8.3.37", "8.3.37"), holds("<=8.3.37", "8.3.37"), holds("!= 3.3", "3.3.5"), holds("!= 3.3.5", "3.3.5")]).toEqual([false, true, true, false]);
    expect([holds("8.3.*", "8.3.37"), holds("8.3.*", "8.4.0"), holds("8.*", "8.9.1"), holds("*", "1.0.0")]).toEqual([true, false, true, true]);
    expect([holds("^8.1 || ^8.2", "8.2.4"), holds("^7.4 || ^8.0", "8.3.37"), holds(">=8.1 <8.3", "8.3.37"), holds(">=8.1,<8.4", "8.3.37")]).toEqual([true, true, false, true]);
    expect([holds("~> 3.3", "3.4.13"), holds("~> 3.3.0", "3.4.13"), holds("~> 3.4.0", "3.4.13"), holds(">= 3.2", "3.4.13"), holds("3.4", "3.4.13"), holds("3.4.9", "3.4.13")]).toEqual([true, false, true, true, true, false]);
  });
  it("a label for a refusal uses only the characters the broker records, and says what the constraint meant", () => {
    expect(plainLabel("^8.1 || ^8.2")).toBe(">=8.1 <9.0 or >=8.2 <9.0");
    expect(plainLabel("~> 3.3.0")).toBe(">=3.3.0 <3.4");
    expect(plainLabel("~8.2")).toBe(">=8.2 <9.0");
    expect(plainLabel("^0.3")).toBe(">=0.3 <0.4");
    expect(plainLabel("8.3.*")).toBe("8.3.x");
    expect(plainLabel("!=8.2 <9")).toBe("not 8.2 <9");
    expect(plainLabel("$(rm -rf /)\n`x`")).toBe("rm -rf x");
    expect(plainLabel("^")).toBe(">=");
    expect(plainLabel("\u0000;;")).toBe("a version");
    expect(plainLabel("x".repeat(100))).toHaveLength(40);
    for (const text of ["^8.1 || ^8.2", "~> 3.3.0", ">= 3.1, < 4", "8.*"]) expect(plainLabel(text)).toMatch(/^[A-Za-z0-9._;,<>= -]+$/u);
  });
  it("a constraint it cannot read is undefined, never half applied", () => {
    for (const text of ["", "latest", "jruby-9.4", ">=8.3 junk", "^"]) expect(constraintOf(text), text).toBeUndefined();
    expect(isPlainVersion("8.3.1")).toBe(true);
    expect(isPlainVersion("ruby-3.3.5")).toBe(true);
    expect(isPlainVersion("3.3.5p100")).toBe(true);
    expect(isPlainVersion(">=8.3")).toBe(false);
    expect(isPlainVersion("8.3.*")).toBe(false);
    expect(compareVersions(parseVersion("8.10.0")!, parseVersion("8.9.9")!)).toBeGreaterThan(0);
  });
});

const php = (spec: string) => ({ tool: "php", spec });
describe("choosePhp", () => {
  const ONLY = ["8.3.37"];
  it("a folder that names no PHP gives no answer", () => {
    expect(choosePhp([], ONLY)).toBeUndefined();
    expect(choosePhp([{ tool: "ruby", spec: "3.3" }], ONLY)).toBeUndefined();
  });
  it("a constraint the default meets keeps the default (HO-01: composer.json needed 8.3 or later, the image had 8.2)", () => {
    expect(choosePhp([php(">=8.3")], ONLY)).toEqual({ version: "8.3.37", used: "8.3" });
    expect(choosePhp([php("^8.1 || ^8.2 || ^8.3")], ONLY)).toEqual({ version: "8.3.37", used: "8.3" });
  });
  it("a constraint no carried release meets is a refusal in words that name what is offered", () => {
    expect(choosePhp([php(">=8.4")], ONLY)).toEqual({ used: "needs >=8.4", refusal: "needs PHP >=8.4; Rovara offers PHP 8.3" });
    // A caret is a range: the words never name a bound the offered release meets (`^7.4` is not ">=7.4" beside an offered 8.3).
    expect(choosePhp([php("^7.4")], ONLY)?.refusal).toBe("needs PHP >=7.4 <8.0; Rovara offers PHP 8.3");
    expect(choosePhp([php("^7.4 || ^7.2")], ONLY)).toEqual({ used: "needs >=7.4 <8.0 or >=7.2 <8.0", refusal: "needs PHP >=7.4 <8.0 or >=7.2 <8.0; Rovara offers PHP 8.3" });
  });
  it("a pin the machine carries is that PHP; an older one runs on the next carried release up and says so; one above is refused", () => {
    expect(choosePhp([php("8.3.1")], ONLY)).toEqual({ version: "8.3.37", used: "8.3" });
    expect(choosePhp([php("8.2.0")], ONLY)).toEqual({ version: "8.3.37", used: "8.3 instead of 8.2" });
    expect(choosePhp([php("8.2.0"), php("<8.3")], ONLY)?.refusal).toBe("needs PHP <8.3; Rovara offers PHP 8.3");
    expect(choosePhp([php("8.4.0")], ONLY)?.refusal).toBe("needs PHP 8.4.0; Rovara offers PHP 8.3");
    // A pin of another major beside a constraint the offered release meets: the pin is what turned it away, and the words say so.
    expect(choosePhp([php("7.4.33"), php(">=7.4")], ONLY)?.refusal).toBe("needs PHP 7.4.33; Rovara offers PHP 8.3");
    expect(choosePhp([php("7.4.33")], ["7.4.33", "8.3.37"])).toEqual({ version: "7.4.33", used: "7.4" });
  });
  it("with several carried releases the default wins when it fits, else the newest that fits", () => {
    const MANY = ["8.2.30", "8.3.37", "8.4.28"];
    expect(choosePhp([php("^8.2")], MANY)).toEqual({ version: "8.3.37", used: "8.3" });
    expect(choosePhp([php(">=8.4")], MANY)).toEqual({ version: "8.4.28", used: "8.4" });
    expect(choosePhp([php("8.2.5")], MANY)).toEqual({ version: "8.2.30", used: "8.2" });
  });
  it("a constraint text it cannot read changes nothing", () => {
    expect(choosePhp([php("latest"), php(">=8.3")], ONLY)).toEqual({ version: "8.3.37", used: "8.3" });
    expect(choosePhp([php("latest")], ONLY)).toEqual({ version: "8.3.37", used: "8.3" });
  });
});

const ruby = (spec: string) => ({ tool: "ruby", spec });
describe("chooseRuby", () => {
  const BOTH = ["3.3.14", "3.4.13"];
  it("a pin is met at its minor, with the machine's patch; another minor is refused, never swapped", () => {
    expect(chooseRuby([ruby("3.3.5")], BOTH)).toEqual({ version: "3.3.14", used: "3.3" });
    expect(chooseRuby([ruby("ruby-3.4.1")], BOTH)).toEqual({ version: "3.4.13", used: "3.4" });
    expect(chooseRuby([ruby("3.2.2")], BOTH)).toEqual({ used: "needs 3.2", refusal: "needs Ruby 3.2; Rovara offers Ruby 3.3 and 3.4" });
    expect(chooseRuby([ruby("3.5.0")], BOTH)?.refusal).toBe("needs Ruby 3.5; Rovara offers Ruby 3.3 and 3.4");
  });
  it("constraints keep the default when it fits, else the newest carried that does", () => {
    expect(chooseRuby([ruby(">= 3.1,< 4")], BOTH)).toEqual({ version: "3.4.13", used: "3.4" });
    expect(chooseRuby([ruby("~> 3.3.0")], BOTH)).toEqual({ version: "3.3.14", used: "3.3" });
    expect(chooseRuby([ruby("< 3.3")], BOTH)?.refusal).toBe("needs Ruby < 3.3; Rovara offers Ruby 3.3 and 3.4");
  });
  it("a pin that a constraint of the same file rules out is refused", () => {
    expect(chooseRuby([ruby("3.4.1"), ruby("< 3.4")], BOTH)?.refusal).toBe("needs Ruby 3.4; Rovara offers Ruby 3.3 and 3.4");
  });
  it("a folder that names no Ruby gives no answer", () => { expect(chooseRuby([php("8.3")], BOTH)).toBeUndefined(); });
});

const dotnet = (spec: string) => ({ tool: "dotnet", spec });
describe("chooseDotnet", () => {
  it("a carried major is that SDK; a lower one that a current SDK can run on rolls forward and says so; older or newer is refused", () => {
    expect(chooseDotnet([dotnet("8.0.100")], [8, 9, 10])).toEqual({ major: 8, used: "8" });
    expect(chooseDotnet([dotnet(">=9.0")], [8, 9, 10])).toEqual({ major: 9, used: "9" });
    expect(chooseDotnet([dotnet(">=7.0")], [8, 10])).toEqual({ major: 8, rollForward: true, used: "8 instead of 7" });
    expect(chooseDotnet([dotnet(">=3.1")], [8, 10])?.refusal).toBe("needs .NET 3; Rovara offers .NET 8 and 10");
    expect(chooseDotnet([dotnet(">=11.0")], [8, 10])?.refusal).toBe("needs .NET 11; Rovara offers .NET 8 and 10");
    expect(chooseDotnet([], [10])).toBeUndefined();
  });
});

// ---- the picker

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "agentx-pick-prd-"))); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const put = async (path: string, text: string): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };

const installs: string[] = [];
const store: StoreView = {
  offered: (tool) => (tool === "ruby" ? ["3.3.14"] : tool === "dotnet" ? ["8", "9"] : []),
  root: () => undefined,
  install: (tool, version) => { installs.push(`${tool} ${version}`); return Promise.resolve(version === "9" ? { failed: "the download from builds.dotnet.microsoft.com was blocked" } : { root: `/store/${tool}/${version}` }); },
};
const catalogue: Catalogue = {
  nodeBin: () => undefined, jdks: () => ({}), rustupBin: () => undefined,
  phps: () => ({ "8.3.37": "/img/php/8.3.37" }), rubies: () => ({ "3.4.13": "/img/ruby/3.4.13" }), dotnets: () => ({ 10: "/img/dotnet" }), store,
};
const pick = (cwd = ".") => runtimeFor(root, join(root, cwd), catalogue);

describe("the picker: PHP, Ruby and .NET", () => {
  it("PHP: the default release is recorded and changes nothing; a refused one stops exactly the PHP programs", async () => {
    await put("ok/composer.json", JSON.stringify({ require: { php: ">=8.3" } }));
    await put("old/composer.json", JSON.stringify({ require: { php: ">=8.5" } }));
    expect(await pick("ok")).toEqual({ pathPrefix: [], env: {}, used: { php: "8.3" } });
    const refused = await pick("old");
    expect(refused.used).toEqual({ php: "needs >=8.5" });
    expect(refused.refusals).toEqual(["needs PHP >=8.5; Rovara offers PHP 8.3"]);
    expect(refused.refuse?.("composer install && php artisan test")).toBe("needs PHP >=8.5; Rovara offers PHP 8.3");
    expect(refused.refuse?.("git commit -m 'fix php'")).toBeUndefined();
  });

  it("Ruby: the image's default needs no folder; a Gemfile.lock tells the run to stay on the image's Bundler; another minor comes from the store", async () => {
    await put("a/Gemfile", "ruby '~> 3.4'\n");
    await put("a/Gemfile.lock", "RUBY VERSION\n   ruby 3.4.1p5\n\nBUNDLED WITH\n   2.5.3\n");
    expect(await pick("a")).toEqual({ pathPrefix: [], env: { BUNDLE_VERSION: "system" }, used: { ruby: "3.4" } });
    await put("b/.ruby-version", "3.3.5\n");
    installs.length = 0;
    expect(await pick("b")).toEqual({ pathPrefix: ["/store/ruby/3.3.14/bin"], env: {}, used: { ruby: "3.3" } });
    expect(installs).toEqual(["ruby 3.3.14"]);
    await put("c/.ruby-version", "3.1.4\n");
    expect((await pick("c")).refusals).toEqual(["needs Ruby 3.1; Rovara offers Ruby 3.3 and 3.4"]);
  });

  it(".NET: a store SDK has its folder first on PATH and DOTNET_ROOT; one that cannot be installed is refused in the real words, never replaced", async () => {
    await put("a/global.json", JSON.stringify({ sdk: { version: "8.0.100" } }));
    expect(await pick("a")).toEqual({ pathPrefix: ["/store/dotnet/8"], env: { DOTNET_ROOT: "/store/dotnet/8", DOTNET_MULTILEVEL_LOOKUP: "0" }, used: { dotnet: "8" } });
    await put("b/global.json", JSON.stringify({ sdk: { version: "9.0.100" } }));
    const blocked = await pick("b");
    expect(blocked.used).toEqual({ dotnet: "needs 9" });
    expect(blocked.refusals).toEqual(["needs .NET 9; the download from builds.dotnet.microsoft.com was blocked"]);
    await put("c/global.json", JSON.stringify({ sdk: { version: "10.0.100" } }));
    expect(await pick("c")).toEqual({ pathPrefix: [], env: {}, used: { dotnet: "10" } });
  });

  it(".NET: a project file's target framework selects the SDK (the pattern files of the directory are read)", async () => {
    await put("t/Tests.csproj", "<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>");
    expect((await pick("t")).used).toEqual({ dotnet: "8" });
  });

  it("a repository with none of these files gets nothing", async () => {
    await put("x.txt", "x");
    expect(await pick()).toEqual({ pathPrefix: [], env: {}, used: {} });
  });
});
