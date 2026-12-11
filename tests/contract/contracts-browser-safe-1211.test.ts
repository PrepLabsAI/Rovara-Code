// ONE-PLAN 1210 mocks lane: Cloud's browser contracts entry shims these modules of Code's contracts (the plan card, the merge rules, the proof record) and checks that their whole import graph holds no Node built-in. The
// early contract commit made plan-one-screen.ts import the plan document's module (for the no-check kinds), which reaches node:crypto: Cloud's check failed, Code's did not. This is Code's side of that check, so it fails here first.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = path.join(process.cwd(), "packages/contracts/src");
/** The modules the browser reads and that the lane added to (each must stay free of Node built-ins, the TypeScript compiler and the Node-only plan document). */
const BROWSER_MODULES = ["plan-one-screen", "plan-no-check-kinds", "merge-proof-rules", "proof-record", "task-view-action", "typed-stop", "tolerant-read"];

/** Every module the given one reaches by a relative import, with the offenders found on the way. */
function walk(name: string, seen = new Map<string, string[]>()): Map<string, string[]> {
  if (seen.has(name)) return seen;
  const file = path.join(SRC, `${name}.ts`);
  const offenders: string[] = [];
  seen.set(name, offenders);
  if (!existsSync(file)) return seen;
  for (const imported of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
    if (/^(node:|typescript$)/u.test(imported.fileName)) offenders.push(imported.fileName);
    else if (imported.fileName.startsWith(".")) walk(path.posix.normalize(path.posix.join(path.posix.dirname(name), imported.fileName)).replace(/\.js$/u, ""), seen);
  }
  return seen;
}

describe("the contracts modules the browser reads stay free of Node imports", () => {
  for (const name of BROWSER_MODULES) {
    it(`${name}: no module it reaches imports a Node built-in or the compiler`, () => {
      const graph = walk(name);
      const offenders = [...graph].filter(([, found]) => found.length > 0).map(([module, found]) => `${module}: ${found.join(", ")}`);
      expect(offenders).toEqual([]);
    });
  }
  it("the plan card does not reach the plan document (the Node-only module the no-check kinds used to come from)", () => {
    expect([...walk("plan-one-screen").keys()]).not.toContain("workflow-plan-document");
  });
  it("the plan document still serves the kinds, from the one small module", async () => {
    const { NO_CHECK_KINDS } = await import("../../packages/contracts/src/workflow-plan-document.js");
    const small = await import("../../packages/contracts/src/plan-no-check-kinds.js");
    expect(NO_CHECK_KINDS).toBe(small.NO_CHECK_KINDS);
  });
});
