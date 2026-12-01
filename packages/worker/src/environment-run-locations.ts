// The places a repository's own files name that a person may want in every task's prompt (SESSION-2): knowledge, rules, skills, specs and runbooks, and the NAMES of the tool servers a repository's config lists. Plain code over the
// clones (`setup-scan.ts`: never follows a link, reads little, never connects or runs anything), no AI. They are only FOUND: the run reports them and nothing writes them anywhere.
import { scanRepositories } from "./environment-scan.js";

export interface PromptLocationItem { repo: string; kind: "rule" | "skill" | "spec" | "runbook" | "keyDoc" | "mcp_server"; path?: string; name?: string }

const KNOWLEDGE_KINDS: ReadonlySet<string> = new Set(["rule", "skill", "spec", "runbook", "keyDoc"]);
/** The most places one run reports. */
export const LOCATIONS_REPORTED_MAX = 40;

/** What each repository holds, found in its clone (each one looked at as if it were the project's only repository, so its own rules and knowledge folders are read). Never throws: a repository that cannot be read adds nothing. */
export async function findPromptLocations(rootPath: string, repositories: ReadonlyArray<{ name: string; path: string }>): Promise<PromptLocationItem[]> {
  const found: PromptLocationItem[] = [];
  for (const repository of repositories) {
    const scan = await scanRepositories(rootPath, [repository]).catch(() => undefined);
    if (scan === undefined) continue;
    for (const entry of scan.knowledge as Array<{ path?: unknown; kind?: unknown }>) {
      if (typeof entry.path === "string" && typeof entry.kind === "string" && KNOWLEDGE_KINDS.has(entry.kind)) found.push({ repo: repository.name, kind: entry.kind as PromptLocationItem["kind"], path: entry.path });
    }
    for (const entry of scan.sources as Array<{ name?: unknown; foundIn?: unknown }>) {
      if (entry.foundIn === "mcp_config" && typeof entry.name === "string") found.push({ repo: repository.name, kind: "mcp_server", name: entry.name });
    }
  }
  return found.slice(0, LOCATIONS_REPORTED_MAX);
}
