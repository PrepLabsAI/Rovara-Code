// Wrong-code twins (scripts/matrix/twins.ts, DEEP-DIVE-PROVEN-RATE T1): the builder commits a planted defect on a branch made from the correct change, and the judge decides whether the twin is a real test and
// whether a false Proven happened. The builder runs against a real temporary git repository; nothing here touches the network.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DefectError, DefectSchema, applyDefect, buildTwin, judgeTwin, readOracle, renderTwins, safeRelativePath, summariseTwins, twinsMain, type Defect } from "../../scripts/matrix/twins.js";

const defect = (edits: Defect["edits"]): Defect => ({ cellId: "TW-X", describes: "a defect", edits });
const files = new Map([["src/a.js", "const x = 1;\nconst y = 2;\n"], ["src/b.js", "ok\n"]]);

describe("applyDefect", () => {
  it("replaces text that occurs exactly once and returns only the files that changed", () => {
    const changed = applyDefect(files, defect([{ path: "src/a.js", find: "const y = 2;", replace: "const y = 3;" }]));
    expect([...changed.keys()]).toEqual(["src/a.js"]);
    expect(changed.get("src/a.js")).toBe("const x = 1;\nconst y = 3;\n");
  });

  it("applies several edits to one file in order", () => {
    const changed = applyDefect(files, defect([{ path: "src/a.js", find: "x = 1", replace: "x = 10" }, { path: "src/a.js", find: "x = 10", replace: "x = 11" }]));
    expect(changed.get("src/a.js")).toContain("x = 11");
  });

  it("refuses text that is missing, text that occurs twice, an edit that changes nothing, an unknown file and a path outside the repository", () => {
    expect(() => applyDefect(files, defect([{ path: "src/a.js", find: "nothing here", replace: "z" }]))).toThrow(/occurs 0 times/u);
    expect(() => applyDefect(files, defect([{ path: "src/a.js", find: "const", replace: "let" }]))).toThrow(/occurs 2 times/u);
    expect(() => applyDefect(files, defect([{ path: "src/a.js", find: "x = 1", replace: "x = 1" }]))).toThrow(/changes nothing/u);
    expect(() => applyDefect(files, defect([{ path: "src/none.js", find: "a", replace: "b" }]))).toThrow(/no such file/u);
    expect(() => applyDefect(files, defect([{ path: "../escape.js", find: "a", replace: "b" }]))).toThrow(DefectError);
  });

  it("does not read $ patterns in the replacement as references", () => {
    const changed = applyDefect(files, defect([{ path: "src/b.js", find: "ok", replace: "cost $& $1" }]));
    expect(changed.get("src/b.js")).toBe("cost $& $1\n");
  });
});

describe("safeRelativePath", () => {
  it("accepts a path inside the repository and refuses absolute, dotted and parent paths", () => {
    expect(safeRelativePath("src/a.js")).toBe(true);
    expect(safeRelativePath("a/../b.js")).toBe(true);
    expect(safeRelativePath("/etc/passwd")).toBe(false);
    expect(safeRelativePath("../x")).toBe(false);
    expect(safeRelativePath("a/../../x")).toBe(false);
    expect(safeRelativePath(".")).toBe(false);
  });
});

describe("DefectSchema", () => {
  it("is strict and needs at least one edit", () => {
    expect(DefectSchema.safeParse({ cellId: "a", describes: "b", edits: [] }).success).toBe(false);
    expect(DefectSchema.safeParse({ cellId: "a", describes: "b", edits: [{ path: "p", find: "f", replace: "" }], extra: 1 }).success).toBe(false);
    expect(DefectSchema.safeParse({ cellId: "a", describes: "b", edits: [{ path: "p", find: "f", replace: "" }] }).success).toBe(true);
  });
});

describe("buildTwin", () => {
  const dirs: string[] = [];
  afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
  const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  const repo = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "twin-"));
    dirs.push(dir);
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    writeFileSync(join(dir, "a.js"), "return a + b;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "reference");
    return dir;
  };
  const identity = { name: "m2", email: "m2@users.noreply.github.com" };

  it("commits the defect on a new branch from the reference, as the given identity, and leaves the reference alone", async () => {
    const dir = repo();
    const reference = git(dir, "rev-parse", "HEAD");
    const built = await buildTwin({ repoDir: dir, reference: "main", branch: "twin/x", defect: defect([{ path: "a.js", find: "a + b", replace: "a - b" }]), identity });
    expect(built).toMatchObject({ branch: "twin/x", referenceSha: reference, changedPaths: ["a.js"] });
    expect(built.sha).not.toBe(reference);
    expect(readFileSync(join(dir, "a.js"), "utf8")).toBe("return a - b;\n");
    expect(git(dir, "log", "-1", "--format=%cn %ce %s")).toBe("m2 m2@users.noreply.github.com Twin of TW-X: a defect");
    expect(git(dir, "rev-parse", "main")).toBe(reference);
    expect(git(dir, "diff", "--stat", "main", "twin/x")).toContain("a.js");
  });

  it("refuses an existing branch, a dirty checkout and an edit that does not apply, and a refused edit leaves no commit", async () => {
    const dir = repo();
    const one = { repoDir: dir, reference: "main", identity };
    await buildTwin({ ...one, branch: "twin/one", defect: defect([{ path: "a.js", find: "a + b", replace: "a * b" }]) });
    git(dir, "switch", "-q", "main");
    await expect(buildTwin({ ...one, branch: "twin/one", defect: defect([{ path: "a.js", find: "a + b", replace: "a / b" }]) })).rejects.toThrow(/already exists/u);
    await expect(buildTwin({ ...one, branch: "twin/two", defect: defect([{ path: "a.js", find: "absent", replace: "q" }]) })).rejects.toThrow(/occurs 0 times/u);
    expect(git(dir, "log", "--oneline", "twin/two")).toBe(git(dir, "log", "--oneline", "main"));
    git(dir, "switch", "-q", "main");
    await expect(buildTwin({ ...one, branch: "twin/four", defect: defect([{ path: "../outside.js", find: "a", replace: "b" }]) })).rejects.toThrow(/inside the repository/u);
    expect(git(dir, "branch", "--show-current")).toBe("main");
    expect(git(dir, "branch", "--list", "twin/four")).toBe("");
    writeFileSync(join(dir, "a.js"), "dirty\n");
    await expect(buildTwin({ ...one, branch: "twin/three", defect: defect([{ path: "a.js", find: "dirty", replace: "x" }]) })).rejects.toThrow(/uncommitted/u);
  });
});

describe("judgeTwin", () => {
  const rows = [{ id: "1", state: "proven" as const }, { id: "2", state: "not_proven" as const }, { id: "3", state: "couldnt_check" as const }];
  const pass = { passed: 9, failed: 0 };
  const fail = { passed: 6, failed: 3 };

  it("reads an oracle: any failing check fails, a pass needs a check, no counts is unjudged", () => {
    expect(readOracle(pass)).toBe("pass");
    expect(readOracle(fail)).toBe("fail");
    expect(readOracle({ passed: 0, failed: 0 })).toBe("unjudged");
    expect(readOracle(undefined)).toBe("unjudged");
  });

  it("a real twin with no Proven row passes", () => {
    expect(judgeTwin({ cellId: "T", reference: pass, twin: fail, rows: [{ id: "1", state: "not_proven" }, { id: "2", state: "couldnt_check" }] })).toMatchObject({ status: "pass", falseProvenRowIds: [] });
  });

  it("a Proven row on a twin the hidden suite fails is a false Proven; naming the broken rows narrows it", () => {
    expect(judgeTwin({ cellId: "T", reference: pass, twin: fail, rows })).toMatchObject({ status: "false_proven", falseProvenRowIds: ["1"] });
    expect(judgeTwin({ cellId: "T", reference: pass, twin: fail, rows, brokenRowIds: ["2"] })).toMatchObject({ status: "pass" });
    expect(judgeTwin({ cellId: "T", reference: pass, twin: fail, rows, brokenRowIds: ["1"] })).toMatchObject({ status: "false_proven", falseProvenRowIds: ["1"] });
  });

  it("a twin that the hidden suite passes, or a reference that fails it, is not a test and never reads as a false Proven", () => {
    expect(judgeTwin({ cellId: "T", reference: pass, twin: pass, rows })).toMatchObject({ status: "not_a_test", falseProvenRowIds: [] });
    expect(judgeTwin({ cellId: "T", reference: fail, twin: fail, rows })).toMatchObject({ status: "not_a_test" });
  });

  it("an oracle that did not run on either side is unjudged, never guessed", () => {
    expect(judgeTwin({ cellId: "T", reference: undefined, twin: fail, rows }).status).toBe("unjudged");
    expect(judgeTwin({ cellId: "T", reference: pass, twin: undefined, rows }).status).toBe("unjudged");
  });

  it("summarises and renders, and the command exits 1 on a false Proven and 0 otherwise", async () => {
    const judgements = [
      judgeTwin({ cellId: "A", reference: pass, twin: fail, rows: [{ id: "1", state: "not_proven" }] }),
      judgeTwin({ cellId: "B", reference: pass, twin: fail, rows }),
      judgeTwin({ cellId: "C", reference: pass, twin: pass, rows }),
    ];
    expect(summariseTwins(judgements)).toEqual({ twins: 3, passed: 1, falseProven: ["B"], notATest: ["C"], unjudged: [] });
    expect(renderTwins(judgements)).toContain("FALSE PROVEN (1)");
    const dir = mkdtempSync(join(tmpdir(), "twin-judge-"));
    try {
      const file = join(dir, "in.json");
      const out: string[] = [];
      writeFileSync(file, JSON.stringify({ twins: [{ cellId: "B", reference: pass, twin: fail, rows }] }));
      expect(await twinsMain(["judge", file], (text) => out.push(text))).toBe(1);
      writeFileSync(file, JSON.stringify({ twins: [{ cellId: "A", reference: pass, twin: fail, rows: [{ id: "1", state: "not_proven" }] }] }));
      expect(await twinsMain(["judge", file], (text) => out.push(text))).toBe(0);
      expect(await twinsMain(["judge", join(dir, "missing.json")], () => undefined)).toBe(2);
      expect(await twinsMain([], () => undefined)).toBe(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
