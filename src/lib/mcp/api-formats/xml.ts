export type XmlNode = { name: string; attributes: Map<string, string>; children: XmlNode[] };

const MAX_NODES = 200_000;
const MAX_DEPTH = 64;
const ATTRIBUTE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function localName(name: string): string {
  const at = name.indexOf(":");
  return at >= 0 ? name.slice(at + 1) : name;
}

function decoded(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16) || 32);
    if (entity.startsWith("#")) return String.fromCodePoint(Number(entity.slice(1)) || 32);
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function tagEnd(source: string, from: number): number {
  let quote = "";
  for (let index = from; index < source.length; index += 1) {
    const char = source[index]!;
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return index;
  }
  return -1;
}

export function parseXml(source: string): XmlNode | null {
  const root: XmlNode = { name: "", attributes: new Map(), children: [] };
  const stack: XmlNode[] = [root];
  let index = 0;
  let nodes = 0;
  while (index < source.length) {
    const open = source.indexOf("<", index);
    if (open < 0) break;
    if (source.startsWith("<!--", open)) {
      const end = source.indexOf("-->", open + 4);
      if (end < 0) return null;
      index = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", open)) {
      const end = source.indexOf("]]>", open + 9);
      if (end < 0) return null;
      index = end + 3;
      continue;
    }
    if (source.startsWith("<!", open) || source.startsWith("<?", open)) {
      if (/^<!DOCTYPE[^>]*\[/i.test(source.slice(open, open + 512))) return null;
      const end = source.indexOf(">", open);
      if (end < 0) return null;
      index = end + 1;
      continue;
    }
    const end = tagEnd(source, open + 1);
    if (end < 0) return null;
    const raw = source.slice(open + 1, end);
    index = end + 1;
    if (raw.startsWith("/")) {
      const name = localName(raw.slice(1).trim());
      const top = stack.pop();
      if (!top || top.name !== name || !stack.length) return null;
      continue;
    }
    const selfClosing = raw.endsWith("/");
    const body = selfClosing ? raw.slice(0, -1) : raw;
    const nameMatch = /^\s*([^\s/>]+)/.exec(body);
    if (!nameMatch) return null;
    if (++nodes > MAX_NODES || stack.length > MAX_DEPTH) return null;
    const attributes = new Map<string, string>();
    for (const match of body.slice(nameMatch[0].length).matchAll(ATTRIBUTE)) {
      attributes.set(localName(match[1]!), decoded(match[2] ?? match[3] ?? ""));
    }
    const node: XmlNode = { name: localName(nameMatch[1]!), attributes, children: [] };
    stack.at(-1)!.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (stack.length !== 1) return null;
  return root.children[0] ?? null;
}

export function childrenNamed(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((child) => child.name === name);
}

export function descendantsNamed(node: XmlNode, name: string, depth = 0): XmlNode[] {
  if (depth > MAX_DEPTH) return [];
  const found: XmlNode[] = [];
  for (const child of node.children) {
    if (child.name === name) found.push(child);
    found.push(...descendantsNamed(child, name, depth + 1));
  }
  return found;
}
