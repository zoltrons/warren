// A small XML reader for export files (KeePass): elements, attributes, text, CDATA and the predefined and numeric
// entities. No DTDs or external entities, so a file cannot make it fetch or expand anything. Runs where DOMParser
// does not (the unit tests), and the files it reads are plain data.

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== "#") return ENTITIES[e] ?? m;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });

const TAG = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const a of raw.matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (a[1]) attrs[a[1]] = decode(a[2] ?? a[3] ?? "");
  }
  return attrs;
}

function applyTag(stack: XmlNode[], top: XmlNode, m: RegExpExecArray): void {
  if (m[1] !== undefined) {
    top.text += m[1];
    return;
  }
  const name = m[3];
  if (!name) return;
  if (m[2]) {
    if (stack.length < 2 || top.name !== name) throw new Error(`Unexpected </${name}>`);
    stack.pop();
    return;
  }
  const node: XmlNode = { name, attrs: parseAttrs(m[4] ?? ""), children: [], text: "" };
  top.children.push(node);
  if (!m[5]) stack.push(node);
}

/** The document's root element. Throws on markup it cannot read. */
export function parseXml(text: string): XmlNode {
  const root: XmlNode = { name: "", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  let at = 0;
  for (const m of text.matchAll(TAG)) {
    const top = stack.at(-1);
    if (!top) break;
    top.text += decode(text.slice(at, m.index));
    at = m.index + m[0].length;
    applyTag(stack, top, m);
  }
  const doc = root.children[0];
  if (stack.length !== 1 || root.children.length !== 1 || !doc) throw new Error("Not a complete XML document");
  return doc;
}

/** The first child named `name`. */
export const child = (n: XmlNode | undefined, name: string): XmlNode | undefined => n?.children.find((c) => c.name === name);
/** Every child named `name`. */
export const children = (n: XmlNode | undefined, name: string): XmlNode[] => n?.children.filter((c) => c.name === name) ?? [];
