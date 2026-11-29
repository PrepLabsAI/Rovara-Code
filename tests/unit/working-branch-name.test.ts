// W-BRANCH: the one function that names a task's pull request branch, and the one pattern that reads it back (the new name and the legacy `agentx/<uuid>` that tasks in flight were stored with).
import { describe, expect, it } from "vitest";
import { EVAL_WRAPPER_BRANCH_PATTERN, GitBranchNameSchema, WORKING_BRANCH_PATTERN, WORKING_BRANCH_SLUG_MAX, isLegacyWorkingBranch, workingBranchName, workingBranchSlug } from "../../packages/contracts/src/index.js";

const OPERATION = "a1b2c3d4-0000-4000-8000-000000000001";

describe("workingBranchName", () => {
  it("is rovara/<short-name>-<first six hex of the operation id>", () => {
    expect(workingBranchName({ title: "Add CSV export", operationId: OPERATION })).toBe("rovara/add-csv-export-a1b2c3");
    expect(workingBranchName({ title: "Fix the login (SSO) redirect!", operationId: "ABCDEF12-0000-4000-8000-000000000001" })).toBe("rovara/fix-the-login-sso-redirect-abcdef");
  });

  it("never leaves the name empty: a title with nothing to say is `task`", () => {
    for (const title of ["", "   ", "!!!", "🚀🚀", "日本語のタイトル", "---"]) expect(workingBranchName({ title, operationId: OPERATION }), JSON.stringify(title)).toBe("rovara/task-a1b2c3");
  });

  it("turns accents into letters and keeps words apart by single hyphens", () => {
    expect(workingBranchSlug("Café déjà  vu — résumé")).toBe("cafe-deja-vu-resume");
    expect(workingBranchSlug("a / b \\ c . d")).toBe("a-b-c-d");
  });

  it("cuts a long title to the short-name limit, never ending in a hyphen", () => {
    const slug = workingBranchSlug(`${"word ".repeat(80)}`);
    expect(slug.length).toBeLessThanOrEqual(WORKING_BRANCH_SLUG_MAX);
    expect(slug.endsWith("-")).toBe(false);
    expect(workingBranchSlug(`${"x".repeat(39)} yyyy`)).toBe("x".repeat(39));
    const name = workingBranchName({ title: "w".repeat(300), operationId: OPERATION });
    expect(name.length).toBeLessThanOrEqual(7 + WORKING_BRANCH_SLUG_MAX + 1 + 6);
    expect(WORKING_BRANCH_PATTERN.test(name)).toBe(true);
  });

  it("is always valid: it matches the pattern, is a branch name the code host's schema takes, and carries nothing a ref cannot (.., @{, .lock, //, a leading dot or hyphen)", () => {
    const titles = ["..", "a..b", "x@{y}", "release.lock", "name.lock", "//evil", "-rf", ".hidden", "%2e%2e", "../../etc/passwd", "ref/with/slashes", "a\u0000b", "a\nb", "UPPER CASE", "tab\there", "x".repeat(500), "😀 smile", "~^:?*[ ]"];
    for (const title of titles) {
      const name = workingBranchName({ title, operationId: OPERATION });
      expect(WORKING_BRANCH_PATTERN.test(name), name).toBe(true);
      expect(GitBranchNameSchema.safeParse(name).success, name).toBe(true);
      for (const bad of ["..", "@{", ".lock", "//", "\\", " "]) expect(name.includes(bad), `${name} has ${bad}`).toBe(false);
    }
  });

  it("an operation id that is not hex still gives a valid name (the first six of its digest), and the same id the same name", () => {
    const name = workingBranchName({ title: "Add CSV export", operationId: "not-a-uuid-at-all" });
    expect(WORKING_BRANCH_PATTERN.test(name)).toBe(true);
    expect(workingBranchName({ title: "Add CSV export", operationId: "not-a-uuid-at-all" })).toBe(name);
  });

  it("is never an eval wrapper's branch, whatever the title says", () => {
    for (const title of ["eval wrapper", "eval-wrapper 0123456789ab", "Eval Wrapper: add the file"]) {
      const name = workingBranchName({ title, operationId: OPERATION });
      expect(name.startsWith("rovara/eval-wrapper-"), name).toBe(false);
      expect(EVAL_WRAPPER_BRANCH_PATTERN.test(name), name).toBe(false);
      expect(WORKING_BRANCH_PATTERN.test(name), name).toBe(true);
    }
  });
});

describe("WORKING_BRANCH_PATTERN", () => {
  it("accepts the new name and the legacy one a task in flight was stored with", () => {
    for (const branch of ["rovara/add-csv-export-a1b2c3", "rovara/task-000000", "rovara/x-abcdef", "agentx/0b7f8a52-6a4c-4c1e-9d0e-0f2a6f1e9c11", "agentx/0B7F8A52-6A4C-4C1E-9D0E-0F2A6F1E9C11"]) expect(WORKING_BRANCH_PATTERN.test(branch), branch).toBe(true);
    expect(isLegacyWorkingBranch("agentx/0b7f8a52-6a4c-4c1e-9d0e-0f2a6f1e9c11")).toBe(true);
    expect(isLegacyWorkingBranch("rovara/add-csv-export-a1b2c3")).toBe(false);
  });

  it("refuses what a branch name must never be", () => {
    for (const branch of [
      "rovara/../x", "rovara/%2e%2e", "rovara/..-abcdef", "rovara/UPPER-abcdef", "rovara/x-abcde", "rovara/x-abcdefg", "rovara/-x-abcdef", "rovara/x--abcdef", "rovara/x-abcdef/y", "rovara/x.lock-abcdef", "rovara/x@{y}-abcdef",
      `rovara/${"s".repeat(41)}-abcdef`, "rovara/eval-wrapper-0123456789ab", "rovara/", "rovara", "agentx/short", "agentx/0b7f8a52-6a4c-4c1e-9d0e-0f2a6f1e9c11/x", "main", "feature/x-abcdef", " rovara/x-abcdef", "rovara/x-abcdef\n",
    ]) expect(WORKING_BRANCH_PATTERN.test(branch), JSON.stringify(branch)).toBe(false);
  });
});
