// The private package sources a repository's own files point at: the NAMES of the hosts and scopes (never a token, never a value). Reuses the contracts' registry parser for npm; pip index lines are read the same way.
import { PUBLIC_PACKAGE_HOSTS, hostOfUrl, parseNpmrc } from "@agentx/contracts";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import type { RepositoryReader } from "../reader.js";

type Registry = ScanRepo["registries"][number];
const PUBLIC_PYTHON = new Set(["pypi.org", "files.pythonhosted.org", "test.pypi.org"]);

type Add = (item: Registry) => void;

async function fromNpmrc(reader: RepositoryReader, file: string, add: Add): Promise<void> {
  if (!reader.paths.includes(file)) return;
  for (const ref of parseNpmrc(await reader.read(file) ?? "", file).refs) if (!PUBLIC_PACKAGE_HOSTS.has(ref.host)) add({ kind: "npm", name: ref.scope === undefined ? ref.host : `${ref.scope} ${ref.host}`, file });
}

async function fromPythonFiles(reader: RepositoryReader, folder: string, add: Add): Promise<void> {
  const at = (name: string): string => (folder === "." ? name : `${folder}/${name}`);
  const files = reader.paths.filter((path) => path === at("pip.conf") || (path.startsWith(folder === "." ? "" : `${folder}/`) && /(?:^|\/)requirements[^/]*\.txt$/u.test(path))).slice(0, 6);
  for (const file of files) {
    for (const line of (await reader.read(file) ?? "").split("\n").slice(0, 500)) {
      const url = /(?:--(?:extra-)?index-url|index-url|extra-index-url)[ =]+(\S+)/u.exec(line)?.[1];
      const host = url === undefined ? undefined : hostOfUrl(url);
      if (host !== undefined && !PUBLIC_PYTHON.has(host)) add({ kind: "pip", name: host, file });
    }
  }
}

export async function readRegistries(reader: RepositoryReader, folder: string): Promise<Registry[]> {
  const found: Registry[] = [];
  const add: Add = (item) => { if (!found.some((other) => other.kind === item.kind && other.name === item.name)) found.push(item); };
  await fromNpmrc(reader, folder === "." ? ".npmrc" : `${folder}/.npmrc`, add);
  await fromPythonFiles(reader, folder, add);
  return found;
}
