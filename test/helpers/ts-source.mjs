import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"

export const ts = createRequire(new URL("../../ui/package.json", import.meta.url))("typescript")

// Inspect declarations and call sites without loading a browser entry point
// or depending on the quotes, comments or line breaks in its source.
export function sourceFile(name, source = fs.readFileSync(new URL("../../" + name, import.meta.url), "utf8")) {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true)
  const errors = file.parseDiagnostics.map(error => ts.flattenDiagnosticMessageText(error.messageText, "\n"))
  assert.deepEqual(errors, [], name + " must parse")
  return file
}

export function nodes(root, matches) {
  const found = []
  function visit(node) {
    if (matches(node)) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}

export function memberName(node) {
  if (!node) return
  if (ts.isIdentifier(node)) return node.text
  if (ts.isMetaProperty(node)) return ts.tokenToString(node.keywordToken) + "." + node.name.text
  if (ts.isPropertyAccessExpression(node)) {
    const parent = memberName(node.expression)
    if (parent) return parent + "." + node.name.text
  }
}

export function calls(root, name) {
  return nodes(root, node => ts.isCallExpression(node) && memberName(node.expression) === name)
}

export function moduleSurface(file) {
  const imports = new Set()
  const exports = new Map()
  for (const node of file.statements) {
    if (ts.isImportDeclaration(node) && node.importClause) imports.add(node.moduleSpecifier.text)
    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const item of node.exportClause.elements) {
        exports.set(item.name.text, node.isTypeOnly || item.isTypeOnly ? "type" : "value")
      }
    }
    if (!node.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword) ||
        node.modifiers.some(mod => mod.kind === ts.SyntaxKind.DefaultKeyword)) continue
    if (ts.isVariableStatement(node)) {
      for (const { name } of node.declarationList.declarations) {
        if (ts.isIdentifier(name)) exports.set(name.text, "value")
      }
    } else if (node.name && ts.isIdentifier(node.name)) {
      exports.set(node.name.text, ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) ? "type" : "value")
    }
  }
  return { imports, exports }
}
