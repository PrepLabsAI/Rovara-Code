// The browsers a repository's tests download, from what its manifests list and what its CI runs. The hosts are a fixed list of the vendors' public download addresses; nothing is read from the repository to make one.
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import type { RepositoryReader } from "../reader.js";

type Browser = ScanRepo["browserDownloads"][number];

const HOSTS: Readonly<Record<string, readonly string[]>> = {
  puppeteer: ["storage.googleapis.com", "googlechromelabs.github.io"],
  playwright: ["cdn.playwright.dev", "playwright.download.prss.microsoft.com"],
  cypress: ["download.cypress.io"],
  chromedriver: ["storage.googleapis.com", "chromedriver.storage.googleapis.com"],
  chrome: ["storage.googleapis.com"],
  firefox: ["download.mozilla.org"],
  webdrivermanager: ["storage.googleapis.com", "github.com"],
};
export const browserHosts = (tool: string): readonly string[] => HOSTS[tool] ?? [];

/** package.json dependency names that download a browser on install, and the ones that need a separate step. */
const NODE_PACKAGES: Readonly<Record<string, { tool: string; how: Browser["how"] }>> = {
  puppeteer: { tool: "puppeteer", how: "on_install" }, cypress: { tool: "cypress", how: "on_install" }, chromedriver: { tool: "chromedriver", how: "on_install" },
  playwright: { tool: "playwright", how: "separate_step" }, "@playwright/test": { tool: "playwright", how: "separate_step" },
};
const PYTHON_PACKAGES: Readonly<Record<string, { tool: string; how: Browser["how"] }>> = { playwright: { tool: "playwright", how: "separate_step" }, pyppeteer: { tool: "puppeteer", how: "on_install" } };

export async function readBrowsers(reader: RepositoryReader, folder: string): Promise<Browser[]> {
  const at = (name: string): string => (folder === "." ? name : `${folder}/${name}`);
  const found: Browser[] = [];
  const add = (tool: string, how: Browser["how"], file: string, quote: string): void => {
    if (!found.some((item) => item.tool === tool)) found.push({ tool, how, file, quote: quote.trim().slice(0, 200), hosts: [...browserHosts(tool)] });
  };
  if (reader.paths.includes(at("package.json"))) {
    try {
      const manifest = JSON.parse(await reader.read(at("package.json")) ?? "{}") as Record<string, unknown>;
      for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
        const deps = manifest[section];
        if (deps === null || typeof deps !== "object" || Array.isArray(deps)) continue;
        for (const name of Object.keys(deps)) {
          const known = Object.hasOwn(NODE_PACKAGES, name) ? NODE_PACKAGES[name] : undefined;
          if (known !== undefined) add(known.tool, known.how, at("package.json"), `"${name}"`);
        }
      }
    } catch { /* unreadable manifest: said by the node detector */ }
  }
  for (const name of reader.paths.filter((path) => path.startsWith(folder === "." ? "" : `${folder}/`) && /(?:^|\/)requirements[^/]*\.txt$/u.test(path)).slice(0, 4)) {
    for (const line of (await reader.read(name) ?? "").split("\n").slice(0, 500)) {
      const package_ = /^\s*([A-Za-z0-9_.-]+)/u.exec(line)?.[1]?.toLowerCase();
      const known = package_ !== undefined && Object.hasOwn(PYTHON_PACKAGES, package_) ? PYTHON_PACKAGES[package_] : undefined;
      if (known !== undefined) add(known.tool, known.how, name, line);
    }
  }
  return found;
}
