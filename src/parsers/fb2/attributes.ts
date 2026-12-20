export function getAttr(attrs: Record<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    if (attrs[name] !== undefined) return attrs[name];
  }
  // Fallback for arbitrary namespace prefixes like ns0:href
  for (const [k, v] of Object.entries(attrs)) {
    const local = k.includes(':') ? k.slice(k.indexOf(':') + 1) : k;
    if (names.includes(local)) return v;
  }
  return undefined;
}

export function stripHashPrefix(ref: string | undefined): string {
  if (!ref) return '';
  return ref.startsWith('#') ? ref.slice(1) : ref;
}
