import type { BookFormat } from '@/types/book';
import { formats } from './formats';
import { versionTotals } from './versionGraph';
import nodes from './versions.json';

const totals = versionTotals(nodes, Object.keys(formats));

export function parserVersion(format: BookFormat): number {
  return totals.get(format)!;
}
