// The language matrix (scripts/matrix/language-matrix.ts, DEEP-DIVE-PROVEN-RATE T2): what a complete matrix is, how it expands into trials, and how rows are scored. No repository or task text is fixed in the code.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LANGUAGE_VARIANTS, ManifestSchema, REPOS_PER_LANGUAGE, TASK_KINDS, languageMatrixMain, planLanguageMatrix, renderLanguageScore, scoreLanguageRows, type LanguageRow, type Manifest } from "../../scripts/matrix/language-matrix.js";

const tasks = TASK_KINDS.map((kind) => ({ kind, words: `words for ${kind}` }));
/** A manifest covering every language and runner variant with REPOS_PER_LANGUAGE repositories each. */
function fullManifest(): Manifest {
  const repos: Manifest["repos"] = [];
  for (const [language, variants] of Object.entries(LANGUAGE_VARIANTS)) {
    for (let index = 0; index < Math.max(REPOS_PER_LANGUAGE, variants.length); index += 1) repos.push({ key: `${language}-${String(index)}`, language, variant: variants[index % variants.length] ?? "", tasks });
  }
  return { repos };
}

describe("planLanguageMatrix", () => {
  it("a complete manifest expands to four trials per repository and has no problem", () => {
    const manifest = fullManifest();
    const plan = planLanguageMatrix(manifest);
    expect(plan.problems).toEqual([]);
    expect(plan.trials).toHaveLength(manifest.repos.length * TASK_KINDS.length);
    expect(plan.trials[0]).toMatchObject({ language: "node", task: "new_function" });
  });

  it("names a repository with a missing or repeated task", () => {
    const manifest = fullManifest();
    const first = manifest.repos[0];
    if (first === undefined) throw new Error("no repo");
    first.tasks = [...tasks.slice(1), tasks[1] ?? tasks[0]!];
    const problems = planLanguageMatrix(manifest).problems;
    expect(problems).toContain(`${first.key}: no new_function task`);
    expect(problems).toContain(`${first.key}: refactor_keep task given 2 times`);
  });

  it("names a language with too few repositories, a runner variant nobody covers, and an unknown language or variant", () => {
    const manifest = fullManifest();
    manifest.repos = manifest.repos.filter((repo) => !(repo.language === "java" && repo.variant === "gradle-kotlin"));
    manifest.repos = manifest.repos.filter((repo) => repo.language !== "ruby" || repo.key === "ruby-0");
    manifest.repos.push({ key: "x1", language: "cobol", variant: "x", tasks }, { key: "x2", language: "go", variant: "bazel", tasks });
    const problems = planLanguageMatrix(manifest).problems;
    expect(problems).toContain("java: no repository for the gradle-kotlin runner");
    expect(problems).toContain("ruby: 1 repositories, 3 needed");
    expect(problems).toContain("x1: unknown language cobol");
    expect(problems).toContain("x2: unknown go runner variant bazel");
  });

  it("the manifest is strict: an extra field or an unknown task kind is refused", () => {
    expect(ManifestSchema.safeParse({ repos: [{ key: "a", language: "go", variant: "go test", tasks: [], extra: 1 }] }).success).toBe(false);
    expect(ManifestSchema.safeParse({ repos: [{ key: "a", language: "go", variant: "go test", tasks: [{ kind: "other", words: "w" }] }] }).success).toBe(false);
  });
});

describe("scoreLanguageRows", () => {
  const row = (language: string, task: LanguageRow["task"], state: LanguageRow["state"], cause?: LanguageRow["cause"]): LanguageRow => ({ language, repo: `${language}-0`, task, rowId: "1", state, ...(cause === undefined ? {} : { cause }) });

  it("tallies per language and per task kind, with the proven rate of each", () => {
    const score = scoreLanguageRows([row("go", "new_function", "proven"), row("go", "refactor_keep", "not_proven"), row("rust", "new_function", "proven"), row("rust", "endpoint_404", "couldnt_check", "C6")]);
    expect(score.perLanguage["go"]).toEqual({ proven: 1, notProven: 1, couldntCheck: 0, rows: 2, provenRate: 0.5 });
    expect(score.perLanguage["rust"]).toMatchObject({ rows: 2, couldntCheck: 1 });
    expect(score.perTask["new_function"]).toMatchObject({ rows: 2, proven: 2, provenRate: 1 });
    expect(score.pass).toBe(true);
  });

  it("a Couldn't check caused by the toolchain (C1) or the environment (C10) fails the matrix; other causes and other states do not", () => {
    expect(scoreLanguageRows([row("php", "new_function", "couldnt_check", "C1")])).toMatchObject({ pass: false });
    expect(scoreLanguageRows([row("python", "new_function", "couldnt_check", "C10")]).toolchainCouldntCheck).toHaveLength(1);
    expect(scoreLanguageRows([row("php", "new_function", "not_proven", "C1")]).pass).toBe(true);
    expect(scoreLanguageRows([row("php", "new_function", "couldnt_check", "C6")]).pass).toBe(true);
  });

  it("a Couldn't check with no cause recorded fails the matrix: its cause is unknown, so it is never ruled out as toolchain or environment", () => {
    const score = scoreLanguageRows([row("php", "new_function", "couldnt_check")]);
    expect(score.pass).toBe(false);
    expect(score.unattributedCouldntCheck).toHaveLength(1);
    expect(renderLanguageScore(score)).toContain("Couldn't check with no cause recorded: 1 (must be 0) php/php-0/new_function");
    expect(scoreLanguageRows([row("php", "new_function", "not_proven"), row("php", "refactor_keep", "proven")]).unattributedCouldntCheck).toHaveLength(0);
  });

  it("renders the table and the toolchain line, and the commands exit 0 or 1 by the rule and 2 on a bad file", () => {
    const score = scoreLanguageRows([row("php", "new_function", "couldnt_check", "C1")]);
    expect(renderLanguageScore(score)).toContain("toolchain or environment: 1 (must be 0) php/php-0/new_function");
    const dir = mkdtempSync(join(tmpdir(), "langmx-"));
    try {
      const rows = join(dir, "rows.json");
      const plan = join(dir, "plan.json");
      writeFileSync(rows, JSON.stringify({ rows: [row("php", "new_function", "couldnt_check", "C1")] }));
      expect(languageMatrixMain(["score", rows], () => undefined)).toBe(1);
      writeFileSync(rows, JSON.stringify({ rows: [row("go", "new_function", "proven")] }));
      expect(languageMatrixMain(["score", rows], () => undefined)).toBe(0);
      writeFileSync(plan, JSON.stringify(fullManifest()));
      expect(languageMatrixMain(["plan", plan], () => undefined)).toBe(0);
      writeFileSync(plan, JSON.stringify({ repos: [{ key: "a", language: "go", variant: "go test", tasks }] }));
      expect(languageMatrixMain(["plan", plan], () => undefined)).toBe(1);
      expect(languageMatrixMain(["score", join(dir, "none.json")], () => undefined)).toBe(2);
      expect(languageMatrixMain(["bogus"], () => undefined)).toBe(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
