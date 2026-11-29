// The setup scorecard's repositories (tests/setup-eval/repos.json): the shape, the pinned commits and the coverage the plan asks for.
// No network: whether a pin still exists upstream is checked by the operator's runner before a pass, not here.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { QUICK_PASS_SIZE, SetupEvalReposFileSchema, quickRepos, type SetupEvalRepo } from "../../scripts/setup-eval/repos.js";

const PATH = "tests/setup-eval/repos.json";
const raw: unknown = JSON.parse(readFileSync(PATH, "utf8"));
const file = SetupEvalReposFileSchema.parse(raw);
const SHA = /^[0-9a-f]{40}$/u;

const entry = (overrides: Partial<SetupEvalRepo> = {}): unknown => ({
  name: "demo-npm", project: "setup-eval-demo-npm", language: "node", manager: "npm", expectedClass: "install_green", quick: false, licence: "MIT",
  repositories: [{ upstream: "owner/demo", commit: "a".repeat(40), fork: "demo" }],
  ...overrides,
});
const fileOf = (...repos: unknown[]): unknown => ({ version: 1, repos });

describe("repos.json", () => {
  it("parses with the strict schema", () => {
    expect(file.version).toBe(1);
    expect(file.repos.length).toBeGreaterThanOrEqual(12);
  });

  it("pins every repository to a full commit sha, never a branch or a tag", () => {
    for (const repo of file.repos) {
      for (const repository of repo.repositories) expect(repository.commit, `${repo.name}/${repository.upstream}`).toMatch(SHA);
    }
  });

  it("has unique names, project names, upstreams and forks", () => {
    const all = (pick: (repo: SetupEvalRepo) => string[]): string[] => file.repos.flatMap(pick);
    for (const values of [all((repo) => [repo.name]), all((repo) => [repo.project]), all((repo) => repo.repositories.map((r) => r.upstream)), all((repo) => repo.repositories.map((r) => r.fork))]) {
      expect(new Set(values).size).toBe(values.length);
    }
  });

  it("covers every package manager and toolchain the plan names", () => {
    const managers = new Set(file.repos.map((repo) => repo.manager));
    for (const manager of ["npm", "yarn", "pnpm", "uv", "poetry", "maven", "gradle", "go", "cargo"]) expect(managers, manager).toContain(manager);
    const classes = new Set(file.repos.map((repo) => repo.expectedClass));
    for (const expected of ["install_green", "needs_toolchain", "needs_chrome", "private_package"]) expect(classes, expected).toContain(expected);
  });

  it("holds one private-package simulation whose patch points a scope at an address that never resolves", () => {
    const privates = file.repos.filter((repo) => repo.expectedClass === "private_package");
    expect(privates).toHaveLength(1);
    const patch = privates[0]!.patch;
    expect(patch).toBeDefined();
    const npmrc = patch!.files.find((patchFile) => patchFile.path === ".npmrc");
    expect(npmrc?.content).toMatch(/^@[a-z0-9-]+:registry=https:\/\/[a-z0-9.-]+\.invalid\/\s*$/mu);
    // The pinned commit is the upstream base; the fork's own commit is only known once the owner has made the patch commit.
    expect(patch!.patchedCommit === null || SHA.test(patch!.patchedCommit)).toBe(true);
  });

  it("holds one project made of two repositories", () => {
    expect(file.repos.filter((repo) => repo.repositories.length === 2)).toHaveLength(1);
    expect(Math.max(...file.repos.map((repo) => repo.repositories.length))).toBe(2);
  });

  it("marks exactly the repositories of the small pass, and the small pass has one that should be green", () => {
    const quick = quickRepos(file.repos);
    expect(quick).toHaveLength(QUICK_PASS_SIZE);
    expect(QUICK_PASS_SIZE).toBe(3);
    expect(quick.some((repo) => repo.expectedClass === "install_green")).toBe(true);
  });

  it("holds no email address", () => {
    expect(readFileSync(PATH, "utf8")).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/u);
  });
});

describe("the schema", () => {
  it("accepts a plain entry", () => {
    expect(SetupEvalReposFileSchema.safeParse(fileOf(entry())).success).toBe(true);
  });

  it.each([
    ["a short sha", entry({ repositories: [{ upstream: "owner/demo", commit: "abc1234", fork: "demo" }] })],
    ["a branch name for a sha", entry({ repositories: [{ upstream: "owner/demo", commit: "main", fork: "demo" }] })],
    ["an upper-case sha", entry({ repositories: [{ upstream: "owner/demo", commit: "A".repeat(40), fork: "demo" }] })],
    ["an unknown expected class", entry({ expectedClass: "works_fine" as never })],
    ["an unknown manager", entry({ manager: "bazel" as never })],
    ["no repository", entry({ repositories: [] })],
    ["three repositories", entry({ repositories: ["a", "b", "c"].map((name) => ({ upstream: `owner/${name}`, commit: "a".repeat(40), fork: name })) })],
    ["an upstream that is not owner/name", entry({ repositories: [{ upstream: "https://github.com/owner/demo", commit: "a".repeat(40), fork: "demo" }] })],
    ["an extra field", { ...(entry() as object), note: "x" }],
  ])("rejects %s", (_label, repo) => {
    expect(SetupEvalReposFileSchema.safeParse(fileOf(repo)).success).toBe(false);
  });

  it("rejects a repeated name", () => {
    expect(SetupEvalReposFileSchema.safeParse(fileOf(entry(), entry({ project: "setup-eval-other", repositories: [{ upstream: "owner/other", commit: "b".repeat(40), fork: "other" }] }))).success).toBe(false);
  });

  it("rejects a repeated fork name across entries", () => {
    expect(SetupEvalReposFileSchema.safeParse(fileOf(entry(), entry({ name: "demo-two", project: "setup-eval-demo-two", repositories: [{ upstream: "owner/other", commit: "b".repeat(40), fork: "demo" }] }))).success).toBe(false);
  });

  it("rejects a patch that is not a private-package entry, and a private-package entry with no patch", () => {
    const patch = { files: [{ path: ".npmrc", content: "@x:registry=https://r.invalid/\n" }], patchedCommit: null };
    expect(SetupEvalReposFileSchema.safeParse(fileOf(entry({ patch }))).success).toBe(false);
    expect(SetupEvalReposFileSchema.safeParse(fileOf(entry({ expectedClass: "private_package" }))).success).toBe(false);
  });

  it("rejects a patch path that climbs out of the repository", () => {
    const patch = { files: [{ path: "../.npmrc", content: "x" }], patchedCommit: null };
    expect(SetupEvalReposFileSchema.safeParse(fileOf(entry({ expectedClass: "private_package", patch } as never))).success).toBe(false);
  });
});
