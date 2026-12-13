// Owner decision 12-12 (D1): in a markdown document a single-backtick inline code span is text a reader sees, never something a build runs, so `require("./src")` in a README sentence no longer makes the change risky
// (`docs_executes`). Fenced blocks, command lines, doctests and text outside the spans are read exactly as before.
import { describe, expect, it } from "vitest";
import { factKey, tierFromDiff, type ChangeTier } from "../../packages/broker/src/core/decisions/change-tier.js";
import { withPlainEntries } from "../support/tier-entries.js";

const HEAD = "d".repeat(40);
const AT = "2026-12-12T12:00:00.000Z";
const BEFORE = ["# Sample", "", "A small library."];

/** README.md with `added` appended after its existing lines; the head text is known unless `headKnown` is false. */
function tierOf(added: readonly string[], headKnown = true, path = "README.md"): ChangeTier {
  const patch = `@@ -1,3 +1,${String(3 + added.length)} @@\n${BEFORE.map((line) => ` ${line}`).join("\n")}\n${added.map((line) => `+${line}`).join("\n")}`;
  const file = { path, status: "modified" as const, additions: added.length, deletions: 0, patch };
  return tierFromDiff(withPlainEntries({ files: [file], complete: true }), { headSha: HEAD, at: AT, ...(headKnown ? { head: { text: new Map([[factKey(undefined, path), [...BEFORE, ...added].join("\n")]]) } } : {}) });
}
const executes = (tier: ChangeTier): boolean => tier.reasons.some((reason) => reason.code === "docs_executes");

describe("a markdown inline code span is plain text for the change tier", () => {
  it("D1: the README line with an inline `require(\"./src\")` is no longer risky", () => {
    const tier = tierOf(["", "Load it in Node with `require(\"./src\")` and call `start()`."]);
    expect(executes(tier)).toBe(false);
    expect(tier.level).not.toBe("risky");
  });

  it("a fenced sh block that runs code is still risky, even when its command holds backticks", () => {
    expect(executes(tierOf(["", "```sh", "node -e 'require(\"./src\").start()'", "```"]))).toBe(true);
    expect(executes(tierOf(["", "```sh", "node -e `require(\"./src\")`", "```"]))).toBe(true);
    expect(tierOf(["", "```sh", "node -e 'require(\"./src\").start()'", "```"]).level).toBe("risky");
  });

  it("a doctest line and text outside the spans still run", () => {
    expect(executes(tierOf(["", ">>> import os"]))).toBe(true);
    expect(executes(tierOf(["", "Call `start()` after require(\"./src\") loads it."]))).toBe(true);
  });

  it("without the file at the head the blocks cannot be known, so the line is read whole (still risky)", () => {
    expect(executes(tierOf(["", "Load it in Node with `require(\"./src\")`."], false))).toBe(true);
  });
});
