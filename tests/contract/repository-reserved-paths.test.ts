// A repository's checkout path may not be, or sit inside, a folder Rovara keeps for its own caches (`.agentx-cache`, `.agentx-pkgcache`): the token scan skips those roots, so a repository
// checked out there would go unscanned. Whole path segments are matched, at any position, in any letter case; a look-alike name is a different folder and stays allowed.
import { describe, expect, it } from "vitest";
import {
  AgentXNameSchema, PrepareMetaSchema, RepositoryCheckoutPathSchema, RepositoryDefinitionSchema, RelativeWorkspacePathSchema, RESERVED_CHECKOUT_FOLDER_NAMES,
} from "../../packages/contracts/src/index.js";

const repository = (path: string) => ({ name: "app", url: "https://github.com/acme/app", path, defaultBranch: "main", credentialRef: "git" });
const metaRepository = (path: string) => ({ name: "service-meta", url: "https://github.com/acme/service-meta.git", path, defaultBranch: "main", credentialRef: "github-app" });

const REFUSED = [
  ".agentx-cache", ".agentx-pkgcache",
  // nested: the reserved name as the first, a middle and the last segment
  ".agentx-cache/app", "repo/.agentx-cache", "a/.agentx-pkgcache/b", "repo/app/.agentx-pkgcache",
  // letter case
  ".AGENTX-CACHE", ".Agentx-PkgCache", "repo/.AgentX-Cache/app",
];
const ALLOWED = [
  "app", "repo/app", ".agentx-cache-docs", ".agentx-pkgcache2", "repo/.agentx-cache-docs/app", "agentx-cache", "my.agentx-cache", "x.agentx-pkgcache", "repo/.agentx-cachee",
];

describe("a repository's checkout path and the folders Rovara reserves", () => {
  it("reserves exactly the two cache folders the token scan skips", () => {
    expect([...RESERVED_CHECKOUT_FOLDER_NAMES].sort()).toEqual([".agentx-cache", ".agentx-pkgcache"]);
  });

  it.each(REFUSED)("refuses %s, with a message that names the folder in plain words", (path) => {
    const result = RepositoryCheckoutPathSchema.safeParse(path);
    expect(result.success).toBe(false);
    const message = result.success ? "" : result.error.issues.map((issue) => issue.message).join(" ");
    expect(message).toMatch(/^a repository cannot be checked out in a folder named \.agentx-(pkg)?cache: .*Choose another folder name\.$/u);
    expect(RepositoryDefinitionSchema.safeParse(repository(path)).success).toBe(false);
    expect(PrepareMetaSchema.safeParse({ repository: metaRepository(path), paths: ["AGENTS.md"], commit: "a".repeat(40) }).success).toBe(false);
  });

  it.each(ALLOWED)("still allows %s, a look-alike or an ordinary folder", (path) => {
    expect(RepositoryCheckoutPathSchema.safeParse(path).success).toBe(true);
    expect(RepositoryDefinitionSchema.safeParse(repository(path)).success).toBe(true);
    expect(PrepareMetaSchema.safeParse({ repository: metaRepository(path), paths: ["AGENTS.md"], commit: "a".repeat(40) }).success).toBe(true);
  });

  it("cannot be reached by a repository name: a name is never a dot-folder (a meta file's folder is always repo/<name>)", () => {
    for (const name of RESERVED_CHECKOUT_FOLDER_NAMES) expect(AgentXNameSchema.safeParse(name).success, name).toBe(false);
  });

  it("keeps the old rules: empty, dot and dot-dot segments, absolute and backslash paths are still refused, whatever the folder name", () => {
    for (const path of ["", ".", "a/./b", "a/../b", "/abs", "a\\b", "a//b"]) expect(RepositoryCheckoutPathSchema.safeParse(path).success, path).toBe(false);
  });

  it("names the reserved folder in lower case in the message, whatever case was written", () => {
    const result = RepositoryCheckoutPathSchema.safeParse("repo/.AGENTX-PKGCACHE");
    expect(result.success ? "" : result.error.issues[0]?.message).toContain("named .agentx-pkgcache:");
  });

  it("leaves other workspace paths alone: a command's folder is not a checkout path", () => {
    expect(RelativeWorkspacePathSchema.safeParse(".agentx-cache").success).toBe(true);
  });
});
