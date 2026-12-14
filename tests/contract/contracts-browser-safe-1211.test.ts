// ONE-PLAN 1210 mocks lane: Cloud's browser contracts entry shims these modules of Code's contracts (the plan card, the merge rules, the proof record) and checks that their whole import graph holds no Node built-in. The
// early contract commit made plan-one-screen.ts import the plan document's module (for the no-check kinds), which reaches node:crypto: Cloud's check failed, Code's did not. This is Code's side of that check, so it fails here first.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = path.join(process.cwd(), "packages/contracts/src");
/** The modules the browser reads and that the lane added to (each must stay free of Node built-ins, the TypeScript compiler and the Node-only plan document). */
const BROWSER_MODULES = ["plan-one-screen", "plan-no-check-kinds", "merge-proof-rules", "proof-record", "task-view-action", "typed-stop", "tolerant-read", "merge-messages", "merge-ask", "task-view", "task-view-core"];

/** The specifiers a module loads at run time: type-only imports and exports are erased by the compiler (the browser bundle and Cloud's check read the built files), so they are not edges. */
function runtimeImports(source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const allTypes = clause !== undefined && (clause.isTypeOnly || (clause.name === undefined && named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((element) => element.isTypeOnly)));
      if (!allTypes) found.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly) found.push(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) found.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true));
  return found;
}

/** Every module the given one reaches by a relative import that survives compilation, with the offenders found on the way. */
function walk(name: string, seen = new Map<string, string[]>()): Map<string, string[]> {
  if (seen.has(name)) return seen;
  const file = path.join(SRC, `${name}.ts`);
  const offenders: string[] = [];
  seen.set(name, offenders);
  if (!existsSync(file)) return seen;
  for (const specifier of runtimeImports(readFileSync(file, "utf8"))) {
    if (/^(node:|typescript$)/u.test(specifier)) offenders.push(specifier);
    else if (specifier.startsWith(".")) walk(path.posix.normalize(path.posix.join(path.posix.dirname(name), specifier)).replace(/\.js$/u, ""), seen);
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
  it("merge-ask reads the merge words from the import-free module, not from rovara-code (which reaches evidence, evals and node:crypto)", () => {
    expect([...walk("merge-ask").keys()]).not.toContain("rovara-code");
    expect(walk("merge-messages").size).toBe(1);
  });
  it("rovara-code still serves the merge words, from the one small module", async () => {
    const code = await import("../../packages/contracts/src/rovara-code.js");
    const small = await import("../../packages/contracts/src/merge-messages.js");
    expect(code.MERGE_NOT_READY_MESSAGES).toBe(small.MERGE_NOT_READY_MESSAGES);
    expect(code.CI_STATE_WORDS).toBe(small.CI_STATE_WORDS);
  });
  it("the plan document still serves the kinds, from the one small module", async () => {
    const { NO_CHECK_KINDS } = await import("../../packages/contracts/src/workflow-plan-document.js");
    const small = await import("../../packages/contracts/src/plan-no-check-kinds.js");
    expect(NO_CHECK_KINDS).toBe(small.NO_CHECK_KINDS);
  });
});
