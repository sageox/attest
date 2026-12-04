// Parses with the TypeScript compiler rather than a regex: a specifier inside a
// comment, a template literal or a string is not a dependency (`src/cli/init.ts`
// emits whole scaffold files as template literals).

import ts from "typescript";

/**
 * `includeTypeOnly`: whether specifiers the compiler erases count as edges.
 * Guards proving what loads in a process exclude them; the CLI public-seam
 * check includes them, because a type reaching a deep internal module still
 * freezes a non-public shape.
 */
export interface SpecifierOptions {
  includeTypeOnly: boolean;
  /** Whether literal dynamic `import("x")` calls count as edges (default
   *  true). A guard proving what loads eagerly at boot excludes them. */
  includeDynamic?: boolean;
}

// Erased only when every binding is type-only. One value binding
// (`import { type A, b }`) or a side-effect import loads the module at runtime.
function importIsErased(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (clause === undefined) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name !== undefined) return false;
  const bindings = clause.namedBindings;
  if (bindings === undefined || ts.isNamespaceImport(bindings)) return false;
  return bindings.elements.length > 0 && bindings.elements.every((e) => e.isTypeOnly);
}

function exportIsErased(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  if (clause === undefined || !ts.isNamedExports(clause)) return false;
  return clause.elements.length > 0 && clause.elements.every((e) => e.isTypeOnly);
}

function isDynamicImportCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

// A dynamic import with a computed specifier has no literal and is skipped.
// The type-position `import("x").T` appears only under `includeTypeOnly`.
export function importSpecifiers(source: string, opts: SpecifierOptions): string[] {
  const parsed = ts.createSourceFile(
    "source-scan.ts",
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ false,
    ts.ScriptKind.TS,
  );
  const out: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (opts.includeTypeOnly || !importIsErased(node)) out.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (opts.includeTypeOnly || !exportIsErased(node)) out.push(node.moduleSpecifier.text);
    } else if (isDynamicImportCall(node)) {
      const arg = node.arguments[0];
      if ((opts.includeDynamic ?? true) && arg !== undefined && ts.isStringLiteral(arg)) {
        out.push(arg.text);
      }
    } else if (
      opts.includeTypeOnly &&
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      out.push(node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  };

  ts.forEachChild(parsed, visit);
  return out;
}
