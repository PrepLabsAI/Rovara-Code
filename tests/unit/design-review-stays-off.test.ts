// Design review is OFF everywhere until its feature is switched on. The plan check's other ends (`core/design-review/check-ends.ts`) are not wired into `core/plan/check.ts` yet, so a design review that
// reached one of those ends would hang. This holds the switch off: unset or anything but exactly "1" is off, and no file the repository deploys with may set either switch variable.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DESIGN_REVIEW_SWITCH, DESIGN_REVIEW_SWITCH_LOCAL, designReviewEnabled } from "../../packages/broker/src/core/design-review/switch.js";

const ROOT = resolve(import.meta.dirname, "../..");

describe("design review stays off until it is switched on", () => {
  it("is off with no variable, and with any value that is not exactly 1", () => {
    expect(designReviewEnabled({})).toBe(false);
    for (const value of ["", "0", "true", "yes", " 1", "1 ", "on"]) {
      expect(designReviewEnabled({ [DESIGN_REVIEW_SWITCH]: value }), `${DESIGN_REVIEW_SWITCH}=${JSON.stringify(value)}`).toBe(false);
      expect(designReviewEnabled({ [DESIGN_REVIEW_SWITCH_LOCAL]: value }), `${DESIGN_REVIEW_SWITCH_LOCAL}=${JSON.stringify(value)}`).toBe(false);
    }
    expect(designReviewEnabled({ [DESIGN_REVIEW_SWITCH]: "1" }), "the switch itself still works").toBe(true);
  });

  it("is set by no deploy, infrastructure, script, workflow or source file of the repository", () => {
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter((file) => file !== "");
    // Where the names may appear: the switch's own definition, tests (which turn it on in a test world), and documents.
    const allowed = (file: string): boolean => file === "packages/broker/src/core/design-review/switch.ts" || file.startsWith("tests/") || file.startsWith("docs/") || file.endsWith(".md");
    // A line that gives the variable a value (`NAME=`, `NAME:`, `"NAME":`); a read or a comment that names it is not a setting.
    const setting = /(?:DESIGN_REVIEW_ENABLED|ROVARA_DESIGN_REVIEW)["']?\s*[:=]/u;
    const offenders = files.filter((file) => !allowed(file) && /\.(?:ts|tsx|js|mjs|cjs|json|ya?ml|sh|env|toml)$/u.test(file) && setting.test(readFileSync(resolve(ROOT, file), "utf8")));
    expect(offenders).toEqual([]);
  });
});
