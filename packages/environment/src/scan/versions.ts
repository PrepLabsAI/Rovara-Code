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

/** The versions the files of ONE folder name. `folder` is "." for the repository's top. */
export async function readVersions(reader: RepositoryReader, folder: string): Promise<ScanVersion[]> {
  const at = (name: string): string => (folder === "." ? name : `${folder}/${name}`);
  const found: ScanVersion[] = [];
  const add = (tool: string, spec: string, file: string, quote: string): void => {
    const clean = spec.trim().replace(/^v(?=\d)/u, "").replace(/^["']|["']$/gu, "");
    if (SPEC.test(clean)) found.push({ tool, spec: clean, folder, source: { kind: "scan", file, quote: quote.trim().slice(0, 200) } });
  };
  const textOf = async (name: string): Promise<string | undefined> => (reader.paths.includes(at(name)) ? reader.read(at(name)) : undefined);
  for (const [name, tool] of SINGLE) {
    const text = await textOf(name);
    const first = text === undefined ? undefined : firstLine(text);
    if (first !== undefined) add(tool, first.text, at(name), first.text);
  }
  const toolVersions = await textOf(".tool-versions");
  if (toolVersions !== undefined) {
    for (const line of toolVersions.split("\n").slice(0, 60)) {
      const [name = "", version = ""] = line.trim().split(/\s+/u);
      if (TOOL_NAMES[name] !== undefined && version !== "" && !line.trim().startsWith("#")) add(TOOL_NAMES[name], version, at(".tool-versions"), line);
    }
  }
  for (const name of ["mise.toml", ".mise.toml"]) {
    const text = await textOf(name);
    if (text === undefined) continue;
    let inTools = false;
    for (const line of text.split("\n").slice(0, 200)) {
      if (/^\[/u.test(line.trim())) { inTools = /^\[tools\]/u.test(line.trim()); continue; }
      const match = inTools ? /^\s*([A-Za-z-]+)\s*=\s*["']?([^"'\s#]+)/u.exec(line) : null;
      if (match !== null && TOOL_NAMES[match[1]!] !== undefined) add(TOOL_NAMES[match[1]!]!, match[2]!, at(name), line);
    }
  }
  const toolchain = await textOf("rust-toolchain.toml") ?? await textOf("rust-toolchain");
  if (toolchain !== undefined) {
    const channel = /^\s*channel\s*=\s*["']([^"']+)["']/mu.exec(toolchain);
    const plain = channel === null ? firstLine(toolchain) : undefined;
    const file = reader.paths.includes(at("rust-toolchain.toml")) ? at("rust-toolchain.toml") : at("rust-toolchain");
    if (channel !== null) add("rust", channel[1]!, file, channel[0]);
    else if (plain !== undefined && !plain.text.includes("[")) add("rust", plain.text, file, plain.text);
  }
  const goMod = await textOf("go.mod");
  const go = goMod === undefined ? null : /^go\s+(\d[\w.]*)\s*$/mu.exec(goMod);
  if (go !== null) add("go", go[1]!, at("go.mod"), go[0]);
  const pkg = await textOf("package.json");
  if (pkg !== undefined) {
    try {
      const parsed = JSON.parse(pkg) as { engines?: { node?: unknown }; volta?: { node?: unknown } };
      if (typeof parsed.engines?.node === "string") add("node", parsed.engines.node, at("package.json"), `"node": "${parsed.engines.node}"`);
      else if (typeof parsed.volta?.node === "string") add("node", parsed.volta.node, at("package.json"), `"node": "${parsed.volta.node}"`);
    } catch { /* an unreadable package.json is said elsewhere */ }
  }
  const pyproject = await textOf("pyproject.toml");
  const python = pyproject === undefined ? null : /^\s*requires-python\s*=\s*["']([^"']+)["']/mu.exec(pyproject);
  if (python !== null) add("python", python[1]!, at("pyproject.toml"), python[0]);
  const globalJson = await textOf("global.json");
  if (globalJson !== undefined) {
    try {
      const sdk = (JSON.parse(globalJson) as { sdk?: { version?: unknown } }).sdk?.version;
      if (typeof sdk === "string") add("dotnet", sdk, at("global.json"), `"version": "${sdk}"`);
    } catch { /* unreadable */ }
  }
  return found;
}
