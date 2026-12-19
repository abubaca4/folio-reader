export type XmlAttributes = Record<string, string>;

export function xmlLocalName(name: string): string {
  return name.slice(name.indexOf(':') + 1).toLowerCase();
}

export function xmlAttribute(attrs: XmlAttributes, ...keys: string[]): string | undefined {
  for (const key of keys) {
    if (Object.hasOwn(attrs, key)) return attrs[key];
  }
  const entries = Object.entries(attrs);
  for (const key of keys) {
    const local = xmlLocalName(key);
    const match = entries.find(([name]) => xmlLocalName(name) === local);
    if (match) return match[1];
  }
  return undefined;
}
