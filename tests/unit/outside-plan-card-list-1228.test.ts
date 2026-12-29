// OP-ROWS 1228, item 1: "Changed N files the plan did not name" was false in 23 of 23 real runs. The comparison read the plan's cited and mentioned paths (never `filesChanged`, the list the approval card shows), and a plan path
// is `repo/<name>/src/a.ts` while the worker's and the host's diff paths are the repository's own (`src/a.ts`). It now reads the card's list, per repository. A file that is really outside the plan is still named; a file the plan only cites is not planned.
import { describe, expect, it, vi } from "vitest";
import type { PlanDocument } from "@agentx/contracts";
import { outsidePlanCodeFiles, outsidePlanFilesOfBuild, plannedPathsOf } from "../../packages/broker/src/core/build-step/tier-checks.js";
import { planDocument } from "../support/plan-documents.js";

const answers = vi.hoisted((): { loaded: unknown } => ({ loaded: undefined }));
vi.mock("../../packages/broker/src/developer/plan-document-reader.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  loadWorkflowDocument: async () => answers.loaded,
}));

const artifact = { id: "plan-1", type: "plan", version: 1, sha256: "f".repeat(64), producer: "planner", objectKey: "plans/plan-1.md", createdAt: "2026-12-28T12:00:00.000Z" };
const workflow = { artifacts: [artifact], flow: undefined } as never;
const task = { requestText: undefined } as never;
const deps = { artifacts: {} } as never;

const structured = (plan: Partial<PlanDocument>): void => { answers.loaded = { format: "structured", artifact, plan: planDocument(plan), markdown: "" }; };
/** The plan's cited code is `payments/src/charge.ts` (the fixture's claim evidence): cited, never planned. */
const outside = async (files: Array<{ path: string; repository?: string; previousPath?: string }>): Promise<string[] | undefined> => outsidePlanFilesOfBuild(deps, task, workflow, { files });

describe("the plan's files are the card's list, read per repository", () => {
  it("a plan path with the repository's workspace folder covers the repository's own path (the false sentence of 23 of 23 real runs)", async () => {
    structured({ filesChanged: ["repo/demo/src/a.ts", "repo/demo/src/b.ts"] });
    expect(await outside([{ path: "src/a.ts", repository: "demo" }, { path: "src/b.ts", repository: "demo" }])).toEqual([]);
    expect(await outside([{ path: "src/a.ts" }])).toEqual([]);
    structured({ filesChanged: ["src/a.ts"] });
    expect(await outside([{ path: "src/a.ts", repository: "demo" }])).toEqual([]);
    // The host may call the repository `owner/name`: it is the plan's `repo/name/`.
    structured({ filesChanged: ["repo/alpha/src/a.ts", "repo/beta/src/b.ts"] });
    expect(await outside([{ path: "src/a.ts", repository: "org/alpha" }])).toEqual([]);
    expect(await outside([{ path: "src/a.ts", repository: "org/beta" }])).toEqual(["src/a.ts"]);
  });

  it("a file that is really outside the plan is still named, with the planned ones beside it", async () => {
    structured({ filesChanged: ["repo/demo/src/a.ts"] });
    expect(await outside([{ path: "src/a.ts", repository: "demo" }, { path: "src/extra.ts", repository: "demo" }])).toEqual(["src/extra.ts"]);
  });

  it("a file the plan only cites as evidence is not planned", async () => {
    structured({ filesChanged: ["repo/demo/src/a.ts"] });
    expect(await outside([{ path: "payments/src/charge.ts", repository: "demo" }])).toEqual(["payments/src/charge.ts"]);
  });

  it("a file planned in one repository never covers the same path in another", async () => {
    structured({ filesChanged: ["repo/alpha/src/x.ts"] });
    expect(await outside([{ path: "src/x.ts", repository: "alpha" }])).toEqual([]);
    expect(await outside([{ path: "src/x.ts", repository: "beta" }])).toEqual(["src/x.ts"]);
    expect(await outside([{ path: "src/x.ts", repository: "alpha" }, { path: "src/x.ts", repository: "beta" }])).toEqual(["src/x.ts"]);
    // The same plan in a change that touches only the repository it names: covered whatever other repositories the project has.
    structured({ filesChanged: ["repo/alpha/src/x.ts", "repo/beta/src/y.ts"] });
    expect(await outside([{ path: "src/x.ts", repository: "alpha" }, { path: "src/y.ts", repository: "beta" }])).toEqual([]);
    expect(await outside([{ path: "src/y.ts", repository: "alpha" }, { path: "src/x.ts", repository: "beta" }])).toEqual(["src/y.ts", "src/x.ts"]);
  });

  it("an unprefixed plan path does not cover a file when the change spans several repositories (it cannot say which one it means)", async () => {
    structured({ filesChanged: ["src/a.ts"] });
    expect(await outside([{ path: "src/a.ts", repository: "alpha" }, { path: "lib/b.ts", repository: "beta" }])).toEqual(["src/a.ts", "lib/b.ts"]);
    expect(await outside([{ path: "src/a.ts", repository: "alpha" }])).toEqual([]);
  });

  it("a plan without filesChanged is read as the card reads it (what its claims and work items change, never what it keeps)", async () => {
    structured({ filesChanged: undefined, claims: [{ id: "1", text: "Edit src/a.ts so a timeout is retried." }], notChanging: ["src/keep.ts stays as it is."] });
    expect(await outside([{ path: "src/a.ts" }])).toEqual([]);
    expect(await outside([{ path: "src/keep.ts" }])).toEqual(["src/keep.ts"]);
  });

  it("a Markdown plan is read as the card reads it: the paths its words name, tidied", async () => {
    answers.loaded = { format: "markdown", artifact, markdown: "This change edits repo/demo/src/a.ts and src/b.ts." };
    expect(await outside([{ path: "src/a.ts", repository: "demo" }, { path: "src/b.ts", repository: "demo" }, { path: "src/c.ts", repository: "demo" }])).toEqual(["src/c.ts"]);
  });

  it("a file the request or Understand's reading names is planned too, and only that file", async () => {
    structured({ filesChanged: ["repo/demo/src/a.ts"] });
    const changed = { files: ["src/a.ts", "src/asked.ts", "src/understood.ts", "src/extra.ts"].map((path) => ({ path, repository: "demo" })) };
    const asked = { requestText: "Please also fix src/asked.ts." } as never;
    expect(await outsidePlanFilesOfBuild(deps, asked, workflow, changed)).toEqual(["src/understood.ts", "src/extra.ts"]);
    const understood = { artifacts: [artifact], flow: undefined, intent: { assessment: { kind: "ready", restatement: "Fix src/understood.ts.", assumptions: [] } } } as never;
    expect(await outsidePlanFilesOfBuild(deps, asked, understood, changed)).toEqual(["src/extra.ts"]);
  });

  it("a plan that cannot be read says nothing (never guessed)", async () => {
    answers.loaded = undefined;
    expect(await outside([{ path: "src/a.ts" }])).toBeUndefined();
  });

  it("the planned list keeps each file's repository, one entry per planned file", async () => {
    structured({ filesChanged: ["repo/alpha/src/x.ts", "repo/beta/src/y.ts", "src/z.ts"] });
    expect(await plannedPathsOf(deps, workflow, undefined)).toEqual(["repo/alpha/src/x.ts", "repo/beta/src/y.ts", "src/z.ts"]);
  });
});

describe("what a plan covers", () => {
  const planned = ["repo/demo/src/lib/", "repo/demo/src/**/*.ts", "repo/demo/package.json", "repo/demo/src/old.ts"];
  const files = (...paths: string[]) => paths.map((path) => ({ path, repository: "demo" }));

  it("a folder entry covers everything under it, a glob covers what it matches, a manifest covers its lock file", () => {
    expect(outsidePlanCodeFiles(planned, files("src/lib/deep/x.py", "src/app/y.ts", "package-lock.json"), false)).toEqual([]);
    expect(outsidePlanCodeFiles(planned, files("src/app/y.js", "docs/z.py"), false)).toEqual(["src/app/y.js", "docs/z.py"]);
  });

  it("one `*` stays inside its folder: a file in a deeper folder is still named", () => {
    expect(outsidePlanCodeFiles(["repo/demo/src/*.ts"], files("src/a.ts", "src/deep/b.ts"), false)).toEqual(["src/deep/b.ts"]);
    expect(outsidePlanCodeFiles(["repo/demo/packages/*/index.ts"], files("packages/web/index.ts", "packages/web/src/index.ts"), false)).toEqual(["packages/web/src/index.ts"]);
  });

  it("a glob matches the whole path, never a part of it: a longer path on either side is still named", () => {
    expect(outsidePlanCodeFiles(["repo/demo/src/*.ts"], files("src/a.ts", "other/src/a.ts"), false)).toEqual(["other/src/a.ts"]);
    expect(outsidePlanCodeFiles(["repo/demo/src/*.ts"], files("src/a.ts", "src/a.tsx"), false)).toEqual(["src/a.tsx"]);
  });

  it("a glob of nothing but wildcards covers nothing", () => {
    expect(outsidePlanCodeFiles(["repo/demo/**/*", "repo/demo/*"], files("src/a.ts"), false)).toEqual(["src/a.ts"]);
  });

  it("a lock file is covered only by a manifest of the same repository's folder", () => {
    expect(outsidePlanCodeFiles(["repo/alpha/package.json"], [{ path: "package-lock.json", repository: "beta" }, { path: "package-lock.json", repository: "alpha" }], false)).toEqual(["package-lock.json"]);
  });

  it("a rename is named by its new path unless the plan names it; the old path is never named", () => {
    expect(outsidePlanCodeFiles(["repo/demo/src/old.ts"], [{ path: "src/new.ts", previousPath: "src/old.ts", repository: "demo" }], false)).toEqual(["src/new.ts"]);
    expect(outsidePlanCodeFiles(["repo/demo/src/new.ts"], [{ path: "src/new.ts", previousPath: "src/old.ts", repository: "demo" }], false)).toEqual([]);
  });

  it("a generated file the plan does not name is named; a document and a test beside a planned file are not", () => {
    expect(outsidePlanCodeFiles(["repo/demo/src/a.ts"], files("dist/bundle.js", "README.md", "src/a.test.ts"), false)).toEqual(["dist/bundle.js"]);
    // In a change planned as documents only, a test is named too.
    expect(outsidePlanCodeFiles(["repo/demo/src/a.ts"], files("src/a.test.ts"), true)).toEqual(["src/a.test.ts"]);
  });
});

describe("no file gets covered by a wrong match", () => {
  it("property: with prefixed plan paths, a code file is outside exactly when its own repository's plan does not list it", () => {
    const repositories = ["alpha", "beta", "gamma"];
    const paths = ["src/a.ts", "src/b.ts", "lib/c.py", "a.ts"];
    let seed = 1228;
    const next = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let round = 0; round < 300; round += 1) {
      const everything = repositories.flatMap((repository) => paths.map((path) => ({ repository, path })));
      const planned = everything.filter(() => next() < 0.4);
      const changed = everything.filter(() => next() < 0.4);
      const plan = planned.map((file) => `repo/${file.repository}/${file.path}`);
      const expected = [...new Set(changed.filter((file) => !planned.some((entry) => entry.repository === file.repository && entry.path === file.path)).map((file) => file.path))];
      expect(outsidePlanCodeFiles(plan, changed, false).sort(), JSON.stringify({ plan, changed })).toEqual(expected.sort());
    }
  });
});
