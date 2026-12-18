interface VersionNode {
  id: string;
  counter: number;
  uses: string[];
  format: boolean;
}

function indexNodes(nodes: readonly VersionNode[]) {
  const index = new Map<string, VersionNode>();
  for (const node of nodes) {
    const { id, counter, uses, format } = node;
    if (typeof id !== 'string' || !id.trim() || index.has(id))
      throw Error('Invalid or duplicate ID ' + id);
    if (!Number.isSafeInteger(counter) || counter < 0) throw Error('Invalid counter ' + id);
    if (!Array.isArray(uses) || typeof format !== 'boolean')
      throw Error('Invalid dependencies ' + id);
    index.set(id, node);
  }
  const base = index.get('base');
  if (!base || base.format || base.uses.length) throw Error('Invalid parser base');
  return index;
}

function totalFor(root: string, index: Map<string, VersionNode>) {
  const counted = new Set<string>();
  const path = new Set<string>();
  let total = 0;
  function visit(id: string) {
    if (counted.has(id)) return;
    if (path.has(id)) throw Error('Version cycle at ' + id);
    const node = index.get(id);
    if (!node || (node.format && id !== root)) throw Error('Invalid dependency ' + id);
    path.add(id);
    node.uses.forEach(visit);
    path.delete(id);
    counted.add(id);
    total += node.counter;
  }
  visit(root);
  if (!counted.has('base') || !Number.isSafeInteger(total))
    throw Error('Invalid total for ' + root);
  return total;
}

export function versionTotals(nodes: readonly VersionNode[], formats: readonly string[]) {
  const index = indexNodes(nodes);
  const totals = new Map<string, number>();
  for (const { id, format } of nodes) {
    const total = totalFor(id, index);
    if (format) totals.set(id, total);
  }
  if (totals.size !== formats.length || formats.some((id) => !totals.has(id)))
    throw Error('Version format mismatch');
  return totals;
}
