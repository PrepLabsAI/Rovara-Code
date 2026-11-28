// How many runnable test declarations a test file holds (the journey gate counts its journeys with it).
import ts from "typescript";

/** Counts declarations, not expanded data rows. No test code is imported or evaluated. */
export function countRunnableTests(source: string, fileName = "pinned.test.ts"): number {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names = new Map<string, string>();
  const namespaces = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== "vitest" || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (!element.isTypeOnly) names.set(element.name.text, (element.propertyName ?? element.name).text);
      }
    }
  }

  function callKind(expression: ts.Expression): { kind: string; disabled: boolean } | undefined {
    if (ts.isIdentifier(expression)) {
      const kind = names.get(expression.text);
      return kind ? { kind, disabled: false } : undefined;
    }
    if (ts.isCallExpression(expression) || ts.isTaggedTemplateExpression(expression)) return callKind(ts.isCallExpression(expression) ? expression.expression : expression.tag);
    if (!ts.isPropertyAccessExpression(expression)) return undefined;
    if (ts.isIdentifier(expression.expression) && namespaces.has(expression.expression.text)) return { kind: expression.name.text, disabled: false };
    const parent = callKind(expression.expression);
    if (!parent) return undefined;
    return { kind: parent.kind, disabled: parent.disabled || ["skip", "todo", "skipIf", "runIf"].includes(expression.name.text) };
  }

  let count = 0;
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const info = callKind(node.expression);
      if (info && ["it", "test", "describe"].includes(info.kind)) {
        // A data-table factory has no title/callback pair; only the outer registration counts.
        const callback = node.arguments[1];
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
          if (info.disabled) return;
          if (info.kind !== "describe") {
            if (!ts.isBlock(callback.body) || callback.body.statements.some((statement) => !ts.isEmptyStatement(statement))) count++;
            return;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return count;
}
