import { decodeEntities } from "@/lib/rag/extract";
import { SyncError } from "@/lib/rag/sync/http";

export type XmlNode = { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string };

const MAX_NODES = 200_000;
const MAX_DEPTH = 64;

function localName(qualified: string): string {
  const colon = qualified.indexOf(":");
  return (colon >= 0 ? qualified.slice(colon + 1) : qualified).toLowerCase();
}

function attributesOf(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[localName(match[1]!)] = decodeEntities(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

function invalid(): SyncError {
  return new SyncError("CONNECTION_RESPONSE_INVALID");
}

export function parseXml(source: string): XmlNode {
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw invalid();
  const root: XmlNode = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  let count = 0;
  let at = 0;
  while (at < source.length) {
    const open = source.indexOf("<", at);
    const top = stack[stack.length - 1]!;
    if (open < 0) {
      top.text += decodeEntities(source.slice(at));
      break;
    }
    if (open > at) top.text += decodeEntities(source.slice(at, open));
    if (source.startsWith("<!--", open)) {
      const end = source.indexOf("-->", open + 4);
      if (end < 0) throw invalid();
      at = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", open)) {
      const end = source.indexOf("]]>", open + 9);
      if (end < 0) throw invalid();
      top.text += source.slice(open + 9, end);
      at = end + 3;
      continue;
    }
    if (source.startsWith("<?", open)) {
      const end = source.indexOf("?>", open + 2);
      if (end < 0) throw invalid();
      at = end + 2;
      continue;
    }
    const close = source.indexOf(">", open + 1);
    if (close < 0) throw invalid();
    const inner = source.slice(open + 1, close);
    at = close + 1;
    if (inner.startsWith("/")) {
      const name = localName(inner.slice(1).trim());
      if (stack.length <= 1 || top.name !== name) throw invalid();
      stack.pop();
      continue;
    }
    const selfClosing = inner.endsWith("/");
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const nameMatch = /^([A-Za-z_][\w:.-]*)/.exec(body);
    if (!nameMatch) throw invalid();
    count += 1;
    if (count > MAX_NODES) throw invalid();
    const node: XmlNode = { name: localName(nameMatch[1]!), attrs: attributesOf(body.slice(nameMatch[1]!.length)), children: [], text: "" };
    top.children.push(node);
    if (!selfClosing) {
      if (stack.length > MAX_DEPTH) throw invalid();
      stack.push(node);
    }
  }
  if (stack.length !== 1) throw invalid();
  return root;
}

export function xmlChildren(node: XmlNode | undefined, name: string): XmlNode[] {
  return node ? node.children.filter((child) => child.name === name) : [];
}

export function xmlChild(node: XmlNode | undefined, ...path: string[]): XmlNode | undefined {
  let current = node;
  for (const name of path) {
    current = current?.children.find((child) => child.name === name);
    if (!current) return undefined;
  }
  return current;
}

export function xmlText(node: XmlNode | undefined, ...path: string[]): string {
  return (xmlChild(node, ...path)?.text ?? "").trim();
}

export function xmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
