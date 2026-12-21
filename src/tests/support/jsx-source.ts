import { readFileSync } from "node:fs";
import type { JsxAttribute, Node, SourceFile } from "typescript/ast";
import {
  isImportDeclaration,
  isJsxAttribute,
  isJsxElement,
  isJsxExpression,
  isJsxSelfClosingElement,
  isNamedImports,
  isStringLiteral,
} from "typescript/ast/is";
import { parseTsx } from "./ts-parse";

export type JsxNode = { tag: string; attributes: Map<string, string>; children: JsxNode[] };
export type JsxSource = { imports: Map<string, { from: string; name: string }>; elements: JsxNode[] };

function attributeText(attribute: JsxAttribute, source: SourceFile): string {
  const value = attribute.initializer;
  if (!value) return "true";
  if (isStringLiteral(value)) return value.text;
  if (isJsxExpression(value)) return value.expression?.getText(source) ?? "";
  return value.getText(source);
}

function jsxOf(source: SourceFile): JsxSource {
  const imports = new Map<string, { from: string; name: string }>();
  for (const statement of source.statements) {
    if (!isImportDeclaration(statement) || !isStringLiteral(statement.moduleSpecifier)) continue;
    const from = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause?.name) imports.set(clause.name.text, { from, name: "default" });
    const bindings = clause?.namedBindings;
    if (!bindings || !isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      imports.set(element.name.text, { from, name: (element.propertyName ?? element.name).text });
    }
  }
  const elements: JsxNode[] = [];
  const visit = (node: Node, parent: JsxNode | null): void => {
    const opening = isJsxElement(node) ? node.openingElement : isJsxSelfClosingElement(node) ? node : null;
    if (!opening) {
      node.forEachChild((child) => visit(child, parent));
      return;
    }
    const element: JsxNode = { tag: opening.tagName.getText(source), attributes: new Map(), children: [] };
    for (const property of opening.attributes.properties) {
      if (isJsxAttribute(property)) element.attributes.set(property.name.getText(source), attributeText(property, source));
    }
    parent?.children.push(element);
    elements.push(element);
    node.forEachChild((child) => visit(child, element));
  };
  visit(source, null);
  return { imports, elements };
}

export async function readJsx(file: string): Promise<JsxSource> {
  return jsxOf(await parseTsx(readFileSync(file, "utf8"), file));
}

export function importedAs(source: JsxSource, from: string, name = "default"): string | null {
  for (const [local, binding] of source.imports) {
    if (binding.from === from && binding.name === name) return local;
  }
  return null;
}

export function rendersComponent(source: JsxSource, local: string | null): boolean {
  return local !== null && source.elements.some((element) => element.tag.split(".")[0] === local);
}
