// The files a TypeScript entry file reaches through its imports, inside this repository (node_modules are covered by package-lock.json).
// Named imports resolve to the file that declares the symbol and each re-export hop on the way, so importing one name from a barrel such as
// @agentx/contracts lists that name's declaring file and the barrel, not the whole package. Type-only imports count: stricter is safe here.
import { relative, resolve, sep } from "node:path";
import ts from "typescript";

export interface ImportClosureOptions {
  /** Absolute repository root. */
  root: string;
  /** Repository-relative entry files. */
  entries: string[];
}

function createProgram(root: string, entries: readonly string[]): ts.Program {
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2023,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    types: [],
    baseUrl: root,
    // Workspace packages resolve to their sources, not to a build output that may not exist.
    paths: { "@agentx/*": ["packages/*/src/index.ts"], "@preplabsai/rovara-code-api": ["packages/code-api/src/index.ts"] },
  };
  return ts.createProgram(entries.map((entry) => resolve(root, entry)), options);
}

export function importClosure({ root, entries }: ImportClosureOptions): string[] {
  const program = createProgram(root, entries);
  const checker = program.getTypeChecker();
  const found = new Set<string>();
  const queue: ts.SourceFile[] = [];

  const inRepo = (file: ts.SourceFile): boolean => {
    if (file.isDeclarationFile) return false;
    const rel = relative(root, file.fileName);
    return !rel.startsWith("..") && !rel.split(sep).includes("node_modules");
  };
  const add = (file: ts.SourceFile | undefined): void => {
    if (file === undefined || !inRepo(file)) return;
    const rel = relative(root, file.fileName).split(sep).join("/");
    if (found.has(rel)) return;
    found.add(rel);
    queue.push(file);
  };
  const moduleFile = (specifier: ts.Expression, from: ts.SourceFile): ts.SourceFile | undefined => {
    const symbol = checker.getSymbolAtLocation(specifier);
    const declared = symbol?.declarations?.[0]?.getSourceFile();
    if (declared !== undefined) return declared;
    const resolved = ts.resolveModuleName((specifier as ts.StringLiteral).text, from.fileName, program.getCompilerOptions(), ts.sys).resolvedModule;
    return resolved === undefined ? undefined : program.getSourceFile(resolved.resolvedFileName);
  };
  const addAliasChain = (symbol: ts.Symbol | undefined): void => {
    let current = symbol;
    for (let hops = 0; current !== undefined && hops < 50; hops += 1) {
      for (const declaration of current.declarations ?? []) add(declaration.getSourceFile());
      if ((current.flags & ts.SymbolFlags.Alias) === 0) return;
      current = checker.getImmediateAliasedSymbol(current);
    }
  };
  for (const entry of entries) add(program.getSourceFile(resolve(root, entry)));
  while (queue.length > 0) {
    const file = queue.pop()!;
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        const target = moduleFile(node.moduleSpecifier, file);
        if (target === undefined && ts.isStringLiteral(node.moduleSpecifier) && /^\./u.test(node.moduleSpecifier.text)) {
          throw new Error(`${relative(root, file.fileName)}: cannot resolve ${node.moduleSpecifier.text}`);
        }
        const bindings = node.importClause?.namedBindings;
        if (bindings !== undefined && ts.isNamedImports(bindings) && node.importClause?.name === undefined) {
          add(target);
          for (const element of bindings.elements) addAliasChain(checker.getSymbolAtLocation(element.name));
        } else {
          add(target);
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] !== undefined) {
        add(moduleFile(node.arguments[0], file));
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return [...found].sort();
}
