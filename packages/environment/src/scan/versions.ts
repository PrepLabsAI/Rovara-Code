// The tool versions a repository's own files ask for, as written (`^20`, `>=3.10`, `1.22`). Nothing here resolves a version or installs anything: the toolchain lane turns these into what a machine can install.
import type { ScanVersion } from "@preplabsai/rovara-code-api";
import type { RepositoryReader } from "../reader.js";

const SPEC = /^[A-Za-z0-9.^~<>=*+_, -]{1,60}$/u;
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

/** `package.json` engines and volta, `go.mod`, `pyproject.toml` and `global.json`: the manifests that carry a version beside their other content. */
async function fromManifests(text: Text, at: (name: string) => string, add: Add): Promise<void> {
  const goMod = await text("go.mod");
  const go = goMod === undefined ? null : /^go\s+(\d[\w.]*)\s*$/mu.exec(goMod);
  if (go !== null) add("go", go[1]!, at("go.mod"), go[0]);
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
  await fromManifests(text, at, add);
  return found;
}
