// The tool versions a repository's own files ask for, as written (`^20`, `>=3.10`, `1.22`). Nothing here resolves a version or installs anything: the version picker (the worker's runtime-select.ts) turns these into what a
// machine can run. This is the ONE reader of version files: the scan, the Setup tab and the picker all take their versions from here.
// Java has two kinds of answer under the one tool name: an exact pin is written `17` (`.java-version`, `.sdkmanrc`, `.tool-versions`, mise, `JavaLanguageVersion.of(17)`) and a level the code needs is written `>=11`
// (`maven.compiler.release`, `sourceCompatibility`). The Gradle wrapper is a `gradle` entry (`6.9`): it limits the newest JDK that can run the build.
import type { ScanVersion } from "@preplabsai/rovara-code-api";
import type { RepositoryReader } from "../reader.js";

const SPEC = /^[A-Za-z0-9.^~<>=!*+_,| -]{1,60}$/u;
const TOOL_NAMES: Readonly<Record<string, string>> = { nodejs: "node", node: "node", python: "python", java: "java", golang: "go", go: "go", rust: "rust", ruby: "ruby", php: "php", "dotnet-core": "dotnet", dotnet: "dotnet" };
const SINGLE: ReadonlyArray<[string, string]> = [[".nvmrc", "node"], [".node-version", "node"], [".python-version", "python"], [".java-version", "java"], [".ruby-version", "ruby"], [".php-version", "php"]];

const firstLine = (text: string): { line: number; text: string } | undefined => {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.trim() !== "" && !line.trim().startsWith("#"));
  return at < 0 ? undefined : { line: at + 1, text: lines[at]!.trim() };
};

type Add = (tool: string, spec: string, file: string, quote: string) => void;
type Text = (name: string) => Promise<string | undefined>;

async function fromSingleFiles(text: Text, at: (name: string) => string, add: Add): Promise<void> {
  for (const [name, tool] of SINGLE) {
    const content = await text(name);
    const first = content === undefined ? undefined : firstLine(content);
    if (first !== undefined) add(tool, first.text, at(name), first.text);
  }
}

async function fromToolVersions(text: Text, at: (name: string) => string, add: Add): Promise<void> {
  const content = await text(".tool-versions");
  for (const line of (content ?? "").split("\n").slice(0, 60)) {
    const [name = "", version = ""] = line.trim().split(/\s+/u);
    const tool = TOOL_NAMES[name];
    if (tool !== undefined && version !== "" && !line.trim().startsWith("#")) add(tool, version, at(".tool-versions"), line);
  }
}

/** The `[tools]` lines of a mise file: `node = "20"`. */
function miseTools(content: string): Array<{ tool: string; spec: string; line: string }> {
  const found: Array<{ tool: string; spec: string; line: string }> = [];
  let inTools = false;
  for (const line of content.split("\n").slice(0, 200)) {
    if (/^\s*\[/u.test(line)) { inTools = /^\s*\[tools\]/u.test(line); continue; }
    const match = inTools ? /^\s*([A-Za-z-]+)\s*=\s*["']?([^"'\s#]+)/u.exec(line) : null;
    const tool = match === null ? undefined : TOOL_NAMES[match[1]!];
    if (match !== null && tool !== undefined) found.push({ tool, spec: match[2]!, line });
  }
  return found;
}

async function fromMise(text: Text, at: (name: string) => string, add: Add): Promise<void> {
  for (const name of ["mise.toml", ".mise.toml"]) for (const item of miseTools((await text(name)) ?? "")) add(item.tool, item.spec, at(name), item.line);
}

async function fromRust(text: Text, at: (name: string) => string, paths: readonly string[], add: Add): Promise<void> {
  const toolchain = await text("rust-toolchain.toml") ?? await text("rust-toolchain");
  if (toolchain === undefined) return;
  const channel = /^\s*channel\s*=\s*["']([^"']+)["']/mu.exec(toolchain);
  const plain = channel === null ? firstLine(toolchain) : undefined;
  const file = paths.includes(at("rust-toolchain.toml")) ? at("rust-toolchain.toml") : at("rust-toolchain");
  if (channel !== null) add("rust", channel[1]!, file, channel[0]);
  else if (plain !== undefined && !plain.text.includes("[")) add("rust", plain.text, file, plain.text);
}

/** `1.8` and `1_8` are Java 8; `11`, `17.0.9-tem` and `temurin-17.0.1` are 11 and 17. The major, or undefined. */
export function javaMajorOf(spec: string): number | undefined {
  const text = spec.trim().replace(/^[<>=]+\s*/u, "").replace(/^(?:[A-Za-z][A-Za-z0-9_]*-)+(?=\d)/u, "").replace(/^(?:VERSION_)/u, "");
  const match = /^(\d{1,3})(?:[._](\d{1,3}))?/u.exec(text);
  if (match === null) return undefined;
  const first = Number(match[1]);
  return first === 1 && match[2] !== undefined ? Number(match[2]) : first;
}

/** The highest `maven.compiler.release|source|target`, `java.version` or `<release>` of a pom, with its line. */
function pomLevel(pom: string): { level: number; line: string } | undefined {
  let best: { level: number; line: string } | undefined;
  for (const match of pom.matchAll(/<(?:maven\.compiler\.(?:release|source|target)|java\.version|release)>\s*([0-9][0-9._]{0,5})\s*</gu)) {
    const level = javaMajorOf(match[1]!);
    if (level !== undefined && (best === undefined || level > best.level)) best = { level, line: match[0] };
  }
  return best;
}

/** A Gradle build's Java: the toolchain it names (a pin) and the source or target level it sets (a level). */
function gradleJava(build: string): { pin?: { major: number; line: string }; level?: { major: number; line: string } } {
  const found: { pin?: { major: number; line: string }; level?: { major: number; line: string } } = {};
  const pin = /(?:JavaLanguageVersion\.of|jvmToolchain)\(\s*(\d{1,3})\s*\)/u.exec(build);
  if (pin !== null) found.pin = { major: Number(pin[1]), line: pin[0] };
  let top: { major: number; line: string } | undefined;
  for (const match of build.matchAll(/(?:sourceCompatibility|targetCompatibility|jvmTarget)\s*=?\s*(?:JavaVersion\.VERSION_)?["']?([0-9][0-9._]{0,5})["']?/gu)) {
    const major = javaMajorOf(match[1]!);
    if (major !== undefined && (top === undefined || major > top.major)) top = { major, line: match[0] };
  }
  if (top !== undefined) found.level = top;
  return found;
}

async function fromJava(text: Text, at: (name: string) => string, add: Add): Promise<void> {
  const sdkman = /^\s*java\s*=\s*(\S+)/mu.exec((await text(".sdkmanrc")) ?? "");
  if (sdkman !== null) add("java", sdkman[1]!, at(".sdkmanrc"), sdkman[0]);
  const pom = await text("pom.xml");
  const level = pom === undefined ? undefined : pomLevel(pom);
  if (level !== undefined) add("java", `>=${String(level.level)}`, at("pom.xml"), level.line);
  for (const name of ["build.gradle", "build.gradle.kts"]) {
    const found = gradleJava((await text(name)) ?? "");
    if (found.pin !== undefined) add("java", String(found.pin.major), at(name), found.pin.line);
    if (found.level !== undefined) add("java", `>=${String(found.level.major)}`, at(name), found.level.line);
  }
  const wrapper = /gradle-(\d{1,2}(?:\.\d{1,2}){0,2})-(?:bin|all)\.zip/u.exec((await text("gradle/wrapper/gradle-wrapper.properties")) ?? "");
  if (wrapper !== null) add("gradle", wrapper[1]!, at("gradle/wrapper/gradle-wrapper.properties"), wrapper[0]);
}

/**
 * PHP, Ruby and .NET (P4): the files these ecosystems keep their version in beside their other content. composer.json's `config.platform.php` is the PHP Composer resolves for (a pin) and `require.php` the constraint the code states (`>=8.3`, `^8.1 || ^8.2`);
 * the Gemfile's `ruby` line is a pin (`3.3.5`) or a constraint (`>= 3.2`, `~> 3.3.0`), and Gemfile.lock's `RUBY VERSION` and `BUNDLED WITH` are what the lock was made with; a .NET project's `TargetFramework(s)` give the runtime its test host starts on.
 * Every value is the file's own words (as everywhere here): the worker's choosers read them (runtime-php.ts, runtime-ruby.ts, runtime-dotnet.ts).
 */
async function fromPhpRubyDotnet(text: Text, at: (name: string) => string, paths: readonly string[], folder: string, add: Add): Promise<void> {
  await fromComposer(text, at, add);
  await fromGemfiles(text, at, add);
  await fromDotnetProjects(text, paths, folder, add);
}

/** composer.json: `config.platform.php` (a pin) and `require.php` (the constraint the code states). */
async function fromComposer(text: Text, at: (name: string) => string, add: Add): Promise<void> {
  const composer = await text("composer.json");
  if (composer === undefined) return;
  try {
    const parsed = JSON.parse(composer) as { require?: { php?: unknown }; config?: { platform?: { php?: unknown } } };
    const platform = parsed.config?.platform?.php;
    if (typeof platform === "string") add("php", platform, at("composer.json"), `"platform": { "php": "${platform}" }`);
    const required = parsed.require?.php;
    if (typeof required === "string") add("php", required, at("composer.json"), `"php": "${required}"`);
  } catch { /* a composer.json that is not JSON names no version */ }
}

/** The Gemfile's `ruby` line, and Gemfile.lock's `RUBY VERSION` and `BUNDLED WITH`. */
async function fromGemfiles(text: Text, at: (name: string) => string, add: Add): Promise<void> {
  const gemfile = await text("Gemfile");
  const rubyLine = gemfile === undefined ? null : /^[ \t]*ruby[ \t]+([^\n#]{1,200})/mu.exec(gemfile);
  if (rubyLine !== null && !/\b(?:file|engine|engine_version)\s*:/u.test(rubyLine[1]!)) {
    const words = [...rubyLine[1]!.matchAll(/["']([^"']{1,30})["']/gu)].map((match) => match[1]!.trim());
    if (words.length > 0) add("ruby", words.join(","), at("Gemfile"), rubyLine[0]);
  }
  const lock = await text("Gemfile.lock");
  const locked = lock === undefined ? null : /^RUBY VERSION\s*\n\s+ruby (\d+\.\d+\.\d+)/mu.exec(lock);
  if (locked !== null) add("ruby", locked[1]!, at("Gemfile.lock"), locked[0].replace(/\s+/gu, " "));
  const bundled = lock === undefined ? null : /^BUNDLED WITH\s*\n\s+(\d+\.\d+\.\d+)/mu.exec(lock);
  if (bundled !== null) add("bundler", bundled[1]!, at("Gemfile.lock"), bundled[0].replace(/\s+/gu, " "));
}

type FrameworkPick = { major: number; minor: number; file: string; line: string };
const higherFramework = (a: FrameworkPick | undefined, b: FrameworkPick | undefined): FrameworkPick | undefined =>
  a === undefined ? b : b === undefined || a.major > b.major || (a.major === b.major && a.minor >= b.minor) ? a : b;

/** The highest `net8.0` / `net10.0` of the project files at this folder's top (a `netstandard` or `net48` library names no runtime the test host starts on). */
async function fromDotnetProjects(text: Text, paths: readonly string[], folder: string, add: Add): Promise<void> {
  let highest: FrameworkPick | undefined;
  for (const name of paths.filter((path) => (folder === "." ? !path.includes("/") : path.startsWith(`${folder}/`) && !path.slice(folder.length + 1).includes("/")) && /\.(?:cs|fs|vb)proj$/u.test(path)).slice(0, 8)) {
    highest = higherFramework(highest, highestFrameworkOf(await text(name.slice(folder === "." ? 0 : folder.length + 1)), name));
  }
  if (highest !== undefined) add("dotnet", `>=${String(highest.major)}.${String(highest.minor)}`, highest.file, highest.line);
}

/** The highest `netX.Y` one project file's `TargetFramework(s)` name (the first of equals kept). */
function highestFrameworkOf(project: string | undefined, file: string): FrameworkPick | undefined {
  let highest: FrameworkPick | undefined;
  for (const frameworks of project?.matchAll(/<TargetFrameworks?>\s*([^<]{1,200}?)\s*</gu) ?? []) {
    for (const framework of frameworks[1]!.split(";")) {
      const found = /^net(\d{1,2})\.(\d{1,2})(?:-[a-z0-9.]+)?$/u.exec(framework.trim());
      if (found !== null) highest = higherFramework(highest, { major: Number(found[1]), minor: Number(found[2]), file, line: frameworks[0] });
    }
  }
  return highest;
}

/** `package.json` engines and volta, `go.mod`, `pyproject.toml` and `global.json`: the manifests that carry a version beside their other content. */
async function fromManifests(text: Text, at: (name: string) => string, add: Add): Promise<void> {
  const goMod = await text("go.mod");
  const go = goMod === undefined ? null : /^go\s+(\d[\w.]*)\s*$/mu.exec(goMod);
  if (go !== null) add("go", go[1]!, at("go.mod"), go[0]);
  // `toolchain go1.22.5`: the Go the module wants its commands run with (the `go` command switches to it when its own is older).
  const toolchain = goMod === undefined ? null : /^toolchain\s+go(\d[\w.]*)\s*$/mu.exec(goMod);
  if (toolchain !== null) add("go", toolchain[1]!, at("go.mod"), toolchain[0]);
  const pyproject = await text("pyproject.toml");
  const python = pyproject === undefined ? null : /^\s*requires-python\s*=\s*["']([^"']+)["']/mu.exec(pyproject);
  if (python !== null) add("python", python[1]!, at("pyproject.toml"), python[0]);
  const json = async (name: string): Promise<Record<string, unknown> | undefined> => {
    try { const parsed: unknown = JSON.parse(await text(name) ?? ""); return typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : undefined; } catch { return undefined; }
  };
  const pkg = await json("package.json") as { engines?: { node?: unknown }; volta?: { node?: unknown } } | undefined;
  const node = typeof pkg?.engines?.node === "string" ? pkg.engines.node : typeof pkg?.volta?.node === "string" ? pkg.volta.node : undefined;
  if (node !== undefined) add("node", node, at("package.json"), `"node": "${node}"`);
  const sdk = ((await json("global.json")) as { sdk?: { version?: unknown } } | undefined)?.sdk?.version;
  if (typeof sdk === "string") add("dotnet", sdk, at("global.json"), `"version": "${sdk}"`);
}

/** The versions the files of ONE folder name. `folder` is "." for the repository's top. */
export async function readVersions(reader: RepositoryReader, folder: string): Promise<ScanVersion[]> {
  const at = (name: string): string => (folder === "." ? name : `${folder}/${name}`);
  const found: ScanVersion[] = [];
  const add: Add = (tool, spec, file, quote) => {
    const clean = spec.trim().replace(/^v(?=\d)/u, "").replace(/^["']|["']$/gu, "");
    if (SPEC.test(clean)) found.push({ tool, spec: clean, folder, source: { kind: "scan", file, quote: quote.trim().slice(0, 200) } });
  };
  const text: Text = async (name) => (reader.paths.includes(at(name)) ? reader.read(at(name)) : undefined);
  await fromSingleFiles(text, at, add);
  await fromToolVersions(text, at, add);
  await fromMise(text, at, add);
  await fromRust(text, at, reader.paths, add);
  await fromJava(text, at, add);
  await fromManifests(text, at, add);
  await fromPhpRubyDotnet(text, at, reader.paths, folder, add);
  return found;
}
